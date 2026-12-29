import { describe, expect, test } from "bun:test";
import {
  buildSynthesisBrief,
  buildSynthesisSources,
  renderHistory,
  renderLibrary,
  renderSnapshotList,
  type AnswerCardResolver,
} from "../src/answer/render";
import { recommendationItems } from "../src/answer/recommendations";
import type { AnswerItem, AnswerRead, AnswerSnapshot, SnapshotItem } from "../src/answer/types";
import type { ThreadRow } from "../src/types";

/**
 * The shapes a recent Library, topic and reading-history answer must keep.
 *
 * The renderer does not renumber a snapshot: grouping is a reading aid, while "open source 3" and
 * "these 7" still resolve against the frozen order. These fixtures therefore assert both the
 * visible groups and the numbers, links, summaries and caveats that make the list checkable.
 */

function item(overrides: Partial<AnswerItem> = {}): AnswerItem {
  return {
    key: "doi:10.1234/sleep",
    title: "睡眠与记忆巩固",
    aliases: [],
    venue: "Cell",
    year: 2024,
    identity: { kind: "doi", value: "10.1234/sleep", verified: true },
    relevance: "direct",
    relevanceBasis: ["title shares 1 term(s)"],
    activities: [{
      kind: "saved",
      actor: "user",
      at: 1,
      evidenceId: "source:a",
      sourceId: "a",
      url: "https://example.org/sleep-a",
      coverage: "metadata",
    }],
    state: "current",
    recommendationOnly: false,
    ...overrides,
  };
}

function snapshot(overrides: Partial<AnswerSnapshot> = {}): AnswerSnapshot {
  return {
    id: "snapshot-1",
    at: 0,
    expiresAt: 0,
    intent: "reading-history",
    language: "zh",
    filter: "",
    ordering: "direct-first",
    scopes: [],
    permissionDigest: "",
    memoryEpoch: "",
    total: 0,
    matched: 0,
    unit: "study",
    items: [],
    sourceStatus: [],
    ...overrides,
  };
}

function readOf(items: AnswerItem[], recommendations: AnswerItem[] = [], overrides: Partial<AnswerRead> = {}): AnswerRead {
  return {
    items,
    recommendations,
    total: items.length + recommendations.length,
    matched: items.length,
    unit: "study",
    sourceStatus: [{ source: "messages", status: "complete" }, { source: "library", status: "complete" }],
    snapshot: snapshot({ filter: "我之前看过哪些关于睡眠的研究", total: items.length + recommendations.length }),
    all: [],
    ...overrides,
  };
}

const cards: AnswerCardResolver = (value) => {
  switch (value.title) {
    case "睡眠与记忆巩固":
      return { topics: ["睡眠", "记忆"], summary: "睡眠剥夺后记忆提取下降。", kind: "论文", brief: "睡眠与记忆巩固 · Cell 2024" };
    case "睡眠分期与脑电":
      return { topics: ["睡眠"], summary: "睡眠分期依赖脑电特征。", kind: "论文", brief: "睡眠分期与脑电 · Nature 2024" };
    case "泛基因组组装与比较":
      return { topics: ["泛基因组"], summary: "比较多个组装图谱。", kind: "论文", brief: "泛基因组组装与比较" };
    default:
      return null;
  }
};

function sourceItem(title: string, id: string, url: string, overrides: Partial<AnswerItem> = {}): AnswerItem {
  return item({
    key: `source:${id}`,
    title,
    identity: { kind: "url", value: url, verified: true },
    activities: [{
      kind: "saved",
      actor: "user",
      at: 1,
      evidenceId: `source:${id}`,
      sourceId: id,
      url,
      coverage: "metadata",
    }],
    ...overrides,
  });
}

