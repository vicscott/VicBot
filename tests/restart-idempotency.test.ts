import { beforeEach, expect, test } from "bun:test";
import { Store, db, useStore } from "../src/store";
import type { Run, Task } from "../src/types";
import { settleOrphans } from "../src/wake/worker";

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function task(id: string, over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    title: id,
    goal: "Do the thing",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "standard",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "queued",
    statusReason: null,
    rootId: id,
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
    budget: { toolCalls: 30, minutes: 20, cost: 2 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

function run(over: Partial<Run> = {}): Run {
  const now = Date.now();
  return {
    id: "r_running",
    taskId: "t_root",
    harness: "null",
    sessionId: null,
    purpose: "work",
    effort: "standard",
    trust: "read",
    status: "running",
    outcome: null,
    initiator: "engine",
    toolCalls: 12,
    usage: { input: 100, output: 50, cacheRead: 0, cost: 0.4 },
    usageReported: true,
    usageEvents: 2,
    usageIssues: [],
    usageCostReported: true,
    reservedCostUsd: 1,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "abc123abc123",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: now - 90_000,
    endedAt: null,
    ...over,
  };
}

test('restart retires the interrupted intake once, preserving the run for accounting', () => {
  const store = db();
  store.putTask(task('t_root', {status:'queued',meta:{kind:'semantic-intake'}}));
  store.putRun(run());
  for (let boot=0; boot<2; boot++) {
    expect(settleOrphans()).toBe(0);
    expect(store.task('t_root')).toMatchObject({status:'cancelled',meta:{semanticIntakeDone:'1'}});
    expect(store.run('r_running')).toMatchObject({status:'ended',outcome:'orphaned'});
    expect(store.task('t_root')!.used.cost).toBeCloseTo(0.4,6);
    expect(store.pendingTasks()).toEqual([]);
  }
});

test("boot reconciliation charges an orphaned run to its root exactly once", () => {
  const store = db();
  const root = task("t_root", { status: "working" });
  store.putTask(root);
  store.putRun(run());

  expect(settleOrphans()).toBe(1);
  const settled = store.task("t_root")!;
  expect(settled.status).toBe("queued");
  expect(settled.used.toolCalls).toBe(12);
  expect(settled.used.cost).toBeCloseTo(0.4, 6);
  expect(settled.used.minutes).toBeGreaterThan(1);

  const ended = store.run("r_running")!;
  expect(ended).toMatchObject({ status: "ended", outcome: "orphaned" });
  expect(ended.billedAt).toBeNumber();
  expect(store.ledgerRows("t_root", 20).some((row) => row.action === "run.reconcile" && row.runId === "r_running")).toBe(true);

  // A second boot has no running row to reconcile; it must not charge the same work again.
  const before = store.task("t_root")!.used;
  settleOrphans();
  expect(store.task("t_root")!.used).toEqual(before);
});

test("an orphan whose cost was not reported holds its admitted cost instead of looking free", () => {
  const store = db();
  store.putTask(task("t_root", { status: "working" }));
  store.putRun(run({ usageCostReported: false, usage: { input: 0, output: 0, cacheRead: 0, cost: 0 }, reservedCostUsd: 0.75 }));
  settleOrphans();
  expect(store.task("t_root")!.used.cost).toBeCloseTo(0.75, 6);
});

test("a final task never replays an inbox event left by a crash", () => {
  const store = db();
  store.putTask(task("t_done", { status: "done" }));
  store.putTask(task("t_live", { status: "queued" }));
  store.enqueue("t_done", "start", {}, "start:t_done:crash");
  store.enqueue("t_live", "start", {}, "start:t_live");
  store.claimInbox("t_done");
  store.claimInbox("t_live");
  store.requeueClaimed();
  expect(store.pendingTasks()).toEqual(["t_live"]);
});
