/**
 * The host's answer contract, shared by every channel.
 *
 * These are the logical records from the architecture's answer section: a query plan the Host
 * constrains, a snapshot of what was actually visible, one entry per item with the evidence that
 * supports it, and the delivery the Host is willing to make. They are deliberately separate from the
 * transport: a message channel, the desktop client and a Pi handoff all read the same shape.
 *
 * A snapshot never grants access. It records an authorization decision made at a point in time, and
 * every later read rechecks it against the current grant and memory epoch.
 */

export type AnswerLanguage = "zh" | "en";

/**
 * The question type a delivered answer was rendered for. A channel may pick a different layout for
 * each, but the body, sources, limitations and actions always come from the same record.
 */
export type AnswerPresentationKind =
  | "reading-history"
  | "library"
  | "list"
  | "source"
  | "research"
  | "synthesis"
  | "direct"
  | "task"
  | "triage"
  | "clarification"
  | "gap"
  | "failure";

/** One source a reader can identify and, when a URL is known, open. */
export interface AnswerSourceView {
  /** What the person reads: a title, `消息 #12`, or a readable source label. Never a bare lib_ id. */
  label: string;
  /** The kind of locator the client can resolve. */
  locator: "message" | "library" | "task" | "url" | "other";
  /** The internal key a client uses to open the source. It is metadata, never rendered. */
  target?: string;
  /** A clickable address, when the record holds one. */
  href?: string;
}

/** A next step the person can take from the answer. */
export interface AnswerActionView {
  kind: AnswerAction["kind"];
  label: string;
}

/**
 * Diagnostics stay with the answer for a client or an acceptance test, but are never printed.
 * Budgets, verdicts, snapshot ids, internal paths and plan revisions belong here, not in the body.
 */
export interface AnswerDiagnostics {
  intent?: AnswerIntent;
  snapshotId?: string | null;
  plan?: AnswerQueryPlan;
  sufficiency?: AnswerSufficiency;
  research?: AnswerResearchPacket;
  verification?: DeliveryVerification;
}

/**
 * The structured form of one Host answer: readable body, sources, limitations, actions, and internal
 * diagnostics kept apart. `renderAnswerPresentation` is the text form every channel can deliver.
 */
export interface AnswerPresentation {
  kind: AnswerPresentationKind;
  language: AnswerLanguage;
  body: string;
  sources: AnswerSourceView[];
  limitations: string[];
  actions: AnswerActionView[];
  diagnostics: AnswerDiagnostics;
}

export type AnswerIntent =
  | "reading-history"
  | "library-list"
  | "library-count"
  | "source-lookup"
  | "research"
  | "expand"
  | "select"
  | "other";

/**
 * The field a question asks about.
 *
 * A record can be sufficient for one field and silent on another: a DOI is answered by a verified
 * identifier, while a methods question needs the method text itself. Sufficiency is therefore judged
 * per object and per field, never from a hit count.
 */
export type AnswerField =
  | "identity"
  | "title"
  | "venue"
  | "year"
  | "doi"
  | "abstract"
  | "question"
  | "methods"
  | "data"
  | "sample"
  | "findings"
  | "results"
  | "conclusions"
  | "limitations"
  | "activity"
  | "recommendation"
  | "full-text";

/**
 * What the record holds for one field of one object.
 *
 * `sourced` is a value taken from the source's own text or a verified identifier. `reported` is a
 * value the record states through a reading or a message but this answer did not open an exact
 * excerpt for; it can support a summary, never a claim that the source proves it. `unread` means a
 * source did not finish, which is a gap, not an absence.
 */
export interface AnswerFieldEvidence {
  status: "sourced" | "reported" | "missing" | "conflicted" | "unread";
  basis: string;
  /** A short value for comparison. It is a quote or the source's own field, never a new synthesis. */
  value?: string;
  evidenceIds: string[];
  /** Locators a client can open: a library row, a message row, a page. */
  citations: string[];
  sourceId?: string;
  coverage?: "metadata" | "abstract" | "excerpt" | "full" | "unknown";
}

export type AnswerFieldMap = Partial<Record<AnswerField, AnswerFieldEvidence>>;

export interface AnswerObjectSufficiency {
  key: string;
  title: string;
  verdict: "sufficient" | "partial" | "insufficient";
  fields: AnswerFieldMap;
  missing: AnswerField[];
  conflicts: string[];
  uncertainties: string[];
  citations: string[];
}

export interface AnswerFieldSufficiency extends AnswerSufficiency {
  fields: AnswerField[];
  objects: AnswerObjectSufficiency[];
  missing: { key: string; title: string; field: AnswerField }[];
  conflicts: string[];
  uncertainties: string[];
}

/** One part of a complex question. Decomposition is a plan, not an answer. */
export interface AnswerSubquestion {
  id: string;
  question: string;
  fields: AnswerField[];
}

