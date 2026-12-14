import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dailyCapUsd } from "../src/config";
import { authorise } from "./authorisation";
import { execute } from "../src/engine/execute";
import { policyFor } from "../src/engine/policy";
import { admitRun, releaseAdmissionsFor, resetAdmissionState, withAdmission } from "../src/engine/spend";
import { parseManifest } from "../src/harness/manifest";
import type { Installed } from "../src/harness/registry";
import { startWorker, stopWorker, tick } from "../src/wake/worker";
import { Store, useStore } from "../src/store";
import type { DailyCapView, Run, Task, Usage } from "../src/types";
import { dailyCapState, usageView } from "../src/usage";
import { capSummary, dailyCapLines } from "../src/usage-format";

const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
  useStore(new Store(":memory:"));
  resetAdmissionState();
});

afterEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
  resetAdmissionState();
});

function todayAt(hour: number, offsetDays = 0): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, hour).getTime();
}

function task(id: string, over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    title: `Task ${id}`,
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
    budget: { toolCalls: 100, minutes: 100, cost: 10 },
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

let runSeq = 0;
function run(taskId: string, over: Partial<Run> = {}): Run {
  runSeq += 1;
  const now = Date.now();
  return {
    id: `r_cap_${runSeq}`,
    taskId,
    harness: "omp",
    sessionId: null,
    purpose: "work",
    effort: "standard",
    trust: "read",
    status: "ended",
    outcome: "pass",
    initiator: "engine",
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    usageReported: true,
    usageEvents: 1,
    usageIssues: [],
    usageCostReported: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "abc123abc123",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: now,
    endedAt: now,
    ...over,
  };
}

function usage(over: Partial<Usage> = {}): Usage {
  return { input: 0, output: 0, cacheRead: 0, cost: 0, ...over };
}

function store() {
  return useStore(new Store(":memory:"));
}

test("VICBOT_DAILY_CAP accepts only a plain dollar amount and blank means off", () => {
  expect(dailyCapUsd(undefined)).toEqual({ usd: null, problem: null });
  expect(dailyCapUsd("")).toEqual({ usd: null, problem: null });
  expect(dailyCapUsd("  ")).toEqual({ usd: null, problem: null });
  expect(dailyCapUsd("0")).toEqual({ usd: 0, problem: null });
  expect(dailyCapUsd("12.5")).toEqual({ usd: 12.5, problem: null });
  expect(dailyCapUsd("12.345")).toEqual({ usd: 12.35, problem: null });
  expect(dailyCapUsd("100000")).toEqual({ usd: 100_000, problem: null });
  for (const bad of ["-1", "abc", "1e3", "0x10", "12,50", "100000.01", "Infinity"]) {
    const parsed = dailyCapUsd(bad);
    expect(parsed.usd).toBeNull();
    expect(parsed.problem).toContain("VICBOT_DAILY_CAP");
  }
});

test("a client shows a missing cap field as absent, not as an off or empty guard", () => {
  const money = (n: number) => (n === 0 ? "$0" : `$${n.toFixed(2)}`);
  expect(dailyCapLines(undefined, money)).toEqual(["  Daily cap: not reported by this daemon"]);
  expect(capSummary(undefined, money)).toBeNull();

  const view: DailyCapView = { limitUsd: 5, problem: null, spentUsd: 4, recordedUsd: 4, heldUsd: 0, reservedUsd: 0, remainingUsd: 1, reached: false, resetsAt: 0, costUnknownRuns: 0, runningRuns: 0, truncated: false };
  expect(dailyCapLines(view, money)[0]).toContain("$4.00 of $5.00");
  expect(dailyCapLines({ ...view, reached: true }, money)[0]).toContain("reached");
  const truncated = dailyCapLines({ ...view, reached: true, truncated: true }, money);
  expect(truncated[0]).toContain("run scan incomplete");
  expect(truncated[1]).toContain("admits no new runs");
  const summary = capSummary({ ...view, reached: true, truncated: true }, money);
  expect(summary?.text).toContain("run scan incomplete");
  expect(summary?.note).toContain("admits no new runs");
  expect(summary?.bad).toBe(true);
  expect(dailyCapLines({ ...view, limitUsd: null }, money)[0]).toContain("off");
});

test("the guard counts today's recorded dollars and holds cost-unknown and in-flight runs", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_cap");
  s.putTask(t);
  s.putRun(run(t.id, { usage: usage({ cost: 1 }), reservedCostUsd: 2, endedAt: todayAt(12) }));
  s.putRun(run(t.id, { usage: usage(), usageCostReported: false, reservedCostUsd: 3, endedAt: todayAt(12) }));
  s.putRun(run(t.id, { usage: usage({ cost: 100 }), reservedCostUsd: 12, endedAt: todayAt(12, -1) }));
  s.putRun(run(t.id, { status: "running", outcome: null, endedAt: null, usage: usage({ cost: 0.5 }), reservedCostUsd: 1.5 }));

  const cap = dailyCapState(todayAt(13));
  expect(cap.limitUsd).toBe(5);
  expect(cap.recordedUsd).toBe(1);
  expect(cap.heldUsd).toBe(3);
  expect(cap.reservedUsd).toBe(1.5);
  expect(cap.spentUsd).toBe(5.5);
  expect(cap.reached).toBe(true);
  expect(cap.remainingUsd).toBe(0);
  expect(cap.costUnknownRuns).toBe(1);
  expect(cap.runningRuns).toBe(1);
  expect(cap.problem).toBeNull();

  const view = usageView(null, 100);
  expect(view.cap.spentUsd).toBe(5.5);
  expect(view.cap.reached).toBe(true);
});

