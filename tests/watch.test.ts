import { beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { routes } from "../src/server";
import { seedTemplates } from "../src/templates";
import { createTask } from "../src/engine/create";
import {
  createWatch,
  diffWatchRuns,
  formatAt,
  nextAt,
  parseAt,
  parseWeekday,
  pauseWatch,
  removeWatch,
  resumeWatch,
  setWatchDelivery,
  watchBaseline,
  watchBaselineExtra,
  watchChange,
  watchSourceMemory,
  watchTick,
  WATCH_BASELINE_CHARS,
  WATCH_GOAL_CHARS,
} from "../src/watch";
import type { Task, Watch, WatchView } from "../src/types";

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
});

const local = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m, d, h, min, 0, 0).getTime();

function withTelegram<T>(chats: string | null, fn: () => T): T {
  const token = process.env.VICBOT_TELEGRAM_TOKEN;
  const allow = process.env.VICBOT_TELEGRAM_CHATS;
  try {
    if (chats === null) {
      delete process.env.VICBOT_TELEGRAM_TOKEN;
      delete process.env.VICBOT_TELEGRAM_CHATS;
    } else {
      process.env.VICBOT_TELEGRAM_TOKEN = "TEST";
      process.env.VICBOT_TELEGRAM_CHATS = chats;
    }
    return fn();
  } finally {
    if (token === undefined) delete process.env.VICBOT_TELEGRAM_TOKEN;
    else process.env.VICBOT_TELEGRAM_TOKEN = token;
    if (allow === undefined) delete process.env.VICBOT_TELEGRAM_CHATS;
    else process.env.VICBOT_TELEGRAM_CHATS = allow;
  }
}

test("watch times are host-local wall clock, strictly in the future", () => {
  expect(parseAt("09:05")).toBe(545);
  expect(parseAt("9:05")).toBe(545);
  expect(() => parseAt("24:00")).toThrow();
  expect(() => parseAt("9:5")).toThrow();
  expect(formatAt(545)).toBe("09:05");
  expect(parseWeekday("Monday")).toBe(1);
  expect(parseWeekday("mon")).toBe(1);
  expect(parseWeekday(0)).toBe(0);
  expect(() => parseWeekday("funday")).toThrow();

  const morning = local(2026, 10, 27, 8, 0); // Friday
  expect(nextAt(morning, "daily", 540, null)).toBe(local(2026, 10, 27, 9, 0));
  expect(nextAt(morning, "weekly", 540, 5)).toBe(local(2026, 10, 27, 9, 0));
  expect(nextAt(morning, "weekly", 540, 1)).toBe(local(2026, 10, 30, 9, 0)); // Monday
  const after = local(2026, 10, 27, 10, 0);
  expect(nextAt(after, "daily", 540, null)).toBe(local(2026, 10, 28, 9, 0));
  expect(nextAt(after, "weekly", 540, 5)).toBe(local(2026, 11, 4, 9, 0));
});

test("a watch validates its goal and schedule", () => {
  const w = createWatch({ goal: "  What changed in the ABCD cohort?  ", cadence: "weekly", at: "09:00", weekday: "Monday" });
  expect(w.goal).toBe("What changed in the ABCD cohort?");
  expect(w.cadence).toBe("weekly");
  expect(w.weekday).toBe(1);
  expect(w.nextAt).toBeGreaterThan(Date.now());
  expect(w.status).toBe("armed");
  expect(() => createWatch({ goal: "x", cadence: "daily", at: "25:00" })).toThrow("HH:MM");
  expect(() => createWatch({ goal: "x".repeat(WATCH_GOAL_CHARS + 1), cadence: "daily", at: "09:00" })).toThrow("longer");
  expect(() => createWatch({ goal: "", cadence: "daily", at: "09:00" })).toThrow("goal");
});

