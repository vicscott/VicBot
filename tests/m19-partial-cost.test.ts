import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOUNDS } from "../src/config";
import { admitRun, resetAdmissionState } from "../src/engine/spend";
import { review, wake } from "../src/engine/loop";
import { intake } from "../src/engine/tasks";
import { failOnEngineError, settleOrphans } from "../src/wake/worker";
import { loadHarnesses } from "../src/harness/registry";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Run, Task } from "../src/types";
import { dailyCapState } from "../src/usage";
import { authorise } from "./authorisation";
import { ensureMemory } from "../src/wake/memory";

/**
 * What a run that was cut off costs the day.
 *
 * Three facts are kept apart, and only these three: a run still in flight is `reserved`; a run that
 * ended without confirming its own cost is `held` at `max(reported, admitted ceiling)`; a run that
 * reported a complete cost is `recorded`. A stream that broke after reporting a partial amount is the
 * middle case — the report is a lower bound, not a bill — so the day holds it once instead of recording
 * it. The row keeps the true reported dollars, and the root budget keeps what it was charged; neither is
 * rewritten by the guard.
 *
 * Real turns: `wake()` with the real `pi` adapter and a local fake `pi` binary on PATH (no network, no
 * model). The fake prints a pi-shaped usage report, then a line the adapter cannot map, so the stream
 * ends without an exit.
 */

const ORIGINAL_PATH = process.env.PATH;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;
const ORIGINAL_PI_DRIVER = process.env.VICBOT_PI_DRIVER;
let root = "";

