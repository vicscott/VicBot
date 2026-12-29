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
  supersededRefs?: EvidenceRef[];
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
    // Round 9 wrote an internal object index into the alias list. It is not an alias: it never takes part in
    // matching, and it is dropped here rather than deleted from the row, so old snapshots heal on the next write.
    aliases: parse<string[]>(row.aliases, []).filter((alias) => !alias.startsWith("样本对象:")),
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
/**
 * The verbs that state a change of a quantity.
 *
 * One list, because two of them disagreeing is how a chain broke: the snapshot called `更正回 n=44` a
 * change and the retrieval layer did not, so the newest correction carried no relation. A directional
 * particle is required (`恢复为`, not `恢复`), so an ordinary sentence about resuming something is not
 * read as a correction.
 */
import { CHANGE_VERBS } from './change-verbs';
export { CHANGE_VERBS };

const CORRECTION = new RegExp(
  `(?:更正|改正|修正|换用|推翻|撤销|作废|不再用|${CHANGE_VERBS}|instead|correction|correct(?:ed)? to|change(?:d)? to|switch(?:ed)? to|revis(?:e|ed)|replaced? (?:by|with))`,
  "iu",
);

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
 * The analysis a sentence's sample size is about, when the sentence names one.
 *
 * "队列甲主分析样本量定为 n=44" is about 队列甲主分析; "决定：样本量更正为 n=46" names no analysis at all.
 * The distinction is what keeps two cohorts in one conversation from sharing a correction: a sentence
 * that names its subject may only replace the same subject, and a sentence that names none may only
 * replace something when there is one candidate to mean. Returning `null` is the honest answer for
 * "this does not say", and callers must not turn that into "the most recent one".
 */
/**
 * Words that frame a change but never name the thing changed.
 *
 * Peeling them from both ends is what keeps "再更正：改用 n=38" from being read as an analysis called
 * 更正: a correction that does not name its object must come out as `null`, because `null` is the only
 * honest answer for "this sentence does not say", and callers rely on it to keep ambiguity.
 *
 * Longer forms come first (`更正回` before `更正`, `改回到` before `改回`) because the alternation is
 * ordered: with the short form first, `更正回 n=48` left the single character `回` behind and that became
 * the name of an analysis — a decision attributed to an object nobody ever mentioned. The same list
 * carries the words of a *revocation* (`撤回刚才那句更正`, `刚才那句不算`, `撤销刚才的更正`): those sentences
 * also name no analysis, and leaving 撤回/那句 out invented a second analysis called 撤回刚才那句, which
 * turned every later answer into "which of these two analyses did you mean?".
 */
const SAMPLE_FILLER =
  "(?:更正回|修正回|改正回|改回到|调整回|回退到|改回|撤回|撤销|作废|取消|不算|刚才|方才|上一句|这一句|上面那句|前面那句|那句|这句|决定|已定|更正|修正|改正|换用|补充|另外|同时|再|又|并|并且|然后|改为|改用|改成|调整成|恢复为|恢复成|定为|确定为|设定为|样本量|例数|入组|纳入|收治|招募|随访|受试者|受试|患者|病例|总计|合计|共计|总共|共|我们|咱们|本次|这一版|上一版|这轮|目前|现在|先|按|为|是|的)";

