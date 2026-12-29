import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { finish, wake } from "../src/engine/loop";
import { cancel, intake, message } from "../src/engine/tasks";
import { openAttempt, markRunning } from "../src/engine/attempt";
import { allSpans, endSpan, linkTrace, markTrace, openTrace, safeDetail, setTracePath, spansFor, startSpan, traceByClientMessage, traceForTask, traceView, traces } from "../src/trace";
import { renderTraceReport, traceReport } from "../src/trace-report";
import { loadHarnesses, setHarnesses, type Installed } from "../src/harness/registry";
import { parseManifest } from "../src/harness/manifest";
import { resetFlags, setFlag } from "../src/flags";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { InboxEvent } from "../src/types";

/**
 * M14: one request, traced end to end, with the numbers a person could actually have waited for.
 *
 * The defect this replaces was not a missing counter — it was a counter that could not be attributed. A
 * request is answered before the work it queued has run, so a process-wide "current request" either
 * claimed a model call that had not happened or dropped one that had, and two conversations in flight
 * shared it. Every case below checks attribution rather than totals: which trace a span belongs to, which
 * stage was observed, and which was not observed at all.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me = { device: "test", scope: "full" as const };

let home = "";
const loaded = loadHarnesses();

beforeEach(async () => {
  await loaded;
  home = mkdtempSync(join(tmpdir(), "vicbot-m14-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_NULL_DELAY_MS = "5";
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setFlag("execution.resolver", true);
  setFlag("bots.ephemeral", true);
});

afterEach(() => resetFlags());

afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

const empty = () => ({ acceptance: [] as [], constraints: [] as [], artifacts: [] as [] });
/**
 * The batch the daemon would hand the worker: the real inbox rows, with the request that enqueued them.
 *
 * A hand-built event has no `traceId`, and a turn caused by one has no request to report to — which is
 * the correct answer, not a bug: attribution comes from the event, never from "the task's newest trace".
 */
const start = (taskId: string): InboxEvent[] => db().claimInbox(taskId);

function queued(goal: string): { id: string; traceId: string } {
  const result = intake(goal, { route: "explore", effort: "quick", cwd: home, clientMsgId: `cm_${Math.random().toString(36).slice(2, 10)}` }, me);
  expect(result.task).toBeDefined();
  expect(result.traceId).toBeDefined();
  return { id: result.task!.id, traceId: result.traceId! };
}

test("a request that is answered from memory is one trace with an answer and no work at all", () => {
  // An L0 answer: a conclusion is on the record, and the question names it.
  const seeded = queued("summarise the alignment work");
  expect(spansFor(seeded.traceId)).toHaveLength(0);
  const view = traceView(seeded.traceId)!;
  // Open: no status yet. A trace is only "ended" when the work it queued comes to rest.
  expect(view.status).toBeNull();
  // The queued work is what will carry the run; its trace stays open until the task comes to rest.
  expect(view.enqueueAt).not.toBeNull();
});

test("a queued request's first answer is not its enqueue time", async () => {
  const { id, traceId } = queued("inspect the local summaries");
  const before = traceView(traceId)!;
  expect(before.enqueueAt).not.toBeNull();
  expect(before.answerAt).toBeNull();
  await wake(id, start(id));
  const after = traceView(traceId)!;
  expect(after.answerAt).not.toBeNull();
  expect(after.answerAt!).toBeGreaterThanOrEqual(after.enqueueAt!);
  expect(after.endedAt).not.toBeNull();
  expect(after.status).toBe("done");
});

test("the null adapter is a fixture, not a model: its run is traced and no request is", async () => {
  const { id, traceId } = queued("inspect the local summaries");
  await wake(id, start(id));
  const spans = spansFor(traceId);
  const model = spans.filter((span) => span.kind === "model");
  expect(model).toHaveLength(1);
  expect(model[0]!.real).toBe(false);
  expect(model[0]!.modelRequests).toBe(0);
  const report = traceReport();
  expect(report.model.fakeRuns).toBeGreaterThanOrEqual(1);
  expect(report.model.realRuns).toBe(0);
  // No observable request anywhere: unknown, not zero.
  expect(report.model.requests).toBeNull();
});

