import { beforeEach, expect, test } from "bun:test";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { createTask } from "../src/engine/create";
import { hostSay } from "../src/engine/host";
import { saveSource, updateSource } from "../src/library";
import { resetFlags } from "../src/flags";
import { grantForContext } from "../src/context/scope";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { latestSnapshotAny } from "../src/answer/store";
import { readLibrary } from "../src/answer/library";
import { matchesClauses } from "../src/answer/topic";
import { answerHostTurn } from "../src/answer/decide";
import { readPersonalHistory, sourceVisible } from "../src/answer/history";
import { matchPersonalItems } from "../src/answer/personal-match";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { SavedSource, Task } from "../src/types";

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setMemoryEpochSource(null);
});

const PANGENOME = [
  "泛基因组", "泛基因组学", "pangenome", "pangenomes", "pangenomic", "pangenomics",
  "pan-genome", "pan-genomes", "pan-genomic", "pan-genomics", "pan genome", "pan genomes",
];

function personal(include: string[][], overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "search",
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

function topicQuestion(overrides: Partial<PersonalQuery> = {}) {
  return { kind: "personal" as const, query: personal([PANGENOME], overrides), subject: "泛基因组" };
}

function source(
  title: string,
  options: {
    taskId?: string | null;
    note?: string;
    evidence?: string;
    section?: string;
    abstract?: string;
  } = {},
): SavedSource {
  const url = `https://example.org/${crypto.randomUUID()}`;
  const saved = saveSource({
    url,
    title,
    note: options.note ?? "",
    taskId: options.taskId ?? null,
    origin: "manual",
    ...(options.evidence
      ? { articleEvidence: [{ id: "e1", sourceUrl: url, section: options.section ?? "body", text: options.evidence }] }
      : {}),
  }).item;
  if (options.abstract) {
    const t = task(title);
    const doi = "10.1234/" + saved.id;
    const paper = updateSource(saved.id,{doi});
    const preview = hostSay(title, t.id,"say",saved.id);
    const abstract = hostSay(`论文原文摘要 · PubMed\n${title}\n\n${options.abstract}\n\n${url}`,t.id);
    db().patchTask(t.id,{meta:{ ...t.meta, articleSourceId:saved.id, previewRequestId:"request", previewRowId:String(preview.id),
      readingAbstractRequest:"request",readingAbstractUrl:url,readingDoi:doi,readingAbstractRow:String(abstract.id) }});
    return paper;
  }
  return saved;
}

function task(title: string) {
  return createTask({ title, goal: title, route: "explore", effort: "quick", meta: { parallel: "kf:a" } });
}

test("a structured topic search is expressed as concept clauses; an unclassified message is not a record answer", () => {
  for (const title of [
    "泛基因组组装与比较",
    "泛基因组组装图谱",
    "Pangenome graphs for assembly",
    "Midas builds a pangenome graph",
  ]) {
    expect(matchesClauses(title, [PANGENOME])).toBe(true);
  }
  for (const title of [
    "精神疾病多基因风险与脑结构异常",
    "人类基因组组装方法",
    "Genome assembly methods",
  ]) {
    expect(matchesClauses(title, [PANGENOME])).toBe(false);
  }
  // The host does not guess a topic question from its wording.
  expect(answerHostTurn({ text: "有哪些关于泛基因组的文章", grant: grantForContext(null, "full") })).toBeNull();
});

test("the caller's pan-genome concept is complete and genome alone cannot stand in for it", () => {
  source("精神疾病多基因风险与脑结构异常", { note: "该研究分析多基因风险与脑结构异常。" });
  const read = readPersonalHistory("有哪些关于泛基因组的文章", grantForContext(null, "full"), {}, personal([PANGENOME]));
  expect(read.items.some((item) => item.title.includes("多基因"))).toBe(false);
  expect(read.matched).toBe(0);
});

test("the personal Library and reading history answer a structured topic question first", () => {
  source("泛基因组组装与比较", { note: "一篇关于泛基因组的综述。" });
  const answered = task("泛基因组研究");
  hostSay("这篇泛基因组研究比较了多个组装图谱。", answered.id, "report");

  const answer = answerHostTurn({ text: "有哪些关于泛基因组的文章", grant: grantForContext(null, "full"), question: topicQuestion() })!;
  expect(answer.kind).toBe("reading-history");
  expect(answer.reply).toContain("泛基因组组装与比较");
  expect(answer.reply).toContain("资料库");
  expect(answer.snapshotId).toBeTruthy();
});

test("the structured answer path answers a topic question from the record without creating a task", () => {
  source("泛基因组组装与比较", { note: "一篇关于泛基因组的综述。" });
  const result = answerHostTurn({
    text: "有哪些关于泛基因组的文章",
    grant: grantForContext(null, "full"),
    question: topicQuestion(),
  });
  expect(result?.kind).toBe("reading-history");
  expect(result?.reply).toContain("泛基因组组装与比较");
  expect(result?.snapshotId).toBeTruthy();
});

test("the structured answer offers the external step when the record has no match", () => {
  const result = answerHostTurn({
    text: "有哪些关于泛基因组的文章",
    grant: grantForContext(null, "full"),
    question: topicQuestion(),
  })!;
  expect(result.reply).toContain("没有找到");
  expect(result.reply).toContain("外部搜索");
});

test("a structured personal question that names the Library is not turned into an unfiltered inventory", () => {
  source("泛基因组组装与比较");
  const answer = answerHostTurn({
    text: "资料库里有哪些关于泛基因组的文章",
    grant: grantForContext(null, "full"),
    handlesInventory: true,
    question: topicQuestion(),
  })!;
  expect(answer.kind).toBe("reading-history");
  expect(answer.reply).toContain("泛基因组组装与比较");
  expect(answer.reply).not.toContain("资料库共 1 条");
});

test("the abstract seam receives the channel's own allowTask", () => {
  source("Pangenome assembly resource", { abstract: "A pangenome graph for assembly." });
  let calls = 0;
  const allowTask = (_task: Task | null) => { calls++; return true; };
  readPersonalHistory("有哪些关于泛基因组的文章", grantForContext(null, "full"), { allowTask }, personal([PANGENOME]));
  expect(calls).toBeGreaterThan(0);
});

test("an abstract-only match recalls the paper, and a bound quick view keeps its evidence activity", () => {
  source("Midas: a toolkit for metagenome assembly", {
    abstract: "Midas constructs a pangenome graph from metagenome assemblies and reports shared genes.",
  });
  const quick = task("Midas 速览");
  const quickSource = source("Midas 速览", {
    taskId: quick.id,
    evidence: "速览介绍了 Midas 的泛基因组组装流程。",
  });
  const row = hostSay("Midas 速览：一个宏基因组组装工具。", quick.id, "report", quickSource.id);

  const read = readPersonalHistory("有哪些关于泛基因组的文章", grantForContext(null, "full"), {}, personal([PANGENOME]));
  const abstractItem = read.items.find((item) => item.title.includes("Midas: a toolkit"));
  expect(abstractItem).toBeDefined();
  expect(abstractItem!.relevance).not.toBe("direct");
  const bound = read.items.find((item) => item.title === "Midas 速览");
  expect(bound).toBeDefined();
  expect(bound!.activities.some((activity) => activity.row === row.id)).toBe(true);
});

test("a method-only mention is background, while a title mention is direct and listed first", () => {
  source("泛基因组组装图谱", { evidence: "该研究构建了泛基因组图谱。" });
  source("精神疾病的遗传结构", {
    evidence: "分析流程使用泛基因组图谱作为比对参考。",
    section: "paper:methods",
  });

  const read = readPersonalHistory("有哪些关于泛基因组的文章", grantForContext(null, "full"), {}, personal([PANGENOME]));
  const topic = read.items.find((item) => item.title === "泛基因组组装图谱");
  const method = read.items.find((item) => item.title === "精神疾病的遗传结构");
  expect(topic?.relevance).toBe("direct");
  expect(method?.relevance).toBe("background");
  expect(method?.relevanceBasis.join(" ")).toContain("method");
  expect(read.items[0]?.title).toBe("泛基因组组装图谱");
});

test("the Library matcher uses the same caller-supplied pan-genome concept", async () => {
  source("Pangenome graphs for assembly");
  source("精神疾病多基因风险与脑结构异常");
  const library = readLibrary("", grantForContext(null, "full"));
  const matched = await matchPersonalItems(library.all, personal([PANGENOME]));
  expect(matched.map((item) => item.title)).toEqual(["Pangenome graphs for assembly"]);
});

test("a structured topic question with no personal match says so and offers the external step", () => {
  source("人类基因组组装方法", { note: "仅涉及基因组组装。" });
  const answer = answerHostTurn({
    text: "有哪些关于泛基因组的文章",
    grant: grantForContext(null, "full"),
    question: topicQuestion(),
  })!;
  expect(answer.kind).toBe("reading-history");
  expect(answer.reply).toContain("没有找到");
  expect(answer.reply).toContain("外部搜索");
  expect(answer.reply).toContain("联网搜索");
  expect(answer.reply).not.toContain("人类基因组组装方法");
});

test("a message with no structured question is not taken over, while a structured recommendation question is answered as one", () => {
  const grant = grantForContext(null, "full");
  expect(answerHostTurn({ text: "搜索泛基因组的最新文章", grant })).toBeNull();
  expect(answerHostTurn({ text: "联网搜索泛基因组文章", grant })).toBeNull();
  expect(answerHostTurn({ text: "什么是泛基因组？", grant })).toBeNull();
  expect(answerHostTurn({ text: "泛基因组有哪些方法？", grant })).toBeNull();
  const recommended = answerHostTurn({
    text: "上次推荐了哪些论文",
    grant,
    question: { kind: "personal", query: personal([], { operation: "list" }), recommendationsFirst: true },
  })!;
  expect(recommended.kind).toBe("reading-history");
  expect(recommended.reply).toContain("推荐清单");
  expect(recommended.reply).not.toContain("外部搜索");
});

test("a source with no task of its own checks its restricted preview binding", () => {
  const restricted = createTask({
    title: "受限预览",
    goal: "受限预览",
    route: "explore",
    effort: "quick",
    meta: { parallel: "kf:a", project: "restricted-project" },
  });
  const previewed = source("Science: pangenome assembly resource", {
    abstract: "The resource is a pangenome graph for assembly.",
  });
  hostSay("Science 速览", restricted.id, "report", previewed.id);

  const noScope = { ...grantForContext(null, "full"), scopes: [] as string[] };
  expect(sourceVisible(previewed, noScope)).toBe(false);
  expect(readPersonalHistory("有哪些关于泛基因组的文章", noScope, {}, personal([PANGENOME])).items).toHaveLength(0);
  expect(sourceVisible(previewed, grantForContext(restricted.id, "full"))).toBe(true);
});

test("a disabled source stays outside the structured topic answer and the old snapshot cannot leak it", () => {
  const saved = source("泛基因组组装方法", { abstract: "A pangenome graph is built from many assemblies." });
  const grant = grantForContext(null, "full");
  const first = answerHostTurn({ text: "有哪些关于泛基因组的文章", grant, question: topicQuestion() })!;
  expect(first.reply).toContain("泛基因组组装方法");
  expect(latestSnapshotAny(grant)?.id).toBe(first.snapshotId);
  updateSource(saved.id, {
    articleMemory: { status: "disabled", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null },
  });
  expect(latestSnapshotAny(grant)).toBeNull();
  const again = answerHostTurn({ text: "有哪些关于泛基因组的文章", grant, question: topicQuestion() })!;
  expect(again.reply).not.toContain("泛基因组组装方法");
  expect(again.reply).toContain("没有找到");
});
