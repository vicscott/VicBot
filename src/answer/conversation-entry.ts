/**
 * The engine seam between a decided `conversationRequest` and the host's authorized projection.
 *
 * Intake captures this turn's projection before asking the model and passes only
 * `conversationTargetCandidates` alongside the existing candidates. After inference it calls
 * `resolveConversationTurn` with the kept window; the request's target is revalidated against the
 * live store before `resolveConversationRequest` can resolve it. A model-supplied task id, row id,
 * source id or URL is not a target and never becomes one: only the opaque per-turn codes offered by
 * `captureConversationTargets` are matched here.
 *
 * `diagnose` and `status` are answered from host-recorded facts in this module and never start a
 * task, attach a note or reopen the conversation. Every other action is delegated to the supervisor:
 * the entry calls `EntryOptions.conversationHandler` (only while actually executing a message) and
 * does not run personal answering, capabilities, packs or record ranking for that turn. Without a
 * handler the action is refused explicitly.
 *
 * Supervisor wiring:
 * 1. `intakeMessage` is the executing path. Put the channel's media/removal/confirmation host in
 *    `conversationHandler`; it receives the resolved action, the revalidated window, the resolved
 *    target and the original options. Validate the delivered preview there for `confirm`/`decline`
 *    (neither action requires media positions), then return the plan that writes the answer or
 *    starts the work.
 * 2. `planMessage` and the composer preview are decision-only. They never invoke the handler:
 *    `planMessage` returns the read-only diagnosis or an explicit refusal plan, and the preview
 *    remains a plan with no side effect. An HTTP path that needs media/removal execution must wire
 *    the handler into its own write phase instead of running it during planning.
 * 3. The handler must not write during planning/preview and must not call back into a second
 *    semantic decision. It owns its own idempotency and token checks.
 */
import { wechatRecovery } from '../wechat-recovery';
import { db } from "../store";
import type { Actor, IntakeOptions } from "../engine/tasks";
import type { ConversationRequest, SemanticCandidate } from "../semantics/types";
import type { SemanticPlan } from "../semantics/intake";
import {
  conversationDiagnosisReply,
  mediaSourceVersion,
  readingDiagnosisFacts,
  resolveConversationRequest,
  type ConversationRequestResolution,
} from "./conversation-request";
import {
  captureConversationTargetWindow,
  conversationRequestTargets,
  conversationTargetCandidates,
  revalidateConversationTarget,
  withRevalidatedConversationTarget,
  type ConversationTargetWindow,
} from "./conversation-targets";
import {
  latestOperationReceipt,
  operationReceiptReply,
  operationReceiptScope,
} from "./operation-receipt";

/** This turn's host projection and the only conversation-request candidates the model may see. */
export interface ConversationProjection {
  window: ConversationTargetWindow | null;
  candidates: SemanticCandidate[];
}

export function captureConversationProjection(opts: IntakeOptions, actor: Actor): ConversationProjection {
  const window = captureConversationTargetWindow(opts, actor);
  if (!window) return { window: null, candidates: [] };
  return { window, candidates: conversationTargetCandidates(window) };
}

export type ResolvedConversationRequest = Extract<ConversationRequestResolution, { kind: "resolved" }>;

/**
 * The outcome of one decided conversation request.
 *
 * `plan` is already a final, read-only plan. `execute` is not a permission: the supervisor's
 * handler still owns delivery, media and confirmation, and the entry refuses when it is absent.
 */
export type ConversationTurn =
  | { kind: "none" }
  | { kind: "plan"; plan: SemanticPlan }
  | {
      kind: "execute";
      /** The plan built before the request was interpreted, with its original understanding. */
      plan: SemanticPlan;
      /** The window after the named target and the current target were revalidated. */
      window: ConversationTargetWindow;
      resolution: ResolvedConversationRequest;
    };

function clarifyPlan(plan: SemanticPlan, text: string): SemanticPlan {
  return {
    ...plan,
    action: "clarify",
    targetTaskId: null,
    capabilityIds: [],
    answerReply: undefined,
    answerEvidence: [],
    answerGaps: [],
    clarification: text,
  };
}

function unauthorizedTarget(plan: SemanticPlan): string {
  return plan.language === "zh"
    ? "这个目标不在本轮授权的会话或帖子中，因此没有执行任何操作。"
    : "That target was not authorized for this turn, so nothing was executed.";
}

// Receipt queries never authorize an action or supply an object identifier.
const CONVERSATION_REQUEST_KEYS = new Set(["action", "target", "ordinals", "all", "subject"]);

type LastOperationShape = "none" | "valid" | "invalid";

