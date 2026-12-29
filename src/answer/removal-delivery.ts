/**
 * The host bridge from a semantic `conversationRequest` to the restricted removal entry.
 *
 * The semantic layer may say that a person wants to cancel one saved source and may echo a per-turn
 * target code. It never supplies a source id, task id, URL, token or destination. This module is the
 * only adapter that turns that decision into a visible confirmation plan:
 *
 * 1. `prepareRemovalPlan` reauthorizes the target against the already-projected
 *    `ConversationTargetWindow`, then asks the library-removal registry for a read-only preview.
 *    Planning never deletes a source, activates a token or writes a task.
 * 2. `activateDeliveredRemoval` is called only after the preview was really delivered as a host row
 *    in the bound conversation. It makes the token confirmable; a failure destroys the proposal.
 * 3. `commitRemovalPlan` is the synchronous entry, before any task is created. It validates the
 *    person's explicit confirmation/cancellation and consumes the registered token. A model
 *    proposal alone can never remove anything.
 * 4. `commitRemovalToken` keeps the explicit `/confirm <code>` protocol: the token, not the model,
 *    is the authority for that path.
 *
 * Natural confirmation is stricter than the token path. It requires one current delivered preview
 * for this exact device, scope, conversation and parallel lane, no conflicting delivered removal in
 * the same conversation root or for the same source, and an explicit agreement. A later message that
 * supersedes the preview blocks natural confirmation while the explicit token still works.
 *
 * Host-only state is kept in a `WeakMap` keyed by the exact plan object returned from preparation.
 * A copied, serialized or fabricated plan cannot activate a preview, and a forged plan cannot name a
 * task/source id to bypass the projection.
 */
import type { Actor, IntakeOptions } from "../engine/tasks";
import type { SemanticPlan } from "../semantics/intake";
import type { ConversationRequest, SemanticUnderstanding } from "../semantics/types";
import { CONVERSATION_REQUEST_MAX_ORDINAL, CONVERSATION_REQUEST_MAX_ORDINALS } from "../semantics/types";
import { validCandidateId } from "../semantics/validate";
import type { Scope, ThreadRow } from "../types";
import {
  conversationRequestTargets,
  revalidateConversationTarget,
  type ConversationTargetFailure,
  type ConversationTargetOptions,
  type ConversationTargetWindow,
} from "./conversation-targets";
import { resolveConversationRequest } from "./conversation-request";
import {
  activateLibraryRemovalPreview,
  confirmLibraryRemoval,
  confirmLibraryRemovalByToken,
  declineLibraryRemoval,
  destroyLibraryRemovalPreview,
  pendingLibraryRemovals,
  prepareLibraryRemoval,
  removalValidationText,
  type LibraryRemovalOptions,
  type LibraryRemovalPreview,
  type LibraryRemovalReason,
  type LibraryRemovalResult,
  type PendingLibraryRemovalView,
} from "./library-removal";

/** The conversation-request fields a host may accept. Extra keys are a forged plan, not a target. */
const REQUEST_KEYS = new Set(["action", "target", "ordinals", "all", "subject"]);

/**
 * Host options shared by preparation, activation and commit. `window` is optional and host-only:
 * when a natural confirmation supplies the fresh turn's projection, the bridge rechecks it in
 * addition to the registry's delivered-row check. It is never read from model output.
 */
export type RemovalDeliveryOptions = Pick<IntakeOptions, "taskId" | "context" | "fresh" | "parallel"> & {
  language?: "zh" | "en";
  /** Deterministic clock seam for scripted tests; `Date.now` otherwise. */
  now?: number;
  /** A host-projected window for this turn, if the caller has one. Never model-supplied. */
  window?: ConversationTargetWindow | null;
};

/** The arguments are separate so a caller can keep the plan and the captured window server-side. */
export interface RemovalPrepareInput {
  plan: SemanticPlan;
  window: ConversationTargetWindow;
  actor: Actor;
  opts?: RemovalDeliveryOptions;
}

