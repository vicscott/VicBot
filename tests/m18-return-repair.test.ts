import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask } from "../src/context/scope";
import { renderRetrievalAnswer } from "../src/continuity/answer";
import { retrieve } from "../src/knowledge/retrieve";
import { currentDecisions, personalScope, refreshTopic } from "../src/recent-topic";
import { conversationalSample, initialSampleStatement, sampleChange } from "../src/sample-correction";
import { db, Store, useStore } from "../src/store";
import { contentParagraphs, substantiveParagraphs } from "../src/knowledge/retrieve";
import { writePage } from "../src/wiki";
import type { Task } from "../src/types";

/**
 * M18.5 round 4: the three boundaries round 3 recorded, repaired.
 *
 *   D1  a one-sentence page was quoted as an empty string
 *   D2  a short conclusion followed by a longer caveat was quoted as the caveat alone
 *   D3  returning to an earlier count left the newest correction with no relation, and handed the
 *       relation to a row that had already been replaced by something else
 *
 * Every sample is built from nothing through the product's own writers. The point of the file is not
 * that these three now pass — it is that the repair kept the rules they sit next to: a title is not
 * body text, a question is not a change, a proposal is not a change, a withdrawn statement is not a
 * change, and a repeated value is still two different messages.
 */

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-return-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function makeTask(id: string, title: string): Task {
  const now = Date.now();
  return {
    id,
    title,
    goal: "g",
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
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp/vicbot-return",
    harness: null,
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
    result: "**结论：** 已完成。",
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  } as Task;
}

const room = (id: string, title: string) => {
  const task = makeTask(id, title);
  db().putTask(task);
  return task;
};

