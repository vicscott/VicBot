import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedKnowledge } from "../evals/knowledge/gold";
import { grantForTask } from "../src/context/scope";
import { decideContinuity } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { currentDecisions, pendingSampleChanges, refreshTopic, sampleObjects, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * Round 10: the same record rebuilt from nothing.
 *
 * Round 9 kept the analyses a conversation had named in the snapshot's `aliases`, which meant the answer
 * depended on a snapshot *already existing*: refresh after every message and the names accumulated; refresh
 * once at the end and they did not. Each combination below is therefore built in its own store from the
 * thread alone — no earlier reading to lean on — and the same expectations are asserted for both.
 */

let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vic-rebuild-${(seq += 1)}-`));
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

/**
 * A conversation in a store of its own.
 *
 * `once` writes every message and then refreshes a single time — the reading has no earlier snapshot at all,
 * which is the case that used to come out differently from a per-message refresh.
 */
function rebuild(lines: string[], mode: "each" | "once"): Task {
  useStore(new Store(join(home, `rebuild-${(seq += 1)}.db`)));
  seedTemplates();
  ensureMemory();
  const world = seedKnowledge(42);
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  db().patchTask(root, { title: "队列甲主分析", goal: "队列甲主分析", meta: { ...task.meta, project: "r5", projectId: "r5" } });
  lines.forEach((text, index) => {
    db().addThread({ author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
    if (mode === "each") refreshTopic(root, { eventId: `${root}-${index}` });
  });
  // The reading that answers the question is always the last one, and for `once` it is the only one.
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

const ask = (task: Task, request: Ask) =>
  decideContinuity({ text: request.text, intent: request.intent, contextTaskId: task.id, grant: grantForTask(task), language: "zh" }) as
    { path: string; text?: string; brief?: string; reason?: string };
const said = (answer: { text?: string; brief?: string; reason?: string }) => answer.text ?? answer.brief ?? answer.reason ?? "";
const topicOf = (task: Task) => topicForRoot(task.id)!;
const figures = (text: string) => [...new Set([...text.matchAll(/n=(\d{1,7})/gu)].map((match) => match[1]!))];
const decidedFigures = (text: string) =>
  [...new Set(text.split("\n").filter((line) => /^(?:已定|记录里)/u.test(line)).flatMap(figures))];
const rowOf = (task: Task, text: string) => db().threadFor([task.id], 300).find((row) => row.text === text)?.id ?? 0;

/* ------------------------------------------------------------------ 主控的三个组合 */

const COMBOS: { label: string; lines: string[]; jia: string[]; yi: string[]; jiaRow?: string; yiRow?: string; pending: boolean }[] = [
  {
    label: "A+45F+B+C",
    lines: [A, ...filler(45), B, C],
    jia: ["44"],
    yi: ["88"],
    jiaRow: A,
    yiRow: B,
    // Both analyses had been named when the correction was written, so it belongs to neither.
    pending: true,
  },
  {
    label: "ACD+45F+B",
    lines: [A, C, D, ...filler(45), B],
    jia: ["48"],
    yi: ["88"],
    yiRow: B,
    pending: false,
  },
  {
    label: "ACDB+37F",
    lines: [A, C, D, B, ...filler(37)],
    jia: ["48"],
    yi: ["88"],
    yiRow: B,
    pending: false,
  },
  {
    label: "ACDB+37F(尾句混用)",
    lines: [A, C, D, B, ...filler(19), ...filler(18, 20, "与样本量无关。")],
    jia: ["48"],
    yi: ["88"],
    yiRow: B,
    pending: false,
  },
];

for (const combo of COMBOS) {
  test(`一次刷新重建：${combo.label}`, () => {
    const task = rebuild(combo.lines, "once");
    expect(sampleObjects(topicOf(task)), combo.label).toEqual(["队列甲主分析", "队列乙主分析"]);
    const jia = said(ask(task, ASK_JIA));
    expect(decidedFigures(jia), combo.label).toEqual(combo.jia);
    if (combo.jiaRow) expect(jia, combo.label).toContain(`（消息 #${rowOf(task, combo.jiaRow)}）`);
    const yi = said(ask(task, ASK_YI));
    expect(decidedFigures(yi), combo.label).toEqual(combo.yi);
    if (combo.yiRow) expect(yi, combo.label).toContain(`（消息 #${rowOf(task, combo.yiRow)}）`);
    // 46 never becomes a *current value*: it may only appear as the quoted correction.
    expect(decidedFigures(jia), combo.label).not.toContain("46");
    expect(decidedFigures(yi), combo.label).not.toContain("46");
    if (combo.pending) {
      expect(pendingSampleChanges(topicOf(task)).map((item) => item.text), combo.label).toEqual([C]);
      expect(jia, combo.label).toContain(`原话：${C}（消息 #${rowOf(task, C)}）`);
      expect(jia, combo.label).toContain("状态：未计入已定");
    } else {
      expect(pendingSampleChanges(topicOf(task)), combo.label).toEqual([]);
    }
  });

  test(`逐条刷新重建：${combo.label}`, () => {
    const task = rebuild(combo.lines, "each");
    expect(sampleObjects(topicOf(task)), combo.label).toEqual(["队列甲主分析", "队列乙主分析"]);
    const jia = said(ask(task, ASK_JIA));
    expect(decidedFigures(jia), combo.label).toEqual(combo.jia);
    const yi = said(ask(task, ASK_YI));
    expect(decidedFigures(yi), combo.label).toEqual(combo.yi);
    expect(decidedFigures(jia), combo.label).not.toContain("46");
    expect(decidedFigures(yi), combo.label).not.toContain("46");
    if (combo.pending) expect(pendingSampleChanges(topicOf(task)).map((item) => item.text), combo.label).toEqual([C]);
  });
}

