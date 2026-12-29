import { AsyncLocalStorage } from "node:async_hooks";
import type { SemanticFailureReason, SemanticOperation } from "./types";

/**
 * One incoming message gets one wall-clock budget. Understanding, extraction, answer and the
 * optional structural repair all spend from it. A retry or repair starts only while the remaining
 * time still affords a realistic attempt; the first attempt starts whenever any time is left.
 *
 * The budget is carried in AsyncLocalStorage so `SemanticService` sees it without every caller
 * growing a parameter. It is not global: two messages in flight have two budgets, and a nested
 * operation keeps the budget of the message that started it.
 */
export const MIN_RECOVERY_MS = 1_000;
const DEFAULT_MAX_ATTEMPTS = 2;
const MAX_ATTEMPTS = 4;
const MAX_BUDGET_MS = 10 * 60_000;

export interface RequestBudgetOptions {
  /** Total wall-clock allowance for one incoming message. */
  ms: number;
  /** Deterministic clock seam for tests; defaults to `Date.now`. */
  now?: () => number;
  /** Transport cancellation for the message (disconnect, stop, client abort). */
  signal?: AbortSignal;
  /** Provider attempts per semantic call, including the first. Default 2, capped at 4. A structural repair is one extra bounded call. */
  maxAttempts?: number;
}

export type RequestBudgetPhase = "provider" | "validation" | "repair";
export type RequestBudgetAbort = "budget" | "cancelled";

/**
 * All values are durations, counts or fixed enum names. Message text, prompts, provider output and
 * error details never enter this object, so it can be logged without another redaction pass.
 */
export interface RequestBudgetMetrics {
  limitMs: number;
  elapsedMs: number;
  remainingMs: number;
  calls: number;
  attempts: number;
  retries: number;
  retriesSkipped: number;
  repairs: number;
  repairsSkipped: number;
  /** Time spent inside semantic calls, including provider, validation, repair and local overhead. */
  serviceMs: number;
  providerMs: number;
  validationMs: number;
  repairMs: number;
  /** The part of `serviceMs` not attributable to a measured phase. */
  localMs: number;
  expired: boolean;
  cancelled: boolean;
  failures: Partial<Record<SemanticFailureReason, number>>;
  operations: Partial<Record<SemanticOperation, number>>;
}

function boundedLimit(ms: number): number {
  if (!Number.isFinite(ms)) return MAX_BUDGET_MS;
  return Math.max(0, Math.min(MAX_BUDGET_MS, Math.floor(ms)));
}

function boundedAttempts(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_ATTEMPTS;
  return Math.max(1, Math.min(MAX_ATTEMPTS, Math.floor(value)));
}

export class RequestBudget {
  /** Aborted when the deadline passes or the caller's transport cancels the message. */
  readonly signal: AbortSignal;
  readonly limitMs: number;
  readonly maxAttempts: number;

  private readonly clock: () => number;
  private readonly startedAt: number;
  private readonly deadlineAt: number;
  private readonly controller = new AbortController();
  private external: AbortSignal | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private abortReasonValue: RequestBudgetAbort | null = null;
  private callsValue = 0;
  private attemptsValue = 0;
  private retriesValue = 0;
  private retriesSkippedValue = 0;
  private repairsValue = 0;
  private repairsSkippedValue = 0;
  private serviceMsValue = 0;
  private providerMsValue = 0;
  private validationMsValue = 0;
  private repairMsValue = 0;
  private readonly failures: Partial<Record<SemanticFailureReason, number>> = {};
  private readonly operations: Partial<Record<SemanticOperation, number>> = {};

  constructor(options: RequestBudgetOptions) {
    this.limitMs = boundedLimit(options.ms);
    this.maxAttempts = boundedAttempts(options.maxAttempts);
    this.clock = options.now ?? Date.now;
    this.startedAt = this.clock();
    this.deadlineAt = this.startedAt + this.limitMs;
    this.external = options.signal ?? null;
    this.signal = this.controller.signal;
    if (this.limitMs <= 0) {
      this.expire();
    } else {
      this.timer = setTimeout(() => this.expire(), this.limitMs);
      (this.timer as unknown as { unref?: () => void }).unref?.();
    }
    if (this.external) {
      if (this.external.aborted) this.cancel();
      else {
        this.external.addEventListener("abort", this.onExternalAbort, { once: true });
        // The signal can abort between the state check and listener registration. Re-read after
        // registering so that race cannot leave a cancelled message running to its deadline.
        if (this.external.aborted) this.cancel();
      }
    }
  }