describe("a grouped recent Library keeps its snapshot numbers", () => {
  const recent = readOf([
    sourceItem("睡眠与记忆巩固", "a", "https://example.org/sleep-a"),
    sourceItem("泛基因组组装与比较", "b", "https://example.org/genome-b", { venue: null, year: null }),
    sourceItem("睡眠分期与脑电", "c", "https://example.org/sleep-c"),
  ], [], {
    total: 3,
    matched: 3,
    unit: "source",
    snapshot: snapshot({ intent: "library-list", filter: "", total: 3, matched: 3, unit: "source" }),
  });

  test("groups by topic without renumbering, and keeps a link and a grounded summary on every row", () => {
    const text = renderLibrary(recent, "zh", "", { card: cards });
    expect(text).toContain("资料库共 3 条（按主题分组）：");
    expect(text).toContain("【睡眠】");
    expect(text).toContain("【泛基因组】");
    // The second item is still number 2 even though its topic group is printed after the sleep group.
    expect(text).toMatch(/(?:^|\n)1\. 睡眠与记忆巩固/);
    expect(text).toMatch(/(?:^|\n)2\. 泛基因组组装与比较/);
    expect(text).toMatch(/(?:^|\n)3\. 睡眠分期与脑电/);
    expect(text).toContain("https://example.org/sleep-a");
    expect(text).toContain("https://example.org/genome-b");
    expect(text).toContain("摘要：睡眠剥夺后记忆提取下降。");
    expect(text).toContain("主题：睡眠、记忆");
    // A saved source is not a reading, and a summary is not the full text.
    expect(text).toContain("保存记录不代表你已读过");
    expect(text).toContain("不是全文结论");
  });

  test("the English form is grouped and states the same caveat", () => {
    const text = renderLibrary(recent, "en", "", { card: cards });
    expect(text).toContain("(grouped by topic)");
    expect(text).toContain("[睡眠]");
    expect(text).toContain("Summary: ");
    expect(text).toContain("Note: a saved record is not a reading");
    expect(text).toContain("not the full text");
  });

  test("a filtered zero keeps the total and offers the same view", () => {
    const text = renderLibrary({ ...recent, items: [], matched: 0 }, "zh", "量子计算", { card: cards });
    expect(text).toContain("资料库共 3 条");
    expect(text).toContain("匹配 0 条");
    expect(text).toContain("这 3 条是哪些");
  });
});

describe("a grouped reading-history answer keeps relevance and order", () => {
  const direct = sourceItem("睡眠与记忆巩固", "a", "https://example.org/sleep-a");
  const indirect = item({
    key: "message:42",
    title: "睡眠分期与脑电",
    identity: { kind: "title", value: "睡眠分期与脑电", verified: false },
    relevance: "indirect",
    relevanceBasis: ["record shares 2 term(s)"],
    activities: [{
      kind: "discussed",
      actor: "user",
      at: 2,
      evidenceId: "message:42",
      row: 42,
      coverage: "metadata",
    }],
  });
  const recommendation = {
    ...item({
      key: "message:61",
      title: "Smith et al., Cell 2023：睡眠与记忆巩固",
      venue: "Cell",
      year: 2023,
      aliases: [],
      identity: { kind: "title", value: "smith et al., cell 2023：睡眠与记忆巩固", verified: false },
      relevance: "recommendation",
      relevanceBasis: ["listed in an earlier recommendation"],
      activities: [{
        kind: "recommended" as const,
        actor: "vicbot" as const,
        at: 3,
        evidenceId: "message:61",
        row: 61,
        coverage: "metadata" as const,
      }],
      recommendationOnly: true,
    }),
  };
  const read = readOf([direct, indirect], [recommendation], { total: 3, matched: 2 });

  test("direct, indirect and recommendation remain separate runs with continuous numbers", () => {
    const text = renderHistory(read, "zh", { card: cards });
    const numbered = text.split("\n").filter((line) => /^\d+\./.test(line));
    expect(numbered.map((line) => line.split(".")[0])).toEqual(["1", "2", "3"]);
    expect(text).toContain("我找到 1 项与你问的主题直接相关的记录：");
    expect(text).toContain("另有背景或间接相关的记录：");
    expect(text).toContain("正文命中 2 个词");
    expect(text).toContain("此前的推荐（推荐不等于你读过）：");
    expect(text).toContain("https://example.org/sleep-a");
    expect(text).toContain("摘要：睡眠剥夺后记忆提取下降。");
    expect(text).toContain("不等于你本人已读");
    expect(text).not.toContain("依据：");
  });

  test("the English form names the roles and the evidence limit", () => {
    const text = renderHistory(read, "en", { card: cards });
    expect(text).toContain("I found 1 record");
    expect(text).toContain("Related applications and background:");
    expect(text).toContain("Earlier recommendations (a recommendation is not a reading):");
    expect(text).toContain("Note: saving, forwarding, discussing or a bot read is not personal reading");
  });

  test("a zero result names the finished scope instead of inventing a history", () => {
    const text = renderHistory(readOf([], []), "zh", { card: cards });
    expect(text).toContain("没有找到能确认你看过的记录");
  });
});

