import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptById, currentAttempt } from "../src/engine/attempt";
import { intake, message } from "../src/engine/tasks";
import { wake } from "../src/engine/loop";
import { applyEvent } from "../src/server";
import { loadHarnesses, setHarnesses, type Installed } from "../src/harness/registry";
import { parseManifest } from "../src/harness/manifest";
import { resetFlags, setFlag } from "../src/flags";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { claimTrace, markPainted, markVisible, messageDigest, traceById, traceView, traces } from "../src/trace";
import { traceReport } from "../src/trace-report";

/**
 * M14.1: one logical message, one execution — and a measurement that says only what it saw.
 *
 * The first round of M14 could attribute a *span* to a task but not a *request* to a message: a retry
 * under a new delivery id created a second task and re-linked the first request's trace to it, and a
 * note that arrived mid-run left its trace with no task and no ending at all. Both were reproduced by the
 * review's own probe. What follows is the set of rules that replaced them, each as a failing-without-it
 * case, plus the metering claims that were quietly false: a fake model with a first-request time, a count
 * of usage messages presented as a count of requests, and a "started" run that never started.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me = { device: "test", scope: "full" as const };
const loaded = loadHarnesses();

let home = "";

beforeEach(async () => {
  await loaded;
  home = mkdtempSync(join(tmpdir(), "vicbot-m141-"));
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

afterAll(() => {
  resetFlags();
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

const queued = (text: string, clientMsgId: string, extra: Record<string, unknown> = {}) =>
  intake(text, { route: "explore", effort: "quick", cwd: home, clientMsgId, ...extra }, me);

const run = async (taskId: string) => wake(taskId, db().claimInbox(taskId));

/** Polls until a condition holds, so a test can act at a named moment instead of after the fact. */
async function until(test: () => boolean, ms = 4000): Promise<void> {
  const startedAt = Date.now();
  while (!test()) {
    if (Date.now() - startedAt > ms) throw new Error("timed out waiting for the condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A harness that answers once, with usage, and says nothing about how many requests it made. */
function silentAdapter(usage?: "per-request" | "per-run" | "none"): Installed {
  const manifest = parseManifest({
    id: "pi",
    name: "pi",
    protocol: "1.3",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
    ...(usage ? { capabilities: { usage } } : {}),
  });
  return {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({
        events: (async function* () {
          yield { kind: "text" as const, text: "the answer" };
          yield { kind: "usage" as const, input: 10, output: 2, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "usage" as const, input: 10, output: 2, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "exit" as const, code: 0 };
        })(),
        sessionId: () => null,
        kill: () => {},
      }),
    },
    available: true,
    version: "test",
    problem: null,
  };
}

test("the same message under a fresh delivery id executes once and keeps its first owner", () => {
  const first = queued("inspect the local summaries", "msg_one");
  const second = queued("inspect the local summaries", "msg_one");
  expect(first.task).toBeDefined();
  expect(second.replayed).toBe(true);
  expect(second.pending).toBe(false);
  expect(second.task!.id).toBe(first.task!.id);
  expect(db().tasks()).toHaveLength(1);
  // The trace still names the task the first delivery created: a retry may not reassign it.
  expect(traceById(first.traceId!)!.taskId).toBe(first.task!.id);
  expect(traceById(second.traceId!)!.traceId).toBe(first.traceId!);
});

test("the same identifier with different content is refused instead of replacing the record", () => {
  const first = queued("inspect the first summary", "msg_same_id");
  const actor = me;
  let conflict: { status?: number; message?: string } | null = null;
  try {
    applyEvent({ type: "say", text: "something else entirely", clientMsgId: "msg_same_id", fresh: true, route: "explore", effort: "quick", cwd: home }, actor);
  } catch (err) {
    conflict = err as { status?: number; message?: string };
  }
  expect(conflict?.status).toBe(409);
  expect(conflict?.message ?? "").toContain("different message");
  // Nothing was executed, and the first message's ownership is untouched.
  expect(db().tasks()).toHaveLength(1);
  expect(db().task(first.task!.id)!.status).toBe("queued");
  expect(traceById(first.traceId!)!.taskId).toBe(first.task!.id);
  // The refusal is its own terminal request under the same logical id. It must not borrow the
  // admitted message's `client_msg_id`, or the retry would be replayed as an answer.
  const all = traces();
  expect(all).toHaveLength(2);
  expect(all.filter(t=>t.clientMsgId!==null)).toHaveLength(1);
  const refused = all.find((row) => row.status === "conflict")!;
  expect(refused.clientMsgId).toBeNull();
  expect(refused.requestRef).toBe("msg_same_id");
  expect(refused.taskId).toBe(first.task!.id);
  expect(refused.endedAt).not.toBeNull();
  expect(JSON.stringify(refused)).not.toContain("something else entirely");
});

test("a replay of a finished request answers with the task, not with a second run", async () => {
  const first = queued("inspect the local summaries", "msg_done");
  await run(first.task!.id);
  const runsBefore = db().runs(first.task!.id).length;
  const again = queued("inspect the local summaries", "msg_done");
  expect(again.replayed).toBe(true);
  expect(again.task!.id).toBe(first.task!.id);
  expect(db().runs(first.task!.id).length).toBe(runsBefore);
  expect(db().tasks()).toHaveLength(1);
});

test("a request that is still waiting is not the same answer as one that finished with nothing", () => {
  // The stranded row a crash between the claim and the work leaves behind: an identity, no task, no end.
  const text = "inspect the local summaries";
  const options = { route: "explore" as const, effort: "quick" as const, cwd: home, clientMsgId: "msg_stranded" };
  claimTrace({ clientMsgId: "msg_stranded", digest: messageDigest(text, options) });
  const waiting = intake(text, options, me);
  expect(waiting.replayed).toBe(true);
  expect(waiting.pending).toBe(true);
  expect(waiting.task).toBeUndefined();
  expect(db().tasks()).toHaveLength(0);
  // The same request, once ended without a task, is "finished and answered on the spot" — not waiting.
  const { endTrace } = require("../src/trace") as typeof import("../src/trace");
  endTrace(waiting.traceId!, "answered");
  const finished = intake(text, options, me);
  expect(finished.replayed).toBe(true);
  expect(finished.pending).toBe(false);
  expect(db().tasks()).toHaveLength(0);
});

test("a message that arrives during a run is a request of its own, linked and ended", async () => {
  // The barrier is real this time: the note is written while the first run's span is open, which is the
  // only moment at which "does it borrow that run" can be answered.
  process.env.VICBOT_NULL_DELAY_MS = "400";
  const first = queued("inspect the local summaries", "msg_origin");
  const running = run(first.task!.id);
  await until(() => (traceView(first.traceId!)?.spans ?? []).some((span) => span.kind === "run" && span.endedAt === null));
  const follow = intake("use a larger font for the next table", { taskId: first.task!.id, clientMsgId: "msg_note" }, me);
  expect(follow.note).toBeDefined();
  // It is the same task, but a different request: it owns its own trace, linked to the task, and the run
  // that is in flight is not its work.
  expect(traceById(follow.traceId!)!.taskId).toBe(first.task!.id);
  expect(follow.traceId).not.toBe(first.traceId);
  expect(traceView(follow.traceId!)!.spans).toHaveLength(0);
  await running;
  await run(first.task!.id);
  const view = traceView(follow.traceId!)!;
  expect(view.endedAt).not.toBeNull();
  expect(view.status).toBeTruthy();
  expect(view.spans.some((span) => span.kind === "run" && span.charged)).toBe(true);
  // And still no span is charged to a request it does not belong to.
  expect(view.spans.every((span) => span.traceId === follow.traceId)).toBe(true);
});

test("two requests batched into one turn share the run and are each answered", async () => {
  const first = queued("inspect the local summaries", "msg_batch_1");
  // Two notes queued while the task is idle: one batch, one turn, one run.
  const second = intake("one more thing", { taskId: first.task!.id, clientMsgId: "msg_batch_2" }, me);
  const third = intake("and another", { taskId: first.task!.id, clientMsgId: "msg_batch_3" }, me);
  const secondTrace = second.traceId!;
  const thirdTrace = third.traceId!;
  expect(secondTrace).not.toBe(thirdTrace);
  const batch = db().claimInbox(first.task!.id);
  await wake(first.task!.id, batch);
  const runs = db().runs(first.task!.id).length;
  expect(runs).toBeGreaterThan(0);
  for (const traceId of [first.traceId!, secondTrace, thirdTrace]) {
    const view = traceView(traceId)!;
    expect(view.endedAt).not.toBeNull();
    expect(view.spans.every((span) => span.traceId === traceId)).toBe(true);
  }
  // One execution, charged once: every request in the batch can say which run answered it, and exactly
  // one of them carries that run's counters. A link is not a second bill.
  const charged = [first.traceId!, secondTrace, thirdTrace].filter((id) => traceView(id)!.spans.some((span) => span.kind === "run" && span.charged));
  expect(charged).toHaveLength(1);
  const linked = [secondTrace, thirdTrace].filter((id) => traceView(id)!.spans.some((span) => span.kind === "run" && !span.charged));
  expect(linked).toHaveLength(2);
  // Same run id on all three: the question "which run answered this" has one answer.
  const runIds = new Set([first.traceId!, secondTrace, thirdTrace].flatMap((id) => traceView(id)!.spans.filter((span) => span.kind === "run").map((span) => span.runId)));
  expect(runIds.size).toBe(1);
  // One reply, several messages: the shared row is linked to every request the turn took up, and each of
  // them names the row that answered it. That is what "merged" means as a record.
  const answerRows = [secondTrace, thirdTrace].map((id) => traceView(id)!.answerRow);
  expect(answerRows[0]).not.toBeNull();
  expect(answerRows[0]).toBe(answerRows[1]);
  for (const id of [secondTrace, thirdTrace]) expect(traceView(id)!.answerAt).not.toBeNull();
  // And the report counts the run once, not once per request.
  expect(traceReport().runs.attempted).toBeGreaterThanOrEqual(1);
});

test("a note written while a run is in flight does not borrow that run's spans", async () => {
  // Before the fix this test awaited the run and then called the note "in flight". It now writes the note
  // at the only moment the sentence is about: after a run span exists and before it has ended.
  process.env.VICBOT_NULL_DELAY_MS = "400";
  const first = queued("inspect the local summaries", "msg_live_1");
  const running = run(first.task!.id);
  await until(() => (traceView(first.traceId!)?.spans ?? []).some((span) => span.kind === "run" && span.endedAt === null));
  const before = traceView(first.traceId!)!.spans.length;
  const follow = intake("and also check the second table", { taskId: first.task!.id, clientMsgId: "msg_live_2" }, me);
  const view = traceView(follow.traceId!)!;
  expect(view.spans).toHaveLength(0);
  expect(view.endedAt).toBeNull();
  // The run in flight is not reshaped by a message that has not been taken up yet.
  expect(traceView(first.traceId!)!.spans.length).toBe(before);
  await running;
});

test("a subtask is traced under its own task, and its parent's request is not charged for it", async () => {
  const parent = queued("inspect the local summaries", "msg_parent");
  await run(parent.task!.id);
  const { createTask } = await import("../src/engine/create");
  const child = createTask({ goal: "read the second table", route: "explore", effort: "quick", parent: db().task(parent.task!.id)!, cwd: home });
  // Exactly what the daemon does for a planned part: a start event, and no request id on it.
  db().enqueue(child.id, "start", {}, `start:${child.id}`);
  await run(child.id);
  const childTrace = traces(500).find((row) => row.taskId === child.id);
  expect(childTrace).toBeDefined();
  // Its own trace, named by its own task, with no client message pretending it was one.
  expect(childTrace!.traceId).not.toBe(parent.traceId);
  expect(childTrace!.clientMsgId).toBeNull();
  const spans = traceView(childTrace!.traceId)!.spans;
  expect(spans.some((span) => span.kind === "run" && span.taskId === child.id)).toBe(true);
  // The parent's request stands for the parent's own work: the child's run is not added to it.
  expect(traceView(parent.traceId!)!.spans.every((span) => span.taskId !== child.id)).toBe(true);
  // And the causality is a row, not an inference.
  expect(db().task(child.id)!.parentId).toBe(parent.task!.id);
  expect(childTrace!.endedAt).not.toBeNull();
});

test("the null adapter never reports a first model request", async () => {
  const created = queued("inspect the local summaries", "msg_null");
  await run(created.task!.id);
  const view = traceView(created.traceId!)!;
  expect(view.stages.firstModelRequest).toBeNull();
  expect(view.spans.filter((span) => span.kind === "model").every((span) => !span.real)).toBe(true);
  // The run is still visible, and distinguished: it was attempted and it started.
  expect(view.stages.runAttempted).not.toBeNull();
  expect(view.stages.runStarted).not.toBeNull();
});

test("usage messages are not requests unless the adapter promises the correspondence", async () => {
  setHarnesses([silentAdapter()]);
  const created = queued("inspect the local summaries", "msg_unknown", { route: undefined, effort: undefined });
  await run(created.task!.id);
  const view = traceView(created.traceId!)!;
  const model = view.spans.filter((span) => span.kind === "model");
  expect(model.every((span) => span.real)).toBe(true);
  expect(model.every((span) => span.modelRequests === null)).toBe(true);
  expect(view.stages.firstModelRequest).toBeNull();
  await loadHarnesses();
});

test("a usage count is not a request-start time: the count is reported, the start stays unknown", async () => {
  setHarnesses([silentAdapter("per-request")]);
  const created = queued("inspect the local summaries", "msg_counted", { route: undefined, effort: undefined });
  await run(created.task!.id);
  const view = traceView(created.traceId!)!;
  const model = view.spans.filter((span) => span.kind === "model");
  expect(model.length).toBeGreaterThan(0);
  expect(model[0]!.modelRequests).toBe(2);
  // The adapter reported two completions and no start. The completion time is kept as the first usage,
  // and the first-request stage stays empty rather than quoting the completion as if it were the start.
  expect(model[0]!.requestStartAt).toBeNull();
  expect(view.stages.firstModelRequest).toBeNull();
  expect(view.stages.firstUsage).not.toBeNull();
  await loadHarnesses();
});

test("a harness that never starts is recorded as an attempt that failed, with no request", async () => {
  const manifest = parseManifest({ id: "pi", name: "pi", protocol: "1.3", entry: { kind: "stdio", cmd: ["true"] }, probe: [], routes: ["explore"], roles: ["worker"] });
  setHarnesses([
    {
      manifest,
      adapter: {
        manifest,
        spawn: () => {
          throw new Error("no such binary");
        },
      },
      available: true,
      version: "test",
      problem: null,
    } as unknown as Installed,
  ]);
  const created = queued("inspect the local summaries", "msg_nostart", { route: undefined, effort: undefined });
  await run(created.task!.id);
  const view = traceView(created.traceId!)!;
  const runs = view.spans.filter((span) => span.kind === "run");
  expect(runs).toHaveLength(1);
  expect(runs[0]!.started).toBe(false);
  expect(runs[0]!.status).toBe("start-failed");
  expect(view.spans.filter((span) => span.kind === "model")).toHaveLength(0);
  expect(view.stages.runStarted).toBeNull();
  expect(view.stages.firstModelRequest).toBeNull();
  await loadHarnesses();
});

test("the client's own measurement is stored, and the first report is the one that counts", () => {
  const created = queued("inspect the local summaries", "msg_client");
  markVisible(created.traceId!, { clientMs: 42.5 });
  markVisible(created.traceId!, { clientMs: 999 });
  markPainted(created.traceId!, { clientMs: 47, estimate: true });
  const view = traceView(created.traceId!)!;
  expect(view.visibleClientMs).toBe(42.5);
  expect(view.paintedClientMs).toBe(47);
  expect(view.paintedEstimate).toBe(true);
  // The server's receipt time is kept apart from the client's duration.
  expect(view.visibleAt).not.toBeNull();
  expect(view.stages.visible).not.toBeNull();
});

test("a request whose trace is far outside the newest rows is still ended by the task resting", async () => {
  const created = queued("inspect the local summaries", "msg_old");
  // More than the 500 rows a "newest traces" scan would have looked at.
  for (let i = 0; i < 520; i++) claimTrace({ clientMsgId: `noise_${i}`, digest: messageDigest("noise") });
  expect(traces(2000).length).toBeGreaterThan(500);
  const { settle } = await import("../src/engine/settle");
  settle(created.task!.id, "cancelled", "test");
  expect(traceView(created.traceId!)!.endedAt).not.toBeNull();
});

test("the report counts runs, not requests, and never fills the gap with the run count", async () => {
  setHarnesses([silentAdapter()]);
  const created = queued("inspect the local summaries", "msg_report", { route: undefined, effort: undefined });
  await run(created.task!.id);
  const report = traceReport();
  expect(report.runs.attempted).toBeGreaterThanOrEqual(1);
  expect(report.runs.started).toBeGreaterThanOrEqual(1);
  expect(report.model.unknown).toBeGreaterThanOrEqual(1);
  expect(report.model.requests).toBeNull();
  await loadHarnesses();
});
