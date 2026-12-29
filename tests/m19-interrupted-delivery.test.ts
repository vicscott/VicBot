import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOUNDS } from "../src/config";
import { execute } from "../src/engine/execute";
import { killRun, live } from "../src/engine/live";
import { wake } from "../src/engine/loop";
import { policyFor } from "../src/engine/policy";
import { resetAdmissionState } from "../src/engine/spend";
import { intake } from "../src/engine/tasks";
import { parseManifest } from "../src/harness/manifest";
import { loadHarnesses } from "../src/harness/registry";
import type { Installed } from "../src/harness/registry";
import { seedTemplates } from "../src/templates";
import { Store, db, useStore } from "../src/store";
import type { Run, Task, VEvent } from "../src/types";
import { authorise } from "./authorisation";

/**
 * What a run that never reported an exit may still do: deliver half an answer, or honour half a verdict.
 *
 * The cases here use the real `wake()` turn and the real `pi` adapter, with a local fake `pi` binary on
 * PATH. The fake binary prints real pi-shaped JSON: a session, an assistant message whose text is a
 * fragment (with or without a `<verdict>` tag, and sometimes a verdict.json beside it), and then a line
 * that makes the adapter's parser throw. That is a genuine stream failure in shipped code — the adapter
 * throws, `execute` catches it — and it is what makes these cases end-to-end rather than an assertion
 * about one function.
 *
 * Two behaviours are pinned: a cut-off run is not delivered, not confirmed, not written to memory and not
 * retried for a verdict; and the single stop request is shared by an external cancel and the executor's
 * own cleanup, so a cancel followed by a break asks the harness to stop exactly once.
 */

const ORIGINAL_PATH = process.env.PATH;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;
const ORIGINAL_PI_DRIVER = process.env.VICBOT_PI_DRIVER;
let binDir = "";
let root = "";

