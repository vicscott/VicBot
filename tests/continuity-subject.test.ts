import { beforeEach, expect, test } from "bun:test";
import { hasOwnSubject, recallCandidates } from "../src/continuity/recall";
import { needed } from "../src/knowledge/retrieve";
import { bindingKey, decideContinuity } from "../src/continuity/host";
import { continuityRecords, resetContinuityRecords } from "../src/continuity/metrics";
import { boundTopic } from "../src/continuity/binding";
import { ownerId, personalScope, recentTopics, refreshTopic, type RecentTopic } from "../src/recent-topic";
import { loadHarnesses } from "../src/harness/registry";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

const me = { device: "test", scope: "full" as const };
const yesterday = Date.now() - 26 * 3_600_000;

const loaded = loadHarnesses();

beforeEach(async () => {
  await loaded;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetContinuityRecords();
});

/** A topic shaped like the ones the store builds, with only the fields the scorer reads. */
function topic(input: Partial<RecentTopic> & { topicId: string; title: string }): RecentTopic {
  return {
    rootId: input.topicId.replace(/^tp_/, ""),
    projectId: "",
    scopeId: personalScope("me"),
    owner: "me",
    aliases: [],
    objective: "",
    constraints: [],
    findings: [],
    decisions: [],
    completed: [],
    pending: [],
    artifacts: [],
    status: "done",
    lastActiveAt: yesterday,
    asOf: yesterday,
    pinned: false,
    revision: 1,
    sourceWatermark: "0",
    ...input,
  } as RecentTopic;
}

