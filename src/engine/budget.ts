import { boundsFor } from "../config";
import type { Budget, Effort, Run, Task } from "../types";

export type Reserve = Budget;

const COST_EPSILON = 0.00005;
const MIN_MINUTES = 0.05;

const zero = (): Budget => ({ toolCalls: 0, minutes: 0, cost: 0 });

const amount = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** Round toward zero: a reservation may be a little small, never larger than the allowance. */
const floorTo = (value: number, places: number): number => {
  const scale = 10 ** places;
  return Math.floor((value + Number.EPSILON) * scale) / scale;
};

const add = (a: Budget, b: Partial<Budget>): Budget => ({
  toolCalls: a.toolCalls + amount(b.toolCalls),
  minutes: a.minutes + amount(b.minutes),
  cost: a.cost + amount(b.cost),
});

const subtract = (from: Budget, take: Partial<Budget>): Budget => ({
  toolCalls: Math.max(0, from.toolCalls - amount(take.toolCalls)),
  minutes: Math.max(0, from.minutes - amount(take.minutes)),
  cost: Math.max(0, from.cost - amount(take.cost)),
});

/** What the runs still in flight have spent, for views that must not wait for a run to end. */
export interface LiveUsage {
  toolCalls: number;
  minutes: number;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
}

export function liveUsage(runs: Run[], now = Date.now()): LiveUsage | null {
  const running = runs.filter((r) => r.status === "running");
  if (!running.length) return null;
  return running.reduce<LiveUsage>(
    (sum, r) => ({
      toolCalls: sum.toolCalls + r.toolCalls,
      minutes: sum.minutes + Math.max(0, now - r.startedAt) / 60_000,
      cost: sum.cost + r.usage.cost,
      input: sum.input + r.usage.input,
      output: sum.output + r.usage.output,
      cacheRead: sum.cacheRead + r.usage.cacheRead,
    }),
    { toolCalls: 0, minutes: 0, cost: 0, input: 0, output: 0, cacheRead: 0 },
  );
}

/** The root's nominal remainder. Active holds are not included; use `available` for admission. */
export function remaining(root: Task): Budget {
  return {
    toolCalls: root.budget.toolCalls - root.used.toolCalls,
    minutes: root.budget.minutes - root.used.minutes,
    cost: root.budget.cost - root.used.cost,
  };
}

export interface BudgetOptions {
  /** Reservations already held for this root. They sum across every descendant run. */
  reserved?: Partial<Budget>;
  /** Capacity deliberately left unspent for later runs, such as synthesis or review. */
  holdBack?: Partial<Budget>;
}

/** What this root can still promise after charged use, live reservations and held-back room. */
export function available(root: Task, opts: BudgetOptions = {}): Budget {
  return subtract(subtract(remaining(root), opts.reserved ?? {}), opts.holdBack ?? {});
}

export interface BudgetPreflight {
  ok: boolean;
  /** The exact ceiling a run would receive, or null when there is no safe room to start it. */
  reserve: Reserve | null;
  /** Root room before this run's proposed reservation. */
  available: Budget;
  /** Root room after the proposed reservation. */
  after: Budget;
  reason: "ok" | "task-budget";
  detail: string;
}

function reserveFrom(left: Budget, effort: Effort): Reserve | null {
  if (left.toolCalls < 1 || left.minutes <= MIN_MINUTES || left.cost <= COST_EPSILON) return null;
  const cap = boundsFor(effort);
  return {
    toolCalls: Math.min(cap.toolCalls, Math.floor(left.toolCalls)),
    minutes: floorTo(Math.min(cap.minutes, left.minutes), 2),
    cost: floorTo(Math.min(cap.cost, left.cost), 4),
  };
}

/** Normalize a caller-requested run share without letting it grow beyond its stated amount. */
function requestedReserve(need: Partial<Budget>): Budget {
  return {
    toolCalls: Math.floor(amount(need.toolCalls)),
    minutes: floorTo(amount(need.minutes), 2),
    cost: floorTo(amount(need.cost), 4),
  };
}

