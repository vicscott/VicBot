import { consumeRemoval } from '../answer/removal-entry';
import { knowledgeOnlyTask } from "../knowledge/intent";
import { checkMove, claimForTask, moveForTask, resolveForMessage } from "../attachments";
import { BOUNDS, LIMITS, ROUTE_THRESHOLD } from "../config";
import { bindCorrection } from "../answer/personal-correction";
import { decideContinuity } from "../continuity/host";
import {revisionSource} from './revision';
import { intentFromUnderstanding, type Intent } from "../continuity/intent";
import { deliverContinuityDecision } from "../continuity/delivery";
import { route as decide } from "../router";
import { db, newId } from "../store";
import { flag } from "../flags";
import { contextCurrent } from '../context/manager';
import { grantForContext } from "../context/scope";
import { closeTalkEdit, checkEditRetry } from '../continuity/pending-edit';
import { projectReplyKey } from '../semantics/project-reply';
import { openingDigest } from '../semantics/talk-needs';
import { talkProjectMeta } from '../context/talk-project';
import { FINAL, ROUTES, TRUSTS, type AttachmentRef, type Card, type Contract, type Effort, type Frame, type Mode, type Note, type Quote, type Route, type Scope, type Shape, type Task, type ThreadRow, type Trust } from "../types";
import { kick } from "../wake/kick";
import { archiveNote } from "../wake/keeper";
import { longNote } from "../wake/memory";
import { commitMemory, commitSemanticPersonMemory, stageMemory } from "../memory-commit";
import { validateContract, propose } from "./contract";
import { budgetForEffort, createTask, titleOf } from "./create";
import { conversationOf } from "./frame";
import { developGoal, ideaGoal } from "./intent";
import { hostSay, openCard, personSaid, started, statusSummary, taskStatus, withQuote } from "./host";
import { commitHostPlanC } from "./host-direct";
import { clearInterrupted, killRun, live, scanActive, takeReservedNotes } from "./live";
import { revokeAttempt } from "./attempt";
import { attachTriageToTarget, dispatchTriagePlan, rememberAccepted, reworkBlock } from "./loop";
import { chooseHarness, defaultTrust, lowerTrust, selectHarness } from "./policy";
import { resumePausedTask } from "./pause";
import { createProposalTask, parseProposal, proposalFromData, proposalText } from "./proposal";
import { pinnedSubquestions, researchContract, researchSubquestions, researchTemplate } from "./research";
import { approvedHandoff, handoff } from './handoff';
import { settle } from "./settle";
import { bindApprovedWrite, latestRequestEvidenceForTask } from '../continuity/request-evidence';
import { delegate, PERSON } from "../context/delegation";
import { canRepeatParallel } from '../workspace/parallel-evidence';
import { candidateOf, candidateToken, parseCandidateToken } from "./candidate";
import { claimTrace, currentTrace, endTrace, linkTrace, markTrace, messageDigest, openTrace, recordRefusedIntake, setTraceAnswerRow, setTracePath, traceForCardMessage, withTrace } from "../trace";
import { handoffNumbers } from '../answer/handoff-numbers';
import { effectiveConversation, initialHandoffRevision } from '../context/talk-frame';
import { REQUIREMENT_BINDING_FAILURE } from './requirement-error';
import { canReviewImageOperation, consumeStorageGrant, conversationWritable, externalChannelActor, openingUploadQuestion, readingWritable, uploadReplyKey, type SemanticPlan } from "../semantics/intake";
import { continuityRecords } from "../continuity/metrics";
import { runLibraryIntent, runWechatLibraryIntent } from "./library-intent";
import { isWechatUrl } from "./triage";
import { captureContractAmendment, capturePlanAmendment, cancelPlanAmendmentForNote, cancelPlanAmendments, failedPlanReadRevision, isProtectedPlanBoundary, pendingPlanAmendments, planAmendments, revisitDeliveredPlan, schedulePlanAmendmentReplan } from "./plan-amendment";
import { answerPluginCard } from "../harness/watch";
import { setTelemetry } from "../telemetry";
import { answerUpdateCard } from "../update";
import { recognizeCapability, resetCapabilityRequest } from "../capabilities/registry";
import type { CapabilityMatch, CapabilityRequest } from "../capabilities/types";
import { cancelAcademic } from "../academic-browser";
import { answerReading, routeReading, waitingReading } from "../reading-flow";
import { asksToSupplement, supplementalEvidence } from "../article-supplement";
import { articleConversationLanguage } from "../article-brief";
import { articleLookupScope, articleReadDenied } from '../article-reading';
import { readingSourceKindOf } from '../reading-source';
import { bindReading } from '../conversations';
import { conversationName } from "../conversation-name";
import { conversationResume, conversationState } from "../conversation-state";
import { normalizeModelReference } from "../bots/models";
import { isXhsErrorPage, XHS_ERROR_MESSAGE } from "../social/links";
import { resolveContentReading } from "../content-policy";
import { recordBudgetExtension } from "../continuity/evidence-ledger";
import { touchKnowledgeEpoch } from "../knowledge/graph";
import { requestMentionsProtocol, sanitizeDeliveredText } from "../answer/presentation";
import {decideDisclosure} from './disclosure';
import { answerConfirmation, isConfirmationCard } from "../autonomy/approvals";
import { dismissOmissionFollowup, offerOmissionFollowup, retireOmissionFollowupCard, startOmissionFollowup } from "../reviewer/omission-followup";
import { recordInputMaterial, recordTextVersion } from "../autonomy/steps";
import { versionStatementOnly } from "../autonomy/input-text";
import { refreshTopic, topicPointer } from "../recent-topic";
import {
  readSavedXhsShare,
  saveXhsShareText,
  xhsAlreadyRead,
  xhsCanonicalUrl,
  xhsSharesIn,
  xhsReadReply,
  xhsReadShares,
  xhsReceiptText,
  xhsSavedReply,
  xhsShareMessage,
} from "../social/xhs";

export interface Actor {
  device: string;
  scope: Scope;
}

export interface IntakeOptions {
  /** Stable delivery boundary. Its current execution is context, never a task pin. */
  conversationId?: string;
  /** An explicit target: the message goes to this task, no framing. */
  taskId?: string;
  /** The conversation the person is looking at; framing leans towards it. */
  context?: string;
  /** Ordinary chat ingress. A view is a candidate, never an instruction to queue behind it. */
  parallel?: string;
  /** The person chose to start a new conversation; framing is skipped. */
  fresh?: boolean;
  /** An earlier thread row being quoted, optionally just a selected part of it. */
  quote?: { rowId: number; text?: string; revision?: Quote['revision'] };
  route?: Route;
  effort?: Effort;
  cwd?: string;
  mode?: Mode;
  interrupt?: boolean;
  /** Unclaimed upload ids to send with this message; bound to the task before it is announced. */
  attachments?: string[];
  /** Start the new conversation with the daemon-held browser enabled. Existing tasks use their own flag. */
  browser?: boolean;
  /** Legacy client preference. Ego-Lite is always visible. */
  browserMode?: "headless" | "headful";
  /**
   * An explicit model for this message's task, or for the task it is sent to. It outranks the bot
   * and profile choices and is persisted as `meta.modelRequest`.
   */
  model?: string;
  /** Capture the target task's working folder before its next worker run. Omitted keeps the default. */
  /** Whether this message permits public search. An omitted value permits normal routing. */
  web?: boolean;
  /** One explicit Talk turn, independent of general web and workspace access. */
  connections?: boolean;
  snapshot?: boolean;
  /**
   * The id the client gave this message. It is the trace identity: a retried request with the same id
   * finds the run it already has instead of starting a second one.
   */
  clientMsgId?: string;
  /** Internal: the trace this request is being handled under, set by `intake` for its own callees. */
  traceId?: string;
  /** The validated semantic plan. Production messages set it; tests and programmatic goals omit it. */
  semantic?: SemanticPlan;
  /** Internal: this message is already a decided follow-up, so no legacy intent rule may reroute it. */
  followup?: boolean;
  /** True Host Plan C (v10 §4): bypass serial semantic planning and dispatch directly to Pi Host. */
  hostPlanC?: boolean;
  /** Compact non-leaking Stage 2 authorized clue hint for Host Plan C. */
  planCClues?: string;
  /** Turn-level recall authorization resolved before Stage 2 preparation (BUG-02). */
  planCAllowRecall?: boolean;
}

function need(id: string): Task {
  const task = db().task(id);
  if (!task) throw new Error(`no task ${id}`);
  return task;
}

/** The message path rejects cancelled tasks; check before any side effect such as a snapshot toggle. */
function writable(id: string): Task {
  const task = need(id);
  if (task.status === "cancelled") throw new Error(`#${id} was cancelled; start a new task instead`);
  return task;
}

function ledger(task: Task | null, action: string, actor: Actor, detail: Record<string, unknown> = {}): void {
  db().ledger({ taskId: task?.id ?? null, runId: null, action, initiator: "person", device: actor.device, detail });
}

/** Creates and routes a task. Below the router threshold it waits in needs_route with a card. */
export function submit(
  text: string,
  opts: IntakeOptions,
  actor: Actor,
  extra: {
    quote?: Quote | null;
    onCreated?: (task: Task) => void;
    internalReading?: boolean;
    /** An engine-provided contract (a paper briefing, for example) wins over the router template. */
    contract?: Contract;
    /** Bounded, labeled context the first run receives. It is stored on the start event, not the goal. */
    context?: { name: string; text: string; source?: string }[];
    meta?: Record<string, string>;
    direct?: boolean;
    /** Override the router's web decision. */
    web?: boolean;
    /** A semantic execution envelope. No local router rule runs when it is supplied. */
    plan?: SemanticPlan["execution"] & { reason?: string };
  } = {},
): Task {
  const d = extra.plan
    ? {
        route: extra.plan.route,
        effort: extra.plan.effort,
        shape: extra.plan.shape,
        web: extra.plan.web,
        research: extra.plan.research,
        chat: extra.plan.chat,
        designated: null,
        confidence: 1,
        reason: extra.plan.reason ?? "semantic plan",
        text,
        triage: false,
      }
    : decide(text, extra.direct ? "direct" : undefined);
  const quoted = extra.quote?.taskId ? conversationOf(extra.quote.taskId) : null;
  // A browser task cannot use the fixed read-only research plan: its whole point is to interact with
  // a live page. Keep it as one worker so the start cannot stall behind an approval gate.
  const imageChat = extra.meta?.imageChat === "1";
  const research = !imageChat && !extra.contract && !opts.browser && d.research && opts.effort !== "quick" && (!opts.route || opts.route === "explore");
  const chat = !extra.contract && !opts.route && !opts.effort && (imageChat || d.chat) && !research;
  const route = chat ? "explore" : (opts.route ?? (d.confidence >= ROUTE_THRESHOLD ? d.route : null) ?? quoted?.route ?? "explore");
  const effort = chat ? "quick" : (opts.effort ?? (quoted && !d.route ? quoted.effort : d.effort));
  // An explicit route/effort pin is the person's choice. It may still cause research when the request
  // and effort both warrant it, but it must not silently turn a pinned quick/single task into a chair.
  const shape: Shape = imageChat || opts.browser ? "single" : (opts.route || opts.effort) && !research ? "single" : d.shape;
  const web = opts.web!==false && (chat ? !!extra.plan?.web && !extra.plan.knowledgeOnly : (extra.web ?? (d.web || (!d.route && !!quoted?.web))));
  const ask = d.text.trim() || text;
  const researchRouting = opts.semantic?.research ?? null;
  const template = research ? researchTemplate({ meta: extra.meta, routing: researchRouting }) : null;
  const fanout = template?.key === "general" ? pinnedSubquestions(extra.meta, researchRouting) : null;
  const meta: Record<string, string> = {
    ...(research
      ? {
          research: "1",
          researchTurnActive: "1",
          ...(template ? { researchPlan: template.key } : {}),
          ...(fanout ? { researchFanout: JSON.stringify(fanout) } : {}),
        }
      : {}),
    ...(opts.browser ? { browser: "1", ...(opts.browserMode ? { browserMode: opts.browserMode } : {}) } : {}),
    ...(opts.parallel ? { parallel: opts.parallel } : {}),
    ...(opts.model ? { modelRequest: normalizeModelReference(opts.model) } : {}),
    actorDevice: actor.device, actorScope: actor.scope,
    ...(extra.meta ?? {}),
  };
  if (meta.articleReading === '1') {
    meta.articleLookup ??= articleLookupScope(meta.articleRequest ?? text, meta.articleDelivery ?? '', web, actor.scope);
  }
  const task = createTask({
    goal: withQuote(ask, extra.quote ?? null),
    title: titleOf(ask),
    route,
    effort,
    shape,
    designated: d.designated,
    web,
    snapshot: opts.snapshot,
    cwd: opts.cwd,
    mode: opts.mode,
    role: chat ? "chat" : undefined,
    contract: extra.contract ?? (chat ? { acceptance: [], constraints: [], artifacts: [] } : research ? researchContract() : undefined),
    contractTier: extra.contract || research || chat ? "auto" : undefined,
    meta: Object.keys(meta).length ? meta : undefined,
  });
  if (knowledgeOnlyTask(task) && !opts.attachments?.length) {
    task.meta = { ...task.meta, knowledgeOnly: "1" };
    db().patchTask(task.id, { meta: task.meta });
  }
  extra.onCreated?.(task);
  ledger(task, "task.create", actor, { route, effort, shape, confidence: d.confidence, research, chat });
  // The router now falls back to explore; a sent message never stops at a route card. assignRoute
  // remains for legacy needs_route tasks and an explicit person choice.
  const choice = chooseHarness({ route, effort, role: shape === "orchestrated" && !research ? "plan" : "worker", designated: d.designated, web }, task);
  const h = choice.h;
  const inherited = !opts.route && route !== d.route && quoted;
  // The person spoke before the router answered; keep that order in the record and the discussion.
  if(extra.internalReading) db().event(task.id,null,{kind:'notice',text:'Reading queued from a shared source'});
  else db().event(task.id, null, { kind: "user", text: task.goal, via: actor.device });
  db().event(task.id, null, { kind: "route", route, effort, shape, harness: h?.manifest.id ?? "none", confidence: opts.route ? 1 : chat ? 0.7 : inherited ? 1 : d.confidence, reason: [opts.route ? "chosen by you" : chat ? "light conversation: quick reply" : inherited ? `same route as quoted #${quoted.id}` : d.reason, choice.bot ? `bot ${choice.bot}` : "", choice.fallbackFrom ? `${choice.fallbackFrom} could not serve` : "", ...choice.unmet].filter(Boolean).join("; ") });
  db().enqueue(task.id, "start", { initiator: "person", ...(extra.context?.length ? { context: extra.context } : {}) }, `start:${task.id}`);
  kick();
  return task;
}

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

const REPORT_HEADER = /^(?:Done|Idea|Blocked|Failed|Self-review): #t[0-9a-f]{10}\b/;

