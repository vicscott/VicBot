import { ATTACHMENTS, AttachmentError, resolveForMessage } from "../attachments";
import { handoffNumbers, pausedForReview, resolveHandoffRead } from '../answer/handoff-numbers';
import { resolveProjectReply } from '../semantics/project-reply';
import { talkDelivery } from '../answer/talk-material';
import { talkRisks } from '../answer/talk-check';
import { NO_TALK_REPLY } from '../answer/talk-semantic';
import { openingDigest } from '../semantics/talk-needs';
import { recognizeCapability } from '../capabilities/registry';
import { talkProjectMeta } from '../context/talk-project';
import { checkEditRetry, deferTalkEdit, pendingTalkEdit } from '../continuity/pending-edit';
import { sourceCells } from '../context/chair-edits';
import { effectiveConversation } from '../context/talk-frame';
import { captureContext, prepareEvidence, currentMemoryHits, prepareTurnParallelContext, contextCurrent, type ParallelTurnPrep, type Snapshot } from '../context/manager';
import { constrainedOutput } from '../answer/output-request';
import { modelVersion } from '../bots/model-manager';
import { personalContext } from "../answer/personal-execute";
import { displayedList, outOfRangeReply } from "../answer/delivered-list";
import { readSnapshot } from "../answer/store";
import { currentRemoval, planRemoval } from '../answer/removal-entry';
import { isLibraryRemovalToken } from '../answer/library-removal';
import { commitRemovalToken, activateDeliveredRemoval } from '../answer/removal-delivery';
import { personalAnswerPlan } from "../answer/personal-plan";
import { answerFromRecord, recordAnswerGrant } from "../answer/semantic-record";
import { knowledgeEvidence } from '../knowledge/graph';
import {
  captureConversationProjection,
  refuseConversationAction,
  resolveConversationTurn,
  type ResolvedConversationRequest,
} from "../answer/conversation-entry";
import { revalidateConversationTarget, type ConversationTargetWindow } from "../answer/conversation-targets";
import { confirmHostAction, registerHostActionPreview, type HostActionPreview } from "../answer/host-actions";
import { intentCapability, intentGrant } from "../capabilities/intents";
import { rememberedCountAnswer } from "../answer/memory-recall";
import { articleReadDenied } from "../article-reading";
import { eligibleCorrectionPersonNotes, readOnlyCorrectionSources } from "../memory-commit";
import { approveCorrectionNote, bindStorageGrant, conversationCandidates, decisionRequestId, numericOutput, localCorrectionDuration, localImageChange, memoryPermission, missingOpeningUpload, openingRule, openingUploadQuestion, resolveMemoryCorrectionOutcome, resolveUploadReply, separateStorageSpans } from "../semantics/intake";
import { available as availableHarnesses } from "../harness/registry";
import { currentRequestBudget, MIN_RECOVERY_MS, withRequestBudget, type RequestBudgetOptions } from "../semantics/request-budget";
import { selectPacksSemantic } from "../market-semantic";
import { normalizeModelReference } from "../bots/models";
import { xhsShareMessage } from "../social/xhs";
import { createTask, titleOf } from "./create";
import { attempts, currentAttempt } from "./attempt";
import { conversationOf } from "./frame";
import { hostSay, personSaid } from "./host";
import { intake, type Actor, type IntakeOptions, type IntakeResult } from "./tasks";
import {
  SemanticIntakeError,
  conversationWritable,
  readingWritable,
  externalChannelActor,
  planFromUnderstanding,
  traceReplayAllowed,
  runCapabilityPlan,
  understandIncoming,
  type SemanticPlan,
} from "../semantics/intake";
import { redactText } from "../log";
import { measureIntake, messageDigest, recordRefusedIntake, traceByClientMessage } from "../trace";
import { db } from "../store";
import type { Task } from "../types";
import type { SemanticUnderstanding } from "../semantics/types";

/** The default wall-clock allowance for one message's read-only decision. */
export const ENTRY_BUDGET_MS = 180_000;

/**
 * Optional deadline and cancellation for the decision stage of one message.
 *
 * The synchronous intake that writes the task, message or answer is deliberately outside this
 * budget: an expired decision leaves the original message untouched and retryable, while a write
 * that already started cannot be cut in half by a timer.
 */
export interface ConversationHandlerInput {
  /** The plan built from the validated understanding, before any other intake routing. */
  plan: SemanticPlan;
  /** The projection after the request target and current target were revalidated. */
  window: ConversationTargetWindow;
  /** The host-resolved request. `target` is a revalidated host target, never a model id. */
  resolution: ResolvedConversationRequest;
  actor: Actor;
  opts: EntryOptions;
}

/**
 * The supervisor-owned host for media, removal and confirmation actions. It runs only while a
 * message is actually being executed, never during `planMessage` or the composer preview.
 */
export type ConversationHandler = (input: ConversationHandlerInput) => Promise<SemanticPlan>;

/**
 * Optional deadline and cancellation for the decision stage of one message.
 *
 * The synchronous intake that writes the task, message or answer is deliberately outside this
 * budget: an expired decision leaves the original message untouched and retryable, while a write
 * that already started cannot be cut in half by a timer.
 */
export interface EntryOptions extends IntakeOptions {
  /** Total wall-clock allowance for the decision. Defaults to `ENTRY_BUDGET_MS`. */
  budgetMs?: number;
  /** Transport cancellation (disconnect, stop, client abort) for this message. */
  signal?: AbortSignal;
  /** Provider attempts per semantic call, including the first. Defaults to two, capped at four. */
  maxAttempts?: number;
  /** Deterministic clock seam for tests; the decision uses `Date.now` otherwise. */
  budgetNow?: () => number;
  /**
   * Host seam for conversation actions this module may authorize but not execute (`media`,
   * `retry-images`, `remove-source`, `confirm`, `decline`). It is invoked after revalidation and
   * before personal/capability routing. Without it those actions are explicitly refused.
   */
  conversationHandler?: ConversationHandler;
}

function decisionBudget(opts: EntryOptions): RequestBudgetOptions {
  return {
    ms: opts.budgetMs ?? ENTRY_BUDGET_MS,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
    ...(opts.budgetNow ? { now: opts.budgetNow } : {}),
  };
}

function decisionLanguage(text: string): "zh" | "en" {
  return /[\u3400-\u9fff]/u.test(text) ? "zh" : "en";
}

/** A terminal status for a decision that produced no task or answer. */
function decisionFailureStatus(reason: string): string {
  if (reason === "timeout" || reason === "cancelled" || reason === "budget") return reason;
  if (reason === "provider-failed" || reason === "provider-unavailable") return "failed";
  return "rejected";
}

/**
 * Records a refused request without turning it into an admitted delivery.
 *
 * `recordRefusedIntake` deliberately writes no `client_msg_id`: the person's retry must be able to
 * run. The task is the conversation the message was addressed to, when one exists.
 */
function traceIntakeRefusal(
  error: unknown,
  text: string,
  opts: IntakeOptions,
  status: string,
  taskId?: string | null,
  originTrace?: string | null,
): void {
  recordRefusedIntake(error, {
    requestRef: opts.clientMsgId ?? null,
    digest: messageDigest(text, opts),
    taskId: taskId ?? opts.taskId ?? (!opts.fresh ? opts.context ?? null : null),
    originTrace,
    status,
  });
}

/** The deterministic preflight, traced when it refuses before any model decision exists. */
function preflightOrTrace(text: string, opts: IntakeOptions, actor: Actor): void {
  try {
    preflightIncoming(opts, actor);
  } catch (error) {
    traceIntakeRefusal(error, text, opts, "rejected");
    throw error;
  }
}

/**
 * The asynchronous door every natural-language message goes through.
 *
 * A channel (or the HTTP endpoint) awaits this before the synchronous, transactional intake runs.
 * The model decision is charged to a real task's attempt and is written to the ledger; the intake
 * then keeps its old guarantees: one transaction, delivery dedupe, explicit commands, attachments,
 * permissions and a trace. A model failure produces no task and no message row of its own, so the
 * original message stays in the channel and can be retried.
 */

/**
 * Deterministic protocol: a slash command, or the Xiaohongshu 404 receipt, is executed exactly as
 * written and never sent to a model. Everything else — including a message with attachments, a
 * quote, a route pin or a browser request — is natural language and is decided semantically.
 */
/** `/new <text>` keeps the explicit new-conversation command but sends its body to semantics. */
export function newCommandBody(text: string): string | null {
  const match = /^\/new(?:@\w+)?\s+([\s\S]+)$/i.exec(text.trim());
  return match?.[1]?.trim() || null;
}

/**
 * `/confirm <token>` is a protocol message, never natural language. The token is the only thing it
 * carries; the host action, row, snapshot and destination stay in the server-side registry. A
 * missing or malformed token is answered deterministically and still spends no model request.
 */
const CONFIRM_COMMAND = /^\/confirm(?:@\w+)?(?:\s+([\s\S]*))?$/i;
export function confirmationTokenOf(text: string): string | null {
  const match = CONFIRM_COMMAND.exec(text.trim());
  if (!match) return null;
  return (match[1] ?? "").trim().split(/\s+/)[0] ?? "";
}

function deterministicProtocol(text: string, opts: IntakeOptions): boolean {
  const clean = text.trim();
  if (clean.startsWith("/")) return true;
  if (!opts.attachments?.length && !opts.quote && /rednote\.com\/404|xiaohongshu\.com\/404/i.test(clean)) return true;
  // A Xiaohongshu share is filed before any reading decision. The existing social path keeps its
  // bookmark idempotency and its explicit-read rule; a later batch migrates its classification.
  if (!opts.attachments?.length && !opts.quote && !opts.taskId && !opts.route && !opts.effort && !opts.interrupt && !opts.browser &&
      xhsShareMessage(clean)) return true;
  return false;
}

interface Owner {
  /** The task whose attempt and budget pay for the model call. */
  task: Task;
  /** Set when the execution task is a hidden envelope that must disappear afterwards. */
  draft: Task | null;
  /** The conversation the message belongs to: access scope, evidence and reply target. */
  target: Task | null;
}

export async function withMaintenanceDecision<T>(source:Task, work:(draft:Task)=>Promise<T>):Promise<T> {
  if (source.meta.actorScope!=='full' || !source.meta.actorDevice || source.status!=='done') throw Error('No maintenance permission');
  const actor:Actor={device:source.meta.actorDevice,scope:'full'};
  if (externalChannelActor(actor)) throw Error('Unavailable maintenance actor');
  const draft=createDecisionTask('Background conversation maintenance',{cwd:source.cwd},actor);
  try { return await work(draft); }
  finally { retireDecisionTask(draft,null); }
}

function createDecisionTask(text: string, opts: IntakeOptions, actor: Actor): Task {
  const task = createTask({
    goal: text,
    title: titleOf(text),
    route: "explore",
    effort: "quick",
    shape: "single",
    designated: null,
    web: false,
    trust: "read",
    snapshot: opts.snapshot,
    cwd: opts.cwd,
    mode: opts.mode,
    role: "chat",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    meta: {
      kind: "semantic-intake",
      ...talkProjectMeta(opts.conversationId,actor),
      actorDevice: actor.device,
      actorScope: actor.scope,
      ...(opts.model ? { modelRequest: normalizeModelReference(opts.model) } : {}),
      ...(opts.browser ? { browser: "1", ...(opts.browserMode ? { browserMode: opts.browserMode } : {}) } : {}),
      ...(opts.parallel ? { parallel: opts.parallel } : {}),
    },
  });
  db().event(task.id, null, { kind: "user", text, via: actor.device });
  return task;
}

/**
 * The task whose permission pays for this decision. The conversation may pay while it is idle;
 * in-flight work already holds its attempt and must not have a second model call run under it.
 * A busy or finished conversation is never probed: it is decided under a hidden envelope, so no
 * attempt is opened on work that is already running or over. A message from Home has no task yet,
 * so an envelope owns the decision; it never gets a start event and is hidden behind the result.
 */
function ownerFor(text: string, opts: IntakeOptions, actor: Actor, envelope: boolean): Owner {
  const target = evidenceFor(opts, actor);
  if (target && !envelope && decisionHost(target)) return { task: target, draft: null, target };
  const draft = createDecisionTask(text, opts, actor);
  return { task: draft, draft, target };
}

/** Whether this conversation may pay for the decision without borrowing an execution attempt. */
function decisionHost(target: Task): boolean {
  if (activeConversation(target) || pausedForReview(target)) return false;
  return target.status !== "done" && target.status !== "failed" && target.status !== "cancelled";
}