describe("a snapshot list is printed in its frozen order", () => {
  function snapItem(order: number, title: string, sourceId: string, relevance: SnapshotItem["relevance"] = "direct"): SnapshotItem {
    return {
      order,
      key: `source:${sourceId}`,
      title,
      aliases: [],
      venue: "Cell",
      year: 2024,
      identity: { kind: "url", value: `https://example.org/${sourceId}`, verified: true },
      relevance,
      state: "current",
      activities: [{
        kind: "saved",
        actor: "user",
        at: 1,
        evidenceId: `source:${sourceId}`,
        sourceId,
        url: `https://example.org/${sourceId}`,
        coverage: "metadata",
      }],
      scope: "personal",
      version: "1",
      objectKind: "library",
    };
  }

  test("numbers, links and the recommendation caveat survive", () => {
    const text = renderSnapshotList([
      snapItem(0, "睡眠与记忆巩固", "a"),
      snapItem(1, "Smith et al., Cell 2023：睡眠与记忆巩固", "b", "recommendation"),
    ], "zh", 2);
    expect(text).toContain("这 2 条是：");
    expect(text).toMatch(/(?:^|\n)1\. 睡眠与记忆巩固/);
    expect(text).toMatch(/(?:^|\n)2\. Smith et al\., Cell 2023：睡眠与记忆巩固.*（推荐，不等于已读）/);
    expect(text).toContain("https://example.org/a");
  });
});

describe("a synthesis brief keeps the record's grounding", () => {
  const read = readOf([
    sourceItem("睡眠与记忆巩固", "a", "https://example.org/sleep-a"),
    item({
      key: "message:42",
      title: "睡眠分期与脑电",
      relevance: "indirect",
      relevanceBasis: ["record shares 2 term(s)"],
      identity: { kind: "title", value: "睡眠分期与脑电", verified: false },
      activities: [{
        kind: "bot-read",
        actor: "vicbot",
        at: 2,
        evidenceId: "message:42",
        row: 42,
        coverage: "abstract",
        quote: "睡眠分期依赖脑电特征。",
      }],
    }),
  ]);

  test("the brief separates roles, names coverage and forbids upgrading it to full text", () => {
    const brief = buildSynthesisBrief(read, "比较这些论文的方法", "zh", { card: cards });
    expect(brief).toContain("问题：比较这些论文的方法");
    expect(brief).toContain("直接相关：");
    expect(brief).toContain("间接相关或仅作背景：");
    expect(brief).toContain('"number":1');
    expect(brief).toContain('"coverage":"abstract"');
    expect(brief).toContain("不能称为全文结论");
    expect(brief).toContain("不能证明本人已读");
  });

  test("the numbered source list keeps the same order and adds openable links", () => {
    const sources = buildSynthesisSources(read, "zh");
    expect(sources).toContain("[1] 睡眠与记忆巩固");
    expect(sources).toContain("https://example.org/sleep-a");
    expect(sources).toContain("资料库 a");
  });
});

describe("recommendations are reread across every explicit section", () => {
  function row(text: string): ThreadRow {
    return {
      id: 7,
      ts: 1_700_000_000_000,
      author: "host",
      kind: "report",
      text,
      taskId: null,
      cardId: null,
      pointer: null,
      delivery: "sent",
    };
  }

  test("two explicit sections are read in order, and a repeated entry is one recommendation", () => {
    const items = recommendationItems(row([
      "推荐以下几篇：",
      "- Smith et al., Cell 2023：睡眠与记忆巩固",
      "",
      "## 方法",
      "- 使用睡眠剥夺范式。",
      "",
      "建议阅读：",
      "- Lee et al., Nature 2024：睡眠分期与脑电",
      "- Smith et al., Cell 2023：睡眠与记忆巩固",
    ].join("\n")), null, { include: [], pure: true });
    expect(items.map((value) => value.title)).toEqual([
      "Smith et al., Cell 2023：睡眠与记忆巩固",
      "Lee et al., Nature 2024：睡眠分期与脑电",
    ]);
  });

  test("a fenced example is not a recommendation", () => {
    const items = recommendationItems(row([
      "推荐阅读：",
      "```",
      "- Smith et al., Cell 2023：睡眠与记忆巩固",
      "```",
    ].join("\n")), null, { include: [], pure: true });
    expect(items).toHaveLength(0);
  });

  test("a venue and year in parentheses still fill the catalog", () => {
    const items = recommendationItems(row("推荐阅读：\n- Smith et al., Cell (2023)：睡眠与记忆巩固"), null, { include: [], pure: true });
    expect(items[0]?.venue).toBe("Cell");
    expect(items[0]?.year).toBe(2023);
  });
});