interface RemovalRequestShape {
  action: ConversationRequest["action"];
  target: string | null;
  ordinals: number[];
  all: boolean;
}

interface PreparedRemovalDelivery {
  preview: LibraryRemovalPreview;
  window: ConversationTargetWindow;
  targetCode: string;
  targetTaskId: string;
  sourceId: string;
  context: string;
  actorDevice: string;
  actorScope: Scope;
  parallel: string | null;
  activated: boolean;
}

const preparedDeliveries = new WeakMap<SemanticPlan, PreparedRemovalDelivery>();

function nowOf(opts: RemovalDeliveryOptions): number {
  return opts.now ?? Date.now();
}

function languageOf(plan: SemanticPlan, opts: RemovalDeliveryOptions): "zh" | "en" {
  if (opts.language) return opts.language;
  if (plan.language === "zh" || plan.language === "en") return plan.language;
  return typeof plan.understanding?.language === "string"
    && plan.understanding.language.toLowerCase().startsWith("zh") ? "zh" : "en";
}

function contextOf(plan: SemanticPlan, opts: RemovalDeliveryOptions): string | null {
  if (typeof plan.answerTaskId === "string" && plan.answerTaskId) return plan.answerTaskId;
  if (typeof opts.context === "string" && opts.context) return opts.context;
  return typeof opts.taskId === "string" && opts.taskId ? opts.taskId : null;
}

function windowRoot(window: ConversationTargetWindow): string | null {
  return typeof window.rootTaskId === "string" && window.rootTaskId ? window.rootTaskId : null;
}

/** Keep the authorization facts the preview was bound to, even if the caller reuses the window. */
function stableWindow(window: ConversationTargetWindow): ConversationTargetWindow {
  return {
    ...window,
    targets: window.targets.map((target) => ({
      ...target,
      mediaOrdinals: [...target.mediaOrdinals],
    })),
  };
}

/** A projected window is host state; a fabricated or half-written one is not a usable authorization. */
function windowIsUsable(window: ConversationTargetWindow): boolean {
  if (!window || typeof window !== "object" || window.version !== 1 || !Array.isArray(window.targets)) return false;
  if (typeof window.at !== "number" || typeof window.expiresAt !== "number") return false;
  if (typeof window.currentCode !== "string" || typeof window.taskId !== "string" || typeof window.rootTaskId !== "string") return false;
  if (typeof window.actorDevice !== "string" || typeof window.actorScope !== "string") return false;
  if (window.parallel !== null && typeof window.parallel !== "string") return false;
  if (typeof window.projectId !== "string" || typeof window.permission !== "string" || typeof window.memoryEpoch !== "string") return false;
  return window.targets.every((target) => !!target && typeof target === "object"
    && typeof target.code === "string" && typeof target.taskId === "string"
    && Array.isArray(target.mediaOrdinals));
}

/** A forged plan is not a semantic decision: require the fields this bridge reads to be present. */
function planIsUsable(plan: SemanticPlan): boolean {
  if (!plan || typeof plan !== "object") return false;
  if (plan.capabilityIds !== undefined && !Array.isArray(plan.capabilityIds)) return false;
  const understanding = plan.understanding;
  if (!understanding || typeof understanding !== "object") return false;
  if (understanding.language !== undefined && (typeof understanding.language !== "string" || !understanding.language.trim())) return false;
  if (!Array.isArray(understanding.intents)) return false;
  if (!understanding.intents.every((intent) => !!intent && typeof intent === "object" && typeof intent.kind === "string")) return false;
  if (understanding.relation !== undefined && typeof understanding.relation !== "string") return false;
  if (understanding.needsClarification !== undefined && typeof understanding.needsClarification !== "boolean") return false;
  if (understanding.clarification !== undefined && understanding.clarification !== null
      && typeof understanding.clarification !== "string") return false;
  return true;
}

