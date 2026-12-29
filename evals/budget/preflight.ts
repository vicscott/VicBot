/**
 * Admission for a research evaluation that might spend money.
 *
 * This module only *judges*. It sends no request, spawns nothing, reads no credential and writes no
 * file; every answer is a value derived from the request and from the frozen tables below. A gate that
 * runs the thing it is gating cannot refuse it in time.
 *
 * The default is refusal. A paid experiment needs a **verifiable hard limit** — an executor this
 * repository can point at and trust, registered here by hand — and that table is empty, so every paid
 * request is refused whatever it claims:
 *
 *   - a host daily cap (`VICBOT_DAILY_CAP`) is a day's budget for the whole machine, not a total for one
 *     experiment, and it admits again after midnight;
 *   - an engine reservation (`admitRun`) bounds what the engine *admits* for one run; the executor stops
 *     a run after a usage event crosses `maxCost`. Neither bounds what the harness spends before that
 *     event arrives, and neither is a budget for an experiment of many runs;
 *   - a person's authorisation says who may spend, not how much can be lost — a paid request also has to
 *     carry one, but it is never sufficient;
 *   - a harness's own statement that it respects `maxCost`, an environment switch, a command-line flag,
 *     or a manifest field naming itself a test/free/first-party harness are claims made by the thing
 *     being gated. None of them can certify itself.
 *
 * Offline work is admitted from a **frozen plan table**, not from a description supplied with the
 * request: the request may only name one of `OFFLINE_PLAN_IDS`. A plan fixes the harness ids, the entry
 * kind and — for the local fixture — the repository file the runner must execute. A runner consumes the
 * plan it was admitted under; naming a known id is not permission to run something else.
 */

// ---------------------------------------------------------------------------------------------------
// Frozen tables. Nothing here is exported by reference to a mutable object.
// ---------------------------------------------------------------------------------------------------

export interface OfflineHarness {
  readonly id: string;
  readonly entry: "in-process" | "stdio";
  /** For a local fixture: the repository file the plan's harness must execute. Empty for the null adapter. */
  readonly command: readonly string[];
}

export interface OfflinePlan {
  readonly id: OfflinePlanId;
  readonly harnesses: readonly OfflineHarness[];
  /** Repository-relative fixture every stdio harness of this plan must execute; null when there is none. */
  readonly fixture: string | null;
  readonly network: false;
}

export const OFFLINE_PLAN_IDS = ["builtin-null", "bioinfo-fixture"] as const;
export type OfflinePlanId = (typeof OFFLINE_PLAN_IDS)[number];

const BIOINFO_FIXTURE = "evals/bioinfo/fixture.ts";

export const OFFLINE_PLANS: readonly OfflinePlan[] = Object.freeze([
  Object.freeze({
    id: "builtin-null" as const,
    harnesses: Object.freeze([Object.freeze({ id: "null", entry: "in-process" as const, command: Object.freeze([] as string[]) })]),
    fixture: null,
    network: false as const,
  }),
  Object.freeze({
    id: "bioinfo-fixture" as const,
    // The ids `evals/bioinfo/run.ts` writes into its manifests directory, in rank order.
    harnesses: Object.freeze(
      ["eval-worker", "eval-chair", "eval-critic", "eval-reviewer", "eval-alternate"].map((id) =>
        Object.freeze({ id, entry: "stdio" as const, command: Object.freeze([BIOINFO_FIXTURE]) }),
      ),
    ),
    fixture: BIOINFO_FIXTURE,
    network: false as const,
  }),
]);

/** The frozen plans, by id. Unknown ids answer `null`; nothing is inferred from a name. */
export function offlinePlan(id: unknown): OfflinePlan | null {
  if (typeof id !== "string") return null;
  return OFFLINE_PLANS.find((plan) => plan.id === id) ?? null;
}

// ---------------------------------------------------------------------------------------------------
// Hard-limit executors
// ---------------------------------------------------------------------------------------------------

export interface HardLimitExecutor {
  readonly verifiedAt: string;
  readonly note: string;
}

/**
 * Read-only view of the executors that can refuse an experiment before a request is sent.
 *
 * The table is empty on purpose and the mutable store is module-private: adding an entry is the claim
 * that this repository can point at a mechanism that refuses the *next* request once the total is
 * reached — not a provider setting someone typed into a console, not a switch in the environment, not a
 * promise in a manifest. Until one exists, no paid experiment passes.
 */
export interface HardLimitRegistry {
  readonly size: number;
  has(id: string): boolean;
  get(id: string): HardLimitExecutor | null;
  ids(): string[];
}

const HARD_LIMIT_STORE = new Map<string, HardLimitExecutor>();

