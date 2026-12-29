import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitRequestThroughGate } from "../evals/budget/gate";
import { openExperimentLedger, type ExperimentLedger } from "../evals/budget/ledger";
import { preflightExperiment, type ExperimentRequest } from "../evals/budget/preflight";

/**
 * A repeat is not an authorisation.
 *
 * The gate answers one question with `allowed`: may this caller **execute** now. It is true only for a
 * fresh reservation. Asking again with the same request id — in flight, after settlement, after the
 * experiment closed, or after the total was spent — must not start the work again, because a repeat
 * that re-authorised would double both the side effects and the charge. What a repeat may still do is
 * read the result the first attempt produced, which is what `replay`/`mayReadResult` say.
 */

let dir: string;
let path: string;
let ledger: ExperimentLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m19-gate-"));
  path = join(dir, "experiment.sqlite");
  ledger = openExperimentLedger(path, { totalUsd: 1 });
});

afterEach(() => {
  ledger.dispose();
  rmSync(dir, { recursive: true, force: true });
});

function offline(): ExperimentRequest {
  return {
    name: "offline",
    scope: { corpus: "evals/bioinfo", split: "dev", cases: 1 },
    model: null,
    budgetUsd: null,
    hardLimit: null,
    authorization: null,
    offlinePlan: "bioinfo-fixture",
    harness: { id: "eval-worker", entry: "stdio", cost: "free" },
  };
}

const verdict = () => preflightExperiment(offline());

test("the first call authorises execution, and only the first", () => {
  const first = admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "case-S1", maxUsd: 0 });
  expect(first.allowed).toBe(true);
  expect(first.replay).toBe(false);
  expect(first.effects).toContain("run-offline-plan");
  // The same id again, while the first is still in flight.
  const second = admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "case-S1", maxUsd: 0 });
  expect(second.allowed).toBe(false);
  expect(second.reason).toBe("in-flight");
  expect(second.replay).toBe(true);
  expect(second.mayReadResult).toBe(true);
  expect(second.effects).toEqual([]);
});

test("a settled request may be read but never executed again", () => {
  expect(admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "case-S1", maxUsd: 0 }).allowed).toBe(true);
  ledger.settle({ requestId: "case-S1", reportedUsd: 0, complete: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    const repeat = admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "case-S1", maxUsd: 0 });
    expect(repeat.allowed).toBe(false);
    expect(repeat.reason).toBe("settled");
    expect(repeat.replay).toBe(true);
    expect(repeat.mayReadResult).toBe(true);
    expect(repeat.effects).toEqual([]);
  }
  // Nothing ran again, so nothing was charged again.
  expect(ledger.state().chargedUsd).toBe(0);
  expect(ledger.state().requests).toBe(1);
});

test("a closed experiment authorises nothing new, including a settled request's id", () => {
  expect(admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "a", maxUsd: 0 }).allowed).toBe(true);
  ledger.settle({ requestId: "a", reportedUsd: 0, complete: true });
  ledger.close();
  const settled = admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "a", maxUsd: 0 });
  expect(settled.allowed).toBe(false);
  expect(settled.reason).toBe("settled");
  expect(settled.mayReadResult).toBe(true);
  const fresh = admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "b", maxUsd: 0 });
  expect(fresh.allowed).toBe(false);
  expect(fresh.reason).toBe("closed");
  expect(fresh.replay).toBe(false);
  expect(fresh.mayReadResult).toBe(false);
});

test("a request over the total is refused, and cannot be retried into existence", () => {
  const paidVerdict = preflightExperiment({
    name: "paid",
    scope: { corpus: "m20", split: "dev", cases: 1 },
    model: { harnessId: "pi", provider: "anthropic", model: "m" },
    budgetUsd: 1,
    hardLimit: null,
    authorization: { by: "person", at: "2026-12-15T00:00:00Z" },
    harness: { id: "pi", entry: "in-process", cost: "subscription" },
  });
  // The paid experiment is refused at admission, so the gate never reaches the ledger.
  expect(admitRequestThroughGate({ ledger, verdict: paidVerdict, requestId: "paid-1", maxUsd: 0 }).reason).toBe("admission");
  // The offline ceiling is zero, so the ledger itself is what has to refuse here.
  const filled = ledger.reserve({ requestId: "money", maxUsd: 1 });
  expect(filled.ok).toBe(true);
  const offlineAgain = admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "case-new", maxUsd: 0 });
  // A zero ceiling still fits: an offline plan cannot spend, so filling the total with a paid-shaped
  // hold does not make the offline plan unaffordable. The refusal for a real request is the ledger's.
  expect(offlineAgain.allowed).toBe(true);
  const over = ledger.reserve({ requestId: "money-2", maxUsd: 0.01 });
  expect(over.ok).toBe(false);
  expect(over.reason).toBe("total");
  expect(over.fresh).toBe(false);
});

test("a restart does not turn a settled or an in-flight request into a new authorisation", () => {
  expect(admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "settled-case", maxUsd: 0 }).allowed).toBe(true);
  ledger.settle({ requestId: "settled-case", reportedUsd: 0, complete: true });
  expect(admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "inflight-case", maxUsd: 0 }).allowed).toBe(true);
  ledger.dispose();

  const reopened = openExperimentLedger(path, { totalUsd: 1 });
  try {
    const settled = admitRequestThroughGate({ ledger: reopened, verdict: verdict(), requestId: "settled-case", maxUsd: 0 });
    expect(settled.allowed).toBe(false);
    expect(settled.reason).toBe("settled");
    expect(settled.mayReadResult).toBe(true);
    const inflight = admitRequestThroughGate({ ledger: reopened, verdict: verdict(), requestId: "inflight-case", maxUsd: 0 });
    expect(inflight.allowed).toBe(false);
    expect(inflight.reason).toBe("in-flight");
    // A request the ledger has never seen is still a new one, so it may run once.
    const fresh = admitRequestThroughGate({ ledger: reopened, verdict: verdict(), requestId: "new-case", maxUsd: 0 });
    expect(fresh.allowed).toBe(true);
  } finally {
    reopened.dispose();
  }
  ledger = openExperimentLedger(path, { totalUsd: 1 });
});

test("a released request is the one case that may be admitted again", () => {
  expect(admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "cancelled", maxUsd: 0 }).allowed).toBe(true);
  ledger.release({ requestId: "cancelled" });
  const again = admitRequestThroughGate({ ledger, verdict: verdict(), requestId: "cancelled", maxUsd: 0 });
  // A release says the first attempt never ran, so re-admitting it cannot duplicate a side effect.
  expect(again.allowed).toBe(true);
  expect(again.replay).toBe(false);
});
