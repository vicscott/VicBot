import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { continuityRecords, resetContinuityRecords } from "../src/continuity/metrics";
import { boundTopic, clearBinding } from "../src/continuity/binding";
import { bindingKey } from "../src/continuity/host";
import { personalScope, recentTopics, refreshTopic } from "../src/recent-topic";
import { startOfLocalDay } from "../src/continuity/intent";
import { recallAnswer, whenLabel } from "../src/continuity/recall";
import { intake, message } from "../src/engine/tasks";
import { loadHarnesses } from "../src/harness/registry";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import { setFlag } from "../src/flags";

const me = { device: "test", scope: "full" as const };
const phone = { device: "phone", scope: "standard" as const };
/**
 * Local noon, N days before today.
 *
 * The previous value was "now minus 26 hours", which is yesterday only while the local clock reads
 * after 02:00. Taken at 01:36 it is the day *before* yesterday, so the same test failed in UTC and
 * passed in Hong Kong — a date dependency, not a behaviour. Noon has no such edge: subtracting a
 * fixed offset from it cannot cross a midnight.
 */
function localNoon(daysAgo: number): number {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(12, 0, 0, 0);
  return d.getTime();
}

const yesterday = localNoon(1);

beforeAll(async () => {
  await loadHarnesses();
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetContinuityRecords();
});

afterAll(() => {});

/** A conversation that finished yesterday about two normalization schemes and an unrerun sample. */
function seedYesterday(): { root: string; personRow: number; reportRow: number } {
  const store = db();
  const t = {
    id: "tcont000001",
    title: "标准化流程复核",
    goal: "把 A/B 两套标准化流程对齐，并重跑样本 C",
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
    rootId: "tcont000001",
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: "**结论：** A 与 B 的标准化口径不同，C 还没有重跑。",
    createdAt: yesterday,
    updatedAt: yesterday,
  } as unknown as Task;
  store.putTask(t);
  const person = store.addThread({ author: "person", kind: "say", text: "A 用 mean-centering，B 用 z-score；C 的样本标签还没对齐，先不要重跑。", taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });
  const report = store.addThread({ author: "host", kind: "report", text: "Done: 标准化流程复核\n**结论：** A 与 B 的标准化口径不同，C 还没有重跑。", taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });
  store.db.query("UPDATE thread SET ts = ? WHERE id IN (?, ?)").run(yesterday, person.id, report.id);
  refreshTopic(t.id, { eventId: "seed" });
  return { root: t.id, personRow: person.id, reportRow: report.id };
}

function rowsWith(text: string) {
  return db().thread().filter((row) => row.text.includes(text));
}

/**
 * A second conversation with the same subject and a different conclusion, in another folder.
 *
 * This is the shape the M16 review found in the browser: two projects running the same analysis, each
 * with its own figure. Nothing here is written by hand into a snapshot — the topics are rebuilt from
 * their own rows, exactly as the product does at runtime.
 */
function seedSibling(root: string, id: string, dir: string, personText: string, conclusion: string): string {
  const base = db().task(root)!;
  // Touched an hour later than the conversation the person is standing in. Recency is how a same-titled
  // twin wins a wide candidate pool, and the wide pool is exactly what this test forbids.
  const when = yesterday + 60 * 60_000;
  db().putTask({ ...base, id, rootId: id, cwd: dir, result: conclusion, createdAt: when, updatedAt: when } as Task);
  const person = db().addThread({ author: "person", kind: "say", text: personText, taskId: id, cardId: null, pointer: `task:${id}`, delivery: "sent" });
  const report = db().addThread({ author: "host", kind: "report", text: conclusion, taskId: id, cardId: null, pointer: `task:${id}`, delivery: "sent" });
  db().db.query("UPDATE thread SET ts = ? WHERE id IN (?, ?)").run(when, person.id, report.id);
  refreshTopic(id, { eventId: "sibling" });
  return id;
}

