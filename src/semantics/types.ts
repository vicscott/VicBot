/**
 * The one contract every natural-language decision goes through.
 *
 * A request carries the operation, the text, the bounded candidates the caller is allowed to offer,
 * the authorization context, a budget and a cancellation signal. An operation-specific validator
 * turns a provider's answer into a value or an explicit failure. There is no keyword fallback: a
 * model that is unavailable, over budget or cancelled leaves the original message intact and the
 * caller decides whether to ask again.
 */

import type { PersonalQuery } from "../answer/personal-query";
import type { SemanticResearchRouting } from "./research";

export const SEMANTIC_OPERATIONS = [
  "understand",
  "classify",
  "resolve",
  "similarity",
  "rank",
  "relevance",
  "sufficiency",
  "extract",
  "answer",
] as const;
export type SemanticOperation = (typeof SEMANTIC_OPERATIONS)[number];

/** The decision kinds `understand` may return. A caller may narrow this list. */
export const SEMANTIC_INTENTS = [
  "question",
  "request",
  "command",
  "share",
  "recall",
  "status",
  "correction",
  "confirmation",
  "cancellation",
  "smalltalk",
  "ambiguous",
] as const;
export type SemanticIntent = (typeof SEMANTIC_INTENTS)[number];

export const SEMANTIC_RELATIONS = ["new", "followup", "correction", "expansion", "citation", "topic-switch", "ambiguous"] as const;
export type SemanticRelation = (typeof SEMANTIC_RELATIONS)[number];

export const SEMANTIC_ENTITY_TYPES = ["person", "organization", "place", "time", "work", "dataset", "tool", "topic", "other"] as const;
export type SemanticEntityType = (typeof SEMANTIC_ENTITY_TYPES)[number];

export type SemanticFreshness = "none" | "recent" | "live";
export type SemanticScope = "full" | "standard" | "notify";

export interface SemanticAuthorization {
  /** The durable task whose permission this request spends. */
  taskId: string;
  /** The capability request this work belongs to; null means the task has no capability request. */
  requestId: string | null;
  /** The event kinds that may open a fresh attempt for a standalone call. */
  kinds: string[];
  scope: SemanticScope;
  /** Candidate sources the caller may read. Every candidate's sourceId must be in this set. */
  allowedSourceIds?: string[];
}

export interface SemanticCandidate {
  /** Stable id from the caller. The model may only name these ids. */
  id: string;
  kind?: string;
  title?: string;
  text?: string;
  /** The owning source, checked against `authorization.allowedSourceIds`. */
  sourceId?: string;
  /**
   * True only on a code this turn's host projection authorized for `conversationRequest.target`.
   * A legacy conversation candidate never carries these role flags and is not a request target.
   */
  requestTarget?: boolean;
  /** The code an omitted request target defaults to. Host projection only. */
  current?: boolean;
  /** The code that names the previous post. Host projection only. */
  previous?: boolean;
  /** A post the host actually delivered; a direct image message is not one. Host projection only. */
  delivered?: boolean;
}

/** A bounded result view the conversation already showed; no item titles or bodies. */
export interface SemanticConversationView {
  /** One-based view, newest first. */
  view: number;
  /** Authorized result count in that view. */
  count: number;
  /** One-based focused item, or null/absent when no single item is focused. */
  focus?: number | null;
  /** A short host-written subject label, never a message or transcript. */
  subject?: string;
}

/**
 * Optional structured state for `understand`. It is deliberately not a transcript: it carries only
 * validated labels, counts, positions and ids, so a provider never receives hidden message history.
 */
export interface SemanticConversationContext {
  /** Opaque id of the conversation this message belongs to. */
  taskId?: string;
  /** The last validated relation to the conversation. */
  relation?: SemanticRelation;
  /** The last validated intent kinds, in order. */
  intents?: SemanticIntent[];
  /** A bounded subject label written by the host, not a message. */
  subject?: string;
  /** At most four prior result views, positions and counts only. */
  views?: SemanticConversationView[];
}

export type SemanticFieldType = "string" | "number" | "boolean" | "string[]";

