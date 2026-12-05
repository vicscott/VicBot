import { afterEach, beforeEach, expect, test } from "bun:test";
import { BOUNDS } from "../src/config";
import { preflight, preflightRound, reserve } from "../src/engine/budget";
import {
  admitRound,
  admitRun,
  cancelReservedAdmission,
  claimReservedAdmission,
  releaseAdmissionsFor,
  reservedBudget,
  resetAdmissionState,
} from "../src/engine/spend";
import { Store, useStore } from "../src/store";
import type { Run, Task } from "../src/types";
import { dailyCapState } from "../src/usage";

const QUICK = BOUNDS.quick;

beforeEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
  useStore(new Store(":memory:"));
  resetAdmissionState();
});

afterEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
  resetAdmissionState();
});

function todayAt(hour: number): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour).getTime();
}

function task(id: string, budget: Task["budget"] = { toolCalls: 100, minutes: 20, cost: 10 }): Task {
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
    harness: "omp",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget,
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
  };
}

let runSeq = 0;
function runningRun(taskId: string, reservedCostUsd: number): Run {
  runSeq += 1;
  const now = Date.now();
  return {
    id: `r_reservation_${runSeq}`,
    taskId,
    harness: "omp",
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
    reservedCostUsd,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "abc123abc123",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: now,
    endedAt: null,
  };
}

test("simultaneous admissions share tool calls, minutes and cost under one root", () => {
  const root = task("t_shared", { toolCalls: 20, minutes: 5, cost: 1 });
  const one = admitRun(root, "quick", { owner: "part-one" });
  const two = admitRun(root, "quick", { owner: "part-two" });
  const three = admitRun(root, "quick", { owner: "part-three" });

  expect(one.reserve).toEqual({ toolCalls: 15, minutes: 3, cost: 0.5 });
  expect(two.reserve).toEqual({ toolCalls: 5, minutes: 2, cost: 0.5 });
  expect(three.reserve).toBeNull();
  expect(three.reason).toBe("task-budget");
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 20, minutes: 5, cost: 1 });

  one.release();
  const retry = admitRun(root, "quick", { owner: "part-three" });
  expect(retry.reserve).toEqual({ toolCalls: 15, minutes: 3, cost: 0.5 });
  two.release();
  retry.release();
});

test("a tiny root remainder is never inflated to a nominal minimum", () => {
  const root = task("t_tiny", { toolCalls: 1, minutes: 0.25, cost: 0.1 });
  expect(reserve(root, "quick")).toEqual({ toolCalls: 1, minutes: 0.25, cost: 0.1 });

  const admission = admitRun(root, "quick");
  expect(admission.reserve).toEqual({ toolCalls: 1, minutes: 0.25, cost: 0.1 });
  admission.release();
});

test("retain keeps the root share until usage is settled, even through release/finally", () => {
  const root = task("t_retain", { ...QUICK });
  const admission = admitRun(root, "quick", { owner: "worker" });
  expect(admission.reserve).toEqual(QUICK);
  expect(admission.retain("r_worker")).toBe(true);
  expect(admission.retain("r_worker")).toBe(true);
  expect(admission.retain("r_other")).toBe(false);

  admission.release();
  expect(reservedBudget(root.id)).toEqual(QUICK);
  expect(admitRun(root, "quick", { owner: "sibling" }).reserve).toBeNull();

  admission.settle();
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 0, minutes: 0, cost: 0 });
  const next = admitRun(root, "quick", { owner: "sibling" });
  expect(next.reserve).toEqual(QUICK);
  next.release();
});

test("retaining transfers host cost to the run row without double holding it", () => {
  process.env.VICBOT_DAILY_CAP = "1";
  const store = useStore(new Store(":memory:"));
  const root = task("t_host_hold");
  store.putTask(root);

  const first = admitRun(root, "quick", { owner: "first", now: todayAt(13) });
  expect(first.reserve).toMatchObject({ cost: 0.5 });
  const run = runningRun(root.id, first.reserve!.cost);
  store.putRun(run);
  expect(first.retain(run.id)).toBe(true);

  expect(dailyCapState(todayAt(13)).reservedUsd).toBe(0.5);
  const second = admitRun(root, "quick", { owner: "second", now: todayAt(13) });
  expect(second.reserve).toMatchObject({ cost: 0.5 });
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 30, minutes: 6, cost: 1 });

  const third = admitRun(root, "quick", { owner: "third", now: todayAt(13) });
  expect(third.reserve).toBeNull();
  expect(third.reason).toBe("daily-cap");

  second.release();
  first.settle();
});

test("round admission accepts exact short caps and defaults omitted requests to quick", () => {
  const root = task("t_round_caps", { toolCalls: 45, minutes: 9, cost: 1.5 });
  const round = admitRound(
    root,
    [
      { owner: "review", reserve: { minutes: 1, cost: 0.25 } },
      { owner: "discussion" },
      { owner: "support", effort: "quick", reserve: { toolCalls: 0, minutes: 0.5, cost: 0.1 } },
    ],
    { now: todayAt(13) },
  );

  expect(round.ok).toBe(true);
  expect(round.admissions.map((admission) => admission.reserve)).toEqual([
    { toolCalls: 0, minutes: 1, cost: 0.25 },
    { toolCalls: 15, minutes: 3, cost: 0.5 },
    { toolCalls: 0, minutes: 0.5, cost: 0.1 },
  ]);
  expect(round.reserve).toEqual({ toolCalls: 15, minutes: 4.5, cost: 0.85 });
  expect(reservedBudget(root.id)).toEqual(round.reserve!);
  round.release();
});

