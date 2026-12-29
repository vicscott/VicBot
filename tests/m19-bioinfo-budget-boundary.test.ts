import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { admitRequestThroughGate } from "../evals/budget/gate";
import { openExperimentLedger } from "../evals/budget/ledger";
import { hardLimitExecutors, preflightExperiment } from "../evals/budget/preflight";

/**
 * The experiment ledger on the real offline runner.
 *
 * `evals/bioinfo/run.ts` is the only path in this repository that actually executes an experiment, so
 * the total has to be enforced *there*, not in a demonstration beside it. These cases drive the runner
 * as a process and read its own `report.json`:
 *
 * - a refused experiment creates no directory at all (admission is before every side effect);
 * - one case runs exactly once, and a resumed run reads the recorded result instead;
 * - a request left in flight by a dead process is refused, never re-executed, and writes no case output;
 * - a resumed experiment keeps the total it was created with, whatever the second call asks for;
 * - the paid entrance stays closed for the whole run.
 *
 * Each invocation is a fresh daemon in a temporary directory with its own home. No network, no paid
 * model, no personal data directory.
 */

const repo = resolve(import.meta.dir, "..");
const RUNNER = join(repo, "evals", "bioinfo", "run.ts");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "m19-bioinfo-budget-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Outcome {
  code: number;
  report: any;
  stderr: string;
}

function runner(out: string, extra: string[]): Outcome {
  const home = join(dir, "home");
  const proc = Bun.spawnSync({
    cmd: [process.execPath, RUNNER, "fixture", "--split=dev", "--case=S5", `--out=${out}`, ...extra],
    cwd: repo,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      VICBOT_HOME: home,
      VICBOT_MEMORY_DIR: join(home, "memory"),
      VICBOT_TELEMETRY: "0",
      VICBOT_UPDATE_CHECK: "0",
      LANG: "en_US.UTF-8",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const reportPath = join(out, "report.json");
  return {
    code: proc.exitCode ?? -1,
    report: existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, "utf8")) : null,
    stderr: proc.stderr.toString(),
  };
}

function seedInFlightHold(out: string, requestId: string): void {
  // The same gate the runner calls, on the same ledger file: this is a request that was admitted and
  // then died before it could settle, which is what a SIGKILL between the two steps leaves behind.
  const ledger = openExperimentLedger(join(out, "experiment.sqlite"), { totalUsd: 1 });
  const verdict = preflightExperiment({
    name: "offline",
    scope: { corpus: "evals/bioinfo", split: "dev", cases: 1 },
    model: null,
    budgetUsd: null,
    hardLimit: null,
    authorization: null,
    offlinePlan: "bioinfo-fixture",
    harness: { id: "eval-worker", entry: "stdio", cost: "free" },
  });
  const gate = admitRequestThroughGate({ ledger, verdict, requestId, maxUsd: 0 });
  expect(gate.allowed).toBe(true);
  ledger.dispose();
}

test("a refused experiment creates no output directory", () => {
  const out = join(dir, "refused");
  const proc = Bun.spawnSync({
    cmd: [process.execPath, RUNNER, "pi", `--out=${out}`],
    cwd: repo,
    env: { PATH: process.env.PATH ?? "", HOME: join(dir, "home"), VICBOT_HOME: join(dir, "home") },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode).toBe(2);
  expect(proc.stderr.toString()).toContain("no hard-limit executor");
  expect(existsSync(out)).toBe(false);
});

test("one case runs exactly once, and a resumed run reads its result instead", () => {
  const out = join(dir, "experiment");
  const first = runner(out, []);
  expect(first.report.budget.executed).toEqual(["S5"]);
  expect(first.report.budget.reused).toEqual([]);
  expect(first.report.budget.state.requests).toBe(1);
  // The paid entrance was closed when the case ran, not only at start-up.
  expect(first.report.paidRefused).toBe(true);
  expect(hardLimitExecutors.size).toBe(0);

  const second = runner(out, ["--resume"]);
  expect(second.report.budget.executed).toEqual([]);
  expect(second.report.budget.reused).toEqual(["S5"]);
  expect(second.report.budget.state.requests).toBe(1);
  expect(second.report.budget.state.chargedUsd).toBe(0);
  // The reused result is the first run's, row for row: a replay reads, it does not re-derive.
  expect(second.report.assertions).toEqual(first.report.assertions);
  expect(second.report.totals.turns).toBe(first.report.totals.turns);

  // A copied result from a different case must never count as a successful replay.
  const path = join(out, "fixture-S5", "result.json");
  const recorded = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...recorded, id: "S1" }));
  const mismatched = runner(out, ["--resume"]);
  expect(mismatched.code).not.toBe(0);
  expect(mismatched.report.budget.refused).toEqual(["S5"]);
  expect(mismatched.report.budget.executed).toEqual([]);
});

test("a request left in flight by a dead process is refused, never re-executed", () => {
  const out = join(dir, "interrupted");
  seedInFlightHold(out, "fixture:S5");
  const resumed = runner(out, ["--resume"]);
  expect(resumed.report.budget.executed).toEqual([]);
  expect(resumed.report.budget.reused).toEqual([]);
  expect(resumed.report.budget.refused).toEqual(["S5"]);
  expect(resumed.report.budget.log[0].detail).toContain("already in flight");
  // Nothing executed, so no case output exists: the refusal came before the first side effect.
  expect(existsSync(join(out, "fixture-S5"))).toBe(false);
  // And the hold is still on file, so a later run cannot quietly re-run it either.
  expect(resumed.report.budget.state.requests).toBe(1);
  expect(resumed.report.budget.reconciliation.lines.map((line: { kind: string }) => line.kind)).toEqual(["hold"]);
});

test("a resumed experiment keeps the total it was created with", () => {
  const out = join(dir, "total");
  const first = runner(out, ["--budget=5"]);
  expect(first.report.budget.totalUsd).toBe(5);
  const second = runner(out, ["--resume", "--budget=50"]);
  expect(second.report.budget.totalUsd).toBe(5);
  expect(second.report.budget.executed).toEqual([]);
});

test("a second run without --resume refuses to add to an existing experiment", () => {
  const out = join(dir, "no-resume");
  const first = runner(out, []);
  expect(first.report.budget.executed).toEqual(["S5"]);
  const repeat = runner(out, []);
  expect(repeat.code).toBe(2);
  expect(repeat.stderr).toContain("already holds files");
  // The report on disk is still the first run's: the refused invocation wrote nothing.
  expect(repeat.report.generatedAt).toBe(first.report.generatedAt);
});
