/**
 * A query-time personal view assembled from records the caller already authorized.
 *
 * This module does not read a grant, open a store, call a model or write anything. It takes the
 * evidence and snapshot items that a personal answer already resolved and answers one discovery
 * question: what does the current record say when it is read across time and across records?
 *
 * The view keeps five distinctions instead of collapsing them into "known":
 *
 * - `explicit` is the person's own writing or confirmed statement;
 * - `observed` is something the record shows they did, such as saving a source;
 * - `derived` is a model or assistant conclusion, which is context and never their own statement;
 * - `uncertain` is a record whose own verification is proposed, unconfirmed, unknown or inferred;
 * - `contradicted` is disputed, rejected, superseded, or replaced by a later user correction.
 *
 * A correction supplied by the caller is authoritative. It is not matched to prose: `supersedes`
 * names record ids, so the caller must have already established the target. Without a target a
 * correction still stands first in its category; with one, the named records move to the separate
 * `contradicted` list rather than remaining current. No inferred fact is persisted and no
 * notification is scheduled.
 *
 * A resolution is the same idea for an open question: the caller states that one record answers
 * another and passes both ids. This reader applies it only when both records are current in the
 * authorized view, the answer is provably later, and the two do not name different projects; it
 * keeps the question's own wording, and never treats a later decision as an answer on its own.
 *
 * The view is deliberately conservative about repetition and boundaries. Rows that repeat the same
 * source excerpt, the same activity or the same item key are merged once and counted, and a
 * candidate that repeats an already selected verified paper identity is dropped. Associations are
 * built only between records whose own project scope agrees, so a note in one project never
 * supports a reading or a recommendation in another. A window comparison reports counts only; it
 * never claims that the person's view changed.
 *
 * The `brief` at the end is the bounded handoff for a later synthesis: selected exact excerpts,
 * selected candidate items, instructions and hard constraints. It is data for a caller that already
 * decided to synthesize; this module never starts that step.
 */
import type {
  PersonalEvidence,
  PersonalEvidenceAuthor,
  PersonalEvidenceBasis,
  PersonalEvidenceRecord,
  PersonalEvidenceVerification,
} from "./personal-evidence";
import { textTerms } from "./topic";
import type { AnswerIdentity, AnswerLanguage, ReadingActivity, SnapshotItem } from "./types";

export const PERSONAL_INSIGHT_MODES = [
  "timeline",
  "connections",
  "open-questions",
  "recap",
  "gaps",
  "recommendations",
] as const;

export type PersonalInsightMode = (typeof PERSONAL_INSIGHT_MODES)[number];

export const PERSONAL_INSIGHT_CATEGORIES = [
  "interest",
  "project",
  "opinion",
  "open-question",
  "decision",
] as const;

export type PersonalInsightCategory = (typeof PERSONAL_INSIGHT_CATEGORIES)[number];

export const PERSONAL_INSIGHT_STATUSES = [
  "explicit",
  "observed",
  "derived",
  "uncertain",
  "contradicted",
] as const;

export type PersonalInsightStatus = (typeof PERSONAL_INSIGHT_STATUSES)[number];

export type PersonalInsightBasis = PersonalEvidenceBasis;

export interface PersonalInsightLimits {
  /** Current facts returned. Default 24, clamped to 1..64. */
  facts?: number;
  /** Contradicted facts retained for audit. Default 8, clamped to 0..32. */
  contradictions?: number;
  /** Exact excerpts in the synthesis brief. Default 20, clamped to 0..48. */
  evidence?: number;
  /** Candidate items in the brief and recommendation list. Default 6, clamped to 0..12. */
  items?: number;
  /** Connection groups. Default 10, clamped to 0..24. */
  connections?: number;
  /** Gap entries. Default 12, clamped to 1..24. */
  gaps?: number;
  /** Characters per exact excerpt. Default 360, clamped to 80..1200. */
  excerptChars?: number;
  /** Total characters in the synthesis brief. Default 6000, clamped to 2400..16000. */
  briefChars?: number;
  /** Recap window in days. Default 30, clamped to 1..3650. */
  windowDays?: number;
  /** Window-comparison buckets. Default 8, clamped to 0..24. */
  changes?: number;
}

export interface PersonalInsightCorrection {
  /** Stable id for this correction in the live channel. */
  id: string;
  text: string;
  /** The bucket the correction belongs to. The caller already decided this. */
  category: PersonalInsightCategory;
  at?: number;
  /**
   * Record ids this correction replaces. Each id is an exact `PersonalEvidence.id`, an evidence id
   * carried by a fact, or a fact id. No text or title matching is performed.
   */
  supersedes?: readonly string[];
}

/** An inclusive window on the record's own timestamps; a missing side is open. */
export interface PersonalInsightWindow {
  from?: number | null;
  to?: number | null;
}

/**
 * A caller-established answer to an open question.
 *
 * Both values are record ids only. The caller, not this reader, decided that the later record
 * answers the earlier question; the reader verifies that both records are current in the authorized
 * view, that the answer's own timestamp is later, and that the two records do not name different
 * projects. Nothing is derived from either record's wording.
 */
export interface PersonalInsightResolution {
  /** Exact `PersonalEvidence.id`, evidence id carried by a fact, or fact id of the question. */
  questionId: string;
  /** Exact record id of the record that answers it. */
  resolvedBy: string;
}

export interface PersonalInsightInput {
  mode: PersonalInsightMode;
  /**
   * Records already authorized by the caller. Every item is treated as visible; this module never
   * widens or rechecks a grant. Passing an unauthorized record is a caller error.
   */
  evidence?: readonly PersonalEvidence[];
  /** Snapshot items already authorized by the caller. */
  items?: readonly SnapshotItem[];
  /** A correction established in the current conversation, if any. */
  corrections?: readonly PersonalInsightCorrection[];
  /** Caller-established answers to open questions in this view, if any. */
  resolutions?: readonly PersonalInsightResolution[];
  language?: AnswerLanguage;
  /** Clock for the recap window. Tests pass a fixed value; production defaults to now. */
  now?: number;
  /**
   * The window the person asked to review, in record timestamps. Missing sides fall back to
   * `now` and `limits.windowDays`; this reader never infers a range from prose.
   */
  window?: PersonalInsightWindow;
  limits?: PersonalInsightLimits;
}

export interface PersonalInsightFact {
  /** Stable record id. Correction facts use `correction:<id>`. */
  id: string;
  category: PersonalInsightCategory;
  status: PersonalInsightStatus;
  /** The record's own basis, retained even when the status is uncertain or contradicted. */
  basis: PersonalInsightBasis;
  /** An exact bounded excerpt from the record, never a generated summary. */
  text: string;
  at: number | null;
  /** Every input id that names this record, including exact duplicates merged into it. */
  evidenceIds: string[];
  itemKeys: string[];
  sources: string[];
  citations: string[];
  /** The project scope the record itself names, with the `proj:` prefix removed. */
  project: string | null;
  taskId?: string;
  ref?: string;
  record?: PersonalEvidenceRecord;
  author?: PersonalEvidenceAuthor;
  role?: string;
  verification?: PersonalEvidenceVerification;
  /** The correction that replaced this fact, when one did. */
  supersededBy?: string;
  /** The record that answers this open question, when the caller established one. */
  resolvedBy?: string;
  /** That answer's own timestamp, when it has one. */
  resolvedAt?: number | null;
  /** A machine-oriented reason for `uncertain` or `contradicted`, never a new personal fact. */
  reason?: string;
  /** True only for a fact created from `PersonalInsightCorrection`. */
  correction?: boolean;
}

export type PersonalInsightCategoryMap = Record<PersonalInsightCategory, PersonalInsightFact[]>;

export interface PersonalInsightTimelineEntry {
  /** UTC day, or null for records without a timestamp. */
  day: string | null;
  facts: PersonalInsightFact[];
}

export type PersonalInsightConnectionKind = "item" | "task" | "project" | "subject" | "paper";

export interface PersonalInsightConnection {
  id: string;
  kind: PersonalInsightConnectionKind;
  /** A title, record id, project id or identifier. It is diagnostic; a display layer may replace it. */
  label: string;
  factIds: string[];
  evidenceIds: string[];
  itemKeys: string[];
  sources: string[];
  /** The project scopes the linked records themselves name. Empty when every record is personal. */
  projects: string[];
  /** True only when at least two records support the association; one record is a citation, not a link. */
  sufficient: boolean;
  from: number | null;
  to: number | null;
}

export interface PersonalInsightRecap {
  from: number;
  to: number;
  days: number;
  /** Current facts inside the window, newest first. */
  facts: PersonalInsightFact[];
  sources: string[];
  itemKeys: string[];
  status: Record<PersonalInsightStatus, number>;
  category: Record<PersonalInsightCategory, number>;
}

export type PersonalInsightGapKind =
  | "no-records"
  | "derived-only"
  | "no-dated-records"
  | "uncertain"
  | "contradicted"
  | "recap-window-empty"
  | "no-open-questions"
  | "no-recommendation-candidates"
  | "correction-target-missing"
  | "project-without-explicit"
  | "project-question-unresolved"
  | "association-insufficient"
  | "resolution-target-missing"
  | "resolution-not-later"
  | "resolution-cross-project"
  | "previous-window-empty"
  | "duplicate-sources"
  | "truncated";

export interface PersonalInsightGap {
  kind: PersonalInsightGapKind;
  category?: PersonalInsightCategory;
  /** The project id the gap is about, when the record itself names one. */
  project?: string;
  /** A short explanation of the gap. It never says that a missing record is a negative fact. */
  detail: string;
  factIds: string[];
  evidenceIds: string[];
  /** Unresolved input ids, when the gap is about a correction or resolution target rather than a record. */
  refs?: string[];
}

export type PersonalInsightRecommendationReasonKind = "linked-record" | "shared-term" | "not-confirmed-read";

export interface PersonalInsightRecommendationReason {
  kind: PersonalInsightRecommendationReasonKind;
  factIds: string[];
  evidenceIds: string[];
  /** Literal terms shared with the candidate; empty for record links and reading gaps. */
  terms: string[];
}

export interface PersonalInsightRecommendation {
  itemKey: string;
  order: number;
  title: string;
  year: number | null;
  venue: string | null;
  identity: AnswerIdentity;
  state: SnapshotItem["state"];
  objectKind: SnapshotItem["objectKind"];
  scope: string;
  basis: PersonalInsightBasis;
  score: number;
  reasons: PersonalInsightRecommendationReason[];
  factIds: string[];
  evidenceIds: string[];
}

/** One open question and the later record the caller established as its answer. */
export interface PersonalInsightResolvedQuestion {
  question: PersonalInsightFact;
  resolvedBy: PersonalInsightFact;
  /** The answering record's own timestamp, when it has one. */
  at: number | null;
  /** Whole days between the two records; null when either record is undated. */
  days: number | null;
}

/** The unresolved and resolved questions a project's own records name. */
export interface PersonalInsightProjectQuestions {
  project: string;
  /** Open questions with no record that answers them, oldest first. */
  unresolved: PersonalInsightFact[];
  /** Questions with a caller-established answer, oldest first. */
  resolved: PersonalInsightResolvedQuestion[];
}

/**
 * A counts-only comparison between the requested window and the equally long earlier one.
 *
 * Counts compare records, never meanings: two buckets with different counts do not show that the
 * person changed their view, only that a different number of dated records was readable.
 */
export interface PersonalInsightChange {
  /** Stable `${project|*}/${category}` bucket key. */
  id: string;
  category: PersonalInsightCategory;
  project: string | null;
  /** Dated current records inside the requested window. */
  inside: number;
  /** Dated current records in the equally long window immediately before it. */
  previous: number;
  /** Earliest and latest inside timestamps, or null when the bucket has none. */
  firstAt: number | null;
  lastAt: number | null;
  /** Exact ids inside the window, newest first. */
  factIds: string[];
  /** Exact ids in the earlier window, newest first. */
  previousFactIds: string[];
}

export interface PersonalInsightBriefEvidence {
  id: string;
  factId: string;
  category: PersonalInsightCategory;
  status: PersonalInsightStatus;
  text: string;
  at: number | null;
  source: string;
  citations: string[];
}

