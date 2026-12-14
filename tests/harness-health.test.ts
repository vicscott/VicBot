import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorise } from "./authorisation";
import { execute } from "../src/engine/execute";
import { interrupted } from "../src/engine/live";
import { review } from "../src/engine/loop";
import { noHarnessHint, noHarnessReason, policyFor, selectHarness } from "../src/engine/policy";
import {
  harnessHealth,
  recordStartFailure,
  recordStartSuccess,
  resetHarnessHealth,
  START_COOLDOWN_MAX_MS,
  START_COOLDOWN_MS,
} from "../src/harness/health";
import { parseManifest } from "../src/harness/manifest";
import { available, reloadHarnesses, setHarnesses, type Installed } from "../src/harness/registry";
import type { HarnessRun } from "../src/harness/types";
import { routes } from "../src/server";
import { Store, useStore } from "../src/store";
import type { Run, Task, VEvent } from "../src/types";

const NOW = 1_700_000_000_000;

beforeEach(() => {
  useStore(new Store(":memory:"));
});

afterEach(() => {
  resetHarnessHealth();
  setHarnesses([]);
});

function harnessWith(id: string, spawn: () => HarnessRun, rank = 10): Installed {
  const manifest = parseManifest({
    id,
    name: id,
    protocol: "1.3",
    entry: { kind: "stdio", cmd: [process.execPath, "-e", ""] },
    probe: [],
    routes: ["explore"],
    roles: ["worker", "verify"],
    rank,
  });
  return { manifest, adapter: { manifest, spawn }, available: true, version: "test", problem: null };
}

function action(events: () => AsyncGenerator<VEvent>): HarnessRun {
  return { events: events(), sessionId: () => null, kill: () => {} };
}

function block(incarnation: object, at = Date.now()): void {
  for (let i = 0; i < 3; i++) recordStartFailure(incarnation, `failure ${i}`, at);
}

test("three consecutive start failures pause a harness and a failed trial doubles the pause", () => {
  const pi = {};
  recordStartFailure(pi, "first failure", NOW);
  expect(harnessHealth(pi, NOW).state).toBe("degraded");
  recordStartFailure(pi, "second failure", NOW + 1);
  expect(harnessHealth(pi, NOW + 1).failures).toBe(2);
  recordStartFailure(pi, "third failure", NOW + 2);

  const blocked = harnessHealth(pi, NOW + 2);
  expect(blocked.state).toBe("blocked");
  expect(blocked.problem).toBe("third failure");
  expect(blocked.retryAt).toBe(NOW + 2 + START_COOLDOWN_MS);
  expect(blocked.retryInMs).toBe(START_COOLDOWN_MS);

  expect(harnessHealth(pi, NOW + 2 + START_COOLDOWN_MS - 1).state).toBe("blocked");
  expect(harnessHealth(pi, NOW + 2 + START_COOLDOWN_MS).state).toBe("trial");

  recordStartFailure(pi, "trial failed", NOW + 2 + START_COOLDOWN_MS);
  const again = harnessHealth(pi, NOW + 2 + START_COOLDOWN_MS);
  expect(again.state).toBe("blocked");
  expect(again.retryInMs).toBe(START_COOLDOWN_MS * 2);
});

test("failures during an active pause count but do not extend it or advance the backoff", () => {
  const pi = {};
  block(pi, NOW);
  const first = harnessHealth(pi, NOW);
  expect(first.retryAt).toBe(NOW + START_COOLDOWN_MS);

  recordStartFailure(pi, "already-selected run failed", NOW + 10_000);
  const during = harnessHealth(pi, NOW + 10_000);
  expect(during.failures).toBe(4);
  expect(during.retryAt).toBe(first.retryAt);
  expect(during.problem).toBe("already-selected run failed");

  // The pause ends on schedule; the next failed trial is the one that doubles it.
  recordStartFailure(pi, "trial failed", NOW + START_COOLDOWN_MS);
  expect(harnessHealth(pi, NOW + START_COOLDOWN_MS).retryInMs).toBe(START_COOLDOWN_MS * 2);
});

