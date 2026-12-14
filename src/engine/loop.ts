import { existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { moveForTask, promptsForTurn } from "../attachments";
import { browserEnabled, browserView, grantBrowser, revokeBrowserRun } from "../browser";
import { LIMITS } from "../config";
import { buildBundle } from "../context/bundle";
import { project } from "../context/project";
import { decisionsForRender, decisionsForRoot, digestFor, digestFromBundle, observeCandidate, rememberDigest, type InputDigest, type ProvidedPage } from "../consistency";
import { observationRecord, suppliedContext } from "../evidence";
import type { Installed } from "../harness/registry";
import type { ServeRole } from "../harness/types";
import { fetchPage, type PageFetcher } from "../retrieval";
import { db, newId } from "../store";
import { parseSupportReview, prepareSupport, scoreSupport, supportPrompt, type SupportCheck, type SupportOutcome } from "../support";
import { pick, propose as proposeTemplate, score } from "../templates";
import { FINAL, STATUSES, type Brief, type Check, type CheckReceipt, type InboxEvent, type Note, type Role, type Run, type RunPurpose, type SnapshotChanges, type Status, type Task, type TaskPause, type Verdict } from "../types";
import { kick } from "../wake/kick";
import { remember } from "../wake/memory";
import { parallelPlanReader } from "../wake/queue";
import { watchBaselineExtra } from "../watch";
import { changedArtifacts, takeBaseline, type Baseline } from "./baseline";
import { articleRequestCurrent, briefChanged, captureBrief } from "./brief";
import { charge, remaining } from "./budget";
import { propose } from "./contract";
import { DISCUSSION_META, renderDiscussionRecord } from "./discussion";
import { admitRun, dailyCapSnapshot, withAdmission } from "./spend";
import { execute, type Executed } from "./execute";
import { briefText, handoff } from "./handoff";
import { hostQuiet, hostSay, openCard, started, statusSummary, taskStatus } from "./host";
import { runLibraryIntent, runLibrarySaveAsync, runWechatLibraryIntent } from "./library-intent";
import { clearReservedNotes, interrupted, live, markShutdownAbort, registerScan, releaseNoteReservation, reserveNote, scanActive, scansBlocked } from "./live";
import { coordinate, createChildren, missingPlanDeliverables, planCompletionRecord } from "./plan";
import { pauseResumeEventFor, reviewerHarnessFor } from "./pause";
import { PLAN_REPLAN_META, capturePlanAmendment, pendingPlanAmendments, schedulePlanAmendmentReplan } from "./plan-amendment";
import {
  DISCUSSION_ROUND_REVIEW,
  REVIEW_HEADROOM,
  acceptDiscussionMessage,
  concludeDiscussionRound,
  discussionClosingHeadroom,
  discussionHarnessContext,
  discussionParticipantContext,
  discussionTraceError,
  planDiscussion,
  planReviewHeadroom,
  planWorkHeadroom,
  stopPlanDiscussion,
  takeDiscussionAdmission,
} from "./plan-discussion";
import { researchContract, researchPlan, researchSubquestions, researchTemplate, synthesisParts, type ResearchPart } from "./research";
import { rememberRoutingKeywords } from "./routing-index";
import { requestsDiscussion } from "../router";
import { chooseHarness, defaultTrust, lowerTrust, noHarnessHint, noHarnessReason, policyFor, selectHarness } from "./policy";
import { childGate, closeAfterRefusal } from "../bots/child";
import { SEALED, attemptById, currentAttempt, endAttemptById, mayOpenAttempt, openAttempt, permissionProblem, submissionProblem, type Attempt } from "./attempt";
import { candidateOf, candidateToken, describeCandidate, parseCandidateToken, sameCandidate, type CandidateId } from "./candidate";
import { consumeTraces, currentTrace, endSpan, endTrace, markTrace, openTracesForTask, startSpan } from "../trace";
import { sessionDir, strictResume } from "./session";
import { settle } from "./settle";
import type { CaptureResult } from "./snapshot";
import { captureSnapshotAsync, observeChangesAsync } from "./snapshot-async";
import { actorFromTask, buildTriageContextText, collectTriageCandidates, isWechatUrl, pinnedTriageCandidates, resolveDispatchPlan, resolveTriageTarget, upgradeTargetTask } from "./triage";
import { commitMemory, commitPersonMemory, commitStagedMemory, memoryProposalDecision, personMemoryRequest, stageMemory } from "../memory-commit";
import { explicitlyRememberArticle } from "../article-reading";
import { conversationResume, conversationState } from "../conversation-state";
import { conversationName } from "../conversation-name";
import { clearVerdict, readVerdict, stripVerdict } from "./verdict";
import { verify } from "./verify";
import { CUSTOM_CWD_META, findWorkspaceMatches, isWorkspaceEmpty } from "./workspace-index";
import { failArticleUnderstanding } from "../article-understanding";
import { capabilityForTask, capabilityReady, capabilityRequestId, recognizeCapability, resetCapabilityRequest } from "../capabilities/registry";

const OPEN: Status[] = STATUSES.filter((s) => s !== "cancelled");
const DISCUSSION_RECORD_CHARS = 46_000;

/**
 * Test-only pause after the post-run shutdown check and before scan registration. It makes the
 * narrow shutdown race deterministic: the process can receive SIGTERM while this turn is between
 * deciding to rescan and owning an abort handle. Production never sets the variable.
 */
async function holdBeforeRescanRegistration(): Promise<void> {
  const barrier = process.env.VICBOT_SNAPSHOT_TEST_RESCAN_GATE;
  if (!barrier) return;
  try {
    writeFileSync(`${barrier}.started`, String(process.pid));
  } catch {}
  const end = Date.now() + 30_000;
  while (!existsSync(`${barrier}.release`) && Date.now() < end) await Bun.sleep(10);
}

interface TurnCtx {
  /** The attempt this turn runs under. Issued at the scheduler entry, never by the executor. */
  attempt?: Attempt | null;
  notes: Note[];
  extra: { name: string; text: string; source?: string; chars?: number }[];
  initiator: string;
  /** The event kinds that caused this turn, so the scheduler can judge whether they justify a try. */
  kinds?: string[];
  origin?: RunPurpose;
  priorFinal?: string | null;
  baseline?: Baseline | null;
  synthesis?: boolean;
  /** The request that caused this turn, taken from the event batch. Never inferred from the task. */
  traceId?: string | null;
  /** Every request this turn consumed, not only the one charged for the run. */
  traces?: string[];
  /**
   * The request this turn's prompt answers when it is not the event's own trace: a worker dispatched
   * by the front desk is the continuation of the message the front desk already consumed. Used only
   * to label the recall a prompt causes — never to charge, consume or close that request.
   */
  serves?: string | null;
}

/**
 * Usage is evidence, not an estimate. A run that reported nothing is marked unknown rather than
 * described as free, and a partly rejected report says so in the transcript.
 */
function recordUsageNotice(taskId: string, runId: string, ex: Executed, maxCost: number): void {
  if (!ex.usageEvents) {
    db().event(taskId, runId, {
      kind: "notice",
      text: `The harness reported no usage for this run. Its cost and tokens are unknown, and the $${maxCost.toFixed(2)} cost ceiling could not be checked against reported usage.`,
    });
  } else if (ex.usageIssues.length) {
    db().event(taskId, runId, {
      kind: "notice",
      text: `Some reported usage was rejected (${ex.usageIssues.join("; ")}). Totals include only accepted values, so this run's spend may be undercounted.`,
    });
  }
}

const ASK: Record<RunPurpose, string> = {
  work: "Do the task above in the working root. When you are finished, file the verdict as the protocol says.",
  continue: "Continue this task, taking the messages and answers above into account. Then file a new verdict.",
  rework: "Fix only what failed, as the rework block above describes. Keep what passed. Then file a new verdict.",
  verdict: "Do not redo the work. File the verdict for the work you just did, exactly as the protocol says.",
  verify: "Review the work above against the check. File a pass verdict when it meets the check, or fail with the facts when it does not.",
  chair: `Split this task into at most ${LIMITS.planChildren} parts with dependencies, and file a pass verdict whose "plan" lists them.`,
  tune: 'Propose the revised policy text, and file it in the verdict\'s "policy" field.',
};

const SYNTHESIS_ASK =
  "All planned parts are complete. Produce the final integrated deliverable for the original task, reconcile every part, and file a pass verdict only if the original Done when, constraints and required artifacts are satisfied. If a gap remains, file rework, human or fail with the exact gap.";

const TAG_ONLY_VERDICT = "This read-only job shares a workspace. Write no verdict file. End your final message with a <verdict>...</verdict> JSON tag.";

/** Chat still files the protocol verdict, but the request is conversation, not repository work. */
const CHAT_ASK: Partial<Record<RunPurpose, string>> = {
  work: "Reply to the person now, following the chat protocol. Keep it natural and brief, then file a pass verdict.",
  continue: "Continue the conversation from the person's latest message above. Keep it natural and brief, then file a pass verdict.",
  rework: "Revise only what failed in the chat reply above, then file a new pass verdict.",
};

const TRIAGE_ASK: Partial<Record<RunPurpose, string>> = {
  work: "Triage the incoming message above according to your protocol. Reply directly or dispatch structured work, and end with <verdict>{...}</verdict>.",
  continue: "Continue from the person's latest message above. Reply directly if light conversation still fits, or dispatch if this turn needs tools, web search, or deeper work. End with <verdict>{...}</verdict>.",
};

function rootOf(task: Task): Task {
  return task.rootId === task.id ? task : (db().task(task.rootId) ?? task);
}

/**
 * The request the current turn is serving. A multi-turn conversation's latest note is authoritative;
 * falling back to the thread and then the root goal keeps legacy tasks reviewable. Withdrawn notes
 * never count, and an acknowledgement cannot silently replace the request being checked.
 */
export function latestPersonRequest(task: Task): string {
  const store = db();
  const rootId = task.rootId;
  const notes = store.notes(rootId).filter((n) => n.status !== "withdrawn" && n.text.trim());
  const latest = notes.at(-1)?.text.trim();
  if (latest) return latest;
  const rows = store.threadFor([rootId], 50).filter((r) => r.author === "person" && r.text.trim());
  return rows.at(-1)?.text.trim() || (store.task(rootId) ?? task).goal;
}

/** A non-empty deliverable is an actual letter or digit, not indentation, punctuation or a lone emoji. */
export function hasDeliverableText(text: string | null | undefined): boolean {
  return /[\p{L}\p{N}]/u.test(stripVerdict(text ?? ""));
}

function lastWorkRun(taskId: string): Run | undefined {
  return db()
    .runs(taskId)
    .filter((r) => r.purpose === "work" || r.purpose === "continue" || r.purpose === "rework")
    .at(-1);
}

function scoreLast(task: Task, ok: boolean): void {
  const run = lastWorkRun(task.id);
  if (run && !task.escalated) score(run.templateRole, run.templateVersion, ok);
}

function short(text: string, n = 600): string {
  return text.length > n ? text.slice(0, n - 1) + "…" : text;
}

/**
 * A note that arrived during a run becomes one event, under the request that wrote it.
 *
 * The wake used to enqueue a bare `note` here: no note id, no dedupe key and no trace. Two requests in
 * the queue then shared one untraceable wake, and the turn it started could not say which message it
 * was answering. One note, one event, and the note's own trace — the same rule the write path follows.
 */
function enqueueQueuedNotes(taskId: string): void {
  const store = db();
  for (const note of store.notes(taskId, "queued")) {
    if (note.mode === "fold") continue;
    store.enqueue(taskId, "note", { noteId: note.id, initiator: "person" }, "note:" + note.id, note.traceId ?? null);
  }
}

/** A rescan that could not finish is an incomplete record, never an empty clean tree. */
function incompleteChanges(reason: string): SnapshotChanges {
  return { observedAt: Date.now(), complete: false, reason, added: 0, modified: 0, deleted: 0, paths: [], truncated: false };
}

/** One job: a batch of inbox events for one task. Decides the purpose of the next turn and runs it. */
export async function wake(taskId: string, batch: InboxEvent[]): Promise<void> {
  const store = db();
  let task = store.task(taskId);
  if (!task) return;
  // Which request asked for this turn, decided from the events themselves. A batch shares one execution,
  // so it is charged to the first request in it; the other requests in the batch are closed by
  // `settle` when the task rests, which is what "the turn answered them" means.
  // Every request in the batch, oldest first. The turn is charged to the first one — it is the request
  // that caused the execution — and the others are linked to the same run instead of being billed again.
  // The same list is what the ending may close: a request that arrived after this batch is still waiting.
  const traces = [...new Set(batch.map((event) => event.traceId).filter((id): id is string => typeof id === "string" && !!id))];
  const originTrace = traces[0] ?? null;
  // A finished task does not run again because an old or repeated event arrived. The event is kept as
  // a note on the record and nothing else changes: no attempt, no run, no status. This check is before
  // the permission check on purpose — "this helper is finished" is a different answer from "this
  // helper may not run", and answering the second when the first is true is how a completed task was
  // turned into a blocked one.
  if (SEALED.includes(task.status)) {
    const kinds = new Set(batch.map((e) => e.kind));
    // Only a bare repeat is stale. A note, an answer, a verify or a rework is a person asking for the
    // next turn, and that is how a finished task legitimately continues; a start that arrives with
    // nothing else is the same request being handed over twice.
    const stale = [...kinds].every((kind) => kind === "start" || kind === "child");
    if (stale) {
      store.event(task.id, null, { kind: "permit", action: "refused", reason: `ignored ${[...kinds].join(", ")} on a ${task.status} task` });
      return;
    }
    // A finished task that is being continued is reopened here, once, before any permission is asked:
    // the status and the permission must not disagree, and "done" is not a state work can run in.
    // A cancelled task is not reopened by a message; that takes an explicit retry.
    if (task.status === "done" || task.status === "failed") {
      const reopened = store.transition(task.id, [task.status], "working", {}, "a new message continues this task");
      if (reopened) task = reopened;
    }
  }
  // A child runs only while it is still authorised and still funded. The check is here, at every
  // start, because creation is one moment and revocation, cancellation, expiry and a spent budget all
  // happen afterwards. Nothing below this line runs for a refused child: no harness, no tool, no
  // write, no note.
  const gate = childGate(task);
  if (!gate.ok) {
    // A closed instance is a decision about the work, so the child ends cancelled and the instance stays
    // closed. Everything else the gate refuses — a withdrawn permission, a spent budget, a passed
    // deadline — is a condition a person can act on: closing the instance there turns "ask for the
    // permission again" into "this helper is gone", which is the wrong answer for a loan the person may
    // simply re-grant.
    if (gate.status === "cancelled" || gate.status === "failed") {
      closeAfterRefusal(task, gate.reason ?? "this helper may not run", gate.status === "failed" ? "failed" : "blocked");
    }
    settle(task.id, gate.status ?? "blocked", gate.reason ?? "this helper may not run");
    return;
  }
  const renewal = task.renewals;
  if (batch.some((e) => e.kind === "child")) {
    coordinate(task);
    task = store.task(taskId)!;
  }
  if (task.renewals !== renewal || task.status === "cancelled") return;
  if (task.status === "queued" && pendingPlanAmendments(task).length) {
    const amendment = schedulePlanAmendmentReplan(task);
    if (amendment.action === "scheduled" || amendment.action === "blocked" || amendment.action === "waiting") return;
  }
  const amendedStart = batch.find((event) => event.kind === "start" && Array.isArray(event.payload.amendmentIds));
  if (amendedStart) batch = [amendedStart];
  if (batch.some((e) => e.kind === "verify")) {
    // A verify event asks for work that a specific attempt produced to be checked. It is not a licence
    // to run, so it never mints one: the attempt it names has to exist and be current, or the event is a
    // late message about work that is no longer this task's. When a person asks again after a review
    // was blocked, the candidate is re-attributed to the attempt that will now judge it — the result is
    // unchanged, and the new attempt is what may publish it.
    const pending = task.meta.pendingResult ?? null;
    const owner = task.meta.pendingAttempt ?? null;
    // A person asking for the check again is an explicit request and may reopen a task whose attempt was
    // revoked; a bare verify event is not, and `authorise` refuses it. That distinction is the whole of
    // "a stale message does not renew a permission", and it is decided once, here, for both the issuance
    // and the takeover.
    const rest = batch.filter((event) => event.kind !== "verify");
    const current = candidateOf(task.meta);
    const authority = verifyAuthority(batch, current);
    if (authority.person && authority.bound && !authority.matches) {
      // A decision about one candidate met another. Nothing here is this decision's to publish, to clear
      // or to close: the newer candidate keeps its producer and its attempt, and the record says which
      // candidate the person was looking at.
      store.event(task.id, null, {
        kind: "permit",
        action: "refused",
        ...(current ? { attemptId: current.attemptId } : {}),
        reason: authority.reason,
      });
      // And the verification branch ends here. Falling through to the issuance would hand the decision to
      // whatever attempt is current — for a candidate B whose attempt is still running, `authorise`
      // returns that very attempt, the takeover sees "same attempt" and publishes B, which is exactly the
      // defect the review reproduced. A decision about a candidate that is gone borrows nothing.
      if (!rest.length) {
        const live = currentAttempt(task.id);
        if (!live || (live.state !== "issued" && live.state !== "running")) {
          settle(task.id, "blocked", `verification stopped: ${authority.reason}`);
        }
        return;
      }
      // The batch carried more than the stale decision. The rest is a request in its own right: it is
      // handled below, on its own terms, and decides the task's next state itself — never through the
      // verification, and never dropped.
      batch = rest;
      task = store.task(taskId) ?? task;
    } else {
      // The task is only parked here when the verification was the whole batch. With something else in
      // hand the refusal is recorded and the rest decides the task's state, so it cannot be blocked and
      // then moved again with a second notice.
      const verifying = authorise(task, authority.person && authority.matches ? ["verify", "retry"] : ["verify"], "verify", { park: rest.length === 0, traceId: originTrace });
      /** Why the verification could not run, or null when it did. */
      let refused: string | null = null;
      if (!verifying) {
        refused = authority.person ? "the attempt could not be reopened for this check" : "no permission is open for this check";
      } else if (pending !== null) {
        const takeover = candidateTakeover(owner, verifying, authority);
        if (takeover.ok) {
          db().patchTask(task.id, { meta: { ...(db().task(task.id) ?? task).meta, pendingAttempt: verifying.attemptId } });
          return finish(task, null, pending, false, verifying.attemptId);
        }
        refused = takeover.reason;
        // The candidate is not this attempt's to publish. It is dropped rather than kept for a later
        // message — keeping it is how the same text became a new attempt's result on the next try — and the
        // record says which attempt produced it and why it could not be taken over.
        clearPending(task.id, owner);
        store.event(task.id, null, {
          kind: "permit",
          action: "refused",
          ...(owner ? { attemptId: owner } : {}),
          reason: `the candidate result was not taken over: ${takeover.reason}`,
        });
      }
      if (refused === null) return finish(task, null, pending ?? task.result ?? "", false, verifying!.attemptId);
      if (!rest.length) {
        settle(task.id, "blocked", `verification stopped: ${refused}`);
        return;
      }
      // The verification could not run, and the batch carried something else: a person's message or start
      // is a request in its own right. It is neither dropped nor allowed to stand in as the authorisation
      // the verification lacked — it is handled below, on its own terms, and decides the task's next state
      // itself, so the task is not parked here and then moved again.
      batch = rest;
      task = store.task(taskId) ?? task;
    }
  }
  let work = batch.filter((e) => e.kind !== "child");
  if (task.status === "needs_route" && work.some((e) => e.kind === "note" || e.kind === "answer")) {
    // The earlier plan could not be routed (for example no chair was installed). A new message is
    // a new request: run the front desk again instead of leaving it in the old waiting chain. An
    // explicit answer to an open card is handled by the card flow, not here.
    const retriaged = store.transition(
      task.id,
      ["needs_route"],
      "queued",
      {
        route: "explore",
        role: "triage",
        effort: "quick",
        shape: "single",
        trust: "read",
        web: false,
        contract: { acceptance: [], constraints: [], artifacts: [] },
        contractTier: "auto",
        pause: null,
        meta: { ...task.meta, triageDone: "0", triageMode: "retriage" },
      },
      "a new message reopened the routing decision",
    );
    if (!retriaged) return;
    task = retriaged;
  }
  if (!work.length || !task.route || task.status === "waiting_child") return;
  const start = work.find((e) => e.kind === "start");
  // The attempt is issued by the turn itself (see `turn`), not here: a wake that decides not to run a
  // turn must not leave a live permission behind, and a turn that runs two harness runs must not spend
  // its authorisation on the first of them.
  const kinds = [...new Set(batch.map((event) => event.kind))];
  // A dispatched worker arrives with its own start event and no trace of its own: the message's
  // request was already consumed by the front desk. The id travels in the payload for labelling only.
  const inherited = batch
    .map((event) => (event.payload as Record<string, unknown> | undefined)?.recallOrigin)
    .find((value): value is string => typeof value === "string" && !!value);
  const ctx: TurnCtx = { notes: [], extra: [], initiator: "engine", kinds, traceId: originTrace, traces, serves: originTrace ?? inherited ?? null };
  const capability = capabilityForTask(task);
  const capabilityId = capabilityRequestId(task);
  if ((start || work.some((event) => event.kind === "note")) && capabilityReady(task)) {
    try {
      if (!capability) return;
      const prepared = await capability.prepare(task);
      const latest = store.task(task.id);
      if (!latest || capabilityRequestId(latest) !== capabilityId || latest.status === "cancelled") return;
      task = prepared.task;
      task = store.patchTask(task.id, { meta: { ...task.meta, capabilityPrepared: "1" } }) ?? task;
      if (prepared.context) ctx.extra.push(prepared.context);
    } catch (err) {
      const why = (err as Error).message;
      const latest = store.task(task.id);
      if (!latest || capabilityRequestId(latest) !== capabilityId || latest.status === "cancelled") return;
      db().event(task.id, null, { kind: "error", text: why });
      settle(task.id, "blocked", why);
      return;
    }
  }
  const rework = work.find((e) => e.kind === "rework");
  const discussion = planDiscussion(task);
  const recovering = work.some((e) => e.kind === "recover");
  if (task.status === "blocked" && discussion && discussion.status !== "settled") return;
  if (!start && recovering && task.meta.strictPlanReview === "1" && task.result && discussion && !discussionTraceError(task, task.result)) {
    return finish(task, null, task.result);
  }
  // Boot requeues a claimed start when the process died, then adds a recover event for a task that
  // had reached a run. The start is still useful for its context blocks, but it must not choose the
  // work purpose again: the task already ran, and boot recovery is a continue with a restart note.
  const startIntent = !recovering || (start?.payload.chair && task.meta[PLAN_REPLAN_META]) ? start : undefined;
  for (const e of work) {
    if (typeof e.payload.initiator === "string") ctx.initiator = e.payload.initiator;
    if (e.kind === "answer") ctx.extra.push({ name: `answer-${e.id}`, text: `Answer to "${String(e.payload.ask ?? "your question")}":\n${String(e.payload.text ?? e.payload.option ?? "")}`, source: "person" });
    if (e.kind === "timer") ctx.extra.push({ name: `timer-${e.id}`, text: `## Follow-up\nA timer you set has fired: ${String(e.payload.note ?? "follow up")}` });
    if (e.kind === "continue" && e.payload.nudge) ctx.extra.push({ name: "nudge", text: `## Loop guard\nYou repeated yourself: ${String(e.payload.nudge)}. Change approach, or file a verdict that says why you are stuck.` });
    if (e.kind === "recover") ctx.extra.push({ name: "recover", text: "## Restart\nVicBot restarted while this task was running. Check the working root for what was already done before you continue." });
  }
  if (rework) ctx.extra.push({ name: "rework", text: String(rework.payload.block ?? ""), source: "checks" });
  // Engine-provided context (a paper intake's exact records, for example). The API never sets this;
  // submit() does, and every block stays bounded and labeled as untrusted by buildBundle.
  let provided = Array.isArray(start?.payload.context) ? start.payload.context : [];
  if (!provided.length && start) {
    // A retry or renewal can enqueue a bare start. The intake blocks it was created with still
    // apply, so restore them from the durable inbox rather than silently dropping the records.
    const past = store.inbox(task.id).filter((e) => e.kind === "start" && Array.isArray(e.payload.context)).at(-1);
    provided = (past?.payload.context as unknown[] | undefined) ?? [];
  }
  for (const c of provided) {
    if (!c || typeof c !== "object") continue;
    const block = c as { name?: unknown; text?: unknown; source?: unknown };
    if (typeof block.name !== "string" || typeof block.text !== "string" || !block.text.trim()) continue;
    ctx.extra.push({ name: block.name.slice(0, 40), text: block.text.slice(0, 6000), ...(typeof block.source === "string" ? { source: block.source.slice(0, 40) } : {}) });
  }
  const synthesis = start?.payload.synthesis === true ||
    (!start && discussion?.status === "settled" && task.meta.strictPlanReview === "1" && task.meta.synthesized === "1");
  const parts = Array.isArray(start?.payload.parts) ? (start.payload.parts as ResearchPart[])
    : synthesis ? synthesisParts(store.children(task.id).filter((child) => child.planKey?.startsWith(`${task.renewals}:`))) : [];
  for (const p of parts) {
    if (!p || typeof p !== "object" || typeof p.key !== "string") continue;
    ctx.extra.push({ name: `research-${p.key}`, text: `## Research part ${p.key}: ${p.title ?? ""}\n${p.result ?? "(no answer)"}`, source: "engine" });
  }
  if (synthesis) {
    ctx.synthesis = true;
    if (discussion) ctx.extra.push({ name: "discussion", text: renderDiscussionRecord(discussion), source: "engine", chars: DISCUSSION_RECORD_CHARS });
    ctx.extra.push({
      name: "final-synthesis",
      text:
        `## Final synthesis\n` +
        `Merge the completed parts above into one answer for the original task. Do not merely concatenate or repeat the part summaries. ` +
        `Check each part's promised output, resolve contradictions, and name any gap that prevents the original goal from being met. ` +
        `Required files from the plan are already present; inspect them if needed, but do not claim they are missing without checking.` +
        (discussion ? " In each substantive sentence, put an existing discussion reference like [c1] before the final punctuation. Explicitly address unresolved objections by their IDs." : ""),
      source: "engine",
    });
  }
  const previousId = start && typeof start.payload.baselineTaskId === "string" ? start.payload.baselineTaskId : null;
  const baseline = watchBaselineExtra(task.meta, previousId ? store.task(previousId) : null);
  if (baseline) ctx.extra.push(baseline);
  if (startIntent && task.meta.research === "1" && !task.meta[PLAN_REPLAN_META] && (startIntent.payload.chair || !store.children(task.id).some((k) => k.planKey))) {
    const plan = researchPlan(task);
    const template = researchTemplate(task);
    store.event(task.id, null, {
      kind: "notice",
      text: `Research plan (${template.label}): ${plan.map((p) => p.key).join(", ")}; the final answer is synthesized and citation-checked.`,
    });
    // The request this turn is serving: the attempt's own trace, never "the newest open trace".
    const bad = createChildren(task, plan, undefined, ctx.attempt?.traceId ?? start?.traceId ?? null);
    if (bad) settle(task.id, "blocked", bad);
    return;
  }
  let purpose: RunPurpose;
  if (discussion && task.meta[DISCUSSION_ROUND_REVIEW]) {
    purpose = "chair";
  } else if (startIntent && (startIntent.payload.chair || (task.shape === "orchestrated" && !store.children(task.id).some((k) => k.planKey)))) {
    purpose = "chair";
    if (startIntent.payload.evidence) ctx.extra.push({ name: "evidence", text: String(startIntent.payload.evidence), source: "engine" });
  } else if (startIntent) purpose = task.role === "tune" ? "tune" : "work";
  else if (rework) purpose = "rework";
  else purpose = "continue";
  for (const n of task.meta[DISCUSSION_ROUND_REVIEW] ? [] : store.notes(task.id, "queued")) {
    const read = store.moveNote(n.id, "queued", "read");
    if (!read) continue;
    ctx.notes.push(read);
    reserveNote(task.id, n.id);
    store.event(task.id, null, { kind: "steer", noteId: n.id, text: n.text, phase: "read" });
  }
  if (purpose === "continue" && !ctx.notes.length && !ctx.extra.length) return;
  await turn(task, purpose, ctx);
}

/**
 * One try at the task: the turn, not the run.
 *
 * An attempt authorises *one execution*, and an execution is a turn — the worker run and, when the
 * contract asks for it, the reviewer run that follows under the same authorisation. Issuing it here
 * is what lets a review turn inherit the permission the work turn was granted instead of minting a
 * second one, and closing it here is what keeps an attempt from being spent by the first of two runs.
 *
 * The executor never calls this. It receives an attempt id and may only use it.
 */
/**
 * The scheduler's question, asked once: may this task run now, and under which attempt?
 *
 * Only this file asks it. The executor receives an attempt id and may use it or be refused; it never
 * mints one, because an execution that can authorise itself is not authorised at all.
 */
/**
 * Identity and authorisation, re-checked wherever a late result could still be published.
 *
 * Called before verification starts, after it returns and before anything is written from it. The
 * candidate result is a proposal until this answers null three times.
 */
function stillAuthorised(taskId: string, attemptId: string): string | null {
  const problem = submissionProblem(taskId, attemptId);
  if (problem) return problem;
  const task = db().task(taskId);
  if (!task) return "the task no longer exists";
  return permissionProblem(task);
}

/**
 * Drops the candidate result a verification was working from, if it is still the one that attempt owns.
 *
 * Ownership matters: a refusal from an old attempt must not delete the candidate a newer attempt has
 * already staged. When `owner` is given, a candidate recorded under a different attempt is left alone.
 */
function clearPending(taskId: string, owner: string | null = null): void {
  const task = db().task(taskId);
  if (!task) return;
  const stored = task.meta.pendingAttempt ?? null;
  if (owner !== null && stored !== null && stored !== owner) return;
  const meta = { ...task.meta };
  if (!("pendingResult" in meta) && !("pendingAttempt" in meta) && !("pendingSince" in meta)) return;
  delete meta.pendingResult;
  delete meta.pendingAttempt;
  delete meta.pendingSince;
  db().patchTask(taskId, { meta });
}

/** The same meta without the candidate keys, for the write that accepts a result. */
function withoutPending(meta: Record<string, string>, owner: string | null = null): Record<string, string> {
  const next = { ...meta };
  if (owner !== null && (meta.pendingAttempt ?? null) !== owner) return next;
  delete next.pendingResult;
  delete next.pendingAttempt;
  delete next.pendingSince;
  return next;
}

/**
 * Whether an attempt may take over a candidate result another attempt produced.
 *
 * The candidate belongs to whoever produced it. Taking it over is allowed in exactly two situations, and
 * neither of them is "a verify message arrived": the producing attempt expired because the process that
 * issued it is gone (a restart decides nothing about the work), or a person explicitly asked for the work
 * to be checked again. A superseded or revoked attempt is a decision, and a decision is not undone by a
 * later message.
 */
/**
 * Who asked for the check, and whether that is enough to reopen a closed permission.
 *
 * The **verify event** is the only event that can carry a person's request to re-check a candidate. Asking
 * "did anyone in this batch come from the person" was the fifth review's finding: a note about table
 * fonts arrived in the same batch as an engine verify, and the revoked attempt's candidate was published
 * as though the person had asked for it. A note, a start, an answer or any other user event says nothing
 * about this task's candidate.
 *
 * One judgement, used by the issuance in `authorise` and by the takeover below, because two
 * implementations of "the person allowed it" are two answers waiting to disagree.
 */
function verifyAuthority(
  batch: readonly { kind: string; payload: Record<string, unknown> }[],
  current: CandidateId | null,
): { person: boolean; matches: boolean; bound: boolean; reason: string } {
  const persons = batch.filter((event) => event.kind === "verify" && event.payload?.initiator === "person");
  if (!persons.length) return { person: false, matches: false, bound: false, reason: "no person asked for this check" };
  // A decision carries the candidate it was made about. Without one (an older event, or a person asking
  // through another door) the person is asking about whatever is staged now — the behaviour this stage
  // keeps. With one, it is about *that* candidate and nothing else: between the card and the turn a newer
  // attempt can stage its own result, and approving it was never what the person said.
  //
  // A batch can carry several person verifies — an old card and a later request — so the question is
  // whether *any* of them is about the candidate the task holds now. Only when every one of them is bound
  // to something else is the batch a decision about a candidate that is gone.
  const boundEvents = persons.map((event) => parseCandidateToken(event.payload?.candidate));
  if (boundEvents.some((bound) => sameCandidate(bound, current))) {
    return { person: true, matches: true, bound: true, reason: `a person asked for ${describeCandidate(current)} again` };
  }
  if (boundEvents.some((bound) => bound === null)) {
    return { person: true, matches: true, bound: false, reason: "a person asked for this check again" };
  }
  return {
    person: true,
    matches: false,
    bound: true,
    reason: `the person's decision was about ${describeCandidate(boundEvents[0] ?? null)}, and the task now holds ${describeCandidate(current)}`,
  };
}

function candidateTakeover(
  owner: string | null,
  verifying: Attempt,
  authority: { person: boolean; reason: string },
): { ok: true } | { ok: false; reason: string } {
  if (!owner) return { ok: true };
  if (owner === verifying.attemptId) return { ok: true };
  const original = attemptById(owner);
  if (!original) {
    return authority.person
      ? { ok: true }
      : { ok: false, reason: "the attempt that produced it no longer exists" };
  }
  // A swept attempt means the process that issued it died. The work was not refused, so a restart may
  // hand the candidate to the attempt that is now able to check it.
  if (original.state === "expired") return { ok: true };
  if (authority.person) return { ok: true };
  if (original.state === "revoked") return { ok: false, reason: "the permission for the attempt that produced it was revoked" };
  if (original.state === "failed") return { ok: false, reason: "the attempt that produced it was superseded" };
  return { ok: false, reason: `the attempt that produced it is ${original.state}` };
}

function authorise(task: Task, kinds: readonly string[], purpose: string, options: { park?: boolean; traceId?: string | null } = {}): Attempt | null {
  const live = currentAttempt(task.id);
  if (live && (live.state === "issued" || live.state === "running")) return live;
  const policy = mayOpenAttempt(task, kinds);
  if (!policy.ok) {
    // A late start (or any other event) that arrives after the permission was taken away does not renew
    // it. The task is parked with the reason so it is not silently retried forever — through `settle`,
    // so its parent hears about a block exactly once, like every other ending.
    //
    // `park: false` is for a caller that still has other work in hand: the refusal is recorded, and the
    // state is left for whatever the batch actually asked for, so a task is not parked and then moved on
    // in the same turn.
    db().event(task.id, null, { kind: "permit", action: "refused", reason: policy.reason ?? "no new attempt" });
    if (options.park !== false) settle(task.id, "blocked", policy.reason ?? "no new attempt");
    return null;
  }
  return openAttempt(task, Date.now(), `${purpose}: ${kinds.join(",")}`, purpose, options.traceId ?? currentTrace());
}

async function turn(task: Task, purpose: RunPurpose, ctx: TurnCtx): Promise<void> {
  const owned = !ctx.attempt;
  const running = ctx.attempt ?? authorise(task, ctx.kinds?.length ? ctx.kinds : [purpose], purpose, { traceId: ctx.traceId ?? null });
  if (!running) return;
  // The attempt records the request that caused it, so its span belongs to that request. Looking up
  // "the newest trace of this task" was the guess that merged two people's turns: a queued note from
  // one conversation and a verification from another share a task but not a request.
  const trace = running.traceId ?? currentTrace();
  // Consuming is what makes a request answerable: from here until an ending, this turn is the work this
  // message asked for. A request that no turn has taken up cannot be closed by somebody else's settle.
  const consumed: string[] = ctx.traces?.length ? ctx.traces : ctx.traceId ? [ctx.traceId] : [];
  if (consumed.length) consumeTraces(consumed, running.attemptId, Date.now(), { taskId: task.id });
  const attemptSpan = trace ? startSpan({ traceId: trace, kind: "attempt", taskId: task.id, attemptId: running.attemptId, detail: purpose }) : null;
  try {
    await turnBody(task, purpose, { ...ctx, attempt: running });
  } finally {
    if (attemptSpan) endSpan(attemptSpan, { status: db().task(task.id)?.status ?? "unknown" });
    // Only the turn that issued the attempt closes it, and only while it is still open: a revocation, a
    // refusal or a `settle` that reached a terminal status has already ended it, and that decision is
    // not overwritten by the turn winding down.
    if (!owned) return;
    const after = db().task(task.id);
    const live = currentAttempt(task.id);
    if (!live || live.attemptId !== running.attemptId || (live.state !== "issued" && live.state !== "running")) return;
    endAttemptById(running.attemptId, after?.status === "done" ? "succeeded" : after && after.status === "queued" ? "succeeded" : "failed", `turn ended: ${after?.status ?? "gone"}`);
  }
}

async function turnBody(task: Task, purpose: RunPurpose, ctx: TurnCtx): Promise<void> {
  const latestAsk = latestPersonRequest(task);
  const store = db();
  const origin = ctx.origin ?? purpose;
  const role: Role = origin === "chair" ? "chair" : task.role;
  const verdictCwd = store.hasReaderLease(task.id) || parallelPlanReader(task) ? null : task.cwd;
  const participant = !!task.meta[DISCUSSION_META.participant];
  const roundReview = origin === "chair" && !!task.meta[DISCUSSION_ROUND_REVIEW];
  const discussion = (roundReview || ctx.synthesis) ? planDiscussion(task) : null;
  const serveRole = origin === "chair" || (ctx.synthesis && discussion) ? "chair" : role === "tune" ? "tune" : "worker";
  // A turn starts because the task is being resumed or routed onward, so every card that asked
  // about the state it is leaving is stale. Retire them before any early return below can park the
  // task in a different state. Proposal and idea cards are not included: they act on a finished
  // result and re-check the task's status when answered, so keeping them open is deliberate.
  for (const kind of ["route", "question", "approval", "blocked", "budget"] as const) store.expireCards(task.id, kind);
  // A once-read message must not vanish when this turn cannot start a run. Put it back so a later
  // resume (after a budget extension, or once a harness is installed) still delivers it.
  const releaseNotes = () => {
    for (const n of ctx.notes) {
      store.moveNote(n.id, "read", "queued");
      releaseNoteReservation(task.id, n.id);
    }
  };
  let delivered = false;
  /** What this turn actually put in front of the executor, for the answer it is about to produce. */
  let turnDigest: InputDigest | null = null;
  try {
  if (scansBlocked()) {
    markShutdownAbort(task.id);
    releaseNotes();
    return;
  }
  const choice = chooseHarness({ route: task.route!, effort: task.effort, role: serveRole, designated: task.designated, web: task.web }, task);
  const h = choice.h;
  if (!h) {
    const gap = { route: task.route!, effort: task.effort, role: serveRole as ServeRole, designated: task.designated };
    // The resolver's sentence names what each harness lacked; the policy's names what to install.
    const why = choice.reason ? `${choice.reason} (${noHarnessReason(gap)})` : noHarnessReason(gap);
    const hint = noHarnessHint(gap) ?? "Install one, or pick another route.";
    if (roundReview) stopPlanDiscussion(task, why);
    else if (ctx.synthesis && discussion) blockDiscussionSynthesis(task, why);
    else if (participant) settle(task.id, "blocked", why);
    else
      store.transition(task.id, OPEN, "needs_route", {
        pause: {
          source: "harness",
          checkpoint: serveRole === "chair" ? "route" : "work",
          reason: why,
          autoResume: true,
          retryAt: null,
          nextCheckAt: Date.now() + 5_000,
          resumeEvent: pauseResumeEventFor(task, purpose, { origin }),
          createdAt: Date.now(),
        },
      }, why);
    hostSay(`#${task.id} is waiting: ${why}. ${hint}`, task.id);
    releaseNotes();
    return;
  }
  const harnessId = h.manifest.id;
  const root = rootOf(task);
  const runEffort = roundReview || (ctx.synthesis && discussion) ? "quick" : task.effort;
  const admission = (participant || roundReview) && purpose !== "verdict"
    ? takeDiscussionAdmission(task)
    : admitRun(root, runEffort, {
        owner: task.id,
        holdBack: roundReview ? discussionClosingHeadroom(task) : ctx.synthesis && discussion ? planReviewHeadroom(task) : planWorkHeadroom(task),
      });
  if (!admission) {
    releaseNotes();
    const why = "the discussion round could not reserve the root budget";
    return roundReview ? stopPlanDiscussion(task, why) : blockOnBudget(task, why);
  }
  const res = admission.reserve;
  if (!res) {
    releaseNotes();
    if (admission.reason === "daily-cap" || admission.reason === "daily-cap-config")
      return blockOnDailyCap(task, admission.detail, { purpose, origin, synthesis: ctx.synthesis === true });
    return blockOnBudget(task, admission.detail);
  }
  const prepared = withAdmission(admission, () => {
    const isTriage = role === "triage";
    const chairNoTools = origin === "chair" && (roundReview || task.meta[CUSTOM_CWD_META] !== "1");
    const trust = origin === "chair" || (ctx.synthesis && discussion) || role === "tune" || isTriage ? "read" : task.trust;
    const web = !isTriage && !chairNoTools && !!task.web && h.manifest.capabilities.web;
    if (task.web && !web && purpose === "work" && !isTriage && !chairNoTools) store.event(task.id, null, { kind: "notice", text: `This task needs current facts, but ${harnessId} has no web search. The answer will rely on what the model already knows.` });
    const policy = policyFor(runEffort, trust, res, web, isTriage || chairNoTools ? "none" : undefined);
    const continuing = purpose === "continue" || purpose === "rework" || purpose === "verdict";
    const plan = strictResume(task, h, continuing);
    if (plan.kind === "recovery") store.event(task.id, null, { kind: "session", id: plan.session.id, state: "lost", note: plan.note });
    // A read-trust run can only reach the browser when its harness can still run a command under a
    // read-only policy. omp and pi drop bash from their read tool set; codex's read-only sandbox keeps
    // command execution. Without one, skip the grant rather than promise a tool the run cannot use.
    const browserTask = serveRole === "worker" && !isTriage && browserEnabled(task);
    const browserCapable = browserTask && (trust !== "read" || h.manifest.capabilities.sandbox.includes("read-only"));
    if (browserTask && !browserCapable) {
      store.event(task.id, null, { kind: "notice", text: `${harnessId} cannot run commands at read trust, so this run has no read-only browser. Grant workspace trust, or designate a harness with a read-only sandbox.` });
    }
    const extraForTurn = [...ctx.extra];
    if (purpose === "continue" && ctx.notes.length > 0 && !isTriage) {
      const turnPatch: Partial<Task> = {};
      const nextMeta: Record<string, string> = { ...task.meta };
      let metaChanged = false;
      const offset = String(store.checks(task.id).length);
      if (nextMeta.turnCheckOffset !== offset) {
        nextMeta.turnCheckOffset = offset;
        metaChanged = true;
      }
      if (task.reworks !== 0) turnPatch.reworks = 0;
      // Auto deep-research citation gates belong to the turn that requested research, not forever
      // to later conversational follow-ups (SOP summaries, drafts, follow-up methodology Q&A).
      if (
        task.contractTier === "auto" &&
        task.meta.research === "1" &&
        task.meta.researchTurnActive !== "1" &&
        task.contract.acceptance.some((c) => c.kind === "citations")
      ) {
        turnPatch.contract = propose(latestPersonRequest(task), task.route ?? "explore", task.effort);
      }
      if (metaChanged) turnPatch.meta = nextMeta;
      if (Object.keys(turnPatch).length) {
        const patched = store.patchTask(task.id, turnPatch);
        if (patched) task = patched;
      }
    }
    if (role === "chair") {
      extraForTurn.push({ name: "discussion-harnesses", text: discussionHarnessContext(), source: "engine" });
      if (roundReview && discussion) extraForTurn.push({ name: "discussion-record", text: renderDiscussionRecord(discussion), source: "engine", chars: DISCUSSION_RECORD_CHARS });
    }
    if (participant) {
      const context = discussionParticipantContext(task);
      if (context) extraForTurn.push({ name: "discussion-context", text: context, source: "engine", chars: DISCUSSION_RECORD_CHARS });
    }
    if (isTriage && purpose === "work") {
      const candidates = task.meta.triageAllowFrame === "1" ? collectTriageCandidates(task.goal, task.id) : [];
      const candidateIds = candidates.map((c) => c.id);
      if (candidateIds.length || task.meta.triageCandidates) {
        const patched = store.patchTask(task.id, { meta: { ...task.meta, triageCandidates: JSON.stringify(candidateIds), triageCandidateViews: JSON.stringify(candidates) } });
        if (patched) task = patched;
      }
      extraForTurn.push({ name: "triage-context", text: buildTriageContextText(task, candidates), source: "engine" });
      db().event(task.id, null, { kind: "triage", phase: "locating" });
    }
    const template = pick(role);
    const ask = isTriage
      ? (TRIAGE_ASK[purpose] ?? TRIAGE_ASK.work!)
      : role === "chat"
        ? (CHAT_ASK[purpose] ?? ASK[purpose])
        : roundReview
          ? 'Judge the completed discussion round. End with a pass verdict and "roundSummary": {"summary":"…","positions":{},"unresolvedObjections":[]}. Assign comparable position labels to each participant. Leave genuinely unresolved objections explicit. If the same split is repeated, propose a changed "cast" if a meaningful swap can make progress.'
          : ctx.synthesis
          ? SYNTHESIS_ASK
          : ASK[purpose];
    // What this turn may show of the person's files: the opening of each, plus any page they
    // named. The same object is what the digest below describes, so the record cannot drift from it.
    const turnAttachments = promptsForTurn(root.id, latestAsk);
    const bundle = buildBundle({
      task,
      template,
      kind: plan.kind,
      // The request this turn serves, and the attempt that opened it: the recall rows are tied to
      // these instead of to a timestamp window. Absent when neither is known.
      origin: { trace: ctx.attempt?.traceId ?? ctx.traceId ?? currentTrace() ?? ctx.serves, attempt: ctx.attempt?.attemptId },
      ask: verdictCwd === null ? `${ask}\n${TAG_ONLY_VERDICT}` : ask,
      notes: ctx.notes,
      extra: extraForTurn,
      latestRequest: latestAsk,
      lastResult: task.result ?? lastWorkRun(task.id)?.final ?? null,
      remaining: remaining(root),
      attachments: turnAttachments,
      browser: browserCapable,
      maxChars: discussion || participant
        ? LIMITS.contextChars + DISCUSSION_RECORD_CHARS
        : task.meta.capability
          ? LIMITS.contextChars + 40_000
          : undefined,
    });
    const proj = project(bundle, h.manifest);
    // One line of the prompt is the host's own statement of what is decided; the pages are the ones
    // this turn chose. Together they are the facts an answer is checked against — never the prompt.
    // One constructor, shared with the controlled test: the comparison set is what the authorized
    // read selected before the budget ran, so a decision the cut removed is still compared — while
    // the projection says it was not delivered.
    turnDigest = digestFromBundle({
      rootId: root.id,
      ask: latestAsk,
      obtained: bundle.obtained,
      provided: bundle.provided,
      pages: turnAttachments.pages.map((page): ProvidedPage => {
        // The label the model actually reads: the file's number and name, then the page of the
        // file's own total. Matching that is reading the prompt; matching an internal id would guess.
        // The label the model reads, section name included: a section excerpt is not the same label as
        // a single page, and the record has to describe the one that was actually rendered.
        // Read from the renderer's own record of what it kept, not by searching the prompt for a
        // label: a label quoted inside a page's text is not the page section being present.
        const provided = bundle.provided.pages.includes(`${page.id}#p${page.page}`);
        return {
          attachment: page.id,
          fileIndex: page.fileIndex,
          section: page.section,
          pageEnd: page.pageEnd,
          version: page.version,
          page: page.page,
          pageCount: page.pageCount,
          chars: provided ? page.text.length : 0,
          // The ceiling this page actually had for this turn, not the global one: with two pages the
          // share is smaller, and a record that says 1800 would overstate what was offered.
          truncatedTo: page.limit,
          pageChars: page.pageChars,
          state: provided ? "provided" : "trimmed",
        };
      }),
      gaps: [
        ...turnAttachments.pageNotes,
        // A prompt that carries the file list but no page section is a turn that only saw the names
        // (the front desk): it must not be recorded as if the page had been shown.
        ...(!turnAttachments.pages.length && !turnAttachments.pageNotes.length && /attachment-list/.test(proj.prompt) ? ["本轮只提供文件名清单，没有页段"] : []),
      ],
    });
    // The run row is written only when the capture succeeds and the task moves to working. Other-
    // wise a scan in progress would be visible as a running run while the task is still resting.
    const run: Run = {
      id: newId("r_"),
      taskId: task.id,
      harness: harnessId,
      sessionId: plan.session.id,
      purpose,
      effort: runEffort,
      trust,
      status: "running",
      outcome: null,
      initiator: ctx.initiator,
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
      usageReported: false,
      usageEvents: 0,
      usageIssues: [],
      usageCostReported: false,
      reservedCostUsd: res.cost,
      harnessStarted: false,
      templateRole: template.role,
      templateVersion: template.version,
      templateHash: template.hash,
      promptKind: plan.kind,
      brief: captureBrief(task),
      verdict: null,
      verdictSource: null,
      final: null,
      startedAt: Date.now(),
      endedAt: null,
      // Bound here, once: from this line the run can only ever act as the attempt that issued it.
      attemptId: ctx.attempt?.attemptId,
    };
    return { trust, policy, plan, browserTask, browserCapable, template, bundle, proj, run };
  });
  const { trust, policy, plan, browserTask, browserCapable, template, bundle, proj, run } = prepared;
  let captured: CaptureResult | null = null;
  try {
    // Capture before the task leaves its resting state and before clearVerdict() touches the folder.
    // The cwd lease is held by this turn, and the scan runs on a worker so health checks, cancellation
    // and unrelated tasks stay responsive while a large tree is read.
    const snapshotWanted = task.snapshot === true && (purpose === "work" || purpose === "continue" || purpose === "rework" || purpose === "verdict");
    // A cancel or interrupt can land while the worker is scanning. The task state is the authority:
    // end this run without starting a harness, and never turn that into a blocked card.
    const stopBeforeHarness = (): string | null => {
      const status = store.task(task.id)?.status;
      const outcome = status === "cancelled" ? "cancelled" : interrupted.has(task.id) ? "interrupted" : null;
      if (!outcome) return null;
      interrupted.delete(task.id);
      // No harness started, so the ended row must not hold the admitted cost against the daily guard.
      Object.assign(run, { status: "ended", outcome, endedAt: Date.now(), reservedCostUsd: 0, harnessStarted: false });
      store.putRun(run);
      admission.release();
      store.event(task.id, run.id, { kind: "run", runId: run.id, phase: "end", harness: harnessId, purpose, outcome });
      // No harness ever ran. The attempt is closed by the turn that issued it, which is what keeps a
      // stop from being recorded as a second decision: the task's own status (cancelled, interrupted) is
      // what the next turn reads, and the attempt row stays consistent with it.
      releaseNotes();
      return outcome;
    };
    if (snapshotWanted && scansBlocked()) {
      interrupted.add(task.id);
      markShutdownAbort(task.id);
      stopBeforeHarness();
      return;
    }
    if (snapshotWanted) {
      const controller = new AbortController();
      const unregister = registerScan(task.id, () => controller.abort());
      if (!unregister) {
        interrupted.add(task.id);
        markShutdownAbort(task.id);
        stopBeforeHarness();
        return;
      }
      try {
        try {
          captured = await captureSnapshotAsync(task, run.id, {}, controller.signal);
        } catch (err) {
          if (stopBeforeHarness()) return;
          admission.release();
          throw err;
        }
        run.snapshot = captured.ref;
        if (scansBlocked()) interrupted.add(task.id);
        if (stopBeforeHarness()) return;
        store.ledger({ taskId: task.id, runId: run.id, action: "snapshot.capture", initiator: ctx.initiator, device: null, detail: { files: captured.ref.files, dirs: captured.ref.dirs, bytes: captured.ref.bytes, excluded: captured.ref.excluded } });
      } catch (err) {
        const reason = `could not capture ${task.cwd} before the run: ${(err as Error).message}. Nothing ran.`;
        run.status = "ended";
        run.outcome = "snapshot-failed";
        run.endedAt = Date.now();
        run.snapshotError = reason;
        // No harness started; the failed capture must not hold the admitted cost against the guard.
        run.reservedCostUsd = 0;
        run.harnessStarted = false;
        store.putRun(run);
        admission.release();
        store.event(task.id, run.id, { kind: "error", text: reason });
        store.ledger({ taskId: task.id, runId: run.id, action: "snapshot.fail", initiator: ctx.initiator, device: null, detail: { reason } });
        // Settle first so the notes still marked read are not turned into an immediate wake-up by
        // settle()'s final-status note delivery; release them afterwards so they survive the block.
        settle(task.id, "blocked", reason);
        releaseNotes();
        openCard({
          taskId: task.id,
          kind: "blocked",
          title: `#${task.id} could not take a workspace snapshot`,
          body: `${reason}\n\nFree space or reduce the folder, retry, or retry without snapshots. A successful capture lists excluded folders (VCS metadata and dependency caches) in \`vic snapshots ${task.id} --run <run>\`.`,
          options: [{ id: "retry", label: "Try again" }, { id: "no-snapshot", label: "Retry without snapshots" }, { id: "close", label: "Close it" }],
          allowText: true,
        });
        return;
      } finally {
        unregister();
      }
    }
    const moved = withAdmission(admission, () => {
      if (!store.transition(task.id, OPEN, "working", { harness: harnessId }, `${purpose} on ${harnessId}`)) return false;
      // The notes are now part of this run's prompt. A later cancel must not withdraw them or release
      // attachments that the run has already consumed.
      clearReservedNotes(task.id);
      delivered = true;
      // The row is persisted only now, on the way into the harness. Earlier ends record false.
      run.harnessStarted = true;
      store.putRun(run);
      admission.retain(run.id);
      return true;
    });
    if (!moved) {
      releaseNotes();
      admission.release();
      return;
    }
    admission.release();
  } finally {
    admission.release();
  }
  store.event(task.id, run.id, { kind: "run", runId: run.id, phase: "start", harness: harnessId, purpose, promptKind: plan.kind, templateHash: template.hash });
  if (turnDigest) rememberDigest(run.id, turnDigest);
  store.event(task.id, run.id, { kind: "context", promptKind: plan.kind, chars: (proj.system?.length ?? 0) + proj.prompt.length, stableChars: proj.stableChars, cut: bundle.cut });
  if (purpose === "work" && trust !== "read" && !h.manifest.capabilities.sandbox.length) {
    store.event(task.id, run.id, { kind: "notice", text: `${harnessId} has no sandbox: ${trust} trust is enforced by its tool list and working root only.` });
  }
  store.ledger({ taskId: task.id, runId: run.id, action: "run.start", initiator: ctx.initiator, device: null, detail: { harness: harnessId, purpose, trust, templateHash: template.hash, promptKind: plan.kind } });
  const baseline = ctx.baseline ?? (purpose === "work" || purpose === "continue" || purpose === "rework" ? takeBaseline(task) : null);
  if (verdictCwd !== null) clearVerdict(verdictCwd);
  const started = Date.now();
  // A worker run gets the task's browser, if the person enabled it. The token is bound to this run
  // and task; reviewer and chair runs never receive one. One ceiling covers the harness and the
  // browser: each side sees the other's live count and execute sees the browser's spent actions.
  const browser = browserCapable
    ? grantBrowser({ taskId: task.id, runId: run.id, act: trust !== "read", limit: policy.maxToolCalls, harnessCalls: () => run.toolCalls })
    : null;
  const ex = await execute(
    task,
    h,
    run,
    { runId: run.id, cwd: task.cwd, system: proj.system, prompt: proj.prompt, policy, resume: plan.resume, sessionDir: sessionDir(task, harnessId), env: browser?.env },
    policy,
    plan.session,
    browser?.spent,
  );
  ex.toolCalls += revokeBrowserRun(run.id);
  if (captured) {
    // The diff is what a scan observed after the run, not proof the harness made every change. It
    // is recorded even for a cancelled or failed run: partial edits are exactly what a person wants
    // to see. An unscannable tree leaves an explicit incomplete change record.
    let changes: SnapshotChanges;
    if (scansBlocked()) {
      // Do not let the run reach a terminal verdict without its change record. Remaining in
      // `working` makes boot emit a recover event; the next turn can rescan and reconcile instead
      // of the task silently finishing with an incomplete diff.
      interrupted.add(task.id);
      changes = incompleteChanges("the daemon is shutting down; the rescan was not started");
    } else {
      await holdBeforeRescanRegistration();
      const controller = new AbortController();
      const unregister = registerScan(task.id, () => controller.abort());
      if (!unregister) {
        interrupted.add(task.id);
        changes = incompleteChanges("the daemon is shutting down; the rescan was not started");
      } else {
        try {
          changes = await observeChangesAsync(captured.manifest, {}, controller.signal);
        } catch (err) {
          changes = incompleteChanges(`the rescan could not finish: ${(err as Error).message}`);
        } finally {
          unregister();
        }
      }
    }
    captured.ref.changes = changes;
    run.snapshot = captured.ref;
    store.putRun(run);
    store.ledger({
      taskId: task.id,
      runId: run.id,
      action: "snapshot.changes",
      initiator: ctx.initiator,
      device: null,
      detail: { complete: changes.complete, added: changes.added, modified: changes.modified, deleted: changes.deleted },
    });
  }

  const fresh = store.task(task.id)!;
  const rootNow = rootOf(fresh);
  const after = fresh;
  const endRun = (outcome: string, verdict: Verdict | null = null, source: Run["verdictSource"] = null) => {
    Object.assign(run, {
      status: "ended",
      outcome,
      toolCalls: ex.toolCalls,
      usage: ex.usage,
      usageReported: ex.usageEvents > 0,
      usageEvents: ex.usageEvents,
      usageIssues: ex.usageIssues,
      usageCostReported: ex.usageCostReported,
      final: ex.final,
      endedAt: Date.now(),
      verdict,
      verdictSource: source,
    });
    // Charge and mark the run billed in one transaction. A crash between the two would otherwise
    // either double-charge on boot or lose the charge entirely.
    const billed = { ...run, billedAt: Date.now() };
    store.tx(() => {
      store.patchTask(rootNow.id, { used: charge(rootNow, { toolCalls: ex.toolCalls, minutes: ex.minutes, cost: ex.usage.cost }) });
      store.putRun(billed);
    });
    run.billedAt = billed.billedAt;
    admission.settle();
    store.patchTask(task.id, {
      tokens: fresh.tokens + ex.usage.input + ex.usage.output,
      inputTokens: fresh.inputTokens + ex.usage.input,
      cacheRead: fresh.cacheRead + ex.usage.cacheRead,
      cost: fresh.cost + ex.usage.cost,
    });
    store.event(task.id, run.id, { kind: "run", runId: run.id, phase: "end", harness: harnessId, purpose, outcome });
    // The attempt is deliberately *not* closed here. One try may be two runs — a worker and the
    // reviewer that checks it — and closing on the first run refused the second one the authorisation
    // it was already granted, which is how every reviewed task started reporting "review unavailable".
    // The turn that issued the attempt closes it, by id, when it returns.
    recordUsageNotice(task.id, run.id, ex, policy.maxCost);
    store.ledger({ taskId: task.id, runId: run.id, action: "run.end", initiator: ctx.initiator, device: null, detail: { outcome, toolCalls: ex.toolCalls, input: ex.usage.input, cacheRead: ex.usage.cacheRead, cost: ex.usage.cost } });
  };
  const recoverSynthesisToReview = (why: string) => {
    if (discussion) return blockDiscussionSynthesis(task, why);
    store.event(task.id, run.id, {
      kind: "notice",
      text: `${why} The planned-part assembly is preserved and sent to the independent review instead of retrying the same synthesis.`,
    });
    store.transition(task.id, OPEN, "queued", {}, "synthesis stopped; verifying planned parts");
    store.enqueue(task.id, "verify", {}, `verify-after-synthesis:${task.id}:${task.renewals}`);
    kick();
  };

  const replacedArticle = !!run.brief?.articleRequestId && !articleRequestCurrent(run.brief, after);
  if (interrupted.delete(task.id) || after.status === "cancelled" || replacedArticle) {
    return endRun(after.status === "cancelled" ? "cancelled" : replacedArticle ? "replaced" : "interrupted");
  }
  // The permission ended while this ran. Nothing from this run is published — not the result, not its
  // files, not its finding — and what it actually spent is charged in endRun above. This is checked
  // after the cancel branch on purpose: a person's cancel is a decision about the work and keeps its
  // own outcome, while a revocation is the end of an authorisation and is reported as that.
  if (ex.refused) {
    const asking = run.attemptId ?? null;
    endRun(`refused: ${ex.refused}`);
    store.event(task.id, run.id, { kind: "permit", action: "refused", reason: ex.refused });
    // A run that was superseded while it was unwinding may not touch the task's state either: the
    // work belongs to the newer attempt now, and only that attempt's own execution may end it. What
    // the old run did spend is already charged, and the refusal says why its result was dropped.
    const live = currentAttempt(task.id);
    if (asking !== null && live && live.attemptId !== asking) return;
    // The status change is asked for as the run that was refused, so a newer attempt — if one has
    // already been authorised — is not closed by an execution that is no longer the current one.
    settle(task.id, ex.refusedStatus ?? "cancelled", `stopped: ${ex.refused}`, {}, { attemptId: asking });
    return;
  }
  const browserHandoff = browserEnabled(task) ? browserView().sessions.find((session) => session.taskId === task.id)?.handoff : null;
  if (browserHandoff) {
    endRun("browser-handoff");
    const ask = "Complete the manual step in the browser window on the VicBot host, then confirm here to continue this task.";
    store.expireCards(task.id, "question");
    store.transition(task.id, OPEN, "waiting_input", {}, ask);
    openCard({
      taskId: task.id, kind: "question", title: "Browser handoff", body: ask,
      options: [{ id: "resume-browser", label: "I’ve completed it" }], allowText: false,
      data: { browserHandoff: String(browserHandoff.requestedAt), reason: browserHandoff.reason },
    });
    return;
  }
  if (ex.spawnError) {
    endRun("spawn-error");
    if (ctx.synthesis) return recoverSynthesisToReview(`The final synthesis could not start: ${ex.spawnError}.`);
    if (roundReview) return stopPlanDiscussion(task, `The chair could not start: ${ex.spawnError}.`);
    if (role === "triage") {
      await handleTriageGate(store.task(task.id)!, run, { decision: "pass", reason: `triage fallback: ${ex.spawnError}`, triage: { mode: "dispatch", route: "explore", effort: "standard" } }, origin, "");
      return;
    }
    settle(task.id, "failed", `could not start ${harnessId}: ${ex.spawnError}`);
    return;
  }
  if (ex.limit) {
    endRun(ex.limit.reason);
    store.event(task.id, run.id, { kind: "limit", reason: ex.limit.reason, text: ex.limit.text });
    if (roundReview) return stopPlanDiscussion(task, ex.limit.text);
    if (ctx.synthesis && ex.limit.reason === "time") return recoverSynthesisToReview(`The final synthesis timed out: ${ex.limit.text}.`);
    if (ex.limit.reason === "usage") return blockOnUsage(store.task(task.id) ?? after, ex.limit.text);
    if (ex.limit.reason === "auth") return blockOnAuth(store.task(task.id) ?? after, harnessId, ex.limit.text);
    if (ex.limit.reason === "quota") return blockOnQuota(store.task(task.id) ?? after, harnessId, ex.limit.text);
    return blockOnBudget(after, ex.limit.text);
  }
  if (ex.trip) {
    endRun("loop");
    store.event(task.id, run.id, { kind: "limit", reason: "loop", text: ex.trip });
    if (roundReview) return stopPlanDiscussion(task, `The chair tripped the loop guard (${ex.trip}).`);
    if (ctx.synthesis) {
      return recoverSynthesisToReview(`The final synthesis tripped the loop guard (${ex.trip}).`);
    }
    const trips = after.loopTrips + 1;
    store.patchTask(task.id, { loopTrips: trips });
    if (trips < 2) {
      store.transition(task.id, OPEN, "queued", {}, `loop guard: ${ex.trip}`);
      store.enqueue(task.id, "continue", { nudge: ex.trip });
      kick();
      return;
    }
    return escalate(store.task(task.id)!, `the loop guard tripped twice (${ex.trip})`);
  }
  const read = readVerdict(verdictCwd, started, ex.final);
  // A quick chat or triage reply is the deliverable. Asking a second model turn only for a protocol
  // wrapper would turn a 3-second answer into a 20-second one, so a non-empty reply counts as a pass.
  const chatPass = !read.verdict && purpose !== "verdict" && (role === "chat" || role === "triage") && hasDeliverableText(ex.final);
  const triageEmptyFallback = !read.verdict && role === "triage" && !chatPass;
  if (!read.verdict && purpose !== "verdict" && !chatPass && !triageEmptyFallback) {
    endRun("no-verdict");
    store.event(task.id, run.id, { kind: "notice", text: `No verdict (${read.note}). Asking once for it.` });
    return turn(store.task(task.id)!, "verdict", { notes: [], extra: ctx.extra, initiator: "engine", origin, priorFinal: ex.final, baseline, synthesis: ctx.synthesis, attempt: ctx.attempt });
  }
  const verdict: Verdict =
    read.verdict ??
    (chatPass
      ? { decision: "pass", reason: role === "triage" ? "triage reply delivered" : "chat reply delivered", ...(role === "triage" ? { triage: { mode: "reply" } } : {}) }
      : triageEmptyFallback
        ? { decision: "pass", reason: "triage returned no verdict; falling back to explore", triage: { mode: "dispatch", route: "explore", effort: "standard" } }
        : { decision: "fail", reason: "no verdict after one follow-up turn" });
  endRun(verdict.decision, verdict, read.source);
  store.event(task.id, run.id, { kind: "verdict", decision: verdict.decision, reason: verdict.reason, source: read.source });
  if (read.source !== "file") store.ledger({ taskId: task.id, runId: run.id, action: "verdict.fallback", initiator: "engine", device: null, detail: { source: read.source, note: chatPass ? "chat reply delivered without a verdict tag" : (read.note ?? null) } });
  const text = stripVerdict((purpose === "verdict" && ctx.priorFinal ? ctx.priorFinal : ex.final) ?? "");
  // Observe before delivery and change nothing: the answer below is the same string either way.
  observeCandidate({
    taskId: task.id,
    runId: run.id,
    // The request this turn served: the attempt's own trace, the batch's, then the ambient one. The
    // same expression the recall rows use, so the two can be joined without guessing.
    traceId: ctx.attempt?.traceId ?? ctx.traceId ?? currentTrace(),
    answer: text,
    // A verdict turn that restates the previous answer delivers text this run did not write, so the
    // comparison would be against the wrong input.
    attribution: purpose === "verdict" && ctx.priorFinal ? "prior-run" : "this-run",
  });
  await gate(store.task(task.id)!, run, verdict, origin, baseline, text, ctx.synthesis === true);
  } finally {
    // Any early return or exception before the run transitioned leaves the read notes deliverable.
    // Once delivered, the run owns them; a later cancel must not withdraw history.
    if (!delivered) releaseNotes();
  }
}

async function gate(task: Task, run: Run, v: Verdict, origin: RunPurpose, baseline: Baseline | null, final: string, synthesis = false): Promise<void> {
  const store = db();
  if (!articleRequestCurrent(run.brief, store.task(task.id) ?? task)) return;
  if (task.meta[DISCUSSION_META.participant]) return acceptDiscussionMessage(task, run, v);
  if (origin === "chair") {
    if (task.meta[DISCUSSION_ROUND_REVIEW]) return concludeDiscussionRound(task, run, v);
    if (v.decision === "pass" && v.plan) {
      // The chair run that produced this plan names the request it was asked by. A run without an
      // attempt is not possible here (the turn opened one); the fallback keeps legacy rows working.
      const requestTrace = (run.attemptId ? attemptById(run.attemptId)?.traceId : null) ?? currentTrace();
      const bad = createChildren(task, v.plan, v.cast, requestTrace);
      if (bad) {
        const why = `the chair's plan was invalid: ${bad}`;
        store.event(task.id, run.id, { kind: "notice", text: why });
        settle(task.id, "blocked", why);
        openCard({
          taskId: task.id,
          kind: "blocked",
          title: `#${task.id} needs a corrected plan`,
          body: `${why}\n\nThe plan was not started. Choose Try again so a chair can replan against the task's Done when, required artifacts and dependencies.`,
          options: [
            { id: "retry", label: "Try again" },
            { id: "close", label: "Close it" },
          ],
          allowText: true,
          data: { retryChair: "1" },
        });
      } else if (v.keywords?.length) rememberRoutingKeywords(task, v.keywords, "chair", run.id);
      return;
    }
    if (v.decision === "human") return waitInput(task, v.ask ?? v.reason, final);
    settle(task.id, "blocked", `the chair filed no plan: ${v.reason}`);
    return;
  }
  if (origin === "tune") {
    const target = task.meta.tuneRole as Role | undefined;
    if (v.decision !== "pass" || !v.policy || !target) return void settle(task.id, "failed", v.policy ? v.reason : `no policy in the verdict: ${v.reason}`);
    try {
      const row = proposeTemplate(target, v.policy, v.reason);
      settle(task.id, "done", `candidate ${target} v${row.version} on trial`, { result: `Candidate ${target} v${row.version} (${row.hash}) is on trial.` });
    } catch (err) {
      settle(task.id, "failed", `candidate refused: ${(err as Error).message}`);
    }
    return;
  }
  if (task.role === "triage") {
    await handleTriageGate(task, run, v, origin, final);
    return;
  }
  switch (v.decision) {
    case "pass": {
      if (v.keywords?.length) rememberRoutingKeywords(task, v.keywords, "worker", run.id);
      const gateContract = run.brief?.contract ?? task.contract;
      const changed = baseline ? changedArtifacts({ ...task, contract: gateContract }, baseline) : [];
      // The synthesizer receives already-delivered files from its planned parts. Require those
      // files to exist, but do not require the read-mostly synthesis turn to rewrite them and
      // produce a second, non-semantic modification.
      const plannedDeliverables = synthesis && missingPlanDeliverables(task).length === 0;
      if (synthesis && !hasDeliverableText(final)) {
        const detail = "the final synthesis filed a pass with no readable integrated answer";
        recordCheck(task, run, "deliverable", "file", false, detail);
        return reworkOrEscalate({ ...task, contract: gateContract }, [{ id: "deliverable", detail }], final);
      }
      if (baseline && gateContract.artifacts.length && !changed.length && !plannedDeliverables) {
        const detail = `a pass was filed, but none of ${gateContract.artifacts.join(", ")} changed`;
        recordCheck(task, run, "artifacts", "file", false, detail);
        return reworkOrEscalate({ ...task, contract: gateContract }, [{ id: "artifacts", detail }], final);
      }
      const observed = run.snapshot?.changes;
      const snapshotChanged = !!observed && observed.added + observed.modified + observed.deleted > 0;
      if (!hasDeliverableText(final) && !changed.length && !snapshotChanged) {
        const detail = "a pass was filed with no text answer and no changed or created artifact";
        recordCheck(task, run, "deliverable", "file", false, detail);
        return reworkOrEscalate({ ...task, contract: gateContract }, [{ id: "deliverable", detail }], final);
      }
      if (synthesis && pendingPlanAmendments(task).length) {
        const waiting = store.transition(task.id, OPEN, "waiting_child", { result: final }, "replanning for a newer requirement");
        const amendment = waiting && schedulePlanAmendmentReplan(waiting);
        if (amendment && amendment.action !== "none" && amendment.action !== "deferred") return;
      }
      if (store.notes(task.id, "queued").some((n) => n.mode !== "fold")) {
        store.transition(task.id, OPEN, "queued", { result: final }, "new messages arrived during the run");
        enqueueQueuedNotes(task.id);
        kick();
        return;
      }
      if (v.wake) {
        store.addTimer({ taskId: task.id, kind: "followup", dueAt: Date.now() + v.wake.afterMinutes * 60_000, everyMinutes: null, payload: { note: v.wake.note } });
        store.transition(task.id, OPEN, "waiting_timer", { result: final }, `follow-up in ${v.wake.afterMinutes} min: ${v.wake.note}`);
        hostQuiet(`#${task.id} will check back in ${v.wake.afterMinutes} min`, task.id);
        return;
      }
      await finish(task, run, final, changed.length > 0 || snapshotChanged || plannedDeliverables);
      rememberAccepted(task.id, v);
      return;
    }
    case "rework":
      recordCheck(task, run, "self", "judge", false, v.reason);
      return reworkOrEscalate({ ...task, contract: run.brief?.contract ?? task.contract }, [{ id: "self", detail: v.reason }], final);
    case "fail":
      scoreLast(task, false);
      settle(task.id, "failed", v.reason, { result: final || task.result });
      return;
    case "human":
      return waitInput(task, v.ask ?? v.reason, final);
    case "overflow":
      return escalate(task, `overflow: ${v.reason}`, v.brief);
    case "handoff":
      return handoff(task, v);
  }
}

/** Attaches a triage-framed message cleanly onto an existing target conversation and wakes it. */
export function attachTriageToTarget(
  task: Task,
  validTarget: Task,
  plan: ReturnType<typeof resolveDispatchPlan>,
  actor: { device: string; scope: string },
  opts: { runId?: string | null; personRowId?: number | null; latestAsk: string; libraryReply?: string | null; note?: string | null; notice?: string | null },
): void {
  const store = db();
  const resume = opts.personRowId ? conversationResume(validTarget, opts.latestAsk) : undefined;
  const row = opts.personRowId ? store.threadRow(opts.personRowId) : null;
  const files = row?.attachments ?? [];
  const moved = files.length ? moveForTask(files, validTarget.id, task.rootId, "") : [];
  const pendingMemory = task.meta.pendingMemory;
  const nextMeta: Record<string, string> = { ...task.meta, mergedInto: validTarget.id, triageMode: "dispatch" };
  delete nextMeta.pendingTriagePlan;
  delete nextMeta.triageLocating;
  delete nextMeta.pendingMemory;
  if (pendingMemory) {
    try {
      const pending = JSON.parse(pendingMemory) as { writes?: import("../types").MemoryWrite[]; origin?: import("../types").MemoryOrigin; sourceRef?: string };
      stageMemory(validTarget, pending.writes ?? [], pending.sourceRef ?? validTarget.id, pending.origin ?? "model");
    } catch {}
  }
  store.putTask({ ...task, status: "cancelled", statusReason: `continued in #${validTarget.id}`, meta: nextMeta });
  const pieces = [
    opts.latestAsk,
    opts.note?.trim() ? `[Note from person: ${opts.note.trim()}]` : "",
    opts.libraryReply ? `[Host saved to Library: ${opts.libraryReply}]` : "",
  ].filter(Boolean);
  const noteText = pieces.join("\n\n");
  const note = store.putNote({ id: newId("n_"), taskId: validTarget.id, text: noteText.slice(0, 8000), mode: "push", status: "queued", device: actor.device, createdAt: Date.now(), readAt: null, attachments: moved });
  const amendment = capturePlanAmendment(validTarget.id, note, { device: actor.device });
  const target = amendment ? (store.task(validTarget.id) ?? validTarget) : upgradeTargetTask(
    validTarget,
    plan,
    (r) => lowerTrust(validTarget.ceiling, defaultTrust(r)),
    (g, r, e, res) => (res ? researchContract() : propose(g, r, e)),
    opts.latestAsk,
  );
  if (opts.libraryReply) hostSay(opts.libraryReply, target.id, "status");
  store.event(target.id, null, { kind: "steer", noteId: note.id, text: note.text, phase: "queued" });
  if (opts.personRowId) {
    store.reframeRow(opts.personRowId, target.id, { decision: "continue", taskId: target.id, reason: "followup", confidence: 0.9, alt: null, noteId: note.id, resume }, files.length ? moved : undefined);
    const updated = store.task(target.id) ?? target;
    conversationState(updated);
  }
  if (opts.notice) hostSay(opts.notice, target.id, "status");
  store.event(target.id, null, { kind: "notice", text: `已续接「${conversationName(target)}」` });
  store.ledger({
    taskId: target.id,
    runId: opts.runId ?? null,
    action: "triage.dispatch",
    initiator: "engine",
    device: actor.device,
    detail: { from: task.id, target: target.id, route: plan.route, effort: plan.effort, web: plan.web },
  });
  const running = live.has(target.id) || scanActive(target.id);
  if (!amendment && !running && target.status !== "waiting_child" && target.status !== "verifying" && target.status !== "needs_route") {
    store.enqueue(target.id, "note", { noteId: note.id, initiator: "person" });
  }
  kick();
}

/** A direct triage reply still belongs to the selected old conversation, without waking a worker. */
function attachReplyToTarget(task: Task, target: Task, personRowId: number | null, reply: string, actor: { device: string; scope: string }): void {
  const store = db();
  const resume = personRowId ? conversationResume(target, null) : undefined;
  const row = personRowId ? store.threadRow(personRowId) : null;
  const moved = row?.attachments?.length ? moveForTask(row.attachments, target.id, task.rootId, "") : [];
  const refs = row?.attachments?.length ? moved : (row?.attachments ?? []);
  const meta: Record<string, string> = { ...task.meta, mergedInto: target.id, triageDone: "1", triageMode: "reply" };
  delete meta.pendingMemory;
  store.transition(task.id, OPEN, "cancelled", { result: reply, meta }, `answered in #${target.id}`);
  if (task.meta.pendingMemory) {
    try {
      const pending = JSON.parse(task.meta.pendingMemory) as { writes?: import("../types").MemoryWrite[]; origin?: import("../types").MemoryOrigin; sourceRef?: string };
      stageMemory(target, pending.writes ?? [], pending.sourceRef ?? target.id, pending.origin ?? "model");
    } catch {}
  }
  if (personRowId) store.reframeRow(personRowId, target.id, { decision: "continue", taskId: target.id, reason: "followup", confidence: 0.9, alt: null, noteId: null, resume }, refs);
  const result = hostSay(reply, target.id, "report");
  store.event(target.id, null, { kind: "notice", text: `已续接「${conversationName(target)}」` });
  store.ledger({ taskId: target.id, runId: null, action: "triage.reply", initiator: "engine", device: actor.device, detail: { from: task.id, target: target.id, rowId: result.id } });
  conversationState(store.task(target.id) ?? target);
}

/** Dispatches a confirmed triage plan onto `task`, transitioning it from triage into its worker role. */
export function dispatchTriagePlan(
  task: Task,
  plan: ReturnType<typeof resolveDispatchPlan>,
  reason: string,
  actor: { device: string; scope: string },
  opts: { runId?: string | null; origin?: RunPurpose; latestAsk?: string; libraryReply?: string | null; approved?: boolean; note?: string | null } = {},
): void {
  const store = db();
  const origin = opts.origin ?? "work";
  const latestAsk = opts.latestAsk ?? latestPersonRequest(task);
  const trust = lowerTrust(task.ceiling, defaultTrust(plan.route));
  const goalForWork = origin === "continue" ? latestAsk : task.goal;
  const capabilityMatch = recognizeCapability(latestAsk, task.meta.capabilityLanguage === "zh" || task.meta.capabilityLanguage === "en" ? task.meta.capabilityLanguage : task.meta.articleLanguage === "zh" || task.meta.articleLanguage === "en" ? task.meta.articleLanguage : null);
  const request = capabilityMatch?.request ?? null;
  const contract = request?.contract ?? (plan.research ? researchContract() : propose(goalForWork, plan.route, plan.effort));
  const templatePlan = plan.research ? researchTemplate({ goal: goalForWork }) : null;
  const fanout = templatePlan?.key === "general" ? researchSubquestions(goalForWork) : null;
  const baseMeta = { ...task.meta };
  delete baseMeta.pendingTriagePlan;
  if (capabilityMatch) {
    for (const key of ["research", "researchTurnActive", "researchPlan", "researchFanout", "strictPlanReview", "synthesized"]) delete baseMeta[key];
  }
  const meta: Record<string, string> = {
    ...baseMeta,
    triageDone: "1",
    triageMode: "dispatch",
    ...(capabilityMatch ? { ...capabilityMatch.request.meta, ...resetCapabilityRequest(task, capabilityMatch) } : {}),
    ...(opts.approved ? { triageApproved: "1" } : {}),
    ...(plan.browser ? { browser: "1" } : {}),
    ...(plan.packs ? { packs: plan.packs } : {}),
    ...(plan.research
      ? {
          research: "1",
          researchTurnActive: "1",
          ...(templatePlan ? { researchPlan: templatePlan.key } : {}),
          ...(fanout ? { researchFanout: JSON.stringify(fanout) } : {}),
        }
      : {}),
  };
  const updated = store.transition(
    task.id,
    OPEN,
    "queued",
    {
      route: request?.route ?? plan.route,
      role: request?.route ?? plan.route,
      effort: request?.effort ?? plan.effort,
      goal: request?.goal ?? goalForWork,
      shape: request?.shape ?? plan.shape,
      web: request?.web ?? plan.web,
      trust,
      contract,
      contractTier: "auto",
      visited: [plan.route],
      reworks: 0,
      meta,
      budget: {
        toolCalls: task.budget.toolCalls + plan.addBudget.toolCalls,
        minutes: task.budget.minutes + plan.addBudget.minutes,
        cost: task.budget.cost + plan.addBudget.cost,
      },
    },
    `triage → ${plan.route}/${plan.effort}${plan.web ? " (web)" : ""}`,
  );
  if (!updated) return;
  const h = selectHarness({
    route: updated.route ?? plan.route,
    effort: updated.effort,
    role: request || (updated.shape !== "orchestrated" || plan.research) ? "worker" : "chair",
    web: updated.web,
  });
  store.event(task.id, opts.runId ?? null, {
    kind: "route",
    route: plan.route,
    effort: plan.effort,
    shape: updated.shape,
    harness: h?.manifest.id ?? "none",
    confidence: 1,
    reason: `triage: ${reason}`,
  });
  store.ledger({
    taskId: task.id,
    runId: opts.runId ?? null,
    action: "triage.dispatch",
    initiator: opts.approved ? "person" : "engine",
    device: actor.device,
    detail: { target: task.id, route: updated.route, effort: updated.effort, web: updated.web, research: plan.research, shape: updated.shape, approved: !!opts.approved },
  });
  if (opts.libraryReply) hostSay(opts.libraryReply, task.id, "status");
  started(updated, h?.manifest.id ?? "?");
  const extraCtx: { name: string; text: string; source?: string }[] = [];
  if (opts.libraryReply) {
    extraCtx.push({
      name: "library-saved",
      text: `The host already executed the Library action before this worker run:\n${opts.libraryReply}`,
      source: "engine",
    });
  }
  if (opts.note?.trim()) {
    extraCtx.push({
      name: "person-approval-note",
      text: `The person approved this action with the following note:\n${opts.note.trim()}`,
      source: "person",
    });
  }
  if (origin === "continue" && task.result) {
    extraCtx.push({
      name: "prior-reply",
      text: `Earlier light reply in this conversation:\n${task.result.slice(0, 1500)}\n\nLatest request from the person:\n${latestAsk}`,
      source: "engine",
    });
  }
  // The front desk's request is the one this worker answers. It cannot be the event's trace — that
  // request is already consumed by the triage attempt — so it rides in the payload for labelling.
  const dispatchedFrom = opts.runId ? (attemptById(store.run(opts.runId)?.attemptId ?? "")?.traceId ?? null) : null;
  store.enqueue(
    task.id,
    "start",
    { initiator: "person", ...(dispatchedFrom ? { recallOrigin: dispatchedFrom } : {}), ...(extraCtx.length ? { context: extraCtx } : {}) },
    `triage-dispatch:${task.id}:${opts.runId ?? Date.now()}`,
  );
  kick();
}

/**
 * Front-desk triage gate (Route C).
 *
 * The triage harness runs with zero tools and read trust; it either replies directly (reply/idea/ack/status)
 * or emits a validated dispatch decision. Host policy always bounds trust (`lowerTrust(ceiling, defaultTrust(route))`),
 * validates `frameTarget` against the exact candidate list offered to triage, pauses irreversible external
 * or host-level `operate` dispatches behind an explicit approval card, and executes any deterministic
 * Library action before dispatching compound work.
 */
async function handleTriageGate(task: Task, run: Run, v: Verdict, origin: RunPurpose, final: string): Promise<void> {
  const store = db();
  const actor = actorFromTask(task);
  const latestAsk = latestPersonRequest(task);
  const currentRequest = origin === "continue" ? latestAsk : undefined;
  const capabilityMatch = recognizeCapability(latestAsk, task.meta.capabilityLanguage === "zh" || task.meta.capabilityLanguage === "en" ? task.meta.capabilityLanguage : task.meta.articleLanguage === "zh" || task.meta.articleLanguage === "en" ? task.meta.articleLanguage : null);
  const request = capabilityMatch?.request ?? null;
  const proposed = task.meta.triageAllowFrame !== "1" && (v.triage?.locate || v.triage?.mode === "locate")
    ? { mode: "dispatch" as const, route: "explore" as const }
    : v.triage ?? { mode: "reply" as const };
  const decision = request
    ? { mode: "dispatch" as const, route: "explore" as const, effort: "standard" as const, web: true, research: false }
    : proposed.mode === "reply" && requestsDiscussion(currentRequest || task.meta.triageOriginal || task.goal)
    ? { ...proposed, mode: "dispatch" as const }
    : proposed;
  const personRowId = task.meta.personRowId ? Number(task.meta.personRowId) : null;
  const person = personRowId ? store.threadRow(personRowId) : null;
  const explicitMemory = person ? personMemoryRequest(task, person.text) : null;
  const memoryNotice = explicitMemory ? `已记住（${explicitMemory.area === "research" ? "科研" : explicitMemory.area === "life" ? "生活" : "通用"}范围）。` : null;
  const validTarget = !request && origin === "work" ? resolveTriageTarget(task, decision.frameTarget) : null;
  if (explicitMemory && person && decision.mode !== "locate" && !decision.locate) commitPersonMemory(validTarget ?? task, person.text, actor, `row:${person.id}`);
  let libraryReply: string | null = null;
  const dispatchCurrent = (plan: ReturnType<typeof resolveDispatchPlan>, reason: string) =>
    dispatchTriagePlan(task, plan, reason, actor, { runId: run.id, origin, latestAsk, libraryReply });

  if (task.meta.triageAllowFrame === "1" && (decision.locate || decision.mode === "locate")) {
    const offered = pinnedTriageCandidates(task);
    const asked = decision.frameCandidates?.flatMap((id) => offered.filter((candidate) => candidate.id === id)) ?? [];
    const candidates = (asked.length ? asked : offered).slice(0, 3);
    if (!candidates.length) {
      if (explicitMemory && person) commitPersonMemory(task, person.text, actor, `row:${person.id}`);
      dispatchCurrent(resolveDispatchPlan(task, { mode: "dispatch", route: "explore", effort: "quick" }, latestAsk), "no earlier conversation matched; starting a new one");
      return;
    }
    stageMemory(task, v.remember ?? [], `row:${personRowId ?? task.id}`);
    task = store.task(task.id) ?? task;
    const pending = JSON.stringify({
      latestAsk,
      candidates: candidates.map((candidate) => candidate.id),
      plan: resolveDispatchPlan(task, { ...decision, route: decision.route === "operate" ? "explore" : decision.route }, latestAsk),
    });
    // Same rule for "which conversation does this continue?": the question is the triage's answer,
      // and a conversation nobody can open is a question nobody can answer.
      store.transition(task.id, OPEN, "waiting_input", { meta: { ...task.meta, triageMode: "locate", triageLocating: "1", triageDone: "1", pendingTriagePlan: pending, ...(memoryNotice ? { memoryNotice } : {}) } }, "waiting for you to choose the conversation");
    const zh = task.meta.language === "zh" || /\p{Script=Han}/u.test(latestAsk);
    openCard({
      taskId: task.id,
      kind: "approval",
      title: zh ? "这条消息要接着哪段会话？" : "Which conversation does this continue?",
      body: candidates.map((candidate) => `${candidate.displayName ?? candidate.title} — ${candidate.match?.[zh ? "zh" : "en"] ?? candidate.summary}`).join("\n"),
      options: [
        ...candidates.map((candidate) => ({ id: `use:${candidate.id}`, label: zh ? `续接「${candidate.displayName ?? candidate.title}」` : `Continue ${candidate.displayName ?? candidate.title}` })),
        { id: "new", label: zh ? "另开会话" : "Start a new conversation" },
        { id: "cancel", label: zh ? "取消" : "Cancel" },
      ],
      allowText: false,
      data: { triageLocate: "1" },
    });
    return;
  }

  if (!request && decision.library) {
    if (decision.library.action === "save" && decision.library.url) {
      const wechat = isWechatUrl(decision.library.url);
      const intent = { kind: "save" as const, url: decision.library.url, wechat, text: latestAsk };
      libraryReply = wechat
        ? await runWechatLibraryIntent(intent, actor, { readArticle: decision.library.readWechat === true })
        : await runLibrarySaveAsync(intent, actor);
    } else if (decision.library.action === "list") {
      libraryReply = runLibraryIntent({ kind: "list", query: decision.library.query ?? "" }, actor);
    }
    store.ledger({
      taskId: task.id,
      runId: run.id,
      action: "triage.library",
      initiator: "engine",
      device: actor.device,
      detail: { action: decision.library.action, url: decision.library.url ?? null, query: decision.library.query ?? null },
    });
  }

  if (validTarget && personRowId && (decision.mode === "dispatch" || decision.mode === "reply")) {
    const needsConfirm = decision.mode === "dispatch" && (Boolean(decision.confirm) || ((decision.route ?? "explore") === "operate" && task.meta.triageApproved !== "1"));
    if (decision.mode === "reply") {
      const reply = libraryReply ?? final;
      if (!hasDeliverableText(reply)) {
        dispatchCurrent(resolveDispatchPlan(task, { mode: "dispatch", route: "explore", effort: "standard" }, latestAsk), "empty triage reply fallback");
        return;
      }
      if (v.keywords?.length) rememberRoutingKeywords(validTarget, v.keywords, "worker", run.id);
      stageMemory(task, v.remember ?? [], `row:${personRowId ?? task.id}`);
      task = store.task(task.id) ?? task;
      attachReplyToTarget(task, validTarget, personRowId, reply, actor);
      if (memoryNotice) hostSay(memoryNotice, validTarget.id, "status");
      if (store.task(validTarget.id)?.status === "done") rememberAccepted(validTarget.id, v);
      return;
    }
    if (!needsConfirm) {
      const plan = resolveDispatchPlan(task, decision, latestAsk);
      stageMemory(task, v.remember ?? [], `row:${personRowId ?? task.id}`);
      task = store.task(task.id) ?? task;
      attachTriageToTarget(task, validTarget, plan, actor, { runId: run.id, personRowId, latestAsk, libraryReply, notice: memoryNotice });
      return;
    }
  }

  stageMemory(task, v.remember ?? [], `row:${personRowId ?? task.id}`);
  task = store.task(task.id) ?? task;

  switch (decision.mode) {
    case "status": {
      const text = validTarget && personRowId ? taskStatus(validTarget) : origin === "continue" ? taskStatus(task) : statusSummary(task.id);
      scoreLast(task, true);
      if (validTarget && personRowId) {
        if (task.meta.pendingMemory) {
          try {
            const pending = JSON.parse(task.meta.pendingMemory) as { writes?: import("../types").MemoryWrite[]; origin?: import("../types").MemoryOrigin; sourceRef?: string };
            stageMemory(validTarget, pending.writes ?? [], pending.sourceRef ?? validTarget.id, pending.origin ?? "model");
          } catch {}
        }
        attachReplyToTarget(task, validTarget, personRowId, text, actor);
        if (memoryNotice) hostSay(memoryNotice, validTarget.id, "status");
        return;
      }
      settle(task.id, "done", undefined, { result: text, meta: { ...task.meta, triageMode: "status", triageDone: "1" } });
      commitStagedMemory(task.id, actor);
      return;
    }
    case "ack": {
      if (validTarget && personRowId) {
        store.putTask({ ...task, status: "cancelled", statusReason: `acknowledged in #${validTarget.id}`, meta: { ...task.meta, mergedInto: validTarget.id, triageMode: "ack", triageDone: "1" } });
        store.reframeRow(personRowId, validTarget.id, { decision: "ack", taskId: validTarget.id, reason: "ack", confidence: 0.9, alt: null, noteId: null });
        if (memoryNotice) hostSay(memoryNotice, validTarget.id, "status");
        store.ledger({ taskId: validTarget.id, runId: run.id, action: "triage.ack", initiator: "engine", device: actor.device, detail: { from: task.id, target: validTarget.id } });
        return;
      }
      scoreLast(task, true);
      settle(task.id, "done", undefined, { result: "", meta: { ...task.meta, triageMode: "ack", triageDone: "1" } });
      commitStagedMemory(task.id, actor);
      return;
    }
    case "idea": {
      const ideaText = task.meta.triageOriginal ?? latestAsk;
      if (validTarget && personRowId && FINAL.includes(validTarget.status)) {
        store.putTask({ ...task, status: "cancelled", statusReason: `kept idea in #${validTarget.id}`, meta: { ...task.meta, mergedInto: validTarget.id, triageMode: "idea", triageDone: "1" } });
        const note = store.putNote({ id: newId("n_"), taskId: validTarget.id, text: ideaText.slice(0, 8000), mode: "fold", status: "queued", device: actor.device, createdAt: Date.now(), readAt: null, attachments: [] });
        store.event(validTarget.id, null, { kind: "steer", noteId: note.id, text: note.text, phase: "queued" });
        store.reframeRow(personRowId, validTarget.id, { decision: "continue", taskId: validTarget.id, reason: "followup", confidence: 0.9, alt: null, noteId: note.id });
        if (memoryNotice) hostSay(memoryNotice, validTarget.id, "status");
        openCard({
          taskId: validTarget.id,
          kind: "idea",
          title: `Kept your idea in #${validTarget.id}`,
          body: "It goes into this conversation's next turn. Nothing runs now.",
          options: [{ id: "work", label: "Work on it now" }, { id: "keep", label: "Just keep it" }],
          allowText: false,
        });
        return;
      }
      const reply = hasDeliverableText(final) ? final : "Noted your idea.";
      scoreLast(task, true);
      settle(task.id, "done", undefined, { result: reply, meta: { ...task.meta, kind: "idea", idea: ideaText, triageMode: "idea", triageDone: "1" } });
      commitStagedMemory(task.id, actor);
      commitMemory(task.id, [{ key: `idea-${task.id}`, subject: "ideas", text: ideaText, scope: "long", area: "general" }], actor, { origin: "model", sourceRef: personRowId ? `row:${personRowId}` : task.id });
      return;
    }
    case "reply": {
      if (v.decision === "fail") {
        scoreLast(task, false);
        settle(task.id, "failed", v.reason, { result: final || task.result, meta: { ...task.meta, triageDone: "1" } });
        return;
      }
      if (v.decision === "human") {
        if (memoryNotice) hostSay(memoryNotice, task.id, "status");
        store.transition(task.id, OPEN, "waiting_input", { meta: { ...task.meta, triageDone: "1", triageMode: "reply" } }, "waiting for your answer");
        return waitInput(task, v.ask ?? v.reason, final);
      }
      const reply = libraryReply ?? final;
      if (!hasDeliverableText(reply)) {
        // Fail closed: never settle an empty triage reply as done; dispatch ordinary work instead.
        dispatchCurrent(resolveDispatchPlan(task, { mode: "dispatch", route: "explore", effort: "standard" }, currentRequest), "empty triage reply fallback");
        return;
      }
      if (v.keywords?.length) rememberRoutingKeywords(task, v.keywords, "worker", run.id);
      if (validTarget && personRowId) {
        if (task.meta.pendingMemory) {
          try {
            const pending = JSON.parse(task.meta.pendingMemory) as { writes?: import("../types").MemoryWrite[]; origin?: import("../types").MemoryOrigin; sourceRef?: string };
            stageMemory(validTarget, pending.writes ?? [], pending.sourceRef ?? validTarget.id, pending.origin ?? "model");
          } catch {}
        }
        attachReplyToTarget(task, validTarget, personRowId, reply, actor);
        if (memoryNotice) hostSay(memoryNotice, validTarget.id, "status");
        const target = store.task(validTarget.id) ?? validTarget;
        rememberAccepted(target.id, v);
        return;
      }
      if (memoryNotice) hostSay(memoryNotice, task.id, "status");
      if (store.notes(task.id, "queued").some((n) => n.mode !== "fold")) {
        store.transition(task.id, OPEN, "queued", { result: reply, meta: { ...task.meta, triageDone: "1", triageMode: "reply" } }, "new messages arrived during triage");
        enqueueQueuedNotes(task.id);
        kick();
        return;
      }
      if (v.wake) {
        store.addTimer({ taskId: task.id, kind: "followup", dueAt: Date.now() + v.wake.afterMinutes * 60_000, everyMinutes: null, payload: { note: v.wake.note } });
        store.transition(task.id, OPEN, "waiting_timer", { result: reply, meta: { ...task.meta, triageDone: "1", triageMode: "reply" } }, `follow-up in ${v.wake.afterMinutes} min: ${v.wake.note}`);
        hostSay(reply, task.id, "report");
        hostQuiet(`#${task.id} will check back in ${v.wake.afterMinutes} min`, task.id);
        return;
      }
      scoreLast(task, true);
      settle(task.id, "done", undefined, { result: reply, meta: { ...task.meta, triageMode: "reply", triageDone: "1" } });
      rememberAccepted(task.id, v);
      return;
    }
    case "dispatch": {
      const plan = resolveDispatchPlan(task, decision, currentRequest);
      const needsConfirm = Boolean(decision.confirm) || (plan.route === "operate" && task.meta.triageApproved !== "1");
      if (needsConfirm) {
        const why = decision.confirm || "This request invokes host-level execution (`operate`) with elevated permissions. Confirm before VicBot runs it.";
        const pending = JSON.stringify({ plan, reason: v.reason, origin, latestAsk, libraryReply });
        const effectiveTrust = plan.shape === "orchestrated" && plan.browser ? lowerTrust(task.ceiling, "workspace") : lowerTrust(task.ceiling, defaultTrust(plan.route));
        const body = [
          why,
          "",
          `Route: ${plan.route} · Effort: ${plan.effort} · Trust ceiling: ${effectiveTrust}${plan.browser ? " · Browser: enabled" : ""}`,
          `Request: ${short(latestAsk, 300)}`,
        ].join("\n");
        store.transition(
          task.id,
          OPEN,
          "waiting_input",
          {
            // A gate is a finished triage that is waiting for the person. Leaving `triageDone` unset
            // made the client treat the conversation as still being sorted: it hid it from every list and
            // refused to open it, so the card asking for approval could only be answered from the CLI.
            meta: { ...task.meta, triageMode: "confirm", triageDone: "1", pendingTriagePlan: pending },
          },
          "awaiting your confirmation",
        );
        openCard({
          taskId: task.id,
          kind: "approval",
          title: `#${task.id} needs confirmation before running`,
          body,
          options: [
            { id: "approve", label: "Approve & run", irreversible: plan.route === "operate" || plan.browser },
            { id: "cancel", label: "Cancel" },
          ],
          allowText: true,
          data: { triageConfirm: "1" },
        });
        store.ledger({
          taskId: task.id,
          runId: run.id,
          action: "triage.confirm",
          initiator: "engine",
          device: actor.device,
          detail: { route: plan.route, effort: plan.effort, reason: why },
        });
        return;
      }
      if (validTarget && personRowId) {
        attachTriageToTarget(task, validTarget, plan, actor, { runId: run.id, personRowId, latestAsk, libraryReply, notice: memoryNotice });
        return;
      }
      // Guardrail against silent workspace splitting: if triage dispatches a build task into a
      // fresh empty folder while the request explicitly names file(s) owned by an existing recent
      // workspace, pause and ask the person whether to continue in that workspace instead of
      // recreating a duplicate copy in isolation.
      if (
        plan.route === "build" &&
        task.meta[CUSTOM_CWD_META] !== "1" &&
        task.meta.triageAllowFrame === "1" &&
        task.meta.workspaceApproved !== "1" &&
        isWorkspaceEmpty(task.cwd)
      ) {
        const wsMatches = findWorkspaceMatches(latestAsk, task.id);
        if (wsMatches.length) {
          const pending = JSON.stringify({
            plan,
            reason: v.reason,
            origin,
            latestAsk,
            libraryReply,
            matches: wsMatches.map((m) => m.task.id),
          });
          const matchLines = wsMatches.map(
            (m) => `- #${m.task.id} (${basename(m.task.cwd)}): ${m.matchedFiles.slice(0, 4).join(", ")} — ${short(m.task.title, 80)}`,
          );
          const body = [
            "This coding request names existing file(s) that are not in the new empty folder, but were found in a recent workspace:",
            ...matchLines,
            "",
            "Choose an existing workspace to continue in place, or start fresh in a new empty folder.",
          ].join("\n");
          store.transition(
            task.id,
            OPEN,
            "waiting_input",
            { meta: { ...task.meta, triageMode: "confirm", pendingTriagePlan: pending } },
            "existing workspace found; waiting for your choice",
          );
          openCard({
            taskId: task.id,
            kind: "approval",
            title: `#${task.id} found an existing workspace for this file`,
            body,
            options: [
              ...wsMatches.slice(0, 2).map((m) => ({ id: `use:${m.task.id}`, label: `Continue in #${m.task.id} (${basename(m.task.cwd)})` })),
              { id: "fresh", label: "Start fresh in new folder" },
              { id: "cancel", label: "Cancel" },
            ],
            allowText: true,
            data: { triageWorkspacePick: "1" },
          });
          store.ledger({
            taskId: task.id,
            runId: run.id,
            action: "triage.workspace_pick",
            initiator: "engine",
            device: actor.device,
            detail: { matches: wsMatches.map((m) => ({ taskId: m.task.id, files: m.matchedFiles })) },
          });
          return;
        }
      }
      dispatchCurrent(plan, v.reason);
      return;
    }
  }
}

/**
 * Verification, then done. Deterministic checks, then a review on another harness, then the person.
 *
 * The review is part of the try that produced the result, so it runs under that try's authorisation.
 * When the result arrived with a run, the run's own attempt is used; when verification is resumed after
 * a restart there is no run left to ask, so the scheduler issues one here — this function *is* the
 * scheduler's tail, and the reviewer it starts still has to name the attempt it is running as.
 */
export async function finish(
  task: Task,
  run: Run | null,
  result: string,
  artifactDelivered = false,
  attemptId: string | null = run?.attemptId ?? null,
): Promise<void> {
  const store = db();
  // The identity gate, before anything at all is written. Verification is the last place a result can
  // be published, and the review found it accepting work from an attempt that had already been
  // replaced, revoked or never had the capability. `finish` does not mint an attempt: a request to
  // verify without one is refused, not authorised.
  const refuse = (why: string): void => {
    store.event(task.id, run?.id ?? null, { kind: "permit", action: "refused", ...(attemptId ? { attemptId } : {}), reason: why });
  };
  // A refusal parks the task only when nothing else holds a permission for it: a newer attempt owns the
  // task and will report for itself, and parking it here would take work away from the execution that
  // is entitled to it. When nothing is live the task goes to `blocked` — one terminal notice to its
  // parent and a state a person can act on, instead of a `verifying` row that will never speak again.
  const park = (why: string): void => {
    const live = currentAttempt(task.id);
    if (live && (live.state === "issued" || live.state === "running")) return;
    settle(task.id, "blocked", `verification was refused: ${why}`);
  };
  if (!attemptId) {
    refuse("verification was asked for without an attempt to submit under");
    return park("no attempt");
  }
  const entry = stillAuthorised(task.id, attemptId);
  if (entry) {
    refuse(entry);
    return park(entry);
  }
  if (!articleRequestCurrent(run?.brief, store.task(task.id) ?? task)) return;
  const capabilityUnavailable = (): void => {
    const current = store.task(task.id) ?? task;
    try {
      const capability = capabilityForTask(current);
      if (capability) capability.fail?.(current, current.statusReason ?? "the capability did not produce a usable result");
      else if (current.meta.articleUnderstanding) failArticleUnderstanding(current.meta.articleUnderstanding, current.id);
    } catch (err) {
      store.event(task.id, run?.id ?? null, { kind: "notice", text: `The capability could not record its unavailable result: ${(err as Error).message}` });
    }
  };
  // This is the last line of defence for every caller, including a verification wake after a
  // restart. A pass with neither readable text nor a changed artifact is not a deliverable.
  if (!artifactDelivered && !hasDeliverableText(result)) {
    const detail = "the answer is empty and no changed or created artifact was recorded";
    recordCheck(task, run, "deliverable", "file", false, detail);
    capabilityUnavailable();
    return reworkOrEscalate(task, [{ id: "deliverable", detail }], result);
  }
  if (task.meta.strictPlanReview === "1") {
    const detail = discussionTraceError(task, result);
    if (detail) {
      recordCheck(task, run, "discussion-trace", "judge", false, detail);
      return reworkOrEscalate(task, [{ id: "discussion-trace", detail }], result);
    }
  }
  // The candidate is kept apart from the accepted result. Until a check passes and the attempt that
  // produced it is still the one that may run, it is not the task's answer: the review's probe read it
  // out of `Task.result` while it was still only a proposal.
  const before = store.task(task.id) ?? task;
  const pendingMeta = { ...before.meta, pendingResult: result, pendingAttempt: attemptId, pendingSince: String(Date.now()) };
  if (!store.transition(task.id, OPEN, "verifying", { meta: pendingMeta })) return;
  const current = store.task(task.id)!;
  // The verdict belongs to the brief this run was given. A contract edited after the run started
  // must not retroactively judge work the worker never saw; the next turn uses the new contract.
  const pinned: Task = { ...current, result, ...(run?.brief ? { contract: run.brief.contract } : {}) };
  if (run?.brief && briefChanged(run.brief, current)) {
    store.event(current.id, run.id, { kind: "notice", text: "The contract changed after this run started; this verdict uses the brief the run was given. The next turn uses the current contract." });
  }
  const acceptance = pinned.contract.acceptance;
  const reviewTask = pinned.meta.strictPlanReview === "1" && !acceptance.some((check) => check.kind === "judge")
    ? {
        ...pinned,
        contract: {
          ...pinned.contract,
          acceptance: [...acceptance, { id: "discussion-review", kind: "judge" as const, rubric: "Check the integrated answer, evidence and unresolved objections against the task contract." }],
        },
      }
    : pinned;
  const { outcomes, human, artifacts } = await verify(reviewTask, (check) => (check.kind === "support" ? supportReview(reviewTask, check, result, undefined, attemptId) : review(reviewTask, check, result, attemptId)));
  const now = store.task(task.id)!;
  if (now.status === "cancelled") return;
  // Verification awaits — a reviewer can take minutes — and the attempt that started it can be replaced
  // or revoked in that window. Nothing below this line may run for an execution that is no longer the
  // one that may act: no check rows that read as a pass, no artifact receipts, no memory, no result.
  const late = stillAuthorised(task.id, attemptId);
  if (late) {
    refuse(late);
    clearPending(task.id, attemptId);
    return park(late);
  }
  for (const o of outcomes) recordCheck(pinned, run, o.check.id, o.check.kind, o.ok, o.detail, o.receipt);
  if (artifacts.length) {
    // The receipt is the direct observation: path, size and SHA-256. It does not replace a check
    // that the artifact is correct, but it makes "which file did this pass inspect?" answerable.
    store.event(task.id, run?.id ?? null, { kind: "artifacts", artifacts });
    store.ledger({ taskId: task.id, runId: run?.id ?? null, action: "verify.artifacts", initiator: "engine", device: null, detail: { artifacts } });
  }
  if (pendingPlanAmendments(now).length) {
    const waiting = store.transition(now.id, ["verifying"], "waiting_child", {}, "replanning for a newer requirement");
    const amendment = waiting && schedulePlanAmendmentReplan(waiting);
    if (amendment && (amendment.action === "scheduled" || amendment.action === "blocked")) return;
    if (waiting) store.transition(now.id, ["waiting_child"], "verifying", {}, "finishing the current checks");
  }
  const failed = outcomes.filter((o) => !o.ok);
  if (failed.length) {
    capabilityUnavailable();
    const blocked = failed.find((o) => o.blocked);
    if (blocked) {
      // A review stopped by the host guard is not a missing or broken reviewer; it needs the
      // guard's own card, whose retry does not pretend to fund the host.
      if (blocked.detail.includes("daily spending guard")) return blockOnDailyCap(now, blocked.detail);
      return blockOnReview(now, blocked.detail);
    }
    return reworkOrEscalate({ ...now, contract: pinned.contract }, failed.map((o) => ({ id: o.check.id, detail: o.detail })), result);
  }
  if (human.length) {
    openCard({
      taskId: task.id,
      kind: "approval",
      title: `#${task.id} needs your check`,
      body: `${human.map((c) => `- ${c.ask}`).join("\n")}\n\n${short(result)}`,
      options: [
        { id: "approve", label: "Approve" },
        { id: "reject", label: "Send back" },
      ],
      allowText: true,
    });
    store.transition(task.id, ["verifying"], "waiting_input", {}, "waiting for your check");
    return;
  }
  const capability = capabilityForTask(now);
  if (capability) {
    try {
      const suggestions: import("../types").MemoryWrite[] = [];
      const delivery = capability.deliver(now, result, {
        commitMemory: (taskId, writes, opts = {}) => {
          if (!capability.permissions.memoryCandidate || taskId !== now.id) throw new Error(`capability "${capability.id}" cannot write this memory`);
          if (capability.id !== "article-reading" || !explicitlyRememberArticle(now.meta.articleRequest ?? "")) {
            suggestions.push(...writes.map((write) => ({ ...write, sourceRef: opts.sourceRef ?? now.id })));
            return [];
          }
          return commitMemory(taskId, writes, { device: "engine", scope: "full" }, { origin: "plugin", sourceRef: opts.sourceRef, requireDone: false, approved: true });
        },
        proposeMemory: (taskId, writes, sourceRef) => {
          if (!capability.permissions.memoryCandidate || taskId !== now.id) throw new Error(`capability "${capability.id}" cannot propose this memory`);
          return writes.map((write) => {
            const decision = memoryProposalDecision(now, write);
            if (!decision) suggestions.push({ ...write, sourceRef });
            return decision;
          });
        },
      });
      const failed = delivery.checks.filter((check) => !check.ok && check.blocking !== false);
      for (const check of delivery.checks) recordCheck(pinned, run, check.id, check.kind ?? "capability", check.ok, check.detail);
      if (failed.length) return reworkOrEscalate({ ...now, contract: pinned.contract }, failed.map((check) => ({ id: check.id, detail: check.detail })), result);
      const final = delivery.result;
      // Re-checked once more, at the write itself: `settle` checks again inside its transaction, so a
      // permission lost during delivery cannot publish this result either.
      const drifted = stillAuthorised(task.id, attemptId);
      if (drifted) {
        refuse(drifted);
        return park(drifted);
      }
      scoreLast(now, true);
      if (suggestions.length) stageMemory(now, suggestions, now.id, "plugin");
      settle(task.id, "done", undefined, { result: final, meta: withoutPending(store.task(task.id)!.meta, attemptId) }, { attemptId, actor: "executor" });
      commitStagedMemory(task.id, { device: "engine", scope: "full" });
      return;
    } catch (err) {
      recordCheck(pinned, run, `${capability.id}-delivery`, "capability", false, (err as Error).message);
      return reworkOrEscalate({ ...now, contract: pinned.contract }, [{ id: `${capability.id}-delivery`, detail: (err as Error).message }], result);
    }
  }
  scoreLast(now, true);
  settle(
    task.id,
    "done",
    outcomes.length ? `${outcomes.length} check(s) passed` : undefined,
    { result, meta: withoutPending(store.task(task.id)!.meta, attemptId) },
    { attemptId, actor: "executor" },
  );
}

function recordCheck(
  task: Task,
  run: Run | null,
  checkId: string,
  kind: Check["kind"],
  ok: boolean,
  detail: string,
  receipt?: CheckReceipt,
): void {
  const store = db();
  const attempt = store.checks(task.id).filter((c) => c.checkId === checkId).length + 1;
  store.addCheck({ taskId: task.id, runId: run?.id ?? null, checkId, kind, ok, detail: detail.slice(0, 4000), attempt, receipt });
  store.event(task.id, run?.id ?? null, { kind: "check", checkId, check: kind, ok, detail: short(detail, 400), ...(receipt ? { receipt } : {}) });
}

export function reworkBlock(task: Task, failures: { id: string; detail: string }[], previous: string): string {
  const failed = failures.map((f) => `- ${f.id}: ${f.detail}`).join("\n").slice(0, LIMITS.reworkFailureChars);
  const passed = task.contract.acceptance.map((c) => c.id).filter((id) => !failures.some((f) => f.id === id));
  return [
    `## Rework ${task.reworks + 1}`,
    `1. Latest request: ${latestPersonRequest(task).slice(0, 400)}`,
    `2. What failed:\n${failed}`,
    `3. Your previous answer began:\n${previous.slice(0, LIMITS.reworkAnswerChars) || "(no text)"}`,
    `4. What passed: ${passed.length ? passed.join(", ") : "nothing else was checked"}`,
    "5. Do now: fix only what failed, keep what passed, and file a new verdict.",
  ].join("\n");
}

/** One rework per check per turn; a check that fails a second time in the same turn escalates instead. */
function reworkOrEscalate(task: Task, failures: { id: string; detail: string }[], final: string): void {
  const store = db();
  scoreLast(task, false);
  const offset = task.meta.capability
    ? Math.max(0, Number.parseInt(task.meta.capabilityCheckOffset ?? "0", 10) || 0)
    : task.meta.articleUnderstanding
    ? Math.max(0, Number.parseInt(task.meta.articleCheckOffset ?? "0", 10) || 0)
    : Math.max(0, Number.parseInt(task.meta.turnCheckOffset ?? "0", 10) || 0);
  const history = store.checks(task.id).slice(offset);
  const repeated = failures.find((f) => history.filter((c) => c.checkId === f.id && !c.ok).length > LIMITS.reworksPerCheck);
  if (repeated) return escalate(task, `check "${repeated.id}" failed twice: ${repeated.detail.slice(0, 300)}`);
  const block = reworkBlock(task, failures, final);
  store.transition(task.id, OPEN, "queued", { reworks: task.reworks + 1, result: final }, `rework: ${failures.map((f) => f.id).join(", ")}`);
  store.enqueue(task.id, "rework", { block });
  kick();
}

/** Escalation happens on evidence only, once, and never for a designated task. */
export function escalate(task: Task, reason: string, brief?: Brief): void {
  const store = db();
  store.event(task.id, null, { kind: "notice", text: `Escalation: ${reason}` });
  const blocked = (why: string) => {
    settle(task.id, "blocked", why);
    openCard({ taskId: task.id, kind: "blocked", title: `#${task.id} is blocked`, body: why, options: [{ id: "retry", label: "Try again" }, { id: "close", label: "Close it" }], allowText: true });
  };
  if (task.shape === "designated") return blocked(`designated to @${task.designated}, so no automatic escalation. ${reason}`);
  if (task.escalated || task.shape === "orchestrated" || task.depth >= 2) return blocked(`already escalated once. ${reason}`);
  store.ledger({ taskId: task.id, runId: null, action: "task.escalate", initiator: "engine", device: null, detail: { reason } });
  store.transition(task.id, OPEN, "queued", { escalated: true, shape: "orchestrated" }, `escalated: ${reason}`);
  store.enqueue(task.id, "start", { chair: true, evidence: `${reason}${brief ? `\n\n${briefText(brief)}` : ""}` }, `escalate:${task.id}`);
  kick();
}

/** Model-authored memory waits for acceptance: a pass that reworks, blocks or fails writes nothing. */
export function rememberAccepted(taskId: string, verdict: Verdict): void {
  const store = db();
  const task = store.task(taskId);
  if (!task || task.status !== "done") return;
  const row = store.threadFor([taskId], 40).findLast((entry) => entry.author === "person" && entry.delivery !== "suppressed" && entry.kind !== "card");
  const sourceRef = row ? `row:${row.id}` : taskId;
  if (task.meta.pendingMemory) {
    stageMemory(task, verdict.remember ?? [], sourceRef);
    commitStagedMemory(taskId, { device: "engine", scope: "full" });
  } else commitMemory(taskId, verdict.remember ?? [], { device: "engine", scope: "full" }, { origin: "model", sourceRef });
}

/** Framing stays host-owned: a worker may suggest memory, never commit or change the target. */
export function commitAcceptedMemory(taskId: string, verdict: Verdict, actor: { device: string; scope: string }): void {
  commitMemory(taskId, verdict.remember ?? [], actor, { origin: "model" });
}

export function acceptConversationTarget(task: Task, target: Task, actor: { device: string; scope: string }, noteId: string | null, at = Date.now()): void {
  const store = db();
  const from = store.threadRow(Number(task.meta.personRowId ?? 0));
  if (from) store.reframeRow(from.id, target.id, { decision: "continue", taskId: target.id, reason: "followup", confidence: 1, alt: null, noteId });
  store.putTask({ ...task, status: "cancelled", statusReason: `continued in #${target.id}`, meta: { ...task.meta, mergedInto: target.id, triageDone: "1", triageMode: "dispatch" } });
  store.event(target.id, null, { kind: "notice", text: `已续接「${target.title}」` });
  store.ledger({ taskId: target.id, runId: null, action: "frame.continue", initiator: "person", device: actor.device, detail: { from: task.id, at } });
}

/** A judge check that could not run blocks for a person; retrying the work cannot install a reviewer. */
function blockOnReview(task: Task, why: string): void {
  const strict = task.meta.strictPlanReview === "1";
  const next = strict
    ? "Install or enable a verify harness that did not participate, then choose Try again to review the existing synthesis."
    : "Check the reviewer, or edit the contract to drop the judge or support check, then choose Try again.";
  const body = `${why}\n\nA review needs a harness that serves the verify role and files a verdict (\`vic harness list\` shows what is installed). ${next}`;
  const pause = pauseFor(task, "review", "verify", true, { kind: "verify" }, why);
  settle(task.id, "blocked", `review unavailable: ${why}`, { pause });
  openCard({
    taskId: task.id,
    kind: "blocked",
    title: `#${task.id} needs a review verdict`,
    body,
    options: [
      { id: "retry", label: "Try again" },
      { id: "close", label: "Close it" },
    ],
    allowText: true,
    // The card is about the candidate on screen. Pin it here, so the answer is a decision about *this*
    // piece of work even if a newer attempt stages its own before the answer is processed.
    data: { retryCheckpoint: "verify", ...(strict ? { retryPlanReview: "1" } : {}), ...(candidateToken(candidateOf(task.meta)) ? { retryCandidate: candidateToken(candidateOf(task.meta))! } : {}) },
  });
}

/**
 * A harness that reports malformed usage is stopped, not trusted: the rejected amount could otherwise
 * slip past the dollar ceiling. The task blocks with a card because retrying the same harness repeats
 * the report; a person must fix or replace it.
 */
function blockOnUsage(task: Task, why: string): void {
  settle(task.id, "blocked", `usage: ${why}`, { pause: pauseFor(task, "usage", "work", false, pauseResumeEventFor(task, "work"), why) });
  openCard({
    taskId: task.id,
    kind: "blocked",
    title: `#${task.id} stopped: invalid usage`,
    body: `${why}\n\nFix or replace the harness before trying again; the same report would stop the next run too.`,
    options: [
      { id: "retry", label: "Try again" },
      { id: "close", label: "Close it" },
    ],
    allowText: true,
  });
}

/**
 * A provider that refuses the credentials blocks the task instead of asking for a verdict: the
 * follow-up turn would hit the same refusal and turn a configuration problem into a task failure.
 */
function blockOnAuth(task: Task, harness: string, why: string): void {
  settle(task.id, "blocked", `auth: ${why}`, { pause: pauseFor(task, "auth", "work", false, pauseResumeEventFor(task, "work"), why) });
  openCard({
    taskId: task.id,
    kind: "blocked",
    title: `#${task.id} stopped: ${harness} credentials rejected`,
    body: `${why}\n\nFix the API key or model for ${harness}, then try again.`,
    options: [
      { id: "retry", label: "Try again" },
      { id: "close", label: "Close it" },
    ],
    allowText: true,
  });
}

/**
 * A provider reporting exhausted billing/quota (HTTP 402, allowance depleted) blocks cleanly with
 * a retryable card instead of burning a second verdict turn or falling back silently from triage.
 */
function blockOnQuota(task: Task, harness: string, why: string): void {
  settle(task.id, "blocked", `quota: ${why}`, { pause: pauseFor(task, "quota", "work", false, pauseResumeEventFor(task, "work"), why) });
  openCard({
    taskId: task.id,
    kind: "blocked",
    title: `#${task.id} paused: ${harness} provider quota exhausted`,
    body: `${why}\n\nTop up the provider balance, wait for the allowance window to reset, or switch models for ${harness}, then choose Try again.`,
    options: [
      { id: "retry", label: "Try again" },
      { id: "close", label: "Close it" },
    ],
    allowText: true,
  });
}

/** A spent budget blocks with a card. It never escalates: a bigger shape would spend more. */
function blockOnBudget(task: Task, why: string): void {
  const checkpoint = task.status === "verifying" ? "verify" : "work";
  settle(task.id, "blocked", `budget: ${why}`, {
    pause: pauseFor(task, "budget", checkpoint, false, checkpoint === "verify" ? { kind: "verify" } : pauseResumeEventFor(task, "work"), why),
  });
  openCard({
    taskId: task.id,
    kind: "budget",
    title: `#${task.id} stopped at its budget`,
    body: `${why}. Extending adds one more effort-sized budget to the task and continues it.`,
    options: [
      { id: "extend", label: "Extend and continue" },
      { id: "stop", label: "Leave it" },
    ],
    allowText: false,
  });
}

/**
 * The host's daily guard is not the task's budget. It must never offer the budget card's Extend
 * action, which would quietly raise a limit the person set for the whole machine.
 */
function blockOnDailyCap(
  task: Task,
  why: string,
  opts: { purpose?: RunPurpose; origin?: RunPurpose; synthesis?: boolean; checkpoint?: "verify" | "work" | "synthesize" | "route" } = {},
): void {
  const purpose = opts.purpose ?? (task.status === "verifying" ? "verify" : "work");
  const event = opts.checkpoint === "verify" || purpose === "verify" ? { kind: "verify" as const } : pauseResumeEventFor(task, purpose, { origin: opts.origin, synthesis: opts.synthesis });
  const checkpoint = opts.checkpoint ?? (event.kind === "verify" ? "verify" : opts.synthesis ? "synthesize" : opts.origin === "chair" ? "route" : "work");
  const pause = pauseFor(task, "daily-cap", checkpoint, true, event, why, dailyCapSnapshot().resetsAt);
  settle(task.id, "blocked", `daily cap: ${why}`, { pause });
  openCard({
    taskId: task.id,
    kind: "blocked",
    title: `#${task.id} is waiting for the daily spending guard`,
    body: `${why}\n\nNothing is wrong with the task. Choose Try again after the next local day starts, or raise VICBOT_DAILY_CAP and restart the daemon first.`,
    options: [
      { id: "retry", label: "Try again" },
      { id: "close", label: "Close it" },
    ],
    allowText: false,
  });
}

function pauseFor(
  task: Task,
  source: TaskPause["source"],
  checkpoint: TaskPause["checkpoint"],
  autoResume: boolean,
  resumeEvent: TaskPause["resumeEvent"],
  reason: string,
  retryAt: number | null = null,
): TaskPause {
  return {
    source,
    checkpoint,
    reason,
    autoResume,
    retryAt,
    nextCheckAt: autoResume ? Date.now() + 5_000 : null,
    resumeEvent,
    createdAt: Date.now(),
  };
}

function waitInput(task: Task, ask: string, final?: string): void {
  const store = db();
  // The body is the question. Keep the title a label so the drawer, the Board and the discussion
  // do not each render the same ask twice.
  openCard({ taskId: task.id, kind: "question", title: `#${task.id} needs your answer`, body: ask, options: [], allowText: true });
  store.transition(task.id, OPEN, "waiting_input", final ? { result: final } : {}, short(ask, 200));
}

interface VerifyRun {
  final: string | null;
  harness: string;
  /** Empty, or a parenthetical saying the worker's own harness had to review. */
  same: string;
  templateVersion: number;
  run: Run;
  started: number;
  verdictCwd: string | null;
}

type VerifyAttempt =
  | { ran: true; value: VerifyRun }
  | { ran: false; blocked: boolean; detail: string; timedOut?: boolean; harness?: string };

function reviewerFor(task: Task): Installed | null {
  return reviewerHarnessFor(task);
}

function reviewerUnavailable(task: Task, checkId: string): string {
  if (task.meta.strictPlanReview === "1") {
    return `Check "${checkId}" needs an installed verify harness that did not plan, participate in, or synthesize this task. Install an independent reviewer and retry.`;
  }
  const gap = { route: task.route ?? "explore", effort: task.effort, role: "verify" as const };
  const hint = noHarnessHint(gap) ?? "Install a harness that serves the verify role, or remove the check.";
  return `no reviewer harness is available for ${task.route ?? "explore"}/verify, so check "${checkId}" could not run: ${noHarnessReason(gap)}. ${hint}`;
}

function blockDiscussionSynthesis(task: Task, why: string): void {
  settle(task.id, "blocked", why);
  openCard({
    taskId: task.id,
    kind: "blocked",
    title: "Discussion synthesis stopped",
    body: why,
    options: [{ id: "retry", label: "Try again" }, { id: "close", label: "Close it" }],
    allowText: false,
    data: { retryPlanSynthesis: "1" },
  });
}

/**
 * One read-trust verify session: another harness when one is installed, a fresh session, capped at
 * 60 seconds. Non-build reviews without declared artifacts run with zero tools so a reviewer can
 * never stall scanning the host filesystem; build/artifact reviews retain read-only workspace tools.
 */
async function startVerifyRun(
  current: Task,
  checkId: string,
  ask: string,
  extra: { name: string; text: string; source?: string; chars?: number }[],
  attemptId: string | null,
  preset?: Installed,
): Promise<VerifyAttempt> {
  const store = db();
  const latest = store.task(current.id);
  if ((latest ?? current).status === "cancelled") {
    return { ran: false, blocked: false, detail: "the task was cancelled; the review did not start" };
  }

  const worker = current.harness;
  const h = preset ?? reviewerFor(current);
  if (!h) {
    return {
      ran: false,
      blocked: true,
      detail: reviewerUnavailable(current, checkId),
    };
  }
  const admission = admitRun(rootOf(current), "standard", {
    owner: current.id,
    requested: current.meta.strictPlanReview === "1" ? REVIEW_HEADROOM : undefined,
  });
  const res = admission.reserve;
  if (!res) {
    const detail =
      admission.reason === "daily-cap" || admission.reason === "daily-cap-config"
        ? `${admission.detail} The work is not failed, but the check cannot run.`
        : "no budget left for the review; the work is not failed, but the check cannot run";
    return { ran: false, blocked: true, detail };
  }
  // A reviewer runs under the authorisation of the try it is checking, never its own. A review started
  // with no attempt to its name would be a second permission minted by the code whose work is being
  // checked — and the checks that would refuse it for a different reason have already answered above,
  // so "no authorisation" is never reported in place of "no reviewer" or "no budget".
  if (!attemptId) {
    return { ran: false, blocked: true, detail: "no authorisation is open for this review" };
  }
  const needsWorkspaceTools = current.route === "build" || current.contract.artifacts.length > 0;
  const verdictCwd = store.hasReaderLease(current.id) || parallelPlanReader(current) ? null : current.cwd;
  const verifyReserve = { ...res, minutes: Math.min(res.minutes, 1) };
  const { policy, template, proj, session, run } = withAdmission(admission, () => {
    const policy = policyFor(
      "standard",
      "read",
      verifyReserve,
      !!current.web && h.manifest.capabilities.web,
      needsWorkspaceTools ? "read" : "none",
    );
    const template = pick("verify");
    // A reviewer must be able to read the full answer and every supplied record; the ordinary
    // 24k turn budget can otherwise cut exactly the material its contract refers to.
    const maxChars = 36_000 +
      (extra.some(({ name }) => name === "article-evidence" || name === "supplied") ? 72_000 : 0) +
      (extra.some(({ name }) => name === "discussion-record") ? DISCUSSION_RECORD_CHARS : 0);
    const bundle = buildBundle({ task: current, template, kind: "bundle", ask: verdictCwd === null ? `${ask}\n${TAG_ONLY_VERDICT}` : ask, extra, maxChars, latestRequest: latestPersonRequest(current) });
    const proj = project(bundle, h.manifest);
    const session = store.putSession({ id: newId("s_"), taskId: `${current.id}:verify`, harness: h.manifest.id, nativeId: null, cwd: current.cwd, state: "live", lostReason: null, createdAt: Date.now(), usedAt: Date.now() });
    const run = store.putRun({
      id: newId("r_"),
      taskId: current.id,
      harness: h.manifest.id,
      sessionId: session.id,
      purpose: "verify",
      effort: "standard",
      trust: "read",
      status: "running",
      outcome: null,
      initiator: "engine",
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
      usageReported: false,
      usageEvents: 0,
      usageIssues: [],
      usageCostReported: false,
      reservedCostUsd: res.cost,
      harnessStarted: true,
      templateRole: "verify",
      templateVersion: template.version,
      templateHash: template.hash,
      promptKind: "bundle",
      brief: captureBrief(current),
      verdict: null,
      verdictSource: null,
      final: null,
      startedAt: Date.now(),
      endedAt: null,
      attemptId,
    });
    admission.retain(run.id);
    return { policy, template, proj, session, run };
  });
  admission.release();
  store.event(current.id, run.id, { kind: "run", runId: run.id, phase: "start", harness: h.manifest.id, purpose: "verify", promptKind: "bundle", templateHash: template.hash });
  if (verdictCwd !== null) clearVerdict(verdictCwd);
  const started = Date.now();
  const ex = await execute(current, h, run, { runId: run.id, cwd: current.cwd, system: proj.system, prompt: proj.prompt, policy, resume: null, sessionDir: sessionDir(current, h.manifest.id) + "-verify" }, policy, session);
  const rootNow = rootOf(store.task(current.id)!);
  // End the row and charge in one transaction. If the process dies before this commit, the row is
  // still `running` and boot reconciles it; if it dies after, the row carries `billedAt`.
  const ended = {
    ...run,
    status: "ended" as const,
    toolCalls: ex.toolCalls,
    usage: ex.usage,
    usageReported: ex.usageEvents > 0,
    usageEvents: ex.usageEvents,
    usageIssues: ex.usageIssues,
    usageCostReported: ex.usageCostReported,
    final: ex.final,
    endedAt: Date.now(),
    billedAt: Date.now(),
  };
  store.tx(() => {
    store.patchTask(rootNow.id, { used: charge(rootNow, { toolCalls: ex.toolCalls, minutes: ex.minutes, cost: ex.usage.cost }) });
    store.putRun(ended);
  });
  Object.assign(run, ended);
  admission.settle();
  const t = store.task(current.id)!;
  store.patchTask(current.id, { tokens: t.tokens + ex.usage.input + ex.usage.output, inputTokens: t.inputTokens + ex.usage.input, cacheRead: t.cacheRead + ex.usage.cacheRead, cost: t.cost + ex.usage.cost });
  const stopped = interrupted.delete(current.id);
  recordUsageNotice(current.id, run.id, ex, policy.maxCost);
  // A limit or a loop trip is not a verdict about the work. Block instead of retrying or blaming
  // the worker; usage limits already fail closed through the same path.
  const endVerify = (outcome: string) => {
    Object.assign(run, { outcome });
    store.putRun(run);
    store.event(current.id, run.id, { kind: "run", runId: run.id, phase: "end", harness: h.manifest.id, purpose: "verify", outcome });
  };
  if (stopped) {
    endVerify("stopped");
    return { ran: false, blocked: false, detail: "the review was stopped on purpose; it was not retried" };
  }
  if (ex.limit) {
    const timedOut = ex.limit.reason === "time";
    endVerify(timedOut ? "timeout" : "limit");
    return {
      ran: false,
      blocked: true,
      timedOut,
      harness: h.manifest.id,
      detail: `${ex.limit.text}; the review did not finish, so the work is neither passed nor failed`,
    };
  }
  if (ex.trip) {
    endVerify("loop");
    return { ran: false, blocked: true, detail: `the review was stopped by the loop guard (${ex.trip}); the work is neither passed nor failed` };
  }
  return {
    ran: true,
    value: {
      final: ex.final,
      harness: h.manifest.id,
      same: h.manifest.id === worker ? " (same harness as the worker: no other was available)" : "",
      templateVersion: template.version,
      run,
      started,
      verdictCwd,
    },
  };
}

/** The independent review: another harness when one is installed, read trust, a fresh session. */
export async function review(task: Task, check: Extract<Check, { kind: "judge" }>, result: string, attemptId: string | null = null): Promise<{ ok: boolean; detail: string; blocked?: boolean }> {
  const store = db();
  const current = store.task(task.id) ?? task;
  const worker = current.harness;
  const artifacts = current.contract.artifacts.length ? `\nArtifacts to inspect: ${current.contract.artifacts.join(", ")}` : "";
  const record = observationRecord(current.id);
  const supplied = suppliedContext(current.id);
  const plan = planCompletionRecord(current);
  const discussion = current.meta.strictPlanReview === "1" ? planDiscussion(current) : null;
  const extras = [
    {
      name: "latest-request",
      text: `## Latest request from the person\n${latestPersonRequest(current)}\n\nWhen this changes or narrows the original goal, judge the work against this latest request, not only the opening goal.`,
      source: "person",
      chars: 4000,
    },
    { name: "check", text: `## Check "${check.id}"\n${check.rubric}${artifacts}${worker ? `\nThe work was done by ${worker}.` : ""}` },
    { name: "work", text: result || "(the worker gave no text answer; inspect the working root)", source: "worker", chars: 12_000 },
    ...(supplied ? [{ name: "supplied", text: supplied, source: "task", chars: supplied.includes("### article-evidence [web]") ? 60_400 : 12_400 }] : []),
    ...(record ? [{ name: "record", text: record, source: "transcript" }] : []),
    ...(plan ? [{ name: "plan-completion", text: plan, source: "engine" }] : []),
    ...(discussion ? [{ name: "discussion-record", text: renderDiscussionRecord(discussion), source: "engine", chars: DISCUSSION_RECORD_CHARS }] : []),
  ];
  // One retry on a reviewer that ended without a verdict: a crash or a transient death is not a
  // failure of the work, and sending the worker back cannot fix a review that never happened.
  let last = "";
  for (let attemptNo = 1; attemptNo <= 2; attemptNo++) {
    const attempt = await startVerifyRun(current, check.id, ASK.verify, extras, attemptId);
    if (!attempt.ran) {
      if (attempt.timedOut) {
        const who = attempt.harness ?? "reviewer";
        store.event(current.id, null, {
          kind: "notice",
          text: `Independent review (${who}) timed out without a verdict. The check remains unapproved; deliverable work is not failed by the timeout.`,
        });
        return {
          ok: false,
          blocked: true,
          detail: `${who}: the review timed out without a verdict; the work is neither passed nor failed.`,
        };
      }
      return { ok: false, blocked: attempt.blocked ?? true, detail: attempt.detail };
    }
    const ran = attempt.value;
    const read = readVerdict(ran.verdictCwd, ran.started, ran.final);
    const v = read.verdict;
    Object.assign(ran.run, { outcome: v?.decision ?? "no-verdict", verdict: v, verdictSource: read.source });
    store.putRun(ran.run);
    store.event(current.id, ran.run.id, { kind: "run", runId: ran.run.id, phase: "end", harness: ran.harness, purpose: "verify", outcome: ran.run.outcome ?? undefined });
    score("verify", ran.templateVersion, !!v);
    if (v) return { ok: v.decision === "pass", detail: `${ran.harness}: ${v.reason}${ran.same}` };
    last = `${ran.harness} filed no review verdict; a review without a verdict is not passed${ran.same}`;
    if (attemptNo === 1) {
      const latest = store.task(current.id);
      if (!latest || latest.status !== "verifying") return { ok: false, detail: `the task left verification (${latest?.status ?? "missing"}); the review was not retried` };
      store.event(current.id, ran.run.id, { kind: "notice", text: `${ran.harness} ended without a verdict; retrying the review once.` });
    }
  }
  return { ok: false, blocked: true, detail: `${last}. The review was retried once and did not run to a verdict; the work is not failed, but it is not approved either.` };
}

/**
 * Support review: fetch bounded excerpts, ask an independent verify-role harness for strict per-claim
 * labels, then score in the daemon. A missing reviewer blocks; a missing or malformed block fails
 * closed. The result is model judgement, not proof, and no page body is persisted.
 */
export async function supportReview(
  task: Task,
  check: SupportCheck,
  result: string,
  fetcher: PageFetcher = fetchPage,
  attemptId: string | null = null,
): Promise<SupportOutcome> {
  const store = db();
  const current = store.task(task.id) ?? task;
  const prepared = await prepareSupport(current.result ?? result, current.id, check, fetcher);
  if ("outcome" in prepared) return prepared.outcome;
  const packet = prepared.packet;
  const h = reviewerFor(current);
  if (!h) {
    return { ok: false, blocked: true, detail: reviewerUnavailable(current, check.id) };
  }
  const attempt = await startVerifyRun(current, check.id, supportPrompt(packet), [], attemptId, h);
  if (!attempt.ran) return { ok: false, blocked: attempt.blocked, detail: attempt.detail };
  const ran = attempt.value;
  const parsed = parseSupportReview(ran.final, packet);
  const outcome: SupportOutcome = parsed.ok
    ? scoreSupport(packet, parsed.verdicts, check, { harness: ran.harness, same: ran.same })
    : { ok: false, detail: `${parsed.error}; reviewed by ${ran.harness}${ran.same}` };
  Object.assign(ran.run, { outcome: outcome.ok ? "support-pass" : "support-fail", verdict: null, verdictSource: null });
  store.putRun(ran.run);
  store.event(current.id, ran.run.id, { kind: "run", runId: ran.run.id, phase: "end", harness: ran.harness, purpose: "verify", outcome: ran.run.outcome ?? undefined });
  score("verify", ran.templateVersion, outcome.ok);
  return outcome;
}
