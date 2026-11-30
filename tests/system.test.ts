import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairCode, redeemPairCode } from "../src/auth";
import { VERSION } from "../src/config";
import { createTask } from "../src/engine/create";
import { LogSink } from "../src/log";
import { routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import { SYSTEM_LOG_DEFAULT, SYSTEM_LOG_MAX, SystemLogError, logLimit, logTail, systemView } from "../src/system";
import { seedTemplates } from "../src/templates";
import type { Card, SystemLogView, SystemView } from "../src/types";
import { createWatch } from "../src/watch";

beforeEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
  useStore(new Store(":memory:"));
  seedTemplates();
});

afterEach(() => {
  delete process.env.VICBOT_DAILY_CAP;
});

function task(goal: string) {
  return createTask({ goal, route: "explore", effort: "quick" });
}

function card(title: string): Card {
  return {
    id: `c_${Math.random().toString(36).slice(2, 12)}`,
    taskId: null,
    kind: "question",
    title,
    body: "Pick one",
    options: [{ id: "yes", label: "Yes" }],
    allowText: false,
    status: "open",
    answer: null,
    createdAt: Date.now(),
    answeredAt: null,
  };
}

test("the health view reports identity, counts and spend without host paths", () => {
  const open = task("an open conversation");
  const done = task("a finished conversation");
  done.status = "done";
  db().putTask(done);
  db().addThread({ author: "person", kind: "say", text: "a visible message", taskId: open.id, cardId: null, pointer: null, delivery: "sent" });
  db().addThread({ author: "host", kind: "say", text: "a suppressed message", taskId: open.id, cardId: null, pointer: null, delivery: "suppressed" });
  db().putCard(card("answer me"));
  createWatch({ goal: "a daily watch", cadence: "daily", at: "09:00" });

  const view = systemView();
  expect(view.version).toBe(VERSION);
  expect(view.bun).toBe(Bun.version);
  expect(view.platform).toBe(process.platform);
  expect(view.pid).toBe(process.pid);
  expect(view.uptimeSec).toBeGreaterThanOrEqual(0);
  expect(view.mode === "development" || view.mode === "production").toBe(true);
  expect(view.counts.tasks).toBe(2);
  expect(view.counts.openTasks).toBe(1);
  expect(view.counts.conversations).toBe(2);
  expect(view.counts.messages).toBe(1);
  expect(view.counts.openCards).toBe(1);
  expect(view.counts.watchesArmed).toBe(1);
  expect(view.counts.attachments).toBe(0);
  expect(view.storage.databaseBytes).toBeNull();
  expect(Array.isArray(view.harness)).toBe(true);
  expect(view.dailyCap.limitUsd).toBeNull();
  const text = JSON.stringify(view);
  expect(text).not.toContain("path");
  expect(text).not.toContain(process.env.VICBOT_HOME ?? "~/.vicbot");
});

test("merged conversations are not counted as conversations", () => {
  const root = task("the survivor");
  const merged = task("absorbed");
  merged.meta.mergedInto = root.id;
  db().putTask(merged);
  const view = systemView();
  expect(view.counts.conversations).toBe(1);
  expect(view.counts.tasks).toBe(2);
});

