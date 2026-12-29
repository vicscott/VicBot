import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { resetFlags, setFlag } from "../src/flags";
import { saveSource, updateSource } from "../src/library";
import { emptyArticleRecord } from "../src/article-store";
import { createTask } from "../src/engine/create";
import { report } from "../src/engine/host";
import { grantForContext } from "../src/context/scope";
import { knowledgeGraphAvailable, memoryEpoch } from "../src/knowledge/graph";
import { retrieve } from "../src/knowledge/retrieve";
import { renderRetrievalAnswer, retrievalGapSentence } from "../src/continuity/answer";
import { answerHostTurn } from "../src/answer/decide";
import { channelGrant, readSnapshot } from "../src/answer/store";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { assessObjectSufficiency, assessFieldSufficiency, assessSufficiency } from "../src/answer/sufficiency";
import { planAnswer } from "../src/answer/plan";
import { verifyAnswerDelivery } from "../src/answer/verify";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { AnswerField, AnswerItem, AnswerQueryPlan } from "../src/answer/types";
import type { Task } from "../src/types";

/**
 * Stage 3: field-level sufficiency, planning, decomposition, sourced synthesis and one delivery
 * check. Synthetic records only; no network and no model call.
 */

const actor = { scope: "standard" as const, device: "wecom-kf:alice" };
const local = { scope: "standard" as const, device: "desktop:test" };

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-stage3-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setMemoryEpochSource(null);
});

function paper(
  title: string,
  doi: string,
  options: { method?: string; finding?: string; sample?: string; abstract?: string; year?: number; venue?: string } = {},
) {
  const record = emptyArticleRecord();
  const evidence = [
    ...(options.method ? [{ id: "e1", section: "methods", sourceUrl: "https://example.org/a", text: options.method }] : []),
    ...(options.finding ? [{ id: "e2", section: "results", sourceUrl: "https://example.org/a", text: options.finding }] : []),
    ...(options.sample ? [{ id: "e3", section: "methods", sourceUrl: "https://example.org/a", text: options.sample }] : []),
  ];
  record.evidence = evidence;
  record.understanding = {
    ...record.understanding,
    status: evidence.length ? "complete" : "pending",
    methods: options.method ? [{ text: options.method, evidenceIds: ["e1"] }] : [],
    findings: options.finding ? [{ text: options.finding, evidenceIds: ["e2"] }] : [],
    data: options.sample ? [{ name: "cohort", source: null, sample: options.sample, variables: [], availability: null, evidenceIds: ["e3"] }] : [],
    evidenceIds: evidence.map((entry) => entry.id),
    generatedAt: evidence.length ? Date.now() : null,
  };
  return saveSource({
    url: `https://doi.org/${doi}`,
    title,
    doi,
    ...(options.abstract ? { note: options.abstract } : {}),
    articlePaper: {
      doi, title, authors: ["A"], year: options.year ?? 2024, venue: options.venue ?? "Cell", type: "article",
      pmid: null, arxiv: null, url: null, volume: null, issue: null, pages: null, firstAuthor: "A",
      correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    },
    articleEvidence: record.evidence,
    articleUnderstanding: record.understanding,
    articleMemory: { status: "verified", key: `k-${doi}`, updatedAt: Date.now(), verifiedAt: Date.now(), queries: [], error: null },
    origin: "observed",
  }).item;
}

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

function historyQuestion(include: string[][], subject: string, overrides: Partial<PersonalQuery> = {}) {
  return { kind: "personal" as const, query: personal(include, overrides), subject };
}

function researchPlan(fields: AnswerField[], language: "zh" | "en" = "zh"): AnswerQueryPlan {
  return planAnswer({
    intent: "research",
    original: language === "zh" ? "这些论文的方法有何不同" : "How do the methods of these papers differ?",
    subject: language === "zh" ? "这些论文" : "these papers",
    terms: [],
    fields,
    objectScope: "recent-list",
    compare: true,
    requiresSynthesis: true,
    language,
    now: Date.now(),
  });
}

