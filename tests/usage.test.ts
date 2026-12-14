import { beforeEach, expect, test } from "bun:test";
import { authorise } from "./authorisation";
import { createPairCode, redeemPairCode } from "../src/auth";
import { execute, cleanUsage, USAGE_MAX_COST, USAGE_MAX_TOKENS } from "../src/engine/execute";
import { policyFor } from "../src/engine/policy";
import { parseManifest } from "../src/harness/manifest";
import { piFamilyParser } from "../src/harness/pi";
import type { Installed } from "../src/harness/registry";
import { routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import type { Run, Task, Usage, VEvent } from "../src/types";
import { usageView } from "../src/usage";

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: over.title ?? `Task ${id}`,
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
    rootId: over.rootId ?? id,
    parentId: over.parentId ?? null,
    depth: over.depth ?? 0,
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
    budget: { toolCalls: 30, minutes: 20, cost: 2 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

let runSeq = 0;
function run(taskId: string, over: Partial<Run> = {}): Run {
  runSeq += 1;
  return {
    id: `r_${runSeq}`,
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
    startedAt: NOW,
    endedAt: NOW,
    ...over,
  };
}

function usage(over: Partial<Usage> = {}): Usage {
  return { input: 0, output: 0, cacheRead: 0, cost: 0, ...over };
}

test("usage values are deltas and invalid values are rejected without touching valid ones", () => {
  const valid = cleanUsage({ input: 100, output: 20, cacheRead: 80, cost: 0.25 });
  expect(valid.usage).toEqual({ input: 100, output: 20, cacheRead: 80, cost: 0.25 });
  expect(valid.issues).toEqual([]);
  expect(valid.costKnown).toBe(true);

  const zero = cleanUsage({ input: 0, output: 0, cacheRead: 0, cost: 0 });
  expect(zero.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cost: 0 });
  expect(zero.issues).toEqual([]);
  expect(zero.costKnown).toBe(true);

  const missing = cleanUsage({ input: 5, output: 1, cacheRead: 0 });
  expect(missing.usage).toEqual({ input: 5, output: 1, cacheRead: 0, cost: 0 });
  expect(missing.issues).toEqual([]);
  expect(missing.costKnown).toBe(false);

  const explicitlyUnknown = cleanUsage({ input: 5, output: 1, cacheRead: 0, cost: 0, costReported: false });
  expect(explicitlyUnknown.issues).toEqual([]);
  expect(explicitlyUnknown.costKnown).toBe(false);

  const bad = cleanUsage({ input: -5, output: Number.NaN, cacheRead: Number.POSITIVE_INFINITY, cost: -0.25 });
  expect(bad.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cost: 0 });
  expect(bad.issues).toEqual(["input was negative", "output was not a finite number", "cacheRead was not a finite number", "cost was negative"]);
  expect(bad.costKnown).toBe(false);

  const huge = cleanUsage({ input: USAGE_MAX_TOKENS + 1, output: 0, cacheRead: 0, cost: USAGE_MAX_COST + 1 });
  expect(huge.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cost: 0 });
  expect(huge.issues).toEqual(["input was implausibly large", "cost was implausibly large"]);

  const stringy = cleanUsage({ input: "100" as unknown as number, output: 0, cacheRead: 0, cost: 0 });
  expect(stringy.usage.input).toBe(0);
  expect(stringy.issues).toEqual(["input was not a finite number"]);

  const missingButReported = cleanUsage({ input: 0, output: 0, cacheRead: 0, costReported: true });
  expect(missingButReported.issues).toEqual(["cost was marked reported but missing"]);
  expect(missingButReported.costKnown).toBe(false);
});

test("the pi adapter reports a present malformed cost so validation rejects it", () => {
  const parse = piFamilyParser(() => {});
  const piUsage = (usage: Record<string, unknown>) => {
    const events = parse({ type: "message_end", message: { role: "assistant", content: [], usage } });
    const event = events.find((e) => e.kind === "usage");
    if (!event || event.kind !== "usage") throw new Error("expected a usage event");
    return event;
  };

  const stringCost = piUsage({ input: 10, output: 5, cacheRead: 2, cost: { total: "1.25" } });
  expect(stringCost.costReported).toBe(true);
  expect(Number.isNaN(stringCost.cost)).toBe(true);

  const missingCost = piUsage({ input: 10, output: 5, cacheRead: 2 });
  expect(missingCost.costReported).toBe(false);

  const reportedCost = piUsage({ input: 10, output: 5, cacheRead: 2, cost: { total: 1.25 } });
  expect(reportedCost.costReported).toBe(true);
  expect(reportedCost.cost).toBe(1.25);
});

