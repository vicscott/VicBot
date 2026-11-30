import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAuthProvider, authenticate } from "../src/auth";
import { db, Store, useStore } from "../src/store";
import {
  buildTelemetryReport,
  readTelemetryState,
  setTelemetry,
  setTelemetrySink,
  shouldAskTelemetry,
  telemetryTick,
  type TelemetryReport,
} from "../src/telemetry";
import type { Run } from "../src/types";

const saved = { url: process.env.VICBOT_TELEMETRY_URL, dnt: process.env.DO_NOT_TRACK, state: process.env.VICBOT_TELEMETRY_STATE };

beforeEach(() => {
  useStore(new Store(":memory:"));
  process.env.VICBOT_TELEMETRY_STATE = join(mkdtempSync(join(tmpdir(), "vicbot-telemetry-")), "telemetry.json");
  delete process.env.VICBOT_TELEMETRY_URL;
  delete process.env.DO_NOT_TRACK;
});

afterEach(() => {
  setTelemetrySink(null);
  for (const [key, value] of [["VICBOT_TELEMETRY_URL", saved.url], ["DO_NOT_TRACK", saved.dnt], ["VICBOT_TELEMETRY_STATE", saved.state]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function endedRun(id: string, harness: string, outcome: string, model?: string): void {
  const now = Date.now();
  db().putRun({
    id,
    taskId: "t_secret",
    harness,
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "read",
    status: "ended",
    outcome,
    initiator: "person",
    toolCalls: 0,
    usage: { input: 100, output: 20, cacheRead: 50, cost: 0.01 },
    ...(model ? { model } : {}),
    startedAt: now - 60_000,
    endedAt: now - 1000,
  } as Run);
}

test("the report groups runs by harness and model and carries no private text", () => {
  endedRun("r_1", "null", "pass", "gpt-test");
  endedRun("r_2", "null", "fail", "gpt-test");
  endedRun("r_3", "my-company-agent", "pass");
  const report = buildTelemetryReport();
  const nullRuns = report.runs.find((r) => r.harness === "null" && r.model === "gpt-test")!;
  expect(nullRuns).toMatchObject({ runs: 2, pass: 1, fail: 1, input: 200 });
  expect(report.runs.find((r) => r.harness === "plugin")?.runs).toBe(1);
  const text = JSON.stringify(report);
  expect(text).not.toContain("my-company-agent");
  expect(text).not.toContain("t_secret");
  expect(report.installId).toBe(readTelemetryState().installId);
});

test("nothing is sent until the person agrees, then at most once a day", async () => {
  const sent: TelemetryReport[] = [];
  setTelemetrySink(async (r) => void sent.push(r));
  expect(await telemetryTick()).toBe(false);
  setTelemetry(true);
  expect(await telemetryTick()).toBe(true);
  expect(await telemetryTick()).toBe(false);
  expect(sent).toHaveLength(1);
  expect(await telemetryTick(Date.now() + 25 * 60 * 60 * 1000)).toBe(true);
  process.env.DO_NOT_TRACK = "1";
  expect(await telemetryTick(Date.now() + 50 * 60 * 60 * 1000)).toBe(false);
  expect(sent).toHaveLength(2);
});

test("the person is asked once, and only when reports have somewhere to go", () => {
  expect(shouldAskTelemetry()).toBe(false);
  process.env.VICBOT_TELEMETRY_URL = "https://telemetry.example.invalid/v1/report";
  expect(shouldAskTelemetry()).toBe(true);
  expect(shouldAskTelemetry()).toBe(false);
});

test("an auth provider adds identities after the built-in checks and a broken one denies", () => {
  const req = (token?: string) => new Request("http://vicbot.example/v1/meta", { headers: { host: "vicbot.example", ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  expect(authenticate(req("acct_ok"), "203.0.113.9")).toBeNull();
  const removeBroken = addAuthProvider(() => {
    throw new Error("down");
  });
  const remove = addAuthProvider((r) => (r.headers.get("authorization") === "Bearer acct_ok" ? { device: "acct_1", scope: "standard" } : null));
  expect(authenticate(req("acct_ok"), "203.0.113.9")).toEqual({ device: "acct_1", scope: "standard" });
  expect(authenticate(req("acct_bad"), "203.0.113.9")).toBeNull();
  remove();
  removeBroken();
  expect(authenticate(req("acct_ok"), "203.0.113.9")).toBeNull();
});
