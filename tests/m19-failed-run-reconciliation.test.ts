import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOUNDS } from "../src/config";
import { admitRun, reservedBudget, resetAdmissionState } from "../src/engine/spend";
import { Store, db, useStore } from "../src/store";
import type { Run, Task } from "../src/types";
import { dailyCapState } from "../src/usage";
import { failOnEngineError, settleOrphans } from "../src/wake/worker";

/**
 * A turn that throws used to leave its `running` rows behind. The daily guard counts a running row on
 * every later day (its window has no date for one), so one engine error held the day's ceiling until
 * the process restarted. These cases pin the fix: the row of the turn that threw is reconciled with the
 * same single-run rule boot uses, while a sibling's live run, the task's own verdict, and every other
 * task's work are left alone.
 */

beforeEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
  useStore(new Store(":memory:"));
  resetAdmissionState();
});

afterEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
  resetAdmissionState();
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
    status: "working",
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
    id: "r_run",
    taskId: "t_root",
    harness: "null",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "read",
    status: "running",
    outcome: null,
    initiator: "engine",
    toolCalls: 4,
    usage: { input: 100, output: 10, cacheRead: 0, cost: 0.2 },
    usageReported: true,
    usageEvents: 1,
    usageIssues: [],
    usageCostReported: true,
    reservedCostUsd: 0.5,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "abc123abc123",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: now - 30_000,
    endedAt: null,
    ...over,
  };
}

/** The row a real turn writes when it starts, with the ticket that owns its ceiling. */
function startRun(root: Task, id = "r_run", over: Partial<Run> = {}): Run {
  const store = db();
  const admission = admitRun(root, "quick", { owner: root.id });
  if (!admission.reserve) throw new Error("the fixture could not admit a run");
  const row = run({ id, taskId: root.id, reservedCostUsd: admission.reserve.cost, ...over });
  store.putRun(row);
  admission.retain(row.id);
  return row;
}

test("an engine failure ends the turn's running row and charges what it reported", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const store = db();
  const root = task("t_root", { budget: { toolCalls: 30, minutes: 20, cost: 2 } });
  store.putTask(root);
  startRun(root);

  failOnEngineError(root.id, new Error("boom"));

  const settled = store.task(root.id)!;
  expect(settled.status).toBe("failed");
  expect(settled.statusReason).toBe("engine error: boom");
  expect(settled.used.cost).toBeCloseTo(0.2, 6);
  expect(settled.used.toolCalls).toBe(4);

  const ended = store.run("r_run")!;
  expect(ended).toMatchObject({ status: "ended", outcome: "orphaned" });
  expect(ended.billedAt).toBeNumber();
  expect(store.runsWhere("running")).toHaveLength(0);

  // The day's own view is the boot view: an orphan holds its ceiling for the rest of today, because a
  // run that died cannot prove its report was complete. The root pays what it did report.
  const cap = dailyCapState();
  expect(cap.recordedUsd).toBe(0);
  expect(cap.heldUsd).toBeCloseTo(0.5, 6);
  expect(cap.costUnknownRuns).toBe(1);
  expect(cap.reservedUsd).toBe(0);
  expect(cap.runningRuns).toBe(0);

  const reconciled = store.ledgerRows(root.id, 20).filter((row) => row.action === "run.reconcile");
  expect(reconciled).toHaveLength(1);
  expect(reconciled[0]!.runId).toBe("r_run");
  expect((reconciled[0]!.detail as Record<string, unknown>).via).toBe("engine-error");
  expect((reconciled[0]!.detail as Record<string, unknown>).cost).toBeCloseTo(0.2, 6);
});

test("a run that never reported holds its ceiling instead of looking free", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const store = db();
  const root = task("t_root");
  store.putTask(root);
  startRun(root, "r_silent", { usageReported: false, usageEvents: 0, usageCostReported: false, usage: { input: 0, output: 0, cacheRead: 0, cost: 0 } });

  failOnEngineError(root.id, new Error("boom"));

  expect(store.task(root.id)!.used.cost).toBeCloseTo(BOUNDS.quick.cost, 6);
  const cap = dailyCapState();
  expect(cap.recordedUsd).toBe(0);
  expect(cap.heldUsd).toBeCloseTo(BOUNDS.quick.cost, 6);
  expect(cap.costUnknownRuns).toBe(1);
  expect(cap.reservedUsd).toBe(0);
});

test("a report above the ceiling is charged as reported, not clamped", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const store = db();
  const root = task("t_root");
  store.putTask(root);
  startRun(root, "r_over", { usage: { input: 9000, output: 900, cacheRead: 0, cost: 0.75 } });

  failOnEngineError(root.id, new Error("boom"));

  expect(store.task(root.id)!.used.cost).toBeCloseTo(0.75, 6);
  expect(dailyCapState().heldUsd).toBeCloseTo(0.75, 6);
});

test("the same run is never charged twice, by a repeated failure or by a later boot", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const store = db();
  const root = task("t_root");
  store.putTask(root);
  startRun(root);
  failOnEngineError(root.id, new Error("boom"));
  const once = store.task(root.id)!.used;

  failOnEngineError(root.id, new Error("boom again"));
  expect(store.task(root.id)!.used).toEqual(once);

  expect(settleOrphans()).toBe(0);
  expect(store.task(root.id)!.used).toEqual(once);
  expect(store.ledgerRows(root.id, 20).filter((row) => row.action === "run.reconcile")).toHaveLength(1);
});

