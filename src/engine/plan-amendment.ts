import { LIMITS } from "../config";
import { redactCredentials } from "../log";
import { db, newId } from "../store";
import { FINAL, type Contract, type Note, type Scope, type Task } from "../types";
import { kick } from "../wake/kick";
import { openCard } from "./host";
import { settle } from "./settle";
import { cancelReservedAdmission } from "./spend";

/**
 * Requirement changes that arrive while a chair's plan is running. The records live on the parent
 * task so they survive a restart, and the original note stays in the normal note store. Capturing a
 * requirement is deliberately separate from applying it: a running part is never interrupted, and
 * the next safe boundary decides whether the plan can be re-built.
 */
export const PLAN_AMENDMENTS_META = "planAmendments";
export const PLAN_REPLAN_META = "planAmendmentReplan";
export const PLAN_AMENDMENT_HOLD_META = "planAmendmentHold";

/** Bounds the durable task row. The corresponding notes remain the full record. */
const MAX_AMENDMENTS = 100;
const MAX_EVIDENCE_CHARS = 8_000;
const MAX_CONSTRAINT_CHARS = 300;

export type PlanAmendmentKind = "message" | "contract-edit";
export type PlanAmendmentState = "pending" | "scheduled" | "applied" | "cancelled";

export interface PlanAmendment {
  id: string;
  noteId: string | null;
  kind: PlanAmendmentKind;
  text: string;
  createdAt: number;
  device: string;
  /** The plan lifetime in which the amendment arrived. */
  renewal: number;
  state: PlanAmendmentState;
  scheduleId?: string;
  scheduledAt?: number;
  /** True once a message amendment has been copied into the parent contract constraints. */
  contractApplied?: boolean;
  cancelledAt?: number;
  cancelledReason?: string;
}

export interface PlanAmendmentActor {
  device: string;
  scope?: Scope;
}

export interface CapturePlanAmendmentOptions {
  /**
   * A strict-review retry may attach clarifying text to a blocked plan whose parts are already
   * complete. Normal messages still capture only while the plan is waiting on children.
   */
  allowBlocked?: boolean;
}

export interface SchedulePlanAmendmentOptions {
  allowBlocked?: boolean;
  extraEvidence?: string;
  /**
   * Escape hatch for a bounded fallback: do not cancel queued siblings and wait until the whole
   * current plan is terminal. The default is the lower-time incremental boundary.
   */
  fullDag?: boolean;
}

export type SchedulePlanAmendmentResult =
  | { action: "none" }
  | {
      action: "waiting";
      amendments: PlanAmendment[];
      reason: string;
      activeTaskIds: string[];
      irreversibleTaskIds: string[];
    }
  | { action: "deferred"; amendments: PlanAmendment[]; reason: string }
  | {
      action: "scheduled";
      amendments: PlanAmendment[];
      scheduleId: string;
      renewal: number;
      evidence: string;
      cancelledTaskIds: string[];
    }
  | { action: "blocked"; amendments: PlanAmendment[]; reason: string };

function parseItems(task: Pick<Task, "meta">): PlanAmendment[] {
  const raw = task.meta[PLAN_AMENDMENTS_META];
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is PlanAmendment => {
      if (!item || typeof item !== "object") return false;
      const row = item as Record<string, unknown>;
      return (
        typeof row.id === "string" &&
        (row.noteId === null || typeof row.noteId === "string") &&
        (row.kind === "message" || row.kind === "contract-edit") &&
        typeof row.text === "string" &&
        typeof row.createdAt === "number" &&
        typeof row.device === "string" &&
        typeof row.renewal === "number" &&
        (row.state === "pending" || row.state === "scheduled" || row.state === "applied" || row.state === "cancelled")
      );
    });
  } catch {
    return [];
  }
}

function withItems(task: Task, items: PlanAmendment[]): Task {
  return { ...task, meta: { ...task.meta, [PLAN_AMENDMENTS_META]: JSON.stringify(items.slice(-MAX_AMENDMENTS)) } };
}

export function planAmendments(task: Pick<Task, "meta">): PlanAmendment[] {
  return parseItems(task);
}

export function pendingPlanAmendments(task: Pick<Task, "meta">): PlanAmendment[] {
  return parseItems(task).filter((item) => item.state === "pending");
}