/* ------------------------------------------------------------------ 幂等 */

test("重复同一个 refresh 事件不改变任何读数", () => {
  const task = rebuild([A, C, D, B, ...filler(37)], "once");
  const snapshot = () => ({
    objects: sampleObjects(topicOf(task)),
    decisions: currentDecisions(topicOf(task).decisions).map((decision) => decision.text),
    pending: pendingSampleChanges(topicOf(task)).map((item) => item.text),
    answer: said(ask(task, ASK_JIA)),
  });
  const before = snapshot();
  for (let index = 0; index < 3; index += 1) refreshTopic(task.id, { eventId: "replay" });
  expect(snapshot()).toEqual(before);
  // A fresh event id re-reads the record; the record has not moved, so nothing changes either.
  refreshTopic(task.id, { eventId: "replay-fresh" });
  expect(snapshot()).toEqual(before);
});

/* ------------------------------------------------------------------ 内部记录与别名隔离 */

test("内部的对象记录不进 aliases，也不出现在澄清或匹配里", () => {
  const task = rebuild([A, C, D, B, ...filler(37)], "once");
  const topic = topicOf(task);
  expect(topic.aliases.some((alias) => /样本对象|#\d+$/u.test(alias))).toBe(false);
  const listing = said(ask(task, ASK_WHICH));
  expect(listing).not.toContain("样本对象");
  expect(listing).not.toMatch(/#\d+（/u);
});

/* ------------------------------------------------------------------ 容量 */

test("样本语句超出历史读取上限时，不猜归属：那条更正保持待澄清", () => {
  // More sample-size statements than the bounded historical read holds. The name of the only analysis is far
  // outside it, so "only one analysis had been named" would be an artefact — the correction must not be
  // attributed, and no analysis may be given its figure.
  const bulk = Array.from({ length: 205 }, (_, index) => `补充样本量记录第 ${index + 1} 条，n=${1000 + index}，与队列无关。`);
  const task = rebuild([A, ...bulk, C], "once");
  const topic = topicOf(task);
  const jia = said(ask(task, ASK_JIA));
  // Nothing is decided from a correction whose history could not be read in full.
  expect(currentDecisions(topic.decisions)).toEqual([]);
  expect(jia).not.toMatch(/已定：[^\n]*n=46/u);
  // And the answer does not hand 46 to any analysis as its value.
  expect(decidedFigures(jia)).not.toContain("46");
});

/* ------------------------------------------------------------------ 撤回 */

test("撤回了命名行：名字不进澄清，那条更正也不会推给另一个分析", () => {
  const task = rebuild([B], "once");
  const noteId = "n_rebuild_withdraw";
  db().putNote({ id: noteId, taskId: task.id, text: A, mode: "push", status: "queued", device: "t", createdAt: Date.now(), readAt: null, attachments: null, quote: null, frame: null, traceId: null } as never);
  db().addThread({
    author: "person", kind: "say", text: A, taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent",
    frame: { decision: "new", taskId: task.id, reason: "new", confidence: 1, alt: null, noteId } as never,
  });
  refreshTopic(task.id, { eventId: "withdraw-a" });
  db().addThread({ author: "person", kind: "say", text: C, taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent" });
  refreshTopic(task.id, { eventId: "withdraw-c" });
  db().moveNote(noteId, "queued", "withdrawn");
  refreshTopic(task.id, { eventId: "withdraw-after" });

  expect(sampleObjects(topicOf(task))).not.toContain("队列甲主分析");
  const yi = said(ask(task, ASK_YI));
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  expect(yi).not.toContain("已定：决定：样本量更正为 n=46。");
  expect(currentDecisions(topicOf(task).decisions)).toEqual([]);
});

/* ------------------------------------------------------------------ 顺序与重启 */

test("两种顺序各自成立，互换顺序不改写彼此", () => {
  // Each reading is captured while its own store is current: `db()` follows the most recent `useStore`, so a
  // later rebuild would silently answer from the wrong record.
  const attributed = (() => {
    const task = rebuild([A, C, B], "once");
    return {
      current: currentDecisions(topicOf(task).decisions).map((decision) => decision.text),
      answer: said(ask(task, ASK_JIA)),
    };
  })();
  const ambiguous = (() => {
    const task = rebuild([A, B, C], "once");
    return {
      current: currentDecisions(topicOf(task).decisions).map((decision) => decision.text),
      answer: said(ask(task, ASK_JIA)),
    };
  })();
  // The same three sentences in the other order are not the same record, and neither is rewritten to match.
  expect(attributed.current).toEqual([C]);
  expect(attributed.answer).toContain("已定：决定：样本量更正为 n=46。");
  expect(ambiguous.current).toEqual([]);
  expect(ambiguous.answer).not.toContain("已定：");
});

test("重启后重新建库：同一个库再读一次，结果不变", () => {
  const task = rebuild([A, ...filler(45), B, C], "once");
  const before = { objects: sampleObjects(topicOf(task)), jia: said(ask(task, ASK_JIA)) };
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  const reopened = db().task(task.id);
  if (reopened) {
    expect(sampleObjects(topicOf(reopened))).toEqual(before.objects);
    expect(said(ask(reopened, ASK_JIA))).toBe(before.jia);
  }
});