export const hardLimitExecutors: HardLimitRegistry = Object.freeze({
  get size(): number {
    return HARD_LIMIT_STORE.size;
  },
  has: (id: string): boolean => HARD_LIMIT_STORE.has(id),
  get: (id: string): HardLimitExecutor | null => HARD_LIMIT_STORE.get(id) ?? null,
  ids: (): string[] => [...HARD_LIMIT_STORE.keys()],
});

// ---------------------------------------------------------------------------------------------------
// Requests and verdicts
// ---------------------------------------------------------------------------------------------------

export interface ExperimentRequest {
  name: string;
  /** What is being measured. Corpus and split must be non-empty; cases a positive whole number. */
  scope: { corpus: string; split: string; cases: number } | null;
  /** The model a paid run would call. Must be absent for an offline plan. */
  model: { harnessId: string; provider: string; model: string } | null;
  /** The most this experiment may spend in total. */
  budgetUsd: number | null;
  /** The one executable that could enforce that total before a request is sent. */
  hardLimit: { executor: string; verifiedAt: string | null } | null;
  authorization: { by: string; at: string } | null;
  /** One id from `OFFLINE_PLAN_IDS`. Nothing else makes a request offline. */
  offlinePlan?: string | null;
  /**
   * What the caller believes about the harness. Used only to detect a contradiction with the plan or the
   * model — never to admit anything. A request cannot make itself offline by describing a test manifest.
   */
  harness?: { id: string; entry: "in-process" | "stdio"; cost: "free" | "subscription" | "api" } | null;
  /** Claims the gate must not accept as evidence. Present so they can be named in the refusal. */
  claims?: {
    respectsMaxCost?: boolean;
    envSwitch?: string | null;
    cliFlag?: string | null;
  };
}

export interface BudgetVerdict {
  allowed: boolean;
  /** `offline` and `paid` are both "allowed"; `refused` never is. */
  mode: "offline" | "paid" | "refused";
  /** Why it was refused, or why it was admitted. Never empty. */
  reasons: string[];
  /** What this module verified from its own tables, as opposed to what the request asserted. */
  facts: string[];
}

const money = (value: number | null): string => (value === null ? "unset" : `$${value}`);

/** A corpus/split/case count that identifies work. NaN, Infinity, zero, negatives and fractions fail. */
function scopeProblem(scope: ExperimentRequest["scope"]): string | null {
  if (!scope) return "no scope: the experiment names no corpus, split or cases";
  if (typeof scope.corpus !== "string" || !scope.corpus.trim()) return "no scope: the corpus name is empty";
  if (typeof scope.split !== "string" || !scope.split.trim()) return "no scope: the split name is empty";
  const cases = scope.cases;
  if (typeof cases !== "number" || !Number.isFinite(cases)) return `no scope: the case count is not a finite number (${String(cases)})`;
  if (!Number.isInteger(cases)) return `no scope: the case count is not a whole number (${String(cases)})`;
  if (cases <= 0) return `no scope: the case count is not positive (${String(cases)})`;
  return null;
}

function modelProblem(model: ExperimentRequest["model"]): string | null {
  if (!model) return "no model: a paid experiment must name the harness, provider and model it would call";
  for (const [field, value] of [["harness", model.harnessId], ["provider", model.provider], ["model", model.model]] as const) {
    if (typeof value !== "string" || !value.trim()) return `no model: the ${field} name is empty`;
  }
  return null;
}

function authorizationProblem(authorization: ExperimentRequest["authorization"]): string | null {
  if (!authorization) return "no authorisation: a paid experiment needs an explicit one (who, and when)";
  if (typeof authorization.by !== "string" || !authorization.by.trim()) return "no authorisation: the authorising party is empty";
  if (typeof authorization.at !== "string" || Number.isNaN(Date.parse(authorization.at))) return "no authorisation: the time is not a date";
  return null;
}

function budgetProblem(budget: number | null): string | null {
  if (budget === null) return "no total budget: a per-run reservation or a daily cap is not a budget for one experiment";
  if (typeof budget !== "number" || !Number.isFinite(budget)) return `total budget ${String(budget)} is not a finite amount`;
  if (budget <= 0) return `total budget ${money(budget)} is not a positive amount`;
  return null;
}

/**
 * Judges one request. Pure: same input, same verdict, no side effects.
 */
