import { randomBytes } from "node:crypto";
import { observationForReport } from "./delivery-check";
import { db } from "./store";
import type { Task, ThreadRow } from "./types";

/**
 * Short-term memory: what this conversation was working on, rebuilt from records rather than
 * remembered by a model.
 *
 * The record is the truth. A snapshot is a bounded, dated reading of the record, and every field
 * carries the reference it came from, so an answer built on it can point at the message or task it
 * restates. That is the whole reason this is not a model summary: "what did we conclude yesterday"
 * has to be checkable, and a summary that cannot be checked is indistinguishable from a guess.
 */

export type EvidenceKind = "message" | "task" | "artifact" | "source";

export interface EvidenceRef {
  kind: EvidenceKind;
  id: string;
  /** The version of the referenced record: a row id for a message, `updatedAt` for a task. */
  version: string;
}

export type FindingOrigin = "person" | "worker" | "article" | "model";

export interface Finding {
  text: string;
  refs: EvidenceRef[];
  /** Whether the person said it, a worker produced it, or a model inferred it. Never collapsed. */
  origin: FindingOrigin;
  /**
   * How the sentence was chosen. `conclusion` means the report labelled it (结论/Conclusion/…): it is the
   * report's own claim. `line` means it is the report's first substantial line, quoted because there was
   * no label — a quotation, not a claim. `person` is something the person wrote: authoritative, but not a
   * conclusion anybody labelled, so it is never quoted back as "the earlier conclusion".
   */
  /**
   * `conclusion`: a report that labelled its own conclusion. `line`: a report quoted by its first line,
   * or an acknowledgement. `person`: the person asserting something. `mention`: a person asking,
   * deferring or reporting somebody else's view — citable, never the headline.
   */
  basis?: "conclusion" | "line" | "person" | "mention";
  /**
   * Set only when the record says this report contradicts the decision in force at the time, and the
   * report is the exact text that was delivered. The original words are kept; this is a mark on them,
   * so a later reader (or a prompt) can tell a claim from a confirmed state.
   */
  unconfirmed?: {
    /** The figure the record held as current, and the one the report asserted instead. */
    current: string | null;
    stated: string | null;
    /** The run whose answer this is, from the check's own row. */
    runId: string;
  };
}

export interface TopicDecision {
  text: string;
  refs: EvidenceRef[];
  /** The decision this one replaces, when a person changed their mind. */
  supersedes?: string;
}

export interface RecentTopic {
  topicId: string;
  rootId: string;
  projectId: string;
  scopeId: string;
  owner: string;
  title: string;
  aliases: string[];
  objective: string;
  constraints: string[];
  findings: Finding[];
  decisions: TopicDecision[];
  completed: string[];
  pending: string[];
  nextAction?: string;
  lastAnswer?: string;
  artifacts: EvidenceRef[];
  status: string;
  lastActiveAt: number;
  asOf: number;
  pinned: boolean;
  revision: number;
  sourceWatermark: string;
  schemaVersion: number;
}

export const TOPIC_SCHEMA_VERSION = 1;

/** Full text within a day, compressed up to 30, out of default matching after that. */
export const TOPIC_WINDOWS = {
  fullMs: 24 * 60 * 60_000,
  compressedMs: 30 * 24 * 60 * 60_000,
} as const;

