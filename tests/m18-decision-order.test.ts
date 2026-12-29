import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedKnowledge } from "../evals/knowledge/gold";
import { buildBundle } from "../src/context/bundle";
import { grantForTask } from "../src/context/scope";
import { decideContinuity } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { retrieve } from "../src/knowledge/retrieve";
import { currentDecisions, pendingSampleChanges, refreshTopic, sampleObjects, topicBrief, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * Round 7: when a message is written matters.
 *
 * Round 6 decided whether a correction that names no analysis is ambiguous by counting the analyses the
 * *whole* conversation names. That reads the future back into the past: in 甲 44 → 未指明 46 → 乙 88 the
 * correction happened while 甲 was the only analysis on the table, and adding 乙 afterwards was enough to
 * turn a decided 46 into "not counted", empty `currentDecisions`, a brief without 46, and retrieval that
 * returned nothing for 甲 at all.
 *
 * The rule now: attribution is historical. A correction belongs to whatever had been named when it was
 * written — one analysis means it is that one's, two or more means the sentence does not say, and none
 * (while the conversation does name some later) means it cannot be attributed either. A message added
 * afterwards never re-interprets an earlier one.
 *
 * The second half of the file is the local answer: a bare "现在样本量是多少" in a conversation with several
 * analyses is a clarification, written by the record, not a question handed to a model.
 */

let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vic-order-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** The seeded conversation, re-titled, with the given messages written one per refresh (or once at the end). */
function conversation(lines: string[], options: { title?: string; refresh?: "each" | "once" } = {}): Task {
  const world = seedKnowledge(42);
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  const title = options.title ?? "队列甲主分析";
  db().patchTask(root, { title, goal: title, meta: { ...task.meta, project: "r5", projectId: "r5" } });
  lines.forEach((text, index) => {
    db().addThread({ author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
    if ((options.refresh ?? "each") === "each") refreshTopic(root, { eventId: `${root}-${options.refresh ?? "each"}-${index}` });
  });
  if ((options.refresh ?? "each") === "once") refreshTopic(root, { eventId: `${root}-once` });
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
const RUN_PLAN: Ask = {
  text: "照这个方案重跑一遍",
  intent: recallIntent({ kind: "execute", question: false, anaphoric: true, action: true }),
};

const ask = (task: Task, request: Ask) =>
  decideContinuity({ text: request.text, intent: request.intent, contextTaskId: task.id, grant: grantForTask(task), language: "zh" }) as
    { path: string; text?: string; brief?: string; reason?: string };
const said = (answer: { text?: string; brief?: string; reason?: string }) => answer.text ?? answer.brief ?? answer.reason ?? "";
const decisionsOf = (task: Task) => currentDecisions(topicForRoot(task.id)!.decisions).map((decision) => decision.text);
const sourceLines = (text: string) => text.split("\n").filter((line) => /^(?:依据|来源)：/.test(line)).join(" | ");

const A = ["队列甲主分析样本量定为 n=44。", "决定：样本量更正为 n=46。", "队列乙主分析样本量定为 n=88。"];
const B = ["队列甲主分析样本量定为 n=44。", "队列乙主分析样本量定为 n=88。", "决定：样本量更正为 n=46。"];

/* ------------------------------------------------------------------ 归属按当时可见的对象 */

test("甲先写、无指向更正、乙后写：更正仍属于甲", () => {
  const task = conversation(A);
  const topic = topicForRoot(task.id)!;
  // Exactly one analysis had been named when the correction was written, so it is that one's correction —
  // and 乙 arriving afterwards does not reopen the question.
  expect(decisionsOf(task)).toEqual(["决定：样本量更正为 n=46。"]);
  expect(pendingSampleChanges(topic)).toEqual([]);
  expect(topic.decisions[0]!.supersedes).toBe("队列甲主分析样本量定为 n=44。");
  expect(sampleObjects(topic)).toEqual(["队列甲主分析", "队列乙主分析"]);

  // The brief carries it, and the worker is told it.
  expect(topicBrief(topic)).toContain("DECISIONS: 决定：样本量更正为 n=46。");
  const bundle = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "按决定推进" });
  expect(bundle.memory).toContain("n=46");
  expect(bundle.provided.decisions.length).toBeGreaterThan(0);
});

test("同一句话在反序里仍是歧义：先写两个分析，再写无指向的更正", () => {
  const task = conversation(B);
  const topic = topicForRoot(task.id)!;
  expect(decisionsOf(task)).toEqual([]);
  expect(pendingSampleChanges(topic).map((item) => item.text)).toEqual(["决定：样本量更正为 n=46。"]);
  expect(topicBrief(topic)).not.toContain("DECISIONS:");
});

test("逐条刷新与最后刷新一次，结论相同", () => {
  for (const lines of [A, B]) {
    const each = conversation(lines);
    const once = conversation(lines, { refresh: "once" });
    expect(decisionsOf(once)).toEqual(decisionsOf(each));
    for (const request of [ASK_JIA, ASK_YI, ASK_WHICH]) {
      const left = ask(each, request);
      const right = ask(once, request);
      expect(right.path, request.text).toBe(left.path);
      expect(sourceLines(said(right)), request.text).toBe(sourceLines(said(left)));
    }
  }
});

test("重启后同一个库：归属、决定与引用都不变", () => {
  const task = conversation(A);
  const before = {
    decisions: decisionsOf(task),
    jia: said(ask(task, ASK_JIA)),
    listing: said(ask(task, ASK_WHICH)),
  };
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  const again = db().task(task.id)!;
  expect(decisionsOf(again)).toEqual(before.decisions);
  expect(said(ask(again, ASK_JIA))).toBe(before.jia);
  expect(said(ask(again, ASK_WHICH))).toBe(before.listing);
});

/* ------------------------------------------------------------------ 两种顺序下的回答 */

test("顺序 A：问甲得到已定的 46（带自己的行），问乙得到 88", () => {
  const task = conversation(A);
  const jia = said(ask(task, ASK_JIA));
  expect(jia).toContain("已定：决定：样本量更正为 n=46。");
  expect(jia).toMatch(/（消息 #\d+）/);
  expect(jia).not.toContain("n=88");
  const yi = said(ask(task, ASK_YI));
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  expect(yi).not.toContain("n=46");
});

test("顺序 A：检索问甲给出甲自己的当前值，不带乙", () => {
  const task = conversation(A);
  const hits = retrieve("队列甲主分析的样本量是多少？", "current", grantForTask(task)).hits.filter((hit) => hit.kind === "message");
  expect(hits).toHaveLength(1);
  expect(hits[0]!.snippet).toContain("n=46");
  expect(JSON.stringify(hits)).not.toContain("n=88");
});

test("顺序 B：问甲得到 44 并把未指明的更正按原话与状态分开列出", () => {
  const task = conversation(B);
  const jia = said(ask(task, ASK_JIA));
  expect(jia).toContain("记录里「队列甲主分析」是：队列甲主分析样本量定为 n=44。");
  expect(jia).not.toContain("已定：");
  // The words are quoted with their own row…
  expect(jia).toMatch(/原话：决定：样本量更正为 n=46。（消息 #\d+）/);
  // …and the status is a separate statement about what it is not.
  expect(jia).toContain("状态：未计入已定");
  expect(jia.split("\n").find((line) => line.startsWith("原话："))).not.toContain("未计入已定");
});

/* ------------------------------------------------------------------ 纯询问本地澄清 */

test("多分析时问「现在样本量是多少」由本地澄清回答，不走模型", () => {
  for (const lines of [A, B]) {
    const task = conversation(lines);
    // Ask each analysis first, so a binding exists: the clarification still has to happen.
    ask(task, ASK_JIA);
    ask(task, ASK_YI);
    const answer = ask(task, ASK_WHICH);
    expect(answer.path, lines.join("/")).toBe("L0");
    const text = said(answer);
    expect(text).toContain("这份记录里有两项分析：");
    expect(text).toContain("队列甲主分析：");
    expect(text).toContain("队列乙主分析：");
    expect(text).toContain("你要哪一项？");
    // Each figure carries its own row, and the answer does not decide for the person.
    expect(text).toMatch(/队列甲主分析：[^\n]*（消息 #\d+）/);
    expect(text).toMatch(/队列乙主分析：[^\n]*（消息 #\d+）/);
    expect(text).not.toContain("已定：");
    expect(answer.brief).toBeUndefined();
  }
});

test("三个以上分析：按实际数量列出，每一项都带自己的行", () => {
  const task = conversation([
    "队列甲主分析样本量定为 n=44。",
    "队列乙主分析样本量定为 n=88。",
    "队列丙主分析样本量定为 n=12。",
    "决定：样本量更正为 n=46。",
  ], { title: "多个队列" });
  const text = said(ask(task, ASK_WHICH));
  expect(text).toContain("这份记录里有三项分析：");
  for (const [object, figure] of [["队列甲主分析", "44"], ["队列乙主分析", "88"], ["队列丙主分析", "12"]]) {
    expect(text).toMatch(new RegExp(`${object}：[^\\n]*n=${figure}[^\\n]*（消息 #\\d+）`, "u"));
  }
  expect(text).toContain("你要哪一项？");
  // The unnamed correction is quoted and marked, not counted.
  expect(text).toMatch(/原话：决定：样本量更正为 n=46。（消息 #\d+）/);
  expect(text).toContain("状态：未计入已定");
});

test("执行请求仍然去执行，不被澄清接管", () => {
  const task = conversation(A, { title: "队列甲主分析" });
  // With a live binding on the conversation, a request for work continues that conversation.
  ask(task, ASK_JIA);
  const answer = ask(task, RUN_PLAN);
  // Work is dispatched into the conversation it continues; it is never answered with a question about
  // which analysis was meant.
  expect(answer.path).toBe("continue");
  expect(said(answer)).not.toContain("你要哪一项");
  // Without a binding the same request goes to the router — still work, still not a clarification.
  const cold = conversation(A, { title: "队列甲主分析" });
  expect(said(ask(cold, RUN_PLAN))).not.toContain("你要哪一项");
});

test("问了具体某一项时仍是那项自己的记录，不是澄清", () => {
  const task = conversation(A);
  for (const [request, expected] of [
    [ASK_JIA, "n=46"],
    [ASK_YI, "n=88"],
  ] as const) {
    const text = said(ask(task, request));
    expect(text).toContain(expected);
    expect(text).not.toContain("你要哪一项");
  }
});

/* ------------------------------------------------------------------ 归属不会被后来的行改写 */

test("后来补写一个分析，不改写先前那句更正的归属", () => {
  const task = conversation(["队列甲主分析样本量定为 n=44。", "决定：样本量更正为 n=46。"]);
  expect(decisionsOf(task)).toEqual(["决定：样本量更正为 n=46。"]);
  const before = decisionsOf(task);
  // A cohort arrives afterwards. The earlier correction keeps its object; nothing is reopened.
  db().addThread({ author: "person", kind: "say", text: "队列乙主分析样本量定为 n=88。", taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent" });
  refreshTopic(task.id, { eventId: "late-cohort" });
  expect(decisionsOf(task)).toEqual(before);
  expect(pendingSampleChanges(topicForRoot(task.id)!)).toEqual([]);
  // 乙 is its own statement, and the correction is still 甲's.
  expect(said(ask(task, ASK_JIA))).toContain("已定：决定：样本量更正为 n=46。");
  expect(said(ask(task, ASK_YI))).toContain("n=88");
});