test("another task's live run and its in-flight hold are untouched", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const store = db();
  const failing = task("t_failing");
  const sibling = task("t_sibling");
  store.putTask(failing);
  store.putTask(sibling);
  startRun(failing, "r_failing");
  startRun(sibling, "r_sibling");

  failOnEngineError(failing.id, new Error("boom"));

  expect(store.run("r_sibling")).toMatchObject({ status: "running", outcome: null });
  expect(reservedBudget(sibling.id).cost).toBeCloseTo(BOUNDS.quick.cost, 6);
  expect(store.task(sibling.id)).toMatchObject({ status: "working" });
  expect(store.task(sibling.id)!.used.cost).toBe(0);

  // The sibling then fails in its own turn: only its row is reconciled.
  failOnEngineError(sibling.id, new Error("boom"));
  expect(store.runsWhere("running")).toHaveLength(0);
  expect(store.task(sibling.id)!.used.cost).toBeCloseTo(0.2, 6);
});

test("today stays conservative and the next day is free again", () => {
  process.env.VICBOT_DAILY_CAP = "0.5";
  const store = db();
  const root = task("t_root", { budget: { toolCalls: 30, minutes: 20, cost: 2 } });
  store.putTask(root);
  startRun(root, "r_silent", { usageReported: false, usageEvents: 0, usageCostReported: false, usage: { input: 0, output: 0, cacheRead: 0, cost: 0 } });
  const failedAt = Date.now();
  failOnEngineError(root.id, new Error("boom"));

  // The ceiling is still held for the rest of today: a failure must not refund an unknown cost.
  const today = dailyCapState(failedAt);
  expect(today.heldUsd).toBeCloseTo(0.5, 6);
  expect(today.reservedUsd).toBe(0);
  expect(today.remainingUsd).toBe(0);
  const blocked = admitRun(store.task(root.id)!, "quick", { owner: "next", now: failedAt });
  expect(blocked.reserve).toBeNull();
  expect(blocked.reason).toBe("daily-cap");

  // Before the fix this row was still `running`, and a running row is counted on *every* later day.
  const later = dailyCapState(failedAt + 3 * 86_400_000);
  expect(later.heldUsd).toBe(0);
  expect(later.reservedUsd).toBe(0);
  expect(later.runningRuns).toBe(0);
  expect(later.remainingUsd).toBeCloseTo(0.5, 6);
  const allowed = admitRun(store.task(root.id)!, "quick", { owner: "next", now: failedAt + 3 * 86_400_000 });
  expect(allowed.reserve?.cost).toBeCloseTo(BOUNDS.quick.cost, 6);
  allowed.release?.();
});

test("a restart after an engine failure adds no charge and finds no orphan", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-m19-failed-"));
  let reopened: Store | null = null;
  try {
    const first = new Store(join(dir, "vicbot.db"));
    useStore(first);
    const root = task("t_root");
    first.putTask(root);
    startRun(root);
    failOnEngineError(root.id, new Error("boom"));
    const used = first.task(root.id)!.used;
    first.close();

    resetAdmissionState();
    reopened = new Store(join(dir, "vicbot.db"));
    useStore(reopened);
    expect(settleOrphans()).toBe(0);
    expect(reopened.task(root.id)!.used).toEqual(used);
    expect(reopened.runsWhere("running")).toHaveLength(0);
    expect(reopened.run("r_run")).toMatchObject({ status: "ended", outcome: "orphaned" });
  } finally {
    reopened?.close();
    useStore(new Store(":memory:"));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the failed task is not re-queued and other work keeps its job", () => {
  const store = db();
  const root = task("t_root");
  const other = task("t_other", { status: "queued" });
  store.putTask(root);
  store.putTask(other);
  store.claimJob(other.id, "w-test", 60_000, "/tmp");
  startRun(root);

  failOnEngineError(root.id, new Error("boom"));

  expect(store.task(root.id)!.status).toBe("failed");
  expect(store.task(other.id)!.status).toBe("queued");
  expect(store.activeJobs()).toContain(other.id);
  expect(store.inbox(root.id).filter((event) => event.kind === "recover")).toHaveLength(0);
  expect(store.events(root.id).filter((stored) => stored.event.kind === "error")).toHaveLength(1);
});

test("a row left behind by an earlier failure is reconciled by the next one, once each", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const store = db();
  const root = task("t_root");
  store.putTask(root);
  const threeDays = 3 * 86_400_000;
  store.putRun(run({ id: "r_old", taskId: root.id, reservedCostUsd: 0.5, usageReported: false, usageEvents: 0, usageCostReported: false, usage: { input: 0, output: 0, cacheRead: 0, cost: 0 }, startedAt: Date.now() - threeDays }));
  startRun(root, "r_new", { usage: { input: 10, output: 5, cacheRead: 0, cost: 0.1 } });
  expect(dailyCapState().reservedUsd).toBeCloseTo(1, 6);

  failOnEngineError(root.id, new Error("boom"));

  expect(store.runsWhere("running")).toHaveLength(0);
  expect(store.task(root.id)!.used.cost).toBeCloseTo(0.6, 6);
  expect(store.ledgerRows(root.id, 20).filter((row) => row.action === "run.reconcile").map((row) => row.runId).sort()).toEqual(["r_new", "r_old"]);
  const cap = dailyCapState();
  expect(cap.heldUsd).toBeCloseTo(1, 6);
  expect(cap.recordedUsd).toBe(0);
  expect(cap.reservedUsd).toBe(0);
});

test("a task with no run rows still fails exactly as before", () => {
  const store = db();
  const root = task("t_empty");
  store.putTask(root);

  failOnEngineError(root.id, new Error("boom"));

  expect(store.task(root.id)).toMatchObject({ status: "failed", statusReason: "engine error: boom" });
  expect(store.task(root.id)!.used.cost).toBe(0);
  expect(store.ledgerRows(root.id, 20).filter((row) => row.action === "run.reconcile")).toHaveLength(0);
});