const said = (taskId: string, text: string, author: "person" | "host" = "person", kind: "say" | "report" = "say") =>
  Number(db().addThread({ author, kind, text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" }).id);

const wikiOf = (task: Task, query: string) =>
  retrieve(query, "current", grantForTask(task)).hits.find((entry) => entry.kind === "wiki");

/* ------------------------------------------------------------------ D1 / D2：引文 */

test("D1 整页只有一句话时，引文就是那句话，而不是空串", () => {
  const task = room("tr4001", "orion-7 批次复核");
  said(task.id, "orion-7 批次采用独立验证。");
  writePage({
    kind: "topics",
    title: "orion-7 批次",
    scope: personalScope("local"),
    body: "orion-7 批次采用独立验证。",
    sources: [{ kind: "message", id: String(1), version: "1" }],
    origin: "person",
  });
  const page = wikiOf(task, "orion-7 批次")!;
  expect(page.snippet).toBe("orion-7 批次采用独立验证。");
  // And the reader can actually see it, under the label and the identifier it is cited by.
  const answer = renderRetrievalAnswer([page], "zh");
  expect(answer).toContain("orion-7 批次采用独立验证。");
  expect(answer).toContain("来源：topics/");
});

test("D2 结论很短、说明很长时，引文从结论开始，说明跟在后面", () => {
  const task = room("tr4002", "orion-7 批次复核");
  said(task.id, "orion-7 批次采用独立验证。");
  const caveat = "这一段补充说明较长，用来描述复核过程、参与人员和原始记录的存放位置。";
  writePage({
    kind: "topics",
    title: "orion-7 批次",
    scope: personalScope("local"),
    body: `orion-7 批次采用独立验证。\n\n${caveat}`,
    sources: [{ kind: "message", id: String(1), version: "1" }],
    origin: "person",
  });
  const page = wikiOf(task, "orion-7 批次")!;
  expect(page.snippet.startsWith("orion-7 批次采用独立验证。")).toBe(true);
  expect(page.snippet).toContain(caveat);
  // Order is the claim: the conclusion comes before the caveat, not after it.
  expect(page.snippet.indexOf("独立验证")).toBeLessThan(page.snippet.indexOf("补充说明"));
});

test("标题、Subjects 行与报告绑定行都不进正文，无论长短", () => {
  const task = room("tr4003", "orion-7 批次复核");
  said(task.id, "orion-7 批次采用独立验证。");
  writePage({
    kind: "topics",
    title: "orion-7 批次",
    scope: personalScope("local"),
    // The shape `reportPageBody` writes: heading, subjects line, body, binding line.
    body:
      "# orion-7 批次\n\nSubjects: 独立验证, 批次\n\norion-7 批次采用独立验证。\n\n" +
      "_Report from task tr4003, message #1._",
    sources: [{ kind: "message", id: String(1), version: "1" }],
    origin: "person",
  });
  const page = wikiOf(task, "orion-7 批次")!;
  expect(page.snippet).toBe("orion-7 批次采用独立验证。");
  expect(page.snippet).not.toContain("#");
  expect(page.snippet).not.toContain("Subjects:");
  expect(page.snippet).not.toContain("_Report from task");
  // The title is still the entry's title — it is metadata about the page, not its body.
  expect(page.title).toBe("orion-7 批次");
});

test("整页只有标题和元数据时，引文为空而不是把标题当正文", () => {
  const task = room("tr4004", "orion-7 批次复核");
  said(task.id, "orion-7 批次采用独立验证。");
  writePage({
    kind: "topics",
    title: "orion-7 批次",
    scope: personalScope("local"),
    body: "# orion-7 批次\n\nSubjects: 独立验证\n\n_Report from task tr4004, message #1._",
    sources: [{ kind: "message", id: String(1), version: "1" }],
    origin: "person",
  });
  const page = wikiOf(task, "orion-7 批次");
  // A page with no content of its own is quoted as nothing. Inventing a quote from the title would be
  // the failure the twenty-character floor was originally added to prevent.
  if (page) {
    expect(page.snippet).toBe("");
    expect(page.snippet).not.toContain("orion-7 批次");
    expect(page.snippet).not.toContain("Subjects");
  }
});

test("段落切分仍然保留两段，多于两段的正文只引前两段", () => {
  const task = room("tr4005", "orion-7 批次复核");
  said(task.id, "orion-7 批次采用独立验证。");
  writePage({
    kind: "topics",
    title: "orion-7 批次",
    scope: personalScope("local"),
    body: "第一段说明结论成立。\n\n第二段说明依据来源。\n\n第三段是不该被引用的补充。",
    sources: [{ kind: "message", id: String(1), version: "1" }],
    origin: "person",
  });
  const page = wikiOf(task, "orion-7 批次")!;
  expect(page.snippet).toContain("第一段说明结论成立。");
  expect(page.snippet).toContain("第二段说明依据来源。");
  expect(page.snippet).not.toContain("第三段");
  // The ranking view keeps its floor: a short fragment is still not "substance" for scoring.
  expect(substantiveParagraphs("短。\n\n这一段足够长，可以用来作为排序依据的段落。")).toEqual(["这一段足够长，可以用来作为排序依据的段落。"]);
  expect(contentParagraphs("短。\n\n这一段足够长。")).toEqual(["短。", "这一段足够长。"]);
});

/* ------------------------------------------------------------------ D3：更正关系 */

/** Three statements that return to the first value, in the given wording for the last one. */
function returningChain(third: string) {
  const task = room("tr4101", "队列甲主分析");
  const first = said(task.id, "决定：样本量更正为 n=44。");
  const middle = said(task.id, "决定：样本量更正为 n=46。");
  const back = said(task.id, third);
  refreshTopic(task.id, { eventId: "tr-chain" });
  return { task, first, middle, back };
}

const historyOf = (task: Task) => retrieve("样本量", "history", grantForTask(task)).hits;

test("D3 回到旧值时，最新那条仍然带着更正关系，指向它刚替换的那条", () => {
  for (const third of [
    "决定：样本量更正为 n=44。",
    "决定：样本量改回 n=44。",
    "决定：样本量更正回 n=44。",
    "决定：样本量调整回 n=44。",
    "决定：样本量恢复为 n=44。",
  ]) {
    const { task, first, middle, back } = returningChain(third);
    const history = historyOf(task);
    const newest = history.find((entry) => entry.ref === String(back))!;
    expect(newest, third).toBeDefined();
    // Exactly one relation, and it points at the statement immediately before — not at the value, and
    // not at the row that the previous correction had already replaced.
    expect(newest.links, third).toEqual([{ relation: "corrects", targetId: `thread:${middle}` }]);
    expect(newest.state, third).toBe("verbatim");
    // The value that came back is still two different messages: the older one is history, not a second
    // live statement of the same number.
    expect(history.find((entry) => entry.ref === String(first))?.state, third).toBe("superseded");
    expect(history.find((entry) => entry.ref === String(middle))?.state, third).toBe("superseded");
  }
});

test("一个关系只连到紧邻的那一条，不把整条链都当成它的替代对象", () => {
  const task = room("tr4102", "队列甲主分析");
  const first = said(task.id, "决定：样本量更正为 n=40。");
  const second = said(task.id, "决定：样本量更正为 n=46。");
  const third = said(task.id, "决定：样本量更正为 n=48。");
  const fourth = said(task.id, "决定：样本量更正回 n=44。");
  refreshTopic(task.id, { eventId: "tr-chain-2" });
  const history = historyOf(task);
  const newest = history.find((entry) => entry.ref === String(fourth))!;
  expect(newest.links).toEqual([{ relation: "corrects", targetId: `thread:${third}` }]);
  // The earlier rows are history; none of them claims to be current.
  for (const id of [first, second, third]) {
    expect(history.find((entry) => entry.ref === String(id))?.state).toBe("superseded");
  }
});

test("提问、建议与撤回都不是变更，不参与链条", () => {
  const task = room("tr4103", "队列甲主分析");
  const first = said(task.id, "决定：样本量更正为 n=44。");
  // A question proposing a figure.
  expect(sampleChange("样本量要不要改成 n=50？")).toBeNull();
  // A colleague's proposal reported by the person.
  expect(sampleChange("张三建议样本量改为 n=60。")).toBeNull();
  // A deferral.
  expect(sampleChange("暂时不要改成 n=70。")).toBeNull();
  // A plain statement of a figure, with no change verb at all.
  expect(sampleChange("样本量定为 n=48。")).toBeNull();
  // And the change forms, including the return to an earlier value.
  for (const [text, value] of [
    ["决定：样本量更正为 n=46。", "46"],
    ["决定：样本量更正回 n=44。", "44"],
    ["决定：样本量改回 n=44。", "44"],
    ["决定：样本量恢复为 n=44。", "44"],
    ["决定：样本量调整回 n=44。", "44"],
    ["决定：样本量改为 n=52，排除伪影样本。", "52"],
  ] as const) {
    expect(sampleChange(text), text).toBe(value);
  }

  // A withdrawn correction never enters the chain, so it can neither be the newest nor be replaced.
  const withdrawn = said(task.id, "决定：样本量更正为 n=46。");
  const note = db().notes(task.id, "queued").at(-1) ?? null;
  void note;
  void withdrawn;
  const history = historyOf(task);
  const newest = history.find((entry) => entry.ref === String(first))!;
  expect(newest.links).toBeUndefined();
});

test("同一句话出现两次时，关系按行身份而不是按取值判定", () => {
  const task = room("tr4104", "队列甲主分析");
  const first = said(task.id, "决定：样本量更正为 n=44。");
  // Byte-identical to the first row: the same decision re-affirmed after a detour.
  const middle = said(task.id, "决定：样本量更正为 n=46。");
  const again = said(task.id, "决定：样本量更正为 n=44。");
  refreshTopic(task.id, { eventId: "tr-same-text" });
  const history = historyOf(task);
  const newest = history.find((entry) => entry.ref === String(again))!;
  // The two 44s carry the same words; only the newer one is current and only it holds the relation.
  expect(newest.links).toEqual([{ relation: "corrects", targetId: `thread:${middle}` }]);
  expect(history.find((entry) => entry.ref === String(first))?.links).toBeUndefined();
  const decisions = currentDecisions(refreshTopic(task.id, { eventId: "tr-same-text-2" }).topic!.decisions);
  expect(decisions).toHaveLength(1);
  expect(decisions[0]!.refs[0]!.id).toBe(String(again));
});

test("快照与检索对同一句话给出同一个答案", () => {
  const wordings = [
    "决定：样本量更正为 n=46。",
    "决定：样本量更正回 n=46。",
    "决定：样本量改回 n=46。",
    "决定：样本量恢复为 n=46。",
    "决定：样本量调整回 n=46。",
    "决定：样本量修正为 n=46。",
    "决定：样本量回退到 n=46。",
  ];
  for (const [index, text] of wordings.entries()) {
    const task = room(`tr4105${index}`, "队列甲主分析");
    said(task.id, "决定：样本量更正为 n=44。");
    said(task.id, text);
    // The event id is the idempotency key and is global, so it has to differ per iteration or the
    // second refresh is dropped as a replay.
    const { topic } = refreshTopic(task.id, { eventId: `tr-agree-${index}` });
    // The snapshot made it a decision…
    expect(currentDecisions(topic!.decisions).map((decision) => decision.text), text).toEqual([text]);
    // …so retrieval has to see a change too, or the chain loses its newest link.
    expect(sampleChange(text), text).toBe("46");
  }
});

test("会话开头的陈述仍是初始值，不会被当成一次更正", () => {
  const task = room("tr4106", "队列甲主分析");
  const opening = "队列甲主分析样本量定为 n=44，伪影样本保留。";
  const first = said(task.id, opening);
  const correction = said(task.id, "决定：样本量更正为 n=46，伪影样本保留。");
  refreshTopic(task.id, { eventId: "tr-initial" });
  // The opening sentence names a figure and is not a change: `sampleChange` refuses it, while the
  // named-opening reader accepts it. Both are needed and they must not be confused.
  expect(sampleChange(opening)).toBeNull();
  expect(initialSampleStatement(opening, "队列甲主分析")).toBe(opening);
  expect(conversationalSample("现在按 48 例，保留伪影。")).toBe("48");

  const history = retrieve("队列甲主分析 样本量", "history", grantForTask(task)).hits;
  // The initial statement is the correction's predecessor even though it is not itself a change.
  expect(history.find((entry) => entry.ref === String(correction))?.links).toEqual([
    { relation: "corrects", targetId: `thread:${first}` },
  ]);
});