const LIMITS = {
  title: 160,
  objective: 400,
  finding: 280,
  findings: 8,
  decisions: 6,
  completed: 8,
  pending: 8,
  constraints: 6,
  aliases: 6,
  lastAnswer: 1200,
  historyRows: 40,
  children: 20,
} as const;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS recent_topic (
  topic_id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  scope_id TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  objective TEXT NOT NULL DEFAULT '',
  constraints TEXT NOT NULL DEFAULT '[]',
  findings TEXT NOT NULL DEFAULT '[]',
  decisions TEXT NOT NULL DEFAULT '[]',
  completed TEXT NOT NULL DEFAULT '[]',
  pending TEXT NOT NULL DEFAULT '[]',
  next_action TEXT,
  last_answer TEXT,
  artifacts TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  last_active_at INTEGER NOT NULL,
  as_of INTEGER NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL,
  source_watermark TEXT NOT NULL DEFAULT '',
  schema_version INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS recent_topic_scope ON recent_topic(scope_id, last_active_at DESC);
CREATE INDEX IF NOT EXISTS recent_topic_root ON recent_topic(root_id);
CREATE TABLE IF NOT EXISTS recent_topic_ref (
  topic_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (topic_id, kind, ref_id)
);
CREATE TABLE IF NOT EXISTS recent_topic_event (
  event_id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recent_topic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const ensured = new WeakSet<object>();

function handle() {
  const h = db().db;
  if (!ensured.has(h as object)) {
    h.exec(SCHEMA);
    ensured.add(h as object);
  }
  return h;
}

/** Exposed for tests: the schema is additive, so an old database gains these tables and nothing else. */
export function ensureTopicSchema(): void {
  handle();
}

const clip = (value: string | null | undefined, max: number): string => (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

interface TopicRow {
  topic_id: string;
  root_id: string;
  project_id: string;
  scope_id: string;
  owner: string;
  title: string;
  aliases: string;
  objective: string;
  constraints: string;
  findings: string;
  decisions: string;
  completed: string;
  pending: string;
  next_action: string | null;
  last_answer: string | null;
  artifacts: string;
  status: string;
  last_active_at: number;
  as_of: number;
  pinned: number;
  revision: number;
  source_watermark: string;
  schema_version: number;
}

function parse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toTopic(row: TopicRow): RecentTopic {
  return {
    topicId: row.topic_id,
    rootId: row.root_id,
    projectId: row.project_id,
    scopeId: row.scope_id,
    owner: row.owner,
    title: row.title,
    aliases: parse<string[]>(row.aliases, []),
    objective: row.objective,
    constraints: parse<string[]>(row.constraints, []),
    findings: parse<Finding[]>(row.findings, []),
    decisions: parse<TopicDecision[]>(row.decisions, []),
    completed: parse<string[]>(row.completed, []),
    pending: parse<string[]>(row.pending, []),
    nextAction: row.next_action ?? undefined,
    lastAnswer: row.last_answer ?? undefined,
    artifacts: parse<EvidenceRef[]>(row.artifacts, []),
    status: row.status,
    lastActiveAt: row.last_active_at,
    asOf: row.as_of,
    pinned: row.pinned === 1,
    revision: row.revision,
    sourceWatermark: row.source_watermark,
    schemaVersion: row.schema_version,
  };
}

/**
 * The rows that describe work, rather than a question about it.
 *
 * An answer to "what did we conclude" is written into the conversation so the person can read it
 * where they asked it, but it is not new work: counting it would move the topic to today, make the
 * snapshot look fresh forever, and invalidate itself each time it is spoken.
 */
export function substantiveRows(rootId: string, limit: number): ThreadRow[] {
  return db().substantiveThread(rootId, limit);
}

/** The pointer a memory answer carries, so it is never mistaken for a new round. */
export function topicPointer(topicId: string): string {
  return `topic:${topicId}`;
}

/** The scope a conversation's own topics live in. Personal topics use `personal:<owner>`. */
export function conversationScope(rootId: string): string {
  return `conv:${rootId}`;
}

/**
 * Whose memory this is.
 *
 * A device id would make "yesterday" disappear when the person picks up their phone, so the owner is
 * the install, with an environment override for a household that shares one daemon.
 */
export function ownerId(): string {
  return (process.env.VICBOT_OWNER ?? "local").trim() || "local";
}

export function projectScope(projectId: string): string {
  return `proj:${projectId}`;
}

export function personalScope(owner: string): string {
  return `personal:${owner}`;
}

const ROOT_OF = (task: Task): string => task.rootId || task.id;

/**
 * Which conversation a write belongs to.
 *
 * A background tidy-up and a query about the past must never make an old topic look like new work,
 * so the *activity* clock is the record's own timestamp, not the moment this function ran.
 */
function activityOf(task: Task, lastRowTs: number | null): number {
  // Deliberately not `task.updatedAt`: every bookkeeping write bumps it, and a background tidy-up
  // would then make a conversation from last week look like work in progress. What the person
  // experienced is the message clock.
  return Math.max(lastRowTs ?? 0, task.createdAt);
}

/**
 * The task kinds whose result is a report the person reads. A finding from a plan amendment or a
 * tuning pass is not a finding, and treating one as such is how a snapshot starts claiming things
 * nobody concluded.
 */
function isReportTask(task: Task): boolean {
  return task.status === "done" && !task.parentId && task.role !== "triage" && !task.meta.mergedInto;
}

// A brief writes `**结论：** …`, so the bold can close after the colon rather than before it. The
// first version required `结论**：` and silently skipped every brief written the usual way.
const CONCLUSION_LABEL = /^\s*(?:[-*+]\s*)?(?:\*\*|__)?\s*(conclusions?|findings?|answer|summary|bottom line|结论|总结|核心结论|结果)\s*(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*/i;

/**
 * The first conclusion-like line of an answer, with the row it came from.
 *
 * Deliberately shallow: this chooses a sentence, it does not summarise one. Anything deeper would
 * need a model, and a model's recollection is exactly what this record exists to avoid.
 */
/**
 * A sentence that changes the state of the work rather than asking about it.
 *
 * A correction is the one message a memory cannot re-derive from anywhere else, so it is recorded as a
 * decision (which the answer can mark as replacing an older one) instead of dissolving into the pile of
 * findings. The list is deliberately about *state change*; an instruction to change something is one.
 */
const CORRECTION = /(?:更正|改正|修正|改为|改回|改用|改成|换用|推翻|撤销|作废|不再用|instead|correction|correct(?:ed)? to|change(?:d)? to|switch(?:ed)? to|revis(?:e|ed)|replaced? (?:by|with))/iu;

/** A question form: asking whether to change is not changing. */
const ASKING = /[?？]\s*$|(?:吗|呢)\s*[?？]?\s*$|(?:要不要|该不该|需不需要|是否要|should (?:i|we)|shall (?:i|we)|do you want me to)\b/iu;

/**
 * A deferral of the change, which is the opposite of making it.
 *
 * The marker has to sit at the verb — "暂时不要改用…", "先别改成…", "等标签对齐再改用…" — because the
 * same words elsewhere in a sentence are ordinary ("改用 n=44，不要保留伪影"). A bare "不要" anywhere
 * would turn a real correction into a deferral.
 */
const DEFERRED = /(?:暂时|暂缓|暂且|稍后|回头|以后|等一下?|等[^。！？\n]{0,12}再|先不|先别|先不要|不急着?|不要|别|勿|not yet|hold (?:off|on)|wait(?: until)?)[^。！？\n]{0,4}(?:改用|改成|改为|改回|换用|更正|改正|修正|revis|change|switch)/iu;

/**
 * Somebody else's change, reported by the person.
 *
 * "张三说应该改用 n=44" is information about a colleague's opinion; recording it as the person's own
 * decision would have the product tell them they decided something they did not.
 */
const REPORTED = /(?:说|认为|建议|提出|觉得|要求|主张|写道|提到|通知|邮件|评阅|审稿人|同事|学生|导师|老板|合作者)[^。！？\n]{0,12}(?:应该|需要|要|可以|得|最好|建议)?[^。！？\n]{0,8}(?:改用|改成|改为|改回|换用|更正|改正|修正|revis|change|switch)/iu;

/**
 * Is this sentence a change the person is making?
 *
 * The verb alone answered this for a while, which turned three ordinary sentences into decisions:
 * `更正为 n=44 吗？` (asking), `暂时不要改用 n=44` (deferring) and `张三说应该改用 n=44` (reporting).
 * The recollection then told the person they had decided something they had only asked about.
 */
export function statesChange(text: string): boolean {
  if (!CORRECTION.test(text)) return false;
  if (ASKING.test(text)) return false;
  if (DEFERRED.test(text)) return false;
  if (REPORTED.test(text)) return false;
  return true;
}

/**
 * Does the person's sentence assert a state, or merely mention one?
 *
 * A question, a deferral and a report of a colleague's opinion are all worth citing and none of them is
 * the answer to "what did we decide": quoting one as the conclusion made the established figure disappear
 * and replaced it with a sentence that says the opposite of a decision.
 */
export function assertsState(text: string): boolean {
  if (ASKING.test(text)) return false;
  if (DEFERRED.test(text)) return false;
  if (REPORTED.test(text)) return false;
  return true;
}

/** The subject words of a sentence: identifiers and numbers, plus Han bigrams, minus grammar. */
function subjectTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z]{2,}|\d+(?:\.\d+)?/g)) terms.add(match[0].toLowerCase());
  for (const run of text.matchAll(/[\u3400-\u9fff]{2,}/g)) {
    const chars = [...run[0]];
    for (let i = 0; i + 1 < chars.length; i++) terms.add(chars[i]! + chars[i + 1]!);
  }
  return terms;
}

