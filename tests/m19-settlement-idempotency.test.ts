import { beforeEach, expect, test } from "bun:test";
import { BOUNDS } from "../src/config";
import { settleExecution, settleExecutionDetailed } from "../src/engine/settlement";
import { Store, db, useStore } from "../src/store";
import type { Executed } from "../src/engine/execute";
import type { Run, Task } from "../src/types";

/**
 * The settlement's two hard properties, reproduced on an isolated database.
 *
 * 1. It is idempotent by the row: the duplicate check and the write share one transaction, so a retry,
 *    a replay, or a settle racing boot reconciliation cannot charge twice, move the counters twice, or
 *    overwrite an outcome a later step already decided.
 * 2. It reads the root and the task *inside* that transaction: two child runs that loaded the same root
 *    object add up instead of overwriting each other, and counters written by someone else survive.
 *
 * The transaction is also the boundary the boot reconciliation relies on: a fault before the commit
 * leaves a `running` row and no charge; a fault after it (a throwing `release`) leaves a billed row that
 * a retry recognises as done.
 */

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function taskFor(id: string, over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    rootId: id,
    title: id,
    goal: "do the thing",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "working",
    statusReason: null,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 50, minutes: 30, cost: 5 },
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

function runFor(id: string, taskId: string, over: Partial<Run> = {}): Run {
  return {
    id,
    taskId,
    harness: "null",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "read",
    status: "running",
    outcome: null,
    initiator: "engine",
    toolCalls: 2,
    usage: { input: 100, output: 10, cacheRead: 0, cost: 0.2 },
    usageReported: true,
    usageEvents: 1,
    usageIssues: [],
    usageCostReported: true,
    reservedCostUsd: BOUNDS.quick.cost,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "x",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: "answer",
    startedAt: Date.now() - 1_000,
    endedAt: null,
    ...over,
  } as Run;
}

