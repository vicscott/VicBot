/**
 * Bill reconciliation: what the provider says it charged, compared with what this repository charged.
 *
 * Pure. It reads two lists and returns a verdict per line and a conservative total; it records nothing
 * and decides nothing about admission. `evals/budget/ledger.ts` is what applies a bill; this is what a
 * person reads afterwards, and what the ledger's own true-ups are checked against.
 *
 * The rules are asymmetric on purpose, because the two directions are not equally dangerous:
 *
 * - A bill **above** the charge is the case that matters. It is an overage: the experiment spent more
 *   than it recorded, the excess is real, and the total must be treated as breached. A late bill (one
 *   that arrives after its request was settled) is exactly how this happens in practice.
 * - A bill **below** the charge does not refund anything. The charge stays; the line is reported as an
 *   under-bill so a person can see the discrepancy, but the conservative total is unchanged. A guard
 *   that releases money on a provider's word can be driven by the provider.
 * - A bill with **no matching request** is added whole: unattributable money is still spent.
 * - A bill line **repeated** is counted once. Two identical lines are one charge, not two, and counting
 *   them twice would invent spending; the duplicate is reported so a person can check the export.
 * - A request with **no bill** is reported as unbilled, not as free. Where its report was incomplete,
 *   its ceiling remains the number held.
 * - A request still **held** is a hold: nothing has been charged yet, and its ceiling occupies the total.
 */

import type { RequestRecord } from "./ledger";

export interface BillLine {
  reference: string;
  usd: number;
  /** When the line was issued or recorded. A line newer than the settlement it matches is late. */
  at: number;
}

export type ReconcileKind = "exact" | "overage" | "under" | "unmatched" | "unbilled" | "hold" | "duplicate";

export interface ReconcileLine {
  kind: ReconcileKind;
  reference: string;
  /** What this repository charged or held for the reference. */
  expectedUsd: number;
  /** What the provider says it charged. Zero when no line exists. */
  billedUsd: number;
  /** `billed - expected`, signed. Positive is money recorded outside the ledger. */
  deltaUsd: number;
  /** True when the bill arrived after the request had already been settled. */
  late: boolean;
  /** True when the expected amount is a ceiling rather than a bill (missing or partial report). */
  unconfirmed: boolean;
  note: string;
}

export interface ReconcileResult {
  lines: ReconcileLine[];
  totalUsd: number;
  /** The conservative total this reconciliation defends: per request `max(charge, bill)`, plus
   * unmatched bills, plus the ceilings of unresolved requests. */
  expectedUsd: number;
  /** Every bill line, counted once per reference. */
  billedUsd: number;
  /** Bills above their charge, summed. The amount that arrived after the fact. */
  overageUsd: number;
  /** Bills below their charge, summed. Reported, never refunded. */
  underBilledUsd: number;
  /** Bill lines with no matching request. Added whole to the total. */
  unmatchedUsd: number;
  /** Settled requests with no bill line. Real charges that may still be billed. */
  unbilledUsd: number;
  /** Ceilings of requests that have not settled. */
  heldUsd: number;
  withinTotal: boolean;
  breaches: string[];
}

const round6 = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