function lastOperationShape(request: ConversationRequest): LastOperationShape {
  const value = request;
  const subject = value.subject;
  if (subject === undefined || subject === null) return "none";
  if (subject !== "last-operation" && subject !== "last-removal" && subject !== "last-media") return "invalid";
  if (Object.keys(value).some((key) => !CONVERSATION_REQUEST_KEYS.has(key))) return "invalid";
  if (request.action !== "status") return "invalid";
  if (request.target !== undefined && request.target !== null) return "invalid";
  const ordinals = request.ordinals;
  if (ordinals !== undefined && ordinals !== null && (!Array.isArray(ordinals) || ordinals.length > 0)) return "invalid";
  if (request.all !== undefined && request.all !== null && request.all !== false) return "invalid";
  return "valid";
}

function invalidLastOperation(plan: SemanticPlan): string {
  return plan.language === "zh"
    ? "“上一步操作结果”只接受不带目标或图片位置的 status 查询，本次没有执行任何操作。"
    : "A last-operation query is a status request with no target or image positions; nothing was executed.";
}

/** A deterministic answer plan for a receipt; it points at the same conversation and starts nothing. */
function receiptAnswerPlan(plan: SemanticPlan, answerTaskId: string | null, reply: string): SemanticPlan {
  return {
    ...plan,
    action: "answer",
    targetTaskId: null,
    answerTaskId,
    capabilityIds: [],
    answerReply: reply,
    answerEvidence: [],
    answerGaps: [],
    clarification: null,
  };
}

/**
 * Answer `status` + `subject: "last-operation"` from the durable execution receipts. The current
 * conversation target is rechecked, not the source that the last operation may have removed, so a
 * successful removal can still be queried. The receipt lookup then applies its own exact
 * actor/scope/lane/root/project/grant/epoch partition. Normal task status is never used here.
 */
function lastOperationPlan(
  plan: SemanticPlan,
  window: ConversationTargetWindow | null,
  opts: IntakeOptions,
  actor: Actor,
): SemanticPlan {
  if (!window) {
    return receiptAnswerPlan(plan, plan.answerTaskId ?? null, operationReceiptReply({ kind: "refused", reason: "authorization-changed" }, plan.language));
  }
  const offered = Array.isArray(window.targets) ? window.targets : [];
  const guardCode = offered.some((target) => target.code === "c1") ? "c1" : window.currentCode;
  // The window already names the turn task and lane. A decision-only caller may pass only the
  // window; deriving those two host-owned fields does not widen the authorization, and a caller
  // that does pass a different task or lane still fails the recheck.
  const guardOpts = {
    taskId: opts.taskId ?? window.taskId,
    context: opts.context ?? window.taskId,
    parallel: opts.parallel ?? window.parallel ?? undefined,
    ...(opts.fresh === undefined ? {} : { fresh: opts.fresh }),
  };
  const guard = revalidateConversationTarget(window, guardCode, guardOpts, actor);
  if (guard.kind !== "resolved") {
    return receiptAnswerPlan(plan, plan.answerTaskId ?? null, operationReceiptReply({ kind: "refused", reason: "authorization-changed" }, plan.language));
  }
  const scope = operationReceiptScope(window);
  if (!scope) {
    return receiptAnswerPlan(plan, plan.answerTaskId ?? null, operationReceiptReply({ kind: "refused", reason: "invalid-scope" }, plan.language));
  }
  const subject = plan.understanding.conversationRequest?.subject;
  const lookup = latestOperationReceipt(scope);
  const expected = subject === "last-removal" ? "remove-source" : subject === "last-media" ? "media" : null;
  if (expected && lookup.kind === "found" && lookup.receipt.kind !== expected) {
    return receiptAnswerPlan(plan, scope.rootTaskId, plan.language === "zh"
      ? "最近的操作记录与所问的操作不符，无法确认这次操作是否成功。"
      : "The latest receipt is for a different operation. I cannot confirm this outcome.");
  }
  return receiptAnswerPlan(plan, scope.rootTaskId, operationReceiptReply(lookup, plan.language));
}

/**
 * A direct host answer for `diagnose`/`status`. The facts are copied from the task, the revalidated
 * source and the structured record that was bound to that source version when it was written;
 * missing counts remain unknown. `status` stays short, `diagnose` explains the recorded cause, and
 * neither invents image evidence for a failure that has none. The plan targets the conversation
 * itself and contains no note or new work.
 */
