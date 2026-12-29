import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitRequestThroughGate, experimentRoom } from "../evals/budget/gate";
import { openExperimentLedger, type ExperimentLedger } from "../evals/budget/ledger";
import { hardLimitExecutors, preflightExperiment, type ExperimentRequest } from "../evals/budget/preflight";

/**
 * The experiment's total, as a boundary rather than a policy.
 *
 * Five questions, each answered by a value on an isolated ledger file:
 *
 * 1. does the **last of the total** go to one caller, even when another handle already read the room;
 * 2. does a **duplicate settlement** charge once;
 * 3. does an **unresolved request survive a restart** with its ceiling still held, and settle at that
 *    ceiling rather than at zero;
 * 4. does a report **above the ceiling**, or a **missing/partial** one, move the total the right way;
 * 5. is the **paid entrance still refused** — a ledger with room is not permission to spend.
 *
 * Every number here is offline. No harness runs, no network, nothing is billed; the ledger is the
 * admission of requests, and its ceiling is whatever a caller could state.
 */

let dir: string;
let ledger: ExperimentLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m19-ledger-"));
  ledger = openExperimentLedger(join(dir, "experiment.sqlite"), { totalUsd: 1 });
});

afterEach(() => {
  ledger.dispose();
  rmSync(dir, { recursive: true, force: true });
});

function offlineRequest(): ExperimentRequest {
  return {
    name: "offline",
    scope: { corpus: "evals/bioinfo", split: "dev", cases: 2 },
    model: null,
    budgetUsd: null,
    hardLimit: null,
    authorization: null,
    offlinePlan: "bioinfo-fixture",
    harness: { id: "eval-worker", entry: "stdio", cost: "free" },
  };
}

function paidRequest(): ExperimentRequest {
  return {
    name: "paid",
    scope: { corpus: "m20", split: "dev", cases: 2 },
    model: { harnessId: "pi", provider: "anthropic", model: "m" },
    budgetUsd: 1,
    hardLimit: null,
    authorization: { by: "person", at: "2026-12-15T00:00:00Z" },
    harness: { id: "pi", entry: "in-process", cost: "subscription" },
  };
}

test("the last of the total goes to one caller, not to both", () => {
  const first = ledger.reserve({ requestId: "a", maxUsd: 0.6 });
  const second = ledger.reserve({ requestId: "b", maxUsd: 0.6 });
  expect(first.ok).toBe(true);
  expect(first.reserveUsd).toBe(0.6);
  expect(second.ok).toBe(false);
  expect(second.reason).toBe("total");
  // The refusal says the arithmetic, so a person can see which share did not fit.
  expect(second.detail).toContain("$0.6000");
  expect(second.detail).toContain("$0.4000 left");
  expect(ledger.state().heldUsd).toBe(0.6);
  expect(ledger.state().remainingUsd).toBe(0.4);
});

test("a request that exactly uses the remainder is admitted; one cent more is not", () => {
  expect(ledger.reserve({ requestId: "a", maxUsd: 0.5 }).ok).toBe(true);
  expect(ledger.reserve({ requestId: "b", maxUsd: 0.5 }).ok).toBe(true);
  expect(ledger.state().remainingUsd).toBe(0);
  const refused = ledger.reserve({ requestId: "c", maxUsd: 0.01 });
  expect(refused.ok).toBe(false);
  expect(refused.reason).toBe("total");
  expect(refused.state.spentUsd).toBe(1);
});

test("a second handle cannot spend room it read before the first took it", () => {
  // Two handles on one file stand in for two processes. The decision is inside BEGIN IMMEDIATE, so the
  // stale read below cannot become a stale decision.
  const other = openExperimentLedger(join(dir, "experiment.sqlite"), { totalUsd: 1 });
  try {
    const stale = other.state();
    expect(stale.remainingUsd).toBe(1);
    expect(ledger.reserve({ requestId: "a", maxUsd: 0.9 }).ok).toBe(true);
    const contender = other.reserve({ requestId: "b", maxUsd: 0.9 });
    expect(contender.ok).toBe(false);
    expect(contender.reason).toBe("total");
    expect(contender.state.heldUsd).toBe(0.9);
  } finally {
    other.dispose();
  }
});

test("a retry cannot take a second share or raise the first", () => {
  const first = ledger.reserve({ requestId: "a", maxUsd: 0.2 });
  const again = ledger.reserve({ requestId: "a", maxUsd: 0.2 });
  const raised = ledger.reserve({ requestId: "a", maxUsd: 0.9 });
  expect(first.ok).toBe(true);
  expect(again.duplicate).toBe(true);
  expect(raised.duplicate).toBe(true);
  // The ceiling stays where the first admission put it: a retry that could enlarge it would be a way
  // around the total.
  expect(raised.reserveUsd).toBe(0.2);
  expect(ledger.state().heldUsd).toBe(0.2);
  expect(ledger.state().requests).toBe(1);
});