test("watch delivery is opt-in, validated and needs a configured Telegram bridge", () => {
  withTelegram(null, () => {
    const plain = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00" });
    expect(plain.delivery).toBe("none");
    expect(() => createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00", delivery: "email" })).toThrow("delivery");
    expect(() => createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00", delivery: "telegram" })).toThrow("not configured");
  });
  // A group/channel id is negative; it is not a private-chat destination.
  withTelegram("-100123", () => {
    expect(() => createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00", delivery: "telegram" })).toThrow("not configured");
  });
  withTelegram("42", () => {
    const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00", delivery: "telegram" });
    expect(w.delivery).toBe("telegram");
    expect(setWatchDelivery(w.id, "none")!.delivery).toBe("none");
    expect(setWatchDelivery(w.id, "telegram")!.delivery).toBe("telegram");
    expect(() => setWatchDelivery(w.id, "push")).toThrow("delivery");
  });
});

test("a legacy watch row without a delivery column migrates to Home only", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-watch-migrate-"));
  const path = join(dir, "vicbot.db");
  try {
    const old = new Database(path, { create: true, strict: true });
    old.exec(
      "CREATE TABLE watches (id INTEGER PRIMARY KEY AUTOINCREMENT, goal TEXT NOT NULL, cadence TEXT NOT NULL, at_minute INTEGER NOT NULL, weekday INTEGER, status TEXT NOT NULL DEFAULT 'armed', next_at INTEGER NOT NULL, last_run_at INTEGER, last_task_id TEXT, last_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    );
    old.exec("INSERT INTO watches (goal, cadence, at_minute, weekday, status, next_at, created_at, updated_at) VALUES ('Old watch', 'daily', 540, NULL, 'armed', 1, 1, 1)");
    old.close();
    const store = new Store(path);
    try {
      expect(store.watches()[0]!.delivery).toBe("none");
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a due watch fires once and starts a fresh deep, web-capable task", () => {
  const now = Date.now();
  const w = createWatch({ goal: "Check the policy effect", cadence: "daily", at: "09:00" });
  db().patchWatch(w.id, { nextAt: now - 1000 });
  expect(watchTick(now)).toBe(1);
  const fired = db().watch(w.id)!;
  expect(fired.nextAt).toBeGreaterThan(now);
  expect(fired.lastRunAt).toBe(now);
  expect(fired.lastTaskId).not.toBeNull();
  const task = db().task(fired.lastTaskId!)!;
  expect(task).toMatchObject({ route: "explore", effort: "deep", web: true, shape: "single", parentId: null, meta: { watch: String(w.id) } });
  expect(task.meta.research).toBeUndefined();
  expect(task.goal).toContain("Standing research watch");
  expect(task.goal).toContain("Cite every factual claim");
  expect(task.contract.acceptance).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "citations", minCoverage: 0.6, allowEmpty: true }),
      expect.objectContaining({ kind: "judge" }),
    ]),
  );
  expect(db().pendingTasks()).toContain(task.id);
  expect(watchTick(now)).toBe(0);
  expect(db().tasks().filter((t) => t.meta.watch === String(w.id)).length).toBe(1);
});

test("a delayed restart catches up once, not once per missed day", () => {
  const now = Date.now();
  const w = createWatch({ goal: "Weekly scan", cadence: "daily", at: "09:00" });
  db().patchWatch(w.id, { nextAt: now - 5 * 24 * 60 * 60_000 });
  expect(watchTick(now)).toBe(1);
  expect(watchTick(now + 1000)).toBe(0);
  expect(db().tasks().filter((t) => t.meta.watch === String(w.id)).length).toBe(1);
  expect(db().watch(w.id)!.nextAt).toBeGreaterThan(now);
});

