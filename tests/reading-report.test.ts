import { test, expect } from "bun:test";
import { readingReport } from "../src/reading-report";
import type { ArticleMemoryStatus, ArticleUnderstanding, SavedSource } from "../src/types";

const ARTICLE_URL = "https://mp.weixin.qq.com/s/reading-report-test";
const PAPER_URL = "https://www.nature.com/articles/s41467-026-00000-1";
const DOI = "10.1038/s41467-026-00000-1";
const PAPER_TITLE = "Precision functional imaging in infants using multi-echo fMRI at 7T";
const ARTICLE_TITLE = "公众号标题：7 T 婴儿脑成像";

function fixture(overrides: Partial<SavedSource> = {}): SavedSource {
  const understanding: ArticleUnderstanding = {
    status: "complete",
    researchQuestion: "7 T 多回波 fMRI 能否提高婴儿脑功能图谱的精细度和稳定性？",
    researchQuestionEvidenceIds: ["paper-p1"],
    conclusions: [
      { text: "7 T 方案可获得更精细的婴儿脑功能图谱。", evidenceIds: ["paper-p2"] },
      { text: "公众号认为 7 T 的数据效率更高。", evidenceIds: ["wechat-e1"] },
    ],
    methods: [{ text: "同一批婴儿在自然睡眠中接受 3 T 和 7 T 多回波 fMRI。", evidenceIds: ["paper-p1"] }],
    data: [{
      name: "婴儿多回波 fMRI 数据",
      source: "本研究",
      sample: "6 名 5–12 周龄婴儿，其中 4 名进入稳定性比较",
      variables: ["场强", "数据时长", "图谱稳定性"],
      availability: null,
      evidenceIds: ["paper-p1", "paper-p2"],
    }],
    findings: [{ text: "4 名婴儿约 3–8 分钟的 7 T 数据达到各自 10 分钟 3 T 数据的图谱稳定性。", evidenceIds: ["paper-p2"] }],
    limitations: [{ text: "固定扫描顺序和不同采集参数限制结论推广。", evidenceIds: ["wechat-e1"] }],
    wechatCommentary: [{ text: "公众号作者肯定空间精细度和数据效率收益，同时强调小样本和固定顺序。", evidenceIds: ["wechat-e1"] }],
    vicbotCommentary: [{ text: "同人比较减少个体差异，但参数差异仍使磁场强度的独立收益难以估计。", evidenceIds: ["wechat-e1"] }],
    firstAuthor: "测试作者",
    correspondingAuthors: ["测试作者"],
    affiliations: ["测试大学影像中心"],
    firstAffiliation: "测试大学影像中心",
    authorEvidenceIds: ["paper-p1"],
    language: "zh",
    briefText: null,
    briefGeneratedAt: null,
    keywords: ["7T", "infant", "fMRI"],
    evidenceIds: ["paper-p1", "paper-p2", "wechat-e1"],
    gaps: [],
    generatedAt: 1,
  };
  return {
    id: "source-1",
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
      accountName: "测试公众号",
      accountAlias: null,
      author: "公众号作者",
      description: null,
      publishedAt: "2026-01-02T08:00:00+08:00",
      coverImage: null,
      articleType: "post",
      copyright: null,
      source: "page",
    },
    articlePaper: {
      doi: DOI,
      pmid: "12345678",
      arxiv: null,
      title: PAPER_TITLE,
      authors: ["测试作者", "测试作者二"],
      year: 2026,
      venue: "Nature Communications",
      type: "article",
      url: PAPER_URL,
      volume: "17",
      issue: "1",
      pages: "101-110",
      firstAuthor: "测试作者",
      correspondingAuthors: ["测试作者"],
      affiliations: ["测试大学影像中心"],
      firstAffiliation: "测试大学影像中心",
    },
    articleEvidence: [
      {
        id: "paper-p1",
        section: "paper:Sample",
        text: "Six infants aged 5-12 weeks underwent 3 T and 7 T multi-echo fMRI during natural sleep.",
        sourceUrl: PAPER_URL,
      },
      {
        id: "paper-p2",
        section: "paper:Results",
        text: "Four infants entered the stability comparison. About 3-8 min of 7 T data reached each infant's 10 min 3 T map stability.",
        sourceUrl: PAPER_URL,
      },
      {
        id: "wechat-e1",
        section: "wechat:Discussion",
        text: "公众号评论指出固定扫描顺序和不同采集参数限制了对磁场强度收益的独立估计。",
        sourceUrl: ARTICLE_URL,
      },
    ],
    articleUnderstanding: understanding,
    articleMemory: { status: "verified", key: "article-reading-report", updatedAt: 1, verifiedAt: 1, queries: [], error: null },
    ...overrides,
  };
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function section(report: string, heading: string, nextHeading: string): string {
  return report.slice(report.indexOf(heading), report.indexOf(nextHeading));
}