function executed(over: Partial<Executed> = {}): Executed {
  return {
    final: "answer",
    toolCalls: 2,
    usage: { input: 100, output: 10, cacheRead: 0, cost: 0.2 },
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

/** One root with two child tasks, all persisted, sharing nothing but the root row. */
function family() {
  const store = db();
  const root = taskFor("t_root");
  const childA = taskFor("t_a", { rootId: "t_root", parentId: "t_root", status: "working" });
  const childB = taskFor("t_b", { rootId: "t_root", parentId: "t_root", status: "working" });
  store.putTask(root);
  store.putTask(childA);
  store.putTask(childB);
  store.putRun(runFor("r_a", "t_a"));
  store.putRun(runFor("r_b", "t_b"));
  // The stale snapshot both children's callers would have loaded before either ran.
  return { store, root, childA, childB };
}

// ------------------------------------------------------------------------------------------------
// Two child runs of one root, sharing the root object they loaded earlier.
// ------------------------------------------------------------------------------------------------
test("two child settlements from one stale root reference add up instead of overwriting", () => {
  const { store, root, childA, childB } = family();
  const first = settleExecutionDetailed({ store, run: store.run("r_a")!, root, task: childA, ex: executed(), outcome: "pass", now: 1_000 });
  // The second call passes the same stale `root` object: `root.used.cost` is still 0 in memory.
  expect(root.used.cost).toBe(0);
  const second = settleExecutionDetailed({ store, run: store.run("r_b")!, root, task: childB, ex: executed(), outcome: "pass", now: 1_001 });
  expect(first.settled && second.settled).toBe(true);
  expect(store.task("t_root")!.used.cost).toBeCloseTo(0.4, 6);
  expect(store.task("t_root")!.used.toolCalls).toBe(4);
  expect(store.task("t_a")!.tokens).toBe(110);
  expect(store.task("t_b")!.tokens).toBe(110);
  expect(store.task("t_root")!.tokens).toBe(0);
});

// ------------------------------------------------------------------------------------------------
// The same run delivered twice.
// ------------------------------------------------------------------------------------------------
test("a second settlement of the same run changes nothing and reports the duplicate", () => {
  const { store, root, childA } = family();
  settleExecutionDetailed({ store, run: store.run("r_a")!, root, task: childA, ex: executed(), outcome: "pass", now: 1_000 });
  const used = store.task("t_root")!.used;
  const tokens = store.task("t_a")!.tokens;

  // A replay with a different outcome and a larger report: neither may land.
  const replay = settleExecutionDetailed({
    store,
    run: runFor("r_a", "t_a", { usage: { input: 9_000, output: 900, cacheRead: 0, cost: 9 }, final: "other" }),
    root,
    task: childA,
    ex: executed({ usage: { input: 9_000, output: 900, cacheRead: 0, cost: 9 }, toolCalls: 40 }),
    outcome: "fail",
    verdict: { decision: "fail", reason: "late" } as never,
  });
  expect(replay.duplicate).toBe(true);
  expect(replay.settled).toBe(false);
  expect(replay.row.outcome).toBe("pass");
  expect(store.task("t_root")!.used).toEqual(used);
  expect(store.task("t_a")!.tokens).toBe(tokens);
  const row = store.run("r_a")!;
  expect(row.outcome).toBe("pass");
  expect(row.final).toBe("answer");
  expect(row.usage.cost).toBeCloseTo(0.2, 6);
  expect(row.billedAt).toBe(1_000);
});

test("a row that is already ended but was never billed is still a duplicate", () => {
  const { store, root, childA } = family();
  store.putRun({ ...store.run("r_a")!, status: "ended", outcome: "interrupted", endedAt: 900 });
  const result = settleExecutionDetailed({ store, run: store.run("r_a")!, root, task: childA, ex: executed(), outcome: "pass" });
  expect(result.duplicate).toBe(true);
  expect(store.run("r_a")!.outcome).toBe("interrupted");
  expect(store.task("t_root")!.used.cost).toBe(0);
});

// ------------------------------------------------------------------------------------------------
// A fault inside the first transaction.
// ------------------------------------------------------------------------------------------------
test("a fault inside the transaction leaves the row running and charges nothing; the retry charges once", () => {
  const { store, root, childA } = family();
  const original = store.putRun.bind(store);
  let calls = 0;
  (store as unknown as { putRun: (row: Run) => Run }).putRun = (row: Run) => {
    calls += 1;
    if (calls === 1) throw new Error("injected before the commit");
    return original(row);
  };
  try {
    expect(() => settleExecution({ store, run: store.run("r_a")!, root, task: childA, ex: executed(), outcome: "pass" })).toThrow("injected");
  } finally {
    (store as unknown as { putRun: (row: Run) => Run }).putRun = original;
  }
  expect(store.run("r_a")).toMatchObject({ status: "running", endedAt: null });
  expect(store.run("r_a")!.billedAt).toBeUndefined();
  expect(store.task("t_root")!.used.cost).toBe(0);
  expect(store.task("t_a")!.tokens).toBe(0);

  const retry = settleExecutionDetailed({ store, run: store.run("r_a")!, root, task: childA, ex: executed(), outcome: "pass" });
  expect(retry.settled).toBe(true);
  expect(store.task("t_root")!.used.cost).toBeCloseTo(0.2, 6);
  expect(store.task("t_a")!.tokens).toBe(110);
});

test("a fault while updating the counters rolls back the charge too", () => {
  const { store, root, childA } = family();
  const original = store.patchTask.bind(store);
  (store as unknown as { patchTask: (id: string, patch: Partial<Task>) => Task | null }).patchTask = (id: string, patch: Partial<Task>) => {
    if ("tokens" in patch) throw new Error("injected while writing the counters");
    return original(id, patch);
  };
  try {
    expect(() => settleExecution({ store, run: store.run("r_a")!, root, task: childA, ex: executed(), outcome: "pass" })).toThrow("counters");
  } finally {
    (store as unknown as { patchTask: (id: string, patch: Partial<Task>) => Task | null }).patchTask = original;
  }
  // The charge was written before the counters in the same transaction, so it must be gone as well.
  expect(store.task("t_root")!.used.cost).toBe(0);
  expect(store.run("r_a")).toMatchObject({ status: "running" });
  expect(store.task("t_a")!.tokens).toBe(0);

  settleExecution({ store, run: store.run("r_a")!, root, task: childA, ex: executed(), outcome: "pass" });
  expect(store.task("t_root")!.used.cost).toBeCloseTo(0.2, 6);
  expect(store.task("t_a")!.tokens).toBe(110);
});

// ------------------------------------------------------------------------------------------------
// A release that throws after the commit.
// ------------------------------------------------------------------------------------------------
test("a throwing release happens after the commit: the row is billed and a retry is a duplicate", () => {
  const { store, root, childA } = family();
  expect(() =>
    settleExecution({
      store,
      run: store.run("r_a")!,
      root,
      task: childA,
      ex: executed(),
      outcome: "pass",
      release: () => {
        throw new Error("release failed after the commit");
      },
    }),
  ).toThrow("release failed");
  expect(store.run("r_a")).toMatchObject({ status: "ended", outcome: "pass" });
  expect(store.run("r_a")!.billedAt).toBeNumber();
  expect(store.task("t_root")!.used.cost).toBeCloseTo(0.2, 6);
  expect(store.task("t_a")!.tokens).toBe(110);

  const retry = settleExecutionDetailed({ store, run: store.run("r_a")!, root, task: childA, ex: executed(), outcome: "pass" });
  expect(retry.duplicate).toBe(true);
  expect(store.task("t_root")!.used.cost).toBeCloseTo(0.2, 6);
  expect(store.task("t_a")!.tokens).toBe(110);
});

// ------------------------------------------------------------------------------------------------
// A later step's outcome is not replayed over.
// ------------------------------------------------------------------------------------------------
test("an old outcome cannot be replayed over the one a later verify step wrote", () => {
  const { store, root, childA } = family();
  // The verify attempt settled the row as an unconfirmed review…
  settleExecutionDetailed({ store, run: store.run("r_a")!, root, task: childA, ex: executed({ streamBroken: true }), outcome: "stream-broken" });
  expect(store.run("r_a")!.outcome).toBe("stream-broken");
  // …and a later step (endVerify) restates its own outcome on the same row.
  store.putRun({ ...store.run("r_a")!, outcome: "limit" });
  // A replay of the earlier decision must not move it back.
  const replay = settleExecutionDetailed({ store, run: store.run("r_a")!, root, task: childA, ex: executed({ streamBroken: true }), outcome: "stream-broken" });
  expect(replay.duplicate).toBe(true);
  expect(store.run("r_a")!.outcome).toBe("limit");
  expect(store.task("t_root")!.used.cost).toBeCloseTo(0.2, 6);
});

// ------------------------------------------------------------------------------------------------
// Modifications made by someone else survive.
// ------------------------------------------------------------------------------------------------
test("counters another writer added between two runs survive the next settlement", () => {
  const { store, root, childA } = family();
  settleExecution({ store, run: store.run("r_a")!, root, task: childA, ex: executed(), outcome: "pass" });
  // Another writer (a triage run, a retry, anything) adds tokens to the same task before its next run
  // settles. The settlement reads the counters inside its transaction, so this is added to, not reset.
  store.patchTask("t_a", { tokens: 1_000, inputTokens: 900 });
  store.putRun(runFor("r_a2", "t_a"));
  settleExecution({ store, run: store.run("r_a2")!, root, task: childA, ex: executed(), outcome: "pass" });
  expect(store.task("t_a")!.tokens).toBe(1_110);
  expect(store.task("t_a")!.inputTokens).toBe(1_000);
  expect(store.task("t_root")!.used.cost).toBeCloseTo(0.4, 6);
});