test("a run that already reported more than its ceiling is not counted as cheaper", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_over");
  s.putTask(t);
  const live = run(t.id, { status: "running", outcome: null, endedAt: null, usage: usage({ cost: 2 }), reservedCostUsd: 0.5 });
  s.putRun(live);
  const running = dailyCapState(todayAt(13));
  expect(running.reservedUsd).toBe(2);
  expect(running.spentUsd).toBe(2);

  s.putRun({ ...live, status: "ended", outcome: "pass", endedAt: todayAt(13), usageCostReported: false });
  resetAdmissionState();
  const ended = dailyCapState(todayAt(13));
  expect(ended.recordedUsd).toBe(0);
  expect(ended.heldUsd).toBe(2);
  expect(ended.costUnknownRuns).toBe(1);
});

test("a legacy run without reporting flags holds its ceiling, not its incomplete dollars", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_legacy");
  s.putTask(t);
  s.putRun(run(t.id, { usage: usage({ cost: 0.1 }), usageReported: undefined, usageCostReported: undefined, reservedCostUsd: 1, endedAt: todayAt(12) }));
  const cap = dailyCapState(todayAt(13));
  expect(cap.recordedUsd).toBe(0);
  expect(cap.heldUsd).toBe(1);
  expect(cap.costUnknownRuns).toBe(1);
});

test("a run stopped before its harness started holds nothing", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_no_harness");
  s.putTask(t);
  s.putRun(run(t.id, { outcome: "cancelled", usageReported: false, usageCostReported: false, reservedCostUsd: 0, harnessStarted: false, endedAt: todayAt(12) }));
  const cap = dailyCapState(todayAt(13));
  expect(cap.spentUsd).toBe(0);
  expect(cap.heldUsd).toBe(0);
  expect(cap.costUnknownRuns).toBe(0);
  expect(cap.reached).toBe(false);
});

test("a no-harness row with reported dollars still counts them", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_contradiction");
  s.putTask(t);
  s.putRun(run(t.id, { outcome: "cancelled", usage: usage({ cost: 0.4 }), usageReported: false, usageCostReported: false, harnessStarted: false, reservedCostUsd: 0, endedAt: todayAt(12) }));
  const cap = dailyCapState(todayAt(13));
  expect(cap.recordedUsd).toBe(0.4);
  expect(cap.heldUsd).toBe(0);
  expect(cap.spentUsd).toBe(0.4);
  expect(cap.costUnknownRuns).toBe(0);
});

test("a truncated day scan refuses admission instead of admitting against an incomplete total", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_truncated");
  s.putTask(t);
  for (let i = 0; i < 3; i++) s.putRun(run(t.id, { usage: usage({ cost: 0.1 }), endedAt: todayAt(12) }));
  resetAdmissionState();
  const cap = dailyCapState(todayAt(13), 2);
  expect(cap.truncated).toBe(true);
  expect(cap.reached).toBe(true);
  expect(cap.remainingUsd).toBe(0);

  const admission = admitRun(t, "quick", { now: todayAt(13), limit: 2 });
  expect(admission.reserve).toBeNull();
  expect(admission.reason).toBe("daily-cap");
  expect(admission.detail).toContain("cannot verify");
});

