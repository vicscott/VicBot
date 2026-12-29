import { describe, expect, test } from "bun:test";
import { contentCoverage } from "../src/content-coverage";
import type { ArticleEvidence, SavedSource } from "../src/types";

const WECHAT = "https://mp.weixin.qq.com/s/example";
const PAPER = "https://example.com/paper";

function source(overrides: Partial<SavedSource> = {}): SavedSource {
  return {
    id: "lib_example",
    url: "https://example.com/post",
    title: "A saved post",
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: 1,
    updatedAt: 1,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...overrides,
  };
}

function paper(overrides: Partial<NonNullable<SavedSource["articlePaper"]>> = {}): NonNullable<SavedSource["articlePaper"]> {
  return {
    doi: null,
    pmid: null,
    arxiv: null,
    title: null,
    authors: [],
    year: null,
    venue: null,
    type: null,
    url: null,
    volume: null,
    issue: null,
    pages: null,
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
    ...overrides,
  };
}

function metadata(overrides: Partial<NonNullable<SavedSource["articleMetadata"]>> = {}): NonNullable<SavedSource["articleMetadata"]> {
  return {
    title: null,
    accountName: null,
    accountAlias: null,
    author: null,
    description: null,
    publishedAt: null,
    coverImage: null,
    articleType: "unknown",
    copyright: null,
    ...overrides,
  };
}

function evidence(id: string, section: string, sourceUrl = "https://example.com/post"): ArticleEvidence {
  return {
    id,
    section,
    text: "A bounded excerpt from the saved material that the model may quote.",
    sourceUrl,
  };
}

