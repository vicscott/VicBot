import type { Budget, DailyCapView, Effort, Task } from "../types";
import { USAGE_RUN_LIMIT, dailyCapState } from "../usage";
import { preflight, preflightNeed, preflightRound } from "./budget";

export type AdmissionReason = "ok" | "task-budget" | "daily-cap" | "daily-cap-config";

export interface Admission {
  /** Unique ticket id. */
  id: string;
  /** Null when the run must not start. Otherwise the root share; normal admission may clamp cost to the day. */
  reserve: Budget | null;
  reason: AdmissionReason;
  /** A person-facing explanation, including what to do next. */
  detail: string;
  /**
   * Releases a ticket that has not become a run. Once `retain` succeeds this is a no-op, so a
   * `finally` cannot accidentally drop a live run's reservation. It is idempotent.
   */
  release: () => void;
  /**
   * Transfers this ticket to a persisted run after `store.putRun(run)`. The root hold stays in place,
   * while the host guard stops counting the in-memory cost (the row's `reservedCostUsd` now owns it).
   * Call synchronously after the row write. Idempotent for the same run; false after release/settle.
   */
  retain: (runId: string) => boolean;
  /**
   * Ends the ticket after the run's usage has been charged to the root task (`used` includes it).
   * For a retained run this is the only release point. Idempotent.
   */
  settle: () => void;
}

interface Ticket {
  id: string;
  rootId: string;
  owner: string;
  reserve: Budget;
  phase: "pending" | "claimed" | "retained";
  runId: string | null;
  batchId: string | null;
}

/**
 * One synchronous, per-process ledger covers every root task. A ticket reserves tool calls, minutes
 * and dollars before a run row exists, then stays in the root ledger after `retain` until actual
 * usage is charged. This closes both races:
 *
 * - two turns on one root cannot each reserve the same task allowance;
 * - two turns cannot each spend the same host daily cost remainder while a snapshot is captured.
 *
 * Only pending or claimed tickets add to the host guard's in-memory cost. Once retained, the
 * persisted running run's `reservedCostUsd` owns that cost, so the two sources are never added.
 *
 * There is deliberately no time-based expiry: a capture or harness can outlive any short TTL, and
 * dropping a live hold would admit a second run against the same allowance. A process restart clears
 * this map; persisted run rows still hold their dollar ceiling for the daily guard. Tool-call and
 * minute ceilings are in-process only because no harness survives that restart.
 */
const tickets = new Map<string, Ticket>();
let ticketSeq = 0;
let batchSeq = 0;

/**
 * Force-releases every pending or retained ticket a task owns. Used for engine/lifecycle failure,
 * where no later charge will arrive. Normal success must use the ticket's `settle` after charging.
 */
export function releaseAdmissionsFor(taskId: string): void {
  for (const [id, ticket] of tickets) if (ticket.owner === taskId) tickets.delete(id);
}

/** Force-release by persisted run id when the start closure is no longer available. */
export function releaseAdmissionForRun(runId: string): void {
  for (const [id, ticket] of tickets) if (ticket.runId === runId) tickets.delete(id);
}

/**
 * Claim one not-yet-started share from a round. Ownership is `(batchId, owner)`; the owner should be
 * the task id that will start. Claiming is single-use and returns null when the share is already
 * claimed, retained or released. The returned ticket keeps the host's pending-cost hold until
 * `retain(run.id)` transfers it to the persisted run.
 */
export function claimReservedAdmission(owner: string, batchId: string): Admission | null {
  for (const ticket of tickets.values()) {
    if (ticket.owner !== owner || ticket.batchId !== batchId || ticket.phase !== "pending") continue;
    ticket.phase = "claimed";
    return admissionHandle(ticket.id, ticket.reserve);
  }
  return null;
}

export function hasReservedAdmission(owner: string, batchId: string): boolean {
  return [...tickets.values()].some((ticket) => ticket.owner === owner && ticket.batchId === batchId);
}

