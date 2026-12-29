import { beforeEach, expect, test } from "bun:test";
import { contentPlanFor } from "../src/content-plan";
import { articleEvidenceCheck, articleEvidenceContext, parseArticleUnderstanding, persistArticleUnderstanding, recordFromSource, startArticleUnderstanding } from "../src/article-understanding";
import { createTask } from "../src/engine/create";
import { readingConnections } from "../src/reading-connections";
import { contentCoverage } from "../src/content-coverage";
import { saveSource, updateArticleSource } from "../src/library";
import { db, Store, useStore } from "../src/store";
import type { ArticleEvidence, SavedSource } from "../src/types";

const evidence: ArticleEvidence[] = [
  { id: "e1", section: "研究问题", text: "研究探讨证据选择是否能够改善检索回答的准确性。", sourceUrl: "https://mp.weixin.qq.com/s/test" },
  { id: "e2", section: "方法", text: "研究使用公开问答数据集，比较两种检索方法并报告准确率。", sourceUrl: "https://mp.weixin.qq.com/s/test" },
  { id: "e3", section: "结果", text: "新方法将准确率从百分之六十提高到百分之七十五。", sourceUrl: "https://mp.weixin.qq.com/s/test" },
  { id: "e4", section: "结论", text: "证据选择能够改善检索质量，但结论仍需外部验证。", sourceUrl: "https://mp.weixin.qq.com/s/test" },
  { id: "e5", section: "局限", text: "研究仅使用英文数据，尚未覆盖中文和专业领域。", sourceUrl: "https://mp.weixin.qq.com/s/test" },
];

function answer(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    researchQuestion: "证据选择是否改善检索准确性？",
    researchQuestionEvidenceIds: ["e1"],
    conclusions: [{ text: "证据选择改善检索质量。", evidenceIds: ["e4"] }],
    methods: [{ text: "在公开问答数据集上比较两种检索方法。", evidenceIds: ["e2"] }],
    data: [{ name: "公开问答数据集", source: "公开数据集", sample: null, variables: ["准确率"], availability: null, evidenceIds: ["e2"] }],
    findings: [{ text: "准确率由百分之六十提高到百分之七十五。", evidenceIds: ["e3"] }],
    limitations: [{ text: "尚未覆盖中文数据。", evidenceIds: ["e5"] }],
    keywords: ["retrieval", "evidence"],
    gaps: [],
    evidenceIds: ["e1", "e2", "e3", "e4", "e5"],
    ...overrides,
  });
}

beforeEach(() => {
  useStore(new Store(":memory:"));
});

test("a structured reading with valid evidence is complete and persisted", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/test", articleEvidence: evidence, articleMetadata: { title: "测试文章", accountName: "测试公众号", articleType: "post", source: "page" } }).item;
  const result = persistArticleUnderstanding(item.id, `<article-understanding>${answer()}</article-understanding><verdict>{"decision":"pass"}</verdict>`);
  expect(result.understanding.status).toBe("complete");
  expect(result.understanding.conclusions[0]?.evidenceIds).toEqual(["e4"]);
  const saved = db().savedSource(item.id)!;
  expect(saved.articleUnderstanding?.status).toBe("complete");
  expect(saved.articleUnderstanding?.researchQuestion).toContain("证据选择");
  expect(saved.articleUnderstanding?.briefText).toBe(result.understanding.briefText);
  expect(saved.articleUnderstanding?.briefText).toContain("\n- **研究问题**");
  expect(saved.understandingTaskId).toBeNull();
});

test("shared author roles never become publisher metadata and mixed findings remain labeled", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/test", articleEvidence: evidence,
    articlePaper: { doi: "10.1234/attribution", title: "Source paper" } }).item;
  const result = persistArticleUnderstanding(item.id, answer({ firstAffiliation: "Unverified Unit", authorEvidenceIds: ["e1"] }), "zh");
  expect(result.understanding.status).toBe("partial");
  expect(result.understanding.briefText).toContain("公众号转述或混合引用");
  expect(result.understanding.briefText).not.toContain("Unverified Unit");
  expect(db().savedSource(item.id)!.articlePaper?.firstAffiliation).toBeNull();
});

test("a forged paper section cannot upgrade WeChat coverage", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/forged", articleEvidence: [
    { ...evidence[0]!, id: "paper-p1", section: "paper:Results" },
  ] }).item;
  expect(contentCoverage(item, "zh").level).toBe("source");
});

