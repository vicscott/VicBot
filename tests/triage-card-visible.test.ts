import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags } from "../src/flags";
import { intake } from "../src/engine/tasks";
import { loadHarnesses } from "../src/harness/registry";
import { idle, startWorker, stopWorker } from "../src/wake/worker";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * A gate the person is asked to answer has to be a conversation the client can show.
 *
 * The web client hides a conversation while its triage has not finished (`visible()` in ui/app.ts reads
 * `role === "triage" && meta.triageDone !== "1"`), so every terminal state of the front-desk triage
 * sets `triageDone`. The two states that ask the person something — the confirmation card and the
 * "which conversation does this continue?" card — were the two that did not. The record said the work
 * was waiting for an answer while the client said there was nothing to see, so the answer could only be
 * given from the CLI or a chat bridge.
 *
 * These tests pin the record half; `scripts/m16-approval-repro.ts` is the browser half.
 */

const me = { device: "test", scope: "full" as const };
const ORIGINAL = { ...process.env };

beforeAll(async () => {
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_NULL_DELAY_MS = "1";
  process.env.VICBOT_TELEMETRY = "0";
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
  startWorker();
});
afterAll(() => stopWorker());
beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  resetFlags();
});
afterEach(() => {
  resetFlags();
  for (const key of ["VICBOT_HARNESSES", "VICBOT_NULL_DELAY_MS", "VICBOT_TELEMETRY"]) {
    if (ORIGINAL[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL[key];
  }
});

const say = (text: string, opts: Parameters<typeof intake>[1] = {}): Task => {
  const result = intake(text, opts, me);
  if (!result.task) throw new Error("no task for " + JSON.stringify(text) + (result.answer ? ": answered " + (result.answer.text ?? "").slice(0, 120) : ": no answer either"));
  return result.task;
};
const get = (id: string) => db().task(id)!;

/** The rule the client applies before it will show a conversation at all. */
const clientShows = (task: Pick<Task, "role" | "meta">): boolean => !(task.role === "triage" && task.meta.triageDone !== "1");

test("a task parked on a confirmation card is a finished triage, not an unfinished one", async () => {
  const parked = say("请整理队列甲的随访表 #null:triage=dispatch:explore:quick:confirm");
  await idle(20_000);
  const after = get(parked.id);
  expect(after.status).toBe("waiting_input");
  expect(db().cards({ taskId: parked.id, open: true }).map((card) => card.kind)).toContain("approval");
  // What the client reads to decide whether to show the conversation at all.
  expect(after.meta.triageDone).toBe("1");
  expect(after.meta.triageMode).toBe("confirm");
  // The plan it was going to run is still there to approve.
  expect(after.meta.pendingTriagePlan).toBeString();
  expect(clientShows(after)).toBe(true);
});

test("a task parked on a conversation-choice card is a finished triage too", async () => {
  // The other gate that asked the person something. It reads the same client rule, so it had the same
  // hole: the record waited for a choice while the client showed nothing to choose from.
  const earlier = say("整理队列甲的随访表，先只看目录结构 #null:triage=dispatch:explore:quick");
  await idle(20_000);
  expect(db().task(earlier.id)!.status).toBe("done");

  // From Home, not a fresh conversation: only that shape is allowed to continue an earlier one.
  // The verb is a strong one on purpose: "接着…继续整理" is read as asking about the record (RECALL
  // matches 接着/刚才 and 整理 alone is not an action verb), so it never reaches the gate at all. That
  // phrasing is reported as a known limitation.
  const parked = say("接着刚才那份随访表重跑一遍 #null:triage=locate");
  await idle(20_000);
  const after = get(parked.id);
  expect(after.status).toBe("waiting_input");
  expect(after.meta.triageMode).toBe("locate");
  expect(after.meta.triageDone).toBe("1");
  expect(clientShows(after)).toBe(true);
  const card = db().cards({ taskId: parked.id, open: true }).find((c) => c.data?.triageLocate === "1");
  expect(card).toBeDefined();
  // The card offers the conversation the words actually continue, and the way out.
  expect(card!.options.map((option) => option.id)).toContain(`use:${earlier.id}`);
  expect(card!.options.map((option) => option.id)).toContain("new");
});

test("choosing a conversation on that card does the work there, exactly once", async () => {
  const earlier = say("整理队列甲的随访表，先只看目录结构 #null:triage=dispatch:explore:quick");
  await idle(20_000);
  const parked = say("接着刚才那份随访表重跑一遍 #null:triage=locate");
  await idle(20_000);
  const card = db().cards({ taskId: parked.id, open: true }).find((c) => c.data?.triageLocate === "1")!;
  const { answerCard } = await import("../src/engine/tasks");
  const work = () => db().runs(earlier.id).filter((run) => run.templateRole !== "triage").length;
  const before = work();
  answerCard(card.id, `use:${earlier.id}`, null, me);
  await idle(20_000);
  // The choice moved the work into the conversation it names, and the front-desk task is retired
  // rather than left open on a screen nobody can see.
  const parkedAfter = get(parked.id);
  expect(parkedAfter.status).toBe("cancelled");
  expect(parkedAfter.statusReason).toContain(earlier.id);
  expect(parkedAfter.meta.mergedInto).toBe(earlier.id);
  expect(work()).toBe(before + 1);
  // Answering the same card twice is refused, so a double click cannot dispatch twice.
  expect(() => answerCard(card.id, `use:${earlier.id}`, null, me)).toThrow(/already answered/);
  expect(work()).toBe(before + 1);
});

test("a question parked by an older release is made visible again, and nothing else is touched", async () => {
  // The record an earlier release wrote: waiting for an answer, an open card, and no triageDone —
  // because the gate that parked it did not write one. Reproduced by removing the flag the fix writes.
  const parked = say("请整理队列甲的随访表 #null:triage=dispatch:explore:quick:confirm");
  await idle(20_000);
  const original = get(parked.id);
  const stale: Task = { ...original, meta: { ...original.meta } };
  delete stale.meta.triageDone;
  db().putTask(stale);
  expect(clientShows(get(parked.id))).toBe(false);

  // A triage that is still running is not repaired, and neither is work that is not a triage.
  const running: Task = { ...original, id: "trunning0001", rootId: "trunning0001", status: "working", meta: { ...original.meta, triageDone: "0" } };
  delete running.meta.triageDone;
  db().putTask(running);
  db().putTask({ ...original, id: "tworker00001", rootId: "tworker00001", role: "explore", status: "waiting_input", meta: { ...original.meta, triageDone: "" } });

  const { repairParkedTriage } = await import("../src/engine/tasks");
  expect(repairParkedTriage()).toBe(1);
  // The parked question is now the conversation the client will show, and it is answerable.
  expect(get(parked.id).meta.triageDone).toBe("1");
  expect(clientShows(get(parked.id))).toBe(true);
  expect(get("trunning0001").meta.triageDone).toBeUndefined();
  expect(get("tworker00001").meta.triageDone).toBe("");
  // Idempotent: a second pass has nothing left to write.
  expect(repairParkedTriage()).toBe(0);
});

test("the rule still hides a conversation whose triage has not run", () => {
  expect(clientShows({ role: "triage", meta: {} })).toBe(false);
  expect(clientShows({ role: "triage", meta: { triageDone: "1" } })).toBe(true);
  expect(clientShows({ role: "explore", meta: {} })).toBe(true);
});

test("answering the parked card releases the work exactly once", async () => {
  const parked = say("请整理队列甲的随访表 #null:triage=dispatch:explore:quick:confirm");
  await idle(20_000);
  const card = db().cards({ taskId: parked.id, open: true }).find((c) => c.kind === "approval")!;
  const { answerCard } = await import("../src/engine/tasks");
  answerCard(card.id, "approve", "go ahead", me);
  await idle(20_000);
  const after = get(parked.id);
  expect(after.status).toBe("done");
  expect(after.meta.triageApproved).toBe("1");
  // Exactly one run did the work after the approval: approving twice would leave two.
  expect(db().runs(parked.id).filter((run) => run.templateRole !== "triage")).toHaveLength(1);
});
