import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { resetFlags } from "../src/flags";
import { saveSource } from "../src/library";
import { emptyArticleRecord } from "../src/article-store";
import { grantForContext, type Grant } from "../src/context/scope";
import { memoryEpoch } from "../src/knowledge/graph";
import { answerHostTurn } from "../src/answer/decide";
import { channelGrant, prepareSnapshot } from "../src/answer/store";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { planAnswer } from "../src/answer/plan";
import { librarySnapshotItem, readLibrary } from "../src/answer/library";
import { verifyAnswerDelivery } from "../src/answer/verify";
import { buildAnswerPresentation, renderAnswerPresentation } from "../src/answer/presentation";
import { renderPersonalAnswer } from "../src/answer/personal-display";
import { renderLibrary } from "../src/answer/render";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { AnswerLanguage, AnswerQueryPlan, AnswerSnapshot, SnapshotItem } from "../src/answer/types";
import type { SavedSource } from "../src/types";

/**
 * Delivery checks for mixed Chinese/English records.
 *
 * An answer's language is the language of its body, not of the titles, venues, notes or quotations
 * it reproduces. These fixtures use only synthetic records and an in-memory store: no model, network
 * or production data. The negative cases keep forged locators, misaligned numbers and a genuinely
 * wrong-language body refused.
 */

const actor = { scope: "standard" as const, device: "wecom-kf:alice" };

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-feedback-verify-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setMemoryEpochSource(null);
});

function channel(): Grant {
  return channelGrant(grantForContext(null, "full"), actor.device, actor.scope);
}

function personal(include: string[][]): PersonalQuery {
  return { operation: "history", scope: "all", combine: "any", include, exclude: [], activity: "any", kind: "any", ordinal: null };
}

function comparisonPlan(): AnswerQueryPlan {
  return planAnswer({
    intent: "research",
    original: "How do the methods of these papers differ?",
    subject: "these papers",
    terms: [],
    fields: ["methods"],
    objectScope: "recent-list",
    compare: true,
    requiresSynthesis: true,
    language: "en",
    now: Date.now(),
  });
}

/** One synthetic paper whose method is stored as source text, not as a model paraphrase. */
function paper(title: string, doi: string, method: string, options: { venue?: string; note?: string } = {}): SavedSource {
  const venue = options.venue ?? "中国科学";
  const note = options.note ?? "";
  const record = emptyArticleRecord();
  record.evidence = [{ id: "e1", section: "methods", sourceUrl: "https://example.org/paper", text: method }];
  record.understanding = {
    ...record.understanding,
    status: "complete",
    methods: [{ text: method, evidenceIds: ["e1"] }],
    evidenceIds: ["e1"],
    generatedAt: Date.now(),
  };
  return saveSource({
    url: `https://doi.org/${doi}`,
    title,
    doi,
    venue,
    note,
    articlePaper: {
      doi, title, authors: ["A"], year: 2024, venue, type: "article",
      pmid: null, arxiv: null, url: null, volume: null, issue: null, pages: null,
      firstAuthor: "A", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    },
    articleEvidence: record.evidence,
    articleUnderstanding: record.understanding,
    articleMemory: { status: "verified", key: `k-${doi}`, updatedAt: Date.now(), verifiedAt: Date.now(), queries: [], error: null },
    origin: "observed",
  }).item;
}

function snapshotOf(items: SnapshotItem[], language: AnswerLanguage, grant: Grant): AnswerSnapshot {
  return prepareSnapshot({
    intent: "reading-history",
    language,
    filter: "mixed-language delivery fixture",
    ordering: "fixture",
    grant,
    memoryEpoch: "0",
    total: items.length,
    matched: items.length,
    unit: "study",
    items,
    sourceStatus: [{ source: "library", status: "complete" }],
    now: Date.now(),
  });
}

/** A source-backed item: the version and scope match the current grant and store. */
function sourceItem(source: SavedSource, index: number, grant: Grant): SnapshotItem {
  const item = librarySnapshotItem(source, index);
  item.scope = grant.scopes[0] ?? "";
  item.version = String(source.updatedAt || source.createdAt);
  return item;
}

/** A manual item for a unit check that does not need a stored Library row. */
function manualItem(title: string, method: string, index: number): SnapshotItem {
  return {
    order: index,
    key: `source:${index}`,
    title,
    aliases: [],
    venue: "中国科学",
    year: 2024,
    identity: { kind: "title", value: title, verified: false },
    relevance: "direct",
    state: "current",
    activities: [{ kind: "saved", actor: "user", at: 1, evidenceId: `source:${index}`, coverage: "metadata" }],
    scope: "",
    version: "1",
    objectKind: "library",
    fields: { methods: { status: "sourced", basis: "quoted from the source", value: method, evidenceIds: [], citations: [] } },
  };
}

