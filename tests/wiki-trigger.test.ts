import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { digestFor, observe, recordObservation } from "../src/consistency";
import { linkDeliveredAnswer } from "../src/delivery-check";
import { listPages } from "../src/wiki";
import { drainWikiQueue, queuedJobs } from "../src/wiki";
import { queueWikiFromReport } from "../src/wiki-triggers";
import { resetFlags, setFlag } from "../src/flags";
import type { Task } from "../src/types";

let home = "";
// Flags and the memory root are process-wide: a test that changes them and does not put them back
// makes the next file fail for a reason that has nothing to do with what it tests.
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

afterEach(() => {
  resetFlags();
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-wikitrigger-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  setFlag("wiki.write", true);
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t1",
    title: "标准化口径复核",
    goal: "g",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "done",
    statusReason: null,
    rootId: "t1",
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 5, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result:
      "A 用 mean-centering，B 用 z-score：两者的标准化口径不同，因此同一批数据的两份结论不能直接比较。" +
      "先对齐口径，再在同一批次里重跑，弃风率按两种口径各记一次；C 的样本标签还没有对齐，所以 C 没有重跑。",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  } as Task;
}

function checkedReport(over: Partial<Task> = {}): Task {
  const report = task(over);
  const answer = "主分析样本量 n=44。" + report.result!;
  report.result = answer;
  db().putTask(report);
  const digest = digestFor({ ask: "主分析样本量是多少？", decisions: [{ subject: "主分析样本量", state: "current", value: "44" }], pages: [] });
  recordObservation({ taskId: report.id, runId: "r1", traceId: null, digest, observation: observe(answer, digest), answer });
  const row = db().addThread({ author: "host", kind: "report", text: answer, taskId: report.id, cardId: null, pointer: null, delivery: "sent" });
  linkDeliveredAnswer({ threadId: row.id, taskId: report.id, answer });
  return report;
}

test("an accepted answer becomes a job, and the job becomes a page", () => {
  const delivered = checkedReport();
  const result = queueWikiFromReport(delivered, delivered.result!);
  expect(result.reason).toBeNull();
  expect(result.enqueued).not.toBeNull();
  expect(queuedJobs()).toHaveLength(1);
  const report = drainWikiQueue();
  expect(report.applied).toBe(1);
  const pages = listPages();
  expect(pages).toHaveLength(1);
  expect(pages[0]!.title).toBe("标准化口径复核");
  // The page cites the task it came from: a claim nobody can trace is not a wiki claim.
  expect(pages[0]!.sources[0]!.id).toBe("t1");
});

test("a failed or cancelled round is not a conclusion", () => {
  for (const status of ["failed", "cancelled", "blocked", "working"] as const) {
    const result = queueWikiFromReport(task({ status, id: `t-${status}` }), task().result!);
    expect(result.enqueued).toBeNull();
    expect(result.reason).toContain(status);
  }
  expect(queuedJobs()).toHaveLength(0);
});

test("the flag is checked, and a role without knowledge is refused even when it is on", () => {
  setFlag("wiki.write", false);
  const off = queueWikiFromReport(task(), task().result!);
  expect(off.enqueued).toBeNull();
  expect(off.reason).toContain("wiki.write");
  setFlag("wiki.write", true);
  // A coder does not read organized knowledge, so it has nothing to contribute to it either.
  const coder = queueWikiFromReport(task({ role: "build" }), task().result!);
  expect(coder.enqueued).toBeNull();
  expect(coder.reason).toContain("organized knowledge");
  expect(queuedJobs()).toHaveLength(0);
});

test("a short answer is not a page", () => {
  const result = queueWikiFromReport(task(), "Done.");
  expect(result.enqueued).toBeNull();
  expect(result.reason).toContain("too short");
});

test("the same round does not queue twice", () => {
  const at = 1_700_000_000_000;
  // Retry the same source revision, even if the clock ticks between deliveries.
  const report = checkedReport({ updatedAt: at });
  const first = queueWikiFromReport(report, report.result!, at);
  expect(first.enqueued).not.toBeNull();
  expect(queueWikiFromReport(report, report.result!, at + 1000).enqueued).toBe(first.enqueued);
  // The job id is derived from the page and the payload, so an identical intent is one row.
  expect(queuedJobs()).toHaveLength(1);
});