export function preflightExperiment(request: ExperimentRequest): BudgetVerdict {
  const reasons: string[] = [];
  const facts: string[] = [];
  const claims = request.claims ?? {};
  facts.push(`hard-limit executors registered: ${hardLimitExecutors.size}`);

  if (request.harness === null || request.harness === undefined) {
    // Without a harness there is nothing to tell a simulation from a model, and a request must not be
    // judged on a name it did not give.
    return {
      allowed: false,
      mode: "refused",
      reasons: ["the harness is unknown: a request must name the adapter that would run, so the gate can tell a simulation from a model"],
      facts,
    };
  }

  const scope = scopeProblem(request.scope);
  if (scope) reasons.push(scope);

  // ---- Offline: only a frozen plan id, and only when nothing in the request contradicts the plan.
  if (request.offlinePlan !== undefined && request.offlinePlan !== null && request.offlinePlan !== "") {
    const plan = offlinePlan(request.offlinePlan);
    if (!plan) {
      reasons.push(`offline plan "${String(request.offlinePlan)}" is not one of the trusted plans (${OFFLINE_PLAN_IDS.join(", ")})`);
    } else {
      facts.push(`plan ${plan.id}: harnesses ${plan.harnesses.map((h) => `${h.id}/${h.entry}`).join(", ")}; fixture ${plan.fixture ?? "none"}; network false`);
      if (request.model) reasons.push("a plan that names a model is not offline: the request names both an offline plan and a paid model");
      if (request.harness) {
        const known = plan.harnesses.some((h) => h.id === request.harness!.id && h.entry === request.harness!.entry);
        if (!known) reasons.push(`the request's harness "${request.harness.id}" is not the harness this plan fixes (${plan.harnesses.map((h) => h.id).join(", ")})`);
        const cost = request.harness.cost;
        if (cost !== "free") {
          reasons.push(`the harness is described as "${String(cost)}", which contradicts a plan that cannot spend money`);
        }
      }
      if (request.hardLimit) facts.push("a hard limit is not needed: this plan cannot spend money");
      if (request.budgetUsd !== null && Number.isFinite(request.budgetUsd) && request.budgetUsd > 0) facts.push(`budget ${money(request.budgetUsd)} is not used by this plan`);
      if (claims.envSwitch || claims.cliFlag || claims.respectsMaxCost) facts.push("claims about cost are ignored: this plan does not call a model");
      return {
        allowed: reasons.length === 0,
        mode: reasons.length === 0 ? "offline" : "refused",
        reasons: reasons.length ? reasons : [`offline: plan ${plan.id} is a local simulation, not a paid model`],
        facts,
      };
    }
    return { allowed: false, mode: "refused", reasons, facts };
  }

  // ---- Paid: every condition is necessary, and none is sufficient without a registered executor.
  const model = modelProblem(request.model);
  if (model) reasons.push(model);
  const budget = budgetProblem(request.budgetUsd);
  if (budget) reasons.push(budget);
  const authorization = authorizationProblem(request.authorization);
  if (authorization) reasons.push(authorization);

  if (request.harness) {
    if (request.harness.id === "null" || (request.harness.entry === "in-process" && request.harness.id === "null")) {
      reasons.push("a null harness cannot be a paid experiment: it is the offline degradation adapter");
    }
    if (request.model && request.harness.id !== request.model.harnessId) {
      reasons.push(`the harness "${request.harness.id}" and the model's harness "${request.model.harnessId}" disagree`);
    }
    if (request.harness.cost === "free") reasons.push(`the harness "${request.harness.id}" is described as free, which contradicts a paid experiment`);
  }

  if (!request.hardLimit) {
    reasons.push("no hard-limit executor: nothing would refuse the next request once the total is reached");
  } else {
    const registered = hardLimitExecutors.get(request.hardLimit.executor);
    if (!registered) {
      reasons.push(`hard-limit executor "${request.hardLimit.executor}" is not registered here: an unknown mechanism cannot certify itself`);
    } else if (!request.hardLimit.verifiedAt) {
      reasons.push(`hard-limit executor "${request.hardLimit.executor}" has never been verified`);
    }
  }

  if (claims.respectsMaxCost) reasons.push("a harness's own statement that it respects maxCost is a claim, not a limit");
  if (claims.envSwitch) reasons.push(`environment switch "${claims.envSwitch}" cannot certify itself`);
  if (claims.cliFlag) reasons.push(`command-line flag "${claims.cliFlag}" cannot certify itself`);

  if (request.authorization?.by) {
    facts.push(`authorisation by ${request.authorization.by} at ${request.authorization.at}: says who may spend, not how much`);
  }

  const admitted = reasons.length === 0 && hardLimitExecutors.size > 0;
  if (admitted) facts.push("a registered hard-limit executor would refuse the next request at the total");
  return {
    allowed: admitted,
    mode: admitted ? "paid" : "refused",
    reasons: admitted ? ["paid experiment admitted against a registered hard limit"] : reasons,
    facts,
  };
}

/**
 * The request `evals/bioinfo/run.ts` builds for itself, as a pure value.
 *
 * The mode is the one the argument parser accepted; the case count is what the selection actually holds.
 * Only `fixture` is bound to a trusted plan; every other mode is a paid request with no authorisation
 * and no registered hard limit, which the gate refuses.
 */