test("the full report puts the conclusion first and keeps every required section in order", () => {
  const report = readingReport(fixture(), false);
  const headings = [
    "**结论**",
    "**阅读范围**",
    "**数据和方法**",
    "**发现**",
    "**局限**",
    "**公众号观点与原文对照**",
    "**VicBot 点评**",
    "**论文信息**",
    "**记忆**",
  ];
  let previous = -1;
  for (const heading of headings) {
    const index = report.indexOf(heading);
    expect(index).toBeGreaterThan(previous);
    previous = index;
  }
  expect(report).toContain(`《${ARTICLE_TITLE}》`);
  expect(report).toContain("论文结论：7 T 方案可获得更精细的婴儿脑功能图谱。");
  expect(report).toContain("公众号转述的结论：公众号认为 7 T 的数据效率更高。");
  expect(report).toContain("DOI：10.1038/s41467-026-00000-1");
  expect(report).toContain("测试作者");
  expect(report).toContain("**记忆**\n已记忆");
});

test("full-report sections separate paper evidence, WeChat retelling and VicBot inference", () => {
  const report = readingReport(fixture(), false);
  const limitations = section(report, "**局限**", "**公众号观点与原文对照**");
  expect(limitations).toContain("公众号转述：");
  expect(limitations).toContain("固定扫描顺序和不同采集参数限制结论推广。");
  expect(limitations).not.toContain("原文摘录：");

  const comparison = section(report, "**公众号观点与原文对照**", "**VicBot 点评**");
  expect(comparison).toContain("公众号观点：");
  expect(comparison).toContain("公众号作者肯定空间精细度和数据效率收益");
  expect(comparison).toContain("原文对应：现有论文摘录没有直接对应以上观点的句子。");
  expect(comparison).toContain("只有引用论文证据的内容可视为原文支持");

  const vicbot = section(report, "**VicBot 点评**", "**论文信息**");
  expect(vicbot).toContain("同人比较减少个体差异");
  expect(vicbot).not.toContain("公众号作者肯定");
});

test("the full report labels a paragraph once, avoids repeated links and never claims the full text", () => {
  const report = readingReport(fixture(), false);
  const sourceLabels = report.split("\n").filter((line) => line.startsWith("原文摘录：") || line.startsWith("公众号转述："));
  expect(sourceLabels.length).toBeGreaterThan(0);
  for (const line of sourceLabels) expect(line).toMatch(/^(?:原文摘录|公众号转述)：$/u);

  for (const line of report.split("\n")) {
    expect(line).not.toMatch(/^(?:论文原文|论文摘录|公众号转述或混合引用|来源转述称)\s*·/u);
    expect(line).not.toContain("所提供材料未说明。");
  }
  expect(occurrences(report, ARTICLE_URL)).toBe(1);
  expect(occurrences(report, PAPER_URL)).toBe(1);
  expect(report).toContain("论文摘录（非全文）");
  expect(report).toContain("本次读到论文摘录和公众号正文，未读论文全文。");
  expect(report).not.toContain("已读全文");
});

test("compact is plain WeChat text within 1800 bytes and keeps the conclusion, paper, authors, DOI and client hint", () => {
  const compact = readingReport(fixture(), true);
  expect(Buffer.byteLength(compact, "utf8")).toBeLessThanOrEqual(1800);
  expect(compact).toContain("结论：7 T 方案可获得更精细的婴儿脑功能图谱。");
  expect(compact).toContain(`论文：${PAPER_TITLE}`);
  expect(compact).toContain("作者：测试作者");
  expect(compact).toContain("DOI：10.1038/s41467-026-00000-1");
  expect(compact).toContain("阅读范围：论文摘录（非全文）");
  expect(compact).toContain("VicBot 客户端");
  expect(compact).not.toContain("**");
  expect(compact).not.toContain("http");
  expect(compact).not.toContain("](");
});