/**
 * The conversation this message was sent into, used only for its access scope and reply target.
 * Its own status is irrelevant here: done, failed and cancelled conversations still belong to the
 * person and channel, even when the decision must get its permission from an envelope.
 */
function evidenceFor(opts: IntakeOptions, actor: Actor): Task | null {
  if (actor.scope === "notify") return null;
  const task = opts.taskId
    ? db().task(opts.taskId)
    : (!opts.fresh && opts.context ? (opts.conversationId ? db().task(opts.context) : conversationOf(opts.context)) : null);
  if (!task || task.meta.mergedInto) return null;
  if (task.meta.kind === "semantic-intake" || task.meta.kind === "semantic-preview") return null;
  if (externalChannelActor(actor) && task.meta.actorDevice !== actor.device) return null;
  return task;
}

/**
 * In-flight work already holds an attempt. A second model call under it would be a concurrent run
 * on the same permission, so the decision gets an envelope instead of borrowing it.
 */
function activeConversation(task: Task): boolean {
  // A queued turn can acquire its attempt while routing awaits the model.
  // Never let that turn inherit a short-lived intake permit. This covers
  // both pending work and a claim made just before the worker starts.
  if (task.status === 'queued' && db().inbox(task.id).some(event => event.status !== 'done')) return true;
  if (task.status === "working" || task.status === "verifying" || task.status === "waiting_child" ||
      task.status === "waiting_timer" || task.status === "waiting_approval") return true;
  const live = currentAttempt(task.id);
  return !!(live && (live.state === "issued" || live.state === "running"));
}

/**
 * A finished or cancelled conversation cannot authorize a model call. The first pass may not
 * consult the host gate (or may be a decision that never needed a model); when the real gate names
 * exactly the conversation's status, the entry retries once under an envelope. Any other refusal
 * is not retried, so an actual provider or permission failure is still a failure.
 */
function terminalDecisionRefusal(opts: IntakeOptions, actor: Actor, reason: string, detail: string): boolean {
  const target = evidenceFor(opts, actor);
  if (!target) return false;
  if (reason !== "authorization" && reason !== "provider-unavailable") return false;
  if (target.status === "done") return detail.includes("the task is done");
  if (target.status === "failed") return detail.includes("the task is failed");
  if (target.status === "cancelled") return detail.includes("the task is no longer available");
  return false;
}

/**
 * A retired decision envelope must not remain a second root conversation. Ordinary tasks never
 * change parents, but this hidden row starts as a root only so an independent message can become
 * one; when the decision turns into an answer or a note in a conversation, the envelope belongs
 * inside that conversation. The root list is read from the task columns, so the row and its JSON
 * are moved together, and the root-only search row is removed as well.
 */
function mergeDecisionEnvelope(envelope: Task, into: Task | null): void {
  if (!into || into.id === envelope.id) return;
  const parent = into.rootId === into.id ? into : db().task(into.rootId) ?? into;
  if (parent.id === envelope.id) return;
  const row = db().db.query("SELECT rowid FROM tasks WHERE id = ?").get(envelope.id) as { rowid: number } | null;
  db().tx(() => {
    db().patchTask(envelope.id, { parentId: parent.id, rootId: parent.rootId, depth: parent.depth + 1 });
    db().db.query("UPDATE tasks SET parent_id = ?, root_id = ? WHERE id = ?").run(parent.id, parent.rootId, envelope.id);
    db().db.query(`UPDATE conversation_execution SET conversation_id=(SELECT conversation_id FROM conversation_execution WHERE task_id=?) WHERE task_id=?`).run(into.id,envelope.id);
    db().db.query('DELETE FROM conversations WHERE id=?').run(envelope.id);
    if (row) db().db.query("DELETE FROM task_fts WHERE rowid = ?").run(row.rowid);
  });
}

/**
 * A decision envelope that never became a task has no record of its own to keep: its message was
 * written into the conversation that paid for it, and the decision ledger names that conversation.
 * Such a row is removed rather than left as a cancelled task, so a read-only question does not
 * grow the task list. An envelope that actually ran a model keeps its run and is only reparented.
 */
function discardDecisionEnvelope(envelope: Task, conversation: Task): boolean {
  if (conversation.id === envelope.id) return false;
  if (db().runs(envelope.id).length || attempts(envelope.id).length) return false;
  db().tx(() => {
    db().db.query('DELETE FROM conversation_activity WHERE task_id=?').run(envelope.id);
    db().db.query('DELETE FROM task_brief_versions WHERE task_id=?').run(envelope.id);
    db().db.query('DELETE FROM conversation_execution WHERE task_id=?').run(envelope.id);
    db().db.query('DELETE FROM conversations WHERE id=?').run(envelope.id);
    db().db.query("DELETE FROM events WHERE task_id = ?").run(envelope.id);
    db().db.query("DELETE FROM tasks WHERE id = ?").run(envelope.id);
  });
  return true;
}

/** The decision envelope is not a conversation: hide it and, when possible, point it at the result. */
function retireDecisionTask(task: Task | null, into: string | null, anchor: Task | null = null): void {
  if (!task) return;
  const current = db().task(task.id);
  if (!current || current.meta.kind !== "semantic-intake") return;
  if (current.parentId === null) {
    const named = anchor ?? (into ? db().task(into) : null);
    const conversation = named && named.meta.kind !== "semantic-intake" && named.meta.kind !== "semantic-preview" ? named : null;
    if (conversation && discardDecisionEnvelope(current, conversation)) return;
    if (conversation) mergeDecisionEnvelope(current, conversation);
  }
  if (current.status === "cancelled") return;
  const meta = {
    ...current.meta,
    semanticIntakeDone: "1",
    ...(into ? { mergedInto: into } : {}),
  };
  db().patchTask(task.id, { status: "cancelled", statusReason: into ? `merged into #${into}` : "answered without a task", meta });
  db().event(task.id, null, { kind: "status", from: current.status, to: "cancelled", reason: into ? `merged into #${into}` : "answered without a task" });
}

/** Cancel a decision envelope when the synchronous intake refused the message after the decision. */
export function abandonIntakeTask(taskId: string): void {
  const task = db().task(taskId);
  if (!task || task.meta.kind !== "semantic-intake") return;
  const into = task.meta.mergedInto ?? null;
  retireDecisionTask(task, into, into ? db().task(into) : null);
}

function recordDecision(plan: SemanticPlan, actor: Actor, meta: { provider: string; model: string | null; cached: boolean; elapsedMs: number }): void {
  const budget = currentRequestBudget();
  db().ledger({
    taskId: plan.answerTaskId ?? plan.targetTaskId ?? plan.ownerTaskId,
    runId: null,
    action: "semantic.decide",
    initiator: "engine",
    device: actor.device,
    detail: {
      action: plan.action,
      relation: plan.understanding.relation,
      ...(plan.understanding.talkNeeds ? {talkNeeds:plan.understanding.talkNeeds} : {}),
      ...(plan.uploadReply ? {uploadReply:plan.uploadReply} : {}),
      ...(plan.projectReply ? {projectReply:plan.projectReply,projectLookup:!!plan.projectLookup} : {}),
      ...(plan.storageUnconfirmed ? {storageUnconfirmed:true} : {}),
      ...(plan.sourceRead ? {sourceRead:{owner:plan.ownerTaskId,sourceRow:plan.sourceRead.sourceRow,revision:plan.sourceRead.revision,
        ...(plan.sourceRead.reviewAt!=null ? {reviewAt:plan.sourceRead.reviewAt} : {}),
        ...(plan.sourceRechecked ? {rechecked:true} : {})}} : {}),
      ...(plan.understanding.correctionScope ? {correctionScope:plan.understanding.correctionScope} : {}),
      language: plan.language,
      capabilityIds: plan.capabilityIds,
      ...(plan.understanding.personalQuery ? { personalQuery: {
        operation: plan.understanding.personalQuery.operation, scope: plan.understanding.personalQuery.scope,
        combine: plan.understanding.personalQuery.combine, includedGroups: plan.understanding.personalQuery.include.length,
        excludedGroups: plan.understanding.personalQuery.exclude.length, ordinal: plan.understanding.personalQuery.ordinal,
      } } : {}),
      route: plan.execution.route,
      effort: plan.execution.effort,
      shape: plan.execution.shape,
      chat: plan.execution.chat,
      research: plan.execution.research,
      web: plan.execution.web,
      knowledgeOnly: plan.execution.knowledgeOnly,
      freshness: plan.understanding.freshness,
      conditions: plan.understanding.conditions.slice(0, 4),
      answerEvidence: plan.answerEvidence ?? [],
      answerGaps: plan.answerGaps ?? [],
      provider: meta.provider,
      model: meta.model,
      cached: meta.cached,
      elapsedMs: meta.elapsedMs,
      // Counters, durations and fixed enum names only; no message, prompt or provider output.
      ...(budget ? { budget: budget.metrics() } : {}),
    },
  });
}

function recordFailure(taskId: string, reason: string, detail: string, actor: Actor): void {
  const budget = currentRequestBudget();
  db().ledger({
    taskId,
    runId: null,
    action: "semantic.fail",
    initiator: "engine",
    device: actor.device,
    detail: {
      reason,
      detail: detail.slice(0, 400),
      ...(budget ? { budget: budget.metrics() } : {}),
    },
  });
}

/**
 * Deterministic checks shared by the channel entry and the HTTP preflight.
 *
 * Both paths must agree before a model is asked anything: a bad attachment, a missing/cancelled
 * task or a conversation outside this channel's authority is a refusal, not a semantic question.
 */
export function preflightIncoming(opts: IntakeOptions, actor: Actor): void {
  if (opts.taskId) {
    const target = db().task(opts.taskId);
    if (!target) throw new Error(`no task ${opts.taskId}`);
    if (target.meta.mergedInto) throw new Error(`#${opts.taskId} has been merged into #${target.meta.mergedInto}`);
    // A message may still be answered from a cancelled conversation, but an explicit snapshot choice
    // is an operation on that task, not a read. It must fail before any decision or side effect.
    if (typeof opts.snapshot === "boolean" && target.status === "cancelled") {
      throw new Error(`#${target.id} was cancelled; its snapshot choice cannot be changed`);
    }
    if (actor.scope === "notify") throw new Error("a notify device may not write into a conversation");
    // A finished or cancelled task still belongs to this channel and may receive the message; the
    // decision runs under its own envelope, so this check is about identity, never about status.
    if (externalChannelActor(actor) && target.meta.actorDevice !== actor.device) {
      throw new Error("that conversation belongs to a different channel and cannot receive this message");
    }
  }
  // Attachments are checked before the context binding: an over-cap upload is the reason the
  // message is refused, and the person should hear that deterministic reason.
  if (opts.attachments?.length) {
    const files = resolveForMessage(opts.attachments, actor);
    const target = opts.taskId ?? (!opts.fresh && opts.context ? opts.context : null);
    const root = target ? conversationOf(target)?.rootId : null;
    if (root) {
      const holding = new Set(db().attachmentsForRoot(root, 1000).map((file) => file.id));
      for (const file of files) holding.add(file.id);
      if (holding.size > ATTACHMENTS.maxFilesPerTask) {
        throw new AttachmentError(409, `a conversation can hold at most ${ATTACHMENTS.maxFilesPerTask} files`);
      }
    }
  }
  if (!opts.fresh && opts.context) {
    const context = opts.conversationId ? db().task(opts.context) : conversationOf(opts.context);
    // A stale pointer is not a neighbour's conversation: the message may start a new one. An
    // existing context is the channel's own binding, so it may receive the message even after the
    // conversation finished or was cancelled. That is a reply/evidence target, not permission to
    // reopen it, and the decision gets its own envelope when the task cannot host it.
    if (context) {
      if (context.meta.mergedInto) throw new Error("that conversation cannot take messages");
      if (!opts.taskId && typeof opts.snapshot === "boolean" && context.status === "cancelled") {
        throw new Error(`#${context.id} was cancelled; its snapshot choice cannot be changed`);
      }
      if (actor.scope === "notify") throw new Error("a notify device may not write into a conversation");
      // An external chat may only continue a conversation this channel itself owns. A pointer from
      // another channel is not a trusted binding, even if it was passed as `context`.
      if (externalChannelActor(actor) && context.meta.actorDevice !== actor.device) {
        throw new Error("that conversation is not bound to this channel");
      }
    }
  }
}

