import { executionMessage } from "../answer/execution-message";
import { lstatSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { endTrace, markTrace, setTraceAnswerRow } from '../trace';
import { db, newId } from "../store";
import { telegramChats } from "../telegram-config";
import { watchSourceMemory } from "../watch";
import { FINAL, type AttachmentRef, type Card, type Frame, type Quote, type Task, type ThreadRow } from "../types";
import { stepOf } from "../progress";
import { shortReport as short } from "./report-text";
import { told } from "../wake/memory";
import { synthesisState } from "../answer/synthesis";
import { deliveryFallback, verifyAnswerDelivery } from "../answer/verify";
import { buildAnswerPresentation, hasDeliverableContent, renderAnswerPresentation, requestMentionsProtocol, sanitizeDeliveredText, sourceViewsForSnapshot } from "../answer/presentation";
import { readSnapshot } from "../answer/store";
import type { AnswerLanguage, AnswerSourceView } from "../answer/types";
import { memoryEpoch } from "../knowledge/graph";
import { indexReading } from "../knowledge/backfill";
import { proposeKeywordsFor, recordDefaultKeywords } from "../kg";
import { conversationState, recordConversationState } from "../conversation-state";
import { articleConversationLanguage, renderArticleBrief } from "../article-brief";
import { parseProposal, proposalData, proposalText } from "./proposal";
import { deliveryBoundary } from "../autonomy/steps";
import { classifyHostReport, reportOutcomeLabel } from "./report-basis";
import { linkDeliveredAnswer } from "../delivery-check";
import { producerRequestKey, requestEvidenceProblem } from "../continuity/request-evidence";

/**
 * The host is the only writer of the thread. It renders templates, never calls a model for a report,
 * and never sets task state. Every summary carries a pointer to its task.
 */
function write(row: Omit<ThreadRow, "id" | "ts">, articleSourceId?: string): ThreadRow {
  return db().addThread(row, articleSourceId);
}

export function personSaid(text: string, taskId: string | null, quote: Quote | null = null, frame: Frame | null = null, attachments: AttachmentRef[] | null = null): ThreadRow {
  const row = write({ author: "person", kind: "say", text, taskId, cardId: null, pointer: taskId ? `task:${taskId}` : null, delivery: "sent", quote, frame, attachments });
  if (frame?.unappliedChange) return row;
  indexRowKnowledge(row.id);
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
  const report = classifyHostReport(task);
  const zh = task.meta.semanticLanguage === "zh" || (!task.meta.semanticLanguage && /[\u3400-\u9fff]/u.test(`${task.goal}\n${task.title}`));
  const reason = executionMessage(task.statusReason ?? "", zh);
  const lines = [`#${task.id} is ${task.status.replace(/_/g, " ")}${task.harness ? ` on ${task.harness}` : ""}${reason ? ` (${reason})` : ""}.`];
  if (report.outcome !== "complete" && report.outcome !== "in_progress") {
    lines.push(`Report: ${reportOutcomeLabel(report.outcome, zh)}.`);
    if (report.missingInputs.length) lines.push(`Missing input: ${report.missingInputs.join("; ")}.`);
  }
  if (last) lines.push(`Last step: ${last}`);
  lines.push(`Used ${task.used.toolCalls}/${task.budget.toolCalls} tool calls, ${task.used.minutes.toFixed(1)}/${task.budget.minutes} min.`);
  if (kids.length) lines.push(`Parts: ${kids.map((k) => `#${k.id} ${k.status.replace(/_/g, " ")}`).join(", ")}`);
  return lines.join("\n");
}

/**
 * What the person actually reads. The same cleaner is used by a direct answer, a task report and the
 * client's expanded view, so a protocol block, leaked verdict, internal id or budget cannot appear in
 * one place while being hidden in another. A request that explicitly asks about the protocol keeps
 * its fenced quotation.
 */
function taskAllowsProtocol(task: Task | null): boolean {
  if (!task) return false;
  let latest = "";
  try {
    latest = db().threadFor([task.rootId || task.id], 20).filter((row) => row.author === "person").at(-1)?.text ?? "";
  } catch {}
  return requestMentionsProtocol([latest, task.goal, task.title].join("\n"));
}

function deliveredHostText(text: string, taskId: string | null, options: { preservePaths?: boolean } = {}): string {
  const task = taskId ? db().task(taskId) : null;
  const preservePaths = options.preservePaths === true;
  const root = task?.cwd ?? "";
  const protectedText = preservePaths && root ? text.split(root).join("\u0000WORKDIR\u0000") : text;
  const cleaned = sanitizeDeliveredText(protectedText, {
    preserveProtocol: taskAllowsProtocol(task),
    preserveCode: true,
    root: preservePaths ? null : root || null,
  });
  return preservePaths ? cleaned.replace(/\u0000WORKDIR\u0000/g, root) : cleaned;
}

/** A bounded report excerpt always uses the same cleaner and the task's own protocol context. */
function shortFor(task: Task, text: string | null, n = 700): string {
  return short(text, n, { preserveProtocol: taskAllowsProtocol(task), preserveCode: true, root: task.cwd });
}

function unreadableResult(task: Task): string {
  const zh = /[\u3400-\u9fff]/u.test(`${task.goal}\n${task.title}`);
  return zh
    ? `#${task.id} ${task.title}\n本次没有产生可读回答：模型返回的是未解析的工具调用或协议内容，已从回答中丢弃。请重试，或查看任务记录中的原始日志。`
    : `#${task.id} ${task.title}\nThis turn produced no readable answer: the model returned an unparsed tool-call protocol, which was discarded from the answer. Try again, or inspect the raw log in the task record.`;
}

/**
 * The numbered sources a synthesis already cites, rendered as readable titles and links.
 *
 * The task's memory brief keeps `资料库 lib_x` because the model needs a stable locator. The person
 * gets the title instead; the id is retained only in the source view metadata a client can use.
 */
function synthesisSources(task: Task, language: AnswerLanguage): AnswerSourceView[] {
  const snapshot = task.meta.readingSnapshot ? readSnapshot(task.meta.readingSnapshot) : null;
  const byId = new Map<string, AnswerSourceView>();
  for (const view of sourceViewsForSnapshot(snapshot, language)) {
    if (view.target && view.locator === "library") byId.set(view.target, view);
  }
  const parsed: AnswerSourceView[] = [];
  for (const line of (task.meta.memorySources ?? "").split("\n")) {
    const match = /^\[(\d{1,3})\]\s+(.+)$/u.exec(line.trim());
    if (!match) continue;
    let label = match[2]!.trim();
    const lib = /(?:资料库|library)\s+(lib_[a-z0-9_-]+)/iu.exec(label);
    const row = /(?:消息|message)\s*#(\d+)/iu.exec(label);
    const href = /(https?:\/\/[^\s)<>]+)/iu.exec(label)?.[1];
    const known = lib ? byId.get(lib[1]!) : null;
    label = label
      .replace(/[—–-]\s*(?:资料库|library)\s+lib_[a-z0-9_-]+\s*$/iu, "")
      .replace(/\s*·\s*(?:消息|message)\s*#\d+\s*$/iu, "")
      .trim();
    parsed.push(known
      ? { ...known, label: known.label }
      : {
          label: sanitizeDeliveredText(label, { preserveCode: true }),
          locator: row ? "message" : href ? "url" : "other",
          ...(row ? { target: row[1] } : {}),
          ...(href ? { href } : {}),
        });
  }
  if (parsed.length) return parsed;
  return sourceViewsForSnapshot(snapshot, language);
}

export function hostSay(text: string, taskId: string | null = null, kind: ThreadRow["kind"] = "say", articleSourceId?: string, options: { preservePaths?: boolean } = {}): ThreadRow {
  const delivered = deliveredHostText(text, taskId, options);
  if (taskId) told(taskId, delivered);
  const row = write({ author: "host", kind, text: delivered, taskId, cardId: null, pointer: taskId ? `task:${taskId}` : null, delivery: "sent" }, articleSourceId);
  indexRowKnowledge(row.id);
  return row;
}

/** The message is already durable; extraction is a derived index and must never fail the send. */
function indexRowKnowledge(rowId: number): void {
  try {
    const { indexKnowledgeMessage } = require("../knowledge/extract") as typeof import("../knowledge/extract");
    indexKnowledgeMessage(rowId);
  } catch {
    // The next controlled backfill retries the source.
  }
}

/** Suppressed rows keep the record of a decision to stay quiet without notifying anyone. */
export function hostQuiet(text: string, taskId: string): ThreadRow {
  return write({ author: "host", kind: "status", text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "suppressed" });
}

export function openCard(c: Pick<Card, "taskId" | "kind" | "title" | "body" | "options" | "allowText"> & { data?: Record<string, string> }): Card {
  const store = db();
  const card = store.putCard({ ...c, id: newId("c_"), status: "open", answer: null, createdAt: Date.now(), answeredAt: null });
  const row=write({ author: "host", kind: "card", text: c.title, taskId: c.taskId, cardId: card.id, pointer: c.taskId ? `task:${c.taskId}` : null, delivery: "sent" });
  // A question is the visible outcome of this request. Its answer will have
  // a separate trace, even if the question came from an asynchronous worker.
  if (c.kind==='question' && row.traceId) {
    setTraceAnswerRow(row.traceId,row.id);
    markTrace(row.traceId,'answer');
    endTrace(row.traceId,'waiting_input');
  }
  return card;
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
  if (task.meta.articleReading === "1" && db().articleBinding(row.id)) {
    indexReading(task.id,row.id);
  } else if (proposeKeywordsFor(task.id, row.id)) {
    recordDefaultKeywords(task.id, row.id);
  }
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
export function report(task: Task, producer?: { runId: string; attemptId: string }): void {
  // The highest row before this ending writes its answer, so the binding is written against the row this
  // call produced — not against "the newest report", which belongs to whichever answer came last.
  const mark = Number((db().db.query("SELECT COALESCE(MAX(id), 0) AS id FROM thread").get() as { id: number }).id);
  try {
    reportInner(task, deliveryEvidenceProblem(task, producer));
  } finally {
    bindReportRow(task, mark, producer);
    if (FINAL.includes(task.status) && task.status !== "cancelled") noteTopic(task.id, `task:${task.id}:${task.updatedAt}`);
  }
}

/**
 * Ties the answer this ending wrote to the run that produced it.
 *
 * Written here, before the topic is refreshed, because that refresh is what decides whether a report
 * contradicts the decision: the binding has to exist by the time the snapshot is built.
 */
function bindReportRow(task: Task, mark: number, producer?: { runId: string; attemptId: string }): void {
  try {
    const row = db()
      .db.query("SELECT id FROM thread WHERE id > ? AND task_id = ? AND author = 'host' AND kind = 'report' ORDER BY id ASC LIMIT 1")
      .get(mark, task.id) as { id: number } | null;
    if (!row) return;
    linkDeliveredAnswer({
      threadId: Number(row.id),
      producer,
      taskId: task.id,
      answer: task.result ?? "",
      children: db().children(task.id).map((child) => child.id),
    });
    const live = db().task(task.id) ?? task;
    if (live.meta.pendingAnswerNotes) {
      try {
        const parsed = JSON.parse(live.meta.pendingAnswerNotes) as { runId?: string; notes?: Array<{ id: string; version: string }> };
        if ((!producer?.runId || !parsed.runId || parsed.runId === producer.runId) && Array.isArray(parsed.notes)) {
          for (const note of parsed.notes) {
            if (note && typeof note.id === 'string' && typeof note.version === 'string') {
              db().db.query('INSERT OR IGNORE INTO answer_note_source(answer_id,note_id,version) VALUES(?,?,?)')
                .run(Number(row.id), note.id, note.version);
            }
          }
        }
      } catch {}
      const nextMeta = { ...live.meta };
      delete nextMeta.pendingAnswerNotes;
      db().patchTask(task.id, { meta: nextMeta });
    }
  } catch {
    // A binding failure must not change what was delivered.
  }
}

/**
 * The report-side recheck. Settle already refused a stale candidate, but a report can also be
 * written by a caller that settles a task directly; the person must not read the old answer merely
 * because it reached this function first.
 */
function deliveryEvidenceProblem(task: Task, producer?: { runId: string; attemptId: string }): string | null {
  if (!producer) return null;
  const key = producerRequestKey(task.id, producer.attemptId);
  if (!key) return null;
  const check = requestEvidenceProblem(task, key, {
    attemptId: producer.attemptId,
    stage: "report",
  });
  return check.ok ? null : check.reasons[0] ?? "request evidence could not be revalidated";
}

function reportInner(task: Task, evidenceProblem: string | null = null): void {
  if (!FINAL.includes(task.status) || task.status === "cancelled") return;
  const line = `#${task.id} ${task.title}`;
  if (task.parentId) return void hostQuiet(`${line}: ${task.status}`, task.id);
  if (task.status === "done" && evidenceProblem) {
    const zh = task.meta.semanticLanguage === "zh" || (!task.meta.semanticLanguage && /\p{Script=Han}/u.test(task.goal));
    hostSay(
      zh
        ? "这次结果不能交付：来源、授权或读取完整性已经变化。请重新提问，我会按当前可读范围重新核对。"
        : "This result cannot be delivered: the sources, authorization or read completeness changed. Ask again and I will check the current readable record.",
      task.id,
      "report",
    );
    db().ledger({
      taskId: task.id,
      runId: null,
      action: "request-evidence.blocked",
      initiator: "engine",
      device: null,
      detail: { reason: evidenceProblem.slice(0, 300) },
    });
    return;
  }
  // A done row with protocol markup and no prose is not a successful answer. Say so instead of
  // rendering `(no reply)` as if the turn had completed, and never index the raw block as knowledge.
  if (task.status === "done" && (task.resultInvalid === true || task.meta.deliveryInvalid === "1" ||
      ((task.result ?? "").trim() && !hasDeliverableContent(task.result, { allowProtocol: taskAllowsProtocol(task) })))) {
    hostSay(unreadableResult(task), task.id, "report");
    return;
  }
  const { capabilityForTask } = require("../capabilities/registry") as typeof import("../capabilities/registry");
  const capabilityReport = capabilityForTask(task)?.report?.(task);
  if (capabilityReport !== null && capabilityReport !== undefined) {
    const row = hostSay(capabilityReport, task.id, 'report', task.status === 'done' ? task.meta.articleSourceId : undefined);
    if (task.status === 'done' && task.meta.articleReading === '1' && !task.meta.readingPhase && task.meta.articleLookup === '1') {
      const { pinReadingLookup, startReadingLookup } = require('../reading-abstract') as typeof import('../reading-abstract');
      const source = task.meta.articleSourceId && db().savedSource(task.meta.articleSourceId);
      const pinned = source && pinReadingLookup(task, row.id);
      if (pinned && source) {
        const { recordFromSource } = require('../article-understanding') as typeof import('../article-understanding');
        startReadingLookup(pinned, recordFromSource(source));
      }
    }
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
      const row = hostSay(brief, task.id, "report", sourceId);
      // A brief is the round where the keywords matter most — it is where a reader decides what the
      // article was about — and the article branch returns here, before the branches below see the row.
      offerKeywords(task, row);
      return void queueWatchReport(task, row);
    }
    const why = task.statusReason || (language === "zh" ? "阅读任务未完成；原始日志保留了具体原因。" : "The reading task did not finish; see the raw log for the reason.");
    const row = hostSay(`${task.status === "blocked" ? (language === "zh" ? "已暂停" : "Blocked") : (language === "zh" ? "未完成" : "Not finished")}: ${line}\n${why}`, task.id, "report");
    return void queueWatchReport(task, row);
  }
  if (task.status === "done" && task.meta.memorySources) {
    const epoch = memoryEpoch();
    const synthesis = synthesisState(task);
    if (!synthesis.current || (task.meta.memoryBriefEpoch && (!epoch || task.meta.memoryBriefEpoch !== String(epoch)))) {
      hostSay(/[\u3400-\u9fff]/u.test(task.goal) ? "资料已经更新，请重新提问以核对最新来源。" : "The source changed. Please ask again to check the current evidence.", task.id, "status");
      return;
    }
    const language: AnswerLanguage = synthesis.snapshot?.language ?? (/[\u3400-\u9fff]/u.test(task.goal) ? "zh" : "en");
    // A synthesis is an answer built from a frozen view. It is not delivered on the strength of
    // having been generated: the same check a direct answer receives is run here, on the text the
    // model wrote, before the sources are appended.
    let verification: import("../answer/types").DeliveryVerification | undefined;
    if (synthesis.snapshot && synthesis.grant) {
      verification = verifyAnswerDelivery({
        text: task.result ?? "",
        language: synthesis.snapshot.language,
        grant: synthesis.grant,
        snapshot: synthesis.snapshot,
        memoryEpoch: epoch ? String(epoch) : null,
        allowTask: synthesis.allowTask ?? undefined,
        requireCitations: true,
      });
      if (!verification.ok) {
        const fallback = [task.meta.memorySaved, deliveryFallback(synthesis.snapshot.language, verification)].filter(Boolean).join("\n\n");
        hostSay(fallback, task.id, "status");
        return;
      }
    }
    const boundary = deliveryBoundary(task);
    const presentation = buildAnswerPresentation({
      kind: "synthesis",
      text: [task.meta.memorySaved, task.result].filter(Boolean).join("\n\n"),
      language,
      snapshot: synthesis.snapshot,
      sources: synthesisSources(task, language),
      limitations: boundary ? [boundary] : [],
      ...(verification ? { verification } : {}),
      preserveProtocol: taskAllowsProtocol(task),
      root: task.cwd,
    });
    const text = renderAnswerPresentation(presentation, { includeLimitations: true });
    if (task.meta.readingSnapshot) {
      write({ author: "host", kind: "report", text, taskId: task.id, cardId: null, pointer: "topic:reading-list", delivery: "sent" });
    } else hostSay(text, task.id, "report");
    return;
  }
  if (task.status === "done" && task.meta.kind === "self-review") {
    const proposal = parseProposal(task.result);
    // The review's own link is authoritative; the uncapped lookup covers a legacy review that had
    // no link recorded, so its card never offers a Create the answer path would refuse.
    const started = task.meta.proposalTask ?? db().improvementFor(task.id)?.id ?? null;
    const canCreate = !!proposal && !started;
    hostSay(`Self-review: ${line}\n${shortFor(task, task.result, 1200) || "(no reply)"}`, task.id, "report");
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
          : `The answer did not include a TITLE, GOAL and DONE WHEN.${started ? ` #${started} was already created from this review.` : ""} You can keep the review or dismiss it.\n\n${shortFor(task, task.result) || "(no reply)"}`,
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
    const row = hostSay(`Idea: ${line}\n${shortFor(task, task.result) || "(no reply)"}`, task.id, "report");
    offerKeywords(task, row);
    openCard({ taskId: task.id, kind: "idea", title: "Take this idea further?", body: "Nothing heavy runs unless you pick one. The idea is kept in memory either way.", options: [{ id: "explore", label: "Explore it" }, { id: "build", label: "Build it" }, { id: "keep", label: "Just keep it" }], allowText: false });
    return;
  }
  if (task.status === "done" && task.role === "triage" && task.meta.triageMode === "ack") {
    hostQuiet(`Noted #${task.id} (ack)`, task.id);
    return;
  }
  if (task.status === "done" && (task.role === "chat" || task.role === "triage")) {
    const row = hostSay(shortFor(task, task.result, 8000) || "(no reply)", task.id, "report");
    offerKeywords(task, row);
    return;
  }
  if (task.status === "done" && task.meta.kind === "self-improvement") {
    const row = hostSay(`Done: ${line}\n${shortFor(task, task.result) || "(no text answer; see the task for files and checks)"}\n\n${improvementHandoff(task)}`, task.id, "report", undefined, { preservePaths: true });
    offerKeywords(task, row);
    return;
  }
  // Before the deliverable goes out, say which of its results were computed from an older input
  // version. A correction that reached the task after a step was released does not retroactively
  // recompute that step, and delivering its numbers as current would be the wrong answer.
  const boundary = task.status === "done" ? deliveryBoundary(task) : null;
  const zh = task.meta.semanticLanguage === 'zh' || (!task.meta.semanticLanguage && /\p{Script=Han}/u.test(task.goal));
  const why = executionMessage(task.statusReason ?? '', zh);
  const classification = (task.status === 'failed' || task.status === 'blocked') ? classifyHostReport(task) : null;
  // A translated diagnosis belongs in the detail line only. The classification keeps the raw record.
  const reportDetail = classification && classification.outcome !== 'paused' && why === (task.statusReason ?? '')
    ? classification.missingInputs.join('; ') || classification.reason : '';
  const classified = classification && !task.statusReason?.startsWith('review unavailable:') && classification.outcome !== 'complete' && classification.outcome !== 'in_progress' && classification.outcome !== 'cancelled'
    ? `${reportOutcomeLabel(classification.outcome, zh)}${reportDetail ? `: ${reportDetail}` : ''}`
    : null;
  if ((task.status === 'failed' || task.status === 'blocked') && (task.role === 'chat' || task.role === 'triage')) {
    const state = task.status === 'blocked'
      ? (zh ? '这一步已暂停。' : 'This step is paused.')
      : (zh ? '这次请求未完成。' : 'I couldn’t complete this request.');
    const detail = why && why !== task.statusReason ? why : (zh
      ? '请在这段对话的记录中查看执行情况，再决定是否继续。'
      : 'Check this conversation’s Record for the execution details before continuing.');
    const row = hostSay(`${state}\n${classified ? `${classified}\n` : ''}${detail}`, task.id, 'report');
    queueWatchReport(task, row);
    return;
  }
  // A structured delivery already carries task identity in the thread. A second heading changes
  // the verified body and breaks one-line or machine-readable responses.
  const heading = task.meta.teamExchanges || task.meta.deliveryCoverage === '1' || task.meta.openingOutput ? '' : `Done: ${line}\n`;
  const row = task.status === "done"
    ? hostSay(`${heading}${shortFor(task, task.result, 16000) || "(no text answer; see the task for files and checks)"}${boundary ? `\n\n${boundary}` : ""}`, task.id, "report")
    : task.status === "blocked"
      ? hostSay(`Blocked: ${line}\n${classified ? `${classified}\n` : ""}${why}`, task.id, "report")
      : hostSay(`Failed: ${line}\n${classified ? `${classified}\n` : ""}${why}`, task.id, "report");
  // A finished round is where a concept can be named: the offer rides on the answer itself, so the
  // list grows from what the person agrees to rather than from what a scanner guessed later.
  offerKeywords(task, row);
  queueWatchReport(task, row);
}

/** Answered from the store, so the person gets a reply even while every worker is busy. */
export function statusSummary(excludeTaskId?: string): string {
  const tasks = db().tasks(100).filter((t) => !t.parentId && (t.meta.kind !== "semantic-intake" && t.meta.kind !== "semantic-preview") && t.id !== excludeTaskId);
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
