import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intake } from "../src/engine/tasks";
import { wake } from "../src/engine/loop";
import { applyEvent } from "../src/server";
import { loadHarnesses, setHarnesses, type Installed } from "../src/harness/registry";
import { parseManifest } from "../src/harness/manifest";
import { resetFlags, setFlag } from "../src/flags";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { traceById, traceView, traces } from "../src/trace";
import { traceReport } from "../src/trace-report";
import { caseCost, ledgerRecord, ledgerRemaining, openLedger } from "../evals/continuity/live-budget";

/**
 * M14.1b: the four things the third review found, as failing-without-it cases.
 *
 * 1. A message sent *while* a run is going was answered by nothing: its own trace had no run, its answer
 *    row named no request, and the note it became reached the next turn with no origin. The test below
 *    waits for the first run to be open before it sends, which is the barrier the earlier test lacked.
 * 2. A delivery id was treated as the message. Reusing it with different text — or with snapshot turned
 *    on — replayed the first answer from the delivery cache before anything looked at the content.
 * 3. The first model request was the *completion*, 350 ms after the run had answered, and a run that was
 *    never seen alive reported the moment we asked it to start. Cost that nobody reported was added as 0.
 * 4. The live budget authorised a run and then did not count it. The ledger is exercised here with
 *    synthetic run rows; live mode itself stays NOT RUN.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me = { device: "test", scope: "full" as const };
const loaded = loadHarnesses();
let home = "";

beforeEach(async () => {
  await loaded;
  home = mkdtempSync(join(tmpdir(), "vicbot-m141b-"));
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
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(test: () => boolean, ms = 4000): Promise<void> {
  const started = Date.now();
  while (!test()) {
    if (Date.now() - started > ms) throw new Error("timed out waiting for the condition");
    await pause(10);
  }
}

/** A harness whose reply is a stream of choices, so a test can hold a run open. */
function scripted(steps: { wait?: number; event: Record<string, unknown> }[]): Installed {
  const manifest = parseManifest({ id: "pi", name: "pi", protocol: "1.3", entry: { kind: "stdio", cmd: ["true"] }, probe: [], routes: ["explore"], roles: ["worker"] });
  return {
    manifest,
    adapter: {
      manifest,
      spawn: () => ({
        events: (async function* () {
          for (const step of steps) {
            if (step.wait) await pause(step.wait);
            yield step.event as never;
          }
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

test("a message sent while the run is open is answered by the next run, not by the one it interrupted", async () => {
  // The first run is held open long enough that the second message is written while it is running.
  process.env.VICBOT_NULL_DELAY_MS = "400";
  const a = queued("inspect the local summaries", "msg_A");
  const taskId = a.task!.id;
  const firstWake = run(taskId);
  await until(() => (traceView(a.traceId!)?.spans ?? []).some((span) => span.kind === "run" && span.endedAt === null));
  const b = intake("also inspect table two", { taskId, clientMsgId: "msg_B" }, me);
  // Waiting, not answered: nothing has consumed it yet, and it is not ended by somebody else's work.
  expect(traceById(b.traceId!)!.consumedAt).toBeNull();
  expect(traceById(b.traceId!)!.endedAt).toBeNull();
  await firstWake;
  // The turn that was running when B arrived did not answer B: B's trace still has no run span and no
  // ending. (A's own trace may still be open too — a task with a queued note has more work to do, and a
  // request is answered when the task rests, not when its first run ends. What matters is that B's
  // ending is not borrowed from a run that predates it.)
  expect(traceView(b.traceId!)!.spans.filter((span) => span.kind === "run")).toHaveLength(0);
  expect(traceById(b.traceId!)!.endedAt).toBeNull();
  expect(traceView(a.traceId!)!.spans.filter((span) => span.kind === "run" && span.charged)).toHaveLength(1);
  // The note's own event carries its own request, which is what the next turn will be charged to.
  const noteEvent = db().inbox(taskId).find((event) => event.kind === "note")!;
  expect(noteEvent.traceId).toBe(b.traceId!);
  await run(taskId);
  const later = traceView(b.traceId!)!;
  const runs = later.spans.filter((span) => span.kind === "run");
  expect(runs).toHaveLength(1);
  expect(runs[0]!.charged).toBe(true);
  expect(later.spans.some((span) => span.kind === "model")).toBe(true);
  expect(later.endedAt).not.toBeNull();
  // And the answer the person reads is that request's row, not the earlier report.
  const report = db()
    .thread(0, 50)
    .filter((row) => row.author === "host" && row.text.trim())
    .at(-1)!;
  expect(report.traceId).toBe(b.traceId!);
  // Two runs happened, and each is charged to the message that asked for it: A's own run to A, the
  // follow-up run to B. B's trace is not a second bill for A's work.
  expect(db().runs(taskId)).toHaveLength(2);
  expect(traceView(a.traceId!)!.spans.filter((span) => span.kind === "run" && span.charged).map((span) => span.runId)).toHaveLength(1);
  const aRun = traceView(a.traceId!)!.spans.find((span) => span.kind === "run" && span.charged)!.runId;
  const bRun = traceView(b.traceId!)!.spans.find((span) => span.kind === "run" && span.charged)!.runId;
  expect(aRun).not.toBe(bRun);
});

test("a request whose run was replaced before it reached the page is superseded, not answered", async () => {
  process.env.VICBOT_NULL_DELAY_MS = "300";
  const a = queued("inspect the local summaries", "msg_seq_a");
  const taskId = a.task!.id;
  const running = run(taskId);
  await until(() => (traceView(a.traceId!)?.spans ?? []).some((span) => span.kind === "run" && span.endedAt === null));
  const b = intake("also inspect table two", { taskId, clientMsgId: "msg_seq_b" }, me);
  await running;
  // B's turn: it is consumed, and while it runs a third message arrives, so nothing settles for B.
  const second = run(taskId);
  await until(() => (traceView(b.traceId!)?.spans ?? []).some((span) => span.kind === "run" && span.endedAt === null));
  const c = intake("also inspect table three", { taskId, clientMsgId: "msg_seq_c" }, me);
  await second;
  expect(traceById(b.traceId!)!.endedAt).toBeNull();
  // C's turn is the one that rests the task, and its report is the answer the person reads.
  await run(taskId);
  const bView = traceView(b.traceId!)!;
  expect(bView.status).toBe("superseded");
  expect(bView.answerAt).toBeNull();
  expect(bView.endedAt).not.toBeNull();
  const cView = traceView(c.traceId!)!;
  expect(cView.status).toBe("done");
  expect(cView.answerAt).not.toBeNull();
  expect(cView.answerRow).not.toBeNull();
  // The row C points at is a real row, and it is not the one A read.
  const row = db().thread(0, 50).find((entry) => entry.id === cView.answerRow)!;
  expect(row.author).toBe("host");
  expect(row.traceId).toBe(c.traceId!);
});

test("a note to a finished task continues it, and the continuation is that note's", async () => {
  const a = queued("inspect the local summaries", "msg_done_1");
  await run(a.task!.id);
  expect(db().task(a.task!.id)!.status).toBe("done");
  const b = intake("and the second table?", { taskId: a.task!.id, clientMsgId: "msg_done_2" }, me);
  await run(a.task!.id);
  const view = traceView(b.traceId!)!;
  expect(view.spans.filter((span) => span.kind === "run")).toHaveLength(1);
  expect(view.endedAt).not.toBeNull();
  expect(db().task(a.task!.id)!.status).toBe("done");
});

test("the same delivery id with a different message is refused, not replayed from the cache", () => {
  const first = applyEvent({ type: "say", text: "inspect the first summary", id: "del_1", clientMsgId: "msg_one", fresh: true, route: "explore", effort: "quick", cwd: home }, me) as { traceId?: string };
  expect(first.traceId).toBeTruthy();
  let conflict: { status?: number; message?: string } | null = null;
  try {
    applyEvent({ type: "say", text: "something else entirely", id: "del_1", clientMsgId: "msg_one", fresh: true, route: "explore", effort: "quick", cwd: home }, me);
  } catch (err) {
    conflict = err as { status?: number; message?: string };
  }
  expect(conflict?.status).toBe(409);
  expect(conflict?.message ?? "").toContain("different message");
  // The first message keeps its record, and nothing executed twice.
  expect(traceById(first.traceId!)!.taskId).toBeTruthy();
});

test("a delivery id cannot be lent to a different message, even under a new client id", () => {
  const body = { type: "say", text: "inspect the first summary", id: "del_share", clientMsgId: "msg_share", fresh: true, route: "explore", effort: "quick", cwd: home };
  const first = applyEvent({ ...body }, me) as { traceId?: string; task?: { id: string } };
  expect(first.task).toBeDefined();
  // The review's probe: the same delivery id, a *new* client message id and different words. Falling
  // through to intake created a second task and replaced the stored response, so the first message lost
  // its delivery record to the one that displaced it.
  let conflict: { status?: number; message?: string } | null = null;
  try {
    applyEvent({ ...body, text: "a different analysis entirely", clientMsgId: "msg_other" }, me);
  } catch (err) {
    conflict = err as { status?: number; message?: string };
  }
  expect(conflict?.status).toBe(409);
  expect(conflict?.message ?? "").toContain("delivery id");
  expect(db().tasks()).toHaveLength(1);
  // The cache was not overwritten: the original message still replays to the original task.
  const replay = applyEvent({ ...body }, me) as { traceId?: string; task?: { id: string } };
  expect(replay.task?.id).toBe(first.task!.id);
  expect(replay.traceId).toBe(first.traceId!);
  // And a legacy row — stored before digests existed — still replays rather than conflicting.
  db().db.run("UPDATE idempotency SET digest = NULL WHERE id = ?", ["test:del_share"]);
  const legacy = applyEvent({ ...body, text: "a different analysis entirely" }, me) as { traceId?: string };
  expect(legacy.traceId).toBe(first.traceId!);
});

test("the same delivery id with an option that changes the work is a different request", () => {
  const first = applyEvent({ type: "say", text: "inspect the first summary", id: "del_2", clientMsgId: "msg_two", fresh: true, route: "explore", effort: "quick", cwd: home }, me) as { traceId?: string };
  let conflict: { status?: number } | null = null;
  try {
    applyEvent({ type: "say", text: "inspect the first summary", id: "del_2", clientMsgId: "msg_two", fresh: true, route: "explore", effort: "quick", cwd: home, snapshot: true }, me);
  } catch (err) {
    conflict = err as { status?: number };
  }
  // Snapshot writes a baseline of the folder; the same words are a different request with it on.
  expect(conflict?.status).toBe(409);
  expect(traceById(first.traceId!)!.taskId).toBeTruthy();
});

test("an older delivery row without a digest still replays, so a retry is not a 409", () => {
  const first = applyEvent({ type: "say", text: "inspect the first summary", id: "del_legacy", clientMsgId: "msg_legacy", fresh: true, route: "explore", effort: "quick", cwd: home }, me) as { traceId?: string };
  // What a row written before digests existed looks like.
  db().db.run("UPDATE idempotency SET digest = NULL WHERE id = ?", ["test:del_legacy"]);
  const again = applyEvent({ type: "say", text: "inspect the first summary", id: "del_legacy", clientMsgId: "msg_legacy", fresh: true, route: "explore", effort: "quick", cwd: home }, me) as { traceId?: string };
  expect(again.traceId).toBe(first.traceId!);
  expect(db().tasks()).toHaveLength(1);
});

test("a run is timed from when it was asked to start, began, and first reported usage — three facts", async () => {
  setHarnesses([
    scripted([
      { wait: 60, event: { kind: "text", text: "the answer" } },
      { wait: 40, event: { kind: "usage", input: 10, output: 2, cacheRead: 0, cost: 0.02, costReported: true } },
      { wait: 300, event: { kind: "exit", code: 0 } },
    ]),
  ]);
  const created = intake("inspect the local summaries", { route: "explore", effort: "quick", cwd: home, clientMsgId: "msg_clock" }, me);
  await run(created.task!.id);
  const view = traceView(created.traceId!)!;
  expect(view.stages.runAttempted).not.toBeNull();
  expect(view.stages.runStarted).not.toBeNull();
  // The run started when it produced something, not when we asked it to: those are 60 ms apart here.
  expect(view.stages.runStarted! - view.stages.runAttempted!).toBeGreaterThan(30);
  // The usage arrived 40 ms after the text and 300 ms before the exit. Its time is the usage time.
  expect(view.stages.firstUsage).not.toBeNull();
  expect(view.stages.firstUsage! - view.stages.runStarted!).toBeGreaterThan(20);
  expect(view.stages.firstUsage! - view.stages.runStarted!).toBeLessThan(200);
  // Nothing said when the request started, so there is no first-request time to report.
  const model = view.spans.find((span) => span.kind === "model" && span.real)!;
  expect(model.requestStartAt).toBeNull();
  expect(view.stages.firstModelRequest).toBeNull();
  await loadHarnesses();
});

test("a run that never showed a sign of life has no start time, only an attempt", async () => {
  const manifest = parseManifest({ id: "pi", name: "pi", protocol: "1.3", entry: { kind: "stdio", cmd: ["true"] }, probe: [], routes: ["explore"], roles: ["worker"] });
  setHarnesses([
    {
      manifest,
      adapter: {
        manifest,
        spawn: () => ({ events: (async function* () {})(), sessionId: () => null, kill: () => {} }),
      },
      available: true,
      version: "test",
      problem: null,
    } as unknown as Installed,
  ]);
  const created = intake("inspect the local summaries", { route: "explore", effort: "quick", cwd: home, clientMsgId: "msg_silent" }, me);
  await run(created.task!.id);
  const view = traceView(created.traceId!)!;
  expect(view.stages.runAttempted).not.toBeNull();
  expect(view.stages.runStarted).toBeNull();
  expect(view.stages.firstUsage).toBeNull();
  await loadHarnesses();
});

test("an unreported cost is unknown, not free — and the report says how much it covers", async () => {
  setHarnesses([
    scripted([
      { event: { kind: "text", text: "the answer" } },
      { event: { kind: "usage", input: 10, output: 2, cacheRead: 0, cost: 0, costReported: false } },
      { event: { kind: "exit", code: 0 } },
    ]),
  ]);
  const created = intake("inspect the local summaries", { route: "explore", effort: "quick", cwd: home, clientMsgId: "msg_cost" }, me);
  await run(created.task!.id);
  const report = traceReport();
  expect(report.model.realRuns).toBeGreaterThan(0);
  expect(report.model.cost).toBeNull();
  expect(report.model.costReported).toBe(0);
  expect(report.model.costUnknown).toBeGreaterThan(0);
  // Tokens are a different field and they *were* reported: the run said how much it used and not what it
  // cost. A report that treated the two the same would either invent a price or discard a count.
  expect(report.model.tokens).not.toBeNull();
  expect(report.model.tokensReported).toBeGreaterThan(0);
  // Zero would have been a number. The absence is the measurement.
  expect(report.model.cost).not.toBe(0);
  await loadHarnesses();
});

test("the ledger adds up reported cost, stops at the cap, and refuses a case it cannot account for", () => {
  const ledger = openLedger(0.5);
  const first = ledgerRecord(ledger, { cost: 0.2, runs: 2, reported: 2, unknown: 0, tokens: 100 });
  expect(first.ok).toBe(true);
  expect(ledger.spent).toBe(0.2);
  expect(ledgerRemaining(ledger)).toBe(0.3);
  // The last case that reaches the cap is still counted: it was paid for.
  const second = ledgerRecord(ledger, { cost: 0.3, runs: 1, reported: 1, unknown: 0, tokens: 50 });
  expect(second.ok).toBe(false);
  expect(ledger.spent).toBe(0.5);
  expect(ledgerRemaining(ledger)).toBe(0);
  expect(ledger.stop).toContain("cap is reached");
  // A case that could not say what it spent stops the loop even under a tiny total.
  const other = openLedger(10);
  const unknown = ledgerRecord(other, { cost: null, runs: 2, reported: 1, unknown: 1, tokens: 10 });
  expect(unknown.ok).toBe(false);
  expect(other.stop).toContain("cannot be added up");
  expect(other.spent).toBe(0);
  // A cap of zero is not a budget.
  expect(() => openLedger(0)).toThrow();
});

test("one case's cost is the sum of its runs, and one silent run makes it unknown", () => {
  expect(caseCost([]).cost).toBe(0);
  expect(caseCost([{ usageCostReported: true, usage: { cost: 0.01, input: 1, output: 2, cacheRead: 0 } }])).toEqual({ cost: 0.01, runs: 1, reported: 1, unknown: 0, tokens: 3 });
  const mixed = caseCost([
    { usageCostReported: true, usage: { cost: 0.02, input: 5, output: 1, cacheRead: 0 } },
    { usageCostReported: false, usage: { cost: 0, input: 5, output: 1, cacheRead: 0 } },
  ]);
  expect(mixed.cost).toBeNull();
  expect(mixed.reported).toBe(1);
  expect(mixed.unknown).toBe(1);
  // Tokens are a different field: they are summed from what each run did report.
  expect(mixed.tokens).toBe(12);
});

test("the report counts a run once no matter how many requests it answered", () => {
  const first = queued("inspect the local summaries", "msg_count_1");
  const second = intake("one more thing", { taskId: first.task!.id, clientMsgId: "msg_count_2" }, me);
  void second;
  return run(first.task!.id).then(() => {
    const report = traceReport();
    const runIds = new Set(traces(100).flatMap((row) => traceView(row.traceId)?.spans ?? []).filter((span) => span.kind === "run").map((span) => span.runId));
    expect(report.runs.attempted).toBe(runIds.size);
  });
});