/** A question about the record, not a request to go and do something. */
function asksRecordQuestion(understanding: SemanticUnderstanding): boolean {
  const kinds = new Set(understanding.intents.map((intent) => intent.kind));
  return (kinds.has("question") || kinds.has("recall"))
    && !kinds.has("request")
    && !kinds.has("command")
    && !kinds.has("correction")
    && !kinds.has("confirmation")
    && !kinds.has("cancellation")
    && !understanding.needsClarification
    && understanding.freshness !== "live";
}

/**
 * A capability that only reads the personal record (`library:read`, no side effect).
 * Those capabilities need a displayed personal result; a chat answer is not one.
 */
function personalRecordCapability(id: string): boolean {
  const capability = intentCapability(id);
  return !!capability && !capability.sideEffects &&
    capability.permissions.length === 1 && capability.permissions[0] === "library:read";
}

/** The newest host answer in a chat conversation, which is what the person is looking at. */
function latestHostAnswer(taskId: string | null | undefined): { text: string } | null {
  if (!taskId) return null;
  try {
    const rows = db().threadFor([taskId], 24).filter((row) =>
      row.author === "host" && row.delivery !== "suppressed" && (row.kind === "report" || row.kind === "say"));
    // A short refusal or status row above the list does not erase the list from the screen. Prefer
    // the newest answer that actually carries displayed positions, then fall back to the newest.
    const row = rows.slice().reverse().find((entry) => displayedList(entry.text)) ?? rows.at(-1);
    return row ? { text: row.text } : null;
  } catch {
    return null;
  }
}

/** A snapshot is on screen only when the delivered answer actually shows one of its items. */
function snapshotShownIn(text: string, snapshotId: string | null | undefined): boolean {
  if (!snapshotId || !text) return false;
  const snapshot = readSnapshot(snapshotId);
  if (!snapshot) return false;
  return snapshot.items.slice(0, 12).some((item) => {
    const title = item.title.trim();
    return title.length >= 4 && text.includes(title);
  });
}

/** Whether the newest answer is a personal snapshot rather than an ordinary chat reply. */
function personalAnswerVisible(previous: { ids: (string | null)[] } | null, text: string): boolean {
  if (!previous?.ids.length) return false;
  return previous.ids.some((id) => snapshotShownIn(text, id));
}

/**
 * A question that names several independently recorded values.
 *
 * One Library filter cannot answer "the remembered donor count, the audit's sensitivity and the
 * approval number". The validated evidenceNeeds are separate subjects, so the record answer reads
 * each one and merges the evidence; a zero in one surface never stands for the whole record. A
 * previous-view position or an attached file keeps its existing path.
 */
function crossSourceQuestion(plan: SemanticPlan, opts: IntakeOptions): boolean {
  const query = plan.understanding.personalQuery;
  if (!query || query.correction || query.activity !== 'any' || query.kind !== 'any' ||
      query.dateWindow || query.discovery || query.exclude.length || query.fields?.length ||
      !['history','profile','opinion','search'].includes(query.operation)) return false;
  // The explicit contract is evidenceNeeds. A provider that omitted that optional field but named
  // two or more subjects as entities, with no filter to apply, is the same multi-source question.
  const multiEntity = query.scope === "all" && query.include.length >= 2 && query.combine === "any" &&
    plan.understanding.entities.length >= 2 && query.activity === "any" && query.kind === "any" &&
    !query.exclude.length && !query.fields?.length && !query.format && !query.discovery;
  if (!query.recordSource && (query.evidenceNeeds?.length ?? 0) < 2 && !multiEntity) return false;
  if (query.scope === "previous" || query.ordinal !== null || query.hostAction) return false;
  if (opts.attachments?.length || opts.quote || opts.route || opts.effort || opts.browser) return false;
  if (plan.execution.web || plan.execution.research) return false;
  return plan.action === "task" || plan.action === "chat" ||
    (plan.action === "followup" && plan.targetTaskId === plan.answerTaskId);
}

function rememberedCountQuestion(plan: SemanticPlan, understanding: SemanticUnderstanding): boolean {
  const query = plan.understanding.personalQuery;
  const count = query?.operation === "count" || plan.capabilityIds.includes("knowledge.library.count");
  if (!count || plan.action === "clarify" || understanding.needsClarification) return false;
  if (query && (query.scope === "previous" || query.ordinal !== null || query.hostAction)) return false;
  return asksRecordQuestion(understanding);
}

/**
 * The validated semantic memory decides whether a turn can carry a write. An answer, capability or
 * clarification reply has no conversation to write into, so a memory-only turn becomes the chat or
 * follow-up that can. A decision that omitted `memory` is not a memory turn: only the model owns
 * that judgment, and a provider failure never substitutes a keyword rule for it.
 */
function semanticMemoryPlan(plan: SemanticPlan, owner: Owner, actor: Actor): SemanticPlan {
  if (externalChannelActor(actor) || actor.scope === "notify" || !plan.understanding.memory) return plan;
  const targetId = plan.targetTaskId ?? plan.answerTaskId;
  const named = targetId ? db().task(targetId) : owner.target;
  const conversation = named && named.status !== "cancelled" && !named.meta.mergedInto ? named : null;
  // An explicit memory write is committed by the Host. A generic operate route
  // without any other requested capability cannot serve as its write receipt.
  const memoryOperation = plan.understanding.memoryOnly === true && plan.action === 'task' &&
    plan.execution.shape === 'single' && !plan.capabilityIds.length && !plan.execution.web && !plan.execution.research &&
    !plan.understanding.conditions.length && !plan.reading && plan.understanding.freshness !== 'live';
  const replaceable = memoryOperation || plan.action === "answer" || plan.action === "capability" || plan.action === "clarify";
  if (!replaceable) return plan;
  if (conversation) {
    return {
      ...plan, action: "followup", targetTaskId: conversation.id, answerTaskId: conversation.id,
      capabilityIds: [],
    };
  }
  return {
    ...plan, action: "chat", targetTaskId: null, capabilityIds: [],
    execution: { ...plan.execution, chat: true, research: false, web: false, knowledgeOnly: true },
  };
}

/** The one decision path both the channel entry and the HTTP preflight use. */
async function decideIncoming(
  text: string,
  opts: EntryOptions,
  actor: Actor,
  mode: "execute" | "plan" = "execute",
): Promise<{ plan: SemanticPlan; owner: Owner; meta: { provider: string; model: string | null; cached: boolean; elapsedMs: number } }> {
  try {
    checkEditRetry(text,opts,actor);
    return await measureIntake(messageDigest(text,opts), () => withRequestBudget(decisionBudget(opts), async () => {
      const decide = async (envelope: boolean) => {
        const captured: Pick<SemanticPlan, 'contextBinding'> = {};
        const result = await decideIncomingUnderBudget(text, opts, actor, envelope, mode, captured);
        if (captured.contextBinding) result.plan.contextBinding = captured.contextBinding;
        return result;
      };
      try {
        return await decide(false);
      } catch (error) {
        if (error instanceof SemanticIntakeError && terminalDecisionRefusal(opts, actor, error.reason, error.detail)) {
          // The first attempt proved the conversation's own permission is closed. The envelope is
          // what a single message may use; the conversation remains evidence and the reply target.
          return await decide(true);
        }
        throw error;
      }
    }));
  } catch (error) {
    // The decision made no task and no message row; it still happened, and its timeout or refusal
    // must be attributable to the request the person sent. Buffered run observations travel with
    // the error, so a timeout keeps the real model call it already made.
    const reason = error instanceof SemanticIntakeError ? error.reason : "provider-failed";
    traceIntakeRefusal(error, text, opts, decisionFailureStatus(reason));
    throw error;
  }
}

