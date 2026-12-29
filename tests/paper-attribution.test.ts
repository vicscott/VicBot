import { describe, expect, test } from "bun:test";
import { paperAttribution } from "../src/paper-attribution";
import type { ArticleClaim, ArticleEvidence, ArticleUnderstanding, DataDescription } from "../src/types";

const WECHAT = "https://mp.weixin.qq.com/s/provenance-example";
const PAPER = "https://www.nature.com/articles/s41467-026-79367-y";

function evidence(id: string, section: string, sourceUrl: string): ArticleEvidence {
  return { id, section, text: `Bounded excerpt for ${id}.`, sourceUrl };
}

function claim(text: string, ...evidenceIds: string[]): ArticleClaim {
  return { text, evidenceIds };
}

function dataset(name: string, ...evidenceIds: string[]): DataDescription {
  return { name, source: null, sample: null, variables: [], availability: null, evidenceIds };
}

function understanding(overrides: Partial<ArticleUnderstanding> = {}): ArticleUnderstanding {
  return {
    status: "partial",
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
    authorEvidenceIds: [],
    language: "zh",
    briefText: null,
    briefGeneratedAt: null,
    keywords: [],
    evidenceIds: [],
    gaps: [],
    generatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("paperAttribution", () => {
  test("paper evidence keeps the paper's own reading in paper", () => {
    const source = understanding({
      status: "complete",
      researchQuestion: "7T 多回波 fMRI 能否在婴儿自然睡眠中稳定成像？",
      researchQuestionEvidenceIds: ["paper-p1"],
      conclusions: [claim("7T 多回波 fMRI 在婴儿中是可行的。", "paper-p1")],
      methods: [claim("在自然睡眠中采集 3T 与 7T 数据。", "paper-p2")],
      data: [dataset("婴儿 fMRI 数据", "paper-p2")],
      findings: [claim("六名婴儿完成了扫描。", "paper-p2")],
      firstAuthor: "论文第一作者",
      correspondingAuthors: ["论文通讯作者"],
      affiliations: ["示例大学"],
      firstAffiliation: "示例大学",
      authorEvidenceIds: ["paper-p1"],
      keywords: ["fMRI"],
      evidenceIds: ["paper-p1", "paper-p2"],
      briefText: "旧速览",
      briefGeneratedAt: 1,
    });
    const result = paperAttribution(source, [
      evidence("paper-p1", "paper:Abstract", PAPER),
      evidence("paper-p2", "paper:Methods", PAPER),
    ]);

    expect(result.paper.status).toBe("complete");
    expect(result.paper.researchQuestion).toBe(source.researchQuestion);
    expect(result.paper.conclusions).toEqual(source.conclusions);
    expect(result.paper.methods).toEqual(source.methods);
    expect(result.paper.data).toEqual(source.data);
    expect(result.paper.findings).toEqual(source.findings);
    expect(result.paper.firstAuthor).toBe("论文第一作者");
    expect(result.paper.correspondingAuthors).toEqual(["论文通讯作者"]);
    expect(result.paper.affiliations).toEqual(["示例大学"]);
    expect(result.paper.evidenceIds).toEqual(["paper-p1", "paper-p2"]);
    expect(result.paper.wechatCommentary).toEqual([]);
    expect(result.paper.vicbotCommentary).toEqual([]);
    expect(result.paper.briefText).toBeNull();
    expect(result.paper.briefGeneratedAt).toBeNull();
    expect(result.shared.status).toBe("unavailable");
    expect(result.shared.conclusions).toEqual([]);
    expect(result.shared.evidenceIds).toEqual([]);
    expect(result.shared.briefText).toBeNull();
    expect(result.mixed).toBe(false);
  });

  test("a WeChat-only reading is shared and never becomes paper", () => {
    const source = understanding({
      status: "complete",
      conclusions: [claim("公众号转述：论文称该方法可行。", "wechat-e1")],
      methods: [claim("公众号转述的方法。", "wechat-e1")],
      data: [dataset("公众号转述的数据", "wechat-e1")],
      findings: [claim("公众号转述的发现。", "wechat-e1")],
      wechatCommentary: [claim("公众号作者认为该方法值得推广。", "wechat-e1")],
      firstAuthor: "公众号作者",
      affiliations: ["公众号所属机构"],
      authorEvidenceIds: ["wechat-e1"],
      keywords: ["fMRI"],
      evidenceIds: ["wechat-e1"],
    });
    const result = paperAttribution(source, [evidence("wechat-e1", "wechat:body", WECHAT)]);

    expect(result.paper.status).toBe("unavailable");
    expect(result.paper.researchQuestion).toBeNull();
    expect(result.paper.conclusions).toEqual([]);
    expect(result.paper.methods).toEqual([]);
    expect(result.paper.data).toEqual([]);
    expect(result.paper.findings).toEqual([]);
    expect(result.paper.wechatCommentary).toEqual([]);
    expect(result.paper.firstAuthor).toBeNull();
    expect(result.paper.affiliations).toEqual([]);
    expect(result.paper.evidenceIds).toEqual([]);
    expect(result.paper.gaps.join(" ")).toMatch(/论文原文/);

    expect(result.shared.conclusions).toEqual(source.conclusions);
    expect(result.shared.methods).toEqual(source.methods);
    expect(result.shared.data).toEqual(source.data);
    expect(result.shared.findings).toEqual(source.findings);
    expect(result.shared.wechatCommentary).toEqual(source.wechatCommentary);
    expect(result.shared.firstAuthor).toBe("公众号作者");
    expect(result.shared.affiliations).toEqual(["公众号所属机构"]);
    expect(result.shared.evidenceIds).toEqual(["wechat-e1"]);
    expect(result.shared.status).toBe("partial");
    expect(result.shared.gaps.join(" ")).toMatch(/论文原文/);
    expect(result.mixed).toBe(false);
  });

  test("mixed citations move a claim to shared while paper-only claims stay", () => {
    const source = understanding({
      conclusions: [
        claim("论文原文结论。", "paper-p1"),
        claim("公众号结合原文的混合结论。", "paper-p1", "wechat-e1"),
        claim("公众号自己的转述。", "wechat-e1"),
      ],
      methods: [claim("论文方法。", "paper-p2")],
      data: [dataset("论文数据", "paper-p2"), dataset("混合数据", "paper-p2", "wechat-e1")],
      wechatCommentary: [claim("公众号观点：结果被夸大。", "wechat-e1")],
      firstAuthor: "混合来源作者",
      authorEvidenceIds: ["paper-p1", "wechat-e1"],
      evidenceIds: ["paper-p1", "paper-p2", "wechat-e1"],
    });
    const result = paperAttribution(source, [
      evidence("paper-p1", "paper:Abstract", PAPER),
      evidence("paper-p2", "paper:Methods", PAPER),
      evidence("wechat-e1", "wechat:body", WECHAT),
    ]);

    expect(result.paper.conclusions.map((item) => item.text)).toEqual(["论文原文结论。"]);
    expect(result.shared.conclusions.map((item) => item.text)).toEqual(["公众号结合原文的混合结论。", "公众号自己的转述。"]);
    expect(result.paper.methods).toEqual(source.methods);
    expect(result.paper.data.map((item) => item.name)).toEqual(["论文数据"]);
    expect(result.shared.data.map((item) => item.name)).toEqual(["混合数据"]);
    expect(result.paper.wechatCommentary).toEqual([]);
    expect(result.shared.wechatCommentary).toEqual(source.wechatCommentary);
    expect(result.paper.firstAuthor).toBeNull();
    expect(result.shared.firstAuthor).toBe("混合来源作者");
    expect(result.paper.evidenceIds).toEqual(["paper-p1", "paper-p2"]);
    expect(result.shared.evidenceIds).toEqual(["wechat-e1"]);
    expect(result.shared.gaps.join(" ")).toMatch(/混合证据/);
    expect(result.mixed).toBe(true);
  });

  test("a paper-prefixed WeChat link never counts as the original paper", () => {
    const source = understanding({
      conclusions: [claim("这是公众号转述，不是论文原文。", "paper-p1")],
      findings: [claim("带 paper 前缀的微信链接。", "paper-p1")],
      evidenceIds: ["paper-p1"],
    });
    const result = paperAttribution(source, [evidence("paper-p1", "paper:Abstract", WECHAT)]);

    expect(result.paper.status).toBe("unavailable");
    expect(result.paper.conclusions).toEqual([]);
    expect(result.paper.findings).toEqual([]);
    expect(result.paper.evidenceIds).toEqual([]);
    expect(result.shared.conclusions).toEqual(source.conclusions);
    expect(result.shared.findings).toEqual(source.findings);
    expect(result.shared.evidenceIds).toEqual(["paper-p1"]);
    expect(result.mixed).toBe(false);
  });

  test("a pdf suffix or a paper-like id alone is not paper provenance", () => {
    const source = understanding({
      conclusions: [
        claim("只有 PDF 后缀的正文。", "e1"),
        claim("只有 paper 编号、没有可核实来源。", "paper-p2"),
      ],
      evidenceIds: ["e1", "paper-p2"],
    });
    const result = paperAttribution(source, [
      evidence("e1", "body", "https://example.com/shared-note.pdf"),
      evidence("paper-p2", "paper:Abstract", ""),
    ]);

    expect(result.paper.status).toBe("unavailable");
    expect(result.paper.conclusions).toEqual([]);
    expect(result.shared.conclusions).toEqual(source.conclusions);
    expect(result.mixed).toBe(false);
  });

  test("academic sections on a real paper URL count as paper evidence without a paper prefix", () => {
    const source = understanding({
      researchQuestion: "研究问题？",
      researchQuestionEvidenceIds: ["e1"],
      conclusions: [claim("摘要结论。", "e1")],
      evidenceIds: ["e1"],
    });
    const result = paperAttribution(source, [evidence("e1", "Abstract", PAPER)]);

    expect(result.paper.researchQuestion).toBe("研究问题？");
    expect(result.paper.conclusions).toEqual(source.conclusions);
    expect(result.paper.evidenceIds).toEqual(["e1"]);
    expect(result.mixed).toBe(false);
  });

  test("the extractor's plain paper section identifies a short direct paper excerpt", () => {
    const source = understanding({
      conclusions: [claim("短论文摘录的结论。", "e1")],
      evidenceIds: ["e1"],
    });
    const result = paperAttribution(source, [evidence("e1", "paper", PAPER)]);

    expect(result.paper.conclusions).toEqual(source.conclusions);
    expect(result.paper.evidenceIds).toEqual(["e1"]);
    expect(result.mixed).toBe(false);
  });

  test("an unknown citation is shared, never paper", () => {
    const source = understanding({
      conclusions: [claim("引用了未知证据编号的结论。", "missing")],
      evidenceIds: ["missing"],
    });
    const result = paperAttribution(source, []);

    expect(result.paper.conclusions).toEqual([]);
    expect(result.paper.evidenceIds).toEqual([]);
    expect(result.shared.conclusions).toEqual(source.conclusions);
    expect(result.shared.evidenceIds).toEqual(["missing"]);
    expect(result.mixed).toBe(false);
  });

  test("a WeChat opinion that cites paper evidence remains shared commentary", () => {
    const source = understanding({
      conclusions: [claim("论文结论。", "paper-p1")],
      wechatCommentary: [claim("公众号引用论文后提出的观点。", "paper-p1")],
      evidenceIds: ["paper-p1"],
    });
    const result = paperAttribution(source, [evidence("paper-p1", "paper:Abstract", PAPER)]);

    expect(result.paper.conclusions).toEqual(source.conclusions);
    expect(result.paper.wechatCommentary).toEqual([]);
    expect(result.shared.wechatCommentary).toEqual(source.wechatCommentary);
    expect(result.shared.conclusions).toEqual([]);
    expect(result.mixed).toBe(true);
  });

  test("splitting leaves the supplied understanding and evidence unchanged", () => {
    const source = understanding({
      conclusions: [claim("论文结论。", "paper-p1")],
      wechatCommentary: [claim("公众号观点。", "wechat-e1")],
      evidenceIds: ["paper-p1", "wechat-e1"],
    });
    const items = [evidence("paper-p1", "paper:Abstract", PAPER), evidence("wechat-e1", "wechat:body", WECHAT)];
    const before = JSON.stringify({ source, items });

    paperAttribution(source, items);

    expect(JSON.stringify({ source, items })).toBe(before);
  });
});
