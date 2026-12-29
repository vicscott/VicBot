import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  OFFLINE_PLAN_IDS,
  OFFLINE_PLANS,
  hardLimitExecutors,
  offlinePlan,
  preflightExperiment,
  type ExperimentRequest,
} from "../evals/budget/preflight";

/**
 * The boundaries of the admission gate.
 *
 * Each case is a request the gate must refuse for a named reason — the shapes that looked like money
 * controls but are not: a harness describing itself as a test, a plan name that is really a harness name,
 * a null adapter beside a real model, a scope that is empty or not a number, an authorisation without a
 * limit, a budget that is not finite, and any paid request at all while the hard-limit registry is empty.
 * The positive side is bound to a frozen, repository-verified plan rather than to anything the request
 * says about itself.
 */

const repo = resolve(import.meta.dir, "..");

function paid(over: Partial<ExperimentRequest> = {}): ExperimentRequest {
  return {
    name: "m20-research",
    scope: { corpus: "m20", split: "dev", cases: 10 },
    model: { harnessId: "pi", provider: "anthropic", model: "some-model" },
    budgetUsd: 20,
    hardLimit: null,
    harness: { id: "pi", entry: "in-process", cost: "subscription" },
    authorization: { by: "the person", at: "2026-12-15T00:00:00Z" },
    ...over,
  };
}

function offline(over: Partial<ExperimentRequest> = {}): ExperimentRequest {
  return {
    name: "m20-offline",
    scope: { corpus: "m20", split: "dev", cases: 10 },
    model: null,
    budgetUsd: null,
    hardLimit: null,
    harness: { id: "eval-worker", entry: "stdio", cost: "free" },
    authorization: null,
    offlinePlan: "bioinfo-fixture",
    ...over,
  };
}

// ------------------------------------------------------------------------------------------------
// What cannot make a request offline.
// ------------------------------------------------------------------------------------------------
test("a self-described test/free harness cannot make a paid request offline", () => {
  const verdict = preflightExperiment(paid({ harness: { id: "pi", entry: "stdio", cost: "free" } }));
  expect(verdict.allowed).toBe(false);
  expect(verdict.mode).toBe("refused");
  expect(verdict.reasons.join(" ")).toContain("contradicts a paid experiment");
});

test("a null harness beside a real model is a contradiction, not an offline run", () => {
  const verdict = preflightExperiment(paid({ harness: { id: "null", entry: "in-process", cost: "free" }, model: { harnessId: "pi", provider: "anthropic", model: "some-model" } }));
  expect(verdict.allowed).toBe(false);
  const text = verdict.reasons.join(" | ");
  expect(text).toContain("a null harness cannot be a paid experiment");
  expect(text).toContain("disagree");
});

test("a plan name that is really a harness name is not a plan", () => {
  for (const name of ["eval-worker", "pi", "null", "bioinfo", "BIOINFO-FIXTURE"]) {
    const verdict = preflightExperiment(offline({ offlinePlan: name }));
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("not one of the trusted plans");
  }
});

test("an offline plan contradicted by a model or by a different harness is refused", () => {
  const withModel = preflightExperiment(offline({ model: { harnessId: "pi", provider: "anthropic", model: "x" } }));
  expect(withModel.allowed).toBe(false);
  expect(withModel.reasons.join(" ")).toContain("names both an offline plan and a paid model");
  const otherHarness = preflightExperiment(offline({ harness: { id: "someone-else", entry: "stdio", cost: "free" } }));
  expect(otherHarness.allowed).toBe(false);
  expect(otherHarness.reasons.join(" ")).toContain("is not the harness this plan fixes");
});

// ------------------------------------------------------------------------------------------------
// Scope: a corpus, a split and a positive whole number of cases.
// ------------------------------------------------------------------------------------------------
test("an illegal scope is refused, and never on an offline plan either", () => {
  const bad = [
    { corpus: "", split: "dev", cases: 10 },
    { corpus: "m20", split: "", cases: 10 },
    { corpus: "m20", split: "dev", cases: Number.NaN },
    { corpus: "m20", split: "dev", cases: Number.POSITIVE_INFINITY },
    { corpus: "m20", split: "dev", cases: 0 },
    { corpus: "m20", split: "dev", cases: -1 },
    { corpus: "m20", split: "dev", cases: 1.5 },
  ];
  for (const scope of bad) {
    const paidVerdict = preflightExperiment(paid({ scope }));
    expect(paidVerdict.allowed).toBe(false);
    expect(paidVerdict.reasons.join(" ")).toContain("no scope");
    const offlineVerdict = preflightExperiment(offline({ scope }));
    expect(offlineVerdict.allowed).toBe(false);
    expect(offlineVerdict.reasons.join(" ")).toContain("no scope");
  }
});