/** What a direct comparison and a Pi synthesis are both built from. */
export interface AnswerResearchPacket {
  question: string;
  language: AnswerLanguage;
  fields: AnswerField[];
  objects: AnswerObjectSufficiency[];
  subquestions: AnswerSubquestion[];
  conflicts: string[];
  uncertainties: string[];
  missing: { key: string; title: string; field: AnswerField }[];
  sourceStatus: AnswerSourceStatus[];
  /** True when the field evidence itself is enough to answer without a model. */
  direct: boolean;
  /** The verified comparison, when `direct` is true. */
  text?: string;
  /** The bounded handoff for a Pi synthesis, when `direct` is false. */
  brief?: string;
  /** Numbered locators the brief may cite, when `direct` is false. */
  sources?: string;
}

/** Where a fact came from, and whether that source finished. */
export interface AnswerSourceStatus {
  source: "messages" | "library" | "wiki" | "notes" | "graph" | "semantic";
  status: "complete" | "partial" | "unavailable" | "denied" | "not-attempted";
  /** A short, non-secret explanation suitable for the person. */
  detail?: string;
  count?: number;
}

/** What happened around an object. User and bot activity are never interchangeable. */
export type ReadingActivityKind =
  | "forwarded"
  | "saved"
  | "discussed"
  | "confirmed-read"
  | "bot-read"
  | "recommended";

/**
 * What an activity actually read. A shared commentary and a quick view discuss a study; they are
 * not the paper itself, and a reader-facing answer must not label them as original-paper text.
 */
export type ReadingActivityRole = "paper" | "commentary" | "abstract" | "preview" | "message" | "unknown";

export interface ReadingActivity {
  kind: ReadingActivityKind;
  actor: "user" | "vicbot";
  at: number;
  /** A locator a client can open: a message row, a saved source, a URL. */
  evidenceId: string;
  taskId?: string;
  row?: number;
  sourceId?: string;
  sourceVersion?: string;
  url?: string;
  page?: number;
  /** How much of the source the activity actually covered. */
  coverage: "metadata" | "abstract" | "excerpt" | "full" | "unknown";
  /** The part of the record this activity read, kept separate from its actor and kind. */
  role?: ReadingActivityRole;
  /** True when `quote` is stored text, not a model paraphrase. */
  quoted?: boolean;
  /** A matching passage from the verified preview or abstract. */
  topicQuote?: string;
  /** The activity's own words or a short quote, never a new summary. */
  quote?: string;
}

/** The original paper a study record points at, when one is stored. */
export interface AnswerOriginalPaper {
  title: string;
  doi: string | null;
  pmid: string | null;
  arxiv: string | null;
  url: string | null;
  /** Every source row that carries this paper's record. */
  sourceIds: string[];
  /** True when a stored excerpt came from the paper itself, not a shared commentary. */
  paperText: boolean;
}

/**
 * The evidence behind one reading-history study after cross-source deduplication.
 *
 * `confirmedRead` is the person's own statement; saving, discussing, forwarding, a recommendation
 * and VicBot's own reading are kept in separate arrays. `personRead` is true only for the first, so
 * a renderer can avoid saying "you read this" when the person only saved it or the bot read it.
 */
export interface AnswerHistoryEvidence {
  sourceIds: string[];
  confirmedRead: ReadingActivity[];
  saved: ReadingActivity[];
  discussed: ReadingActivity[];
  forwarded: ReadingActivity[];
  /** VicBot's own reading. It never becomes the person's reading. */
  aiRead: ReadingActivity[];
  recommended: ReadingActivity[];
  /** The paper behind the study, when a source or a message names one. */
  originalPaper: AnswerOriginalPaper | null;
  /** The strongest stored passage, with the exact locator it came from. */
  quote: {
    text: string;
    evidenceId: string;
    actor: "user" | "vicbot";
    coverage: ReadingActivity["coverage"];
    row?: number;
    sourceId?: string;
  } | null;
  matchedBy: "identity" | "title" | "abstract" | "content" | "message";
  /** True only when the person's own message confirms reading, never for AI or a save. */
  personRead: boolean;
}

/** The role an item plays in the answer, not how it was ranked. */
export type AnswerRelevance = "direct" | "indirect" | "background" | "recommendation";

export interface AnswerIdentity {
  kind: "doi" | "pmid" | "arxiv" | "url" | "title";
  value: string;
  /** True only when a bibliographic identifier or the source itself establishes identity. */
  verified: boolean;
}

export interface AnswerItem {
  /** The stable key two copies of one research object share. */
  key: string;
  title: string;
  aliases: string[];
  venue?: string | null;
  year?: number | null;
  identity: AnswerIdentity;
  relevance: AnswerRelevance;
  relevanceBasis: string[];
  activities: ReadingActivity[];
  state: "current" | "partial" | "withdrawn";
  /** True when this row is a recommendation only; it says nothing about what the user read. */
  recommendationOnly: boolean;
  /** Field-level evidence, when the reader could establish it. */
  fields?: AnswerFieldMap;
  /** Cross-source study evidence, when this item came from the history reader. */
  historyEvidence?: AnswerHistoryEvidence;
}