test("a direct short request (for example a discussion reply) uses the exact share", () => {
  const root = task("t_direct_short", { toolCalls: 15, minutes: 3, cost: 0.5 });
  const admission = admitRun(root, "standard", {
    owner: "discussion",
    requested: { minutes: 1, cost: 0.25 },
  });
  expect(admission.reserve).toEqual({ toolCalls: 0, minutes: 1, cost: 0.25 });
  const short = admitRun(root, "quick", { owner: "review", requested: { minutes: 1, cost: 0.3 } });
  expect(short.reserve).toBeNull();
  expect(short.reason).toBe("task-budget");
  admission.release();
});

test("round admission is all-or-none when the root cannot cover every full share", () => {
  const root = task("t_round_root", { toolCalls: 20, minutes: 5, cost: 1 });
  const round = admitRound(root, [{ owner: "a" }, { owner: "b" }], { now: todayAt(13) });
  expect(round.ok).toBe(false);
  expect(round.batchId).toBeNull();
  expect(round.reason).toBe("task-budget");
  expect(round.admissions).toEqual([]);
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 0, minutes: 0, cost: 0 });
});

test("round admission rejects instead of clipping a share at the daily cap", () => {
  process.env.VICBOT_DAILY_CAP = "0.75";
  const root = task("t_round_daily", { toolCalls: 100, minutes: 20, cost: 10 });
  const round = admitRound(root, [{ owner: "a" }, { owner: "b" }], { now: todayAt(13) });

  expect(round.ok).toBe(false);
  expect(round.batchId).toBeNull();
  expect(round.reason).toBe("daily-cap");
  expect(round.admissions).toEqual([]);
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 0, minutes: 0, cost: 0 });
});

test("a round can use the full daily allowance without partially clamping a later share", () => {
  process.env.VICBOT_DAILY_CAP = "1";
  const root = task("t_round_daily_exact", { toolCalls: 100, minutes: 20, cost: 10 });
  const round = admitRound(root, [{ owner: "a" }, { owner: "b" }], { now: todayAt(13) });
  expect(round.ok).toBe(true);
  expect(round.reserve).toEqual({ toolCalls: 30, minutes: 6, cost: 1 });
  round.release();
});

test("claimReservedAdmission is keyed by batch and owner and is single-use", () => {
  const root = task("t_claim", { toolCalls: 45, minutes: 9, cost: 1.5 });
  const round = admitRound(
    root,
    [
      { owner: "queued-a", reserve: { minutes: 1, cost: 0.2 } },
      { owner: "queued-b", reserve: { minutes: 1, cost: 0.2 } },
    ],
    { now: todayAt(13) },
  );
  expect(round.ok).toBe(true);
  const batchId = round.batchId!;

  const claimed = claimReservedAdmission("queued-a", batchId);
  expect(claimed?.reserve).toEqual({ toolCalls: 0, minutes: 1, cost: 0.2 });
  expect(claimReservedAdmission("queued-a", batchId)).toBeNull();
  expect(claimReservedAdmission("queued-a", "wrong-batch")).toBeNull();

  expect(cancelReservedAdmission("queued-a", batchId)).toBe(1);
  expect(cancelReservedAdmission("queued-b", batchId)).toBe(1);
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 0, minutes: 0, cost: 0 });
  claimed!.release();
});

test("queued cancellation releases only unretained shares", () => {
  const root = task("t_cancel", { toolCalls: 45, minutes: 9, cost: 1.5 });
  const round = admitRound(root, [{ owner: "live", reserve: { minutes: 1, cost: 0.2 } }], { now: todayAt(13) });
  expect(round.ok).toBe(true);
  const batchId = round.batchId!;
  const admission = claimReservedAdmission("live", batchId)!;
  expect(admission.retain("r_live")).toBe(true);

  expect(cancelReservedAdmission("live", batchId)).toBe(0);
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 0, minutes: 1, cost: 0.2 });
  admission.settle();
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 0, minutes: 0, cost: 0 });
});

test("engine/lifecycle failure can force-release a retained share", () => {
  const root = task("t_lifecycle");
  const admission = admitRun(root, "quick", { owner: "worker" });
  admission.retain("r_worker");
  expect(reservedBudget(root.id)).toEqual(QUICK);

  releaseAdmissionsFor("worker");
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 0, minutes: 0, cost: 0 });
  admission.release();
});

test("preflight and preflightRound do not reserve anything", () => {
  const root = task("t_preflight", { toolCalls: 45, minutes: 9, cost: 1.5 });
  expect(preflight(root, "quick").reserve).toEqual(QUICK);
  expect(preflightRound(root, [{ effort: "quick" }, { effort: "quick" }, { effort: "quick" }]).ok).toBe(true);
  expect(preflightRound(root, [{ effort: "quick" }, { effort: "quick" }, { effort: "quick" }, { effort: "quick" }]).ok).toBe(false);
  expect(reservedBudget(root.id)).toEqual({ toolCalls: 0, minutes: 0, cost: 0 });
});
