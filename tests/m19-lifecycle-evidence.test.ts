import { afterEach, beforeEach, expect, test } from "bun:test";
import { BOUNDS } from "../src/config";
import { charge } from "../src/engine/budget";
import { execute } from "../src/engine/execute";
import { killRun, live } from "../src/engine/live";
import { policyFor } from "../src/engine/policy";
import { resetAdmissionState } from "../src/engine/spend";
import { parseManifest } from "../src/harness/manifest";
import type { Installed } from "../src/harness/registry";
import { Store, db, useStore } from "../src/store";
import type { Run, Task, VEvent } from "../src/types";
import { dailyCapState } from "../src/usage";
import { authorise } from "./authorisation";

/**
 * The executor's lifecycle at its two boundaries: a harness that reported `exit`, and one that did not.
 *
 * The rule these cases pin (execute.ts): an explicit `exit` event is the only proof that a harness ended.
 * Anything else — a thrown stream, a stream that simply ends, a failure in the first write after the
 * spawn — must ask the harness to stop exactly once, *before* the handle is released, without masking the
 * original error, and without touching a newer run's handle for the same task. A stop request is a local
 * fact: it says the adapter was asked to terminate, not that the provider stopped billing.
 *
 * The last two cases are ledger baselines, unchanged by this fix: they record how a cut-short report and
 * a cost-silent report are charged. They are measurements of other code (`loop.ts:1140`, `usage.ts`), and
 * this file does not claim they are correct.
 */

beforeEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
  useStore(new Store(":memory:"));
  resetAdmissionState();
  for (const key of [...live.keys()]) live.delete(key);
});

afterEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
  resetAdmissionState();
  for (const key of [...live.keys()]) live.delete(key);
});

function task(id = "t_life", over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    title: id,
    goal: "Do the thing",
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
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "m19-stream",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 20, minutes: 5, cost: 2 },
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

function runRow(taskId: string, reservedCostUsd: number): Run {
  return {
    id: `r_${Math.random().toString(36).slice(2, 10)}`,
    taskId,
    harness: "m19-stream",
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
    startedAt: Date.now(),
    endedAt: null,
  };
}

const MANIFEST = parseManifest({
  id: "m19-stream",
  name: "m19 stream fixture",
  protocol: "1.3",
  entry: { kind: "stdio", cmd: ["true"] },
  probe: [],
  routes: ["explore"],
  roles: ["worker", "verify"],
});

interface Fixture {
  installed: Installed;
  kills: { n: number };
  /** Resolves when the adapter is asked to stop: a generator can use it the way a CLI exits. */
  stop: () => void;
  /** Resolves the generator without a stop, for a stream that simply ends. */
  finish: () => void;
  /** `live.size` at each kill, to prove the handle was released *after* the stop request. */
  liveAtKill: number[];
  /** What the adapter's `kill()` does beyond counting. */
  onKill?: () => void;
}

function harness(events: (ctx: { stop: Promise<void>; done: Promise<void> }) => AsyncGenerator<VEvent>, wire: (fixture: Fixture) => void = () => {}): Fixture {
  const kills = { n: 0 };
  const liveAtKill: number[] = [];
  let releaseStop: () => void = () => {};
  let releaseDone: () => void = () => {};
  const stop = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  const done = new Promise<void>((resolve) => {
    releaseDone = resolve;
  });
  const fixture: Fixture = {
    kills,
    liveAtKill,
    stop: releaseStop,
    finish: releaseDone,
    installed: {
      manifest: MANIFEST,
      adapter: {
        manifest: MANIFEST,
        spawn: () => ({
          events: events({ stop, done }),
          sessionId: () => null,
          kill: () => {
            kills.n += 1;
            liveAtKill.push(live.size);
            fixture.onKill?.();
            releaseStop();
          },
        }),
      },
      available: true,
      version: "fixture",
      problem: null,
    },
  };
  wire(fixture);
  return fixture;
}

