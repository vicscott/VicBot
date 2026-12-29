import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedKnowledge } from "../evals/knowledge/gold";
import { grantForTask } from "../src/context/scope";
import { decideContinuity } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { retrieve } from "../src/knowledge/retrieve";
import { currentDecisions, pendingSampleChanges, refreshTopic, sampleObjects, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * Round 11: rebuild from the record, with no table of its own and no stale index.
 *
 * Round 10 answered the window problem by persisting which analyses a conversation had named — first in the
 * topic's alias list, then in a new table. Both were wrong: the alias list is for matching, and a table the
 * snapshot owns has to be cleaned when the snapshot is deleted. What replaces them is one bounded *candidate*
 * query per reading, verified by the same predicate everything else uses, plus an anonymous mark when a sample
 * statement was withdrawn.
 *
 * The units matter and are stated here once:
 *   - the display window is 40 *substantive rows* (`LIMITS.historyRows`);
 *   - the sample scan is bounded at 200 *candidate rows* matching the SQL pre-filter, one row more being
 *     fetched so "exactly at the limit" and "past it" differ; each candidate is then verified in TypeScript,
 *     so the number of verified statements can only be smaller. `LIMIT` bounds the rows the query *returns*;
 *     it says nothing about how much the engine scans underneath.
 */

let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vic-isolation-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const A = "队列甲主分析样本量定为 n=44。";
const B = "队列乙主分析样本量定为 n=88。";
const C = "决定：样本量更正为 n=46。";
const D = "决定：样本量更正为 n=48。";
const filler = (count: number, from = 1, tail = "图表已检查。") =>
  Array.from({ length: count }, (_, index) => `补充记录第 ${index + from} 条，${tail}`);

/** A conversation in this test's store, refreshed per message or once at the end. */
function conversation(lines: string[], mode: "each" | "once"): Task {
  const world = seedKnowledge(42);
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  db().patchTask(root, { title: "队列甲主分析", goal: "队列甲主分析", meta: { ...task.meta, project: "r5", projectId: "r5" } });
  lines.forEach((text, index) => {
    db().addThread({ author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
    if (mode === "each") refreshTopic(root, { eventId: `${root}-${index}` });
  });
  refreshTopic(root, { eventId: "end" });
  return db().task(root)!;
}

/** One question and the structured decision continuity receives for it. */
interface Ask {
  text: string;
  intent: Intent;
}

function recallIntent(over: Partial<Intent> = {}): Intent {
  return { kind: "recall", language: "zh", question: true, anaphoric: false, action: false, ...over };
}

const ASK_JIA: Ask = {
  text: "队列甲主分析的样本量是多少？",
  intent: recallIntent({ subject: "队列甲主分析", quantity: "sample", period: "current" }),
};
const ASK_YI: Ask = {
  text: "队列乙主分析的样本量是多少？",
  intent: recallIntent({ subject: "队列乙主分析", quantity: "sample", period: "current" }),
};
const ASK_WHICH: Ask = {
  text: "现在样本量是多少？",
  intent: recallIntent({ quantity: "sample", period: "current" }),
};
/** Not a sample-size question, and not framed as a recollection of the record. */
const ASK_METHOD: Ask = {
  text: "这份记录里归一化的方法是什么？",
  intent: recallIntent({ kind: "chat" }),
};
const ASK_NEXT: Ask = {
  text: "下一步该做什么？",
  intent: recallIntent({ kind: "chat" }),
};

const ask = (task: Task, request: Ask) =>
  decideContinuity({ text: request.text, intent: request.intent, contextTaskId: task.id, grant: grantForTask(task), language: "zh" }) as
    { path: string; text?: string; brief?: string; reason?: string };
const said = (answer: { text?: string; brief?: string; reason?: string }) => answer.text ?? answer.brief ?? answer.reason ?? "";
const topicOf = (task: Task) => topicForRoot(task.id)!;
const figures = (text: string) => [...new Set([...text.matchAll(/n\s*=\s*(\d{1,7})/gu)].map((match) => match[1]!))];
const decidedFigures = (text: string) =>
  [...new Set(text.split("\n").filter((line) => /^(?:已定|记录里)/u.test(line)).flatMap(figures))];
const currentHits = (task: Task, question: string) =>
  retrieve(question, "current", grantForTask(task)).hits.filter((hit) => hit.kind === "message").map((hit) => hit.ref);
const reading = (task: Task) => ({
  objects: sampleObjects(topicOf(task)),
  decisions: currentDecisions(topicOf(task).decisions).map((decision) => decision.text),
  pending: pendingSampleChanges(topicOf(task)).map((item) => item.text),
  jia: decidedFigures(said(ask(task, ASK_JIA))),
  yi: decidedFigures(said(ask(task, ASK_YI))),
});

/* ------------------------------------------------------------------ 没有新表，没有残留 */

test("快照没有新增持久表", () => {
  conversation([A, C, D, B, ...filler(37)], "once");
  const tables = db().db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'recent_topic%'").all() as { name: string }[];
  expect(tables.map((table) => table.name).sort()).toEqual(["recent_topic", "recent_topic_event", "recent_topic_meta", "recent_topic_ref"]);
});

test("旧快照里遗留的内部别名读不出来，也不被再写回去（行不删）", () => {
  const task = conversation([A, C, B], "once");
  db().db
    .query("UPDATE recent_topic SET aliases = ? WHERE root_id = ?")
    .run(JSON.stringify(["保留的别名", "样本对象:队列乙主分析#28"]), task.id);
  expect(topicOf(task).aliases).toEqual(["保留的别名"]);
  // The stored row still has it: nothing is deleted from the database.
  const raw = db().db.query("SELECT aliases FROM recent_topic WHERE root_id = ?").get(task.id) as { aliases: string };
  expect(raw.aliases).toContain("样本对象:");
  // The next write drops it, and the ordinary alias survives.
  refreshTopic(task.id, { eventId: "rewrite" });
  const after = db().db.query("SELECT aliases FROM recent_topic WHERE root_id = ?").get(task.id) as { aliases: string };
  expect(after.aliases).not.toContain("样本对象:");
  expect(topicOf(db().task(task.id)!).aliases).toEqual(["保留的别名"]);
});

/* ------------------------------------------------------------------ 四种读法一致 */

test("逐条、一次、删除快照重建、重启：同一组对象与数字", () => {
  const lines = [A, ...filler(45), B, C];
  const each = reading(conversation(lines, "each"));
  expect(each.objects).toEqual(["队列甲主分析", "队列乙主分析"]);
  expect(each.decisions).toEqual([]);
  expect(each.pending).toEqual([C]);
  expect(each.jia).toEqual(["44"]);
  expect(each.yi).toEqual(["88"]);

  // A store of its own, so the "once" reading has no earlier snapshot to lean on.
  useStore(new Store(join(home, "once.db")));
  seedTemplates();
  ensureMemory();
  const once = reading(conversation(lines, "once"));
  expect(once).toEqual(each);

  // Deleting the snapshot leaves the record as the only source; rebuilding must land on the same reading.
  useStore(new Store(join(home, "rebuilt.db")));
  seedTemplates();
  ensureMemory();
  const rebuiltTask = conversation(lines, "once");
  db().db.query("DELETE FROM recent_topic_event WHERE topic_id = ?").run(`tp_${rebuiltTask.id}`);
  db().db.query("DELETE FROM recent_topic_ref WHERE topic_id = ?").run(`tp_${rebuiltTask.id}`);
  db().db.query("DELETE FROM recent_topic WHERE root_id = ?").run(rebuiltTask.id);
  expect(topicForRoot(rebuiltTask.id)).toBeNull();
  refreshTopic(rebuiltTask.id, { eventId: "rebuilt" });
  expect(reading(rebuiltTask)).toEqual(each);
});

test("重启：换一个 Store 打开同一个库，读到的仍是同一组", () => {
  const task = conversation([A, ...filler(45), B, C], "once");
  const before = reading(task);
  const file = db().db.query("PRAGMA database_list").all() as { name: string; file: string }[];
  const path = file.find((entry) => entry.name === "main")?.file ?? "";
  useStore(new Store(path));
  seedTemplates();
  const reopened = db().task(task.id)!;
  expect(reading(reopened)).toEqual(before);
});

/* ------------------------------------------------------------------ 边界：行数与语句数 */

test("实质行数正好 200 不算截断：199/200/201/245 条消息下都与检索一致", () => {
  for (const total of [199, 200, 201, 245]) {
    useStore(new Store(join(home, `rows-${total}.db`)));
    seedTemplates();
    ensureMemory();
    const world = seedKnowledge(42);
    const root = world.conversations[0]!.root;
    const task = db().task(root)!;
    db().patchTask(root, { title: "队列甲主分析", goal: "队列甲主分析", meta: { ...task.meta, project: "r5", projectId: "r5" } });
    const existing = db().substantiveThread(root, 500).length;
    const pad = Math.max(0, total - existing - 2);
    const lines = [...filler(pad), A, C];
    lines.forEach((text) => db().addThread({ author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" }));
    refreshTopic(root, { eventId: "end" });
    const current = db().task(root)!;
    // The correction is reachable at every size: the bound counts sample statements, not rows of chat.
    expect(currentDecisions(topicOf(current).decisions).map((decision) => decision.text), `rows=${total}`).toEqual([C]);
    expect(pendingSampleChanges(topicOf(current)), `rows=${total}`).toEqual([]);
    const jia = said(ask(current, ASK_JIA));
    expect(jia, `rows=${total}`).toContain("已定：决定：样本量更正为 n=46。");
    expect(currentHits(current, "队列甲主分析的样本量是多少？"), `rows=${total}`).toHaveLength(1);
  }
});

test("样本语句真的超出上限时：显式澄清，不用旧值冒充最新，检索同口径", () => {
  useStore(new Store(join(home, "truncated.db")));
  seedTemplates();
  ensureMemory();
  const world = seedKnowledge(42);
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  db().patchTask(root, { title: "队列甲主分析", goal: "队列甲主分析", meta: { ...task.meta, project: "r5", projectId: "r5" } });
  // 201 sample statements: one more than the bounded read holds.
  const lines = [A, ...Array.from({ length: 200 }, (_, index) => `补充样本量记录第 ${index + 1} 条，n=${3000 + index}，与该队列无关。`), C];
  lines.forEach((text) => db().addThread({ author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" }));
  refreshTopic(root, { eventId: "end" });
  const current = db().task(root)!;
  const topic = topicOf(current);

  // Nothing is decided from a correction whose history could not be read in full…
  expect(currentDecisions(topic.decisions)).toEqual([]);
  // …and the gap is said out loud, even with a single analysis.
  expect(pendingSampleChanges(topic).map((item) => item.text)).toEqual([C]);
  const jia = said(ask(current, ASK_JIA));
  expect(jia).not.toMatch(/已定：[^\n]*n=46/u);
  expect(jia).toContain("原话：决定：样本量更正为 n=46。");
  expect(jia).toContain("状态：未计入已定");
  // Retrieval agrees: the correction is not offered as the current figure of anything.
  expect(currentHits(current, "队列甲主分析的样本量是多少？")).toEqual([]);
});

test("候选行预筛不放过空格写法，也不把 topic 指针当成陈述", () => {
  useStore(new Store(join(home, "spacing.db")));
  seedTemplates();
  ensureMemory();
  const world = seedKnowledge(42);
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  db().patchTask(root, { title: "队列甲主分析", goal: "队列甲主分析", meta: { ...task.meta, project: "r5", projectId: "r5" } });
  db().addThread({ author: "person", kind: "say", text: "队列甲主分析样本量定为 n = 44。", taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
  // A topic pointer row is an answer the host wrote, not something the person said.
  db().addThread({ author: "person", kind: "say", text: "指针行：队列乙主分析样本量定为 n=88。", taskId: root, cardId: null, pointer: "topic:tp_whatever", delivery: "sent" });
  refreshTopic(root, { eventId: "end" });
  const topic = topicOf(db().task(root)!);
  expect(sampleObjects(topic)).toEqual(["队列甲主分析"]);
  const jia = said(ask(db().task(root)!, ASK_JIA));
  expect(figures(jia)).toContain("44");
});

/* ------------------------------------------------------------------ 撤回与非样本提问 */

test("撤回的样本语句只留匿名痕迹：不点名、不输出、不改派", () => {
  useStore(new Store(join(home, "withdrawn.db")));
  seedTemplates();
  ensureMemory();
  const world = seedKnowledge(42);
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  db().patchTask(root, { title: "队列甲主分析", goal: "队列甲主分析", meta: { ...task.meta, project: "r5", projectId: "r5" } });
  db().addThread({ author: "person", kind: "say", text: B, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
  const noteId = "n_isolation_withdraw";
  db().putNote({ id: noteId, taskId: root, text: A, mode: "push", status: "queued", device: "t", createdAt: Date.now(), readAt: null, attachments: null, quote: null, frame: null, traceId: null } as never);
  db().addThread({
    author: "person", kind: "say", text: A, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent",
    frame: { decision: "new", taskId: root, reason: "new", confidence: 1, alt: null, noteId } as never,
  });
  refreshTopic(root, { eventId: "a" });
  db().addThread({ author: "person", kind: "say", text: C, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
  refreshTopic(root, { eventId: "c" });
  db().moveNote(noteId, "queued", "withdrawn");
  refreshTopic(root, { eventId: "after" });

  const current = db().task(root)!;
  const topic = topicOf(current);
  // The withdrawn name is not listed and its words are not quoted…
  expect(sampleObjects(topic)).toEqual(["队列乙主分析"]);
  const yi = said(ask(current, ASK_YI));
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  // …and the correction is not reassigned to the analysis that remains.
  expect(currentDecisions(topic.decisions)).toEqual([]);
  expect(pendingSampleChanges(topic).map((item) => item.text)).toEqual([C]);
});

test("非样本提问不会被当成样本对象，也不会拿到样本数字", () => {
  const task = conversation([A, C, D], "once");
  for (const request of [ASK_METHOD, ASK_NEXT]) {
    const answer = said(ask(task, request));
    expect(answer, request.text).not.toMatch(/已定：[^\n]*n=\d/u);
  }
});
