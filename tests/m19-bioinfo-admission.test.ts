import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store } from "../src/store";
import { join, resolve } from "node:path";
import {
  OFFLINE_PLANS,
  bioinfoAdmission,
  bioinfoStartup,
  offlinePlan,
  planExecution,
  planMismatch,
  preflightExperiment,
  type ExperimentRequest,
} from "../evals/budget/preflight";

/**
 * Admission for `evals/bioinfo/run.ts`: judged before anything is created, and only the local fixture
 * can pass.
 *
 * The runner is also exercised as a process, but only in the two ways that cannot spend money: a paid
 * mode, which must refuse before `--out` exists, and the local fixture, which is a deterministic
 * in-repo simulation. No daemon is started for a paid mode; no model, network or credential is touched.
 */

const repo = resolve(import.meta.dir, "..");
const runner = join(repo, "evals/bioinfo/run.ts");
let base = "";

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "vicbot-m19-admission-"));
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function isolated(name: string): Record<string, string> {
  const home = join(base, name);
  mkdirSync(join(home, "tmp"), { recursive: true });
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: join(home, "tmp"),
    VICBOT_HOME: home,
    VICBOT_MEMORY_DIR: join(home, "memory"),
    VICBOT_TELEMETRY: "0",
    VICBOT_UPDATE_CHECK: "0",
  };
}