const LONG_METHOD_A =
  "使用睡眠剥夺范式与功能性磁共振成像研究健康成年人，并在整夜睡眠后测试陈述性记忆的提取表现，同时记录脑电与眼动指标以排除昼夜节律和睡眠质量的影响因素；研究进一步比较了不同睡眠时长条件下的行为表现、主观困倦程度以及任务难度对记忆巩固效应的影响，并对个体差异进行了分层分析，以检验结果在不同年龄和性别群体中的稳健性。";
const LONG_METHOD_B =
  "使用高密度脑电与自动分期方法研究慢波睡眠的时空分布，并对不同睡眠阶段的功率谱和相位耦合进行统计分析，以评估个体差异和测量稳定性；研究还比较了不同导联组合和分析参数下的分期一致性，并对伪影、觉醒和睡眠转换期的判定进行了敏感性分析，以检验主要结论是否依赖于特定的预处理流程。";

describe("the body language, not the quoted source language", () => {
  test("an English answer that quotes long Chinese methods is delivered with both citations", () => {
    const grant = channel();
    const snapshot = snapshotOf([manualItem("睡眠与记忆巩固", LONG_METHOD_A, 0), manualItem("睡眠分期与脑电", LONG_METHOD_B, 1)], "en", grant);
    const text = [
      "Checked field by field against the sources that finished (2 objects):",
      "",
      "Methods:",
      `- "睡眠与记忆巩固": ${LONG_METHOD_A} ([1])`,
      `- "睡眠分期与脑电": ${LONG_METHOD_B} ([2])`,
      "The records differ on this field.",
    ].join("\n");

    const result = verifyAnswerDelivery({
      text, language: "en", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true, requireCitations: true,
    });

    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checkedCitations).toEqual(["[1]", "[2]"]);
  });

  test("a Chinese answer that quotes English titles, venues and notes is not refused", () => {
    const grant = channel();
    const englishMethod = "Sleep deprivation and functional MRI were used in healthy adults; memory was tested after a full night.";
    const snapshot = snapshotOf([
      manualItem("Sleep and memory consolidation", englishMethod, 0),
      manualItem("Sleep staging with EEG", "High-density EEG was scored automatically across the night.", 1),
    ], "zh", grant);
    const text = [
      "两篇文献的方法不同。",
      `- 《Sleep and memory consolidation》记录：${englishMethod}（[1]）`,
      "- 《Sleep staging with EEG》：记录使用高密度脑电与自动分期（[2]）。",
    ].join("\n");

    const result = verifyAnswerDelivery({ text, language: "zh", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true, requireCitations: true });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.checkedCitations).toEqual(["[1]", "[2]"]);
  });

  test("a list heading cannot turn a year on the following line into a message id", () => {
    const grant = channel();
    const snapshot = snapshotOf([manualItem("睡眠与记忆巩固", LONG_METHOD_A, 0)], "zh", grant);
    const check = (text: string) => verifyAnswerDelivery({ text, language: "zh", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true, requireCitations: true });
    const list = "找到 1 条保存来源：\n[1] 《睡眠与记忆巩固》（论文；2024；你保存过）";
    expect(check(list).checkedCitations).toEqual(["[1]"]);
    expect(check(list).ok).toBeTrue();
    expect(check(`${list}\n来源：2024`).issues.map(i => i.code)).toContain("citation-unknown");
  });

  test("a genuinely wrong-language body is still refused in both directions", () => {
    const grant = channel();
    const snapshot = snapshotOf([manualItem("睡眠与记忆巩固", LONG_METHOD_A, 0)], "en", grant);
    const chineseBody = "这项研究比较了两组参与者，并在一段较长的时间内观察了多个行为指标的变化，结果显示主要结局在两组之间存在明显差异，作者据此认为干预可能有效，但仍需更多样本验证。";
    const english = verifyAnswerDelivery({ text: chineseBody, language: "en", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true });
    expect(english.issues.map((entry) => entry.code)).toContain("language-mismatch");
    const unbacked = verifyAnswerDelivery({ text: `Summary: “${chineseBody}”`, language: "en", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true });
    expect(unbacked.issues.map((entry) => entry.code)).toContain("language-mismatch");

    const englishBody = "This answer is entirely in English and does not follow the Chinese question or its records at all.";
    const chinese = verifyAnswerDelivery({ text: englishBody, language: "zh", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true });
    expect(chinese.issues.map((entry) => entry.code)).toContain("language-mismatch");
  });
});