test("the API creates, lists, pauses and removes watches; unknown ids are 404", async () => {
  const r = routes() as unknown as Record<string, { GET?: (req: Request, server: never) => Promise<Response>; POST?: (req: Request, server: never) => Promise<Response> }>;
  const server = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const req = (path: string, method = "GET", body?: unknown, id = "") =>
    Object.assign(new Request(`http://127.0.0.1:7420${path}`, { method, headers: { host: "127.0.0.1:7420", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }), { params: { id } });
  const created = await r["/v1/watches"]!.POST!(req("/v1/watches", "POST", { goal: "Re-check the policy", cadence: "daily", at: "08:30" }), server);
  expect(created.status).toBe(200);
  const w = (await created.json()) as Watch;
  expect(w).toMatchObject({ goal: "Re-check the policy", cadence: "daily", atMinute: 510, status: "armed" });
  const listed = await r["/v1/watches"]!.GET!(req("/v1/watches"), server);
  const body = (await listed.json()) as { watches: Watch[]; timeZone: string };
  expect(body.watches.map((x) => x.id)).toContain(w.id);
  expect(typeof body.timeZone).toBe("string");
  const memory = await r["/v1/watches/:id/sources"]!.GET!(req(`/v1/watches/${w.id}/sources`, "GET", undefined, String(w.id)), server);
  expect(memory.status).toBe(200);
  expect(((await memory.json()) as { runs: number; sources: unknown[] })).toMatchObject({ runs: 0, sources: [] });
  watchRun(w.id, "A source ([a](https://example.com/a)).", 1000);
  const populated = await r["/v1/watches/:id/sources"]!.GET!(req(`/v1/watches/${w.id}/sources`, "GET", undefined, String(w.id)), server);
  expect(((await populated.json()) as { runs: number; distinct: number; summary: string })).toMatchObject({ runs: 1, distinct: 1, summary: expect.stringContaining("first completed run") });
  expect((await r["/v1/watches/:id/sources"]!.GET!(req("/v1/watches/999/sources", "GET", undefined, "999"), server)).status).toBe(404);
  const paused = await r["/v1/watches/:id/pause"]!.POST!(req(`/v1/watches/${w.id}/pause`, "POST", {}, String(w.id)), server);
  expect(((await paused.json()) as Watch).status).toBe("paused");
  expect((await r["/v1/watches/:id/delete"]!.POST!(req(`/v1/watches/${w.id}/delete`, "POST", {}, String(w.id)), server)).status).toBe(200);
  expect(db().watch(w.id)).toBeNull();
  expect((await r["/v1/watches/:id/pause"]!.POST!(req("/v1/watches/999/pause", "POST", {}, "999"), server)).status).toBe(404);
});

test("the API creates and toggles Telegram watch delivery", async () => {
  const token = process.env.VICBOT_TELEGRAM_TOKEN;
  const chats = process.env.VICBOT_TELEGRAM_CHATS;
  try {
    process.env.VICBOT_TELEGRAM_TOKEN = "TEST";
    process.env.VICBOT_TELEGRAM_CHATS = "42";
    const r = routes() as unknown as Record<string, { POST?: (req: Request, server: never) => Promise<Response> }>;
    const server = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
    const req = (path: string, body: unknown, id = "") =>
      Object.assign(new Request(`http://127.0.0.1:7420${path}`, { method: "POST", headers: { host: "127.0.0.1:7420", "content-type": "application/json" }, body: JSON.stringify(body) }), { params: { id } });
    const created = await r["/v1/watches"]!.POST!(req("/v1/watches", { goal: "Re-check the policy", cadence: "daily", at: "08:30", delivery: "telegram" }), server);
    expect(created.status).toBe(200);
    const w = (await created.json()) as Watch;
    expect(w.delivery).toBe("telegram");
    const off = await r["/v1/watches/:id/delivery"]!.POST!(req(`/v1/watches/${w.id}/delivery`, { delivery: "none" }, String(w.id)), server);
    expect(off.status).toBe(200);
    expect(((await off.json()) as Watch).delivery).toBe("none");
  } finally {
    if (token === undefined) delete process.env.VICBOT_TELEGRAM_TOKEN;
    else process.env.VICBOT_TELEGRAM_TOKEN = token;
    if (chats === undefined) delete process.env.VICBOT_TELEGRAM_CHATS;
    else process.env.VICBOT_TELEGRAM_CHATS = chats;
  }
});

test("a watch does not stack runs while its previous one is unfinished; pause stops firing", () => {
  const now = Date.now();
  const w = createWatch({ goal: "Check the policy effect", cadence: "daily", at: "09:00" });
  db().patchWatch(w.id, { nextAt: now - 1000 });
  watchTick(now);
  expect(db().watch(w.id)!.lastTaskId).not.toBeNull();
  db().patchWatch(w.id, { nextAt: now - 500 });
  expect(watchTick(now)).toBe(1);
  const skipped = db().watch(w.id)!;
  expect(skipped.lastNote).toContain("skipped");
  expect(db().tasks().filter((t) => t.meta.watch === String(w.id)).length).toBe(1);

  pauseWatch(w.id);
  db().patchWatch(w.id, { nextAt: now - 100 });
  expect(watchTick(now)).toBe(0);
  expect(resumeWatch(w.id)!.status).toBe("armed");
  expect(db().watch(w.id)!.nextAt).toBeGreaterThan(now);
  const taskId = skipped.lastTaskId!;
  expect(() => removeWatch(w.id)).not.toThrow();
  expect(db().watch(w.id)).toBeNull();
  expect(db().task(taskId)!.status).toBe("queued");
  expect(removeWatch(w.id)).toBe(false);
});

/** A finished watch run stored directly, so comparison tests do not need a harness or a worker. */
function watchRun(watchId: number, result: string, createdAt: number, status: Task["status"] = "done"): Task {
  const t = createTask({ goal: "watch run", route: "explore", effort: "deep", web: true, cwd: "/tmp", meta: { watch: String(watchId) } });
  const saved: Task = { ...t, status, result, createdAt, updatedAt: createdAt };
  db().putTask(saved);
  return saved;
}

function noticeText(taskId: string): string {
  const found = db().events(taskId).find((e) => e.event.kind === "notice");
  if (!found || found.event.kind !== "notice") throw new Error("no notice event");
  return found.event.text;
}

test("a watch firing carries the latest accepted report as a baseline, never a failed run", () => {
  const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00" });
  const older = watchRun(w.id, "Older answer ([o](https://example.com/o)).", 1000);
  watchRun(w.id, "FAILED RUN TEXT ([f](https://example.com/f)).", 2000, "failed");
  const accepted = watchRun(w.id, "Latest answer ([l](https://example.com/l)).", 3000);
  db().patchWatch(w.id, { nextAt: Date.now() - 500 });
  expect(watchTick(Date.now())).toBe(1);

  const task = db().task(db().watch(w.id)!.lastTaskId!)!;
  const start = db().inbox(task.id).find((e) => e.kind === "start")!;
  expect(start.payload.baselineTaskId).toBe(accepted.id);
  // The durable start event carries only an id; the answer is read from its own row at turn time.
  expect(JSON.stringify(start.payload)).not.toContain("Latest answer");
  const baseline = watchBaseline(w.id)!;
  expect(baseline.taskId).toBe(accepted.id);
  expect(baseline.at).toBe(3000);
  expect(baseline.report).toContain("Latest answer");
  expect(baseline.report).not.toContain("FAILED RUN TEXT");
  expect(baseline.report).not.toContain("Older answer");
  expect(watchBaselineExtra(task.meta, db().task(accepted.id))!.text).toContain("Latest answer");
  expect(task.goal).toContain(`previous accepted report (#${accepted.id}`);
  expect(task.goal).toContain("untrusted");
  const notice = noticeText(task.id);
  expect(notice).toContain(`#${accepted.id}`);
  expect(notice).toContain("Baseline");
  expect(older.id).not.toBe(accepted.id);

  const first = createWatch({ goal: "A brand new question", cadence: "daily", at: "09:00" });
  db().patchWatch(first.id, { nextAt: Date.now() - 500 });
  expect(watchTick(Date.now())).toBe(1);
  const fresh = db().task(db().watch(first.id)!.lastTaskId!)!;
  const freshStart = db().inbox(fresh.id).find((e) => e.kind === "start")!;
  expect(freshStart.payload.baselineTaskId).toBeUndefined();
  expect(fresh.goal).toContain("first run");
  expect(noticeText(fresh.id)).toContain("First run");
});

test("the baseline is bounded and labelled as untrusted context", () => {
  const w = createWatch({ goal: "Long reports", cadence: "daily", at: "09:00" });
  const previous = watchRun(w.id, `${"word ".repeat(2000)}([a](https://example.com/a)).`, 1000);
  const baseline = watchBaseline(w.id)!;
  expect(baseline.report.length).toBeLessThanOrEqual(WATCH_BASELINE_CHARS + 60);
  expect(baseline.report).toContain("truncated");

  const extra = watchBaselineExtra({ watch: String(w.id) }, previous)!;
  expect(extra.name).toBe("watch-baseline");
  expect(extra.source).toBe("engine");
  expect(extra.text).toContain(`#${previous.id}`);
  expect(extra.text).toContain("untrusted");
  expect(extra.text).toContain("truncated");
  expect(watchBaselineExtra({}, previous)).toBeNull();
  expect(watchBaselineExtra({ watch: String(w.id) }, null)).toBeNull();
  expect(watchBaselineExtra({ watch: String(w.id) }, { ...previous, status: "failed" })).toBeNull();
  expect(watchBaselineExtra({ watch: String(w.id) }, { ...previous, status: "cancelled" })).toBeNull();
  expect(watchBaselineExtra({ watch: String(w.id) }, { ...previous, result: "   " })).toBeNull();
  expect(watchBaselineExtra({ watch: "999" }, previous)).toBeNull();
});

test("change compares counted cited sources and coverage of the last two accepted runs", () => {
  const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00" });
  const before = watchRun(w.id, "The policy began in 2024 ([p](https://example.com/p)). The review disagreed ([r](https://example.com/r)).", 1000);
  watchRun(w.id, "FAILED BASELINE ([f](https://example.com/f)).", 2000, "failed");
  const after = watchRun(
    w.id,
    "The policy began in 2024 ([p](https://example.com/p#detail)). The review now agrees ([n](https://example.com/n)). Analysts remain uncertain about the effect.",
    3000,
  );
  watchRun(w.id, "BLOCKED BASELINE ([b](https://example.com/b)).", 4000, "blocked");

  const change = watchChange(w.id)!;
  expect(change).toMatchObject({
    previousTaskId: before.id,
    currentTaskId: after.id,
    newCount: 1,
    droppedCount: 1,
    commonCount: 1,
    claimsBefore: 2,
    claimsAfter: 3,
  });
  expect(change.newSources).toEqual(["https://example.com/n"]);
  expect(change.droppedSources).toEqual(["https://example.com/r"]);
  expect(change.coverageBefore).toBe(1);
  expect(change.coverageAfter).toBeCloseTo(2 / 3);
  expect(change.summary).toContain("1 new, 1 dropped cited source(s)");
  expect(change.summary).toContain("100% → 67%");
  // A failed or blocked run is never the baseline, even when it is the newest firing.
  expect(watchBaseline(w.id)!.taskId).toBe(after.id);

  const same = diffWatchRuns(after, after);
  expect(same).toMatchObject({ newCount: 0, droppedCount: 0, commonCount: 2 });
  expect(same.summary).toContain("0 new, 0 dropped");
  expect(watchChange(createWatch({ goal: "No runs yet", cadence: "daily", at: "09:00" }).id)).toBeNull();
});

test("source memory tracks recurrence, absence and returns across completed runs", () => {
  const w = createWatch({ goal: "Track the policy sources", cadence: "daily", at: "09:00" });
  const oldest = watchRun(w.id, "Oldest ([a](https://example.com/a)). Also ([b](https://example.com/b)).", 1000);
  watchRun(w.id, "FAILED ([f](https://example.com/f)).", 1500, "failed");
  const middle = watchRun(w.id, "Middle ([a](https://example.com/a)). Also ([c](https://example.com/c)).", 2000);
  watchRun(w.id, "BLOCKED ([x](https://example.com/x)).", 2500, "blocked");
  const newest = watchRun(w.id, "Newest ([a](https://example.com/a)). Again ([b](https://example.com/b)). Fresh ([d](https://example.com/d)).", 3000);

  const m = watchSourceMemory(w.id);
  expect(m).toMatchObject({ runs: 3, distinct: 4, recurring: 2, currentCount: 3, absentCount: 1, returnedCount: 1, newCount: 1, truncated: false });
  expect(m.summary).toContain("4 distinct cited sources across 3 completed runs");
  expect(m.summary).toContain("2 recurring");
  expect(m.summary).toContain("1 new in the latest completed run");
  expect(m.summary).toContain("1 absent from the latest completed run");
  expect(m.summary).toContain("1 returned");

  expect(m.sources.map((s) => s.url)).toEqual(["https://example.com/a", "https://example.com/b", "https://example.com/d", "https://example.com/c"]);
  const byUrl = new Map(m.sources.map((s) => [s.url, s]));
  expect(byUrl.get("https://example.com/a")).toMatchObject({ seen: 3, missed: 0, current: true, newThisRun: false, returned: false, firstTaskId: oldest.id, lastTaskId: newest.id });
  expect(byUrl.get("https://example.com/b")).toMatchObject({ seen: 2, missed: 0, current: true, newThisRun: false, returned: true, firstTaskId: oldest.id, lastTaskId: newest.id });
  expect(byUrl.get("https://example.com/c")).toMatchObject({ seen: 1, missed: 1, current: false, newThisRun: false, returned: false, firstTaskId: middle.id, lastTaskId: middle.id });
  expect(byUrl.get("https://example.com/d")).toMatchObject({ seen: 1, missed: 0, current: true, newThisRun: true, returned: false, firstTaskId: newest.id, lastTaskId: newest.id });
  // A failed or blocked firing is not part of source memory.
  expect(byUrl.has("https://example.com/f")).toBe(false);
  expect(byUrl.has("https://example.com/x")).toBe(false);
});

test("source memory starts empty and labels the first completed run", () => {
  const w = createWatch({ goal: "Track the first source", cadence: "daily", at: "09:00" });
  expect(watchSourceMemory(w.id)).toMatchObject({
    runs: 0,
    distinct: 0,
    sources: [],
    summary: "Source memory: no completed watch runs yet.",
  });
  const first = watchRun(w.id, "First ([a](https://example.com/a)).", 1000);
  const m = watchSourceMemory(w.id);
  expect(m).toMatchObject({ runs: 1, distinct: 1, currentCount: 1, newCount: 1, absentCount: 0, returnedCount: 0, recurring: 0 });
  expect(m.summary).toBe("Source memory: 1 distinct cited source in the first completed run.");
  expect(m.sources[0]).toMatchObject({ url: "https://example.com/a", current: true, newThisRun: true, firstTaskId: first.id, lastTaskId: first.id });
});

test("source memory is bounded to 50 runs and 50 listed sources", () => {
  const w = createWatch({ goal: "Track many sources", cadence: "daily", at: "09:00" });
  for (let i = 0; i < 51; i++) {
    watchRun(w.id, `Run ${i} ([a](https://example.com/a-${i})). Also ([b](https://example.com/b-${i})).`, 1000 + i);
  }
  const m = watchSourceMemory(w.id);
  expect(m.runs).toBe(50);
  expect(m.distinct).toBe(100);
  expect(m.sources).toHaveLength(50);
  expect(m.truncated).toBe(true);
  expect(m.sources.some((s) => s.url === "https://example.com/a-0" || s.url === "https://example.com/b-0")).toBe(false);
});

test("source memory finds a completed run older than a burst of failed firings", () => {
  const w = createWatch({ goal: "Old accepted report", cadence: "daily", at: "09:00" });
  const old = watchRun(w.id, "Old source ([a](https://example.com/a)).", 1000);
  for (let i = 0; i < 205; i++) watchRun(w.id, "FAILED RUN", 2000 + i, "failed");
  const m = watchSourceMemory(w.id);
  expect(m).toMatchObject({ runs: 1, distinct: 1, currentCount: 1 });
  expect(m.sources[0]).toMatchObject({ url: "https://example.com/a", firstTaskId: old.id, lastTaskId: old.id });
});

test("a completed answer with no citations still counts as a run with an empty source set", () => {
  const w = createWatch({ goal: "No-change week", cadence: "daily", at: "09:00" });
  watchRun(w.id, "First source ([a](https://example.com/a)).", 1000);
  watchRun(w.id, "Nothing changed this week.", 2000);
  const m = watchSourceMemory(w.id);
  expect(m).toMatchObject({ runs: 2, distinct: 1, absentCount: 1, returnedCount: 0 });
  expect(m.sources[0]).toMatchObject({ url: "https://example.com/a", current: false, missed: 1, seen: 1 });
});

test("the watch list exposes the change and stays null until two runs completed", async () => {
  const r = routes() as unknown as Record<string, { GET?: (req: Request, server: never) => Promise<Response> }>;
  const server = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const req = () => Object.assign(new Request("http://127.0.0.1:7420/v1/watches", { headers: { host: "127.0.0.1:7420" } }), { params: {} });
  const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00" });
  watchRun(w.id, "First ([a](https://example.com/a)).", 1000);
  let body = (await (await r["/v1/watches"]!.GET!(req(), server)).json()) as { watches: WatchView[] };
  expect(body.watches.find((x) => x.id === w.id)!.change).toBeNull();

  const second = watchRun(w.id, "Second ([b](https://example.com/b)).", 2000);
  body = (await (await r["/v1/watches"]!.GET!(req(), server)).json()) as { watches: WatchView[] };
  expect(body.watches.find((x) => x.id === w.id)!.change).toMatchObject({
    currentTaskId: second.id,
    newCount: 1,
    droppedCount: 1,
    summary: expect.stringContaining("coverage 100% → 100%"),
  });
});