function run(args: string[], name: string) {
  const proc = Bun.spawnSync([process.execPath, runner, ...args], { cwd: repo, env: isolated(name), stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function request(over: Partial<ExperimentRequest> = {}): ExperimentRequest {
  return {
    name: "t",
    scope: { corpus: "c", split: "dev", cases: 1 },
    model: null,
    budgetUsd: null,
    hardLimit: null,
    authorization: null,
    harness: { id: "eval-worker", entry: "stdio", cost: "free" },
    offlinePlan: "bioinfo-fixture",
    ...over,
  };
}

// ------------------------------------------------------------------------------------------------
// The request the runner builds, as a value.
// ------------------------------------------------------------------------------------------------
test("the fixture mode is a trusted offline plan", () => {
  const verdict = preflightExperiment(bioinfoAdmission({ mode: "fixture", split: "dev", cases: 3 }));
  expect(verdict.allowed).toBe(true);
  expect(verdict.mode).toBe("offline");
  expect(verdict.facts.join(" ")).toContain("evals/bioinfo/fixture.ts");
});

test("every paid mode is refused, and none of them is called offline", () => {
  for (const mode of ["pi", "codex", "omp"]) {
    const verdict = preflightExperiment(bioinfoAdmission({ mode, split: "dev", cases: 3 }));
    expect(verdict.allowed).toBe(false);
    expect(verdict.mode).toBe("refused");
    const text = verdict.reasons.join(" | ");
    expect(text).toContain("no hard-limit executor");
    expect(text).toContain("no authorisation");
  }
});

test("an offline plan contradicted by an explicit api or subscription cost is refused", () => {
  for (const cost of ["api", "subscription", "unknown"] as const) {
    const harness = { id: "eval-worker", entry: "stdio" as const, cost: cost as "api" };
    const verdict = preflightExperiment(request({ harness }));
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons.join(" ")).toContain("contradicts a plan that cannot spend money");
  }
});

test("a missing harness and a null harness are refused the same way", () => {
  const missing = request();
  delete (missing as { harness?: unknown }).harness;
  const nulled = request({ harness: null });
  for (const candidate of [missing, nulled]) {
    const verdict = preflightExperiment(candidate);
    expect(verdict.allowed).toBe(false);
    expect(verdict.mode).toBe("refused");
    expect(verdict.reasons.join(" ")).toContain("harness is unknown");
  }
});

// ------------------------------------------------------------------------------------------------
// The plan's files.
// ------------------------------------------------------------------------------------------------
const execution = planExecution("bioinfo-fixture", { execPath: process.execPath, repoRoot: repo })!;

function manifest(id: string, cmd: string[] = [process.execPath, join(repo, "evals/bioinfo/fixture.ts"), id, "/tmp/trace.jsonl"]) {
  return { id, entry: { kind: "stdio", cmd } };
}

test("the exact plan matches, and every deviation is named", () => {
  const exact = execution.plan.harnesses.map((harness) => manifest(harness.id));
  expect(planMismatch(execution, exact)).toBeNull();
  expect(planMismatch(execution, [...exact, manifest("eval-extra")])).toContain("extra manifest");
  expect(planMismatch(execution, exact.slice(1))).toContain("is missing");
  expect(planMismatch(execution, [...exact.slice(1), manifest("eval-Worker")])).not.toBeNull();
  expect(planMismatch(execution, [...exact.slice(1), { id: "eval-worker", entry: { kind: "in-process", cmd: [] } }])).toContain("the plan fixes stdio");
  expect(planMismatch(execution, [...exact.slice(1), manifest("eval-worker", ["/usr/bin/other-bun", join(repo, "evals/bioinfo/fixture.ts")])])).toContain("not ");
  expect(planMismatch(execution, [...exact.slice(1), manifest("eval-worker", [process.execPath, "/tmp/other.ts"])])).toContain("not the plan fixture");
});

test("the fixture plan resolves to the repository file and the running interpreter", () => {
  expect(execution.fixture).toBe(join(repo, "evals/bioinfo/fixture.ts"));
  expect(execution.execPath).toBe(process.execPath);
  expect(existsSync(execution.fixture!)).toBe(true);
  expect(offlinePlan("bioinfo-fixture")).toBe(OFFLINE_PLANS[1]!);
});

// ------------------------------------------------------------------------------------------------
// The runner: admission before side effects.
// ------------------------------------------------------------------------------------------------
test("a refusal carries no effects at all", () => {
  for (const mode of ["pi", "codex", "omp"]) {
    const startup = bioinfoStartup({ mode, split: "dev", cases: 3, execPath: process.execPath, repoRoot: repo });
    expect(startup.verdict.allowed).toBe(false);
    expect(startup.execution).toBeNull();
    // A runner that performs its steps from this value cannot create a directory, write a manifest or
    // start a daemon on a refusal: there is nothing to perform.
    expect(startup.effects).toEqual([]);
  }
  const admitted = bioinfoStartup({ mode: "fixture", split: "holdout", cases: 1, execPath: process.execPath, repoRoot: repo });
  expect(admitted.verdict.mode).toBe("offline");
  expect(admitted.effects).toEqual(["create-output", "write-five-manifests", "start-daemon"]);
  expect(admitted.execution?.fixture).toBe(join(repo, "evals/bioinfo/fixture.ts"));
});

test("a simulated startup refuses in a real process and leaves nothing behind", () => {
  // A stand-in, not the paid entry: it loads the same gate, and would create a marker only if the gate
  // admitted a paid mode. The real `pi` mode is never executed.
  const stand = join(base, "stand-in.ts");
  const mark = join(base, "stand-in-marker");
  writeFileSync(
    stand,
    `import { bioinfoStartup } from ${JSON.stringify(join(repo, "evals/budget/preflight.ts"))};
     import { mkdirSync, writeFileSync } from "node:fs";
     const startup = bioinfoStartup({ mode: "pi", split: "dev", cases: 3, execPath: process.execPath, repoRoot: ${JSON.stringify(repo)} });
     if (!startup.verdict.allowed) { console.error("refused: " + startup.verdict.reasons.join("; ")); process.exit(2); }
     writeFileSync(${JSON.stringify(mark)}, "ran");
     process.exit(0);`,
  );
  const proc = Bun.spawnSync([process.execPath, stand], { cwd: repo, env: isolated("stand-home"), stdout: "pipe", stderr: "pipe" });
  expect(proc.exitCode).toBe(2);
  expect(proc.stderr.toString()).toContain("no hard-limit executor");
  expect(existsSync(mark)).toBe(false);
});

test("a reused output directory is refused before anything is written into it", () => {
  const out = join(base, "dirty-out");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "keep.txt"), "keep me\n");
  const result = run(["fixture", "--split=holdout", "--case=S1", `--out=${out}`], "dirty-home");
  expect(result.code).toBe(2);
  expect(result.err).toContain("already holds files");
  expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("keep me\n");
  expect(readdirSync(out)).toEqual(["keep.txt"]);
});