describe("citation counts and numbers stay exact", () => {
  test("a repeated citation is checked once, not counted as a second source", () => {
    const grant = channel();
    const snapshot = snapshotOf([manualItem("睡眠与记忆巩固", LONG_METHOD_A, 0), manualItem("睡眠分期与脑电", LONG_METHOD_B, 1)], "zh", grant);
    const result = verifyAnswerDelivery({
      text: "第一条记录为睡眠剥夺 [1]，第二条为脑电分期 [2]，这里再次引用第一条 [1]。",
      language: "zh", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true, requireCitations: true,
    });
    expect(result.ok).toBe(true);
    expect(result.checkedCitations).toEqual(["[1]", "[2]"]);
  });

  test("a forged source and an out-of-range number are refused", () => {
    const grant = channel();
    const snapshot = snapshotOf([manualItem("睡眠与记忆巩固", LONG_METHOD_A, 0)], "zh", grant);

    const forged = verifyAnswerDelivery({
      text: "记录里写的是睡眠剥夺。 [1]（资料库 lib_missing）", language: "zh", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true,
    });
    expect(forged.ok).toBe(false);
    expect(forged.issues.map((entry) => entry.code)).toContain("citation-unknown");

    const outOfRange = verifyAnswerDelivery({
      text: "记录里写的是睡眠剥夺。 [2]", language: "zh", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true,
    });
    expect(outOfRange.ok).toBe(false);
    expect(outOfRange.issues.map((entry) => entry.code)).toContain("citation-unknown");
    expect(outOfRange.checkedCitations).toEqual(["[2]"]);
  });

  test("a 来源 line is a citation for the uncited check and is counted once", () => {
    const grant = channel();
    const source = paper("睡眠与记忆巩固", "10.1234/count", LONG_METHOD_A);
    const snapshot = snapshotOf([sourceItem(source, 0, grant)], "zh", grant);
    const text = `记录里写的是睡眠剥夺后的记忆变化。\n来源：资料库 ${source.id}`;

    const result = verifyAnswerDelivery({ text, language: "zh", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true, requireCitations: true });

    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checkedCitations).toEqual([`library:${source.id}`]);
  });

  test("the presentation keeps [1] and [2] aligned with the two rows and their source order", () => {
    const grant = channel();
    const first = paper("Sleep and 记忆：A mixed 研究", "10.1234/first", "The first source records sleep and memory.", { venue: "Journal of Sleep Research", note: "这篇混合语言笔记记录了睡眠与记忆的关系。" });
    const second = paper("睡眠分期 with EEG", "10.1234/second", "The second source records sleep staging.", { venue: "中国科学", note: "第二篇的中文笔记记录了睡眠分期的方法。" });
    const items = [sourceItem(first, 0, grant), sourceItem(second, 1, grant)];
    const snapshot = snapshotOf(items, "en", grant);

    const text = renderPersonalAnswer({
      query: { operation: "list", scope: "all", combine: "any", include: [], exclude: [], activity: "any", kind: "any", ordinal: null },
      language: "en",
      items,
      total: items.length,
      emptyLibrary: false,
      partial: false,
    });
    expect(text.indexOf("[1]")).toBeLessThan(text.indexOf("[2]"));
    expect(text).not.toContain(first.id);
    expect(text).not.toContain(second.id);

    const presentation = buildAnswerPresentation({ kind: "library", text, language: "en", items });
    expect(presentation.sources).toHaveLength(2);
    expect(presentation.sources.map((view) => view.target)).toEqual([first.id, second.id]);
    expect(presentation.sources[0]!.label).toContain("Sleep and 记忆");
    expect(presentation.sources[1]!.label).toContain("睡眠分期");

    const rendered = renderAnswerPresentation(presentation);
    expect(rendered).toContain(`[1] ${presentation.sources[0]!.label}`);
    expect(rendered).toContain(`[2] ${presentation.sources[1]!.label}`);
    const checked = verifyAnswerDelivery({
      text: rendered, language: "en", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true, requireCitations: true,
    });
    expect(checked.ok).toBe(true);
    expect(checked.checkedCitations).toEqual(["[1]", "[2]"]);
  });

  test("an ungrounded raw library row is not turned into a source number", () => {
    const grant = channel();
    const snapshot = snapshotOf([manualItem("睡眠与记忆巩固", LONG_METHOD_A, 0), manualItem("睡眠分期与脑电", LONG_METHOD_B, 1)], "zh", grant);
    const presentation = buildAnswerPresentation({
      kind: "list",
      language: "zh",
      items: snapshot.items,
      text: "方法记录 [1]。\n另见 资料库 lib_missing",
    });
    expect(presentation.body).toContain("[0]");
    expect(presentation.sources).toHaveLength(1);

    const checked = verifyAnswerDelivery({
      text: renderAnswerPresentation(presentation), language: "zh", grant, snapshot, memoryEpoch: "0", allowUnknownEpoch: true,
    });
    expect(checked.ok).toBe(false);
    expect(checked.issues.map((entry) => entry.code)).toContain("citation-unknown");
  });

  test("a library citation keeps the row's own position when an earlier row is a message", () => {
    const first = manualItem("对话记录", "", 0);
    first.key = "message:42";
    first.activities = [{ kind: "discussed", actor: "user", at: 1, evidenceId: "message:42", row: 42, coverage: "metadata" }];
    first.objectKind = "message";
    const second = manualItem("睡眠与记忆", LONG_METHOD_A, 1);
    second.activities = [{ kind: "saved", actor: "user", at: 2, evidenceId: "source:lib_z", sourceId: "lib_z", coverage: "metadata" }];

    const presentation = buildAnswerPresentation({
      kind: "list",
      language: "zh",
      items: [first, second],
      text: "1. 对话记录 — 消息 #42\n2. 睡眠与记忆 — 资料库 lib_z",
    });

    expect(presentation.body).toContain("消息 #42");
    expect(presentation.body).toContain("2. 睡眠与记忆 — [2]");
    expect(presentation.body).not.toContain("资料库 lib_z");
    expect(presentation.sources).toHaveLength(2);
    expect(presentation.sources[0]!.locator).toBe("message");
    expect(presentation.sources[1]!.target).toBe("lib_z");
    const rendered = renderAnswerPresentation(presentation);
    expect(rendered).toContain("[2] 资料库《睡眠与记忆》");
  });

  test("the Library list keeps 1 and 2 aligned through mixed-language cards and notes", () => {
    const grant = channel();
    const first = paper("Sleep and 睡眠记忆：A mixed 研究", "10.1234/lib-first", LONG_METHOD_A, {
      venue: "Journal of Sleep Research", note: "这篇混合语言笔记记录了睡眠与记忆的关系，并说明样本来自健康成年人。",
    });
    const second = paper("睡眠分期 with EEG", "10.1234/lib-second", LONG_METHOD_B, {
      venue: "中国科学", note: "第二篇的中文笔记记录了睡眠分期的方法与测量稳定性。",
    });

    const read = readLibrary("", grant, { language: "en", memoryEpoch: "0" });
    expect(read.items).toHaveLength(2);
    const text = renderLibrary(read, "en", "");
    expect(text).toMatch(/(?:^|\n)1\. /u);
    expect(text).toMatch(/(?:^|\n)2\. /u);

    const presentation = buildAnswerPresentation({ kind: "library", text, language: "en", snapshot: read.snapshot });
    expect(presentation.body).not.toContain(first.id);
    expect(presentation.body).not.toContain(second.id);
    expect(presentation.sources).toHaveLength(2);
    expect(presentation.sources.map((view) => view.target).sort()).toEqual([first.id, second.id].sort());
    expect(presentation.sources.some((view) => view.label.includes("Sleep and 睡眠记忆"))).toBe(true);
    expect(presentation.sources.some((view) => view.label.includes("睡眠分期 with EEG"))).toBe(true);

    const rendered = renderAnswerPresentation(presentation);
    const checked = verifyAnswerDelivery({
      text: rendered, language: "en", grant, snapshot: read.snapshot, memoryEpoch: "0",
      allowUnknownEpoch: true, requireCitations: true,
    });
    expect(checked.ok).toBe(true);
    expect(checked.checkedCitations).toEqual(["[1]", "[2]"]);
  });
});

