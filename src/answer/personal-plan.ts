import { executePersonalQuery } from "./personal-execute";
import { conversationInputFor } from "./conversation-context";
import { readConversationState, type ConversationAnswerKind } from "./conversation-state";
import { previewHostAction, type HostActionPreview } from "./host-actions";
import type { PersonalQuery } from "./personal-query";
import type { Actor, IntakeOptions } from "../engine/tasks";
import type { SemanticPlan } from "../semantics/intake";
import type { SemanticUnderstanding } from "../semantics/types";

const personalCapabilities = new Set([
  "knowledge.library", "knowledge.library.list", "knowledge.library.count", "knowledge.library.search",
  "knowledge.source", "knowledge.history", "knowledge.synthesize",
]);

/**
 * The deterministic boundaries that keep a read-only personal answer from widening into a capability,
 * a live lookup or a different surface. They are checked before any preview or record read.
 *
 * A validated reference to an already displayed answer is itself read-only. The planner's execution
 * route cannot turn that reference into work; only the person's own route pin, or a boundary the
 * model cannot lift (web, memory, an attachment or a different surface), still refuses it. Otherwise
 * a mis-planned correction becomes a new task instead of the answer the person asked for.
 */
function answerBlocked(plan: SemanticPlan, opts: IntakeOptions, query: PersonalQuery | undefined = plan.understanding.personalQuery ?? undefined): boolean {
  const readOnlyPrevious = !!query && query.scope === "previous" && !query.hostAction && !opts.route;
  return !!(opts.attachments?.length || opts.quote || opts.route || opts.effort || opts.browser ||
    opts.interrupt || opts.cwd || opts.snapshot !== undefined)
    || plan.execution.web
    || (!readOnlyPrevious && plan.execution.route !== "explore")
    || !!plan.understanding.memory
    || plan.understanding.freshness === "live"
    || plan.understanding.intents.some((intent) => intent.kind === "share" || intent.kind === "cancellation");
}

/** A view that the host delivered as a list, not as one opened item. */
const LIST_VIEW_KINDS: ReadonlySet<ConversationAnswerKind> = new Set(["library", "list-followup", "reading-history"]);

/** Formats that describe a presentation layout, not the depth of one item's explanation. */
const PRESENTATION_FORMATS: ReadonlySet<PersonalQuery["format"]> = new Set(["brief", "normal", "titles", "table"]);

/**
 * A presentation-only follow-up names no position and no new subject. When the view it names was a
 * delivered list, the request re-presents that list; it is not a request for one item, and rendering
 * only the single item a detail would choose would silently shrink the answer. A detail that is
 * itself the recorded view stays a detail: the host reads the recorded kind instead of guessing
 * from the person's wording.
 */
function presentationOfPreviousView(query: PersonalQuery, plan: SemanticPlan, opts: IntakeOptions, actor: Actor): PersonalQuery {
  if (query.operation !== "detail" || query.scope !== "previous" || query.ordinal !== null || !query.format) return query;
  if (!PRESENTATION_FORMATS.has(query.format)) return query;
  if (query.include.length || query.exclude.length || query.hostAction) return query;
  if (query.fields?.length || query.relationRefs?.length || query.discovery || query.dateWindow) return query;
  const input = conversationInputFor(plan.answerTaskId, actor, opts);
  if (!input) return query;
  let topics;
  try {
    const read = readConversationState(input);
    if (read.closed) return query;
    topics = read.state.topics;
  } catch {
    return query;
  }
  const topic = topics[(query.view ?? 1) - 1];
  if (!topic || topic.unavailable || !LIST_VIEW_KINDS.has(topic.kind)) return query;
  return { ...query, operation: "list" };
}

/**
 * A request or command to open one position that is both a read-only detail and the same host-action
 * selection. If the host cannot produce an authorized preview for it, the structured detail is still
 * the answer the person asked for; the unused selection is not a reason to warn about confirmation.
 */
function readableDetailSelection(plan: SemanticPlan, query: PersonalQuery): boolean {
  return query.operation === "detail"
    && query.scope === "previous"
    && query.ordinal !== null
    && query.hostAction?.kind === "select"
    && query.hostAction.ordinal === query.ordinal
    && plan.capabilityIds.every((id) => personalCapabilities.has(id))
    && plan.understanding.intents.some((intent) => intent.kind === "request" || intent.kind === "command");
}