function fakeHarness(events: () => AsyncGenerator<VEvent>): Installed {
  const manifest = parseManifest({
    id: "src",
    name: "usage source",
    protocol: "1.3",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["explore"],
    roles: ["worker", "verify"],
  });
  return {
    manifest,
    adapter: { manifest, spawn: () => ({ events: events(), sessionId: () => null, kill: () => {} }) },
    available: true,
    version: "t",
    problem: null,
  };
}

async function executeOn(t: Task, r: Run, fake: Installed) {
  const store = db();
  const policy = policyFor("standard", "read", { toolCalls: 30, minutes: 5, cost: 1 });
  // A run without an attempt is not authorised: the executor may only use a permission, never mint one.
  const run = { ...r, attemptId: r.attemptId ?? authorise(t, NOW) };
  store.putRun(run);
  const session = store.putSession({ id: `s_${run.id}`, taskId: t.id, harness: "src", nativeId: null, cwd: "/tmp", state: "live", lostReason: null, createdAt: NOW, usedAt: NOW });
  return execute(t, fake, run, { runId: run.id, cwd: "/tmp", system: null, prompt: "go", policy, resume: null, sessionDir: "/tmp/s" }, policy, session);
}

test("execute sums usage deltas as they arrive and persists them before the run ends", async () => {
  const store = useStore(new Store(":memory:"));
  const t = task("t_exec");
  store.putTask(t);
  const r = run(t.id, { status: "running", outcome: null, endedAt: null, usage: usage(), usageReported: false, usageEvents: 0, usageCostReported: false });
  store.putRun(r);
  const fake = fakeHarness(async function* () {
    yield { kind: "usage", input: 10, output: 2, cacheRead: 1, cost: 0.01 };
    yield { kind: "usage", input: 5, output: 3, cacheRead: 0, cost: 0.02 };
    yield { kind: "exit", code: 0 };
  });
  const ex = await executeOn(t, r, fake);
  expect(ex.usage).toEqual({ input: 15, output: 5, cacheRead: 1, cost: 0.03 });
  expect(ex.usageEvents).toBe(2);
  expect(ex.usageIssues).toEqual([]);
  expect(ex.usageCostReported).toBe(true);
  expect(ex.limit).toBeNull();
  const persisted = store.run(r.id)!;
  expect(persisted.status).toBe("running");
  expect(persisted.usage).toEqual({ input: 15, output: 5, cacheRead: 1, cost: 0.03 });
  expect(persisted.usageReported).toBe(true);
  expect(persisted.usageEvents).toBe(2);
  expect(persisted.usageCostReported).toBe(true);
});

test("malformed usage stops the run instead of letting a rejected dollar amount pass the ceiling", async () => {
  const store = useStore(new Store(":memory:"));
  const t = task("t_bad_usage");
  store.putTask(t);
  const r = run(t.id, { status: "running", outcome: null, endedAt: null, usage: usage(), usageReported: false, usageEvents: 0, usageCostReported: false });
  store.putRun(r);
  const fake = fakeHarness(async function* () {
    yield { kind: "usage", input: -100, output: Number.NaN, cacheRead: Number.POSITIVE_INFINITY, cost: -1 };
    yield { kind: "usage", input: 1, output: 1, cacheRead: 0, cost: 0 };
    yield { kind: "exit", code: 0 };
  });
  const ex = await executeOn(t, r, fake);
  expect(ex.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cost: 0 });
  expect(ex.usageEvents).toBe(1);
  expect(ex.limit?.reason).toBe("usage");
  expect(ex.limit?.text).toContain("input was negative");
  expect(ex.usageCostReported).toBe(false);
  const persisted = store.run(r.id)!;
  expect(persisted.usageIssues).toEqual(["input was negative", "output was not a finite number", "cacheRead was not a finite number", "cost was negative"]);
  expect(store.events(t.id).filter((e) => e.event.kind === "usage").length).toBe(1);
});

