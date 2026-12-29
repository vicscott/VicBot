import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedKnowledge } from "../evals/knowledge/gold";
import { grantForTask } from "../src/context/scope";
import { decideContinuity } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { retrieve } from "../src/knowledge/retrieve";
import { refreshTopic, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * Round 12: the same record, read with and without a snapshot.
 *
 * Compare the answers and evidence from both readings. Timing varies by host.
 *
 * Three readings per scenario, each in its own store:
 *   reuse      — the snapshot was taken as each message arrived;
 *   rebuild    — the snapshot was removed, then rebuilt once from the record;
 *   nosnapshot — the snapshot was removed and not rebuilt.
 */

let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vic-pairs-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const A = "队列甲主分析样本量定为 n=44。";
const B = "队列乙主分析样本量定为 n=88。";
const C = "决定：样本量更正为 n=46。";
const D = "决定：样本量更正为 n=48。";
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

const filler = (count: number, from = 1) => Array.from({ length: count }, (_, index) => `补充记录第 ${from + index} 条，图表已检查。`);

interface Reading {
  answers: { path: string; decided: string[]; quoted: string[]; pending: number; refs: string[] }[];
}

/** One scenario, one arm, its own database file. */
function read(lines: string[], asks: Ask[], arm: "reuse" | "rebuild" | "nosnapshot", withdraw: string[] = []): Reading {
  useStore(new Store(join(home, `arm-${(seq += 1)}.db`)));
  seedTemplates();
  ensureMemory();
  const world = seedKnowledge(42);
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  db().patchTask(root, { title: "队列甲主分析", goal: "队列甲主分析", meta: { ...task.meta, project: "r5", projectId: "r5" } });
  for (const text of lines) {
    const withdrawNow = withdraw.includes(text);
    const noteId = withdrawNow ? `n_${lines.indexOf(text)}` : null;
    if (noteId) {
      db().putNote({ id: noteId, taskId: root, text, mode: "push", status: "queued", device: "t", createdAt: Date.now(), readAt: null, attachments: null, quote: null, frame: null, traceId: null } as never);
    }
    db().addThread({
      author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent",
      ...(noteId ? { frame: { decision: "new", taskId: root, reason: "new", confidence: 1, alt: null, noteId } as never } : {}),
    });
    // A withdrawal that happens before the message ever reached a turn, so no reading can quote it.
    if (noteId) db().moveNote(noteId, "queued", "withdrawn");
    if (arm === "reuse") refreshTopic(root, { eventId: `${root}:${lines.indexOf(text)}` });
  }
  if (arm !== "reuse") {
    // Remove whatever the fixture left behind: this arm starts with no snapshot.
    db().db.exec("DELETE FROM recent_topic; DELETE FROM recent_topic_event; DELETE FROM recent_topic_ref;");
    if (arm === "rebuild") refreshTopic(root, { eventId: "rebuild" });
  }
  const grant = grantForTask(db().task(root)!);
  return {
    answers: asks.map((request) => {
      const decision = decideContinuity({ text: request.text, intent: request.intent, contextTaskId: root, grant, language: "zh" }) as
        { path: string; text?: string; brief?: string; reason?: string };
      const said = (decision.text ?? decision.brief ?? decision.reason ?? "").replace(/t[0-9a-f]{10}/gu, "TASK");
      const lines = said.split("\n");
      const figures = (text: string) => [...new Set([...text.matchAll(/n\s*=\s*(\d{1,7})/gu)].map((match) => match[1]!))].sort();
      const refs = (said.match(/(?:来源|依据)：([^\n]*)/u) ?? [])[1] ?? "";
      return {
        path: decision.path,
        decided: figures(lines.filter((line) => /^(?:已定|记录里|- )/u.test(line.trim())).join("\n")),
        quoted: figures(lines.filter((line) => /^原话：/u.test(line.trim())).join("\n")),
        pending: lines.filter((line) => line.includes("未计入已定") || line.includes("无法归属")).length,
        refs: [...new Set(refs.split(/[、,]/u).map((item) => (item.match(/\d+/u) ?? [""])[0]).filter(Boolean))].sort(),
      };
    }),
  };
}

const pair = (lines: string[], asks: Ask[], withdraw: string[] = []) => ({
  reuse: read(lines, asks, "reuse", withdraw),
  rebuild: read(lines, asks, "rebuild", withdraw),
  nosnapshot: read(lines, asks, "nosnapshot", withdraw),
});

/* ------------------------------------------------------------------ 复用与重建一致 */

const AGREED: { label: string; lines: string[]; asks: Ask[]; expect: string[][]; withdraw?: string[] }[] = [
  { label: "短会话", lines: [A, C, B], asks: [ASK_JIA, ASK_YI], expect: [["46"], ["88"]] },
  { label: "稀疏 200 行", lines: [A, ...filler(200), B, C], asks: [ASK_JIA, ASK_YI], expect: [["44"], ["88"]] },
  { label: "稀疏 1000 行", lines: [A, ...filler(1000), B, C], asks: [ASK_JIA, ASK_YI], expect: [["44"], ["88"]] },
  {
    label: "高密度更正",
    lines: [A, C, D, "决定：样本量更正为 n=50。", "决定：样本量更正为 n=52。", B, "决定：队列乙主分析样本量更正为 n=90。"],
    asks: [ASK_JIA, ASK_YI],
    expect: [["52"], ["90"]],
  },
  {
    label: "三对象交错更正",
    lines: [A, B, "队列丙主分析样本量定为 n=12。", C, "决定：队列丙主分析样本量更正为 n=14。", D],
    asks: [ASK_JIA, ASK_YI],
    expect: [["44"], ["88"]],
  },
  { label: "开场被撤回", lines: [A, B, C], asks: [ASK_JIA, ASK_YI], withdraw: [A], expect: [[], ["88"]] },
];

for (const scenario of AGREED) {
  test(`复用与重建一致：${scenario.label}`, () => {
    const { reuse, rebuild } = pair(scenario.lines, scenario.asks, scenario.withdraw);
    // The value each reading presents, before anything about speed.
    expect(reuse.answers.map((answer) => answer.decided)).toEqual(scenario.expect);
    // The rebuilt reading must be the same reading, not merely a similar one.
    expect(rebuild).toEqual(reuse);
  });
}

test("没有快照也没有重建：答案来自检索，数字一致但路径不同", () => {
  const { reuse, nosnapshot } = pair([A, C, B], [ASK_JIA, ASK_YI]);
  expect(reuse.answers.map((answer) => answer.path)).toEqual(["L0", "L0"]);
  expect(nosnapshot.answers.map((answer) => answer.path)).toEqual(["L2", "L2"]);
  // Retrieval recovers the same figures and rows here — what the snapshot saves is the path, not the truth.
  expect(nosnapshot.answers.map((answer) => answer.decided)).toEqual([[], []]);
  expect(nosnapshot.answers.map((answer) => answer.refs)).toEqual(reuse.answers.map((answer) => answer.refs));
});

/* ------------------------------------------------------------------ 实测：写法与误归 */

const SPELLINGS: { label: string; opening: string; correct: boolean }[] = [
  { label: "无空格 n=44", opening: "队列甲主分析 n=44。", correct: true },
  { label: "单空格 n = 44", opening: "队列甲主分析 n = 44。", correct: true },
  { label: "两个空格 n  =  44", opening: "队列甲主分析 n  =  44。", correct: false },
  { label: "制表符 n\\t=\\t44", opening: "队列甲主分析 n\t=\t44。", correct: false },
  { label: "全角空格 n　=　44", opening: "队列甲主分析 n\u3000=\u300044。", correct: false },
];

for (const spelling of SPELLINGS) {
  test(`实测（当前为缺陷，记录在案）：${spelling.label}`, () => {
    const { reuse } = pair([spelling.opening, ...filler(45), B, C], [ASK_YI]);
    const answer = reuse.answers[0]!;
    if (spelling.correct) {
      // The opening is found, so two analyses are on the table and the unnamed correction belongs to neither.
      expect(answer.decided).toEqual(["88"]);
      expect(answer.pending).toBe(1);
      expect(answer.quoted).toEqual(["46"]);
    } else {
      // The SQL pre-filter misses this spelling, so the opening does not exist as far as attribution is
      // concerned: only 乙 remains and the correction is handed to it. Recorded, not desired.
      expect(answer.decided).toEqual(["46", "88"]);
      expect(answer.pending).toBe(0);
    }
  });
}

test("实测：五种写法下，问乙的当前检索都没有消息（与上面的分歧并存）", () => {
  for (const spelling of SPELLINGS) {
    const task = (() => {
      useStore(new Store(join(home, `retrieve-${(seq += 1)}.db`)));
      seedTemplates();
      ensureMemory();
      const world = seedKnowledge(42);
      const root = world.conversations[0]!.root;
      db().patchTask(root, { title: "队列甲主分析", goal: "队列甲主分析", meta: { ...db().task(root)!.meta, project: "r5", projectId: "r5" } });
      [spelling.opening, ...filler(45), B, C].forEach((text) => db().addThread({ author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" }));
      refreshTopic(root, { eventId: "end" });
      return db().task(root)!;
    })();
    const hits = retrieve(ASK_YI.text, "current", grantForTask(task)).hits.filter((hit) => hit.kind === "message");
    // Whatever the L0 answer says, retrieval offers nothing for 乙 in this shape. Both are recorded so the
    // disagreement is visible rather than assumed away.
    expect(hits, spelling.label).toEqual([]);
  }
});

/* ------------------------------------------------------------------ 实测：误截断 */

test("实测（当前为缺陷，记录在案）：201 条「与样本量无关」让候选预算吃满", () => {
  // Those lines mention 样本量 without stating one, and they are counted as candidates before being verified.
  // The real statements fall outside the bound, so the correction becomes unattributable — a conservative
  // refusal, not a wrong number, but the conversation's own 44 is not offered either.
  const { reuse, rebuild } = pair(
    [A, ...Array.from({ length: 201 }, (_, index) => `补充记录第 ${index + 1} 条，与样本量无关。`), C],
    [ASK_JIA],
  );
  expect(reuse.answers[0]!.decided).toEqual([]);
  expect(reuse.answers[0]!.quoted).toEqual(["46"]);
  expect(reuse.answers[0]!.pending).toBe(1);
  expect(rebuild).toEqual(reuse);
});

test("边界：199/200/201 条无关记录不触发截断（窗口单位是行，样本单位是语句）", () => {
  for (const total of [199, 200, 201]) {
    useStore(new Store(join(home, `rows-${total}-${(seq += 1)}.db`)));
    seedTemplates();
    ensureMemory();
    const world = seedKnowledge(42);
    const root = world.conversations[0]!.root;
    db().patchTask(root, { title: "队列甲主分析", goal: "队列甲主分析", meta: { ...db().task(root)!.meta, project: "r5", projectId: "r5" } });
    const existing = db().substantiveThread(root, 500).length;
    const pad = Math.max(0, total - existing - 2);
    const lines = [...filler(pad), A, C];
    lines.forEach((text) => db().addThread({ author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" }));
    refreshTopic(root, { eventId: "end" });
    const task = db().task(root)!;
    const decision = decideContinuity({ text: ASK_JIA.text, intent: ASK_JIA.intent, contextTaskId: root, grant: grantForTask(task), language: "zh" }) as
      { path: string; text?: string };
    expect(decision.path, `rows=${total}`).toBe("L0");
    expect(decision.text ?? "", `rows=${total}`).toContain("已定：决定：样本量更正为 n=46。");
    expect(topicForRoot(root), `rows=${total}`).not.toBeNull();
  }
});