/**
 * A validated read-only record question: the decision named a personal query and no host action.
 * The intent kinds only exclude a message that leaves this conversation or withdraws something; the
 * signal is the structured query, never a reading of the message text. A correction is such a
 * question: it names a record to view, not work to start.
 */
function recordQuestion(understanding: SemanticUnderstanding): boolean {
  const query = understanding.personalQuery;
  if (!query || query.hostAction) return false;
  const kinds = new Set(understanding.intents.map((intent) => intent.kind));
  return !kinds.has("share") && !kinds.has("cancellation");
}

/**
 * A record question keeps its personal capabilities. A status capability the model also offered
 * cannot replace the record answer: the person asked what a saved item says, not what a task did.
 */
function recordCapabilities(capabilityIds: readonly string[], question: boolean): string[] {
  return question ? capabilityIds.filter((id) => personalCapabilities.has(id)) : [...capabilityIds];
}

function asksForRecord(plan: SemanticPlan): boolean {
  const query = plan.understanding.personalQuery;
  if (!query) return false;
  const kinds = new Set(plan.understanding.intents.map((intent) => intent.kind));
  const question = (kinds.has("question") || kinds.has("recall"))
    && !kinds.has("request") && !kinds.has("command") && !kinds.has("confirmation") && !kinds.has("cancellation");
  return (query.operation === "detail" && (query.correction === true || question))
    || (question && query.operation !== "list" && query.operation !== "search");
}

/** The read-only preview carried to a trusted confirmation entry; never model-authored. */
export interface HostActionAnswerPlan extends SemanticPlan {
  hostActionPreview?: HostActionPreview;
}

function hostActionAnswer(plan: SemanticPlan, opts: IntakeOptions, actor: Actor): HostActionAnswerPlan {
  const query = plan.understanding.personalQuery;
  if (!query?.hostAction) return plan;
  const language = plan.language;
  const blocked = language === "zh"
    ? "这个操作需要在你打开的结果或会话中确认，我没有执行任何写入或任务。"
    : "Confirmation needs the visible result or conversation it belongs to. Nothing was written or started.";
  if (plan.action === "clarify") return plan;
  if (answerBlocked(plan, opts)) {
    return { ...plan, action: "answer", targetTaskId: null, answerReply: blocked, answerEvidence: [] };
  }
  const preview = previewHostAction(query, plan, opts, actor);
  const answer: HostActionAnswerPlan = {
    ...plan,
    action: "answer",
    targetTaskId: null,
    // The preview is only visible in the conversation it was resolved against, so the answer that
    // carries its token goes there too. Confirmation later requires the same context.
    answerTaskId: preview?.context ?? plan.answerTaskId ?? null,
    answerReply: preview?.text ?? (language === "zh"
      ? "我没有找到可确认的历史结果；请先打开对应的报告或列表。"
      : "I couldn't find an authorized visible result to confirm. Open the report or list first."),
    answerEvidence: [],
  };
  return preview ? { ...answer, hostActionPreview: preview } : answer;
}

/** Only a validated semantic decision can invoke a personal search. Missing plans do not guess. */
export async function personalAnswerPlan(plan: SemanticPlan, opts: IntakeOptions, actor: Actor): Promise<HostActionAnswerPlan> {
  const { understanding, capabilityIds } = plan;
  const query = understanding.personalQuery;
  if (!query) return plan;
  // A host action is a read-only proposal here. Execution requires the trusted confirmation API.
  const detail = query.hostAction?.kind === "select" && asksForRecord(plan);
  if (query.hostAction && !detail) {
    const answer = hostActionAnswer(plan, opts, actor);
    // Keep a valid preview and a clarification. Only when this request/command names the same
    // position as a read-only detail and no preview could be authorized does the detail answer it.
    if (answer.hostActionPreview || plan.action === "clarify" || answerBlocked(plan, opts)) return answer;
    if (readableDetailSelection(plan, query)) return executePersonalQuery(plan, query, opts, actor);
    return answer;
  }
  const question = detail || recordQuestion(understanding);
  if (plan.action === "clarify") return plan;
  if (!question && capabilityIds.some(id => !personalCapabilities.has(id))) return plan;
  if (answerBlocked(plan, opts)) return plan;
  const narrowed: SemanticPlan = question && capabilityIds.some(id => !personalCapabilities.has(id))
    ? { ...plan, capabilityIds: recordCapabilities(capabilityIds, question) }
    : plan;
  return executePersonalQuery(narrowed, presentationOfPreviousView(query, narrowed, opts, actor), opts, actor);
}