function firstList(actorValue = actor, parallel = "kf:a") {
  void parallel;
  const answer = answerHostTurn({
    text: "我之前看过哪些关于睡眠的研究",
    grant: channelGrant(grantForContext(null, actorValue.scope), actorValue.device, actorValue.scope),
    memoryEpoch: String(memoryEpoch()),
    question: historyQuestion([["睡眠"]], "睡眠"),
  });
  expect(answer).toBeDefined();
  return answer!;
}

function latestSnapshot() {
  const row = db().db.query("SELECT id FROM answer_snapshot ORDER BY rowid DESC LIMIT 1").get() as { id: string };
  return readSnapshot(row.id)!;
}

function channelFor(actorValue = actor) {
  return channelGrant(grantForContext(null, actorValue.scope), actorValue.device, actorValue.scope);
}

test("a general plan names the intent, fields, object scope and decomposition before reading", () => {
  const plan = planAnswer({
    intent: "research",
    original: "比较这些论文的方法和样本量有何不同",
    subject: "这些论文",
    terms: [],
    fields: ["methods", "sample"],
    objectScope: "recent-list",
    compare: true,
    language: "zh",
  });
  expect(plan.intent).toBe("research");
  expect(plan.objectScope).toBe("recent-list");
  expect(plan.fields).toEqual(["methods", "sample"]);
  expect(plan.requiresSynthesis).toBe(true);
  expect(plan.decomposition.length).toBeGreaterThan(1);
  expect(plan.decomposition.some((part) => part.fields.includes("methods"))).toBe(true);
  const history = planAnswer({
    intent: "reading-history",
    original: "我之前看过哪些关于泛基因组的文章",
    subject: "泛基因组",
    terms: ["泛基因组"],
    objectScope: "history",
    language: "zh",
  });
  expect(history.intent).toBe("reading-history");
  expect(history.objectScope).toBe("history");
});

test("field-level sufficiency is per object: a verified DOI answers identity, not methods", () => {
  const metadata: AnswerItem = {
    key: "doi:10.1234/a", title: "只保存了题录的论文", aliases: [], venue: "Cell", year: 2024,
    identity: { kind: "doi", value: "10.1234/a", verified: true }, relevance: "direct", relevanceBasis: [],
    activities: [{ kind: "saved", actor: "user", at: 1, evidenceId: "source:a", sourceId: "a", coverage: "metadata" }],
    state: "current", recommendationOnly: false,
  };
  expect(assessObjectSufficiency(metadata, ["identity"]).verdict).toBe("sufficient");
  const methods = assessObjectSufficiency(metadata, ["methods"]);
  expect(methods.verdict).toBe("insufficient");
  expect(methods.missing).toContain("methods");
  const aggregate = assessFieldSufficiency([metadata], ["identity", "methods"], [], "zh");
  expect(aggregate.verdict).toBe("partial");
  expect(aggregate.missing).toEqual([{ key: metadata.key, title: metadata.title, field: "methods" }]);
  // The old row-count verdict is unchanged for a list that only asks for activity.
  expect(assessSufficiency({
    items: [metadata], recommendations: [], sourceStatus: [{ source: "library", status: "complete" }],
  }).verdict).toBe("sufficient");
  // Passing the asked fields makes the same entry point judge the field, not the row count.
  const asked = assessSufficiency({
    items: [metadata], recommendations: [], sourceStatus: [{ source: "library", status: "complete" }],
    fields: ["identity", "methods"], language: "zh",
  });
  expect(asked.verdict).toBe("partial");
  expect(asked.fieldDetail?.[0]?.missing).toContain("methods");
});

test("a comparison with one metadata-only paper answers the quoted part and names the missing method", () => {
  paper("睡眠与记忆巩固", "10.1234/a", { method: "使用睡眠剥夺范式与 fMRI。", finding: "记忆提取下降。" });
  paper("睡眠分期与脑电", "10.1234/b");
  firstList();
  const answer = answerHostTurn({
    text: "这些论文的方法有何不同",
    grant: channelFor(),
    memoryEpoch: String(memoryEpoch()),
    plan: researchPlan(["methods"]),
  })!;
  expect(answer.kind).toBe("research");
  expect(answer.research?.direct).toBe(true);
  expect(answer.synthesis).toBeUndefined();
  expect(answer.research?.missing.some((gap) => gap.title === "睡眠分期与脑电" && gap.field === "methods")).toBe(true);
  expect(answer.reply).toContain("使用睡眠剥夺范式与 fMRI");
  expect(answer.reply).toContain("睡眠分期与脑电");
  expect(answer.reply).toContain("记录未提供");
  expect(answer.reply).not.toContain("使用高密度脑电");
});