export function reconcileBills(input: { totalUsd: number; requests: readonly RequestRecord[]; bills: readonly BillLine[] }): ReconcileResult {
  const lines: ReconcileLine[] = [];
  const billsBy = new Map<string, BillLine>();
  let billedUsd = 0;
  let overageUsd = 0;
  let underBilledUsd = 0;
  let unmatchedUsd = 0;
  let unbilledUsd = 0;
  let heldUsd = 0;
  let spent = 0;
  const byId = new Map(input.requests.map((request) => [request.requestId, request]));

  for (const bill of input.bills) {
    const first = billsBy.get(bill.reference);
    if (first) {
      lines.push({
        kind: "duplicate",
        reference: bill.reference,
        expectedUsd: 0,
        billedUsd: first.usd,
        deltaUsd: 0,
        late: false,
        unconfirmed: false,
        note: `this reference was already billed $${first.usd.toFixed(4)} at ${new Date(first.at).toISOString()}; a repeated line is not a second charge and is counted once`,
      });
      continue;
    }
    billsBy.set(bill.reference, bill);
    billedUsd += bill.usd;
  }

  for (const request of input.requests) {
    const bill = billsBy.get(request.requestId);
    const billed = bill?.usd ?? 0;
    const late = bill !== undefined && request.settledAt !== null && bill.at > request.settledAt;
    const unconfirmed = !request.complete;
    if (request.state === "held") {
      heldUsd += request.reservedUsd;
      spent += Math.max(request.reservedUsd, billed);
      lines.push({
        kind: "hold",
        reference: request.requestId,
        expectedUsd: request.reservedUsd,
        billedUsd: billed,
        deltaUsd: round6(billed - request.reservedUsd),
        late,
        unconfirmed: true,
        note: billed
          ? "a bill arrived for a request that has not settled; the greater of the two is held against the total"
          : "this request has not settled; its ceiling occupies the total until it does",
      });
      continue;
    }
    if (request.state === "released") {
      // The request never ran. A bill for its reference is still money taken, and is counted.
      spent += billed;
      if (billed > 0) {
        lines.push({
          kind: "unmatched",
          reference: request.requestId,
          expectedUsd: 0,
          billedUsd: billed,
          deltaUsd: round6(billed),
          late,
          unconfirmed: false,
          note: "this request was released before it ran, but it was billed anyway; the line is counted",
        });
      }
      continue;
    }
    const delta = round6(billed - request.chargedUsd);
    spent += Math.max(request.chargedUsd, billed);
    if (!bill) {
      unbilledUsd += request.chargedUsd;
      lines.push({
        kind: "unbilled",
        reference: request.requestId,
        expectedUsd: request.chargedUsd,
        billedUsd: 0,
        deltaUsd: round6(-request.chargedUsd),
        late: false,
        unconfirmed,
        note: unconfirmed
          ? `charged at its ceiling $${request.chargedUsd.toFixed(4)} on an incomplete report; no bill has arrived, so the charge is a hold`
          : `charged $${request.chargedUsd.toFixed(4)}; no bill line has arrived for it yet`,
      });
      continue;
    }
    if (delta > 0) {
      overageUsd += delta;
      lines.push({
        kind: "overage",
        reference: request.requestId,
        expectedUsd: request.chargedUsd,
        billedUsd: billed,
        deltaUsd: delta,
        late,
        unconfirmed,
        note: `the bill is $${delta.toFixed(4)} above what was charged${late ? " and arrived after the request settled" : ""}; the excess is real spending and is not refunded by any later correction`,
      });
      continue;
    }
    if (delta < 0) {
      underBilledUsd += -delta;
      lines.push({
        kind: "under",
        reference: request.requestId,
        expectedUsd: request.chargedUsd,
        billedUsd: billed,
        deltaUsd: delta,
        late,
        unconfirmed,
        note: `the bill is $${(-delta).toFixed(4)} below what was charged; the charge stands, because a guard that releases money on a provider's word can be driven by the provider`,
      });
      continue;
    }
    lines.push({
      kind: "exact",
      reference: request.requestId,
      expectedUsd: request.chargedUsd,
      billedUsd: billed,
      deltaUsd: 0,
      late,
      unconfirmed,
      note: unconfirmed
        ? "the bill equals the held ceiling on an incomplete report; the amount matches, the report does not"
        : "the bill matches the charge",
    });
  }

  for (const [reference, bill] of billsBy) {
    if (byId.has(reference)) continue;
    unmatchedUsd += bill.usd;
    spent += bill.usd;
    lines.push({
      kind: "unmatched",
      reference,
      expectedUsd: 0,
      billedUsd: bill.usd,
      deltaUsd: round6(bill.usd),
      late: true,
      unconfirmed: false,
      note: "no request in this experiment carries this reference; money that cannot be attributed is still spent",
    });
  }

  const expectedUsd = round6(spent);
  const withinTotal = expectedUsd <= input.totalUsd + 1e-9;
  const breaches: string[] = [];
  if (!withinTotal) {
    breaches.push(`the reconciled total $${expectedUsd.toFixed(4)} is $${(expectedUsd - input.totalUsd).toFixed(4)} over the experiment's $${input.totalUsd.toFixed(4)}`);
  }
  for (const line of lines) {
    if (line.kind === "overage") breaches.push(`${line.reference}: billed $${line.billedUsd.toFixed(4)} against a charge of $${line.expectedUsd.toFixed(4)}${line.late ? " (late)" : ""}`);
    if (line.kind === "unmatched") breaches.push(`${line.reference}: $${line.billedUsd.toFixed(4)} cannot be attributed to a request`);
  }

  return {
    lines,
    totalUsd: input.totalUsd,
    expectedUsd,
    billedUsd: round6(billedUsd),
    overageUsd: round6(overageUsd),
    underBilledUsd: round6(underBilledUsd),
    unmatchedUsd: round6(unmatchedUsd),
    unbilledUsd: round6(unbilledUsd),
    heldUsd: round6(heldUsd),
    withinTotal,
    breaches,
  };
}

/** One line per finding, for a terminal or a report. */
export function describeReconciliation(result: ReconcileResult): string {
  const head = `${result.withinTotal ? "within" : "over"} the $${result.totalUsd.toFixed(4)} total: $${result.expectedUsd.toFixed(4)} reconciled`;
  return [
    head,
    `billed $${result.billedUsd.toFixed(4)}, overage $${result.overageUsd.toFixed(4)}, under-billed $${result.underBilledUsd.toFixed(4)}, unmatched $${result.unmatchedUsd.toFixed(4)}, unbilled $${result.unbilledUsd.toFixed(4)}, held $${result.heldUsd.toFixed(4)}`,
    ...result.lines.map((line) => `${line.kind.padEnd(9)} ${line.reference}: ${line.note}`),
  ].join("\n");
}
