import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestFor, observe, recordObservation } from "../src/consistency";
import { hashAnswer } from "../src/delivery-check";
import { refreshTopic, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task, ThreadRow } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

/**
 * Which delivered report a short-term finding may be marked against.
 *
 * One task can deliver several answers: a rework replaces the result, and the earlier row stays in the
 * conversation. A join that reads `task.result` marks every row with the newest answer, and a join that
 * takes "the newest observation with this text" cannot tell two runs apart. These tests pin the binding
 * to the row that was delivered and the run that wrote it.
 */

let home = "";
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-delivery-"));
  process.env.VICBOT_MEMORY_DIR = home;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previous;
  rmSync(home, { recursive: true, force: true });
});

const CORRECT = "**结论：**队列甲主分析样本量 n=44，伪影样本排除。";
const STALE = "**结论：**队列甲主分析改用 的样本量是 n=41。";

function makeTask(id = "tdeliver01", over: Partial<Task> = {}): Task {
  return {
    id,
    title: "队列甲主分析",
    goal: "队列甲主分析：定下样本量。",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "done",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: null,
    designated: null,
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { runs: 10, minutes: 30 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    result: null,
    ...over,
  } as Task;
}

const say = (taskId: string, text: string): ThreadRow =>
  db().addThread({ author: "person", kind: "say", text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" });

const report = (taskId: string, text: string): ThreadRow =>
  db().addThread({ author: "host", kind: "report", text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" });

/** One check row, as the engine writes it before delivery. */
function observed(taskId: string, answer: string, runId: string): void {
  const digest = digestFor({
    ask: "现在采用的主分析样本量是多少？",
    decisions: [
      { subject: "队列甲主分析改用 n= ，先按这个推进。", state: "superseded", value: "41" },
      { subject: "更正：队列甲主分析改用 n= ，伪影样本保留。", state: "current", value: "44" },
    ],
    pages: [],
  });
  recordObservation({ taskId, runId, traceId: null, digest, observation: observe(answer, digest), answer });
}

/**
 * What the ending writes: this reply row was answered by this run's text.
 *
 * The digest is the answer's, so a row whose displayed text is only a prefix of the answer cannot be
 * bound by accident.
 */
function delivered(taskId: string, row: ThreadRow, runId: string, answer: string): void {
  db().ledger({
    taskId,
    runId,
    action: "answer.delivered",
    initiator: "engine",
    device: null,
    detail: { threadId: row.id, answerHash: hashAnswer(answer) },
  });
}

const marked = (rootId: string, needle: string) =>
  (topicForRoot(rootId)?.findings ?? []).find((finding) => finding.text.includes(needle))?.unconfirmed ?? null;

const seed = (): Task => {
  const root = makeTask();
  db().putTask(root);
  say(root.id, "队列甲主分析改用 n=41，先按这个推进。");
  say(root.id, "更正：队列甲主分析改用 n=44，伪影样本保留。");
  return root;
};

describe("a task that delivered two answers", () => {
  test("the correct report is not marked; the conflicting one after it is", () => {
    const root = seed();
    const first = report(root.id, `Done: #x\n${CORRECT}`);
    const second = report(root.id, `Done: #x\n${STALE}`);
    observed(root.id, CORRECT, "r_correct");
    observed(root.id, STALE, "r_stale");
    delivered(root.id, first, "r_correct", CORRECT);
    delivered(root.id, second, "r_stale", STALE);
    // The task's own result is the newest answer; a join that reads it marks the older row too.
    db().putTask({ ...root, result: STALE });
    refreshTopic(root.id, { eventId: "two-reports" });

    expect(marked(root.id, "n=44")).toBeNull();
    expect(marked(root.id, "n=41")).toMatchObject({ current: "44", stated: "41", runId: "r_stale" });
  });

  test("the conflicting report is still marked when a correct answer replaced it later", () => {
    const root = seed();
    const first = report(root.id, `Done: #x\n${STALE}`);
    const second = report(root.id, `Done: #x\n${CORRECT}`);
    observed(root.id, STALE, "r_stale");
    observed(root.id, CORRECT, "r_correct");
    delivered(root.id, first, "r_stale", STALE);
    delivered(root.id, second, "r_correct", CORRECT);
    db().putTask({ ...root, result: CORRECT });
    refreshTopic(root.id, { eventId: "two-reports-reversed" });

    expect(marked(root.id, "n=41")).toMatchObject({ runId: "r_stale" });
    expect(marked(root.id, "n=44")).toBeNull();
  });

  test("two runs that produced the same words are not guessed apart", () => {
    const root = seed();
    const row = report(root.id, `Done: #x\n${STALE}`);
    // Same words, two different inputs: one compared against the decision, one against a record that
    // already held 41. Nothing in the text can tell them apart, so the binding has to come from the run.
    observed(root.id, STALE, "r_conflict");
    recordObservation({
      taskId: root.id,
      runId: "r_consistent",
      traceId: null,
      digest: digestFor({ ask: "x", decisions: [{ subject: "队列甲主分析改用 n= ，先按这个推进。", state: "current", value: "41" }], pages: [] }),
      observation: { verdict: "consistent", findings: [], basis: "same words, another input" },
      answer: STALE,
    });
    delivered(root.id, row, "r_consistent", STALE);
    db().putTask({ ...root, result: STALE });
    refreshTopic(root.id, { eventId: "same-words" });

    // The delivered run judged it consistent, so this row carries no mark, whatever the newer row says.
    expect(marked(root.id, "n=41")).toBeNull();
  });

  test("a row with no delivery record is unknown, not marked by the newest answer", () => {
    const root = seed();
    const row = report(root.id, `Done: #x\n${STALE}`);
    observed(root.id, STALE, "r_stale");
    // No delivery row: an old record that cannot be bound.
    db().putTask({ ...root, result: STALE });
    refreshTopic(root.id, { eventId: "unbound" });
    expect(row.id).toBeGreaterThan(0);
    expect(marked(root.id, "n=41")).toBeNull();
  });
});
