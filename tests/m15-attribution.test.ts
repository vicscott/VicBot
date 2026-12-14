import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags, setFlag } from "../src/flags";
import { createTask } from "../src/engine/create";
import { busy, startWorker, stopWorker, tick } from "../src/wake/worker";
import { setHarnesses } from "../src/harness/registry";
import { claimTrace, consumeTraces, linkAnswerRow, linkTrace, messageDigest, traceById } from "../src/trace";
import { ensureMemory } from "../src/wake/memory";
import { installed, resetTranscript, setScript } from "../evals/m15/mock";

/**
 * A planned request belongs to the turn that publishes it.
 *
 * The chair turn consumes the request, the parts run, and the synthesis writes the answer. Measured
 * before this change: the request ended `superseded`, `answer_row` was empty, and the synthesis run had
 * no span at all — forty spawns, thirty-three of them traceable. The cause was not the report: the
 * engine followed up its own work with an event that carried no request id.
 *
 * These tests are the record of the repair: the causal chain survives the plan, every spawned run keeps
 * its own span and its own charge, and a request that really was replaced is still replaced.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-m15-attr-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  process.env.VICBOT_HARNESSES = "m15";
  process.env.VICBOT_TELEMETRY = "0";
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setFlag("execution.resolver", true);
  setFlag("bots.ephemeral", true);
  setHarnesses([installed()]);
  resetTranscript();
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

function plan(name = "a"): void {
  setScript({
    caseId: "attribution",
    group: "team",
    plan: [
      { key: name, goal: `read ${name} [[PART:${name}]]`, route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
      { key: "c", goal: "read c [[PART:c]]", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    ],
    parts: { [name]: { text: "A [EVID-S1]", tools: ["read"] }, c: { text: "C [EVID-S4]", tools: ["read"] } },
    work: null,
    synthesis: "A and C [EVID-S1] [EVID-S4]",
    verify: "pass",
    delayMs: 0,
  });
}

async function drain(rootId: string): Promise<void> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    tick();
    const root = db().task(rootId);
    const final = root && ["done", "blocked", "failed", "cancelled"].includes(root.status);
    if (!busy() && (!db().pendingTasks().length || final)) return;
    await Bun.sleep(10);
  }
  throw new Error("the case did not settle");
}

function spansFor(runId: string): { kind: string; traceId: string; charged: number }[] {
  const rows = db()
    .db.query("SELECT kind, trace_id, charged FROM trace_span WHERE run_id = ? ORDER BY started_at")
    .all(runId) as { kind: string; trace_id: string; charged: number }[];
  return rows.map((row) => ({ kind: row.kind, traceId: row.trace_id, charged: Number(row.charged) }));
}

test("a planned request names the report row, and the synthesis run has its own span", async () => {
  const home = process.env.VICBOT_HOME!;
  const cwd = join(home, "case");
  mkdirSync(cwd, { recursive: true });
  plan();
  const root = createTask({
    goal: "compare two sources",
    title: "planned",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd,
    contract: { acceptance: [], constraints: ["cite EVID-S1"], artifacts: [] },
  });
  const trace = claimTrace({ clientMsgId: "planned", digest: messageDigest("compare two sources") });
  linkTrace(trace.traceId, root.id);
  db().enqueue(root.id, "start", { initiator: "person" }, `start:${root.id}`, trace.traceId);
  await drain(root.id);

  const row = db().db.query("SELECT id, trace_id FROM thread WHERE task_id = ? AND author = 'host' AND kind = 'report'").get(root.id) as { id: number; trace_id: string };
  expect(row).toBeTruthy();
  const rowTrace = traceById(trace.traceId)!;
  expect(rowTrace.answerRow).toBe(Number(row.id));
  expect(rowTrace.status).not.toBe("superseded");
  expect(rowTrace.status).toBe("done");
  // The report row carries the request, and the request names the row: one fact, written twice.
  expect(row.trace_id).toBe(trace.traceId);

  // Every spawned run has exactly one run span. Before the repair the synthesis had none, which is why
  // its model call and its charge were invisible.
  const runs = [...db().runs(root.id), ...db().children(root.id).flatMap((kid) => db().runs(kid.id))];
  expect(runs).toHaveLength(4);
  for (const run of runs) {
    const spans = spansFor(run.id).filter((span) => span.kind === "run");
    expect(spans).toHaveLength(1);
    expect(spans[0]!.charged).toBe(1);
  }
  const synthesis = runs.find((run) => run.purpose === "work" && run.taskId === root.id)!;
  expect(spansFor(synthesis.id).find((span) => span.kind === "run")!.traceId).toBe(trace.traceId);
  // Parts keep their own trace and their own charge: the plan's causality does not merge their meters.
  const parts = db().children(root.id);
  const partTraces = new Set(parts.flatMap((kid) => spansFor(db().runs(kid.id)[0]!.id).map((span) => span.traceId)));
  expect(partTraces.size).toBe(2);
  expect(partTraces.has(trace.traceId)).toBe(false);
});

test("a consumed request is adopted only by its own task, and never after it was answered", () => {
  const home = process.env.VICBOT_HOME!;
  const cwd = join(home, "case");
  mkdirSync(cwd, { recursive: true });
  const task = createTask({ goal: "one", title: "one", route: "explore", effort: "quick", cwd, contract: { acceptance: [], constraints: [], artifacts: [] } });
  const other = createTask({ goal: "two", title: "two", route: "explore", effort: "quick", cwd, contract: { acceptance: [], constraints: [], artifacts: [] } });
  const trace = claimTrace({ clientMsgId: "adopt", digest: messageDigest("one") });
  linkTrace(trace.traceId, task.id);
  expect(consumeTraces([trace.traceId], "ta_first")).toBe(1);
  // A later turn of the same task adopts it: it consumed the request and published nothing.
  expect(consumeTraces([trace.traceId], "ta_second", Date.now(), { taskId: task.id })).toBe(1);
  expect(traceById(trace.traceId)!.consumedAttempt).toBe("ta_second");
  // Another task's turn cannot: the request is not its to take.
  expect(consumeTraces([trace.traceId], "ta_other", Date.now(), { taskId: other.id })).toBe(0);
  expect(traceById(trace.traceId)!.consumedAttempt).toBe("ta_second");
  // Once a row answered it, the request is closed to adoption.
  linkAnswerRow(trace.traceId, 7);
  expect(consumeTraces([trace.traceId], "ta_third", Date.now(), { taskId: task.id })).toBe(0);
  expect(traceById(trace.traceId)!.consumedAttempt).toBe("ta_second");
  expect(traceById(trace.traceId)!.answerRow).toBe(7);
});