export interface PersonalInsightBriefItem {
  key: string;
  order: number;
  title: string;
  year: number | null;
  venue: string | null;
  identity: AnswerIdentity;
  state: SnapshotItem["state"];
  objectKind: SnapshotItem["objectKind"];
  scope: string;
  activityKinds: string[];
  reasons: PersonalInsightRecommendationReason[];
}

/** An open question and the answering record, kept as two ids rather than merged prose. */
export interface PersonalInsightBriefResolution {
  questionId: string;
  resolvedBy: string;
  at: number | null;
  days: number | null;
}

export interface PersonalInsightBrief {
  mode: PersonalInsightMode;
  language: AnswerLanguage;
  objective: string;
  evidence: PersonalInsightBriefEvidence[];
  items: PersonalInsightBriefItem[];
  /** Gaps selected into the text, including the no-record scope when nothing was available. */
  gaps: PersonalInsightGap[];
  /** Connections selected into the text; each names its shared record, task, project or paper. */
  connections: PersonalInsightConnection[];
  /** Caller-established question/answer pairs selected into the open-questions text. */
  resolved: PersonalInsightBriefResolution[];
  /** Counts-only window comparison selected into the recap text; never a claim about a change. */
  changes: PersonalInsightChange[];
  instructions: string;
  constraints: string[];
  citations: string[];
  /** The ready text form of this brief, bounded by `limits.briefChars`. */
  text: string;
  chars: number;
}

export interface PersonalInsightCounts {
  facts: number;
  contradicted: number;
  corrections: number;
  /** Open questions with no caller-established answer in this view. */
  unresolved: number;
  /** Open questions with a caller-established, provably later answer. */
  resolved: number;
  /** Rows or candidate items removed as repeats of another record or paper identity. */
  duplicates: number;
  evidence: number;
  items: number;
  recommendations: number;
  connections: number;
  status: Record<PersonalInsightStatus, number>;
  category: Record<PersonalInsightCategory, number>;
}

/** Counts omitted only because a view or brief budget was reached. */
export interface PersonalInsightTruncated {
  facts: number;
  contradicted: number;
  evidence: number;
  /** Supported recommendation candidates beyond the item budget. */
  items: number;
  connections: number;
  /** Window-comparison buckets beyond `limits.changes`. */
  changes: number;
}

export interface PersonalInsightView {
  mode: PersonalInsightMode;
  language: AnswerLanguage;
  generatedAt: number;
  window: { from: number; to: number; days: number };
  /** The equally long window immediately before `window`; counts compare against it only. */
  previousWindow: { from: number; to: number; days: number };
  /**
   * The current view after corrections, ordered for the requested mode. Contradicted records are
   * separate so a caller cannot accidentally present a superseded statement as current.
   */
  facts: PersonalInsightFact[];
  /** Records excluded from the current view but kept for audit. */
  contradicted: PersonalInsightFact[];
  /** Current correction facts, newest first. */
  corrections: PersonalInsightFact[];
  byCategory: PersonalInsightCategoryMap;
  timeline: PersonalInsightTimelineEntry[];
  connections: PersonalInsightConnection[];
  /** Open questions with no caller-established answer. */
  openQuestions: PersonalInsightFact[];
  /** Questions the caller established as answered, each with its answering record. */
  resolvedQuestions: PersonalInsightResolvedQuestion[];
  /** Questions grouped by the project their own records name, with unresolved ones first. */
  projectQuestions: PersonalInsightProjectQuestions[];
  /** Counts-only comparison between this window and the previous one. */
  changes: PersonalInsightChange[];
  recap: PersonalInsightRecap;
  gaps: PersonalInsightGap[];
  recommendations: PersonalInsightRecommendation[];
  brief: PersonalInsightBrief;
  counts: PersonalInsightCounts;
  truncated: PersonalInsightTruncated;
}

const DAY_MS = 86_400_000;
const DEFAULT_LIMITS = {
  facts: 24,
  contradictions: 8,
  evidence: 20,
  items: 6,
  connections: 10,
  gaps: 12,
  excerptChars: 360,
  briefChars: 6000,
  windowDays: 30,
  changes: 8,
} as const;

const DISPUTED: ReadonlySet<PersonalEvidenceVerification> = new Set(["disputed", "rejected", "superseded"]);
const UNCERTAIN: ReadonlySet<PersonalEvidenceVerification> = new Set([
  "proposed",
  "unconfirmed",
  "unknown",
  "inferred",
]);

const STATUS_RANK: Record<PersonalInsightStatus, number> = {
  explicit: 5,
  observed: 4,
  derived: 3,
  uncertain: 2,
  contradicted: 1,
};

const BASIS_RANK: Record<PersonalInsightBasis, number> = { explicit: 3, observed: 2, derived: 1 };

const CATEGORY_LABEL: Record<PersonalInsightCategory, { zh: string; en: string }> = {
  interest: { zh: "兴趣", en: "interest" },
  project: { zh: "项目", en: "project" },
  opinion: { zh: "看法", en: "opinion" },
  "open-question": { zh: "未决问题", en: "open question" },
  decision: { zh: "决定", en: "decision" },
};

const OBJECTIVE: Record<PersonalInsightMode, { zh: string; en: string }> = {
  timeline: {
    zh: "把选中的个人记录按记录时间排列，并标出每条记录的来源和证据状态。",
    en: "Place the selected personal records on their recorded timeline and mark each source and evidence status.",
  },
  connections: {
    zh: "只根据共享记录、任务或项目说明联系；共同出现不证明因果或个人偏好。",
    en: "Explain only the link shown by a shared record, task or project; co-occurrence is not causality or preference.",
  },
  "open-questions": {
    zh: "只列出记录自身标为问题的条目，不替本人补充答案。",
    en: "List only records whose own metadata marks a question; do not answer for the person.",
  },
  recap: {
    zh: "只概括窗口内选中的记录，并把没有记录的窗口说成缺口，而不是没有发生。",
    en: "Summarize only the selected records in the window; an empty window is a gap, not evidence that nothing happened.",
  },
  gaps: {
    zh: "说明缺少哪种证据、哪些记录不确定或已被更正；不要把缺失写成否定事实。",
    en: "Name the kind of evidence missing and which records are uncertain or corrected; never turn a gap into a negative fact.",
  },
  recommendations: {
    zh: "只建议选中的候选资料，理由必须指向支持记录；不创建任务、消息或通知。",
    en: "Suggest only the selected candidate items, with reasons tied to supporting records; create no task, message or notification.",
  },
};

const MODE_RULE: Record<PersonalInsightMode, { zh: string; en: string }> = {
  timeline: {
    zh: "按时间先后叙述；没有时间的记录单独放在末尾，不要猜测时间。",
    en: "Follow chronological order; keep undated records at the end and do not guess a date.",
  },
  connections: {
    zh: "每条联系都指明共享的是记录、任务还是项目，不推断合作者、兴趣或因果关系。",
    en: "For each connection name whether the shared thing is a record, task or project; infer no collaborator, interest or causality.",
  },
  "open-questions": {
    zh: "保留问题原文；若记录没有答案，就明确说记录没有给出答案。之后若有决定记录，把它作为另一条记录引用；只有该记录明确回答这个问题时，才能说问题已解决。",
    en: "Keep each question's exact wording; when the record has no answer, say the record does not answer it. A later decision is another record; call the question resolved only when that record explicitly answers it.",
  },
  recap: {
    zh: "先写窗口和记录数量，再只使用选中摘录；不要把窗口外的事实带进来。",
    en: "State the window and record count first, then use only the selected excerpts; do not import facts from outside the window.",
  },
  gaps: {
    zh: "把不确定、矛盾、无时间和预算截断分开说明；没有授权记录不等于记录为空。",
    en: "Keep uncertainty, contradiction, missing time and budget truncation apart; no authorized record does not mean an empty record.",
  },
  recommendations: {
    zh: "把建议写成建议；保存、讨论、转发、助手读取或推荐都不等于本人已读。",
    en: "Phrase the output as suggestions; saving, discussing, forwarding, assistant access or an earlier recommendation is not personal reading.",
  },
};

function pick(language: AnswerLanguage, zh: string, en: string): string {
  return language === "zh" ? zh : en;
}

/** Flatten an excerpt without changing its words. */
function oneLine(value: unknown): string {
  if (typeof value !== "string") return "";
  let text = value.replaceAll("\r", " ").replaceAll("\n", " ").replaceAll("\t", " ").trim();
  while (text.includes("  ")) text = text.replaceAll("  ", " ");
  return text;
}

function clip(value: string, max: number): string {
  const text = oneLine(value);
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, number));
}

function timeOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function idCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function projectOf(scope: unknown): string | null {
  if (typeof scope !== "string" || !scope.startsWith("proj:")) return null;
  const id = scope.slice(5).trim();
  return id || null;
}