describe("the production comparison path", () => {
  test("an English question over Chinese papers reaches the reader instead of a language fallback", () => {
    paper("Sleep and 睡眠记忆：A mixed 研究", "10.1234/a", LONG_METHOD_A, { note: "第一篇的中文笔记：睡眠剥夺与记忆巩固相关。" });
    paper("睡眠分期 with EEG", "10.1234/b", LONG_METHOD_B, { note: "第二篇的中文笔记：高密度脑电用于睡眠分期。" });
    const grant = channel();

    const listed = answerHostTurn({
      text: "What papers have I read about sleep", language: "en", grant,
      memoryEpoch: String(memoryEpoch()),
      question: { kind: "personal", query: personal([["睡眠"]]), subject: "sleep" },
    });
    expect(listed).toBeDefined();
    expect(listed!.verification?.ok).toBe(true);

    const answer = answerHostTurn({
      text: "How do the methods of these papers differ?", language: "en", grant,
      memoryEpoch: String(memoryEpoch()),
      plan: comparisonPlan(),
    });
    expect(answer).toBeDefined();
    expect(answer!.verification?.ok).toBe(true);
    expect(answer!.verification?.issues.map((entry) => entry.code)).not.toContain("language-mismatch");
    expect(answer!.verification?.checkedCitations).toEqual(["[1]", "[2]"]);
    expect(answer!.reply).toContain("睡眠记忆");
    expect(answer!.reply).toContain("睡眠分期 with EEG");
    expect(answer!.reply).toContain("Sources");
    expect(answer!.presentation?.sources).toHaveLength(2);
    expect(answer!.reply).not.toContain("未通过交付核验");
  });
});