function fits(left: Budget, need: Budget): boolean {
  return (
    need.minutes > MIN_MINUTES &&
    need.toolCalls <= left.toolCalls &&
    need.minutes <= left.minutes &&
    need.cost <= left.cost
  );
}

/**
 * A strict, exact-share preflight. Unlike `preflight`, it permits a zero-tool reviewer share and
 * never clamps a requested dimension. The caller gets the whole request or no admission.
 */
export function preflightNeed(root: Task, need: Partial<Budget>, opts: BudgetOptions = {}): BudgetPreflight {
  const left = available(root, opts);
  const requested = requestedReserve(need);
  const ok = fits(left, requested);
  return {
    ok,
    reserve: ok ? requested : null,
    available: left,
    after: ok ? subtract(left, requested) : left,
    reason: ok ? "ok" : "task-budget",
    detail: ok ? "" : "the task's budget cannot cover the requested run",
  };
}

/** A no-side-effect admission check, including optional room held for a later phase. */
export function preflight(root: Task, effort: Effort, opts: BudgetOptions = {}): BudgetPreflight {
  const left = available(root, opts);
  const proposed = reserveFrom(left, effort);
  return {
    ok: proposed !== null,
    reserve: proposed,
    available: left,
    after: proposed ? subtract(left, proposed) : left,
    reason: proposed ? "ok" : "task-budget",
    detail: proposed ? "" : "the task's budget is used up",
  };
}

/** What one run may spend: its effort ceiling, capped by what the root has left. */
export function reserve(root: Task, effort: Effort, opts: BudgetOptions = {}): Reserve | null {
  return preflight(root, effort, opts).reserve;
}

export interface BudgetRequest {
  /** Defaults to the effort's full run ceiling. */
  effort?: Effort;
  /** An exact requested ceiling. Missing fields are zero, not the effort default. */
  reserve?: Partial<Budget>;
}

export interface RoundPreflight {
  ok: boolean;
  reserves: Reserve[];
  requested: Budget;
  available: Budget;
  /** Room left after the whole round; equal to `available` when the round does not fit. */
  after: Budget;
  shortfall: Budget;
  reason: "ok" | "task-budget";
  detail: string;
}

function requestedBudget(request: BudgetRequest): Budget {
  if (request.reserve) return requestedReserve(request.reserve);
  if (!request.effort) return zero();
  const cap = boundsFor(request.effort);
  return { ...cap };
}

/**
 * Plan a full multi-run round without taking a hold. This is deliberately all-or-nothing: callers
 * use it to leave room for a planned worker/synthesis/review sequence before starting any part.
 */
export function preflightRound(root: Task, requests: BudgetRequest[], opts: BudgetOptions = {}): RoundPreflight {
  const start = available(root, opts);
  let left = start;
  const reserves: Reserve[] = [];
  let requested = zero();
  for (const request of requests) {
    const need = requestedBudget(request);
    requested = add(requested, need);
    if (!fits(left, need)) {
      return {
        ok: false,
        reserves: [],
        requested,
        available: start,
        after: start,
        shortfall: subtract(requested, start),
        reason: "task-budget",
        detail: "the task's budget cannot cover the full round",
      };
    }
    reserves.push(need);
    left = subtract(left, need);
  }
  return {
    ok: true,
    reserves,
    requested,
    available: start,
    after: left,
    shortfall: zero(),
    reason: "ok",
    detail: "",
  };
}

export function charge(root: Task, spent: Budget): Budget {
  return {
    toolCalls: root.used.toolCalls + spent.toolCalls,
    minutes: Math.round((root.used.minutes + spent.minutes) * 100) / 100,
    cost: Math.round((root.used.cost + spent.cost) * 10000) / 10000,
  };
}