test("local related records stay out of notify-only, project-only and other workspace reads", () => {
  const source = saveSource({ url: "https://example.org/article", articleEvidence: evidence }).item;
  const u = parseArticleUnderstanding(answer({ data: [{ name: "UK Biobank", variables: ["BMI"], evidenceIds: ["e2"] }] }), evidence);
  const target = { ...source, articleUnderstanding: u };
  const task = createTask({ goal: "阅读文章", route: "explore", effort: "standard", meta: { actorScope: "standard" } });
  const other = saveSource({ url: "https://example.org/other", title: "UK Biobank", articleEvidence: evidence, articleUnderstanding: u }).item;
  expect(readingConnections(task, target)).toContain(other.id);
  expect(readingConnections({ ...task, meta: { actorScope: "notify" } }, target)).toBe("");
  expect(readingConnections({ ...task, meta: { actorScope: "standard", project: "private" } }, target)).not.toContain(other.id);
  useStore(new Store(":memory:"));
  expect(readingConnections(task, target)).not.toContain(other.id);
});

test("unknown evidence ids and unsupported claims are rejected", () => {
  expect(() => parseArticleUnderstanding(answer({ conclusions: [{ text: "无出处结论", evidenceIds: ["e99"] }] }), evidence)).toThrow("unknown evidence id");
  expect(() => parseArticleUnderstanding(answer({ methods: [{ text: "没有引用", evidenceIds: [] }] }), evidence)).toThrow("no evidence id");
  expect(() => parseArticleUnderstanding(answer({ researchQuestionEvidenceIds: [] }), evidence)).toThrow("researchQuestion has no evidence id");
  expect(() => parseArticleUnderstanding(answer({ researchQuestion: null, researchQuestionEvidenceIds: [], conclusions: [], methods: [], data: [], findings: [], limitations: [], gaps: [] }), evidence)).toThrow("no supported reading");
});

test("a completed reading must inspect every saved evidence excerpt", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/coverage", articleEvidence: evidence }).item;
  // The declared list may lag behind the fields; the persisted ids are the merged set.
  const result = persistArticleUnderstanding(item.id, answer({ evidenceIds: ["e1"] }));
  expect(result.understanding.evidenceIds).toEqual(["e1", "e4", "e2", "e3", "e5"]);
  expect(db().savedSource(item.id)!.articleUnderstanding?.evidenceIds).toEqual(result.understanding.evidenceIds);

  // An excerpt cited by no validated field or top-level entry is still rejected before a write.
  const missing = saveSource({ url: "https://mp.weixin.qq.com/s/coverage-missing", articleEvidence: [
    ...evidence,
    { id: "e6", section: "附注", text: "这段摘录没有被任何字段引用。", sourceUrl: "https://mp.weixin.qq.com/s/coverage-missing" },
  ] }).item;
  expect(() => persistArticleUnderstanding(missing.id, answer({ evidenceIds: ["e1"] }))).toThrow("every saved evidence excerpt");
  expect(db().savedSource(missing.id)!.articleUnderstanding ?? null).toBeNull();
});

test("public library writes require evidence ids from the same saved article", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/write-validation", articleEvidence: evidence }).item;
  expect(() => saveSource({
    url: item.url,
    articleUnderstanding: {
      status: "partial", researchQuestion: "有出处问题", researchQuestionEvidenceIds: ["e1"], conclusions: [], methods: [], data: [], findings: [], limitations: [],
      keywords: [], evidenceIds: ["e99"], gaps: [], generatedAt: Date.now(),
    },
  })).toThrow("unknown evidence id");
  expect(() => updateArticleSource(item.id, {
    articleUnderstanding: {
      status: "partial", researchQuestion: null, researchQuestionEvidenceIds: [],
      conclusions: [{ text: "无出处结论", evidenceIds: [] }], methods: [], data: [], findings: [], limitations: [],
      keywords: [], evidenceIds: [], gaps: [], generatedAt: Date.now(),
    },
  })).toThrow("no evidence id");
});

test("gaps keep a partial reading explicit instead of inventing missing facts", () => {
  const value = parseArticleUnderstanding(answer({ data: [], gaps: ["未说明数据来源"] }), evidence);
  expect(value.status).toBe("partial");
  expect(value.gaps).toEqual(["未说明数据来源"]);
  expect(value.data).toEqual([]);
});