test("the pause doubles on each failed trial and caps at ten minutes", () => {
  const pi = {};
  block(pi, NOW);
  let at = NOW;
  const waits: number[] = [];
  for (let i = 0; i < 7; i++) {
    const health = harnessHealth(pi, at);
    waits.push(health.retryInMs);
    expect(health.retryAt).not.toBeNull();
    at = health.retryAt!;
    recordStartFailure(pi, `trial ${i} failed`, at);
  }
  expect(waits).toEqual([30, 60, 120, 240, 480, 600, 600].map((seconds) => seconds * 1000));
  expect(harnessHealth(pi, at).retryInMs).toBe(START_COOLDOWN_MAX_MS);

  recordStartSuccess(pi);
  expect(harnessHealth(pi, at)).toEqual({ state: "ok", failures: 0, problem: null, retryAt: null, retryInMs: 0, lastFailureAt: null });
});

test("health belongs to the adapter incarnation, not the manifest id", () => {
  const old = harnessWith("pi", () => { throw new Error("unused"); });
  const fresh = harnessWith("pi", () => { throw new Error("unused"); });
  setHarnesses([fresh]);

  block(fresh);
  expect(harnessHealth(fresh).state).toBe("blocked");
  // An old in-flight adapter that finishes after a reload cannot unblock or poison the new one.
  recordStartSuccess(old);
  expect(harnessHealth(fresh).state).toBe("blocked");
  recordStartFailure(old, "old adapter failed after the reload");
  expect(harnessHealth(old).failures).toBe(1);
  expect(harnessHealth(fresh).failures).toBe(3);

  recordStartSuccess(fresh);
  expect(harnessHealth(fresh).state).toBe("ok");
  expect(harnessHealth(old).failures).toBe(1);
});

test("selection skips a paused harness, falls back, and retries it after the cooldown", () => {
  const pi = harnessWith("pi", () => { throw new Error("unused"); }, 10);
  const omp = harnessWith("omp", () => { throw new Error("unused"); }, 20);
  setHarnesses([pi, omp]);
  const opts = { route: "explore" as const, effort: "standard" as const, role: "worker" as const };
  recordStartFailure(pi, "boom", NOW);
  recordStartFailure(pi, "boom", NOW);
  expect(selectHarness(opts, NOW)?.manifest.id).toBe("pi");
  recordStartFailure(pi, "boom", NOW);

  expect(available(NOW).map((h) => h.manifest.id)).toEqual(["omp"]);
  expect(selectHarness(opts, NOW)?.manifest.id).toBe("omp");
  expect(available(NOW + START_COOLDOWN_MS).map((h) => h.manifest.id)).toContain("pi");
  expect(selectHarness(opts, NOW + START_COOLDOWN_MS)?.manifest.id).toBe("pi");
});

test("a designated paused harness is explained, never silently replaced", () => {
  const pi = harnessWith("pi", () => { throw new Error("unused"); }, 10);
  const omp = harnessWith("omp", () => { throw new Error("unused"); }, 20);
  setHarnesses([pi, omp]);
  block(pi);
  const opts = { route: "explore" as const, effort: "standard" as const, role: "worker" as const, designated: "pi" };

  expect(selectHarness(opts, NOW)).toBeNull();
  const why = noHarnessReason(opts, NOW);
  expect(why).toContain("@pi is paused after 3 start failures");
  expect(why).toContain("failure 2");
  expect(why).toContain("reload");
  expect(noHarnessHint(opts, NOW)).toContain("designate another harness");

  expect(selectHarness({ ...opts, designated: null }, NOW)?.manifest.id).toBe("omp");
});

test("a paused harness is named only when it could have served the request", () => {
  const pi = harnessWith("pi", () => { throw new Error("unused"); });
  setHarnesses([pi]);
  block(pi);
  const eligible = { route: "explore" as const, effort: "standard" as const, role: "worker" as const };
  expect(noHarnessReason(eligible, NOW)).toContain("pi");
  expect(noHarnessHint(eligible, NOW)).toContain("reload harnesses");

  const other = { route: "build" as const, effort: "standard" as const, role: "worker" as const };
  expect(noHarnessReason(other, NOW)).toBe("no available harness serves build/standard");
  expect(noHarnessHint(other, NOW)).toBeNull();
});