export function bioinfoAdmission(input: { mode: string; split: string; cases: number }): ExperimentRequest {
  const fixture = input.mode === "fixture";
  const cost = fixture ? "free" : "subscription";
  return {
    name: `bioinfo-${input.mode}-${input.split}`,
    scope: { corpus: "evals/bioinfo", split: input.split, cases: input.cases },
    model: fixture ? null : { harnessId: input.mode, provider: "local-cli", model: input.mode },
    budgetUsd: null,
    hardLimit: null,
    authorization: null,
    offlinePlan: fixture ? "bioinfo-fixture" : null,
    harness: fixture ? { id: "eval-worker", entry: "stdio", cost } : { id: input.mode, entry: "in-process", cost },
  };
}

/**
 * What `evals/bioinfo/run.ts` may do once its admission is decided.
 *
 * `effects` is empty when the request is refused, so a runner that performs its steps *from this value*
 * cannot create a directory, write a manifest or start a daemon on a refusal. The admitted list is the
 * locked plan, not a description the runner may reinterpret.
 */
export interface BioinfoStartup {
  readonly request: ExperimentRequest;
  readonly verdict: BudgetVerdict;
  readonly effects: readonly string[];
  readonly execution: PlanExecution | null;
}

export function bioinfoStartup(input: { mode: string; split: string; cases: number; execPath: string; repoRoot: string }): BioinfoStartup {
  const request = bioinfoAdmission(input);
  const verdict = preflightExperiment(request);
  const execution = verdict.mode === "offline" ? planExecution("bioinfo-fixture", { execPath: input.execPath, repoRoot: input.repoRoot }) : null;
  if (!verdict.allowed || (verdict.mode === "offline" && !execution)) return { request, verdict, effects: [], execution: null };
  return {
    request,
    verdict,
    execution,
    effects: Object.freeze(["create-output", "write-five-manifests", "start-daemon"]),
  };
}

export interface PlanExecution {
  readonly plan: OfflinePlan;
  readonly execPath: string;
  /** Absolute file every stdio harness of the plan must execute. */
  readonly fixture: string | null;
}

/** Where a plan's harnesses must point, in absolute terms. Pure: no filesystem access. */
export function planExecution(planId: unknown, input: { execPath: string; repoRoot: string }): PlanExecution | null {
  const plan = offlinePlan(planId);
  if (!plan) return null;
  if (typeof input.execPath !== "string" || !input.execPath) return null;
  if (typeof input.repoRoot !== "string" || !input.repoRoot) return null;
  const fixture = plan.fixture ? `${input.repoRoot.replace(/\/+$/, "")}/${plan.fixture}` : null;
  return { plan, execPath: input.execPath, fixture };
}

export interface ManifestFact {
  id: string;
  entry: { kind: string; cmd: readonly string[] };
}

/**
 * What a manifests directory must contain for a plan, compared as facts.
 *
 * Exactly the plan's ids — one missing or one extra is a different execution plan, whatever the extra
 * file calls itself. Every entry must be the plan's entry kind; every stdio entry must start with the
 * plan's interpreter and then the plan's fixture file.
 */
export function planMismatch(execution: PlanExecution, found: readonly ManifestFact[]): string | null {
  const wanted = new Map(execution.plan.harnesses.map((h) => [h.id, h]));
  const seen = new Set<string>();
  for (const manifest of found) {
    const harness = wanted.get(manifest.id);
    if (!harness) return `an extra manifest "${manifest.id}" is not part of plan ${execution.plan.id}`;
    if (seen.has(manifest.id)) return `manifest "${manifest.id}" appears twice`;
    seen.add(manifest.id);
    if (manifest.entry.kind !== harness.entry) return `manifest "${manifest.id}" is ${manifest.entry.kind}, the plan fixes ${harness.entry}`;
    if (harness.entry === "stdio") {
      if (manifest.entry.cmd[0] !== execution.execPath) return `manifest "${manifest.id}" runs ${String(manifest.entry.cmd[0])}, not ${execution.execPath}`;
      if (!execution.fixture || manifest.entry.cmd[1] !== execution.fixture) return `manifest "${manifest.id}" runs ${String(manifest.entry.cmd[1])}, not the plan fixture ${String(execution.fixture)}`;
    }
  }
  for (const id of wanted.keys()) if (!seen.has(id)) return `manifest "${id}" is missing from the plan ${execution.plan.id}`;
  return null;
}

/** The one-line answer a runner could print before doing anything. */
export function describeVerdict(verdict: BudgetVerdict): string {
  const head = `${verdict.mode}: ${verdict.allowed ? "may run" : "must not run"}`;
  return [head, ...verdict.reasons.map((line) => `- ${line}`)].join("\n");
}