test("the article evidence check validates the saved source and linked task", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/check", articleEvidence: evidence }).item;
  const ok = articleEvidenceCheck({ meta: { articleUnderstanding: item.id }, result: answer() });
  expect(ok.ok).toBe(true);
  expect(ok.detail).toContain("valid saved evidence");
  expect(articleEvidenceCheck({ meta: {}, result: answer() }).ok).toBe(false);
  expect(articleEvidenceCheck({ meta: { articleUnderstanding: "lib_missing" }, result: answer() }).ok).toBe(false);
});

test("record reconstruction preserves DOI-only and structured paper metadata", () => {
  const doiOnly = saveSource({ url: "https://doi.org/10.1234/doi-only", doi: "10.1234/doi-only", title: "DOI paper" }).item;
  const record = recordFromSource(doiOnly);
  expect(record.paper?.doi).toBe("10.1234/doi-only");
  expect(record.paper?.authors).toEqual([]);
  expect(record.paper?.title).toBe("DOI paper");
  expect(articleEvidenceContext(record)).toContain("DOI: 10.1234/doi-only");

  const source: SavedSource = { ...doiOnly, articlePaper: { doi: "10.1234/structured", pmid: "12345678", arxiv: "2401.12345", title: "Structured paper", authors: ["Ada"], year: 2026, venue: "Tests", type: "article", url: "https://example.org/paper", volume: "1", issue: "2", pages: "1-9", firstAuthor: "Ada", correspondingAuthors: [], affiliations: [], firstAffiliation: null } };
  expect(recordFromSource(source).paper).toMatchObject({ pmid: "12345678", arxiv: "2401.12345", title: "Structured paper", pages: "1-9" });
});

test("article detail keeps the academic title separate from the article title", async () => {
  const { articleDetail } = await import("../src/article-view");
  const item = saveSource({
    url: "https://doi.org/10.1234/detail",
    title: "公众号文章标题",
    articlePaper: { doi: "10.1234/detail", pmid: null, arxiv: null, title: "Academic paper title", authors: ["Ada"], year: 2026, venue: "Tests", type: "article", url: "https://doi.org/10.1234/detail", volume: null, issue: null, pages: null },
  }).item;
  expect(articleDetail(item.id).paper).toMatchObject({ title: "Academic paper title", authors: ["Ada"], doi: "10.1234/detail" });
});

test("evidence context labels missing source fields and truncation", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/context", articleEvidence: evidence }).item;
  const context = articleEvidenceContext(recordFromSource(item));
  expect(context).toContain("[e1] section=研究问题");
  expect(context).toContain("Required JSON shape");
  const updated = updateArticleSource(item.id, { articleEvidence: evidence.map((entry) => ({ ...entry, text: entry.text.repeat(50) })) });
  expect(updated.articleEvidence).toHaveLength(evidence.length);
});

test("forcing a new reading keeps the previous evidence and result", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/force", articleEvidence: evidence }).item;
  persistArticleUnderstanding(item.id, answer());
  const before = db().savedSource(item.id)!;
  const started = startArticleUnderstanding(before, { device: "test", scope: "standard" }, { force: true });
  const linked = updateArticleSource(item.id, { understandingTaskId: started.task.id });
  const after = db().savedSource(item.id)!;
  expect(after.articleEvidence).toEqual(evidence);
  expect(after.articleUnderstanding).toEqual(before.articleUnderstanding);
  expect(after.understandingTaskId).toBe(started.task.id);
  expect(linked.articleUnderstanding).toEqual(before.articleUnderstanding);
  expect(started.record.understanding.status).toBe("complete");
  expect(started.task.id).not.toBe(before.understandingTaskId ?? "");
});

test("an active reading is reused and cannot be force-started twice", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/active", articleEvidence: evidence }).item;
  const actor = { device: "test", scope: "standard" as const };
  const first = startArticleUnderstanding(item, actor);
  const linked = updateArticleSource(item.id, { understandingTaskId: first.task.id });
  const again = startArticleUnderstanding(linked, actor);
  expect(again.task.id).toBe(first.task.id);
  expect(db().tasks()).toHaveLength(1);
  expect(() => startArticleUnderstanding(linked, actor, { force: true })).toThrow("already running");
  expect(db().tasks()).toHaveLength(1);
});