test("the log tail is newest first, bounded, re-redacted and counts malformed lines", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-log-"));
  try {
    const file = join(dir, "vicbot.jsonl");
    const sink = new LogSink({ file, env: {} });
    expect(sink.write("info", "daemon.started", { version: "1.0.0", count: 1 })).toBe(true);
    expect(sink.write("warn", "watch.start_failed", { watchId: "w_1", reason: "no harness" })).toBe(true);
    expect(sink.write("error", "task.engine_error", { taskId: "t_1", error: new Error("boom") })).toBe(true);
    const raw = {
      ts: new Date().toISOString(),
      level: "error",
      event: "task.engine_error",
      version: "1.0.0",
      pid: 7,
      details: { taskId: "t_2", error: "provider said sk-test-only-0123456789" },
    };
    appendFileSync(file, `${JSON.stringify(raw)}\nnot json\n`);

    const view = logTail(50, file);
    expect(view.exists).toBe(true);
    expect(view.limit).toBe(50);
    expect(view.malformed).toBe(1);
    expect(view.entries).toHaveLength(4);
    expect(view.entries[0]!.details.taskId).toBe("t_2");
    expect(String(view.entries[0]!.details.error)).toContain("[redacted api key]");
    expect(String(view.entries[0]!.details.error)).not.toContain("sk-test-only");
    expect(view.entries[1]!.event).toBe("task.engine_error");
    expect(view.entries[3]!.event).toBe("daemon.started");
    expect(view.truncated).toBe(false);

    const limited = logTail(2, file);
    expect(limited.entries.map((e) => e.event)).toEqual(["task.engine_error", "task.engine_error"]);
    expect(limited.truncated).toBe(true);

    const missing = logTail(10, join(dir, "absent.jsonl"));
    expect(missing).toMatchObject({ exists: false, entries: [], malformed: 0 });

    const link = join(dir, "link.jsonl");
    symlinkSync(file, link);
    expect(logTail(10, link).exists).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the log tail reads the newest bytes and drops a partial first line", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-log-big-"));
  try {
    const file = join(dir, "vicbot.jsonl");
    const lines: string[] = [];
    for (let index = 0; index < 4000; index += 1) {
      lines.push(JSON.stringify({ ts: new Date(1730000000000 + index * 1000).toISOString(), level: "info", event: `e${index}`, version: "1.0.0", pid: 1, details: {} }));
    }
    writeFileSync(file, `${lines.join("\n")}\n`);
    const view = logTail(5, file);
    expect(view.exists).toBe(true);
    expect(view.truncated).toBe(true);
    expect(view.entries).toHaveLength(5);
    expect(view.entries[0]!.event).toBe("e3999");
    expect(view.entries[4]!.event).toBe("e3995");
    expect(view.malformed).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the log limit defaults, clamps and refuses non-numbers", () => {
  expect(logLimit(null)).toBe(SYSTEM_LOG_DEFAULT);
  expect(logLimit("")).toBe(SYSTEM_LOG_DEFAULT);
  expect(logLimit("0")).toBe(1);
  expect(logLimit("9999")).toBe(SYSTEM_LOG_MAX);
  expect(logLimit("12")).toBe(12);
  expect(() => logLimit("many")).toThrow(SystemLogError);
  try {
    logLimit("many");
  } catch (err) {
    expect((err as SystemLogError).status).toBe(400);
  }
});

test("paired devices can read health; only a full device can read the log", async () => {
  const notify = redeemPairCode(createPairCode("notify").code, "phone").token;
  const full = redeemPairCode(createPairCode("full").code, "laptop").token;
  const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;
  type Handler = (req: Request, server: never) => Promise<Response>;
  const map = routes() as unknown as Record<string, Handler | { GET?: Handler; POST?: Handler }>;
  const get = (path: string): Handler => {
    const route = map[path];
    return typeof route === "function" ? route : route!.GET!;
  };
  const req = (path: string, token: string) =>
    Object.assign(new Request(`http://127.0.0.1:7420${path}`, { headers: { host: "127.0.0.1:7420", authorization: `Bearer ${token}` } }), { params: {} });

  const health = await get("/v1/system")(req("/v1/system", notify), remote);
  expect(health.status).toBe(200);
  const view = (await health.json()) as SystemView;
  expect(view.counts).toBeDefined();
  expect(view.dailyCap).toBeDefined();

  const denied = await get("/v1/system/logs")(req("/v1/system/logs", notify), remote);
  expect(denied.status).toBe(403);

  const logs = await get("/v1/system/logs")(req("/v1/system/logs?limit=5", full), remote);
  expect(logs.status).toBe(200);
  const tail = (await logs.json()) as SystemLogView;
  expect(tail.limit).toBe(5);
  expect(Array.isArray(tail.entries)).toBe(true);

  const bad = await get("/v1/system/logs")(req("/v1/system/logs?limit=abc", full), remote);
  expect(bad.status).toBe(400);
});
