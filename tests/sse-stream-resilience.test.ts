import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { db, Store, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import { openAttempt, markRunning } from "../src/engine/attempt";
import { execute } from "../src/engine/execute";
import { review } from "../src/engine/loop";
import { BOUNDS } from "../src/config";
import { policyFor } from "../src/engine/policy";
import { parseManifest } from "../src/harness/manifest";
import { create as createOpenAI } from "../src/harness/openai-compatible";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { isStreamBrokenError, isTransientProviderError } from "../src/harness/stream-errors";
import { seedTemplates } from "../src/templates";
import type { Run, Session, Task, VEvent } from "../src/types";

const ROOT = resolve(import.meta.dir, "..");
const openaiManifest = parseManifest(JSON.parse(readFileSync(join(ROOT, "harness/openai-compatible.json"), "utf8")));
const ENV_KEYS = ["VICBOT_MODEL_BASE_URL", "VICBOT_MODEL_TOKEN", "VICBOT_MODEL_NAME"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "vic-sse-resilience-"));
  useStore(new Store(":memory:"));
  seedTemplates();
});

afterEach(() => {
  db().close();
  setHarnesses([]);
  for (const key of ENV_KEYS) {
    const val = savedEnv[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  rmSync(workDir, { recursive: true, force: true });
});

function eventHarness(id: string, fn: () => AsyncGenerator<VEvent>): Installed {
  const manifest = parseManifest({
    id,
    name: id,
    protocol: "1.3",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["explore", "build", "operate"],
    roles: ["worker", "verify"],
  });
  return {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({ events: fn(), sessionId: () => null, kill: () => {} }),
    },
    available: true,
    version: "fixture",
    problem: null,
  };
}

test("stream-error classifier matches real gateway SSE/HTTP2 drops and excludes auth/quota", () => {
  expect(isStreamBrokenError("Error reading response: malformed server-sent event JSON.")).toBe(true);
  expect(isStreamBrokenError("harouter: connection lost mid-reply (stream error: stream ID 3; INTERNAL_ERROR; received from peer)")).toBe(true);
  expect(isStreamBrokenError("harouter: connection lost mid-reply (unexpected EOF)")).toBe(true);
  expect(isStreamBrokenError("malformed server-sent event JSON: the model stream contained invalid JSON")).toBe(true);
  expect(isStreamBrokenError("HTTP 401 unauthorized: malformed server-sent event JSON")).toBe(false);
  expect(isStreamBrokenError("HTTP 402 payment required: unexpected EOF")).toBe(false);
  expect(isStreamBrokenError("billing_hard_limit: connection lost mid-reply")).toBe(false);
  expect(isStreamBrokenError("HTTP 403 permission_error")).toBe(false);
  expect(isStreamBrokenError("quota exceeded")).toBe(false);
  expect(isTransientProviderError("HTTP 503 service unavailable")).toBe(true);
  expect(isTransientProviderError("HTTP 502 bad gateway")).toBe(true);
  expect(isTransientProviderError("HTTP 401 unauthorized")).toBe(false);
});

test("execute fails closed and marks streamBroken when malformed SSE JSON follows partial text", async () => {
  const task = createTask({ goal: "Check numbers", route: "explore", effort: "quick", cwd: workDir });
  const attempt = openAttempt(task);
  markRunning(attempt.attemptId, null);
  const working = db().patchTask(task.id, { status: "working" })!;
  const run: Run = {
    id: "r_sse_break",
    taskId: working.id,
    harness: "sse-broken",
    sessionId: "s_sse_break",
    purpose: "work",
    effort: "quick",
    trust: "read",
    status: "running",
    outcome: null,
    initiator: "engine",
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    reservedCostUsd: BOUNDS.quick.cost,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "t1",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: Date.now(),
    endedAt: null,
    attemptId: attempt.attemptId,
  };
  const session: Session = {
    id: "s_sse_break",
    taskId: working.id,
    nativeId: null,
    harness: "sse-broken",
    cwd: workDir,
    state: "live",
    lostReason: null,
    createdAt: Date.now(),
    usedAt: Date.now(),
  };
  db().putRun(run);
  db().putSession(session);

  const installed = eventHarness("sse-broken", async function* () {
    yield { kind: "session", id: "native-1", state: "live" };
    yield { kind: "text", text: 'partial answer <verdict>{"decision":"pass","reason":"truncated"}</verdict>' };
    yield { kind: "error", text: "Error reading response: malformed server-sent event JSON." };
    yield { kind: "exit", code: 1 };
  });

  const policy = policyFor("quick", "read", { ...BOUNDS.quick });
  const ex = await execute(
    working,
    installed,
    run,
    { runId: run.id, cwd: workDir, sessionDir: join(workDir, "sess"), resume: null, policy, system: "", prompt: "test" },
    policy,
    session,
  );
  expect(ex.streamBroken).toBe(true);
  expect(ex.final).toBeNull();
});

test("interactive review retries once and succeeds when first attempt hits malformed SSE JSON", async () => {
  const task = createTask({ goal: "Verify summary", route: "explore", effort: "quick", cwd: workDir, mode: "interactive" });
  const verifying = db().patchTask(task.id, { status: "verifying" })!;
  const attempt = openAttempt(verifying);
  markRunning(attempt.attemptId, null);

  let calls = 0;
  setHarnesses([
    eventHarness("reviewer-sse", async function* () {
      calls += 1;
      if (calls === 1) {
        yield { kind: "text", text: '<verdict>{"decision":"fail","reason":"partial before drop"}</verdict>' };
        yield { kind: "error", text: "harouter: connection lost mid-reply (stream error: stream ID 3; INTERNAL_ERROR; received from peer)" };
        yield { kind: "exit", code: 1 };
        return;
      }
      yield { kind: "text", text: '<verdict>{"decision":"pass","reason":"verified cleanly"}</verdict>' };
      yield { kind: "exit", code: 0 };
    }),
  ]);

  const outcome = await review(
    db().task(verifying.id)!,
    { id: "review", kind: "judge", rubric: "Check formatting and accuracy" },
    "Final summary text.",
    attempt.attemptId,
  );
  expect(calls).toBe(2);
  expect(outcome.ok).toBe(true);
  expect(db().runs(verifying.id).map((r) => r.outcome)).toEqual(["stream-broken", "pass"]);
});

test("openai-compatible detects truncated SSE JSON and premature EOF without [DONE]", async () => {
  const encoder = new TextEncoder();
  let reqNum = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      reqNum += 1;
      const payload =
        reqNum === 1
          ? 'data: {"choices":[{"index":0,"delta":{"content":"half"}}]}\n\ndata: {"choices":[{"index":0,"delta":{"content":"trun'
          : 'data: {"choices":[{"index":0,"delta":{"content":"cut off mid-reply"}}]}\n\n';
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(payload));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  process.env.VICBOT_MODEL_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
  process.env.VICBOT_MODEL_TOKEN = "ephemeral-token";
  process.env.VICBOT_MODEL_NAME = "test/model";
  const policy = policyFor("quick", "read", { ...BOUNDS.quick });
  try {
    for (let i = 0; i < 2; i += 1) {
      const events: VEvent[] = [];
      for await (const ev of createOpenAI(openaiManifest).spawn({
        runId: `r_trunc_${i}`,
        cwd: workDir,
        sessionDir: join(workDir, "s"),
        resume: null,
        policy,
        system: "",
        prompt: "hi",
      }).events) {
        events.push(ev);
      }
      const err = events.find((e) => e.kind === "error") as Extract<VEvent, { kind: "error" }> | undefined;
      expect(err).toBeTruthy();
      expect(isStreamBrokenError(err!.text)).toBe(true);
      expect(events.some((e) => e.kind === "text")).toBe(false);
      expect(events.at(-1)).toEqual({ kind: "exit", code: 1 });
    }
  } finally {
    server.stop(true);
  }
});

