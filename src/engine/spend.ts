import type { Budget, DailyCapView, Effort, Task } from "../types";
import { USAGE_RUN_LIMIT, dailyCapState } from "../usage";
import { reserve } from "./budget";

export type AdmissionReason = "ok" | "task-budget" | "daily-cap" | "daily-cap-config";

export interface Admission {
  /** Null when the run must not start. Otherwise the task's budget, cost-clamped to the daily remainder. */
  reserve: Budget | null;
  reason: AdmissionReason;
  /** A person-facing explanation, including what to do next. */
  detail: string;
  /**
   * Releases this admission's in-process hold. Call it once the run row exists (its persisted
   * `reservedCostUsd` takes over) or after the turn aborts before persisting a run. It is idempotent.
   */
  release: () => void;
}

interface PendingHold {
  cost: number;
  taskId: string;
}

/**
 * Admissions can be minutes apart while a snapshot is captured, before the run row exists. This
 * synchronous ledger stops two such turns from each taking the same remaining daily allowance.
 * Every normal exit releases its ticket and `failOnEngineError` releases whatever a thrown turn left
 * behind. There is deliberately no time-based expiry: a capture can outlive any short TTL, and
 * dropping a live hold would let a second turn take the same allowance. A restart clears the map.
 */
const pending = new Map<string, PendingHold>();
let ticketSeq = 0;

/** Releases every in-process hold a task owns. Safe when the task has none. */
export function releaseAdmissionsFor(taskId: string): void {
  for (const [id, hold] of pending) if (hold.taskId === taskId) pending.delete(id);
}

function pendingCost(): number {
  let total = 0;
  for (const hold of pending.values()) total += hold.cost;
  return total;
}

/** Test-only: clears holds and the cached guard state. */
export function resetAdmissionState(): void {
  pending.clear();
  ticketSeq = 0;
  cached = null;
}

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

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
}

/**
 * The one admission point for every run kind. It combines the task's remaining budget with the
 * host-wide daily guard. The guard can only stop on what VicBot can account for: an unreported last
 * increment or a provider charging more than the harness reports can exceed it. A truncated day scan
 * fails closed: the guard cannot prove headroom, so it admits nothing.
 */
export function admitRun(root: Task, effort: Effort, opts: AdmissionOptions = {}): Admission {
  const now = opts.now ?? Date.now();
  const taskReserve = reserve(root, effort);
  if (!taskReserve) {
    return { reserve: null, reason: "task-budget", detail: "the task's budget is used up", release: () => {} };
  }
  const cap = dailyCapState(now, opts.limit ?? USAGE_RUN_LIMIT);
  if (cap.problem) {
    return { reserve: null, reason: "daily-cap-config", detail: cap.problem, release: () => {} };
  }
  if (cap.limitUsd === null) {
    return { reserve: taskReserve, reason: "ok", detail: "", release: () => {} };
  }
  if (cap.truncated) {
    return { reserve: null, reason: "daily-cap", detail: dailyCapReason(cap), release: () => {} };
  }
  const extraHold = pendingCost();
  const remaining = Math.max(0, (cap.remainingUsd ?? 0) - extraHold);
  if (remaining <= 0.00005) {
    return { reserve: null, reason: "daily-cap", detail: dailyCapReason(cap, extraHold), release: () => {} };
  }
  const cost = round4(Math.min(taskReserve.cost, remaining));
  const ticket = `adm_${++ticketSeq}`;
  pending.set(ticket, { cost, taskId: opts.owner ?? root.id });
  let released = false;
  return {
    reserve: { ...taskReserve, cost },
    reason: "ok",
    detail: "",
    release: () => {
      if (released) return;
      released = true;
      pending.delete(ticket);
    },
  };
}

let cached: { at: number; state: DailyCapView } | null = null;
const CACHE_MS = 5_000;

/**
 * Runs the synchronous admission-to-persistence work and releases the in-process hold if it throws.
 * Once the run row is written its `reservedCostUsd` owns the hold, so callers release normally after.
 */
export function withAdmission<T>(admission: Admission, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    admission.release();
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
