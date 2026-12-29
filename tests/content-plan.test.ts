import { describe, expect, test } from "bun:test";
import { emptyArticleRecord } from "../src/article-store";
import { contentFocusPrompt, contentFollowUp, contentPlanFor, contentPrimaryLabel, contentPrimaryOf, contentTagsOf, planContent, type ContentFollowUpAction, type ContentPrimary } from "../src/content-plan";
import type { ArticleRecord } from "../src/types";

const SOURCE_URL = "https://mp.weixin.qq.com/s/content-plan-test";

function article(title: string, body = ""): ArticleRecord {
  const record = emptyArticleRecord();
  record.metadata.title = title;
  record.content = {
    textChars: body.length,
    htmlChars: 0,
    excerpt: body.slice(0, 2400),
    truncated: false,
  };
  record.evidence = body
    ? [{ id: "e1", section: "body", text: body, sourceUrl: SOURCE_URL }]
    : [];
  return record;
}

function directPaper(title: string): ArticleRecord {
  const record = article(title, "Abstract\nWe report a controlled study of sleep and memory.");
  record.paper = {
    doi: "10.1038/s41586-026-00001-2",
    pmid: null,
    arxiv: null,
    title,
    authors: ["A. Author"],
    year: 2026,
    venue: "Nature",
    type: "pdf",
    url: "https://doi.org/10.1038/s41586-026-00001-2",
    volume: null,
    issue: null,
    pages: null,
    firstAuthor: "A. Author",
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
  };
  record.evidence = [{
    id: "e1",
    section: "paper",
    text: "Abstract\nWe report a controlled study of sleep and memory.",
    sourceUrl: "https://doi.org/10.1038/s41586-026-00001-2",
  }];
  return record;
}

describe("planContent", () => {
  test("uses direct paper metadata when the title carries no lexical signal", () => {
    const plan = planContent(directPaper("Precision functional imaging in infants"));
    expect(plan.primary).toBe("paper");
    expect(plan.searchPaper).toBe(true);
    expect(plan.prompt).toContain("论文核实 yes");
  });

  test("does not classify an article from title or body words", () => {
    const cases = [
      ["论文解读：一项关于睡眠与记忆的研究", "本文介绍发表在 Nature 的论文，并讨论其方法和局限。"],
      ["多文献综述与资源汇总", "逐篇比较 12 项研究，并汇总数据集、工具和链接。"],
      ["从零开始安装与配置 Bun 的教程", "步骤 1：安装；步骤 2：配置。"],
      ["2026年度基金项目申报通知", "截止时间为 2026 年 3 月 1 日。"],
      ["快讯：研究团队发布新模型", "记者报道了发布会和最新进展。"],
      ["京都三日旅行攻略", "包含行程、机票、酒店和景点预约。"],
      ["A systematic review and meta-analysis of sleep interventions", ""],
      ["A curated list of research tools", ""],
    ] as const;
    for (const [title, body] of cases) {
      const plan = planContent(article(title, body));
      expect(plan).toMatchObject({ primary: "general", tags: [], searchPaper: false });
    }
  });

  test("a stored model label is used as the structured decision", () => {
    const record = article("A practical walkthrough", "Steps for a routine task.");
    record.understanding = {
      ...record.understanding,
      contentPrimary: "tutorial",
      contentTags: ["resources"],
    };
    expect(planContent(record)).toMatchObject({ primary: "tutorial", tags: ["resources"], searchPaper: false });
  });

  test("an explicit bibliographic identifier is the structured paper signal", () => {
    const report = planContent(article("A short project update", "Reference DOI: 10.1038/s41586-026-00001-2"));
    expect(report.primary).toBe("paper");
    expect(report.searchPaper).toBe(true);
    expect(report.prompt).toContain("论文核实 yes");

    const plain = planContent(article("A short project update", "No identifier here."));
    expect(plain).toMatchObject({ primary: "general", searchPaper: false });
  });

  test("social evidence keeps a supplied paper from becoming a reading claim", () => {
    const record = directPaper("Precision functional imaging in infants");
    record.evidence = [{ ...record.evidence[0]!, section: "xhs:body" }];
    const plan = planContent(record);
    expect(plan.primary).toBe("general");
    expect(plan.searchPaper).toBe(false);
  });

  test("falls back to general for weak or unknown signals", () => {
    const plan = planContent(article("一些没有明确类别的文字", "这是一段普通说明，没有明显类型。"));
    expect(plan.primary).toBe("general");
    expect(plan.tags).toEqual([]);
    expect(plan.searchPaper).toBe(false);
  });

  test("is deterministic and does not mutate the record", () => {
    const record = article("论文解读：一项研究", "本文介绍论文的方法和结果。");
    const before = JSON.stringify(record);
    const first = planContent(record);
    const second = planContent(record);
    expect(second).toEqual(first);
    expect(JSON.stringify(record)).toBe(before);
  });

  test("prompt is bilingual, refuses belief inference, and covers every documented type", () => {
    const plan = planContent(article("论文解读：一项研究", "本文介绍论文的方法和结果。"));
    expect(plan.prompt).toContain("Do not infer");
    expect(plan.prompt).toContain("不推断作者");
    expect(plan.prompt).toContain("标签描述内容");
    for (const label of ["paper", "review", "resources", "tutorial", "notice", "news", "lifestyle", "travel", "opinion", "general"]) {
      expect(plan.prompt).toContain(`${label} /`);
    }
  });
});