function experiment(title: string, body: string) {
  const task = createTask({ title, goal: title, route: "explore", effort: "quick", meta: { parallel: "kf:a" } });
  db().addThread({ author: "person", kind: "say", text: body, taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent" });
  db().patchTask(task.id, { status: "done", result: "记录" });
  return task;
}

test("the production message path hands Pi a bounded brief when only a reading states a field", () => {
  // A person's experiment report states its method; another report has no method section. The
  // message field is `reported`, so the comparison is not a source-quoted direct answer.
  experiment("睡眠实验甲研究", "睡眠实验甲研究\n研究内容\n方法：使用睡眠剥夺范式。\n样本量：n=12。");
  experiment("睡眠实验乙研究", "睡眠实验乙研究\n研究内容\n样本量：n=8。");
  firstList();
  const result = answerHostTurn({
    text: "这些实验的方法有何不同",
    grant: channelFor(),
    memoryEpoch: String(memoryEpoch()),
    plan: researchPlan(["methods"]),
  })!;
  expect(result.kind).toBe("research");
  expect(result.synthesis).toBeDefined();
  expect(result.synthesis!.brief).toContain("缺失");
  expect(result.synthesis!.brief).toContain("每个对象在方法上记录了什么");
  expect(result.synthesis!.sources).toContain("消息 #");
});

test("two papers with quoted methods answer directly, in the question's language, with both citations", () => {
  const a = paper("睡眠与记忆巩固", "10.1234/a", { method: "使用睡眠剥夺范式与 fMRI。", finding: "记忆提取下降。" });
  const b = paper("睡眠分期与脑电", "10.1234/b", { method: "使用高密度脑电与自动分期。", finding: "慢波睡眠比例与记忆相关。" });
  firstList();
  const result = answerHostTurn({
    text: "这些论文的方法有何不同",
    grant: channelFor(),
    memoryEpoch: String(memoryEpoch()),
    plan: researchPlan(["methods"]),
  })!;
  expect(result.reply).toContain("睡眠与记忆巩固");
  expect(result.reply).toContain("睡眠分期与脑电");
  expect(result.reply).toContain("使用睡眠剥夺范式与 fMRI");
  expect(result.reply).toContain("资料库《睡眠与记忆巩固》");
  expect(result.reply).toContain("资料库《睡眠分期与脑电》");
  expect(result.reply).not.toContain(a.id);
  expect(result.reply).not.toContain(b.id);
  expect(result.reply).toContain("不同");
});

test('three papers keep each method, cohort and finding attached to its own source', () => {
  const studies = [
    ['睡眠与记忆巩固', '睡眠剥夺范式', 'n=46', '记忆提取下降'],
    ['睡眠分期与脑电', '高密度脑电', 'n=32', '慢波比例增加'],
    ['睡眠干预研究', '双盲随机试验', 'n=88', '入睡时间缩短'],
  ] as const;
  studies.forEach(([title, method, sample, finding], i) => paper(title, `10.1234/study${i}`, {method, sample, finding}));
  firstList();
  const answer = answerHostTurn({text: '比较这三篇论文的方法、样本和发现', grant: channelFor(),
    memoryEpoch: String(memoryEpoch()), plan: researchPlan(['methods', 'sample', 'findings'])})!;
  for (const [title, method, sample, finding] of studies) {
    expect(answer.reply).toContain(`资料库《${title}》`);
    for (const value of [method, sample, finding]) expect(answer.reply).toContain(value);
  }
});

test("a sample-size comparison is direct when both source passages state the figure", () => {
  paper("睡眠与记忆巩固", "10.1234/a", { sample: "样本量 n=46。" });
  paper("睡眠分期与脑电", "10.1234/b", { sample: "样本量 n=32。" });
  firstList();
  const answer = answerHostTurn({
    text: "这些论文的样本量分别是多少",
    grant: channelFor(),
    memoryEpoch: String(memoryEpoch()),
    plan: researchPlan(["sample"]),
  })!;
  expect(answer.research?.direct).toBe(true);
  expect(answer.reply).toContain("n=46");
  expect(answer.reply).toContain("n=32");
});

test("an English question gets an English comparison with English locators", () => {
  paper("Sleep and memory consolidation", "10.1234/en-a", { method: "Sleep deprivation and fMRI were used." });
  paper("Sleep staging with EEG", "10.1234/en-b", { method: "High-density EEG was scored automatically." });
  expect(answerHostTurn({
    text: "What papers have I read about sleep",
    grant: channelFor(),
    memoryEpoch: String(memoryEpoch()),
    language: "en",
    question: historyQuestion([["sleep"]], "sleep", { operation: "history" }),
  })).toBeDefined();
  const result = answerHostTurn({
    text: "How do the methods of these papers differ?",
    grant: channelFor(),
    memoryEpoch: String(memoryEpoch()),
    plan: researchPlan(["methods"], "en"),
  })!;
  expect(result.reply).toContain("Methods");
  expect(result.reply).toContain("library");
  expect(result.reply).not.toContain("资料库");
});

test("a conflicted identity is named, and the brief keeps both titles with numbered sources", () => {
  paper("同一项睡眠研究", "10.1234/a", { method: "方法 A。", year: 2023 });
  paper("同一项睡眠研究", "10.1234/b", { method: "方法 B。", year: 2024 });
  const listed = answerHostTurn({ text: "我之前看过哪些关于睡眠的研究", grant: channelFor(), memoryEpoch: String(memoryEpoch()), question: historyQuestion([["睡眠"]], "睡眠") })!;
  expect(listed.snapshotId).toBeTruthy();
  const answer = answerHostTurn({
    text: "这些论文的方法有何不同",
    grant: channelFor(),
    memoryEpoch: String(memoryEpoch()),
    plan: researchPlan(["methods"]),
  })!;
  expect(answer.research?.conflicts.length).toBeGreaterThan(0);
  expect(answer.synthesis?.brief).toContain("冲突");
  expect(answer.synthesis?.sources).toContain("[1]");
  expect(answer.synthesis?.sources).toContain("[2]");
});

test("a direct answer and a Pi synthesis pass the same delivery check: expiry, permission, citation and language", () => {
  paper("睡眠与记忆巩固", "10.1234/a", { method: "使用睡眠剥夺范式与 fMRI。" });
  firstList();
  const snapshot = latestSnapshot();
  const grant = channelFor();
  const item = snapshot.items[0]!;
  const source = item.activities.find((activity) => activity.sourceId)!.sourceId!;

  const valid = verifyAnswerDelivery({
    text: `方法记录为“使用睡眠剥夺范式与 fMRI” [1]（资料库 ${source}）。`,
    language: "zh", grant, snapshot, memoryEpoch: String(memoryEpoch()), requireCitations: true,
  });
  expect(valid.ok).toBe(true);
  const uncited = verifyAnswerDelivery({ text: "方法记录为睡眠剥夺。", language: "zh", grant, snapshot, memoryEpoch: String(memoryEpoch()), requireCitations: true });
  expect(uncited.ok).toBe(false);
  expect(uncited.issues.map((issue) => issue.code)).toContain("uncited");
  const language = verifyAnswerDelivery({ text: "This paper used sleep deprivation and fMRI in the study. [1]", language: "zh", grant, snapshot, memoryEpoch: String(memoryEpoch()) });
  expect(language.issues.map((issue) => issue.code)).toContain("language-mismatch");
  const expired = verifyAnswerDelivery({ text: "x [1]", language: "zh", grant, snapshot, now: snapshot.expiresAt + 1 });
  expect(expired.issues.map((issue) => issue.code)).toContain("expired");
  const otherDevice = verifyAnswerDelivery({ text: "x [1]", language: "zh", grant: channelFor(local), snapshot, memoryEpoch: String(memoryEpoch()) });
  expect(otherDevice.ok).toBe(false);
});

test("a Pi synthesis without citations is refused at delivery; a cited one is delivered with its sources", () => {
  paper("睡眠与记忆巩固", "10.1234/a", { method: "使用睡眠剥夺范式与 fMRI。" });
  paper("睡眠分期与脑电", "10.1234/b", { method: "使用高密度脑电与自动分期。" });
  firstList(local, "client");
  const snapshot = latestSnapshot();
  const source = snapshot.items[0]!.activities.find((activity) => activity.sourceId)!.sourceId!;
  const task = createTask({
    title: "比较方法", goal: "这些论文的方法有何不同", route: "explore", effort: "quick",
    meta: {
      parallel: "client", actorDevice: local.device, actorScope: local.scope,
      readingSnapshot: snapshot.id, readingParallel: "client",
      memorySources: `[1] ${source}`, continuityBrief: "brief",
    },
  });
  db().patchTask(task.id, { status: "done", result: "两篇论文的方法不同。" });
  report(db().task(task.id)!);
  const refused = db().threadFor([task.id], 10).at(-1)!;
  expect(refused.text).toContain("未通过交付核验");

  const cited = createTask({
    title: "比较方法", goal: "这些论文的方法有何不同", route: "explore", effort: "quick",
    meta: {
      parallel: "client", actorDevice: local.device, actorScope: local.scope,
      readingSnapshot: snapshot.id, readingParallel: "client",
      memorySources: `[1] ${source}`, continuityBrief: "brief",
    },
  });
  db().patchTask(cited.id, { status: "done", result: `两篇论文的方法不同 [1]（资料库 ${source}）。` });
  report(db().task(cited.id)!);
  const delivered = db().threadFor([cited.id], 10).at(-1)!;
  expect(delivered.kind).toBe("report");
  expect(delivered.text).toContain("两篇论文的方法不同");
  expect(delivered.text).toContain("资料库");
});

test("a graph that cannot be read is reported, never treated as a zero-hit record", () => {
  const grant = grantForContext(null, "full");
  // Ensure the graph schema exists first, then simulate a broken graph store without touching the
  // graph module: the retrieval must report the source, not return an empty list that looks complete.
  expect(knowledgeGraphAvailable()).toBe(true);
  db().db.exec("DROP TABLE IF EXISTS kag_edge; DROP TABLE IF EXISTS kag_node; DROP TABLE IF EXISTS kag_meta;");
  const result = retrieve("睡眠 方法", "current", grant, { limit: 5, ms: 500 });
  const graph = result.sourceReports.find((report) => report.source === "graph");
  expect(graph?.status).toBe("unavailable");
  expect(result.incomplete).toBe(true);
  expect(result.hits.length).toBe(0);
  expect(renderRetrievalAnswer(result.hits, "zh", result.sourceReports)).toBe("");
  expect(retrievalGapSentence(result.sourceReports, "zh")).toContain("知识图谱");
});

test("a graph-unavailable direct answer still delivers quoted text and states the graph gap", () => {
  paper("睡眠与记忆巩固", "10.1234/a", { method: "使用睡眠剥夺范式与 fMRI。" });
  expect(knowledgeGraphAvailable()).toBe(true);
  db().db.exec("DROP TABLE IF EXISTS kag_edge; DROP TABLE IF EXISTS kag_node; DROP TABLE IF EXISTS kag_meta;");
  const answer = answerHostTurn({
    text: "我之前看过哪些关于睡眠的研究",
    grant: grantForContext(null, "full"),
    memoryEpoch: "0",
    question: historyQuestion([["睡眠"]], "睡眠"),
  })!;
  expect(answer.reply).toContain("睡眠与记忆巩固");
  expect(answer.reply).toContain("知识图谱");
  expect(answer.verification?.ok).toBe(true);
});

test("with the graph deliberately off, the same empty read is a complete not-attempted source", () => {
  setFlag("knowledge.graph", false);
  const result = retrieve("睡眠 方法", "current", grantForContext(null, "full"), { limit: 5, ms: 500 });
  const graph = result.sourceReports.find((report) => report.source === "graph");
  expect(graph?.status).toBe("not-attempted");
  expect(result.incomplete).toBe(false);
});