const fakePi = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("pi-fake 9.9"); process.exit(0); }
const mode = process.env.M19_PI_CASE ?? "clean";
const cost = Number(process.env.M19_PI_COST ?? "0.25");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "session", id: "s" + Date.now() });
const usage = { input: 100, output: 10, cacheWrite: 0, cacheRead: 0 };
if (mode === "noprice") out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "半截答案 <verdict>{\\"decision\\":\\"pass\\"}</verdict>" }], usage } });
else out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答案 <verdict>{\\"decision\\":\\"pass\\",\\"reason\\":\\"fake\\"}</verdict>" }], usage: { ...usage, cost: { total: cost } } } });
if (mode !== "clean") out({ type: "message_end", message: { role: "assistant", content: 42 } });
await Bun.sleep(120);
process.exit(0);
`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vicbot-m19-cost-"));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), fakePi);
  chmodSync(join(bin, "pi"), 0o755);
  process.env.PATH = `${bin}:${ORIGINAL_PATH ?? ""}`;
  process.env.VICBOT_HARNESSES = "pi";
  process.env.VICBOT_PI_DRIVER = "cli";
});

afterAll(() => {
  if (ORIGINAL_PATH === undefined) delete process.env.PATH;
  else process.env.PATH = ORIGINAL_PATH;
  if (ORIGINAL_HARNESSES === undefined) delete process.env.VICBOT_HARNESSES;
  else process.env.VICBOT_HARNESSES = ORIGINAL_HARNESSES;
  if (ORIGINAL_PI_DRIVER === undefined) delete process.env.VICBOT_PI_DRIVER;
  else process.env.VICBOT_PI_DRIVER = ORIGINAL_PI_DRIVER;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  process.env.VICBOT_DAILY_CAP = "1";
  delete process.env.M19_PI_CASE;
  delete process.env.M19_PI_COST;
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  resetAdmissionState();
  await loadHarnesses();
});

afterEach(async () => {
  delete process.env.VICBOT_DAILY_CAP;
  delete process.env.M19_PI_CASE;
  delete process.env.M19_PI_COST;
  resetAdmissionState();
  process.env.VICBOT_HARNESSES = ORIGINAL_HARNESSES ?? "null";
  await loadHarnesses();
  process.env.VICBOT_HARNESSES = "pi";
});

function taskFor(id: string, cwd: string): Task {
  const now = Date.now();
  return {
    id,
    rootId: id,
    title: id,
    goal: "写一段说明",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "done",
    statusReason: null,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd,
    harness: null,
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 15, minutes: 3, cost: 0.5 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now,
    updatedAt: now,
  } as Task;
}

async function turn(id: string, mode: string, cost?: string) {
  const cwd = join(root, `work-${id}`);
  mkdirSync(cwd, { recursive: true });
  db().putTask(taskFor(id, cwd));
  process.env.M19_PI_CASE = mode;
  if (cost !== undefined) process.env.M19_PI_COST = cost;
  intake("请写一段说明。", { taskId: id }, { device: "m19-cost", scope: "full" });
  const batch = db().claimInbox(id);
  db().claimJob(id, "m19-cost", 60_000, cwd);
  let failure: string | null = null;
  try {
    await wake(id, batch);
  } catch (err) {
    failure = (err as Error).message;
  }
  db().finishInbox((batch as { id: number }[]).map((event) => event.id));
  return { failure, task: db().task(id)!, runs: db().runs(id) };
}

function moneyCap(now = Date.now()) {
  const cap = dailyCapState(now);
  return { recorded: cap.recordedUsd, held: cap.heldUsd, reserved: cap.reservedUsd, remaining: cap.remainingUsd, unknown: cap.costUnknownRuns, running: cap.runningRuns };
}

// ------------------------------------------------------------------------------------------------
// The three buckets.
// ------------------------------------------------------------------------------------------------
test("a complete report is recorded, not held", async () => {
  const { runs } = await turn("t_clean", "clean", "0.1");
  expect(runs.map((run) => run.outcome)).toEqual(["pass"]);
  expect(moneyCap()).toMatchObject({ recorded: 0.1, held: 0, reserved: 0, unknown: 0 });
});

test("a broken stream after a partial report is held at the ceiling, not recorded at the fragment's amount", async () => {
  const { task, runs } = await turn("t_partial", "partial", "0.25");
  const run = runs[0]!;
  expect(run.outcome).toBe("stream-broken");
  // The row keeps the true reported dollars; the root keeps what it was charged.
  expect(run.usage.cost).toBeCloseTo(0.25, 6);
  expect(task.used.cost).toBeCloseTo(0.25, 6);
  expect(run.reservedCostUsd).toBeCloseTo(BOUNDS.quick.cost, 6);
  // The day cannot treat a cut-off report as final: it holds max(0.25, 0.50) once, and records none.
  expect(moneyCap()).toMatchObject({ recorded: 0, held: BOUNDS.quick.cost, reserved: 0, unknown: 1, running: 0 });
});

test("a report above the reserve plus a broken tail holds the reported amount", async () => {
  // A report larger than the admitted share trips the cost ceiling first, so `outcome` is `cost` — the
  // stop reason keeps its own meaning. The stream then also broke, which is a fact about the money: the
  // report is a lower bound whatever its size, so the day holds it instead of recording it.
  const { task, runs } = await turn("t_over", "partial", "0.75");
  const run = runs[0]!;
  // The break is proven by the event the executor writes when it catches one, not by `final` being null.
  const broke = db().events(task.id).some((stored) => String((stored.event as { text?: string }).text ?? "").startsWith("harness stream failed"));
  expect(broke).toBe(true);
  expect(run.outcome).toBe("cost");
  expect(run.costUnconfirmed).toBe(true);
  expect(run.usage.cost).toBeCloseTo(0.75, 6);
  expect(run.reservedCostUsd).toBeCloseTo(0.5, 6);
  expect(task.used.cost).toBeCloseTo(0.75, 6);
  expect(moneyCap()).toMatchObject({ recorded: 0, held: 0.75, reserved: 0, unknown: 1, remaining: 0.25 });
});

test("a broken row that already reported above its reserve holds the reported amount", () => {
  // The guard's rule, on a row written before this round: max(reported 0.75, ceiling 0.50) = 0.75.
  const store = db();
  const task = taskFor("t_old_over", join(root, "work-old-over"));
  store.putTask(task);
  store.putRun({
    id: "r_old_over",
    taskId: task.id,
    harness: "pi",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "read",
    status: "ended",
    outcome: "stream-broken",
    initiator: "engine",
    toolCalls: 2,
    usage: { input: 100, output: 10, cacheRead: 0, cost: 0.75 },
    usageReported: true,
    usageEvents: 1,
    usageIssues: [],
    usageCostReported: true,
    reservedCostUsd: 0.5,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "x",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: Date.now() - 60_000,
    endedAt: Date.now(),
    billedAt: Date.now(),
  } as Run);
  expect(moneyCap()).toMatchObject({ recorded: 0, held: 0.75, reserved: 0, unknown: 1 });
});

test("a broken stream with no dollar report is held at the ceiling and records nothing", async () => {
  const { runs } = await turn("t_noprice", "noprice");
  expect(runs[0]!.outcome).toBe("stream-broken");
  expect(runs[0]!.usageCostReported).toBe(false);
  expect(moneyCap()).toMatchObject({ recorded: 0, held: BOUNDS.quick.cost, reserved: 0, unknown: 1 });
});

test("a run still in flight is reserved, and a clean end turns it into recorded", async () => {
  // Reserved: one admission with an open run row and no end.
  const store = db();
  const task = taskFor("t_live", join(root, "work-live"));
  store.putTask(task);
  const admission = admitRun(task, "quick", { owner: task.id });
  expect(admission.reserve?.cost).toBeCloseTo(BOUNDS.quick.cost, 6);
  store.putRun({
    id: "r_live",
    taskId: task.id,
    harness: "pi",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "read",
    status: "running",
    outcome: null,
    initiator: "engine",
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    usageReported: false,
    usageEvents: 0,
    usageIssues: [],
    usageCostReported: false,
    reservedCostUsd: BOUNDS.quick.cost,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "x",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: Date.now(),
    endedAt: null,
  } as Run);
  expect(moneyCap()).toMatchObject({ recorded: 0, held: 0, reserved: BOUNDS.quick.cost, running: 1 });
  admission.release();
});

test("an old row that already says stream-broken is held too", () => {
  const store = db();
  const task = taskFor("t_old", join(root, "work-old"));
  store.putTask(task);
  store.putRun({
    id: "r_old",
    taskId: task.id,
    harness: "pi",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "read",
    status: "ended",
    outcome: "stream-broken",
    initiator: "engine",
    toolCalls: 4,
    usage: { input: 100, output: 10, cacheRead: 0, cost: 0.25 },
    usageReported: true,
    usageEvents: 1,
    usageIssues: [],
    usageCostReported: true,
    reservedCostUsd: 0.5,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "x",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: Date.now() - 60_000,
    endedAt: Date.now(),
    billedAt: Date.now(),
  } as Run);
  expect(moneyCap()).toMatchObject({ recorded: 0, held: 0.5, reserved: 0, unknown: 1 });
});

// ------------------------------------------------------------------------------------------------
// What the held amount does to the next admission and to the next day.
// ------------------------------------------------------------------------------------------------
test("a held interrupted run leaves the rest of the day and nothing beyond it", async () => {
  const { runs } = await turn("t_admit", "partial", "0.25");
  expect(runs[0]!.outcome).toBe("stream-broken");
  expect(moneyCap()).toMatchObject({ held: 0.5, remaining: 0.5 });

  // A second task can use what is left of the day, but not more.
  const second = taskFor("t_second", join(root, "work-second"));
  db().putTask(second);
  const allowed = admitRun(second, "quick", { owner: second.id });
  expect(allowed.reserve?.cost).toBeCloseTo(0.5, 6);
  const third = taskFor("t_third", join(root, "work-third"));
  db().putTask(third);
  const denied = admitRun(third, "quick", { owner: third.id });
  expect(denied.reserve).toBeNull();
  expect(denied.reason).toBe("daily-cap");
  allowed.release();

  // The next local day holds none of it.
  const tomorrow = Date.now() + 24 * 60 * 60 * 1000;
  const cap = dailyCapState(tomorrow);
  expect(cap.heldUsd).toBe(0);
  expect(cap.reservedUsd).toBe(0);
  expect(cap.remainingUsd).toBeCloseTo(1, 6);
});

test("a restart neither re-charges the root nor re-holds the run", async () => {
  const dir = mkdtempSync(join(root, "db-"));
  const first = new Store(join(dir, "vicbot.db"));
  useStore(first);
  seedTemplates();
  resetAdmissionState();
  const cwd = join(root, "work-restart");
  mkdirSync(cwd, { recursive: true });
  first.putTask(taskFor("t_restart", cwd));
  process.env.M19_PI_CASE = "partial";
  process.env.M19_PI_COST = "0.25";
  intake("请写一段说明。", { taskId: "t_restart" }, { device: "m19-cost", scope: "full" });
  const batch = first.claimInbox("t_restart");
  first.claimJob("t_restart", "m19-cost", 60_000, cwd);
  await wake("t_restart", batch);
  first.finishInbox((batch as { id: number }[]).map((event) => event.id));
  const used = first.task("t_restart")!.used;
  first.close();

  resetAdmissionState();
  const reopened = new Store(join(dir, "vicbot.db"));
  useStore(reopened);
  expect(reopened.task("t_restart")!.used).toEqual(used);
  expect(settleOrphans()).toBe(0);
  expect(reopened.task("t_restart")!.used).toEqual(used);
  const cap = dailyCapState();
  expect(cap.heldUsd).toBeCloseTo(0.5, 6);
  expect(cap.recordedUsd).toBe(0);
  expect(cap.reservedUsd).toBe(0);
});

test("an engine failure after the break does not charge or hold the same run twice", async () => {
  const { task, runs } = await turn("t_once", "partial", "0.25");
  expect(runs[0]!.outcome).toBe("stream-broken");
  const used = db().task(task.id)!.used;
  const before = moneyCap();
  failOnEngineError(task.id, new Error("after the stream broke"));
  expect(settleOrphans()).toBe(0);
  expect(db().task(task.id)!.used).toEqual(used);
  expect(moneyCap()).toMatchObject({ recorded: before.recorded, held: before.held, reserved: before.reserved });
});

// ------------------------------------------------------------------------------------------------
// Verify: the row is written before `endVerify`, so the marker has to be in that write.
// ------------------------------------------------------------------------------------------------
test("a broken verify is marked at the row write and held, not recorded", async () => {
  const task = { ...taskFor("t_verify", join(root, "work-verify")), status: "verifying" } as Task;
  db().putTask(task);
  const attempt = authorise(task);
  process.env.M19_PI_CASE = "partial";
  process.env.M19_PI_COST = "0.25";
  const outcome = await review(db().task(task.id)!, { id: "review", kind: "judge", rubric: "check it" }, "the answer", attempt);
  expect(outcome.ok).toBe(false);
  expect(outcome.blocked).toBe(true);
  const run = db().runs(task.id).find((row) => row.purpose === "verify")!;
  expect(run.status).toBe("ended");
  // The outcome is on the row even though `endVerify` runs after the write; a failure in between can
  // therefore not turn an unconfirmed review into a recorded cost.
  expect(run.outcome).toBe("stream-broken");
  expect(run.final).toBeNull();
  expect(run.usage.cost).toBeCloseTo(0.25, 6);
  const cap = dailyCapState();
  expect(cap.recordedUsd).toBe(0);
  expect(cap.heldUsd).toBeCloseTo(run.reservedCostUsd ?? 0, 6);
  expect(cap.heldUsd).toBeGreaterThan(0.25);
  expect(existsSync(join(root, "work-verify"))).toBe(true);
});