describe("structured content plans", () => {
  test("contentPlanFor accepts model labels without classifying the text", () => {
    const plan = contentPlanFor("tutorial", ["resources", "tutorial", "general"], false);
    expect(plan).toMatchObject({ primary: "tutorial", tags: ["resources"], searchPaper: false });
    expect(plan.prompt).toContain("Record tool or product versions");
  });

  test("model revisions accept aliases and keep the primary out of the tag list", () => {
    expect(contentPrimaryOf("content-type: how-to")).toBe("tutorial");
    expect(contentPrimaryOf("announcement")).toBe("notice");
    expect(contentPrimaryOf("unknown value")).toBeNull();
    expect(contentTagsOf(["tutorial", "resources", "resources", "general", "other"], "tutorial")).toEqual(["resources"]);
    expect(contentTagsOf("paper, dataset/lifestyle", "general")).toEqual(["paper", "resources", "lifestyle"]);
    expect(contentPrimaryLabel("tutorial", "zh")).toBe("教程");
    expect(contentPrimaryLabel("unknown", "en")).toBe("General");
  });
});

describe("content follow-ups", () => {
  test("maps each content type to one bounded follow-up", () => {
    const expected: Array<[ContentPrimary, ContentFollowUpAction]> = [
      ["paper", "deep"],
      ["review", "compare"],
      ["resources", "resources"],
      ["tutorial", "steps"],
      ["notice", "deadline"],
      ["news", "timeline"],
      ["lifestyle", "practical"],
      ["travel", "itinerary"],
      ["opinion", "viewpoints"],
      ["general", "entities"],
    ];
    for (const [primary, action] of expected) expect(contentFollowUp(primary)).toBe(action);
  });

  test("follow-up choice never reads the content text", () => {
    expect(contentFollowUp("general", "这是一个公开数据集与数据下载入口。")).toBe("entities");
    expect(contentFollowUp("general", "普通说明")).toBe("entities");
  });

  test("focus prompts stay bounded, in the content type's own form, and never authorise an external action", () => {
    const zh = contentFocusPrompt("steps", "tutorial", "zh");
    expect(zh).toContain("整理可执行步骤");
    expect(zh).toContain("内容主类型：教程");
    expect(zh).toContain("不要创建日程");
    expect(zh).toContain("明确授权");
    const en = contentFocusPrompt("timeline", "news", "en");
    expect(en).toContain("Build a timeline");
    expect(en).toContain("Primary content type: News");
    expect(en).toContain("wait for explicit authorisation");
    expect(contentFocusPrompt(null, "general", "zh")).toContain("提取结构化要点");
  });
});