export function sampleSubject(text: string): string | null {
  const token = /(?:样本量|例数|\bn\s*=)/u.exec(text);
  if (!token) return null;
  // The same clause, before the quantity token; a new sentence starts a new scope.
  // 的 is the one character that never distinguishes one analysis from another ("临床数据核查的入组"
  // and "临床数据核查入组" are the same object), so it is removed rather than compared.
  const head = text.slice(0, token.index).replace(/^[\s\S]*?[。！？；\n]/u, "").replace(/的/gu, "");
  const name = head
    .replace(new RegExp(`^(?:(?:${SAMPLE_FILLER})+|[\\s，,：:、])+`, "u"), "")
    .replace(new RegExp(`(?:(?:${SAMPLE_FILLER})+|[\\s，,：:、])+$`, "u"), "");
  if (!/[\u3400-\u9fffA-Za-z]/u.test(name)) return null;
  // A clause is not a name. "我记得现在样本量是 n=44" and "根据上一版样本量是 n=44" carry a pronoun or a
  // reporting verb, which means the sentence is talking about the figure rather than naming the analysis.
  if (/[我你他她它俺咱]|记得|以为|觉?得|认为|听说|根据|按照|其实|应该|可能|大概/u.test(name)) return null;
  // A labelled report is not an analysis: "**结论：** 当前主分析样本量是 n=44" names a claim, not an object.
  if (/[*#_>]|结论|建议|摘要|提示|说明|报告/u.test(name)) return null;
  // A name that runs on is a sentence that happened to run into the token.
  if (name.length > 24) return null;
  // Nor is a phrase that merely ends where the token begins: "补充记录第 40 条，与样本量无关" names a note,
  // not an analysis. Numbered items, note words and a trailing conjunction are all sentence furniture.
  if (/第\s*\d+\s*[条项行]|^记录|^备注|^附注|^说明|[与和及或跟而但并]$/u.test(name)) return null;
  return name.toLowerCase();
}

/**
 * Structured semantic reading of a question about a recorded decision.
 *
 * A caller that has already understood the question supplies the subject, the decision it is about,
 * and whether it asks for the earliest value or the revision history. Retrieval and recollection do
 * not guess those from a list of question phrases.
 */
export interface TopicQuestionHint {
  /** The analysis or subject the question names, in the record's spelling. */
  subject?: string | null;
  /** Which decision the question is about. */
  decision?: "sample" | "adjustment" | null;
  /** Asks for the first/earliest value. */
  initial?: boolean;
  /** Asks for the revision history or how many times a value changed. */
  history?: boolean;
}

/**
 * The analysis a question is about.
 *
 * A structured hint is authoritative: it is the semantic layer's reading of the question. Without
 * one, the same lexical parser that reads a statement reads the question; it does not strip a
 * hand-written list of asking phrases.
 */
export function askedSubject(question: string, hint?: TopicQuestionHint): string | null {
  const supplied = hint?.subject?.trim();
  // The record's own subject extraction removes the possessive particle; a supplied name does too.
  if (supplied) return supplied.split("的").join("").toLowerCase();
  return sampleSubject(question);
}

/**
 * Which analysis a decision belongs to, followed by message identity.
 *
 * A correction that names no analysis inherits its object from the statement it replaced, and that statement
 * may itself be a correction that names none ("44 → 46 → 48" is two hops). The walk is bounded, refuses
 * cycles, and returns null when the chain leaves the record — a gap said out loud, never a guess.
 */
export function sampleDecisionOwner(
  topic: RecentTopic,
  start: {
    text: string;
    supersedes?: string;
    refs: readonly EvidenceRef[];
    supersededRefs?: readonly EvidenceRef[];
  },
): string | null {
  const byRow = new Map<number, { text: string; supersedes?: string; supersededRefs?: readonly EvidenceRef[] }>();
  for (const entry of [...topic.decisions, ...topic.findings]) {
    for (const ref of entry.refs) if (ref.kind === "message") byRow.set(Number(ref.id) || 0, entry);
  }
  const visited = new Set<number>();
  let cursor: { text: string; supersedes?: string; supersededRefs?: readonly EvidenceRef[] } | undefined = start;
  for (let hop = 0; hop < 12 && cursor; hop += 1) {
    const named = sampleSubject(cursor.text);
    if (named) return named;
    if (cursor.supersedes) {
      const inherited = sampleSubject(cursor.supersedes);
      if (inherited) return inherited;
    }
    const id = Number(cursor.supersededRefs?.find((ref) => ref.kind === "message")?.id ?? 0);
    if (!id || visited.has(id)) return null;
    visited.add(id);
    cursor = byRow.get(id);
  }
  return null;
}

/**
 * The named analyses a snapshot carries a sample size for, in the order they appear.
 *
 * Only what the person said and decided counts. A model's report can contain the words of either analysis
 * ("当前主分析样本量是 n=44"), and reading a name out of it would invent a second analysis and turn an
 * ordinary question into an ambiguous one.
 */
export function sampleObjects(topic: RecentTopic): string[] {
  const seen: string[] = [];
  const personWords = [
    ...topic.decisions.map((decision) => decision.text),
    // A question that happens to carry the words "样本量" names nothing: it asks. Only an assertion can say
    // which analysis a conversation is about.
    // A question that happens to carry the words "样本量" names nothing: it asks. `assertsState` catches the
    // plain cases; a question with a trailing suffix ("…是多少？ #null:…") needs the marker checked anywhere.
    ...topic.findings
      .filter((finding) => finding.origin === "person" && assertsState(finding.text) && !/[?？]|是多少|多少|吗|呢/u.test(finding.text))
      .map((finding) => finding.text),
  ];
  for (const text of personWords) {
    const object = sampleSubject(text);
    if (object && !seen.includes(object)) seen.push(object);
  }
  return seen;
}

/**
 * Corrections that name no analysis while the snapshot carries more than one.
 *
 * They are kept in the record — the person said those words — and they are not the state of any
 * analysis. A caller that shows them must say so; a caller that compares figures must not use them.
 */
export function pendingSampleChanges(topic: RecentTopic): { text: string; refs: EvidenceRef[] }[] {
  return topic.findings
    .filter((finding) => finding.basis === "mention" && decisionSubject(finding.text) === "sample" && statesChange(finding.text))
    .map((finding) => ({ text: finding.text, refs: finding.refs }));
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
  namedBefore?: ReadonlyMap<number, Set<string>>,
  truncatedHistory = false,
): Pick<TopicDecision, "text" | "refs"> | undefined {
  const subject = decisionSubject(text);
  const candidates = [...decisions, ...picked
    .filter((entry) => entry.finding.basis !== "line" && entry.finding.basis !== "mention")
    .map((entry) => entry.finding)]
    .filter((entry) => messageNumber(entry) < rowId)
    .filter((entry) => !subject || !decisionSubject(entry.text) || decisionSubject(entry.text) === subject)
    .sort((a, b) => messageNumber(b) - messageNumber(a));
  // Which analysis this correction is about, and which analyses its candidates could be about.
  const named = sampleSubject(text);
  const objects = new Set(
    subject === "sample"
      ? candidates
          .filter((entry) => decisionSubject(entry.text) === "sample" && sharedSubject(entry.text, text) >= 2)
          .map((entry) => sampleSubject(entry.text))
          .filter((value): value is string => !!value)
      : [],
  );
  // A correction that names its analysis replaces only that one. A correction that names none is
  // ambiguous as soon as two analyses are candidates, and an ambiguous correction replaces nothing:
  // picking "the most recent" is how 队列乙 inherited a correction that belonged to 队列甲, and
  // retiring every candidate took away a decision the person never changed.
  const ambiguous = subject === "sample" && !named && objects.size >= 2;
  // An analysis named in the correction replaces that analysis, and an unnamed statement too when that
  // analysis is the only one in play: "样本量定为 n=44" then "主分析样本量更正为 n=46" are one object
  // spelled two ways. It never replaces a differently named analysis.
  // What was on the table when this correction was written. A correction that names nothing replaces a
  // statement of the single analysis that had been named by then; with two already named it replaces none,
  // and a candidate that arrived later is not a candidate at all.
  const priorNames = namedBefore?.get(rowId);
  const soleObject = (priorNames ? priorNames.size : objects.size) <= 1;
  const replaces = (entry: { text: string }): boolean => {
    if (subject && decisionSubject(entry.text) !== subject) return false;
    if (subject !== "sample") return true;
    const other = sampleSubject(entry.text);
    if (named) return other === named || (other === null && soleObject);
    if (truncatedHistory) return false;
    if (priorNames && priorNames.size === 1) return other === null || priorNames.has(other);
    if (priorNames && priorNames.size >= 2) return false;
    return !ambiguous;
  };
  const related = candidates.find((entry) => replaces(entry) && sharedSubject(entry.text, text) >= 2);
  // A later report may repeat the person's exact sample size. Retire the person's decision
  // in that case, or both the old and new values would remain active in the prompt.
  if (subject === "sample" && related && "origin" in related && related.origin === "worker") {
    const sample = (s: string) => /\bn\s*=\s*(\d+)(?![\d.]|,\d)/iu.exec(s)?.[1];
    const repeated = sample(related.text);
    const previous = candidates.find(entry => (!("origin" in entry) || entry.origin === "person") &&
      replaces(entry) && decisionSubject(entry.text) === "sample" && sharedSubject(entry.text, text) >= 2);
    if (repeated && previous && sample(previous.text) === repeated) return previous;
  }
  if (related) return related;
  if (/^(?:更正[：:]\s*)?(?:改用|改为|改成)\s*n\s*=\s*\d+[。.!！]?$/iu.test(text)) {
    const matches = candidates.filter((entry) => replaces(entry) && /\bn\s*=\s*\d/iu.test(entry.text));
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

function messageNumber(entry: Pick<TopicDecision, "refs">): number {
  return Number(entry.refs.find((ref) => ref.kind === "message")?.id ?? 0);
}

/** A shared project or analysis name alone cannot link two different research decisions. */
export function decisionSubject(text: string, hint?: TopicQuestionHint): "sample" | "adjustment" | undefined {
  if (hint?.decision !== undefined) return hint.decision ?? undefined;
  const sample = /样本量|例数|sample size|\bn\s*=\s*\d/iu.test(text);
  const adjustment = /多重(?:比较|检验|校正)|校正方法|校正模型|\b(?:BH|Holm|Bonferroni|FDR)\b|multiple (?:comparisons|testing)/iu.test(text);
  if (sample === adjustment) return undefined;
  return sample ? "sample" : "adjustment";
}

/** Whether the structured reading of the question asks for the revision history. */
export function asksDecisionHistory(_text: string, hint?: TopicQuestionHint): boolean {
  return hint?.history === true;
}

/** Whether the structured reading of the question asks for the earliest recorded value. */
export function asksInitialDecision(_text: string, hint?: TopicQuestionHint): boolean {
  return hint?.initial === true;
}

/** Reconstruct only for the selected, readable topic. Never write reconstructed rows back. */
export function recoverDecisionHistory(
  topic: RecentTopic, question: string, grant: { knowledge: boolean; scopes: readonly string[] } | undefined, now: number,
  hint?: TopicQuestionHint,
): RecentTopic {
  if (!grant?.knowledge || !grant.scopes.includes(topic.scopeId) || retentionOf(topic, now) === "expired" ||
      topic.decisions.length < LIMITS.decisions) return topic;
  const subject = hint?.decision !== undefined
    ? (hint.decision ?? undefined)
    : (sampleSubject(question) !== null ? "sample" : undefined);
  if (!subject) return topic;
  const known = topic.decisions.filter((d) => decisionSubject(d.text) === subject);
  const asksInitial = hint?.initial === true;
  const asksHistory = hint?.history === true;
  if (known.length && !asksInitial && !asksHistory) return topic;
  const rows = substantiveRows(topic.rootId, LIMITS.historyRows);
  if (String(rows.at(-1)?.id) !== topic.sourceWatermark.split(":")[0]) return topic;
  const withdrawn = db().withdrawnBeforeDelivery(rows);
  const chain: TopicDecision[] = [];
  for (const row of rows) {
    if (row.author !== "person" || row.kind !== "say" || row.delivery !== "sent" || withdrawn.has(row.id)) continue;
    const text = clip(row.text, LIMITS.finding);
    if (decisionSubject(text) !== subject || !assertsState(text)) continue;
    const initial = /^(?:决定|已定)[：:]/u.test(text);
    if (!initial && !statesChange(text)) continue;
    const refs: EvidenceRef[] = [{ kind: "message", id: String(row.id), version: String(row.id) }];
    const old = supersededBy(text, row.id, chain, []);
    if (chain.length && (!old || old !== chain.at(-1) || initial)) return topic;
    chain.push({ text, refs, ...(old ? { supersedes: old.text, supersededRefs: old.refs } : {}) });
  }
  if (!chain.length || !/^(?:决定|已定)[：:]/u.test(chain[0]!.text)) return topic;
  // A partially reconstructed chain must never roll back a newer decision in the snapshot.
  if (known.some((d) => !chain.some((item) => messageNumber(item) === messageNumber(d) && item.text === d.text))) return topic;
  return { ...topic, decisions: chain };
}

export function supersededMessageIds(decisions: readonly TopicDecision[]): Set<string> {
  return new Set(decisions.flatMap((d) => (d.supersededRefs ?? [])
    .filter((ref) => ref.kind === "message").map((ref) => ref.id)));
}

/** Do not promote a superseded row back into the list of active instructions. */
export function currentDecisions(decisions: readonly TopicDecision[]): TopicDecision[] {
  const replaced = supersededMessageIds(decisions);
  return decisions.filter((d) => !d.refs.some((ref) => ref.kind === "message" && replaced.has(ref.id)));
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
  // Two bounded reads, deliberately measured in different units.
  //
  // The display window is `LIMITS.historyRows` *rows* (40): what a reader is shown. The sample statements are
  // filtered in SQL and then bounded at `SAMPLE_HISTORY_LIMIT` *statements* (200) — bounding rows first meant a
  // conversation with many unrelated messages ran out of budget before reaching the sentence that decides an
  // answer. One row more than the limit is fetched, so "exactly at the limit" and "past it" are different
  // answers rather than the same one.
  const SAMPLE_HISTORY_LIMIT = 200;
  const rows = store.substantiveThread(rootId, LIMITS.historyRows);
  const fetchedSamples = store.sampleThread(rootId, SAMPLE_HISTORY_LIMIT + 1);
  const historyTruncated = fetchedSamples.length > SAMPLE_HISTORY_LIMIT;
  const historical = historyTruncated ? fetchedSamples.slice(1) : fetchedSamples;
  const said = rows.filter((row) => row.author === "person" && row.kind !== "card" && row.delivery !== "suppressed");
  // A message withdrawn before it was ever delivered is not something the person decided: the note
  // never reached a turn. Excluded by its own note id, so a second message with the same words stands.
  const withdrawn = store.withdrawnBeforeDelivery(said);
  const personRows = said.filter((row) => !withdrawn.has(row.id));
  // The snapshot this reading replaces, needed both for the decisions it carries and for the rows their
  // chains name — read once, before the chain is resolved.
  const prior = readTopic(topicId);
  /**
   * The conversation's own sample-size statements, read by identity from its record.
   *
   * The display window is 40 rows; attribution needs the row that *named* an analysis, which is often older.
   * Widening the window is the wrong answer ("invisible" is not "did not happen"), and so is relying on a
   * snapshot that happens to exist already: one refresh at the end of a long conversation must give the same
   * answer as a refresh after every message. So the statements are re-read from the task's own thread — same
   * task, delivered, not withdrawn — in a bounded query. `truncated` says the bound was reached, and a caller
   * must then refuse to attribute rather than conclude "there was only one".
   */
  const historyRows: ThreadRow[] = [];
  // The query is a superset (it has to allow for spacing variants); the same predicate the rest of the snapshot
  // uses decides which of those candidates is really a statement. The bound counted candidates, so the number of
  // verified statements can only be smaller — truncation is therefore never under-reported.
  const sampleStatements = historical.filter((row) => /样本量|例数|\bn\s*=/iu.test(row.text));
  // A withdrawn sample statement no longer says anything, and its name must not come back into matching or
  // output. It does leave a mark: "something about the sample size was said here and is gone", which is
  // enough to stop a later unnamed correction from being attributed on the strength of what remains.
  const withdrawnSamples = store.withdrawnBeforeDelivery(sampleStatements);
  for (const row of sampleStatements) if (!withdrawnSamples.has(row.id)) historyRows.push(row);
  const withdrawnBefore = (rowId: number): boolean => [...withdrawnSamples.keys()].some((id) => id < rowId);
  const truncated = historyTruncated;
  // A correction's chain names the statements it replaced, by row id; read those back too, so the text of a
  // replaced figure is available even when its row is older than everything above.
  const chainRows: ThreadRow[] = [];
  {
    const known = new Set([...personRows, ...historyRows].map((row) => row.id));
    for (const decision of prior?.decisions ?? []) {
      for (const ref of [...(decision.supersededRefs ?? []), ...decision.refs]) {
        const id = ref.kind === "message" ? Number(ref.id) || 0 : 0;
        if (!id || known.has(id)) continue;
        const row = store.threadRow(id);
        if (!row || row.taskId !== rootId || row.author !== "person" || row.kind === "card" || row.delivery !== "sent") continue;
        if (store.withdrawnBeforeDelivery([row]).has(row.id)) continue;
        known.add(id);
        chainRows.push(row);
      }
    }
  }
  /** Every statement this reading knows about, oldest first. */
  const statements = [...personRows, ...historyRows, ...chainRows].sort((left, right) => left.id - right.id);
  // The analyses this conversation states a sample size for.
  const objects = new Set<string>(
    statements.map((row) => sampleSubject(row.text)).filter((value): value is string => !!value),
  );
  // Which analyses were already named when each row was written. Attribution is *historical*: a correction
  // belongs to what was on the table at that moment. A cohort named afterwards cannot make an earlier
  // correction ambiguous, and one named later cannot be its object either.
  const namedBefore = new Map<number, Set<string>>();
  {
    const seen = new Set<string>();
    const timeline = statements
      .map((row) => ({ id: row.id, name: sampleSubject(row.text) as string | null }))
      .sort((left, right) => left.id - right.id);
    for (const row of timeline) {
      if (!namedBefore.has(row.id)) namedBefore.set(row.id, new Set(seen));
      if (row.name) seen.add(row.name);
    }
  }
  // Rows worth quoting: the row that named each analysis, and the rows a decision replaced. Bounded, because a
  // snapshot keeps eight findings and a quote must not push the actual conclusions out of it.
  const quoteRows: ThreadRow[] = [];
  {
    const pickedIds = new Set<number>();
    for (const row of statements) {
      const name = sampleSubject(row.text);
      if (!name) continue;
      const first = statements.find((entry) => sampleSubject(entry.text) === name);
      if (first && !pickedIds.has(first.id)) {
        pickedIds.add(first.id);
        if (!personRows.some((entry) => entry.id === first.id)) quoteRows.push(first);
      }
    }
    for (const row of chainRows) {
      if (pickedIds.has(row.id) || quoteRows.length >= 4) continue;
      pickedIds.add(row.id);
      quoteRows.push(row);
    }
  }
  const ambiguousSampleChange = (text: string, rowId: number): boolean => {
    if (decisionSubject(text) !== "sample" || sampleSubject(text) || !statesChange(text)) return false;
    const before = namedBefore.get(rowId)?.size ?? 0;
    // Two analyses were already on the table and the sentence names neither: it is not a state.
    // None was named yet, while the conversation does name some: it cannot be attributed either.
    // One was: this is that analysis's own correction, however many arrive later.
    // Nothing had been named yet. One analysis is named later in the conversation: this is that one's
    // correction however late the name arrives. Two or more: the sentence cannot be attributed, and calling
    // it unique would be the record inventing a fact.
    // The bound was reached, so "only one analysis had been named" may be an artefact of the read: refuse to
    // attribute rather than answer with the wrong object.
    if (truncated) return true;
    // Something about the sample size was said earlier and has since been withdrawn. What remains cannot prove
    // which analysis that sentence named, so this correction is not attributed by elimination.
    if (withdrawnBefore(rowId)) return true;
    return before >= 2 || (before === 0 && objects.size >= 2);
  };
  const rowNumberOf = (entry: { refs?: readonly { kind: string; id: string }[] }): number =>
    Number(entry.refs?.find((ref) => ref.kind === "message")?.id ?? 0);
  const hostRows = rows.filter((row) => row.author === "host" && row.kind === "report" && row.delivery !== "suppressed");
  const lastRow = rows.at(-1) ?? null;
  const projectId = (input.projectId ?? task.meta.project ?? "").slice(0, 80);
  const owner = input.owner ?? task.meta.owner ?? ownerId();
  // A conversation belongs to the person, not to the tab it was typed in: "Home" and a phone both
  // have to find it. A project conversation is scoped to the project instead, which is stricter.
  const scopeId = input.scopeId ?? (projectId ? projectScope(projectId) : personalScope(owner));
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
    // A snapshot taken before this rule existed may hold such a correction as a decision. Re-reading the
    // record demotes it, so an upgrade does not need a migration.
    // Only demote when this reading can see the row it came from; a decision whose row has fallen out of
    // the window is left as it was rather than re-interpreted from an incomplete history.
    const row = rowNumberOf(decision);
    if (row && namedBefore.has(row) && ambiguousSampleChange(decision.text, row)) return false;
    return cited.some((id) => !withdrawn.has(id));
  });
  // Keep the source of a superseded decision even when a progress note falls between the two.
  // Ordinary person findings below are limited to the last two messages.
  // The statements a correction may replace: anything the person asserted that states a count for a named
  // analysis, plus a labelled decision. The old test only recognised "样本量定为", so an opening phrased
  // "入组例数定为 n=46" was invisible as a target and its correction ended up attaching to nothing.
  const priorStatements = personRows.flatMap((row) => {
    const text = clip(row.text, LIMITS.finding);
    const statesCount = sampleSubject(text) !== null;
    if (!text || statesChange(text) || !assertsState(text) || !(statesCount || /^(?:决定|已定)[：:]/u.test(text))) return [];
    const finding: Finding = { text, origin: "person", basis: "person", refs: [{ kind: "message", id: String(row.id), version: String(row.id) }] };
    return [{row, finding}];
  });
  for (const decision of decisions) {
    if (decision.supersededRefs?.some((ref) => ref.kind === "message" && withdrawn.has(Number(ref.id)))) {
      delete decision.supersedes;
      delete decision.supersededRefs;
    }
  }
  // The opening statements are findings too: they are the person's own words about this analysis, and a
  // snapshot that only kept them as supersede candidates could not quote the figure it is asked for.
  // They join `picked` before the source list is built, so nothing is counted twice.
  // The rows that named an analysis, and the rows a decision replaced, are part of the record even when they
  // are older than the window: a reader has to be able to open the figure behind either.
  for (const row of quoteRows) {
    const text = clip(row.text, LIMITS.finding);
    if (!text) continue;
    picked.push({ row, finding: { text, refs: [{ kind: "message", id: String(row.id), version: String(row.id) }], origin: "person", basis: assertsState(text) ? "person" : "mention" } });
  }
  picked.push(...priorStatements);
  const sources = [...picked.filter((entry) => !entry.finding.unconfirmed)].sort((a, b) => a.row.id - b.row.id);
  const decidedRows = new Set(decisions.flatMap((decision) => decision.refs.map((ref) => ref.id)));
  // A correction inside the window is both the newest statement of the decision and a row the answer can
  // point at. It is recorded as a decision, so it never competes with a report for the "conclusion" slot.
  // Corrections are found in the conversation's own statements, not only in the last four visible rows: one
  // refresh after a long stretch of unrelated messages used to lose every correction written before them, so
  // the answer fell back to the opening figure. Bounded by the decisions the snapshot keeps.
  const changeRows = statements
    .filter((row) => {
      const text = clip(row.text, LIMITS.finding);
      return text.length >= 4 && statesChange(text);
    })
    .slice(-LIMITS.decisions);
  for (const row of changeRows) {
    const text = clip(row.text, LIMITS.finding);
    // A state change may be short ("改用 n=44"). The length floor exists to keep stray words out of the
    // findings, not to ignore a correction, so it applies only to sentences that change nothing.
    if (!text) continue;
    const changing = statesChange(text);
    if (!changing) continue;
    if (text.length < 4) continue;
    if (decidedRows.has(String(row.id))) continue;
    const refs: EvidenceRef[] = [{ kind: "message", id: String(row.id), version: String(row.id) }];
    if (ambiguousSampleChange(text, row.id)) {
      // Worth keeping, worth quoting, and not a state: nobody can tell which analysis it belongs to, so it
      // cannot answer for either. Stored as a mention, which every reader already treats that way.
      picked.push({ row, finding: { text, refs, origin: "person", basis: "mention" } });
      continue;
    }
    // What it replaced is the last statement of the same subject — not simply the last row, and not an
    // acknowledgement (quoting one there names nothing).
    const old = supersededBy(text, row.id, decisions, sources, namedBefore, truncated || withdrawnBefore(row.id));
    decisions.push({ text, refs, ...(old ? { supersedes: old.text, supersededRefs: old.refs } : {}) });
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
  const seenPersonRow = new Set<string>();
  const findings: Finding[] = picked
    .map((entry) => entry.finding)
    .filter((finding) => {
      // One statement is one finding, however many paths collected it.
      if (finding.origin === "person") {
        const key = `${finding.refs[0]?.id ?? ""}\u0000${finding.text}`;
        if (seenPersonRow.has(key)) return false;
        seenPersonRow.add(key);
      }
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
  ]).filter((alias) => !alias.startsWith("样本对象:")).slice(0, LIMITS.aliases);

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
  /** Optionally restrict an otherwise authorized read to one conversation. */
  onlyRoot?: string;
  /** Scopes this reader may see. Authorization runs before any ranking. */
  scopes: readonly string[];
  now?: number;
  limit?: number;
  /** Pinned, unfinished or waiting topics survive the 30-day horizon. Default true. */
  keepImportant?: boolean;
  /** Ignore the horizon entirely. Default false. */
  includeOld?: boolean;
}

// A task can move between projects before its snapshot is rebuilt. The old project must
// lose access immediately. This predicate only excludes stale rows, never grants a new scope.
export const TOPIC_PROJECT_MATCH = `NOT EXISTS (
  SELECT 1 FROM tasks AS owner_task WHERE owner_task.id = recent_topic.root_id
  AND COALESCE(json_extract(owner_task.data, '$.meta.project'), '') <> recent_topic.project_id
)`;

/** The newest topics a reader may see, bounded by the requested limit. */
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
        WHERE scope_id IN (${marks}) AND ${TOPIC_PROJECT_MATCH}
          AND (? IS NULL OR root_id = ?)
          AND (last_active_at >= ?
               OR (? = 1 AND (pinned = 1 OR status <> 'done' OR pending <> '[]')))
        ORDER BY pinned DESC, last_active_at DESC LIMIT ?`,
    )
    .all(...query.scopes, query.onlyRoot ?? null, query.onlyRoot ?? null, horizon, keep, limit) as TopicRow[];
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
 *
 * It does not catch the third: a correction that was already read is withdrawn afterwards. Withdrawing a
 * pending note changes neither the newest row id nor the task, so the watermark still matched and the answer
 * kept giving the figure the person had just retracted as the decided value. The rows this reading cites are
 * therefore re-checked against the note they came from — bounded by the decisions the snapshot keeps, one
 * primary-key read each, and only after the cheap check has already said the record did not move.
 */
export function verifyTopic(topic: RecentTopic): { verified: boolean; reason: string | null } {
  const store = db();
  const task = store.task(topic.rootId);
  if (!task) return { verified: false, reason: "the conversation is gone" };
  const rows = substantiveRows(topic.rootId, 1);
  const last = rows.at(-1);
  const expected = `${last?.id ?? 0}:${task.updatedAt}`;
  if (expected !== topic.sourceWatermark) {
    const [rowPart, taskPart] = topic.sourceWatermark.split(":");
    if (Number(rowPart) > (last?.id ?? 0)) return { verified: false, reason: "the snapshot is ahead of the record" };
    if (Number(taskPart) !== task.updatedAt) return { verified: false, reason: "the conversation changed after this reading" };
    return { verified: false, reason: "new messages arrived after this reading" };
  }
  // Every row the reading rests on is a decision or the statement a decision replaced. A finding is a quote,
  // not the state, so a withdrawn quote does not falsify the value — the decision rows are what matter.
  const cited = topic.decisions.flatMap((decision) => [...decision.refs, ...(decision.supersededRefs ?? [])])
    .filter((ref) => ref.kind === "message")
    .map((ref) => store.threadRow(Number(ref.id) || 0))
    .filter((row): row is NonNullable<typeof row> => !!row);
  if (cited.length && store.withdrawnBeforeDelivery(cited).size) {
    return { verified: false, reason: "a message this reading rests on was withdrawn afterwards" };
  }
  return { verified: true, reason: null };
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
  // A correction that names no analysis cannot be briefed: whoever reads a brief has no way to tell which
  // analysis it belongs to, and a brief cannot ask which one was meant. It stays in the record and in a
  // direct answer that can say so; it is simply not an input.
  const pending = new Set(pendingSampleChanges(topic).map((item) => item.refs.find((ref) => ref.kind === "message")?.id));
  const briefed = topic.findings.filter((finding) => {
    const ref = finding.refs.find((item) => item.kind === "message");
    return !(ref && pending.has(ref.id) && finding.basis === "mention");
  });
  const ageH = Math.max(0, Math.round((now - topic.lastActiveAt) / 3_600_000));
  const age = ageH < 24 ? `${ageH}h ago` : `${Math.round(ageH / 24)}d ago`;
  const lines = [
    `TOPIC: ${topic.title}`,
    `OBJECTIVE: ${topic.objective || "not recorded"}`,
    `STATUS: ${topic.status} (last active ${age}; reading taken ${new Date(topic.asOf).toISOString()}, revision ${topic.revision}, retention ${mode})`,
    topic.completed.length ? `COMPLETED: ${topic.completed.join("; ")}` : "",
    topic.pending.length ? `PENDING: ${topic.pending.join("; ")}` : "",
    topic.decisions.length
      ? `DECISIONS: ${currentDecisions(topic.decisions).map((d) => `${d.text}${d.supersedes ? ` (replaces ${d.supersedes})` : ""}`).join("; ")}`
      : "",
    briefed.length
      ? `FINDINGS (${briefed.map((f) => f.origin).join(", ")}): ${briefed.map((f) => markFinding(f)).join("; ")}`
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
