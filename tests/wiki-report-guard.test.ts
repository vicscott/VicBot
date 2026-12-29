import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags, setFlag } from "../src/flags";
import { digestFor, observe, recordObservation } from "../src/consistency";
import { linkDeliveredAnswer } from "../src/delivery-check";
import { drainWikiQueue, enqueueWikiJob, listPages, queuedJobs, readablePages } from "../src/wiki";
import { grantForTask } from "../src/context/scope";
import { retrieve } from "../src/knowledge/retrieve";
import { queueWikiFromReport } from "../src/wiki-triggers";
import type { Task } from "../src/types";

/**
 * A page is a claim about what we currently think, so the answer it comes from has to be checkable.
 *
 * The delivery row and the check row are written by the engine, and both are keyed by identifiers the
 * record already holds: the reply row, the run that wrote it, and the digest of the words. This file
 * builds that pair for real and then asks the wiki path whether it will settle a page on top of it.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-wikiguard-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  resetFlags();
  setFlag("wiki.write", true);
});

// A fixture home that outlives the file points later files at a directory this one made.
afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

function task(over: Partial<Task> = {}): Task {
  const stored = {
    id: "t1",
    title: "队列戊主分析复核",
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
    result: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...over,
  } as Task;
  db().putTask(stored);
  return stored;
}

/** The check the engine runs on an answer before it is delivered. */
function check(input: { taskId: string; runId: string; answer: string; current: string }): void {
  const digest = digestFor({
    ask: "队列戊主分析样本量是多少？",
    decisions: [{ subject: "队列戊主分析样本量 n= ，伪影样本保留。", state: "current", value: input.current }],
    pages: [],
  });
  recordObservation({ taskId: input.taskId, runId: input.runId, traceId: null, digest, observation: observe(input.answer, digest), answer: input.answer });
}

/** The report row the person saw, plus the delivery binding the engine writes next to it. */
function deliver(input: { taskId: string; answer: string; delivery?: "sent" | "suppressed" }): number {
  const delivery = input.delivery ?? "sent";
  const row = db().addThread({
    author: "host",
    kind: "report",
    text: input.answer,
    taskId: input.taskId,
    cardId: null,
    pointer: "task:" + input.taskId,
    delivery,
  });
  if (delivery === "sent") linkDeliveredAnswer({ threadId: row.id, taskId: input.taskId, answer: input.answer });
  return row.id;
}

const LONG = "**结论：**队列戊主分析样本量 n=44，按复核后的排除标准保留全部受试者，主分析沿用原方案；复核脚本与运行日志均已存档，质控阈值与上一版一致，未再剔除，也无需重跑。";
const WRONG = "**结论：**队列戊主分析样本量 n=999，伪影样本全部剔除，主分析作废；复核记录里写的是 n=41，与已定的 n=44 不一致，这里仍按 999 陈述，并在依据段重复 n=999 作为主分析口径，随后按该数值重算全部区间。";

function say(t: Task, text: string) {
  return db().addThread({ taskId: t.id, author: "person", kind: "say", text, delivery: "sent", pointer: null, cardId: null });
}

function queueSample() {
  const t = task();
  say(t, "决定：样本量改为 n=44。");
  check({ taskId: t.id, answer: LONG, current: "44", runId: "initial" });
  deliver({ taskId: t.id, answer: LONG });
  expect(queueWikiFromReport(t, LONG).enqueued).toBeTruthy();
  return t;
}

test("a correction after enqueue prevents an obsolete report from being applied or queued again", () => {
  const t = queueSample();
  say(t, "决定：样本量更正为 n=46。");
  expect(drainWikiQueue().applied).toBe(0);
  expect(listPages()).toHaveLength(0);
  expect(queueWikiFromReport(t, LONG).enqueued).toBeNull();
});

test("the old page survives for history while current retrieval cites the actual correction", () => {
  const t = queueSample();
  const grant = grantForTask(t);
  expect(drainWikiQueue().applied).toBe(1);
  const original = listPages();
  for (const text of ["决定：随访期修正为 12 周。", "样本量更正为 n=46 吗？", "暂时不要改为 n=46。", "决定：样本量改为 n=44。"]) say(t, text);
  expect(readablePages(grant)).toHaveLength(1);
  const change = say(t, "更正：主分析样本量改为 n=46，保留伪影。");
  expect(readablePages(grant)).toHaveLength(0);
  expect(listPages()).toEqual(original);
  // A later assistant repetition does not reverse the person's change.
  deliver({ taskId: t.id, answer: LONG });
  const current = retrieve("样本量是多少", "current", grant).hits;
  expect(current.some(h => h.kind === "message" && h.ref === String(change.id) && h.snippet.includes("n=46"))).toBe(true);
  expect(current.some(h => h.snippet.includes("n=44"))).toBe(false);
  expect(retrieve("样本量是多少", "history", grant).hits.some(h => h.kind === "wiki" && h.state === "superseded")).toBe(true);
});

