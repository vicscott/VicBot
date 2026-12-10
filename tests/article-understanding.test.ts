import { beforeEach, expect, test } from "bun:test";
import { articleEvidenceCheck, articleEvidenceContext, parseArticleUnderstanding, persistArticleUnderstanding, recordFromSource, startArticleUnderstanding } from "../src/article-understanding";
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

test("unknown evidence ids and unsupported claims are rejected", () => {
  expect(() => parseArticleUnderstanding(answer({ conclusions: [{ text: "无出处结论", evidenceIds: ["e99"] }] }), evidence)).toThrow("unknown evidence id");
  expect(() => parseArticleUnderstanding(answer({ methods: [{ text: "没有引用", evidenceIds: [] }] }), evidence)).toThrow("no evidence id");
  expect(() => parseArticleUnderstanding(answer({ researchQuestionEvidenceIds: [] }), evidence)).toThrow("researchQuestion has no evidence id");
  expect(() => parseArticleUnderstanding(answer({ researchQuestion: null, researchQuestionEvidenceIds: [], conclusions: [], methods: [], data: [], findings: [], limitations: [], gaps: [] }), evidence)).toThrow("no supported reading");
});

test("a completed reading must inspect every saved evidence excerpt", () => {
  const item = saveSource({ url: "https://mp.weixin.qq.com/s/coverage", articleEvidence: evidence }).item;
  expect(() => persistArticleUnderstanding(item.id, answer({ evidenceIds: ["e1"] }))).toThrow("every saved evidence excerpt");
  const result = persistArticleUnderstanding(item.id, answer());
  expect(result.understanding.evidenceIds).toHaveLength(evidence.length);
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