/** The bounded follow-up actions a conversation may ask for. */
export const CONVERSATION_REQUEST_ACTIONS = [
  "diagnose",
  "status",
  "media",
  "retry-reading",
  "retry-images",
  "recognize-images",
  "remove-source",
  "confirm",
  "decline",
] as const;
export type ConversationRequestAction = (typeof CONVERSATION_REQUEST_ACTIONS)[number];

/**
 * Candidate kinds whose per-turn code a request may name. A capability is not an executable
 * target, and a code is never a row id, URL or credential.
 */
export const CONVERSATION_REQUEST_TARGET_KINDS = ["conversation", "task", "post"] as const;
export type ConversationRequestTargetKind = (typeof CONVERSATION_REQUEST_TARGET_KINDS)[number];

/** The reading pipeline already bounds one reading at ten images. */
export const CONVERSATION_REQUEST_MAX_ORDINALS = 10;
export const CONVERSATION_REQUEST_MAX_ORDINAL = 40;

/**
 * Receipt subjects a conversation-request status may name. `last-operation` asks for the recorded
 * outcome of the operation the host actually executed most recently in this conversation; it is
 * never a general task status and it names no target.
 */
export const CONVERSATION_REQUEST_SUBJECTS = ["last-operation", "last-removal", "last-media"] as const;
export type ConversationRequestSubject = (typeof CONVERSATION_REQUEST_SUBJECTS)[number];

/**
 * A structured follow-up about a delivered post or an existing task/conversation.
 *
 * `target` is a code from this turn's authorized candidates, never a database id, URL or
 * credential. An omitted target means the current conversation. The host resolves the code and
 * rechecks its authorization; the model never authorizes an operation here. Only a single clearly
 * delivered current preview may be confirmed, and only with an explicit agreement. `subject` is
 * reserved for `status` of the host's last operation and cannot carry a target or media options.
 */
export interface ConversationRequest {
  action: ConversationRequestAction;
  target?: string | null;
  /** One-based media positions; valid only for media and retry-images. */
  ordinals?: number[];
  /** Every offered media position; valid only for media and retry-images, never with ordinals. */
  all?: boolean;
  /** Only with action=status and with no target, ordinals or all: the host resolves the receipt. */
  subject?: ConversationRequestSubject | null;
}

export interface SemanticField {
  name: string;
  type: SemanticFieldType;
  description?: string;
  /**
   * True when a provider may omit the field from `values`. Omission means the caller supplied no
   * value for this optional decision, never an invalid response or a guessed default.
   */
  optional?: boolean;
}

/** The host's per-turn conversation-request target contract; never a database id or row. */
export interface SemanticConversationTargets {
  /** Every code `conversationRequest.target` may name this turn. Empty authorizes no target. */
  codes: string[];
  /** The code an omitted target resolves to, or null when the projection has none. */
  current?: string | null;
  /** The code that means the previous post, or null when there is none. */
  previous?: string | null;
  /** Codes of posts the host actually delivered in this projection. */
  delivered?: string[];
}

export interface SemanticRequest {
  requestId: string;
  operation: SemanticOperation;
  text: string;
  /** BCP-47-ish language hint; null lets the model report the language it sees. */
  language?: string | null;
  /** Bounded candidates for classify/resolve/similarity/rank/relevance/sufficiency. */
  candidates?: SemanticCandidate[];
  /**
   * The codes this turn's host projection authorized for a conversation request. When present, an
   * empty `codes` list proves the projection refused and no target is authorized; an omitted field
   * means the caller did not build a projection, and the legacy candidate-kind rule applies.
   */
  conversationTargets?: SemanticConversationTargets;
  /**
   * Bounded structured conversation state for `understand`, never raw hidden history. Other
   * operations ignore it. The caller provides labels, counts, positions and ids only. Any decision
   * cache must include this field in its key.
   */
  conversation?: SemanticConversationContext;
  /** Allowed labels for classify. Unknown labels are an invalid output. */
  labels?: string[];
  /** Requested fields for extract. */
  fields?: SemanticField[];
  /** Upper bound for returned items; defaults to 20 and is capped at 40. */
  maxItems?: number;
  /** Wall-clock ceiling for one provider call. */
  timeoutMs?: number;
  authorization: SemanticAuthorization;
  signal?: AbortSignal;
}