test("a withdrawn or other-task change cannot retire the report", () => {
  const t = queueSample();
  const text = "决定：样本量更正为 n=46。";
  say(task({ id: "other", rootId: "other" }), text);
  db().putNote({ id: "withdrawn", taskId: t.id, text, mode: "push", status: "withdrawn", device: "local",
    createdAt: Date.now(), readAt: null, attachments: [] });
  db().addThread({ taskId: t.id, author: "person", kind: "say", text, delivery: "sent", pointer: null, cardId: null,
    frame: { decision: "continue", taskId: t.id, reason: "explicit", confidence: 1, alt: null, noteId: "withdrawn" } });
  expect(drainWikiQueue().applied).toBe(1);
  const grant = grantForTask(t);
  expect(readablePages(grant)).toHaveLength(1);
  expect(retrieve("样本量是多少", "current", grant).hits.some(h => h.snippet.includes("n=46"))).toBe(false);
});

test("a conflicting delivery is not queued at all", () => {
  const t = task();
  check({ taskId: t.id, runId: "r-conflict", answer: WRONG, current: "44" });
  deliver({ taskId: t.id, answer: WRONG });
  const result = queueWikiFromReport(t, WRONG);
  expect(result.enqueued).toBeNull();
  expect(result.reason).toContain("conflict");
  expect(queuedJobs()).toHaveLength(0);
  expect(drainWikiQueue().applied).toBe(0);
  expect(listPages()).toHaveLength(0);
});

test("a conflict that becomes visible after the enqueue still never becomes a page", () => {
  const t = task();
  check({ taskId: t.id, runId: "r-later", answer: LONG, current: "44" });
  deliver({ taskId: t.id, answer: LONG });
  const queued = queueWikiFromReport(t, LONG, 1_000);
  expect(queued.enqueued).not.toBeNull();
  // The record is corrected after the page was queued: what was consistent at 10:00 is a conflict at
  // 10:05, and the queue is drained at 10:06.
  check({ taskId: t.id, runId: "r-later", answer: LONG, current: "999" });
  const report = drainWikiQueue(10, 2_000);
  expect(report.applied).toBe(0);
  expect(report.conflicts).toBe(1);
  expect(listPages()).toHaveLength(0);
});

test("two reports on one task are judged separately, never through the task's latest result", () => {
  const t = task();
  // The newest report is the wrong one. A guard that read the task's result would either bless it or
  // condemn the older, correct report along with it.
  const withLatest = { ...t, result: WRONG };
  check({ taskId: t.id, runId: "r-right", answer: LONG, current: "44" });
  const rightRow = deliver({ taskId: t.id, answer: LONG });
  check({ taskId: t.id, runId: "r-wrong", answer: WRONG, current: "44" });
  deliver({ taskId: t.id, answer: WRONG });
  const first = queueWikiFromReport(withLatest, LONG, 1_000);
  expect(first.enqueued).not.toBeNull();
  const second = queueWikiFromReport(withLatest, WRONG, 1_100);
  expect(second.enqueued).toBeNull();
  const report = drainWikiQueue(10, 2_000);
  expect(report.applied).toBe(1);
  const pages = listPages();
  expect(pages).toHaveLength(1);
  expect(pages[0]!.body).toContain("n=44");
  expect(pages[0]!.body).not.toContain("n=999");
  expect(pages[0]!.sources[0]!.id).toBe(t.id);
  expect(rightRow).toBeGreaterThan(0);
});

test("two reports with the same body cannot be told apart, so the row has to be named", () => {
  const t = task();
  check({ taskId: t.id, runId: "r-a", answer: LONG, current: "44" });
  const one = deliver({ taskId: t.id, answer: LONG });
  const two = deliver({ taskId: t.id, answer: LONG });
  const ambiguous = queueWikiFromReport(t, LONG, 1_000);
  expect(ambiguous.enqueued).toBeNull();
  expect(ambiguous.reason).toContain("name");
  // Named explicitly, the same text is unambiguous: the caller knows which row it is.
  const named = queueWikiFromReport(t, LONG, 1_000, two);
  expect(named.enqueued).not.toBeNull();
  expect(one).not.toBe(two);
});

test("a row that was never delivered, or was suppressed, is not evidence a page may rest on", () => {
  const t = task();
  check({ taskId: t.id, runId: "r-quiet", answer: LONG, current: "44" });
  const quiet = deliver({ taskId: t.id, answer: LONG, delivery: "suppressed" });
  const suppressed = queueWikiFromReport(t, LONG);
  expect(suppressed.enqueued).toBeNull();
  expect(suppressed.reason).toContain("delivered");
  const silent = queueWikiFromReport(t, LONG, 1_000, quiet);
  expect(silent.enqueued).toBeNull();
  // A report row with no delivery binding at all: the check never saw the words that were shown.
  const row = db().addThread({ author: "host", kind: "report", text: LONG, taskId: t.id, cardId: null, pointer: "task:" + t.id, delivery: "sent" });
  expect(queueWikiFromReport(t, LONG, 1_000, row.id).enqueued).toBeNull();
  expect(queuedJobs()).toHaveLength(0);
});

