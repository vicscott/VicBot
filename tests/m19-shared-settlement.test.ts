import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOUNDS } from "../src/config";
import { settleExecution, endedFields } from "../src/engine/settlement";
import { wake } from "../src/engine/loop";
import { resetAdmissionState } from "../src/engine/spend";
import { intake } from "../src/engine/tasks";
import { settleOrphans } from "../src/wake/worker";
import { loadHarnesses } from "../src/harness/registry";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Executed } from "../src/engine/execute";
import type { Run, Task } from "../src/types";
import { dailyCapState } from "../src/usage";
import { ensureMemory } from "../src/wake/memory";

/**
 * One settlement for both kinds of run.
 *
 * The shared function owns exactly four things: the row fields derived from the executor's observation
 * (usage, completeness, dropped final), the one transaction that charges the root and marks the row
 * billed, the release of the admission, and the task's token counters. The callers keep their own
 * outcome, event and ledger order — this file pins the shared half, and then drives both callers through
 * a real `wake` turn to show the behaviour did not move.
 */

const ORIGINAL_PATH = process.env.PATH;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;
const ORIGINAL_PI_DRIVER = process.env.VICBOT_PI_DRIVER;
let root = "";

const fakePi = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("pi-fake 9.9"); process.exit(0); }
const mode = process.env.M19_PI_MODE ?? "clean";
const cost = Number(process.env.M19_PI_COST ?? "0.1");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "session", id: "s" + Date.now() });
out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答案 <verdict>{\\"decision\\":\\"pass\\",\\"reason\\":\\"fake\\"}</verdict>" }], usage: { input: 10, output: 5, cost: { total: cost } } } });
if (mode === "broken") out({ type: "message_end", message: { role: "assistant", content: 42 } });
await Bun.sleep(120);
process.exit(0);
`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vicbot-m19-settlement-"));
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
  delete process.env.VICBOT_DAILY_CAP;
  delete process.env.M19_PI_MODE;
  delete process.env.M19_PI_COST;
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  resetAdmissionState();
  await loadHarnesses();
});

afterEach(async () => {
  delete process.env.VICBOT_DAILY_CAP;
  delete process.env.M19_PI_MODE;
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

function executed(over: Partial<Executed> = {}): Executed {
  return {
    final: "text",
    toolCalls: 3,
    usage: { input: 100, output: 10, cacheRead: 0, cost: 0.25 },
    usageEvents: 1,
    usageIssues: [],
    usageCostReported: true,
    minutes: 0.5,
    limit: null,
    trip: null,
    exitCode: 0,
    spawnError: null,
    refused: null,
    refusedStatus: null,
    streamBroken: false,
    ...over,
  };
}

function runRow(taskId: string): Run {
  return {
    id: "r_unit",
    taskId,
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
    startedAt: Date.now() - 1_000,
    endedAt: null,
  } as Run;
}

// ------------------------------------------------------------------------------------------------
// The shared row.
// ------------------------------------------------------------------------------------------------
test("a broken stream drops the final and marks the cost unconfirmed; a clean one keeps both", () => {
  const run = runRow("t1");
  const broken = endedFields({ run, ex: executed({ streamBroken: true }), outcome: "stream-broken" });
  expect(broken.status).toBe("ended");
  expect(broken.final).toBeNull();
  expect(broken.costUnconfirmed).toBe(true);
  expect(broken.usage).toEqual({ input: 100, output: 10, cacheRead: 0, cost: 0.25 });
  expect(broken.usageReported).toBe(true);
  expect(broken.endedAt).toBeNumber();

  const clean = endedFields({ run, ex: executed(), outcome: "pass" });
  expect(clean.final).toBe("text");
  expect(clean.costUnconfirmed).toBe(false);
});

test("a verify row that has not decided keeps a null outcome, and an absent verdict leaves the row's", () => {
  const run = runRow("t2");
  const undecided = endedFields({ run, ex: executed(), outcome: null });
  expect(undecided.outcome).toBeNull();
  // The worker path passes its verdict; the verify path does not, so nothing overwrites the row's.
  const withVerdict = endedFields({ run, ex: executed(), outcome: "pass", verdict: { decision: "pass", reason: "ok" } as never });
  expect(withVerdict.verdict).toMatchObject({ decision: "pass" });
  const withoutVerdict = endedFields({ run, ex: executed(), outcome: "pass" });
  expect(withoutVerdict.verdict).toBeNull();
});

test("the row is built without touching the database", () => {
  const run = runRow("t3");
  const task = taskFor("t3", "/tmp");
  db().putTask(task);
  db().putRun(run);
  endedFields({ run, ex: executed(), outcome: "pass" });
  expect(db().task("t3")!.used.cost).toBe(0);
  expect(db().run("r_unit")).toMatchObject({ status: "running", endedAt: null });
});

// ------------------------------------------------------------------------------------------------
// The charge, the marker, the release and the counters.
// ------------------------------------------------------------------------------------------------
test("one settlement charges the root once, bills the row, releases once and adds the tokens", () => {
  const store = db();
  const task = taskFor("t4", "/tmp");
  store.putTask(task);
  store.putRun(runRow("t4"));
  let releases = 0;
  const now = Date.now();
  const settled = settleExecution({
    store,
    run: store.run("r_unit")!,
    root: store.task("t4")!,
    task: store.task("t4")!,
    ex: executed(),
    outcome: "pass",
    verdict: { decision: "pass", reason: "ok" } as never,
    release: () => {
      releases += 1;
    },
    now,
  });
  expect(releases).toBe(1);
  expect(settled.status).toBe("ended");
  expect(settled.billedAt).toBe(now);
  expect(settled.endedAt).toBe(now);
  const row = store.run("r_unit")!;
  expect(row).toMatchObject({ status: "ended", outcome: "pass", billedAt: now });
  const after = store.task("t4")!;
  expect(after.used).toMatchObject({ toolCalls: 3, cost: 0.25 });
  expect(after.tokens).toBe(110);
  expect(after.inputTokens).toBe(100);
  expect(after.cost).toBeCloseTo(0.25, 6);
});

test("a settled row is not charged again by boot reconciliation", () => {
  const store = db();
  store.putTask(taskFor("t5", "/tmp"));
  store.putRun(runRow("t5"));
  settleExecution({ store, run: store.run("r_unit")!, root: store.task("t5")!, task: store.task("t5")!, ex: executed(), outcome: "pass" });
  const used = store.task("t5")!.used;
  expect(settleOrphans()).toBe(0);
  expect(store.task("t5")!.used).toEqual(used);
});

// ------------------------------------------------------------------------------------------------
// Both callers, through a real turn.
// ------------------------------------------------------------------------------------------------
async function turn(id: string, mode: string, cost: string) {
  const cwd = join(root, `work-${id}`);
  mkdirSync(cwd, { recursive: true });
  db().putTask(taskFor(id, cwd));
  process.env.M19_PI_MODE = mode;
  process.env.M19_PI_COST = cost;
  intake("请写一段说明。", { taskId: id }, { device: "m19-settlement", scope: "full" });
  const batch = db().claimInbox(id);
  db().claimJob(id, "m19-settlement", 60_000, cwd);
  let failure: string | null = null;
  try {
    await wake(id, batch);
  } catch (err) {
    failure = (err as Error).message;
  }
  db().finishInbox((batch as { id: number }[]).map((event) => event.id));
  return { failure, task: db().task(id)!, runs: db().runs(id) };
}

test("a normal turn still ends, charges, bills and records the same way", async () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const { task, runs } = await turn("t_ok", "clean", "0.1");
  const run = runs[0]!;
  expect(run.outcome).toBe("pass");
  expect(run.billedAt).toBeNumber();
  expect(run.final).toContain("答案");
  expect(run.costUnconfirmed).toBe(false);
  expect(task.used.cost).toBeCloseTo(0.1, 6);
  expect(task.tokens).toBe(15);
  expect(db().ledgerRows("t_ok", 40).some((row) => row.action === "run.end")).toBe(true);
  expect(dailyCapState().recordedUsd).toBeCloseTo(0.1, 6);
});

test("a broken turn still writes the abnormal completion, the diagnostic and the hold", async () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const { task, runs } = await turn("t_broken", "broken", "0.25");
  const run = runs[0]!;
  expect(run.outcome).toBe("stream-broken");
  expect(run.final).toBeNull();
  expect(run.costUnconfirmed).toBe(true);
  expect(run.billedAt).toBeNumber();
  expect(task.used.cost).toBeCloseTo(0.25, 6);
  const ledger = db().ledgerRows("t_broken", 40).map((row) => row.action);
  expect(ledger).toContain("run.end");
  expect(ledger).toContain("run.stream-failed");
  const cap = dailyCapState();
  expect(cap.recordedUsd).toBe(0);
  expect(cap.heldUsd).toBeCloseTo(BOUNDS.quick.cost, 6);
});

test("a verify run writes its first row with the shared settlement: billed, flagged, outcome marked", async () => {
  const { review } = await import("../src/engine/loop");
  const { authorise } = await import("./authorisation");
  process.env.VICBOT_DAILY_CAP = "5";
  const task = { ...taskFor("t_verify", join(root, "work-verify")), status: "verifying" } as Task;
  mkdirSync(task.cwd, { recursive: true });
  db().putTask(task);
  const attempt = authorise(task);
  process.env.M19_PI_MODE = "broken";
  process.env.M19_PI_COST = "0.2";
  const outcome = await review(db().task(task.id)!, { id: "review", kind: "judge", rubric: "check it" }, "the answer", attempt);
  expect(outcome.ok).toBe(false);
  expect(outcome.blocked).toBe(true);
  const run = db().runs(task.id).find((row) => row.purpose === "verify")!;
  expect(run.status).toBe("ended");
  expect(run.outcome).toBe("stream-broken");
  expect(run.final).toBeNull();
  expect(run.costUnconfirmed).toBe(true);
  expect(run.billedAt).toBeNumber();
  expect(run.usage.cost).toBeCloseTo(0.2, 6);
  expect(db().task(task.id)!.used.cost).toBeCloseTo(0.2, 6);
});