function prepare(id: string, fixture: Fixture, over: Partial<Run> = {}) {
  const store = db();
  const root = task(id);
  store.putTask(root);
  const reserve = { ...BOUNDS.quick };
  const policy = policyFor("quick", "read", reserve);
  const run = { ...runRow(root.id, reserve.cost), ...over };
  const attemptId = authorise(root);
  const session = store.putSession({ id: `s_${id}`, taskId: root.id, harness: "m19-stream", nativeId: null, cwd: "/tmp", state: "live", lostReason: null, createdAt: Date.now(), usedAt: Date.now() });
  const promise = execute(
    root,
    fixture.installed,
    { ...run, attemptId },
    { runId: run.id, cwd: "/tmp", system: null, prompt: "go", policy, resume: null, sessionDir: "/tmp/m19-lifecycle" },
    policy,
    session,
  );
  return { root, reserve, run, policy, promise };
}

async function runOnce(id: string, fixture: Fixture, over: Partial<Run> = {}) {
  const prepared = prepare(id, fixture, over);
  const ex = await prepared.promise;
  return { ...prepared, ex };
}

async function until(what: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!what() && Date.now() < deadline) await Bun.sleep(5);
  if (!what()) throw new Error("the condition never held");
}

const sessionEvent = { kind: "session", id: "s1", state: "live" } as VEvent;

// ------------------------------------------------------------------------------------------------
// 1. A thrown stream: stop once, before the handle is released.
// ------------------------------------------------------------------------------------------------
test("a stream failure asks the harness to stop once, before the handle is released", async () => {
  const fixture = harness(async function* () {
    yield sessionEvent;
    yield { kind: "usage", input: 1000, output: 100, cacheRead: 0, cost: 0.2, costReported: true, model: "fixture" } as VEvent;
    throw new Error("stream broke");
  });

  const { root, run, ex } = await runOnce("t_life", fixture);

  expect(fixture.kills.n).toBe(1);
  // The stop request happened while the handle was still registered, not after it was forgotten.
  expect(fixture.liveAtKill).toEqual([1]);
  expect(live.has(root.id)).toBe(false);
  expect(killRun(root.id)).toBe(false);
  // Cost semantics are untouched: what the harness reported before the break is kept as reported.
  expect(ex.usage.cost).toBeCloseTo(0.2, 6);
  expect(db().run(run.id)!.usageReported).toBe(true);
});

// ------------------------------------------------------------------------------------------------
// 2. Same-task re-entry: the old turn must not delete a newer handle.
// ------------------------------------------------------------------------------------------------
test("a newer run for the same task keeps its handle when the old turn cleans up", async () => {
  const fixture = harness(async function* (ctx) {
    yield sessionEvent;
    await ctx.done;
    yield { kind: "exit", code: 0 } as VEvent;
  });

  const { root, promise } = prepare("t_life", fixture);
  await until(() => live.has(root.id));
  // A re-entrant start for the same task would replace the slot's owner; the old cleanup must not delete it.
  const newer = { events: (async function* () {})(), sessionId: () => null, kill: () => {} };
  live.set(root.id, newer);
  fixture.finish();
  await promise;

  expect(live.get(root.id)).toBe(newer);
  expect(fixture.kills.n).toBe(0);
  live.delete(root.id);
});