function libraryOptions(
  opts: RemovalDeliveryOptions,
  language: "zh" | "en",
  context: string | null,
): LibraryRemovalOptions {
  return {
    context,
    ...(opts.parallel === undefined ? {} : { parallel: opts.parallel }),
    language,
    ...(opts.now === undefined ? {} : { now: opts.now }),
  };
}

function targetOptions(opts: RemovalDeliveryOptions, window: ConversationTargetWindow): ConversationTargetOptions {
  return {
    ...(opts.taskId === undefined ? {} : { taskId: opts.taskId }),
    context: opts.context ?? window.taskId,
    ...(opts.fresh === undefined ? {} : { fresh: opts.fresh }),
    // An omitted lane is bound to the lane the window was captured on, never widened.
    parallel: opts.parallel ?? window.parallel ?? undefined,
  };
}

/** The request is untrusted even when the normal validator ran earlier: check its exact shape. */
function requestValue(plan: SemanticPlan): unknown {
  if (!plan || typeof plan !== "object") return null;
  const understanding = (plan as { understanding?: unknown }).understanding;
  if (!understanding || typeof understanding !== "object") return null;
  return (understanding as { conversationRequest?: unknown }).conversationRequest;
}

function requestShape(plan: SemanticPlan): RemovalRequestShape | null {
  const value = requestValue(plan);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.subject != null || Object.keys(record).some((key) => !REQUEST_KEYS.has(key))) return null;
  const action = record.action;
  if (action !== "remove-source" && action !== "confirm" && action !== "decline") return null;
  const targetValue = record.target;
  if (targetValue !== undefined && targetValue !== null
      && (typeof targetValue !== "string" || !validCandidateId(targetValue))) return null;
  let ordinals: number[] = [];
  if (record.ordinals !== undefined && record.ordinals !== null) {
    if (!Array.isArray(record.ordinals) || record.ordinals.length > CONVERSATION_REQUEST_MAX_ORDINALS) return null;
    for (const ordinal of record.ordinals) {
      if (typeof ordinal !== "number" || !Number.isInteger(ordinal)
          || ordinal < 1 || ordinal > CONVERSATION_REQUEST_MAX_ORDINAL || ordinals.includes(ordinal)) return null;
      ordinals = [...ordinals, ordinal];
    }
  }
  let all = false;
  if (record.all !== undefined && record.all !== null) {
    if (typeof record.all !== "boolean") return null;
    all = record.all;
  }
  return {
    action,
    target: typeof targetValue === "string" ? targetValue : null,
    ordinals,
    all,
  };
}

function intentsOf(plan: SemanticPlan): SemanticUnderstanding["intents"] {
  const intents = plan.understanding?.intents;
  return Array.isArray(intents) ? intents : [];
}

function explicitlyAgrees(plan: SemanticPlan): boolean {
  return intentsOf(plan).some((intent) => intent.kind === "confirmation")
    && !intentsOf(plan).some((intent) => intent.kind === "cancellation");
}

function explicitlyDeclines(plan: SemanticPlan): boolean {
  return intentsOf(plan).some((intent) => intent.kind === "cancellation")
    && !intentsOf(plan).some((intent) => intent.kind === "confirmation");
}

function ambiguous(plan: SemanticPlan): boolean {
  if (!plan.understanding) return true;
  return plan.understanding.needsClarification === true
    || plan.understanding.relation === "ambiguous"
    || intentsOf(plan).some((intent) => intent.kind === "ambiguous");
}

function answerPlan(
  plan: SemanticPlan,
  opts: RemovalDeliveryOptions,
  text: string,
  kind: "answer" | "clarify",
  context: string | null,
): SemanticPlan {
  const answerTaskId = context ?? contextOf(plan, opts);
  const answer: SemanticPlan = {
    ...plan,
    action: kind,
    targetTaskId: null,
    answerTaskId,
    capabilityIds: [],
    answerEvidence: [],
    answerGaps: [],
    clarification: kind === "clarify" ? text : null,
  };
  if (kind === "answer") answer.answerReply = text;
  else answer.answerReply = undefined;
  return answer;
}