/** One item exactly as it appeared in a snapshot. */
export interface SnapshotItem {
  order: number;
  key: string;
  title: string;
  aliases: string[];
  venue?: string | null;
  year?: number | null;
  identity: AnswerIdentity;
  relevance: AnswerRelevance;
  state: AnswerItem["state"];
  activities: ReadingActivity[];
  /** The scope the item was visible in when the snapshot was taken. */
  scope: string;
  /** The source version used to recheck the item later. */
  version: string;
  objectKind: "research" | "message" | "library" | "recommendation";
  /** Field-level evidence frozen at snapshot time. */
  fields?: AnswerFieldMap;
  /** Cross-source study evidence frozen at snapshot time. */
  historyEvidence?: AnswerHistoryEvidence;
}

export interface AnswerSnapshot {
  id: string;
  at: number;
  expiresAt: number;
  intent: AnswerIntent;
  language: AnswerLanguage;
  /** The exact filter and order used, so a follow-up asks the same question. */
  filter: string;
  ordering: string;
  scopes: string[];
  permissionDigest: string;
  /** Supplied by the knowledge graph when present; the host never invents it. */
  memoryEpoch: string;
  total: number;
  matched: number;
  unit: "item" | "source" | "study";
  items: SnapshotItem[];
  sourceStatus: AnswerSourceStatus[];
}

export interface AnswerSufficiency {
  verdict: "sufficient" | "partial" | "insufficient";
  reason: string;
  gaps: string[];
  /** Per-object detail, when the answer judged fields rather than only a list. */
  fieldDetail?: AnswerFieldDetail[];
}

export interface AnswerFieldDetail {
  key: string;
  title: string;
  missing: AnswerField[];
  conflicts: string[];
  uncertainties: string[];
}

export interface AnswerCandidate {
  /** The number shown to the person. Resolved against the snapshot, never re-ranked later. */
  ordinal: number;
  key: string;
  title: string;
  detail?: string;
  identity: AnswerIdentity;
  version: string;
  scope: string;
  objectKind: SnapshotItem["objectKind"];
  taskId?: string;
  row?: number;
  sourceId?: string;
}

export type AnswerAction =
  | { kind: "list-all"; label: string }
  | { kind: "open-source"; ordinal: number; label: string }
  | { kind: "expand"; label: string }
  | { kind: "select"; ordinal: number; label: string };

export interface AnswerDelivery {
  kind: "direct" | "synthesis" | "clarify" | "partial" | "gap";
  text: string;
  snapshotId: string | null;
  items: AnswerItem[];
  candidates: AnswerCandidate[];
  actions: AnswerAction[];
  sufficiency: AnswerSufficiency;
  /** Per-object field evidence and conflicts, when the answer judged fields. */
  research?: AnswerResearchPacket;
  /** The same unified delivery check the Pi and direct paths use. */
  verification?: DeliveryVerification;
  /** The brief a Pi turn would receive, when synthesis is the right next step. */
  synthesisBrief?: string;
}

export interface DeliveryIssue {
  code:
    | "snapshot-missing"
    | "expired"
    | "authorization-changed"
    | "memory-changed"
    | "scope-revoked"
    | "source-removed"
    | "source-version-changed"
    | "message-removed"
    | "citation-unknown"
    | "uncited"
    | "language-mismatch";
  detail: string;
}

export interface DeliveryVerification {
  ok: boolean;
  issues: DeliveryIssue[];
  language: AnswerLanguage;
  snapshotId: string | null;
  checkedCitations: string[];
}

export interface AnswerQueryPlan {
  requestId: string;
  intent: AnswerIntent;
  language: AnswerLanguage;
  original: string;
  /** The user's words after the asking frame is removed. */
  subject: string;
  terms: string[];
  expanded: string[];
  objects: string[];
  /** Where the objects should be read from, when the question refers to an earlier view. */
  objectScope: "recent-list" | "library" | "history" | "explicit" | "none";
  /** What the question asks each object about. Empty means a plain list or count. */
  fields: AnswerField[];
  /** The parts a complex question decomposes into. One entry for a simple question. */
  decomposition: AnswerSubquestion[];
  /** True when the answer needs organization or comparison beyond a verified listing. */
  requiresSynthesis: boolean;
  timeRange: { from: number | null; to: number | null };
  scopes: string[];
  grantRevision: number;
  memoryEpoch: string;
  budget: { candidates: number; results: number; chars: number };
}

export interface AnswerRead {
  items: AnswerItem[];
  recommendations: AnswerItem[];
  total: number;
  matched: number;
  unit: AnswerSnapshot["unit"];
  sourceStatus: AnswerSourceStatus[];
  /** The frozen view that a follow-up must use. */
  snapshot: AnswerSnapshot;
  /** The same filter without the result limit, for "show me all of these". */
  all: SnapshotItem[];
}

/** The data the writer needs to execute a selected action exactly once. */
export interface AnswerSelection {
  key: string;
  snapshotId: string;
  permissionDigest: string;
  memoryEpoch: string;
  createdAt: number;
  expiresAt: number;
  candidates: AnswerCandidate[];
  /** Set once the selected action completed; a repeat returns this result without writing again. */
  completed?: { ordinal: number; result: string; at: number };
}