// ------------------------------------------------------------------------------------------------
// 3. A real child process: stopped, and its exit awaited.
// ------------------------------------------------------------------------------------------------
test("the real process behind a failed run is stopped, and its exit is awaited", async () => {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
  const fixture = harness(
    async function* () {
      yield sessionEvent;
      yield { kind: "usage", input: 100, output: 10, cacheRead: 0, cost: 0.1, costReported: true } as VEvent;
      throw new Error("stream broke");
    },
    (self) => {
      self.onKill = () => child.kill("SIGTERM");
    },
  );
  try {
    const { root } = await runOnce("t_life", fixture);
    expect(fixture.kills.n).toBe(1);
    // A stop request is not proof of a stop: wait for the process itself, with a bound.
    const code = await Promise.race([child.exited, Bun.sleep(5_000).then(() => "timeout" as const)]);
    expect(code).not.toBe("timeout");
    expect(code).toBe(143); // 128 + SIGTERM: the process ended because it was told to
    expect(child.signalCode).toBe("SIGTERM");
    // Not merely reaped: the pid no longer answers.
    expect(() => process.kill(child.pid, 0)).toThrow();
    expect(live.has(root.id)).toBe(false);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});

// ------------------------------------------------------------------------------------------------
// 4. A normal exit is never killed.
// ------------------------------------------------------------------------------------------------
test("a run that reported its own exit is not stopped again", async () => {
  const fixture = harness(async function* () {
    yield sessionEvent;
    yield { kind: "usage", input: 10, output: 5, cacheRead: 0, cost: 0.05, costReported: true } as VEvent;
    yield { kind: "exit", code: 0 } as VEvent;
  });
  const { root, ex } = await runOnce("t_life", fixture);
  expect(ex.exitCode).toBe(0);
  expect(fixture.kills.n).toBe(0);
  expect(live.has(root.id)).toBe(false);
});

// ------------------------------------------------------------------------------------------------
// 5. A stream that ends without an exit is not a clean stop.
// ------------------------------------------------------------------------------------------------
test("a stream that ends without an exit event is still stopped", async () => {
  const fixture = harness(async function* () {
    yield sessionEvent;
    yield { kind: "text", text: "partial" } as VEvent;
  });
  const { root, ex } = await runOnce("t_life", fixture);
  expect(ex.exitCode).toBeNull();
  expect(fixture.kills.n).toBe(1);
  expect(live.has(root.id)).toBe(false);
});

// ------------------------------------------------------------------------------------------------
// 6. An existing stop path (the cost ceiling) kills once, not twice.
// ------------------------------------------------------------------------------------------------
test("a cost-ceiling stop kills once, and the cleanup does not repeat it", async () => {
  const fixture = harness(async function* (ctx) {
    yield sessionEvent;
    yield { kind: "usage", input: 9000, output: 900, cacheRead: 0, cost: 0.75, costReported: true } as VEvent;
    await ctx.stop;
    yield { kind: "exit", code: null } as VEvent;
  });
  const { ex } = await runOnce("t_life", fixture);
  expect(ex.limit?.reason).toBe("cost");
  expect(ex.usage.cost).toBeCloseTo(0.75, 6);
  expect(fixture.kills.n).toBe(1);
});

// ------------------------------------------------------------------------------------------------
// 7. A failure in the first write after the spawn.
// ------------------------------------------------------------------------------------------------
test("a failure in the first write after the spawn stops the harness and keeps the original error", async () => {
  const fixture = harness(async function* () {
    yield sessionEvent;
  });
  const { root, promise } = prepare("t_life", fixture);
  // The run cannot be marked running: the very next write after `live.set` fails.
  db().db.exec("PRAGMA query_only = 1");
  try {
    await expect(promise).rejects.toThrow();
  } finally {
    db().db.exec("PRAGMA query_only = 0");
  }
  expect(fixture.kills.n).toBe(1);
  expect(live.has(root.id)).toBe(false);
});

// ------------------------------------------------------------------------------------------------
// 8. A kill that throws.
// ------------------------------------------------------------------------------------------------
test("a kill that throws is recorded, never replaces the failure, and still releases the handle", async () => {
  const fixture = harness(
    async function* () {
      yield sessionEvent;
      throw new Error("stream broke");
    },
    (self) => {
      self.onKill = () => {
        throw new Error("kill failed");
      };
    },
  );
  const { root, ex } = await runOnce("t_life", fixture);
  const texts = db()
    .events(root.id)
    .map((stored) => String((stored.event as { text?: string }).text ?? ""));
  expect(texts.some((text) => text.includes("harness stream failed: stream broke"))).toBe(true);
  expect(texts.some((text) => text.includes("could not stop m19-stream: kill failed"))).toBe(true);
  expect(live.has(root.id)).toBe(false);
  expect(ex.limit).toBeNull();
});

// ------------------------------------------------------------------------------------------------
// 9. Repeated cancel.
// ------------------------------------------------------------------------------------------------
test("a second cancel finds no handle, and the run was stopped once", async () => {
  const fixture = harness(async function* (ctx) {
    yield sessionEvent;
    await ctx.stop;
    yield { kind: "exit", code: null } as VEvent;
  });
  const { root, promise } = prepare("t_life", fixture);
  await until(() => live.has(root.id));
  expect(killRun(root.id)).toBe(true);
  await promise;
  expect(fixture.kills.n).toBe(1);
  expect(killRun(root.id)).toBe(false);
  expect(fixture.kills.n).toBe(1);
});

// ------------------------------------------------------------------------------------------------
// Ledger baselines (unchanged by this fix).
// ------------------------------------------------------------------------------------------------
test("a report cut short by the failure is final in both ledgers, with no ceiling hold", async () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const fixture = harness(async function* () {
    yield { kind: "session", id: "s1", state: "live" } as VEvent;
    yield { kind: "usage", input: 1000, output: 100, cacheRead: 0, cost: 0.2, costReported: true } as VEvent;
    yield { kind: "usage", input: 500, output: 50, cacheRead: 0, cost: 0.05, costReported: true } as VEvent;
    throw new Error("stream broke");
  });

  const { root, run, reserve, ex } = await runOnce("t_life", fixture);
  const store = db();
  // The loop's own charge, quoted: loop.ts:1140 charges the root `ex.usage.cost`, not the ceiling.
  store.patchTask(root.id, { used: charge(store.task(root.id)!, { toolCalls: ex.toolCalls, minutes: ex.minutes, cost: ex.usage.cost }) });
  store.putRun({ ...store.run(run.id)!, status: "ended", outcome: "ran", endedAt: Date.now(), billedAt: Date.now() } as Run);

  const cap = dailyCapState();
  expect(store.task(root.id)!.used.cost).toBeCloseTo(0.25, 6);
  expect(cap.recordedUsd).toBeCloseTo(0.25, 6);
  // The day takes the partial report at face value: no hold for the calls the executor may still make.
  expect(cap.heldUsd).toBe(0);
  expect(cap.reservedUsd).toBe(0);
  expect(reserve.cost).toBeGreaterThan(0.25);
});