test("the meta view carries runtime health and keeps the pre-rename key", async () => {
  const pi = harnessWith("pi", () => { throw new Error("unused"); });
  setHarnesses([pi]);
  block(pi);
  type Handler = (req: Request, server: never) => Promise<Response>;
  const handler = routes()["/v1/meta"] as Handler;
  const server = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const response = await handler(new Request("http://127.0.0.1:7420/v1/meta", { headers: { host: "127.0.0.1:7420" } }), server);
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    harness: { id: string; available: boolean; probeAvailable: boolean; health: { state: string; failures: number } }[];
    harnesses: unknown[];
    mapping: Record<string, string | null>;
  };
  expect(body.harness).toHaveLength(1);
  expect(body.harness[0]).toMatchObject({ id: "pi", available: false, probeAvailable: true, health: { state: "blocked", failures: 3 } });
  expect(body.harnesses).toEqual(body.harness);
  expect(body.mapping["explore/standard"]).toBeNull();
});

test("a successful reload clears health and a failed build preserves it", async () => {
  const pi = harnessWith("pi", () => { throw new Error("unused"); });
  setHarnesses([pi]);
  block(pi);

  await expect(reloadHarnesses([], async () => { throw new Error("build failed"); })).rejects.toThrow("build failed");
  expect(harnessHealth(pi).state).toBe("blocked");

  await reloadHarnesses([], async () => []);
  expect(harnessHealth(pi).state).toBe("ok");
});

test("a reload publishes a new incarnation with a clean record", async () => {
  const old = harnessWith("pi", () => { throw new Error("unused"); });
  setHarnesses([old]);
  block(old);
  expect(harnessHealth(old).state).toBe("blocked");

  const fresh = harnessWith("pi", () => { throw new Error("unused"); });
  await reloadHarnesses([], async () => [fresh]);
  expect(harnessHealth(fresh).state).toBe("ok");

  recordStartFailure(fresh, "new one fails", NOW);
  recordStartSuccess(old);
  expect(harnessHealth(fresh).failures).toBe(1);
});

function task(id: string): Task {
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
    harness: "pi",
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
    createdAt: NOW,
    updatedAt: NOW,
  };
}

let runSeq = 0;
function run(taskId: string): Run {
  runSeq += 1;
  return {
    id: `r_health_${runSeq}`,
    taskId,
    harness: "pi",
    sessionId: null,
    purpose: "work",
    effort: "standard",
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
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "abc123abc123",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: NOW,
    endedAt: null,
  };
}

async function executeOn(t: Task, fake: Installed, cwd = "/tmp", minutes = 5) {
  const store = useStore(new Store(":memory:"));
  store.putTask(t);
  // The executor runs as an attempt or not at all: an idle harness is not a permission to use it.
  const r = { ...run(t.id), attemptId: authorise(t, NOW) };
  store.putRun(r);
  const policy = policyFor("standard", "read", { toolCalls: 30, minutes, cost: 1 });
  const session = store.putSession({ id: `s_${r.id}`, taskId: t.id, harness: fake.manifest.id, nativeId: null, cwd: "/tmp", state: "live", lostReason: null, createdAt: NOW, usedAt: NOW });
  return execute(t, fake, r, { runId: r.id, cwd, system: null, prompt: "go", policy, resume: null, sessionDir: "/tmp/s" }, policy, session);
}

test("execute records a thrown spawn as a start failure", async () => {
  const t = task("t_spawn");
  const fake = harnessWith("pi", () => {
    throw new Error("command vanished");
  });
  const ex = await executeOn(t, fake);
  expect(ex.spawnError).toBe("command vanished");
  expect(harnessHealth(fake).failures).toBe(1);
  expect(harnessHealth(fake).state).toBe("degraded");
});

test("a missing task directory is not blamed on the harness", async () => {
  const t = task("t_bad_cwd");
  const fake = harnessWith("pi", () => {
    throw new Error("ENOENT: no such file or directory");
  });
  const ex = await executeOn(t, fake, "/nonexistent-vicbot-task-directory");
  expect(ex.spawnError).toContain("ENOENT");
  expect(harnessHealth(fake).failures).toBe(0);
});

test("a broken startup pauses the harness; a meaningful event clears it", async () => {
  const t = task("t_startup");
  let mode: "broken" | "working" = "broken";
  const fake = harnessWith("pi", () =>
    action(async function* () {
      if (mode === "broken") {
        yield { kind: "error", text: "authentication expired" };
        yield { kind: "exit", code: 1 };
      } else {
        yield { kind: "session", id: "s_live", state: "live" };
        yield { kind: "exit", code: 0 };
      }
    }),
  );

  for (let i = 0; i < 3; i++) await executeOn(t, fake);
  const blocked = harnessHealth(fake);
  expect(blocked.state).toBe("blocked");
  expect(blocked.failures).toBe(3);
  expect(blocked.problem).toBe("authentication expired");

  mode = "working";
  await executeOn(t, fake);
  expect(harnessHealth(fake).state).toBe("ok");
});