/** The read-only decision under one shared deadline; writes start only after this returns a plan. */
async function decideIncomingUnderBudget(
  text: string,
  opts: EntryOptions,
  actor: Actor,
  envelope: boolean,
  mode: "execute" | "plan",
  captured: Pick<SemanticPlan, 'contextBinding'>,
): Promise<{ plan: SemanticPlan; owner: Owner; meta: { provider: string; model: string | null; cached: boolean; elapsedMs: number } }> {
  const budget = currentRequestBudget();
  if (budget?.abortReason() === "cancelled") {
    throw new SemanticIntakeError("cancelled", "the message was cancelled before the decision started", false, decisionLanguage(text));
  }
  if (budget?.expired()) {
    // A message with no time left must not create even a hidden decision envelope. Its failure is
    // still recorded against the conversation it belongs to, with the same safe budget metrics.
    const failureTask = opts.taskId ?? (!opts.fresh && opts.context ? (opts.conversationId ? opts.context : conversationOf(opts.context)?.id ?? null) : null);
    if (failureTask) recordFailure(failureTask, "budget", "the message time budget is exhausted", actor);
    throw new SemanticIntakeError("budget", "the message time budget is exhausted", true, decisionLanguage(text));
  }
  const owner = ownerFor(text, opts, actor, envelope);
  const projection = captureConversationProjection(opts, actor);
  const pending = projection.window ? currentRemoval(opts, actor) : null;
  let decision;
  let previous;
  let prepared: Snapshot|null=null;
  let parallelPrep: ParallelTurnPrep|null=null;
  // No cross-conversation lookup before understanding. Local conversation input remains available.
  const recallDenied = owner.task.meta.conversationOnly === '1' || owner.task.meta.workspaceOnly === '1';
  const allowRecall = !recallDenied && !externalChannelActor(actor) && actor.scope === 'full' &&
    owner.task.meta.workspaceOnly !== '1' && owner.task.meta.conversationOnly !== '1';
  try {
    previous = recallDenied ? null : personalContext(opts, actor);
    const start=Date.now();
    const target=owner.target;
    const base=target && target.role==='chat' && !target.parentId && target.id===opts.context && !opts.fresh &&
        actor.scope==='full' && !externalChannelActor(actor) && !activeConversation(target) && !budget?.abortReason()
      ? captureContext(target,messageDigest(text,opts),null,modelVersion()) : null;
    if (base) captured.contextBinding = { identity: base.identity, version: base.version };
    // Stage 2: Launch Host understanding (Branch A) concurrently with local
    // deterministic context/memory/knowledge/history preparation (Branch B).
    const initial = base && prepareEvidence(base, false);
    const direct=understandIncoming(text, opts, actor, owner.task, owner.target, previous?.hint, projection.candidates,
      {initial:recallDenied ? null : initial, recallDenied});
    const begun=Date.now();
    try {
      parallelPrep = prepareTurnParallelContext({
        text,
        target: base ? target : null,
        initial, signal:opts.signal,
        requestDigest: base?.identity.request ?? messageDigest(text, opts),
        modelVersion: base?.identity.modelVersion ?? modelVersion(),
        actorScope: actor.scope,
        actorDevice: actor.device,
        conversationId: opts.conversationId ?? null,
        project: owner.task.meta.project ?? null,
        allowRecall:false,
        fresh: opts.fresh,
      });
      if (base && parallelPrep.snapshot && parallelPrep.snapshot.version === base.version) {
        prepared = parallelPrep.snapshot;
      }
    } catch { /* optional parallel prep never blocks Host understanding */ }
    const ended=Date.now();
    decision=await direct;
    const valid=!!parallelPrep?.versionValid && decision.ok && !budget?.abortReason() &&
      (base ? !!prepared && contextCurrent(prepared) : currentMemoryHits(parallelPrep.memoryHits));
    if (base || parallelPrep) {
      db().ledger({taskId:owner.task.id,runId:null,action:'talk.context.prepare',initiator:'engine',device:actor.device,
        detail:{request:messageDigest(text,opts),start,begun,ended,joined:Date.now(),version:prepared?.version ?? null,valid,
          cacheHit:parallelPrep?.cacheHit ?? false,
          memoryHits:parallelPrep?.memoryHits.length ?? 0,
          knowledgeHits:parallelPrep?.knowledgeHits.length ?? 0,
          relatedConversations:parallelPrep?.relatedConversations.length ?? 0}});
    }
    if (!valid) { prepared=null; parallelPrep=null; }
    // Retry only the pre-write read for a fresh, unbound delivery. An ambiguous
    // transport failure after commit is handled by delivery replay, never here.
    if (!decision.ok && decision.reason === 'timeout' && decision.retryable && mode === 'plan' &&
        budget && !budget.abortReason() && budget.remainingMs() >= MIN_RECOVERY_MS &&
        budget.metrics().attempts < budget.maxAttempts && opts.fresh && opts.clientMsgId &&
        !opts.context && !opts.taskId && !opts.attachments?.length && !opts.quote &&
        owner.draft && !owner.target && !previous && !projection.candidates.length) {
      const live = db().task(owner.draft.id);
      const fresh = !opts.conversationId || db().db.query(`SELECT 1 FROM conversations c WHERE c.id=?
        AND c.kind='standalone' AND c.execution_id IS NULL AND c.task_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM thread WHERE conversation_id=c.id)`).get(opts.conversationId);
      if (fresh && live?.status === owner.draft.status && live.meta.kind === 'semantic-intake' &&
          !db().runs(live.id).some(run => run.status === 'running')) {
        budget.noteRetry();
        decision = await understandIncoming(text,opts,actor,live,null);
      }
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    retireDecisionTask(owner.draft, null, owner.target);
    recordFailure(owner.target?.id ?? owner.task.id, "provider-failed", detail, actor);
    throw new SemanticIntakeError("provider-failed", detail, true, decisionLanguage(text));
  }
  if (!decision.ok) {
    retireDecisionTask(owner.draft, null, owner.target);
    // A closed conversation's refusal is expected on the first pass; the retry under an envelope
    // is the real decision, so do not record the probe as a failed message.
    if (envelope || !terminalDecisionRefusal(opts, actor, decision.reason, decision.detail)) {
      recordFailure(owner.target?.id ?? owner.task.id, decision.reason, decision.detail, actor);
    }
    throw new SemanticIntakeError(decision.reason, decision.detail, decision.retryable, decisionLanguage(text));
  }

  const correctionBase=owner.target && decision.value.memory?.correction && (prepared?.identity.revision ?? effectiveConversation(owner.target)?.revision);
  let plan: SemanticPlan;
  let mixedReadOnly = false;
  try {
    // A message is already retained in its conversation. A model's proposed
    // fact alone cannot promote that message to a cross-session note.
    const opened=owner.target ? decision.value : await openingRule(decision.value,text,opts,actor,owner.task);
    const input=await numericOutput(opened,text,opts,actor,owner.task,owner.target);
    const scoped = input.correctionScope;
    const sessionOnly = scoped === 'turn' || scoped === 'conversation' || scoped === 'unclear' ||
      input.needsClarification || input.relation === 'ambiguous' || owner.target?.meta.conversationOnly === '1' ||
      externalChannelActor(actor) || actor.scope==='notify';
    let memory=input.memory;
    const hadExplicitStorageRequest = !!input.memory && input.memory.scope==='long' && !!input.memory.storageRequest && text.includes(input.memory.storageRequest);
    const malformed = !sessionOnly && input.memoryOnly && memory?.scope==='long' && !memory.storageRequest && memory.text.trim()===text.trim();
    const projectNote=!sessionOnly && owner.task.meta.projectBound==='1' && memory?.scope==='long' &&
      memory.visibility==='project' && !!memory.storageRequest;
    if ((malformed || projectNote) && memory) memory=await separateStorageSpans(text,opts,actor,owner.task,memory);
    const rejectedSpanSplit = (malformed || projectNote) && !memory;
    const hasExplicitStorageRequest = !!memory && memory.scope==='long' && !!memory.storageRequest && text.includes(memory.storageRequest);
    const consent = sessionOnly || !hasExplicitStorageRequest
      ? 'session_only' : await memoryPermission(text,opts,actor,owner.task,memory!);
    const rejectedSave = consent==='session_only' && !sessionOnly && hasExplicitStorageRequest && input.memoryOnly &&
      !input.intents.some(i=>i.kind==='question') && !input.personalQuery && !input.conversationRequest && !input.output && !input.capabilityIds.length;
    const permission = consent==='unconfirmed_save_only' || rejectedSave ? 'unconfirmed' : consent;
    const granted = permission==='save_only' || permission==='save_and_reply';
    const explicitLocalOnlyCorrection = /(?:仅|只)(?:限|在|用于)?(?:这|本)(?:次|轮|段|个)?(?:对话|讨论|回答|回复)|先按.{0,12}算|暂时|临时|不要(?:改|更新|覆盖|写入)(?:长期)?记忆|\bonly\s+(?:for\s+)?this\s+(?:turn|reply|conversation)\b|\bdon['’]?t\s+(?:update|change|save)\s+(?:long[- ]?term\s+)?memory\b/iu.test(text);
    const convHasPersonNote = !!owner.target && eligibleCorrectionPersonNotes(owner.target,text,actor,8,owner.task).inConversationIds.size > 0;
    const allowConvNoteCorrection = scoped==='conversation' && convHasPersonNote && !explicitLocalOnlyCorrection;
    const naturalCorrectionEligible = scoped!=='turn' && (scoped!=='conversation' || allowConvNoteCorrection) &&
      !explicitLocalOnlyCorrection && owner.target?.meta.conversationOnly!=='1' && !externalChannelActor(actor) && actor.scope==='full' &&
      !hadExplicitStorageRequest && !hasExplicitStorageRequest && !rejectedSpanSplit &&
      !opts.attachments?.length && !input.personalQuery && !input.conversationRequest &&
      (!!memory?.correction || input.relation==='correction' || input.intents.some(i=>i.kind==='correction'));
    const correctionPrecheck = naturalCorrectionEligible && !granted
      ? eligibleCorrectionPersonNotes(owner.target,text,actor,8,owner.task) : null;
    const shouldResolveNaturalCorrection = !!correctionPrecheck && correctionPrecheck.candidates.length>0 &&
      (!!memory?.correction || correctionPrecheck.hasRelevanceSignal);
    const correctionOutcome = granted && memory?.correction
      ? await resolveMemoryCorrectionOutcome(text,opts,actor,owner.task,owner.target,memory!,false)
      : shouldResolveNaturalCorrection
        ? await resolveMemoryCorrectionOutcome(text,opts,actor,owner.task,owner.target,memory ?? null,true)
        : {kind:'none' as const};
    if (owner.task.meta.projectBound==='1' && opts.conversationId &&
        talkProjectMeta(opts.conversationId,actor).project!==owner.task.meta.project)throw Error('project changed during intake');
    const foreign = allowRecall && correctionOutcome.kind==='none' && (naturalCorrectionEligible || granted && memory?.correction) &&
      !externalChannelActor(actor) && !correctionPrecheck?.candidates.length && !convHasPersonNote
      ? readOnlyCorrectionSources(owner.target,owner.task,text,actor) : [];
    // Keep an independently requested action routable without granting a write
    // to the recalled note. The correction can inform this turn only.
    // A request to change storage is itself a request. Dispatch additional work
    // only when it has an independent purpose, or the storage decision requires it.
    const extraWork = !!(input.personalQuery || input.conversationRequest || input.output || input.research ||
      input.capabilityIds.length || input.intents.some(i=>i.kind==='question') || input.execution.web || input.execution.research ||
      !input.execution.chat || input.execution.shape!=='single' || opts.attachments?.length || opts.quote || opts.browser || opts.route);
    mixedReadOnly = foreign.length>0 && !owner.target && !granted && !input.memoryOnly && input.intents.some(i=>i.kind==='request') &&
      (extraWork || !input.needsClarification && scoped!=='unclear');
    if ((foreign.length && !mixedReadOnly) || correctionOutcome.kind==='ambiguous' && correctionOutcome.candidates.length>=2) {
      const lang = input.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
      const choices = correctionOutcome.kind==='ambiguous' ? correctionOutcome.candidates : foreign;
      const lines = choices.slice(0,4).map((c,i)=>
        lang==='zh' ? `${i+1}. ${c.topic.includes('《') ? c.topic : `《${c.topic}》`}` : `${i+1}. "${c.topic}"`,
      ).join('\n');
      const refs=foreign.flatMap(n=>n.row ? [lang==='zh'?`消息 #${n.row}`:`message #${n.row}`] : []);
      const sources=refs.length ? (lang==='zh'?`\n\n依据：${refs.join('、')}`:`\n\nSources: ${refs.join(', ')}`) : '';
      const clarification = foreign.length ? (lang==='zh'
        ? `其他对话的记忆在这里只能查看。请回到原对话更正。\n${lines}${sources}`
        : `Memories from other conversations are read-only here. Open the original conversation to edit.\n${lines}${sources}`) : lang==='zh'
        ? `你在更正哪一项实验或主题的长期记忆？请回复主题名或编号：\n${lines}`
        : `Which long-term memory topic do you want to update? Reply with the topic name or number:\n${lines}`;
      const basePlan = planFromUnderstanding({...input,memory:null,memoryOnly:false},opts,actor);
      const clarifyPlan: SemanticPlan = {
        ...basePlan,
        ownerTaskId: owner.task.id,
        text,
        action: foreign.length===1 ? 'answer' : 'clarify',
        ...(foreign.length===1 ? {answerReply:clarification,answerNotes:foreign.map(({id,version})=>({id,version}))} : {}),
        clarification,
        targetTaskId: null,
        capabilityIds: [],
        research: null,
        understanding: {
          ...input,
          memory: null,
          memoryOnly: false,
          needsClarification: true,
          clarification,
          capabilityIds: [],
          personalQuery: null,
          conversationRequest: null,
        },
      };
      retireDecisionTask(owner.draft, clarifyPlan.answerTaskId, owner.target);
      recordDecision(clarifyPlan, actor, decision.meta);
      return { plan: clarifyPlan, owner, meta: decision.meta };
    }
    let memoryCorrection = correctionOutcome.kind==='matched' ? correctionOutcome.target : undefined;
    let naturalCorrectionGranted = false;
    if (!granted && correctionOutcome.kind==='matched') {
      const synthesized = {
        text: correctionOutcome.target.updatedText,
        scope: 'long' as const,
        area: correctionOutcome.area,
        visibility: correctionOutcome.visibility,
        correction: true,
        topic: correctionOutcome.target.topic,
      };
      if (approveCorrectionNote(text, actor, synthesized)) {
        memory = synthesized;
        naturalCorrectionGranted = true;
      } else {
        memoryCorrection = undefined;
      }
    }
    const resolvedGrant = (granted && (!memory?.correction || !!memoryCorrection)) || (naturalCorrectionGranted && !!memoryCorrection);
    const pureNaturalCorrection = naturalCorrectionGranted &&
      input.intents.length > 0 &&
      input.intents.every(i => i.kind === 'correction' || i.kind === 'share') &&
      !input.capabilityIds.length;
    const understanding = resolvedGrant
      ? {
          ...input,
          memory,
          memoryOnly: (permission==='save_only' && (input.memoryOnly || !extraWork)) || pureNaturalCorrection,
          ...(naturalCorrectionGranted ? { correctionScope: undefined, needsClarification: false, clarification: null } : {}),
        }
      : {...input,memory:null,memoryOnly:false,...(mixedReadOnly ? {
          relation:'new' as const, intents:input.intents.filter(i=>i.kind!=='correction'), correctionScope:undefined,
        } : {})};
    // A scoped note method and a Library search are different operations.
    // A conflicting plugin request without recall stays on the chat route
    // with no added history grant. A tool name alone has no routing effect.
    const scopedNoteRead=owner.task.meta.projectBound==='1' && !owner.target && !opts.route && !opts.effort &&
      !opts.browser && !opts.attachments?.length && !opts.quote && !input.personalQuery && !input.memory &&
      !input.correctionScope && !input.conversationRequest && input.talkNeeds?.memory && input.execution.chat &&
      input.execution.knowledgeOnly && !input.execution.web && !input.execution.research && input.execution.route==='explore' &&
      input.execution.shape==='single' && input.capabilityIds.length===1 && input.capabilityIds[0]==='knowledge.library.search' &&
      (!!input.talkNeeds.noteMethod || (input.talkNeeds.plugin && !input.talkNeeds.recallEarlierConversation));
    if(scopedNoteRead) understanding.capabilityIds=[];
    plan = { ...planFromUnderstanding(understanding, opts, actor), ownerTaskId: owner.task.id, text,
      ...(memoryCorrection ? { memoryCorrection } : {}),
      ...(understanding.candidateReply ? { candidateBinding: openingDigest(text, actor.device, actor.scope) } : {}), previousPersonalViews: previous?.ids,
      ...(permission === 'unconfirmed' || (malformed && !memory) || (projectNote && !input.memory?.correction && !understanding.memory) || (granted && memory?.correction && !memoryCorrection) ? {storageUnconfirmed:true} : {}) };
    // An unconfirmed correction must not become a worker instruction. Leave
    // the row explicitly unapplied so later turns cannot treat it as a fact.
    if(permission==='unconfirmed' && input.memoryOnly && memory?.correction && scoped==='long' &&
        owner.target?.role==='chat' && owner.target.id===opts.context && !owner.target.parentId && !activeConversation(owner.target) &&
        input.relation==='correction' && input.intents.length && input.intents.every(i=>i.kind==='correction' || i.kind==='request') &&
        input.references.every(r=>!r.targetId || r.targetId===opts.context) && !input.output && !input.capabilityIds.length &&
        !input.personalQuery && !input.conversationRequest && !opts.attachments?.length && !opts.quote && !opts.route && !opts.browser &&
        !plan.execution.web && !plan.execution.research && !plan.research && !plan.reading){
      const clarification=plan.language==='zh'?'未更改长期记忆。请确认要更新哪条记忆，以及要把哪个值改成什么。'
        :'Long-term memory is unchanged. Please confirm the record, field and replacement value.';
      plan={...plan,action:'clarify',targetTaskId:null,answerTaskId:owner.target.id,clarification,
        understanding:{...plan.understanding,needsClarification:true,clarification}};
      retireDecisionTask(owner.draft,plan.answerTaskId,owner.target);
      recordDecision(plan,actor,decision.meta);
      return {plan,owner,meta:decision.meta};
    }
    // Both readings can agree that no work was requested beyond the save,
    // even when the classifier cannot authorize it. Otherwise require full
    // coverage of the message to avoid dropping a separate request.
    if (permission==='unconfirmed' && !owner.target && owner.draft && input.memoryOnly && memory?.storageRequest &&
        !memory.correction && !input.output && !input.capabilityIds.length && !input.personalQuery && !input.conversationRequest &&
        !input.execution?.web && !input.execution?.research && !opts.attachments?.length && !opts.quote && !opts.route && !opts.browser &&
        input.intents.every(i=>i.kind==='request' || i.kind==='share' || i.kind==='command')) {
      const spans=[memory.text.trim(),memory.storageRequest.trim()];
      const whole=spans.every(Boolean) && [spans,spans.slice().reverse()].some(([a,b])=>{
        const message=text.trim();
        return message.startsWith(a!) && message.endsWith(b!) && message.length>=a!.length+b!.length &&
          /^[\s，,。:：]*$/u.test(message.slice(a!.length,-b!.length));
      });
      if(whole || consent==='unconfirmed_save_only' || rejectedSave){
        const clarification=plan.language==='zh'?'未写入长期记忆。请核对要保存的内容和范围。':'Not saved to memory. Please check the requested text and scope.';
        plan={...plan,action:'clarify',clarification,targetTaskId:null,understanding:{...plan.understanding,needsClarification:true,clarification}};
      }
    }
  } catch (error) {
    // A reading can be withdrawn while the provider is resolving a reference.
    if(correctionBase && owner.target && error instanceof SemanticIntakeError && !externalChannelActor(actor))
      deferTalkEdit(text,opts,actor,owner.target,error.reason,correctionBase);
    retireDecisionTask(owner.draft, null, owner.target);
    throw error;
  }
  // Stage 2 Branch A + B reconciliation:
  // 1) If the current Talk is parked on an open text question card (e.g. missing
  //    table/data) and the person supplies data in the main composer box without
  //    requesting a durable memory write, bind it as a followup answer to that card
  //    instead of misclassifying it as an ambiguous correction.
  const openQuestionCard = owner.target?.status === 'waiting_input' && owner.target.role === 'chat' && !owner.target.parentId &&
    owner.target.id === opts.context && !opts.fresh && !opts.attachments?.length && !externalChannelActor(actor)
    ? db().cards({ taskId: owner.target.id, open: true }).find(c => c.kind === 'question' && c.allowText)
    : undefined;
  if (openQuestionCard && !plan.understanding.memory && !plan.understanding.memoryOnly &&
      !plan.understanding.intents.some(i => i.kind === 'cancellation') &&
      plan.understanding.relation !== 'topic-switch' && !plan.capabilityIds.length && !plan.reading) {
    const cleanIntents = plan.understanding.intents.filter(i => i.kind !== 'correction');
    const nextExecution = { ...plan.execution, route: 'explore' as const, chat: true, shape: 'single' as const, web: false, research: false };
    plan = {
      ...plan,
      action: 'followup',
      targetTaskId: owner.target!.id,
      answerTaskId: owner.target!.id,
      clarification: null,
      execution: nextExecution,
      understanding: {
        ...plan.understanding,
        relation: 'followup',
        correctionScope: undefined,
        needsClarification: false,
        clarification: null,
        intents: cleanIntents.length ? cleanIntents : [{ kind: 'share', confidence: 0.9 }],
        execution: nextExecution,
      },
    };
  }
  // A target conversation is an address, not consent to change every record in it.
  if(mixedReadOnly) plan.understanding={...plan.understanding,correctionScope:'turn'};
  // Resolve ambiguous corrections before personal memory, capabilities or work dispatch.
  const u = plan.understanding;
  const correction = u.relation === 'correction' || u.memory?.correction || u.intents.some(intent => intent.kind === 'correction');
  // Acknowledging a correction without requesting a change has no write scope.
  // Never infer consent to update a record, memory or work item from that acknowledgement.
  const acknowledgement = plan.action === 'chat' && !plan.targetTaskId && !u.memory && !u.personalQuery &&
    !u.capabilityIds.length && !u.references.length && u.intents.some(intent => intent.kind === 'confirmation') &&
    u.intents.every(intent => intent.kind === 'confirmation' || intent.kind === 'correction');
  const scopeConflict = u.memory && u.correctionScope &&
    ((u.memory.scope === 'long' && !['long','project'].includes(u.correctionScope)) ||
      (u.memory.visibility === 'global' && u.correctionScope === 'project'));
  // A timed-out change must not turn the superseded value into a verified
  // answer on a new Talk. Check before any Library or capability shortcut.
  if(!correction && !u.correctionScope && !u.memory && !opts.attachments?.length && !externalChannelActor(actor) &&
      (u.relation==='followup' || u.personalQuery || u.talkNeeds?.memory || u.talkNeeds?.recallEarlierConversation) &&
      pendingTalkEdit(owner.target??owner.task,actor,text,!!(u.talkNeeds?.recallEarlierConversation || u.talkNeeds?.memory || u.personalQuery))) {
    const clarification=plan.language==='zh'?'有一项更正未完成，尚不能确认最新值。请在原对话重试那条更正。'
      :'A correction is still pending. Retry the original message before relying on a current value.';
    plan={...plan,action:'clarify',clarification,targetTaskId:null,capabilityIds:[],research:null,
      understanding:{...u,needsClarification:true,clarification,capabilityIds:[],personalQuery:null,conversationRequest:null}};
    retireDecisionTask(owner.draft,plan.answerTaskId,owner.target);
    recordDecision(plan,actor,decision.meta);
    return {plan,owner,meta:decision.meta};
  }
  const reviewLocal=plan.action==='clarify' && u.correctionScope==='unclear' && u.needsClarification &&
    u.relation!=='ambiguous' && correction && !u.memory && !decision.value.memory && !u.personalQuery && !u.conversationRequest &&
    !opts.fresh && !opts.quote && !opts.browser && !opts.route && !opts.effort && !opts.attachments?.length && !!opts.conversationId &&
    !plan.capabilityIds.length && !plan.reading && !plan.research && !plan.storageUnconfirmed && !u.talkNeeds?.memory &&
    plan.execution.shape==='single' && plan.execution.chat && !plan.execution.web && !plan.execution.research &&
    !externalChannelActor(actor) && owner.target?.id===opts.context && owner.target?.role==='chat' && !owner.target.parentId &&
    owner.target.status==='done' && owner.target.trust==='read' && plan.answerTaskId===owner.target.id &&
    u.references.every(r=>!r.targetId || r.targetId===opts.context) && !u.intents.some(i=>i.kind==='command');
  const cardCalculation=reviewLocal && !!u.output?.percentRequest;
  // A correction quoting the original and replacement measurements may
  // refer to a specific record already in this Talk. Never infer a write or
  // resolve ambiguous targets from a numeric match alone.
  const citedEdit=reviewLocal && !cardCalculation && u.relation==='correction' && !opts.taskId &&
    !owner.target?.meta.projectBound && u.references.some(r=>r.targetId===opts.context && r.text.trim() && text.includes(r.text)) &&
    (text.match(/\d+(?:\.\d+)?%?/gu)?.length ?? 0)>=2;
  let imageChange;
  try {
    if(opts.attachments?.length) {
      // Some readers describe using the new image as recognition of a past
      // post. Only an authorized reference to this Talk itself can conflict
      // with a pending upload. Never consume an action targeting a post.
      const window=projection.window, request=u.conversationRequest;
      const code=request?.target ?? window?.currentCode;
      const active=window && code && code===window.currentCode && request?.action==='recognize-images'
        ? revalidateConversationTarget(window,code,opts,actor) : null;
      const currentImage=active?.kind==='resolved' && active.target.origin==='conversation' &&
        active.target.kind==='conversation' && active.target.taskId===opts.context && active.target.current;
      const upload=await resolveUploadReply(plan,opts,actor,owner.task,currentImage);
      if(upload) {
        recordDecision(upload,actor,decision.meta);
        return {plan:upload,owner,meta:decision.meta};
      }
      // A completed Talk projects its most recent direct image as the current
      // post. Recognition can only be superseded for that one input, never a
      // forwarded post, explicit media selection, or another conversation.
      const priorImage=active?.kind==='resolved' && active.target.current && active.target.origin==='image-message' &&
        active.target.taskId===opts.context && active.target.mediaOrdinals.length===1 && !request?.all && !request?.ordinals?.length
        ? active.target.rowId : null;
      // The projected conversation and its current image have distinct
      // codes. Verify each against the captured window, never a literal id.
      const localReferences=()=>u.references.every(({targetId})=>{
        if(!targetId || targetId===opts.context)return true;
        if(!window)return false;
        const ref=revalidateConversationTarget(window,targetId,opts,actor);
        return ref.kind==='resolved' && ref.target.kind==='conversation' &&
          ref.target.origin==='conversation' && ref.target.taskId===opts.context;
      });
      const sameTalk=priorImage!==null && owner.target?.status==='done' && owner.target.trust==='read' &&
        owner.target.meta.actorDevice===actor.device && owner.target.meta.actorScope===actor.scope &&
        plan.action==='followup' && plan.targetTaskId===opts.context && !plan.capabilityIds.length &&
        !plan.research && !plan.reading && !plan.storageUnconfirmed && !u.talkNeeds?.memory &&
        !u.intents.some(i=>i.kind==='command') && localReferences();
      const candidate=sameTalk ? {...plan,understanding:{...u,conversationRequest:null}} : plan;
      imageChange=await localImageChange(candidate,opts,actor,owner.task,owner.target,sameTalk ? priorImage : null);
      if(sameTalk && imageChange && window && code) {
        const live=revalidateConversationTarget(window,code,opts,actor);
        if(live.kind!=='resolved' || !live.target.current || live.target.rowId!==priorImage || !localReferences()) imageChange=null;
      }
    }
  } catch(error) {
    retireDecisionTask(owner.draft,null,owner.target);
    if(error instanceof SemanticIntakeError)recordFailure(owner.target?.id ?? owner.task.id,error.reason,error.detail,actor);
    throw error;
  }
  if(imageChange===null) {
    plan={...plan,understanding:{...u,correctionScope:'unclear'}};
  } else if(imageChange) {
    const execution={...plan.execution,route:'explore' as const,shape:'single' as const,chat:true,web:false,research:false};
    plan={...plan,action:'followup',targetTaskId:imageChange.owner,answerTaskId:imageChange.owner,clarification:null,
      imageChange,execution,understanding:{...u,execution,conversationRequest:null,needsClarification:false,clarification:null,correctionScope:imageChange.scope}};
  } else if (!mixedReadOnly && !acknowledgement && !(plan.action==='clarify' && !owner.target) && !u.memory && (cardCalculation || citedEdit || (!u.needsClarification && (u.correctionScope==='turn' || u.correctionScope==='conversation' ||
    (owner.target?.meta.projectBound==='1' && (u.correctionScope==='project' || u.correctionScope==='long')))))) {
    const target=cardCalculation || citedEdit || plan.targetTaskId===owner.target?.id ? owner.target : null;
    const frame=target && (prepared && prepared.identity.task===target.id && contextCurrent(prepared) ? prepared.view : effectiveConversation(target));
    const base=frame?.revision;
    const answers=cardCalculation ? frame?.rows.filter(row=>row.cardId) : undefined;
    let change;
    try { if(!cardCalculation || answers?.length===1)change=await localCorrectionDuration(text,opts,actor,owner.task,target); }
    catch(error) {
      retireDecisionTask(owner.draft,null,owner.target);
      if(error instanceof SemanticIntakeError) {
        recordFailure(owner.target?.id ?? owner.task.id,error.reason,error.detail,actor);
        if(target && base && !externalChannelActor(actor)) deferTalkEdit(text,opts,actor,target,error.reason,base);
      }
      throw error;
    }
    if(citedEdit) {
      const edit=change?.chairChange?.edit;
      const original=edit && frame?.inputs.find(input=>input.row===edit.previous.row)?.text;
      const prior=original && edit ? original.slice(edit.previous.start,edit.previous.end) : '';
      const updated=edit?.replacement ? text.trim().slice(edit.replacement.start,edit.replacement.end) : '';
      const numbers=(s:string)=>s.match(/[+−-]?\d+(?:\.\d+)?%?/gu)??[];
      const [old,...extra]=numbers(prior), replacements=numbers(updated);
      const named=original && u.references.some(r=>r.targetId===target?.id && r.text.trim() && updated.includes(r.text) &&
        original.includes(r.text) && original.indexOf(r.text)===original.lastIndexOf(r.text));
      if(target && frame && !frame.omitted && named && change?.localOnly && change.duration==='conversation' &&
          edit?.operation==='replace' && change.chairChange?.revision===base && old && !extra.length &&
          replacements.length===2 && replacements[0]===old && replacements[1]!==old &&
          numbers(original).filter(n=>n===old).length===1) {
        plan={...plan,action:'followup',targetTaskId:target.id,clarification:null};
      } else change=null;
    }
    if(cardCalculation){
      // A question about the duration of an otherwise resolved change may
      // use the one answered card for this calculation only. Do not persist it.
      const edit=change?.chairChange?.edit;
      if(target && change?.localOnly && edit?.operation==='replace' && edit.previous.row===answers?.[0]?.id && change.chairChange?.revision===base) {
        change={...change,duration:'turn' as const};
        plan={...plan,action:'followup',targetTaskId:target.id,clarification:null};
      } else change=null;
    }
    const local=change?.localOnly && plan.action==='followup' && plan.targetTaskId &&
      db().task(plan.targetTaskId)?.role==='chat' && !opts.route && !opts.attachments?.length && !opts.browser &&
      !plan.reading && !plan.research && !plan.capabilityIds.length && !plan.execution.web && !plan.execution.research &&
      plan.execution.shape==='single';
    // A project/long label without an authorized write is only a proposal.
    // Even with memory=null we need an independently located, local edit.
    const unconfirmedWrite=(u.correctionScope==='project' || u.correctionScope==='long') && (!local || !change?.chairChange);
    const exactReply=local && change?.chairChange && change.exactReply;
    const echoNumber=local && change?.chairChange && change.echoNumber;
    const echoLabel=change?.echoLabel;
    const displayOnly=local && change?.displayOnly;
    plan={...plan,chairChange:unconfirmedWrite?undefined:change?.chairChange,understanding:{...u,correctionScope:unconfirmedWrite?'unclear':displayOnly ? undefined : change?.duration ?? 'unclear',
      ...((cardCalculation || citedEdit) && local ? {needsClarification:false,clarification:null} : {}),
      ...(exactReply && !u.output?.exactReply ? {output:{...u.output,exactReply}} : {}),
      ...(echoNumber && !u.output?.exactReply ? {output:{...u.output,echoNumber,...(echoLabel ? {echoLabel,countOnly:undefined} : {})}} : {})},
      ...(local ? {execution:{...plan.execution,route:'explore',chat:true}} : {})};
  }
  if (plan.understanding.correctionScope === 'unclear' || (!imageChange && correction && (plan.understanding.needsClarification || u.relation === 'ambiguous' ||
      scopeConflict || (!acknowledgement && !plan.understanding.correctionScope && !u.references.some(ref => ref.targetId) && !u.personalQuery && !u.memory)))) {
    const question=u.clarification?.trim();
    // Keep a grounded disambiguation from the original decision. Only quote
    // local alternatives, never the model's new values or invented options.
    const prior=owner.target && owner.target.id===opts.context && !opts.attachments?.length && !scopeConflict &&
      u.needsClarification && question && conversationWritable(owner.target,actor,true).ok && readingWritable(owner.target,actor)
      ? effectiveConversation(owner.target) : null;
    const choices=prior && !prior.omitted ? [...new Set(sourceCells(prior.inputs).map(c=>c.text)
      .filter(label=>label.length>=2 && label.length<=32 && /^[\p{L}\p{N} _-]+$/u.test(label) && question?.includes(label)))] : [];
    const clarification = choices.length===2
      ? (plan.language==='zh' ? `要改的是${choices[0]}还是${choices[1]}？` : `Which should change, ${choices[0]} or ${choices[1]}?`)
      : plan.language === 'zh'
      ? '你想更正哪一项？这次更正只用于当前回答、当前对话，还是要更新指定项目或长期记忆？'
      : 'Which record or earlier answer should change? Should the correction apply to this reply, this conversation, a specific project, or long-term memory?';
    plan = {...plan, action:'clarify', clarification, targetTaskId:null, capabilityIds:[], research:null,
      understanding:{...u, correctionScope:'unclear', needsClarification:true, clarification,
        memory:null, memoryOnly:false, capabilityIds:[], personalQuery:null, conversationRequest:null}};
    retireDecisionTask(owner.draft, plan.answerTaskId, owner.target);
    recordDecision(plan, actor, decision.meta);
    return {plan, owner, meta:decision.meta};
  }
  // A validated conversation request owns the turn. It is resolved before personal answering,
  // capabilities, packs or record ranking, and none of those run when it is handled.
  let conversationHandled = false;
  const ordinal = plan.understanding.personalQuery;
  if (plan.action === 'clarify' && previous && ordinal?.scope === 'previous' && ordinal.operation === 'detail' &&
      ordinal.ordinal !== null && !ordinal.hostAction && !ordinal.correction && !ordinal.include.length && !ordinal.exclude.length &&
      !plan.understanding.memory && !opts.taskId && !opts.context && opts.conversationId) {
    const index = (ordinal.view ?? 1)-1;
    const live = personalContext(opts,actor);
    const count = live?.counts[index];
    if (count != null && ordinal.ordinal > count && live?.ids[index] === previous.ids[index]) {
      plan = {...plan,clarification:outOfRangeReply(plan.understanding.output?.language === 'en' ? 'en' : plan.language,ordinal.ordinal,count)};
    }
  }
  const conversation = resolveConversationTurn({ plan, window: projection.window, opts, actor });
  if (conversation.kind !== "none") {
    conversationHandled = true;
    if (conversation.kind === "plan") {
      plan = conversation.plan;
    } else if (conversation.resolution.action === 'remove-source' ||
        ((pending || !opts.conversationHandler) && (conversation.resolution.action === 'confirm' || conversation.resolution.action === 'decline'))) {
      plan = planRemoval(plan, conversation.window, opts, actor, pending?.token ?? null);
    } else if (mode === "execute" && opts.conversationHandler) {
      try {
        plan = await opts.conversationHandler({
          plan: conversation.plan,
          window: conversation.window,
          resolution: conversation.resolution,
          actor,
          opts,
        });
      } catch (error) {
        retireDecisionTask(owner.draft, null, owner.target);
        const detail = error instanceof Error ? error.message : String(error);
        recordFailure(owner.target?.id ?? owner.task.id, "conversation-handler", detail, actor);
        throw error;
      }
    } else {
      plan = refuseConversationAction(conversation.plan);
    }
    if (owner.draft && !opts.attachments?.length && (plan.action === "capability" || plan.action === "clarify")) {
      retireDecisionTask(owner.draft, plan.answerTaskId, owner.target);
    }
  }
  if(!conversationHandled) {
    try {plan=await resolveHandoffRead(plan,opts,actor,text);}
    catch(error) {
      retireDecisionTask(owner.draft,null,owner.target);
      const failure=error instanceof SemanticIntakeError ? error : new SemanticIntakeError('provider-failed','Unable to resolve this follow-up.',true,plan.language);
      recordFailure(owner.target?.id ?? owner.task.id,failure.reason,failure.message,actor);
      throw failure;
    }
  }
  const source=!conversationHandled && handoffNumbers(plan,opts,actor,text);
  if(source) {
    plan={...plan,action:'answer',targetTaskId:null,sourceRead:source.binding,answerReply:source.answer};
    recordDecision(plan,actor,decision.meta);
    return {plan,owner,meta:decision.meta};
  }
  if (!conversationHandled && !decision.value.memory && (plan.action==='capability'||plan.action==='clarify')) {
    plan=await resolveProjectReply(plan,opts,actor);
  }
  const addressedChat = plan.action==='followup' && plan.targetTaskId===plan.answerTaskId ? plan.targetTaskId : null;
  const crossSource = !conversationHandled && crossSourceQuestion(plan, opts);
  if (crossSource) {
    // Keep the structured evidenceNeeds for `answerFromRecord`, but do not run the personal-query
    // path: it would filter one Library surface and could report its zero as the record's answer.
    plan = {
      ...plan,
      action: "chat",
      targetTaskId: null,
      capabilityIds: [],
      execution: { ...plan.execution, chat: true, research: false, web: false, knowledgeOnly: true },
    };
  }
  if (!conversationHandled) {
    plan = semanticMemoryPlan(plan, owner, actor);
    // A remembered project fact is not a Library count. Answer it from the person's own saved
    // memory before the personal-query path can report an empty collection.
    const detail=plan.understanding.personalQuery;
    const namedStage=!!(opts.fresh && asksRecordQuestion(decision.value) && !plan.understanding.memory &&
      !plan.understanding.output && plan.capabilityIds.every(id=>['knowledge.library.search','knowledge.library.count'].includes(id)) &&
      !crossSource && !plan.answerReply && !plan.reading && !plan.understanding.conversationRequest &&
      (!detail || (['detail','search','history','count'].includes(detail.operation) && detail.scope==='all' && !detail.ordinal && !detail.hostAction &&
        detail.kind==='any' && detail.activity==='any' && !detail.exclude.length && !detail.recordSource && !detail.dateWindow)));
    const countQuestion=rememberedCountQuestion(plan, decision.value);
    if ((countQuestion || namedStage && /多少|几/u.test(text)) && !opts.route && !opts.effort && !opts.browser &&
        !opts.attachments?.length && !opts.quote && !plan.execution.web && !plan.execution.research) {
      const remembered = rememberedCountAnswer(text, plan, opts, actor, !countQuestion);
      if (remembered) {
        plan = {
          ...plan, action: "answer", targetTaskId: null, capabilityIds: [], answerReply: remembered.reply,
          answerNotes:[{id:remembered.noteId,version:remembered.version}],
          answerGaps: [], understanding: { ...plan.understanding, personalQuery: null, capabilityIds: [] },
        };
      }
    }
    // A list written in a normal chat reply has no Library snapshot. Only
    // continue the same visible chat, never revive an expired personal view.
    const query = plan.understanding.personalQuery;
    const prior = plan.answerTaskId ? db().task(plan.answerTaskId) : null;
    const chatAnswer = latestHostAnswer(prior?.id)?.text ?? prior?.result ?? "";
    const chatList = displayedList(chatAnswer);
    const referencesChatList = !!query && query.scope === "previous" && query.operation === "detail" &&
      query.ordinal !== null && !!chatList && query.view === undefined && !query.correction;
    // A personal snapshot is the visible answer when its item is actually in the newest delivered
    // text. An older, still-unexpired snapshot from another question is not the list on screen.
    const personalVisible = personalAnswerVisible(previous, chatAnswer);
    const conversationalChat = !plan.answerReply && !plan.reading && !plan.understanding.memory && !plan.execution.web && !plan.execution.research &&
      !opts.fresh && !opts.route && !opts.effort && !opts.attachments?.length && !opts.quote && !opts.browser &&
      (plan.action !== "clarify" || referencesChatList) && plan.understanding.relation === "followup" &&
      !!prior && prior.id === (opts.taskId ?? opts.context) && prior.role === "chat" &&
      prior.meta.actorDevice === actor.device && !personalVisible &&
      plan.capabilityIds.every(personalRecordCapability);
    // A request for the active value can be mistaken for a transcript lookup
    // after a one-turn override. Only a positively identified read of a live
    // field in this chat may stay local. Explicit history requests keep their route.
    const displayCandidate = conversationalChat && prior && addressedChat===prior.id &&
      !plan.understanding.correctionScope && !query?.hostAction && !query?.correction &&
      plan.execution.chat && plan.execution.shape==='single' && plan.execution.route==='explore' &&
      ((query?.operation==='history' && query.recordSource==='own-messages') || (!query && asksRecordQuestion(plan.understanding))) &&
      effectiveConversation(prior)?.corrections.some(c=>c.scope==='turn' && c.edit?.operation==='replace');
    const activeField = displayCandidate && (await localCorrectionDuration(text,opts,actor,owner.task,prior))?.displayOnly;
    const conversationalDetail = activeField || (conversationalChat &&
      (query
        ? query.scope === "previous" && query.operation === "detail" && !query.hostAction
        : plan.capabilityIds.every(id => id === "knowledge.source")));
    if (conversationalDetail && prior) {
      if (query?.ordinal != null && chatList && query.ordinal > chatList.count) {
        // The list on screen is the only list this position can address. Say the real bound instead
        // of reviving an older snapshot or calling the whole visible answer unavailable.
        plan = {
          ...plan,
          action: "answer",
          targetTaskId: null,
          capabilityIds: [],
          answerReply: outOfRangeReply(plan.language, query.ordinal, chatList.count),
          answerEvidence: [],
          understanding: { ...plan.understanding, personalQuery: null, capabilityIds: [] },
        };
      } else {
        plan = { ...plan, action: "followup", targetTaskId: prior.id, capabilityIds: [],
          understanding: { ...plan.understanding, personalQuery: null, capabilityIds: [] } };
      }
    }
    try {
      if (!conversationalDetail && !crossSource) plan = await personalAnswerPlan(plan, opts, actor);
      if(owner.draft && !owner.target && !owner.task.meta.projectBound)
        plan=(await missingOpeningUpload(plan,opts,actor,owner.task))??plan;
    } catch (error) {
      retireDecisionTask(owner.draft, null, owner.target);
      if(error instanceof SemanticIntakeError)throw error;
      const detail = error instanceof Error ? error.message : String(error);
      recordFailure(owner.target?.id ?? owner.task.id, "provider-failed", detail, actor);
      throw new SemanticIntakeError("provider-failed", detail, true, plan.language);
    }
    // Resolve a contradictory inventory hint *before* retiring the owner. No
    // workspace search can recover an attachment missing from an empty Talk.
    if (owner.draft && (plan.action==='clarify' || plan.action==='capability') &&
        plan.capabilityIds.length===1 && plan.capabilityIds[0]==='workspace.files' && !opts.attachments?.length) {
      const clarification=plan.clarification || (plan.language==='zh'
        ? '这条消息里没有收到附件，请补发文件或直接粘贴相关内容。'
        : 'No attachment arrived with the message. Please upload it or paste the relevant content.');
      const missing:SemanticPlan={...plan,action:'clarify',clarification,capabilityIds:[],
        understanding:{...plan.understanding,capabilityIds:[],needsClarification:true,clarification}};
      if (openingUploadQuestion(missing,opts,actor)) plan=missing;
    }
    if (owner.draft && !opts.attachments?.length && (plan.action === "capability" || plan.action === "clarify") &&
        !openingUploadQuestion(plan,opts,actor)) {
      // Only a scoped missing-upload card needs this envelope for a later reply.
      retireDecisionTask(owner.draft, plan.answerTaskId, owner.target);
    }
    if (plan.action === "capability") {
      const reply = await runCapabilityPlan(plan, owner.target ?? owner.task, actor);
      plan = reply
        ? { ...plan, capabilityReply: reply }
        : {
            ...plan,
            action: "clarify",
            clarification: plan.language === "zh"
              ? "这个能力现在不能执行，请换一种说法或明确目标。"
              : "That capability cannot run here. Please say what you want in another way.",
          };
    }
    if (!plan.reading && !plan.projectReply && (plan.action === "task" || plan.action === "chat")) {
      plan = { ...plan, packs: await selectPacksSemantic(text, owner.task, actor) };
    }
    const targetTask = plan.targetTaskId ? db().task(plan.targetTaskId) : null;
    const answerTarget = plan.answerTaskId ? db().task(plan.answerTaskId) : null;
    // A record summary appends citations and never executes the requested
    // worker tool. Preserve a specific read or an exact output contract on
    // the already authorized chat route. This grants no additional tools.
    const u=plan.understanding;
    const constrainedRead=plan.execution.chat && plan.execution.knowledgeOnly && !u.personalQuery &&
      (!!u.talkNeeds?.noteMethod || !!(u.output?.lines || u.output?.countOnly || u.output?.percentRequest || u.output?.exactReply));
    // A pasted article address is source input. Even when it appeared in a
    // previous turn, quoting that turn back cannot satisfy the reading action.
    const sharedAddress = opts.conversationId && !opts.taskId && !opts.quote && !opts.attachments?.length &&
      !u.personalQuery && /^https?:\/\/\S+$/iu.test(text.trim()) && recognizeCapability(text, plan.language)?.id === 'article-reading';
    const recordAnswerEligible = !sharedAddress && !constrainedRead && !plan.projectReply && !plan.imageChange && !conversationalDetail && !plan.understanding.memory && !plan.reading && (plan.action === "task" || plan.action === "chat"
        || (plan.action === "followup" && plan.targetTaskId === plan.answerTaskId))
      && !targetTask?.meta.articleReading
      && !answerTarget?.meta.articleReading
      && (asksRecordQuestion(decision.value) || (crossSource && !!decision.value.personalQuery?.recordSource));
    if (recordAnswerEligible) {
      // The record path caches rank/answer by this request id. A fresh decision must not read the
      // previous deadline's cached failure; the entry's own trace identity still decides replay.
      const recordOpts = { ...opts, clientMsgId: decisionRequestId(text, opts) };
      const record = await answerFromRecord(text, recordOpts, actor, owner.task, decision.value, parallelPrep);
      if (record.status === "failed") {
        retireDecisionTask(owner.draft, null, owner.target);
        throw new SemanticIntakeError(record.reason, record.detail, record.retryable, plan.language);
      }
      if (record.status === "answered" || record.status === "notice") {
        plan = {
          ...plan,
          action: "answer",
          answerReply: record.reply,
          // Direct answers have no worker ledger. Bind only the evidence the
          // answer used, under the same grant as the retrieval.
          answerNotes: record.status==='answered' ? record.used.flatMap(hit=>{
            if(hit.id.startsWith('note:') && hit.evidence && 'version' in hit.evidence && hit.evidence.version!=null)
              return [{id:hit.ref,version:String(hit.evidence.version)}];
            if(!hit.id.startsWith('concept:')) return [];
            const context=recordOpts.taskId ?? (!recordOpts.fresh ? recordOpts.context ?? null : null);
            return knowledgeEvidence('node',hit.ref,recordAnswerGrant(context,actor,owner.task))
              .filter(e=>e.sourceKind==='note' && e.sourceVersion)
              .map(e=>({id:e.sourceId,version:e.sourceVersion}));
          }) : [],
          answerEvidence: "used" in record ? record.used.map((hit) => hit.id) : record.hits.map((hit) => hit.id),
          answerGaps: [],
        };
      } else {
        plan = { ...plan, answerGaps: record.gaps };
      }
    }
  }
  // Avoid starting a web-only research DAG for an ordinary conversational
  // question when the installed workers cannot search. Keep explicit contracts,
  // freshness requirements and pinned work intact.
  if (plan.action === "task" && plan.execution.research && !plan.research && plan.execution.route === "explore" &&
      plan.execution.shape === "single" && plan.execution.effort !== "deep" && !plan.reading &&
      !opts.route && !opts.effort && !opts.browser && !opts.attachments?.length &&
      !plan.understanding.conditions.length && plan.understanding.freshness !== "live" &&
      !plan.execution.knowledgeOnly && availableHarnesses().length > 0 && !availableHarnesses().some(h => h.manifest.capabilities.web)) {
    plan = { ...plan, action: "chat", execution: { ...plan.execution, research: false, web: false, chat: true, effort: "quick" } };
  }
  if (!conversationHandled && !decision.value.memory && (plan.action==='task' || plan.action==='chat')) {
    plan=await resolveProjectReply(plan,opts,actor);
  }
  // External URLs with download/analysis intent must never short-circuit to a tool-free
  // intake candidate or run in offline knowledge-only mode.
  const hasExternalUrl = /https?:\/\/[^\s<>"'`]+/iu.test(text);
  const externalActionUrl = hasExternalUrl &&
    /下载|获取|拉取|抓取|读取|分析|查看|检查|解析|处理|数据集|细胞类型|表达矩阵|download|fetch|analy[sz]e|inspect|dataset|accession/iu.test(text);
  if (externalActionUrl && opts.web !== false && !articleReadDenied(text) &&
      !opts.route && !opts.effort && actor.scope === 'full' && !externalChannelActor(actor) &&
      !plan.reading && (plan.action === 'chat' || plan.action === 'task')) {
    plan = {
      ...plan,
      candidateReply: undefined,
      execution: { ...plan.execution, web: true, knowledgeOnly: false },
    };
  }
  // Candidate text is generated in the understanding call and replaces a second
  // worker run when this is a self-contained local conversation with no external
  // material, memory, tool, or write dependencies. Output constraints (such as
  // single-sentence or percentage checks) are verified deterministically locally.
  const deterministicOutputOk = !u.output || (!u.output.repeatNumbers && !!plan.candidateReply &&
    constrainedOutput(plan.candidateReply, u.output, false, text) !== null);
  const freshCandidate = plan.candidateReply && plan.candidateBinding === openingDigest(text, actor.device, actor.scope) && plan.action === 'chat' && plan.execution.chat &&
    plan.execution.route === 'explore' && plan.execution.shape === 'single' && !plan.execution.web &&
    !plan.execution.research && !plan.execution.knowledgeOnly && plan.execution.effort === 'quick' &&
    opts.fresh === true && !!opts.conversationId && !opts.context && !opts.taskId && !opts.attachments?.length &&
    !opts.quote && !opts.browser && !opts.route && !opts.effort && actor.scope === 'full' && !externalChannelActor(actor) &&
    owner.draft?.meta.kind === 'semantic-intake' && !owner.target && !owner.task.meta.project &&
    projection.candidates.length === 0 && !u.needsClarification && u.freshness === 'none' &&
    !u.memory && !u.memoryOnly && !u.personalQuery && !u.conversationRequest && !u.capabilityIds.length &&
    !u.references.length && !u.correctionScope && deterministicOutputOk && !!u.talkNeeds && !u.talkNeeds.plugin && !u.talkNeeds.memory &&
    !u.talkNeeds?.needsMaterial && !u.talkNeeds?.refersToFile && !u.talkNeeds?.wantsImage &&
    !u.talkNeeds?.conferenceSchedule && !u.talkNeeds?.recallEarlierConversation && !hasExternalUrl && !recognizeCapability(text, plan.language);
  if (freshCandidate && u.talkNeeds) {
    const normalizedCandidate = u.output
      ? constrainedOutput(plan.candidateReply!, u.output, false, text)
      : plan.candidateReply!;
    const noCitationLeak = !!normalizedCandidate && !/\[\d{1,3}\]|消息\s*#\d+|(?:资料库|library)\s+[A-Za-z0-9_-]+|来源[:：]/iu.test(normalizedCandidate);
    const localSelfContained = noCitationLeak && u.candidateNoClaims &&
      !talkRisks(text, normalizedCandidate!, { request: u.talkNeeds, reply: NO_TALK_REPLY }).length;
    const checked = !normalizedCandidate
      ? { text: '', check: { degraded: null, issues: [{ code: 'output-format' }] }, needsInput: false, rework: 'output-format' }
      : localSelfContained
        ? { text: normalizedCandidate, check: { degraded: null, issues: [] }, needsInput: false, rework: undefined }
        : await talkDelivery(owner.task, text, normalizedCandidate, u.talkNeeds);
    if (!checked.check.degraded && !checked.rework && !checked.needsInput) {
      db().ledger({ taskId: owner.task.id, runId: null, action: 'talk.candidate.review', initiator: 'engine', device: actor.device,
        detail: { outcome: 'accepted', combined:!!localSelfContained, request: messageDigest(text, opts), candidate: messageDigest(checked.text), sourceRunId: decision.meta.runId ?? null,
          understandingProvider: decision.meta.provider } });
      plan = { ...plan, candidateReply: checked.text, action: 'answer', answerReply: checked.text };
    } else {
      db().ledger({ taskId: owner.task.id, runId: null, action: 'talk.candidate.review', initiator: 'engine', device: actor.device,
        detail: { outcome: 'rejected', request: messageDigest(text, opts), candidate: messageDigest(plan.candidateReply!), sourceRunId: decision.meta.runId ?? null,
          understandingProvider: decision.meta.provider, degraded: checked.check.degraded,
          issues: checked.check.issues.map(issue => issue.code), needsInput: checked.needsInput, rework: !!checked.rework } });
      plan = { ...plan, candidateReply: undefined };
      db().event(owner.task.id, null, { kind: 'notice', text: 'The same-turn Talk candidate did not pass its normal semantic review; continuing through the ordinary chat run.' });
    }
  } else if (plan.candidateReply) {
    plan = { ...plan, candidateReply: undefined };
  }
  // Bind the storage grant onto the final plan object after all plan clones/rewrites.
  if (plan.understanding.memory && plan.understanding.memory===u.memory) bindStorageGrant(plan,text,opts,actor);
  recordDecision(plan, actor, decision.meta);
  return { plan, owner, meta: decision.meta };
}

/** One in-flight decision per device message identity, so two deliveries cannot buy two models. */
const pendingMessages = new Map<string, { digest: string; work: Promise<IntakeResult> }>();

/**
 * Register a preview only after intake wrote its visible answer. The token is bound to the exact
 * answer row and conversation, so a plan or preview that was never delivered leaves no usable
 * confirmation behind.
 */
export function registerDeliveredHostAction(plan: SemanticPlan, result: IntakeResult, opts: IntakeOptions, actor: Actor): boolean {
  const preview = (plan as SemanticPlan & { hostActionPreview?: HostActionPreview }).hostActionPreview;
  if (!preview || !result || result.conflict || !result.answer) return false;
  // Read the row back instead of trusting the caller's result object: only a delivered answer row
  // that carries this exact token in the bound conversation can open the confirmation window.
  const stored = db().threadRow(result.answer.id);
  if (!stored || stored.author !== "host" || stored.delivery !== "sent" || !stored.text.includes(preview.token)) return false;
  if ((stored.taskId ?? null) !== preview.context) return false;
  return registerHostActionPreview(preview, { parallel: opts.parallel, context: preview.context }, actor);
}

async function decideAndIntake(text: string, opts: EntryOptions, actor: Actor): Promise<IntakeResult> {
  const { plan, owner } = await decideIncoming(text, opts, actor);
  const result = intake(text, { ...opts, semantic: plan }, actor);
  registerDeliveredHostAction(plan, result, opts, actor);
  if (!externalChannelActor(actor)) activateDeliveredRemoval(plan, result.answer, opts, actor);
  retireDecisionTask(owner.draft, result.task?.id ?? plan.targetTaskId ?? plan.answerTaskId ?? null, owner.target);
  return result;
}

/** The conversation an explicit confirmation records its own message and answer in. */
function confirmationTarget(opts: IntakeOptions, context: string | null | undefined, actor: Actor): string | null {
  if (actor.scope === "notify") return null;
  const id = context ?? opts.context ?? null;
  if (!id) return null;
  const task = db().task(id);
  if (!task || task.status === "cancelled" || task.meta.mergedInto) return null;
  // A remote chat may only answer inside the conversation this same channel owns.
  if (externalChannelActor(actor) && task.meta.actorDevice !== actor.device) return null;
  return conversationWritable(task, actor, true).ok ? task.id : null;
}

function confirmationReply(
  command: string,
  reply: string,
  context: string | null | undefined,
  opts: IntakeOptions,
  actor: Actor,
  task?: Task,
): IntakeResult {
  const target = confirmationTarget(opts, context, actor);
  const row = personSaid(command, target);
  const answer = hostSay(reply, target, task ? "status" : "report");
  return { row, answer, ...(task ? { task } : {}) };
}

/** Execute one opaque token. Missing tokens and stale/tampered confirmations are deterministic answers. */
function confirmIncoming(token: string, command: string, opts: IntakeOptions, actor: Actor): IntakeResult {
  if (!token) {
    return confirmationReply(
      command,
      "确认命令需要确认码。请使用 /confirm <确认码>。\nConfirmation needs a code. Use /confirm <code>.",
      opts.context,
      opts,
      actor,
    );
  }
  if (isLibraryRemovalToken(token)) {
    const removal = commitRemovalToken(token, opts, actor);
    return confirmationReply('/confirm', removal.answerReply!, removal.answerTaskId, opts, actor);
  }
  const result = confirmHostAction(token, { parallel: opts.parallel, context: opts.context }, actor);
  return confirmationReply(command, result.text, result.context ?? opts.context, opts, actor, result.task);
}

/**
 * The one deterministic confirmation body the HTTP say transaction runs instead of `intake`.
 * It parses the explicit command, consumes a registered token and writes its own person/answer
 * rows; it never decides a message, calls a model, or dispatches a host action by itself.
 */
export function confirmationIntake(text: string, opts: IntakeOptions, actor: Actor): IntakeResult {
  const token = confirmationTokenOf(text) ?? "";
  return confirmIncoming(token, text.trim(), opts, actor);
}

/**
 * Decide the message, then run the existing synchronous intake with the validated plan.
 *
 * The returned result is exactly what the channel has always received. A `SemanticIntakeError`
 * means nothing was written and the caller should show its message and keep the original text.
 * A client message id is also an in-flight identity: a concurrent copy waits for the first result,
 * and the same id with different content is a conflict before either spends a second model request.
 */
export async function intakeMessage(text: string, opts: EntryOptions, actor: Actor): Promise<IntakeResult> {
  const newBody = newCommandBody(text);
  if (newBody) return intakeMessage(newBody, { ...opts, fresh: true, taskId: undefined, context: undefined }, actor);
  const confirmation = confirmationTokenOf(text);
  if (confirmation !== null) return confirmationIntake(text, opts, actor);
  if (opts.semantic || deterministicProtocol(text, opts)) {
    const result = intake(text, opts, actor);
    if (opts.semantic) registerDeliveredHostAction(opts.semantic, result, opts, actor);
    return result;
  }
  // Attachments, the explicit destination and the channel boundary are validated before any model
  // spend. A repeated, foreign, already-claimed or over-cap upload is a deterministic refusal.
  preflightOrTrace(text, opts, actor);
  const client = opts.clientMsgId?.trim() || null;
  if (!client) return decideAndIntake(text, opts, actor);
  const digest = messageDigest(text, opts);
  // A completed delivery is answered by intake's own replay, never by a second model decision.
  const prior = traceByClientMessage(client);
  if (prior) {
    if (prior.digest && prior.digest !== digest) {
      traceIntakeRefusal(null, text, opts, "conflict", prior.taskId, prior.traceId);
      throw new Error("this message id was already used for a different message; nothing was executed");
    }
    if (!traceReplayAllowed(prior.taskId, actor)) {
      traceIntakeRefusal(null, text, opts, "rejected", prior.taskId, prior.traceId);
      throw new Error("this message id belongs to a different device; use a new id");
    }
    return intake(text, opts, actor);
  }
  const key = `${actor.device}\u0000${client}`;
  const running = pendingMessages.get(key);
  if (running) {
    if (running.digest !== digest) {
      traceIntakeRefusal(null, text, opts, "conflict");
      throw new Error("this message id was already used for a different message; nothing was executed");
    }
    return running.work;
  }
  const work = decideAndIntake(text, opts, actor);
  pendingMessages.set(key, { digest, work });
  try {
    return await work;
  } finally {
    if (pendingMessages.get(key)?.work === work) pendingMessages.delete(key);
  }
}

/**
 * A decision-only entry for the HTTP preflight in server.ts. It returns the plan without running
 * the synchronous intake, so the event handler can keep its delivery-id transaction unchanged.
 *
 * The plan carries `ownerTaskId`, so the later apply transaction can promote an envelope or write
 * into the conversation target exactly as the channel entry does.
 */
// A typed channel can arbitrate pending cards after the decision and before the
// single synchronous write. A caller that intercepts the plan must retire its draft.
export async function planChannelTurn(text: string, opts: EntryOptions, actor: Actor) {
  preflightOrTrace(text, opts, actor);
  return (await decideIncoming(text, opts, actor, "execute")).plan;
}

export async function planMessage(text: string, opts: EntryOptions, actor: Actor): Promise<SemanticPlan> {
  preflightOrTrace(text, opts, actor);
  const { plan, owner } = await decideIncoming(text, opts, actor, "plan");
  if (owner.draft && owner.target) {
    // A planning request is read-only. An envelope that has not become a task can be dropped now;
    // if the later apply needs a task, the normal write path creates it from the plan. Keep a
    // model-run envelope only when that apply could promote it, so its run and budget stay attached.
    const promotes = plan.action === "task" || plan.action === "chat"
      || (!!opts.attachments?.length && (plan.action === "answer" || plan.action === "capability" || plan.action === "clarify"));
    const ran = db().runs(owner.draft.id).length > 0 || attempts(owner.draft.id).length > 0;
    if (!promotes || !ran) retireDecisionTask(owner.draft, plan.answerTaskId, owner.target);
  }
  return plan;
}

const previewCache = new Map<string, { at: number; value: SemanticPreview | null }>();
const previewInflight = new Map<string, Promise<SemanticPreview | null>>();
export interface SemanticPreview {
  plan: SemanticPlan;
  relatedIds: string[];
  packs: { id: string; version: string; skills: string[] }[];
}

/**
 * A bounded semantic preview for the composer. It creates one hidden task for authorization, asks
 * the same understand/selectPacks path, and writes no message, answer, note or memory. Results are
 * cached per message and rate-limited per device so a typing loop cannot buy unbounded models.
 */
export async function previewMessageSemantic(text: string, opts: IntakeOptions, actor: Actor): Promise<SemanticPreview | null> {
  if (actor.scope === "notify" || !text.trim()) return null;
  preflightIncoming(opts, actor);
  const key = `${actor.device}\u0000${JSON.stringify({ scope: actor.scope, model: opts.model, text: text.trim(), context: opts.context ?? null, fresh: opts.fresh === true, route: opts.route ?? null, effort: opts.effort ?? null })}`;
  const now = Date.now();
  const cached = previewCache.get(key);
  if (cached && now - cached.at < 10 * 60_000) return cached.value;
  const running = previewInflight.get(key);
  if (running) return running;
  const work = (async (): Promise<SemanticPreview | null> => {
    const target = evidenceFor(opts, actor);
    const projection = captureConversationProjection(opts, actor);
    const task = createDecisionTask(text, opts, actor);
    db().patchTask(task.id, { meta: { ...task.meta, kind: "semantic-preview" } });
    try {
      const decision = await understandIncoming(text, opts, actor, task, target, undefined, projection.candidates);
      if (!decision.ok) return null;
      let plan: SemanticPlan = { ...planFromUnderstanding(decision.value, opts, actor), ownerTaskId: task.id, text };
      if (plan.action === "task" || plan.action === "chat") plan = { ...plan, packs: await selectPacksSemantic(text, task, actor) };
      // Exact titles and identifiers are navigation hints only. They cannot change the route.
      const visible = conversationCandidates(target ?? task, opts.context ?? null, actor, !!opts.fresh, intentGrant(target?.id ?? task.id, actor.scope), opts.parallel ?? null);
      const refs = new Set(plan.understanding.references.map(ref => ref.targetId));
      const relatedIds = visible.filter(item => refs.has(item.id) || text.includes("#" + item.id) ||
        (item.title.length >= 4 && text.includes(item.title))).slice(0, 3).map(item => item.id);
      return { plan, packs: plan.packs ?? [], relatedIds };
    } catch {
      return null;
    } finally {
      const current = db().task(task.id);
      if (current) db().patchTask(task.id, { status: "cancelled", statusReason: "semantic preview only", meta: { ...current.meta, kind: "semantic-preview" } });
    }
  })();
  previewInflight.set(key, work);
  try {
    const value = await work;
    if (value) previewCache.set(key, { at: Date.now(), value });
    while (previewCache.size > 64) previewCache.delete(previewCache.keys().next().value as string);
    return value;
  } finally {
    if (previewInflight.get(key) === work) previewInflight.delete(key);
  }
}