test("compact stays within budget with very long titles, author lists and conclusions", () => {
  const base = fixture();
  const longAuthors = Array.from({ length: 30 }, (_, index) => `作者${index + 1}号很长的姓名`);
  const firstLongAuthor = "作者1号很长的姓名";
  const longConclusions = Array.from({ length: 12 }, (_, index) => ({
    text: `${"很长的结论内容".repeat(60)}${index}`,
    evidenceIds: ["paper-p1"],
  }));
  const source: SavedSource = {
    ...base,
    title: "超长公众号标题".repeat(40),
    articleMetadata: { ...base.articleMetadata!, title: "超长公众号标题".repeat(40) },
    articlePaper: {
      ...base.articlePaper!,
      title: "Very long paper title ".repeat(40),
      authors: longAuthors,
      firstAuthor: firstLongAuthor,
      correspondingAuthors: [firstLongAuthor],
    },
    articleUnderstanding: { ...base.articleUnderstanding!, conclusions: longConclusions },
  };
  const compact = readingReport(source, true);
  expect(Buffer.byteLength(compact, "utf8")).toBeLessThanOrEqual(1800);
  expect(compact).toContain("结论：");
  expect(compact).toContain("论文：Very long paper title");
  expect(compact).toContain(`作者：${firstLongAuthor}`);
  expect(compact).toContain(`DOI：${DOI}`);
  expect(compact).toContain("VicBot 客户端");
});

test("legacy and missing understanding fields do not throw or invent paper support", () => {
  const legacy = {
    ...fixture(),
    articleUnderstanding: {
      status: "complete",
      researchQuestion: "旧记录研究问题",
      researchQuestionEvidenceIds: [],
      conclusions: [{ text: "旧记录结论。", evidenceIds: [] }],
      methods: [],
      data: [],
      findings: [],
      limitations: [],
      keywords: [],
      evidenceIds: [],
      gaps: [],
      generatedAt: 1,
    },
  } as unknown as SavedSource;
  const report = readingReport(legacy, false);
  expect(report).toContain("旧记录结论。");
  expect(report).toContain("**论文信息**");
  expect(report).toContain("**记忆**");

  const empty = fixture({ articleUnderstanding: null });
  const emptyReport = readingReport(empty, false);
  expect(emptyReport).toContain("尚未形成结构化阅读。");
  expect(emptyReport).toContain("**阅读范围**");
  expect(emptyReport).toContain("**论文信息**");
});

test("without paper evidence the report says it cannot compare and never turns WeChat claims into paper conclusions", () => {
  const base = fixture();
  const source: SavedSource = {
    ...base,
    articlePaper: null,
    articleEvidence: [{
      id: "wechat-e1",
      section: "wechat:Discussion",
      text: "公众号正文认为 7 T 更清晰，但样本很小。",
      sourceUrl: ARTICLE_URL,
    }],
    articleUnderstanding: {
      ...base.articleUnderstanding!,
      researchQuestion: null,
      researchQuestionEvidenceIds: [],
      conclusions: [{ text: "公众号认为 7 T 更清晰。", evidenceIds: ["wechat-e1"] }],
      methods: [],
      data: [],
      findings: [],
      limitations: [],
      wechatCommentary: [{ text: "公众号强调小样本。", evidenceIds: ["wechat-e1"] }],
      vicbotCommentary: [],
      firstAuthor: null,
      correspondingAuthors: [],
      affiliations: [],
      firstAffiliation: null,
      authorEvidenceIds: [],
      evidenceIds: ["wechat-e1"],
    },
    articleMemory: null,
  };
  const report = readingReport(source, false);
  expect(report).toContain("公众号转述的结论：公众号认为 7 T 更清晰。");
  expect(report).not.toContain("论文结论：");
  expect(report).toContain("本次读到公众号来源正文，未读论文原文或全文。");
  expect(report).toContain("原文对应：未读论文原文，无法对照。");
  expect(report).toContain("公众号说法只能视为转述，不能当作论文结论。");
  expect(report).toContain("尚未记忆");
});