/**
 * Release queued/claimed round shares that will never start because their task was cancelled.
 * Retained run shares are deliberately untouched; those settle only after usage is charged (or are
 * force-released by the engine-failure `releaseAdmissionsFor` path). Returns the number released.
 */
export function cancelReservedAdmission(owner: string, batchId?: string): number {
  let released = 0;
  for (const [id, ticket] of tickets) {
    if (ticket.owner !== owner || (batchId !== undefined && ticket.batchId !== batchId)) continue;
    if (ticket.phase === "retained") continue;
    tickets.delete(id);
    released += 1;
  }
  return released;
}

const zero = (): Budget => ({ toolCalls: 0, minutes: 0, cost: 0 });

const add = (sum: Budget, held: Budget): Budget => ({
  toolCalls: sum.toolCalls + held.toolCalls,
  minutes: sum.minutes + held.minutes,
  cost: sum.cost + held.cost,
});

/** All active reservations under one root, pending and retained. */
export function reservedBudget(rootId: string): Budget {
  let total = zero();
  for (const ticket of tickets.values()) if (ticket.rootId === rootId) total = add(total, ticket.reserve);
  return { ...total, cost: round4(total.cost) };
}

function pendingCost(): number {
  let total = 0;
  for (const ticket of tickets.values()) if (ticket.phase !== "retained") total += ticket.reserve.cost;
  return total;
}

/** Test-only: clears holds and the cached guard state. */
export function resetAdmissionState(): void {
  tickets.clear();
  ticketSeq = 0;
  batchSeq = 0;
  cached = null;
}

const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const floor4 = (n: number): number => Math.floor((n + Number.EPSILON) * 10000) / 10000;

const money = (n: number): string => (n === 0 ? "$0" : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);

export function dailyCapReason(cap: DailyCapView, extraHold = 0): string {
  const resets = new Date(cap.resetsAt).toLocaleString();
  const parts = [
    `${money(cap.recordedUsd)} recorded`,
    `${money(cap.heldUsd)} held for cost-unknown runs`,
    `${money(cap.reservedUsd)} reserved by runs in flight`,
  ];
  if (extraHold > 0) parts.push(`${money(extraHold)} held by starting runs`);
  let text: string;
  if (cap.truncated) {
    text = `today's daily spending guard cannot verify the day's total because its run scan reached its row cap (${parts.join(" + ")} in the newest rows). New runs wait for the next local day at ${resets}, though runs still in flight remain in the scan; raising VICBOT_DAILY_CAP does not help while it is truncated.`;
  } else {
    text = `today's ${money(cap.limitUsd ?? 0)} daily spending guard is reached (${parts.join(" + ")}). New runs wait for the next local day at ${resets}; raise VICBOT_DAILY_CAP and restart the daemon to allow more.`;
  }
  if (cap.costUnknownRuns) {
    text += ` ${cap.costUnknownRuns} run(s) have incomplete or unknown dollar reports, so their holds are budget ceilings, not bills.`;
  }
  if (cap.truncated) text += ` Only the newest runs were scanned (${cap.runningRuns} in flight), so older recorded spend may be missing.`;
  return text;
}

export interface AdmissionOptions {
  now?: number;
  /** The day scan's row bound; exposed so a test can exercise the truncated case. */
  limit?: number;
  /** The task that owns the in-process hold, so a thrown turn can release it. Defaults to the root. */
  owner?: string;
  /** Room deliberately left for later runs, such as synthesis and review. */
  holdBack?: Partial<Budget>;
  /** Exact all-or-none share. When set, admission never clamps a dimension. */
  requested?: Partial<Budget>;
  /** Optional coordinator batch label for `claimReservedAdmission`. */
  batchId?: string;
}

function admissionHandle(id: string, reserve: Budget): Admission {
  return {
    id,
    reserve: { ...reserve },
    reason: "ok",
    detail: "",
    release: () => {
      const current = tickets.get(id);
      if (current && current.phase !== "retained") tickets.delete(id);
    },
    retain: (runId: string) => {
      const current = tickets.get(id);
      if (!current) return false;
      if (current.phase === "retained") return current.runId === runId;
      current.phase = "retained";
      current.runId = runId;
      return true;
    },
    settle: () => {
      tickets.delete(id);
    },
  };
}

