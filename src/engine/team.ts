import { digest, firstSentence } from "../digest";
import { packSummary } from "../market";
import { stepOf } from "../progress";
import { db } from "../store";
import type { Budget, Card, Check, Run, Status, Task } from "../types";
import { NEED_STATUS } from "./decisions";
import { liveUsage } from "./budget";
import { coordinationFor, type Coordination } from '../workspace/board';
import { stripVerdict } from "./verdict";
import { capabilityForTask } from "../capabilities/registry";
import type { CapabilitySay } from "../capabilities/types";

/**
 * What the bots on one conversation said to each other, and what they share. Both are read from the
 * ledger and the runs, so nothing here costs a model call and the record stays the source of truth.
 */
export interface Say {
  ts: number;
  from: string;
  to: string;
  text: string;
  tone: "plain" | "ok" | "bad" | "ask";
  taskId: string;
  markdown?: boolean;
}

export interface Part {
  id: string;
  key: string;
  title: string;
  /** Synthetic capability stages describe the root and cannot be opened as separate tasks. */
  synthetic?: boolean;
  route: string | null;
  harness: string | null;
  status: Status;
  lead: string | null;
  statusReason?: string | null;
  attempts?: number;
  checks?: string[];
  cost?: number;
}

/** One task in the conversation, as observed from its rows — never a heartbeat or a simulated presence. */
export interface RosterEntry {
  taskId: string;
  /** "root" for the conversation itself, otherwise the short plan key (a, b) or "handoff". */
  key: string;
  name: string;
  role: "conversation" | "part" | "handoff";
  title: string;
  route: string | null;
  harness: string | null;
  status: Status;
  activity: "running" | "queued" | "idle";
  purpose: string | null;
  /** The most recent visible progress line the record contains. */
  lastStep: string | null;
  lastAt: number | null;
  /** For a finished task: the point of its answer (an agent claim, not evidence). */
  conclusion: string | null;
  /** Open cards on this task waiting for the person. */
  openCards: number;
}

/** Something in the conversation that is waiting for the person, in the person's queue order. */
export interface Need {
  /** Queue key: `card:<id>` or `task:<id>`. */
  key: string;
  taskId: string;
  cardId: string | null;
  source: "card" | "status";
  /** Card kind (route, approval, budget…) or the task status. */
  label: string;
  who: string;
  title: string;
  detail: string;
  since: number;
  /** The person starred this item; the queue shows these first. */
  important: boolean;
  /** The person's saved order. Untouched items fall back to when they started waiting. */
  position: number;
}

import {briefVersions,workItems} from './brief-versions';
export interface Board {
  planRevision:number;
  coordination?: Coordination[];
  items:ReturnType<typeof workItems>;
  goal: string;
  status: Status;
  route: string | null;
  effort: string;
  owner: string | null;
  bots: string[];
  /** Every task the board scans, with its observed run state. */
  roster: RosterEntry[];
  /** Open cards and waiting statuses across the whole conversation. */
  needs: Need[];
  /** The task scan hit its cap, so deeper tasks are not represented here. */
  truncated: boolean;
  doneWhen: string[];
  parts: Part[];
  findings: { from: string; taskId: string; text: string }[];
  files: string[];
  open: string[];
  checks: { taskId: string; id: string; ok: boolean; detail: string; attempt: number }[];
  /** Installed domain packs pinned on the root conversation, with the skills matched to its goal. */
  packs: { id: string; name: string; version: string; selectedVersion: string; skills: string[] }[];
  budget: { used: Budget; limit: Budget };
  timing?: ReturnType<typeof taskTiming>;
  kind?: string;
  language?: string;
  progress?: { done: number; total: number; percent: number };
  capabilityDelivery?: string;
  capabilityMemory?: string | null;
  capabilityInitialDeliverable?: string;
  capabilityDoneWhen?: string;
  capabilityScopeLabel?: string;
  capabilityScope?: string;
}

export interface Team {
  workorder: ReturnType<typeof briefVersions>[number];
  rootId: string;
  discussion: Say[];
  board: Board;
}

const YOU = "You";
const HOST = "VicBot";
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const clip = (s: string, n = 400) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function worker(task: Task, harness: string | null): string {
  const on = harness ? ` · ${harness}` : "";
  if (task.planKey) return `Part ${task.planKey.split(":").at(-1)}${on}`;
  return `${cap(task.route ?? "unrouted")} bot${on}`;
}

