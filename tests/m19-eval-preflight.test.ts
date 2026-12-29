import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { OFFLINE_PLAN_IDS, describeVerdict, hardLimitExecutors, offlinePlan, preflightExperiment, type ExperimentRequest } from "../evals/budget/preflight";

/**
 * The admission gate for a paid experiment, judged offline.
 *
 * Every case here is a value, not a run: the module refuses by default, admits offline simulations, and
 * refuses every paid request until a hard-limit executor is registered — including requests that carry a
 * person's authorisation, a daily cap, a per-run reservation, a harness's own promise, an environment
 * switch or a command-line flag. Those are the exact things an operator might mistake for a budget.
 */

const repo = resolve(import.meta.dir, "..");

function request(over: Partial<ExperimentRequest> = {}): ExperimentRequest {
  return {
    name: "m20-research",
    scope: { corpus: "m20", split: "dev", cases: 10 },
    model: { harnessId: "pi", provider: "anthropic", model: "some-model" },
    budgetUsd: 20,
    hardLimit: null,
    harness: { id: "pi", entry: "in-process", cost: "subscription" },
    authorization: { by: "person", at: "2026-12-15T00:00:00Z" },
    ...over,
  };
}

test("the offline degradation harness is admitted without money", () => {
  // Offline is a plan, not a description: the request names the frozen plan and the harness it fixes.
  const verdict = preflightExperiment(request({ model: null, budgetUsd: null, harness: { id: "null", entry: "in-process", cost: "free" }, hardLimit: null, offlinePlan: "builtin-null" }));
  expect(verdict.allowed).toBe(true);
  expect(verdict.mode).toBe("offline");
  expect(verdict.reasons.join(" ")).toContain("offline");
  expect(verdict.facts.join(" ")).toContain("hard-limit executors registered: 0");
});

test("the real local fixture is admitted only through its frozen plan", () => {
  const verdict = preflightExperiment(
    request({ model: null, budgetUsd: null, harness: { id: "eval-worker", entry: "stdio", cost: "free" }, hardLimit: null, offlinePlan: "bioinfo-fixture" }),
  );
  expect(verdict.allowed).toBe(true);
  expect(verdict.mode).toBe("offline");
  // The plan, not the request, says what runs: five fixture ids over one repository file.
  expect(verdict.facts.join(" ")).toContain("eval-worker/stdio");
  expect(verdict.facts.join(" ")).toContain("evals/bioinfo/fixture.ts");
});

test("a harness that describes itself as a test manifest is not a plan", () => {
  // The old counterexample: the request cannot make itself offline by calling its harness first-party.
  const forged = preflightExperiment(
    request({ model: { harnessId: "pi", provider: "anthropic", model: "some-model" }, harness: { id: "pi", entry: "stdio", cost: "free" }, hardLimit: null }),
  );
  expect(forged.allowed).toBe(false);
  expect(forged.mode).toBe("refused");
  const byName = preflightExperiment(request({ offlinePlan: "eval-worker" }));
  expect(byName.allowed).toBe(false);
  expect(byName.reasons.join(" ")).toContain("not one of the trusted plans");
});

test("an offline experiment still needs a scope", () => {
  const verdict = preflightExperiment(request({ scope: null, harness: { id: "null", entry: "in-process", cost: "free" }, model: null, budgetUsd: null, offlinePlan: "builtin-null" }));
  expect(verdict.allowed).toBe(false);
  expect(verdict.reasons.join(" ")).toContain("no scope");
});

test("a paid experiment is refused: no hard-limit executor is registered", () => {
  expect(hardLimitExecutors.size).toBe(0);
  const verdict = preflightExperiment(request());
  expect(verdict.allowed).toBe(false);
  expect(verdict.mode).toBe("refused");
  expect(verdict.reasons.join(" ")).toContain("no hard-limit executor");
  expect(verdict.facts.join(" ")).toContain("hard-limit executors registered: 0");
});

test("a named but unregistered hard-limit executor does not certify itself", () => {
  const verdict = preflightExperiment(request({ hardLimit: { executor: "provider-console", verifiedAt: "2026-12-15T00:00:00Z" } }));
  expect(verdict.allowed).toBe(false);
  expect(verdict.reasons.join(" ")).toContain('"provider-console" is not registered');
});

test("a person's authorisation is not a budget", () => {
  const verdict = preflightExperiment(request({ authorization: { by: "the person", at: "2026-12-15T00:00:00Z" } }));
  expect(verdict.allowed).toBe(false);
  expect(verdict.facts.join(" ")).toContain("says who may spend, not how much");
});

test("a harness's own promise to respect maxCost is not evidence", () => {
  const verdict = preflightExperiment(request({ claims: { respectsMaxCost: true } }));
  expect(verdict.allowed).toBe(false);
  expect(verdict.reasons.join(" ")).toContain("not a limit");
});

test("an environment switch or a command-line flag is not evidence", () => {
  const env = preflightExperiment(request({ claims: { envSwitch: "VICBOT_HARD_LIMIT=1" } }));
  expect(env.allowed).toBe(false);
  expect(env.reasons.join(" ")).toContain("environment switch");
  const flag = preflightExperiment(request({ claims: { cliFlag: "--max-cost=5" } }));
  expect(flag.allowed).toBe(false);
  expect(flag.reasons.join(" ")).toContain("command-line flag");
});

test("a daily cap and a per-run reservation are not a total budget", () => {
  // `budgetUsd` unset: the only money-shaped thing left is the host's daily cap, which the request
  // cannot even name as its budget.
  const verdict = preflightExperiment(request({ budgetUsd: null }));
  expect(verdict.allowed).toBe(false);
  expect(verdict.reasons.join(" ")).toContain("no total budget");
  expect(verdict.reasons.join(" ")).toContain("daily cap");
});

test("missing model, scope or budget each name their own reason", () => {
  const verdict = preflightExperiment(request({ model: null, scope: null, budgetUsd: null }));
  const text = verdict.reasons.join(" | ");
  expect(verdict.allowed).toBe(false);
  expect(text).toContain("no model");
  expect(text).toContain("no scope");
  expect(text).toContain("no total budget");
  expect(verdict.mode).toBe("refused");
});

test("a budget of zero or a negative amount is refused", () => {
  expect(preflightExperiment(request({ budgetUsd: 0 })).allowed).toBe(false);
  expect(preflightExperiment(request({ budgetUsd: -1 })).allowed).toBe(false);
});

test("an unknown harness is refused rather than assumed offline", () => {
  const verdict = preflightExperiment(request({ harness: null }));
  expect(verdict.allowed).toBe(false);
  expect(verdict.reasons.join(" ")).toContain("harness is unknown");
});

test("the verdict is a value: same request, same answer, no side effects", () => {
  const one = preflightExperiment(request());
  const two = preflightExperiment(request());
  expect(two).toEqual(one);
  const text = describeVerdict(one);
  expect(text.split("\n")[0]).toBe("refused: must not run");
  expect(text.split("\n").length).toBeGreaterThan(1);
});

test("the module imports nothing and starts nothing", () => {
  // The gate must be judgeable without the engine: no store, no spawn, no filesystem reads of its own.
  const source = readFileSync(join(repo, "evals/budget/preflight.ts"), "utf8");
  const imports = source.split("\n").filter((line) => /^\s*import\s/.test(line));
  expect(imports).toEqual([]);
  expect(source.includes("Bun.spawn")).toBe(false);
  expect(source.includes("node:fs")).toBe(false);
});
