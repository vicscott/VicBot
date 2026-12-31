export const ROUTES = ["explore", "build", "operate"] as const;
export type Route = (typeof ROUTES)[number];
export const EFFORTS = ["quick", "standard", "deep"] as const;
export type Effort = (typeof EFFORTS)[number];
export const SHAPES = ["single", "orchestrated", "designated"] as const;
export type Shape = (typeof SHAPES)[number];
export const TRUSTS = ["read", "workspace", "full"] as const;
export type Trust = (typeof TRUSTS)[number];
export type Mode = "interactive" | "unattended";
export type Role = "explore" | "build" | "operate" | "chat" | "triage" | "verify" | "chair" | "tune" | "plan";

export const STATUSES = [
  "needs_route",
  "queued",
  "working",
  "waiting_approval",
  "waiting_input",
  "waiting_child",
  "waiting_timer",
  "verifying",
  "done",
  "blocked",
  "failed",
  "cancelled",
] as const;
export type Status = (typeof STATUSES)[number];
export const FINAL: readonly Status[] = ["done", "blocked", "failed", "cancelled"];

export type Check =
  | { id: string; kind: "cmd"; cmd: string; timeoutSec?: number; expectExit?: number; readonly?: boolean }
  | { id: string; kind: "test"; cmd: string; timeoutSec?: number; expectExit?: number; readonly?: boolean }
  | { id: string; kind: "file"; path: string; contains?: string; sha256?: string }
  /** An output the task must produce; verification records its path, size and SHA-256. */
  | { id: string; kind: "artifact"; path: string; sha256?: string; minBytes?: number }
  /** A CSV table check: record count, distinct-value counts and required columns. */
  | {
      id: string;
      kind: "table";
      path: string;
      /** Expected number of data rows, excluding the header. */
      rows?: number;
      /** Column name → expected number of distinct non-empty values. */
      unique?: Record<string, number>;
      /** Columns that must exist in the header. */
      required?: string[];
      delimiter?: string;
    }
  | { id: string; kind: "citations"; minCoverage: number; allowEmpty?: boolean }
  /** Fetch cited public URLs and require a share of 2xx responses. Reachability, not entailment. */
  | { id: string; kind: "retrieval"; minCoverage: number; maxPages?: number }
  /** Fetch cited pages, show bounded excerpts to a reviewer, and require a share of supported claims. */
  | { id: string; kind: "support"; minSupport: number; maxClaims?: number; maxPages?: number; allowEmpty?: boolean }
  | { id: string; kind: "article-understanding" }
  | { id: string; kind: "article-brief" }
  | { id: string; kind: "capability"; capability: string; check: string }
  | { id: string; kind: "judge"; rubric: string; citationSupport?: boolean }
  | { id: string; kind: "human"; ask: string };

export interface Contract {
  acceptance: Check[];
  constraints: string[];
  artifacts: string[];
}

export interface Budget {
  toolCalls: number;
  minutes: number;
  cost: number;
}

export interface Brief {
  goal: string;
  done_when: string;
  constraints: string[];
  artifacts: string[];
  tried: string[];
  open_questions: string[];
  /** Request the daemon-held browser on the handed-off task (when enabled on the host). */
  browser?: boolean;
}

export const DISCUSSION_ACTS = ["claim", "question", "answer", "objection", "position"] as const;
export type DiscussionAct = (typeof DISCUSSION_ACTS)[number];

export const DISCUSSION_ENDINGS = ["settled", "budget", "deadlock", "blocking"] as const;
export type DiscussionEnding = (typeof DISCUSSION_ENDINGS)[number];

/** One read-only reviewer/analysis participant the chair explicitly casts. */
export interface DiscussionParticipant {
  /** Stable address used by other participants. Unique within the discussion. */
  key: string;
  role: string;
  brief: Brief;
  /** Acceptance-check ids this participant is responsible for addressing. */
  covers: string[];
  /** Explicit installed harness. A scheduler must never replace this silently. */
  harness: string;
}

export interface DiscussionBudget {
  minutes?: number;
  cost?: number;
}

/** The chair's opt-in discussion cast. Execution still comes from the ordinary plan. */
export interface DiscussionCast {
  question?: string;
  participants: DiscussionParticipant[];
  /** Defaults to 3 and is capped at 3. */
  maxRounds?: number;
  budget?: DiscussionBudget;
}

/** What a participant files in its verdict. The host assigns its id, sender and round. */
export interface DiscussionMessageInput {
  /** Participant key, or null/omitted for the chair. */
  to?: string | null;
  act: DiscussionAct;
  text: string;
  cites?: string[];
  replyTo?: string;
  blocking?: boolean;
}

/** One immutable entry in the shared discussion log. */
export interface DiscussionClaim {
  /** Discussion-local numbered claim id, c1, c2, ... */
  id: string;
  discussionId: string;
  round: number;
  from: string;
  to: string | null;
  act: DiscussionAct;
  text: string;
  cites: string[];
  replyTo?: string;
  blocking?: boolean;
  at: number;
}

export interface DiscussionRoundRecord {
  round: number;
  /** The chair's one-paragraph summary for participants in the next round. */
  summary: string;
  /** Whether this round introduced any claim text not already in the shared log. */
  changed: boolean;
  /** Participant key -> normalized position label, used only to detect a repeated split. */
  positions: Record<string, string>;
  /** Objections the chair explicitly leaves unresolved. */
  unresolvedObjections: string[];
  minutes: number;
  cost: number;
  at: number;
}

/** A chair's structured close for the participant round it just read. */
export interface DiscussionRoundSummaryInput {
  summary: string;
  /** Participant key -> short position label; used only for repeated-split detection. */
  positions?: Record<string, string>;
  /** Objection claim ids the chair explicitly records as unresolved. */
  unresolvedObjections?: string[];
}

/** One explicit, auditable cast change during a renewal. */
export interface DiscussionSwap {
  round: number;
  from: string | null;
  to: string | null;
  fromHarness: string | null;
  toHarness: string | null;
  fromRole: string | null;
  toRole: string | null;
  reason: string;
  at: number;
}

export interface DiscussionEndingRecord {
  ending: DiscussionEnding;
  reason: string;
  unresolvedObjections: string[];
  /** Present for deadlock: the repeated positional split, one entry per participant. */
  split?: Array<{ participant: string; position: string }>;
  at: number;
}

/**
 * Replayable discussion state. The ordinary task/plan remains authoritative for execution; this is
 * the shared deliberation log and its explicit bounds.
 */
