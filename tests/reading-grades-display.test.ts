import { test, expect } from "bun:test";
import { renderArticleBrief } from "../src/article-brief";
import { readingReport } from "../src/reading-report";
import type { ArticleUnderstanding, SavedSource } from "../src/types";

/**
 * Delivery grades are a rendering contract, not another completeness score. A partial reading must
 * lead with the claims it actually supports, a summary-only delivery must not grow placeholder
 * sections, and an unavailable delivery must not borrow text from the article. The same rules hold
 * for the guided report, the compact WeChat message and the standard/practical brief.
 */

type GradedUnderstanding = ArticleUnderstanding & {
  deliveryLevel?: "complete" | "partial" | "summary_only" | "unavailable";
  omittedFields?: string[];
};

const ARTICLE_URL = "https://mp.weixin.qq.com/s/grades-display";
const PAPER_URL = "https://example.org/paper/grades";
const DOI = "10.1234/grades.2026.1";
const PAPER_TITLE = "A synthetic paper about reading delivery";
const ARTICLE_TITLE = "合成解读：分级交付怎么显示";

function understanding(overrides: Partial<GradedUnderstanding> = {}): GradedUnderstanding {
  return {
    status: "partial",
    reportStyle: "guided",
    contentPrimary: "paper",
    contentTags: [],
    summary: "论文报告了两种阅读交付方式，并比较了读者能否找到缺失字段。",
    summaryEvidenceIds: ["paper-1"],
    entities: [],
    researchQuestion: "分级交付能否让缺失字段更清楚？",
    researchQuestionEvidenceIds: ["paper-1"],
    conclusions: [{ text: "分级交付让已有发现先出现。", evidenceIds: ["paper-1"] }],
    methods: [{ text: "研究比较了完整、部分和仅摘要三种交付。", evidenceIds: ["paper-1"] }],
    data: [],
    findings: [{ text: "部分交付的读者更快找到缺失的信息。", evidenceIds: ["paper-1"] }],
    limitations: [{ text: "样本只来自一次合成测试。", evidenceIds: ["wechat-1"] }],
    wechatCommentary: [{ text: "公众号认为分级展示比缺字段模板更清楚。", evidenceIds: ["wechat-1"] }],
    vicbotCommentary: [{ text: "分级只改变展示，不改变证据数量。", evidenceIds: ["wechat-1"] }],
    firstAuthor: "虚构作者",
    correspondingAuthors: ["虚构作者"],
    affiliations: ["虚构单位"],
    firstAffiliation: "虚构单位",
    authorEvidenceIds: [],
    language: "zh",
    briefText: null,
    briefGeneratedAt: null,
    keywords: [],
    evidenceIds: ["paper-1", "wechat-1"],
    gaps: [],
    generatedAt: 1,
    deliveryLevel: "partial",
    omittedFields: ["methods", "data"],
    ...overrides,
  };
}