function targetFailureReason(reason: ConversationTargetFailure): LibraryRemovalReason {
  switch (reason) {
    case "authorization-expired":
    case "stale-window":
      return "expired";
    case "memory-changed":
      return "memory-changed";
    case "unknown-code":
      return "target-unknown";
    case "source-missing":
      return "source-missing";
    case "source-changed":
    case "message-changed":
    case "message-moved":
    case "message-withdrawn":
    case "target-changed":
      return "target-changed";
    case "notify":
    case "fresh":
    case "no-context":
      return "not-allowed";
    case "context-missing":
    case "task-replaced":
    case "channel-changed":
    case "project-changed":
    case "grant-changed":
      return "authorization-changed";
    default:
      return "authorization-changed";
  }
}

function targetFailureText(reason: ConversationTargetFailure, language: "zh" | "en"): string {
  return removalValidationText(targetFailureReason(reason), language);
}

function destroyed(plan: SemanticPlan, state: PreparedRemovalDelivery): void {
  destroyLibraryRemovalPreview(state.preview);
  state.activated = false;
  preparedDeliveries.delete(plan);
}

/**
 * Turn one validated `remove-source` request into a visible, inert preview.
 *
 * The target is resolved only from the host projection. The model's `target` code is replaced by the
 * host-revalidated code before the library entry sees it, so a raw source id, task id or URL cannot
 * become a target. A refusal is an answer or a clarification in the conversation; it is never a
 * deletion, a task, or an activated token.
 */
export function prepareRemovalPlan(input: RemovalPrepareInput): SemanticPlan {
  const { plan, window, actor } = input;
  const opts = input.opts ?? {};
  const request = requestValue(plan);
  if (request === null || request === undefined) return plan;
  const language = languageOf(plan, opts);
  if (!planIsUsable(plan)) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", contextOf(plan, opts));
  }
  const shape = requestShape(plan);
  if (!shape) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", contextOf(plan, opts));
  }
  // Confirmation and cancellation are consumed at the synchronous commit entry, never here.
  if (shape.action !== "remove-source") return plan;
  if (plan.action === "clarify") return plan;
  if (!windowIsUsable(window)) {
    return answerPlan(plan, opts, removalValidationText("authorization-changed", language), "answer", contextOf(plan, opts));
  }

  // Prove the window's current projection still belongs to this actor before using its root as a
  // destination. A foreign window must not choose where the refusal is written.
  const targetOpts = targetOptions(opts, window);
  const current = revalidateConversationTarget(window, window.currentCode, targetOpts, actor, { now: () => nowOf(opts) });
  const destination = current.kind === "resolved" ? windowRoot(window) : contextOf(plan, opts);

  if (shape.ordinals.length) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", destination);
  }
  if (shape.all) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", destination);
  }
  if (Array.isArray(plan.capabilityIds) && plan.capabilityIds.length) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", destination);
  }
  const resolution = resolveConversationRequest({
    understanding: plan.understanding,
    targets: conversationRequestTargets(window),
    current: window.currentCode,
    language,
  });
  if (resolution.kind === "none") {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", destination);
  }
  if (resolution.kind !== "resolved") {
    return answerPlan(plan, opts, resolution.text, resolution.kind === "clarify" ? "clarify" : "answer", destination);
  }
  if (resolution.action !== "remove-source") return plan;

  const requestedCode = shape.target && shape.target !== "current" ? shape.target : window.currentCode;
  if (resolution.target.code !== requestedCode) {
    return answerPlan(plan, opts, removalValidationText("target-changed", language), "answer", destination);
  }
  const revalidated = revalidateConversationTarget(window, resolution.target.code, targetOpts, actor, { now: () => nowOf(opts) });
  if (revalidated.kind !== "resolved") {
    return answerPlan(plan, opts, targetFailureText(revalidated.reason, language), "answer", destination);
  }
  if (revalidated.target.taskId !== resolution.target.taskId
      || revalidated.target.sourceId !== resolution.target.sourceId
      || revalidated.target.removable !== true) {
    return answerPlan(plan, opts, removalValidationText("target-changed", language), "answer", destination);
  }
  const safeDestination = windowRoot(window) ?? destination;
  const parallel = opts.parallel ?? window.parallel ?? null;
  const prepared = prepareLibraryRemoval(
    { action: "remove-source", target: resolution.target.code },
    {
      context: opts.context ?? windowRoot(window) ?? opts.taskId,
      ...(parallel === null ? {} : { parallel }),
      targetTaskId: resolution.target.taskId,
      candidates: [{
        target: resolution.target.code,
        taskId: resolution.target.taskId,
        sourceId: resolution.target.sourceId,
      }],
      language,
      ...(opts.now === undefined ? {} : { now: opts.now }),
    },
    actor,
  );
  if (prepared.kind === "preview") {
    const answer = answerPlan(plan, opts, prepared.preview.text, "answer", prepared.preview.context);
    preparedDeliveries.set(answer, {
      preview: prepared.preview,
      window: stableWindow(window),
      targetCode: resolution.target.code,
      targetTaskId: prepared.preview.source.taskId,
      sourceId: prepared.preview.source.sourceId,
      context: prepared.preview.context,
      actorDevice: actor.device,
      actorScope: actor.scope,
      parallel,
      activated: false,
    });
    return answer;
  }
  return answerPlan(
    plan,
    opts,
    prepared.text,
    prepared.kind === "clarify" ? "clarify" : "answer",
    safeDestination,
  );
}

