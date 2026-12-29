import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { grantForTask } from "../src/context/scope";
import { decideContinuity } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { retrieve } from "../src/knowledge/retrieve";
import {
  currentDecisions,
  pendingSampleChanges,
  refreshTopic,
  sampleObjects,
  sampleSubject,
  topicBrief,
  topicForRoot,
} from "../src/recent-topic";
import { seedKnowledge } from "../evals/knowledge/gold";
import { db, Store, useStore } from "../src/store";
import { ensureMemory } from "../src/wake/memory";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";

/**
 * One conversation, two analyses, and a correction that names neither.
 *
 * Rounds 4 and 5 fixed the *relation* layer: a correction that names no analysis creates no edge and
 * retires nothing. The user-facing answer was still wrong, and in the worst possible way — the unnamed
 * correction became the single current decision, so "队列甲主分析的样本量是多少" and "队列乙主分析的样本量
 * 是多少" both answered 46, and retrieval for 甲 handed back 乙's row.
 *
 * What this file pins down:
 *   - an unnamed correction is kept and quoted, and is never 已定, never in the L1 brief, never in the
 *     execution input, and never a current-value hit;
 *   - a question that names an analysis gets that analysis's own record, with the unnamed correction
 *     marked as not counted;
 *   - a question that names none is not answered with a guess;
 *   - a later explicit correction of one analysis leaves the other exactly as it was.
 */

let home = "";
const lines = ["队列甲主分析样本量定为 n=44。", "队列乙主分析样本量定为 n=88。", "决定：样本量更正为 n=46。"];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-ambiguous-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** The main agent's fixture: the first seeded conversation, re-titled and put in a project. */
function conversation(title: string, said: string[] = lines): Task {
  const world = seedKnowledge(42);
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  db().patchTask(root, { title, goal: title, meta: { ...task.meta, project: "r5", projectId: "r5" } });
  said.forEach((text, index) => {
    db().addThread({ author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
    refreshTopic(root, { eventId: `${root}-${index}` });
  });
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
  text: "样本量是多少？",
  intent: recallIntent({ quantity: "sample", period: "current" }),
};

const ask = (task: Task, request: Ask) =>
  decideContinuity({ text: request.text, intent: request.intent, contextTaskId: task.id, grant: grantForTask(task), language: "zh" }) as
    { path: string; text?: string; brief?: string; reason?: string };
const said = (answer: { text?: string; brief?: string; reason?: string }) => answer.text ?? answer.brief ?? answer.reason ?? "";
const topicOf = (task: Task) => topicForRoot(task.id)!;

/* ------------------------------------------------------------------ 未指明对象的更正 */

test("未指明对象的更正不是决定：不进已定、不进 L1、不进执行输入", () => {
  const task = conversation("队列甲主分析");
  const topic = topicOf(task);
  // The three messages are in the record…
  expect(topic.findings.some((finding) => finding.text === "决定：样本量更正为 n=46。")).toBe(true);
  // …and nothing is decided by them.
  expect(topic.decisions).toEqual([]);
  expect(currentDecisions(topic.decisions)).toEqual([]);
  // The correction is the only pending item, and it says why it is pending.
  expect(pendingSampleChanges(topic).map((item) => item.text)).toEqual(["决定：样本量更正为 n=46。"]);
  expect(sampleObjects(topic)).toEqual(["队列甲主分析", "队列乙主分析"]);

  // L1 brief: neither the unnamed correction nor a decided figure of either analysis.
  const brief = topicBrief(topic);
  expect(brief).not.toContain("n=46");
  expect(brief).not.toContain("DECISIONS:");
  expect(brief).toContain("队列甲主分析样本量定为 n=44。");

  // Execution input: the decisions block is empty, so no freshly started worker is told 46.
  const bundle = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "按决定推进" });
  const text = `${bundle.stable}\n${bundle.task}\n${bundle.memory}\n${bundle.volatile}`;
  expect(text).not.toContain("n=46");
  expect(bundle.provided.decisions).toEqual([]);
});

