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
import { currentDecisions, refreshTopic, sampleObjects, sampleSubject, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * Round 9: the window edge.
 *
 * The short-term snapshot is 40 rows. Attribution needs the row that *named* an analysis, which is often
 * older than that. Round 8 read the chain back by the ids the corrections name, which fixed the case where a
 * correction already existed — but not the case where the naming statement had fallen out before any
 * correction was written. The symptom was not a small one: with 甲's opening outside the window the answer
 * for 乙 carried 甲's figure, and asking 甲 produced 乙's.
 *
 * The rule now: keep a bounded, persisted record of which analyses the conversation has named and which row
 * named each one; read those rows back by identity (same task, delivered, not withdrawn); attribute from that
 * timeline rather than from what happens to be visible. Never widen the window, and never treat "not visible"
 * as "there was only one".
 */

let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vic-window-${(seq += 1)}-`));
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

/** The seeded conversation with the given messages, refreshed one by one (or once at the end). */
function conversation(lines: string[], options: { refresh?: "each" | "once"; title?: string } = {}): Task {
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

const ask = (task: Task, request: Ask) =>
  decideContinuity({ text: request.text, intent: request.intent, contextTaskId: task.id, grant: grantForTask(task), language: "zh" }) as
    { path: string; text?: string; brief?: string; reason?: string };
const said = (answer: { text?: string; brief?: string; reason?: string }) => answer.text ?? answer.brief ?? answer.reason ?? "";
const topicOf = (task: Task) => topicForRoot(task.id)!;
const messageHits = (task: Task, question: string) =>
  retrieve(question, "current", grantForTask(task)).hits.filter((hit) => hit.kind === "message");
const figures = (text: string) => [...new Set([...text.matchAll(/n=(\d{1,7})/gu)].map((match) => match[1]!))];
/** The figures an answer states as the value — "已定"/"记录里" lines — never the ones it only replaced. */
const decidedFigures = (text: string) =>
  [...new Set(text.split("\n").filter((line) => /^(?:已定|记录里)/u.test(line)).flatMap(figures))];

/* ------------------------------------------------------------------ ① 命名行滑出窗口 */

test("① 甲的命名行滑出窗口后，问甲仍是 48，问乙仍是 88", () => {
  const task = conversation([A, C, D, B, ...filler(37)]);
  const topic = topicOf(task);
  // Both analyses are known, even though 甲's row is outside the window…
  expect(sampleObjects(topic)).toEqual(["队列甲主分析", "队列乙主分析"]);
  // …and the record that remembers which analysis was named is internal: it is not a topic alias, so it
  // cannot widen matching or leak into a clarification.
  expect(topic.aliases.some((alias) => /样本对象|#\d+$/u.test(alias))).toBe(false);

  const jia = said(ask(task, ASK_JIA));
  expect(jia).toContain("已定：决定：样本量更正为 n=48。");
  expect(figures(jia)).toEqual(["48"]);
  const yi = said(ask(task, ASK_YI));
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  expect(yi).not.toContain("n=48");

  // Retrieval agrees with both answers.
  expect(messageHits(task, "队列甲主分析的样本量是多少？").map((hit) => figures(hit.snippet).join())).toEqual(["48"]);
  expect(messageHits(task, "队列乙主分析的样本量是多少？").map((hit) => figures(hit.snippet).join())).toEqual(["88"]);
  // …and the execution input carries the decided figure and nothing else.
  const bundle = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "按决定推进" });
  expect(bundle.memory).toContain("n=48");
  expect(bundle.memory.split("\n").filter((line) => line.includes("n=88") && !line.includes("FINDINGS"))).toEqual([]);
});

test("① 依据不混入无关的补充记录", () => {
  const task = conversation([A, C, D, B, ...filler(37)]);
  const jia = said(ask(task, ASK_JIA));
  const sources = jia.split("\n").find((line) => line.startsWith("依据：")) ?? "";
  // Every cited row must be one of the four statements, never a filler row.
  const cited = [...sources.matchAll(/#(\d+)/gu)].map((match) => Number(match[1]));
  const fillerRows = db().threadFor([task.id], 200).filter((row) => row.text.startsWith("补充记录")).map((row) => row.id);
  expect(cited.filter((id) => fillerRows.includes(id))).toEqual([]);
});

/* ------------------------------------------------------------------ ② 归属跨窗口 */

test("② 命名行早已滑出、之后才写乙与更正：那份更正仍是歧义，不归给乙", () => {
  const task = conversation([A, ...filler(45), B, C]);
  const topic = topicOf(task);
  expect(sampleObjects(topic)).toEqual(["队列甲主分析", "队列乙主分析"]);
  // Nothing decided: the correction cannot be attributed.
  expect(currentDecisions(topic.decisions)).toEqual([]);
  const jia = said(ask(task, ASK_JIA));
  expect(jia).toContain("队列甲主分析样本量定为 n=44。");
  expect(jia).toMatch(/原话：决定：样本量更正为 n=46。（消息 #\d+）/);
  expect(jia).toContain("状态：未计入已定");
  expect(jia).not.toContain("已定：");
  // 乙 keeps its own statement, and never inherits 46.
  const yi = said(ask(task, ASK_YI));
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  expect(yi).not.toContain("已定：决定：样本量更正为 n=46。");
  // Retrieval agrees with both.
  expect(messageHits(task, "队列甲主分析的样本量是多少？").map((hit) => figures(hit.snippet).join())).toEqual(["44"]);
  expect(messageHits(task, "队列乙主分析的样本量是多少？").map((hit) => figures(hit.snippet).join())).toEqual(["88"]);
});

/* ------------------------------------------------------------------ ③ 后加的乙不接收甲的值 */

test("③ 甲的两条更正之后才写乙：乙只拿到自己的 88", () => {
  const task = conversation([A, C, D, ...filler(45), B]);
  const topic = topicOf(task);
  expect(currentDecisions(topic.decisions).map((decision) => decision.text)).toEqual(["决定：样本量更正为 n=48。"]);
  const yi = said(ask(task, ASK_YI));
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  expect(yi).not.toContain("n=48");
  expect(messageHits(task, "队列乙主分析的样本量是多少？").map((hit) => figures(hit.snippet).join())).toEqual(["88"]);
});

/* ------------------------------------------------------------------ ④ 无关备注不是对象 */

test("④ 无关备注不会被读成一个分析（伪对象）", () => {
  const task = conversation([A, C, D, B, ...filler(37, 5, "与样本量无关。")]);
  const topic = topicOf(task);
  expect(sampleObjects(topic)).toEqual(["队列甲主分析", "队列乙主分析"]);
  // Unit level too: the sentence ends where the quantity token begins, and that is a clause, not a name.
  for (const note of ["补充记录第 5 条，与样本量无关。", "补充记录第 40 条，与样本量无关。", "备注第 9 条，和样本量无关。"]) {
    expect(sampleSubject(note), note).toBeNull();
  }
  const listing = said(ask(task, ASK_WHICH));
  expect(listing).toContain("这份记录里有两项分析：");
  expect(listing).not.toContain("记录第");
  expect(listing).not.toContain("（没有可引用的记录）");
});

/* ------------------------------------------------------------------ 窗口临界 */

test("窗口临界：第 39、40、41 条无关记录之后，归属都不变", () => {
  for (const count of [39, 40, 41]) {
    const task = conversation([A, C, D, ...filler(count)]);
    const topic = topicOf(task);
    expect(sampleObjects(topic), `filler=${count}`).toEqual(["队列甲主分析"]);
    expect(currentDecisions(topic.decisions).map((decision) => decision.text), `filler=${count}`).toEqual(["决定：样本量更正为 n=48。"]);
    const jia = said(ask(task, ASK_JIA));
    // The value it asserts is 48 — the figure before any replacement note.
    expect(jia, `filler=${count}`).toMatch(/已定：[^\n（]*n=48/u);
    // 46 may appear only as the thing 48 replaced.
    for (const line of jia.split("\n").filter((entry) => entry.includes("n=46"))) {
      expect(line, `filler=${count}`).toMatch(/取代|已更正|原结论/u);
    }
  }
});

test("窗口不是被放大的：更早的无关记录仍然不在快照里", () => {
  const task = conversation([A, ...filler(60), C]);
  const topic = topicOf(task);
  // The statement is quoted because the chain names its row, not because the window grew.
  expect(topic.findings.some((finding) => finding.text === A)).toBe(true);
  const fillerRows = db().threadFor([task.id], 200).filter((row) => row.text.startsWith("补充记录")).map((row) => row.id);
  // The answer's citations name the statements, never a filler row.
  const answer = said(ask(task, ASK_JIA));
  const sources = answer.split("\n").find((line) => line.startsWith("依据：")) ?? "";
  expect([...sources.matchAll(/#(\d+)/gu)].map((match) => Number(match[1])).filter((id) => fillerRows.includes(id))).toEqual([]);
  // And the snapshot still holds only the bounded window plus the rows the chain names.
  const windowRows = db().threadFor([task.id], 200).length;
  expect(windowRows).toBeGreaterThan(60);
  expect(topic.findings.length).toBeLessThan(windowRows);
});

/* ------------------------------------------------------------------ 刷新方式与重启 */

test("逐条刷新与最后刷新一次：每种方式独立建库，逐项核对期望值", () => {
  // Each combination gets its own store and its own seeded conversation. Comparing two answers built on the
  // same task id was a self-comparison: both were read after the second construction, so the "once" reading
  // was never independent, and any text fragment carrying a timestamp or a revision made them differ.
  const scenarios: { label: string; lines: string[]; expect: { jia: string[]; yi: string[]; objects: string[] } }[] = [
    {
      label: "A+45F+B+C",
      lines: [A, ...filler(45), B, C],
      expect: { jia: ["44"], yi: ["88"], objects: ["队列甲主分析", "队列乙主分析"] },
    },
    {
      label: "ACD+45F+B",
      lines: [A, C, D, ...filler(45), B],
      expect: { jia: ["48"], yi: ["88"], objects: ["队列甲主分析", "队列乙主分析"] },
    },
    {
      label: "ACDB+37F",
      lines: [A, C, D, B, ...filler(37)],
      expect: { jia: ["48"], yi: ["88"], objects: ["队列甲主分析", "队列乙主分析"] },
    },
    {
      label: "ACDB+37F(两种尾句)",
      lines: [A, C, D, B, ...filler(19), ...filler(18, 20, "与样本量无关。")],
      expect: { jia: ["48"], yi: ["88"], objects: ["队列甲主分析", "队列乙主分析"] },
    },
  ];
  for (const scenario of scenarios) {
    for (const mode of ["each", "once"] as const) {
      // A brand-new store and a brand-new seed for every combination, so nothing carries over.
      useStore(new Store(":memory:"));
      seedTemplates();
      ensureMemory();
      const task = conversation(scenario.lines, { refresh: mode });
      const where = `${scenario.label} (${mode})`;
      expect(sampleObjects(topicOf(task)), where).toEqual(scenario.expect.objects);
      const jia = said(ask(task, ASK_JIA));
      expect(decidedFigures(jia), where).toEqual(scenario.expect.jia);
      const yi = said(ask(task, ASK_YI));
      expect(decidedFigures(yi), where).toEqual(scenario.expect.yi);
      // 甲's figure is never handed to 乙.
      expect(figures(yi).filter((figure) => scenario.expect.jia.includes(figure) && figure !== "44"), where).toEqual([]);
    }
  }
});

test("重复的同一 refresh 事件不改变结论（幂等）", () => {
  const task = conversation([A, C, D, B, ...filler(37)]);
  const before = {
    objects: sampleObjects(topicOf(task)),
    current: currentDecisions(topicOf(task).decisions).map((decision) => decision.text),
    answer: said(ask(task, ASK_JIA)),
  };
  // The same event id three more times, and a fresh event id once: neither may move the record.
  refreshTopic(task.id, { eventId: "replay" });
  refreshTopic(task.id, { eventId: "replay" });
  refreshTopic(task.id, { eventId: "replay" });
  expect(sampleObjects(topicOf(task))).toEqual(before.objects);
  expect(currentDecisions(topicOf(task).decisions).map((decision) => decision.text)).toEqual(before.current);
  expect(said(ask(task, ASK_JIA))).toBe(before.answer);
});

test("重启后同一个库：记住的分析、决定与答案都不变", () => {
  const task = conversation([A, ...filler(45), B, C]);
  const before = {
    objects: sampleObjects(topicOf(task)),
    jia: said(ask(task, ASK_JIA)),
  };
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  const again = db().task(task.id)!;
  expect(sampleObjects(topicOf(again))).toEqual(before.objects);
  expect(said(ask(again, ASK_JIA))).toBe(before.jia);
});

/* ------------------------------------------------------------------ 撤回与权限 */

/** A message whose note was withdrawn before it ever reached a turn. */
function writeWithdrawn(taskId: string, text: string): number {
  const noteId = `n_${taskId}_${Math.random().toString(36).slice(2, 8)}`;
  db().putNote({ id: noteId, taskId, text, mode: "push", status: "queued", device: "t", createdAt: Date.now(), readAt: null, attachments: null, quote: null, frame: null, traceId: null } as never);
  const row = db().addThread({
    author: "person", kind: "say", text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent",
    frame: { decision: "new", taskId, reason: "new", confidence: 1, alt: null, noteId } as never,
  });
  db().moveNote(noteId, "queued", "withdrawn");
  return row.id;
}

test("撤回的命名行不会被重新引用，也不会把更正推给另一个分析", () => {
  const task = conversation([B]);
  // 甲's statement arrives with a note, is remembered, and is then withdrawn before any turn reads it.
  const noteId = "n_window_withdraw";
  db().putNote({ id: noteId, taskId: task.id, text: A, mode: "push", status: "queued", device: "t", createdAt: Date.now(), readAt: null, attachments: null, quote: null, frame: null, traceId: null } as never);
  db().addThread({
    author: "person", kind: "say", text: A, taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent",
    frame: { decision: "new", taskId: task.id, reason: "new", confidence: 1, alt: null, noteId } as never,
  });
  refreshTopic(task.id, { eventId: "withdraw-a" });
  expect(sampleObjects(topicOf(task))).toContain("队列甲主分析");

  db().addThread({ author: "person", kind: "say", text: C, taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent" });
  refreshTopic(task.id, { eventId: "withdraw-c" });
  db().moveNote(noteId, "queued", "withdrawn");
  refreshTopic(task.id, { eventId: "withdraw-after" });

  const topic = topicOf(task);
  // 甲 is not listed any more: its only statement was withdrawn, and a withdrawn name must not surface in a
  // clarification. The internal record still knows it, so the correction is not handed to 乙 either.
  expect(sampleObjects(topic)).not.toContain("队列甲主分析");
  const jia = said(ask(task, ASK_JIA));
  expect(jia).not.toContain("队列甲主分析样本量定为 n=44。");
  // 乙 keeps its own statement, and never inherits the correction.
  const yi = said(ask(task, ASK_YI));
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  expect(yi).not.toContain("已定：决定：样本量更正为 n=46。");
});

/* ------------------------------------------------------------------ 一致性 */

test("三层一致：直接回答、澄清、执行输入、检索给出同一个对象与数字", () => {
  const task = conversation([A, C, D, B, ...filler(37)]);
  const jia = said(ask(task, ASK_JIA));
  const listing = said(ask(task, ASK_WHICH));
  const bundle = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "按决定推进" });
  const hits = messageHits(task, "队列甲主分析的样本量是多少？");
  expect(figures(jia)).toEqual(["48"]);
  expect(figures(listing)).toContain("48");
  const decisionsBlock = (bundle.memory.split("## Decisions for this conversation")[1] ?? "").split("## Conversation state")[0] ?? "";
  expect(decisionsBlock).toContain("- [1] 决定：样本量更正为 n=48。");
  expect(hits.map((hit) => figures(hit.snippet).join())).toEqual(["48"]);
  // The clarification lists both analyses and asks, rather than deciding.
  expect(listing).toContain("你要哪一项？");
  expect(listing).not.toContain("已定：");
});
