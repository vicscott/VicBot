import { lstatSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { db, newId } from "../store";
import { telegramChats } from "../telegram-config";
import { watchSourceMemory } from "../watch";
import { FINAL, type AttachmentRef, type Card, type Frame, type Quote, type Task, type ThreadRow } from "../types";
import { stepOf } from "../progress";
import { humanizeSourcePaths } from "../references";
import { told } from "../wake/memory";
import { proposeKeywordsFor } from "../kg";
import { drainWikiQueue } from "../wiki";
import { queueWikiFromReport } from "../wiki-triggers";
import { conversationState, recordConversationState } from "../conversation-state";
import { articleConversationLanguage, renderArticleBrief } from "../article-brief";
import { parseProposal, proposalData, proposalText } from "./proposal";
import { stripVerdict } from "./verdict";
import { linkDeliveredAnswer } from "../delivery-check";

/**
 * The host is the only writer of the thread. It renders templates, never calls a model for a report,
 * and never sets task state. Every summary carries a pointer to its task.
 */
function write(row: Omit<ThreadRow, "id" | "ts">): ThreadRow {
  return db().addThread(row);
}

export function personSaid(text: string, taskId: string | null, quote: Quote | null = null, frame: Frame | null = null, attachments: AttachmentRef[] | null = null): ThreadRow {
  const row = write({ author: "person", kind: "say", text, taskId, cardId: null, pointer: taskId ? `task:${taskId}` : null, delivery: "sent", quote, frame, attachments });
  const task = taskId ? db().task(taskId) : null;
  // Short-term memory follows the record: the message exists, so the snapshot of this conversation is
  // one message out of date until it is rebuilt. The read is bounded (the newest window of this one
  // conversation), and a failure here must never fail the message that was already written.
  if (task) noteTopic(task.rootId || task.id, `msg:${row.id}`);
  return row;
}

/** Rebuilds one conversation's short-term snapshot. Never throws into a caller that writes messages. */
export function noteTopic(rootId: string, eventId: string): void {
  try {
    const { refreshTopic } = require("../recent-topic") as typeof import("../recent-topic");
    refreshTopic(rootId, { eventId });
  } catch {
    // A snapshot is derived data. Losing one is a slow answer, not a lost message.
  }
}

/** The text a worker sees for a message that quotes another one. */
export function withQuote(text: string, quote: Quote | null): string {
  if (!quote) return text;
  const who = quote.author === "person" ? "the person's earlier message" : "VicBot's earlier reply";
  return `> Quoting ${who}${quote.taskId ? ` in #${quote.taskId}` : ""}:\n${quote.text.split("\n").map((l) => `> ${l}`).join("\n")}\n\n${text}`;
}

export function started(task: Task, harness: string): ThreadRow | null {
  if (!task.route) return null;
  const { capabilityForTask } = require("../capabilities/registry") as typeof import("../capabilities/registry");
  const start = capabilityForTask(task)?.start?.(task, harness);
  if (start) return hostSay(start, task.id, "status");
  return hostSay(`Started #${task.id}: ${task.route} · ${task.effort}${task.shape !== "single" ? ` · ${task.shape}` : ""}. I'll report when it's done.`, task.id, "status");
}

/** One task's state, for a status question asked inside its conversation. */
export function taskStatus(task: Task): string {
  const kids = db().children(task.id);
  const last = lastStep(task.id);
  const { capabilityForTask } = require("../capabilities/registry") as typeof import("../capabilities/registry");
  const status = capabilityForTask(task)?.status?.(task);
  if (status) return status;
  const lines = [`#${task.id} is ${task.status.replace(/_/g, " ")}${task.harness ? ` on ${task.harness}` : ""}${task.statusReason ? ` (${task.statusReason})` : ""}.`];
  if (last) lines.push(`Last step: ${last}`);
  lines.push(`Used ${task.used.toolCalls}/${task.budget.toolCalls} tool calls, ${task.used.minutes.toFixed(1)}/${task.budget.minutes} min.`);
  if (kids.length) lines.push(`Parts: ${kids.map((k) => `#${k.id} ${k.status.replace(/_/g, " ")}`).join(", ")}`);
  return lines.join("\n");
}

export function hostSay(text: string, taskId: string | null = null, kind: ThreadRow["kind"] = "say"): ThreadRow {
  if (taskId) told(taskId, text);
  return write({ author: "host", kind, text, taskId, cardId: null, pointer: taskId ? `task:${taskId}` : null, delivery: "sent" });
}

/** Suppressed rows keep the record of a decision to stay quiet without notifying anyone. */
export function hostQuiet(text: string, taskId: string): ThreadRow {
  return write({ author: "host", kind: "status", text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "suppressed" });
}

export function openCard(c: Pick<Card, "taskId" | "kind" | "title" | "body" | "options" | "allowText"> & { data?: Record<string, string> }): Card {
  const store = db();
  const card = store.putCard({ ...c, id: newId("c_"), status: "open", answer: null, createdAt: Date.now(), answeredAt: null });
  write({ author: "host", kind: "card", text: c.title, taskId: c.taskId, cardId: card.id, pointer: c.taskId ? `task:${c.taskId}` : null, delivery: "sent" });
  return card;
}

/** Cuts at a paragraph or line break when one is close, so markdown is not split mid-block. */
function short(text: string | null, n = 700): string {
  const t = humanizeSourcePaths(stripVerdict(text ?? "")).replace(/\n{3,}/g, "\n\n").trim();
  if (t.length <= n) return t;
  const cut = Math.max(t.lastIndexOf("\n\n", n), t.lastIndexOf("\n", n));
  return (cut > n * 0.5 ? t.slice(0, cut) : t.slice(0, n - 1)).trimEnd() + "…";
}

/**
 * The keyword offer for a finished answer.
 *
 * It rides on the message, so it has to be created wherever an answer is written — including the
 * capability reports (an article brief) that return before the generic branch. A round that is still
 * working, or one with no text to take terms from, gets none.
 */
function offerKeywords(task: Task, row: ThreadRow): void {
  if (task.status !== "done") return;
  proposeKeywordsFor(task.id, row.id);
}

/** A watch report is queued for each allowlisted chat; the worker owns retries and delivery state. */
function queueWatchReport(task: Task, row: ThreadRow): void {
  if (!task.meta.watch) return;
  const watch = db().watch(Number(task.meta.watch));
  if (!watch || watch.delivery !== "telegram") return;
  const chats = telegramChats();
  if (!chats.length) return;
  const memory = watchSourceMemory(watch.id);
  const footer = memory.runs >= 2 && memory.distinct > 0 ? `\n\n${memory.summary}` : "";
  const text = `Watch #${watch.id}: ${watch.goal}\n\n${row.text}${footer}`;
  for (const chatId of chats) db().queueWatchDelivery({ watchId: watch.id, taskId: task.id, chatId, text });
}

/** The newest result for each check, in the order the checks first ran. */
function checkSummary(taskId: string): string {
  const latest = new Map<string, { ok: boolean }>();
  for (const c of db().checks(taskId)) latest.set(c.checkId, c);
  if (!latest.size) return "Checks: none recorded.";
  return `Checks: ${[...latest.entries()].map(([id, c]) => `${id} ${c.ok ? "pass" : "fail"}`).join(" · ")}.`;
}

type ArtifactState = "file" | "directory" | "missing" | "outside" | "symlink" | "special" | "unreadable";

/**
 * One declared artifact path, inspected without reading it. Each component below the working
 * folder is checked, so a symlinked parent cannot make a file outside the folder look present.
 * Only a missing component is "missing"; a permission or I/O error is "unreadable" and is never
 * reported as absence.
 */
function inspectArtifact(root: string, rel: string): { state: ArtifactState; detail?: string } {
  const path = resolve(root, rel);
  if (path === root || !path.startsWith(root + sep)) return { state: "outside" };
  const parts = relative(root, path).split(sep);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    current = join(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
      return { state: "unreadable", detail: (err as Error).message };
    }
    if (info.isSymbolicLink()) return { state: "symlink", detail: part };
    const last = i === parts.length - 1;
    if (last) return { state: info.isFile() ? "file" : info.isDirectory() ? "directory" : "special" };
    if (!info.isDirectory()) return { state: "missing" };
  }
  return { state: "missing" };
}

/**
 * The handoff a self-improvement follow-up leaves. Declared artifact paths come from its contract;
 * this reports what each resolved to at report time. Contents are never read, so a file here is not
 * a review, and a passing judge check is not proof that every declared file exists or is useful.
 */
function improvementHandoff(task: Task): string {
  const lines = [
    `Self-improvement from review #${task.meta.proposalFrom ?? "not recorded"}.`,
    task.meta.doneWhen ? `Approved done when: ${task.meta.doneWhen}` : null,
    `Working folder: ${task.cwd}`,
    checkSummary(task.id),
  ].filter((line): line is string => line !== null);
  const declared = task.contract.artifacts;
  if (!declared.length) {
    lines.push("Declared artifacts: none in this task's contract.");
  } else {
    const files: string[] = [];
    const directories: string[] = [];
    const missing: string[] = [];
    const unchecked: string[] = [];
    for (const rel of declared.slice(0, 20)) {
      const found = inspectArtifact(task.cwd, rel);
      if (found.state === "file") files.push(rel);
      else if (found.state === "directory") directories.push(rel);
      else if (found.state === "missing") missing.push(rel);
      else if (found.state === "symlink") unchecked.push(`${rel} (symbolic link component "${found.detail}", not followed)`);
      else if (found.state === "outside") unchecked.push(`${rel} (outside the working folder)`);
      else if (found.state === "special") unchecked.push(`${rel} (special file, not inspected)`);
      else unchecked.push(`${rel} (could not inspect: ${found.detail})`);
    }
    const parts = [
      files.length ? `files: ${files.join(", ")}` : null,
      directories.length ? `directories: ${directories.join(", ")}` : null,
      missing.length ? `not found: ${missing.join(", ")}` : null,
      unchecked.length ? `not inspected: ${unchecked.join(", ")}` : null,
    ].filter((part): part is string => part !== null);
    lines.push(`Declared artifacts (existence checked at report time, contents not read): ${parts.join("; ") || "none"}.`);
  }
  lines.push("Applying these files to the VicBot install is not implemented; review the folder before using them.");
  return lines.join("\n");
}

/** Start quiet: only a root task's done, blocked or failed reaches the person; children stay in the record. */
/**
 * The host's report, with the short-term snapshot refreshed once it has been written.
 *
 * Every branch below writes a different kind of message and returns early, so the refresh belongs
 * around all of them rather than beside each one: a finished round is exactly when "what did we
 * conclude" has to become true.
 */
export function report(task: Task): void {
  // The highest row before this ending writes its answer, so the binding is written against the row this
  // call produced — not against "the newest report", which belongs to whichever answer came last.
  const mark = Number((db().db.query("SELECT COALESCE(MAX(id), 0) AS id FROM thread").get() as { id: number }).id);
  try {
    reportInner(task);
  } finally {
    bindReportRow(task, mark);
    if (FINAL.includes(task.status) && task.status !== "cancelled") noteTopic(task.id, `task:${task.id}:${task.updatedAt}`);
  }
}

/**
 * Ties the answer this ending wrote to the run that produced it.
 *
 * Written here, before the topic is refreshed, because that refresh is what decides whether a report
 * contradicts the decision: the binding has to exist by the time the snapshot is built.
 */
function bindReportRow(task: Task, mark: number): void {
  try {
    const row = db()
      .db.query("SELECT id FROM thread WHERE id > ? AND task_id = ? AND author = 'host' AND kind = 'report' ORDER BY id ASC LIMIT 1")
      .get(mark, task.id) as { id: number } | null;
    if (!row) return;
    linkDeliveredAnswer({
      threadId: Number(row.id),
      taskId: task.id,
      answer: task.result ?? "",
      children: db().children(task.id).map((child) => child.id),
    });
  } catch {
    // A binding failure must not change what was delivered.
  }
}

function reportInner(task: Task): void {
  if (!FINAL.includes(task.status) || task.status === "cancelled") return;
  const line = `#${task.id} ${task.title}`;
  if (task.parentId) return void hostQuiet(`${line}: ${task.status}`, task.id);
  const { capabilityForTask } = require("../capabilities/registry") as typeof import("../capabilities/registry");
  const capabilityReport = capabilityForTask(task)?.report?.(task);
  if (capabilityReport !== null && capabilityReport !== undefined) {
    const row = hostSay(capabilityReport, task.id, "report");
    offerKeywords(task, row);
    return void queueWatchReport(task, row);
  }
  if (task.meta.articleReading === "1" || task.meta.articleUnderstanding) {
    const language = articleConversationLanguage(task);
    const sourceId = task.meta.articleSourceId ?? task.meta.articleUnderstanding;
    const source = sourceId ? db().savedSource(sourceId) : null;
    if (task.status === "done") {
      const brief = task.meta.articleDelivery === "save"
        ? (task.result || (language === "zh" ? "已收藏并结构化保存。" : "Saved with its structured reading."))
        : (source?.articleUnderstanding?.briefText ?? (source ? renderArticleBrief(source, language) : task.result) ?? "");
      const row = hostSay(brief, task.id, "report");
      // A brief is the round where the keywords matter most — it is where a reader decides what the
      // article was about — and the article branch returns here, before the branches below see the row.
      offerKeywords(task, row);
      return void queueWatchReport(task, row);
    }
    const why = task.statusReason || (language === "zh" ? "阅读任务未完成；原始日志保留了具体原因。" : "The reading task did not finish; see the raw log for the reason.");
    const row = hostSay(`${task.status === "blocked" ? (language === "zh" ? "已暂停" : "Blocked") : (language === "zh" ? "未完成" : "Not finished")}: ${line}\n${why}`, task.id, "report");
    return void queueWatchReport(task, row);
  }
  if (task.status === "done" && task.meta.kind === "self-review") {
    const proposal = parseProposal(task.result);
    // The review's own link is authoritative; the uncapped lookup covers a legacy review that had
    // no link recorded, so its card never offers a Create the answer path would refuse.
    const started = task.meta.proposalTask ?? db().improvementFor(task.id)?.id ?? null;
    const canCreate = !!proposal && !started;
    hostSay(`Self-review: ${line}\n${short(task.result, 1200) || "(no reply)"}`, task.id, "report");
    // Retiring the old card and writing its replacement commit together: a re-run never leaves two
    // approvals open for one review, and a crash cannot leave a done review with no card at all.
    db().tx(() => {
      // A completed review owns its evidence from now on. Recording the claim durably means a later
      // cancel or re-run cannot make the same failure set look unreviewed and start a second review.
      db().patchTask(task.id, { meta: { ...task.meta, evidenceReviewed: "1" } });
      db().expireCards(task.id, "proposal");
      openCard({
        taskId: task.id,
        kind: "proposal",
        title: canCreate ? "Create this improvement task?" : started ? "This review already started a task" : "This self-review named no checkable proposal",
        body: proposal
          ? `${proposalText(proposal)}\n\n${
              started
                ? `#${started} was already created from this review; a later answer can be kept but cannot start a second task.`
                : `Creating it starts a separate root task in its own working folder, with a fresh ${proposal.effort} budget and the done-when as a judge check. Nothing in this install changes without you.`
            }`
          : `The answer did not include a TITLE, GOAL and DONE WHEN.${started ? ` #${started} was already created from this review.` : ""} You can keep the review or dismiss it.\n\n${short(task.result) || "(no reply)"}`,
        options: canCreate
          ? [{ id: "create", label: "Create this task" }, { id: "keep", label: "Keep as an idea" }, { id: "dismiss", label: "Dismiss" }]
          : [{ id: "keep", label: "Keep the review" }, { id: "dismiss", label: "Dismiss" }],
        allowText: false,
        data: proposal ? { proposal: proposalData(proposal) } : undefined,
      });
    });
    return;
  }
  if (task.status === "done" && task.meta.kind === "idea") {
    const row = hostSay(`Idea: ${line}\n${short(task.result) || "(no reply)"}`, task.id, "report");
    offerKeywords(task, row);
    openCard({ taskId: task.id, kind: "idea", title: "Take this idea further?", body: "Nothing heavy runs unless you pick one. The idea is kept in memory either way.", options: [{ id: "explore", label: "Explore it" }, { id: "build", label: "Build it" }, { id: "keep", label: "Just keep it" }], allowText: false });
    return;
  }
  if (task.status === "done" && task.role === "triage" && task.meta.triageMode === "ack") {
    hostQuiet(`Noted #${task.id} (ack)`, task.id);
    return;
  }
  if (task.status === "done" && (task.role === "chat" || task.role === "triage")) {
    const row = hostSay(short(task.result, 1600) || "(no reply)", task.id, "report");
    offerKeywords(task, row);
    return;
  }
  if (task.status === "done" && task.meta.kind === "self-improvement") {
    const row = hostSay(`Done: ${line}\n${short(task.result) || "(no text answer; see the task for files and checks)"}\n\n${improvementHandoff(task)}`, task.id, "report");
    offerKeywords(task, row);
    return;
  }
  const row = task.status === "done"
    ? hostSay(`Done: ${line}\n${short(task.result) || "(no text answer; see the task for files and checks)"}`, task.id, "report")
    : task.status === "blocked"
      ? hostSay(`Blocked: ${line}\n${task.statusReason ?? ""}`, task.id, "report")
      : hostSay(`Failed: ${line}\n${task.statusReason ?? ""}`, task.id, "report");
  // A finished round is where a concept can be named: the offer rides on the answer itself, so the
  // list grows from what the person agrees to rather than from what a scanner guessed later.
  offerKeywords(task, row);
  queueWatchReport(task, row);
}

const STATUS_Q = /^\s*(?:status|progress|any updates?|what'?s (?:running|going on|happening)(?: now)?|(?:is )?anything (?:still )?running|what(?: is|'s)? still running|(?:现在|目前)?(?:的)?(?:进展|进度|状态)(?:怎么样|如何)?了?(?:吗|呢)?|怎么样了|(?:现在|目前)?还有(?:什么|哪些)(?:任务)?在(?:跑|运行|做)(?:吗|呢)?|(?:现在|目前)?(?:有)?(?:什么|哪些)(?:任务)?在(?:跑|运行)(?:吗|呢)?|(?:现在|已经|目前)?(?:跑|做|处理|完成)(?:完|好)了?(?:吗|呢|没有)|(?:现在)?还在(?:跑|运行|做)(?:吗|呢)?)[\s?？!！.。]*$/i;

export function isStatusQuestion(text: string): boolean {
  return STATUS_Q.test(text);
}

/** Answered from the store, so the person gets a reply even while every worker is busy. */
export function statusSummary(excludeTaskId?: string): string {
  const tasks = db().tasks(100).filter((t) => !t.parentId && t.id !== excludeTaskId);
  const active = tasks.filter((t) => !FINAL.includes(t.status));
  const open = db().cards({ open: true }).length;
  if (!active.length) return `Nothing is running.${open ? ` ${open} card(s) wait for you.` : ""}`;
  const lines = active.slice(0, 8).map((t) => {
    const last = lastStep(t.id);
    return `- #${t.id} ${t.title} — ${t.status.replace(/_/g, " ")}${t.harness ? ` on ${t.harness}` : ""}${t.statusReason ? ` (${t.statusReason})` : ""}${last ? `\n  last: ${last}` : ""}`;
  });
  return `${active.length} task(s) active:\n${lines.join("\n")}${open ? `\n${open} card(s) wait for you.` : ""}`;
}

function lastStep(taskId: string): string | null {
  const events = db().events(taskId);
  for (let i = events.length - 1; i >= 0 && i >= events.length - 40; i--) {
    const step = stepOf(events[i]!.event, events[i]!.runId);
    if (step) return step.text;
  }
  return null;
}
