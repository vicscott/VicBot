import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadRow } from "../src/types";
import { Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { resetFlags } from "../src/flags";
import { saveSource } from "../src/library";
import { grantForContext } from "../src/context/scope";
import { answerHostTurn } from "../src/answer/decide";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { recommendationItems } from "../src/answer/recommendations";
import { renderHistory } from "../src/answer/render";
import { assessSynthesisNeed } from "../src/answer/sufficiency";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { AnswerItem, AnswerRead, AnswerSnapshot } from "../src/answer/types";

/**
 * The answer decision around lists: a report is not a recommendation, a recommendation is not a
 * reading, and only a real conflict is handed to a model. Synthetic rows and sources only.
 */

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-answer-decisions-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setMemoryEpochSource(null);
});

function hostRow(text: string, id = 7): ThreadRow {
  return {
    id,
    ts: 1_700_000_000_000,
    author: "host",
    kind: "report",
    text,
    taskId: "task-1",
    cardId: null,
    pointer: null,
    delivery: "sent",
  };
}

function readingItem(overrides: Partial<AnswerItem> = {}): AnswerItem {
  return {
    key: "doi:10.1234/sleep",
    title: "睡眠与记忆巩固",
    aliases: [],
    venue: "Cell",
    year: 2023,
    identity: { kind: "doi", value: "10.1234/sleep", verified: true },
    relevance: "direct",
    relevanceBasis: ["title shares 1 term(s)"],
    activities: [{
      kind: "saved",
      actor: "user",
      at: 1,
      evidenceId: "source:sleep",
      sourceId: "sleep",
      coverage: "metadata",
    }],
    state: "current",
    recommendationOnly: false,
    ...overrides,
  };
}

function emptySnapshot(): AnswerSnapshot {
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
  };
}

function personal(include: string[][], overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "history",
    scope: "all",
    combine: "any",
    include,
    exclude: [],
    activity: "any",
    kind: "any",
    ordinal: null,
    ...overrides,
  };
}

test("a multi-section report with years and DOIs in its evidence fields is not a recommendation", () => {
  const row = hostRow([
    "## 证据",
    "- 2023 年队列研究（DOI: 10.1234/evidence-a）报告了睡眠与记忆的关联。",
    "- 2022 年重复分析（DOI: 10.1234/evidence-b）没有复现该结果。",
    "## 结论",
    "- 仍需更多样本。",
  ].join("\n"));
  expect(recommendationItems(row, null, { include: [["睡眠"]], pure: false })).toHaveLength(0);
});

test("a recommendation heading cannot turn report labels or advice into papers", () => {
  const row = hostRow("推荐阅读：\n- **第一单位**：2026 年待核实\n- 注意核查论文的来源\n- **Smith et al., Cell 2026**：睡眠与记忆");
  expect(recommendationItems(row, null, { include: [], pure: true }).map(item => item.title)).toEqual(["Smith et al., Cell 2026：睡眠与记忆"]);
});

test("only the explicit recommendation section is read, and entries outside the topic are dropped", () => {
  const row = hostRow([
    "## 证据",
    "- 2023 年队列研究（DOI: 10.1234/evidence-a）报告了睡眠与记忆的关联。",
    "",
    "推荐以下几篇：",
    "- Smith et al., Cell 2023：睡眠与记忆巩固",
    "- Doe et al., Nature 2022：量子计算纠错",
    "",
    "## 结论",
    "- 以上只是建议。",
  ].join("\n"));
  const items = recommendationItems(row, null, { include: [["睡眠"]], pure: false });
  expect(items).toHaveLength(1);
  expect(items[0]!.title).toContain("睡眠");
  expect(items[0]!.title).not.toContain("量子计算");
  expect(items[0]!.venue).toBe("Cell");
  expect(items[0]!.year).toBe(2023);
  expect(items[0]!.recommendationOnly).toBe(true);
  expect(items[0]!.activities[0]!.kind).toBe("recommended");
  expect(items[0]!.activities[0]!.row).toBe(row.id);
});

test("a pure recommendation question returns the whole explicit list", () => {
  const row = hostRow("推荐以下几篇：\n- Smith et al., Cell 2023：睡眠与记忆巩固\n- Doe et al., Nature 2022：量子计算纠错");
  const items = recommendationItems(row, null, { include: [], pure: true });
  expect(items.map((item) => item.title)).toEqual([
    "Smith et al., Cell 2023：睡眠与记忆巩固",
    "Doe et al., Nature 2022：量子计算纠错",
  ]);
});

