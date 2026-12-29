import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { hostAction } from "../src/answer/host-actions";
import { saveSource, updateSource } from "../src/library";
import { resetFlags } from "../src/flags";
import { grantForContext } from "../src/context/scope";
import { answerHostTurn } from "../src/answer/decide";
import { readLibrary } from "../src/answer/library";
import { readPersonalHistory } from "../src/answer/history";
import { channelGrant, clearAnswerState, latestSnapshot } from "../src/answer/store";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { emptyArticleRecord } from "../src/article-store";
import { pauseReading, routeReading } from "../src/reading-flow";
import type { PersonalQuery } from "../src/answer/personal-query";

/**
 * The six acceptance samples from the architecture's §11.1, exercised through the production
 * message path with synthetic records. No user data, no network, no model call.
 */

const actor = { scope: "standard" as const, device: "wecom-kf:alice" };
const opts = { parallel: "kf:a" };

function personal(include: string[][], overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "history",
    scope: "all",
    combine: "any",
    include,
    exclude: [],
    activity: "any",
    kind: "any",
    ordinal: null,
    ...overrides,
  };
}

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-answer-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setMemoryEpochSource(null);
});

function thread(title: string, body: string, parallel = "kf:a") {
  const task = createTask({ title, goal: title, route: "explore", effort: "quick", meta: { parallel } });
  const row = hostSay(body, task.id, "report");
  db().patchTask(task.id, { status: "done", result: body });
  return { task, row };
}

