import { beforeEach, expect, test } from "bun:test";
import { Store, db, useStore } from "../src/store";
import type { Run, Task } from "../src/types";
import { USAGE_REQUESTS_PAGE, usagePeriodStart, usageRequests } from "../src/usage";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function task(id: string, title: string, rootId = id): Task {
  return {
    id,
    title,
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
    status: "done",
    statusReason: null,
    rootId,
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
  } as unknown as Task;
}

let seq = 0;
function run(taskId: string, over: Partial<Run> = {}): Run {
  seq += 1;
  return {
    id: `r_${seq}`,
    taskId,
    harness: "pi",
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
  } as Run;
}

test("a window keeps a run by when it ended, which is when it was charged", () => {
  const s = db();
  s.putTask(task("t_a", "Long job"));
  // Started nine days ago, ended two days ago: inside a week by its bill, outside by its beginning.
  s.putRun(run("t_a", { id: "r_long", startedAt: NOW - 9 * DAY, endedAt: NOW - 2 * DAY, usage: { input: 10, output: 5, cacheRead: 0, cost: 1.5 } }));
  s.putRun(run("t_a", { id: "r_old", startedAt: NOW - 40 * DAY, endedAt: NOW - 39 * DAY, usage: { input: 10, output: 5, cacheRead: 0, cost: 9 } }));

  const week = usageRequests({ period: "week" });
  expect(week.rows.map((r) => r.id)).toEqual(["r_long"]);
  expect(week.totals.cost).toBe(1.5);
  expect(week.totals.input).toBe(10);

  // The window itself is a host-local calendar day boundary, not a rolling instant.
  const start = usagePeriodStart("week", NOW)!;
  const local = new Date(start);
  expect([local.getHours(), local.getMinutes(), local.getSeconds()]).toEqual([0, 0, 0]);
  expect(usagePeriodStart("all", NOW)).toBeNull();
});

test("a run in flight is listed and counts toward no total", () => {
  const s = db();
  s.putTask(task("t_b", "Running now"));
  s.putRun(run("t_b", { id: "r_done", usage: { input: 100, output: 20, cacheRead: 0, cost: 0.5 } }));
  s.putRun(run("t_b", { id: "r_live", status: "running", outcome: null, endedAt: null, usage: { input: 900, output: 300, cacheRead: 0, cost: 7 } }));

  const view = usageRequests({ period: "day" });
  expect(view.running).toBe(1);
  expect(view.rows.map((r) => r.id).sort()).toEqual(["r_done", "r_live"]);
  // Neither its tokens nor its dollars are in the window's totals, and it has no length yet.
  expect(view.totals.cost).toBe(0.5);
  expect(view.totals.input).toBe(100);
  expect(view.totals.runs).toBe(1);
  expect(view.rows.find((r) => r.id === "r_live")!.ms).toBeNull();
});

test("a capture that never started is not a request, but one that reported usage anyway is", () => {
  const s = db();
  s.putTask(task("t_c", "Capture trouble"));
  s.putRun(run("t_c", { id: "r_dead", outcome: "snapshot-failed", harnessStarted: false, usageReported: false, usage: { input: 0, output: 0, cacheRead: 0, cost: 0 } }));
  // Contradictory: marked as never started, yet it reported dollars. The record wins over the flag.
  s.putRun(run("t_c", { id: "r_odd", harnessStarted: false, usageReported: true, usage: { input: 3, output: 1, cacheRead: 0, cost: 0.2 } }));
  // A parked run has spent nothing and has no request to show.
  s.putRun(run("t_c", { id: "r_park", status: "parked", outcome: null, endedAt: null }));

  const view = usageRequests({ period: "day" });
  expect(view.rows.map((r) => r.id)).toEqual(["r_odd"]);
  expect(view.total).toBe(1);
  expect(view.totals.cost).toBe(0.2);
});