function diagnosisPlan(plan: SemanticPlan, resolution: ResolvedConversationRequest, destination: string, compact: boolean): SemanticPlan {
  const target = resolution.target;
  const task = db().task(target.taskId);
  // A conversation target has no source of its own; the reading task still names the source it read.
  const sourceId = target.sourceId ?? task?.meta.articleSourceId ?? null;
  const source = sourceId ? db().savedSource(sourceId) : null;
  const isReading = Boolean(source || task?.meta.articleReading === "1");
  const reply = conversationDiagnosisReply(
    resolution.action === "status" ? "status" : "diagnose",
    readingDiagnosisFacts({
      status: task?.status ?? null,
      statusReason: task?.statusReason ?? null,
      subject: isReading ? "reading" : "task",
      meta: task?.meta ?? null,
      source: source ?? null,
      sourceVersion: source ? mediaSourceVersion(source) : null,
    }),
    plan.language,
    compact,
  );
  return {
    ...plan,
    action: "answer",
    targetTaskId: null,
    answerTaskId: destination,
    capabilityIds: [],
    answerReply: reply + (task && compact && plan.language === 'zh' ? wechatRecovery(task) : ''),
    answerEvidence: [],
    answerGaps: [],
    clarification: null,
  };
}

/**
 * The explicit refusal used when an executing turn needed the supervisor's host and none is wired,
 * or when a decision-only `planMessage` sees such an action. Nothing was written or delivered.
 */
export function refuseConversationAction(plan: SemanticPlan): SemanticPlan {
  const text = plan.language === "zh"
    ? "这个会话操作没有执行：当前宿主没有接入会话操作处理器。"
    : "That conversation operation was not executed: this host has no conversation operation handler wired.";
  return clarifyPlan(plan, text);
}

/** The codes this request needs rechecked: its named target and, for confirmation, the current one. */
function targetCodes(window: ConversationTargetWindow, request: ConversationRequest): string[] {
  const codes = [request.target ?? window.currentCode];
  if ((request.action === "confirm" || request.action === "decline") && codes[0] !== window.currentCode) {
    codes.push(window.currentCode);
  }
  return codes;
}

/**
 * Revalidate the named target after inference, resolve the request against the authorized window,
 * and replace only the plan's own routing. A refused target is a safe clarification, never a
 * fallback to a neighbouring post or another conversation.
 */
