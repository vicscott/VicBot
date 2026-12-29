import { expect, test } from "bun:test";
import { describeReconciliation, reconcileBills } from "../evals/budget/reconcile";
import type { RequestRecord } from "../evals/budget/ledger";

/**
 * Bill reconciliation, replayed as values.
 *
 * The asymmetry is the subject: a bill above the charge is real money and breaches the total; a bill
 * below it does not refund; a repeated line is one charge; an unattributable line is still spending;
 * and a request with no bill is unbilled, never free. No provider is contacted and no figure is
 * estimated — every number is one the ledger or the export already stated.
 */

function settled(id: string, chargedUsd: number, over: Partial<RequestRecord> = {}): RequestRecord {
  return {
    requestId: id,
    state: "settled",
    reservedUsd: chargedUsd,
    chargedUsd,
    complete: true,
    overReserveUsd: 0,
    at: 1_000,
    settledAt: 2_000,
    ...over,
  };
}

test("a bill that matches its charge is exact and changes no total", () => {
  const report = reconcileBills({ totalUsd: 1, requests: [settled("a", 0.25)], bills: [{ reference: "a", usd: 0.25, at: 2_100 }] });
  expect(report.lines.map((line) => line.kind)).toEqual(["exact"]);
  expect(report.expectedUsd).toBe(0.25);
  expect(report.overageUsd).toBe(0);
  expect(report.withinTotal).toBe(true);
  expect(report.breaches).toEqual([]);
});

test("a late bill above the charge is overage, and breaches the total", () => {
  const report = reconcileBills({ totalUsd: 0.3, requests: [settled("a", 0.25)], bills: [{ reference: "a", usd: 0.31, at: 9_999 }] });
  const line = report.lines[0]!;
  expect(line.kind).toBe("overage");
  expect(line.late).toBe(true);
  expect(line.deltaUsd).toBe(0.06);
  expect(report.expectedUsd).toBe(0.31);
  expect(report.overageUsd).toBe(0.06);
  expect(report.withinTotal).toBe(false);
  expect(report.breaches.join(" ")).toContain("late");
});

test("a bill below the charge is reported and never refunded", () => {
  const report = reconcileBills({ totalUsd: 1, requests: [settled("a", 0.25)], bills: [{ reference: "a", usd: 0.1, at: 2_100 }] });
  const line = report.lines[0]!;
  expect(line.kind).toBe("under");
  expect(line.deltaUsd).toBe(-0.15);
  expect(report.underBilledUsd).toBe(0.15);
  // The charge stands: a guard that released money on a provider's word could be driven by the provider.
  expect(report.expectedUsd).toBe(0.25);
});

test("a repeated bill line is one charge", () => {
  const report = reconcileBills({
    totalUsd: 1,
    requests: [settled("a", 0.25)],
    bills: [
      { reference: "a", usd: 0.25, at: 2_100 },
      { reference: "a", usd: 0.25, at: 2_200 },
    ],
  });
  expect(report.billedUsd).toBe(0.25);
  expect(report.expectedUsd).toBe(0.25);
  expect(report.lines.filter((line) => line.kind === "duplicate").length).toBe(1);
});

test("an unattributable bill line is counted whole", () => {
  const report = reconcileBills({ totalUsd: 0.3, requests: [settled("a", 0.2)], bills: [{ reference: "unknown-invoice", usd: 0.15, at: 5_000 }] });
  const kinds = report.lines.map((line) => line.kind).sort();
  expect(kinds).toEqual(["unbilled", "unmatched"]);
  expect(report.unmatchedUsd).toBe(0.15);
  expect(report.expectedUsd).toBe(0.35);
  expect(report.withinTotal).toBe(false);
  expect(report.breaches.join(" ")).toContain("cannot be attributed");
});

test("a request with no bill is unbilled, and an incomplete report stays a hold at its ceiling", () => {
  const report = reconcileBills({
    totalUsd: 1,
    requests: [settled("clean", 0.2), settled("silent", 0.4, { complete: false, reservedUsd: 0.4 })],
    bills: [],
  });
  expect(report.lines.map((line) => line.kind)).toEqual(["unbilled", "unbilled"]);
  expect(report.lines[1]!.unconfirmed).toBe(true);
  expect(report.lines[1]!.note).toContain("ceiling");
  expect(report.unbilledUsd).toBe(0.6);
  expect(report.expectedUsd).toBe(0.6);
});

test("a held request occupies the total, and a bill for it takes the greater of the two", () => {
  const report = reconcileBills({
    totalUsd: 1,
    requests: [
      {
        requestId: "inflight",
        state: "held",
        reservedUsd: 0.4,
        chargedUsd: 0,
        complete: true,
        overReserveUsd: 0,
        at: 1_000,
        settledAt: null,
      },
    ],
    bills: [{ reference: "inflight", usd: 0.55, at: 3_000 }],
  });
  expect(report.lines[0]!.kind).toBe("hold");
  expect(report.heldUsd).toBe(0.4);
  expect(report.expectedUsd).toBe(0.55);
  expect(report.withinTotal).toBe(true);
});

test("a released request billed anyway is spending that cannot be argued away", () => {
  const report = reconcileBills({
    totalUsd: 0.1,
    requests: [
      {
        requestId: "cancelled",
        state: "released",
        reservedUsd: 0.5,
        chargedUsd: 0,
        complete: true,
        overReserveUsd: 0,
        at: 1_000,
        settledAt: null,
      },
    ],
    bills: [{ reference: "cancelled", usd: 0.2, at: 2_000 }],
  });
  expect(report.lines[0]!.kind).toBe("unmatched");
  expect(report.expectedUsd).toBe(0.2);
  expect(report.withinTotal).toBe(false);
});

test("the description names every line, so the report needs no second reading of the code", () => {
  const report = reconcileBills({
    totalUsd: 0.3,
    requests: [settled("a", 0.25), settled("b", 0.05)],
    bills: [
      { reference: "a", usd: 0.3, at: 9_999 },
      { reference: "a", usd: 0.3, at: 9_999 },
      { reference: "other", usd: 0.02, at: 9_999 },
    ],
  });
  const text = describeReconciliation(report);
  expect(text).toContain("over the $0.3000 total");
  expect(text).toContain("overage");
  expect(text).toContain("duplicate");
  expect(text).toContain("unmatched");
  expect(text).toContain("unbilled");
});