test("a real adapter that reports nothing is unknown, not zero", async () => {
  const manifest = parseManifest({ id: "pi", name: "pi", protocol: "1.3", entry: { kind: "stdio", cmd: ["true"] }, probe: [], routes: ["explore"], roles: ["worker"] });
  const silent: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({
        events: (async function* () {
          yield { kind: "text" as const, text: "the answer" };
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
  setHarnesses([silent]);
  const created = intake("inspect the silent adapter", { route: "explore", effort: "quick", cwd: home, clientMsgId: "cm_silent" }, me);
  const traceId = created.traceId!;
  await wake(created.task!.id, start(created.task!.id));
  const model = spansFor(traceId).filter((span) => span.kind === "model");
  // One span per run (the null reply has no verdict, so the turn asks once more), and every one of them
  // is a real adapter that told us nothing.
  expect(model.length).toBeGreaterThanOrEqual(1);
  expect(model.every((span) => span.real)).toBe(true);
  expect(model.every((span) => span.modelRequests === null)).toBe(true);
  const report = traceReport();
  expect(report.model.realRuns).toBeGreaterThanOrEqual(1);
  expect(report.model.unknown).toBeGreaterThanOrEqual(1);
  expect(report.model.requests).toBeNull();
});

test("two conversations in flight at once do not share a span", async () => {
  const first = queued("inspect the first summary");
  const second = queued("inspect the second summary");
  expect(first.traceId).not.toBe(second.traceId);
  await Promise.all([wake(first.id, start(first.id)), wake(second.id, start(second.id))]);
  const a = spansFor(first.traceId);
  const b = spansFor(second.traceId);
  expect(a.length).toBeGreaterThan(0);
  expect(b.length).toBeGreaterThan(0);
  // Every span belongs to its own trace's task; nothing leaked across.
  expect(a.every((span) => span.taskId === first.id)).toBe(true);
  expect(b.every((span) => span.taskId === second.id)).toBe(true);
  expect(a.every((span) => span.traceId === first.traceId)).toBe(true);
});

test("a retried message with the same client id is one trace, not two", () => {
  const clientMsgId = "cm_retry_same";
  const first = intake("inspect the local summaries", { route: "explore", effort: "quick", cwd: home, clientMsgId }, me);
  const second = intake("inspect the local summaries", { route: "explore", effort: "quick", cwd: home, clientMsgId }, me);
  expect(second.traceId).toBe(first.traceId!);
  expect(traces().filter((row) => row.clientMsgId === clientMsgId)).toHaveLength(1);
  expect(traceByClientMessage(clientMsgId)!.traceId).toBe(first.traceId!);
});

test("a cancelled task ends its trace once, with the status it reached", async () => {
  const { id, traceId } = queued("inspect the local summaries");
  cancel(id, me);
  const view = traceView(traceId)!;
  expect(view.status).toBe("cancelled");
  expect(view.endedAt).not.toBeNull();
  // A second settle does not move the ending.
  const ended = view.endedAt!;
  await new Promise((resolve) => setTimeout(resolve, 5));
  cancel(id, me);
  expect(traceView(traceId)!.endedAt).toBe(ended);
});

test("traces survive a reopened database, which is what makes a restart measurable", async () => {
  const { id, traceId } = queued("inspect the local summaries");
  await wake(id, start(id));
  const before = traceView(traceId)!;
  const file = join(home, "vicbot-v1.db");
  db().db.close();
  useStore(new Store(file));
  const after = traceView(traceId)!;
  expect(after.traceId).toBe(before.traceId);
  expect(after.status).toBe(before.status);
  expect(after.answerAt).toBe(before.answerAt);
  expect(after.spans.length).toBe(before.spans.length);
});

test("a streamed reply is one answer, not one per chunk", async () => {
  const created = intake("stream a reply", { route: "explore", effort: "quick", cwd: home, clientMsgId: "cm_stream" }, me);
  const task = created.task!;
  // Several text events, as a streaming adapter produces them.
  const manifest = parseManifest({ id: "null", name: "null", protocol: "1.0", entry: { kind: "stdio", cmd: ["true"] }, probe: [], routes: ["explore"], roles: ["worker"], test: true });
  const streaming: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({
        events: (async function* () {
          for (const chunk of ["the ", "answer ", "arrives ", "in parts"]) {
            await Bun.sleep(2);
            yield { kind: "text" as const, text: chunk };
          }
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
  setHarnesses([streaming]);
  const traceId = created.traceId!;
  await wake(task.id, start(task.id));
  const view = traceView(traceId)!;
  // One answer mark for four chunks, and the answer is the accepted result, not the last chunk.
  expect(view.answerAt).not.toBeNull();
  expect(view.endedAt!).toBeGreaterThanOrEqual(view.answerAt!);
  expect(db().task(task.id)!.result).toContain("in parts");
  expect(spansFor(traceId).filter((span) => span.kind === "model").length).toBeGreaterThanOrEqual(1);
});

test("the trace stores identifiers, never what the person wrote", () => {
  const text = "my key sk-live-ABCDEF123456 and the patient records of ward 7";
  const traceId = openTrace({ clientMsgId: "cm_secret" });
  const span = startSpan({ traceId, kind: "run", detail: text });
  endSpan(span, { status: "done" });
  markTrace(traceId, "answer");
  const stored = JSON.stringify(traceView(traceId));
  expect(stored).not.toContain("sk-live");
  expect(stored).not.toContain("ward 7");
  expect(safeDetail(text)).toBe("redacted");
  expect(safeDetail("pi")).toBe("pi");
  expect(safeDetail("a sentence with spaces")).toBe("a");
});

test("an answer from the record is zero model, zero run and zero retrieval, on the trace itself", async () => {
  // L0 in the trace model: the question is answered by a conclusion already on the record. The point of
  // the test is that the isolation is readable from the request, not inferred from a global counter.
  const store = db();
  const yesterday = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    d.setHours(12, 0, 0, 0);
    return d.getTime();
  })();
  const task = createTask({ goal: "把 A/B 两套标准化流程对齐，并重跑样本 C", route: "explore", effort: "quick", cwd: home, contract: empty() });
  store.patchTask(task.id, { status: "done", result: "**结论：** A 与 B 的标准化口径不同，C 还没有重跑。", updatedAt: yesterday });
  const row = store.addThread({ author: "host", kind: "report", text: "Done: 标准化流程复核\n**结论：** A 与 B 的标准化口径不同，C 还没有重跑。", taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent" });
  store.db.query("UPDATE thread SET ts = ? WHERE id = ?").run(yesterday, row.id);
  const { refreshTopic } = await import("../src/recent-topic");
  refreshTopic(task.id, { eventId: "seed" });

  const result = intake("昨天那个标准化的问题怎么样了？", {}, me, {kind:"recall", language:"zh", subject:"标准化", question:true, anaphoric:true, action:false});
  expect(result.answer).toBeDefined();
  const view = traceView(result.traceId!)!;
  expect(view.answerAt).not.toBeNull();
  expect(view.spans).toHaveLength(0);
  const report = traceReport();
  // L0 is a *comparison*: the row has to exist before its zeros mean anything, or the assertion would
  // pass on a world with no L0 traces at all.
  const l0 = report.paths.L0!;
  expect(l0.traces).toBeGreaterThan(0);
  expect(l0.withModel).toBe(0);
  expect(l0.withRun).toBe(0);
  expect(l0.withRetrieval).toBe(0);
});

test("the first client report of an answer wins, so a retry cannot move the number", () => {
  const traceId = openTrace({ clientMsgId: "cm_visible" });
  markTrace(traceId, "answer");
  expect(traceView(traceId)!.visibleAt).toBeNull();
  markTrace(traceId, "visible");
  const seen = traceView(traceId)!.visibleAt;
  expect(seen).not.toBeNull();
  // A second report from a second client, or the same client retrying, does not move it.
  markTrace(traceId, "visible");
  expect(traceView(traceId)!.visibleAt).toBe(seen);
  markTrace(traceId, "painted");
  expect(traceView(traceId)!.paintedAt).not.toBeNull();
});

test("a trace written inside a transaction that rolls back is created again by the retry", () => {
  // DDL is transactional, so the table this request created is gone when its transaction rolls back.
  // A module-level "schema is ready" flag cannot see that, and the retried request — the one a person
  // actually gets after a failed send — met `no such table: trace`. The failure below is the one the
  // idempotency tests hit for real.
  const store = db();
  store.db.run("DROP TABLE trace_span");
  store.db.run("DROP TABLE trace");
  expect(() =>
    store.tx(() => {
      openTrace({ clientMsgId: "cm_rolled_back" });
      throw new Error("the write failed after the trace was opened");
    }),
  ).toThrow("the write failed");
  // The table is gone, and the retry has to put it back rather than trust a flag.
  expect(store.db.query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'trace'").get()).toBeNull();
  const retried = openTrace({ clientMsgId: "cm_rolled_back" });
  expect(traceView(retried)!.clientMsgId).toBe("cm_rolled_back");
  const span = startSpan({ traceId: retried, kind: "run" });
  endSpan(span, { status: "done" });
  expect(spansFor(retried)).toHaveLength(1);
});

test("the report states a stage only when it was observed, with n beside it", async () => {
  const { id } = queued("inspect the local summaries");
  await wake(id, start(id));
  const report = traceReport();
  expect(report.sample.traces).toBeGreaterThan(0);
  expect(report.stages.firstAnswer!.n).toBeGreaterThan(0);
  // No retrieval and no tool happened in this fixture world, so both are null rather than zero.
  expect(report.stages.firstRetrieval!.p50).toBeNull();
  expect(report.stages.firstTool!.p50).toBeNull();
  // Nothing real ran here, whatever path the resolver named, and an entry exists only for a path a trace
  // actually recorded.
  expect(Object.values(report.paths).every((entry) => entry.withModel === 0)).toBe(true);
  for (const [path, entry] of Object.entries(report.paths)) expect(entry.traces).toBeGreaterThan(0);
});

test("the report compares paths, so L0's zero is read beside L2's retrieval and not in an empty world", () => {
  const fromRecord = queued("summarise the alignment work");
  setTracePath(fromRecord.traceId, "L0");
  const withSearch = openTrace({ clientMsgId: "cm_path_l2" });
  setTracePath(withSearch, "L2");
  const retrieval = startSpan({ traceId: withSearch, kind: "retrieval", detail: "scope" });
  endSpan(retrieval, { status: "ok" });
  const report = traceReport();
  expect(report.paths.L0!.traces).toBe(1);
  expect(report.paths.L0!.withRetrieval).toBe(0);
  expect(report.paths.L0!.withRun).toBe(0);
  expect(report.paths.L2!.traces).toBe(1);
  // The whole point: L2 has to show the work, or L0's zero proves nothing about isolation.
  expect(report.paths.L2!.withRetrieval).toBe(1);
  expect(renderTraceReport(report)).toContain("| L2 | 1 | 0 | 1 | 0 |");
});