function practicalAnswer(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    contentPrimary: "tutorial",
    contentTags: ["resources", "tutorial"],
    summary: "文章给出安装 Bun 并配置项目的步骤。",
    summaryEvidenceIds: ["e2"],
    entities: [{ name: "Bun", kind: "product", evidenceIds: ["e2"] }],
    researchQuestion: null,
    researchQuestionEvidenceIds: [],
    conclusions: [{ text: "先安装 Bun，再配置项目。", evidenceIds: ["e2"] }],
    methods: [{ text: "步骤一：安装；步骤二：配置。", evidenceIds: ["e2"] }],
    data: [], findings: [], limitations: [], wechatCommentary: [], vicbotCommentary: [],
    firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null, authorEvidenceIds: [],
    keywords: ["Bun"], gaps: [], evidenceIds: evidence.map((item) => item.id), language: "zh",
    ...overrides,
  });
}

test("a declared practical content type does not have to pretend to be a paper", () => {
  const value = parseArticleUnderstanding(practicalAnswer(), evidence);
  expect(value.status).toBe("complete");
  expect(value.contentPrimary).toBe("tutorial");
  expect(value.contentTags).toEqual(["resources"]);
  expect(value.summary).toContain("安装 Bun");
  expect(value.summaryEvidenceIds).toEqual(["e2"]);
  expect(value.entities).toEqual([{ name: "Bun", kind: "product", evidenceIds: ["e2"] }]);
  expect(value.researchQuestion).toBeNull();
  expect(value.data).toEqual([]);
});

test("summary and entity claims cannot name evidence that was not supplied", () => {
  expect(() => parseArticleUnderstanding(practicalAnswer({ summaryEvidenceIds: [] }), evidence)).toThrow("summary has no evidence id");
  expect(() => parseArticleUnderstanding(practicalAnswer({ summaryEvidenceIds: ["e99"] }), evidence)).toThrow("unknown evidence id");
  expect(() => parseArticleUnderstanding(practicalAnswer({ entities: [{ name: "Bun", kind: "product", evidenceIds: ["e99"] }] }), evidence)).toThrow("unknown evidence id");
  expect(() => parseArticleUnderstanding(practicalAnswer({ entities: [{ name: "Bun", kind: "product", evidenceIds: [] }] }), evidence)).toThrow("entity has no evidence id");
  expect(() => parseArticleUnderstanding(practicalAnswer({ entities: [{ name: "Bun", kind: "machine", evidenceIds: ["e2"] }] }), evidence)).toThrow("invalid kind");
});

test("practical classifications survive library validation and render their own form", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/practical", articleEvidence: evidence, articleMetadata: { title: "Bun 安装教程", articleType: "post", source: "page" } }).item;
  const result = persistArticleUnderstanding(item.id, practicalAnswer());
  const saved = db().savedSource(item.id)!;
  expect(saved.articleUnderstanding?.contentPrimary).toBe("tutorial");
  expect(saved.articleUnderstanding?.contentTags).toEqual(["resources"]);
  expect(saved.articleUnderstanding?.summary).toContain("安装 Bun");
  expect(saved.articleUnderstanding?.entities?.[0]?.name).toBe("Bun");
  expect(result.understanding.briefText).toContain("内容类型");
  expect(result.understanding.briefText).toContain("教程");
  expect(result.understanding.briefText).toContain("内容摘要");
  expect(result.understanding.briefText).toContain("实体");
  expect(result.understanding.briefText).toContain("Bun");
});

test("the model context carries the first-pass type and the unified summary and entity shape", () => {
  const item = saveSource({
    url: "https://mp.weixin.qq.com/s/tutorial-context",
    title: "Bun 安装教程",
    articleEvidence: [{ id: "e1", section: "body", sourceUrl: "https://mp.weixin.qq.com/s/tutorial-context", text: "步骤一：安装 Bun。步骤二：配置项目。适合 Bun 1.2，详见官方文档。" }],
  }).item;
  const context = articleEvidenceContext(recordFromSource(item), "zh", contentPlanFor("tutorial", [], false));
  expect(context).toContain("Content type: tutorial");
  expect(context).toContain("summaryEvidenceIds");
  expect(context).toContain("entities");
  expect(context).toContain("tutorial /");
  expect(context).toContain("包含安装、步骤或使用说明的教程");
  expect(context).toContain("记录工具或产品版本");
});