import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags, setFlag } from "../src/flags";
import { createTask } from "../src/engine/create";
import { createChildren } from "../src/engine/plan";
import { intake } from "../src/engine/tasks";
import { busy, startWorker, stopWorker, tick } from "../src/wake/worker";
import { setHarnesses } from "../src/harness/registry";
import { claimTrace, linkTrace, messageDigest, traceById } from "../src/trace";
import { ensureMemory } from "../src/wake/memory";
import { installed, resetTranscript, setOnSpawn, setScript } from "../evals/m15/mock";

/**
 * Who asked for the plan.
 *
 * The plan's request used to be read as "the newest open trace on this task". Two things that are newer
 * are not the requester: a trace that was claimed and linked but never dispatched, and an ordinary
 * message that arrived while the chair was still thinking. Both used to take the plan, the synthesis and
 * the answer, while the request that actually asked for the work ended superseded.
 *
 * The caller knows which execution is planning. It passes that request in, and the record stores it.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-m15-plan-"));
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
  setOnSpawn(null);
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

function planScript(synthesis = "**Conclusion:** merged [EVID-S1] [EVID-S4]") {
  setScript({
    caseId: "plan-request",
    group: "team",
    plan: [
      { key: "a", goal: "read a [[PART:a]]", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
      { key: "c", goal: "read c [[PART:c]]", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    ],
    parts: { a: { text: "A [EVID-S1]", tools: ["read"] }, c: { text: "C [EVID-S4]", tools: ["read"] } },
    work: null,
    synthesis,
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

function orchestrated(cwd: string) {
  return createTask({
    goal: "compare two sources",
    title: "planned",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd,
    contract: { acceptance: [], constraints: ["cite EVID-S1"], artifacts: [] },
  });
}

test("a newer trace that was linked but never dispatched does not become the plan's request", async () => {
  const cwd = join(process.env.VICBOT_HOME!, "case");
  mkdirSync(cwd, { recursive: true });
  planScript();
  const root = orchestrated(cwd);
  const request = claimTrace({ clientMsgId: "the-request", digest: messageDigest("compare two sources") });
  linkTrace(request.traceId, root.id);
  // The reviewer's counterexample: a second identity on the same task, claimed and linked, no message,
  // no event, no execution. It is newer than the request that actually asked.
  const pending = claimTrace({ clientMsgId: "pending-only", digest: messageDigest("pending") });
  linkTrace(pending.traceId, root.id);
  db().enqueue(root.id, "start", { initiator: "person" }, `start:${root.id}`, request.traceId);
  await drain(root.id);

  const after = db().task(root.id)!;
  expect(after.meta.requestTrace).toBe(request.traceId);
  const row = db().db.query("SELECT id FROM thread WHERE task_id = ? AND author = 'host' AND kind = 'report'").get(root.id) as { id: number };
  expect(traceById(request.traceId)?.answerRow).toBe(Number(row.id));
  expect(traceById(pending.traceId)?.answerRow).toBeNull();
  expect(traceById(pending.traceId)?.consumedAt).toBeNull();
});

test("a message that arrives while the chair is thinking does not take the plan", async () => {
  const cwd = join(process.env.VICBOT_HOME!, "case");
  mkdirSync(cwd, { recursive: true });
  planScript();
  const root = orchestrated(cwd);
  const request = claimTrace({ clientMsgId: "the-request", digest: messageDigest("compare two sources") });
  linkTrace(request.traceId, root.id);
  let noteTrace: string | null = null;
  // Exactly at the chair's spawn: the plan does not exist yet, and this message is newer than the request.
  setOnSpawn((run) => {
    if (run.role !== "chair" || noteTrace) return;
    const sent = intake("Please use a larger font for the next table.", { taskId: root.id, clientMsgId: "note-in-chair" }, { device: "local", scope: "full" });
    noteTrace = sent.traceId ?? null;
  });
  db().enqueue(root.id, "start", { initiator: "person" }, `start:${root.id}`, request.traceId);
  await drain(root.id);

  expect(noteTrace).not.toBeNull();
  const after = db().task(root.id)!;
  // The plan and everything it would synthesise belong to the request that asked for the plan. Before the
  // repair this read the note's trace, because the note was newer.
  expect(after.meta.requestTrace).toBe(request.traceId);
  expect(after.meta.requestTrace).not.toBe(noteTrace!);
  const chairSpan = db().db.query("select trace_id from trace_span where kind = 'run' and task_id = ? order by started_at limit 1").get(root.id) as { trace_id: string };
  expect(chairSpan.trace_id).toBe(request.traceId);
  // A message sent to a running task is delivered as a note and gets its own turn — that turn is the
  // note's, not the plan's. Whether such a turn should pre-empt the plan is a separate question from
  // "who asked for the plan", and this test only pins the second one.
  const noteTurn = db().runs(root.id).find((run) => run.purpose === "continue");
  expect(noteTurn).toBeTruthy();
  expect(db().db.query("select trace_id from trace_span where run_id = ? and kind = 'run'").get(noteTurn!.id) as { trace_id: string }).toMatchObject({ trace_id: noteTrace! });
});

test("a new requirement during a part still re-plans, and the new plan belongs to the message that asked", async () => {
  const cwd = join(process.env.VICBOT_HOME!, "case");
  mkdirSync(cwd, { recursive: true });
  planScript("**Conclusion:** merged, larger font [EVID-S1] [EVID-S4]");
  const root = orchestrated(cwd);
  const request = claimTrace({ clientMsgId: "the-request", digest: messageDigest("compare two sources") });
  linkTrace(request.traceId, root.id);
  let noteTrace: string | null = null;
  setOnSpawn((run) => {
    if (run.role !== "part" || noteTrace) return;
    const sent = intake("Please use a larger font for the next table.", { taskId: root.id, clientMsgId: "note-in-part" }, { device: "local", scope: "full" });
    noteTrace = sent.traceId ?? null;
  });
  db().enqueue(root.id, "start", { initiator: "person" }, `start:${root.id}`, request.traceId);
  await drain(root.id);

  expect(noteTrace).not.toBeNull();
  const after = db().task(root.id)!;
  // A requirement change is a new request: the re-plan was allowed, and it is charged to the message that
  // asked for it rather than to the original one.
  expect(after.renewals).toBeGreaterThanOrEqual(1);
  expect(after.meta.requestTrace).toBe(noteTrace!);
  expect(traceById(noteTrace!)?.status).toBe("done");
  expect(traceById(request.traceId)?.status).toBe("superseded");
  // The re-plan of a main Talk is a Host plan run; an old `chair: true` payload is not a Chair turn.
  expect(db().runs(root.id).some((run) => run.purpose === "plan")).toBe(true);
  expect(db().runs(root.id).some((run) => run.purpose === "chair")).toBe(false);
});

test("createChildren takes the request it is given, and never reads the newest trace", () => {
  const cwd = join(process.env.VICBOT_HOME!, "case");
  mkdirSync(cwd, { recursive: true });
  const parent = createTask({ goal: "p", title: "p", route: "explore", effort: "quick", shape: "orchestrated", cwd, contract: { acceptance: [], constraints: [], artifacts: [] } });
  const newer = claimTrace({ clientMsgId: "newer", digest: messageDigest("newer") });
  linkTrace(newer.traceId, parent.id);
  const plan = () => [{ key: "a", goal: "read a", route: "explore" as const, effort: "quick" as const, dependsOn: [], artifacts: [] }];
  expect(createChildren(parent, plan(), undefined, "tr_explicit")).toBeNull();
  expect(db().task(parent.id)!.meta.requestTrace).toBe("tr_explicit");

  // No explicit request and none stored: nothing is guessed, not even the newest open trace.
  const second = createTask({ goal: "q", title: "q", route: "explore", effort: "quick", shape: "orchestrated", cwd, contract: { acceptance: [], constraints: [], artifacts: [] } });
  const open = claimTrace({ clientMsgId: "open", digest: messageDigest("open") });
  linkTrace(open.traceId, second.id);
  expect(createChildren(second, plan())).toBeNull();
  expect(db().task(second.id)!.meta.requestTrace).toBeUndefined();
});