/**
 * Make the prepared preview confirmable only after it was delivered as a host row in this exact
 * conversation. A failed activation destroys the proposal; the source and every task are untouched.
 * A foreign actor or a different conversation cannot destroy the owner's still-valid proposal, so
 * the ownership check happens before destruction.
 */
export function activateDeliveredRemoval(
  plan: SemanticPlan,
  row: ThreadRow | number | null | undefined,
  opts: RemovalDeliveryOptions,
  actor: Actor,
): boolean {
  const state = preparedDeliveries.get(plan);
  if (!state || state.activated) return false;
  const parallel = opts.parallel ?? state.parallel;
  if (state.actorDevice !== actor.device || state.actorScope !== actor.scope || state.parallel !== parallel) return false;
  const requestedContext = opts.context ?? opts.taskId ?? null;
  if (requestedContext !== null && requestedContext !== state.context) return false;
  const rowId = typeof row === "number" ? row : row?.id;
  if (typeof rowId !== "number" || !Number.isInteger(rowId) || rowId <= 0) {
    destroyed(plan, state);
    return false;
  }

  const revalidated = revalidateConversationTarget(
    state.window,
    state.targetCode,
    {
      ...(opts.taskId === undefined ? {} : { taskId: opts.taskId }),
      context: state.context,
      ...(opts.fresh === undefined ? {} : { fresh: opts.fresh }),
      parallel: state.parallel ?? undefined,
    },
    actor,
    { now: () => nowOf(opts) },
  );
  if (revalidated.kind !== "resolved"
      || revalidated.target.taskId !== state.targetTaskId
      || revalidated.target.sourceId !== state.sourceId
      || revalidated.target.removable !== true) {
    destroyed(plan, state);
    return false;
  }

  const activated = activateLibraryRemovalPreview(
    state.preview,
    {
      context: state.context,
      ...(state.parallel === null ? {} : { parallel: state.parallel }),
      language: opts.language ?? "zh",
      ...(opts.now === undefined ? {} : { now: opts.now }),
    },
    actor,
    rowId,
  );
  if (!activated) {
    destroyed(plan, state);
    return false;
  }
  state.activated = true;
  return true;
}

