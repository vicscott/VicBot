/**
 * The accounting helpers a live eval would need — and the reason none of them is wired into a run.
 *
 * The previous round used these to authorise a run and then add up what it spent. The review measured the
 * timing: the run rows are read when the HTTP response returns, the task is still `working`, and the run
 * has not reported anything yet — so the ledger cannot say what a case cost, and the engine's daily guard
 * cannot bound a request that has not finished. A number read before the work is a number about the queue.
 *
 * The helpers stay because they are the right shape for the accounting and because the review's own
 * `ledger.mjs` imports them: `caseCost` reads a case's runs, `ledgerRecord` adds a case up and refuses one
 * that cannot be accounted for, `ledgerRemaining` says what is left. They are **not** called by
 * `run.ts`, and live mode is **NOT RUN** until there is completion-time accounting and a hard total
 * budget that refuses before a request is sent.
 */

export interface CaseCost {
  /** Sum of the costs the runs reported, or null when any of them declined to. */
  cost: number | null;
  /** Runs in the case, real or not. */
  runs: number;
  /** Runs that reported a cost. */
  reported: number;
  /** Runs that did not. One is enough to make the total unknown. */
  unknown: number;
  tokens: number;
}

/** What one case spent, read from the run rows the engine wrote. */
export function caseCost(runs: readonly { usageCostReported?: boolean | null; usage?: { cost?: number; input?: number; output?: number; cacheRead?: number } | null }[]): CaseCost {
  let total = 0;
  let reported = 0;
  let unknown = 0;
  let tokens = 0;
  for (const run of runs) {
    const usage = run.usage ?? null;
    const cost = typeof usage?.cost === "number" && Number.isFinite(usage.cost) ? usage.cost : null;
    if (run.usageCostReported === true && cost !== null) {
      total += cost;
      reported += 1;
    } else {
      unknown += 1;
    }
    if (usage) tokens += (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0);
  }
  return { cost: unknown ? null : total, runs: runs.length, reported, unknown, tokens };
}

export interface LiveLedger {
  cap: number;
  spent: number;
  /** Cases whose cost was added. */
  cases: number;
  /** Runs that reported a cost, across every case. */
  reported: number;
  /** Runs that did not. */
  unknown: number;
  /** Why the loop stopped, or null while it may continue. */
  stop: string | null;
}

export function openLedger(cap: number): LiveLedger {
  if (!Number.isFinite(cap) || cap <= 0) throw new Error("a live ledger needs a positive cap");
  return { cap, spent: 0, cases: 0, reported: 0, unknown: 0, stop: null };
}

export function ledgerRemaining(ledger: LiveLedger): number {
  return Math.max(0, Math.round((ledger.cap - ledger.spent) * 1e6) / 1e6);
}

/**
 * Records what a case spent and says whether another may run.
 *
 * The order matters: a case that did not report its cost stops the loop even if the sum so far is tiny,
 * and a case that reaches the cap is recorded before the stop — the last case was paid for, so its money
 * is in the total that a person reads.
 */
export function ledgerRecord(ledger: LiveLedger, cost: CaseCost): { ok: boolean; reason: string | null } {
  ledger.cases += 1;
  ledger.reported += cost.reported;
  ledger.unknown += cost.unknown;
  if (cost.unknown > 0) {
    ledger.stop = `a run reported ${cost.reported} cost(s) and ${cost.unknown} unknown; the spend cannot be added up`;
    return { ok: false, reason: ledger.stop };
  }
  ledger.spent = Math.round((ledger.spent + (cost.cost ?? 0)) * 1e6) / 1e6;
  if (ledger.spent >= ledger.cap) {
    ledger.stop = `the ${ledger.cap.toFixed(2)} cap is reached (${ledger.spent.toFixed(4)} spent)`;
    return { ok: false, reason: ledger.stop };
  }
  return { ok: true, reason: null };
}