function currentRound(task: Task, kids = db().children(task.id)): Task[] {
  const discussion = kids.filter((kid) => kid.planKey?.startsWith(`discussion:${task.renewals}:`));
  if (isDiscussionRoundReview(task) || discussion.some((kid) => !FINAL.includes(kid.status))) return discussion;
  const prefix = `${task.renewals}:`;
  return kids.filter((kid) => kid.planKey?.startsWith(prefix));
}

function isPlanParent(task: Task): boolean {
  return task.parentId === null && (!!task.meta.discussionRoundReview || db().children(task.id).some((kid) => !!kid.planKey));
}

/**
 * The chair's discussion-round judgment window. A message here is a requirement for the next
 * boundary, never an interrupt that may kill the judgment turn.
 */
export function isDiscussionRoundReview(task: Pick<Task, "status" | "meta">): boolean {
  return (task.status === "queued" || task.status === "working") && !!task.meta.discussionRoundReview && task.meta.discussionRoundReview !== "0";
}

function writingHold(task: Task, amendmentId: string): Task {
  if (task.meta[PLAN_AMENDMENT_HOLD_META]) return task;
  return {
    ...task,
    meta: {
      ...task.meta,
      [PLAN_AMENDMENT_HOLD_META]: JSON.stringify({ since: Date.now(), amendmentId }),
    },
  };
}

/** The plan owner must stop enqueuing newly ready nodes while this is set. */
export function planAmendmentHeld(task: Pick<Task, "meta">): boolean {
  return !!task.meta[PLAN_AMENDMENT_HOLD_META];
}

function wakeWaitingPlan(task: Task): void {
  if (task.status !== "waiting_child") return;
  db().enqueue(task.id, "child", {});
  kick();
}

/**
 * A message during synthesis or strict review is held like a discussion-window message. It must
 * not invalidate or interrupt the run that is producing the result being reviewed.
 */
export function isSynthesisOrReviewBoundary(task: Pick<Task, "status" | "meta">): boolean {
  if (task.meta.discussionRoundReview && task.meta.discussionRoundReview !== "0") return isDiscussionRoundReview(task);
  if (task.status !== "queued" && task.status !== "working" && task.status !== "verifying" && task.status !== "waiting_input") return false;
  return task.meta.synthesized === "1" || task.meta.strictPlanReview === "1";
}

/** Any automatic run is in flight that a message must not interrupt at a plan boundary. */
export function isProtectedPlanBoundary(task: Pick<Task, "status" | "meta">): boolean {
  return isDiscussionRoundReview(task) || isSynthesisOrReviewBoundary(task);
}

/**
 * Capture is limited to a root plan. A child's note remains an ordinary message, and a completed
 * conversation is not retroactively re-planned.
 */
function mayCapture(task: Task, allowBlocked: boolean): boolean {
  if (!isPlanParent(task) || task.status === "cancelled" || task.status === "done") return false;
  if (task.status === "waiting_child") return true;
  if (allowBlocked && task.status === "blocked") return true;
  if (isProtectedPlanBoundary(task)) return true;
  // A chair replan is already in flight. A message that lands in this window belongs to the next
  // boundary, not to the plan snapshot already handed to the chair.
  return (task.status === "queued" || task.status === "working") && !!task.meta[PLAN_REPLAN_META];
}

function amendmentText(text: string): string {
  return text.trim().slice(0, 8_000);
}

/**
 * Record a person's message as a plan requirement. This does not change the note, the contract, or
 * any authority field. The caller keeps the existing note flow intact.
 */
export function capturePlanAmendment(
  taskId: string,
  note: Note,
  actor: PlanAmendmentActor,
  opts: CapturePlanAmendmentOptions = {},
): PlanAmendment | null {
  if (note.taskId !== taskId || !note.text.trim()) return null;
  const store = db();
  return store.tx(() => {
    const task = store.task(taskId);
    if (!task || !mayCapture(task, opts.allowBlocked === true)) return null;
    const items = parseItems(task);
    const duplicate = items.find((item) => item.noteId === note.id && item.state !== "cancelled");
    if (duplicate) return duplicate;
    const amendment: PlanAmendment = {
      id: newId("pa_"),
      noteId: note.id,
      kind: "message",
      text: amendmentText(note.text),
      createdAt: Date.now(),
      device: actor.device,
      renewal: task.renewals,
      state: "pending",
    };
    store.putTask(writingHold(withItems(task, [...items, amendment]), amendment.id));
    store.event(taskId, null, {
      kind: "notice",
      text:
        `Requirement amendment captured for the current plan (renewal ${task.renewals}). ` +
        "It will be considered at the next safe plan boundary. Trust, approvals and permissions are unchanged.",
    });
    store.ledger({
      taskId,
      runId: null,
      action: "plan.amend",
      initiator: "person",
      device: actor.device,
      detail: { amendmentId: amendment.id, noteId: note.id, kind: amendment.kind, renewal: amendment.renewal },
    });
    wakeWaitingPlan(task);
    return amendment;
  });
}