test("an engine failure releases every admission hold the task owns", () => {
  process.env.VICBOT_DAILY_CAP = "2";
  const one = task("t_hold_one");
  const two = task("t_hold_two");
  const first = admitRun(one, "deep", { owner: one.id, now: todayAt(13) });
  expect(first.reserve).toMatchObject({ cost: 2 });
  expect(admitRun(two, "deep", { owner: two.id, now: todayAt(13) }).reason).toBe("daily-cap");

  releaseAdmissionsFor(two.id);
  expect(admitRun(two, "deep", { owner: two.id, now: todayAt(13) }).reserve).toBeNull();
  releaseAdmissionsFor(one.id);
  const after = admitRun(two, "deep", { owner: two.id, now: todayAt(13) });
  expect(after.reserve).toMatchObject({ cost: 2 });
  after.release();
});

test("a restart recomputes the day from a reopened database file", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cap-"));
  let reopened: Store | null = null;
  try {
    const first = new Store(join(dir, "vicbot.db"));
    useStore(first);
    const t = task("t_file");
    first.putTask(t);
    first.putRun(run(t.id, { usage: usage({ cost: 3 }), reservedCostUsd: 3, endedAt: todayAt(12) }));
    first.close();

    resetAdmissionState();
    reopened = new Store(join(dir, "vicbot.db"));
    useStore(reopened);
    const cap = dailyCapState(todayAt(13));
    expect(cap.recordedUsd).toBe(3);
    expect(cap.remainingUsd).toBe(2);
  } finally {
    reopened?.close();
    useStore(new Store(":memory:"));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an ended run with partly rejected usage keeps its ceiling as a hold", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_partial");
  s.putTask(t);
  s.putRun(
    run(t.id, {
      usage: usage({ cost: 0 }),
      usageIssues: ["cost was negative"],
      reservedCostUsd: 0.5,
      endedAt: todayAt(12),
    }),
  );
  const cap = dailyCapState(todayAt(13));
  expect(cap.recordedUsd).toBe(0);
  expect(cap.heldUsd).toBe(0.5);
  expect(cap.costUnknownRuns).toBe(1);
});

test("admission clamps the run ceiling to the daily remainder and holds it against a second turn", () => {
  process.env.VICBOT_DAILY_CAP = "2";
  const t = task("t_admit");
  const first = admitRun(t, "deep", { now: todayAt(13) });
  expect(first.reason).toBe("ok");
  expect(first.reserve).toMatchObject({ cost: 2 });

  const second = admitRun(t, "deep", { now: todayAt(13) });
  expect(second.reserve).toBeNull();
  expect(second.reason).toBe("daily-cap");
  expect(second.detail).toContain("daily spending guard");
  expect(second.detail).toContain("VICBOT_DAILY_CAP");

  first.release();
  const third = admitRun(t, "deep", { now: todayAt(13) });
  expect(third.reserve).toMatchObject({ cost: 2 });
  third.release();
  second.release();
});

test("two concurrent turns share a nonzero allowance and a third waits", () => {
  process.env.VICBOT_DAILY_CAP = "1";
  const now = todayAt(13);
  const one = admitRun(task("t_share_one"), "quick", { owner: "t_share_one", now });
  const two = admitRun(task("t_share_two"), "quick", { owner: "t_share_two", now });
  expect(one.reserve).toMatchObject({ cost: 0.5 });
  expect(two.reserve).toMatchObject({ cost: 0.5 });

  const three = admitRun(task("t_share_three"), "quick", { owner: "t_share_three", now });
  expect(three.reserve).toBeNull();
  one.release();
  const retry = admitRun(task("t_share_three"), "quick", { owner: "t_share_three", now });
  expect(retry.reserve).toMatchObject({ cost: 0.5 });
  two.release();
  retry.release();
});

test("a live admission hold does not expire while a long capture runs", () => {
  process.env.VICBOT_DAILY_CAP = "2";
  const t = task("t_long_capture");
  const first = admitRun(t, "deep", { owner: t.id, now: todayAt(10) });
  expect(first.reserve).toMatchObject({ cost: 2 });

  // Sixteen minutes later the capture is still running; the hold must not have aged out.
  const later = admitRun(task("t_other"), "quick", { owner: "t_other", now: todayAt(10) + 16 * 60_000 });
  expect(later.reserve).toBeNull();
  first.release();
});