const fakePi = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("pi-fake 9.9"); process.exit(0); }
const mode = process.env.M19_PI_CASE ?? "tag";
const tag = mode === "chat" ? "" : ' <verdict>{"decision":"pass","reason":"fake tag"}</verdict>';
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "session", id: "s1" });
out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "半截答案" + tag }], usage: { input: 10, output: 5, cost: { total: 0.1 } } } });
if (mode === "verdictfile") {
  const { mkdirSync, writeFileSync } = require("node:fs");
  mkdirSync(process.cwd() + "/.vicbot", { recursive: true });
  writeFileSync(process.cwd() + "/.vicbot/verdict.json", JSON.stringify({ decision: "pass", reason: "fake file" }));
}
if (mode !== "clean") {
  // A real pi-shaped line the adapter cannot map: \`content\` is not a list, so the parser throws and the
  // stream ends without an exit event.
  out({ type: "message_end", message: { role: "assistant", content: 42 } });
}
await Bun.sleep(120);
process.exit(0);
`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vicbot-m19-delivery-"));
  binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "pi"), fakePi);
  chmodSync(join(binDir, "pi"), 0o755);
  process.env.PATH = `${binDir}:${ORIGINAL_PATH ?? ""}`;
  process.env.VICBOT_HARNESSES = "pi";
  process.env.VICBOT_PI_DRIVER = "cli";
});

afterAll(() => {
  if (ORIGINAL_PATH === undefined) delete process.env.PATH;
  else process.env.PATH = ORIGINAL_PATH;
  if (ORIGINAL_HARNESSES === undefined) delete process.env.VICBOT_HARNESSES;
  else process.env.VICBOT_HARNESSES = ORIGINAL_HARNESSES;
  if (ORIGINAL_PI_DRIVER === undefined) delete process.env.VICBOT_PI_DRIVER;
  else process.env.VICBOT_PI_DRIVER = ORIGINAL_PI_DRIVER;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  delete process.env.VICBOT_DAILY_CAP;
  useStore(new Store(":memory:"));
  seedTemplates();
  resetAdmissionState();
  for (const key of [...live.keys()]) live.delete(key);
  await loadHarnesses();
});

afterEach(async () => {
  delete process.env.M19_PI_CASE;
  resetAdmissionState();
  for (const key of [...live.keys()]) live.delete(key);
  // Put the global registry back on the suite's own harness so a later file is unaffected.
  process.env.VICBOT_HARNESSES = ORIGINAL_HARNESSES ?? "null";
  await loadHarnesses();
  process.env.VICBOT_HARNESSES = "pi";
});

function taskFor(id: string, role: "explore" | "chat", cwd: string): Task {
  const now = Date.now();
  return {
    id,
    rootId: id,
    title: id,
    goal: "写一段说明",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role,
    status: "done",
    statusReason: null,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd,
    harness: null,
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 15, minutes: 3, cost: 0.5 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now,
    updatedAt: now,
  } as Task;
}

/** One real turn through the real loop with the real pi adapter and the local fake binary. */
async function turn(id: string, role: "explore" | "chat", say: string, mode: string) {
  process.env.M19_PI_CASE = mode;
  const store = db();
  const cwd = join(root, `work-${id}-${mode}`);
  mkdirSync(cwd, { recursive: true });
  store.putTask(taskFor(id, role, cwd));
  intake(say, { taskId: id }, { device: "m19-delivery", scope: "full" });
  const batch = store.claimInbox(id);
  store.claimJob(id, "m19-delivery", 60_000, cwd);
  let failure: string | null = null;
  try {
    await wake(id, batch);
  } catch (err) {
    failure = (err as Error).message;
  }
  store.finishInbox((batch as { id: number }[]).map((event) => event.id));
  const task = store.task(id)!;
  const thread = store.db.query("SELECT author, kind, text FROM thread WHERE task_id = ? ORDER BY id").all(id) as { author: string; kind: string; text: string }[];
  return { task, runs: store.runs(id), thread, cwd, failure };
}

function reports(thread: { author: string; kind: string; text: string }[]): string[] {
  return thread.filter((row) => row.author === "host" && row.kind === "report").map((row) => row.text);
}

// ------------------------------------------------------------------------------------------------
// Delivery: a run that never reported an exit is not an answer.
// ------------------------------------------------------------------------------------------------
test("a broken stream that printed a pass tag is not delivered", async () => {
  const { task, runs, thread, failure } = await turn("t_tag", "explore", "请写一段说明。", "tag");
  expect(failure).toBeNull();
  expect(task.status).toBe("failed");
  expect(task.statusReason).toContain("stream ended without an exit");
  expect(runs.map((run) => run.outcome)).toEqual(["stream-broken"]);
  // The person sees the failure, never the fragment.
  const shown = reports(thread);
  expect(shown).toHaveLength(1);
  expect(shown[0]).toContain("Failed:");
  expect(shown.some((text) => text.includes("半截答案"))).toBe(false);
  // No confirmation, no consistency observation and no memory from a run that was cut off: the gate
  // that writes all three is never reached.
  expect(storeLedger(task.id)).not.toContain("task.done");
  expect(storeLedger(task.id)).not.toContain("answer.consistency");
  expect(storeLedger(task.id).filter((action) => action.startsWith("memory"))).toEqual([]);
});

test("a verdict file written before the break is not used", async () => {
  const { task, runs, thread, cwd } = await turn("t_file", "explore", "写报告并给出结论。", "verdictfile");
  expect(exists(join(cwd, ".vicbot", "verdict.json"))).toBe(true);
  expect(task.status).toBe("failed");
  expect(runs.map((run) => run.outcome)).toEqual(["stream-broken"]);
  expect(thread.some((row) => row.text.includes("半截答案"))).toBe(false);
});

test("a chat reply cut off mid-stream is not delivered", async () => {
  const { task, thread } = await turn("t_chat", "chat", "你好", "chat");
  expect(task.status).toBe("failed");
  expect(thread.filter((row) => row.kind === "report").map((row) => row.text)).toEqual([expect.stringContaining("回复传输中断，未发送不完整的内容")]);
  expect(thread.some((row) => row.text.includes("半截答案"))).toBe(false);
});

test("a clean run with the same adapter still delivers", async () => {
  const { task, runs, thread } = await turn("t_clean", "explore", "请写一段说明。", "clean");
  expect(task.status).toBe("done");
  expect(runs.map((run) => run.outcome)).toEqual(["pass"]);
  const shown = reports(thread);
  expect(shown).toHaveLength(1);
  expect(shown[0]).toContain("半截答案");
  expect(storeLedger(task.id)).toContain("answer.delivered");
});

test("a stream that ends without an exit and without an exception is marked broken", async () => {
  // The silent end is an adapter-level fact (the pi adapter always reports an exit after its process
  // exits), so it is driven at the execute boundary: the same flag the loop refuses on.
  const store = db();
  const cwd = join(root, "work-silent");
  mkdirSync(cwd, { recursive: true });
  const task = { ...taskFor("t_silent", "explore", cwd), status: "working" } as Task;
  store.putTask(task);
  const manifest = parseManifest({ id: "m19-stream", name: "silent", protocol: "1.3", entry: { kind: "stdio", cmd: ["true"] }, probe: [], routes: ["explore"], roles: ["worker", "verify"] });
  const installed: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({
        events: (async function* () {
          yield { kind: "session", id: "s", state: "live" } as VEvent;
          yield { kind: "text", text: '半截 <verdict>{"decision":"pass","reason":"x"}</verdict>' } as VEvent;
        })(),
        sessionId: () => null,
        kill: () => {},
      }),
    },
    available: true,
    version: "fixture",
    problem: null,
  };
  const reserve = { ...BOUNDS.quick };
  const policy = policyFor("quick", "read", reserve);
  const run = {
    id: "r_silent",
    taskId: task.id,
    harness: "m19-stream",
    sessionId: null,
    purpose: "work" as const,
    effort: "quick" as const,
    trust: "read" as const,
    status: "running" as const,
    outcome: null,
    initiator: "engine",
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    usageReported: false,
    usageEvents: 0,
    usageIssues: [],
    usageCostReported: false,
    reservedCostUsd: reserve.cost,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "x",
    promptKind: "bundle" as const,
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: Date.now(),
    endedAt: null,
    attemptId: authorise(task),
  };
  const session = store.putSession({ id: "s_silent", taskId: task.id, harness: "m19-stream", nativeId: null, cwd, state: "live", lostReason: null, createdAt: Date.now(), usedAt: Date.now() });
  const ex = await execute(task, installed, run as Run, { runId: run.id, cwd, system: null, prompt: "go", policy, resume: null, sessionDir: join(root, "sessions") }, policy, session);
  expect(ex.exitCode).toBeNull();
  expect(ex.limit).toBeNull();
  expect(ex.refused).toBeNull();
  // The text is still there — execute does not rewrite what the harness said — but it is marked
  // incomplete, and that is the fact the loop refuses on.
  expect(ex.final).toContain("半截");
  expect(ex.streamBroken).toBe(true);
});

// ------------------------------------------------------------------------------------------------
// The single stop request, shared with the external cancel paths.
// ------------------------------------------------------------------------------------------------
function fixture(kill: (kills: { n: number }) => void, script: (ctx: { stop: Promise<void> }) => AsyncGenerator<VEvent>) {
  const kills = { n: 0 };
  let release: () => void = () => {};
  const stop = new Promise<void>((resolve) => {
    release = resolve;
  });
  const manifest = parseManifest({ id: "m19-stop", name: "stop", protocol: "1.3", entry: { kind: "stdio", cmd: ["true"] }, probe: [], routes: ["explore"], roles: ["worker", "verify"] });
  const installed: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({
        events: script({ stop }),
        sessionId: () => null,
        kill: () => {
          kills.n += 1;
          kill(kills);
          release();
        },
      }),
    },
    available: true,
    version: "fixture",
    problem: null,
  };
  return { installed, kills };
}

function prepareRun(id: string, installed: Installed) {
  const store = db();
  const cwd = join(root, `work-${id}`);
  mkdirSync(cwd, { recursive: true });
  const task = { ...taskFor(id, "explore", cwd), status: "working" } as Task;
  store.putTask(task);
  const reserve = { ...BOUNDS.quick };
  const policy = policyFor("quick", "read", reserve);
  const run = {
    id: `r_${id}`,
    taskId: task.id,
    harness: "m19-stop",
    sessionId: null,
    purpose: "work" as const,
    effort: "quick" as const,
    trust: "read" as const,
    status: "running" as const,
    outcome: null,
    initiator: "engine",
    toolCalls: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    usageReported: false,
    usageEvents: 0,
    usageIssues: [],
    usageCostReported: false,
    reservedCostUsd: reserve.cost,
    harnessStarted: true,
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "x",
    promptKind: "bundle" as const,
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: Date.now(),
    endedAt: null,
    attemptId: authorise(task),
  };
  const session = store.putSession({ id: `s_${id}`, taskId: task.id, harness: "m19-stop", nativeId: null, cwd, state: "live", lostReason: null, createdAt: Date.now(), usedAt: Date.now() });
  const promise = execute(task, installed, run as Run, { runId: run.id, cwd, system: null, prompt: "go", policy, resume: null, sessionDir: join(root, `sessions-${id}`) }, policy, session);
  return { task, promise };
}

async function until(what: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!what() && Date.now() < deadline) await Bun.sleep(5);
  if (!what()) throw new Error("the condition never held");
}

test("a cancel before exit, a second cancel and a following break share one stop", async () => {
  const { installed, kills } = fixture(
    () => {},
    async function* (ctx) {
      yield { kind: "session", id: "s", state: "live" } as VEvent;
      await ctx.stop;
      // The process the stop was asked of then breaks its stream instead of reporting an exit.
      throw new Error("stream broke after the cancel");
    },
  );
  const { task, promise } = prepareRun("t_stop", installed);
  await until(() => live.has(task.id));

  expect(killRun(task.id)).toBe(true);
  expect(kills.n).toBe(1);
  // A second cancel while the process has not exited yet must not ask again.
  expect(killRun(task.id)).toBe(true);
  expect(kills.n).toBe(1);
  const ex = await promise;
  expect(kills.n).toBe(1);
  expect(ex.streamBroken).toBe(true);
  expect(live.has(task.id)).toBe(false);
  expect(killRun(task.id)).toBe(false);
});

test("a cancellation after the run ended does not reach the next run's handle", async () => {
  const first = fixture(
    () => {},
    async function* (ctx) {
      yield { kind: "session", id: "s1", state: "live" } as VEvent;
      await ctx.stop;
      yield { kind: "exit", code: null } as VEvent;
    },
  );
  const { task, promise } = prepareRun("t_next", first.installed);
  await until(() => live.has(task.id));
  expect(killRun(task.id)).toBe(true);
  await promise;
  expect(first.kills.n).toBe(1);
  expect(live.has(task.id)).toBe(false);
});

test("a clean exit does not consume the stop that a later cancel would need", async () => {
  const { installed, kills } = fixture(
    () => {},
    async function* () {
      yield { kind: "session", id: "s", state: "live" } as VEvent;
      yield { kind: "exit", code: 0 } as VEvent;
    },
  );
  const { task, promise } = prepareRun("t_clean_stop", installed);
  const ex = await promise;
  expect(ex.exitCode).toBe(0);
  expect(ex.streamBroken).toBe(false);
  expect(kills.n).toBe(0);
  expect(killRun(task.id)).toBe(false);
});

function storeLedger(taskId: string): string[] {
  return db().ledgerRows(taskId, 50).map((row) => row.action);
}

function exists(path: string): boolean {
  return existsSync(path);
}