/** A finished conversation with a report, so a snapshot exists for it. */
function seedDone(root: string, title: string, conclusion: string): void {
  const store = db();
  const task = {
    id: root,
    title,
    goal: title,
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
    rootId: root,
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
    result: conclusion,
    createdAt: yesterday,
    updatedAt: yesterday,
  } as unknown as Task;
  store.putTask(task);
  const person = store.addThread({ author: "person", kind: "say", text: title, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
  const report = store.addThread({ author: "host", kind: "report", text: `**结论：** ${conclusion}`, taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });
  store.db.query("UPDATE thread SET ts = ? WHERE id IN (?, ?)").run(yesterday, person.id, report.id);
  refreshTopic(root, { eventId: `seed:${root}` });
}

test("an empty semantic subject never selects an unrelated topic", () => {
  expect(hasOwnSubject("")).toBe(false);
  expect(hasOwnSubject("release rhythm")).toBe(true);
});

test("the asking frame is not a subject: a shared 昨天/结论 is not a match", () => {
  // The topic carries the frame words in its own body, which is exactly what used to make every
  // question look like it was about every earlier question.
  const weather = topic({
    topicId: "tp_tweather",
    title: "明天的天气安排",
    pending: ["昨天问了组里，结论是过两天再看，怎么样还不知道"],
  });
  const set = recallCandidates("", { topics: [weather], now: Date.now() });
  expect(set.candidates).toHaveLength(0);
  expect(set.reason).toMatch(/no recent topic/);
});

test("a name has to be a word: 的发 inside 的·发票 is not a mention of 发布", () => {
  const invoices = topic({ topicId: "tp_tinvoices", title: "把这个月的发票按日期排一下", aliases: ["发票"], objective: "按日期排好这个月的发票" });
  const set = recallCandidates("发布节奏", { topics: [invoices], now: Date.now() });
  expect(set.candidates).toHaveLength(0);
  // The same topic is still findable by its own name.
  expect(recallCandidates("发票", { topics: [invoices], now: Date.now() }).candidates).toHaveLength(1);
});

test("two topics with one name are one subject, so no question offers it twice", () => {
  const first = topic({ topicId: "tp_taaaaaaaa1", title: "好，按这个继续做", lastActiveAt: Date.now() - 60_000 });
  const second = topic({ topicId: "tp_taaaaaaaa2", title: "好，按这个继续做", lastActiveAt: Date.now() - 120_000 });
  const set = recallCandidates("好，按这个继续做", { topics: [first, second], now: Date.now() });
  expect(set.candidates).toHaveLength(1);
  expect(set.ambiguous).toBe(false);
});

test("one term out of two is a half-match, not corroboration", () => {
  expect(needed(["private", "note"])).toBe(2);
  expect(needed(["a", "b", "c"])).toBe(2);
  expect(needed(["dataset"])).toBe(1);
});

test("a turn dispatched by the continuity path does not become a subject of its own", () => {
  // The task exists to answer a follow-up; its title is the question, and remembering it as a topic
  // invented a subject that later matched the phrase instead of anything that was discussed.
  seedDone("tfollow001", "数据集更换复盘", "上一版用 2019 年的划分，这一版换成 2021 年的。");
  const scopes = [personalScope(ownerId())];
  expect(recentTopics({ scopes, now: Date.now() })).toHaveLength(1);
  // A turn that exists only to answer a follow-up adds nothing beside the subject it belongs to.
  db().patchTask("tfollow001", { meta: { continuityPath: "L1" } });
  refreshTopic("tfollow001", { eventId: "turn-2" });
  expect(recentTopics({ scopes, now: Date.now() })).toHaveLength(1);
});

test("a follow-up with no subject of its own continues the bound topic instead of asking or searching", () => {
  seedDone("tdataset01", "数据集更换复盘", "上一版用 2019 年的划分，这一版换成 2021 年的。");
  const first = decideContinuity({
    text: "昨天那个数据集更换复盘的事怎么样了？",
    intent: { kind: "recall", language: "zh", question: true, anaphoric: false, action: false },
    contextTaskId: null,
    language: "zh",
  }, "full");
  expect(first.path).toBe("L0");
  if (first.path === "L0") expect(first.text).toContain("2021");
  const bound = boundTopic(bindingKey(null), Date.now());
  expect(bound?.topicId).toBe("tp_tdataset01");
  // The same phrase already exists as a message in the record: without the subject guard the
  // retrieval would answer it with a quotation of itself.
  db().addThread({ author: "person", kind: "say", text: "为什么会这样？", taskId: "tdataset01", cardId: null, pointer: "task:tdataset01", delivery: "sent" });
  const follow = decideContinuity({
    text: "为什么会这样？",
    intent: { kind: "followup", language: "zh", question: true, anaphoric: true, action: false },
    contextTaskId: null,
    language: "zh",
  }, "full");
  expect(follow.path).toBe("L1");
});

test("a request for work is not answered from the record, however close the quotation is", () => {
  seedDone("tdataset02", "数据集更换复盘", "上一版用 2019 年的划分，这一版换成 2021 年的。");
  const recalled = decideContinuity({
    text: "昨天那个数据集更换复盘的事怎么样了？",
    intent: { kind: "recall", language: "zh", question: true, anaphoric: false, action: false },
    contextTaskId: null,
    language: "zh",
  }, "full");
  expect(recalled.path).toBe("L0");
  db().addThread({ author: "person", kind: "say", text: "照这个方案重跑一遍", taskId: "tdataset02", cardId: null, pointer: "task:tdataset02", delivery: "sent" });
  const work = decideContinuity({
    text: "照这个方案重跑一遍",
    intent: { kind: "execute", language: "zh", question: false, anaphoric: false, action: true },
    contextTaskId: null,
    language: "zh",
  }, "full");
  expect(work.path).toBe("continue");
});

test("a replayed recollection is recorded as a recollection", () => {
  seedDone("tdataset03", "数据集更换复盘", "上一版用 2019 年的划分，这一版换成 2021 年的。");
  const intent = { kind: "recall" as const, language: "zh" as const, question: true, anaphoric: false, action: false };
  const first = decideContinuity({ text: "昨天那个数据集更换复盘的事怎么样了？", intent, contextTaskId: null, language: "zh" }, "full");
  expect(first.path).toBe("L0");
  if (first.path === "L0") first.span.setPath("L0");
  first.span.markAnswer();
  first.span.finish("ok");
  expect(continuityRecords().at(-1)!.path).toBe("L0");
  const second = decideContinuity({ text: "昨天那个数据集更换复盘的事怎么样了？", intent, contextTaskId: null, language: "zh" }, "full");
  expect(second.path).toBe("L0");
  if (second.path === "L0") second.span.setPath("L0");
  second.span.markAnswer();
  second.span.finish("ok");
  expect(continuityRecords().at(-1)!.path).toBe("L0");
});