function contractChanges(before: Contract, after: Contract): string {
  const ids = (contract: Contract) => contract.acceptance.map((check) => `${check.id}:${check.kind}`);
  const addedChecks = ids(after).filter((id) => !ids(before).includes(id));
  const removedChecks = ids(before).filter((id) => !ids(after).includes(id));
  const addedConstraints = after.constraints.filter((item) => !before.constraints.includes(item));
  const removedConstraints = before.constraints.filter((item) => !after.constraints.includes(item));
  const addedArtifacts = after.artifacts.filter((item) => !before.artifacts.includes(item));
  const removedArtifacts = before.artifacts.filter((item) => !after.artifacts.includes(item));
  const bits = [
    addedChecks.length ? `checks +${addedChecks.join(", ")}` : "",
    removedChecks.length ? `checks -${removedChecks.join(", ")}` : "",
    addedConstraints.length ? `constraints +${addedConstraints.join(" | ")}` : "",
    removedConstraints.length ? `constraints -${removedConstraints.join(" | ")}` : "",
    addedArtifacts.length ? `artifacts +${addedArtifacts.join(", ")}` : "",
    removedArtifacts.length ? `artifacts -${removedArtifacts.join(", ")}` : "",
  ].filter(Boolean);
  return `Explicit contract edit: ${bits.length ? bits.join("; ") : "contract re-saved without field changes"}`.slice(0, 2_000);
}

export interface ContractAmendmentResult {
  task: Task;
  amendment: PlanAmendment;
}

/**
 * Apply an explicit contract edit to a waiting plan and durably mark it for the next boundary.
 * Scope checks for host-executed checks remain in `editContract`; this function only records the
 * already-validated contract and never changes trust, ceiling, mode, browser or approval state.
 */
export function captureContractAmendment(
  taskId: string,
  contract: Contract,
  actor: PlanAmendmentActor,
): ContractAmendmentResult | null {
  const store = db();
  return store.tx(() => {
    const task = store.task(taskId);
    if (!task || task.parentId !== null || !isPlanParent(task)) return null;
    if (task.status === "working" || task.status === "verifying") {
      throw new Error(`#${taskId} has a run in flight; its brief is pinned. Wait for it to finish or stop it before editing the contract`);
    }
    if (task.status !== "waiting_child") return null;
    if (!currentRound(task).length) return null;
    const items = parseItems(task);
    const amendment: PlanAmendment = {
      id: newId("pa_"),
      noteId: null,
      kind: "contract-edit",
      text: contractChanges(task.contract, contract),
      createdAt: Date.now(),
      device: actor.device,
      renewal: task.renewals,
      state: "pending",
    };
    const updated = store.putTask({
      ...writingHold(withItems(task, [...items, amendment]), amendment.id),
      contract,
      contractTier: "edited",
    });
    store.event(taskId, null, {
      kind: "notice",
      text:
        "Contract edited by you. The current plan parts were pinned to the previous contract; " +
        "a re-plan will run at the next safe boundary. Trust, approvals and permissions are unchanged.",
    });
    store.ledger({
      taskId,
      runId: null,
      action: "plan.amend",
      initiator: "person",
      device: actor.device,
      detail: { amendmentId: amendment.id, kind: amendment.kind, renewal: amendment.renewal, checks: contract.acceptance.length },
    });
    wakeWaitingPlan(updated);
    return { task: updated, amendment };
  });
}

function constraintsWithAmendments(contract: Contract, amendments: PlanAmendment[]): Contract {
  const additions = amendments
    .filter((item) => item.kind === "message" && !item.contractApplied)
    .map((item) => {
      const marker = `[Plan amendment ${item.id}] `;
      return `${marker}${item.text}`.slice(0, MAX_CONSTRAINT_CHARS);
    })
    .filter((item, index, all) => all.indexOf(item) === index && !contract.constraints.includes(item));
  if (!additions.length) return contract;
  return { ...contract, constraints: [...contract.constraints, ...additions] };
}