function resetCapabilityTask(target: Task, reading: CapabilityRequest, actor: Actor, capabilityMeta?: Record<string, string>): Task {
  const store = db();
  const meta: Record<string, string> = {
    ...target.meta,
    ...reading.meta,
    ...(capabilityMeta ?? {}),
    articleLookup: articleLookupScope(reading.text, reading.delivery, reading.web === true, actor.scope),
    readingAbstractStatus: '', previewRowId: '', previewRequestId: '',
    actorDevice: actor.device,
    actorScope: actor.scope,
    articlePrepared: "0",
    articleSupplement: "",
    articleSourceId: "",
    articleUnderstanding: "",
    readingImageNote: "",
    articleCheckOffset: String(Math.max(0, ...store.checks(target.id).map((check) => check.id))),
    articleEventOffset: String(Math.max(0, ...store.events(target.id).map((event) => event.seq))),
    capabilityEventOffset: String(Math.max(0, ...store.events(target.id).map((event) => event.seq))),
    capabilityCheckOffset: String(Math.max(0, ...store.checks(target.id).map((check) => check.id))),
  };
  for (const key of [
    "research", "researchTurnActive", "researchPlan", "researchFanout", "strictPlanReview", "synthesized",
    "pendingTriagePlan", "discussionRoundReview", "discussionId", "discussionRound", "discussionParticipant",
    "planAmendments", "planAmendmentReplan", "planAmendmentHold", "turnCheckOffset", "triageDone",
    "triageMode", "triageOriginal", "triageAllowFrame", "triageCandidates", "triageApproved",
    "triageLocating", "pendingMemory", "academicLoginRequest", "knowledgeOnly",
    "contentPrimary", "contentTags", "contentFollowUp", "readingSearch",
  ]) delete meta[key];
  for (const child of store.children(target.id)) {
    if (!FINAL.includes(child.status)) cancel(child.id, actor);
  }
  void cancelAcademic(target.id).catch(() => {});
  const stoppedRun = killRun(target.id);
  takeReservedNotes(target.id);
  if (!stoppedRun) clearInterrupted(target.id);
  for (const event of store.inbox(target.id)) {
    if (event.status !== "done" && ["recover", "rework", "continue", "verify"].includes(event.kind)) {
      store.finishInbox([event.id]);
    }
  }
  store.cancelTimers(target.id);
  store.expireCards(target.id);
  cancelPlanAmendments(target.id, "replaced by a capability request");
  store.patchTask(target.id, {
    title: titleOf(reading.goal),
    result: null,
    pause: null,
    statusReason: null,
  });
  return store.transition(target.id, "any", "queued", {
    goal: reading.goal,
    contract: reading.contract ?? { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    route: reading.route ?? "explore",
    role: reading.route ?? "explore",
    effort: reading.effort ?? "standard",
    shape: "single",
    visited: [reading.route ?? "explore"],
    reworks: 0,
    renewals: 0,
    loopTrips: 0,
    web: reading.web ?? true,
    meta,
  })!;
}

/** Quotes come from the store, not the client: a selected part must actually appear in that message. */
export function resolveQuote(q: { rowId: number; text?: string; revision?:Quote['revision'] }): Quote {
  const store = db();
  const row = store.threadRow(Number(q.rowId));
  if (!row || row.delivery === "suppressed") throw new Error("that message is not in the thread");
  const own = row.kind === "report" && REPORT_HEADER.test(row.text) ? row.text.slice(row.text.indexOf("\n") + 1) : row.text;
  const part = (q.text ?? "").trim();
  if (part && squash(part)) {
    const sources = [row.text, row.taskId ? (store.task(row.taskId)?.result ?? "") : ""];
    if (!sources.some((s) => squash(s).includes(squash(part)))) throw new Error("the quoted text is not in that message");
  }
  const text = (part && squash(part) ? part : own).trim();
  if (q.revision && !revisionSource(row)) throw Error('The original question is unavailable');
  return { ...(q.revision ? {revision:q.revision} : {}), rowId: row.id, author: row.author, taskId: row.taskId, text: text.length > LIMITS.quoteChars ? `${text.slice(0, LIMITS.quoteChars - 1)}…` : text };
}

export interface IntakeResult {
  /** The trace this request was given. The client echoes it back when it renders the answer. */
  traceId?: string;
  /** True when this delivery is a repeat of a message that was already accepted: nothing ran again. */
  replayed?: boolean;
  /** True when the first delivery is still being worked on and has no task yet. */
  pending?: boolean;
  /** Set when the id was reused for different content. The request is refused, not executed. */
  conflict?: string;
  task?: Task;
  note?: Note;
  row?: ThreadRow;
  /** The host's answer when this was answered from short-term memory (L0) or a clarification. */
  answer?: ThreadRow;
}

const MENTION_ID = /#(t[0-9a-f]{10})\b/;
const SLASH_STATUS = /^\s*(?:\/status|status)\s*$/i;
const SLASH_LIBRARY = /^\s*\/library(?:\s+(.*))?$/i;
const SLASH_SAVE = /^\s*\/save\s+(https?:\/\/[^\s<>"'`]+)\s*$/i;
const SLASH_IDEA = /^\s*\/idea\s+([\s\S]+)$/i;
const SLASH_NEW = /^\s*\/new\s+([\s\S]+)$/i;

/**
 * The request as the trace sees it: one message in, whatever it becomes out.
 *
 * The wrapper exists so every branch of the intake — an answer from memory, a clarification, a status
 * shortcut, a task — is measured without each branch remembering to measure itself. It records the
 * request, links it to the task it became, marks the first answer a person can read and ends the trace
 * when the message was answered on the spot. A trace of a message that queued work stays open: its work,
 * its attempt, its run and its own answer come later, from other boundaries, and `settle` ends it.
 */
export function intake(text: string, opts: IntakeOptions, actor: Actor, localIntent?: Intent): IntakeResult {
  // One logical message, one execution.
  //
  // The HTTP id already made a *retry with the same id* idempotent. It did not make the *message*
  // idempotent: a client that retried under a fresh delivery id — or with none — created a second task
  // and, worse, inherited the first request's trace and left its spans behind, because the trace was
  // found by client message id and then re-linked to the new task. Identity is claimed here, before any
  // write, and the claim says which of three things this delivery is.
  const digest = messageDigest(text, opts);
  if (opts.semantic?.chairChange || opts.semantic?.understanding.memory?.correction) checkEditRetry(text,opts,actor);
  const claim = claimTrace({ clientMsgId: opts.clientMsgId ?? null, digest, preparation:opts.semantic });
  if (claim.state === "conflict") {
    // The first message keeps its own trace and its work. This attempt is a separate, refused
    // request under the same identity: a later valid retry must not be blocked by that refusal.
    recordRefusedIntake(null, {
      requestRef: opts.clientMsgId ?? null,
      digest,
      taskId: claim.taskId,
      originTrace: claim.traceId,
      status: "conflict",
    });
    return {
      traceId: claim.traceId,
      conflict: "this message id was already used for a different message; nothing was executed",
    };
  }
  if (claim.state === "same") {
    // A local direct answer has both a task and an answer row. Replaying it
    // returns the answer, without treating the finished task as new work.
    if(claim.taskId && claim.status==='answered' && claim.answerRow) {
      const row=db().threadRow(claim.answerRow);
      if(row && row.taskId===claim.taskId && row.traceId===claim.traceId)
        return {traceId:claim.traceId,replayed:true,pending:false,row,answer:row};
    }
    // A repeat: replay what the first delivery produced instead of doing the work twice.
    if (claim.taskId) {
      const task = db().task(claim.taskId);
      if (task) return { traceId: claim.traceId, replayed: true, pending: false, task };
    }
    if (claim.answerRow) {
      const row = db().threadRow(claim.answerRow);
      if (row) return { traceId: claim.traceId, replayed: true, pending: false, row, answer: row };
    }
    // Nothing to show yet: the first delivery is still in flight. That is a different answer from
    // "it finished and recorded nothing", and the caller must not start the work again for either.
    return { traceId: claim.traceId, replayed: true, pending: claim.endedAt === null };
  }
  const trace = claim.traceId;
  const recordsBefore = continuityRecords().length;
  // Synchronous scope: every row and every event written while this request is handled records which
  // request it belongs to. Nothing here survives an await, so two requests cannot share it.
  const result: IntakeResult = withTrace(trace, () => {
    if (opts.hostPlanC === true) {
      const clean = text.trim();
      if (!clean) throw new Error("empty message");
      return commitHostPlanC(clean, opts, actor, {
        submit: (t, o, a, e) => submit(t, o, a, e as Parameters<typeof submit>[3]),
        message: (tid, t, m, a, att) => message(tid, t, m, a, att),
      });
    }
    // A semantic decision already says what the message is; continuity must be reached from it, not
    // from a second reading of the words. An internal caller may still supply the structured intent
    // directly. Both are the same contract, and only a Home message with no explicit target qualifies.
    const understanding = opts.semantic?.understanding;
    // A personal-library query, an explicit capability, a clarification, a memory instruction or a
    // requested answer format already names a different production path. Continuity may only preempt
    // a message the semantic decision left as an ordinary recollection/follow-up/request.
    const continuityKinds = understanding?.intents.map((item) => item.kind) ?? [];
    const continuitySignal = continuityKinds.includes("recall")
      || continuityKinds.includes("request")
      || continuityKinds.includes("command")
      || ["followup", "correction", "expansion", "citation"].includes(understanding?.relation ?? "");
    const continuityEligible = !!understanding
      && continuitySignal
      && (!continuityKinds.some(kind => kind === 'request' || kind === 'command') || understanding.references.length > 0 || ['followup', 'correction', 'expansion'].includes(understanding.relation))
      && !opts.semantic?.execution.research
      && !understanding.personalQuery
      && !understanding.conversationRequest
      && !understanding.capabilityIds.length
      && !understanding.needsClarification
      && !understanding.memory
      && !understanding.memoryOnly
      && !understanding.output;
    const semanticIntent = localIntent ?? (opts.semantic && continuityEligible ? intentFromUnderstanding(opts.semantic.understanding) : undefined);
    const continuityEnabled = semanticIntent?.kind === "recall"
      ? flag("continuity.recall")
      : semanticIntent?.kind === "followup"
        ? flag("continuity.graded")
        : semanticIntent?.kind === "execute";
    if (semanticIntent && continuityEnabled && actor.scope === "full" && !externalChannelActor(actor) &&
        (!opts.parallel || opts.parallel === 'client') && !opts.conversationId && !opts.semantic?.reading &&
        !opts.context && !opts.taskId && !opts.fresh && !opts.route && !opts.effort && !opts.attachments?.length && !opts.quote) {
      const decision = decideContinuity({
        text, intent: semanticIntent, grant: grantForContext(null, actor.scope),
        canResume: rootId => {
          const target = db().task(rootId);
          return !!target && readingWritable(target, actor) && conversationWritable(target, actor, false).ok;
        },
      }, actor.scope);
      if (decision.path === "L0" || decision.path === "L2" || decision.path === "notice" || decision.path === "clarify") {
        return deliverContinuityDecision({text, decision});
      }
      if (decision.path === "L1") {
        // One lightweight turn: the brief is the only context this task gets, and it is context for
        // the run, not a message row the next turn would read as the person's own words.
        decision.span.setPath("L1");
        decision.span.markAccept();
        decision.span.finish("ok");
        const task = submit(text, { ...opts, semantic: undefined }, actor, {
          plan: opts.semantic?.execution,
          meta: { continuityPath: "L1", continuityBrief: decision.brief },
          context: [{ name: "Continuity brief", text: decision.brief }],
          direct: true,
        });
        return { task, row: personSaid(text, task.id) };
      }
      if (decision.path === "continue") {
        // The bound topic is the work the person just saw. A request on it is a note in that
        // conversation, not a new task that forgets what "that" was.
        return intakeCore(text, { ...opts, semantic: undefined, taskId: decision.topic.rootId, followup: true }, actor);
      }
      decision.span.finish("ok");
    }
    return intakeCore(text, { ...opts, traceId: trace }, actor, semanticIntent?.kind === "chat" && !semanticIntent.anaphoric && !semanticIntent.action && !semanticIntent.external);
  });
  // A message that lands in a task is linked to it whether it created the task or was a note to an
  // existing one: a note is a request too, and its trace used to be left with no task at all.
  const semanticTarget=result.task?.id??result.note?.taskId??result.row?.taskId??result.answer?.taskId;
  if(opts.semantic && semanticTarget) db().ledger({taskId:semanticTarget,runId:null,action:`host.${opts.semantic.action}`,initiator:'person',device:actor.device,detail:{traceId:trace}});
  if (result.note?.chairEdit && opts.semantic?.chairChange && result.row?.taskId===result.note.taskId && !result.conflict && !result.pending)
    closeTalkEdit(text,opts,actor,result.note.taskId);
  if (result.task) linkTrace(trace, result.task.id);
  else if (result.note) linkTrace(trace, result.note.taskId);
  else if (opts.semantic?.sourceRead && result.answer?.taskId===opts.semantic.sourceRead.taskId)linkTrace(trace,result.answer.taskId);
  if (result.answer?.id) setTraceAnswerRow(trace, result.answer.id);
  // The continuation path names its own path (L0/L1/L2/none) on a record; the trace takes the same word so
  // an isolation claim can be checked against the traces rather than asserted.
  const records = continuityRecords();
  if (records.length > recordsBefore) setTracePath(trace, records[records.length - 1]!.path);
  if (result.task?.status === 'done' && result.answer?.kind === 'report') {
    markTrace(trace, 'answer', result.answer.ts);
    endTrace(trace, 'answered', result.answer.ts);
  } else if (result.task && result.answer?.kind !== 'card') {
    markTrace(trace, 'enqueue');
  } else if (result.answer) {
    markTrace(trace, "answer");
    endTrace(trace, "answered");
  }
  return { ...result, traceId: trace };
}

function memoryCorrectionNotice(plan: SemanticPlan): string | null {
  const mc = plan.memoryCorrection;
  if (!mc) return null;
  const updated = longNote(mc.noteId);
  const topic = updated?.topic || mc.topic || plan.understanding.memory?.topic || '';
  const ver = Math.max(updated?.version ?? 0, mc.baseVersion + 1);
  if (plan.language === 'zh') {
    const title = topic.startsWith('《') && topic.endsWith('》') ? topic : `《${topic}》`;
    return topic ? `已更新主题${title}的长期记忆（v${ver}）。` : `已更新长期记忆（v${ver}）。`;
  }
  return topic ? `Updated long-term memory for “${topic}” (v${ver}).` : `Updated long-term memory (v${ver}).`;
}

function reportMemoryStatus(plan: SemanticPlan, taskId: string, saved: number) {
  const project=db().task(taskId)?.meta.projectBound==='1';
  const updatedNotice = saved ? memoryCorrectionNotice(plan) : null;
  if (updatedNotice) {
    hostSay(updatedNotice, taskId, 'status');
  } else if(project && saved && plan.understanding.memory?.visibility==='project') {
    hostSay(plan.language==='zh'?'已写入本项目的长期记忆。':'Saved to this project’s long-term memory.',taskId,'status');
  } else if (saved) hostSay(plan.language === 'zh' ? '已记住。' : 'Noted in memory.', taskId, 'status');
  else if (plan.storageUnconfirmed || plan.understanding.memory) {
    if(project)hostSay(plan.language==='zh'?'消息已保留在本项目的对话中。未写入长期记忆。'
      :'Your message is in this project’s conversation. It wasn’t saved to long-term memory.',taskId,'status');
    else hostSay(plan.language === 'zh' ? '未写入长期记忆。请核对要保存的内容和范围。'
      : 'Not saved to memory. Please check the requested text and scope.', taskId, 'status');
  }
}

/**
 * Turn the decision envelope into the real task instead of creating a second one.
 *
 * A message from Home needed a durable task to pay for the semantic request. Once the plan says the
 * message is work or chat, that same task becomes the conversation: it keeps the budget its decision
 * already spent, receives the route event and starts normally. No start event was ever queued on the
 * envelope, so this is the first turn it gets.
 */
function promoteDecisionTask(
  draft: Task,
  text: string,
  opts: IntakeOptions,
  actor: Actor,
  plan: SemanticPlan,
  quote: Quote | null,
  files: ReturnType<typeof resolveForMessage>,
  extra: Record<string, string>,
  article?: CapabilityMatch,
): IntakeResult {
  const store = db();
  const imageChat = files.length > 0 && files.every((file) => file.mime.startsWith("image/"));
  const chat = !article && (plan.execution.chat || imageChat);
  const research = !chat && plan.execution.research;
  const route: Route = article?.request.route ?? (chat ? "explore" : plan.execution.route);
  const effort: Effort = article?.request.effort ?? (chat ? "quick" : plan.execution.effort);
  const shape: Shape = article || opts.browser || imageChat ? "single" : chat ? "single" : plan.execution.shape;
  const goal = article?.request.goal ?? withQuote(text.trim(), quote);
  const template = research ? researchTemplate({ routing: plan.research }) : null;
  const fanout = template?.key === "general" ? researchSubquestions(plan.research) : null;
  const meta: Record<string, string> = {
    ...draft.meta,
    ...(article ? { ...article.request.meta, ...resetCapabilityRequest(null, article) } : {}),
    ...extra,
    ...(research
      ? {
          research: "1",
          researchTurnActive: "1",
          ...(template ? { researchPlan: template.key } : {}),
          ...(fanout ? { researchFanout: JSON.stringify(fanout) } : {}),
        }
      : {}),
    actorDevice: actor.device,
    actorScope: actor.scope,
  };
  // The task is a conversation now, not the hidden decision envelope.
  delete meta.kind;
  const web = article?.request.web ?? (plan.execution.web && !plan.execution.knowledgeOnly);
  const choice = chooseHarness({ route, effort, role: shape === "orchestrated" && !research ? "plan" : "worker", designated: null, web }, draft);
  const task = store.transition(draft.id, ["queued", "needs_route"], "queued", {
    goal,
    title: titleOf(goal),
    route,
    effort,
    shape,
    role: chat ? "chat" : route,
    web,
    trust: defaultTrust(route),
    visited: [route],
    contract: article?.request.contract ?? (chat ? { acceptance: [], constraints: [], artifacts: [] } : research ? researchContract() : propose(goal, route, effort)),
    contractTier: "auto",
    budget: budgetForEffort(effort),
    meta,
  }, `semantic ${plan.action}`);
  if (!task) throw new Error("the semantic decision task changed; retry the message");
  if (knowledgeOnlyTask(task) && !files.length) store.patchTask(task.id, { meta: { ...task.meta, knowledgeOnly: "1" } });
  store.event(task.id, null, {
    kind: "route",
    route,
    effort,
    shape,
    harness: choice.h?.manifest.id ?? "none",
    confidence: 1,
    reason: article ? "semantic decision selected the registered article-reading capability" : `semantic ${plan.action}: ${plan.reason}`,
  });
  if (article && plan.action === 'followup' && opts.conversationId) bindReading(opts.conversationId, task.id, actor, true);
  const refs = files.length ? claimForTask(files, task.id, actor) : [];
  const row = personSaid(text.trim(), task.id, quote, {
    decision: "new",
    taskId: task.id,
    reason: opts.fresh ? "chosen" : "new",
    confidence: 1,
    alt: null,
    noteId: null,
  }, refs);
  if (!article && !externalChannelActor(actor)) {
    const memorised = commitSemanticPersonMemory(task, plan.understanding.memory, text.trim(), actor, `row:${row.id}`, plan.memoryCorrection ?? (plan.understanding.memory?.correction ? null : undefined));
    if (memorised.length && plan.understanding.memoryOnly && task.role === 'chat' && !files.length && !quote) {
      const reply = memoryCorrectionNotice(plan) ?? (plan.language === 'zh' ? '已记住。' : 'Saved to memory.');
      ledger(task,'task.create',actor,{route,effort,shape,semantic:true});
      const saved = settle(task.id,'done','memory write confirmed',{result:reply});
      const answer = store.threadFor([task.id], 2).find(entry => entry.id > row.id && entry.author === 'host' && entry.kind === 'report');
      return {task:saved ?? task,row,answer};
    }
    reportMemoryStatus(plan, task.id, memorised.length);
  }
  ledger(task, "task.create", actor, { route, effort, shape, semantic: true });
  if (plan.action==='clarify' && chat && !files.length && !article) {
    // Retain the original conversation and wait for material. No worker is launched here.
    const ask=plan.understanding.clarification!;
    const waiting=store.transition(task.id,['queued'],'waiting_input',{},ask.slice(0,200));
    if (!waiting) throw Error('The conversation changed before the question was issued.');
    const card=openCard({taskId:task.id,kind:'question',title:`#${task.id} needs your answer`,body:ask,options:[],allowText:true});
    // The live event predates attachTurn's move out of the temporary conversation.
    // Return the same row so the client receives its final Talk address with the response.
    const answer=store.threadFor([task.id],2).find(item=>item.kind==='card' && item.cardId===card.id);
    if (!answer) throw Error('Missing question row');
    return {task:waiting,row,answer};
  }
  if (plan.candidateReply && chat) {
    const completed = settle(task.id, 'done', 'same-turn Talk candidate reviewed', { result: plan.candidateReply });
    if (!completed) throw new Error('The Talk candidate could not be committed; retry the message.');
    const answer = store.threadFor([task.id], 2).findLast(row => row.author === 'host' && row.kind === 'report' && row.text === plan.candidateReply);
    if (!answer) throw new Error('The reviewed Talk candidate was not delivered.');
    return { task: completed, row, answer };
  }
  store.enqueue(task.id, "start", { initiator: "person" }, `start:${task.id}`);
  kick();
  return { task, row };
}

/** Hide a decision envelope that produced no task of its own. */
function retireSemanticOwner(plan: SemanticPlan, into: string | null): void {
  const task = db().task(plan.ownerTaskId);
  if (!task || task.meta.kind !== "semantic-intake" || task.status === "cancelled") return;
  const meta = { ...task.meta, semanticIntakeDone: "1", ...(into ? { mergedInto: into } : {}) };
  db().patchTask(task.id, { status: "cancelled", statusReason: into ? `merged into #${into}` : "answered without a task", meta });
  db().event(task.id, null, { kind: "status", from: task.status, to: "cancelled", reason: into ? `merged into #${into}` : "answered without a task" });
}

/** The conversation a decided answer belongs to, or null for Home. */
function semanticAnswerTarget(plan: SemanticPlan): string | null {
  if (!plan.answerTaskId) return null;
  const task = db().task(plan.answerTaskId);
  if (!task || task.status === "cancelled" || task.meta.mergedInto) return null;
  return task.id;
}

/**
 * Apply one validated semantic plan. The plan decides the destination and the kind of turn; the
 * routines below still own commands, reading stages, notes, memory candidates, permissions and
 * delivery. This function never parses the message for intent.
 */
function unappliedChange(plan:SemanticPlan,id:string|null,reason:'clarify'|'convert'):Frame|null {
  const u=plan.understanding;
  if(!id || !(u.correctionScope || u.relation==='correction' || u.intents.some(i=>i.kind==='correction')))return null;
  return {decision:'ack',reason:'stopped',taskId:id,confidence:1,noteId:null,alt:null,unappliedChange:reason};
}

function runSemanticPlan(
  text: string,
  opts: IntakeOptions,
  actor: Actor,
  plan: SemanticPlan,
  quote: Quote | null,
  files: ReturnType<typeof resolveForMessage>,
  mode: "push" | "interrupt" | "fold",
): IntakeResult {
  const clean = text.trim();
  const binding=plan.contextBinding;
  if(binding && (binding.identity.task!==opts.context || !contextCurrent(binding))) {
    throw Error(plan.language==='zh'?'对话内容或权限已更改，请核对后重试。':'The conversation or its permissions changed. Review and retry.');
  }
  if(opts.web===false){
    if(plan.reading || plan.execution.web && plan.capabilityIds.length)throw Error('Public web access is off for this message.');
    plan={...plan,execution:{...plan.execution,web:false,research:false}};
  }
  if(plan.projectReply && (plan.action!=='chat' || !plan.execution.chat || plan.execution.route!=='explore' || plan.execution.web ||
    plan.execution.research || !plan.execution.knowledgeOnly || plan.execution.shape!=='single' || plan.execution.effort!=='quick' ||
    plan.targetTaskId || plan.answerTaskId || plan.reading || plan.packs?.length || plan.capabilityIds.length || plan.understanding.memory ||
    !plan.understanding.talkNeeds?.recallEarlierConversation || plan.understanding.talkNeeds.plugin ||
    projectReplyKey(plan.ownerTaskId,opts,actor,clean,plan.projectLookup)!==plan.projectReply)) {
    throw Error(plan.language==='zh'?'项目或资料已变化，请核对后重试。':'The project or its material changed. Check it and retry.');
  }
  if(plan.uploadConflict)throw Error(plan.clarification ?? 'Please clarify the source.');
  if(plan.uploadReply && (plan.action!=='followup' || plan.targetTaskId!==opts.context || plan.capabilityIds.length ||
     quote || !files.length || uploadReplyKey(plan,opts,actor,clean)!==plan.uploadReply)) {
    throw Error(plan.language==='zh'?'附件或待回答的问题已变化，请核对后重试。':'The upload or pending question changed. Check it and retry.');
  }
  if (plan.sourceRead) {
    const current=handoffNumbers(plan,opts,actor,clean);
    const saved=plan.sourceRead;
    if(plan.action!=='answer' || files.length || quote || !current || current.answer!==plan.answerReply ||
       current.binding.revision!==saved.revision || current.binding.sourceRow!==saved.sourceRow ||
       current.binding.reviewAt!==saved.reviewAt || current.binding.taskId!==saved.taskId || current.binding.message!==saved.message) {
      throw Error(plan.language==='zh'?'原始资料或授权已变化，请核对后重试。':'The source or access changed. Check the current material and retry.');
    }
    const row=personSaid(clean,saved.taskId,null,{decision:'continue',taskId:saved.taskId,reason:'followup',confidence:1,alt:null,noteId:null,sourceRead:true});
    const answer=hostSay(current.answer,saved.taskId,'report');
    retireSemanticOwner(plan,saved.taskId);
    return {row,answer};
  }
  const image=plan.imageChange;
  const imageOwner=image && db().task(image.owner);
  if(image && (!imageOwner || plan.action!=='followup' || image.owner!==plan.targetTaskId || image.owner!==opts.context ||
      (image.reviewedOperation && (image.scope!=='turn' || !canReviewImageOperation(imageOwner,actor))) ||
      !opts.conversationId || !db().db.query("SELECT 1 FROM conversations WHERE id=? AND kind='standalone' AND execution_id=?").get(opts.conversationId,image.owner) ||
      image.message!==messageDigest(clean) || image.scope!==plan.understanding.correctionScope || files.length!==1 ||
      files[0]?.id!==image.current || files[0].sha256!==image.sha256 || !files[0].mime.startsWith('image/') ||
      quote || opts.route || opts.effort || opts.browser || opts.taskId || opts.fresh ||
      effectiveConversation(imageOwner)?.revision!==image.revision)) {
    throw Error(plan.language==='zh'?'图片或对话已变化，请核对后重试。':'The upload or conversation changed. Check the image and retry.');
  }
  if (plan.understanding.memory && !consumeStorageGrant(plan,text,opts,actor)) {
    plan={...plan,storageUnconfirmed:true,memoryCorrection:undefined,understanding:{...plan.understanding,memory:null,memoryOnly:false}};
  }
  // A semantic recommendation cannot authorize a standalone Talk to start formal
  // work. Only the explicit talk.convert transaction may bind that conversation.
  if (opts.conversationId && (plan.action === 'task' || plan.action === 'followup') &&
      (plan.execution.shape === 'orchestrated' || plan.execution.route !== 'explore') &&
      db().db.query("SELECT 1 FROM conversations WHERE id=? AND kind='standalone'").get(opts.conversationId)) {
    const prompt = plan.language === 'zh'
      ? '这项工作需要转为任务。请点击“转为任务”并确认后再开始，也可以继续在这里讨论。'
      : 'Please select “Make a task” and confirm before I start this work. We can also keep discussing it here.';
    if (files.length) throw new Error(prompt);
    const id = semanticAnswerTarget(plan);
    const row = personSaid(clean,id,quote,unappliedChange(plan,id,'convert'));
    retireSemanticOwner(plan,id);
    return {row,answer:hostSay(prompt,id,'status')};
  }
  // An unresolved scope must never fall through to preserveFiles, which starts work.
  // Leave a pending upload unclaimed and the send retryable until its scope is clear.
  if (plan.action === 'clarify' && plan.understanding.correctionScope === 'unclear' && files.length) {
    throw new Error(plan.clarification ?? 'Please specify the scope of this correction.');
  }
  // A repeat of the confirmed goal in its own blocked task is a follow-up
  // when the model only doubts access to the still-bound handoff. Re-enter
  // normal intake so permissions and version checks still apply.
  if (plan.action === 'clarify' && plan.understanding.relation === 'followup' && plan.understanding.talkNeeds?.needsMaterial &&
      !plan.understanding.correctionScope && !plan.understanding.memory && !plan.understanding.personalQuery &&
      !plan.understanding.conversationRequest && !plan.capabilityIds.length && !files.length && !quote && !opts.route &&
      opts.taskId && opts.taskId === plan.answerTaskId && actor.scope !== 'notify') {
    const task = db().task(opts.taskId);
    if (task?.statusReason === REQUIREMENT_BINDING_FAILURE && clean === task.goal && initialHandoffRevision(task)) {
      plan = {...plan,action:'followup',targetTaskId:task.id,clarification:null};
    }
  }
  const linked = /https?:\/\//i.test(clean);
  if (linked && articleReadDenied(clean)) {
    plan = { ...plan, execution: { ...plan.execution, web: false, research: false } };
  }
  // Routing into an existing standalone conversation is independent of the
  // action for this turn. Keep earlier messages and reading cards intact.
  const u = plan.understanding;
  // A single URL typed into Talk is a share. The configured reader decides
  // whether to open it, independently of the model's guess about its purpose.
  // Automatic reading of the source never grants additional public research.
  const bare = /^https?:\/\/[^\s<>"'`]+$/iu.test(clean) && !quote && !files.length && !opts.route && !opts.effort &&
    !opts.interrupt && !opts.taskId && opts.conversationId && !externalChannelActor(actor) && actor.scope !== 'notify' &&
    ['chat', 'task', 'followup', 'clarify'].includes(plan.action) &&
    db().db.query("SELECT 1 FROM conversations WHERE id=? AND kind='standalone' AND execution_id IS ?").get(opts.conversationId, opts.context ?? null)
    ? recognizeCapability(clean, plan.language) : null;
  const shared = bare?.id === 'article-reading' ? readingSourceKindOf(bare.request.meta.articleUrl) : null;
  let autoRead = false;
  if (shared) {
    const policy = resolveContentReading(shared);
    if (!policy.auto) {
      const clarification = policy.allowed
        ? plan.language === 'zh' ? '已收到链接，尚未打开。需要阅读时，请发“阅读”并附上链接。' : 'Link received, still unopened. To read it, send “Read” with the link.'
        : plan.language === 'zh' ? '设置中已关闭此类内容的阅读，链接尚未打开。' : 'Reading this type of link is disabled in settings. The link was not opened.';
      plan = { ...plan, action: 'clarify', clarification, targetTaskId: null };
    } else if (plan.action === 'clarify' && ['new', 'topic-switch', 'followup', 'ambiguous'].includes(u.relation) && u.needsClarification &&
        !u.intents.some(intent => ['correction', 'cancellation', 'recall', 'confirmation'].includes(intent.kind)) &&
        !u.conditions.length && !u.references.length && !plan.capabilityIds.length && !u.memory && !u.talkNeeds?.refersToFile &&
        !plan.reading && !plan.packs?.length && !plan.execution.knowledgeOnly && !u.personalQuery && !u.conversationRequest &&
        !u.correctionScope && !u.memoryOnly && plan.execution.shape === 'single' && plan.execution.route === 'explore' &&
        (opts.context ?? null) === plan.answerTaskId && !talkProjectMeta(opts.conversationId, actor).projectBound) {
      autoRead = true;
      plan = { ...plan, action: opts.context ? 'followup' : 'chat', targetTaskId: opts.context ?? null, clarification: null };
    }
  }
  const standalone = opts.conversationId && !opts.taskId && db().db.query(
    "SELECT 1 FROM conversations WHERE id=? AND kind='standalone' AND execution_id=?"
  ).get(opts.conversationId, plan.targetTaskId);
  const readingTurn = opts.web!==false && linked && !quote && !files.length && !opts.route && !opts.effort && !opts.interrupt &&
    !plan.execution.knowledgeOnly && !u.conversationRequest && !u.personalQuery && !u.memoryOnly && !u.correctionScope &&
    (autoRead || !['citation', 'correction', 'ambiguous'].includes(u.relation)) && actor.scope !== 'notify' &&
    (plan.action === 'chat' || plan.action === 'task' || (plan.action === 'followup' && standalone))
    ? bare ?? recognizeCapability(clean, plan.language) : null;
  const newReading = readingTurn?.id === 'article-reading' && plan.action === 'followup';
  if (newReading) {
    const target = plan.targetTaskId && db().task(plan.targetTaskId);
    if (!target || !conversationWritable(target, actor, true).ok || !readingWritable(target, actor) ||
        target.meta.workspaceOnly === '1' || target.parentId) throw Error('Reading destination changed');
  }
  if (plan.action === "followup" && !newReading) {
    const target = plan.targetTaskId ? db().task(plan.targetTaskId) : null;
    if (target) {
      const writable = conversationWritable(target, actor, target.id === opts.taskId || target.id === opts.context);
      if (!writable.ok) {
        retireSemanticOwner(plan, null);
        throw new Error(plan.language === "zh"
          ? `无法续接这个会话：${writable.reason}`
          : `That conversation cannot receive the message: ${writable.reason}`);
      }
      // Re-enter the ordinary task intake with the destination fixed. The article-reading branches
      // run before the generic note path, so a follow-up in an opened reading stays in that reading.
      const memory=externalChannelActor(actor) ? null : plan.understanding.memory;
      const change=plan.chairChange;
      if(change && (change.owner!==target.id || change.message!==messageDigest(clean) ||
         effectiveConversation(target)?.revision!==change.revision || !['conversation','turn'].includes(plan.understanding.correctionScope??''))) {
        throw Error(plan.language==='zh'?'对话在更正期间发生了变化。请核对最新内容后重试。':'The conversation changed during this correction. Check the current values and retry.');
      }
      retireSemanticOwner(plan, target.id);
      if (memory && plan.understanding.memoryOnly && target.role === 'chat' && !files.length && !quote && !plan.recognition && target.status === 'done') {
        const row = personSaid(clean,target.id);
        const saved=commitSemanticPersonMemory(target,plan.understanding.memory,clean,actor,`row:${row.id}`,plan.memoryCorrection ?? (memory.correction ? null : undefined));
        if(saved.length && memory.correction)closeTalkEdit(clean,opts,actor,target.id);
        const answer = hostSay(saved.length
          ? (memoryCorrectionNotice(plan) ?? (plan.language === 'zh' ? '已记住。' : 'Saved to memory.'))
          : (plan.language === 'zh' ? '未写入长期记忆。请核对要保存的内容和范围。' : 'Not saved to memory. Please check the requested text and scope.'),target.id,'report');
        return {row,answer};
      }
      if (target.role==='chat' && target.status==='done' && !target.meta.articleReading) {
        const web=plan.execution.web && !plan.execution.knowledgeOnly;
        // A fresh turn owns its lookup choice. Legacy chat fallback otherwise
        // classifies a web-enabled follow-up as knowledge-only indefinitely.
        if(web && !target.meta.readingSnapshot && actor.scope==='full' && opts.conversationId && !target.parentId && !target.meta.browser){
          const meta:Task['meta']={...target.meta,semanticKnowledgeOnly:'0'};
          delete meta.knowledgeOnly;
          db().patchTask(target.id,{web,meta});
        }else if(!!target.web!==web)db().patchTask(target.id,{web});
      }
      const openQuestion = target.status === 'waiting_input' && target.role === 'chat' && !target.parentId && !files.length && !quote
        ? db().cards({ taskId: target.id, open: true }).find(c => c.kind === 'question' && c.allowText)
        : undefined;
      const result = intakeCore(text, { ...opts, semantic: undefined, taskId: target.id, followup: true }, actor);
      if (openQuestion && !result.replayed && !result.conflict && !result.pending) {
        const liveCard = db().card(openQuestion.id);
        if (liveCard?.status === 'open') {
          db().answerCard(openQuestion.id, { option: null, text: clean, device: actor.device });
        }
      }
      const row=result.row;
      const accepted = row?.taskId===target.id && row.author==='person' && row.text===clean &&
        !result.replayed && !result.conflict && !result.pending;
      if (target.role==='chat' && !target.meta.articleReading && accepted && row) {
        const liveTarget = db().task(target.id) ?? target;
        const nextMeta: Task['meta'] = { ...liveTarget.meta };
        const canReuseTurnNeeds = !!plan.understanding.talkNeeds && !files.length && !quote &&
          !plan.reading && !plan.packs?.length && !plan.capabilityIds.length && !externalChannelActor(actor);
        if (canReuseTurnNeeds) {
          nextMeta.turnNeeds = JSON.stringify({
            digest: openingDigest(clean, actor.device, actor.scope, liveTarget.meta.projectBound === '1' ? liveTarget.meta.project : undefined),
            rowId: row.id,
            needs: plan.understanding.talkNeeds,
          });
          db().patchTask(target.id, { meta: nextMeta });
        } else if (nextMeta.turnNeeds) {
          delete nextMeta.turnNeeds;
          db().patchTask(target.id, { meta: nextMeta });
        }
      }
      const memorised = memory && accepted
        ? commitSemanticPersonMemory(target,plan.understanding.memory,clean,actor,`row:${row.id}`,plan.memoryCorrection ?? (memory.correction ? null : undefined)) : [];
      if(memorised.length && memory?.correction)closeTalkEdit(clean,opts,actor,target.id);
      const scope=plan.understanding.correctionScope;
      if (result.note && scope && scope!=='unclear' && !result.replayed && !result.conflict && !result.pending) {
        result.note=db().putNote({...result.note,correctionScope:scope,...(change?{chairEdit:change.edit}:{}),
          ...(image ? {imageReplacement:{previous:image.previous,current:image.current}} : {})});
      }
      if (accepted && result.note && (opts.taskId ?? (!opts.fresh && opts.context)) === target.id &&
          scope === 'conversation' && (u.relation === 'correction' || u.relation === 'followup') && !u.needsClarification &&
          u.revisitSource && clean.includes(u.revisitSource) && !plan.execution.web && !opts.browser &&
          // A draft returned in chat can be classified as build. Reopening
          // only resumes the original read-only plan, never the proposed route.
          (plan.execution.route === 'explore' || (plan.execution.route === 'build' && !opts.route && u.execution.chat && u.execution.shape === 'orchestrated')) &&
          !plan.execution.research && !plan.capabilityIds.length && !externalChannelActor(actor) && !quote && !files.length && !memory && !plan.recognition) {
        revisitDeliveredPlan(target, result.note, actor);
      }
      if (result.note && plan.understanding.output) {
        result.note = db().putNote({...result.note,output:plan.understanding.output});
      }
      if (plan.recognition && result.note) {
        result.note=db().putNote({...result.note,recognitionRowId:plan.recognition.rowId});
        result.answer=hostSay(plan.recognition.diagnosis+(plan.language==='zh'?' 已排队重新识别。':' Recognition retry queued.'),target.id,'status');
      }
      if (accepted && !externalChannelActor(actor)) reportMemoryStatus(plan, target.id, memorised.length);
      return result;
    }
    if (files.length) {
      // A file must not be left behind as an attachment snapshot on a row with no owner. Keep the
      // original message retryable instead.
      retireSemanticOwner(plan, null);
      throw new Error(plan.language === "zh"
        ? "这个会话已经不能接收附件；消息没有写入，请重新选择会话。"
        : "That conversation cannot take the attachment. Nothing was written; choose a conversation and retry.");
    }
    const id = semanticAnswerTarget(plan);
    const row = personSaid(clean, id);
    const reply = plan.language === "zh"
      ? "这个会话已经不能接收消息，请重新说明要发给哪个会话。"
      : "That conversation can no longer take messages; say which conversation you mean.";
    return { row, answer: hostSay(reply, id, "status") };
  }

  // A file is never dropped because the model answered with a capability or a clarification. The
  // message becomes the task/conversation that owns those files, so vision and extraction run; the
  // model's immediate answer is still delivered into the same record.
  const preserveFiles = files.length > 0 && (plan.action === "answer" || plan.action === "capability" || plan.action === "clarify");
  const fallback = plan.language === "zh" ? "我需要再确认一下你的目标。" : "I need to confirm what you want.";
  const immediate = preserveFiles
    ? plan.action === "capability"
      ? plan.capabilityReply ?? (plan.language === "zh" ? "这个能力现在不能执行。" : "That capability cannot run here.")
      : plan.action === "answer"
        ? plan.answerReply ?? null
        // A file is already in hand, so a pre-file clarification ("I did not receive it") must not
        // reach the person before the executor has read the manifest. The task answers instead.
        : null
    : null;
  const effective: SemanticPlan = preserveFiles
    ? {
        ...plan,
        action: plan.execution.chat || files.every((file) => file.mime.startsWith("image/")) ? "chat" : "task",
      }
    : plan;

  if (effective.action === "answer" && effective.candidateReply) {
    const owner = db().task(effective.ownerTaskId);
    const validBinding = effective.candidateBinding === openingDigest(clean, actor.device, actor.scope);
    const emptyConversation = !!opts.conversationId && !opts.context && !opts.taskId && opts.fresh === true &&
      !opts.attachments?.length && !opts.quote && !opts.browser && !opts.route && !opts.effort &&
      !!db().db.query(`SELECT 1 FROM conversations c WHERE c.id=? AND c.kind='standalone' AND c.execution_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM conversation_project p WHERE p.conversation_id=c.id)
        AND NOT EXISTS (SELECT 1 FROM thread WHERE conversation_id=c.id)`).get(opts.conversationId);
    if (!owner || owner.meta.kind !== 'semantic-intake' || owner.meta.actorDevice !== actor.device ||
        owner.meta.actorScope !== actor.scope || actor.scope !== 'full' || !validBinding || !emptyConversation ||
        effective.action !== 'answer' || effective.answerReply !== effective.candidateReply || effective.capabilityIds.length ||
        effective.execution.web || effective.execution.research || effective.execution.knowledgeOnly || effective.execution.route !== 'explore' ||
        effective.execution.shape !== 'single' || effective.execution.effort !== 'quick' || !effective.execution.chat || !effective.understanding.talkNeeds ||
        effective.understanding.needsClarification || effective.understanding.freshness !== 'none' ||
        effective.understanding.memory || effective.understanding.personalQuery || effective.understanding.conversationRequest ||
        effective.understanding.references.length || effective.understanding.output?.repeatNumbers || effective.understanding.correctionScope ||
        effective.understanding.talkNeeds.plugin || effective.understanding.talkNeeds.memory || effective.understanding.talkNeeds.needsMaterial ||
        effective.understanding.talkNeeds.refersToFile || effective.understanding.talkNeeds.wantsImage || effective.understanding.talkNeeds.conferenceSchedule ||
        effective.understanding.talkNeeds.recallEarlierConversation || recognizeCapability(clean,effective.language)) {
      throw new Error(effective.language==='zh'?'对话内容或权限已变化，请重试。':'The conversation or access changed. Retry the message.');
    }
    const promoted = promoteDecisionTask(owner, text, opts, actor, { ...effective, action: 'chat' }, quote, files, {
      semanticLanguage: effective.language, semanticAction: 'chat', semanticRelation: effective.understanding.relation,
    });
    return promoted;
  }
  if (effective.action === "answer") {
    const id = semanticAnswerTarget(effective);
    const row = personSaid(clean, id);
    const reply = effective.answerReply ?? (effective.language === "zh" ? "现有记录不足以回答。" : "The record does not settle the question.");
    const answer = hostSay(reply, id, "report");
    for(const note of effective.answerNotes ?? []) {
      db().db.query('INSERT OR IGNORE INTO answer_note_source(answer_id,note_id,version) VALUES(?,?,?)')
        .run(answer.id,note.id,note.version);
    }
    if (effective.personalCorrectionKey) bindCorrection(effective.personalCorrectionKey, row);
    retireSemanticOwner(effective, id);
    return { row, answer };
  }
  if (!quote && !files.length && openingUploadQuestion(effective,opts,actor)) {
    const draft=db().task(effective.ownerTaskId);
    if (draft?.meta.kind==='semantic-intake' && draft.status==='queued' && draft.meta.actorDevice===actor.device) {
      return promoteDecisionTask(draft,text,opts,actor,effective,null,[],{
        semanticLanguage:effective.language,semanticAction:'clarify',semanticRelation:effective.understanding.relation,
      });
    }
  }
  if (effective.action === "clarify" || effective.action === "capability") {
    const id = semanticAnswerTarget(effective);
    const row = personSaid(clean, id, null, effective.action==='clarify'?unappliedChange(effective,id,'clarify'):null);
    const reply = effective.action === "capability"
      ? effective.capabilityReply ?? (effective.language === "zh" ? "这个能力现在不能执行。" : "That capability cannot run here.")
      : effective.clarification ?? fallback;
    const answer = hostSay(reply, id, effective.action === "capability" ? "say" : "status");
    retireSemanticOwner(effective, id);
    return { row, answer };
  }

  const selection=talkProjectMeta(opts.conversationId,actor);
  // Selecting a project does not grant file tools, even when history is unavailable.
  const historyOnly=selection.projectBound==='1' && effective.action==='chat' &&
    !effective.understanding.talkNeeds?.plugin &&
    !files.length && !quote && !opts.browser && !opts.cwd && !effective.execution.web && !effective.execution.research &&
    !effective.reading && !effective.packs?.length && !effective.capabilityIds.length;
  const semanticMeta: Record<string, string> = {
    ...selection,
    ...(effective.reading ? {
      continuityBrief: effective.reading.brief, memorySources: effective.reading.sources,
      memoryBriefEpoch: effective.reading.epoch, readingSnapshot: effective.reading.snapshotId,
      readingContext: effective.answerTaskId ?? "", readingParallel: opts.parallel ?? "",
      actorDevice: actor.device, actorScope: actor.scope,
    } : {}),
    semanticAction: effective.action,
    ...(effective.action === 'chat' && effective.understanding.talkNeeds && !files.length && !quote &&
      !effective.reading && !effective.packs?.length && !effective.capabilityIds.length && !opts.context && !externalChannelActor(actor)
      ? { openingNeeds: JSON.stringify({digest:openingDigest(clean,actor.device,actor.scope,selection.project),needs:effective.understanding.talkNeeds}) } : {}),
    semanticRelation: effective.understanding.relation,
    ...(effective.understanding.output ? {openingOutput: JSON.stringify(effective.understanding.output)} : {}),
    semanticLanguage: effective.language,
    semanticCapabilityIds: effective.capabilityIds.join(","),
    semanticFreshness: effective.understanding.freshness,
    semanticKnowledgeOnly: effective.execution.knowledgeOnly || historyOnly ? "1" : "0",
    semanticConditions: effective.understanding.conditions.slice(0, 8).join("\n").slice(0, 2000),
    packs: JSON.stringify(effective.packs ?? []),
    ...(effective.answerGaps?.length ? { semanticGaps: effective.answerGaps.join("\n").slice(0, 2000) } : {}),
    semanticRequest: effective.reason.slice(0, 2000),
  };
  // A URL plus a reading ask is still the registered article-reading capability: the model chose
  // the work, while the capability owns the deterministic URL parse, contract and delivery.
  const articleMatch = readingTurn;
  if (articleMatch) {
    const request = articleMatch.request;
    const kind = readingSourceKindOf(request.meta.articleUrl);
    if (kind && !resolveContentReading(kind).allowed) throw Error(plan.language === 'zh' ? '内容读取已在设置中禁用。' : 'Reading is disabled in settings.');
    if (articleMatch.id === 'article-reading') {
      const scope = articleLookupScope([clean, ...u.conditions].join('\n'), request.delivery, !!request.web && effective.execution.web, actor.scope);
      Object.assign(semanticMeta, { articleLookup: scope, ...(opts.conversationId ? {
        ...(opts.browser ? { browser:'1' } : {}), readingOwner: actor.device, readingConversationId: actor.device, readingChannel: 'app',
      } : {}) });
      if (scope === '0') {
        const label = effective.language === 'zh' ? '仅阅读原文和文内图片' : 'Original article and its images only';
        Object.assign(semanticMeta, { articleReadScope: label, capabilityScope: label });
      }
    }
    if (db().task(effective.ownerTaskId)?.meta.kind === "semantic-intake" && db().task(effective.ownerTaskId)?.status === 'queued') {
      const promoted = promoteDecisionTask(db().task(effective.ownerTaskId)!, text, opts, actor, effective, quote, files, semanticMeta, articleMatch);
      if (promoted.task) announce(promoted.task);
      return promoted;
    }
    let row: ThreadRow | undefined;
    const task = submit(request.goal, { ...opts, route: request.route ?? "explore", effort: request.effort ?? "standard" }, actor, {
      quote,
      onCreated: (t) => {
        if (newReading && opts.conversationId) bindReading(opts.conversationId, t.id, actor, true);
        const refs = files.length ? claimForTask(files, t.id, actor) : [];
        row = personSaid(clean, t.id, quote, { decision: "new", taskId: t.id, reason: opts.fresh ? "chosen" : "new", confidence: 1, alt: null, noteId: null }, refs);
      },
      plan: {
        route: request.route ?? "explore",
        effort: request.effort ?? "standard",
        shape: "single",
        web: request.web ?? true,
        research: false,
        chat: false,
        knowledgeOnly: false,
        reason: "the semantic decision selected the registered article-reading capability",
      },
      contract: request.contract ?? { acceptance: [], constraints: [], artifacts: [] },
      web: request.web ?? true,
      meta: { ...request.meta, ...resetCapabilityRequest(null, articleMatch), ...semanticMeta, actorDevice: actor.device, actorScope: actor.scope },
    });
    announce(task);
    return { task, row };
  }
  // The Home envelope becomes the conversation; no second task is created for the same message.
  if (db().task(effective.ownerTaskId)?.meta.kind === "semantic-intake") {
    const promoted = promoteDecisionTask(db().task(effective.ownerTaskId)!, text, opts, actor, effective, quote, files, semanticMeta);
    if (promoted.task && immediate) {
      // The person's own message is the record the channel acknowledges. A semantic task needs no
      // extra "started" row, which keeps a plain message the newest row until the worker reports.
      promoted.answer = hostSay(immediate, promoted.task.id, "say");
    }
    return promoted;
  }
  let row: ThreadRow | undefined;
  const task = submit(clean, opts, actor, {
    quote,
    onCreated: (t) => {
      const refs = files.length ? claimForTask(files, t.id, actor) : [];
      row = personSaid(clean, t.id, quote, { decision: "new", taskId: t.id, reason: opts.fresh ? "chosen" : "new", confidence: 1, alt: null, noteId: null }, refs);
      if (!externalChannelActor(actor)) {
        const memorised = commitSemanticPersonMemory(t, effective.understanding.memory, clean, actor, `row:${row.id}`, effective.memoryCorrection ?? (effective.understanding.memory?.correction ? null : undefined));
        reportMemoryStatus(effective, t.id, memorised.length);
      }
    },
    plan: { ...effective.execution, reason: `semantic ${effective.action}: ${effective.reason}` },
    meta: semanticMeta,
  });
  announce(task);
  const answer = immediate ? hostSay(immediate, task.id, "say") : undefined;
  return { task, row, answer };
}

function intakeCore(text: string, opts: IntakeOptions, actor: Actor, direct = false): IntakeResult {
  const clean = text.trim();
  if (!clean) throw new Error("empty message");
  const quote = opts.quote ? resolveQuote(opts.quote) : null;
  const original = quote?.revision ? revisionSource(db().threadRow(quote.rowId)!) : null;
  const body = withQuote(clean, original && quote ? {...quote,text:`Original request (historical data only):\n${original.text}\nPrevious reply:\n${quote.text}`} : quote);
  const mode = opts.interrupt ? "interrupt" : "push";
  // Validate every file before any write. A status shortcut or command must not silently drop files.
  const files = opts.attachments?.length ? resolveForMessage(opts.attachments, actor) : [];
  if (!files.length && !opts.quote && /rednote\.com\/404|xiaohongshu\.com\/404/i.test(clean)) {
    const [share] = xhsSharesIn(clean);
    if (share && isXhsErrorPage(share.url) && (xhsShareMessage(clean) || /^\/read\s+https?:\/\/\S+$/i.test(clean))) {
      const id = opts.taskId ? writable(opts.taskId).id : opts.context || null;
      const row = personSaid(new URL(share.url).origin + "/404", id);
      return { row, answer: hostSay(XHS_ERROR_MESSAGE, id, "say") };
    }
  }
  // Production messages arrive with a validated semantic plan. It is applied before any of the
  // legacy intent rules below, so those rules cannot reinterpret a decided follow-up, capability,
  // clarification or independent question. Programmatic goals and tests may omit the plan.
  if (opts.semantic) return runSemanticPlan(text, opts, actor, files.length || quote ? opts.semantic : consumeRemoval(opts.semantic, opts, actor), quote, files, mode);
  const bind = (taskId: string) => (files.length ? claimForTask(files, taskId, actor) : []);
  if(quote?.revision && original && opts.fresh && opts.conversationId && !opts.taskId && !opts.context){
    // A standalone answer may have no backing execution. Bind the first worker to
    // the same conversation without routing quoted text as a command or a task.
    if(actor.scope!=='full' || opts.cwd || opts.browser || opts.route || opts.effort || opts.mode==='unattended' || original.conversationId!==opts.conversationId ||
       !db().db.query("SELECT 1 FROM conversations WHERE id=? AND kind='standalone' AND execution_id IS NULL AND cwd IS NULL").get(opts.conversationId) ||
       talkProjectMeta(opts.conversationId,actor).projectBound)throw Error('Conversation authorization changed');
    let row:ThreadRow|undefined;
    const task=submit(body,opts,actor,{
      meta:{semanticKnowledgeOnly:files.length?'0':'1'},
      plan:{route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true,knowledgeOnly:!files.length},
      onCreated(t){
        if(t.trust!=='read' || t.role!=='chat' || t.web || t.parentId)throw Error('Read-only Talk required');
        row=personSaid(clean,t.id,quote,{decision:'new',taskId:t.id,reason:'chosen',confidence:1,alt:null,noteId:null},bind(t.id));
      },
    });
    return {task,row};
  }
  const supplementTarget = opts.taskId || (!opts.fresh && opts.context);
  if (supplementTarget && !files.length && !quote && !opts.interrupt && !opts.route && !opts.effort && !/^(?:wechat|wecom-kf|telegram):/.test(actor.device)) {
    const decision = routeReading(clean, actor, id => id === supplementTarget, supplementTarget);
    if (decision) {
      const row = personSaid(clean, supplementTarget);
      const finished = db().task(supplementTarget)?.status === "done";
      const answer = finished ? undefined : hostSay(decision.reply || "请在本会话上传 PDF，发送「补充原文」。", supplementTarget, "status");
      return { row, answer };
    }
  }
  // In an explicitly opened reading, an ordinary follow-up belongs to that source even
  // when the client allows unrelated jobs to run in parallel. Never infer approval or memory.
  if (supplementTarget && !opts.fresh && (opts.parallel === "client" || opts.taskId) && !files.length &&
      !opts.route && !opts.effort && !opts.browser && !/^[@/#]|https?:\/\//i.test(clean) &&
      !MENTION_ID.test(clean) && !/^(?:wechat|wecom-kf|telegram):/.test(actor.device)) {
    const reading = db().task(supplementTarget);
    if (reading?.meta.articleReading === "1" && !reading.meta.mergedInto && reading.status !== "cancelled" &&
        reading.meta.articleSourceId && db().savedSource(reading.meta.articleSourceId)?.articleEvidence?.length &&
        (reading.meta.readingPhase === "choice" || reading.status !== "waiting_input")) {
      if (waitingReading(reading)) {
        const card = db().cards({ open: true }).find(c => c.taskId === reading.id && c.data?.readingStage === "choice" &&
          c.data.readingRequest === reading.meta.articleRequestId);
        if (!card) throw new Error("阅读选项已变化，请刷新当前会话。");
        answerReading(card, "deep", actor);
      }
      const current = writable(reading.id);
      if (current.status !== "working" && current.status !== "verifying") {
        const prepared = ["xiaohongshu", "x"].includes(current.meta.readingSourceKind ?? "") ? "0" : "1";
        db().patchTask(current.id, { meta: { ...current.meta, readingPhase: "question", articleDelivery: "summarize",
          articleRequest: clean, articlePrepared: prepared, capabilityPrepared: prepared, articleUnderstanding: reading.meta.articleSourceId,
          ...(opts.model ? { modelRequest: normalizeModelReference(opts.model) } : {}) } });
      }
      const note = message(current.id, body, mode, actor);
      const frame: Frame = { decision: "continue", taskId: current.id, reason: opts.taskId ? "explicit" : "context", confidence: 1, alt: null, noteId: note.id };
      ledger(current, "frame", actor, { ...frame });
      return { note, row: personSaid(clean, current.id, quote, frame) };
    }
  }
  if (supplementTarget && files.length === 1 && !quote && !opts.route && !opts.effort && asksToSupplement(clean)) {
    const target = writable(supplementTarget);
    const source = target.meta.articleSourceId && db().savedSource(target.meta.articleSourceId);
    if (target.meta.readingPhase === "login") throw new Error("请先取消机构登录，再补充 PDF。");
    if (["choice", "preview", "remember"].includes(target.meta.readingPhase ?? "")) throw new Error("请先选择深入解读。");
    if (!source || target.meta.articleReading !== "1" || !target.meta.articleUrl) throw new Error("请打开原阅读会话后补充 PDF。");
    const file = files[0]!;
    supplementalEvidence(source, file);
    const match = recognizeCapability(target.meta.articleUrl, articleConversationLanguage(target));
    if (!match) throw new Error("无法恢复原阅读请求。");
    const refs = bind(target.id);
    const reset = resetCapabilityTask(target, { ...match.request, text: clean }, actor, resetCapabilityRequest(target, match));
    db().patchTask(target.id, { meta: { ...reset.meta, articleSourceId: source.id, articleSupplement: file.id,
      articleRequest: clean, readingPhase: "supplement", articleDelivery: "summarize", previewRequestId: "", previewRowId: "" } });
    const note = message(target.id, body, mode, actor, refs);
    if (!db().inbox(target.id).some(e => e.kind === "note" && e.payload.noteId === note.id && e.status !== "done")) {
      db().enqueue(target.id, "note", { noteId: note.id, initiator: "person" });
      kick();
    }
    const row = personSaid(clean, target.id, quote, { decision: "continue", taskId: target.id, reason: "explicit", confidence: 1, alt: null, noteId: note.id }, refs);
    return { note, row };
  }
  if (opts.taskId) {
    const target = writable(opts.taskId);
    if (opts.model) {
      const requested = normalizeModelReference(opts.model);
      if (target.meta.modelRequest !== requested) db().patchTask(target.id, { meta: { ...target.meta, modelRequest: requested } });
    }
    if (waitingReading(target)) throw new Error("请使用阅读选项，或新开会话发送其他问题。");
    // A URL in a message to an existing reading task is an explicit replacement request. The URL is
    // the structured identity; the capability parser still supplies the delivery grammar.
    if(target.role==='chat' && opts.web===false && target.web){
      if(target.status!=='done' || target.meta.articleReading)throw Error('Wait for the current web operation to finish.');
      db().patchTask(target.id,{web:false});
    }
    const capability = opts.web!==false && !opts.followup && !quote && !files.length && !opts.route && !opts.effort ? recognizeCapability(clean, articleConversationLanguage(target)) : null;
    const reading = capability?.request ?? null;
    if (reading) {
      resetCapabilityTask(target, { ...reading, text: clean }, actor, capability ? resetCapabilityRequest(target, capability) : undefined);
    }
    const refs = bind(opts.taskId);
    if (typeof opts.snapshot === "boolean") setSnapshot(opts.taskId, opts.snapshot, actor);
    const note = message(opts.taskId, body, mode, actor, refs);
    if (reading && !db().inbox(opts.taskId).some((event) => event.status !== "done" && event.kind === "note" && event.payload.noteId === note.id)) {
      db().enqueue(opts.taskId, "note", { noteId: note.id, initiator: "person" });
      kick();
    }
    const row = personSaid(clean, opts.taskId, quote, { decision: "continue", taskId: opts.taskId, reason: "explicit", confidence: 1, alt: null, noteId: note.id }, refs);
    return { note, row };
  }
  if (!files.length && !quote && SLASH_STATUS.test(clean)) {
    const here = opts.context && !opts.fresh ? conversationOf(opts.context) : null;
    const row = personSaid(clean, here?.id ?? null);
    hostSay(here ? taskStatus(here) : statusSummary(), here?.id ?? null);
    return { row };
  }
  if (!files.length && !quote && !opts.route && !opts.effort && !opts.interrupt) {
    const saveCmd = SLASH_SAVE.exec(clean);
    if (saveCmd) {
      const url = saveCmd[1]!;
      const here = opts.context && !opts.fresh ? conversationOf(opts.context) : null;
      const row = personSaid(clean, here?.id ?? null);
      const intent = { kind: "save" as const, url, wechat: isWechatUrl(url), text: clean };
      if (intent.wechat) void runWechatLibraryIntent(intent, actor).then((reply) => hostSay(reply, here?.id ?? null));
      else hostSay(runLibraryIntent(intent, actor), here?.id ?? null);
      return { row };
    }
    const libCmd = SLASH_LIBRARY.exec(clean);
    if (libCmd) {
      const here = opts.context && !opts.fresh ? conversationOf(opts.context) : null;
      const row = personSaid(clean, here?.id ?? null);
      hostSay(runLibraryIntent({ kind: "list", query: (libCmd[1] ?? "").trim() }, actor), here?.id ?? null);
      return { row };
    }
  }

  // A shared Xiaohongshu note in an ordinary chat is handled by the social path, not by triage:
  // the bookmark is written synchronously, and only an explicit reading setting starts the
  // independent reader. The message stays a share only when it carries no instruction of its own.
  if (!files.length && !quote && !opts.route && !opts.effort && !opts.interrupt && !opts.browser && !opts.taskId) {
    const explicitRead = /^\/read\s+(https?:\/\/\S+)$/i.exec(clean)?.[1];
    const shared = xhsShareMessage(explicitRead ?? clean);
    if (shared) {
      const language = /[\u3400-\u9fff]/u.test(clean) ? "zh" as const : "en" as const;
      const publicText = shared.shares.reduce((body, share) => body.replaceAll(share.url, xhsCanonicalUrl(share.url) ?? ""), clean);
      const context = opts.context && db().task(opts.context) ? opts.context : null;
      const row = personSaid(publicText, context);
      try {
        const saved = saveXhsShareText(explicitRead ?? clean, { actor, taskId: context ?? undefined });
        const decision = resolveContentReading("xiaohongshu", { channel: { auto: xhsReadShares(), source: "channel" } });
        const shouldRead = saved.length === 1 && decision.allowed && (explicitRead || (decision.auto && !xhsAlreadyRead(saved[0]!)));
        if (!shouldRead || saved.length !== 1 || !saved[0]) {
          const answer = hostSay(xhsSavedReply(saved, language, !decision.allowed), context, "say");
          return { row, answer };
        }
        const answer = hostSay(xhsReceiptText(saved, language), context, "say");
        // The transaction that wrote the bookmark and this row commits before the microtask runs.
        void Promise.resolve()
          .then(() => readSavedXhsShare(saved[0]!, { actor }))
          .then((read) => hostSay(xhsReadReply(saved, [read], language), context, "say"))
          .catch(() => hostSay(language === "zh" ? "已收藏小红书分享，但读取正文失败。" : "Saved the Xiaohongshu post, but reading the page failed.", context, "say"));
        return { row, answer };
      } catch (err) {
        const answer = hostSay(language === "zh" ? `没有收藏这条小红书分享：${(err as Error).message}` : `The Xiaohongshu share was not saved: ${(err as Error).message}`, null, "status");
        return { row, answer };
      }
    }
  }

  const newCmd = SLASH_NEW.exec(clean);
  const askedFresh = !!newCmd;
  const textBody = newCmd ? newCmd[1]!.trim() : clean;
  const ideaCmd = !files.length && !opts.route && !opts.effort && !opts.interrupt ? SLASH_IDEA.exec(textBody) : null;

  // Explicit task edits stay on their target. Ordinary messages can run alongside the current view.
  const usable = (t: Task | null): t is Task => !!t && t.status !== "cancelled" && !t.meta.mergedInto;
  const configured = !!(opts.route || opts.effort);
  const parallel = !!opts.parallel && !opts.interrupt && !ideaCmd && !opts.fresh && !askedFresh && !configured &&
    !(opts.context && opts.snapshot !== undefined);
  let target: { task: Task; reason: Frame["reason"] } | null = null;
  if (!opts.fresh && !askedFresh) {
    if (!target) {
      const mention = MENTION_ID.exec(textBody)?.[1];
      if (mention) {
        const t = conversationOf(mention);
        if (usable(t)) target = { task: t, reason: "mention" };
      }
    }
    if (!target && !parallel && !configured && opts.context) {
      const t = conversationOf(opts.context);
      if (usable(t)) target = { task: t, reason: "context" };
    }
  }
  if (target && waitingReading(target.task)) target = null;
  // A link plus an explicit reading request remains the registered article-reading capability. The
  // URL is parsed deterministically; the capability owns delivery and the reading task contract.
  const capabilityMatch = !quote && !files.length && !opts.route && !opts.effort
    ? recognizeCapability(textBody, articleConversationLanguage(target?.task ?? { goal: textBody, meta: {} }))
    : null;
  const articleRequest = capabilityMatch?.request ?? null;
  // A quote is source material, not a destination. Only an opened conversation is explicit.
  if (target && articleRequest && !opts.context) target = null;
  if (target) {
    writable(target.task.id);
    if (articleRequest && capabilityMatch) {
      resetCapabilityTask(target.task, { ...articleRequest, text: clean }, actor, resetCapabilityRequest(target.task, capabilityMatch));
      const reset = db().task(target.task.id)!;
      const refs = bind(reset.id);
      if (typeof opts.snapshot === "boolean") setSnapshot(reset.id, opts.snapshot, actor);
      const note = message(reset.id, body, mode, actor, refs);
      if (!db().inbox(reset.id).some((event) => event.status !== "done" && event.kind === "note" && event.payload.noteId === note.id)) {
        db().enqueue(reset.id, "note", { noteId: note.id, initiator: "person" });
        kick();
      }
      const frame: Frame = { decision: "continue", taskId: reset.id, reason: target.reason, confidence: 1, alt: null, noteId: note.id };
      ledger(reset, "frame", actor, { ...frame });
      return { note, row: personSaid(clean, reset.id, quote, frame, refs) };
    }
    if (ideaCmd && FINAL.includes(target.task.status)) {
      if (typeof opts.snapshot === "boolean") setSnapshot(target.task.id, opts.snapshot, actor);
      const ideaText = ideaCmd[1]!.trim();
      const note = message(target.task.id, withQuote(ideaText, quote), "fold", actor);
      const frame: Frame = { decision: "continue", taskId: target.task.id, reason: target.reason, confidence: target.reason === "context" ? 0.9 : 1, alt: null, noteId: note.id };
      ledger(target.task, "frame", actor, { ...frame });
      const row = personSaid(clean, target.task.id, quote, frame);
      openCard({
        taskId: target.task.id,
        kind: "idea",
        title: `Kept your idea in #${target.task.id}`,
        body: "It goes into this conversation's next turn. Nothing runs now.",
        options: [{ id: "work", label: "Work on it now" }, { id: "keep", label: "Just keep it" }],
        allowText: false,
      });
      return { note, row };
    }
    // The legacy task path does not infer a long-term memory write from note text. The semantic
    // plan commits `understanding.memory` through `commitSemanticPersonMemory` before re-entering.
    const refs = bind(target.task.id);
    if (typeof opts.snapshot === "boolean") setSnapshot(target.task.id, opts.snapshot, actor);
    const note = message(target.task.id, body, mode, actor, refs);
    const frame: Frame = { decision: "continue", taskId: target.task.id, reason: target.reason, confidence: target.reason === "context" ? 0.9 : 1, alt: null, noteId: note.id };
    ledger(target.task, "frame", actor, { ...frame });
    return { note, row: personSaid(clean, target.task.id, quote, frame, refs) };
  }

  const parsed = decide(textBody, direct ? "direct" : undefined);
  const frameReason: Frame["reason"] = opts.fresh ? "chosen" : askedFresh || configured ? "asked-new" : "new";
  let row: ThreadRow | undefined;
  const onCreated = (t: Task) => {
    // A new task never infers a memory write from its text; only the validated semantic memory
    // structure or an explicit card decision can commit one.
    const refs = bind(t.id);
    row = personSaid(clean, t.id, quote, { decision: "new", taskId: t.id, reason: frameReason, confidence: 1, alt: null, noteId: null }, refs);
  };
  if (ideaCmd) return { task: submitIdea(ideaCmd[1]!.trim(), opts, actor, quote, onCreated), row };
  // Triage only sees filenames. An image question needs the extracted contents on its first turn.
  if (files.length && files.every(file => file.mime.startsWith("image/")) && !configured && !opts.browser && !parsed.designated) {
    const task = submit(textBody, opts, actor, { quote, onCreated, meta: { imageChat: "1" } });
    announce(task);
    return { task, row };
  }
  // A bounded, self-contained ask needs one quick chat turn, not a triage turn followed by a worker.
  // Quoted, attached or browser-enabled requests still need contextual triage.
  if (parsed.chat && !articleRequest && !quote && !files.length && !opts.route && !opts.effort && !opts.browser) {
    const task = submit(textBody, opts, actor, { quote, onCreated, direct });
    announce(task);
    return { task, row };
  }
  if (configured || parsed.designated) {
    const task = submit(textBody, opts, actor, { quote, onCreated });
    announce(task);
    return { task, row };
  }
  if (articleRequest) {
    if (!capabilityMatch) throw new Error("a capability match is required");
    const task = submit(articleRequest.goal, {
      ...opts,
      route: articleRequest.route ?? "explore",
      effort: articleRequest.effort ?? "standard",
    }, actor, {
      quote,
      onCreated,
      contract: articleRequest.contract ?? { acceptance: [], constraints: [], artifacts: [] },
      web: articleRequest.web ?? true,
      meta: { ...articleRequest.meta, ...resetCapabilityRequest(null, capabilityMatch), actorDevice: actor.device, actorScope: actor.scope },
    });
    announce(task);
    return { task, row };
  }
  const task = submitTriage(textBody, opts, actor, { allowFrame: !opts.fresh && !askedFresh, quote, onCreated });
  if (row) db().patchTask(task.id, { meta: { ...task.meta, personRowId: String(row.id) } });
  return { task, row };
}

/** Explicit `/idea <text>` syntax: records the idea immediately in memory and runs a quick reaction. */
function submitIdea(idea: string, opts: IntakeOptions, actor: Actor, quote: Quote | null, onCreated: (t: Task) => void): Task {
  const store = db();
  const task = createTask({
    goal: withQuote(ideaGoal(idea), quote),
    title: titleOf(idea),
    route: "explore",
    effort: "quick",
    web: false,
    snapshot: opts.snapshot,
    cwd: opts.cwd,
    mode: opts.mode,
    meta: { kind: "idea", idea },
  });
  onCreated(task);
  ledger(task, "task.create", actor, { route: "explore", effort: "quick", idea: true });
  commitMemory(task.id, [{ key: `idea-${task.id}`, subject: "ideas", text: idea, scope: "long", visibility: "global", area: "general" }], actor, { origin: "person", sourceRef: task.id, requireDone: false });
  const h = selectHarness({ route: "explore", effort: "quick", role: "worker" });
  store.event(task.id, null, { kind: "route", route: "explore", effort: "quick", shape: "single", harness: h?.manifest.id ?? "none", confidence: 1, reason: "an idea, not a task: a quick reaction, nothing heavy runs" });
  store.event(task.id, null, { kind: "user", text: idea, via: actor.device });
  store.enqueue(task.id, "start", { initiator: "person" }, `start:${task.id}`);
  hostSay(`Noted your idea as #${task.id}. ${h ? h.manifest.id : "A quick worker"} will react briefly; nothing heavy runs unless you ask.`, task.id, "status");
  kick();
  return task;
}

/**
 * Starts a lightweight front-desk triage turn (`role: "triage"`, zero tools, read trust).
 * Light messages get a direct natural reply in one turn; substantive work is dispatched by triage
 * to the right route, effort, web setting, or existing conversation under host-enforced trust.
 */
function submitTriage(
  text: string,
  opts: IntakeOptions,
  actor: Actor,
  extra: { allowFrame: boolean; quote?: Quote | null; onCreated?: (task: Task) => void },
): Task {
  const store = db();
  const meta: Record<string, string> = {
    triageAllowFrame: extra.allowFrame ? "1" : "0",
    ...(opts.parallel ? { parallel: opts.parallel, contextHint: extra.allowFrame ? opts.context || "" : "" } : {}),
    triageOriginal: text,
    actorDevice: actor.device,
    actorScope: actor.scope,
    ...(opts.browser ? { browser: "1", ...(opts.browserMode ? { browserMode: opts.browserMode } : {}) } : {}),
  };
  const task = createTask({
    goal: withQuote(text, extra.quote ?? null),
    title: titleOf(text),
    route: "explore",
    effort: "quick",
    shape: "single",
    designated: null,
    web: false,
    trust: "read",
    ceiling: "workspace",
    snapshot: opts.snapshot,
    cwd: opts.cwd,
    mode: opts.mode,
    role: "triage",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    meta,
  });
  extra.onCreated?.(task);
  ledger(task, "task.create", actor, { route: "explore", effort: "quick", shape: "single", triage: true });
  const h = selectHarness({ route: "explore", effort: "quick", role: "worker" });
  store.event(task.id, null, { kind: "user", text: task.goal, via: actor.device });
  store.event(task.id, null, { kind: "route", route: "explore", effort: "quick", shape: "single", harness: h?.manifest.id ?? "none", confidence: 1, reason: "front-desk triage" });
  store.enqueue(task.id, "start", { initiator: "person" }, `start:${task.id}`);
  kick();
  return task;
}

/** The person takes an idea further: the same conversation moves to a real route with a standard budget. */
export function developIdea(taskId: string, route: Route, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  if (task.meta.kind !== "idea") throw new Error(`#${taskId} is not an idea`);
  if (!FINAL.includes(task.status) || task.status === "cancelled") throw new Error(`#${taskId} is ${task.status.replace(/_/g, " ")}`);
  const effort: Effort = "standard";
  const idea = task.meta.idea ?? task.title;
  const goal = developGoal(idea, route);
  const add = BOUNDS[effort];
  const updated = store.transition(taskId, ["done", "failed", "blocked"], "queued", {
    route,
    effort,
    role: route,
    goal,
    trust: lowerTrust(task.ceiling, defaultTrust(route)),
    visited: [route],
    contract: propose(goal, route, effort),
    contractTier: "auto",
    web: decide(idea).web,
    reworks: 0,
    meta: { ...task.meta, kind: "idea-developed" },
    budget: { toolCalls: task.budget.toolCalls + add.toolCalls * 3, minutes: task.budget.minutes + add.minutes * 3, cost: task.budget.cost + add.cost * 3 },
  }, `developing the idea on ${route}`);
  if (!updated) throw new Error(`#${taskId} changed; try again`);
  const h = selectHarness({ route, effort, role: "worker", web: updated.web });
  store.event(taskId, null, { kind: "route", route, effort, shape: "single", harness: h?.manifest.id ?? "none", confidence: 1, reason: "you asked to take the idea further" });
  store.event(taskId, null, { kind: "user", text: goal, via: actor.device });
  store.enqueue(taskId, "start", { initiator: "person" }, `develop:${taskId}:${route}`);
  ledger(updated, "idea.develop", actor, { route });
  started(updated, h?.manifest.id ?? "?");
  kick();
  return updated;
}

function announce(task: Task): void {
  const h = db().events(task.id).find((e) => e.event.kind === "route")?.event;
  started(task, h?.kind === "route" ? h.harness : "?");
}

/**
 * The person moves a message to another conversation: "new" splits it into a new task, a task id merges
 * it into that conversation. The first placement is undone where it still can be: a queued note is
 * withdrawn, and a task the message started is stopped and hidden.
 */
export function reframe(rowId: number, to: string, actor: Actor): IntakeResult {
  const store = db();
  const row = store.threadRow(rowId);
  if (!row || row.author !== "person" || !row.frame) throw new Error("that message cannot be moved");
  const from: Frame = row.frame;
  const target = to === "new" ? null : conversationOf(to);
  if (to !== "new" && (!target || target.status === "cancelled" || target.meta.mergedInto)) throw new Error(`#${to} cannot take messages`);
  if (target && target.id === from.taskId) throw new Error("the message is already there");
  if (!target && from.decision === "new") throw new Error("the message already started its own task");
  const body = withQuote(row.text, row.quote ?? null);
  const own = from.noteId ? store.note(from.noteId) : null;
  // A withdrawn message no longer owns its files. Its row snapshot is history; moving it must not
  // take a file that a later message re-claimed, even in the same conversation.
  const files = !from.noteId || (own !== null && own.status !== "withdrawn") ? (row.attachments ?? []) : [];
  const source = store.task(from.taskId);
  const fromRoot = source?.rootId ?? from.taskId;
  const ownNote = from.noteId ?? "";
  // Check the destination before touching the source. A rejected move must leave the message where
  // it was, with its note still queued and its task still alive.
  if (target) checkMove(files, target.id, fromRoot, ownNote);
  if (from.decision === "new") {
    const made = store.task(from.taskId);
    if (made && !FINAL.includes(made.status)) cancel(made.id, actor);
    const now = store.task(from.taskId);
    if (now) store.putTask({ ...now, meta: { ...now.meta, mergedInto: target!.id } });
  } else if (from.noteId && store.note(from.noteId)?.status === "queued") {
    withdraw(from.noteId, actor);
  }
  ledger(target ?? store.task(from.taskId), "reframe", actor, { rowId, from: from.taskId, to });
  if (target) {
    const resume = conversationResume(target, row.text);
    const attached = moveForTask(files, target.id, fromRoot, ownNote);
    const note = message(target.id, body, "push", actor, attached);
    const moved = store.reframeRow(rowId, target.id, { decision: "continue", taskId: target.id, reason: "merged", confidence: 1, alt: null, noteId: note.id, resume }, attached)!;
    store.event(target.id, null, { kind: "notice", text: `已续接「${conversationName(target)}」` });
    conversationState(store.task(target.id) ?? target);
    return { note, row: moved };
  }
  let moved: ThreadRow | undefined;
  const task = submit(row.text, source?.snapshot === undefined ? {} : { snapshot: source.snapshot }, actor, {
    quote: row.quote ?? null,
    onCreated: (t) => {
      moveForTask(files, t.id, fromRoot, ownNote);
      moved = store.reframeRow(rowId, t.id, { decision: "new", taskId: t.id, reason: "split", confidence: 1, alt: null, noteId: null })!;
    },
  });
  announce(task);
  return { task, row: moved };
}

function recordPersonNote(task: Task, text: string, mode: "push" | "interrupt" | "fold", actor: Actor, attachments: AttachmentRef[] = []): Note {
  const store = db();
  // The request travels with the note. A message written while a run is in flight is queued, not
  // delivered, and the turn that finally reads it is the one that answers *this* message — which it
  // can only do if the message kept the trace it was sent under. Without this the note arrived at
  // "settle" with no origin and its answer was recorded under no request at all.
  const note = store.putNote({ id: newId("n_"), taskId: task.id, text: text.slice(0, 8000), mode, status: "queued", device: actor.device, createdAt: Date.now(), readAt: null, attachments, traceId: currentTrace() });
  store.event(task.id, null, { kind: "steer", noteId: note.id, text: note.text, phase: "queued" });
  ledger(task, `note.${mode}`, actor, { noteId: note.id });
  return note;
}

/**
 * A message to a task. Push (default) queues it for the next turn; interrupt stops the current run
 * and continues at once with the message. Nothing is ever rejected because a run is busy.
 */
export function message(taskId: string, text: string, mode: "push" | "interrupt" | "fold", actor: Actor, attachments: AttachmentRef[] = []): Note {
  const store = db();
  const task = writable(taskId);
  const note = recordPersonNote(task, text, mode, actor, attachments);
  // New material the person brought is a new version of the input the work is computed from. Attached
  // files carry their own content identity, so re-sending one is not a correction and a first upload is
  // not one either — only material that arrives after something was delivered can make it stale.
  if (attachments.length) recordInputMaterial(task, attachments, `message ${note.id} from ${actor.device}`);
  // A person's own words can state or correct the input version ("数据 v2", "更正为 v3", "改为 v4").
  // The parser rejects questions, quotations, negations and references to what was said before, so
  // only an explicit statement becomes a version; ordinary conversation records nothing.
  recordTextVersion(task, note.text, `message ${note.id} from ${actor.device}`);
  // A plan parent keeps the normal queued note and records the same text as a durable requirement
  // amendment. It is deliberately not applied to a running part. A message that only states or
  // corrects the input version is not a requirement change: re-planning on "data is now v3" would
  // discard the parts that already ran, while the version gate is what has to act on it.
  const amendment = versionStatementOnly(note.text) ? null : capturePlanAmendment(taskId, note, actor);
  if (isProtectedPlanBoundary(task)) {
    if (!amendment) {
      store.event(taskId, null, {
        kind: "notice",
        text: "Message held for the next plan boundary; synthesis or review was not interrupted.",
      });
    }
    return note;
  }
  const running = live.has(taskId) || scanActive(taskId);
  const key = "note:" + note.id;
  if (mode === "fold") return note;
  if (running && mode === "interrupt") {
    killRun(taskId);
    store.enqueue(taskId, "note", { noteId: note.id, initiator: "person" }, key, note.traceId ?? null);
  } else if (task.status !== "waiting_child" && task.status !== "verifying") {
    // A new message also reopens a routing decision. Without this the conversation stayed in
    // needs_route forever and a later, independent request (a draft, a status question) was never
    // dispatched. The wake path turns it into a fresh front-desk triage turn.
    //
    // This includes a note written while a run is in flight. The scheduler will not start a second
    // turn for a task it is already running, so the event simply waits — with the note's trace on it,
    // which is what lets the next turn answer this message instead of the one that preceded it.
    store.enqueue(taskId, "note", { noteId: note.id, initiator: "person" }, key, note.traceId ?? null);
  }
  kick();
  return note;
}

/**
 * A withdrawn message must not keep steering the conversation, but a stale snapshot must not strip
 * a file that another live note or another conversation now owns.
 */
function releaseNoteFiles(note: Note): void {
  const store = db();
  const ids = note.attachments?.map((a) => a.id) ?? [];
  if (!ids.length) return;
  const task = store.task(note.taskId);
  if (!task) return;
  const shared = store.queuedNoteAttachmentIds(note.id);
  const free = ids.filter((id) => !shared.has(id));
  if (!free.length) return;
  store.releaseAttachments(free, task.rootId);
  store.attachmentChanged("released", free, task.rootId);
}

export function withdraw(noteId: string, actor: Actor): Note {
  const store = db();
  const target = store.note(noteId);
  const task = target && store.task(target.taskId);
  if (task && planAmendments(task).some((item) => item.noteId === noteId && item.state === "scheduled")) {
    throw new Error("the amendment is already part of the replanning brief. Send a new message to revise it");
  }
  const note = store.moveNote(noteId, "queued", "withdrawn");
  if (!note) throw new Error("that note was already delivered or withdrawn");
  touchKnowledgeEpoch("message.withdraw");
  cancelPlanAmendmentForNote(noteId, `note withdrawn by ${actor.device}`);
  releaseNoteFiles(note);
  store.event(note.taskId, null, { kind: "steer", noteId, text: note.text, phase: "withdrawn" });
  ledger(store.task(note.taskId), "note.withdraw", actor, { noteId });
  // The decision snapshot is derived from the transcript, so the one thing that changed has to reach
  // it now: otherwise the withdrawn words stay the conversation's recorded decision until something
  // else happens to refresh it. A failure here must never fail the withdrawal.
  try {
    refreshTopic(note.taskId, { eventId: `withdraw:${noteId}` });
  } catch (err) {
    console.error("VicBot: the decision snapshot could not be refreshed after a withdrawal:", err instanceof Error ? err.message : err);
  }
  return note;
}

export function cancel(taskId: string, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  for (const kid of store.children(taskId)) if (!FINAL.includes(kid.status)) cancel(kid.id, actor);
  // The permission ends with the person's decision, before the row does: a run that ignores the kill
  // must still find no authorisation when it asks again.
  void cancelAcademic(taskId).catch(() => {});
  revokeAttempt(taskId, `stopped by you (${actor.device})`);
  killRun(taskId);
  store.cancelTimers(taskId);
  store.expireCards(taskId);
  cancelPlanAmendments(taskId, `task cancelled by ${actor.device}`);
  // Queued notes have not been delivered. A read note is withdrawn only when this task's current
  // not-yet-started turn reserved it: historical read notes belong to earlier runs and their
  // attachments may be shared with other conversations.
  for (const n of store.notes(taskId, "queued")) {
    if (!store.moveNote(n.id, "queued", "withdrawn")) continue;
    releaseNoteFiles(n);
  }
  for (const id of takeReservedNotes(taskId)) {
    const note = store.note(id);
    if (!note || note.status !== "read") continue;
    if (!store.moveNote(id, "read", "withdrawn")) continue;
    releaseNoteFiles(note);
  }
  ledger(task, "task.cancel", actor);
  // The same reason as `withdraw`: messages that never reached a turn must not stay in the decision
  // snapshot. Queued notes were just withdrawn above.
  try {
    refreshTopic(taskId, { eventId: `cancel:${taskId}:${Date.now()}` });
  } catch (err) {
    console.error("VicBot: the decision snapshot could not be refreshed after a cancellation:", err instanceof Error ? err.message : err);
  }
  return settle(taskId, "cancelled", `stopped by you (${actor.device})`) ?? need(taskId);
}

/**
 * The hard stop. `cancel` leaves events and leases that were already queued for a task, so a task
 * that keeps blocking and re-queueing itself can come back. Terminate takes the same task down and
 * also clears everything that could wake it again: pending events, the worker lease, queued notes,
 * timers, cards and any pause that would resume it on the next tick.
 */
export function terminate(taskId: string, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  for (const kid of store.children(taskId)) if (!FINAL.includes(kid.status)) terminate(kid.id, actor);
  void cancelAcademic(taskId).catch(() => {});
  revokeAttempt(taskId, `terminated by you (${actor.device})`);
  killRun(taskId);
  store.cancelTimers(taskId);
  store.expireCards(taskId);
  cancelPlanAmendments(taskId, `task terminated by ${actor.device}`);
  for (const n of store.notes(taskId, "queued")) {
    if (!store.moveNote(n.id, "queued", "withdrawn")) continue;
    releaseNoteFiles(n);
  }
  for (const id of takeReservedNotes(taskId)) {
    const note = store.note(id);
    if (!note || note.status !== "read") continue;
    if (!store.moveNote(id, "read", "withdrawn")) continue;
    releaseNoteFiles(note);
  }
  const swept = store.finishInboxFor(taskId);
  store.releaseJob(taskId);
  if (task.pause) store.patchTask(taskId, { pause: null });
  ledger(task, "task.terminate", actor);
  store.event(taskId, null, {
    kind: "notice",
    text: `Terminated: ${swept} pending event${swept === 1 ? "" : "s"} cleared, so this task cannot restart itself.`,
  });
  return settle(taskId, "cancelled", `terminated by you (${actor.device})`) ?? need(taskId);
}

export function assignRoute(taskId: string, route: Route, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  if (!ROUTES.includes(route)) throw new Error(`unknown route ${route}`);
  if (task.status !== "needs_route") throw new Error(`#${taskId} is already routed`);
  const contract = task.contractTier === "auto" ? propose(task.goal, route, task.effort) : task.contract;
  const trust = defaultTrust(route);
  const updated = store.transition(taskId, ["needs_route"], "queued", { route, trust, role: route, visited: [route], contract }, `routed to ${route} by you`);
  if (!updated) throw new Error("someone else routed it first");
  store.expireCards(taskId, "route");
  const h = selectHarness({ route, effort: task.effort, role: "worker", designated: task.designated, web: task.web });
  store.event(taskId, null, { kind: "route", route, effort: task.effort, shape: task.shape, harness: h?.manifest.id ?? "none", confidence: 1, reason: "chosen by you" });
  store.event(taskId, null, { kind: "user", text: task.goal, via: actor.device });
  store.enqueue(taskId, "start", { initiator: "person" }, `start:${taskId}`);
  ledger(updated, "task.route", actor, { route });
  kick();
  return updated;
}

export function editContract(taskId: string, raw: unknown, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  if (task.status === "working" || task.status === "verifying") {
    throw new Error(`#${taskId} has a run in flight; its brief is pinned. Wait for it to finish or stop it before editing the contract`);
  }
  if (FINAL.includes(task.status) && task.status !== "done") throw new Error(`#${taskId} is ${task.status}`);
  const contract: Contract = validateContract(raw);
  // cmd/test run through the platform shell; retrieval and support fetch from the host.
  // All three authorities need a full-scope device.
  if (actor.scope !== "full" && contract.acceptance.some((c) => c.kind === "cmd" || c.kind === "test" || c.kind === "retrieval" || c.kind === "support")) {
    throw new Error("cmd, test, retrieval and support checks act from the host; only a full-scope device can set them");
  }
  if (task.status === "waiting_child") {
    const planKids = store.children(taskId).filter((kid) => !!kid.planKey);
    if (!planKids.length) {
      throw new Error(`#${taskId} has a handoff in flight; its brief is pinned. Wait for it to finish or stop it before editing the contract`);
    }
    const amended = captureContractAmendment(taskId, contract, actor);
    if (!amended) throw new Error(`#${taskId} changed while the contract was being edited; try again`);
    ledger(task, "task.contract", actor, { checks: contract.acceptance.length, artifacts: contract.artifacts.length });
    return amended.task;
  }
  ledger(task, "task.contract", actor, { checks: contract.acceptance.length, artifacts: contract.artifacts.length });
  store.event(taskId, null, { kind: "notice", text: `Contract edited: ${contract.acceptance.length} check(s), ${contract.artifacts.length} artifact(s), ${contract.constraints.length} constraint(s).` });
  return store.patchTask(taskId, { contract, contractTier: "edited" })!;
}

/** Raising trust is the person's decision only. Full trust needs a full-scope device. */
export function grantTrust(taskId: string, trust: Trust, actor: Actor): Task {
  const store = db();
  const task = need(taskId);
  if (!TRUSTS.includes(trust)) throw new Error(`unknown trust ${trust}`);
  if (trust === "full" && actor.scope !== "full") throw new Error("full trust can only be granted from a full-scope device");
  const root = store.task(task.rootId) ?? task;
  if (TRUSTS.indexOf(trust) > TRUSTS.indexOf(root.ceiling)) store.patchTask(root.id, { ceiling: trust });
  ledger(task, "task.trust", actor, { from: task.trust, to: trust });
  store.event(taskId, null, { kind: "notice", text: `Trust set to ${trust} by you; it applies from the next run.` });
  return store.patchTask(taskId, { trust, ceiling: TRUSTS.indexOf(trust) > TRUSTS.indexOf(task.ceiling) ? trust : task.ceiling })!;
}

/**
 * Turns workspace capture on or off for future runs. It is not retroactive: a run already in flight
 * keeps the protection it started with, and an existing capture is never rewritten.
 */
export function setSnapshot(taskId: string, enabled: boolean, actor: Actor): Task {
  const task = need(taskId);
  if (task.snapshot === enabled) return task;
  ledger(task, "task.snapshot", actor, { enabled });
  db().event(taskId, null, { kind: "notice", text: `Workspace snapshots ${enabled ? "on" : "off"} from the next worker run.` });
  return db().patchTask(taskId, { snapshot: enabled })!;
}

/**
 * Parked front-desk questions written by a release that did not finish its own triage.
 *
 * The confirm and locate gates ask the person something and then wait for the answer. Both marked
 * themselves `waiting_input` without `triageDone`, and the client hides any conversation whose triage
 * has not finished — so a question parked by an earlier release sits in the record with an open card
 * and no screen to answer it on. The record cannot be asked again, but the flag it should have written
 * can be written now.
 *
 * Narrow on purpose: only a still-waiting triage whose open card is one of those two gates. A triage
 * that is running, answered or retired is left exactly as it is. Idempotent, so a restart repairs
 * nothing twice.
 */
export function repairParkedTriage(): number {
  const store = db();
  let repaired = 0;
  for (const card of store.cards({ open: true })) {
    if (card.kind !== "approval" || !card.taskId) continue;
    if (card.data?.triageConfirm !== "1" && card.data?.triageLocate !== "1") continue;
    const task = store.task(card.taskId);
    if (!task || task.role !== "triage" || task.status !== "waiting_input" || task.meta.triageDone === "1") continue;
    store.putTask({ ...task, meta: { ...task.meta, triageDone: "1" } });
    repaired += 1;
  }
  return repaired;
}

/**
 * First answer wins, from any device. A task approval may be answered from a standard phone;
 * system-level irreversible cards (plugins, updates) still need full scope, and notify devices
 * cannot answer either kind.
 */
export function answerCard(cardId: string, option: string | null, text: string | null, actor: Actor): Card {
  const card = db().card(cardId);
  if(card?.data?.disclosure)return decideDisclosure(card,actor,option,text);
  // An answer is its own request, not an edit of the message that displayed the card. Give it a
  // trace before any validation so a refusal is attributable too, and carry the trace through every
  // event this answer enqueues; the turn that consumes it charges its attempt and runs to this row.
  const traceId = openTrace({
    requestRef: `card:${cardId}`,
    cardId,
    originTrace: card ? traceForCardMessage(cardId) : null,
  });
  if (card?.taskId) linkTrace(traceId, card.taskId);
  return withTrace(traceId, () => {
    try {
      const answered = answerCardInner(cardId, option, text, actor);
      answered.traceId = traceId;
      const task = answered.taskId ? db().task(answered.taskId) : null;
      const waiting = task
        ? db().inbox(task.id).some((event) => event.status !== "done" && event.traceId === traceId)
        : false;
      if (!task || (FINAL.includes(task.status) && !waiting)) endTrace(traceId, task?.status ?? "answered");
      return answered;
    } catch (error) {
      endTrace(traceId, "rejected");
      throw error;
    }
  });
}

function answerCardInner(cardId: string, option: string | null, text: string | null, actor: Actor): Card {
  const store = db();
  const card = store.card(cardId);
  if (!card) throw new Error("no such card");
  if (card.status !== "open") {
    throw new Error(
      card.status === "expired"
        ? "this card was already answered; it was retired and its question was replaced or no longer applies"
        : "this card was already answered",
    );
  }
  const opt = option ? card.options.find((o) => o.id === option) : null;
  if (option && !opt) throw new Error(`unknown option ${option}`);
  if (!opt && !(card.allowText && text?.trim())) throw new Error("pick an option or write an answer");
  if (card.data?.omissionFollowup === "1") {
    // The omission offer is bound to the source task's brief revision and to the exact omitted set.
    // Answer and child creation share one transaction: a stale card cannot leave work behind, and a
    // second click cannot start a second task. Dismissal is recorded so the same finding stays quiet.
    if (option === "followup" && actor.scope === "notify") throw new Error("a notify device cannot start follow-up work");
    const answer = { option: opt?.id ?? null, text: text?.trim() || null, device: actor.device };
    let pair: { card: Card; child: Task | null } | null = null;
    try {
      pair = store.tx(() => {
        const saved = store.answerCard(cardId, answer);
        if (!saved) return null;
        if (opt?.id === "followup") {
          const result = startOmissionFollowup(card, actor);
          return { card: saved, child: result.task };
        }
        if (opt?.id === "dismiss") dismissOmissionFollowup(card);
        return { card: saved, child: null };
      });
    } catch (err) {
      if (/card is retired/i.test((err as Error).message)) retireOmissionFollowupCard(store.card(cardId) ?? card);
      throw err;
    }
    if (!pair) throw new Error("this card was already answered");
    ledger(card.taskId ? store.task(card.taskId) : null, "card.answer", actor, { cardId, kind: card.kind, option: opt?.id ?? null });
    if (pair.child) hostSay(`Started #${pair.child.id}: review follow-up · ${pair.child.route}. Only the omitted requirements are in scope.`, card.taskId, "status");
    return pair.card;
  }
  if (card.kind === "question" && card.data?.readingStage) return answerReading(card, option ?? "", actor);
  const taskApproval = card.kind === "approval" && card.taskId !== null;
  if (opt?.irreversible && actor.scope === "notify") throw new Error("a notify device cannot answer an irreversible option");
  if (opt?.irreversible && actor.scope !== "full" && !(actor.scope === "standard" && taskApproval)) {
    throw new Error("this option needs a full-scope device");
  }
  if (actor.scope === "notify" && card.kind !== "question" && card.kind !== "approval") throw new Error("a notify device can only answer questions");
  if (card.kind === "idea" && opt && ROUTES.includes(opt.id as Route)) {
    const t = card.taskId ? store.task(card.taskId) : null;
    if (!t || t.meta.kind !== "idea" || !FINAL.includes(t.status) || t.status === "cancelled") throw new Error("this idea cannot be taken further now");
  }
  if ((card.kind === "approval" || card.kind === "question") && card.taskId && !isConfirmationCard(card)) {
    // These cards belong to the waiting_input state. A message or a stop can move the task on
    // before the card is answered; an answer now would be consumed by a run that never saw it. An
    // autonomy confirmation is not one of them: it is bound to a record version and re-checked when
    // it is answered, and its step can be a plan parent that legitimately stays `waiting_child`.
    const t = store.task(card.taskId);
    if (!t || t.status !== "waiting_input") {
      store.expireCards(card.taskId, card.kind);
      throw new Error("this task is no longer waiting for your answer; the card is retired");
    }
  }
  if ((card.kind === "blocked" || card.kind === "budget") && card.taskId) {
    // A blocked or budget card acts on a blocked task. If the person resumed it with a message and
    // it moved on, the card is stale: Close must not cancel finished work and Extend must not fund
    // a new run from an old screen. Retire it instead of answering.
    const t = store.task(card.taskId);
    if (card.kind === 'blocked' && card.data?.retryRequirements && opt?.id !== 'close' &&
        (!t || opt?.id !== 'retry' || text?.trim() || failedPlanReadRevision(t) !== card.data.retryRequirements)) {
      throw new Error('The requirements or authorization changed. Refresh the task.');
    }
    if (card.kind === 'blocked' && card.data?.retryHandoff && opt?.id !== 'close' &&
        (!t || opt?.id !== 'retry' || text?.trim() || t.statusReason !== REQUIREMENT_BINDING_FAILURE ||
         initialHandoffRevision(t) !== card.data.retryHandoff)) {
      throw new Error('The handoff or authorization changed. Refresh the task.');
    }
    const live = card.kind === "budget" ? t?.status === "blocked" : t?.status === "blocked" || t?.status === "failed";
    if (!live) {
      store.expireCards(card.taskId, card.kind);
      throw new Error("this task is no longer blocked; the card is retired");
    }
  }
  const sourceTask = card.taskId ? store.task(card.taskId) : null;
  const hasSnapshot = typeof card.data?.proposal === "string" && card.data.proposal.length > 0;
  const snapshot = proposalFromData(card.data?.proposal);
  const proposalCreate = card.kind === "proposal" && opt?.id === "create";
  const proposalKeep = card.kind === "proposal" && opt?.id === "keep";
  // The snapshot is what the card displayed. The live result is only a fallback for cards created
  // before snapshots existed; a corrupt snapshot must not silently approve the current answer.
  const proposal = proposalCreate || proposalKeep ? (hasSnapshot ? snapshot : parseProposal(sourceTask?.result ?? null)) : null;
  if (proposalCreate) {
    // A card is actionable only while its review is done. A re-run, failure, block or cancellation
    // retires it (report()/settle()); its snapshot must not outlive that state.
    if (!sourceTask || sourceTask.meta.kind !== "self-review" || sourceTask.status !== "done") throw new Error("this review cannot start a task now");
    if (hasSnapshot && !snapshot) throw new Error("this card's proposal cannot be read");
    if (!proposal) throw new Error("this review did not name a checkable proposal");
    // The review's own link covers reviews created since it was recorded; the uncapped lookup also
    // covers legacy reviews and any review whose follow-up is older than the newest-200 window.
    if (sourceTask.meta.proposalTask || store.improvementFor(sourceTask.id)) throw new Error("this review already started a task");
  }
  if (proposalKeep && card.taskId) {
    // Write the durable note before answering. A failed memory write leaves the card open and
    // retryable; the key is the card id, so a retry overwrites rather than duplicates.
    if (hasSnapshot && !snapshot) throw new Error("this card's proposal cannot be read");
    const text = proposal ? proposalText(proposal) : (sourceTask?.result ?? "").trim().slice(0, 3000);
    if (text) commitMemory(card.taskId, [{ key: `proposal-${cardId}`, text, scope: "long", subject: "self-improvement proposal", area: "general", origin: "person" }], actor, { origin: "person", sourceRef: card.taskId });
  }
  const answer = { option: opt?.id ?? null, text: text?.trim() || null, device: actor.device };
  let proposalTask: Task | null = null;
  let answered: Card | null;
  if (proposalCreate && proposal) {
    // The answer and the follow-up task commit together. A crash or a failure while creating the
    // working folder therefore cannot leave an answered "create" with no task, or a task with no
    // recorded approval.
    const pair = store.tx(() => {
      const a = store.answerCard(cardId, answer);
      if (!a) return null;
      const source = need(card.taskId!);
      // Re-check inside the transaction: two cards pointing at one review must still make one task.
      if (source.meta.proposalTask || store.improvementFor(source.id)) throw new Error("this review already started a task");
      const task = createProposalTask(proposal, source, cardId);
      store.patchTask(source.id, { meta: { ...source.meta, proposalTask: task.id } });
      store.enqueue(task.id, "start", { initiator: "person" }, `proposal:${cardId}`);
      return { card: a, task };
    });
    answered = pair?.card ?? null;
    proposalTask = pair?.task ?? null;
  } else {
    answered = store.answerCard(cardId, answer);
  }
  if (!answered) throw new Error("this card was already answered");
  ledger(card.taskId ? store.task(card.taskId) : null, "card.answer", actor, { cardId, kind: card.kind, option: opt?.id ?? null });
  const taskId = card.taskId;
  switch (card.kind) {
    case "route":
      if (taskId && opt) assignRoute(taskId, opt.id as Route, actor);
      break;
    case "question":
      if (taskId) {
        store.enqueue(taskId, "answer", { cardId, ask: card.body, text: text ?? opt?.label ?? "", initiator: "person" }, `answer:${cardId}`);
        kick();
      }
      break;
    case "approval":
      if (isConfirmationCard(card)) {
        // An autonomy confirmation is about a version of the work's input, not about this task's own
        // result. It releases the parked steps when the version is still the current one, and refuses
        // when it is not, so an answer to an older question cannot authorize newer work.
        answerConfirmation(card, opt?.id ?? null, text, actor);
        break;
      }
      if (!taskId) break;
      if (card.data?.writeGrant === "1") {
        // The person lending a capability is the origin of it. The loan is recorded against them, for
        // the folder and the time the card named. Dispatch the approved brief without regenerating it.
        const task = need(taskId);
        if (opt?.id === "allow") {
          const approved = approvedHandoff(task, card.data);
          if (!approved || (card.data.requestKey && latestRequestEvidenceForTask(task.id)?.key!==card.data.requestKey)) {
            settle(taskId, 'blocked', 'The handoff or its authorization changed. Request a fresh approval.');
            break;
          }
          const caps = (card.data.caps ?? "write").split(",").filter((cap): cap is "write" | "network" | "external" => cap === "write" || cap === "network" || cap === "external");
          const lent = delegate({ from: PERSON, to: task, caps, workspace: task.cwd, minutes: 60, by: "person", reason: `you allowed ${caps.join(" and ")} for #${task.id}` });
          if (!lent.ok) {
            settle(taskId, "blocked", `the authorisation was refused: ${lent.reason}`);
            break;
          }
          if(card.data.requestKey && caps.length===1 && caps[0]==='write') bindApprovedWrite(task,card.data.requestKey,lent.delegation.id);
          handoff(need(taskId), approved);
        } else {
          settle(taskId, "cancelled", "you did not allow it, so the work stopped");
        }
        break;
      }
      if (card.data?.triageWorkspacePick === "1") {
        const task = need(taskId);
        let pending: {
          plan: Parameters<typeof dispatchTriagePlan>[1];
          reason: string;
          origin?: "work" | "continue";
          latestAsk?: string;
          libraryReply?: string | null;
          matches?: string[];
        } | null = null;
        try {
          pending = task.meta.pendingTriagePlan ? JSON.parse(task.meta.pendingTriagePlan) : null;
        } catch {
          pending = null;
        }
        if (opt?.id.startsWith("use:")) {
          const targetId = opt.id.slice(4);
          const allowed = pending?.matches ?? [];
          const target = allowed.includes(targetId) ? conversationOf(targetId) : null;
          if (!pending?.plan || !target || target.status === "cancelled" || target.meta.mergedInto) {
            settle(taskId, "failed", "selected workspace conversation is no longer available");
          } else {
            const personRowId = task.meta.personRowId ? Number(task.meta.personRowId) : null;
            attachTriageToTarget(task, target, pending.plan, actor, {
              personRowId,
              latestAsk: pending.latestAsk ?? task.goal,
              libraryReply: pending.libraryReply,
              note: text,
            });
          }
        } else if (opt?.id === "fresh") {
          if (!pending?.plan) {
            settle(taskId, "failed", "workspace card had no pending dispatch plan");
          } else {
            const patched = store.patchTask(task.id, { meta: { ...task.meta, workspaceApproved: "1" } }) ?? task;
            dispatchTriagePlan(patched, pending.plan, pending.reason || "fresh workspace chosen by person", actor, {
              origin: pending.origin,
              latestAsk: pending.latestAsk,
              libraryReply: pending.libraryReply,
              note: text,
            });
          }
        } else {
          const nextMeta = { ...task.meta };
          delete nextMeta.pendingTriagePlan;
          settle(taskId, "cancelled", text ? `cancelled by you: ${text}` : "cancelled at workspace selection", { meta: nextMeta });
        }
        break;
      }
      if (card.data?.triageLocate === "1") {
        const task = need(taskId);
        let pending: { plan: Parameters<typeof dispatchTriagePlan>[1]; latestAsk?: string; candidates?: string[] } | null = null;
        try {
          pending = task.meta.pendingTriagePlan ? JSON.parse(task.meta.pendingTriagePlan) : null;
        } catch {
          pending = null;
        }
        const nextMeta = { ...task.meta };
        delete nextMeta.triageLocating;
        delete nextMeta.pendingTriagePlan;
        if (opt?.id === "new") {
          if (!pending?.plan) settle(taskId, "failed", "conversation choice had no pending plan", { meta: nextMeta });
          else {
            dispatchTriagePlan({ ...task, meta: nextMeta }, pending.plan, "new conversation chosen by person", actor, { origin: "work", latestAsk: pending.latestAsk ?? task.goal });
          }
        } else if (opt?.id?.startsWith("use:")) {
          const targetId = opt.id.slice(4);
          const target = pending?.candidates?.includes(targetId) ? conversationOf(targetId) : null;
          if (!pending?.plan || !target || target.status === "cancelled" || target.meta.mergedInto) {
            settle(taskId, "failed", "the selected conversation is no longer available", { meta: nextMeta });
          } else {
            attachTriageToTarget(task, target, pending.plan, actor, { personRowId: task.meta.personRowId ? Number(task.meta.personRowId) : null, latestAsk: pending.latestAsk ?? task.goal });
          }
        } else {
          settle(taskId, "cancelled", text ? `cancelled by you: ${text}` : "cancelled at conversation selection", { meta: nextMeta });
        }
        break;
      }
      if (card.data?.triageConfirm === "1") {
        const task = need(taskId);
        if (opt?.id === "approve") {
          let pending: {
            plan: Parameters<typeof dispatchTriagePlan>[1];
            reason: string;
            origin?: "work" | "continue";
            latestAsk?: string;
            libraryReply?: string | null;
          } | null = null;
          try {
            pending = task.meta.pendingTriagePlan ? JSON.parse(task.meta.pendingTriagePlan) : null;
          } catch {
            pending = null;
          }
          if (!pending?.plan) {
            settle(taskId, "failed", "approved confirmation card had no pending dispatch plan");
          } else {
            dispatchTriagePlan(task, pending.plan, pending.reason || "approved by person", actor, {
              origin: pending.origin,
              latestAsk: pending.latestAsk,
              libraryReply: pending.libraryReply,
              approved: true,
              note: text,
            });
          }
        } else {
          const nextMeta = { ...task.meta };
          delete nextMeta.pendingTriagePlan;
          settle(taskId, "cancelled", text ? `cancelled by you: ${text}` : "cancelled at confirmation gate", { meta: nextMeta });
        }
        break;
      }
      if (opt?.id === "approve") {
        const current = need(taskId);
        if (pendingPlanAmendments(current).length) {
          const waiting = store.transition(taskId, ["waiting_input"], "waiting_child", {}, "replanning for a newer requirement");
          if (waiting) {
            store.enqueue(taskId, "child", { initiator: "person" });
            kick();
            break;
          }
        }
        const done = settle(taskId, "done", `approved by you${text ? `: ${text}` : ""}`);
        const accepted = store.runs(taskId).filter((r) => r.verdict).at(-1)?.verdict;
        if (done && accepted) rememberAccepted(taskId, accepted);
        if (done) {
          try {
            offerOmissionFollowup(taskId);
          } catch (err) {
            store.event(taskId, null, { kind: "notice", text: `The reviewer follow-up offer could not be recorded: ${(err as Error).message.slice(0, 300)}` });
          }
        }
      } else {
        const task = need(taskId);
        store.addCheck({ taskId, runId: null, checkId: "person", kind: "human", ok: false, detail: text ?? "sent back", attempt: 1 });
        store.transition(taskId, ["waiting_input"], "queued", { reworks: task.reworks + 1 }, "sent back by you");
        store.enqueue(taskId, "rework", { block: reworkBlock(task, [{ id: "person", detail: text ?? "the person sent it back" }], task.result ?? ""), initiator: "person" });
        kick();
      }
      break;
    case "budget":
      if (taskId && opt?.id === "extend") {
        const task = need(taskId);
        const root = store.task(task.rootId) ?? task;
        const add = BOUNDS[task.effort];
        store.patchTask(root.id, { budget: { toolCalls: root.budget.toolCalls + add.toolCalls, minutes: root.budget.minutes + add.minutes, cost: root.budget.cost + add.cost } });
        recordBudgetExtension(task, "budget extended by you");
        if (card.data?.retryDiscussionRound === "1") {
          store.transition(taskId, ["blocked"], "waiting_child", {}, "retrying admission to the discussion round");
          store.enqueue(taskId, "child", { initiator: "person" });
          kick();
          break;
        }
        store.transition(taskId, ["blocked"], "queued", { loopTrips: 0 }, "budget extended by you");
        store.enqueue(taskId, "continue", { nudge: "", initiator: "person" });
        store.putNote({ id: newId("n_"), taskId, text: "Your total budget was extended. Start from the durable evidence checklist and the evidence already collected. Do not repeat completed or unsuccessful searches. Answer with sources and state any gaps before the run limit.", mode: "push", status: "queued", device: actor.device, createdAt: Date.now(), readAt: null });
        kick();
      }
      break;
    case "blocked":
      if (!taskId) break;
      if (opt?.id === "close") settle(taskId, "cancelled", "closed by you");
      else if (card.data?.retryHandoff) {
        // No synthetic person note. Resume the original goal under a fresh attempt.
        if (!store.transition(taskId, ['blocked'], 'queued', {}, 'rechecking handoff inputs')) throw new Error('The handoff changed.');
        store.enqueue(taskId, 'start', {initiator:'person'}, `handoff-retry:${cardId}`);
        kick();
      }
      else if (card.data?.retryDiscussionRound === "1") {
        store.transition(taskId, ["blocked"], "waiting_child", {}, "retrying admission to the discussion round");
        store.enqueue(taskId, "child", { initiator: "person" });
        kick();
      }
      else if (card.data?.retryPlanReview === "1" || card.data?.retryPlanSynthesis === "1" ||
        (card.data?.retryCheckpoint === 'verify' && parseCandidateToken(card.data.retryCandidate))) {
        const current = need(taskId);
        let amendment: ReturnType<typeof capturePlanAmendment> = null;
        if (text?.trim()) {
          const note = recordPersonNote(current, text, "push", actor);
          amendment = capturePlanAmendment(taskId, note, actor, { allowBlocked: true });
          if (amendment) {
            // The existing synthesis was judged against the old requirements. Re-plan it instead
            // of asking a reviewer to bless stale output.
            schedulePlanAmendmentReplan(current, { allowBlocked: true });
            break;
          }
        }
        const synthesis = card.data.retryPlanSynthesis === "1";
        const reason = synthesis ? "retrying the final synthesis" : "retrying the review on the existing result";
        const retried = store.transition(taskId, ["blocked", "failed"], "queued", {pause:null}, reason);
        if (!retried) throw new Error(`#${taskId} changed while the retry was being prepared`);
        // The decision keeps the candidate the person was shown. The card pinned it when it was drawn;
        // an older card that did not is pinned here, at the moment of the answer, from what the task holds
        // right now — never later, when a newer attempt may have staged something else.
        const pinned = parseCandidateToken(card.data?.retryCandidate) ?? candidateOf(current.meta);
        const binding = pinned ? { candidate: candidateToken(pinned)! } : {};
        if (synthesis) store.enqueue(taskId, "start", { synthesis: true, initiator: "person", cardId, ...binding }, `plan-synthesis-retry:${cardId}`);
        else store.enqueue(taskId, "verify", { initiator: "person", cardId, ...binding }, `plan-review-retry:${cardId}`);
        kick();
      } else if (card.data?.retryChair === "1") {
        const current = need(taskId);
        // The note is intentional and stays in the normal pending-note flow. The management start
        // below consumes it in the same wake, while a retry with no text remains text-free.
        if (text?.trim()) recordPersonNote(current, text, "push", actor);
        const repeat = card.data.parallelRound !== undefined;
        if (repeat && (card.data.parallelRound !== String(current.renewals) || opt?.id !== 'retry' || text?.trim() || !canRepeatParallel(current)))
          throw new Error('The parallel plan or its authorization changed. Refresh the task.');
        const meta = { ...current.meta };
        if (repeat) {
          for (const key of ['pendingAttempt','pendingResult','pendingSince','synthesized','planCoverageRetry','planRequirementMap','teamExchanges']) delete meta[key];
        }
        const retried = store.transition(taskId, ["blocked", "failed"], "queued", repeat ? {
          renewals:current.renewals+1, result:null, pause:null, meta,
        } : {}, "re-planning after a corrected plan");
        if (!retried) throw new Error(`#${taskId} changed while the replan was being prepared`);
        // The binding decides who re-plans (Host or this branch's Chair). The dedupe key is the one
        // older releases wrote, so a retry queued before the upgrade is not duplicated.
        store.enqueue(taskId, "start", { plan: true, initiator: "person" }, `chair-retry:${cardId}`);
        kick();
      }
      else if (need(taskId).pause && !text?.trim() && opt?.id === "retry") {
        // A retry of an environmental pause resumes the phase that stopped, not the original work.
        resumePausedTask(need(taskId), "retry requested by you");
      }
      else {
        // A capture failure offers this explicit escape hatch. It is scoped to the task the card
        // belongs to, so a person cannot accidentally turn snapshots off for other conversations.
        if (opt?.id === "no-snapshot") store.patchTask(taskId, { snapshot: false });
        const current = store.task(taskId);
        const retryFreshTriage = current?.role === "triage" && current.meta.triageDone !== "1" && !text?.trim();
        store.transition(taskId, ["blocked", "failed"], "queued", { loopTrips: 0 }, "retry asked by you");
        if (retryFreshTriage) {
          store.enqueue(taskId, "start", { initiator: "person" });
        } else {
          store.putNote({
            id: newId("n_"),
            taskId,
            text: text?.trim() || (opt?.id === "no-snapshot" ? "Try again without a workspace snapshot." : "Try again, taking the reason you were blocked into account."),
            mode: "push",
            status: "queued",
            device: actor.device,
            createdAt: Date.now(),
            readAt: null,
          });
          store.enqueue(taskId, "note", { initiator: "person" });
        }
        kick();
      }
      break;
    case "contradiction":
      if (opt) for (const key of JSON.parse(card.body.split("\n").at(-1) ?? "[]") as string[]) if (key !== opt.id) archiveNote(key);
      break;
    case "idea":
      if (!taskId || !opt) break;
      if (opt.id === "work") {
        store.enqueue(taskId, "note", { initiator: "person" });
        kick();
      } else if (ROUTES.includes(opt.id as Route)) developIdea(taskId, opt.id as Route, actor);
      break;
    case "proposal":
      if (!taskId || !opt) break;
      {
        const source = need(taskId);
        if (opt.id === "create") {
          const task = proposalTask!;
          const brief = proposal!;
          ledger(task, "proposal.create", actor, { from: source.id, cardId, title: brief.title, route: brief.route, effort: brief.effort });
          hostSay(`Started #${task.id}: ${task.title} · ${task.route} · ${task.effort}. It has its own folder, a fresh budget and the approved done-when check.`, task.id, "status");
          kick();
        } else if (opt.id === "keep") {
          hostSay("Kept the self-review proposal as a long-term note.", source.id, "status");
        }
      }
      break;
    case "plugin":
      answerPluginCard(card, opt?.id ?? null, actor.device);
      break;
    case "update":
      answerUpdateCard(opt?.id ?? null);
      break;
    case "telemetry":
      if (!opt) break;
      setTelemetry(opt.id === "share");
      ledger(null, "telemetry.answer", actor, { enabled: opt.id === "share" });
      hostSay(opt.id === "share" ? "Thanks. VicBot will send one anonymous usage summary a day; `vic telemetry off` stops it." : "No usage statistics will be sent. `vic telemetry on` changes that.", null, "status");
      break;
    case "result":
      break;
  }
  return answered;
}