test("a provider refusing the credentials stops the run as an auth limit", async () => {
  const store = useStore(new Store(":memory:"));
  const t = task("t_auth");
  store.putTask(t);
  const r = run(t.id, { status: "running", outcome: null, endedAt: null, usage: usage(), usageReported: false, usageEvents: 0, usageCostReported: false });
  store.putRun(r);
  const fake = fakeHarness(async function* () {
    yield { kind: "usage", input: 0, output: 0, cacheRead: 0, cost: 0 };
    yield { kind: "error", text: "403 jiji: API Key 所属分组已删除 (type=permission_error)" };
    yield { kind: "exit", code: 0 };
  });
  const ex = await executeOn(t, r, fake);
  expect(ex.limit?.reason).toBe("auth");
  expect(ex.limit?.text).toContain("permission_error");
});

test("an ordinary harness error is not an auth limit", async () => {
  const store = useStore(new Store(":memory:"));
  const t = task("t_err");
  store.putTask(t);
  const r = run(t.id, { status: "running", outcome: null, endedAt: null, usage: usage(), usageReported: false, usageEvents: 0, usageCostReported: false });
  store.putRun(r);
  const fake = fakeHarness(async function* () {
    yield { kind: "error", text: "context window exceeded" };
    yield { kind: "exit", code: 0 };
  });
  const ex = await executeOn(t, r, fake);
  expect(ex.limit).toBeNull();
});

test("tokens reported without dollars are cost-unknown, not free", async () => {
  const store = useStore(new Store(":memory:"));
  const t = task("t_cost_unknown");
  store.putTask(t);
  const r = run(t.id, { status: "running", outcome: null, endedAt: null, usage: usage(), usageReported: false, usageEvents: 0, usageCostReported: false });
  store.putRun(r);
  const fake = fakeHarness(async function* () {
    yield { kind: "usage", input: 10, output: 2, cacheRead: 0, cost: 0, costReported: false };
    yield { kind: "exit", code: 0 };
  });
  const ex = await executeOn(t, r, fake);
  expect(ex.usageEvents).toBe(1);
  expect(ex.usage.input).toBe(10);
  expect(ex.usage.cost).toBe(0);
  expect(ex.usageCostReported).toBe(false);
  expect(ex.limit).toBeNull();
  store.putRun({ ...store.run(r.id)!, status: "ended", endedAt: Date.now() });
  const view = usageView(t.id, 100);
  expect(view.allTime.input).toBe(10);
  expect(view.allTime.cost).toBe(0);
  expect(view.allTime.costUnknownRuns).toBe(1);
  expect(view.recent[0]?.costReported).toBe("none");
});

