import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedKnowledge } from "../evals/knowledge/gold";
import { buildBundle } from "../src/context/bundle";
import { grantForTask } from "../src/context/scope";
import { decideContinuity } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { recallAnswer } from "../src/continuity/recall";
import { retrieve } from "../src/knowledge/retrieve";
import { currentDecisions, pendingSampleChanges, refreshTopic, sampleObjects, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * Round 8: which analysis owns a chain of corrections, followed by message identity.
 *
 * Round 7 gave a correction its object from `supersedes` — one hop. A chain of unnamed corrections
 * ("44 → 46 → 48") is two hops, so the *newest* correction came out ownerless while the one before it kept
 * the object. The answer for 甲 then showed the replaced 46 while 48 was the decision of record, and the
 * clarification listed 46 as 甲's figure. Retrieval was already right, so the three layers disagreed.
 *
 * The rule now: follow `supersededRefs` by row id until a statement names its analysis, bounded and
 * cycle-safe; prefer the current decision over an older one over a plain statement; and when the chain
 * leaves the snapshot, say so instead of guessing.
 */

let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vic-chain-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** The seeded conversation, re-titled, each message written and snapshotted. */
function conversation(lines: string[], title = "队列甲主分析"): Task {
  const world = seedKnowledge(42);
  const root = world.conversations[0]!.root;
  const task = db().task(root)!;
  db().patchTask(root, { title, goal: title, meta: { ...task.meta, project: "r5", projectId: "r5" } });
  lines.forEach((text, index) => {
    db().addThread({ author: "person", kind: "say", text, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
    refreshTopic(root, { eventId: `${root}-${index}` });
  });
  return db().task(root)!;
}

/** A second conversation in the same project, with its own rows. */
const sibling = (lines: string[], title = "队列甲主分析"): Task => conversation(lines, title);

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
const rowOf = (task: Task) => db().threadFor([task.id], 200).filter((row) => row.author === "person").map((row) => row.id);
const decisionsOf = (task: Task) => currentDecisions(topicForRoot(task.id)!.decisions).map((decision) => decision.text);
const messageHits = (task: Task, question: string) =>
  retrieve(question, "current", grantForTask(task)).hits.filter((hit) => hit.kind === "message");

const CHAIN = ["队列甲主分析样本量定为 n=44。", "决定：样本量更正为 n=46。", "决定：样本量更正为 n=48。", "队列乙主分析样本量定为 n=88。"];

/* ------------------------------------------------------------------ 多跳归属 */

test("44→46→48 之后再加乙：甲当前是 48，三层一致", () => {
  const task = conversation(CHAIN);
  const [, , , yi] = [0, 1, 2, 3].map((index) => rowOf(task)[index]);
  const jia = said(ask(task, ASK_JIA));
  expect(jia).toContain("已定：决定：样本量更正为 n=48。");
  expect(jia).toContain("（消息 #"); // its own row
  expect(jia).not.toContain("n=46");
  // The clarification lists the same current figure for 甲.
  const listing = said(ask(task, ASK_WHICH));
  expect(listing).toMatch(/队列甲主分析：决定：样本量更正为 n=48。/u);
  expect(listing).not.toMatch(/队列甲主分析：[^\n]*n=46/u);
  expect(listing).toContain("n=88");
  // Retrieval agrees with both.
  const hits = messageHits(task, "队列甲主分析的样本量是多少？");
  expect(hits).toHaveLength(1);
  expect(hits[0]!.snippet).toContain("n=48");
  expect(hits[0]!.ref).not.toBe(String(yi));
  // …and so does the execution input: the decided block carries 48, and the older figure only survives as
  // a request the state itself marks superseded.
  const bundle = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "按决定推进" });
  const decisionsBlock = (bundle.memory.split("## Decisions for this conversation")[1] ?? "").split("## Conversation state")[0] ?? "";
  expect(decisionsBlock).toContain("- [1] 决定：样本量更正为 n=48。");
  // 46 appears only as the thing 48 replaced, never as the state.
  expect(decisionsBlock).toContain("(replaces: 决定：样本量更正为 n=46。)");
  const state = bundle.memory.split("## Conversation state")[1] ?? "";
  expect(state.split("\n").filter((line) => line.includes("n=46") && !line.includes("[superseded"))).toEqual([]);
});

test("被替代的旧值不会被当成当前：46 只作历史出现", () => {
  const task = conversation(CHAIN);
  const topic = topicForRoot(task.id)!;
  const current = currentDecisions(topic.decisions);
  expect(current.map((decision) => decision.text)).toEqual(["决定：样本量更正为 n=48。"]);
  // The chain is intact: 48 replaced 46, and 46 replaced 甲的 44.
  const byText = (text: string) => topic.decisions.find((decision) => decision.text === text)!;
  expect(byText("决定：样本量更正为 n=48。").supersedes).toBe("决定：样本量更正为 n=46。");
  expect(byText("决定：样本量更正为 n=46。").supersedes).toBe("队列甲主分析样本量定为 n=44。");
});

/* ------------------------------------------------------------------ 返回到旧值 */

test("更正回到旧值时，当前值是最新那条，而不是更早的同值", () => {
  const task = conversation(["队列甲主分析样本量定为 n=44。", "决定：样本量更正为 n=46。", "决定：样本量更正回 n=44。", "队列乙主分析样本量定为 n=88。"]);
  const topic = topicForRoot(task.id)!;
  expect(currentDecisions(topic.decisions).map((decision) => decision.text)).toEqual(["决定：样本量更正回 n=44。"]);
  const back = rowOf(task).at(-2)!;
  const jia = said(ask(task, ASK_JIA));
  expect(jia).toContain("已定：决定：样本量更正回 n=44。");
  expect(jia).toContain(`（消息 #${back}）`);
  // The 46 that was abandoned is not the state, and the clarification shows the returned value.
  expect(jia).not.toContain("n=46");
  expect(said(ask(task, ASK_WHICH))).toMatch(/队列甲主分析：决定：样本量更正回 n=44。/u);
});

/* ------------------------------------------------------------------ 窗口之外 */

test("更正链滑出保留窗口时，甲按身份被找回，两条更正各自带行号说明未计入", () => {
  // 甲's own sentence is outside the bounded window while two other analyses stay inside it. This reading
  // still finds it by identity (same task, delivered, not withdrawn), so the conversation has three analyses —
  // not one — and the two unnamed corrections belong to none of them.
  const filler = Array.from({ length: 45 }, (_, index) => `补充记录第 ${index + 1} 条，与样本量无关。`);
  const task = conversation([
    "队列甲主分析样本量定为 n=44。",
    ...filler,
    "队列乙主分析样本量定为 n=88。",
    "队列丙主分析样本量定为 n=12。",
    "决定：样本量更正为 n=46。",
    "决定：样本量更正为 n=48。",
  ]);
  const topic = topicForRoot(task.id)!;
  expect(sampleObjects(topic)).toEqual(["队列甲主分析", "队列乙主分析", "队列丙主分析"]);
  const text = said(ask(task, ASK_WHICH));
  const rowOf = (needle: string) => db().threadFor([task.id], 200).find((row) => row.text === needle)!.id;

  // 甲 is listed with the figure its own row states, and with that row.
  const jia = "队列甲主分析样本量定为 n=44。";
  expect(text).toContain(`- 队列甲主分析：${jia}（消息 #${rowOf(jia)}）`);
  // 乙 and 丙 keep their own figures; neither is handed a value from the broken chain.
  expect(text).not.toMatch(/队列乙主分析：[^\n]*n=(?:46|48)/u);
  expect(text).not.toMatch(/队列丙主分析：[^\n]*n=(?:46|48)/u);
  // The two corrections keep their own words and rows, and say what they are not.
  expect(text).toContain(`原话：决定：样本量更正为 n=46。（消息 #${rowOf("决定：样本量更正为 n=46。")}）`);
  expect(text).toContain(`原话：决定：样本量更正为 n=48。（消息 #${rowOf("决定：样本量更正为 n=48。")}）`);
  expect(text.split("状态：未计入已定").length - 1).toBe(2);
});

test("顺序 甲→46→乙：那份更正属于甲", () => {
  const task = conversation(["队列甲主分析样本量定为 n=44。", "决定：样本量更正为 n=46。", "队列乙主分析样本量定为 n=88。"]);
  expect(decisionsOf(task)).toEqual(["决定：样本量更正为 n=46。"]);
  expect(said(ask(task, ASK_JIA))).toContain("已定：决定：样本量更正为 n=46。");
});

test("顺序 甲→乙→46：那份更正是歧义", () => {
  const task = conversation(["队列甲主分析样本量定为 n=44。", "队列乙主分析样本量定为 n=88。", "决定：样本量更正为 n=46。"]);
  expect(decisionsOf(task)).toEqual([]);
  expect(pendingSampleChanges(topicForRoot(task.id)!).map((item) => item.text)).toEqual(["决定：样本量更正为 n=46。"]);
  expect(said(ask(task, ASK_JIA))).not.toContain("已定：");
});

test("顺序 甲→46→48→乙：链上两跳，归属仍是甲，当前是 48", () => {
  const task = conversation(CHAIN);
  expect(decisionsOf(task)).toEqual(["决定：样本量更正为 n=48。"]);
  expect(said(ask(task, ASK_JIA))).toContain("已定：决定：样本量更正为 n=48。");
});

test("旧快照与重启：重开同一个库后归属不变", () => {
  const task = conversation(CHAIN);
  const before = {
    current: decisionsOf(task),
    jia: said(ask(task, ASK_JIA)),
    listing: said(ask(task, ASK_WHICH)),
  };
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  const again = db().task(task.id)!;
  expect(decisionsOf(again)).toEqual(before.current);
  expect(said(ask(again, ASK_JIA))).toBe(before.jia);
  expect(said(ask(again, ASK_WHICH))).toBe(before.listing);
});

/* ------------------------------------------------------------------ 同名、隔离 */

test("同名对象在两个任务里各自成链，互不借用当前值", () => {
  const first = conversation(CHAIN);
  // A second conversation in the same project, same title, same wording — different task, different rows.
  const twin = "teval000001twin";
  const base = db().task(first.id)!;
  db().putTask({ ...base, id: twin, rootId: twin, title: "队列甲主分析", goal: "队列甲主分析" } as Task);
  CHAIN.forEach((text, index) => {
    db().addThread({ author: "person", kind: "say", text, taskId: twin, cardId: null, pointer: `task:${twin}`, delivery: "sent" });
    refreshTopic(twin, { eventId: `${twin}-${index}` });
  });
  const second = db().task(twin)!;
  for (const task of [first, second]) {
    expect(sampleObjects(topicForRoot(task.id)!)).toEqual(["队列甲主分析", "队列乙主分析"]);
    expect(decisionsOf(task)).toEqual(["决定：样本量更正为 n=48。"]);
    const hits = messageHits(task, "队列甲主分析的样本量是多少？");
    // Both conversations state the same figure for the same named analysis, so both may be retrieved; the
    // answer must still cite this conversation's own row.
    expect(hits.some((hit) => hit.snippet.includes("n=48"))).toBe(true);
    // Each answer cites a row of its own conversation, never the twin's.
    const cited = said(ask(task, ASK_JIA)).match(/消息 #(\d+)/u)?.[1];
    expect(cited).toBeDefined();
    expect(db().threadRow(Number(cited!))!.taskId).toBe(task.id);
  }
  // The two conversations do not share rows.
  expect(rowOf(first).some((id) => rowOf(second).includes(id))).toBe(false);
});

test("问乙不带甲：三个层面对同一条问题给出同一个对象", () => {
  const task = conversation(CHAIN);
  const yi = said(ask(task, ASK_YI));
  expect(yi).toContain("队列乙主分析样本量定为 n=88。");
  expect(yi).not.toContain("n=48");
  expect(yi).not.toContain("n=46");
  expect(messageHits(task, "队列乙主分析的样本量是多少？").map((hit) => hit.ref)).toEqual([String(rowOf(task).at(-1))]);
  // The clarification keeps them apart as well.
  const listing = said(ask(task, ASK_WHICH));
  expect(listing).toMatch(/队列乙主分析：队列乙主分析样本量定为 n=88。/u);
});

test("当前决定无法归属时，明确写出缺口而不是并到某一项上", () => {
  // A topic whose current decision replaced a row this snapshot does not hold: the chain cannot be walked,
  // so the figure belongs to no analysis. Built by hand because the product cannot produce it from rows —
  // the attribution rule turns that shape into "not counted" first.
  const topic = {
    topicId: "tp_grid0001",
    rootId: "tgrid0001",
    title: "队列甲主分析",
    scopeId: "proj:r5",
    projectId: "r5",
    aliases: [],
    objective: "队列甲主分析",
    constraints: [],
    completed: [],
    pending: [],
    nextAction: null,
    artifacts: [],
    status: "done",
    pinned: false,
    revision: 1,
    sourceWatermark: "",
    schemaVersion: 1,
    asOf: Date.now(),
    lastActiveAt: Date.now(),
    decisions: [{
      text: "决定：样本量更正为 n=50。",
      refs: [{ kind: "message", id: "40", version: "40" }],
      supersedes: "决定：样本量更正为 n=46。",
      supersededRefs: [{ kind: "message", id: "39", version: "39" }],
    }],
    findings: [
      { text: "队列甲主分析样本量定为 n=44。", refs: [{ kind: "message", id: "30", version: "30" }], origin: "person", basis: "person" },
      { text: "队列乙主分析样本量定为 n=88。", refs: [{ kind: "message", id: "31", version: "31" }], origin: "person", basis: "person" },
    ],
  } as never;
  const text = recallAnswer(topic, { lang: "zh", intent: ASK_WHICH.intent });
  expect(text).toContain("这份记录里有两项分析：");
  expect(text).not.toMatch(/队列甲主分析：[^\n]*n=50/u);
  expect(text).not.toMatch(/队列乙主分析：[^\n]*n=50/u);
  expect(text).toContain("原话：决定：样本量更正为 n=50。（消息 #40）");
  expect(text).toContain("状态：无法归属");
});

test("没有未指明更正时不留任何待澄清条目", () => {
  const task = conversation(["队列甲主分析样本量定为 n=44。", "决定：队列甲主分析样本量更正为 n=46。", "队列乙主分析样本量定为 n=88。"]);
  expect(pendingSampleChanges(topicForRoot(task.id)!)).toEqual([]);
  const jia = said(ask(task, ASK_JIA));
  expect(jia).toContain("已定：决定：队列甲主分析样本量更正为 n=46。");
  expect(jia).not.toContain("原话：");
  expect(jia).not.toContain("状态：");
});