test("a role without knowledge is still refused, before any of this", () => {
  const t = task({ role: "build" });
  const result = queueWikiFromReport(t, LONG);
  expect(result.enqueued).toBeNull();
  expect(result.reason).toContain("organized knowledge");
});

test("a trusted report still becomes a page, with its task as the source", () => {
  const t = task();
  check({ taskId: t.id, runId: "r-good", answer: LONG, current: "44" });
  deliver({ taskId: t.id, answer: LONG });
  const queued = queueWikiFromReport(t, LONG, 1_000);
  expect(queued.enqueued).not.toBeNull();
  const report = drainWikiQueue(10, 2_000);
  expect(report.applied).toBe(1);
  const pages = listPages();
  expect(pages).toHaveLength(1);
  expect(pages[0]!.body).toContain("n=44");
  expect(pages[0]!.sources[0]!.id).toBe(t.id);
});

test("a missing delivery cannot become a task report, even through a legacy job", () => {
  const t = task();
  check({ taskId: t.id, runId: "missing", answer: WRONG, current: "44" });
  expect(queueWikiFromReport(t, WRONG).enqueued).toBeNull();
  enqueueWikiJob({ pageId: "wiki:topics:legacy", reason: "task-done", payload: JSON.stringify({
    kind: "topics", title: "未绑定", body: WRONG, sources: [{ id: t.id, kind: "task", version: "1" }], scope: "personal:local",
  }) });
  expect(drainWikiQueue().applied).toBe(0);
  expect(listPages()).toHaveLength(0);
});

test("a named row cannot authorize appended claims or survive a changed payload", () => {
  const t = task();
  check({ taskId: t.id, runId: "append", answer: LONG, current: "44" });
  const id = deliver({ taskId: t.id, answer: LONG });
  expect(queueWikiFromReport(t, LONG + WRONG, 1000, id).enqueued).toBeNull();
  const queued = queueWikiFromReport(t, LONG, 1000, id);
  expect(queued.enqueued).not.toBeNull();
  const payload = JSON.parse(queuedJobs()[0]!.payload);
  payload.body += WRONG;
  db().db.query("UPDATE wiki_job SET payload = ? WHERE id = ?").run(JSON.stringify(payload), queued.enqueued);
  expect(drainWikiQueue().applied).toBe(0);
  expect(listPages()).toHaveLength(0);
});

test("a different report cannot borrow another answer's consistency result", () => {
  const t = task();
  check({ taskId: t.id, runId: "different", answer: LONG, current: "44" });
  const row = deliver({ taskId: t.id, answer: LONG });
  db().db.query("UPDATE thread SET text = ? WHERE id = ?").run(WRONG, row);
  expect(queueWikiFromReport(t, WRONG, 1000, row).enqueued).toBeNull();
});

test("a check without a comparable decision does not establish consistency", () => {
  const t = task();
  const digest = digestFor({ ask: "复核", decisions: [], pages: [] });
  recordObservation({ taskId: t.id, runId: "no-basis", traceId: null, digest, observation: observe(LONG, digest), answer: LONG });
  const id = deliver({ taskId: t.id, answer: LONG });
  expect(queueWikiFromReport(t, LONG, 1000, id).enqueued).toBeNull();
});

test("a queued report cannot outlive the task's knowledge permission", () => {
  const t = task();
  check({ taskId: t.id, runId: "revoked", answer: LONG, current: "44" });
  deliver({ taskId: t.id, answer: LONG });
  expect(queueWikiFromReport(t, LONG).enqueued).not.toBeNull();
  db().patchTask(t.id, { role: "build" });
  expect(drainWikiQueue().skipped).toBe(1);
  expect(listPages()).toHaveLength(0);
});

test("an explicit manual job keeps the manual path", () => {
  enqueueWikiJob({
    pageId: "wiki:topics:manual",
    reason: "remember",
    payload: JSON.stringify({ kind: "topics", title: "手写页", body: "这是一页由手工入口写入的内容，没有来自报告的绑定。", sources: [{ id: "t-manual", kind: "task", version: "1" }], scope: "personal:local" }),
  });
  const report = drainWikiQueue();
  expect(report.applied).toBe(1);
  expect(listPages().map((page) => page.title)).toEqual(["手写页"]);
});

test("a queued body that does not carry the report's own words is refused at the drain", () => {
  const t = task();
  check({ taskId: t.id, runId: "r-edit", answer: LONG, current: "44" });
  const row = deliver({ taskId: t.id, answer: LONG });
  const queued = queueWikiFromReport(t, LONG, 1_000);
  expect(queued.enqueued).not.toBeNull();
  // Someone rewrites the queued page after the fact: the binding no longer describes the body.
  db().db.query("UPDATE wiki_job SET payload = ? WHERE id = ?").run(
    JSON.stringify({ kind: "topics", title: "队列戊主分析复核", body: "改写后的正文，与原话无关。", sources: [{ id: t.id, kind: "task", version: "1" }], scope: "personal:local", report: { taskId: t.id, threadId: row } }),
    queued.enqueued,
  );
  const report = drainWikiQueue(10, 2_000);
  expect(report.applied).toBe(0);
  expect(listPages()).toHaveLength(0);
});