type ConfirmationGate =
  | { ok: true }
  | { ok: false; text: string; kind: "answer" | "clarify"; context: string | null };

/**
 * Natural confirmation is accepted only when this exact session owns one current delivered removal
 * and nothing conflicts with it. The token path is deliberately not subject to this gate: the person
 * presenting the host-issued code has named the exact lease.
 */
function naturalConfirmationGate(
  shape: RemovalRequestShape,
  plan: SemanticPlan,
  opts: RemovalDeliveryOptions,
  actor: Actor,
  language: "zh" | "en",
): ConfirmationGate {
  const context = opts.context ?? contextOf(plan, opts);
  const fallback = contextOf(plan, opts);
  if (!context) return { ok: false, text: removalValidationText("none", language), kind: "answer", context: fallback };
  const registered: PendingLibraryRemovalView[] = pendingLibraryRemovals(
    { context, ...(opts.parallel === undefined ? {} : { parallel: opts.parallel }) },
    actor,
  );
  const mine = registered.filter((entry) => entry.context === context);
  if (!mine.length) {
    return { ok: false, text: removalValidationText("none", language), kind: "answer", context: fallback };
  }
  if (mine.length > 1) {
    return { ok: false, text: removalValidationText("target-changed", language), kind: "answer", context };
  }
  const entry = mine[0]!;
  const requested = shape.target;
  if (requested && requested.toLowerCase() !== "current" && requested.toLowerCase() !== entry.target.toLowerCase()) {
    return { ok: false, text: removalValidationText("target-changed", language), kind: "answer", context };
  }
  const now = nowOf(opts);
  // An expired lease is a dead confirmation; let the registry report `expired` and prune it.
  if (entry.expiresAt <= now) return { ok: true };

  const conflicts = registered.filter((other) => other.token !== entry.token
    && other.expiresAt > now
    && (other.context === entry.context || other.taskId === entry.taskId || other.sourceId === entry.sourceId));
  if (conflicts.length) {
    return { ok: false, text: removalValidationText("target-changed", language), kind: "answer", context };
  }

  if (opts.window) {
    const window = opts.window;
    if (!windowIsUsable(window)) {
      return { ok: false, text: removalValidationText("authorization-changed", language), kind: "answer", context };
    }
    const code = requested && requested.toLowerCase() !== "current" ? requested : window.currentCode;
    const revalidated = revalidateConversationTarget(
      window,
      code,
      targetOptions({ ...opts, context }, window),
      actor,
      { now: () => now },
    );
    if (revalidated.kind !== "resolved") {
      return {
        ok: false,
        text: targetFailureText(revalidated.reason, language),
        kind: "answer",
        context,
      };
    }
    const target = revalidated.target;
    if ((target.code !== entry.target && entry.target !== "current")
        || target.taskId !== entry.taskId
        || target.sourceId !== entry.sourceId
        || target.delivered !== true
        || target.removable !== true) {
      return { ok: false, text: removalValidationText("superseded", language), kind: "answer", context };
    }
  }
  return { ok: true };
}

/**
 * Consume one explicit confirmation or rejection before the synchronous execution entry.
 *
 * A plan that only proposes `remove-source` is returned untouched: it can create a preview through
 * `prepareRemovalPlan`, never a deletion. A `confirm`/`decline` plan is always answered, even when
 * refused, so a malformed confirmation cannot fall through to task creation. Nothing here creates a
 * task; only a registered, delivered lease can remove one source.
 */