/** How many subject words two sentences share; a number or an identifier counts double. */
function sharedSubject(a: string, b: string): number {
  const left = subjectTerms(a);
  const right = subjectTerms(b);
  let shared = 0;
  for (const term of left) {
    if (!right.has(term)) continue;
    shared += /^[a-z0-9]/.test(term) ? 2 : 1;
  }
  return shared;
}

/**
 * What a correction replaced, among the things it is actually about.
 *
 * Taking "the last conclusion before this row" named an unrelated item whenever a conversation carried
 * two subjects: correcting the sample size claimed to replace the correction model decided earlier. Two
 * shared subject words are the bar; a shared figure or identifier counts as two on its own.
 */
function supersededBy(
  text: string,
  rowId: number,
  decisions: readonly TopicDecision[],
  picked: readonly { row: { id: number }; finding: Finding }[],
): string | undefined {
  const candidates: string[] = [];
  for (const decision of [...decisions].reverse()) {
    const at = decision.refs.find((ref) => ref.kind === "message");
    if (at && Number(at.id) >= rowId) continue;
    candidates.push(decision.text);
  }
  // A mention cannot be what a change replaced: naming a question or a deferral there would say the
  // correction replaced something nobody ever stated.
  const earlier = picked.filter((entry) => entry.row.id < rowId && entry.finding.basis !== "line" && entry.finding.basis !== "mention");
  for (const entry of [...earlier].reverse()) candidates.push(entry.finding.text);
  for (const candidate of candidates) if (sharedSubject(candidate, text) >= 2) return candidate;
  return undefined;
}

