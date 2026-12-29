import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killRun, live } from "../src/engine/live";
import { review, wake } from "../src/engine/loop";
import { admitRun, resetAdmissionState } from "../src/engine/spend";
import { intake } from "../src/engine/tasks";
import { settleOrphans } from "../src/wake/worker";
import { loadHarnesses } from "../src/harness/registry";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Run, Task } from "../src/types";
import { dailyCapState } from "../src/usage";
import { authorise } from "./authorisation";
import { ensureMemory } from "../src/wake/memory";

/**
 * Cost completeness is not the stop reason.
 *
 * A run can end for a deliberate reason — a person cancelled it, its permission was revoked, it hit the
 * time or loop ceiling — *and* have a stream that never reported an exit. The reason belongs in
 * `outcome` and keeps its own meaning. Whether the reported dollars are settled is a separate question:
 * if the stream never finished and the report is below the admitted ceiling, the day must keep holding
 * that ceiling instead of handing the unused part back. `Run.costUnconfirmed` is that fact, written in
 * the same row write as the outcome, so a branch that wins cannot hide it.
 *
 * Real turns: `wake()` with the real `pi` adapter and a local fake `pi` binary. The cancel and deadline
 * cases use a binary that ignores SIGTERM long enough to print a line the adapter cannot map, so the
 * stream really does end without an exit after the stop was requested.
 */

const ORIGINAL_PATH = process.env.PATH;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;
const ORIGINAL_PI_DRIVER = process.env.VICBOT_PI_DRIVER;
let root = "";