test("a harness that reports nothing is distinguishable from one that reports zero", async () => {
  const store = useStore(new Store(":memory:"));
  const t = task("t_silent");
  store.putTask(t);
  const r = run(t.id, { status: "running", outcome: null, endedAt: null, usage: usage(), usageReported: false, usageEvents: 0 });
  store.putRun(r);
  const manifest = parseManifest({
    id: "src",
    name: "silent source",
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
          yield { kind: "text" as const, text: "done" };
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
  const policy = policyFor("standard", "read", { toolCalls: 30, minutes: 5, cost: 1 });
  const session = store.putSession({ id: "s2", taskId: t.id, harness: "src", nativeId: null, cwd: "/tmp", state: "live", lostReason: null, createdAt: NOW, usedAt: NOW });
  const ex = await execute(t, fake, r, { runId: r.id, cwd: "/tmp", system: null, prompt: "go", policy, resume: null, sessionDir: "/tmp/s" }, policy, session);
  expect(ex.usageEvents).toBe(0);
  expect(ex.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cost: 0 });
});

test("the roll-up counts each run once at its root and separates reported, zero, missing and legacy usage", () => {
  const store = useStore(new Store(":memory:"));
  const root = task("t_root", { title: "Root conversation" });
  const child = task("t_child", { title: "Child part", rootId: "t_root", parentId: "t_root", depth: 1 });
  const other = task("t_other", { title: "Another conversation" });
  for (const t of [root, child, other]) store.putTask(t);

  store.putRun(run(root.id, { purpose: "work", usage: usage({ input: 100, output: 20, cacheRead: 80, cost: 0.5 }), startedAt: NOW - 2 * DAY, endedAt: NOW }));
  store.putRun(run(child.id, { purpose: "verify", usage: usage(), usageReported: true }));
  store.putRun(run(root.id, { purpose: "work", usage: usage(), usageReported: false, usageEvents: 0 }));
  store.putRun(run(root.id, { purpose: "work", usage: usage({ input: 10, output: 5, cost: 0.1 }), usageReported: undefined, usageEvents: undefined, usageIssues: undefined, usageCostReported: undefined }));
  store.putRun(run(other.id, { purpose: "work", usage: usage({ input: 1, output: 1, cost: 0.01 }), endedAt: NOW - 2 * DAY }));
  store.putRun(run(root.id, { purpose: "work", usage: usage({ input: 4, output: 1, cost: 0 }), usageCostReported: false }));
  store.putRun(run(root.id, { status: "running", outcome: null, endedAt: null, usage: usage({ input: 999, cost: 99 }), usageReported: true }));

  const view = usageView(null, 100);
  expect(view.today.runs).toBe(5);
  expect(view.today.input).toBe(114);
  expect(view.today.output).toBe(26);
  expect(view.today.cacheRead).toBe(80);
  expect(view.today.cost).toBe(0.6);
  expect(view.today.reportedRuns).toBe(3);
  expect(view.today.unreportedRuns).toBe(1);
  expect(view.today.unknownRuns).toBe(1);
  expect(view.today.costUnknownRuns).toBe(1);

  expect(view.allTime.runs).toBe(6);
  expect(view.allTime.input).toBe(115);
  expect(view.allTime.output).toBe(27);
  expect(view.allTime.cacheRead).toBe(80);
  expect(view.allTime.cost).toBe(0.61);
  expect(view.allTime.reportedRuns).toBe(4);
  expect(view.allTime.unreportedRuns).toBe(1);
  expect(view.allTime.unknownRuns).toBe(1);
  expect(view.allTime.costUnknownRuns).toBe(1);
  expect(view.allTime.partialRuns).toBe(0);
  expect(view.running).toBe(1);

  expect(view.roots).toBe(2);
  const rootRow = view.byRoot.find((r) => r.rootId === "t_root")!;
  expect(rootRow.title).toBe("Root conversation");
  expect(rootRow.runs).toBe(5);
  expect(rootRow.cost).toBe(0.6);
  expect(rootRow.unreportedRuns).toBe(1);
  expect(rootRow.unknownRuns).toBe(1);
  expect(rootRow.costUnknownRuns).toBe(1);
  const otherRow = view.byRoot.find((r) => r.rootId === "t_other")!;
  expect(otherRow.runs).toBe(1);
  expect(otherRow.cost).toBe(0.01);

  const scoped = usageView("t_root", 100);
  expect(scoped.scope).toEqual({ rootId: "t_root", title: "Root conversation" });
  expect(scoped.allTime.runs).toBe(5);
  expect(scoped.allTime.cost).toBe(0.6);
  expect(scoped.scannedRuns).toBe(6);
  expect(scoped.byRoot.map((r) => r.rootId)).toEqual(["t_root"]);
  expect(scoped.recent.every((r) => r.rootId === "t_root")).toBe(true);
  expect(scoped.recent.find((r) => r.purpose === "work" && r.usage.input === 4)?.costReported).toBe("none");
  expect(scoped.recent.find((r) => r.usage.input === 10)?.costReported).toBe("unknown");
});

test("review, chair, tune and interrupted runs are included; an interrupted silent run is unreported", () => {
  const store = useStore(new Store(":memory:"));
  const root = task("t_purposes", { title: "Purposes" });
  store.putTask(root);
  store.putRun(run(root.id, { purpose: "verify", usage: usage({ input: 4, output: 1, cost: 0.02 }) }));
  store.putRun(run(root.id, { purpose: "chair", usage: usage({ input: 5, output: 1, cost: 0.03 }) }));
  store.putRun(run(root.id, { purpose: "tune", usage: usage({ input: 6, output: 1, cost: 0.04 }) }));
  store.putRun(run(root.id, { purpose: "work", outcome: "interrupted", usage: usage({ input: 7, output: 1, cost: 0.01 }) }));
  store.putRun(run(root.id, { purpose: "work", outcome: "interrupted", usage: usage(), usageReported: false, usageEvents: 0 }));
  const view = usageView("t_purposes", 100);
  expect(view.allTime.runs).toBe(5);
  expect(view.allTime.cost).toBe(0.1);
  expect(view.allTime.unreportedRuns).toBe(1);
  expect(view.recent.map((r) => r.purpose).sort()).toEqual(["chair", "tune", "verify", "work", "work"]);
  expect(view.recent.find((r) => r.reported === "none")?.outcome).toBe("interrupted");
});

test("legacy poison and rejected values are marked partial instead of poisoning totals", () => {
  const store = useStore(new Store(":memory:"));
  const root = task("t_poison", { title: "Poison" });
  store.putTask(root);
  store.putRun(run(root.id, { usage: usage({ input: -5, output: Number.NaN, cacheRead: Number.POSITIVE_INFINITY, cost: -0.25 }), usageReported: undefined, usageEvents: undefined, usageIssues: undefined }));
  store.putRun(run(root.id, { usage: usage({ input: 10, output: 2, cost: 0.02 }), usageIssues: ["cost was negative"] }));
  const view = usageView(null, 100);
  expect(view.allTime.input).toBe(10);
  expect(view.allTime.output).toBe(2);
  expect(view.allTime.cacheRead).toBe(0);
  expect(view.allTime.cost).toBe(0.02);
  expect(view.allTime.unknownRuns).toBe(1);
  expect(view.allTime.partialRuns).toBe(2);
  expect(view.recent.find((r) => r.usage.input === -5)).toBeUndefined();
  expect(Number.isFinite(view.allTime.cost)).toBe(true);
});

test("the scan is bounded and the view says when older runs were left out", () => {
  const store = useStore(new Store(":memory:"));
  const root = task("t_limit");
  store.putTask(root);
  for (let i = 0; i < 3; i++) store.putRun(run(root.id, { usage: usage({ cost: 0.01 }), endedAt: NOW - i }));
  const view = usageView(null, 2);
  expect(view.scannedRuns).toBe(2);
  expect(view.allTime.runs).toBe(2);
  expect(view.runLimit).toBe(2);
  expect(view.truncated).toBe(true);
});

test("the usage API is readable by a notify device and 404s an unknown conversation", async () => {
  const store = useStore(new Store(":memory:"));
  const root = task("t_api", { title: "API spend" });
  store.putTask(root);
  store.putRun(run(root.id, { usage: usage({ input: 7, output: 3, cost: 0.04 }) }));
  const notify = redeemPairCode(createPairCode("notify").code, "phone").token;
  const remote = { requestIP: () => ({ address: "203.0.113.11" }) } as never;
  type Handler = (req: Request, server: never) => Promise<Response>;
  const r = routes() as unknown as Record<string, Handler | { GET?: Handler; POST?: Handler }>;
  const get = (path: string): Handler => {
    const route = r[path];
    return typeof route === "function" ? route : route!.GET!;
  };
  const req = (path: string, token = notify, params: Record<string, string> = {}) =>
    Object.assign(
      new Request(`http://127.0.0.1:7420${path}`, { headers: { host: "127.0.0.1:7420", authorization: `Bearer ${token}` } }),
      { params },
    );

  const all = await get("/v1/usage")(req("/v1/usage"), remote);
  expect(all.status).toBe(200);
  expect(all.headers.get("content-type")).toContain("application/json");
  const view = (await all.json()) as { allTime: { runs: number; cost: number } };
  expect(view.allTime.runs).toBe(1);
  expect(view.allTime.cost).toBe(0.04);

  const scoped = await get("/v1/tasks/:id/usage")(req(`/v1/tasks/${root.id}/usage`, notify, { id: root.id }), remote);
  expect(scoped.status).toBe(200);
  expect(((await scoped.json()) as { scope: { rootId: string } }).scope.rootId).toBe("t_api");

  const missing = await get("/v1/tasks/:id/usage")(req("/v1/tasks/nope/usage", notify, { id: "nope" }), remote);
  expect(missing.status).toBe(404);

  const meta = await get("/v1/meta")(req("/v1/meta"), remote);
  expect(meta.status).toBe(200);
  expect(((await meta.json()) as { capabilities: { usage: boolean } }).capabilities.usage).toBe(true);
});

test("the usage view carries the host-wide guard, off unless VICBOT_DAILY_CAP is set", () => {
  delete process.env.VICBOT_DAILY_CAP;
  const view = usageView(null, 100);
  expect(view.cap).toMatchObject({ limitUsd: null, problem: null, reached: false, spentUsd: 0, remainingUsd: null });
});