test("a scope that is not a number at all is refused rather than coerced", () => {
  const verdict = preflightExperiment(paid({ scope: { corpus: "m20", split: "dev", cases: "10" as unknown as number } }));
  expect(verdict.allowed).toBe(false);
  expect(verdict.reasons.join(" ")).toContain("not a finite number");
});

// ------------------------------------------------------------------------------------------------
// The registry: read-only, empty, and decisive.
// ------------------------------------------------------------------------------------------------
test("the hard-limit registry exposes no mutation path", () => {
  expect(Object.isFrozen(hardLimitExecutors)).toBe(true);
  expect(hardLimitExecutors.size).toBe(0);
  expect(hardLimitExecutors.ids()).toEqual([]);
  expect(hardLimitExecutors.has("anything")).toBe(false);
  expect("set" in hardLimitExecutors).toBe(false);
  expect("delete" in hardLimitExecutors).toBe(false);
  expect("clear" in hardLimitExecutors).toBe(false);
});

test("no combination of permission, budget and named executor admits a paid run", () => {
  const verdict = preflightExperiment(
    paid({
      budgetUsd: 50,
      authorization: { by: "the person", at: "2026-12-15T00:00:00Z" },
      hardLimit: { executor: "provider-console", verifiedAt: "2026-12-15T00:00:00Z" },
    }),
  );
  expect(verdict.allowed).toBe(false);
  expect(verdict.reasons.join(" ")).toContain("is not registered");
});

test("a paid run without an authorisation, or with a non-finite budget, is refused by name", () => {
  const noAuth = preflightExperiment(paid({ authorization: null }));
  expect(noAuth.allowed).toBe(false);
  expect(noAuth.reasons.join(" ")).toContain("no authorisation");
  for (const budget of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const verdict = preflightExperiment(paid({ budgetUsd: budget }));
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("not a finite amount");
  }
});

test("a budget that is a positive finite number still cannot admit without a registered executor", () => {
  const verdict = preflightExperiment(paid({ budgetUsd: 0.01 }));
  expect(verdict.allowed).toBe(false);
  expect(verdict.reasons.join(" ")).toContain("no hard-limit executor");
});

// ------------------------------------------------------------------------------------------------
// The plans are repository constants, not request fields.
// ------------------------------------------------------------------------------------------------
test("the offline plans are frozen and describe repository files that exist", () => {
  expect(Object.isFrozen(OFFLINE_PLANS)).toBe(true);
  expect(OFFLINE_PLANS.map((plan) => plan.id)).toEqual([...OFFLINE_PLAN_IDS]);
  for (const plan of OFFLINE_PLANS) {
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.harnesses)).toBe(true);
    expect(plan.network).toBe(false);
    if (plan.fixture) expect(existsSync(join(repo, plan.fixture)), `${plan.fixture} must exist`).toBe(true);
  }
  // The fixture plan's ids are the ones the runner actually writes into its manifests directory.
  const runner = readFileSync(join(repo, "evals/bioinfo/run.ts"), "utf8");
  const fixture = offlinePlan("bioinfo-fixture")!;
  for (const harness of fixture.harnesses) expect(runner).toContain(`"${harness.id}"`);
});

test("the module stays a judge: no imports, no spawn, no filesystem, no clock", () => {
  const source = readFileSync(join(repo, "evals/budget/preflight.ts"), "utf8");
  expect(source.split("\n").filter((line) => /^\s*import\s/.test(line))).toEqual([]);
  for (const forbidden of ["Bun.spawn", "node:fs", "Date.now", "Math.random", "process.env"]) expect(source.includes(forbidden)).toBe(false);
});

test("the same request yields the same verdict, including its facts", () => {
  const request = offline();
  expect(preflightExperiment(request)).toEqual(preflightExperiment(request));
  const refused = paid();
  expect(preflightExperiment(refused)).toEqual(preflightExperiment(refused));
});
