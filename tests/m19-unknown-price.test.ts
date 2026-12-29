import { afterEach, beforeEach, expect, test } from "bun:test";
import { BOUNDS } from "../src/config";
import { admitRun, resetAdmissionState } from "../src/engine/spend";
import { Store, db, useStore } from "../src/store";
import type { Run, Task } from "../src/types";
import { dailyCapState } from "../src/usage";

/**
 * A price this repository cannot read is not a free run.
 *
 * The guard reads a run's ceiling from `reservedCostUsd`, falling back to the effort's bound. A row
 * written by an older build, restored from a backup or edited by hand can carry an effort that is no
 * longer a bound — or no ceiling at all. Before this, that row made the day's scan throw: one bad row
 * stopped every admission in the process, and the process could not even say why.
 *
 * The rule these cases pin: an unreadable ceiling holds the **largest** ceiling this build knows,
 * because the alternative — reading it as zero — is the one answer that cannot be right.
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

const largest = Math.max(...Object.values(BOUNDS).map((bound) => bound.cost));

function root(id = "t_root", over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    rootId: id,
    title: id,
    goal: "g",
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
    budget: { toolCalls: 300, minutes: 200, cost: 100 },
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
    id: "r_legacy",
    taskId: "t_root",
    harness: "null",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "read",
    status: "running",
    outcome: null,
    initiator: "engine",
    toolCalls: 1,
    usage: { input: 10, output: 2, cacheRead: 0, cost: 0 },
    usageReported: false,
    usageEvents: 0,
    usageIssues: [],
    usageCostReported: false,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "h",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: now,
    endedAt: null,
    ...over,
  };
}

test("a row with an effort this build does not know no longer breaks the day's scan", () => {
  useStore((() => {
    const store = new Store(":memory:");
    store.putTask(root());
    store.putRun(run({ effort: "legacy-effort" as never }));
    return store;
  })());
  process.env.VICBOT_DAILY_CAP = "10";
  const state = dailyCapState(Date.now());
  expect(state.runningRuns).toBe(1);
  // Held at the largest ceiling this build knows, not at zero.
  expect(state.reservedUsd).toBe(largest);
  // Holding more than the whole cap leaves nothing to admit, which is the safe direction.
  expect(state.remainingUsd).toBe(0);
  expect(state.reached).toBe(true);
});

test("an ended legacy row with no ceiling and no report holds the largest ceiling too", () => {
  useStore((() => {
    const store = new Store(":memory:");
    store.putTask(root());
    store.putRun(
      run({
        id: "r_ended",
        status: "ended",
        outcome: "orphaned",
        effort: "legacy-effort" as never,
        endedAt: Date.now(),
      }),
    );
    return store;
  })());
  process.env.VICBOT_DAILY_CAP = "10";
  const state = dailyCapState(Date.now());
  expect(state.heldUsd).toBe(largest);
  expect(state.costUnknownRuns).toBe(1);
});

test("a ceiling that is not a readable number falls back to the bound, never to zero", () => {
  useStore((() => {
    const store = new Store(":memory:");
    store.putTask(root());
    // A restored or hand-edited row: the ceiling is a string, which no writer in this build produces.
    store.putRun(run({ reservedCostUsd: "0.25" as unknown as number }));
    return store;
  })());
  process.env.VICBOT_DAILY_CAP = "10";
  const state = dailyCapState(Date.now());
  expect(state.runningRuns).toBe(1);
  expect(state.reservedUsd).toBe(BOUNDS.quick.cost);
});

test("a task whose effort is unknown is still admitted, against the largest ceiling", () => {
  useStore((() => {
    const store = new Store(":memory:");
    store.putTask(root("t_root", { effort: "legacy-effort" as never }));
    return store;
  })());
  process.env.VICBOT_DAILY_CAP = "50";
  const admission = admitRun(db().task("t_root")!, "legacy-effort" as never, { now: Date.now() });
  expect(admission.reason).toBe("ok");
  expect(admission.reserve?.cost).toBe(largest);
  admission.settle();
});