test("an unknown price is refused: an unbounded request cannot be totalled", () => {
  for (const price of [undefined, null, "0.10", Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const refused = ledger.reserve({ requestId: `bad-${String(price)}`, maxUsd: price });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe("unknown-price");
  }
  expect(ledger.state().requests).toBe(0);
  expect(ledger.state().heldUsd).toBe(0);
});

test("settling twice charges once, whatever the second call claims", () => {
  ledger.reserve({ requestId: "a", maxUsd: 0.4 });
  const first = ledger.settle({ requestId: "a", reportedUsd: 0.25, complete: true });
  const second = ledger.settle({ requestId: "a", reportedUsd: 9, complete: true });
  expect(first.ok).toBe(true);
  expect(first.chargedUsd).toBe(0.25);
  expect(second.duplicate).toBe(true);
  expect(second.chargedUsd).toBe(0.25);
  expect(ledger.state().chargedUsd).toBe(0.25);
  expect(ledger.state().heldUsd).toBe(0);
  // A settlement cannot create a row: an unadmitted request has nothing to charge.
  const ghost = ledger.settle({ requestId: "never-admitted", reportedUsd: 1, complete: true });
  expect(ghost.ok).toBe(false);
  expect(ghost.reason).toBe("unknown-request");
  expect(ledger.state().chargedUsd).toBe(0.25);
});

test("a report above the ceiling is charged as reported, and the excess is visible", () => {
  ledger.reserve({ requestId: "a", maxUsd: 0.1 });
  const settled = ledger.settle({ requestId: "a", reportedUsd: 0.35, complete: true });
  expect(settled.chargedUsd).toBe(0.35);
  const row = ledger.requests().find((entry) => entry.requestId === "a")!;
  expect(row.overReserveUsd).toBe(0.25);
  // Stopping the run does not un-spend the money: the recorded total rises with the report.
  expect(ledger.state().spentUsd).toBe(0.35);
  expect(ledger.reserve({ requestId: "b", maxUsd: 0.7 }).ok).toBe(false);
  expect(ledger.reserve({ requestId: "b", maxUsd: 0.6 }).ok).toBe(true);
});

test("a missing or partial report is charged the ceiling, not zero", () => {
  ledger.reserve({ requestId: "a", maxUsd: 0.3 });
  const settled = ledger.settle({ requestId: "a", reportedUsd: 0, complete: false });
  expect(settled.chargedUsd).toBe(0.3);
  expect(settled.unconfirmed).toBe(true);
  ledger.reserve({ requestId: "b", maxUsd: 0.4 });
  // Tokens without dollars: complete is false and nothing usable was reported.
  const tokensOnly = ledger.settle({ requestId: "b", reportedUsd: null, complete: true });
  expect(tokensOnly.chargedUsd).toBe(0.4);
  expect(tokensOnly.unconfirmed).toBe(true);
  expect(ledger.state().spentUsd).toBe(0.7);
  expect(ledger.state().unconfirmed).toBe(2);
});

test("an unresolved request keeps its ceiling across a restart and settles at it", () => {
  ledger.reserve({ requestId: "a", maxUsd: 0.4 });
  ledger.settle({ requestId: "a", reportedUsd: 0.25, complete: true });
  ledger.reserve({ requestId: "inflight", maxUsd: 0.5 });
  const before = ledger.state();
  // The process dies here: the handle is gone, the file is not.
  ledger.dispose();

  const reopened = openExperimentLedger(join(dir, "experiment.sqlite"), { totalUsd: 1 });
  try {
    const after = reopened.state();
    expect(after.heldUsd).toBe(before.heldUsd);
    expect(after.spentUsd).toBe(before.spentUsd);
    expect(after.unresolved).toEqual(["inflight"]);
    // The crashed request still occupies the total: the room it held is not given back by a restart.
    expect(experimentRoom(reopened, 0.3).ok).toBe(false);
    expect(experimentRoom(reopened, 0.25).ok).toBe(true);
    // Nothing reported: settled at the ceiling it was admitted with.
    const orphan = reopened.settle({ requestId: "inflight", reportedUsd: 0, complete: false });
    expect(orphan.chargedUsd).toBe(0.5);
    expect(orphan.state.heldUsd).toBe(0);
    expect(orphan.state.spentUsd).toBe(0.75);
    // And a second restart does not charge it again.
    const third = openExperimentLedger(join(dir, "experiment.sqlite"), { totalUsd: 1 });
    third.dispose();
    expect(reopened.settle({ requestId: "inflight", reportedUsd: 9, complete: true }).duplicate).toBe(true);
    expect(reopened.state().chargedUsd).toBe(0.75);
  } finally {
    reopened.dispose();
  }
  ledger = reopened;
});

test("a restarted ledger keeps the total it was created with", () => {
  ledger.dispose();
  const raised = openExperimentLedger(join(dir, "experiment.sqlite"), { totalUsd: 50 });
  try {
    expect(raised.state().totalUsd).toBe(1);
  } finally {
    raised.dispose();
  }
  ledger = openExperimentLedger(join(dir, "experiment.sqlite"), { totalUsd: 1 });
});

test("a release gives the ceiling back; a settled request cannot be released", () => {
  ledger.reserve({ requestId: "run", maxUsd: 0.5 });
  ledger.reserve({ requestId: "cancelled", maxUsd: 0.5 });
  expect(ledger.state().remainingUsd).toBe(0);
  const released = ledger.release({ requestId: "cancelled" });
  expect(released.ok).toBe(true);
  expect(ledger.state().remainingUsd).toBe(0.5);
  expect(ledger.state().heldUsd).toBe(0.5);
  // Repeating a release is a no-op, not an error a caller has to special-case.
  expect(ledger.release({ requestId: "cancelled" }).duplicate).toBe(true);
  ledger.settle({ requestId: "run", reportedUsd: 0.2, complete: true });
  const refused = ledger.release({ requestId: "run" });
  expect(refused.ok).toBe(false);
  expect(refused.state.chargedUsd).toBe(0.2);
});

test("a closed experiment refuses new requests but still takes a late bill", () => {
  ledger.reserve({ requestId: "a", maxUsd: 0.2 });
  ledger.settle({ requestId: "a", reportedUsd: 0.2, complete: true });
  const closed = ledger.close();
  expect(closed.closed).toBe(true);
  const refused = ledger.reserve({ requestId: "b", maxUsd: 0.1 });
  expect(refused.ok).toBe(false);
  expect(refused.reason).toBe("closed");
  // The bill that arrives after the work stopped is exactly what a close must not hide.
  const late = ledger.bill({ reference: "a", usd: 0.35, at: Date.now() + 60_000 });
  expect(late.ok).toBe(true);
  expect(late.state.spentUsd).toBe(0.35);
  expect(late.state.overageUsd).toBe(0);
  const over = ledger.bill({ reference: "invoice-extra", usd: 0.9, at: Date.now() + 60_000 });
  expect(over.state.breached).toBe(true);
  expect(over.state.overageUsd).toBe(0.25);
});

test("a bill line is counted once, whatever a repeated export says", () => {
  ledger.reserve({ requestId: "a", maxUsd: 0.5 });
  ledger.settle({ requestId: "a", reportedUsd: 0.3, complete: true });
  const first = ledger.bill({ reference: "a", usd: 0.3, at: 1 });
  const second = ledger.bill({ reference: "a", usd: 0.3, at: 2 });
  expect(first.ok).toBe(true);
  expect(second.duplicate).toBe(true);
  expect(ledger.state().billedUsd).toBe(0.3);
  expect(ledger.state().spentUsd).toBe(0.3);
  // A bill below the charge does not refund anything: the charge stands.
  ledger.bill({ reference: "a", usd: 0.1, at: 3 });
  expect(ledger.state().spentUsd).toBe(0.3);
});

test("the gate reserves for an admitted experiment and refuses a refused one without touching the ledger", () => {
  const offline = preflightExperiment(offlineRequest());
  const admitted = admitRequestThroughGate({ ledger, verdict: offline, requestId: "offline-1", maxUsd: 0.5 });
  expect(admitted.allowed).toBe(true);
  // An offline plan cannot spend: the ceiling is zero whatever the caller asked for.
  expect(admitted.reservation?.reserveUsd).toBe(0);
  expect(admitted.effects.length).toBeGreaterThan(0);

  const paid = preflightExperiment(paidRequest());
  expect(paid.allowed).toBe(false);
  expect(hardLimitExecutors.size).toBe(0);
  const refused = admitRequestThroughGate({ ledger, verdict: paid, requestId: "paid-1", maxUsd: 0.5 });
  expect(refused.allowed).toBe(false);
  expect(refused.reason).toBe("admission");
  expect(refused.reservation).toBeNull();
  expect(refused.effects).toEqual([]);
  expect(ledger.state().requests).toBe(1);
  expect(ledger.state().heldUsd).toBe(0);
});

test("ledger room is not permission: a paid request stays refused however much is left", () => {
  // A brand-new ledger with its whole total free. The paid entrance is still closed, because nothing
  // here can refuse the next provider request once the total is reached — this ledger bounds what
  // VicBot admits, not what a provider bills.
  expect(ledger.state().remainingUsd).toBe(1);
  const gate = admitRequestThroughGate({ ledger, verdict: preflightExperiment(paidRequest()), requestId: "paid-1", maxUsd: 0.01 });
  expect(gate.allowed).toBe(false);
  expect(gate.detail).toContain("refused");
});