test("a cost-silent run charges the root nothing while the day holds its whole ceiling", async () => {
  process.env.VICBOT_DAILY_CAP = "5";
  const fixture = harness(async function* () {
    yield { kind: "session", id: "s1", state: "live" } as VEvent;
    yield { kind: "usage", input: 9000, output: 900, cacheRead: 0, cost: 0, costReported: false } as VEvent;
    yield { kind: "exit", code: 0 } as VEvent;
  });

  const { root, run, reserve, ex } = await runOnce("t_life", fixture);
  const store = db();
  store.patchTask(root.id, { used: charge(store.task(root.id)!, { toolCalls: ex.toolCalls, minutes: ex.minutes, cost: ex.usage.cost }) });
  store.putRun({ ...store.run(run.id)!, status: "ended", outcome: "ran", endedAt: Date.now(), billedAt: Date.now() } as Run);

  const cap = dailyCapState();
  // The root budget learns nothing: a harness that reports tokens but no dollars spends nothing here.
  expect(store.task(root.id)!.used.cost).toBe(0);
  // The day guard is the only ledger that keeps a ceiling for it.
  expect(cap.recordedUsd).toBe(0);
  expect(cap.heldUsd).toBeCloseTo(reserve.cost, 6);
  expect(cap.costUnknownRuns).toBe(1);
});

// ------------------------------------------------------------------------------------------------
// The abnormal completion the loop refuses on: a broken stream is marked, a clean exit is not.
// ------------------------------------------------------------------------------------------------
test("a broken stream is reported as an abnormal completion, and a clean exit is not", async () => {
  const broken = harness(async function* () {
    yield { kind: "session", id: "s1", state: "live" } as VEvent;
    yield { kind: "text", text: 'half an answer <verdict>{"decision":"pass","reason":"fixture"}</verdict>' } as VEvent;
    throw new Error("stream broke");
  });
  const { ex } = await runOnce("t_life", broken);
  // The text stays on the result — `execute` does not rewrite what the harness said — but it is marked
  // incomplete, and that is the fact the loop refuses to read a verdict from (`loop.ts`, the
  // `streamBroken` branch). Nothing here delivered it.
  expect(ex.streamBroken).toBe(true);
  expect(ex.limit).toBeNull();
  expect(ex.refused).toBeNull();
  expect(ex.final).toContain("half an answer");

  // The same adapter shape that reports its own exit is not marked, so the refusal cannot swallow a
  // normal finish.
  const clean = harness(async function* () {
    yield { kind: "session", id: "s1", state: "live" } as VEvent;
    yield { kind: "text", text: "a complete answer" } as VEvent;
    yield { kind: "exit", code: 0 } as VEvent;
  });
  const { ex: finished } = await runOnce("t_life_clean", clean);
  expect(finished.streamBroken).toBe(false);
  expect(finished.exitCode).toBe(0);
});