  /** The clock every caller of this budget must use for deadline and timing decisions. */
  now(): number {
    return this.clock();
  }

  remainingMs(): number {
    return Math.max(0, this.deadlineAt - this.clock());
  }

  abortReason(): RequestBudgetAbort | null {
    return this.abortReasonValue;
  }

  expired(): boolean {
    return this.abortReasonValue === "budget" || this.remainingMs() <= 0;
  }

  /** End the budget now. The deadline timer and a budget-truncated call timeout both use this path. */
  expire(): void {
    this.abort("budget");
  }

  /** Cancel the budget because the transport or caller stopped the message. */
  cancel(): void {
    this.abort("cancelled");
  }

  beginCall(operation: SemanticOperation): void {
    this.callsValue += 1;
    this.operations[operation] = (this.operations[operation] ?? 0) + 1;
  }

  endCall(ms: number): void {
    this.serviceMsValue += Math.max(0, Number.isFinite(ms) ? ms : 0);
  }

  beginAttempt(): void {
    this.attemptsValue += 1;
  }

  noteRetry(): void {
    this.retriesValue += 1;
  }

  noteRetrySkipped(): void {
    this.retriesSkippedValue += 1;
  }

  noteRepair(): void {
    this.repairsValue += 1;
  }

  noteRepairSkipped(): void {
    this.repairsSkippedValue += 1;
  }

  recordPhase(phase: RequestBudgetPhase, ms: number): void {
    const amount = Math.max(0, Number.isFinite(ms) ? ms : 0);
    if (phase === "provider") this.providerMsValue += amount;
    else if (phase === "validation") this.validationMsValue += amount;
    else this.repairMsValue += amount;
  }

  recordFailure(reason: SemanticFailureReason): void {
    this.failures[reason] = (this.failures[reason] ?? 0) + 1;
  }

  metrics(): RequestBudgetMetrics {
    const providerMs = Math.round(this.providerMsValue);
    const validationMs = Math.round(this.validationMsValue);
    const repairMs = Math.round(this.repairMsValue);
    const serviceMs = Math.round(this.serviceMsValue);
    return {
      limitMs: this.limitMs,
      elapsedMs: Math.round(Math.max(0, this.clock() - this.startedAt)),
      remainingMs: Math.round(this.remainingMs()),
      calls: this.callsValue,
      attempts: this.attemptsValue,
      retries: this.retriesValue,
      retriesSkipped: this.retriesSkippedValue,
      repairs: this.repairsValue,
      repairsSkipped: this.repairsSkippedValue,
      serviceMs,
      providerMs,
      validationMs,
      repairMs,
      localMs: Math.max(0, serviceMs - providerMs - validationMs - repairMs),
      expired: this.expired(),
      cancelled: this.abortReasonValue === "cancelled",
      failures: { ...this.failures },
      operations: { ...this.operations },
    };
  }

  /** Release the deadline timer and the caller's abort listener. Does not abort completed work. */
  dispose(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.external?.removeEventListener("abort", this.onExternalAbort);
    this.external = null;
  }

  private readonly onExternalAbort = (): void => {
    this.cancel();
  };

  private abort(reason: RequestBudgetAbort): void {
    if (this.abortReasonValue) return;
    this.abortReasonValue = reason;
    this.controller.abort();
  }
}

const budgets = new AsyncLocalStorage<RequestBudget>();

/** The budget of the message currently running, or null outside a `withRequestBudget` call. */
export function currentRequestBudget(): RequestBudget | null {
  return budgets.getStore() ?? null;
}

/**
 * Run one message phase under a shared deadline.
 *
 * Every `SemanticService` call inside `work` sees the same budget through `currentRequestBudget()`:
 * its provider timeout is capped by the remaining time, cancellation aborts an in-flight call, and
 * a transient provider failure may be retried once while the budget still affords a real attempt.
 * The callback receives the budget so the caller can read `budget.metrics()` for its trace.
 */
export async function withRequestBudget<T>(
  options: RequestBudgetOptions,
  work: (budget: RequestBudget) => T | Promise<T>,
): Promise<T> {
  const budget = new RequestBudget(options);
  try {
    return await budgets.run(budget, () => work(budget));
  } finally {
    budget.dispose();
  }
}