export function resolveConversationTurn(input: {
  plan: SemanticPlan;
  window: ConversationTargetWindow | null;
  opts: IntakeOptions;
  actor: Actor;
}): ConversationTurn {
  const request = input.plan.understanding.conversationRequest;
  if (!request) return { kind: "none" };
  const { plan, opts, actor } = input;
  const lastOperation = lastOperationShape(request);
  if (lastOperation === "invalid") {
    return { kind: "plan", plan: clarifyPlan(plan, invalidLastOperation(plan)) };
  }
  if (lastOperation === "valid") {
    return { kind: "plan", plan: lastOperationPlan(plan, input.window, opts, actor) };
  }
  if (!input.window) return { kind: "plan", plan: clarifyPlan(plan, unauthorizedTarget(plan)) };

  let window = input.window;
  let selected = request;
  let targetOpts = opts;
  // References are validated conversation ids. Recheck failed readings even when no
  // preview was delivered. Requeueing itself belongs to the executing host only.
  const retry = request.action === 'retry-reading';
  if (retry && !actor.device.startsWith('wecom-kf:')) return { kind: 'plan', plan: refuseConversationAction(plan) };
  if ((retry || request.action === 'diagnose' || request.action === 'status') && actor.device.startsWith('wecom-kf:')) {
    const refs = new Set(plan.understanding.references.map(ref => {
      const projected = input.window?.targets.find(t => t.code === ref.targetId && t.kind === 'conversation');
      return projected?.taskId ?? ref.targetId;
    }).filter(Boolean));
    const [id] = refs;
    const clarify = (): ConversationTurn => ({ kind: 'plan', plan: clarifyPlan(plan, plan.language === 'zh'
      ? '无法唯一确认你指的是哪篇文章，请说明标题或重新发送链接。'
      : 'Please identify the article by title or resend its link.') });
    if (retry) {
      if (refs.size > 1 || request.target != null || plan.understanding.references.some(r => !r.targetId) ||
          plan.understanding.intents.some(i => i.kind === 'cancellation')) return clarify();
      const failed = window.recoveryCandidates ?? [];
      const match = id ? failed.find(t => t.taskId === id) : failed.length === 1 ? failed[0] : null;
      if (!match || revalidateConversationTarget(window, 'c1', opts, actor).kind !== 'resolved') return clarify();
      const current = captureConversationTargetWindow(opts, actor)?.recoveryCandidates ?? [];
      const fresh = current.find(t => t.taskId === match.taskId);
      if ((!id && current.length !== 1) || !fresh || fresh.permission !== match.permission || fresh.request !== match.request ||
          fresh.attempt !== match.attempt || fresh.sourceId !== match.sourceId || fresh.version !== match.version) return clarify();
      targetOpts = { ...opts, context: match.taskId, taskId: match.taskId };
      const historical = captureConversationTargetWindow(targetOpts, actor);
      if (!historical || historical.memoryEpoch !== window.memoryEpoch || historical.permission !== match.permission) return clarify();
      window = historical;
      selected = { ...request, target: 'c1' };
    } else if (refs.size > 1 || (!id && request.target == null && plan.understanding.references.length && window.readingHistory?.length)) return clarify();
    else if (id && request.target != null) {
      if (window.targets.find(t => t.code === request.target)?.taskId !== id) return clarify();
    } else if (id && id !== window.rootTaskId && id !== window.taskId) {
      const saved = window.readingHistory?.find(item => item.taskId === id);
      if (!saved || revalidateConversationTarget(window, 'c1', opts, actor).kind !== 'resolved') return clarify();
      const fresh = captureConversationTargetWindow(opts, actor)?.readingHistory?.find(item => item.taskId === id);
      if (!fresh || fresh.permission !== saved.permission || fresh.request !== saved.request ||
          fresh.sourceId !== saved.sourceId || fresh.version !== saved.version) return clarify();
      targetOpts = { ...opts, context: id, taskId: id };
      const historical = captureConversationTargetWindow(targetOpts, actor);
      if (!historical || historical.permission !== saved.permission || historical.memoryEpoch !== window.memoryEpoch) return clarify();
      window = historical;
      selected = { ...request, target: 'c1' };
    }
  }
  for (const code of targetCodes(window, selected)) {
    const revalidated = revalidateConversationTarget(window, code, targetOpts, actor);
    if (revalidated.kind !== "resolved") {
      return { kind: "plan", plan: clarifyPlan(plan, unauthorizedTarget(plan)) };
    }
    window = withRevalidatedConversationTarget(window, revalidated.target);
  }

  const resolution = resolveConversationRequest({
    understanding: { ...plan.understanding, conversationRequest: selected },
    targets: conversationRequestTargets(window),
    current: window.currentCode,
    language: plan.language,
  });
  if (resolution.kind === "clarify" || resolution.kind === "refused") {
    return { kind: "plan", plan: clarifyPlan(plan, resolution.text) };
  }
  if (resolution.kind === "none") {
    return { kind: "plan", plan: clarifyPlan(plan, unauthorizedTarget(plan)) };
  }
  const captured=window.targets.find(t=>t.code===resolution.target.code);
  if (captured?.origin==='image-message' && captured.rowId && (resolution.action==='diagnose'||resolution.action==='status'||resolution.action==='recognize-images')) {
    const row=db().threadRow(captured.rowId);
    const images=(row?.attachments??[]).filter(a=>a.mime.startsWith('image/')).slice(0,10);
    const saved=images.map(a=>db().storedAttachment(a.id)).filter(f=>f?.taskId===captured.taskId && (f.status==='ready'||f.status==='empty'));
    if (!saved.length && resolution.action!=='recognize-images') return {kind:'plan',plan:diagnosisPlan(plan,resolution,window.taskId,actor.device.startsWith('wecom-kf:'))};
    const recognized=saved.filter(f=>f?.text?.trim()).length;
    const diagnosis=plan.language==='zh' ? `这条消息有 ${images.length} 张图片，已保存 ${saved.length} 张，其中 ${recognized} 张有识别文本。${recognized<saved.length?'部分原件已保存，但没有可用的识别结果。':''}` : `Images in message: ${images.length}. Stored: ${saved.length}. With recognition text: ${recognized}.`;
    if (resolution.action==='recognize-images' && captured.taskId===window.taskId && saved.length>recognized) {
      return {kind:'plan',plan:{...plan,action:'followup',targetTaskId:captured.taskId,recognition:{rowId:captured.rowId,diagnosis}}};
    }
    return {kind:'plan',plan:{...plan,action:'answer',answerTaskId:window.taskId,targetTaskId:null,answerReply:diagnosis,capabilityIds:[]}};
  }
  if(resolution.action==='recognize-images') return {kind:'plan',plan:refuseConversationAction(plan)};
  if (resolution.action === "diagnose" || resolution.action === "status") {
    return { kind: "plan", plan: diagnosisPlan(plan, resolution, input.window.taskId, actor.device.startsWith("wecom-kf:")) };
  }
  return { kind: "execute", plan, window, resolution };
}