test("consumeSseText rejects truncated text/plain SSE without [DONE] or finish_reason", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"partial text"}}]}\n\n', {
        headers: { "content-type": "text/plain" },
      });
    },
  });
  process.env.VICBOT_MODEL_BASE_URL = `http://127.0.0.1:${server.port}/v1`;
  process.env.VICBOT_MODEL_TOKEN = "ephemeral-token";
  process.env.VICBOT_MODEL_NAME = "test/model";
  const policy = policyFor("quick", "read", { ...BOUNDS.quick });
  try {
    const events: VEvent[] = [];
    for await (const ev of createOpenAI(openaiManifest).spawn({
      runId: "r_plain_trunc",
      cwd: workDir,
      sessionDir: join(workDir, "s"),
      resume: null,
      policy,
      system: "",
      prompt: "hi",
    }).events) {
      events.push(ev);
    }
    const err = events.find((e) => e.kind === "error") as Extract<VEvent, { kind: "error" }> | undefined;
    expect(err).toBeTruthy();
    expect(isStreamBrokenError(err!.text)).toBe(true);
    expect(events.some((e) => e.kind === "text")).toBe(false);
    expect(events.at(-1)).toEqual({ kind: "exit", code: 1 });
  } finally {
    server.stop(true);
  }
});

test("stream error followed by trailing text and exit 0 still fails closed and retries review", async () => {
  const task = createTask({ goal: "Verify fail-closed", route: "explore", effort: "quick", cwd: workDir, mode: "interactive" });
  const verifying = db().patchTask(task.id, { status: "verifying" })!;
  const attempt = openAttempt(verifying);
  markRunning(attempt.attemptId, null);

  let calls = 0;
  setHarnesses([
    eventHarness("reviewer-trailing", async function* () {
      calls += 1;
      if (calls === 1) {
        yield { kind: "error", text: "Error reading response: malformed server-sent event JSON." };
        yield { kind: "text", text: '<verdict>{"decision":"pass","reason":"trailing prose after drop"}</verdict>' };
        yield { kind: "exit", code: 0 };
        return;
      }
      yield { kind: "text", text: '<verdict>{"decision":"pass","reason":"clean retry"}</verdict>' };
      yield { kind: "exit", code: 0 };
    }),
  ]);

  const outcome = await review(
    db().task(verifying.id)!,
    { id: "review", kind: "judge", rubric: "Check accuracy" },
    "Final summary.",
    attempt.attemptId,
  );
  expect(calls).toBe(2);
  expect(outcome.ok).toBe(true);
  expect(db().runs(verifying.id).map((r) => r.outcome)).toEqual(["stream-broken", "pass"]);
});