test("显式问甲只给甲自己的记录，并把未指明对象的更正按原话与状态分开", () => {
  const task = conversation("队列甲主分析");
  const answer = ask(task, ASK_JIA);
  expect(answer.path).toBe("L0");
  const text = said(answer);
  expect(text).toContain("队列甲主分析样本量定为 n=44。");
  // The unnamed correction keeps its exact words, its own row, and a status that is a separate line —
  // never folded into one sentence that would read like a state.
  expect(text).toContain("原话：决定：样本量更正为 n=46。（消息 #27）");
  expect(text).toContain("状态：未计入已定 — 这句更正没有指明是哪一项分析。");
  expect(text.split("\n").find((line) => line.startsWith("原话："))).not.toContain("未计入已定");
  expect(text).not.toContain("已定：决定：样本量更正为 n=46。");
  // 乙's figure is not part of 甲's answer.
  expect(text).not.toContain("n=88");
  // The rows the answer quotes are openable.
  expect(text).toMatch(/依据：消息 #\d+/);
});

test("显式问乙同理，且乙的数字不是甲的", () => {
  const task = conversation("队列甲主分析");
  const answer = ask(task, ASK_YI);
  expect(answer.path).toBe("L0");
  const text = said(answer);
  expect(text).toContain("队列乙主分析样本量定为 n=88。");
  expect(text).toContain("未计入已定");
  expect(text).not.toContain("n=44");
});

test("没有指明分析的询问不猜：本地澄清，两个都在，且问是哪一项", () => {
  const task = conversation("队列甲主分析");
  const answer = ask(task, ASK_WHICH);
  const text = said(answer);
  // Answered from the record, locally: no model turn, no chosen analysis. Each figure carries its own row,
  // and the unnamed correction is quoted with the row it came from.
  expect(answer.path).toBe("L0");
  expect(answer.brief).toBeUndefined();
  expect(text).toContain("这份记录里有两项分析：");
  expect(text).toContain("队列甲主分析：队列甲主分析样本量定为 n=44。（消息 #25）");
  expect(text).toContain("队列乙主分析：队列乙主分析样本量定为 n=88。（消息 #26）");
  expect(text).toContain("你要哪一项？");
  // Nothing is decided, so there is no decided line at all.
  expect(text.split("\n").some((line) => line.startsWith("已定："))).toBe(false);
  expect(text).not.toContain("DECISIONS:");
  // n=46 appears in exactly one place: the quoted correction, pointing at its own row.
  const withFigure = text.split("\n").filter((line) => line.includes("n=46"));
  expect(withFigure).toHaveLength(1);
  expect(withFigure[0]).toBe("原话：决定：样本量更正为 n=46。（消息 #27）");
  expect(text).toContain("状态：未计入已定 — 这句更正没有指明是哪一项分析。");
});

test("检索：问甲不返回乙的行，未指明对象的更正也不作为当前值", () => {
  const task = conversation("队列甲主分析");
  const grant = grantForTask(task);
  const current = retrieve("队列甲主分析的样本量是多少？", "current", grant).hits;
  const jia = current.filter((hit) => hit.kind === "message");
  expect(jia.map((hit) => hit.ref)).toEqual(["25"]);
  expect(JSON.stringify(current)).not.toContain("n=88");
  // Traceability is not lost: history still reaches the statements, and the unnamed correction is found by
  // its own words when someone looks for it.
  const history = retrieve("队列甲主分析的样本量是多少？", "history", grant).hits;
  expect(history.filter((hit) => hit.kind === "message").map((hit) => hit.ref).sort()).toEqual(["25", "26"]);
  const pendingRow = retrieve("样本量更正为 n=46", "history", grant).hits.find((hit) => hit.kind === "message");
  expect(pendingRow?.ref).toBe("27");
});

/* ------------------------------------------------------------------ 写法与标题 */

test("不带「决定」前缀也是更正，判定不变", () => {
  const task = conversation("队列甲主分析", ["队列甲主分析样本量定为 n=44。", "队列乙主分析样本量定为 n=88。", "样本量更正为 n=46。"]);
  const topic = topicOf(task);
  expect(pendingSampleChanges(topic).map((item) => item.text)).toEqual(["样本量更正为 n=46。"]);
  expect(currentDecisions(topic.decisions)).toEqual([]);
  const text = said(ask(task, ASK_JIA));
  expect(text).toContain("n=44");
  // Same separation as the prefixed wording, and the quote is the sentence as written — no 决定： prefix.
  expect(text).toContain("原话：样本量更正为 n=46。（消息 #27）");
  expect(text).toContain("状态：未计入已定 — 这句更正没有指明是哪一项分析。");
});

test("会话标题换成乙，回答仍按问的那一项", () => {
  const task = conversation("队列乙主分析");
  const jia = said(ask(task, ASK_JIA));
  const yi = said(ask(task, ASK_YI));
  expect(jia).toContain("队列甲主分析样本量定为 n=44。");
  expect(jia).not.toContain("n=88");
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  expect(yi).not.toContain("n=44");
});

/* ------------------------------------------------------------------ 明确更正之后 */

test("之后明确更正甲：甲被替代，乙仍独立", () => {
  const task = conversation("队列甲主分析", [...lines, "决定：队列甲主分析样本量更正为 n=46。"]);
  const topic = topicOf(task);
  expect(currentDecisions(topic.decisions).map((decision) => decision.text)).toEqual(["决定：队列甲主分析样本量更正为 n=46。"]);
  // 甲 now has a decision of its own; the earlier unnamed correction is behind it.
  const jia = said(ask(task, ASK_JIA));
  expect(jia).toContain("已定：决定：队列甲主分析样本量更正为 n=46。");
  expect(jia).not.toContain("n=88");
  // 乙 is untouched: still its own statement, still nothing decided about it.
  const yi = said(ask(task, ASK_YI));
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  expect(yi).not.toContain("已定：");
  const brief = topicBrief(topic);
  expect(brief).toContain("决定：队列甲主分析样本量更正为 n=46。");
  expect(brief).not.toContain("n=88\n");
});

/* ------------------------------------------------------------------ 重启与单对象 */

test("重启后同一个库：判定与引用不变", () => {
  const task = conversation("队列甲主分析");
  const before = said(ask(task, ASK_JIA));
  const beforeRefs = before.split("\n").find((line) => line.startsWith("依据："))!;
  // Close and reopen the same database: a new process sees the rows, not the process's memory.
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  const again = db().task(task.id)!;
  const after = said(ask(again, ASK_JIA));
  expect(after).toBe(before);
  expect(after.split("\n").find((line) => line.startsWith("依据："))).toBe(beforeRefs);
  expect(currentDecisions(topicOf(again).decisions)).toEqual([]);
});

test("只有一个分析时，无指向的更正仍然是决定（既有行为不变）", () => {
  const task = conversation("队列甲主分析", ["队列甲主分析样本量定为 n=44。", "决定：样本量更正为 n=46。"]);
  const topic = topicOf(task);
  expect(currentDecisions(topic.decisions).map((decision) => decision.text)).toEqual(["决定：样本量更正为 n=46。"]);
  expect(pendingSampleChanges(topic)).toEqual([]);
  const text = said(ask(task, ASK_JIA));
  expect(text).toContain("已定：决定：样本量更正为 n=46。");
  const brief = topicBrief(topic);
  expect(brief).toContain("DECISIONS: 决定：样本量更正为 n=46。");
});

/* ------------------------------------------------------------------ 识别器边界 */

test("对象名只从本人陈述里读，且不接受句子、标签或提问", () => {
  expect(sampleSubject("队列甲主分析样本量定为 n=44。")).toBe("队列甲主分析");
  expect(sampleSubject("决定：样本量更正为 n=46。")).toBeNull();
  // A clause with a pronoun is not a name…
  expect(sampleSubject("我记得现在样本量是 n=44。")).toBeNull();
  // …nor is a labelled report…
  expect(sampleSubject("**结论：** 当前主分析样本量是 n=44。")).toBeNull();
  // …nor a quantity phrase that only looks like one.
  expect(sampleSubject("决定：入组例数更正为 n=47。")).toBeNull();
  expect(sampleSubject("临床数据核查入组例数定为 n=46。")).toBe("临床数据核查");
});
