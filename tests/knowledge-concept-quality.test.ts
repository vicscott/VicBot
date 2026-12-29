import { beforeAll, beforeEach, expect, test } from "bun:test";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { saveSource } from "../src/library";
import { backfillKnowledge } from "../src/knowledge/backfill";
import {
  answerProposal,
  ensureNode,
  extractKeywords,
  kgList,
  kgRebuild,
  kgReset,
  kgUpdate,
  proposalForRow,
  proposeKeywordsFor,
  recordDefaultKeywords,
} from "../src/kg";
import type { Task } from "../src/types";

beforeAll(() => {
  useStore(new Store(":memory:"));
});

beforeEach(() => {
  seedTemplates();
  kgReset();
  db().db.exec("DELETE FROM thread; DELETE FROM tasks; DELETE FROM library;");
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t_quality001",
    title: "图结构泛基因组与物种形成",
    goal: "说明图结构泛基因组如何揭示物种形成",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "done",
    statusReason: null,
    rootId: "t_quality001",
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["chat"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    result: "",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  } as unknown as Task;
}

test("work-state, field labels, questions and cut-off words are not concepts; the article's own entities survive", () => {
  const text = [
    "本轮重新检索。资料缺口：论文标题未说明。以下是开头。",
    "个体体色发育如何改变物种形成的命运？",
    "基于 32 套单倍型基因组组装构建图结构泛基因组（graph pangenome），发现 PiggyBac 及结构变异。",
    "Pigg…",
    "status: done，错误：预算不足，点击按钮重试。",
  ].join("\n");
  const labels = extractKeywords(text, 10, { topic: "个体体色发育如何改变物种形成的命运？" }).map((candidate) => candidate.label);
  for (const kept of ["图结构泛基因组", "PiggyBac", "物种形成"]) expect(labels).toContain(kept);
  for (const noise of ["缺口", "开头", "本轮重新检索", "论文标题", "体色发育如何", "Pigg", "status", "预算", "点击"]) {
    expect(labels).not.toContain(noise);
  }
  // "Pigg" is the display cut of PiggyBac. Two occurrences of the fragment are still a fragment.
  const fragmented = extractKeywords("Pigg 是片段。Pigg 又是片段。PiggyBac 是转座元件，PiggyBac 驱动物种形成。", 10).map((candidate) => candidate.label);
  expect(fragmented).toContain("PiggyBac");
  expect(fragmented).not.toContain("Pigg");
});

test("a high-quality offer carries classification, aliases and a locatable quote", () => {
  const store = db();
  const t = task({
    id: "t_quality002",
    title: "图结构泛基因组（graph pangenome）与物种形成",
    result: "图结构泛基因组（graph pangenome）基于 32 套单倍型组装，PiggyBac 转座元件影响物种形成。",
  });
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "看图结构泛基因组与物种形成", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const row = store.addThread({ author: "host", kind: "report", text: t.result!, taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const offer = proposeKeywordsFor(t.id, row.id)!;
  expect(offer).not.toBeNull();
  const pangenome = offer.items.find((item) => item.label === "图结构泛基因组")!;
  expect(pangenome).toBeDefined();
  expect(pangenome.aliases).toContain("graph pangenome");
  expect(pangenome.evidence).toMatchObject({ source: "task", ref: t.id });
  expect(pangenome.evidence!.snippet).toContain("图结构泛基因组");
  expect(pangenome.evidence!.offset).toBeGreaterThanOrEqual(0);
  const piggy = offer.items.find((item) => item.label === "PiggyBac")!;
  expect(piggy.kind).toBe("gene");

  answerProposal(offer.id, { selected: [pangenome.label, piggy.label], explicit: [pangenome.label, piggy.label] });
  const node = kgList({ q: "图结构泛基因组" }).nodes.find((entry) => entry.label === "图结构泛基因组")!;
  expect(node.aliases).toContain("graph pangenome");
  const source = db().db.query("SELECT snippet FROM kg_mention WHERE node_id = ? AND source = 'task' AND ref = ?").get(node.id, t.id) as { snippet: string };
  expect(source.snippet).toContain("图结构泛基因组");
});

test("a pure review, small talk or a round with nothing new does not pop a card", () => {
  const store = db();
  const review = task({ id: "t_quality003", title: "回顾一下上一轮", result: "Perturb-seq 还是上一轮说的那个扰动效应。" });
  store.putTask(review);
  store.addThread({ author: "person", kind: "say", text: "回顾一下我们上次讨论的内容", taskId: review.id, cardId: null, pointer: null, delivery: "sent" });
  const reviewRow = store.addThread({ author: "host", kind: "report", text: review.result!, taskId: review.id, cardId: null, pointer: null, delivery: "sent" });
  expect(proposeKeywordsFor(review.id, reviewRow.id)).toBeNull();
  expect(recordDefaultKeywords(review.id, reviewRow.id)?.status).toBe("empty");

  const chat = task({ id: "t_quality004", title: "你好", result: "你好！有什么可以帮你？" });
  store.putTask(chat);
  store.addThread({ author: "person", kind: "say", text: "你好", taskId: chat.id, cardId: null, pointer: null, delivery: "sent" });
  const chatRow = store.addThread({ author: "host", kind: "report", text: chat.result!, taskId: chat.id, cardId: null, pointer: null, delivery: "sent" });
  expect(proposeKeywordsFor(chat.id, chatRow.id)).toBeNull();

  // A repeated, already-confirmed concept is recognition, not new material.
  const known = ensureNode("Perturb-seq", { confirmed: true })!;
  expect(known.id).toBeTruthy();
  const repeat = task({ id: "t_quality005", title: "Perturb-seq", result: "Perturb-seq 还是那个方法。Perturb-seq 没有变化。" });
  store.putTask(repeat);
  store.addThread({ author: "person", kind: "say", text: "Perturb-seq 怎么样", taskId: repeat.id, cardId: null, pointer: null, delivery: "sent" });
  const repeatRow = store.addThread({ author: "host", kind: "report", text: repeat.result!, taskId: repeat.id, cardId: null, pointer: null, delivery: "sent" });
  expect(proposeKeywordsFor(repeat.id, repeatRow.id)).toBeNull();
});

test("a reading round is offered from captured original evidence, never from the brief's field labels", () => {
  const store = db();
  const title = "Science｜个体体色发育如何改变物种形成的命运？";
  const source = saveSource({ url: "https://example.org/polymorphism", title, doi: "10.1234/colors" }).item;
  const t = createTask({ title, goal: title, route: "explore", effort: "standard" });
  const preview = hostSay("公众号速览 · 科学\n\n基于 32 套单倍型基因组组装构建图结构泛 \u200b基因组，发现 PiggyBac 及结构变异。", t.id, "say", source.id);
  const url = "https://example.org/abstract";
  const abstract = hostSay(`论文原文摘要 · PubMed\nColor polymorphism in Midas cichlids\n\nThe pangenome links PiggyBac to speciation genes.\n\n${url}`, t.id);
  const brief = "- **论文标题**　Color polymorphism\n- **资料缺口**　未说明体色发育机制。\n- **记忆**　已记忆\n本轮重新检索后仍缺论文标题。";
  const report = hostSay(brief, t.id, "report", source.id);
  expect(report.id).toBeGreaterThan(preview.id);
  db().patchTask(t.id, {
    status: "done",
    meta: {
      ...t.meta,
      articleSourceId: source.id,
      articleReading: "1",
      actorDevice: "local",
      readingDoi: source.doi!,
      readingPhase: "stop",
      previewRequestId: "a",
      articleRequestId: "b",
      previewRowId: String(preview.id),
      readingAbstractRequest: "a",
      readingAbstractRow: String(abstract.id),
      readingAbstractUrl: url,
    },
  });
  expect(backfillKnowledge().articles).toBeGreaterThan(0);
  // The report is the bound reading entry, but its brief text is not the concept source.
  const offer = proposalForRow(report.id)!;
  expect(offer).not.toBeNull();
  const labels = offer.items.map((item) => item.label);
  for (const kept of ["图结构泛基因组", "PiggyBac", "物种形成"]) expect(labels).toContain(kept);
  for (const noise of ["论文标题", "缺口", "资料缺口", "记忆", "本轮重新检索", "体色发育如何"]) expect(labels).not.toContain(noise);
  const piggy = offer.items.find((item) => item.label === "PiggyBac")!;
  expect(piggy.evidence!.snippet).toContain("PiggyBac");
  expect(piggy.evidence!.snippet).not.toContain("资料缺口");
});

test("a rebuild and the fallback defaults never write a low-quality candidate into the graph", () => {
  const store = db();
  const t = task({ id: "t_quality006", title: "图结构泛基因组", goal: "看图结构泛基因组", result: "" });
  store.putTask(t);
  store.addThread({ author: "person", kind: "say", text: "看图结构泛基因组如何影响物种形成", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const row = store.addThread({
    author: "host",
    kind: "report",
    text: "本轮重新检索。论文标题未说明。资料缺口：开头部分没有信息。基于图结构泛基因组，PiggyBac 影响物种形成。",
    taskId: t.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
  });
  db().patchTask(t.id, { result: db().threadRow(row.id)!.text });
  const defaults = recordDefaultKeywords(t.id, row.id)!;
  expect(defaults.labels).toContain("图结构泛基因组");
  expect(defaults.labels).toContain("PiggyBac");
  for (const noise of ["论文标题", "缺口", "资料缺口", "开头", "本轮重新检索"]) {
    expect(defaults.labels).not.toContain(noise);
    expect((db().db.query("SELECT COUNT(*) AS n FROM kg_default_keyword WHERE label = ?").get(noise) as { n: number }).n).toBe(0);
  }
  kgRebuild();
  const labels = (db().db.query("SELECT label FROM kg_node").all() as { label: string }[]).map((entry) => entry.label);
  expect(labels).toContain("图结构泛基因组");
  for (const noise of ["论文标题", "缺口", "资料缺口", "开头", "本轮重新检索"]) expect(labels).not.toContain(noise);
});

test("automatic classification and aliases fill an unconfirmed node but never rewrite a person's decision", () => {
  const chosen = ensureNode("图结构泛基因组", { confirmed: true })!;
  kgUpdate(chosen.id, { kind: "method" });
  const after = ensureNode("图结构泛基因组", { kind: "gene", aliases: ["graph pangenome"] })!;
  expect(after.kind).toBe("method");
  expect(after.aliases).not.toContain("graph pangenome");
  expect(after.confirmed).toBe(true);

  const automatic = ensureNode("PiggyBac", { kind: "gene", aliases: ["jumping gene"] })!;
  expect(automatic.kind).toBe("gene");
  expect(automatic.aliases).toContain("jumping gene");
  expect(automatic.confirmed).toBe(false);

  // A gloss the text itself attached resolves to the same node, not to a second concept.
  const aliased = ensureNode("物种形成", { aliases: ["speciation"] })!;
  const byAlias = ensureNode("speciation")!;
  expect(byAlias.id).toBe(aliased.id);
  expect(byAlias.label).toBe("物种形成");
});