function person(title: string, text: string, parallel = "kf:a") {
  const task = createTask({ title, goal: title, route: "explore", effort: "quick", meta: { parallel } });
  const row = db().addThread({ author: "person", kind: "say", text, taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent" });
  const report = hostSay(`已收到：${text}`, task.id, "report");
  db().patchTask(task.id, { status: "done", result: `已收到：${text}` });
  return { task, row, report };
}

function cellSource(title: string, doi: string, body: string) {
  const record = emptyArticleRecord();
  record.evidence = [{ id: "e1", section: "paper:page:1", sourceUrl: "https://example.org/article", text: body }];
  record.understanding = {
    ...record.understanding,
    status: "complete",
    findings: [{ text: body, evidenceIds: ["e1"] }],
    evidenceIds: ["e1"],
    generatedAt: Date.now(),
  };
  return saveSource({
    url: `https://doi.org/${doi}`,
    title,
    doi,
    articlePaper: { doi, title, authors: ["Chen"], year: 2024, venue: "Cell", type: "article", pmid: null, arxiv: null, url: null, volume: null, issue: null, pages: null, firstAuthor: "Chen", correspondingAuthors: [], affiliations: [], firstAffiliation: null },
    articleEvidence: record.evidence,
    articleUnderstanding: record.understanding,
    articleMemory: { status: "verified", key: `cell-${doi}`, updatedAt: Date.now(), verifiedAt: Date.now(), queries: [], error: null },
    origin: "observed",
  }).item;
}

test("§11.1 sample 1: reading history finds conversation-only and library research, separates background and recommendations", () => {
  cellSource("精神疾病多基因风险与脑结构异常", "10.1016/j.cell.2024.01.001", "该研究分析了精神疾病多基因风险与脑结构异常。");
  person("精神疾病脑图谱研究", "这篇精神疾病脑图谱研究绘制了多个脑区的分子图谱。");
  thread("精神疾病脑回路综述", "这篇综述回顾了精神疾病相关的脑回路研究，只作背景。");
  thread(
    "上次推荐的论文",
    "推荐以下几篇：\n- Smith et al., Cell 2023：精神疾病遗传风险\n- Lee et al., Nature 2022：精神疾病脑成像",
  );

  const grant = grantForContext(null, "full");
  const answer = answerHostTurn({
    text: "我之前看过哪些关于精神病的研究",
    grant,
    question: { kind: "personal", query: personal([["精神病", "精神疾病", "psychiatry", "psychiatric"]]), subject: "精神病" },
  })!;
  expect(answer.reply).toContain("脑图谱");
  expect(answer.reply).toContain("精神疾病多基因风险与脑结构异常");
  expect(answer.reply).toContain("资料库");
  expect(answer.reply).toContain("消息 #");
  expect(answer.reply).toContain("推荐");
  expect(answer.reply).toMatch(/推荐不等于你读过|不代表你读过/);
  expect(answer.reply).not.toContain("saved sources");
  expect(answer.reply).toMatch(/我找到|直接相关/);
  // The number in the answer resolves against the same snapshot, not against a new ranking.
  const firstLine = answer.reply.split("\n").find((line) => line.startsWith("1."))!;
  const lookup = answerHostTurn({ text: "查看来源1", grant, question: { kind: "source-lookup", ordinal: 1 } })!;
  expect(lookup.reply).toContain(firstLine.includes("精神疾病多基因风险与脑结构异常") ? "精神疾病多基因风险与脑结构异常" : "精神疾病脑图谱研究");
  const recommended = answerHostTurn({
    text: "上次推荐了哪些论文",
    grant,
    question: { kind: "personal", query: personal([], { operation: "list" }), recommendationsFirst: true },
  })!;
  expect(recommended.reply).toContain("推荐不等于你读过");
  expect(recommended.reply).toContain("Smith et al.");
});

test("a verified DOI identifies one research; a different saved URL stays a separate candidate", () => {
  saveSource({ url: "https://example.org/copy-a", title: "精神病遗传研究 A", doi: "10.1234/same", origin: "manual" });
  saveSource({ url: "https://example.org/copy-b", title: "精神病遗传研究 B", doi: "10.1234/same", origin: "manual" });
  saveSource({ url: "https://example.org/lookalike", title: "精神病遗传研究相似题名", origin: "manual" });
  const read = readPersonalHistory("精神病遗传研究", grantForContext(null, "full"));
  expect(read.total).toBe(2);
  const verified = read.items.find((item) => item.identity.kind === "doi")!;
  expect(verified.identity.value).toBe("10.1234/same");
  expect(read.all.some((item) => item.identity.kind === "url")).toBe(true);
});

test("§11.1 sample 2: a zero-match filter keeps the total, and 'these 13' reopens the same snapshot", () => {
  const saved = Array.from({ length: 13 }, (_, index) =>
    saveSource({ url: `https://example.org/paper-${index + 1}`, title: `已保存文献 ${index + 1}`, origin: "manual" }).item,
  );
  const grant = grantForContext(null, "full");
  const answer = answerHostTurn({ text: "资料库里关于量子计算的有哪些", grant,
    question: { kind: "library", filter: "量子计算" } })!;
  expect(answer.reply).toContain("资料库共 13 条");
  expect(answer.reply).toContain("匹配 0 条");
  expect(answer.reply).toContain("这 13 条是哪些");

  const list = answerHostTurn({ text: "这 13 条是哪些", grant,
    question: { kind: "list-followup", count: 13 } })!;
  expect(list.reply).toContain("这 13 条是：");
  for (const item of saved) expect(list.reply).toContain(item.title!);
  for (const item of saved) expect(list.reply).not.toContain(item.id);
  expect(list.reply.split("\n").filter((line) => /^\d+\./.test(line))).toHaveLength(13);

  updateSource(saved[0]!.id, { articleMemory: { status: "disabled", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null } });
  const revoked = answerHostTurn({ text: "这 13 条是哪些", grant,
    question: { kind: "list-followup", count: 13 } })!;
  expect(revoked.reply).toContain("没有可用的上一份列表");
  expect(revoked.reply).not.toContain("已保存文献 1");
  expect(revoked.reply).not.toContain("13 条");
});

function articleSourceOf(title: string) {
  return db().tasks().find((task) => task.title === title)!;
}

function article(title: string, body: string) {
  const task = createTask({
    title,
    goal: title,
    route: "explore",
    effort: "quick",
    meta: {
      ...opts,
      actorDevice: actor.device,
      articleRequestId: crypto.randomUUID(),
      readingSearch: "0",
      contentPrimary: "general",
      readingPhase: "preview",
    },
  });
  const url = "https://mp.weixin.qq.com/s/" + task.id;
  const source = saveSource({
    url,
    title,
    taskId: task.id,
    articleEvidence: [{ id: "e1", sourceUrl: url, section: "body", text: body }],
  }).item;
  const next = db().patchTask(task.id, { meta: { ...task.meta, articleSourceId: source.id } })!;
  pauseReading(next, "choice", "公众号速览\n" + body);
  routeReading("1", actor, (id) => id === task.id);
  return db().task(task.id)!;
}

test("§11.1 sample 4: a persisted Cell choice is rechecked against today's source identity and does not execute twice", () => {
  const first = article("Cell 教育成就与遗传", "研究分析了超罕见遗传变异与教育成就的关联。");
  article("Cell 脑图谱研究", "研究绘制了多个脑区的高精度分子图谱。");
  const asked = hostAction({kind:"show", subject:"Cell"}, opts, actor);
  expect(asked.text).toContain("教育成就");
  expect(asked.text).toContain("脑图谱");
  const firstLine = asked.text.split("\n").find((line) => line.startsWith("1.")) ?? "";
  const target = firstLine.includes("教育成就") ? first : articleSourceOf("Cell 脑图谱研究");
  const other = target === first ? articleSourceOf("Cell 脑图谱研究") : first;
  const targetSource = db().task(target.id)!.meta.articleSourceId!;
  const otherSource = db().task(other.id)!.meta.articleSourceId!;
  expect(targetSource).toBeTruthy();
  expect(otherSource).toBeTruthy();

  updateSource(targetSource, {
    articleMemory: { status: "disabled", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null },
  });
  const expired = hostAction({kind:"select", snapshot:asked.snapshot!, ordinal:1}, opts, actor);
  expect(expired.task).toBeUndefined();
  expect(expired.text).toContain("失效");

  // A new snapshot is chosen once; the same reply afterwards names the earlier choice instead of
  // creating a second task.
  updateSource(targetSource, { articleMemory: { status: "not_requested", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null } });
  const again = hostAction({kind:"show", subject:"Cell"}, opts, actor);
  expect(again.text).toContain("脑图谱");
  const chosen = hostAction({kind:"select", snapshot:again.snapshot!, ordinal:1}, opts, actor).task!;
  expect(chosen).toBeDefined();
  const repeat = hostAction({kind:"select", snapshot:again.snapshot!, ordinal:1}, opts, actor);
  expect(repeat.task).toBeUndefined();
  expect(repeat.text).toContain("已按");
});

test("§11.1 sample 4: collecting one batch twice writes no second copy", () => {
  const {row} = thread("上周找到的两篇文章", "- https://doi.org/10.1234/one\n- https://doi.org/10.1234/two");
  const first = hostAction({kind:"collect", confirmedRow:row.id}, opts, actor);
  expect(first.text).toContain("2 条");
  expect(db().savedSources()).toHaveLength(2);
  const repeat = hostAction({kind:"collect", confirmedRow:row.id}, opts, actor);
  expect(repeat.text).toContain("已经处理过");
  expect(db().savedSources()).toHaveLength(2);
});

test("§11.1 sample 3: two tutorials answer directly from their evidence, promotions excluded, and expansion receives both", () => {
  const a = article("Adobe Illustrator 的基础操作", "关注公众号获取更多教程。用快捷键 Ctrl+T 打开字符面板，将水平和垂直缩放恢复到100%。");
  const b = article("Adobe Illustrator 绘图技巧", "扫码加入交流群。双击魔棒工具设置容差，可以批量选中同色对象。");
  const result = hostAction({kind:"points", subject:"Adobe illustrator"}, opts, actor);
  const answer = result;
  expect(result.task).toBeUndefined();
  expect(answer.text).toContain("Ctrl+T");
  expect(answer.text).toContain("魔棒");
  expect(answer.text).toContain("#" + a.id);
  expect(answer.text).toContain("#" + b.id);
  expect(answer.text).not.toContain("关注公众号");
  expect(answer.text).not.toContain("扫码");
  const expanded = hostAction({kind:"expand", snapshot:answer.snapshot!}, opts, actor).task!;
  expect(expanded.meta.continuityBrief).toContain("Ctrl+T");
  expect(expanded.meta.continuityBrief).toContain("魔棒");
  expect(expanded.meta.memorySources).toContain("#" + a.id);
  expect(expanded.meta.memorySources).toContain("#" + b.id);
});

test("§11.1 sample 5: a disabled index or one timed-out source is a stated gap, never 'no history'", () => {
  person("癫痫脑网络研究", "这篇癫痫脑网络研究分析了异常连接。");
  const grant = grantForContext(null, "full");
  const answer = answerHostTurn({
    text: "我之前看过哪些关于癫痫的研究",
    grant,
    question: { kind: "personal", query: personal([["癫痫"]]), subject: "癫痫" },
    sourceStatus: [
      { source: "graph", status: "unavailable", detail: "knowledge graph is off" },
      { source: "semantic", status: "partial", detail: "one source timed out" },
    ],
  })!;
  expect(answer.reply).toContain("癫痫脑网络研究");
  expect(answer.reply).toContain("未完成");
  expect(answer.reply).not.toMatch(/没有历史|record has nothing/);
});

test("a channel with no front desk can answer the unfiltered inventory directly", () => {
  saveSource({ url: "https://example.org/direct-list", title: "直接列表项", origin: "manual" });
  const answer = answerHostTurn({ text: "资料库里有哪些", grant: grantForContext(null, "full"), handlesInventory: true,
    question: { kind: "library", inventory: true } })!;
  expect(answer.kind).toBe("library");
  expect(answer.reply).toContain("资料库共 1 条");
  expect(answer.reply).toContain("直接列表项");
});

test("two channels with identical permissions retain independent snapshots", () => {
  const base = grantForContext(null, "full");
  const first = channelGrant(base, "desktop", "full");
  const second = channelGrant(base, "phone", "full");
  const a = readLibrary("", first, { memoryEpoch: "1" });
  const b = readLibrary("", second, { memoryEpoch: "1" });
  expect(latestSnapshot(first, "library-list", { memoryEpoch: "1" })?.id).toBe(a.snapshot.id);
  expect(latestSnapshot(second, "library-list", { memoryEpoch: "1" })?.id).toBe(b.snapshot.id);
  expect(a.snapshot.id).not.toBe(b.snapshot.id);
});

test("a memory revision invalidates an answer snapshot before a follow-up can reuse it", () => {
  saveSource({ url: "https://example.org/epoch", title: "修订前资料", origin: "manual" });
  const grant = grantForContext(null, "full");
  setMemoryEpochSource(() => "epoch-1");
  const read = readLibrary("", grant, { memoryEpoch: "epoch-1" });
  expect(read.snapshot.memoryEpoch).toBe("epoch-1");
  expect(latestSnapshot(grant, "library-list", { memoryEpoch: "epoch-1" })?.id).toBe(read.snapshot.id);
  setMemoryEpochSource(() => "epoch-2");
  expect(latestSnapshot(grant, "library-list", { memoryEpoch: "epoch-2" })).toBeNull();
  setMemoryEpochSource(null);
});

test("§11.1 sample 2: an old snapshot cannot leak a title after its authorization is revoked", () => {
  saveSource({ url: "https://example.org/private-source", title: "撤权前标题", origin: "manual" });
  const full = grantForContext(null, "full");
  const notify = grantForContext(null, "notify");
  const read = readLibrary("", full, { language: "zh" });
  expect(read.total).toBe(1);
  expect(latestSnapshot(notify, "library-list")).toBeNull();
  clearAnswerState();
});

test("§11.1 sample 6: a forwarded WeChat article is user activity and bot reading, not a paper full-text reading", () => {
  const item = article("公众号：睡眠与记忆", "本文介绍睡眠分期与记忆巩固的关系。");
  const source = db().savedSource(item.meta.articleSourceId!)!;
  const answer = answerHostTurn({
    text: "我之前看过哪些关于睡眠的研究",
    grant: grantForContext(null, "full"),
    question: { kind: "personal", query: personal([["睡眠"]]), subject: "睡眠" },
  })!;
  expect(answer.reply).toContain("睡眠与记忆");
  expect(answer.reply).toContain("资料库");
  expect(answer.reply).toContain("VicBot 获取过内容");
  expect(answer.reply).not.toContain("论文全文");
  expect(answer.reply).not.toContain("你确认读过");
  expect(source.articleUnderstanding ?? null).toBeNull();
});
