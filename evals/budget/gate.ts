/**
 * The one place an experiment request meets both controls, in order.
 *
 * 1. **Experiment admission** (`preflightExperiment`): is this experiment allowed to exist at all —
 *    offline plan, or a paid experiment with a verifiable hard limit. Today every paid request is
 *    refused there, and nothing in this module changes that.
 * 2. **Per-request reservation** (`ExperimentLedger.reserve`): does *this* request still fit in what
 *    the experiment has left, and is it new.
 *
 * The order matters: a refused admission never touches the ledger, so a refused experiment cannot
 * occupy quota; and an admitted one still has to fit, so admission is not a budget. `effects` is empty
 * on any refusal, so a runner that performs its steps *from this value* cannot start on a refusal.
 *
 * **A repeat is never a new authorisation.** `allowed` means "this call created the hold and the caller
 * may execute", and it is true only for a fresh reservation. Asking again with the same request id —
 * while it is in flight, after it settled, after the experiment closed, or after the total was spent —
 * returns `allowed: false`. Those calls are not failures a caller must crash on: `replay` says a
 * previous attempt exists and `mayReadResult` says its recorded result may be read. Executing again is
 * exactly what must not happen, because a repeat that could re-authorise would turn every retry into a
 * second charge and a second set of side effects.
 */
import type { BudgetVerdict } from "./preflight";
import type { ExperimentLedger, ReserveResult } from "./ledger";

export type GateRefusal =
  | "admission"
  | "unknown-price"
  | "total"
  | "closed"
  | "invalid-amount"
  | "settled"
  | "in-flight"
  | "released"
  | "unknown-request"
  | "duplicate-amount";

export interface GateInput {
  ledger: ExperimentLedger;
  /** The verdict the experiment's own admission produced. Never inferred here. */
  verdict: BudgetVerdict;
  /** Stable per request, so a retry cannot take a second share or run a second time. */
  requestId: string;
  /**
   * The most this single request may spend, from a price this repository can state. `null` or a
   * non-amount is refused as an unknown price: an unbounded request cannot be totalled.
   */
  maxUsd: unknown;
}

export interface GateResult {
  /** May the caller **execute** this request now? True only for a fresh reservation. */
  allowed: boolean;
  /** A previous attempt exists for this request id; nothing was authorised again. */
  replay: boolean;
  /** The recorded result of that attempt may be read. False when nothing ever ran. */
  mayReadResult: boolean;
  reason: GateRefusal | "ok";
  detail: string;
  verdict: BudgetVerdict;
  reservation: ReserveResult | null;
  /** What the runner may do. Empty on a refusal and on a replay. */
  effects: readonly string[];
}

export function admitRequestThroughGate(input: GateInput): GateResult {
  const { verdict, ledger } = input;
  const refuse = (reason: GateRefusal, detail: string, replay = false, mayReadResult = false, reservation: ReserveResult | null = null): GateResult => ({
    allowed: false,
    replay,
    mayReadResult,
    reason,
    detail,
    verdict,
    reservation,
    effects: [],
  });

  if (!verdict.allowed) {
    return refuse("admission", `the experiment itself is refused: ${verdict.reasons.join("; ")}`);
  }
  // An offline plan cannot spend money: its ceiling is zero, and a request that claims otherwise is
  // not the plan that was admitted.
  const maxUsd = verdict.mode === "offline" ? 0 : input.maxUsd;
  const reservation = ledger.reserve({ requestId: input.requestId, maxUsd });
  if (!reservation.ok) {
    return refuse(reservation.reason === "ok" ? "total" : reservation.reason, reservation.detail, false, false, reservation);
  }
  if (!reservation.fresh) {
    // A hold that already existed. Whether it is still in flight or already settled, this call did not
    // create it, so it may not start the work again — only read what the first attempt produced.
    const settled = reservation.requestState === "settled";
    return refuse(
      settled ? "settled" : "in-flight",
      settled
        ? "this request was already settled; its recorded result may be read, but it will not run again"
        : "this request is already in flight; it may not be started twice",
      true,
      true,
      reservation,
    );
  }
  return {
    allowed: true,
    replay: false,
    mayReadResult: false,
    reason: "ok",
    detail: reservation.detail,
    verdict,
    reservation,
    effects: Object.freeze(verdict.mode === "offline" ? ["create-output", "run-offline-plan"] : ["send-request"]),
  };
}

/**
 * The experiment's closing question: given everything recorded, may another request start?
 *
 * This is what a coordinator asks between requests. It reads the ledger only; it takes no reservation.
 */
export function experimentRoom(ledger: ExperimentLedger, wantedUsd: unknown): { ok: boolean; detail: string; remainingUsd: number } {
  const state = ledger.state();
  const amount = typeof wantedUsd === "number" && Number.isFinite(wantedUsd) && wantedUsd >= 0 ? wantedUsd : null;
  if (state.closed) return { ok: false, detail: "this experiment is closed", remainingUsd: state.remainingUsd };
  if (amount === null) return { ok: false, detail: `an unknown price (${String(wantedUsd)}) cannot be checked against the total`, remainingUsd: state.remainingUsd };
  if (amount > state.remainingUsd) {
    return {
      ok: false,
      detail: `$${amount.toFixed(4)} does not fit in the $${state.remainingUsd.toFixed(4)} left of the $${state.totalUsd.toFixed(4)} total`,
      remainingUsd: state.remainingUsd,
    };
  }
  return { ok: true, detail: `$${amount.toFixed(4)} fits in the $${state.remainingUsd.toFixed(4)} left`, remainingUsd: state.remainingUsd };
}