test("a cancel with no live handle still keeps the harness out of the breaker", async () => {
  const cancelledTask = { ...task("t_cancel_status"), status: "cancelled" as const };
  const broken = harnessWith("pi", () =>
    action(async function* () {
      yield { kind: "error", text: "killed by cancellation" };
      yield { kind: "exit", code: 143 };
    }),
  );
  await executeOn(cancelledTask, broken);
  expect(interrupted.has(cancelledTask.id)).toBe(false);
  expect(harnessHealth(broken).failures).toBe(0);

  const refused = harnessWith("pi", () => {
    throw new Error("spawn refused");
  });
  await executeOn({ ...task("t_cancel_spawn"), status: "cancelled" as const }, refused);
  expect(harnessHealth(refused).failures).toBe(0);

  const late = harnessWith("pi", () =>
    action(async function* () {
      yield { kind: "session", id: "s_late", state: "live" };
      yield { kind: "exit", code: 0 };
    }),
  );
  block(late);
  // A cancelled task's late session event must not clear a genuine pause.
  const cancelledAgain = { ...task("t_cancel_late"), status: "cancelled" as const };
  await executeOn(cancelledAgain, late);
  expect(harnessHealth(late).state).toBe("blocked");
});

test("a cancelled task does not start a reviewer run", async () => {
  const store = useStore(new Store(":memory:"));
  const cancelledTask = { ...task("t_review_cancelled"), status: "cancelled" as const };
  store.putTask(cancelledTask);
  let spawned = 0;
  const reviewer = harnessWith("reviewer", () => {
    spawned += 1;
    throw new Error("the reviewer must not start");
  });
  setHarnesses([reviewer]);
  const outcome = await review(cancelledTask, { id: "review", kind: "judge", rubric: "check it" }, "the answer");
  expect(spawned).toBe(0);
  expect(outcome.blocked).toBe(false);
  expect(outcome.detail).toContain("cancelled");
});

test("a paused reviewer is explained with the pause remedy", async () => {
  const store = useStore(new Store(":memory:"));
  const waiting = task("t_review_paused");
  store.putTask(waiting);
  const reviewer = harnessWith("reviewer", () => {
    throw new Error("unused");
  });
  setHarnesses([reviewer]);
  block(reviewer);
  const outcome = await review(waiting, { id: "review", kind: "judge", rubric: "check it" }, "the answer");
  expect(outcome.blocked).toBe(true);
  expect(outcome.detail).toContain("no reviewer harness");
  expect(outcome.detail).toContain("paused");
  expect(outcome.detail).toContain("reload harnesses");
});

test("an inaccessible task directory is not blamed on the harness", async () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cwd-"));
  chmodSync(dir, 0o000);
  try {
    const fake = harnessWith("pi", () => {
      throw new Error("EACCES: permission denied, posix_spawn");
    });
    const ex = await executeOn(task("t_eacces_cwd"), fake, dir);
    expect(ex.spawnError).toContain("EACCES");
    expect(harnessHealth(fake).failures).toBe(0);
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a time-ceiling stop is not counted as a start failure", async () => {
  const slow = harnessWith("pi", () =>
    action(async function* () {
      await Bun.sleep(20);
      yield { kind: "error", text: "killed" };
      yield { kind: "exit", code: 143 };
    }),
  );
  const ex = await executeOn(task("t_time_limit"), slow, "/tmp", 0);
  expect(ex.limit?.reason).toBe("time");
  expect(harnessHealth(slow).failures).toBe(0);
});

test("a deliberate cancellation or a clean empty exit is not a start failure", async () => {
  const cancelled = task("t_cancel");
  interrupted.add(cancelled.id);
  const broken = harnessWith("pi", () =>
    action(async function* () {
      yield { kind: "error", text: "killed" };
      yield { kind: "exit", code: 143 };
    }),
  );
  await executeOn(cancelled, broken);
  interrupted.delete(cancelled.id);
  expect(harnessHealth(broken).failures).toBe(0);

  const clean = task("t_clean");
  const quiet = harnessWith("pi", () =>
    action(async function* () {
      yield { kind: "exit", code: 0 };
    }),
  );
  await executeOn(clean, quiet);
  expect(harnessHealth(quiet).failures).toBe(0);
});