export interface SemanticMemory {
  /** Verbatim instruction for persistence, separate from the fact itself. */
  storageRequest?: string;
  /** Concise human-readable topic summarizing what experiment/subject this memory belongs to. */
  topic?: string;
  /** The person explicitly asked to remember this, in their own words. */
  text: string;
  scope: "short" | "long";
  area: "research" | "life" | "general";
  visibility: "project" | "global";
  /**
   * True only when these words replace an earlier personal note in this conversation. A correction
   * of an earlier answer that also states a new fact is not a memory correction; it leaves this
   * false. The host resolves one bounded target and writes nothing when none is unambiguous.
   */
  correction?: boolean;
}

export interface SemanticUnderstanding {
  /** Verbatim request for the original labelled input values of a completed handoff. */
  taskSourceRequest?: string;
  /** Exact clause requesting a return to a particular earlier discussion. */
  revisitSource?: string;
  talkNeeds?: import('./talk-needs').TalkNeeds;
  /** Candidate text produced in the same semantic call, pending Host eligibility and review. */
  candidateReply?: string;
  /** Explicit empty claim inventory supplied with this exact draft. */
  candidateNoClaims?: true;
  /** Source-bound output interpretation for a fresh single-number request. */
  numericOperation?: 'integer' | 'quantity';
  correctionScope?: 'turn' | 'conversation' | 'project' | 'long' | 'unclear';
  memoryOnly?: boolean;
  output?: import('../answer/output-request').OutputRequest;
  language: string;
  intents: { kind: SemanticIntent; confidence: number }[];
  entities: { text: string; type: SemanticEntityType }[];
  references: { text: string; targetId: string | null }[];
  relation: SemanticRelation;
  informationNeed: string;
  freshness: SemanticFreshness;
  conditions: string[];
  needsClarification: boolean;
  clarification: string | null;
  /** Registered capabilities the message asks for. Empty means none was selected. */
  capabilityIds: string[];
  /** An explicit memory instruction, or null when the person did not ask to remember anything. */
  memory?: SemanticMemory | null;
  /**
   * The person's own library, reading-history or previous-answer question in structured form, or
   * null when the message is not one. profile/opinion/recommend name inferred reading interests,
   * the person's own stance and suggestions; they never turn an inference into a personal fact or
   * a personal fact into a library query. Optional PersonalQuery fields may be absent from older
   * providers: absence means the host's default, never a guessed position or filter. The planner
   * never supplies previous answer items; the host revalidates every field against authorized
   * evidence before use. A hostAction names only collect/select/expand and, for select, a visible
   * position; it never carries a row, snapshot or task id, and the host requires an explicit
   * confirmation before writing or starting work.
   */
  personalQuery?: PersonalQuery | null;
  /**
   * A follow-up about a delivered post or an existing task/conversation, or null when the message
   * is not one. The host resolves the candidate code and rechecks its authorization; a request
   * cannot carry an id, URL or credential and neither confirm nor decline authorizes anything
   * without a delivered current preview and an explicit agreement. A status of the host's last
   * operation names no target and uses `subject: "last-operation"`; the host resolves the receipt.
   */
  conversationRequest?: ConversationRequest | null;
  /**
   * The research plan and explicit sub-questions for a research task, or absent when this is not
   * one. The plan is the model's structured decision, never re-read from the request text; the host
   * validates the stored fan-out and degrades to the general plan when the detail is absent or
   * malformed.
   */
  research?: SemanticResearchRouting | null;
  /** The execution envelope the planner should use when no capability takes the message. */
  execution: {
    route: "explore" | "build" | "operate";
    effort: "quick" | "standard" | "deep";
    shape: "single" | "orchestrated";
    web: boolean;
    research: boolean;
    chat: boolean;
    /** True when the task is a knowledge question rather than work with tools. */
    knowledgeOnly?: boolean;
  };
}

export interface SemanticClassification {
  label: string;
  labels: string[];
  confidence: number | null;
}