export interface DiscussionState {
  version: 1;
  id: string;
  taskId: string;
  question: string;
  cast: DiscussionParticipant[];
  maxRounds: number;
  budget: DiscussionBudget;
  round: number;
  status: "running" | DiscussionEnding;
  claims: DiscussionClaim[];
  rounds: DiscussionRoundRecord[];
  swaps: DiscussionSwap[];
  renewals: number;
  used: { minutes: number; cost: number };
  ending: DiscussionEndingRecord | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * The task as it stood when a run started. A verdict is judged against this brief, not against a
 * contract edited after the worker was already running. `hash` makes a later edit visible.
 */
export interface RunBrief {
  goal: string;
  contract: Contract;
  hash: string;
  /** A later article request in the same conversation invalidates this run's result. */
  articleRequestId?: string;
  capability?: string;
  capabilityRequestId?: string;
}

export const DECISIONS = ["pass", "rework", "fail", "human", "overflow", "handoff"] as const;
export type Decision = (typeof DECISIONS)[number];

export interface PlanItem {
  key: string;
  goal: string;
  route: Route;
  effort: Effort;
  dependsOn: string[];
  artifacts: string[];
  /**
   * The active requirement ids this part is responsible for. The engine assigns ids; a plan may not
   * invent one. A strict delivery root must account for every active requirement across its parts.
   */
  covers?: number[];
  /** In a revision, an independent draft to inspect from the preceding round. */
  previousPart?: string;
  /** Whether this part needs live web search. Defaults to the parent task's setting. */
  web?: boolean;
  /** Whether this part needs the daemon-held browser (when enabled on the host). */
  browser?: boolean;
  /** A part-specific gate. Research evidence parts enforce citation coverage before the parent runs. */
  contract?: Contract;
}

export interface MemoryWrite {
  key: string;
  text: string;
  scope: "short" | "long";
  subject?: string;
  /** Concise extracted topic label (e.g. experiment + subject) for accurate multi-experiment recall. */
  topic?: string;
  /**
   * Long-note visibility. Project notes are recalled only in the project that wrote them;
   * global notes are available everywhere. Defaults to the task's project.
   */
  visibility?: "project" | "global";
  /** Optional project name override when one conversation works on more than one project. */
  project?: string;
  /** Optional stable project id when updating an existing note in place across folders. */
  projectId?: string;
  /** Recall area kept separate from project visibility. */
  area?: "research" | "life" | "general";
  origin?: MemoryOrigin;
  recall?: boolean;
  /** A message id, library id or other stable provenance pointer. */
  sourceRef?: string;
}

export type MemoryArea = "research" | "life" | "general";
export type MemoryOrigin = "person" | "model" | "plugin" | "external" | "legacy";

export interface MemoryControl {
  recall: boolean;
  area: MemoryArea;
  visibility: "project" | "global";
  updatedAt: number;
  reason: string | null;
}

export interface MemoryRevision {
  id: string;
  action: "correct" | "recall" | "scope" | "area" | "delete" | "restore";
  at: number;
  device: string;
  before: string | null;
  after: string | null;
}

export interface ConversationState {
  version: 1;
  taskId: string;
  title: string;
  goal: string;
  status: Task["status"];
  updatedAt: number;
  taskUpdatedAt: number;
  objective: string;
  currentFocus: string;
  recentRequests: string[];
  recentRequestIds?: number[];
  pending: string[];
  deliverable: string | null;
  facts: string;
  progress: string;
  told: string;
  sources: { id: string; title: string | null; url: string; doi: string | null }[];
  lastMessageId?: number;
  /**
   * The note ids behind this snapshot that were withdrawn before delivery, sorted. It is part of the
   * freshness check: withdrawing a message changes no task row and no message id, so without this the
   * cached state would keep quoting it.
   */
  withdrawn?: string;
}

/**
 * A filesystem memory write recorded in the same SQLite transaction as an accepted message. The
 * exact text and destination are captured at intake, then materialized after the commit and replayed
 * at boot if the process died first. `pending` rows may carry a retryable error; `skipped` means the
 * file changed after intake and was deliberately left untouched.
 */
export interface MemoryEffectRow {
  id: string;
  kind: "append" | "write";
  /** The absolute memory directory the effect was recorded against; replay refuses a different one. */
  root: string;
  /** The root's resolved destination when it existed at intake; replay refuses a different one. */
  rootReal: string | null;
  /** Path relative to the memory root, validated again when applied. */
  target: string;
  /** The exact text to append or write, captured when the message was accepted. */
  content: string;
  /** Hash of the target at intake for a `write`; null means the file did not exist. */
  baseHash: string | null;
  source: string | null;
  createdAt: number;
  attempts: number;
  status: "pending" | "skipped";
  error: string | null;
}

/** One retrievable piece of a long note. The index is derived; the note file remains authoritative. */
export interface MemoryChunk {
  id: string;
  noteKey: string;
  subject: string;
  source: string;
  updated: string;
  ord: number;
  text: string;
  /** Space-separated normalized terms used by FTS5, including CJK bigrams. */
  terms: string;
  chars: number;
  hash: string;
}

/** Memory views carry provenance and the person's recall/scope controls. */
export interface MemoryNoteView {
  id: string;
  key: string;
  title: string;
  subject: string;
  source: string;
  updated: string;
  project: string;
  projectLabel: string;
  visibility: "project" | "global";
  area: MemoryArea;
  origin: MemoryOrigin;
  sourceRef: string | null;
  recall: boolean;
  corrects: string | null;
  version: number;
  legacy: boolean;
  /** Another note in the same project already uses this key; one of them is an unresolved legacy collision. */
  conflict?: boolean;
  chars: number;
  chunks: number;
  excerpt: string;
  /** Full authoritative note body, without frontmatter, for read-only browsing. */
  text: string;
}

export interface MemoryConflictView {
  key: string;
  project: string;
  projectLabel: string;
  /** Stable note ids that share the key. Their bodies were not merged or deleted. */
  ids: string[];
}

/** One conversation's short-term memory, kept separate from the long-note index. */
export interface ShortMemoryView {
  taskId: string;
  title: string;
  goal: string;
  status: Task["status"];
  updatedAt: number;
  facts: string;
  factsExcerpt: string;
  progress: string;
  told: string;
  state: ConversationState | null;
}

export interface MemoryIndexView {
  backend: "sqlite-fts5";
  /** fresh: the index matches the files; unavailable: recall fell back to the files. */
  status: "fresh" | "unavailable";
  notes: number;
  chunks: number;
  fingerprint: string | null;
}

export interface MemoryView {
  catalog: string;
  notes: MemoryNoteView[];
  short: ShortMemoryView[];
  index: MemoryIndexView;
  chunking: { maxChars: number; overlap: number };
  retrieval: { exact: string; content: string; fallback: string; rebuild: string };
  /** Legacy notes that cannot be merged automatically because their provenance is ambiguous. */
  conflicts: MemoryConflictView[];
  /** True when the note list was cut at 500; `index.notes` is the full count. */
  truncated: boolean;
  candidates?: MemoryCandidate[];
}

export interface MemoryCandidate {
  id: string;
  taskId: string;
  createdAt: number;
  write: MemoryWrite & { area: MemoryArea; sourceRef: string };
}

export interface MemoryHitView {
  id: string;
  key: string;
  title: string;
  subject: string;
  source: string;
  updated: string;
  project: string;
  projectLabel: string;
  visibility: "project" | "global";
  area: MemoryArea;
  origin: MemoryOrigin;
  sourceRef: string | null;
  recall: boolean;
  version: number;
  whole: boolean;
  ord: number;
  chunks: number;
  why: string;
  excerpt: string;
  /** Full authoritative note body; `excerpt` is the exact recalled chunk. */
  text: string;
}

export interface MemorySearchView {
  query: string;
  hits: MemoryHitView[];
  library: {
    id: string;
    title: string | null;
    url: string;
    doi: string | null;
    taskId: string | null;
    rootId: string | null;
    origin: SavedSourceOrigin;
  }[];
  index: MemoryIndexView;
}

export const TRIAGE_MODES = ["reply", "dispatch", "idea", "ack", "status", "locate"] as const;
export type TriageMode = (typeof TRIAGE_MODES)[number];

export interface TriageLibraryAction {
  action: "save" | "list";
  url?: string;
  query?: string;
  readWechat?: boolean;
}

export interface TriageDecision {
  mode: TriageMode;
  route?: Route;
  effort?: Effort;
  web?: boolean;
  /** Request the daemon-held browser for web-portal interaction (forms, registration, dashboards). */
  browser?: boolean;
  research?: boolean;
  orchestrate?: boolean;
  /** Request a structured discussion; the host requires an explicit cast or prior discussion. */
  discussionRequired?: boolean;
  /** Candidate root conversation id chosen by triage; validated against the supplied list. */
  frameTarget?: string | null;
  frameCandidates?: string[];
  /** Ask the host to show the possible conversations instead of guessing. */
  locate?: boolean;
  /** Deterministic Library action, standalone on reply or preceding a compound dispatch. */
  library?: TriageLibraryAction;
  /** When set, host pauses before dispatching and asks the person to approve an irreversible action. */
  confirm?: string;
}

export interface Verdict {
  stateProposal?: unknown;
  /** One untrusted submission. The engine validates the full envelope before routing it. */
  communication?: unknown;
  coverage?: import('./engine/delivery-coverage').Coverage;
  decision: Decision;
  reason: string;
  ask?: string;
  brief?: Brief;
  route?: Route;
  findings?: { title: string; severity: string; evidence: string }[];
  remember?: MemoryWrite[];
  wake?: { afterMinutes: number; note: string };
  description?: {goal:string; requirements:string[]; assumptions:string[]; constraints:string[]; questions:string[]; deliverables:string[]; acceptance:string[]};
  exchanges?: import('./workspace/exchanges').Exchange[];
  plan?: PlanItem[];
  /** Opt-in structured discussion among read-only participants after the DAG finishes. */
  cast?: DiscussionCast;
  /** A participant's one structured message for this turn. */
  discussionMessage?: DiscussionMessageInput;
  /** A chair's structured close after reading one participant round. */
  roundSummary?: DiscussionRoundSummaryInput;
  /** Bounded topic terms a worker or chair names for this conversation's local router index. */
  keywords?: string[];
  policy?: string;
  /** Front-desk triage decision produced by the `triage` role. */
  triage?: TriageDecision;
}

export type VerdictSource = "file" | "tag" | "missing";

export interface Task {
  id: string;
  title: string;
  goal: string;
  contract: Contract;
  contractTier: "auto" | "edited";
  shape: Shape;
  route: Route | null;
  effort: Effort;
  trust: Trust;
  /** The most trust any run under this root may get; raised only by the person. */
  ceiling: Trust;
  mode: Mode;
  role: Role;
  status: Status;
  statusReason: string | null;
  /** Why a non-final pause can continue, and the exact event that re-enters the failed phase. */
  pause?: TaskPause | null;
  rootId: string;
  parentId: string | null;
  depth: number;
  planKey: string | null;
  dependsOn: string[];
  cwd: string;
  harness: string | null;
  designated: string | null;
  /** Needs current facts from the web; only harnesses with web search serve it. */
  web?: boolean;
  /**
   * Capture the working folder before every worker run and report what changed afterwards. Off
   * unless the person opts in (or the daemon runs with VICBOT_SNAPSHOT=1). A capture that cannot be
   * completed stops the run instead of silently proceeding without protection.
   */
  snapshot?: boolean;
  visited: Route[];
  escalated: boolean;
  renewals: number;
  reworks: number;
  loopTrips: number;
  meta: Record<string, string>;
  budget: Budget;
  used: Budget;
  result: string | null;
  /** Presentation-only: the stored result was non-empty but contained no readable answer. */
  resultInvalid?: boolean;
  tokens: number;
  cacheRead: number;
  inputTokens: number;
  cost: number;
  createdAt: number;
  updatedAt: number;
}

export type PauseCheckpoint = "route" | "work" | "synthesize" | "verify" | "discussion";
export type PauseSource = "daily-cap" | "harness" | "review" | "budget" | "quota" | "auth" | "usage" | "approval" | "browser";

/**
 * A durable, machine-readable pause. Unlike a generic blocked card, this records whether the host
 * may continue by itself and the exact inbox event/checkpoint to use when it does.
 */
export interface TaskPause {
  source: PauseSource;
  checkpoint: PauseCheckpoint;
  reason: string;
  autoResume: boolean;
  /** A hard reset time when one exists (the daily guard's next midnight); null means condition-based. */
  retryAt: number | null;
  /** When the scheduler should next test auto-resume conditions. */
  nextCheckAt: number | null;
  resumeEvent: { kind: InboxKind; payload?: Record<string, unknown> };
  createdAt: number;
}

export type RunPurpose = "work" | "continue" | "rework" | "verdict" | "verify" | "chair" | "tune" | "plan";
export type PromptKind = "bundle" | "delta" | "recovery";

export type SnapshotEntryKind = "file" | "symlink";
export type SnapshotChangeKind = "added" | "modified" | "deleted";
export type SnapshotChangeDetail = "content" | "mode" | "type" | "target";

/** One captured regular file or symlink. Contents live in the blob store, never in the manifest. */
export interface SnapshotFile {
  /** POSIX-style path relative to the task's cwd. */
  path: string;
  kind: SnapshotEntryKind;
  /** SHA-256 of the bytes for a regular file; null for a symlink. */
  hash: string | null;
  size: number;
  /** Permission bits for a regular file; 0 for a symlink. */
  mode: number;
  /** Link target for a symlink; absent for a regular file. */
  target?: string;
  /** Used only to detect concurrent edits during capture; not part of the change comparison. */
  mtimeMs?: number;
}

export interface SnapshotSkipped {
  path: string;
  reason: string;
}

export interface SnapshotChangePath {
  path: string;
  kind: SnapshotChangeKind;
  detail?: SnapshotChangeDetail;
}

/**
 * What a scan observed after a run, relative to the captured state. This is evidence of a difference,
 * not proof that the harness caused it: the person or another process may also have edited the tree.
 */
export interface SnapshotChanges {
  observedAt: number;
  complete: boolean;
  reason: string | null;
  added: number;
  modified: number;
  deleted: number;
  paths: SnapshotChangePath[];
  truncated: boolean;
}

export interface SnapshotRef {
  id: string;
  taskId: string;
  runId: string;
  cwd: string;
  createdAt: number;
  complete: boolean;
  files: number;
  dirs: number;
  bytes: number;
  excluded: number;
  skipped: number;
  changes: SnapshotChanges | null;
}

/** On-disk manifest. File contents are addressed separately by hash, not embedded here. */
export interface SnapshotManifest {
  version: 1;
  id: string;
  taskId: string;
  runId: string;
  cwd: string;
  createdAt: number;
  complete: boolean;
  reason: string | null;
  files: SnapshotFile[];
  dirs: string[];
  skipped: SnapshotSkipped[];
  /** Directory names pruned from the walk. They are intentionally outside the capture. */
  excluded: string[];
  bytes: number;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cost: number;
}

export interface Run {
  /** Host decision for this Talk turn. It can only narrow the agent tools. */
  talkHistory?: { recall: boolean; overview: boolean; recordSearch?: true; noteLayout?: string };
  /** Host and tool references for this run only. No bodies or prompt text. */
  readRefs?: SessionRead[];
  /** A private source was already present in the initial prompt, before tool dispatch. */
  privateInputs?: true;
  imageInputs?: {id:string;textSha256:string}[];
  hostState?: import('./engine/host-state').StateLease;
  id: string;
  taskId: string;
  harness: string;
  sessionId: string | null;
  purpose: RunPurpose;
  effort: Effort;
  trust: Trust;
  status: "queued" | "running" | "parked" | "ended";
  outcome: string | null;
  initiator: string;
  toolCalls: number;
  usage: Usage;
  /**
   * Whether the harness sent at least one usage message. `undefined` on runs recorded before this
   * flag existed: their recorded values are shown, but their completeness is unknown.
   */
  usageReported?: boolean;
  /** Usage messages received, valid or not. */
  usageEvents?: number;
  /** Reported values that were rejected; the run's totals include only accepted values. */
  usageIssues?: string[];
  /**
   * Whether every usage message carried a usable dollar cost. `false` means tokens were reported but
   * dollars were not (for example codex), so the cost is unknown, not free. `undefined` is legacy.
   */
  usageCostReported?: boolean;
  /** The model the harness said it used, from its usage reports; absent when it never said. */
  model?: string;
  /** The model request after task/bot/profile precedence, before a harness limitation. */
  requestedModel?: string;
  /** Where the request came from: an explicit task choice, the bot, its profile, or no choice. */
  modelDecision?: import('./bots/model-manager').Decision;
  modelSource?: "task" | "bot" | "profile" | "default";
  /** The model this run asked the harness to use; absent when it kept the harness default. */
  effectiveModel?: string;
  /** Why an explicit or configured model was not applied (an engine without model selection, or a bad stored value). */
  modelLimitation?: string;
  /** The execution attempt this run belongs to; absent on rows written before attempts existed. */
  attemptId?: string;
  /**
   * The branch Chair instance and generation that managed this run. Present only on management runs
   * of a branch; a Host planning run records neither, because the Host has no per-branch generation.
   */
  chairInstanceId?: string;
  chairGeneration?: number;
  templateRole: Role;
  templateVersion: number;
  templateHash: string;
  promptKind: PromptKind;
  /** Present on runs recorded after brief pinning; absent on legacy rows. */
  brief?: RunBrief;
  verdict: Verdict | null;
  verdictSource: VerdictSource | null;
  final: string | null;
  /**
   * The dollar ceiling this run was admitted with. While the run is in flight it is the daily
   * guard's hold; a run whose harness reports no dollars keeps it as its recorded hold for the day.
   */
  reservedCostUsd?: number;
  /**
   * The dollars this run reported are a lower bound, not a settled amount.
   *
   * Set when the harness's stream ended without ever reporting an exit *and* the reported amount is
   * below the ceiling the run was admitted with — the case where the day would otherwise hand back the
   * unused part of the ceiling for a run that may have spent it. A deliberate stop keeps its own
   * `outcome` (`cancelled`, `refused:*`, `time`, `loop`); this flag is about the money, not the reason.
   * Optional: rows written before it existed have no value and are judged by `outcome` alone.
   */
  costUnconfirmed?: boolean;
  /**
   * True once the harness is about to start; false on a run ended by a cancel during capture or by
   * a failed capture. Those rows hold no daily allowance. Absent is a legacy row, treated as started.
   */
  harnessStarted?: boolean;
  /** When this run's usage was charged to its root task, in the same transaction as the charge. */
  billedAt?: number;
  /** The workspace capture taken before this run, when the task opted in. */
  snapshot?: SnapshotRef | null;
  /** Why a requested capture failed. Present only on a run that never started. */
  snapshotError?: string | null;
  startedAt: number;
  endedAt: number | null;
}

export type SessionReadKind = "note" | "wiki" | "message" | "attachment" | "knowledge-node" | "knowledge-edge" | "concept" | "source" | "topic" | "task-summary" | "memory-epoch";

/** One object a session's context actually read, with the version it read. */
export interface SessionRead {
  /** Digest of the note as read. Older numeric-only receipts remain readable. */
  noteDigest?: string;
  kind: SessionReadKind;
  id: string;
  version: string;
  page?: number;
}

export interface Session {
  /**
   * The grant this session was started under. A different role, scope set or revision cannot resume
   * it: the cursor holds a context that was assembled under permissions that may no longer hold.
   */
  grantKey?: string | null;
  /**
   * The permissions half of the key, kept separately so a resume refusal can say whether the grant
   * narrowed or the model changed. Two different causes, two different sentences for the person.
   */
  permissionKey?: string | null;
  memoryEpoch?: number;
  /**
   * The objects this session's prompts actually carried. A session with a recorded read set is
   * invalidated by what it read, not by every unrelated memory change.
   */
  reads?: SessionRead[];
  /**
   * True when `reads` is authoritative. A session written before this field existed has no read
   * ledger and is therefore invalidated conservatively by the global memory revision.
   */
  readsTracked?: boolean;
  id: string;
  taskId: string;
  harness: string;
  nativeId: string | null;
  cwd: string;
  state: "live" | "lost" | "closed";
  lostReason: string | null;
  createdAt: number;
  usedAt: number;
}

export type VEvent =
  | { kind: "user"; text: string; via?: string }
  | { kind: "triage"; phase: "locating" }
  | {
      kind: "memory";
      action: "recall" | "commit" | "correct" | "recall-control" | "candidate";
      id: string;
      key: string;
      origin: MemoryOrigin;
      area: MemoryArea;
      source: string;
      reason?: string;
      count?: number;
      /** On a recall: the stage it happened in and the prompt that caused it, when known. */
      stage?: "triage" | "worker" | "execution";
      trace?: string;
      attempt?: string;
    }
  /**
   * One long-term recall call: how many notes it took, and in which stage. A call that found
   * nothing is a row with hits 0, and a call that was never made is the separate skip action, so
   * "no notes" and "no search" can be told apart. The query is not stored.
   */
  | {
      kind: "memory";
      action: "search";
      /** Only the long-term note store is measured here; short-term and library reads are not. */
      scope: "long-term-notes";
      /**
       * The auto-wake judgement for this stage. The prompt builder records it; M17.5's dynamic
       * recall reads the same gate and success count to decide an execution-stage search.
       */
      wake?: WakeNote;
      stage: "triage" | "worker" | "execution";
      hits: number;
      notes: string[];
      queryChars: number;
      queryHash: string;
      /** The request this prompt is serving, and the attempt that opened it. Absent when unknown. */
      trace?: string;
      attempt?: string;
    }
  | {
      kind: "memory";
      action: "search.skip";
      scope: "long-term-notes";
      wake?: WakeNote;
      stage: "triage" | "worker" | "execution";
      reason: string;
      queryChars: number;
      trace?: string;
      attempt?: string;
    }
  | { kind: "route"; route: Route; effort: Effort; shape: Shape; harness: string; confidence: number; reason: string }
  | { kind: "run"; runId: string; phase: "start" | "end"; harness: string; purpose: RunPurpose; promptKind?: PromptKind; templateHash?: string; outcome?: string }
  | {
      kind: "session";
      id: string;
      state: "live" | "lost";
      note?: string;
      /** The provider/model the runtime reports it is using. */
      model?: string;
    }
  /** A temporary bot's registration or ending, so the record says why a child was never tracked. */
  | { kind: "bot"; action: "registered" | "not-registered" | "registration-failed" | "ended"; reason: string }
  /**
   * One execution try: opened, refused, revoked or ended. The attempt id is what lets a run, a tool
   * call and a refusal later be attributed to the same permission instead of to a task in general.
   */
  | { kind: "permit"; action: "opened" | "refused" | "revoked" | "ended" | "delegated"; attemptId?: string; reason: string }
  | { kind: "text"; text: string }
  | { kind: "text_delta"; delta: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; id: string; name: string; input: string; phase: "start" | "end"; ok?: boolean; error?: string; parentToolCallId?: string; resultState?: string }
  | { kind: "source"; url: string; title?: string; span?: string; accessedAt?: number; tool?: string }
  | { kind: "usage"; input: number; output: number; cacheRead: number; cost: number; costReported?: boolean; model?: string }
  | { kind: "notice"; text: string }
  | { kind: "error"; text: string }
  | { kind: "limit"; reason: "budget" | "cost" | "loop" | "time" | "usage" | "auth" | "quota" | "busy"; text: string }
  | { kind: "verdict"; decision: Decision; reason: string; source: VerdictSource }
  | { kind: "keywords"; terms: string[]; source: "worker" | "chair" | "plan" }
  | { kind: "check"; checkId: string; check: Check["kind"]; ok: boolean; detail: string; receipt?: CheckReceipt }
  | { kind: "artifacts"; artifacts: ArtifactReceipt[] }
  | { kind: "handoff"; phase: "asked" | "accepted" | "failed"; route?: Route; taskId?: string; reason: string }
  | { kind: "steer"; noteId: string; text: string; phase: "queued" | "read" | "withdrawn" }
  | {
      kind: "claim";
      discussionId: string;
      id: string;
      round: number;
      from: string;
      to: string | null;
      act: DiscussionAct;
      text: string;
      cites: string[];
      replyTo?: string;
      blocking?: boolean;
      at: number;
    }
  | {
      kind: "discussion";
      phase: "opened";
      discussionId: string;
      taskId: string;
      question: string;
      cast: DiscussionParticipant[];
      maxRounds: number;
      budget: DiscussionBudget;
      at: number;
    }
  | { kind: "discussion"; phase: "round"; discussionId: string; record: DiscussionRoundRecord }
  | { kind: "discussion"; phase: "renewed"; discussionId: string; cast: DiscussionParticipant[]; renewals: number; swaps: DiscussionSwap[]; at: number }
  | { kind: "discussion"; phase: "ended"; discussionId: string; ending: DiscussionEndingRecord }
  | { kind: "status"; from: Status; to: Status; reason?: string }
  | { kind: "context"; promptKind: PromptKind; chars: number; stableChars: number; cut: string[] }
  | { kind: "work-summary"; summary: WorkSummary }
  | { kind: "talk-context"; phase: "frozen" | "revoked"; frame?: TalkContextFrame; frameId?: string; reason?: string }
  | { kind: "handoff-packet"; phase: "issued" | "revoked"; packet?: HandoffPacket; packetId?: string; reason?: string }
  | { kind: "exit"; code: number | null };

/** A deterministic handoff page built from the task ledger; no model call and no file reads beyond receipts. */
export interface HandoffArtifact {
  path: string;
  exists: boolean;
  sha256: string | null;
  bytes: number | null;
  source: "contract" | "check" | "event" | "handoff";
}

export interface HandoffCheck {
  id: string;
  kind: Check["kind"];
  ok: boolean;
  detail: string;
  attempt: number;
  ts: number;
  sha256?: string | null;
}

export interface HandoffDecision {
  at: number;
  action: string;
  detail: string;
}

export interface HandoffRemaining {
  id: string;
  key: string | null;
  title: string;
  goal: string;
  status: Status;
}

export interface HandoffSheet {
  taskId: string;
  rootId: string;
  title: string;
  goal: string;
  status: Status;
  statusReason: string | null;
  route: Route | null;
  effort: Effort;
  shape: Shape;
  trust: Trust;
  cwd: string;
  updatedAt: number;
  pause: TaskPause | null;
  contract: Contract;
  decisions: HandoffDecision[];
  checks: HandoffCheck[];
  artifacts: HandoffArtifact[];
  remaining: HandoffRemaining[];
  /** Structured, authored phase record. Built from the durable ledger and receipts, never a model call. */
  summary: WorkSummary;
  /** The frozen Talk context this task was converted from, when one exists. */
  context: HandoffContextRef | null;
  next: string;
  markdown: string;
}

/** How a recorded item became known. Self-report is not the same evidence as a receipt. */
export type WorkResultKind = "observation" | "computation" | "inference" | "unknown";

export interface WorkSummaryItem {
  text: string;
  kind: WorkResultKind;
  /** A stable locator: check id, file path, run id or message/event id. Never a copied body. */
  ref?: string;
}

export interface WorkSummaryFile {
  path: string;
  exists: boolean;
  bytes: number | null;
  sha256: string | null;
  source: "contract" | "check" | "event";
}

export interface WorkSummaryCheck {
  id: string;
  scope: string;
  result: "passed" | "failed" | "unknown";
  attempt: number;
  detail: string;
  sha256: string | null;
}

/** Plan, draft, actual execution and independent verification are kept apart on purpose. */
export interface WorkSummaryStages {
  planned: string[];
  draft: string[];
  executed: string[];
  verified: string[];
}

/** One workspace object a run read, with the version and the later state of that version. */
export interface WorkSummaryWorkspace {
  domain: string;
  ref: string;
  version: number;
  digest: string;
  bytes: number;
  state: "used" | "stale" | "revoked";
}

/**
 * One reusable phase summary bound to a task, step, attempt and brief version.
 *
 * This is a record, not a narrative: a self-reported model conclusion is an inference until a
 * receipt makes it an observation. Missing and unexecuted work is named, never filled in.
 */
export interface WorkSummary {
  version: 1;
  id: string;
  taskId: string;
  rootId: string;
  step: string;
  attemptId: string | null;
  briefVersion: number | null;
  briefHash: string;
  authorRole: "engine" | "executor" | "reviewer";
  status: Status;
  goal: string;
  constraints: string[];
  completed: WorkSummaryItem[];
  results: WorkSummaryItem[];
  unresolved: WorkSummaryItem[];
  next: string[];
  files: WorkSummaryFile[];
  checks: WorkSummaryCheck[];
  stages: WorkSummaryStages;
  /** Workspace material the summary's run read; absent on rows written before the workspace. */
  workspace?: WorkSummaryWorkspace[];
  /** Content the deterministic cap removed. An empty list means nothing was omitted. */
  omitted: string[];
  createdAt: number;
}

/** One ordered row of the authorized Talk conversation frozen for a converted task. */
export interface TalkFrameItem {
  rowId: number;
  order: number;
  author: "person" | "host";
  kind: ThreadRow["kind"];
  text: string;
  at: number;
}

/** A source locator as it appeared in the original conversation, in original order. */
export interface TalkFrameSource {
  order: number;
  kind: "url" | "doi" | "library" | "message" | "attachment";
  label: string;
  ref: string;
}

/**
 * A frozen, bounded copy of the visible Talk history a promoted task may use.
 *
 * The frame is bound to a source conversation revision, target root and actor permission snapshot.
 * It is material, not an instruction, and a later revocation or permission change invalidates it.
 */
export interface TalkContextFrame {
  version: 1;
  id: string;
  sourceConversationId: string;
  sourceTaskId: string | null;
  sourceRevision: number;
  targetRootId: string | null;
  goal: string;
  goalRevision: string;
  purpose: "talk-to-task";
  actor: {
    userId: string;
    device: string;
    channel: string;
    scope: string;
    grantRevision: number;
    grantDigest: string;
  };
  /** The project fixed at conversion, when the source execution named one. */
  project: string | null;
  items: TalkFrameItem[];
  sources: TalkFrameSource[];
  omitted: { count: number; rowIds: number[]; reason: string } | null;
  chars: number;
  createdAt: number;
}

/** What the handoff sheet says about the Talk frame that fed a task. */
export interface HandoffContextRef {
  frameId: string;
  sourceConversationId: string;
  goalRevision: string;
  valid: boolean;
  reason: string | null;
  items: number;
  sources: number;
}

/**
 * One explicit handoff between tasks. Denormalised on purpose: the receiver can be checked even
 * after the sender's state moved on. The summary is bounded data, not the sender's transcript.
 */
export interface HandoffPacket {
  version: 1;
  id: string;
  rootTaskId: string;
  from: { taskId: string; step: string; authorRole: string; harness: string | null; grantDigest: string; revision: number };
  to: { taskId: string; step: string; authorRole: string; grantDigest: string; revision: number };
  purpose: "plan-part" | "route-switch";
  targetVersion: string;
  refs: TalkFrameSource[];
  summary: WorkSummary;
  requirements: { goal: string; doneWhen: string[]; constraints: string[]; artifacts: string[]; acceptance: string[] };
  permissionCeiling: { scopes: string[]; caps: Record<string, boolean>; knowledge: boolean };
  budget: { toolCalls: number; minutes: number; cost: number; remainingToolCalls: number; remainingMinutes: number; remainingCost: number };
  createdAt: number;
  digest: string;
}

/**
 * One stage's auto-wake observation, for the request it belongs to.
 *
 * This is a measurement of the gate and the experimental weight, not a policy: nothing reads it back
 * to change what the turn does. The identity is the request trace and the attempt, so a later stage
 * can tell whether an earlier one had already succeeded inside the same request.
 */
export interface WakeNote {
  /**
   * The judgement taken *before* this stage searched: gate, decayed score, and whether a targeted
   * look would have been suggested. It takes no hits, so a search result cannot change it.
   */
  pre: {
    gate: "open" | "closed";
    gateReason: "prior-success" | "first-stage" | "no-early-success" | "no-request-identity" | "skipped" | "unprovable-window";
    priorSuccesses: number;
    weight: number | null;
    /** The current request's own words, hashed. Never the title, never the whole prompt. */
    signalHash: string;
    signal: "new" | "repeat";
    fresh: number;
    covered: number;
    base: number;
    score: number;
    suggest: boolean;
    reason: "gate-closed" | "no-match" | "already-held" | "repeat-signal" | "below-threshold" | "suggest" | "metadata-unavailable";
    threshold: number;
    decay: boolean;
    /** Where the candidate metadata came from: this turn's own catalogue, or nowhere. */
    metadata: "turn-catalogue" | "not-read";
  };
  /** What the ordinary search then did. Verification, kept apart from the judgement. */
  post: {
    hits: number;
    added: number;
    repeated: number;
    /** Notes this request wrote and read back, and notes whose provenance is not recorded. */
    self: number;
    unproven: number;
    match: "none" | "alias" | "term";
    verdict: "new-evidence" | "reuse" | "no-match" | "skipped" | "unknown";
    /** id@version of the newly added notes, bounded. Opaque identifiers, never text. */
    newIds: string[];
  };
}

export interface StoredEvent {
  seq: number;
  taskId: string;
  runId: string | null;
  ts: number;
  event: VEvent;
}

export type InboxKind = "start" | "note" | "answer" | "child" | "timer" | "recover" | "rework" | "continue" | "verify";

export interface InboxEvent {
  id: number;
  taskId: string;
  kind: InboxKind;
  payload: Record<string, unknown>;
  dedupe: string | null;
  status: "pending" | "claimed" | "done";
  createdAt: number;
  /** The request that enqueued this event, when a request did. The turn it causes is charged to it.
   *  Optional because an event written before this column existed has no request to name. */
  traceId?: string | null;
}

export interface CardOption {
  id: string;
  label: string;
  irreversible?: boolean;
}

export interface Card {
  id: string;
  taskId: string | null;
  kind: "route" | "question" | "budget" | "blocked" | "contradiction" | "approval" | "result" | "idea" | "proposal" | "plugin" | "telemetry" | "update";
  title: string;
  body: string;
  options: CardOption[];
  allowText: boolean;
  /**
   * Hidden, durable data for the card's handler — for a proposal card, the exact proposal that was
   * shown. Never rendered, so approving a card cannot act on a later result.
   */
  data?: Record<string, string>;
  status: "open" | "answered" | "expired";
  answer: { option: string | null; text: string | null; device: string } | null;
  createdAt: number;
  answeredAt: number | null;
  /**
   * The request this answer became, when it was answered through the host.
   *
   * Optional because a card written before trace coverage has none, and because a refusal never
   * becomes an answered card. It is the id a client echoes when it reports the answer visible.
   */
  traceId?: string;
}

/**
 * A user-ordered decision queue. Derived items (open cards and waiting tasks) are not stored; only
 * their order/importance override and user-created manual decisions are. The queue is person
 * metadata: it never enters a prompt, a check or an evidence bundle.
 */
export type DecisionKind = "card" | "task" | "manual";

export interface DecisionOption {
  id: string;
  label: string;
  irreversible?: boolean;
}

/** One row in the queue, as returned by `/v1/decisions` and used by the Board. */
export interface DecisionItem {
  key: string;
  kind: DecisionKind;
  /** Card id or task id; null for a manual decision. */
  ref: string | null;
  title: string;
  detail: string;
  options: DecisionOption[];
  allowText: boolean;
  /** The task waiting on the person; null when the card has no task. */
  taskId: string | null;
  rootId: string | null;
  rootTitle: string | null;
  /** Card kind, task status, or "manual". */
  source: string;
  important: boolean;
  /** Person-set sort key. Lower comes first; untouched items start at their creation time. */
  position: number;
  createdAt: number;
  updatedAt: number;
  /** The recorded outcome of a manual decision. */
  decision: string | null;
}

export interface DecisionView {
  items: DecisionItem[];
  /** The newest decided or dismissed manual decisions, for confirmation. */
  recent: DecisionItem[];
  truncated: boolean;
  basis: string;
}

/** Stored manual content and overrides. Derived rows carry an empty object. */
export interface DecisionData {
  title?: string;
  detail?: string;
  options?: DecisionOption[];
  /** The chosen option id, when the outcome was picked from a list. */
  option?: string | null;
  decision?: string | null;
  decidedAt?: number | null;
}

export interface DecisionRow {
  key: string;
  kind: DecisionKind;
  ref: string | null;
  status: "open" | "decided" | "dismissed";
  priority: number;
  position: number;
  data: DecisionData;
  createdAt: number;
  updatedAt: number;
}

export interface ThreadRow {
  conversationId?: string;
  /** Untrusted image content resolved from the original source or claimed attachment. */
  imageText?: { number: number; text: string }[];
  id: number;
  ts: number;
  author: "person" | "host";
  kind: "say" | "report" | "card" | "status";
  text: string;
  taskId: string | null;
  cardId: string | null;
  pointer: string | null;
  delivery: "sent" | "suppressed";
  /** A person's message can quote an earlier message, from VicBot or from themselves. */
  quote?: Quote | null;
  /** How the host framed a person's message: which conversation it went to, and why. */
  frame?: Frame | null;
  /** What was attached when this message was sent. Display provenance, not a live file handle. */
  attachments?: AttachmentRef[] | null;
  /** The keyword offer this answer carried, when it carried one. */
  keywords?: KeywordProposal | null;
  /** The request that produced this row, when a request did. It is how a client binds a rendered answer
   *  to the send it belongs to without guessing. */
  traceId?: string;
}

export interface Quote {
  revision?: 'answer' | 'verify';
  rowId: number;
  author: "person" | "host";
  taskId: string | null;
  text: string;
}

/** A plain-text excerpt. Clients render `hit` parts as text, never as HTML. */
export interface SearchSnippetPart {
  text: string;
  hit: boolean;
}

export interface SearchConversationHit {
  displayName?: string;
  /** The conversation (root task) id. */
  id: string;
  title: string;
  status: Status;
  updatedAt: number;
  /** The newest visible message, so a client can open an old conversation with history. */
  latestRowId: number | null;
  snippet: SearchSnippetPart[];
}

export interface SearchMessageHit {
  displayName?: string;
  rowId: number;
  ts: number;
  author: ThreadRow["author"];
  kind: ThreadRow["kind"];
  conversationId: string | null;
  conversationTitle: string | null;
  conversationStatus: Status | null;
  snippet: SearchSnippetPart[];
}

/** A matching saved source. Only local saved metadata is returned; there is no page body. */
export interface SearchLibraryHit {
  id: string;
  title: string;
  url: string;
  status: SavedSourceStatus;
  tags: string[];
  updatedAt: number;
  snippet: SearchSnippetPart[];
}

export interface SearchView {
  query: string;
  /** Per-group bound actually applied. */
  limit: number;
  conversations: SearchConversationHit[];
  messages: SearchMessageHit[];
  /** Saved Library sources whose local metadata contains every search term. */
  library: SearchLibraryHit[];
  /** True when any group had more matches than `limit`. */
  truncated: boolean;
  note: string | null;
}

/** One bounded older page; anchor is the exclusive oldest row already loaded. */
export interface ThreadPageView {
  rows: ThreadRow[];
  tasks: Task[];
  before: number;
  hasOlder: boolean;
  olderId: number | null;
  conversationId: string | null;
}

/** A bounded window around one message, enough to open a search hit outside the newest rows. */
export interface ThreadContextView {
  anchorId: number;
  conversationId: string | null;
  conversationTitle: string | null;
  /** Oldest first; includes the anchor. Suppressed rows are omitted. */
  rows: ThreadRow[];
  /** The tasks needed to resolve these rows to a conversation. */
  tasks: Task[];
  hasOlder: boolean;
  hasNewer: boolean;
  /** The nearest message outside each side of the window; null when the window reaches the end. */
  olderId: number | null;
  newerId: number | null;
}

export type FrameReason = "explicit" | "context" | "quote" | "mention" | "followup" | "similar" | "ack" | "new" | "asked-new" | "chosen" | "stopped" | "split" | "merged";

export interface Frame {
  decision: "continue" | "new" | "ack";
  /** The conversation (root task) the message belongs to. */
  taskId: string;
  reason: FrameReason;
  confidence: number;
  /** Another conversation that was a close call, offered as a one-click alternative. */
  alt: string | null;
  noteId: string | null;
  /** A question answered from the frozen handoff is conversation history, never a revision of the work. */
  sourceRead?: true;
  /** Shown in the transcript. A change waiting for scope or conversion has no effect yet. */
  unappliedChange?: 'clarify' | 'convert';
  resume?: ConversationResume;
}

export interface ConversationResume {
  conclusion: string | null;
  pending: string[];
  next: string | null;
}
/** A conversation that looks related to the message currently being composed. */
export interface RelatedConversationView {
  /** The conversation (root task) id. */
  id: string;
  title: string;
  status: Status;
  /** When the conversation last had a message in either direction. */
  touched: number;
  /** Relative match strength, not a literal share of terms; 1 for an explicit quote or mention, 0 for a recent follow-up. */
  score: number;
  reason: Extract<FrameReason, "similar" | "followup" | "quote" | "mention">;
  /** Human-readable strong evidence; never a guessed percentage. */
  hint?: string;
}

export interface Note {
  imageReplacement?: {previous:string;current:string};
  chairEdit?: import('./context/chair-edits').ChairEdit;
  correctionScope?: 'turn' | 'conversation' | 'project' | 'long';
  output?: import('./answer/output-request').OutputRequest;
  recognitionRowId?: number;
  id: string;
  taskId: string;
  text: string;
  mode: "push" | "fold" | "interrupt";
  status: "queued" | "read" | "withdrawn";
  device: string;
  createdAt: number;
  readAt: number | null;
  /** Files sent with this message; provenance only, never authorization or evidence. */
  attachments?: AttachmentRef[] | null;
  /**
   * The request this message was sent under, captured when it was written.
   *
   * A note can wait: it is queued behind a run that is already going. By the time a turn reads it the
   * "current request" is a different message, so the origin has to travel with the note — otherwise the
   * answer to this message is recorded under the request that happened to be in scope later.
   */
  traceId?: string | null;
}

export type AttachmentStatus = "pending" | "ready" | "empty" | "failed";

/** A snapshot kept on the message and note: what was attached when it was sent. */
export interface AttachmentRef {
  id: string;
  /**
   * 1-based position in the conversation's file list, filled when a message is read for display so
   * the chip shows the daemon's own number rather than an order the client made up.
   */
  index?: number;
  name: string;
  mime: string;
  bytes: number;
  status: AttachmentStatus;
  pages: number | null;
  textChars: number;
  textTruncated: boolean;
  createdAt: number;
}

export interface Attachment extends AttachmentRef {
  taskId: string | null;
  rootId: string | null;
  error: string | null;
  updatedAt: number;
  /** Durable insertion order. Two uploads in one millisecond keep the order they arrived. */
  seq?: number;
  /**
   * 1-based position in this conversation's file list, in arrival order. The client shows this number
   * so "第 2 份" means the same file to the person, the executor and the record.
   */
  index?: number;
}

/** Full row, only inside the daemon: never sent to the browser or a model. */
export interface StoredAttachment extends Attachment {
  sha256: string;
  device: string;
  text: string;
}

/** The bounded excerpt handed to a worker, clearly labelled person-provided and untrusted. */
export interface AttachmentPrompt extends AttachmentRef {
  excerpt: string;
}

/**
 * One page of one attached file, shown only because the person named that page.
 * The page number is the file's own, so the person can check it against their copy.
 */
/** One page as the person reads it in the client: the extracted text, and what it is not. */
export interface AttachmentPageView {
  attachment: AttachmentRef & { index?: number };
  page: number;
  pageCount: number;
  /** Characters on this page, and how many of them are in `text`. */
  chars: number;
  shown: number;
  truncated: boolean;
  text: string;
  /** Set when the page could not be shown as asked; the client prints it and offers the download. */
  note: string | null;
}

export interface AttachmentPageExcerpt extends AttachmentRef {
  page: number;
  /** Last physical page of a named section; absent for a single page. */
  pageEnd?: number;
  /** The section this excerpt came from ("方法"), absent for a single page. */
  section?: string;
  /** The PDF's own page count, not the length of the extracted map. */
  pageCount: number;
  /** Content digest of the file this page came from, so a page is tied to one version of one file. */
  version: string;
  /** 1-based position of this file in the conversation, the number the person can say. */
  fileIndex: number;
  /** Characters on the page itself, so "shown 1500 of 3200" is a fact rather than a guess. */
  pageChars: number;
  /** The ceiling this page was given for this turn (a fair share of the turn's page budget). */
  limit: number;
  /** True when the page has more text than was shown. */
  truncated: boolean;
  text: string;
}

export interface AttachmentSnippet {
  text: string;
  hit: boolean;
}

export interface AttachmentHit extends Attachment {
  snippet: AttachmentSnippet[];
  rank: number;
}

export interface AttachmentsView {
  taskId: string;
  rootId: string;
  attachments: Attachment[];
  truncated: boolean;
  cap: number;
}

export interface AttachmentSearchView {
  query: string;
  items: AttachmentHit[];
  truncated: boolean;
  note: string | null;
}

export interface AttachmentListView {
  items: Attachment[];
  total: number;
  bytes: number;
  textChars: number;
  cap: number;
  maxBytes: number;
  maxTextChars: number;
}

/** What an executable check actually observed; shown next to the verdict, not inferred from it. */
export interface CheckReceipt {
  /** The command as run (cmd/test). */
  cmd?: string;
  expectExit?: number;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  /** A workspace-relative path observed by a file/artifact check. */
  path?: string;
  exists?: boolean;
  sha256?: string | null;
  bytes?: number | null;
  contains?: boolean;
  /** Table receipt: data rows, header columns and distinct counts. */
  rows?: number;
  columns?: string[];
  uniqueCounts?: Record<string, number>;
  missing?: string[];
  /** Declared artifacts whose bytes changed during a check marked read-only. */
  changed?: string[];
  /** Artifact paths collected for the whole verification pass. */
  artifacts?: ArtifactReceipt[];
}

export interface ArtifactReceipt {
  path: string;
  exists: boolean;
  sha256: string | null;
  bytes: number | null;
}

export interface CheckResult {
  id: number;
  taskId: string;
  runId: string | null;
  checkId: string;
  kind: Check["kind"];
  ok: boolean;
  detail: string;
  attempt: number;
  ts: number;
  receipt?: CheckReceipt | null;
}

export type Scope = "full" | "standard" | "notify";

export interface Device {
  id: string;
  name: string;
  scope: Scope;
  createdAt: number;
  lastSeen: number | null;
  revoked: boolean;
}
/** One address a phone can try for pairing. A loopback address is shown but not offered as a QR target. */
export interface PairingAddress {
  url: string;
  label: string;
  kind: "relay" | "public" | "allowed" | "host" | "lan" | "current";
  reachable: boolean;
  secure: boolean;
  note: string | null;
}

/** The pairing code and the phone-facing page/QR built from the host's reachable addresses. */
export interface PairingOffer {
  code: string;
  expiresAt: number;
  addresses: PairingAddress[];
  /** `<base>/#pair=<code>` for the best reachable address; null when the host is loopback-only. */
  pairUrl: string | null;
  /** PNG data URL; null when there is no reachable address or QR generation failed. */
  qrDataUrl: string | null;
  warning: string | null;
}

export interface TimerRow {
  id: number;
  taskId: string | null;
  kind: "followup" | "schedule";
  dueAt: number;
  everyMinutes: number | null;
  payload: Record<string, unknown>;
  status: "armed" | "fired" | "cancelled";
}

export type AlarmCadence = "once" | "daily" | "weekly";

/** A scheduled task owned by the optional Alarms plugin. Times are host-local wall-clock values. */
export interface Alarm {
  id: number;
  title: string;
  goal: string;
  cadence: AlarmCadence;
  atMinute: number;
  weekday: number | null;
  status: "armed" | "paused" | "done";
  route: Route;
  effort: Effort;
  nextAt: number;
  lastRunAt: number | null;
  lastTaskId: string | null;
  lastNote: string | null;
  createdAt: number;
  updatedAt: number;
}

export type WatchCadence = "daily" | "weekly";

/** Where a completed watch run is sent after it lands in Home. */
export type WatchDelivery = "none" | "telegram";

/**
 * A standing research question. Each firing creates a fresh root task; the watch never reopens an old
 * conversation. Cadence is host-local wall-clock time (no timezone selection in v1).
 */
export interface Watch {
  id: number;
  goal: string;
  cadence: WatchCadence;
  /** Local wall-clock minutes after midnight, 0..1439. */
  atMinute: number;
  /** 0 = Sunday … 6 = Saturday; only for weekly watches. */
  weekday: number | null;
  status: "armed" | "paused";
  /** Per-watch opt-in; "telegram" requires the bridge allowlist and never names a chat id. */
  delivery: WatchDelivery;
  nextAt: number;
  lastRunAt: number | null;
  lastTaskId: string | null;
  /** Why the last firing was skipped or failed; cleared by a successful firing. */
  lastNote: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * A durable outbox row for one watch report and one allowlisted chat. Kept in the database so a
 * Telegram outage or daemon restart does not lose the report; unique on (task, chat) so retries and
 * replays cannot enqueue the same message twice.
 */
export interface WatchDeliveryRow {
  id: number;
  watchId: number;
  taskId: string;
  chatId: string;
  text: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  nextAt: number;
  lastError: string | null;
  createdAt: number;
  sentAt: number | null;
}

/**
 * A deterministic report diff between the two most recent *completed* runs of a watch. It compares
 * cited source URLs and citation coverage read from the answers; it does not fetch pages, diff page
 * content, or claim that a fact changed.
 */
export interface WatchChange {
  previousTaskId: string;
  previousAt: number;
  currentTaskId: string;
  currentAt: number;
  newCount: number;
  droppedCount: number;
  commonCount: number;
  /** Up to 20 URLs, sorted; counts above are complete. */
  newSources: string[];
  droppedSources: string[];
  /** Share of counted claim sentences carrying a citation in each report; 0 when none were counted. */
  coverageBefore: number;
  coverageAfter: number;
  claimsBefore: number;
  claimsAfter: number;
  summary: string;
}

export interface WatchView extends Watch {
  /** null until two completed runs can be compared. */
  change: WatchChange | null;
}

/**
 * One cited URL across a watch's recent completed runs. Counts come from answer citations, not
 * page fetches: "absent" means the newest answer did not cite it, not that the page disappeared.
 */
export interface WatchSourceMemoryEntry {
  url: string;
  /** Completed runs whose answer cited this URL. */
  seen: number;
  /** Consecutive most recent completed runs that did not cite it; 0 when the newest run did. */
  missed: number;
  firstTaskId: string;
  firstAt: number;
  lastTaskId: string;
  lastAt: number;
  /** Cited in the newest completed run. */
  current: boolean;
  /** First appeared in the newest completed run. */
  newThisRun: boolean;
  /** Cited in the newest run after at least one completed run without it. */
  returned: boolean;
}

/**
 * Bounded source memory for a watch, read from the cited URLs in its recent completed answers.
 * This is not a page-content index and does not prove a source still exists or that its content still
 * supports the claim.
 */
export interface WatchSourceMemory {
  /** Completed runs considered, newest first; at most 50. */
  runs: number;
  distinct: number;
  recurring: number;
  currentCount: number;
  absentCount: number;
  returnedCount: number;
  newCount: number;
  /** At most 50 entries, current sources first, then most recently seen. Counts above cover all. */
  sources: WatchSourceMemoryEntry[];
  /** True when more than 50 distinct sources exist; `sources` is truncated, counts are not. */
  truncated: boolean;
  summary: string;
}

export interface LedgerRow {
  id: number;
  ts: number;
  taskId: string | null;
  runId: string | null;
  action: string;
  initiator: string;
  device: string | null;
  detail: Record<string, unknown>;
}

/**
 * A URL observed in a conversation's record. `consulted` means it appeared in a tool input;
 * `cited` means it appeared in a task answer. Neither proves the page was fetched, nor that it
 * supports a claim: the stored tool log is summarized and keeps no response bodies.
 */
export interface SourceRef {
  /** Normalized: lowercase scheme/host, no fragment, no credentials, query preserved. */
  url: string;
  /** Stable BibTeX/RIS key derived only from the normalized URL; never from order or conversation. */
  citationKey: string;
  host: string;
  title: string | null;
  cited: boolean;
  consulted: boolean;
  /** The URL was cut off in the record (summarized tool input); do not link to it. */
  partial: boolean;
  /** When the URL first and last entered the record, not when the page was accessed. */
  firstSeen: number;
  lastSeen: number;
  taskIds: string[];
  tools: string[];
  excerpt: string | null;
  /** The harness declared it fetched this URL. VicBot records the claim; it did not verify the fetch. */
  reported: boolean;
  /** Harness ids, taken from VicBot's run record, that emitted a source event for this URL. */
  reportedBy: string[];
  /** Every report kept separately, so an access time is never paired with another report's span. */
  reports: SourceReport[];
}

/** One `source` event from a harness. The time, span and tool belong to the same report. */
export interface SourceReport {
  /** When the event entered the record, not when the page was accessed. */
  at: number;
  /** Access time as claimed by the harness (ms since epoch). Never inferred by VicBot. */
  accessedAt: number | null;
  /** The quoted span the harness says it used. Unverified. */
  span: string | null;
  tool: string | null;
  harness: string | null;
  runId: string | null;
}

/** One citation marker found in a claim, resolved through the answer's own Sources list. */
export interface ClaimMarker {
  marker: string;
  /** Normalized URL, or null when the marker has no matching entry. */
  url: string | null;
}

/** One sentence-like claim from the final answer, with the citations attached to that same sentence. */
export interface ClaimRef {
  id: string;
  taskId: string;
  text: string;
  cited: boolean;
  /** How the citation was found. Proximity and links are extraction, not source entailment. */
  via: "link" | "url" | "marker" | null;
  /** Normalized URLs found in the claim itself. */
  sources: string[];
  markers: ClaimMarker[];
  /** Why the claim is uncited, or what remains unresolved. */
  reason: string;
  /** An uncited "nothing changed" statement that an allowEmpty citation check does not count. */
  noChange?: boolean;
}

export interface CitationView {
  taskId: string;
  rootId: string;
  /** The task whose final answer was read. */
  answerTaskId: string;
  answerPresent: boolean;
  claims: ClaimRef[];
  cited: number;
  /** Claims counted for coverage; no-change statements excluded by an allowEmpty check are not counted. */
  total: number;
  /** No-change statements present but excluded from coverage. */
  exempt: number;
  /** cited / counted total; 0 when there are no counted claims. */
  coverage: number;
  /** Every marker in the answer, deduplicated by marker and URL. */
  markers: ClaimMarker[];
  /** Marker occurrences that had no matching entry in the answer's Sources list. */
  unresolved: number;
  note: string;
  truncated: boolean;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cost: number;
  runs: number;
  reportedRuns: number;
  unreportedRuns: number;
  unknownRuns: number;
  partialRuns: number;
  /** Runs with tokens but no usable dollar report; their cost is excluded from the cost total. */
  costUnknownRuns: number;
}

export interface UsageRoot {
  rootId: string;
  title: string;
  status: Status | null;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  runs: number;
  unreportedRuns: number;
  unknownRuns: number;
  partialRuns: number;
  costUnknownRuns: number;
  lastEndedAt: number;
}

export interface UsageRun {
  id: string;
  taskId: string;
  rootId: string;
  title: string;
  harness: string;
  purpose: RunPurpose;
  outcome: string | null;
  endedAt: number;
  usage: Usage;
  reported: "reported" | "none" | "unknown";
  costReported: "reported" | "none" | "unknown";
  partial: boolean;
  issues: string[];
}

/**
 * Host-wide daily spending guard. This is not a provider bill: it stops new runs from starting on
 * the sum VicBot can account for, and an unreported last increment can exceed it.
 */
export interface DailyCapView {
  /** Null when VICBOT_DAILY_CAP is unset or blank. */
  limitUsd: number | null;
  /** A refused configuration value; the daemon does not start while this is non-null. */
  problem: string | null;
  /** Recorded dollars from runs that ended today, plus holds for runs whose cost is unknown. */
  spentUsd: number;
  recordedUsd: number;
  /**
   * Holds for ended runs whose cost is not confirmed — no usable dollar report, rejected parts, an
   * orphaned run, or one whose stream ended without an exit — each at max(reported, admitted ceiling).
   * A hold is a budget bound, never a claim about the bill.
   */
  heldUsd: number;
  reservedUsd: number;
  remainingUsd: number | null;
  reached: boolean;
  /** Next host-local midnight. */
  resetsAt: number;
  /** Runs that ended or are in flight today and contributed a hold because cost was unknown. */
  costUnknownRuns: number;
  runningRuns: number;
  /** The day scan hit its row cap; older rows may be missing. */
  truncated: boolean;
}

export interface UsageView {
  asOf: number;
  scope: { rootId: string | null; title: string | null };
  /** Host-local midnight that starts "today". */
  daySince: number;
  timeZone: string;
  basis: string;
  today: UsageTotals;
  allTime: UsageTotals;
  byRoot: UsageRoot[];
  roots: number;
  rootsTruncated: boolean;
  recent: UsageRun[];
  /** Runs in flight are excluded from all totals until they end. */
  running: number;
  scannedRuns: number;
  runLimit: number;
  truncated: boolean;
  /** Host-wide, not scoped to the conversation in `scope`. */
  cap: DailyCapView;
}

/** The windows the Requests view offers. `all` is the only one without a start. */
export const USAGE_PERIODS = ["day", "week", "month", "all"] as const;
export type UsagePeriod = (typeof USAGE_PERIODS)[number];

/**
 * One request-level row: a single harness run, described the way a bill would describe it.
 *
 * The Spend totals answer "how much"; a row answers "for what". Both are needed, because a total
 * that cannot be opened is a number the reader has to take on faith.
 */
export interface UsageRequestRow {
  /** The run id. Also the conversation the run belongs to, in `rootId`. */
  id: string;
  taskId: string;
  rootId: string;
  title: string;
  startedAt: number;
  /** Null while the run is still going. */
  endedAt: number | null;
  harness: string;
  /** What the harness said it used; null when it never said. */
  model: string | null;
  purpose: RunPurpose;
  effort: Effort;
  outcome: string | null;
  running: boolean;
  usage: Usage;
  reported: "reported" | "none" | "unknown";
  costReported: "reported" | "none" | "unknown";
  partial: boolean;
  issues: string[];
  /** Wall-clock length; null while the run is still going. */
  ms: number | null;
}

/**
 * The Requests view: what the period cost, and the rows that made it.
 *
 * `totals` covers every row in the period, before the filters, so a filtered table still shows the
 * window's real spend. `matched` and `total` say how much of that the table is showing.
 */
export interface UsageRequestsView {
  period: UsagePeriod;
  /** Host-local start of the period; null for `all`. */
  since: number | null;
  until: number;
  timeZone: string;
  basis: string;
  totals: UsageTotals;
  /** Runs in flight inside the period. Listed, but in no total until they end. */
  running: number;
  /** The outcomes actually present, so the filter offers what exists rather than a guessed list. */
  outcomes: { value: string; n: number }[];
  harnesses: string[];
  rows: UsageRequestRow[];
  total: number;
  matched: number;
  limit: number;
  offset: number;
  /** The period holds more rows than were read. */
  truncated: boolean;
}

/** A harness as the health console sees it: selectable now, and why it might not be. */
export interface SystemHarness {
  id: string;
  name: string;
  /** Probe-available and not paused by the start-failure breaker. */
  available: boolean;
  probeAvailable: boolean;
  state: "ok" | "degraded" | "blocked" | "trial";
  /** Epoch milliseconds when a paused harness may be tried again; null unless blocked. */
  retryAt: number | null;
  problem: string | null;
}

/**
 * Bounded record counts. These are live `COUNT(*)` reads, not a maintained cache: cheap next to a
 * SQLite scan of a personal store, and never stale after a crash.
 */
export interface SystemCounts {
  tasks: number;
  /** Tasks in any non-final status, including children. */
  openTasks: number;
  conversations: number;
  runs: number;
  runningRuns: number;
  /** Visible messages; suppressed deliveries are excluded. */
  messages: number;
  openCards: number;
  watchesArmed: number;
  /** Armed watches whose next run is already due. */
  watchesDue: number;
  watchDeliveriesPending: number;
  attachments: number;
  attachmentBytes: number;
  library: number;
}

/** File sizes are null when the store is in memory or the path is not a regular file. */
export interface SystemStorage {
  databaseBytes: number | null;
  walBytes: number | null;
  logBytes: number | null;
  /** Existing active and rotated log files, up to the configured backup count. */
  logFiles: number;
}

/**
 * A read-only operational summary of this daemon. It deliberately carries no absolute paths, no
 * environment values, no prompts, message text or report text. Counts are exact but approximate in
 * interpretation: they say how much is stored, not whether the content is good.
 */
export interface SystemView {
  version: string;
  bun: string;
  platform: string;
  arch: string;
  pid: number;
  mode: "development" | "production";
  startedAt: number;
  uptimeSec: number;
  time: number;
  memory: { rss: number; heapUsed: number; heapTotal: number };
  storage: SystemStorage;
  counts: SystemCounts;
  harness: SystemHarness[];
  /** Host-wide; this is the same view `/v1/usage` reports. */
  dailyCap: DailyCapView;
}

/** One sanitized line from the daemon event log. Details are an allowlisted, redacted subset. */
export interface SystemLogEntry {
  ts: string;
  level: "info" | "warn" | "error";
  event: string;
  version: string | null;
  pid: number | null;
  details: Record<string, string | number>;
}

export interface SystemLogView {
  /** Newest first. */
  entries: SystemLogEntry[];
  limit: number;
  /** False when the log file does not exist yet or is not a regular file. */
  exists: boolean;
  /** True when older bytes, malformed lines or the limit cut the result. */
  truncated: boolean;
  /** Complete lines that were not JSON log records. */
  malformed: number;
}

export interface SourcesView {
  taskId: string;
  rootId: string;
  sources: SourceRef[];
  /** The source list hit its cap. */
  truncated: boolean;
  /** The conversation tree hit its task cap, so some tasks were not scanned. */
  tasksTruncated: boolean;
  /**
   * Distinct tool calls seen while scanning. With no sources, a non-zero count means the log shows
   * activity but emitted no URL records; it is not evidence that nothing was read.
   */
  toolCalls: number;
}

/** A public bibliographic catalog the daemon may query for metadata. */
export type PaperProvider = "openalex" | "crossref" | "pubmed" | "arxiv";

export interface ArticleMetadata {
  title: string | null;
  accountName: string | null;
  accountAlias: string | null;
  author: string | null;
  description: string | null;
  publishedAt: string | null;
  coverImage: string | null;
  articleType: "post" | "video" | "image" | "voice" | "text" | "repost" | "unknown";
  copyright: boolean | null;
  /** Page fields are distinguished from a forwarded card when the page could not be read. */
  source?: "page" | "forwarded_card" | "attachment";
  /** Institutions named for the article or paper authors, when the source states them. */
  affiliations?: string[];
  /** Body image URLs the page reader could use; the first is also `coverImage`. */
  images?: string[];
}

export type UnderstandingStatus = "pending" | "complete" | "partial" | "unavailable";
export type ArticleResolutionStatus = "unneeded" | "not_found" | "candidates" | "resolved";

export interface ArticleEvidence {
  id: string;
  section: string;
  text: string;
  sourceUrl: string;
}

export interface ArticleRecovery {
  status: ArticleResolutionStatus;
  queries: string[];
  candidates: PaperCandidate[];
  selected: PaperCandidate | null;
  reason: string | null;
}

export interface StudyDesign {
  design: string | null;
  setting: string | null;
  population: string | null;
  sampleSize: string | null;
  groups: string | null;
  comparator: string | null;
  endpoints: string[];
}

export interface DataDescription {
  name: string | null;
  source: string | null;
  sample: string | null;
  variables: string[];
  availability: string | null;
  evidenceIds: string[];
}

export interface ArticleClaim {
  text: string;
  evidenceIds: string[];
}

/** One named entity extracted from the supplied source body; never inferred from a title alone. */
export interface ArticleEntity {
  name: string;
  kind: "person" | "organization" | "place" | "work" | "dataset" | "product" | "event" | "other";
  evidenceIds: string[];
}

export interface ArticleUnderstanding {
  reportStyle?: "guided";
  status: UnderstandingStatus;
  /** Primary content type; absent on readings saved before unified classification. */
  contentPrimary?: "paper" | "review" | "resources" | "tutorial" | "notice" | "news" | "lifestyle" | "travel" | "opinion" | "general";
  /** Additional content labels for mixed material; the primary label is not repeated. */
  contentTags?: string[];
  /** One evidence-backed summary of the whole source, not a paper-only abstract. */
  summary?: string | null;
  summaryEvidenceIds?: string[];
  /** Named people, organisations, places, works, datasets, products and events. */
  entities?: ArticleEntity[];
  researchQuestion: string | null;
  researchQuestionEvidenceIds: string[];
  conclusions: ArticleClaim[];
  methods: ArticleClaim[];
  data: DataDescription[];
  findings: ArticleClaim[];
  limitations: ArticleClaim[];
  /** The WeChat author's own interpretation, separate from the source's reported findings. */
  wechatCommentary: ArticleClaim[];
  /** VicBot's evidence-backed interpretation, explicitly separate from the source. */
  vicbotCommentary: ArticleClaim[];
  firstAuthor: string | null;
  correspondingAuthors: string[];
  affiliations: string[];
  firstAffiliation: string | null;
  authorEvidenceIds: string[];
  language: "zh" | "en";
  briefText: string | null;
  briefGeneratedAt: number | null;
  keywords: string[];
  evidenceIds: string[];
  gaps: string[];
  generatedAt: number | null;
  /** How much of a requested structured reading is safe to deliver and persist. */
  deliveryLevel?: "complete" | "partial" | "summary_only" | "unavailable";
  /** Structural field names whose model output was unsupported and discarded. */
  omittedFields?: string[];
}

export interface ArticleRecord {
  metadata: ArticleMetadata;
  paper: {
    doi: string | null;
    pmid: string | null;
    arxiv: string | null;
    title: string | null;
    authors: string[];
    year: number | null;
    venue: string | null;
    type: string | null;
    url: string | null;
    volume: string | null;
    issue: string | null;
    pages: string | null;
    firstAuthor: string | null;
    correspondingAuthors: string[];
    affiliations: string[];
    firstAffiliation: string | null;
  } | null;
  content: {
    textChars: number;
    htmlChars: number;
    excerpt: string;
    truncated: boolean;
  };
  evidence: ArticleEvidence[];
  recovery: ArticleRecovery;
  understanding: ArticleUnderstanding;
}

export interface ArticleDetail {
  id: string;
  url: string;
  articleUrl: string | null;
  title: string | null;
  metadata: ArticleMetadata | null;
  paper: NonNullable<ArticleRecord["paper"]>;
  evidence: ArticleEvidence[];
  recovery: ArticleRecovery | null;
  understanding: ArticleUnderstanding | null;
  understandingTask: {
    id: string;
    status: Task["status"];
    statusReason: string | null;
    result: string | null;
  } | null;
  memory: ArticleMemoryStatus | null;
  content: string | null;
}

export interface ArticleMemoryStatus {
  status: "pending" | "review" | "saved" | "verified" | "failed" | "disabled" | "not_requested";
  key: string | null;
  updatedAt: number | null;
  verifiedAt: number | null;
  queries: string[];
  error: string | null;
}

export const EMPTY_ARTICLE_UNDERSTANDING: ArticleUnderstanding = {
  status: "pending",
  researchQuestion: null,
  researchQuestionEvidenceIds: [],
  conclusions: [],
  methods: [],
  data: [],
  findings: [],
  limitations: [],
  keywords: [],
  evidenceIds: [],
  gaps: [],
  wechatCommentary: [],
  vicbotCommentary: [],
  firstAuthor: null,
  correspondingAuthors: [],
  affiliations: [],
  firstAffiliation: null,
  authorEvidenceIds: [],
  language: "zh",
  briefText: null,
  briefGeneratedAt: null,
  generatedAt: null,
};

export type LibraryCardLanguage = "zh" | "en";
/**
 * A deterministic, local reading of one saved source. It is derived from the person's notes, saved
 * metadata, article evidence and the model's structured reading; it never calls a model or the
 * network. `topics` come from tags, model output or explicit user corrections, while
 * `kindId` keeps the stable content-type id separate from the localized `kind` label.
 */
export interface LibraryCard {
  topics: string[];
  summary: string;
  kind: string;
  brief: string;
  /** Stable content type id (`paper`, `tutorial`, …); `kind` is its localized label. */
  kindId: string;
  /** Stable topic identifiers in the same order as `topics`. */
  topicIds: string[];
  /** Leaf labels without their parent paths, in the same order as `topics`. */
  topicLabels: string[];
  language: LibraryCardLanguage;
  version: number;
  fingerprint: string;
  generatedAt: number;
  /** A person-authored override replaced at least one generated field. */
  overridden: boolean;
  /** A non-empty saved title was suppressed because it was generic furniture, not a title. */
  titleSuppressed: boolean;
}

/** Person-authored card fields. Every omitted field keeps its generated value. */
export interface LibraryCardOverride {
  topics?: string[];
  summary?: string;
  kind?: string;
  brief?: string;
  /** When set, the override applies only to cards produced in this language. */
  language?: LibraryCardLanguage;
  /** When the person last edited the override; informational only. */
  updatedAt?: number;
}

export type LibraryCardJobStatus = "pending" | "ready" | "failed";

/** Local backfill state. It lives beside the cached card and is never a person-facing edit. */
export interface LibraryCardJob {
  status: LibraryCardJobStatus;
  attempts: number;
  /** Earliest retry time; null when no retry is pending. */
  nextAt: number | null;
  error: string | null;
  /** Content fingerprint at the last failure, so an edited row can retry without a manual force. */
  fingerprint?: string | null;
  updatedAt: number;
}

/**
 * A durable source the person chose to keep. It is copied out of a conversation, not a view over it:
 * later ledger changes do not mutate the saved row. Provenance is the task that supplied it at save
 * time. Status comes only from an explicit guarded check; `reachable` is not support for a claim.
 */
export interface SavedSource {
  id: string;
  /** Normalized public http(s) URL; the dedupe key. */
  url: string;
  /** Normalized WeChat article that led to this source, when saved through a forwarded card. */
  articleUrl?: string | null;
  title: string | null;
  /** The person's note, not page text. */
  note: string;
  tags: string[];
  origin: SavedSourceOrigin;
  originDetail: string | null;
  /** Provenance pointer, copied at save time. Never rewritten by later ledger changes. */
  taskId: string | null;
  rootId: string | null;
  createdAt: number;
  updatedAt: number;
  status: SavedSourceStatus;
  checkedAt: number | null;
  httpStatus: number | null;
  contentType: string | null;
  /** Response bytes read by the last check; no body is stored. */
  bytes: number | null;
  checkError: string | null;
  /** Catalog metadata from a paper lookup; absent on older or manually saved rows. */
  authors?: string[];
  year?: number | null;
  venue?: string | null;
  doi?: string | null;
  /** Which catalog supplied the metadata. A lookup is not evidence for a claim. */
  metadataSource?: PaperProvider | null;
  /** When the metadata was fetched, not when the paper was published. */
  metadataFetchedAt?: number | null;
  /** Structured WeChat metadata, retained separately from the person's note and paper catalog fields. */
  articleMetadata?: ArticleMetadata | null;
  /** Bibliographic identifiers and fields parsed from the article page itself. */
  articlePaper?: ArticleRecord["paper"] | null;
  /** Exact, bounded page evidence; never replaced by a model summary. */
  articleEvidence?: ArticleEvidence[];
  /** Full extracted article content, stored as a local artifact rather than in list/search payloads. */
  articleContentPath?: string | null;
  /** Explicit candidate search made when a paper identifier or usable article metadata was missing. */
  articleRecovery?: ArticleRecovery | null;
  /** Model reading of the evidence, with quotes and gaps kept separate from the source text. */
  articleUnderstanding?: ArticleUnderstanding | null;
  /** Durable result of writing and actually recalling the structured article brief. */
  articleMemory?: ArticleMemoryStatus | null;
  /** Understanding task, so a pending or failed read can be inspected or retried. */
  understandingTaskId?: string | null;
  /** Cached local card. Backfill writes it without changing `updatedAt`, `note`, `tags` or `title`. */
  libraryCard?: LibraryCard | null;
  /** Person-authored card fields; generated cards never replace them. */
  libraryCardOverride?: LibraryCardOverride | null;
  /** Incremental local backfill state for this source. */
  libraryCardJob?: LibraryCardJob | null;
}

export type PaperLookupKind = "doi" | "url" | "title" | "author" | "topic" | "keywords";

export interface PaperLookupParsed {
  kind: PaperLookupKind;
  doi?: string;
  url?: string;
  title?: string;
  author?: string;
  /** The free text after an explicit `topic:` prefix; omitted for title searches. */
  topic?: string;
  /** PubMed-style keywords after the author, journal and year were separated. */
  keywords?: string;
  /** A recognised journal abbreviation, expanded to its full title for display and filtering. */
  venue?: string;
  year?: number;
}

/** One candidate returned by a metadata catalog; never saved until the person chooses it. */
export interface PaperCandidate {
  url: string;
  title: string;
  authors: string[];
  year: number | null;
  venue: string | null;
  doi: string | null;
  /** Provider work type, for example article or conference-paper. */
  kind: string | null;
  provider: PaperProvider | "url";
  /** The query interpretation that surfaced this candidate. */
  match: PaperLookupKind;
  /** Set by the daemon when a saved row already has this DOI or URL. */
  savedId: string | null;
}

export interface PaperLookupResult {
  /** The interpretation of the query, shown so the person can correct it. */
  parsed: PaperLookupParsed;
  /** True only for an exact DOI or URL; a title or topic is never exact by itself. */
  exact: boolean;
  candidates: PaperCandidate[];
  providers: (PaperProvider | "url")[];
  fetchedAt: number;
  /** A provider/fallback message, not an error when candidates are present. */
  note: string | null;
}

export type SavedSourceStatus = "unchecked" | "reachable" | "unreadable" | "blocked" | "failed";
export type SavedSourceOrigin = "manual" | "observed" | "reported" | "cited";

export interface LibraryTag {
  tag: string;
  count: number;
}

/** A concept the knowledge graph knows about, with the counts a list row needs. */
export interface KeywordNode {
  id: string;
  label: string;
  /** A person's classification of the concept. Scientific kinds are hints from extraction only. */
  kind: "topic" | "method" | "dataset" | "tool" | "person" | "venue" | "field" | "gene" | "species" | "protein";
  /** Every surface form that resolves to this node. */
  aliases: string[];
  /** A person chose or typed it, so it is not a guess from automatic extraction. */
  confirmed: boolean;
  pinned: boolean;
  hidden: boolean;
  createdAt: number;
  updatedAt: number;
  notes: number;
  tasks: number;
  library: number;
  mentions: number;
  lastAt: number;
}

/** One keyword on offer after a round, and whether the person kept it. */
export interface KeywordProposalItem {
  label: string;
  /** Pre-selected. Kept unless the person removes it. */
  selected: boolean;
  /** It already names a known concept, rather than being a new phrase. */
  known: boolean;
  /** The closest scientific category the label's shape supports, when one is known. */
  kind?: KeywordNode["kind"];
  /** Surface forms the text itself attaches to the term. */
  aliases?: string[];
  /** Where the candidate was found: a locatable quote, not a confidence score. */
  evidence?: {
    source: "task" | "note" | "library";
    ref: string;
    title: string;
    snippet: string;
    /** Offset of the first occurrence in the cleaned text the extractor read. */
    offset: number;
  };
}

export interface KeywordProposal {
  id: string;
  status: "open" | "saved" | "skipped";
  items: KeywordProposalItem[];
}

/** Where a concept appeared: the record the detail page lists. */
export interface KeywordSource {
  source: "task" | "note" | "library";
  ref: string;
  title: string;
  snippet: string;
  weight: number;
  origin: "person" | "auto";
  ts: number;
}

export interface KeywordDetail {
  node: KeywordNode;
  notes: KeywordSource[];
  tasks: KeywordSource[];
  library: KeywordSource[];
  /** Concepts that occur in the same records, most shared first. */
  related: { id: string; label: string; together: number }[];
  /** Mentions per month, oldest first, including empty months between the first and last. */
  timeline: { month: string; count: number }[];
  /** Conversations that mention it and are not finished: the work still owed to this concept. */
  open: { id: string; title: string; status: string }[];
  truncated: boolean;
}

export interface KeywordListView {
  nodes: KeywordNode[];
  total: number;
  /** True when a query or filter cut the list. */
  truncated: boolean;
  /** Nodes seen only once, kept out of the main list but counted. */
  single: number;
  generated: number | null;
}

export interface LibraryView {
  items: SavedSource[];
  /** Every saved source, before the query and tag filters. */
  total: number;
  /** Items matching the current filters. */
  matched: number;
  tags: LibraryTag[];
  /** The library refuses new sources at this size. */
  cap: number;
}

export interface EvidenceTask {
  id: string;
  parentId: string | null;
  depth: number;
  title: string;
  goal: string;
  role: Role;
  route: Route | null;
  effort: Effort;
  harness: string | null;
  status: Status;
  planKey: string | null;
  statusReason: string | null;
  result: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A check plus the best-effort reviewer attribution the record supports. */
export interface EvidenceCheck extends CheckResult {
  reviewerHarness: string | null;
  reviewerRunId: string | null;
  /** False when the reviewer ran on the worker's own harness; null when no review is attributable. */
  independent: boolean | null;
}

/**
 * One reviewable artifact for a conversation. Everything is read from stored tasks, runs, checks,
 * events and answers; nothing is fetched and no model is called. Missing facts stay null or absent.
 */
export interface EvidenceBundle {
  format: "vicbot.evidence/1.2";
  generatedAt: number;
  requested: string;
  conversation: { id: string; title: string; goal: string; status: Status; result: string | null };
  tasks: EvidenceTask[];
  runs: Run[];
  checks: EvidenceCheck[];
  sources: SourceRef[];
  sourcesTruncated: boolean;
  tasksTruncated: boolean;
  /** Claim-level citation extraction from the conversation's final answer. */
  citations: CitationView;
  files: { declared: string[]; changed: string[] | null };
  verdict: { decision: Decision; reason: string; source: VerdictSource; runId: string | null; purpose: RunPurpose | null; at: number } | null;
  review: { recorded: boolean; independent: boolean | null; note: string };
  openQuestions: string[];
}

export interface MarketSkill {
  id: string;
  name: string;
  /** When this skill applies, in one sentence. */
  when: string;
  keywords: string[];
  steps: string[];
  guardrails: string[];
}

export interface MarketSource {
  title: string;
  url: string;
  why: string;
}

export type MarketToolKind = "library" | "cli" | "service" | "dataset" | "other";

export interface MarketTool {
  name: string;
  kind: MarketToolKind;
  url: string | null;
  note: string;
}

/**
 * A declarative domain pack: a specialist persona, task-matched skills, curated reading and tool
 * links. Installing one never runs code and never changes trust, budget, checks or the verdict rules.
 */
export interface MarketPack {
  format: "vicbot.pack/1";
  id: string;
  name: string;
  version: string;
  discipline: string;
  summary: string;
  tags: string[];
  persona: { title: string; guidance: string[] };
  skills: MarketSkill[];
  sources: MarketSource[];
  tools: MarketTool[];
  cautions: string[];
}

export type MarketOrigin = "bundled" | "local" | "remote";

/** An installed snapshot. Later catalog edits do not change it until the person reinstalls. */
export interface MarketInstall {
  pack: MarketPack;
  origin: MarketOrigin;
  source: string;
  digest: string;
  enabled: boolean;
  installedAt: number;
  updatedAt: number;
}

export interface MarketProblem {
  source: string;
  problem: string;
}

export interface MarketEntry {
  pack: MarketPack;
  origin: MarketOrigin;
  source: string;
  digest: string;
  installed: MarketInstall | null;
  updateAvailable: boolean;
  /** False when an installed pack is no longer present in the catalog. */
  availableInCatalog: boolean;
}

export interface MarketView {
  packs: MarketEntry[];
  disciplines: { discipline: string; count: number }[];
  installed: number;
  enabled: number;
  problems: MarketProblem[];
}

export interface WechatPluginView {
  installed: boolean;
  officialAccount: boolean;
  customerService: boolean;
}

/** What a task pinned at creation: the pack id/version and the skills matched to its goal. Later turns resolve the id against the current enabled install; `version` is the historical selection. */
export interface MarketSelection {
  id: string;
  version: string;
  skills: string[];
}

export interface TemplateRow {
  role: Role;
  version: number;
  hash: string;
  status: "active" | "candidate" | "retired";
  protocol: string;
  policy: string;
  parent: number | null;
  runs: number;
  passes: number;
  createdAt: number;
  note: string | null;
  /** Bumped only by a deliberate edit to templates/<role>.md; tuned versions inherit it. Missing means 1. */
  generation?: number;
}

/**
 * How this host can install a release.
 *
 * `binary` — the daemon runs as a compiled executable it owns, so it can replace the file and
 * restart into it. `installer` — the daemon runs inside a desktop app bundle or on Windows, where the
 * program belongs to an OS installer; VicBot downloads and opens that installer and stops there.
 * `none` — nothing published matches this host.
 */
export type InstallKind = "binary" | "installer" | "none";

export type InstallPhase =
  | "checking"
  | "downloading"
  | "verifying"
  | "self-test"
  | "installing"
  | "staged"
  | "restarting"
  | "done"
  | "failed"
  | "cancelled";

/** One install attempt. The phases are ordered; the page renders whatever phase is current. */
export interface UpdateInstallState {
  id: string;
  phase: InstallPhase;
  kind: InstallKind;
  /** The published file being installed, by name. */
  asset: string | null;
  /** The version being installed, without a leading v. */
  version: string | null;
  bytes: number;
  /** The size the server declared, when it did. */
  total: number | null;
  /** `sha256` when a published checksum matched; `none` when the person installed without one. */
  verified: "sha256" | "none" | null;
  /** A sentence for the page, in the daemon's language; the phases are translated client-side. */
  message: string | null;
  problem: string | null;
  startedAt: number;
  endedAt: number | null;
}

/** What this daemon could install, so the page offers only what would actually work here. */
export interface UpdateHostView {
  platform: string;
  arch: string;
  /** The asset a self-install would fetch, or null when none is published for this host. */
  binaryAsset: string | null;
  kind: InstallKind;
  /** The program's name, never its path: a path would put a username in a shared page. */
  target: string | null;
  /** Why an install cannot happen here, when it cannot. */
  problem: string | null;
}

export type BusMessage =
  | { type: "task"; task: Task }
  | { type: "event"; taskId: string; event: StoredEvent }
  | { type: "thread"; row: ThreadRow; updated?: boolean }
  | { type: "stream"; taskId: string; runId: string; conversationId: string | null; delta?: string; clear?: boolean }
  | { type: "card"; card: Card }
  | { type: "decisions" }
  | { type: "note"; note: Note }
  | { type: "attachment"; action: "uploaded" | "claimed" | "moved" | "released" | "deleted"; ids: string[]; rootId: string | null }
  | {
      type: "update";
      status: {
        supported: boolean;
        channel?: "git" | "release";
        problem: string | null;
        branch: string | null;
        upstream: string | null;
        current: string | null;
        latest: string | null;
        behind: number;
        ahead: number;
        dirty: boolean;
        commits: string[];
        releaseUrl?: string | null;
        assetUrl?: string | null;
        releaseNotes?: string | null;
        assets?: { name: string; url: string; sha256?: string | null }[];
        checkedAt: number | null;
      };
    }
  | { type: "update-install"; install: UpdateInstallState };