/** The first substantial line of a report that carried no conclusion label. */
function substanceOf(text: string): string | null {
  const line = text
    .replace(/^Done: #t[0-9a-f]{10}[^\n]*\n?/i, "")
    .split("\n")
    .find((entry) => entry.trim().length > 12);
  return line ? clip(line.trim(), LIMITS.finding) : null;
}

function conclusionOf(text: string): string | null {
  for (const line of text.split("\n")) {
    if (CONCLUSION_LABEL.test(line)) return clip(line.replace(CONCLUSION_LABEL, "").replace(/[*`]/g, ""), LIMITS.finding);
  }
  return null;
}

export interface RefreshInput {
  /** Idempotency key: the same event applied twice is applied once. */
  eventId: string;
  /** Defaults to `conv:<rootId>`. */
  scopeId?: string;
  projectId?: string;
  owner?: string;
  /** Extra aliases, e.g. a confirmed concept the person attached to this conversation. */
  aliases?: string[];
  now?: number;
}

export interface RefreshResult {
  topic: RecentTopic | null;
  /** True when this event had already been applied, or the snapshot did not move. */
  unchanged: boolean;
}

/**
 * Rebuilds one conversation's snapshot from the record.
 *
 * Bounded by construction: one task row, the newest message window, open cards and queued notes.
 * Nothing here scans the rest of the database, which is what keeps the cost of "what were we doing"
 * independent of how much history exists.
 */
export function refreshTopic(taskId: string, input: RefreshInput): RefreshResult {
  const store = db();
  const task = store.task(taskId);
  if (!task) return { topic: null, unchanged: false };
  const rootId = ROOT_OF(task);
  const inserted = handle()
    .query("INSERT OR IGNORE INTO recent_topic_event (event_id, topic_id, at) VALUES (?, ?, ?)")
    .run(input.eventId, `tp_${rootId}`, input.now ?? Date.now());
  if (inserted.changes === 0) {
    const existing = topicForRoot(rootId);
    return { topic: existing, unchanged: true };
  }
  const topicId = `tp_${rootId}`;
  const now = input.now ?? Date.now();
  const rows = substantiveRows(rootId, LIMITS.historyRows);
  const said = rows.filter((row) => row.author === "person" && row.kind !== "card" && row.delivery !== "suppressed");
  // A message withdrawn before it was ever delivered is not something the person decided: the note
  // never reached a turn. Excluded by its own note id, so a second message with the same words stands.
  const withdrawn = store.withdrawnBeforeDelivery(said);
  const personRows = said.filter((row) => !withdrawn.has(row.id));
  const hostRows = rows.filter((row) => row.author === "host" && row.kind === "report" && row.delivery !== "suppressed");
  const lastRow = rows.at(-1) ?? null;
  const projectId = (input.projectId ?? task.meta.project ?? "").slice(0, 80);
  const owner = input.owner ?? task.meta.owner ?? ownerId();
  // A conversation belongs to the person, not to the tab it was typed in: "Home" and a phone both
  // have to find it. A project conversation is scoped to the project instead, which is stricter.
  const scopeId = input.scopeId ?? (projectId ? projectScope(projectId) : personalScope(owner));
  const prior = readTopic(topicId);
  // A one-line question is not a piece of work worth remembering. A snapshot exists once there is an
  // answer to remember — a report row, or a finished task with a result — and not merely because
  // somebody typed something. Otherwise every throwaway message becomes a topic that later matches
  // unrelated questions, which is exactly how a memory starts lying.
  if (!prior && !hostRows.length && !(task.status === "done" && task.result)) {
    return { topic: null, unchanged: false };
  }
  // A task dispatched by the continuity path is a turn *inside* a subject the person already has, not a
  // new subject: its title is the question they asked ("为什么会这样？"). Remembering it as a topic
  // produced a phantom that later matched the phrase rather than anything that was discussed, and two
  // identical follow-ups then asked the person "which one?". The bound topic already recorded the
  // round; this turn adds nothing to it and invents nothing beside it.
  if (!prior && task.meta.continuityPath) return { topic: null, unchanged: false };

  // One timeline, ordered by the record. Two appends (worker rows, then person rows) put the person's
  // last word *after* a report that may be newer than it, so "the last thing said about this" was decided
  // by who spoke rather than by when — and the newest report won even when a correction came later.
  const picked: { row: { id: number; taskId: string | null }; finding: Finding }[] = [];
  for (const row of hostRows.slice(-3)) {
    const labelled = conclusionOf(row.text);
    const summary = labelled ?? substanceOf(row.text);
    if (!summary) continue;
    picked.push({
      row,
      finding: { text: summary, refs: [{ kind: "message", id: String(row.id), version: String(row.id) }], origin: "worker", basis: labelled ? "conclusion" : "line" },
    });
  }
  // A decision copied from the previous snapshot is kept unless every message it cites is a
  // withdrawn row — dropping one withdrawn correction must not take the earlier ones with it, and a
  // decision that cites nothing (older than this window) is left alone rather than guessed about.
  const decisions: TopicDecision[] = (prior?.decisions ?? []).filter((decision) => {
    const cited = decision.refs.filter((ref) => ref.kind === "message").map((ref) => Number(ref.id));
    if (!cited.length) return true;
    return cited.some((id) => !withdrawn.has(id));
  });
  const decidedRows = new Set(decisions.flatMap((decision) => decision.refs.map((ref) => ref.id)));
  // A correction inside the window is both the newest statement of the decision and a row the answer can
  // point at. It is recorded as a decision, so it never competes with a report for the "conclusion" slot.
  for (const row of personRows.slice(-4)) {
    const text = clip(row.text, LIMITS.finding);
    // A state change may be short ("改用 n=44"). The length floor exists to keep stray words out of the
    // findings, not to ignore a correction, so it applies only to sentences that change nothing.
    if (!text) continue;
    const changing = statesChange(text);
    if (!changing) continue;
    if (text.length < 4) continue;
    if (decidedRows.has(String(row.id))) continue;
    const refs: EvidenceRef[] = [{ kind: "message", id: String(row.id), version: String(row.id) }];
    // What it replaced is the last statement of the same subject — not simply the last row, and not an
    // acknowledgement (quoting one there names nothing).
    const supersedes = supersededBy(text, row.id, decisions, picked);
    decisions.push({ text, refs, ...(supersedes ? { supersedes } : {}) });
    decidedRows.add(String(row.id));
  }
  // What the person asserted outranks what a worker concluded: it is the one thing in this record
  // that cannot be re-derived from anywhere else.
  for (const row of personRows.slice(-2)) {
    const text = clip(row.text, LIMITS.finding);
    if (!text || text.length < 8) continue;
    if (statesChange(text)) continue;
    picked.push({
      row,
      finding: {
        text,
        refs: [{ kind: "message", id: String(row.id), version: String(row.id) }],
        origin: "person",
        basis: assertsState(text) ? "person" : "mention",
      },
    });
  }
  picked.sort((a, b) => a.row.id - b.row.id);
  // A report that repeats an earlier conclusion word for word is the same statement again, not new
  // evidence. Keeping both made the citation list three copies of one sentence — and, when the repeat
  // came after a correction, made the corrected-away figure look like the newest word on the subject.
  const seenConclusion = new Set<string>();
  const findings: Finding[] = picked
    .map((entry) => entry.finding)
    .filter((finding) => {
      if (finding.origin !== "worker") return true;
      const key = finding.text.trim().toLowerCase();
      if (seenConclusion.has(key)) return false;
      seenConclusion.add(key);
      return true;
    });

  // A report is only marked when every one of these holds: it was delivered as this conversation's
  // answer, the check compared that exact text (digest equal), it found a sample-size claim the record
  // does not support, and the person has not decided anything since. A later decision settles the
  // matter, so an old mark never outlives the correction that resolved it.
  const lastDecision = decisions.at(-1);
  const lastDecisionRow = lastDecision
    ? Math.max(0, ...lastDecision.refs.filter((ref) => ref.kind === "message").map((ref) => Number(ref.id) || 0))
    : 0;
  if (lastDecision) {
    for (const entry of picked) {
      const finding = entry.finding;
      if (finding.origin !== "worker") continue;
      if (entry.row.id <= lastDecisionRow) continue;
      if (sharedSubject(lastDecision.text, finding.text) < 2) continue;
      // The row's own delivery, not the task's newest result: one task can deliver several answers, and
      // a later one must not be read back onto an earlier row. A row with no delivery record is unknown.
      const seen = observationForReport(entry.row.taskId ?? "", entry.row.id);
      if (!seen || seen.verdict !== "conflict") continue;
      finding.unconfirmed = { current: seen.current, stated: seen.stated, runId: seen.runId ?? "" };
    }
  }

  const doneChild = store.children(rootId).filter((child) => isReportTask(child));
  const completed = [
    ...doneChild.slice(-4).map((child) => clip(`${child.title}（#${child.id} 已完成）`, 140)),
    ...(task.status === "done" ? [clip(`${task.title}（#${task.id} 已完成）`, 140)] : []),
  ];

  const pending: string[] = [];
  for (const note of store.notes(rootId, "queued").slice(0, 4)) pending.push(clip(note.text, 140));
  for (const card of store.cards({ taskId: rootId, open: true }).slice(0, 2)) pending.push(clip(card.title, 140));
  if (["blocked", "failed", "waiting_input", "waiting_approval", "needs_route", "paused"].includes(task.status)) {
    pending.push(clip(`${task.title}（#${task.id}：${task.status}）`, 140));
  }

  const artifacts: EvidenceRef[] = [];
  if (task.status === "done" && task.result) artifacts.push({ kind: "task", id: task.id, version: String(task.updatedAt) });

  const nextAction = pending[0] ?? (task.status === "done" ? undefined : clip(task.title, 140));
  const title = clip(task.title || (personRows.at(-1)?.text ?? task.goal), LIMITS.title);
  const aliases = dedupe([
    ...(prior?.aliases ?? []),
    ...(input.aliases ?? []),
  ]).slice(0, LIMITS.aliases);

  const topic: RecentTopic = {
    topicId,
    rootId,
    projectId,
    scopeId,
    owner,
    title,
    aliases,
    objective: clip(task.goal, LIMITS.objective),
    constraints: prior ? prior.constraints : [],
    findings: findings.slice(-LIMITS.findings),
    decisions: decisions.slice(-LIMITS.decisions),
    completed: dedupe(completed).slice(-LIMITS.completed),
    pending: dedupe(pending).slice(0, LIMITS.pending),
    nextAction,
    lastAnswer: task.status === "done" && task.result ? clip(task.result, LIMITS.lastAnswer) : prior?.lastAnswer,
    artifacts,
    status: task.status,
    lastActiveAt: activityOf(task, lastRow?.ts ?? null),
    asOf: now,
    pinned: prior?.pinned ?? false,
    revision: (prior?.revision ?? 0) + 1,
    sourceWatermark: lastRow ? `${lastRow.id}:${task.updatedAt}` : `0:${task.updatedAt}`,
    schemaVersion: TOPIC_SCHEMA_VERSION,
  };
  writeTopic(topic);
  return { topic, unchanged: false };
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

export function writeTopic(topic: RecentTopic): RecentTopic {
  handle()
    .query(
      `INSERT INTO recent_topic (topic_id, root_id, project_id, scope_id, owner, title, aliases, objective, constraints, findings, decisions, completed, pending, next_action, last_answer, artifacts, status, last_active_at, as_of, pinned, revision, source_watermark, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(topic_id) DO UPDATE SET
         root_id = excluded.root_id, project_id = excluded.project_id, scope_id = excluded.scope_id,
         owner = excluded.owner, title = excluded.title, aliases = excluded.aliases, objective = excluded.objective,
         constraints = excluded.constraints, findings = excluded.findings, decisions = excluded.decisions,
         completed = excluded.completed, pending = excluded.pending, next_action = excluded.next_action,
         last_answer = excluded.last_answer, artifacts = excluded.artifacts, status = excluded.status,
         last_active_at = excluded.last_active_at, as_of = excluded.as_of, pinned = excluded.pinned,
         revision = excluded.revision, source_watermark = excluded.source_watermark, schema_version = excluded.schema_version`,
    )
    .run(
      topic.topicId, topic.rootId, topic.projectId, topic.scopeId, topic.owner, topic.title,
      JSON.stringify(topic.aliases), topic.objective, JSON.stringify(topic.constraints),
      JSON.stringify(topic.findings), JSON.stringify(topic.decisions), JSON.stringify(topic.completed),
      JSON.stringify(topic.pending), topic.nextAction ?? null, topic.lastAnswer ?? null,
      JSON.stringify(topic.artifacts), topic.status, topic.lastActiveAt, topic.asOf,
      topic.pinned ? 1 : 0, topic.revision, topic.sourceWatermark, topic.schemaVersion,
    );
  for (const ref of allRefs(topic)) {
    handle()
      .query("INSERT OR REPLACE INTO recent_topic_ref (topic_id, kind, ref_id, version) VALUES (?, ?, ?, ?)")
      .run(topic.topicId, ref.kind, ref.id, ref.version);
  }
  return topic;
}

function allRefs(topic: RecentTopic): EvidenceRef[] {
  const refs: EvidenceRef[] = [
    ...topic.findings.flatMap((finding) => finding.refs),
    ...topic.decisions.flatMap((decision) => decision.refs),
    ...topic.artifacts,
  ];
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function readTopic(topicId: string): RecentTopic | null {
  const row = handle().query("SELECT * FROM recent_topic WHERE topic_id = ?").get(topicId) as TopicRow | null;
  return row ? toTopic(row) : null;
}

export function topicForRoot(rootId: string): RecentTopic | null {
  const row = handle().query("SELECT * FROM recent_topic WHERE root_id = ? ORDER BY as_of DESC LIMIT 1").get(rootId) as TopicRow | null;
  return row ? toTopic(row) : null;
}

export interface TopicQuery {
  /** Scopes this reader may see. Authorization runs before any ranking. */
  scopes: readonly string[];
  now?: number;
  limit?: number;
  /** Pinned, unfinished or waiting topics survive the 30-day horizon. Default true. */
  keepImportant?: boolean;
  /** Ignore the horizon entirely. Default false. */
  includeOld?: boolean;
}

/**
 * The newest topics a reader may see, bounded by `limit`.
 *
 * One indexed query. Nothing per-candidate happens here: scoring and matching run on this bounded
 * list, which is why ten times the history does not cost ten times the read.
 */
export function recentTopics(query: TopicQuery): RecentTopic[] {
  if (!query.scopes.length) return [];
  const now = query.now ?? Date.now();
  // A bounded window, not the whole table: 500 is enough for a person's recent subjects and small
  // enough that scoring them all is still cheap. The clamp is here rather than at the call sites so a
  // caller cannot accidentally ask for every row.
  const limit = Math.max(1, Math.min(query.limit ?? 12, 500));
  const marks = query.scopes.map(() => "?").join(", ");
  const horizon = query.includeOld ? 0 : now - TOPIC_WINDOWS.compressedMs;
  const keep = query.keepImportant === false ? 0 : 1;
  const rows = handle()
    .query(
      `SELECT * FROM recent_topic
        WHERE scope_id IN (${marks})
          AND (last_active_at >= ?
               OR (? = 1 AND (pinned = 1 OR status <> 'done' OR pending <> '[]')))
        ORDER BY pinned DESC, last_active_at DESC LIMIT ?`,
    )
    .all(...query.scopes, horizon, keep, limit) as TopicRow[];
  return rows.map((row) => retention(toTopic(row), now));
}

export type Retention = "full" | "compressed" | "expired";

/** How much of a snapshot is still shown by default, by its own activity time. */
export function retentionOf(topic: RecentTopic, now = Date.now()): Retention {
  const age = now - topic.lastActiveAt;
  if (age <= TOPIC_WINDOWS.fullMs) return "full";
  if (age <= TOPIC_WINDOWS.compressedMs) return "compressed";
  return "expired";
}

/**
 * Applies the retention window to a topic on the way out.
 *
 * Compressed is not deleted: the title, objective, decisions and the last two findings survive with
 * their references, and the answer says how old the reading is. Nothing is removed from the table,
 * because "we stopped showing it" and "we destroyed it" are different promises.
 */
export function retention(topic: RecentTopic, now = Date.now()): RecentTopic {
  const mode = retentionOf(topic, now);
  if (mode === "full") return topic;
  if (mode === "compressed") {
    return { ...topic, findings: topic.findings.slice(-2), completed: topic.completed.slice(-3), lastAnswer: undefined };
  }
  return { ...topic, findings: [], completed: [], lastAnswer: undefined, pending: topic.pending.slice(0, 2) };
}

/**
 * True when the snapshot still describes the record.
 *
 * A watermark of "newest row id : task.updatedAt" is cheap to check and catches the two ways a
 * snapshot goes wrong: new messages it never saw, and a task that finished after it was taken.
 */
export function verifyTopic(topic: RecentTopic): { verified: boolean; reason: string | null } {
  const store = db();
  const task = store.task(topic.rootId);
  if (!task) return { verified: false, reason: "the conversation is gone" };
  const rows = substantiveRows(topic.rootId, 1);
  const last = rows.at(-1);
  const expected = `${last?.id ?? 0}:${task.updatedAt}`;
  if (expected === topic.sourceWatermark) return { verified: true, reason: null };
  const [rowPart, taskPart] = topic.sourceWatermark.split(":");
  if (Number(rowPart) > (last?.id ?? 0)) return { verified: false, reason: "the snapshot is ahead of the record" };
  if (Number(taskPart) !== task.updatedAt) return { verified: false, reason: "the conversation changed after this reading" };
  return { verified: false, reason: "new messages arrived after this reading" };
}

const META = "recent_topic_meta";

export function topicMeta(key: string): string | null {
  const row = handle().query(`SELECT value FROM ${META} WHERE key = ?`).get(key) as { value: string } | null;
  return row?.value ?? null;
}

export function setTopicMeta(key: string, value: string): void {
  handle().query(`INSERT INTO ${META} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
}

/**
 * Backfill, one bounded batch per call.
 *
 * The first upgrade must not walk every conversation at startup, so the cursor lives in the database
 * and each call handles at most `limit` roots. A second call continues; the last one reports done.
 */
export function rebuildTopics(limit = 10, now = Date.now()): { built: number; done: boolean; cursor: string | null } {
  const batch = Math.max(1, Math.min(limit, 100));
  const cursor = topicMeta("backfill.cursor");
  const rows = handle()
    .query(
      `SELECT DISTINCT root_id AS id FROM tasks
        WHERE parent_id IS NULL AND (? IS NULL OR root_id > ?)
        ORDER BY root_id LIMIT ?`,
    )
    .all(cursor, cursor, batch) as { id: string }[];
  let built = 0;
  for (const row of rows) built += refreshTopic(row.id, { eventId: `backfill:${row.id}`, now }).topic ? 1 : 0;
  const last = rows.at(-1)?.id ?? null;
  if (last) setTopicMeta("backfill.cursor", last);
  const done = rows.length < batch;
  if (done) setTopicMeta("backfill.done", String(now));
  return { built, done, cursor: last };
}

/** Removes a topic and its references. The raw records it described are untouched. */
export function forgetTopic(topicId: string): boolean {
  const removed = handle().query("DELETE FROM recent_topic WHERE topic_id = ?").run(topicId).changes === 1;
  handle().query("DELETE FROM recent_topic_ref WHERE topic_id = ?").run(topicId);
  return removed;
}

export function forgetRoot(rootId: string): boolean {
  const topic = topicForRoot(rootId);
  return topic ? forgetTopic(topic.topicId) : false;
}

/** A person changed their mind: the new decision replaces the old one and records what it replaced. */
export function recordDecision(topicId: string, decision: TopicDecision): RecentTopic | null {
  const topic = readTopic(topicId);
  if (!topic) return null;
  const decisions = [...topic.decisions, decision].slice(-LIMITS.decisions);
  const next = { ...topic, decisions, revision: topic.revision + 1, asOf: Date.now() };
  writeTopic(next);
  return next;
}

export function pinTopic(topicId: string, pinned: boolean): RecentTopic | null {
  const topic = readTopic(topicId);
  if (!topic) return null;
  const next = { ...topic, pinned, revision: topic.revision + 1 };
  writeTopic(next);
  return next;
}

/**
 * One finding as a prompt reads it, with the mark when the record says it contradicts the decision.
 *
 * The words are untouched: a marked line still quotes the report exactly. What changes is that the line
 * cannot be read as the settled state — the figure in force is written beside it.
 */
function markFinding(finding: Finding): string {
  if (!finding.unconfirmed) return finding.text;
  const { current, stated } = finding.unconfirmed;
  const said = stated ? `本报告 ${stated}` : "本报告";
  const held = current ? `已定 ${current}` : "已定为另一值";
  return `${finding.text}（未确认：${said}，${held}）`;
}

/** The short-term block a lightweight turn may read. Bounded, dated, explicit about its age. */
export function topicBrief(topic: RecentTopic, now = Date.now()): string {
  const mode = retentionOf(topic, now);
  const ageH = Math.max(0, Math.round((now - topic.lastActiveAt) / 3_600_000));
  const age = ageH < 24 ? `${ageH}h ago` : `${Math.round(ageH / 24)}d ago`;
  const lines = [
    `TOPIC: ${topic.title}`,
    `OBJECTIVE: ${topic.objective || "not recorded"}`,
    `STATUS: ${topic.status} (last active ${age}; reading taken ${new Date(topic.asOf).toISOString()}, revision ${topic.revision}, retention ${mode})`,
    topic.completed.length ? `COMPLETED: ${topic.completed.join("; ")}` : "",
    topic.pending.length ? `PENDING: ${topic.pending.join("; ")}` : "",
    topic.decisions.length
      ? `DECISIONS: ${topic.decisions.map((d) => `${d.text}${d.supersedes ? ` (replaces ${d.supersedes})` : ""}`).join("; ")}`
      : "",
    topic.findings.length
      ? `FINDINGS (${topic.findings.map((f) => f.origin).join(", ")}): ${topic.findings.map((f) => markFinding(f)).join("; ")}`
      : "",
    topic.constraints.length ? `CONSTRAINTS: ${topic.constraints.join("; ")}` : "",
    topic.nextAction ? `NEXT: ${topic.nextAction}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

/** References a topic cites, for a UI or an evidence bundle. */
export function topicRefs(topicId: string): EvidenceRef[] {
  const rows = handle().query("SELECT kind, ref_id, version FROM recent_topic_ref WHERE topic_id = ?").all(topicId) as { kind: string; ref_id: string; version: string }[];
  return rows.map((row) => ({ kind: row.kind as EvidenceKind, id: row.ref_id, version: row.version }));
}

/** Column names of the snapshot table, for tests and for an upgrade check that must not guess. */
export function topicSchemaColumns(): string[] {
  const rows = handle().query("PRAGMA table_info(recent_topic)").all() as { name: string }[];
  return rows.map((row) => row.name);
}
/** The query plan behind `recentTopics`, so a test can prove the read is indexed and bounded. */
export function topicQueryPlan(query: TopicQuery): string[] {
  const marks = query.scopes.map(() => "?").join(", ");
  const rows = handle()
    .query(
      `EXPLAIN QUERY PLAN SELECT * FROM recent_topic WHERE scope_id IN (${marks}) ORDER BY last_active_at DESC LIMIT ?`,
    )
    .all(...query.scopes, Math.max(1, Math.min(query.limit ?? 12, 50))) as { detail: string }[];
  return rows.map((row) => row.detail);
}
/** A stable new topic id, for a topic created without a conversation (a person's own subject). */
export function newTopicId(): string {
  return `tp_${randomBytes(6).toString("hex")}`;
}