test("a thrown start releases the admission for a direct caller", () => {
  process.env.VICBOT_DAILY_CAP = "2";
  const t = task("t_throw");
  const admission = admitRun(t, "deep", { owner: t.id, now: todayAt(13) });
  expect(admission.reserve).toMatchObject({ cost: 2 });

  expect(() =>
    withAdmission(admission, () => {
      throw new Error("capture setup failed");
    }),
  ).toThrow("capture setup failed");

  const after = admitRun(t, "deep", { owner: t.id, now: todayAt(13) });
  expect(after.reserve).toMatchObject({ cost: 2 });
  after.release();
});

test("a persisted run takes over its admission hold without double-counting", () => {
  process.env.VICBOT_DAILY_CAP = "3";
  const s = store();
  const t = task("t_transfer");
  s.putTask(t);
  const admission = admitRun(t, "deep", { owner: t.id, now: todayAt(13) });
  expect(admission.reserve).toMatchObject({ cost: 3 });
  s.putRun(
    run(t.id, {
      status: "running",
      outcome: null,
      endedAt: null,
      startedAt: todayAt(13),
      usage: usage({ cost: 0.5 }),
      reservedCostUsd: admission.reserve!.cost,
    }),
  );
  admission.release();
  resetAdmissionState(); // a new process has no in-memory ledger; the run row must carry the hold

  const cap = dailyCapState(todayAt(13));
  expect(cap.reservedUsd).toBe(3);
  expect(cap.spentUsd).toBe(3);
  expect(admitRun(t, "deep", { owner: t.id, now: todayAt(13) }).reason).toBe("daily-cap");
});

test("an admission clamped by the day becomes the run's own cost ceiling", () => {
  process.env.VICBOT_DAILY_CAP = "3";
  const s = store();
  const t = task("t_clamp");
  s.putTask(t);
  s.putRun(run(t.id, { usage: usage({ cost: 2.5 }), reservedCostUsd: 2.5, endedAt: todayAt(12) }));

  const admission = admitRun(t, "deep", { now: todayAt(13) });
  expect(admission.reserve).toMatchObject({ cost: 0.5 });
  const policy = policyFor("deep", "read", admission.reserve!);
  expect(policy.maxCost).toBe(0.5);
  admission.release();
});

test("an actual run stops at the daily clamp, not just at a static policy number", async () => {
  process.env.VICBOT_DAILY_CAP = "1";
  const s = store();
  const t = task("t_execute_cap", { harness: "cap-src" });
  s.putTask(t);
  s.putRun(run(t.id, { usage: usage({ cost: 0.75 }), reservedCostUsd: 0.75, endedAt: todayAt(12) }));

  const admission = admitRun(t, "quick", { now: todayAt(13) });
  expect(admission.reserve).toMatchObject({ cost: 0.25 });
  const policy = policyFor("quick", "read", admission.reserve!);
  const manifest = parseManifest({
    id: "cap-src",
    name: "cap source",
    protocol: "1.3",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["explore"],
    roles: ["worker", "verify"],
  });
  const fake: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({
        events: (async function* () {
          yield { kind: "usage" as const, input: 1, output: 1, cacheRead: 0, cost: 0.75 };
          yield { kind: "exit" as const, code: 0 };
        })(),
        sessionId: () => null,
        kill: () => {},
      }),
    },
    available: true,
    version: "t",
    problem: null,
  };
  const r = { ...run(t.id, { harness: "cap-src", reservedCostUsd: 0.25 }), attemptId: authorise(t) };
  const session = s.putSession({ id: "s_cap_exec", taskId: t.id, harness: "cap-src", nativeId: null, cwd: "/tmp", state: "live", lostReason: null, createdAt: Date.now(), usedAt: Date.now() });
  const ex = await execute(t, fake, r, { runId: r.id, cwd: "/tmp", system: null, prompt: "go", policy, resume: null, sessionDir: "/tmp/vicbot-cap-exec" }, policy, session);
  expect(ex.usage.cost).toBe(0.75);
  expect(ex.limit).toEqual({ reason: "cost", text: "the run reached its $0.25 cost ceiling" });
  admission.release();
});

test("a zero cap stops every run; an invalid value refuses admission with its problem", () => {
  process.env.VICBOT_DAILY_CAP = "0";
  const t = task("t_stop");
  const zero = admitRun(t, "quick", { now: todayAt(13) });
  expect(zero.reserve).toBeNull();
  expect(zero.reason).toBe("daily-cap");

  process.env.VICBOT_DAILY_CAP = "lots";
  resetAdmissionState();
  const bad = admitRun(t, "quick", { now: todayAt(13) });
  expect(bad.reserve).toBeNull();
  expect(bad.reason).toBe("daily-cap-config");
  expect(bad.detail).toContain("VICBOT_DAILY_CAP");
});