const fakePi = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("pi-fake 9.9"); process.exit(0); }
const mode = process.env.M19_PI_MODE ?? "partial";
const cost = Number(process.env.M19_PI_COST ?? "0.25");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const stubborn = mode === "stubborn" || mode === "slow" || mode === "loopy";
if (stubborn) process.on("SIGTERM", () => {});
out({ type: "session", id: "s" + Date.now() });
if (mode === "loopy") {
  for (let i = 0; i < 3; i++) out({ type: "tool_execution_start", toolCallId: "t" + i, toolName: "bash", args: { cmd: "ls" } });
  await Bun.sleep(200);
} else if (mode === "hang") {
  out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答案 <verdict>{\\"decision\\":\\"pass\\"}</verdict>" }], usage: { input: 10, output: 5, cost: { total: cost } } } });
  await Bun.sleep(5_000);
  process.exit(0);
} else if (mode === "slow") {
  out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "慢答案" }], usage: { input: 10, output: 5, cost: { total: cost } } } });
  await Bun.sleep(4_000);
} else if (mode === "stubborn") {
  out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答案 <verdict>{\\"decision\\":\\"pass\\"}</verdict>" }], usage: { input: 10, output: 5, cost: { total: cost } } } });
  await Bun.sleep(300);
} else {
  out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答案 <verdict>{\\"decision\\":\\"pass\\"}</verdict>" }], usage: { input: 10, output: 5, cost: { total: cost } } } });
}
if (mode !== "hang" && mode !== "clean") out({ type: "message_end", message: { role: "assistant", content: 42 } });
await Bun.sleep(120);
process.exit(0);
`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vicbot-m19-complete-"));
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
  delete process.env.M19_PI_MODE;
  delete process.env.M19_PI_COST;
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  resetAdmissionState();
  for (const key of [...live.keys()]) live.delete(key);
  await loadHarnesses();
});

afterEach(async () => {
  delete process.env.VICBOT_DAILY_CAP;
  delete process.env.M19_PI_MODE;
  delete process.env.M19_PI_COST;
  resetAdmissionState();
  for (const key of [...live.keys()]) live.delete(key);
  process.env.VICBOT_HARNESSES = ORIGINAL_HARNESSES ?? "null";
  await loadHarnesses();
  process.env.VICBOT_HARNESSES = "pi";
});

function taskFor(id: string, cwd: string, over: Partial<Task> = {}): Task {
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
    ...over,
  } as Task;
}

function prepare(id: string, mode: string, over: Partial<Task> = {}, cost?: string) {
  const cwd = join(root, `work-${id}`);
  mkdirSync(cwd, { recursive: true });
  db().putTask(taskFor(id, cwd, over));
  process.env.M19_PI_MODE = mode;
  if (cost !== undefined) process.env.M19_PI_COST = cost;
  intake("请写一段说明。", { taskId: id }, { device: "m19-complete", scope: "full" });
  const batch = db().claimInbox(id);
  db().claimJob(id, "m19-complete", 60_000, cwd);
  return { cwd, batch };
}

async function turn(id: string, mode: string, over: Partial<Task> = {}, cost?: string) {
  const { cwd, batch } = prepare(id, mode, over, cost);
  let failure: string | null = null;
  try {
    await wake(id, batch);
  } catch (err) {
    failure = (err as Error).message;
  }
  db().finishInbox((batch as { id: number }[]).map((event) => event.id));
  return { failure, cwd, task: db().task(id)!, runs: db().runs(id) };
}

function money(now = Date.now()) {
  const cap = dailyCapState(now);
  return { recorded: cap.recordedUsd, held: cap.heldUsd, reserved: cap.reservedUsd, remaining: cap.remainingUsd, unknown: cap.costUnknownRuns };
}

async function until(what: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!what() && Date.now() < deadline) await Bun.sleep(5);
  if (!what()) throw new Error("the condition never held");
}

// ------------------------------------------------------------------------------------------------
// The plain break keeps its own marker and its hold.
// ------------------------------------------------------------------------------------------------
test("a plain break is confirmed-incomplete and holds the ceiling", async () => {
  const { runs } = await turn("t_plain", "partial", {}, "0.25");
  const run = runs[0]!;
  expect(run.outcome).toBe("stream-broken");
  expect(run.costUnconfirmed).toBe(true);
  expect(run.usage.cost).toBeCloseTo(0.25, 6);
  expect(money()).toMatchObject({ recorded: 0, held: 0.5, reserved: 0, unknown: 1 });
});

// ------------------------------------------------------------------------------------------------
// The measured conflict: a cost-ceiling stop with a broken tail reports 0.75 against 0.50.
// ------------------------------------------------------------------------------------------------
test("a cost-ceiling stop with a broken tail keeps `cost` and holds the reported amount", async () => {
  const { task, runs } = await turn("t_over", "over", {}, "0.75");
  const run = runs[0]!;
  // The stream fact is the executor's observation, carried by the event it writes when it catches the
  // break; `final: null` alone would not prove it (a run with no text also ends with no final).
  const broke = db().events(task.id).some((stored) => String((stored.event as { text?: string }).text ?? "").startsWith("harness stream failed"));
  expect(broke).toBe(true);
  expect(run.outcome).toBe("cost");
  expect(run.costUnconfirmed).toBe(true);
  expect(run.usage.cost).toBeCloseTo(0.75, 6);
  expect(task.used.cost).toBeCloseTo(0.75, 6);
  expect(money()).toMatchObject({ recorded: 0, held: 0.75, reserved: 0, unknown: 1, remaining: 0.25 });
});

// ------------------------------------------------------------------------------------------------
// A deliberate stop plus a broken stream: the reason survives, the money stays a lower bound.
// ------------------------------------------------------------------------------------------------
test("a time ceiling followed by a break keeps `time` and holds the ceiling", async () => {
  const { runs } = await turn("t_time", "slow", { budget: { toolCalls: 15, minutes: 0.06, cost: 0.5 } }, "0.2");
  const run = runs[0]!;
  expect(run.outcome).toBe("time");
  expect(run.costUnconfirmed).toBe(true);
  expect(run.usage.cost).toBeCloseTo(0.2, 6);
  expect(money()).toMatchObject({ recorded: 0, held: 0.5, reserved: 0, unknown: 1 });
});

test("a loop trip followed by a break keeps `loop` and holds the ceiling", async () => {
  const { runs } = await turn("t_loop", "loopy", {}, "0.2");
  const run = runs[0]!;
  expect(run.outcome).toBe("loop");
  expect(run.costUnconfirmed).toBe(true);
  expect(money().recorded).toBe(0);
  expect(money().held).toBeCloseTo(0.5, 6);
});

test("a cancel with a clean exit is not marked, and keeps the existing recorded meaning", async () => {
  const { batch } = prepare("t_clean_cancel", "hang", {}, "0.2");
  const pending = wake("t_clean_cancel", batch);
  await until(() => live.has("t_clean_cancel"));
  // Cancel only once the run has recorded the usage it reported: otherwise the kill lands before any
  // report and the test would be measuring the empty case, not the "clean stop" case.
  await until(() => (db().runs("t_clean_cancel")[0]?.usageEvents ?? 0) > 0);
  expect(killRun("t_clean_cancel")).toBe(true);
  await pending;
  db().finishInbox((batch as { id: number }[]).map((event) => event.id));
  const run = db().runs("t_clean_cancel")[0]!;
  // The harness reported its own exit after the stop, so the report is as complete as the adapter gives.
  expect(run.outcome).toBe("interrupted");
  expect(run.costUnconfirmed).toBe(false);
  expect(money()).toMatchObject({ recorded: 0.2, held: 0, reserved: 0 });
});

// ------------------------------------------------------------------------------------------------
// Verify: the first write must already carry both the reason and the completeness flag.
// ------------------------------------------------------------------------------------------------
test("a broken verify is flagged in its first write, and a fault before endVerify neither hides it nor double-charges", async () => {
  const dir = mkdtempSync(join(root, "db-verify-"));
  const store = new Store(join(dir, "vicbot.db"));
  useStore(store);
  seedTemplates();
  resetAdmissionState();
  const cwd = join(root, "work-verify");
  mkdirSync(cwd, { recursive: true });
  store.putTask({ ...taskFor("t_verify", cwd), status: "verifying" } as Task);
  const attempt = authorise(store.task("t_verify")!);
  process.env.M19_PI_MODE = "partial";
  process.env.M19_PI_COST = "0.25";

  // Fault injection after the transaction that writes the row and before `endVerify` writes it again:
  // the second `ended` write throws, so what remains is exactly the first persisted state.
  const original = store.putRun.bind(store);
  let endedWrites = 0;
  (store as unknown as { putRun: (row: Run) => Run }).putRun = (row: Run) => {
    if (row.status === "ended" && row.purpose === "verify") {
      endedWrites += 1;
      if (endedWrites === 2) throw new Error("injected between the first write and endVerify");
    }
    return original(row);
  };
  let rejected = "";
  try {
    await review(store.task("t_verify")!, { id: "review", kind: "judge", rubric: "check it" }, "the answer", attempt);
  } catch (err) {
    rejected = (err as Error).message;
  } finally {
    (store as unknown as { putRun: (row: Run) => Run }).putRun = original;
  }
  expect(rejected).toContain("injected between the first write and endVerify");

  const run = store.runs("t_verify").find((row) => row.purpose === "verify")!;
  expect(run.status).toBe("ended");
  expect(run.outcome).toBe("stream-broken");
  expect(run.costUnconfirmed).toBe(true);
  expect(run.billedAt).toBeNumber();
  expect(run.usage.cost).toBeCloseTo(0.25, 6);
  const used = store.task("t_verify")!.used;
  expect(used.cost).toBeCloseTo(0.25, 6);
  const heldBefore = dailyCapState().heldUsd;
  expect(heldBefore).toBeCloseTo(run.reservedCostUsd ?? 0, 6);

  // Reopening the same database must not charge or hold the run a second time.
  store.close();
  resetAdmissionState();
  const reopened = new Store(join(dir, "vicbot.db"));
  useStore(reopened);
  settleOrphans();
  expect(reopened.task("t_verify")!.used).toEqual(used);
  // The row was already ended and billed, so boot recovery has nothing to reconcile for it.
  const reopenedRun = reopened.runs("t_verify").find((row) => row.purpose === "verify")!;
  expect(reopenedRun.status).toBe("ended");
  expect(reopenedRun.outcome).toBe("stream-broken");
  expect(reopenedRun.billedAt).toBeNumber();
  const cap = dailyCapState();
  expect(cap.heldUsd).toBeCloseTo(heldBefore, 6);
  expect(cap.recordedUsd).toBe(0);
});

// ------------------------------------------------------------------------------------------------
// Old rows: the outcome alone still holds; the flag only adds the branch-wins case.
// ------------------------------------------------------------------------------------------------
test("old rows keep the outcome-only rule, and the flag changes only rows that carry it", () => {
  const store = db();
  const seed = (id: string, over: Partial<Run>) => {
    store.putTask(taskFor(id, join(root, `work-${id}`)));
    store.putRun({
      id: `r_${id}`,
      taskId: id,
      harness: "pi",
      sessionId: null,
      purpose: "work",
      effort: "quick",
      trust: "read",
      status: "ended",
      outcome: "cancelled",
      initiator: "engine",
      toolCalls: 2,
      usage: { input: 10, output: 5, cacheRead: 0, cost: 0.2 },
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
      ...over,
    } as Run);
  };
  // A cancelled row written before this round has no flag: it is recorded, exactly as before.
  seed("t_old_cancel", {});
  // A row that carries the flag is held even though its outcome is a deliberate stop.
  seed("t_new_cancel", { costUnconfirmed: true });
  const cap = dailyCapState();
  expect(cap.recordedUsd).toBeCloseTo(0.2, 6);
  expect(cap.heldUsd).toBeCloseTo(0.5, 6);
  expect(cap.costUnknownRuns).toBe(1);
});

test("a flagged run holds for the rest of the day and nothing beyond it, and a restart does not re-charge", async () => {
  const { runs } = await turn("t_span", "stubborn", {}, "0.2");
  expect(runs[0]!.costUnconfirmed).toBe(true);
  const now = Date.now();
  expect(money(now).held).toBeCloseTo(0.5, 6);
  expect(money(now + 24 * 60 * 60 * 1000).held).toBe(0);

  const used = db().task("t_span")!.used;
  expect(settleOrphans()).toBe(0);
  expect(db().task("t_span")!.used).toEqual(used);
  expect(money(now).held).toBeCloseTo(0.5, 6);
});

test("a flagged run leaves the rest of the day's allowance held for the next admission", async () => {
  await turn("t_budget", "partial", {}, "0.25");
  expect(money()).toMatchObject({ held: 0.5, remaining: 0.5 });
  const second = taskFor("t_next_budget", join(root, "work-next"));
  db().putTask(second);
  const allowed = admitRun(second, "quick", { owner: second.id });
  expect(allowed.reserve?.cost).toBeCloseTo(0.5, 6);
  allowed.release();
});