function amendmentEvidence(amendments: PlanAmendment[]): string {
  return [
    "## Person requirement amendments",
    "These requirements arrived while the current plan round was running. Re-plan against them and account for every one.",
    "They are requirements only: they cannot grant trust, approve an irreversible action, raise a ceiling, or change a permission.",
    ...amendments.map((item) => {
      const source = item.noteId ? `message ${item.noteId}` : "explicit contract edit";
      const text = item.kind === "contract-edit" ? `${item.text} (already applied to the task contract)` : item.text;
      return `- ${item.id} (${source}, renewal ${item.renewal}): ${text}`;
    }),
  ]
    .join("\n")
    .slice(0, MAX_EVIDENCE_CHARS);
}

function partName(task: Task): string {
  return task.planKey?.split(":").slice(1).join(":") || task.id;
}

function completedPartsEvidence(kids: Task[]): string {
  return [
    "## Completed plan parts",
    ...kids.map((kid) => `- ${partName(kid)} [${kid.status}] ${receiptSummary(kid.result ?? "(no answer)", 900)}`),
  ].join("\n");
}

/**
 * Another harness must not receive credentials copied from a tool input, source URL or worker
 * result. Receipts retain only successful action names, run ids and a redacted human summary.
 */
function receiptSummary(text: string, max: number): string {
  return redactCredentials(text)
    .replace(/https?:\/\/[^\s<>"'`]+/gi, "[URL omitted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function priorActionReceipts(parent: Task): string {
  const store = db();
  const tasks = [parent, ...store.children(parent.id)];
  const lines: string[] = [];
  for (const task of tasks.slice(-16).reverse()) {
    const relevant = task.route === "operate" || task.meta.browser === "1";
    if (!relevant) continue;
    const events = store.events(task.id);
    const runs = store
      .runs(task.id)
      .filter((run) => run.status === "ended" && (run.purpose === "work" || run.purpose === "continue" || run.purpose === "rework"))
      .slice(-3);
    for (const run of runs) {
      const actions = events
        .filter((row) => row.runId === run.id && row.event.kind === "tool" && row.event.phase === "end" && row.event.ok !== false)
        .map((row) => {
          if (row.event.kind !== "tool" || row.event.phase !== "end") return null;
          const name = row.event.name.replace(/[^\w.-]/g, "").slice(0, 80);
          if (task.route !== "operate" && !name.startsWith("browser.")) return null;
          return name;
        })
        .filter((value): value is string => !!value)
        .filter((value, index, all) => all.indexOf(value) === index)
        .slice(0, 8);
      const sourceCount = events.filter((row) => row.runId === run.id && row.event.kind === "source").length;
      // An interrupted run's text is not a result: it is dropped from the receipt while the completed
      // tool actions and source counts above stay, because those are what the run actually did. This also
      // covers rows written before the executor stopped storing the fragment.
      const final = run.outcome === "stream-broken" ? "" : run.final?.trim() ? receiptSummary(run.final, 400) : "";
      if (!actions.length && !sourceCount && !final) continue;
      const bits = [
        actions.length ? `completed: ${actions.join("; ")}` : "",
        sourceCount ? `source observations: ${sourceCount} (URLs omitted)` : "",
        final ? `run result: ${final}` : "",
      ].filter(Boolean);
      lines.push(`- #${task.id}${task.planKey ? ` [${partName(task)}]` : ""} · run ${run.id} · ${run.harness}/${run.purpose}: ${bits.join(" · ")}`);
      if (lines.length >= 12) break;
    }
    if (lines.length >= 12) break;
  }
  if (!lines.length) return "";
  return [
    "## Prior action receipts",
    "These external or browser actions already completed in earlier runs. Do not repeat them blindly; verify current state first. Tool arguments and source URLs are omitted, and summaries are credential-redacted.",
    ...lines,
  ].join("\n");
}

function existingResultEvidence(parent: Task): string {
  const result = parent.result?.trim();
  if (!result) return "";
  return [
    "## Existing parent result (preserved)",
    "This result is partial or previously synthesized. Preserve useful work and do not remake completed external operations or browser steps merely because you are re-planning.",
    receiptSummary(result, 4_000),
  ].join("\n");
}

function scheduleId(parentId: string, renewal: number): string {
  return `amendment:${parentId}:${renewal}`;
}

function pendingInProgress(task: Task): boolean {
  return db().runs(task.id).length > 0 || db().inbox(task.id).some((event) => event.status === "claimed");
}

/**
 * The single amendment-boundary hook.
 *
 * `coordinate()` call order:
 *   1. Call this before enqueuing any newly ready child.
 *   2. `waiting`/`blocked`/`scheduled`: return immediately from coordinate.
 *   3. `none`: continue normal DAG/discussion scheduling.
 *   4. Call it again on each child settle and once more at the all-done fallback.
 *
 * Capturing an amendment sets `planAmendmentHold`, so no new ready nodes are enqueued. This hook
 * waits for active leases and irreversible/in-progress children, then atomically cancels only safe
 * queued not-yet-started siblings and enqueues one chair turn. It never changes trust, approvals or
 * browser authorization. Set `fullDag` for the bounded fallback: wait for every child instead of
 * cancelling queued siblings.
 */
export function schedulePlanAmendmentReplan(
  parent: Task,
  opts: SchedulePlanAmendmentOptions = {},
): SchedulePlanAmendmentResult {
  const store = db();
  const latest = store.task(parent.id);
  if (!latest) return { action: "none" };

  const items = parseItems(latest);
  const pending = items.filter((item) => item.state === "pending");
  if (!pending.length) return { action: "none" };

  const discussionRound = !!latest.meta.discussionRoundReview && latest.meta.discussionRoundReview !== "0";
  const kids = currentRound(latest);
  if (!kids.length) return { action: "deferred", amendments: pending, reason: "the current plan round has no parts" };

  const parentRunning = store.runs(latest.id).some((run) => run.status === "running");
  if (parentRunning) {
    return {
      action: "waiting",
      amendments: pending,
      reason: "the parent's synthesis or review run is still active",
      activeTaskIds: [latest.id],
      irreversibleTaskIds: [],
    };
  }

  const discussionBoundary = discussionRound && latest.status === "queued";
  const synthesisBoundary = latest.meta.synthesized === "1" && latest.status === "queued";
  const statusAtBoundary =
    latest.status === "waiting_child" ||
    discussionBoundary ||
    synthesisBoundary ||
    (opts.allowBlocked === true && latest.status === "blocked");
  if (!statusAtBoundary) {
    return { action: "deferred", amendments: pending, reason: "the plan is not waiting at a re-plan boundary" };
  }

  const activeJobs = new Set(store.activeJobs());
  const activeTaskIds: string[] = [];
  const irreversibleTaskIds: string[] = [];
  const cancellable: Task[] = [];
  for (const kid of kids) {
    if (FINAL.includes(kid.status)) continue;
    if (activeJobs.has(kid.id) || store.runs(kid.id).some((run) => run.status === "running")) {
      activeTaskIds.push(kid.id);
      continue;
    }
    if (opts.fullDag === true || pendingInProgress(kid)) {
      irreversibleTaskIds.push(kid.id);
      continue;
    }
    if (kid.status === "queued") cancellable.push(kid);
    else activeTaskIds.push(kid.id);
  }
  if (activeTaskIds.length || irreversibleTaskIds.length) {
    return {
      action: "waiting",
      amendments: pending,
      reason:
        irreversibleTaskIds.length
          ? "waiting for irreversible or already-in-progress plan parts to join the boundary"
          : "waiting for active plan leases to clear",
      activeTaskIds,
      irreversibleTaskIds,
    };
  }

  const nextRenewal = latest.renewals + 1;
  if (latest.renewals >= LIMITS.renewals) {
    const reason = `person amendments need a re-plan, but the task has used all ${latest.renewals} renewal(s)`;
    settle(latest.id, "blocked", reason);
    openCard({
      taskId: latest.id,
      kind: "blocked",
      title: `#${latest.id} needs a new plan`,
      body:
        `${reason}. ${pending.length} amendment(s) are still recorded and have not been dropped. ` +
        "Increase the plan's remaining scope, or close the task and start a new one with the amended requirements.",
      options: [{ id: "close", label: "Close it" }],
      allowText: true,
    });
    return { action: "blocked", amendments: pending, reason };
  }

  const id = scheduleId(latest.id, nextRenewal);
  const result = store.tx(() => {
    const now = store.task(latest.id);
    if (!now) return { action: "none" as const };
    const nowKids = currentRound(now);
    const nowPending = parseItems(now).filter((item) => item.state === "pending");
    if (!nowPending.length || now.status !== latest.status || now.renewals !== latest.renewals || !nowKids.length) {
      return { action: "deferred" as const, amendments: nowPending, reason: "the plan moved while the boundary was being claimed" };
    }
    const nowJobs = new Set(store.activeJobs());
    const cancelNow: Task[] = [];
    for (const kid of nowKids) {
      if (FINAL.includes(kid.status)) continue;
      const busy = nowJobs.has(kid.id) || store.runs(kid.id).some((run) => run.status === "running");
      if (busy || opts.fullDag === true || pendingInProgress(kid)) {
        return {
          action: "waiting" as const,
          amendments: nowPending,
          reason: busy ? "an active lease appeared while the boundary was being claimed" : "an irreversible or in-progress part joined the boundary",
          activeTaskIds: busy ? [kid.id] : [],
          irreversibleTaskIds: busy ? [] : [kid.id],
        };
      }
      if (kid.status === "queued") cancelNow.push(kid);
      else return { action: "deferred" as const, amendments: nowPending, reason: `part ${kid.id} is ${kid.status}, not at a terminal or queued boundary` };
    }

    const scheduled = parseItems(now).map((item) =>
      item.state === "pending" ? { ...item, state: "scheduled" as const, scheduleId: id, scheduledAt: Date.now() } : item,
    );
    const targeted = scheduled.filter((item) => item.scheduleId === id);
    const contract = constraintsWithAmendments(now.contract, targeted);
    const contractApplied = scheduled.map((item) => (item.scheduleId === id && item.kind === "message" ? { ...item, contractApplied: true } : item));
    const meta: Record<string, string> = {
      ...now.meta,
      [PLAN_AMENDMENTS_META]: JSON.stringify(contractApplied),
      [PLAN_REPLAN_META]: JSON.stringify({ scheduleId: id, renewal: nextRenewal, at: Date.now() }),
    };
    delete meta.synthesized;
    delete meta[PLAN_AMENDMENT_HOLD_META];
    delete meta.discussionRoundReview;
    for (const kid of cancelNow) {
      const reason = "stopped at the plan amendment boundary before it started";
      settle(kid.id, "cancelled", reason);
    }
    const boundaryKids = nowKids.map((kid) => cancelNow.some((item) => item.id === kid.id) ? { ...kid, status: "cancelled" as const, statusReason: "stopped at the plan amendment boundary before it started" } : kid);
    const nowDiscussion = !!now.meta.discussionRoundReview && now.meta.discussionRoundReview !== "0";
    const reason = `re-planning for ${nowPending.length} person amendment(s) (renewal ${nextRenewal})`;
    const evidence = [
      `## Plan boundary: person requirement amendments`,
      `Renewal ${nextRenewal}. ${nowDiscussion ? "The discussion round reached its boundary." : "The previous plan round reached its boundary."} ` +
        "Build a new plan against these requirements; do not just repeat the previous parts or redo completed external operations.",
      priorActionReceipts(now).slice(0, 2_000),
      amendmentEvidence(nowPending).slice(0, 3_500),
      existingResultEvidence(now).slice(0, 1_000),
      completedPartsEvidence(boundaryKids),
      ...(opts.extraEvidence?.trim() ? [opts.extraEvidence.trim()] : []),
    ]
      .join("\n\n")
      .slice(0, MAX_EVIDENCE_CHARS);
    store.putTask({
      ...now,
      status: "queued",
      statusReason: reason,
      renewals: nextRenewal,
      contract,
      meta,
    });
    store.event(now.id, null, { kind: "status", from: now.status, to: "queued", reason });
    store.event(now.id, null, {
      kind: "notice",
      text:
        `${nowPending.length} amendment(s) reached a safe plan boundary. Re-planning with the existing trust, ceiling, ` +
        "approval and browser settings unchanged.",
    });
    store.ledger({
      taskId: now.id,
      runId: null,
      action: "plan.replan",
      initiator: "person",
      device: nowPending.at(-1)?.device ?? null,
      detail: { scheduleId: id, renewal: nextRenewal, amendments: nowPending.map((item) => item.id), reason: "amendment", cancelledTaskIds: cancelNow.map((item) => item.id) },
    });
    // The request that asked for this re-plan: the message the amendment came from, stated explicitly.
    // Deriving it later from "the newest open trace" would let an unrelated message take the plan.
    const requestedBy = nowPending
      .map((item) => (item.noteId ? store.note(item.noteId)?.traceId ?? null : null))
      .filter((traceId): traceId is string => !!traceId)
      .at(-1) ?? null;
    // A management request. The Talk binding decides whether the Host or a branch Chair re-plans;
    // an event carrying `chair: true` from an older release is read the same way by the loop.
    store.enqueue(now.id, "start", { plan: true, initiator: "person", evidence, amendmentIds: nowPending.map((item) => item.id) }, id, requestedBy);
    cancelReservedAdmission(now.id);
    return {
      action: "scheduled" as const,
      amendments: nowPending,
      scheduleId: id,
      renewal: nextRenewal,
      evidence,
      cancelledTaskIds: cancelNow.map((item) => item.id),
    };
  });

  if (result.action === "scheduled") kick();
  return result;
}

/**
 * Optional completion hook for the plan owner after `createChildren` succeeds. Keeping scheduled
 * records distinct from applied records makes retries and diagnostics unambiguous.
 */
export function completePlanAmendmentReplan(parentId: string): number {
  const store = db();
  return store.tx(() => {
    const task = store.task(parentId);
    if (!task) return 0;
    let id: string | null = null;
    try {
      id = task.meta[PLAN_REPLAN_META] ? (JSON.parse(task.meta[PLAN_REPLAN_META]) as { scheduleId?: string }).scheduleId ?? null : null;
    } catch {
      id = null;
    }
    const items = parseItems(task);
    let changed = 0;
    const next = items.map((item) => {
      if (item.state !== "scheduled" || (id && item.scheduleId !== id)) return item;
      changed++;
      return { ...item, state: "applied" as const };
    });
    if (!changed) return 0;
    const meta: Record<string, string> = { ...task.meta, [PLAN_AMENDMENTS_META]: JSON.stringify(next) };
    delete meta[PLAN_REPLAN_META];
    store.putTask({ ...task, meta });
    return changed;
  });
}

/** Close every open amendment so a late wake or retry cannot resurrect a cancelled task's plan. */
export function cancelPlanAmendments(taskId: string, reason: string): number {
  const store = db();
  return store.tx(() => {
    const task = store.task(taskId);
    if (!task) return 0;
    const items = parseItems(task);
    let changed = 0;
    const now = Date.now();
    const next = items.map((item) => {
      if (item.state !== "pending" && item.state !== "scheduled") return item;
      changed++;
      return { ...item, state: "cancelled" as const, cancelledAt: now, cancelledReason: reason };
    });
    if (!changed) return 0;
    const meta: Record<string, string> = { ...task.meta, [PLAN_AMENDMENTS_META]: JSON.stringify(next) };
    delete meta[PLAN_REPLAN_META];
    delete meta[PLAN_AMENDMENT_HOLD_META];
    store.putTask({ ...task, meta });
    store.event(taskId, null, { kind: "notice", text: `${changed} pending plan amendment(s) cancelled with the task.` });
    return changed;
  });
}

/** A withdrawn note must also stop being a plan requirement. */
export function cancelPlanAmendmentForNote(noteId: string, reason: string): number {
  const store = db();
  return store.tx(() => {
    const target = store.note(noteId);
    if (!target) return 0;
    const task = store.task(target.taskId);
    if (!task) return 0;
    const items = parseItems(task);
    let changed = 0;
    const now = Date.now();
    const next = items.map((item) => {
      if (item.noteId !== noteId || (item.state !== "pending" && item.state !== "scheduled")) return item;
      changed++;
      return { ...item, state: "cancelled" as const, cancelledAt: now, cancelledReason: reason };
    });
    if (!changed) return 0;
    const meta: Record<string, string> = { ...task.meta, [PLAN_AMENDMENTS_META]: JSON.stringify(next) };
    if (!next.some((item) => item.state === "pending")) delete meta[PLAN_AMENDMENT_HOLD_META];
    store.putTask({ ...task, meta });
    store.event(task.id, null, { kind: "notice", text: "Requirement amendment withdrawn with its message." });
    wakeWaitingPlan(task);
    return changed;
  });
}