export interface SemanticResolution {
  id: string | null;
  alternatives: string[];
  confidence: number | null;
}

export interface SemanticSimilarity {
  items: { id: string; score: number }[];
}

export interface SemanticRanking {
  order: string[];
}

export interface SemanticRelevance {
  items: { id: string; relevant: boolean; reason: string | null }[];
}

export interface SemanticSufficiency {
  sufficient: boolean;
  gaps: string[];
  followUps: string[];
}

export interface SemanticExtraction {
  values: Record<string, string | number | boolean | string[] | null>;
}

/** A record answer assembled only from offered evidence. */
export interface SemanticAnswer {
  format: "answer" | "list" | "gap";
  reply: string;
  /** The offered evidence ids the reply actually used. */
  usedIds: string[];
  /** What is still missing when the evidence does not settle the question. */
  gaps: string[];
  confident: boolean;
}

export type SemanticValue =
  | SemanticUnderstanding
  | SemanticClassification
  | SemanticResolution
  | SemanticSimilarity
  | SemanticRanking
  | SemanticRelevance
  | SemanticSufficiency
  | SemanticExtraction
  | SemanticAnswer;

export type SemanticFailureReason =
  | "invalid-request"
  | "invalid-output"
  | "unknown-id"
  | "provider-unavailable"
  | "provider-failed"
  | "cancelled"
  | "timeout"
  | "budget"
  | "authorization";

export interface SemanticMemoryCorrectionTarget {
  noteId: string;
  noteKey: string;
  baseVersion: number;
  mode: "update" | "supersede";
  updatedText: string;
  changedTo: string;
  /** Concise topic label preserved or refined for the updated long-term memory. */
  topic?: string;
}

export type SemanticMemoryCorrectionOutcome =
  | {
      kind: "matched";
      target: SemanticMemoryCorrectionTarget;
      area: "research" | "life" | "general";
      visibility: "project" | "global";
    }
  | {
      kind: "ambiguous";
      candidates: { id: string; topic: string; text: string }[];
    }
  | { kind: "none" };

export interface SemanticMeta {
  provider: string;
  model: string | null;
  /** Real Pi run that produced this output, when the provider exposes one. */
  runId?: string | null;
  cached: boolean;
  elapsedMs: number;
}

export interface SemanticSuccess<T> {
  ok: true;
  value: T;
  meta: SemanticMeta;
}

export interface SemanticFailure {
  ok: false;
  reason: SemanticFailureReason;
  detail: string;
  retryable: boolean;
  meta: SemanticMeta;
}

export type SemanticResult<T> = SemanticSuccess<T> | SemanticFailure;

export interface SemanticProviderCall {
  request: SemanticRequest;
  signal: AbortSignal;
  timeoutMs: number;
}

/** A provider returns raw JSON-like output; the service owns validation. */
export interface SemanticProvider {
  readonly id: string;
  run(call: SemanticProviderCall): Promise<{ output: unknown; model?: string | null; runId?: string | null }>;
  /**
   * Optional one-shot structural repair after the service rejected an otherwise complete answer.
   * It is never a fallback: the repaired output goes through the same validator, and a failed repair
   * leaves the original explicit failure in place.
   */
  repair?(call: SemanticProviderCall, previous: unknown, problem: string): Promise<{ output: unknown; model?: string | null; runId?: string | null }>;
}

/** A provider failure carries its own reason so the service does not guess from a message. */
export class SemanticProviderError extends Error {
  constructor(
    readonly reason: Extract<SemanticFailureReason, "provider-unavailable" | "provider-failed" | "invalid-output" | "cancelled" | "timeout" | "budget" | "authorization">,
    message: string,
    readonly retryable = true,
  ) {
    super(message);
    this.name = "SemanticProviderError";
  }
}

export interface SemanticServiceOptions {
  provider: SemanticProvider;
  /** Replaces the provider for one operation without changing the rest. */
  providers?: Partial<Record<SemanticOperation, SemanticProvider>>;
  timeoutMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
}

export type SemanticInput = Omit<SemanticRequest, "operation">;