test("the totals describe the window, and the filters only narrow the table", () => {
  const s = db();
  s.putTask(task("t_d", "Mixed harnesses"));
  s.putRun(run("t_d", { id: "r_pi", harness: "pi", usage: { input: 100, output: 0, cacheRead: 0, cost: 1 } }));
  s.putRun(run("t_d", { id: "r_codex", harness: "codex", usage: { input: 200, output: 0, cacheRead: 0, cost: 2 } }));
  s.putRun(run("t_d", { id: "r_boom", harness: "pi", outcome: "auth", usage: { input: 0, output: 0, cacheRead: 0, cost: 0 } }));

  const all = usageRequests({ period: "day" });
  expect(all.totals.runs).toBe(3);
  expect(all.totals.cost).toBe(3);

  const only = usageRequests({ period: "day", harness: "pi" });
  expect(only.rows.map((r) => r.id).sort()).toEqual(["r_boom", "r_pi"]);
  expect(only.matched).toBe(2);
  expect(only.total).toBe(3);
  // A filtered table still reports what the window cost.
  expect(only.totals.cost).toBe(3);
});

test("the filter lists say what actually happened rather than guessing a vocabulary", () => {
  const s = db();
  s.putTask(task("t_e", "Outcomes"));
  s.putRun(run("t_e", { id: "r1", harness: "pi", outcome: "pass" }));
  s.putRun(run("t_e", { id: "r2", harness: "pi", outcome: "pass" }));
  s.putRun(run("t_e", { id: "r3", harness: "codex", outcome: "auth" }));

  const view = usageRequests({ period: "day" });
  expect(view.harnesses).toEqual(["codex", "pi"]);
  expect(view.outcomes).toEqual([
    { value: "pass", n: 2 },
    { value: "auth", n: 1 },
  ]);

  const auth = usageRequests({ period: "day", outcome: "auth" });
  expect(auth.rows.map((r) => r.id)).toEqual(["r3"]);
});

test("the table pages in one stable order, newest end first", () => {
  const s = db();
  s.putTask(task("t_f", "Many runs"));
  for (let i = 0; i < 5; i += 1) {
    s.putRun(run("t_f", { id: `r_${i}`, startedAt: NOW - (5 - i) * DAY, endedAt: NOW - (5 - i) * DAY }));
  }
  const first = usageRequests({ period: "all", limit: 2 });
  const second = usageRequests({ period: "all", limit: 2, offset: 2 });
  expect(first.rows.map((r) => r.id)).toEqual(["r_4", "r_3"]);
  expect(second.rows.map((r) => r.id)).toEqual(["r_2", "r_1"]);
  expect(first.limit).toBe(2);
  expect(first.matched).toBe(5);
  // The page size is not the "truncated" signal: this window was read whole.
  expect(first.truncated).toBe(false);
  expect(first.limit).toBe(2);
  expect(USAGE_REQUESTS_PAGE).toBe(50);
});

test("an unknown window is refused rather than quietly read as a day", () => {
  expect(() => usageRequests({ period: "year" })).toThrow(/period must be one of/);
  expect(() => usageRequests({ period: "day", limit: "lots" })).toThrow(/whole number/);
  // A period from the page arrives as a query string, so an empty one is the default, not an error.
  expect(usageRequests({ period: "" }).period).toBe("day");
});

test("tokens without dollars leave the cost a lower bound, and the row says so", () => {
  const s = db();
  s.putTask(task("t_g", "Subscription harness"));
  s.putRun(run("t_g", { id: "r_sub", harness: "codex", usageCostReported: false, usage: { input: 500, output: 100, cacheRead: 0, cost: 0 } }));
  const view = usageRequests({ period: "day" });
  expect(view.totals.input).toBe(500);
  expect(view.totals.cost).toBe(0);
  expect(view.totals.costUnknownRuns).toBe(1);
  expect(view.rows[0]!.costReported).toBe("none");
});

test("the search reaches the conversation, the harness and the model, without case mattering", () => {
  const s = db();
  s.putTask(task("t_h", "Nature Energy revision"));
  s.putTask(task("t_i", "Something else"));
  s.putRun(run("t_h", { id: "r_ne", harness: "pi", model: "claude-sonnet-5" }));
  s.putRun(run("t_i", { id: "r_other", harness: "codex", model: "gpt-5" }));

  expect(usageRequests({ period: "day", q: "nature" }).rows.map((r) => r.id)).toEqual(["r_ne"]);
  expect(usageRequests({ period: "day", q: "CLAUDE" }).rows.map((r) => r.id)).toEqual(["r_ne"]);
  expect(usageRequests({ period: "day", q: "codex" }).rows.map((r) => r.id)).toEqual(["r_other"]);
  expect(usageRequests({ period: "day", q: "nothing here" }).rows).toEqual([]);
});