function speaker(task: Task, run: Run): string {
  if (run.purpose === "verify") return `Reviewer · ${run.harness}`;
  if (run.purpose === "chair") return `Chair · ${run.harness}`;
  if (run.purpose === "plan") return `Host · ${run.harness}`;
  return worker(task, run.harness);
}

/** The router's reason without its rule syntax: explore:"research" reads as "research". */
function humanReason(reason: string): string {
  return reason.replace(/\b(?:explore|build|operate):("[^"]+")/g, "$1").replace(/(^|;\s*)(quick|standard|deep):\s*/g, "$1$2 effort: ");
}

/** The point of a final answer in one or two sentences. */
export function pointOf(text: string | null): string {
  const clean = stripVerdict(text ?? "").trim();
  if (!clean) return "";
  const d = digest(clean);
  return d.conclusion ?? d.parts[0]?.lead ?? clip(firstSentence(clean), 300);
}

function checkText(c: Check): string {
  switch (c.kind) {
    case "cmd":
    case "test":
      return `\`${c.cmd}\` succeeds`;
    case "file":
      return `${c.path} exists${c.contains ? ` and contains "${c.contains}"` : ""}`;
    case "artifact":
      return `${c.path} exists with the required hash${c.minBytes !== undefined ? ` and at least ${c.minBytes} bytes` : ""}`;
    case "table":
      return `${c.path} has the required rows and distinct values`;
    case "citations":
      return `At least ${Math.round(c.minCoverage * 100)}% of claims cite a source${c.allowEmpty ? " (an empty answer is allowed)" : ""}`;
    case "retrieval":
      return `At least ${Math.round(c.minCoverage * 100)}% of cited URLs can be retrieved (reachability, not entailment)`;
    case "support":
      return `At least ${Math.round(c.minSupport * 100)}% of selected claims are supported by their cited pages (model-judged, not proof)`;
    case "article-understanding":
      return "The structured article understanding cites valid evidence and leaves unsupported gaps explicit";
    case "article-brief":
      return "The same structured brief is sent, saved in the Library and verified by recall";
    case "capability":
      return `${c.capability}: ${c.check}`;
    case "judge":
      return `A reviewer agrees: ${c.rubric}`;
    case "human":
      return `You approve: ${c.ask}`;
  }
}

function capabilityParts(capability: NonNullable<ReturnType<typeof capabilityForTask>>, root: Task, checks: Board["checks"]): Part[] {
  const stages = capability.steps(root, checks);
  const active = !["done", "failed", "cancelled", "blocked"].includes(root.status);
  return stages.map((stage, index) => {
    const stopped = root.status === "failed" || root.status === "done" ? "failed" : root.status === "cancelled" ? "cancelled" : "blocked";
    const previousDone = stages.slice(0, index).every((entry) => entry.done);
    const status: Status = stage.done ? "done" : stage.reason && !active ? stopped : !previousDone ? "queued" : active ? "working" : "queued";
    const stageChecks = checks.filter((entry) => stage.checkIds?.includes(entry.id));
    return {
      id: `${root.id}:capability-${stage.key}`, key: stage.key, title: stage.title, synthetic: true, route: null, harness: root.harness,
      status, lead: status === "done" ? null : stage.reason, statusReason: status === "done" ? null : stage.reason,
      attempts: Math.max(0, ...stageChecks.map((entry) => entry.attempt)), checks: stageChecks.map((entry) => `${entry.ok ? "✓" : "✗"} ${entry.detail}`), cost: index === 0 ? root.cost : 0,
    };
  });
}

const TREE_CAP = 60;

/** Breadth-first, bounded. `truncated` is true only when a child that exists was left out. */
function tree(root: Task): { tasks: Task[]; truncated: boolean } {
  const out: Task[] = [root];
  for (let i = 0; i < out.length; i++) {
    const kids = db().children(out[i]!.id);
    const room = TREE_CAP - out.length;
    if (kids.length > room) {
      // Take what fits, then stop: at least one real child is missing from the view.
      out.push(...kids.slice(0, room));
      return { tasks: out, truncated: true };
    }
    out.push(...kids);
  }
  return { tasks: out, truncated: false };
}

function runSay(task: Task, run: Run, to: string): Say | null {
  const from = speaker(task, run);
  const v = run.verdict;
  const ts = run.endedAt ?? run.startedAt;
  const say = (text: string, tone: Say["tone"] = "plain", target = to): Say => ({ ts, from, to: target, text, tone, taskId: task.id });
  if (run.purpose === "tune") return null;
  if (run.purpose === "verify" && !v && run.outcome?.startsWith("support-")) return null;
  if (run.purpose === "verify") return v?.decision === "pass" ? say(`Looks right. ${v.reason}`, "ok", worker(task, task.harness)) : say(`Not yet: ${v?.reason ?? run.outcome ?? "no verdict"}`, "bad", worker(task, task.harness));
  if (run.purpose === "chair" || run.purpose === "plan") {
    if (v?.plan?.length) return say(`Plan in ${v.plan.length} part${v.plan.length > 1 ? "s" : ""}: ${v.plan.map((p) => `${p.key} (${p.route}${p.dependsOn.length ? `, after ${p.dependsOn.join(", ")}` : ""}): ${clip(p.goal.split("\n")[0]!, 120)}`).join("; ")}`, "plain", "the parts");
    return say(v ? `${v.decision}: ${v.reason}` : `Ended without a plan (${run.outcome ?? "no verdict"})`, v?.decision === "pass" ? "plain" : "bad");
  }
  if (!v) return say(`Ended without a verdict${run.outcome ? ` (${run.outcome})` : ""}.`, "bad");
  switch (v.decision) {
    case "pass":
      return say(`Done. ${pointOf(run.final) || v.reason}`, "ok");
    case "rework":
      return say(`I need another pass: ${v.reason}`, "bad");
    case "fail":
      return say(`I can't do this: ${v.reason}`, "bad");
    case "human":
      // The card holds the ask. Say only that the worker stopped and, when it adds something,
      // why — repeating the question here made the same text appear twice in the Discussion.
      return say(`Paused for your input${v.reason && v.reason !== v.ask ? `: ${clip(v.reason, 200)}` : ""}.`, "ask", YOU);
    case "overflow":
      return say(`This is bigger than one run: ${v.reason}`, "ask");
    case "handoff":
      return say(`This fits ${v.route ?? "another route"} better: ${v.reason}${v.brief ? ` Brief: ${clip(v.brief.goal, 200)}` : ""}`, "plain");
  }
}

function cardSays(card: Card, task: Task): Say[] {
  const asker = card.kind === "question" || card.kind === "approval" ? worker(task, task.harness) : HOST;
  // A question's body is the ask and its title is only a label. Older cards put the ask in the
  // title too; showing the body alone keeps one copy without hiding anything.
  const text = card.kind === "question" ? clip(card.body || card.title, 240) : card.body && card.kind !== "idea" ? `${card.title}: ${clip(card.body, 240)}` : card.title;
  const out: Say[] = [{ ts: card.createdAt, from: asker, to: YOU, text, tone: "ask", taskId: task.id }];
  if (card.answer && card.answeredAt) {
    const label = card.answer.option ? (card.options.find((o) => o.id === card.answer!.option)?.label ?? card.answer.option) : "";
    out.push({ ts: card.answeredAt, from: YOU, to: asker, text: [label, card.answer.text].filter(Boolean).join(": ") || "answered", tone: "plain", taskId: task.id });
  }
  return out;
}

// Overlap is elapsed time with at least two active runs. It is not a charge.
// First output measures observed waiting (including harness startup), never a
// fabricated provider latency for runs with no recorded output.
export function taskTiming(root: Task, runs: Run[], firstOutput: Map<string, number>, now = Date.now()) {
  const edges: [number, number][] = [];
  let waitingMs = 0, measured = 0;
  for (const run of runs) {
    if (run.harnessStarted === false || run.status === 'queued') continue;
    const end = run.endedAt ?? (run.status === 'running' ? now : null);
    if (!end || end < run.startedAt) continue;
    edges.push([run.startedAt, 1], [end, -1]);
    const first = firstOutput.get(run.id);
    if (first !== undefined && first >= run.startedAt && first <= end) {
      waitingMs += first - run.startedAt;
      measured++;
    }
  }
  let overlapMs = 0, active = 0, last = 0;
  for (const [at, delta] of edges.sort((a, b) => a[0] - b[0])) {
    if (active > 1) overlapMs += at - last;
    active += delta;
    last = at;
  }
  const until = ['working','queued','verifying'].includes(root.status) || runs.some(r => r.status === 'running')
    ? now : Math.max(root.updatedAt, last);
  return { elapsedMs: Math.max(0, until - root.createdAt), overlapMs, waitingMs: measured ? waitingMs : null, measured,
    missingCost: runs.some(r => r.harnessStarted !== false && (r.costUnconfirmed || r.usageCostReported === false)) };
}

export function team(id: string): Team {
  const store = db();
  const start = store.task(id);
  if (!start) throw new Error(`no task ${id}`);
  const root = store.task(start.rootId) ?? start;
  const capability = capabilityForTask(root);
  const capabilityView = capability?.view?.(root);
  const { tasks, truncated } = tree(root);
  const says: Say[] = [];
  const bots = new Set<string>();
  const findings: Board["findings"] = [];
  const open: string[] = [];
  const files = new Set<string>();
  const checks: Board["checks"] = [];
  const roster: RosterEntry[] = [];
  const needs: Need[] = [];
  /** Runs still in flight anywhere in the tree; the Board counts them before they are charged. */
  const runningRuns: Run[] = [];
  const observedRuns: Run[] = [];
  const firstOutput = new Map<string, number>();
  // A question answer that is queued or claimed was already sent by the person. The task stays
  // `waiting_input` until the worker consumes it; that is not a need waiting on the person.
  const answered = store.tasksWithQueuedAnswer();
  for (const task of tasks) {
    const to = task.planKey ? `Chair · ${store.task(task.parentId ?? "")?.harness ?? ""}`.replace(/ · $/, "") : HOST;
    const evs = store.events(task.id);
    const eventOffset = task.id === root.id
      ? capability
        ? Number(root.meta.capabilityEventOffset ?? root.meta.articleEventOffset ?? "0")
        : root.meta.articleReading === "1" ? Number(root.meta.articleEventOffset ?? "0") : 0
      : 0;
    const runs = store.runs(task.id);
    observedRuns.push(...runs);
    for (const { runId, event, ts } of evs) {
      if (runId && !firstOutput.has(runId) && ((event.kind === 'text' && event.text.trim()) || event.kind === 'tool')) firstOutput.set(runId, ts);
    }
    const cards = store.cards({ taskId: task.id });
    // A queued steer line is the person's message on its way in. If it was withdrawn, it never
    // reached the bot, so the discussion must not present it as delivered.
    const withdrawn = new Set<string>();
    for (const { event } of evs) if (event.kind === "steer" && event.phase === "withdrawn") withdrawn.add(event.noteId);
    let current = worker(task, task.harness);
    let spoke = false;
    for (const { ts, event: ev } of eventOffset ? evs.filter((event) => event.seq > eventOffset) : evs) {
      const add = (from: string, target: string, text: string, tone: Say["tone"] = "plain") => says.push({ ts, from, to: target, text, tone, taskId: task.id });
      switch (ev.kind) {
        case "user":
          if (!spoke || task.id === root.id) add(YOU, HOST, clip(task.meta.idea && task.meta.kind === "idea" ? task.meta.idea : ev.text, 500));
          spoke = true;
          break;
        case "route":
          current = worker({ ...task, route: ev.route }, ev.harness === "none" ? null : ev.harness);
          bots.add(current);
          add(HOST, current, `Assigned: ${ev.route} · ${ev.effort}${ev.shape !== "single" ? ` · ${ev.shape}` : ""}. Why: ${humanReason(ev.reason)}`);
          break;
        case "steer":
          if (ev.phase === "queued" && !withdrawn.has(ev.noteId)) add(YOU, current, clip(ev.text, 400));
          break;
        case "claim":
          add(ev.from, ev.to ?? "Chair", `[${ev.id}] ${ev.act} · ${ev.text}`, ev.blocking ? "bad" : "plain");
          break;
        case "discussion":
          if (ev.phase === "round") add("Chair", HOST, ev.record.summary);
          if (ev.phase === "ended") add("Chair", HOST, `${ev.ending.ending} · ${ev.ending.reason}`, ev.ending.ending === "settled" ? "ok" : "bad");
          if (ev.phase === "renewed") add("Chair", HOST, ev.swaps.map((swap) => swap.reason).join(" · "));
          break;
        case "check":
          if (ev.check !== "judge") {
            const label = capability?.checkLabel?.(root, ev);
            add(`${HOST} checks`, current, label || `${ev.ok ? "✓" : "✗"} ${ev.checkId}: ${clip(ev.detail, 240)}`, ev.ok ? "ok" : "bad");
          }
          break;
        case "handoff":
          if (ev.phase === "failed") add(HOST, current, `Handoff refused: ${ev.reason}`, "bad");
          else if (ev.phase === "accepted") add(HOST, `${cap(ev.route ?? "")} bot`, `Handed over${ev.taskId ? ` as #${ev.taskId}` : ""}: ${ev.reason}`);
          break;
        case "limit":
          add(HOST, current, `Stopped: ${ev.text}`, "bad");
          break;
        case "notice":
          if (ev.text.startsWith("Escalation:")) add(HOST, "a chair", ev.text.replace(/^Escalation:\s*/, "Escalating: "), "ask");
          else if ((capability ? capability.notice?.(ev.text) : root.meta.articleReading === "1" && /(?:正文|出处|论文原文|Article evidence|paper was|Direct article retrieval)/i.test(ev.text))) add(HOST, current, ev.text);
          break;
      }
    }
    for (const run of runs) {
      bots.add(speaker(task, run));
      if (run.status === "running") runningRuns.push(run);
      if (run.status !== "ended") continue;
      const s = runSay(task, run, to);
      if (s) says.push(s);
      for (const f of run.verdict?.findings ?? []) findings.push({ from: speaker(task, run), taskId: task.id, text: `${f.title}${f.severity ? ` (${f.severity})` : ""}` });
      for (const q of run.verdict?.brief?.open_questions ?? []) open.push(q);
    }
    for (const card of cards) says.push(...cardSays(card, task));
    if (task.status === "done" && task.result && task.id !== root.id) {
      const point = pointOf(task.result);
      if (point) findings.push({ from: worker(task, task.harness), taskId: task.id, text: point });
    }
    for (const a of task.contract.artifacts) files.add(a);
    const latest = new Map<string, Board["checks"][number]>();
    const checkOffset = task.id === root.id
      ? capability
        ? Number(root.meta.capabilityCheckOffset ?? root.meta.articleCheckOffset ?? "0")
        : root.meta.articleReading === "1" ? Number(root.meta.articleCheckOffset ?? "0") : 0
      : 0;
    for (const c of store.checks(task.id)) {
      if (checkOffset && c.id <= checkOffset) continue;
      latest.set(c.checkId, { taskId: task.id, id: c.checkId, ok: c.ok, detail: clip(c.detail, 200), attempt: c.attempt });
    }
    checks.push(...latest.values());
    const live = [...runs].reverse().find((r) => r.status === "running" || r.status === "queued") ?? null;
    const lastRun = runs.at(-1) ?? null;
    const harness = live?.harness ?? task.harness ?? lastRun?.harness ?? null;
    let lastStep: string | null = null;
    let lastAt: number | null = null;
    for (let i = evs.length - 1; i >= 0 && lastStep === null; i--) {
      const e = evs[i]!;
      const step = stepOf(e.event, e.runId);
      if (step) {
        lastStep = step.text;
        lastAt = e.ts;
      }
    }
    const openCards = cards.filter((c) => c.status === "open");
    roster.push({
      taskId: task.id,
      key: task.id === root.id ? "root" : task.planKey?.split(":").at(-1) ?? "handoff",
      name: worker(task, harness),
      role: task.id === root.id ? "conversation" : task.planKey ? "part" : "handoff",
      title: task.title,
      route: task.route,
      harness,
      status: task.status,
      activity: live ? (live.status === "running" ? "running" : "queued") : "idle",
      purpose: live?.purpose ?? null,
      lastStep,
      lastAt: lastAt ?? task.updatedAt,
      conclusion: task.status === "done" ? pointOf(task.result) || null : null,
      openCards: openCards.length,
    });
    for (const card of openCards) {
      needs.push({
        key: `card:${card.id}`,
        taskId: task.id,
        cardId: card.id,
        source: "card",
        label: card.kind,
        who: worker(task, harness),
        // A question is the ask itself; its title is a label. Keep the ask in one field only.
        title: card.kind === "question" ? clip(card.body || card.title, 240) : card.title,
        detail: card.kind === "question" ? "" : clip(card.body ?? "", 240),
        since: card.createdAt,
        important: false,
        position: card.createdAt,
      });
    }
    if (!openCards.length && NEED_STATUS[task.status] && !(task.status === "waiting_input" && answered.has(task.id))) {
      needs.push({
        key: `task:${task.id}`,
        taskId: task.id,
        cardId: null,
        source: "status",
        label: task.status,
        who: worker(task, harness),
        title: task.statusReason ?? NEED_STATUS[task.status]!,
        detail: "",
        since: task.updatedAt,
        important: false,
        position: task.updatedAt,
      });
    }
  }
  // The person's queue order/stars, asked for exactly the keys on this board. Supervision
  // metadata, not evidence, and never part of a prompt.
  const marks = new Map(store.decisionRowsFor([...new Set(needs.map((n) => n.key))]).map((r) => [r.key, r]));
  for (const need of needs) {
    const mark = marks.get(need.key);
    if (!mark) continue;
    need.important = mark.priority > 0;
    need.position = mark.position;
  }
  if (root.status === "done" && root.result) {
    const point = pointOf(root.result);
    if (point) findings.unshift({ from: worker(root, root.harness), taskId: root.id, text: point });
  }
  if (capability?.discussion) {
    const discussion = capability.discussion(root, says.map((say) => ({ ...say, taskId: say.taskId ?? null })))
      .filter((say): say is CapabilitySay & { taskId: string } => say.taskId !== null)
      .map(({ taskId, ...say }) => ({ ...say, taskId }));
    says.splice(0, says.length, ...discussion);
  }
  // A waiting task without an open card has nowhere else to state why it waits. When it does have
  // one, the card is already the single need; do not relabel the same wait as an open question.
  const rootCard = store.cards({ taskId: root.id, open: true }).length > 0;
  if (!rootCard && ["waiting_input", "waiting_approval", "needs_route"].includes(root.status) && root.statusReason && !(root.status === "waiting_input" && answered.has(root.id))) open.push(root.statusReason);
  says.sort((a, b) => a.ts - b.ts || Number(b.from === YOU) - Number(a.from === YOU));
  needs.sort((a, b) => Number(b.important) - Number(a.important) || a.position - b.position || a.since - b.since || a.key.localeCompare(b.key));
  const parts: Part[] = capability ? capabilityParts(capability, root, checks) : tasks
    .filter((t) => t.parentId)
    .map((t) => ({
      id: t.id, key: t.planKey?.split(":").at(-1) ?? "handoff", title: t.title, route: t.route, harness: t.harness, status: t.status,
      lead: t.status === "done" ? pointOf(t.result) || null : t.statusReason, statusReason: t.statusReason,
      attempts: Math.max(0, ...checks.filter((entry) => entry.taskId === t.id).map((entry) => entry.attempt)),
      checks: checks.filter((entry) => entry.taskId === t.id).map((entry) => `${entry.ok ? "✓" : "✗"} ${entry.detail}`),
      cost: t.cost,
    }));
  const live = liveUsage(runningRuns);
  const used = live
    ? {
        toolCalls: root.used.toolCalls + live.toolCalls,
        minutes: Math.round((root.used.minutes + live.minutes) * 100) / 100,
        cost: Math.round((root.used.cost + live.cost) * 10000) / 10000,
      }
    : root.used;
  return {
    rootId: root.id,
    discussion: says,
    workorder:briefVersions(root.id,0,true)[0]!,
    board: {
      planRevision:root.renewals+1,
      coordination:coordinationFor(tasks),
      items:workItems(tasks),
      goal: root.meta.kind === "idea" ? (root.meta.idea ?? root.title) : capabilityView?.goal ?? root.goal,
      status: root.status,
      route: root.route,
      effort: root.effort,
      owner: root.harness,
      bots: [...bots],
      roster,
      needs,
      truncated,
      doneWhen: [...root.contract.acceptance.map(checkText), ...root.contract.constraints.map((c) => `Constraint: ${c}`)],
      parts,
      findings,
      files: [...files],
      open: [...new Set(open)],
      checks,
      packs: packSummary(root),
      budget: { used, limit: root.budget },
      timing: taskTiming(root, observedRuns, firstOutput),
      ...(capabilityView ? {
        kind: capabilityView.kind,
        language: capabilityView.language,
        progress: { done: parts.filter((part) => part.status === "done").length, total: parts.length, percent: Math.round(parts.filter((part) => part.status === "done").length / parts.length * 100) },
        ...(capabilityView.delivery ? { capabilityDelivery: capabilityView.delivery } : {}),
        ...(capabilityView.memory !== undefined ? { capabilityMemory: capabilityView.memory } : {}),
        ...(capabilityView.initialDeliverable ? { capabilityInitialDeliverable: capabilityView.initialDeliverable } : {}),
        ...(capabilityView.doneWhen ? { capabilityDoneWhen: capabilityView.doneWhen } : {}),
        ...(capabilityView.scopeLabel ? { capabilityScopeLabel: capabilityView.scopeLabel } : {}),
        ...(capabilityView.scope ? { capabilityScope: capabilityView.scope } : {}),
      } : {}),
    },
  };
}