function openAdmission(rootId: string, owner: string, reserve: Budget, batchId: string | null = null): Admission {
  const id = `adm_${++ticketSeq}`;
  const ticket: Ticket = { id, rootId, owner, reserve: { ...reserve }, phase: "pending", runId: null, batchId };
  tickets.set(id, ticket);
  return admissionHandle(id, reserve);
}

function deny(reason: AdmissionReason, detail: string): Admission {
  return {
    id: "",
    reserve: null,
    reason,
    detail,
    release: () => {},
    retain: () => false,
    settle: () => {},
  };
}

const MIN_DAILY_SHARE = 0.0001;

/** Strict exact-share admission used by rounds and short reviewer/discussion requests. */
function admitExact(root: Task, requested: Partial<Budget>, opts: AdmissionOptions): Admission {
  const taskPreflight = preflightNeed(root, requested, {
    reserved: reservedBudget(root.id),
    holdBack: opts.holdBack,
  });
  const taskReserve = taskPreflight.reserve;
  if (!taskReserve) return deny("task-budget", taskPreflight.detail);

  const cap = dailyCapState(opts.now ?? Date.now(), opts.limit ?? USAGE_RUN_LIMIT);
  if (cap.problem) return deny("daily-cap-config", cap.problem);
  if (cap.truncated) return deny("daily-cap", dailyCapReason(cap));
  if (cap.limitUsd !== null) {
    const extraHold = pendingCost();
    const remaining = Math.max(0, (cap.remainingUsd ?? 0) - extraHold);
    if (remaining < MIN_DAILY_SHARE || taskReserve.cost > remaining + 1e-9) {
      return deny("daily-cap", dailyCapReason(cap, extraHold));
    }
  }
  return openAdmission(root.id, opts.owner ?? root.id, taskReserve, opts.batchId ?? null);
}

/**
 * The one admission point for every run kind. It combines the task's remaining budget with the
 * host-wide daily guard. The guard can only stop on what VicBot can account for: an unreported last
 * increment or a provider charging more than the harness reports can exceed it. A truncated day scan
 * fails closed: the guard cannot prove headroom, so it admits nothing.
 */
export function admitRun(root: Task, effort: Effort, opts: AdmissionOptions = {}): Admission {
  if (opts.requested) return admitExact(root, opts.requested, opts);
  const now = opts.now ?? Date.now();
  // Keep the established reason order: a root with no nominal room is task-budget, even though a
  // daily hold may also be exhausted. Active root tickets are applied after the host guard check so
  // an already-held daily remainder still reports daily-cap, as it did before root reservations.
  const nominal = preflight(root, effort, { holdBack: opts.holdBack });
  if (!nominal.reserve) return deny("task-budget", nominal.detail);
  const cap = dailyCapState(now, opts.limit ?? USAGE_RUN_LIMIT);
  if (cap.problem) {
    return deny("daily-cap-config", cap.problem);
  }
  if (cap.truncated) {
    return deny("daily-cap", dailyCapReason(cap));
  }
  let remainingWithCap = Number.POSITIVE_INFINITY;
  if (cap.limitUsd !== null) {
    const extraHold = pendingCost();
    remainingWithCap = Math.max(0, (cap.remainingUsd ?? 0) - extraHold);
    if (remainingWithCap < MIN_DAILY_SHARE) return deny("daily-cap", dailyCapReason(cap, extraHold));
  }

  const taskPreflight = preflight(root, effort, {
    reserved: reservedBudget(root.id),
    holdBack: opts.holdBack,
  });
  const taskReserve = taskPreflight.reserve;
  if (!taskReserve) return deny("task-budget", taskPreflight.detail);
  if (cap.limitUsd === null) return openAdmission(root.id, opts.owner ?? root.id, taskReserve);

  const cost = floor4(Math.min(taskReserve.cost, remainingWithCap));
  if (cost < MIN_DAILY_SHARE) return deny("daily-cap", dailyCapReason(cap));
  return openAdmission(root.id, opts.owner ?? root.id, { ...taskReserve, cost }, opts.batchId ?? null);
}