test("a DOI in a recommended entry is a verified identity", () => {
  const row = hostRow("推荐阅读：\n- Smith et al., Cell 2023：睡眠与记忆巩固 https://doi.org/10.1234/sleep.2023");
  const [item] = recommendationItems(row, null, { include: [["睡眠"]], pure: false });
  expect(item?.identity).toEqual({ kind: "doi", value: "10.1234/sleep.2023", verified: true });
  expect(item?.title).not.toContain("https://");
});

test("the rendered answer lists papers and keeps recommendations separate without a citation dump", () => {
  const recommendation = recommendationItems(
    hostRow("推荐以下几篇：\n- Smith et al., Cell 2023：睡眠与记忆巩固"),
    null,
    { include: [["睡眠"]], pure: false },
  )[0]!;
  const read: AnswerRead = {
    items: [readingItem()],
    recommendations: [recommendation],
    total: 2,
    matched: 1,
    unit: "study",
    sourceStatus: [{ source: "messages", status: "complete" }, { source: "library", status: "complete" }],
    snapshot: emptySnapshot(),
    all: [],
  };
  const text = renderHistory(read, "zh");
  expect(text).toContain("睡眠与记忆巩固");
  expect(text).toContain("Cell");
  expect(text).toContain("资料库 sleep");
  expect(text).toContain("你保存过");
  expect(text).toContain("推荐不等于你读过");
  expect(text).not.toContain("依据：");
  expect(text).not.toContain("？");
  expect(text).not.toMatch(/要我|还记得/);
});

test("a list of reliable, distinct papers answers directly with no synthesis brief", () => {
  saveSource({ url: "https://example.org/sleep-a", title: "睡眠与记忆巩固", doi: "10.1234/a", origin: "manual" });
  saveSource({ url: "https://example.org/sleep-b", title: "睡眠分期与脑电", doi: "10.1234/b", origin: "manual" });
  const answer = answerHostTurn({
    text: "我之前看过哪些关于睡眠的研究",
    grant: grantForContext(null, "full"),
    question: { kind: "personal", query: personal([["睡眠"]]), subject: "睡眠" },
  })!;
  expect(answer.reply).toContain("睡眠与记忆巩固");
  expect(answer.reply).toContain("睡眠分期与脑电");
  expect(answer.synthesis).toBeUndefined();
});

test("the same title with different DOIs carries a synthesis brief limited to read evidence", () => {
  saveSource({ url: "https://example.org/sleep-a", title: "睡眠与记忆巩固", doi: "10.1234/a", origin: "manual" });
  saveSource({ url: "https://example.org/sleep-b", title: "睡眠与记忆巩固", doi: "10.1234/b", origin: "manual" });
  const answer = answerHostTurn({
    text: "我之前看过哪些关于睡眠的研究",
    grant: grantForContext(null, "full"),
    question: { kind: "personal", query: personal([["睡眠"]]), subject: "睡眠" },
  })!;
  expect(answer.reply).toContain("睡眠与记忆巩固");
  expect(answer.synthesis).toBeDefined();
  expect(answer.synthesis!.brief).toContain("问题：我之前看过哪些关于睡眠的研究");
  expect(answer.synthesis!.brief).toContain("睡眠与记忆巩固");
  expect(answer.synthesis!.sources).toContain("资料库");
});

test("a no-result answer is direct and never sent to a model", () => {
  const answer = answerHostTurn({
    text: "我之前看过哪些关于量子计算的研究",
    grant: grantForContext(null, "full"),
    question: { kind: "personal", query: personal([["量子计算"]]), subject: "量子计算" },
  })!;
  expect(answer.reply).toContain("没有找到");
  expect(answer.synthesis).toBeUndefined();
});

test("conflicting years for one verified identity are a synthesis cause; ordinary duplicates are not", () => {
  const first = readingItem({ key: "doi:10.1234/same", identity: { kind: "doi", value: "10.1234/same", verified: true }, year: 2023 });
  const second = readingItem({ key: "source:second", identity: { kind: "doi", value: "10.1234/same", verified: true }, year: 2024 });
  expect(assessSynthesisNeed([first, second])?.cause).toBe("conflicting-evidence");
  expect(assessSynthesisNeed([readingItem()])).toBeNull();
});