test("yesterday's conclusion is answered from the record: no model, no triage, no worker, no search", () => {
  const { root } = seedYesterday();
  const tasksBefore = (db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
  const runsBefore = (db().db.query("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c;

  const result = intake("昨天那个标准化的问题怎么样了？", {}, me);
  expect(result.task).toBeUndefined();
  expect(result.answer).toBeDefined();
  const answer = result.answer!;
  expect(answer.author).toBe("host");
  expect(answer.taskId).toBe(root);
  // The conclusion, the unfinished step and the sources, in the words of the record.
  expect(answer.text).toContain("A 与 B 的标准化口径不同");
  expect(answer.text).toContain("C 还没有重跑");
  expect(answer.text).toContain("昨天");
  expect(answer.text).toContain("依据");
  // The person's message landed in the conversation it belongs to.
  expect(result.row!.taskId).toBe(root);

  // Nothing external ran. This is the whole point of L0.
  expect((db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(tasksBefore);
  expect((db().db.query("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c).toBe(runsBefore);
  const last = continuityRecords().at(-1)!;
  expect(last.path).toBe("L0");
  expect(last.calls).toEqual({ model: 0, triage: 0, worker: 0, retrieval: 0 });
  expect(last.candidates).toBeGreaterThan(0);
  expect(last.readMs).not.toBeNull();
  expect(last.answerMs).not.toBeNull();
  expect(last.scopeHits.length).toBeGreaterThan(0);
});

test("a snapshot that another device moved past is re-read before it is spoken", () => {
  const { root } = seedYesterday();
  // On another device the run happened after the snapshot was taken.
  const after = Date.now() - 60_000;
  db().patchTask(root, { updatedAt: after, result: "**结论：** C 已重跑，弃风率 4%；A/B 口径已统一。" });
  db().addThread({ author: "host", kind: "report", text: "**结论：** C 已重跑，弃风率 4%；A/B 口径已统一。", taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });

  const answer = intake("昨天那个标准化的事怎么样了？", {}, me).answer!;
  expect(answer.text).toContain("C 已重跑");
  expect(answer.text).toContain("4%");
  expect(answer.text).not.toContain("C 还没有重跑");
  expect(continuityRecords().at(-1)!.fallbackReason).toMatch(/new messages|changed/);
});

test("a follow-up asks one lightweight turn, and that turn reads the brief and nothing else", () => {
  const { root } = seedYesterday();
  intake("昨天那个标准化的问题怎么样了？", { context: root }, me);
  const follow = intake("为什么标准化会造成差别？", { context: root }, me);
  expect(follow.task).toBeDefined();
  const task = follow.task!;
  expect(task.meta.continuityPath).toBe("L1");
  expect(task.meta.continuityBrief).toContain("TOPIC: 标准化流程复核");
  expect(task.id).not.toBe(root);
  const bundle = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "为什么标准化会造成差别？" });
  // The brief is present, and the long-term catalogue is not: the level exists to bound the read.
  expect(bundle.memory).toContain("标准化流程复核");
  expect(bundle.memory).not.toContain("memory-catalog");
  expect(bundle.memory).not.toContain("Long-term notes that match this task");
  expect(continuityRecords().at(-1)!.path).toBe("L1");
  // Queued is not run. The turn is counted at the boundary where a harness actually starts, so at
  // intake time the honest number is zero — the earlier assertion of one here reported a run that had
  // not happened, which is the mis-reporting the review named.
  expect(continuityRecords().at(-1)!.calls).toEqual({ model: 0, triage: 0, worker: 0, retrieval: 0 });
  expect((db().db.query("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c).toBe(0);
});

test("an execution request that refers back is dispatched as work in that conversation, not answered", () => {
  const { root } = seedYesterday();
  intake("昨天那个标准化的问题怎么样了？", {}, me);
  const runsBefore = (db().db.query("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c;
  const result = intake("好，重跑 C", {}, me);
  // Work on an existing conversation is a note for its next turn, not a new task and never a summary.
  expect(result.note).toBeDefined();
  expect(result.note!.taskId).toBe(root);
  expect(result.answer).toBeUndefined();
  expect(db().notes(root).length).toBeGreaterThan(0);
  // Still no model call at intake time: the run is the worker's, and it is queued, not started here.
  expect((db().db.query("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c).toBe(runsBefore);
});

test("two plausible topics are a question, and the answer opens exactly the one chosen", () => {
  const { root: first } = seedYesterday();
  const second = { ...db().task(first)!, id: "tcont000002", rootId: "tcont000002", title: "标准化流程复核（第二组）", updatedAt: yesterday - 1000 };
  db().putTask(second);
  const row = db().addThread({ author: "person", kind: "say", text: "第二组的标准化也先对齐口径，样本 C 还没有重跑。", taskId: second.id, cardId: null, pointer: null, delivery: "sent" });
  const reply = db().addThread({ author: "host", kind: "report", text: "**结论：** 第二组同样先对齐口径，C 还没有重跑。", taskId: second.id, cardId: null, pointer: null, delivery: "sent" });
  db().db.query("UPDATE thread SET ts = ? WHERE id IN (?, ?)").run(yesterday - 1000, row.id, reply.id);
  refreshTopic(second.id, { eventId: "seed2" });

  const asked = intake("昨天那个标准化的事怎么样了？", {}, me);
  expect(asked.answer!.text).toContain("哪一件");
  expect(asked.answer!.text).toContain("1.");
  expect(asked.answer!.text).toContain("2.");
  // Choosing by a word from the title, which is how a person answers without counting.
  const chosen = intake("第二组", {}, me);
  expect(chosen.answer!.text).toContain("标准化流程复核（第二组）");
  expect(chosen.answer!.text).toContain("#tcont000002");
  // And the number the list printed chooses the topic printed beside it. A live binding would
  // (correctly) continue the topic just chosen, so the second question starts from a fresh one.
  clearBinding(bindingKey(null));
  intake("昨天那个标准化的事怎么样了？", {}, me);
  const byNumber = intake("1", {}, me);
  expect(byNumber.answer!.text).toContain("#tcont000001");
});

test("a message that matches nothing falls through to the existing router", () => {
  seedYesterday();
  const result = intake("把这个月的报销单据整理成一张表", {}, me);
  expect(result.answer).toBeUndefined();
  expect(result.task).toBeDefined();
  expect(continuityRecords().at(-1)?.path).toBe("none");
});

test("a fresh conversation does not inherit the binding", () => {
  const { root } = seedYesterday();
  intake("昨天那个标准化的问题怎么样了？", {}, me);
  expect(boundTopic(bindingKey(null))!.topicId).toBe(`tp_${root}`);
  const result = intake("为什么标准化会造成差别？", { fresh: true }, me);
  expect(result.task).toBeDefined();
  expect(result.task!.meta.continuityPath).toBeUndefined();
});

test("a status question is answered from the store and never becomes a recollection or a run", () => {
  const { root } = seedYesterday();
  const tasksBefore = (db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
  const result = intake("现在跑完了吗？", { context: root }, me);
  expect(result.task).toBeUndefined();
  expect(result.answer).toBeUndefined();
  expect((db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(tasksBefore);
  const host = rowsWith("标准化").filter((row) => row.author === "host");
  expect(host.length).toBeGreaterThan(0);
});

test("turning recall off also bypasses cached answers", () => {
  seedYesterday();
  const question = "昨天那个标准化的问题怎么样了？";
  expect(intake(question, {}, me).answer).toBeDefined();
  setFlag("continuity.recall", false);
  try {
    expect(intake(question, {}, me).answer).toBeUndefined();
  } finally {
    setFlag("continuity.recall", null);
  }
});

test("explicitly targeted recall stays in the destination without dispatching a note", () => {
  const { root } = seedYesterday();
  const result = intake("昨天那个标准化的问题怎么样了？", { taskId: root }, me);
  expect(result.answer?.taskId).toBe(root);
  expect(result.answer?.text).toContain("C 还没有重跑");
  expect(result.note).toBeUndefined();
  expect(continuityRecords().at(-1)?.path).toBe("L0");
});

test("repeating a question after another client adds a result uses the new evidence", () => {
  const { root } = seedYesterday();
  const q = "昨天那个标准化的问题怎么样了？";
  const old = intake(q, {}, me);
  expect(old.answer?.text).toContain("还没有重跑");
  const text = "C 已重跑，准确率 86%。";
  db().patchTask(root, { result: text, updatedAt: Date.now() });
  db().addThread({ author: "host", kind: "report", taskId: root, text, delivery: "sent", pointer: null, cardId: null });
  const latest = intake(q, {}, me);
  expect(latest.answer?.text).toContain("86%");
  expect(latest.answer?.id).not.toBe(old.answer?.id);
  expect(intake(q, {}, me).answer?.id).toBe(latest.answer?.id);
  expect(continuityRecords().at(-1)?.fallbackReason).toBeNull();
});

test("the same request twice is one answer; the same words from another device are another", () => {
  seedYesterday();
  const first = intake("昨天那个标准化的问题怎么样了？", {}, me);
  const retry = intake("昨天那个标准化的问题怎么样了？", {}, me);
  // The retry returns the messages the first attempt wrote instead of writing them again.
  expect(retry.row!.id).toBe(first.row!.id);
  expect(retry.answer!.id).toBe(first.answer!.id);
  expect(rowsWith("昨天那个标准化的问题怎么样了？")).toHaveLength(1);
  const other = intake("昨天那个标准化的问题怎么样了？", {}, phone);
  expect(other.answer!.id).not.toBe(first.answer!.id);
  expect(rowsWith("昨天那个标准化的问题怎么样了？")).toHaveLength(2);
});

test("the binding survives a restart, because it is stored with the record", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-continuity-"));
  const path = join(dir, "vicbot-v1.db");
  const previous = process.env.VICBOT_HOME;
  process.env.VICBOT_HOME = dir;
  try {
    useStore(new Store(path));
    seedTemplates();
    ensureMemory();
    seedYesterday();
    const answer = intake("昨天那个标准化的问题怎么样了？", {}, me).answer!;
    expect(answer.text).toContain("C 还没有重跑");
    useStore(new Store(path));
    const bound = boundTopic(bindingKey(null));
    expect(bound).not.toBeNull();
    expect(bound!.topicId).toBe("tp_tcont000001");
    const follow = intake("为什么标准化会造成差别？", {}, me);
    expect(follow.task!.meta.continuityPath).toBe("L1");
    expect(follow.task!.meta.continuityBrief).toContain("标准化流程复核");
  } finally {
    if (previous === undefined) delete process.env.VICBOT_HOME;
    else process.env.VICBOT_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a conclusion reached at 23:50 is still yesterday's when it is read at 00:10", () => {
  // The boundary the calendar has and a fixed offset does not: same twelve hours apart, different
  // local days. A label that used elapsed time would call this "10 minutes ago" and lose the date the
  // person is asking about.
  const today = startOfLocalDay(Date.now());
  const lateYesterday = today - 10 * 60_000; // 23:50 the previous local day
  const justAfterMidnight = today + 10 * 60_000; // 00:10 today
  expect(whenLabel(lateYesterday, justAfterMidnight, "zh")).toContain("昨天");
  expect(whenLabel(lateYesterday, justAfterMidnight, "en")).toContain("yesterday");
  // The same instant read five minutes earlier is still that evening, and the label says so: what the
  // label describes is the day of the thing being recalled, not the hour it is being read.
  expect(whenLabel(lateYesterday, lateYesterday + 5 * 60_000, "zh")).toContain("今天");

  const { root } = seedYesterday();
  db().patchTask(root, { updatedAt: lateYesterday });
  db().db.query("UPDATE thread SET ts = ? WHERE task_id = ?").run(lateYesterday, root);
  refreshTopic(root, { eventId: "midnight" });
  const topic = recentTopics({ scopes: [personalScope("local")], now: justAfterMidnight, limit: 20 }).find((entry) => entry.rootId === root)!;
  const answered = recallAnswer(topic, { now: justAfterMidnight, lang: "zh", verified: true });
  expect(answered).toContain("昨天");
  expect(answered).toContain("A 与 B 的标准化口径不同");
});

test("a question asked inside one conversation is answered from that conversation, not its twin", () => {
  const { root } = seedYesterday();
  // The same subject in another folder, with a figure that must never appear in the first.
  seedSibling(root, "tcont000002", "/tmp/other-folder", "A 用 mean-centering，样本量 n=87，标记 BETA77。", "**结论：** 样本量 n=87，标记 BETA77。");

  const inside = intake("上次那个标准化的事怎么样了？", { context: root }, me);
  const answer = inside.answer!;
  expect(answer).toBeDefined();
  // Answered, not deflected: before the narrowing the personal candidate pool offered both
  // conversations and a subject-less follow-up became "which one?" while this conversation was open.
  expect(inside.task).toBeUndefined();
  expect(answer.text).toContain("A 与 B 的标准化口径不同");
  expect(answer.text).not.toContain("BETA77");
  expect(answer.text).not.toContain("n=87");
  expect(answer.taskId).toBe(root);

  // From Home there is no conversation to be inside of, so the wide pool is used — and with two
  // same-titled twins a subject-less follow-up resolves by recency. That is a guess, so the answer has
  // to name the conversation it came from: the person can then see it is not the one they meant. Asking
  // "which one?" needs two *different* names in the message, which a shared title cannot provide
  // (reported as a limitation, not fixed here).
  const fromHome = intake("上次那个标准化的事怎么样了？", {}, me);
  const text = fromHome.answer?.text ?? "";
  const asked = fromHome.answer?.pointer === "topic:clarify" || /哪一件|which one/iu.test(text);
  expect(asked || text.includes(`#tcont000002`) || text.includes(`#${root}`)).toBe(true);
});

test("a queued note is part of what \"not done\" means", () => {
  const { root } = seedYesterday();
  message(root, "等 C 的标签对齐后再重跑", "push", me);
  refreshTopic(root, { eventId: "note-1" });
  const answer = intake("昨天那个标准化的问题怎么样了？", {}, me).answer!;
  expect(answer.text).toContain("未完成");
  expect(answer.text).toContain("等 C 的标签对齐后再重跑");
});