function fixture(overrides: Partial<SavedSource> = {}, reading: GradedUnderstanding | null = understanding()): SavedSource {
  return {
    id: "source-grades",
    url: ARTICLE_URL,
    articleUrl: ARTICLE_URL,
    title: ARTICLE_TITLE,
    note: "",
    tags: [],
    origin: "reported",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: 1,
    updatedAt: 1,
    status: "reachable",
    checkedAt: 1,
    httpStatus: 200,
    contentType: "text/html",
    bytes: 100,
    checkError: null,
    articleMetadata: {
      title: ARTICLE_TITLE,
      accountName: "合成公众号",
      accountAlias: null,
      author: "合成作者",
      description: null,
      publishedAt: "2026-02-03T08:00:00+08:00",
      coverImage: null,
      articleType: "post",
      copyright: null,
      source: "page",
    },
    articlePaper: {
      doi: DOI,
      pmid: null,
      arxiv: null,
      title: PAPER_TITLE,
      authors: ["可信作者"],
      year: 2026,
      venue: "Synthetic Journal",
      type: "article",
      url: PAPER_URL,
      volume: "1",
      issue: "2",
      pages: "10-20",
      firstAuthor: "可信作者",
      correspondingAuthors: ["可信作者"],
      affiliations: ["可信单位"],
      firstAffiliation: "可信单位",
    },
    articleEvidence: [
      { id: "paper-1", section: "paper:Results", text: "The graded delivery put supported findings first.", sourceUrl: PAPER_URL },
      { id: "wechat-1", section: "wechat:Discussion", text: "The account says grades are clearer than placeholders.", sourceUrl: ARTICLE_URL },
    ],
    articleUnderstanding: reading as ArticleUnderstanding | null,
    articleMemory: { status: "verified", key: "article-grades", updatedAt: 1, verifiedAt: 1, queries: [], error: null },
    ...overrides,
  };
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

test("guided partial starts with supported findings and names omitted fields without placeholders", () => {
  const report = readingReport(fixture(), false);
  expect(report).toContain("分级交付让已有发现先出现。");
  expect(report).toContain("部分交付的读者更快找到缺失的信息。");
  expect(report).toContain("**交付限制**");
  expect(report).toContain("未提供：方法、数据。");
  expect(report).not.toContain("**数据和方法**");
  expect(report).not.toContain("所提供材料未说明。");
  expect(report).not.toContain("现有材料没有形成可核实的结论。");
  expect(report).toContain("原文摘录：");
  expect(report).toContain("公众号转述：");
  expect(report).toContain("公众号观点");
  expect(report).toContain("本次读到论文摘录和公众号正文，未读论文全文。");

  const compact = readingReport(fixture(), true);
  expect(Buffer.byteLength(compact, "utf8")).toBeLessThanOrEqual(1800);
  expect(compact).toContain("部分交付的读者更快找到缺失的信息。");
  expect(compact).toContain("未提供：方法、数据。");
  expect(compact).toContain("VicBot 客户端");
  expect(compact).not.toContain("所提供材料未说明");
});

test("guided partial renders in English without dropping the evidence limit", () => {
  const source = fixture({}, understanding({
    language: "en",
    summary: "The paper compares graded reading deliveries and whether readers can find omitted fields.",
    researchQuestion: "Do delivery grades make missing fields clearer?",
    conclusions: [{ text: "Graded delivery puts supported findings first.", evidenceIds: ["paper-1"] }],
    methods: [{ text: "The study compares complete, partial and summary-only deliveries.", evidenceIds: ["paper-1"] }],
    findings: [{ text: "Readers of partial deliveries found missing details faster.", evidenceIds: ["paper-1"] }],
    limitations: [{ text: "The sample is one synthetic test.", evidenceIds: ["wechat-1"] }],
    wechatCommentary: [{ text: "The account says grades are clearer than placeholder fields.", evidenceIds: ["wechat-1"] }],
    vicbotCommentary: [{ text: "A grade changes presentation, not the evidence count.", evidenceIds: ["wechat-1"] }],
  }));
  const report = readingReport(source, false);
  expect(report).toContain("Readers of partial deliveries found missing details faster.");
  expect(report).toContain("**Delivery limits**");
  expect(report).toContain("Omitted：methods, data");
  expect(report).toContain("Paper excerpts");
  expect(report).toContain("WeChat account");
  expect(report).toContain("the full paper was not read");
  expect(report).not.toContain("**数据和方法**");

  const compact = readingReport(source, true);
  expect(Buffer.byteLength(compact, "utf8")).toBeLessThanOrEqual(1800);
  expect(compact).toContain("Omitted：methods, data");
  expect(compact).toContain("Open the VicBot client for the full report.");
});

test("summary-only is a real summary with source and evidence scope, not a field template", () => {
  const reading = understanding({
    status: "partial",
    reportStyle: undefined,
    deliveryLevel: "summary_only",
    omittedFields: ["conclusions", "methods", "data", "findings", "limitations"],
    researchQuestion: null,
    researchQuestionEvidenceIds: [],
    conclusions: [],
    methods: [],
    data: [],
    findings: [],
    limitations: [],
    wechatCommentary: [],
    vicbotCommentary: [],
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
  });
  const source = fixture({}, reading);
  const brief = renderArticleBrief(source, "zh");
  expect(brief).toContain(reading.summary!);
  expect(brief).toContain("阅读范围");
  expect(brief).toContain("[来源](");
  expect(brief).toContain("摘要级解读");
  expect(brief).toContain("已保存 2 条摘录。");
  expect(brief).not.toContain("所提供材料未说明。");
  expect(brief).not.toContain("- **结论**");
  expect(brief).not.toContain("- **研究方法**");

  const report = readingReport(source, false);
  expect(report).toContain(reading.summary!);
  expect(report).toContain("**阅读范围**");
  expect(report).toContain("已保存 2 条摘录。");
  expect(report).toContain("本次仅交付可核实的摘要");
  expect(report).not.toContain("**结论**");
  expect(report).not.toContain("**数据和方法**");

  const compact = readingReport(source, true);
  expect(Buffer.byteLength(compact, "utf8")).toBeLessThanOrEqual(1800);
  expect(compact).toContain(reading.summary!);
  expect(compact).toContain("证据");
  expect(compact).not.toContain("所提供材料未说明");
});

test("summary-only English brief and guided report stay bilingual", () => {
  const reading = understanding({
    status: "partial",
    reportStyle: undefined,
    deliveryLevel: "summary_only",
    language: "en",
    summary: "The paper compares graded reading deliveries and whether missing fields stay visible.",
    omittedFields: ["conclusions", "methods", "data", "findings"],
    researchQuestion: null,
    researchQuestionEvidenceIds: [],
    conclusions: [],
    methods: [],
    data: [],
    findings: [],
    limitations: [],
    wechatCommentary: [],
    vicbotCommentary: [],
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
  });
  const source = fixture({}, reading);
  const brief = renderArticleBrief(source, "en");
  expect(brief).toContain(reading.summary!);
  expect(brief).toContain("Summary only");
  expect(brief).toContain("Evidence scope");
  expect(brief).toContain("saved excerpt");
  expect(brief).not.toContain("Not stated in the supplied material.");
  expect(brief).not.toContain("- **Conclusion**");

  const report = readingReport(source, false, "en");
  expect(report).toContain("**Summary**");
  expect(report).toContain("Only an evidence-backed summary was delivered");
  expect(report).not.toContain("**Conclusions**");
  expect(report).not.toContain("Not stated in the supplied material.");
});

test("an unavailable grade never borrows claims or prints empty sections", () => {
  const reading = understanding({
    deliveryLevel: "unavailable",
    omittedFields: ["conclusions", "methods", "data", "findings"],
  });
  const source = fixture({}, reading);
  for (const language of ["zh", "en"] as const) {
    const brief = renderArticleBrief(source, language);
    const report = readingReport(source, false, language);
    const compact = readingReport(source, true, language);
    for (const text of [brief, report, compact]) {
      expect(text).not.toContain("分级交付让已有发现先出现。");
      expect(text).not.toContain("所提供材料未说明。");
      expect(text).not.toContain("Not stated in the supplied material.");
      expect(text).not.toContain("现有材料没有形成可核实的结论。");
    }
    expect(report).toContain(language === "zh" ? "本次未能形成可核实的阅读" : "No verifiable reading was produced");
    expect(brief).toContain(language === "zh" ? "未能形成可核实的阅读" : "No verifiable reading");
    expect(Buffer.byteLength(compact, "utf8")).toBeLessThanOrEqual(1800);
  }
});

test("the practical brief uses practical labels and still shows the omission limit", () => {
  const reading = understanding({
    contentPrimary: "tutorial",
    reportStyle: undefined,
    deliveryLevel: "partial",
    omittedFields: ["data"],
    researchQuestion: null,
    researchQuestionEvidenceIds: [],
    methods: [{ text: "先打开设置，再选择导出。", evidenceIds: ["wechat-1"] }],
    data: [],
    findings: [{ text: "导出前先确认文件名。", evidenceIds: ["wechat-1"] }],
    limitations: [],
    wechatCommentary: [],
    vicbotCommentary: [],
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
  });
  const brief = renderArticleBrief(fixture({ articlePaper: null }, reading), "zh");
  expect(brief).toContain("要点");
  expect(brief).toContain("步骤与做法");
  expect(brief).toContain("详细信息");
  expect(brief).toContain("部分解读");
  expect(brief).toContain("未提供");
  expect(brief).toContain("数据");
  expect(brief).not.toContain("所提供材料未说明。");
  expect(brief).not.toContain("- **研究方法**");
});

test("trusted bibliographic metadata is marked and uncited model authors are not repeated", () => {
  const reading = understanding({ deliveryLevel: "partial" });
  const source = fixture({}, reading);
  const brief = renderArticleBrief(source, "zh");
  expect(brief).toContain(PAPER_TITLE);
  expect(brief).toContain(`DOI：${DOI}`);
  expect(brief).toContain("题录来源");
  expect(brief).toContain("已保存论文元数据");
  expect(brief).toContain("可信作者");
  expect(brief).not.toContain("虚构作者");
  expect(brief).not.toContain("虚构单位");

  const report = readingReport(source, false);
  expect(report).toContain(PAPER_TITLE);
  expect(report).toContain("题录来源：已保存论文元数据");
  expect(report).not.toContain("虚构作者");
  expect(report).not.toContain("虚构单位");
});

test("incoherent saved paper metadata is not rendered as the article's paper", () => {
  const pid = "10.9999/a-different-paper";
  const source = fixture({
    doi: "10.1234/article-only",
    articlePaper: {
      ...fixture().articlePaper!,
      doi: pid,
      title: "A different paper entirely",
      url: "https://example.org/paper/different",
    },
  }, understanding({ deliveryLevel: "partial" }));
  const brief = renderArticleBrief(source, "zh");
  const report = readingReport(source, false);
  expect(brief).not.toContain("A different paper entirely");
  expect(report).not.toContain("A different paper entirely");
  expect(brief).not.toContain(pid);
  expect(report).not.toContain(pid);
});

test("an explicit complete grade keeps the legacy complete rendering", () => {
  const complete = understanding({
    status: "complete",
    deliveryLevel: "complete",
    omittedFields: [],
    methods: [{ text: "研究比较了完整、部分和仅摘要三种交付。", evidenceIds: ["paper-1"] }],
    data: [{ name: "合成数据", source: "研究", sample: "12 条交付", variables: ["等级"], availability: null, evidenceIds: ["paper-1"] }],
    limitations: [],
    firstAuthor: "可信作者",
    correspondingAuthors: ["可信作者"],
    affiliations: ["可信单位"],
    firstAffiliation: "可信单位",
    authorEvidenceIds: ["paper-1"],
  });
  const graded = readingReport(fixture({}, complete), false);
  const legacyReading = { ...complete };
  delete legacyReading.deliveryLevel;
  delete legacyReading.omittedFields;
  const legacy = readingReport(fixture({}, legacyReading), false);
  expect(graded).toBe(legacy);
});

test("compact graded reports clip long summaries and titles inside 1800 bytes", () => {
  const reading = understanding({
    deliveryLevel: "summary_only",
    summary: "很长的摘要内容".repeat(500),
    omittedFields: ["conclusions", "methods", "data", "findings"],
    researchQuestion: null,
    researchQuestionEvidenceIds: [],
    conclusions: [],
    methods: [],
    data: [],
    findings: [],
    limitations: [],
    wechatCommentary: [],
    vicbotCommentary: [],
  });
  const source = fixture({ title: "超长标题".repeat(80) }, reading);
  for (const language of ["zh", "en"] as const) {
    const compact = readingReport(source, true, language);
    expect(Buffer.byteLength(compact, "utf8")).toBeLessThanOrEqual(1800);
    expect(compact).toContain(language === "zh" ? "VicBot 客户端" : "Open the VicBot client");
  }

  const partial = understanding({
    deliveryLevel: "partial",
    methods: [],
    data: [],
    findings: [{ text: "很长的发现".repeat(500), evidenceIds: ["paper-1"] }],
  });
  const partialCompact = readingReport(fixture({ title: "超长标题".repeat(80) }, partial), true);
  expect(Buffer.byteLength(partialCompact, "utf8")).toBeLessThanOrEqual(1800);
});

test("the English guided brief goes through the bilingual report instead of the Chinese report", () => {
  const source = fixture({}, understanding({ language: "en" }));
  const brief = renderArticleBrief(source, "en");
  expect(brief).toContain("**Conclusions**");
  expect(brief).toContain("**Reading scope**");
  expect(brief).not.toContain("**结论**");
  expect(brief).not.toContain("阅读范围");
});

test("graded rendering does not mutate the saved source", () => {
  const source = fixture();
  const before = JSON.stringify(source);
  renderArticleBrief(source, "zh");
  renderArticleBrief(source, "en");
  readingReport(source, false);
  readingReport(source, true);
  expect(JSON.stringify(source)).toBe(before);
});