function normalizeIdentifier(kind: "doi" | "pmid" | "arxiv", value: unknown): string | null {
  if (typeof value !== "string") return null;
  let text = value.normalize("NFKC").trim().toLowerCase();
  if (kind === "doi") text = text.replace(/^https?:\/\/(?:dx\.)?doi\.org\//, "").replace(/^doi:\s*/, "");
  if (kind === "pmid") text = text.replace(/^pmid:\s*/, "");
  if (kind === "arxiv") text = text.replace(/^arxiv:\s*/, "").replace(/^https?:\/\/arxiv\.org\/abs\//, "");
  text = text.replace(/\/+$/, "");
  return text || null;
}

/**
 * The paper identities an item's own metadata states.
 *
 * Only a verified DOI/PMID/arXiv on the item, or an identifier the history reader already attached
 * to the original paper, counts. A title, a URL or an unverified identifier is not an identity:
 * two rows that merely look alike are not evidence that they are the same paper.
 */
function paperIdentitiesOfItem(item: SnapshotItem): string[] {
  const out: string[] = [];
  const identity = item.identity;
  if (identity && identity.verified === true) {
    const kind = identity.kind;
    if (kind === "doi" || kind === "pmid" || kind === "arxiv") {
      const value = normalizeIdentifier(kind, identity.value);
      if (value) out.push(`${kind}:${value}`);
    }
  }
  const paper = item.historyEvidence?.originalPaper;
  if (paper) {
    const doi = normalizeIdentifier("doi", paper.doi);
    if (doi) out.push(`doi:${doi}`);
    const pmid = normalizeIdentifier("pmid", paper.pmid);
    if (pmid) out.push(`pmid:${pmid}`);
    const arxiv = normalizeIdentifier("arxiv", paper.arxiv);
    if (arxiv) out.push(`arxiv:${arxiv}`);
  }
  return unique(out);
}

/**
 * Whether a record may support an item in the item's own scope. A record that names no project is
 * personal and global; a project record supports only the same project, never another project and
 * never the personal scope. This is the cross-project boundary, and it is a scope check, not a
 * similarity judgement.
 */
function supportsProject(recordProject: string | null, itemProject: string | null): boolean {
  return recordProject === null || recordProject === itemProject;
}

/** The identity of the same source excerpt, so a repeated input row is counted once. */
function duplicateSourceKey(evidence: PersonalEvidence): string | null {
  if (typeof evidence.record !== "string" || !evidence.record) return null;
  if (typeof evidence.ref !== "string" || !evidence.ref) return null;
  const text = oneLine(evidence.text);
  if (!text) return null;
  return `${evidence.record}\u0000${evidence.ref}\u0000${timeOf(evidence.at) ?? ""}\u0000${text}`;
}

/** Merge a repeated row into the record it repeats, keeping every id and the stronger status. */
function absorbDuplicateRow(target: PersonalInsightFact, incoming: PersonalInsightFact): void {
  for (const id of incoming.evidenceIds) if (!target.evidenceIds.includes(id)) target.evidenceIds.push(id);
  for (const key of incoming.itemKeys) if (!target.itemKeys.includes(key)) target.itemKeys.push(key);
  for (const source of incoming.sources) if (!target.sources.includes(source)) target.sources.push(source);
  for (const citation of incoming.citations) if (!target.citations.includes(citation)) target.citations.push(citation);
  if (STATUS_RANK[incoming.status] > STATUS_RANK[target.status]) {
    target.status = incoming.status;
    target.basis = incoming.basis;
    target.verification = incoming.verification;
    target.reason = incoming.reason;
  }
}

function dayOf(at: number | null): string | null {
  return at === null ? null : new Date(at).toISOString().slice(0, 10);
}

function modeOf(value: unknown): PersonalInsightMode {
  return typeof value === "string" && (PERSONAL_INSIGHT_MODES as readonly string[]).includes(value)
    ? value as PersonalInsightMode
    : "recap";
}

function categoryOf(value: unknown): PersonalInsightCategory | null {
  return typeof value === "string" && (PERSONAL_INSIGHT_CATEGORIES as readonly string[]).includes(value)
    ? value as PersonalInsightCategory
    : null;
}

function statusCounts(facts: readonly PersonalInsightFact[]): Record<PersonalInsightStatus, number> {
  const counts: Record<PersonalInsightStatus, number> = {
    explicit: 0,
    observed: 0,
    derived: 0,
    uncertain: 0,
    contradicted: 0,
  };
  for (const fact of facts) counts[fact.status] += 1;
  return counts;
}

function categoryCounts(facts: readonly PersonalInsightFact[]): Record<PersonalInsightCategory, number> {
  const counts: Record<PersonalInsightCategory, number> = {
    interest: 0,
    project: 0,
    opinion: 0,
    "open-question": 0,
    decision: 0,
  };
  for (const fact of facts) counts[fact.category] += 1;
  return counts;
}

function unique(values: Iterable<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * The category is a bucket chosen from the record's own kind, role and scope. It is not a reading of
 * the sentence: a question is one because the record says so, and the fallback bucket is interest for
 * a record that is the person's statement or an observed action.
 */
function categoryForEvidence(project: string | null, evidence: PersonalEvidence): PersonalInsightCategory {
  if (evidence.question === true || evidence.kind === "question" || evidence.role === "question") return "open-question";
  if (evidence.role === "decision") return "decision";
  if (evidence.kind === "opinion") return "opinion";
  if (project) return "project";
  return "interest";
}

function categoryForItem(item: SnapshotItem): PersonalInsightCategory {
  return projectOf(item.scope) ? "project" : "interest";
}

function statusOfEvidence(evidence: PersonalEvidence): PersonalInsightStatus {
  if (evidence.verification && DISPUTED.has(evidence.verification)) return "contradicted";
  if (evidence.verification && UNCERTAIN.has(evidence.verification)) return "uncertain";
  return evidence.basis;
}

function reasonOfStatus(status: PersonalInsightStatus, verification: PersonalEvidenceVerification | undefined): string | undefined {
  if (status === "uncertain") return verification ? `record verification is ${verification}` : "record verification is not confirmed";
  if (status === "contradicted") return verification ? `record verification is ${verification}` : "record is contradicted";
  return undefined;
}

/**
 * A record participates in the personal view only when its own metadata makes it the person's
 * statement, an activity, a question, or an assistant conclusion that asserts something. Reports,
 * task results and recommendations are useful elsewhere, but they are not personal facts.
 */
function participatesInPersonalView(evidence: PersonalEvidence): boolean {
  if (evidence.question === true || evidence.kind === "question" || evidence.role === "question") return true;
  if (evidence.kind === "recommendation") return false;
  if (evidence.basis === "observed" || evidence.kind === "activity" || evidence.activity || evidence.saved) return true;
  if (evidence.basis === "explicit") return true;
  return evidence.assertive === true;
}

function numericSuffix(value: string, prefix: string): number | null {
  if (!value.startsWith(prefix)) return null;
  const number = Number(value.slice(prefix.length));
  return Number.isInteger(number) && number > 0 ? number : null;
}

function messageCitation(language: AnswerLanguage, row: number): string {
  return pick(language, `消息 #${row}`, `message #${row}`);
}

function taskCitation(language: AnswerLanguage, id: string): string {
  return pick(language, `任务 ${id}`, `task ${id}`);
}

function evidenceCitations(evidence: PersonalEvidence, language: AnswerLanguage): string[] {
  const out: string[] = [];
  const row = evidence.row ?? numericSuffix(evidence.id, "message:");
  if (row !== null) out.push(messageCitation(language, row));
  if (evidence.record === "source" && evidence.ref) out.push(pick(language, `资料库 ${evidence.ref}`, `library ${evidence.ref}`));
  if (evidence.record === "note" && evidence.ref) out.push(pick(language, `笔记 ${evidence.ref}`, `note ${evidence.ref}`));
  if (evidence.record === "graph" && evidence.ref) out.push(pick(language, `知识 ${evidence.ref}`, `knowledge ${evidence.ref}`));
  if (evidence.record === "wiki" && evidence.ref) out.push(pick(language, `页面 ${evidence.ref}`, `page ${evidence.ref}`));
  if (evidence.record === "topic" && evidence.ref) out.push(pick(language, `主题 ${evidence.ref}`, `topic ${evidence.ref}`));
  if (evidence.record === "profile") out.push(pick(language, "个人设置", "profile"));
  if (evidence.taskId) out.push(taskCitation(language, evidence.taskId));
  return unique(out);
}

function activityCitations(item: SnapshotItem, activity: ReadingActivity, language: AnswerLanguage): string[] {
  const out: string[] = [];
  if (activity.row !== undefined && activity.row !== null) out.push(messageCitation(language, activity.row));
  if (activity.sourceId) out.push(pick(language, `资料库 ${activity.sourceId}`, `library ${activity.sourceId}`));
  if (activity.taskId) out.push(taskCitation(language, activity.taskId));
  if (!out.length) {
    const row = numericSuffix(activity.evidenceId, "message:");
    if (row !== null) out.push(messageCitation(language, row));
    const source = activity.evidenceId.startsWith("source:") ? activity.evidenceId.slice(7) : null;
    if (source) out.push(pick(language, `资料库 ${source}`, `library ${source}`));
  }
  return unique(out);
}

function correctionCitations(id: string, language: AnswerLanguage): string[] {
  return [pick(language, `更正 ${id}`, `correction ${id}`)];
}

function evidenceLinksItem(evidence: PersonalEvidence, item: SnapshotItem): boolean {
  // A record in one project never supports an item in another project, even when both happen to
  // name the same key. The same check keeps a project record out of the personal view.
  if (!supportsProject(projectOf(evidence.scope), projectOf(item.scope))) return false;
  if (evidence.id === item.key) return true;
  if (evidence.ref && evidence.ref === item.key) return true;
  if (evidence.taskId && item.activities.some((activity) => activity.taskId === evidence.taskId)) return true;
  for (const activity of item.activities) {
    if (!activity.sourceId) continue;
    if (evidence.ref === activity.sourceId) return true;
    if (evidence.id === `source:${activity.sourceId}`) return true;
  }
  return false;
}

function itemKeysForEvidence(evidence: PersonalEvidence, items: readonly SnapshotItem[]): string[] {
  const keys: string[] = [];
  for (const item of items) {
    if (item.key && evidenceLinksItem(evidence, item)) keys.push(item.key);
  }
  return unique(keys);
}

function evidenceFact(
  evidence: PersonalEvidence,
  items: readonly SnapshotItem[],
  excerptChars: number,
  language: AnswerLanguage,
): PersonalInsightFact | null {
  const text = clip(evidence.text, excerptChars);
  if (!text) return null;
  const project = projectOf(evidence.scope);
  const status = statusOfEvidence(evidence);
  const fact: PersonalInsightFact = {
    id: evidence.id,
    category: categoryForEvidence(project, evidence),
    status,
    basis: evidence.basis,
    text,
    at: timeOf(evidence.at),
    evidenceIds: [evidence.id],
    itemKeys: itemKeysForEvidence(evidence, items),
    sources: unique([evidence.source]),
    citations: evidenceCitations(evidence, language),
    project,
  };
  if (evidence.taskId) fact.taskId = evidence.taskId;
  if (evidence.ref) fact.ref = evidence.ref;
  if (evidence.record) fact.record = evidence.record;
  if (evidence.author) fact.author = evidence.author;
  if (evidence.role) fact.role = evidence.role;
  if (evidence.verification) fact.verification = evidence.verification;
  const reason = reasonOfStatus(status, evidence.verification);
  if (reason) fact.reason = reason;
  return fact;
}

function activityFact(
  item: SnapshotItem,
  activity: ReadingActivity,
  index: number,
  excerptChars: number,
  language: AnswerLanguage,
): PersonalInsightFact | null {
  const text = clip(activity.quote || item.title, excerptChars);
  if (!text) return null;
  const project = projectOf(item.scope);
  const fact: PersonalInsightFact = {
    id: `activity:${item.key}:${activity.evidenceId}:${index}`,
    category: categoryForItem(item),
    status: "observed",
    basis: "observed",
    text,
    at: timeOf(activity.at),
    evidenceIds: [activity.evidenceId],
    itemKeys: unique([item.key]),
    sources: unique([item.objectKind]),
    citations: activityCitations(item, activity, language),
    project,
    role: activity.kind,
  };
  if (activity.taskId) fact.taskId = activity.taskId;
  return fact;
}

function mergeFact(map: Map<string, PersonalInsightFact>, fact: PersonalInsightFact): void {
  const previous = map.get(fact.id);
  if (!previous || STATUS_RANK[fact.status] > STATUS_RANK[previous.status]) map.set(fact.id, fact);
}

interface RawFacts {
  facts: PersonalInsightFact[];
  /** Input rows merged into a record this view already had. */
  duplicates: number;
  /** Ids of the records that absorbed a duplicate row. */
  duplicateFactIds: string[];
}

function rawFacts(
  evidence: readonly PersonalEvidence[],
  items: readonly SnapshotItem[],
  excerptChars: number,
  language: AnswerLanguage,
): RawFacts {
  const facts = new Map<string, PersonalInsightFact>();
  const bySource = new Map<string, PersonalInsightFact>();
  const coveredEvidenceIds = new Set<string>();
  const duplicateFactIds: string[] = [];
  let duplicates = 0;
  for (const entry of evidence) {
    if (!entry || typeof entry.id !== "string" || !entry.id || typeof entry.text !== "string") continue;
    if (!participatesInPersonalView(entry)) continue;
    const fact = evidenceFact(entry, items, excerptChars, language);
    if (!fact) continue;
    const sourceKey = duplicateSourceKey(entry);
    const repeated = sourceKey ? bySource.get(sourceKey) : undefined;
    if (repeated) {
      const canonical = facts.get(repeated.id);
      if (canonical) absorbDuplicateRow(canonical, fact);
      if (!duplicateFactIds.includes(repeated.id)) duplicateFactIds.push(repeated.id);
      duplicates += 1;
      coveredEvidenceIds.add(entry.id);
      continue;
    }
    mergeFact(facts, fact);
    const kept = facts.get(fact.id) ?? fact;
    if (sourceKey) bySource.set(sourceKey, kept);
    coveredEvidenceIds.add(entry.id);
  }
  for (const item of items) {
    if (!item || typeof item.key !== "string" || !item.key || item.state === "withdrawn") continue;
    const seenActivities = new Set<string>();
    for (const [index, activity] of item.activities.entries()) {
      if (!activity || activity.actor !== "user" || !activity.evidenceId) continue;
      // The same evidence row recorded twice on one item is one activity, not two events.
      const activityKey = `${activity.kind}\u0000${activity.evidenceId}`;
      if (seenActivities.has(activityKey)) {
        duplicates += 1;
        continue;
      }
      seenActivities.add(activityKey);
      if (coveredEvidenceIds.has(activity.evidenceId)) continue;
      const fact = activityFact(item, activity, index, excerptChars, language);
      if (!fact) continue;
      mergeFact(facts, fact);
    }
  }
  return { facts: [...facts.values()], duplicates, duplicateFactIds: unique(duplicateFactIds) };
}

interface CorrectionEntry {
  fact: PersonalInsightFact;
  index: number;
  targets: readonly string[];
}

function correctionEntry(
  correction: PersonalInsightCorrection,
  index: number,
  excerptChars: number,
  language: AnswerLanguage,
): CorrectionEntry | null {
  if (!correction || typeof correction.id !== "string" || !correction.id) return null;
  const category = categoryOf(correction.category);
  const text = clip(correction.text, excerptChars);
  if (!category || !text) return null;
  const id = correction.id.startsWith("correction:") ? correction.id : `correction:${correction.id}`;
  return {
    fact: {
      id,
      category,
      status: "explicit",
      basis: "explicit",
      text,
      at: timeOf(correction.at),
      evidenceIds: [id],
      itemKeys: [],
      sources: ["correction"],
      citations: correctionCitations(correction.id, language),
      project: null,
      role: "correction",
      correction: true,
    },
    index,
    targets: Array.isArray(correction.supersedes) ? correction.supersedes.filter((id): id is string => typeof id === "string" && !!id) : [],
  };
}

function correctionOrder(left: CorrectionEntry, right: CorrectionEntry): number {
  const leftAt = left.fact.at ?? Number.NEGATIVE_INFINITY;
  const rightAt = right.fact.at ?? Number.NEGATIVE_INFINITY;
  if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1;
  return left.index - right.index;
}

/**
 * Resolve explicit correction targets and move the replaced records out of the current view.
 * Names are ids only. If several corrections name the same record, the latest correction wins and
 * earlier corrections for that record also become contradicted.
 */
function applyCorrections(entries: readonly CorrectionEntry[], facts: readonly PersonalInsightFact[]): string[] {
  if (!entries.length) return [];
  const ordered = [...entries].sort(correctionOrder);
  const byId = new Map<string, PersonalInsightFact>();
  for (const fact of facts) byId.set(fact.id, fact);
  for (const entry of ordered) byId.set(entry.fact.id, entry.fact);
  const byEvidenceId = new Map<string, string[]>();
  for (const fact of byId.values()) {
    for (const evidenceId of fact.evidenceIds) {
      const list = byEvidenceId.get(evidenceId) ?? [];
      if (!list.includes(fact.id)) list.push(fact.id);
      byEvidenceId.set(evidenceId, list);
    }
  }
  const resolve = (name: string): string[] => {
    const found = new Set<string>();
    if (byId.has(name)) found.add(name);
    if (!name.startsWith("correction:") && byId.has(`correction:${name}`)) found.add(`correction:${name}`);
    for (const id of byEvidenceId.get(name) ?? []) found.add(id);
    return [...found];
  };
  const resolved = new Map<string, string[]>();
  const missing: string[] = [];
  for (const entry of ordered) {
    const targets = new Set<string>();
    for (const name of entry.targets) {
      const ids = resolve(name);
      if (!ids.length) {
        missing.push(name);
        continue;
      }
      for (const id of ids) if (id !== entry.fact.id) targets.add(id);
    }
    resolved.set(entry.fact.id, [...targets]);
  }
  const winners = new Map<string, CorrectionEntry>();
  const targeting = new Map<string, CorrectionEntry[]>();
  for (const entry of ordered) {
    for (const target of resolved.get(entry.fact.id) ?? []) {
      winners.set(target, entry);
      const list = targeting.get(target) ?? [];
      list.push(entry);
      targeting.set(target, list);
    }
  }
  const supersede = (fact: PersonalInsightFact, correction: CorrectionEntry): void => {
    if (fact.id === correction.fact.id) return;
    fact.status = "contradicted";
    fact.supersededBy = correction.fact.id;
    fact.reason = `superseded by user correction ${correction.fact.id}`;
  };
  for (const [target, winner] of winners) {
    const fact = byId.get(target);
    if (fact) supersede(fact, winner);
    const corrections = targeting.get(target) ?? [];
    for (const earlier of corrections) if (earlier !== winner) supersede(earlier.fact, winner);
  }
  return unique(missing);
}

function compareFactPrecedence(left: PersonalInsightFact, right: PersonalInsightFact): number {
  if (Boolean(left.correction) !== Boolean(right.correction)) return left.correction ? -1 : 1;
  const rank = STATUS_RANK[right.status] - STATUS_RANK[left.status];
  if (rank !== 0) return rank;
  const leftAt = left.at ?? Number.NEGATIVE_INFINITY;
  const rightAt = right.at ?? Number.NEGATIVE_INFINITY;
  if (leftAt !== rightAt) return leftAt > rightAt ? -1 : 1;
  return idCompare(left.id, right.id);
}

function daysBetween(from: number | null, to: number | null): number | null {
  if (from === null || to === null) return null;
  return Math.max(0, Math.floor((to - from) / DAY_MS));
}

interface ResolutionPair {
  question: PersonalInsightFact;
  answer: PersonalInsightFact;
}

interface ResolutionOutcome {
  pairs: ResolutionPair[];
  /** Names that did not resolve to a current record of the required kind. */
  missing: string[];
  /** Answers that cannot be shown to come after the question they claim to answer. */
  notLater: string[];
  /** Answers that belong to a different project than the question they claim to answer. */
  crossProject: string[];
}

/**
 * Apply caller-established answers. A resolution is accepted only when both records are current in
 * this view, the question's own metadata marks it as a question, the answer's own timestamp is
 * later than the question's, and neither record imports another project's record into this one. An
 * undated pair cannot prove the order and is not accepted: the reader would otherwise be asserting
 * a sequence no record shows.
 */
function applyResolutions(
  resolutions: readonly PersonalInsightResolution[],
  facts: readonly PersonalInsightFact[],
): ResolutionOutcome {
  const missing: string[] = [];
  const notLater: string[] = [];
  const crossProject: string[] = [];
  const byId = new Map<string, PersonalInsightFact>();
  for (const fact of facts) byId.set(fact.id, fact);
  const byEvidence = new Map<string, PersonalInsightFact>();
  for (const fact of [...facts].sort(compareFactPrecedence)) {
    for (const id of fact.evidenceIds) if (!byEvidence.has(id)) byEvidence.set(id, fact);
  }
  const find = (name: string): PersonalInsightFact | null => byId.get(name) ?? byEvidence.get(name) ?? null;
  const accepted = new Map<string, { pair: ResolutionPair; at: number; index: number }>();
  let index = 0;
  for (const resolution of resolutions) {
    if (!resolution || typeof resolution.questionId !== "string" || typeof resolution.resolvedBy !== "string") continue;
    const questionName = resolution.questionId.trim();
    const answerName = resolution.resolvedBy.trim();
    if (!questionName || !answerName) continue;
    index += 1;
    const question = find(questionName);
    if (!question || question.category !== "open-question") {
      missing.push(questionName);
      continue;
    }
    const answer = find(answerName);
    if (!answer) {
      missing.push(answerName);
      continue;
    }
    if (answer.id === question.id || answer.at === null || question.at === null || answer.at < question.at) {
      notLater.push(answerName);
      continue;
    }
    // The same project boundary as every other association: two different projects never merge.
    if (question.project && answer.project && question.project !== answer.project) {
      crossProject.push(answerName);
      continue;
    }
    const previous = accepted.get(question.id);
    if (!previous || answer.at > previous.at || (answer.at === previous.at && index > previous.index)) {
      accepted.set(question.id, { pair: { question, answer }, at: answer.at, index });
    }
  }
  for (const entry of accepted.values()) {
    entry.pair.question.resolvedBy = entry.pair.answer.id;
    entry.pair.question.resolvedAt = entry.pair.answer.at;
  }
  const pairs = [...accepted.values()]
    .map((entry) => entry.pair)
    .sort((left, right) => compareFactPrecedence(left.question, right.question));
  return { pairs, missing: unique(missing), notLater: unique(notLater), crossProject: unique(crossProject) };
}

function projectQuestionsOf(
  questions: readonly PersonalInsightFact[],
  pairs: readonly ResolutionPair[],
): PersonalInsightProjectQuestions[] {
  const groups = new Map<string, PersonalInsightProjectQuestions>();
  const ensure = (project: string): PersonalInsightProjectQuestions => {
    const current = groups.get(project) ?? { project, unresolved: [], resolved: [] };
    groups.set(project, current);
    return current;
  };
  const resolvedIds = new Set(pairs.map((pair) => pair.question.id));
  for (const question of questions) {
    if (!question.project) continue;
    ensure(question.project);
  }
  for (const pair of pairs) {
    if (!pair.question.project) continue;
    ensure(pair.question.project).resolved.push({
      question: pair.question,
      resolvedBy: pair.answer,
      at: pair.answer.at,
      days: daysBetween(pair.question.at, pair.answer.at),
    });
  }
  const out: PersonalInsightProjectQuestions[] = [];
  for (const group of groups.values()) {
    group.unresolved = questions
      .filter((question) => question.project === group.project && !resolvedIds.has(question.id))
      .sort(compareFactPrecedence);
    group.resolved.sort((left, right) => compareFactPrecedence(left.question, right.question));
    if (group.unresolved.length || group.resolved.length) out.push(group);
  }
  return out.sort((left, right) => idCompare(left.project, right.project));
}

interface WindowComparison {
  previousWindow: { from: number; to: number; days: number };
  changes: PersonalInsightChange[];
  dropped: number;
}

/**
 * Count the dated current records in the requested window and in the equally long window just
 * before it. It reports counts and exact ids only: a different count is a difference in readable
 * records, never evidence that the person changed their view.
 */
function windowComparisonOf(
  facts: readonly PersonalInsightFact[],
  window: { from: number; to: number },
  days: number,
  limit: number,
): WindowComparison {
  const span = Math.max(1, window.to - window.from);
  const previousFrom = window.from - span;
  const previousTo = window.from - 1;
  interface Bucket {
    category: PersonalInsightCategory;
    project: string | null;
    inside: PersonalInsightFact[];
    previous: PersonalInsightFact[];
  }
  const buckets = new Map<string, Bucket>();
  for (const fact of facts) {
    if (fact.at === null) continue;
    const inside = fact.at >= window.from && fact.at <= window.to;
    const previous = fact.at >= previousFrom && fact.at <= previousTo;
    if (!inside && !previous) continue;
    const id = `${fact.project ?? "*"}/${fact.category}`;
    const bucket = buckets.get(id) ?? { category: fact.category, project: fact.project, inside: [], previous: [] };
    (inside ? bucket.inside : bucket.previous).push(fact);
    buckets.set(id, bucket);
  }
  const changes: PersonalInsightChange[] = [];
  for (const [id, bucket] of buckets) {
    if (!bucket.inside.length) continue;
    const inside = [...bucket.inside].sort((left, right) => (right.at ?? 0) - (left.at ?? 0) || idCompare(left.id, right.id));
    const previous = [...bucket.previous].sort((left, right) => (right.at ?? 0) - (left.at ?? 0) || idCompare(left.id, right.id));
    changes.push({
      id,
      category: bucket.category,
      project: bucket.project,
      inside: inside.length,
      previous: previous.length,
      firstAt: inside.at(-1)?.at ?? null,
      lastAt: inside[0]?.at ?? null,
      factIds: inside.map((fact) => fact.id),
      previousFactIds: previous.map((fact) => fact.id),
    });
  }
  changes.sort((left, right) => right.inside - left.inside || right.previous - left.previous || idCompare(left.id, right.id));
  return {
    previousWindow: { from: previousFrom, to: previousTo, days },
    changes: changes.slice(0, limit),
    dropped: Math.max(0, changes.length - limit),
  };
}

function compareTimeline(left: PersonalInsightFact, right: PersonalInsightFact): number {
  if (left.at === null && right.at !== null) return 1;
  if (left.at !== null && right.at === null) return -1;
  if (left.at !== null && right.at !== null && left.at !== right.at) return left.at - right.at;
  return compareFactPrecedence(left, right);
}

function linkedKeys(fact: PersonalInsightFact): number {
  return fact.itemKeys.length + (fact.taskId ? 1 : 0) + (fact.project ? 1 : 0) + (fact.ref ? 1 : 0);
}

function correctionFirst(left: PersonalInsightFact, right: PersonalInsightFact): number {
  if (Boolean(left.correction) !== Boolean(right.correction)) return left.correction ? -1 : 1;
  return 0;
}

function orderedForMode(facts: readonly PersonalInsightFact[], mode: PersonalInsightMode, from: number, to: number): PersonalInsightFact[] {
  const ordered = [...facts];
  switch (mode) {
    case "timeline":
      ordered.sort(compareTimeline);
      break;
    case "connections":
    case "recommendations":
      ordered.sort((left, right) => correctionFirst(left, right) || linkedKeys(right) - linkedKeys(left) || compareFactPrecedence(left, right));
      break;
    case "open-questions":
      ordered.sort((left, right) => {
        const corrected = correctionFirst(left, right);
        if (corrected !== 0) return corrected;
        const leftQuestion = left.category === "open-question" ? 1 : 0;
        const rightQuestion = right.category === "open-question" ? 1 : 0;
        return rightQuestion - leftQuestion || compareFactPrecedence(left, right);
      });
      break;
    case "gaps":
      ordered.sort((left, right) => {
        const corrected = correctionFirst(left, right);
        if (corrected !== 0) return corrected;
        const gapRank = (fact: PersonalInsightFact) => fact.status === "uncertain" ? 2 : fact.status === "derived" ? 1 : 0;
        return gapRank(right) - gapRank(left) || compareFactPrecedence(left, right);
      });
      break;
    case "recap":
      ordered.sort((left, right) => {
        const corrected = correctionFirst(left, right);
        if (corrected !== 0) return corrected;
        const leftInside = left.at !== null && left.at >= from && left.at <= to ? 1 : 0;
        const rightInside = right.at !== null && right.at >= from && right.at <= to ? 1 : 0;
        if (leftInside !== rightInside) return rightInside - leftInside;
        if (left.at !== null && right.at !== null && left.at !== right.at) return right.at - left.at;
        return compareFactPrecedence(left, right);
      });
      break;
    default:
      ordered.sort(compareFactPrecedence);
  }
  return ordered;
}

function selectCurrentFacts(
  ordered: readonly PersonalInsightFact[],
  corrections: readonly PersonalInsightFact[],
  limit: number,
): { facts: PersonalInsightFact[]; dropped: number } {
  const selected = new Map<string, PersonalInsightFact>();
  const correctionOrder = [...corrections].sort((left, right) => {
    const leftAt = left.at ?? Number.NEGATIVE_INFINITY;
    const rightAt = right.at ?? Number.NEGATIVE_INFINITY;
    return leftAt === rightAt ? idCompare(left.id, right.id) : rightAt - leftAt;
  });
  for (const fact of correctionOrder) {
    if (selected.size >= limit) break;
    selected.set(fact.id, fact);
  }
  for (const fact of ordered) {
    if (selected.size >= limit) break;
    if (!selected.has(fact.id)) selected.set(fact.id, fact);
  }
  return { facts: [...selected.values()], dropped: Math.max(0, ordered.length - selected.size) };
}

function timelineEntries(facts: readonly PersonalInsightFact[]): PersonalInsightTimelineEntry[] {
  const groups = new Map<string | null, PersonalInsightFact[]>();
  for (const fact of facts) {
    const day = dayOf(fact.at);
    const list = groups.get(day) ?? [];
    list.push(fact);
    groups.set(day, list);
  }
  const keys = [...groups.keys()].sort((left, right) => {
    if (left === null) return 1;
    if (right === null) return -1;
    return idCompare(left, right);
  });
  return keys.map((day) => ({
    day,
    facts: (groups.get(day) ?? []).sort(compareFactPrecedence),
  }));
}

function emptyCategoryMap(): PersonalInsightCategoryMap {
  return {
    interest: [],
    project: [],
    opinion: [],
    "open-question": [],
    decision: [],
  };
}

function categoryMap(facts: readonly PersonalInsightFact[]): PersonalInsightCategoryMap {
  const map = emptyCategoryMap();
  for (const fact of facts) map[fact.category].push(fact);
  return map;
}

function windowFacts(facts: readonly PersonalInsightFact[], from: number, to: number, limit: number): PersonalInsightFact[] {
  return facts
    .filter((fact) => fact.at !== null && fact.at >= from && fact.at <= to)
    .sort((left, right) => (right.at ?? 0) - (left.at ?? 0) || compareFactPrecedence(left, right))
    .slice(0, limit);
}

function recapOf(facts: readonly PersonalInsightFact[], from: number, to: number, days: number, limit: number): PersonalInsightRecap {
  const inside = windowFacts(facts, from, to, limit);
  return {
    from,
    to,
    days,
    facts: inside,
    sources: unique(inside.flatMap((fact) => fact.sources)),
    itemKeys: unique(inside.flatMap((fact) => fact.itemKeys)),
    status: statusCounts(inside),
    category: categoryCounts(inside),
  };
}

interface MutableConnection {
  id: string;
  kind: PersonalInsightConnectionKind;
  label: string;
  factIds: Set<string>;
  evidenceIds: Set<string>;
  itemKeys: Set<string>;
  sources: Set<string>;
  projects: Set<string>;
  from: number | null;
  to: number | null;
}

function addConnection(
  map: Map<string, MutableConnection>,
  key: string,
  kind: PersonalInsightConnectionKind,
  label: string,
  fact: PersonalInsightFact,
  project: string | null,
): void {
  const current = map.get(key) ?? {
    id: key,
    kind,
    label,
    factIds: new Set<string>(),
    evidenceIds: new Set<string>(),
    itemKeys: new Set<string>(),
    sources: new Set<string>(),
    projects: new Set<string>(),
    from: null,
    to: null,
  };
  current.factIds.add(fact.id);
  for (const id of fact.evidenceIds) current.evidenceIds.add(id);
  for (const id of fact.itemKeys) current.itemKeys.add(id);
  for (const source of fact.sources) current.sources.add(source);
  if (project) current.projects.add(project);
  if (fact.at !== null) {
    current.from = current.from === null ? fact.at : Math.min(current.from, fact.at);
    current.to = current.to === null ? fact.at : Math.max(current.to, fact.at);
  }
  map.set(key, current);
}

/**
 * The key of one association. Records that name a project are grouped only with records of the same
 * project, so a personal view can never merge two projects into one link. The project kind names the
 * project itself, so its key stays the plain project id.
 */
function connectionKey(kind: PersonalInsightConnectionKind, base: string, project: string | null): string {
  if (kind === "project") return `project:${base}`;
  return project ? `${kind}:${base}#${project}` : `${kind}:${base}`;
}

function connectionLabelForItem(item: SnapshotItem): string {
  return clip(item.title || item.key, 160);
}

function buildConnections(
  facts: readonly PersonalInsightFact[],
  items: readonly SnapshotItem[],
  limit: number,
): { connections: PersonalInsightConnection[]; dropped: number } {
  const itemsByKey = new Map(items.map((item) => [item.key, item]));
  const linkedRefs = new Set<string>();
  for (const item of items) {
    for (const activity of item.activities) if (activity.sourceId) linkedRefs.add(activity.sourceId);
  }
  const map = new Map<string, MutableConnection>();
  for (const fact of facts) {
    for (const itemKey of fact.itemKeys) {
      const item = itemsByKey.get(itemKey);
      addConnection(
        map,
        connectionKey("item", itemKey, fact.project),
        "item",
        item ? connectionLabelForItem(item) : itemKey,
        fact,
        fact.project,
      );
      if (!item) continue;
      // Cross-record paper association: one verified bibliographic identity groups the person's own
      // records about that paper across snapshot rows. It is an identity check, not a similarity one.
      for (const paper of paperIdentitiesOfItem(item)) {
        addConnection(map, connectionKey("paper", paper, fact.project), "paper", paper, fact, fact.project);
      }
    }
    if (fact.taskId) {
      addConnection(map, connectionKey("task", fact.taskId, fact.project), "task", fact.taskId, fact, fact.project);
    }
    if (fact.project) addConnection(map, connectionKey("project", fact.project, fact.project), "project", fact.project, fact, fact.project);
    if (fact.ref && !linkedRefs.has(fact.ref)) {
      addConnection(map, connectionKey("subject", fact.ref, fact.project), "subject", fact.ref, fact, fact.project);
    }
  }
  const all: PersonalInsightConnection[] = [];
  for (const connection of map.values()) {
    if (connection.kind === "subject" && connection.factIds.size < 2) continue;
    // A paper link needs a personal record and at least one other supporting record or row; one
    // record naming one item is a citation, not a cross-record association.
    if (connection.kind === "paper" && (connection.factIds.size === 0 || connection.factIds.size + connection.itemKeys.size < 2)) continue;
    all.push({
      id: connection.id,
      kind: connection.kind,
      label: connection.label,
      factIds: [...connection.factIds],
      evidenceIds: [...connection.evidenceIds],
      itemKeys: [...connection.itemKeys],
      sources: [...connection.sources],
      projects: [...connection.projects],
      sufficient: connection.factIds.size >= 2,
      from: connection.from,
      to: connection.to,
    });
  }
  all.sort((left, right) => {
    const score = right.factIds.length - left.factIds.length || right.itemKeys.length - left.itemKeys.length;
    if (score !== 0) return score;
    const leftAt = left.to ?? Number.NEGATIVE_INFINITY;
    const rightAt = right.to ?? Number.NEGATIVE_INFINITY;
    if (leftAt !== rightAt) return rightAt > leftAt ? 1 : -1;
    return idCompare(left.id, right.id);
  });
  return { connections: all.slice(0, limit), dropped: Math.max(0, all.length - limit) };
}

interface RecommendationCandidate {
  item: SnapshotItem;
  reasons: PersonalInsightRecommendationReason[];
  facts: PersonalInsightFact[];
  terms: string[];
  score: number;
}

function itemTerms(item: SnapshotItem): Set<string> {
  const values: string[] = [item.title, ...(item.aliases ?? []), item.venue ?? "", item.year === null || item.year === undefined ? "" : String(item.year)];
  for (const field of Object.values(item.fields ?? {})) if (field?.value) values.push(field.value);
  return new Set(textTerms(values.filter(Boolean).join(" ")));
}

function confirmedRead(item: SnapshotItem): boolean {
  return item.activities.some((activity) => activity.actor === "user" && activity.kind === "confirmed-read");
}

function strongestBasis(facts: readonly PersonalInsightFact[]): PersonalInsightBasis {
  let best: PersonalInsightBasis = "derived";
  for (const fact of facts) if (BASIS_RANK[fact.basis] > BASIS_RANK[best]) best = fact.basis;
  return best;
}

function strongTerm(terms: readonly string[]): boolean {
  return terms.some((term) => term.length >= 6) || terms.length >= 2;
}

/**
 * Candidate selection uses two deterministic supports only: a record the snapshot item explicitly
 * points at (id, source, task or item key), or literal token overlap with the item's own title,
 * aliases and field values. It never proposes a new work, a new interest or a new task.
 */
function recommendationCandidates(facts: readonly PersonalInsightFact[], items: readonly SnapshotItem[]): { candidates: RecommendationCandidate[]; duplicates: number } {
  const candidates: RecommendationCandidate[] = [];
  let duplicates = 0;
  for (const item of items) {
    if (!item || !item.key || item.state === "withdrawn" || item.objectKind === "recommendation") continue;
    if (confirmedRead(item)) continue;
    const itemProject = projectOf(item.scope);
    const terms = itemTerms(item);
    const linked: PersonalInsightFact[] = [];
    const shared: PersonalInsightFact[] = [];
    const sharedTerms = new Map<string, string[]>();
    for (const fact of facts) {
      // A record that names another project never supports this item. The boundary is checked
      // before any wording comparison so a shared word cannot cross a project either.
      if (!supportsProject(fact.project, itemProject)) continue;
      if (fact.itemKeys.includes(item.key)) {
        linked.push(fact);
        continue;
      }
      const overlap = [...new Set(textTerms(fact.text))].filter((term) => terms.has(term)).sort();
      if (!overlap.length) continue;
      if (!strongTerm(overlap)) continue;
      shared.push(fact);
      sharedTerms.set(fact.id, overlap.slice(0, 5));
    }
    if (!linked.length && !shared.length) continue;
    let score = 0;
    for (const fact of linked) score += 8 + STATUS_RANK[fact.status] * 2;
    for (const fact of shared) score += 1 + (sharedTerms.get(fact.id)?.length ?? 0) + Math.max(0, STATUS_RANK[fact.status] - 3);
    const linkedSupport = [...linked].sort(compareFactPrecedence).slice(0, 4);
    const sharedSupport = [...shared].sort(compareFactPrecedence).slice(0, 4);
    const reasons: PersonalInsightRecommendationReason[] = [];
    if (linkedSupport.length) {
      reasons.push({
        kind: "linked-record",
        factIds: unique(linkedSupport.map((fact) => fact.id)),
        evidenceIds: unique(linkedSupport.flatMap((fact) => fact.evidenceIds)).slice(0, 8),
        terms: [],
      });
    }
    if (sharedSupport.length) {
      reasons.push({
        kind: "shared-term",
        factIds: unique(sharedSupport.map((fact) => fact.id)),
        evidenceIds: unique(sharedSupport.flatMap((fact) => fact.evidenceIds)).slice(0, 8),
        terms: unique(sharedSupport.flatMap((fact) => sharedTerms.get(fact.id) ?? [])).slice(0, 5),
      });
    }
    if (!confirmedRead(item)) {
      reasons.push({ kind: "not-confirmed-read", factIds: [], evidenceIds: [], terms: [] });
      score += 1;
    }
    candidates.push({
      item,
      reasons,
      facts: [...linkedSupport, ...sharedSupport],
      terms: unique(sharedSupport.flatMap((fact) => sharedTerms.get(fact.id) ?? [])).slice(0, 5),
      score,
    });
  }
  candidates.sort((left, right) => right.score - left.score || left.item.order - right.item.order || idCompare(left.item.key, right.item.key));
  // Two snapshot rows that are the same verified paper are one suggestion, not two. The strongest
  // row is kept and every collapsed row is counted, so a caller never sees a paper recommended twice.
  const claimedPapers = new Set<string>();
  const kept: RecommendationCandidate[] = [];
  for (const candidate of candidates) {
    const papers = paperIdentitiesOfItem(candidate.item);
    if (papers.some((paper) => claimedPapers.has(paper))) {
      duplicates += 1;
      continue;
    }
    for (const paper of papers) claimedPapers.add(paper);
    kept.push(candidate);
  }
  return { candidates: kept, duplicates };
}

function recommendationsOf(
  facts: readonly PersonalInsightFact[],
  items: readonly SnapshotItem[],
  limit: number,
): { recommendations: PersonalInsightRecommendation[]; dropped: number; duplicates: number } {
  const { candidates, duplicates } = recommendationCandidates(facts, items);
  const selected = candidates.slice(0, limit);
  return {
    recommendations: selected.map(({ item, reasons, facts: supporting, score }) => ({
      itemKey: item.key,
      order: item.order,
      title: clip(item.title, 240),
      year: item.year ?? null,
      venue: item.venue ?? null,
      identity: item.identity,
      state: item.state,
      objectKind: item.objectKind,
      scope: item.scope,
      basis: strongestBasis(supporting),
      score,
      reasons,
      factIds: unique(supporting.map((fact) => fact.id)),
      evidenceIds: unique(supporting.flatMap((fact) => fact.evidenceIds)),
    })),
    dropped: Math.max(0, candidates.length - selected.length),
    duplicates,
  };
}

function gapDetail(kind: PersonalInsightGapKind, language: AnswerLanguage, category?: PersonalInsightCategory): string {
  const label = category ? CATEGORY_LABEL[category][language] : "";
  switch (kind) {
    case "no-records":
      return pick(language,
        "本次没有可用的已授权个人记录；这不代表记录为空或本人没有相关经历。",
        "No authorized personal record was available for this view; this does not establish an empty record or that nothing happened.");
    case "derived-only":
      return pick(language,
        `${label}目前只有推断记录，没有本人直接陈述或活动记录；推断不能当作个人事实。`,
        `The ${label} bucket currently has only derived records, with no explicit statement or observed activity; a derived record is not a personal fact.`);
    case "no-dated-records":
      return pick(language,
        "选中的记录没有时间字段，无法可靠放入时间线或回顾窗口。",
        "The selected records carry no timestamp, so they cannot be placed reliably on the timeline or in the recap window.");
    case "uncertain":
      return pick(language,
        "有记录未确认或来源推断，其状态必须保留为不确定。",
        "Some records are unconfirmed or inferred, and their status must stay uncertain.");
    case "contradicted":
      return pick(language,
        "有记录被本人更正或自身标记为争议；不要把更正前的说法当作当前事实。",
        "Some records were corrected by the person or marked disputed; do not present the pre-correction statement as current.");
    case "recap-window-empty":
      return pick(language,
        "所请求的回顾窗口内没有带时间的当前记录；这是窗口缺口，不代表没有发生事情。",
        "No current dated record falls inside the requested recap window; this is a window gap, not evidence that nothing happened.");
    case "no-open-questions":
      return pick(language,
        "所给记录中没有自身标为问题的条目；这不代表本人没有未决问题。",
        "No supplied record marks itself as a question; this does not establish that the person has no open questions.");
    case "no-recommendation-candidates":
      return pick(language,
        "没有候选资料同时具备本人记录中的支持依据；不据此推测新的兴趣。",
        "No candidate item had supporting evidence in the person's records; do not infer a new interest from this.");
    case "correction-target-missing":
      return pick(language,
        "本人更正指向的记录不在本次授权视图中，因此没有替换任何条目。",
        "A personal correction names a record that is not in this authorized view, so it replaced nothing here.");
    case "project-without-explicit":
      return pick(language,
        "该项目目前只有推断或非本人陈述的记录，没有本人直接陈述或本人活动；不能据此描述项目的个人立场。",
        "This project currently holds only derived or non-personal records, with no explicit statement or observed user activity; it does not describe the person's own position on the project.");
    case "project-question-unresolved":
      return pick(language,
        "该项目存在未解决的问题记录，且没有记录被本人或调用方标记为回答；这不代表项目被阻塞或问题会持续。",
        "This project holds open questions and no record was established as their answer; this does not mean the project is blocked or that a question will stay open.");
    case "association-insufficient":
      return pick(language,
        "所选联系都只有一条记录支持；单条记录是引用，不是跨记录关联。",
        "Every selected association is supported by a single record; one record is a citation, not a cross-record link.");
    case "resolution-target-missing":
      return pick(language,
        "某个已建立的回答指向本次视图中当前不存在的记录（已被替换或不在授权范围内），因此没有把它当作已解决。",
        "A caller-established answer names a record that is not current in this view (it was replaced or is outside the authorized scope), so the question was not treated as resolved.");
    case "resolution-not-later":
      return pick(language,
        "某个回答记录的自身时间不晚于它声称回答的问题（或缺少可比时间），因此没有标记为已解决。",
        "An answering record's own timestamp is not later than the question it claims to answer (or cannot be compared), so the question was not marked resolved.");
    case "resolution-cross-project":
      return pick(language,
        "某个回答记录属于另一个项目，因此没有跨项目把它当作该问题的回答。",
        "An answering record belongs to a different project, so it was not counted as an answer across the project boundary.");
    case "previous-window-empty":
      return pick(language,
        "紧接在本窗口之前的等长窗口内没有带日期的记录；当前记录的数量差异不能当作本人观点的变化。",
        "No dated record falls in the equally long window just before this one; a different count now is not evidence that the person's view changed.");
    case "duplicate-sources":
      return pick(language,
        "输入里重复了同一条记录（相同来源摘录或相同资料键），已合并为一条；不要把重复计数当作多条证据。",
        "The input repeated one record (the same source excerpt or the same item key), which was merged into one entry; do not count the repetition as several pieces of evidence.");
    case "truncated":
      return pick(language,
        "本次视图有固定预算，部分记录或候选被截断；不要声称已看到全部记录。",
        "This view has a fixed budget and omitted some records or candidates; do not claim the whole record was seen.");
  }
}

function gapFor(
  kind: PersonalInsightGapKind,
  language: AnswerLanguage,
  facts: readonly PersonalInsightFact[],
  category?: PersonalInsightCategory,
): PersonalInsightGap {
  const gap: PersonalInsightGap = {
    kind,
    detail: gapDetail(kind, language, category),
    factIds: unique(facts.map((fact) => fact.id)).slice(0, 12),
    evidenceIds: unique(facts.flatMap((fact) => fact.evidenceIds)).slice(0, 12),
  };
  if (category) gap.category = category;
  return gap;
}

function buildGaps(input: {
  mode: PersonalInsightMode;
  language: AnswerLanguage;
  current: readonly PersonalInsightFact[];
  contradicted: readonly PersonalInsightFact[];
  categories: PersonalInsightCategoryMap;
  recap: PersonalInsightRecap;
  openQuestions: readonly PersonalInsightFact[];
  projectQuestions: readonly PersonalInsightProjectQuestions[];
  connections: readonly PersonalInsightConnection[];
  changes: readonly PersonalInsightChange[];
  recommendations: readonly PersonalInsightRecommendation[];
  missingTargets: readonly string[];
  missingResolutions: readonly string[];
  notLaterResolutions: readonly string[];
  crossProjectResolutions: readonly string[];
  duplicateFactIds: readonly string[];
  /** Repeated input rows (same source excerpt or the same item key). */
  rowDuplicates: number;
  truncated: PersonalInsightTruncated;
  hasRecords: boolean;
  limit: number;
}): PersonalInsightGap[] {
  const gaps: PersonalInsightGap[] = [];
  if (!input.hasRecords) {
    gaps.push(gapFor("no-records", input.language, []));
  }
  for (const category of PERSONAL_INSIGHT_CATEGORIES) {
    const facts = input.categories[category];
    if (facts.length && !facts.some((fact) => fact.status === "explicit" || fact.status === "observed")) {
      gaps.push(gapFor("derived-only", input.language, facts, category));
    }
  }
  const all = [...input.current, ...input.contradicted];
  if (all.length && all.every((fact) => fact.at === null)) gaps.push(gapFor("no-dated-records", input.language, all));
  const uncertain = input.current.filter((fact) => fact.status === "uncertain");
  if (uncertain.length) gaps.push(gapFor("uncertain", input.language, uncertain));
  if (input.contradicted.length) gaps.push(gapFor("contradicted", input.language, input.contradicted));
  if (!input.recap.facts.length && all.some((fact) => fact.at !== null)) {
    gaps.push(gapFor("recap-window-empty", input.language, []));
  }
  // A project whose readable records are all inferred is a knowledge gap about that project, not
  // a statement about the project's own status.
  const projectFacts = new Map<string, PersonalInsightFact[]>();
  for (const fact of input.current) {
    if (!fact.project) continue;
    const list = projectFacts.get(fact.project) ?? [];
    list.push(fact);
    projectFacts.set(fact.project, list);
  }
  for (const project of [...projectFacts.keys()].sort(idCompare)) {
    const facts = projectFacts.get(project) ?? [];
    if (facts.some((fact) => fact.status === "explicit" || fact.status === "observed")) continue;
    const gap = gapFor("project-without-explicit", input.language, facts);
    gap.project = project;
    gaps.push(gap);
  }
  // Unresolved project questions are named only where the person asked for questions or gaps, so
  // a recommendation view is not crowded with the same warning.
  if (input.mode === "open-questions" || input.mode === "gaps") {
    for (const group of input.projectQuestions) {
      if (!group.unresolved.length) continue;
      const gap = gapFor("project-question-unresolved", input.language, group.unresolved);
      gap.project = group.project;
      gaps.push(gap);
    }
  }
  if (input.mode === "open-questions" && !input.openQuestions.length) {
    gaps.push(gapFor("no-open-questions", input.language, []));
  }
  if (input.mode === "recommendations" && !input.recommendations.length) {
    gaps.push(gapFor("no-recommendation-candidates", input.language, []));
  }
  if (input.mode === "connections" && input.connections.length && !input.connections.some((connection) => connection.sufficient)) {
    gaps.push(gapFor("association-insufficient", input.language, input.current));
  }
  if (input.missingTargets.length) {
    const gap = gapFor("correction-target-missing", input.language, []);
    gap.refs = input.missingTargets.slice(0, 12);
    gaps.push(gap);
  }
  if (input.missingResolutions.length) {
    const gap = gapFor("resolution-target-missing", input.language, []);
    gap.refs = input.missingResolutions.slice(0, 12);
    gaps.push(gap);
  }
  if (input.notLaterResolutions.length) {
    const gap = gapFor("resolution-not-later", input.language, []);
    gap.refs = input.notLaterResolutions.slice(0, 12);
    gaps.push(gap);
  }
  if (input.crossProjectResolutions.length) {
    const gap = gapFor("resolution-cross-project", input.language, []);
    gap.refs = input.crossProjectResolutions.slice(0, 12);
    gaps.push(gap);
  }
  const insideChanges = input.changes.length;
  if (insideChanges && input.changes.every((change) => change.previous === 0)) {
    gaps.push(gapFor("previous-window-empty", input.language, []));
  }
  if (input.rowDuplicates > 0) {
    const merged = input.current.filter((fact) => input.duplicateFactIds.includes(fact.id));
    const gap = gapFor("duplicate-sources", input.language, merged);
    if (!merged.length) gap.factIds = input.duplicateFactIds.slice(0, 12);
    gaps.push(gap);
  }
  const truncated = Object.values(input.truncated).some((count) => count > 0);
  if (truncated) gaps.push(gapFor("truncated", input.language, []));
  return gaps.slice(0, input.limit);
}

function briefInstructions(mode: PersonalInsightMode, language: AnswerLanguage): { instructions: string; constraints: string[]; objective: string } {
  const objective = OBJECTIVE[mode][language];
  const constraints = language === "zh" ? [
    "只使用下面给出的记录和候选；不得引入视图之外的事实。",
    "每项事实都保留 explicit、observed、derived、uncertain 或 contradicted 的状态。",
    "本人更正优先于被它替换的记录；不要恢复 contradicted 条目。",
    "推断、助手结论和推荐都不是本人陈述；保存、讨论、转发或助手读取都不是本人已读。",
    "已解决的问题保留原始问法；回答记录是另一条证据，不要把两者合成一个新事实。",
    "窗口计数只比较记录数量，不证明本人观点发生变化。",
    "不同项目的记录不得互相支持；项目记录只能用于同一个项目。",
    "不写长期记忆、不修改记录、不发送消息、不创建通知或任务。",
    "没有记录是缺口，不是否定事实；不要补造数量、日期、偏好或决定。",
  ] : [
    "Use only the records and candidates below; introduce no fact from outside this view.",
    "Keep every fact's status: explicit, observed, derived, uncertain or contradicted.",
    "A personal correction outranks the records it replaces; never restore a contradicted entry.",
    "An inference, assistant conclusion or recommendation is not the person's statement; saving, discussing, forwarding or assistant access is not personal reading.",
    "A resolved question keeps its own wording; the answering record is separate evidence, not a new merged fact.",
    "Window counts compare record counts only; they do not show that the person's view changed.",
    "Records from different projects never support one another; a project record applies only to the same project.",
    "Write no long-term memory, modify no record, send no message and create no notification or task.",
    "A missing record is a gap, not a negative fact; invent no count, date, preference or decision.",
  ];
  const instructions = [
    objective,
    MODE_RULE[mode][language],
    language === "zh"
      ? "回答时按类别和证据状态组织；每段只引用所选摘录的 id，并在需要时说明未决问题或缺口。"
      : "Organize the answer by category and evidence status; cite only the selected excerpt ids and name an open question or gap where one applies.",
  ].join("\n");
  return { instructions, constraints, objective };
}

function briefEvidenceOf(fact: PersonalInsightFact, excerptChars: number): PersonalInsightBriefEvidence {
  return {
    id: fact.evidenceIds[0] ?? fact.id,
    factId: fact.id,
    category: fact.category,
    status: fact.status,
    text: clip(fact.text, excerptChars),
    at: fact.at,
    source: fact.sources[0] ?? "record",
    citations: fact.citations,
  };
}

function briefItemOf(item: SnapshotItem, reasons: readonly PersonalInsightRecommendationReason[] = []): PersonalInsightBriefItem {
  return {
    key: item.key,
    order: item.order,
    title: clip(item.title, 240),
    year: item.year ?? null,
    venue: item.venue ?? null,
    identity: item.identity,
    state: item.state,
    objectKind: item.objectKind,
    scope: item.scope,
    activityKinds: unique(item.activities.map((activity) => activity.kind)).slice(0, 8),
    reasons: [...reasons],
  };
}

function briefItemsFor(
  mode: PersonalInsightMode,
  recommendations: readonly PersonalInsightRecommendation[],
  connections: readonly PersonalInsightConnection[],
  items: readonly SnapshotItem[],
  limit: number,
): PersonalInsightBriefItem[] {
  const byKey = new Map(items.map((item) => [item.key, item]));
  const out: PersonalInsightBriefItem[] = [];
  const seen = new Set<string>();
  const add = (key: string, reasons: readonly PersonalInsightRecommendationReason[] = []): void => {
    if (out.length >= limit || seen.has(key)) return;
    const item = byKey.get(key);
    if (!item) return;
    seen.add(key);
    out.push(briefItemOf(item, reasons));
  };
  if (mode === "recommendations") {
    for (const recommendation of recommendations) add(recommendation.itemKey, recommendation.reasons);
  } else if (mode === "connections") {
    for (const connection of connections) for (const key of connection.itemKeys) add(key);
  }
  return out;
}

function renderBrief(
  mode: PersonalInsightMode,
  language: AnswerLanguage,
  objective: string,
  instructions: string,
  constraints: readonly string[],
  evidence: readonly PersonalInsightBriefEvidence[],
  items: readonly PersonalInsightBriefItem[],
  gaps: readonly PersonalInsightGap[],
  connections: readonly PersonalInsightConnection[],
  resolved: readonly PersonalInsightBriefResolution[],
  changes: readonly PersonalInsightChange[],
  recapWindow: { from: number; to: number; days: number } | null,
  limit: number,
): {
  text: string;
  evidence: PersonalInsightBriefEvidence[];
  items: PersonalInsightBriefItem[];
  gaps: PersonalInsightGap[];
  connections: PersonalInsightConnection[];
  resolved: PersonalInsightBriefResolution[];
  changes: PersonalInsightChange[];
} {
  const header = [
    pick(language, "个人发现视图", "Personal discovery view"),
    `${pick(language, "模式", "Mode")}: ${mode}`,
    ...(recapWindow
      ? [`${pick(language, "回顾窗口", "Recap window")}: ${new Date(recapWindow.from).toISOString()} — ${new Date(recapWindow.to).toISOString()} (${recapWindow.days} ${pick(language, "天", "day(s)")})`]
      : []),
    `${pick(language, "目标", "Objective")}: ${objective}`,
    `${pick(language, "指引", "Instructions")}:`,
    instructions,
    `${pick(language, "硬性限制", "Hard constraints")}:`,
    ...constraints.map((constraint) => `- ${constraint}`),
    pick(language, "选中记录（原文摘录）", "Selected records (exact excerpts)") + ":",
  ];
  const lines = [...header];
  let used = header.join("\n").length;
  const pushLine = (line: string): boolean => {
    if (used + line.length + 1 > limit) return false;
    lines.push(line);
    used += line.length + 1;
    return true;
  };
  const selectedEvidence: PersonalInsightBriefEvidence[] = [];
  for (const entry of evidence) {
    const line = `[${entry.id}] ${entry.status}/${entry.category}${entry.at !== null ? ` @ ${new Date(entry.at).toISOString()}` : ""} — ${entry.text}`;
    if (!pushLine(line)) continue;
    selectedEvidence.push(entry);
  }
  const selectedGaps: PersonalInsightGap[] = [];
  if (gaps.length && pushLine(pick(language, "已知缺口", "Known gaps") + ":")) {
    for (const gap of gaps) {
      const line = `- ${gap.kind}${gap.category ? `/${gap.category}` : ""}: ${gap.detail}`;
      if (!pushLine(line)) break;
      selectedGaps.push(gap);
    }
  }
  const selectedResolved: PersonalInsightBriefResolution[] = [];
  if (resolved.length && pushLine(pick(language, "已解决的问题（问题 → 回答记录）", "Resolved questions (question → answering record)") + ":")) {
    for (const entry of resolved) {
      const days = entry.days === null ? "" : ` (${entry.days} ${pick(language, "天", "day(s)")})`;
      const line = `- ${entry.questionId} → ${entry.resolvedBy}${entry.at !== null ? ` @ ${new Date(entry.at).toISOString()}` : ""}${days}`;
      if (!pushLine(line)) break;
      selectedResolved.push(entry);
    }
  }
  const selectedChanges: PersonalInsightChange[] = [];
  if (changes.length && pushLine(pick(language, "窗口计数比较（不是观点变化）", "Window comparison (counts, not a change of view)") + ":")) {
    for (const change of changes) {
      const line = `- ${change.project ?? pick(language, "个人", "personal")}/${change.category}: ${pick(language, "本期", "inside")} ${change.inside}, ${pick(language, "上一窗口", "previous")} ${change.previous}`;
      if (!pushLine(line)) break;
      selectedChanges.push(change);
    }
  }
  const selectedConnections: PersonalInsightConnection[] = [];
  if (connections.length && pushLine(pick(language, "文献关联", "Linked records") + ":")) {
    for (const connection of connections) {
      const support = connection.sufficient ? "" : pick(language, "; 仅一条支持记录", "; single supporting record");
      const line = `- ${connection.kind}: ${connection.label} — ${pick(language, "事实", "facts")} ${connection.factIds.slice(0, 8).join(", ")}; ${pick(language, "记录", "records")} ${connection.evidenceIds.slice(0, 8).join(", ")}; ${pick(language, "资料", "items")} ${connection.itemKeys.slice(0, 8).join(", ")}${support}`;
      if (!pushLine(line)) break;
      selectedConnections.push(connection);
    }
  }
  const itemHeader = pick(language, "候选资料", "Candidate items") + ":";
  if (used + itemHeader.length + 1 <= limit) {
    lines.push(itemHeader);
    used += itemHeader.length + 1;
  }
  const selectedItems: PersonalInsightBriefItem[] = [];
  for (const item of items) {
    const reason = item.reasons.map((entry) => entry.kind === "linked-record"
      ? `linked ${entry.factIds.slice(0, 4).join(", ")}`
      : entry.kind === "shared-term"
        ? `shared ${entry.terms.slice(0, 4).join(", ")}`
        : "not confirmed read").join("; ");
    const line = `[${item.key}] ${item.title}${reason ? ` — ${reason}` : ""}`;
    if (!pushLine(line)) continue;
    selectedItems.push(item);
  }
  return {
    text: lines.join("\n"),
    evidence: selectedEvidence,
    items: selectedItems,
    gaps: selectedGaps,
    connections: selectedConnections,
    resolved: selectedResolved,
    changes: selectedChanges,
  };
}

function briefOf(input: {
  mode: PersonalInsightMode;
  language: AnswerLanguage;
  current: readonly PersonalInsightFact[];
  contradicted: readonly PersonalInsightFact[];
  corrections: readonly PersonalInsightFact[];
  openQuestions: readonly PersonalInsightFact[];
  recap: PersonalInsightRecap;
  gaps: readonly PersonalInsightGap[];
  connections: readonly PersonalInsightConnection[];
  resolvedQuestions: readonly PersonalInsightResolvedQuestion[];
  changes: readonly PersonalInsightChange[];
  recommendations: readonly PersonalInsightRecommendation[];
  items: readonly SnapshotItem[];
  limits: { evidence: number; items: number; excerptChars: number; briefChars: number };
}): { brief: PersonalInsightBrief; omittedEvidence: number } {
  const { instructions, constraints, objective } = briefInstructions(input.mode, input.language);
  const connectionFactIds = new Set(input.connections.flatMap((connection) => connection.factIds));
  const recommendationFactIds = new Set(input.recommendations.flatMap((recommendation) => recommendation.factIds));
  const resolvedPairs = input.resolvedQuestions.map((entry) => entry.question);
  let primary: readonly PersonalInsightFact[];
  switch (input.mode) {
    case "timeline":
      primary = [...input.current, ...input.contradicted].sort(compareTimeline);
      break;
    case "open-questions":
      // A question and its caller-established answer are separate excerpts: the answer never
      // replaces the question's own wording in the handoff.
      primary = [...input.openQuestions, ...resolvedPairs, ...input.resolvedQuestions.map((entry) => entry.resolvedBy)];
      break;
    case "recap":
      primary = input.recap.facts;
      break;
    case "gaps":
      primary = [...input.current, ...input.contradicted];
      break;
    case "connections":
      primary = input.current.filter((fact) => connectionFactIds.has(fact.id));
      break;
    case "recommendations":
      primary = input.current.filter((fact) => recommendationFactIds.has(fact.id));
      break;
    default:
      primary = input.current;
  }
  // A correction is always salient, but it must not smuggle a record from outside a recap
  // window into that recap's brief. Other modes already carry the relevant corrections in
  // `primary`; the timeline keeps corrections first in the handoff so a later correction cannot
  // disappear behind an older excerpt when the evidence budget is small.
  const corrections = input.mode === "recap"
    ? input.corrections.filter((fact) => fact.at === null || (fact.at >= input.recap.from && fact.at <= input.recap.to))
    : input.mode === "open-questions"
      ? input.corrections.filter((fact) => fact.category === "open-question")
      : input.mode === "connections" || input.mode === "recommendations"
        ? []
        : input.corrections;
  const selectedFacts: PersonalInsightFact[] = [];
  const seenFactIds = new Set<string>();
  for (const fact of [...corrections, ...primary]) {
    if (seenFactIds.has(fact.id)) continue;
    seenFactIds.add(fact.id);
    selectedFacts.push(fact);
  }
  const availableEvidence = new Set<string>();
  for (const fact of selectedFacts) availableEvidence.add(fact.evidenceIds[0] ?? fact.id);
  const evidence: PersonalInsightBriefEvidence[] = [];
  const seenEvidenceIds = new Set<string>();
  for (const fact of selectedFacts) {
    if (evidence.length >= input.limits.evidence) break;
    const entry = briefEvidenceOf(fact, input.limits.excerptChars);
    if (seenEvidenceIds.has(entry.id)) continue;
    seenEvidenceIds.add(entry.id);
    evidence.push(entry);
  }
  const items = briefItemsFor(input.mode, input.recommendations, input.connections, input.items, input.limits.items);
  const resolved: PersonalInsightBriefResolution[] = input.mode === "open-questions"
    ? input.resolvedQuestions.map((entry) => ({
        questionId: entry.question.id,
        resolvedBy: entry.resolvedBy.id,
        at: entry.at,
        days: entry.days,
      }))
    : [];
  const changes = input.mode === "recap" ? [...input.changes] : [];
  const rendered = renderBrief(
    input.mode,
    input.language,
    objective,
    instructions,
    constraints,
    evidence,
    items,
    input.gaps,
    input.connections,
    resolved,
    changes,
    input.mode === "recap" ? { from: input.recap.from, to: input.recap.to, days: input.recap.days } : null,
    input.limits.briefChars,
  );
  const citations = unique(rendered.evidence.flatMap((entry) => entry.citations));
  return {
    brief: {
      mode: input.mode,
      language: input.language,
      objective,
      evidence: rendered.evidence,
      items: rendered.items,
      gaps: rendered.gaps,
      connections: rendered.connections,
      resolved: rendered.resolved,
      changes: rendered.changes,
      instructions,
      constraints,
      citations,
      text: rendered.text,
      chars: rendered.text.length,
    },
    omittedEvidence: Math.max(0, availableEvidence.size - rendered.evidence.length),
  };
}

/**
 * Build one bounded personal discovery view from authorized records.
 *
 * The function is synchronous and side-effect free. The same inputs and `now` produce the same
 * view, and the records passed in are not mutated. It does not call a retriever or a model; caller
 * wiring remains responsible for resolving and revalidating `PersonalEvidence` before this call.
 * An authorized scheduler may call this read-only entry point, but the call itself starts no task,
 * sends no notification and writes no record.
 */
export function buildPersonalInsights(input: PersonalInsightInput): PersonalInsightView {
  const mode = modeOf(input.mode);
  const language: AnswerLanguage = input.language === "zh" ? "zh" : "en";
  const now = timeOf(input.now) ?? Date.now();
  const limits = input.limits ?? {};
  const factsLimit = clampInt(limits.facts, DEFAULT_LIMITS.facts, 1, 64);
  const contradictionLimit = clampInt(limits.contradictions, DEFAULT_LIMITS.contradictions, 0, 32);
  const evidenceLimit = clampInt(limits.evidence, DEFAULT_LIMITS.evidence, 0, 48);
  const itemLimit = clampInt(limits.items, DEFAULT_LIMITS.items, 0, 12);
  const connectionLimit = clampInt(limits.connections, DEFAULT_LIMITS.connections, 0, 24);
  const gapLimit = clampInt(limits.gaps, DEFAULT_LIMITS.gaps, 1, 24);
  const excerptChars = clampInt(limits.excerptChars, DEFAULT_LIMITS.excerptChars, 80, 1200);
  const briefChars = clampInt(limits.briefChars, DEFAULT_LIMITS.briefChars, 2400, 16000);
  const windowDays = clampInt(limits.windowDays, DEFAULT_LIMITS.windowDays, 1, 3650);
  const changeLimit = clampInt(limits.changes, DEFAULT_LIMITS.changes, 0, 24);
  const requestedTo = timeOf(input.window?.to);
  const requestedFrom = timeOf(input.window?.from);
  const to = requestedTo ?? now;
  let from = requestedFrom ?? to - windowDays * DAY_MS;
  // A reversed or malformed range is not repaired into a different claim; the bounded default is
  // used instead, and the caller can see the effective window in the view.
  if (from > to) from = to - windowDays * DAY_MS;
  const effectiveDays = Math.max(1, Math.ceil((to - from) / DAY_MS));

  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  // One snapshot row per key: a repeated key is the same item, not a second one.
  const items: SnapshotItem[] = [];
  const seenItemKeys = new Set<string>();
  let itemDuplicates = 0;
  for (const candidate of Array.isArray(input.items) ? input.items : []) {
    if (!candidate || typeof candidate !== "object" || typeof candidate.key !== "string" || !candidate.key) continue;
    if (seenItemKeys.has(candidate.key)) {
      itemDuplicates += 1;
      continue;
    }
    seenItemKeys.add(candidate.key);
    items.push(candidate);
  }
  const raw = rawFacts(evidence, items, excerptChars, language);
  const corrections = (Array.isArray(input.corrections) ? input.corrections : [])
    .map((correction, index) => correctionEntry(correction, index, excerptChars, language))
    .filter((entry): entry is CorrectionEntry => entry !== null);
  const correctionFacts = corrections.map((entry) => entry.fact);
  const missingTargets = applyCorrections(corrections, raw.facts);
  const allFacts = [...raw.facts, ...correctionFacts].sort(compareFactPrecedence);
  const currentAll = allFacts.filter((fact) => fact.status !== "contradicted");
  const contradictedAll = allFacts
    .filter((fact) => fact.status === "contradicted")
    .sort((left, right) => {
      const leftAt = left.at ?? Number.NEGATIVE_INFINITY;
      const rightAt = right.at ?? Number.NEGATIVE_INFINITY;
      return leftAt === rightAt ? idCompare(left.id, right.id) : rightAt - leftAt;
    });
  // A resolution is applied before selection so a question that the caller established as answered
  // is not offered as open, and so the marker survives the fact budget either way.
  const resolutions = applyResolutions(Array.isArray(input.resolutions) ? input.resolutions : [], currentAll);
  const currentCorrections = currentAll.filter((fact) => fact.correction === true);
  const ordered = orderedForMode(currentAll, mode, from, to);
  const selected = selectCurrentFacts(ordered, currentCorrections, factsLimit);
  const selectedCurrent = orderedForMode(selected.facts, mode, from, to);
  const selectedIds = new Set(selectedCurrent.map((fact) => fact.id));
  const selectedContradicted = contradictedAll.slice(0, contradictionLimit);
  const currentCorrectionsSelected = selectedCurrent.filter((fact) => fact.correction === true);
  const byCategory = categoryMap(selectedCurrent);
  const openQuestions = selectedCurrent.filter((fact) => fact.category === "open-question" && !fact.resolvedBy);
  const resolvedSelected = resolutions.pairs.filter((pair) => selectedIds.has(pair.question.id));
  const resolvedQuestions: PersonalInsightResolvedQuestion[] = resolvedSelected.map((pair) => ({
    question: pair.question,
    resolvedBy: pair.answer,
    at: pair.answer.at,
    days: daysBetween(pair.question.at, pair.answer.at),
  }));
  const projectQuestions = projectQuestionsOf(byCategory["open-question"], resolvedSelected);
  const recap = recapOf(selectedCurrent, from, to, effectiveDays, Math.min(factsLimit, 12));
  // Compare every current dated record, not only the facts left after the view budget. Otherwise a
  // busy current window can push the equally long previous window out of the selected page and a
  // real previous-window count would be reported as zero.
  const comparison = windowComparisonOf(currentAll, { from, to }, effectiveDays, changeLimit);
  const connectionsResult = buildConnections(selectedCurrent, items, connectionLimit);
  const recommendationsResult = recommendationsOf(selectedCurrent, items, itemLimit);
  const rowDuplicates = raw.duplicates + itemDuplicates;
  const duplicates = rowDuplicates + recommendationsResult.duplicates;
  const truncated: PersonalInsightTruncated = {
    facts: selected.dropped,
    contradicted: Math.max(0, contradictedAll.length - selectedContradicted.length),
    evidence: 0,
    items: recommendationsResult.dropped,
    connections: connectionsResult.dropped,
    changes: comparison.dropped,
  };
  const gapInput = {
    mode,
    language,
    current: selectedCurrent,
    contradicted: selectedContradicted,
    categories: byCategory,
    recap,
    openQuestions,
    projectQuestions,
    connections: connectionsResult.connections,
    changes: comparison.changes,
    recommendations: recommendationsResult.recommendations,
    missingTargets,
    missingResolutions: resolutions.missing,
    notLaterResolutions: resolutions.notLater,
    crossProjectResolutions: resolutions.crossProject,
    duplicateFactIds: raw.duplicateFactIds,
    rowDuplicates,
    hasRecords: raw.facts.length > 0 || correctionFacts.length > 0,
    limit: gapLimit,
  };
  const gaps = buildGaps({ ...gapInput, truncated });
  const briefResult = briefOf({
    mode,
    language,
    current: selectedCurrent,
    contradicted: selectedContradicted,
    corrections: currentCorrectionsSelected,
    openQuestions,
    recap,
    gaps,
    connections: connectionsResult.connections,
    resolvedQuestions,
    changes: comparison.changes,
    recommendations: recommendationsResult.recommendations,
    items,
    limits: { evidence: evidenceLimit, items: itemLimit, excerptChars, briefChars },
  });
  const brief = briefResult.brief;
  const allSelected = [...selectedCurrent, ...selectedContradicted];
  const evidenceIds = unique(allSelected.flatMap((fact) => fact.evidenceIds));
  const truncatedWithEvidence: PersonalInsightTruncated = {
    ...truncated,
    evidence: briefResult.omittedEvidence,
  };
  // The gap list was built before the brief settled its own evidence budget; replace the final
  // truncation entry only when that budget changed the result.
  const finalGaps = truncatedWithEvidence.evidence === truncated.evidence
    ? gaps
    : buildGaps({ ...gapInput, truncated: truncatedWithEvidence });
  return {
    mode,
    language,
    generatedAt: now,
    window: { from, to, days: effectiveDays },
    previousWindow: comparison.previousWindow,
    facts: selectedCurrent,
    contradicted: selectedContradicted,
    corrections: [...currentCorrectionsSelected].sort((left, right) => {
      const leftAt = left.at ?? Number.NEGATIVE_INFINITY;
      const rightAt = right.at ?? Number.NEGATIVE_INFINITY;
      return leftAt === rightAt ? idCompare(left.id, right.id) : rightAt - leftAt;
    }),
    byCategory,
    timeline: timelineEntries([...selectedCurrent, ...selectedContradicted]),
    connections: connectionsResult.connections,
    openQuestions,
    resolvedQuestions,
    projectQuestions,
    changes: comparison.changes,
    recap,
    gaps: finalGaps,
    recommendations: recommendationsResult.recommendations,
    brief,
    counts: {
      facts: selectedCurrent.length,
      contradicted: selectedContradicted.length,
      corrections: currentCorrectionsSelected.length,
      unresolved: openQuestions.length,
      resolved: resolvedQuestions.length,
      duplicates,
      evidence: evidenceIds.length,
      items: items.length,
      recommendations: recommendationsResult.recommendations.length,
      connections: connectionsResult.connections.length,
      status: statusCounts(allSelected),
      category: categoryCounts(selectedCurrent),
    },
    truncated: truncatedWithEvidence,
  };
}