export interface RoundRequest {
  /** Defaults to quick when neither effort nor an exact reserve is supplied. */
  effort?: Effort;
  /** Exact per-run share. Missing dimensions are zero; unlike a normal reservation, none are clamped. */
  reserve?: Partial<Budget>;
  /**
   * The in-process owner for this run; defaults to the round owner or root id. Use a unique owner per
   * request if the coordinator will claim it later with `claimReservedAdmission(owner, batchId)`.
   */
  owner?: string;
}

export interface RoundAdmission {
  /** Generated (or caller-supplied) label for `claimReservedAdmission(owner, batchId)`. */
  batchId: string | null;
  ok: boolean;
  admissions: Admission[];
  /** Sum of every reserved ceiling in the round; null when no ticket was opened. */
  reserve: Budget | null;
  reason: AdmissionReason;
  detail: string;
  /** Releases the round's unretained tickets. Safe to call after a pre-run failure. */
  release: () => void;
}

/**
 * Atomically admits a full set of exact run ceilings under one root. Either every request gets its
 * whole share or none does; unlike ordinary `admitRun`, a host daily-cap remainder never clips one
 * share. `holdBack` is subtracted for every individual request, so a scheduler can reserve a worker
 * batch while retaining room for the later synthesis/review admissions.
 */
export function admitRound(root: Task, requests: RoundRequest[], opts: AdmissionOptions = {}): RoundAdmission {
  const batchId = opts.batchId ?? `rnd_${++batchSeq}`;
  const plan = preflightRound(
    root,
    requests.map((request) => ({ effort: request.effort ?? "quick", reserve: request.reserve })),
    { reserved: reservedBudget(root.id), holdBack: opts.holdBack },
  );
  if (!plan.ok) {
    return {
      batchId: null,
      ok: false,
      admissions: [],
      reserve: null,
      reason: "task-budget",
      detail: plan.detail,
      release: () => {},
    };
  }
  const admissions: Admission[] = [];
  for (const [index, request] of requests.entries()) {
    const admission = admitRun(root, request.effort ?? "quick", {
      now: opts.now,
      limit: opts.limit,
      owner: request.owner ?? opts.owner ?? root.id,
      holdBack: opts.holdBack,
      requested: plan.reserves[index]!,
      batchId,
    });
    if (!admission.reserve) {
      for (const opened of admissions) opened.settle();
      return {
        batchId: null,
        ok: false,
        admissions: [],
        reserve: null,
        reason: admission.reason,
        detail: admission.detail,
        release: () => {},
      };
    }
    admissions.push(admission);
  }
  let reserve = zero();
  for (const admission of admissions) reserve = add(reserve, admission.reserve!);
  return {
    batchId,
    ok: true,
    admissions,
    reserve: { ...reserve, cost: round4(reserve.cost) },
    reason: "ok",
    detail: "",
    release: () => {
      for (const admission of admissions) admission.release();
    },
  };
}

let cached: { at: number; state: DailyCapView } | null = null;
const CACHE_MS = 5_000;

/**
 * Runs synchronous admission-to-persistence work and force-settles the ticket if it throws. On
 * success, call `admission.retain(run.id)` immediately after the row is written, then `settle()`
 * after charging the root. The existing `release()` is safe in a surrounding `finally`.
 */
export function withAdmission<T>(admission: Admission, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    admission.settle();
    throw err;
  }
}

/**
 * A cheap read for the worker's admission gate. Admissions use the fresh state; a few seconds of
 * staleness here only delays a queued task, and the 1 s tick retries.
 */
export function dailyCapSnapshot(now = Date.now()): DailyCapView {
  if (cached && now >= cached.at && now - cached.at < CACHE_MS) return cached.state;
  const state = dailyCapState(now);
  cached = { at: now, state };
  return state;
}