describe("contentCoverage", () => {
  test("a saved link with no text is source only and claims nothing", () => {
    const zh = contentCoverage(source(), "zh");
    expect(zh.level).toBe("source");
    expect(zh.label).toBe("仅保存链接（未读正文）");
    expect(zh.prompt).toContain("没有可读正文");
    expect(zh.prompt).toContain("不能证明读过全文");

    const en = contentCoverage(source(), "en");
    expect(en.level).toBe("source");
    expect(en.label).toBe("Saved link only (no text read)");
    expect(en.prompt).toContain("no readable text");
    expect(en.prompt).toContain("do not mean the full text was read");
  });

  test("a DOI and catalog fields without readable text are metadata, not paper evidence", () => {
    const item = source({
      doi: "10.1000/example",
      authors: ["Example Author"],
      year: 2024,
      venue: "Journal of Examples",
      metadataSource: "crossref",
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("metadata");
    expect(zh.label).toBe("仅有题录信息（未读正文）");
    expect(zh.prompt).toContain("不是研究问题、方法、结果、结论或局限的证据");
    expect(zh.prompt).toContain("不要声称读过论文");

    const en = contentCoverage(item, "en");
    expect(en.level).toBe("metadata");
    expect(en.label).toBe("Metadata only (no text read)");
    expect(en.prompt).toContain("not evidence for its research question");
  });

  test("a .pdf URL and PDF metadata do not imply paper excerpts or full text", () => {
    const item = source({
      url: "https://example.com/paper.pdf",
      title: "A paper",
      articlePaper: paper({ type: "pdf", title: "A paper", url: "https://example.com/paper.pdf" }),
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("metadata");
    expect(zh.label).toBe("仅有题录信息（未读正文）");
    expect(zh.label).not.toContain("摘录");
    expect(zh.prompt).toContain("没有可读的正文");
  });

  test("a .pdf URL with readable text but no paper extractor metadata stays source text", () => {
    const item = source({
      url: "https://example.com/paper.pdf",
      articleEvidence: [evidence("e1", "body", "https://example.com/paper.pdf")],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("source");
    expect(zh.label).toBe("仅来源正文");
  });

  test("an extracted PDF with matching paper metadata is paper excerpts, not full text", () => {
    const item = source({
      url: "https://example.com/paper.pdf",
      articlePaper: paper({ type: "pdf", title: "Paper title", url: "https://example.com/paper.pdf" }),
      articleEvidence: [
        evidence("e1", "Abstract", "https://example.com/paper.pdf"),
        evidence("e2", "Methods", "https://example.com/paper.pdf"),
      ],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("paper-excerpts");
    expect(zh.label).toBe("仅有论文摘录（非全文）");
  });

  test("a forwarded WeChat card is metadata, not a read article", () => {
    const item = source({
      url: WECHAT,
      articleMetadata: metadata({
        title: "Shared post",
        accountName: "Example account",
        description: "A forwarded card with a summary.",
        articleType: "post",
        source: "forwarded_card",
      }),
    });
    expect(contentCoverage(item, "zh").level).toBe("metadata");
    expect(contentCoverage(item, "zh").label).toBe("仅有题录信息（未读正文）");
  });

  test("a read WeChat article is source text, not a paper", () => {
    const item = source({
      url: WECHAT,
      articleMetadata: metadata({ title: "Article", accountName: "Example account", articleType: "post", source: "page" }),
      articleEvidence: [evidence("wechat-e1", "wechat:body", WECHAT)],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("source");
    expect(zh.label).toBe("仅来源正文");
    expect(zh.prompt).toContain("没有可读的论文原文");
    expect(zh.prompt).toContain("不能写成论文作者或论文结论");
    expect(zh.prompt).toContain("论文作者、公众号/来源作者和 VicBot 的陈述必须分开");
  });

  test("a WeChat article that mentions a DOI still has no readable paper text", () => {
    const item = source({
      url: WECHAT,
      articleMetadata: metadata({ title: "Article", accountName: "Example account", articleType: "post", source: "page" }),
      // The parser can leave the article URL on paper metadata even when only the article was read.
      articlePaper: paper({ doi: "10.1000/example", url: WECHAT }),
      articleEvidence: [evidence("wechat-e1", "wechat:body", WECHAT)],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("source");
    expect(zh.label).toBe("仅来源正文（论文仅有题录）");
    expect(zh.prompt).toContain("论文只有题录信息");

    const en = contentCoverage(item, "en");
    expect(en.label).toBe("Source text only (paper metadata only)");
    expect(en.prompt).toContain("the paper has metadata only");
  });

  test("a WeChat article with a 摘要 heading is not a paper abstract", () => {
    const item = source({
      url: WECHAT,
      articleMetadata: metadata({ title: "Article", accountName: "Example account", articleType: "post", source: "page" }),
      articleEvidence: [evidence("wechat-e1", "wechat:摘要", WECHAT)],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("source");
    expect(zh.label).toBe("仅来源正文");
    expect(zh.prompt).not.toContain("摘要只是作者概述");
  });

  test("explicit paper abstract evidence is abstract only", () => {
    const item = source({
      url: WECHAT,
      articleMetadata: metadata({ title: "Article", accountName: "Example account", articleType: "post", source: "page" }),
      articlePaper: paper({ doi: "10.1000/example", title: "Paper title", url: PAPER }),
      articleEvidence: [evidence("paper-p1", "paper:Abstract", PAPER)],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("abstract");
    expect(zh.label).toBe("仅有论文摘要（非全文）");
    expect(zh.prompt).toContain("摘要只是作者概述");
    expect(zh.prompt).toContain("不得把它当作全文或完整证据");
    expect(zh.prompt).toContain("不推断摘要未写的细节");
  });

  test("a direct academic page is paper evidence when its paper URL matches its excerpts", () => {
    const item = source({
      url: PAPER,
      articlePaper: paper({ doi: "10.1000/example", title: "Paper title", url: PAPER }),
      articleEvidence: [evidence("e1", "Abstract", PAPER)],
    });
    expect(contentCoverage(item, "zh").level).toBe("abstract");
    expect(contentCoverage(item, "zh").label).toBe("仅有论文摘要（非全文）");
  });

  test("a paper read through a WeChat provenance link is still paper evidence", () => {
    const item = source({
      url: PAPER,
      articleUrl: WECHAT,
      articleMetadata: metadata({ title: "Article", accountName: "Example account", articleType: "post", source: "page" }),
      articlePaper: paper({ doi: "10.1000/example", title: "Paper title", url: PAPER }),
      articleEvidence: [evidence("e1", "Abstract", PAPER)],
    });
    expect(contentCoverage(item, "zh").level).toBe("abstract");
  });

  test("paper body excerpts are labeled excerpts, never full text or a count of excerpts", () => {
    const item = source({
      articlePaper: paper({ doi: "10.1000/example", title: "Paper title", url: PAPER }),
      articleEvidence: [
        evidence("paper-p1", "paper:Abstract", PAPER),
        evidence("paper-p2", "paper:Methods", PAPER),
        evidence("paper-p3", "paper:Results", PAPER),
        evidence("paper-p4", "paper:Discussion", PAPER),
      ],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("paper-excerpts");
    expect(zh.label).toBe("仅有论文摘录（非全文）");
    expect(zh.prompt).toContain("有限摘录");
    expect(zh.prompt).toContain("不是全文");
    expect(zh.prompt).toContain("摘录条数");
    expect(zh.prompt).toContain("不得补全未提供的章节或数据");
  });

  test("a direct paper page with body sections is paper excerpts", () => {
    const item = source({
      url: PAPER,
      articlePaper: paper({ doi: "10.1000/example", title: "Paper title", url: PAPER }),
      articleEvidence: [
        evidence("e1", "Abstract", PAPER),
        evidence("e2", "Methods", PAPER),
      ],
    });
    expect(contentCoverage(item, "zh").level).toBe("paper-excerpts");
  });

  test("a title on a page URL is metadata, not proof that the page is paper text", () => {
    const item = source({
      url: PAPER,
      articlePaper: paper({ title: "Paper title", url: PAPER }),
      articleEvidence: [evidence("e1", "body", PAPER)],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("source");
    expect(zh.label).toBe("仅来源正文（论文仅有题录）");
  });

  test("mixed WeChat body and paper excerpts stay separate", () => {
    const item = source({
      url: WECHAT,
      articleMetadata: metadata({ title: "Article", accountName: "Example account", articleType: "post", source: "page" }),
      articlePaper: paper({ doi: "10.1000/example", title: "Paper title", url: PAPER }),
      articleEvidence: [
        evidence("wechat-e1", "wechat:body", WECHAT),
        evidence("paper-p1", "paper:Abstract", PAPER),
        evidence("paper-p2", "paper:Methods", PAPER),
      ],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("paper-excerpts");
    expect(zh.label).toBe("论文摘录（非全文）＋来源正文");
    expect(zh.prompt).toContain("另有来源正文可单独引用");
    expect(zh.prompt).toContain("不能互相归因");
  });

  test("mixed WeChat body and an abstract say both are available", () => {
    const item = source({
      url: WECHAT,
      articleMetadata: metadata({ title: "Article", accountName: "Example account", articleType: "post", source: "page" }),
      articlePaper: paper({ doi: "10.1000/example", title: "Paper title", url: PAPER }),
      articleEvidence: [
        evidence("wechat-e1", "wechat:body", WECHAT),
        evidence("paper-p1", "paper:Abstract", PAPER),
      ],
    });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("abstract");
    expect(zh.label).toBe("论文摘要（非全文）＋来源正文");
    expect(zh.prompt).toContain("另有来源正文可单独引用");
  });

  test("a person's note is not treated as source text or an abstract", () => {
    const item = source({ note: "Abstract: this is my own note, not the paper text.", tags: ["paper"] });
    const zh = contentCoverage(item, "zh");
    expect(zh.level).toBe("source");
    expect(zh.label).toBe("仅保存链接（未读正文）");
    expect(zh.prompt).not.toContain("摘要只是作者概述");
  });

  test("blank evidence text is ignored instead of being counted as readable content", () => {
    const item = source({
      doi: "10.1000/example",
      articleEvidence: [{ id: "e1", section: "body", text: "   ", sourceUrl: "https://example.com/post" }],
    });
    expect(contentCoverage(item, "zh").level).toBe("metadata");
  });

  test("the function is pure and leaves the source unchanged", () => {
    const item = source({
      url: WECHAT,
      articleMetadata: metadata({ title: "Article", accountName: "Example account", articleType: "post", source: "page" }),
      articleEvidence: [evidence("wechat-e1", "wechat:body", WECHAT)],
    });
    const before = JSON.stringify(item);
    const result = contentCoverage(item, "en");
    expect(JSON.stringify(item)).toBe(before);
    expect(typeof result.label).toBe("string");
    expect(typeof result.prompt).toBe("string");
  });
});
