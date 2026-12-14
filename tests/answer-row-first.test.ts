import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags, setFlag } from "../src/flags";
import { createTask } from "../src/engine/create";
import { busy, startWorker, stopWorker, tick } from "../src/wake/worker";
import { setHarnesses } from "../src/harness/registry";
import { claimTrace, linkTrace, messageDigest, traceById } from "../src/trace";
import { ensureMemory } from "../src/wake/memory";
import { installed, resetTranscript, setScript } from "../evals/m15/mock";

/**
 * The first answer on a fresh install.
 *
 * `settle` marks the highest thread row before it writes its report, then looks for the row after that
 * mark. The mark began at 0 and the lookup treated 0 as "no mark", so on a database with no thread row
 * yet — every new install, and every test that starts from an empty store — the first completed task's
 * reply was written with the request id on the row and no answer id on the request. The person saw the
 * answer; the record said nothing had answered the message.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-first-answer-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  process.env.VICBOT_HARNESSES = "m15";
  process.env.VICBOT_TELEMETRY = "0";
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setFlag("execution.resolver", true);
  setHarnesses([installed()]);
  startWorker();
});

afterEach(() => {
  stopWorker();
  setScript(null);
  resetTranscript();
  resetFlags();
  for (const [key, value] of [
    ["VICBOT_HOME", ORIGINAL_HOME],
    ["VICBOT_MEMORY_DIR", ORIGINAL_MEMORY],
    ["VICBOT_HARNESSES", ORIGINAL_HARNESSES],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("the first completed task in an empty database names the row that answered it", async () => {
  const home = process.env.VICBOT_HOME!;
  const cwd = join(home, "case");
  mkdirSync(cwd, { recursive: true });
  expect(db().thread(0, 10)).toHaveLength(0);
  setScript({
    caseId: "first-answer",
    group: "host",
    plan: [],
    parts: {},
    work: { text: "**Conclusion:** the first answer [EVID-S1]", tools: [] },
    synthesis: null,
    verify: "pass",
    delayMs: 0,
  });
  const task = createTask({
    goal: "the first answer",
    title: "first",
    route: "explore",
    effort: "quick",
    shape: "single",
    cwd,
    contract: { acceptance: [], constraints: [], artifacts: [] },
  });
  const trace = claimTrace({ clientMsgId: "first-answer", digest: messageDigest("the first answer") });
  linkTrace(trace.traceId, task.id);
  db().enqueue(task.id, "start", { initiator: "person" }, `start:${task.id}`, trace.traceId);
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    tick();
    const current = db().task(task.id);
    const final = current && ["done", "blocked", "failed", "cancelled"].includes(current.status);
    if (!busy() && (!db().pendingTasks().length || final)) break;
    await Bun.sleep(10);
  }
  const rows = db().thread(0, 10);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.author).toBe("host");
  expect(rows[0]!.kind).toBe("report");
  expect(rows[0]!.traceId).toBe(trace.traceId);
  expect(traceById(trace.traceId)?.answerRow).toBe(rows[0]!.id);
});