test("the fixture runs only the admitted plan, with exactly its five manifests", () => {
  const out = join(base, "fixture-out");
  const result = run(["fixture", "--split=holdout", "--case=S1", `--out=${out}`], "fixture-home");
  expect(result.code).toBe(0);
  expect(result.err).toBe("");
  const manifests = readdirSync(join(out, "manifests")).filter((name) => name.endsWith(".json")).sort();
  expect(manifests).toEqual(["eval-alternate.json", "eval-chair.json", "eval-critic.json", "eval-reviewer.json", "eval-worker.json"]);
  for (const name of manifests) {
    const manifest = JSON.parse(readFileSync(join(out, "manifests", name), "utf8")) as { entry: { cmd: string[] }; cost: string };
    expect(manifest.cost).toBe("free");
    expect(manifest.entry.cmd[0]).toBe(process.execPath);
    expect(manifest.entry.cmd[1]).toBe(join(repo, "evals/bioinfo/fixture.ts"));
  }
  // The daemon's home is inside this run's output, not the operator's.
  expect(existsSync(join(out, "home"))).toBe(true);
  expect(existsSync(join(out, "daemon-0.log"))).toBe(true);
});

test("a restart inside one run re-checks the plan and preserves the run's own state", () => {
  const out = join(base, "restart-out");
  const result = run(["fixture", "--split=dev", "--case=L2", `--out=${out}`], "restart-home");
  expect(result.code).toBe(0);
  // L2 reloads the engine and restarts the daemon: a second log means `start()` ran again, and the plan
  // check inside it passed a second time (a mismatch throws and the run fails).
  expect(existsSync(join(out, "daemon-1.log"))).toBe(true);
  expect(readdirSync(join(out, "manifests")).filter((name) => name.endsWith(".json"))).toHaveLength(5);

  // What the run itself measured: no settle timeout, no error, no hard failure — the restart path held.
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as {
    unhealthy: boolean;
    totals: { turns: number; errors: number; timeouts: number; cost: number; checks: number; checksPassed: number; elapsed: number };
    failures: unknown[];
  };
  expect(report.unhealthy).toBe(false);
  expect(report.failures).toEqual([]);
  expect(report.totals).toMatchObject({ turns: 15, errors: 0, timeouts: 0, cost: 0 });
  expect(report.totals.checksPassed).toBe(report.totals.checks);
  expect(report.totals.elapsed).toBeGreaterThan(0);

  // State, read from the run's own database: one root, no orphan, no failure, nothing left running.
  const store = new Store(join(out, "home", "vicbot-v1.db"));
  try {
    const one = (sql: string) => (store.db.query(sql).get() as { n: number }).n;
    expect(one("SELECT COUNT(*) AS n FROM tasks WHERE parent_id IS NULL")).toBe(1);
    expect(one("SELECT COUNT(DISTINCT root_id) AS n FROM tasks")).toBe(1);
    expect(one("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'")).toBe(0);
    expect(one("SELECT COUNT(*) AS n FROM runs WHERE json_extract(data,'$.outcome') = 'orphaned'")).toBe(0);
    expect(one("SELECT COUNT(*) AS n FROM runs WHERE json_extract(data,'$.outcome') LIKE '%fail%'")).toBe(0);
  } finally {
    store.close();
  }

  // The engine itself was asked to recover: the fixture records the recovery block and a plan reuse.
  const traceRows = readFileSync(join(out, "fixture-turns.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { recovery: boolean; reuseEvidence: boolean });
  expect(traceRows.some((row) => row.recovery)).toBe(true);
  expect(traceRows.some((row) => row.reuseEvidence)).toBe(true);
}, 120_000);
