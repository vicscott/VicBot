import { describe, expect, test } from "bun:test";
import { emptyArticleRecord } from "../src/article-store";
import { contentPreview } from "../src/content-preview";
import type { ArticleEvidence, ArticleRecord } from "../src/types";

const wechatUrl = "https://mp.weixin.qq.com/s/content-preview-test";

function excerpt(id: string, section: string, text: string): ArticleEvidence {
  return { id, section, text, sourceUrl: wechatUrl };
}

function article(...items: ArticleEvidence[]): ArticleRecord {
  const record = emptyArticleRecord();
  record.metadata.title = "A WeChat article title";
  record.metadata.accountName = "Example account";
  record.content.excerpt = "A fallback body that is not saved evidence.";
  record.evidence = items;
  return record;
}

function bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

describe("contentPreview", () => {
  test("returns null when there is no original WeChat evidence", () => {
    expect(contentPreview(article(), "general", "zh")).toBeNull();
    expect(contentPreview(article(excerpt("paper-p1", "paper:results", "The linked paper reports a result.")), "paper", "zh")).toBeNull();
    expect(contentPreview(article(excerpt("paper", "paper", "A linked paper section without a prefix.")), "paper", "zh")).toBeNull();
  });

  test("returns null when every original excerpt is promotional", () => {
    const record = article(excerpt("wechat-e1", "wechat:body", "点击上方蓝字关注我们，获取更多资讯。扫码加入读者群。"));
    expect(contentPreview(record, "general", "zh")).toBeNull();
  });

  test("uses only WeChat evidence and labels it as unverified source excerpts", () => {
    const record = article(
      excerpt("wechat-e1", "wechat:body", "研究发现，规律运动能改善睡眠质量。"),
      excerpt("paper-p1", "paper:results", "THE PAPER RESULTS MUST NOT APPEAR."),
    );

    const zh = contentPreview(record, "paper", "zh");
    expect(zh).not.toBeNull();
    expect(zh).toContain("原文摘录");
    expect(zh).toContain("未经核实");
    expect(zh).toContain("不是研究结论");
    expect(zh).toContain("规律运动");
    expect(zh).not.toContain("THE PAPER RESULTS");

    const en = contentPreview(record, "paper", "en");
    expect(en).not.toBeNull();
    expect(en).toContain("source excerpts");
    expect(en).toContain("not verified research");
    expect(en).not.toContain("THE PAPER RESULTS");
  });

  test("does not use the fallback body or generated understanding as evidence", () => {
    const record = article(excerpt("wechat-e1", "wechat:body", "原文证据显示，参与者完成了两次测试。"));
    record.content.excerpt = "EXCERPT MUST NOT APPEAR";
    record.understanding.conclusions = [{ text: "GENERATED CONCLUSION MUST NOT APPEAR", evidenceIds: [] }];

    const preview = contentPreview(record, "paper", "zh");
    expect(preview).not.toBeNull();
    expect(preview).toContain("参与者完成了两次测试");
    expect(preview).not.toContain("EXCERPT MUST NOT APPEAR");
    expect(preview).not.toContain("GENERATED CONCLUSION MUST NOT APPEAR");
  });

  test("skips promotional and boilerplate passages while keeping the main point", () => {
    const record = article(
      excerpt("wechat-e1", "wechat:body", "点击上方蓝字关注我们，获取更多资讯。研究发现，规律运动能改善睡眠质量。扫码加入读者群。"),
      excerpt("wechat-e2", "wechat:推荐阅读", "往期精彩：另一篇文章声称 THIS IS PROMO."),
      excerpt("wechat-e3", "wechat:body", "编辑：小编"),
    );

    const preview = contentPreview(record, "paper", "zh");
    expect(preview).not.toBeNull();
    expect(preview).toContain("规律运动");
    expect(preview).not.toContain("点击上方");
    expect(preview).not.toContain("扫码");
    expect(preview).not.toContain("往期精彩");
    expect(preview).not.toContain("THIS IS PROMO");
    expect(preview).not.toContain("编辑：");
  });

  const cases: Array<{ primary: string; text: string; cue: string }> = [
    { primary: "paper", text: "方法：本研究纳入 120 名参与者，采用随机对照试验。", cue: "方法" },
    { primary: "review", text: "本综述纳入 30 项研究，比较了两种干预的效果。", cue: "比较" },
    { primary: "resources", text: "该资源提供免费数据集下载，需注册账号。", cue: "资源" },
    { primary: "tutorial", text: "首先安装依赖，然后运行脚本。注意版本要求。", cue: "步骤" },
    { primary: "notice", text: "报名截止日期为 2026 年 3 月 1 日，申请材料包括简历。", cue: "截止" },
    { primary: "news", text: "据新华社报道，政策于周一发布。", cue: "来源" },
    { primary: "lifestyle", text: "人均消费 80 元，地点在市中心，建议提前预约。", cue: "费用" },
    { primary: "travel", text: "门票 50 元，可乘地铁到达，建议提前预约。", cue: "费用" },
    { primary: "opinion", text: "我认为这项变化值得关注，因为作者亲身经历过类似情况。", cue: "观点" },
    { primary: "general", text: "重点是三项事实：研究结果稳定，样本量充足。", cue: "要点" },
  ];

  for (const item of cases) {
    test(`surfaces a ${item.primary} cue`, () => {
      const preview = contentPreview(article(excerpt("wechat-e1", "wechat:body", item.text)), item.primary, "zh");
      expect(preview).not.toBeNull();
      expect(preview).toContain(item.cue);
    });
  }

  test("prioritizes substantive findings and limitations over setup prose", () => {
    const record = article(
      excerpt("wechat-e1", "wechat:body", "这篇文章介绍了一些背景信息，阅读大约需要五分钟。"),
      excerpt("wechat-e2", "wechat:body", "研究纳入 120 名参与者，随机分为两组。"),
      excerpt("wechat-e3", "wechat:body", "结果显示，干预组睡眠质量显著改善，效应量为 0.6。"),
      excerpt("wechat-e4", "wechat:body", "作者同时指出，样本量较小，结论仍需更多研究验证。"),
    );

    const preview = contentPreview(record, "paper", "zh");
    expect(preview).not.toBeNull();
    expect(preview).toContain("120 名参与者");
    expect(preview).toContain("显著改善");
    expect(preview).toContain("样本量较小");
  });

  test("keeps the preview within 1200 UTF-8 bytes at a character boundary", () => {
    const longZh = Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 项研究结果显示，第 ${index + 1} 组参与者在睡眠质量、注意力、情绪、日常功能、压力水平和生活质量等多项指标上均有显著改善，效应量为 0.${index + 1}，且耐受性良好，未报告严重不良事件。`).join("");
    const zh = contentPreview(article(excerpt("wechat-e1", "wechat:body", longZh)), "paper", "zh");
    expect(zh).not.toBeNull();
    expect(bytes(zh!)).toBeLessThanOrEqual(1200);
    expect(Buffer.from(zh!, "utf8").toString("utf8")).toBe(zh!);
    expect(zh!.endsWith("…")).toBe(true);

    const en = contentPreview(article(excerpt("wechat-e1", "wechat:body", "The results show that sleep quality improved. ".repeat(80))), "paper", "en");
    expect(en).not.toBeNull();
    expect(bytes(en!)).toBeLessThanOrEqual(1200);
    expect(Buffer.from(en!, "utf8").toString("utf8")).toBe(en!);
  });

  test("falls back to the general cue set for an unknown primary", () => {
    const preview = contentPreview(article(excerpt("wechat-e1", "wechat:body", "重点是这项事实。")), "not-a-known-primary", "zh");
    expect(preview).not.toBeNull();
    expect(preview).toContain("要点");
  });
});