test("mechanical prefixes, duplicate conclusions and generic gap placeholders are removed", () => {
  const base = fixture();
  const source: SavedSource = {
    ...base,
    articleUnderstanding: {
      ...base.articleUnderstanding!,
      conclusions: [{
        text: "公众号转述或混合引用 · 来源转述称：样本只有 6 名婴儿。。",
        evidenceIds: ["wechat-e1"],
      }],
      methods: [{ text: "论文原文 · 采用 7 T 多回波 fMRI；", evidenceIds: ["paper-p1"] }],
      findings: [{ text: "来源转述称：样本只有 6 名婴儿。", evidenceIds: ["wechat-e1"] }],
      limitations: [],
      wechatCommentary: [],
      vicbotCommentary: [],
      gaps: ["所提供材料未说明。", "样本量未说明。"],
    },
  };
  const report = readingReport(source, false);
  expect(report).not.toContain("公众号转述或混合引用");
  expect(report).not.toContain("来源转述称");
  expect(report).not.toContain("论文原文 ·");
  expect(report).not.toContain("所提供材料未说明");
  expect(report).toContain("样本只有 6 名婴儿。");
  expect(occurrences(report, "样本只有 6 名婴儿")).toBe(1);
  expect(report).toContain("样本量未说明");
  expect(report).toContain("方法：采用 7 T 多回波 fMRI。");
  expect(report).not.toMatch(/[。！？]{2,}/u);
});

test("memory labels follow the original brief labels for every status", () => {
  const expected: Array<[ArticleMemoryStatus["status"], string]> = [
    ["pending", "等待保存并验证"],
    ["review", "记忆建议在收件箱等待确认"],
    ["saved", "已保存到长期记忆"],
    ["verified", "已记忆"],
    ["failed", "记忆失败"],
    ["disabled", "已保存，已停止用于召回"],
    ["not_requested", "本次未要求长期记忆"],
  ];
  for (const [status, label] of expected) {
    const source = fixture({
      articleMemory: { status, key: "article-reading-report", updatedAt: 1, verifiedAt: null, queries: [], error: null },
    });
    expect(readingReport(source, false)).toContain(label);
  }
  expect(readingReport(fixture({ articleMemory: null }), false)).toContain("尚未记忆");
});

test("rendering does not mutate the saved source", () => {
  const source = fixture();
  const before = JSON.stringify(source);
  readingReport(source, false);
  readingReport(source, true);
  expect(JSON.stringify(source)).toBe(before);
});

test("a saved link without readable text is never described as a body read", () => {
  const source = fixture({ articleUnderstanding: null, articleEvidence: [], articlePaper: null, articleMetadata: null });
  const report = readingReport(source, false);
  expect(report).toContain("仅保存链接（未读正文）");
  expect(report).toContain("本次只保存了链接或题录，未读正文或全文。");
  expect(report).not.toContain("本次读到公众号来源正文");
});

test("metadata-only coverage is labelled as metadata, not a body or full text", () => {
  const source = fixture({ articleUnderstanding: null, articleEvidence: [] });
  const report = readingReport(source, false);
  expect(report).toContain("仅有题录信息（未读正文）");
  expect(report).toContain("本次只有题录信息，未读正文或全文。");
});

test("abstract-only coverage is labelled as an abstract, not full text", () => {
  const base = fixture();
  const source: SavedSource = {
    ...base,
    articleEvidence: [{
      id: "paper-a1",
      section: "abstract",
      text: "The abstract reports the study aim, design and principal result.",
      sourceUrl: PAPER_URL,
    }],
    articleUnderstanding: {
      ...base.articleUnderstanding!,
      researchQuestion: "摘要中的研究问题？",
      researchQuestionEvidenceIds: ["paper-a1"],
      conclusions: [{ text: "摘要给出的结论。", evidenceIds: ["paper-a1"] }],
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
      authorEvidenceIds: [],
      evidenceIds: ["paper-a1"],
    },
  };
  const report = readingReport(source, false);
  expect(report).toContain("仅有论文摘要（非全文）");
  expect(report).toContain("本次读到论文摘要，未读论文全文。");
  expect(report).toContain("论文结论：摘要给出的结论。");
});

test("reading-report does not import article-brief", async () => {
  const text = await Bun.file(new URL("../src/reading-report.ts", import.meta.url)).text();
  expect(text).not.toContain('"./article-brief"');
});