test("with no cap the task budget alone decides, and a used-up task still blocks first", () => {
  const t = task("t_budget");
  const admitted = admitRun(t, "deep", { now: todayAt(13) });
  expect(admitted.reserve).toMatchObject({ cost: 10 });
  admitted.release();

  const exhausted = admitRun(task("t_used", { used: { toolCalls: 0, minutes: 0, cost: 10 } }), "deep", { now: todayAt(13) });
  expect(exhausted.reserve).toBeNull();
  expect(exhausted.reason).toBe("task-budget");
});

test("the worker leaves work queued when the cap is reached and says why once", () => {
  process.env.VICBOT_DAILY_CAP = "1";
  const s = store();
  const t = task("t_wait");
  s.putTask(t);
  s.enqueue(t.id, "start", { initiator: "person" }, "cap-start");
  s.putRun(run(t.id, { usage: usage({ cost: 1 }), reservedCostUsd: 1, endedAt: todayAt(12) }));
  resetAdmissionState();

  // Another test file may have stopped the shared worker module; this is the public way back in.
  startWorker();
  try {
    tick();
    expect(s.task(t.id)?.status).toBe("queued");
    expect(s.pendingTasks()).toContain(t.id);
    const notices = () => s.events(t.id).filter((e) => e.event.kind === "notice" && e.event.text.includes("daily spending guard"));
    expect(notices().length).toBe(1);

    tick();
    expect(notices().length).toBe(1);
    expect(s.task(t.id)?.status).toBe("queued");
  } finally {
    stopWorker();
  }
});

test("the next local day clears today's spend, and a restart recomputes from persisted runs", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_roll");
  s.putTask(t);
  s.putRun(run(t.id, { usage: usage({ cost: 4 }), reservedCostUsd: 4, endedAt: todayAt(12) }));

  const today = dailyCapState(todayAt(13));
  expect(today.recordedUsd).toBe(4);
  expect(today.reached).toBe(false);

  resetAdmissionState();
  const afterRestart = dailyCapState(todayAt(13));
  expect(afterRestart.recordedUsd).toBe(4);
  expect(afterRestart.reached).toBe(false);

  const tomorrow = dailyCapState(todayAt(13) + DAY);
  expect(tomorrow.recordedUsd).toBe(0);
  expect(tomorrow.reached).toBe(false);
});

test("a run orphaned by a restart becomes a hold instead of disappearing", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_orphan");
  s.putTask(t);
  const live = run(t.id, { status: "running", outcome: null, endedAt: null, usage: usage({ cost: 0.25 }), reservedCostUsd: 4 });
  s.putRun(live);
  expect(dailyCapState(todayAt(13)).reached).toBe(false);

  // Boot ends a previous process's running rows as orphaned. The process may have died before its
  // last usage event, so the row keeps its admitted ceiling as a hold instead of trusting $0.25.
  s.putRun({ ...s.run(live.id)!, status: "ended", outcome: "orphaned", endedAt: todayAt(13) });
  resetAdmissionState();
  const after = dailyCapState(todayAt(13));
  expect(after.reservedUsd).toBe(0);
  expect(after.recordedUsd).toBe(0);
  expect(after.heldUsd).toBe(4);
  expect(after.costUnknownRuns).toBe(1);
  expect(after.reached).toBe(false);

  // A cost-silent orphan holds its ceiling, so a restart cannot erase the day's guard.
  s.putRun({ ...s.run(live.id)!, usageReported: false, usageCostReported: false });
  resetAdmissionState();
  const silent = dailyCapState(todayAt(13));
  expect(silent.heldUsd).toBe(4);
  expect(silent.costUnknownRuns).toBe(1);
});

test("the day scan reports when it hit its run cap", () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const s = store();
  const t = task("t_scan");
  s.putTask(t);
  for (let i = 0; i < 3; i++) s.putRun(run(t.id, { usage: usage({ cost: 0.1 }), endedAt: todayAt(12) }));
  expect(dailyCapState(todayAt(13), 2).truncated).toBe(true);
  expect(dailyCapState(todayAt(13), 10).truncated).toBe(false);
});