export function commitRemovalPlan(
  plan: SemanticPlan,
  opts: RemovalDeliveryOptions,
  actor: Actor,
): SemanticPlan {
  if (opts.parallel === undefined && opts.window?.parallel != null) {
    opts = { ...opts, parallel: opts.window.parallel };
  }
  const request = requestValue(plan);
  if (request === null || request === undefined) return plan;
  const language = languageOf(plan, opts);
  if (!planIsUsable(plan)) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", contextOf(plan, opts));
  }
  const shape = requestShape(plan);
  if (!shape) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", contextOf(plan, opts));
  }
  if (shape.action !== "confirm" && shape.action !== "decline") return plan;
  if (plan.action === "clarify") return plan;
  if (shape.ordinals.length || shape.all) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", contextOf(plan, opts));
  }
  if (Array.isArray(plan.capabilityIds) && plan.capabilityIds.length) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", contextOf(plan, opts));
  }
  if (ambiguous(plan)) {
    const clarification = typeof plan.understanding.clarification === "string" ? plan.understanding.clarification : null;
    const text = clarification
      ?? (language === "zh"
        ? "我需要先确认要取消哪一条收藏，请再说清楚一些。"
        : "I need to confirm which saved source to remove; could you say it more precisely?");
    return answerPlan(plan, opts, text, "clarify", contextOf(plan, opts));
  }
  if (shape.action === "confirm" && !explicitlyAgrees(plan)) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", contextOf(plan, opts));
  }
  if (shape.action === "decline" && !explicitlyDeclines(plan)) {
    return answerPlan(plan, opts, removalValidationText("invalid-request", language), "answer", contextOf(plan, opts));
  }
  if (shape.action === "confirm") {
    const gate = naturalConfirmationGate(shape, plan, opts, actor, language);
    if (!gate.ok) return answerPlan(plan, opts, gate.text, gate.kind, gate.context);
  }
  const context = opts.context ?? contextOf(plan, opts);
  const result = shape.action === "confirm"
    ? confirmLibraryRemoval({ action: "confirm", target: shape.target }, libraryOptions(opts, language, context), actor)
    : declineLibraryRemoval({ action: "decline", target: shape.target }, libraryOptions(opts, language, context), actor);
  return answerPlan(plan, opts, result.text, "answer", result.context ?? contextOf(plan, opts));
}

/**
 * The explicit `/confirm <code>` path, converted to the same answer plan shape. The token is a
 * capability issued by the host; a model never supplies it. Invalid, expired, foreign, replayed and
 * superseded tokens are answered without deleting anything.
 */
export function commitRemovalToken(
  token: string,
  opts: RemovalDeliveryOptions,
  actor: Actor,
): SemanticPlan {
  const language = opts.language ?? "zh";
  const result = confirmLibraryRemovalByToken(token, libraryOptions(opts, language, opts.context ?? opts.taskId ?? null), actor);
  return tokenPlan(result, opts, language);
}

function tokenPlan(result: LibraryRemovalResult, opts: RemovalDeliveryOptions, language: "zh" | "en"): SemanticPlan {
  const answerTaskId = result.context ?? opts.context ?? opts.taskId ?? null;
  const understanding: SemanticUnderstanding = {
    language,
    intents: [{ kind: "confirmation", confidence: 1 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "explicit removal confirmation",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    conversationRequest: null,
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true },
  };
  return {
    ownerTaskId: answerTaskId ?? "",
    text: "/confirm",
    action: "answer",
    targetTaskId: null,
    answerTaskId,
    capabilityIds: [],
    answerReply: result.text,
    answerEvidence: [],
    answerGaps: [],
    language,
    clarification: null,
    reason: "explicit removal confirmation",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true },
    understanding,
  };
}

/**
 * Destroy a prepared proposal that will not be delivered, or a delivered confirmation the host has
 * decided to invalidate. It never touches a saved source, a task, a message or long-term memory.
 * A plan this module did not prepare returns false and is left alone.
 */
export function destroyRemovalDelivery(plan: SemanticPlan): boolean {
  const state = preparedDeliveries.get(plan);
  if (!state) return false;
  const destroyed = destroyLibraryRemovalPreview(state.preview);
  preparedDeliveries.delete(plan);
  return destroyed;
}
