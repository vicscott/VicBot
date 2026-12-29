import { beforeEach, describe, expect, test } from "bun:test";
import { Store, useStore } from "../src/store";
import { renderPersonalAnswer } from "../src/answer/personal-display";
import { buildAnswerPresentation } from "../src/answer/presentation";
import type { PersonalDisplay, PersonalQuery } from "../src/answer/personal-query";
import type { SnapshotItem } from "../src/answer/types";
import type { SavedSource } from "../src/types";

/**
 * The display contract is deliberately small: authorized items in, readable text out. These fixtures
 * use a real in-memory store so the local card path is exercised, and every card/note claim is the
 * stored record's own text rather than an invented summary.
 */

let store: Store;

beforeEach(() => {
  store = new Store(":memory:");
  useStore(store);
});

function source(
  id: string,
  title: string,
  overrides: Partial<SavedSource> = {},
): SavedSource {
  return {
    id,
    url: `https://example.org/${id}`,
    title,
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

function evidence(text: string) {
  return { id: "e1", section: "results", text, sourceUrl: "https://example.org/source" };
}

function activity(
  kind: SnapshotItem["activities"][number]["kind"],
  overrides: Partial<SnapshotItem["activities"][number]> = {},
): SnapshotItem["activities"][number] {
  return { kind, actor: "user", at: 1, evidenceId: "evidence", coverage: "unknown", ...overrides };
}

function item(title: string, activities: SnapshotItem["activities"], overrides: Partial<SnapshotItem> = {}): SnapshotItem {
  return {
    order: 0,
    key: `source:${title}`,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "title", value: title, verified: false },
    relevance: "direct",
    state: "current",
    activities,
    scope: "personal:local",
    version: "1",
    objectKind: "library",
    ...overrides,
  };
}

function personalQuery(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "list",
    scope: "all",
    combine: "any",
    include: [],
    exclude: [],
    activity: "any",
    kind: "any",
    ordinal: null,
    ...overrides,
  };
}

function display(overrides: Partial<PersonalDisplay> = {}): PersonalDisplay {
  return {
    query: personalQuery(),
    language: "zh",
    items: [],
    total: 0,
    emptyLibrary: false,
    partial: false,
    ...overrides,
  };
}

describe("a personal list", () => {
  test("keeps the resolver's order, cites each item once and uses only local card text", () => {
    store.putSavedSource(source("s1", "睡眠与记忆", {
      note: "我的备注",
      articleEvidence: [evidence("研究纳入了 120 名参与者，睡眠巩固与记忆表现相关。")],
    }));
    store.putSavedSource(source("s2", "睡眠分期", { note: "第二篇的笔记" }));
    const first = item("睡眠与记忆", [activity("saved", { sourceId: "s1", evidenceId: "source:s1" })], { key: "source:s1" });
    const second = item("睡眠分期", [activity("saved", { sourceId: "s2", evidenceId: "source:s2" })], { key: "source:s2", order: 1 });

    const text = renderPersonalAnswer(display({ items: [first, second], total: 2 }));

    expect(text).toContain("[1] 《睡眠与记忆》");
    expect(text).toContain("研究纳入了 120 名参与者");
    expect(text).toContain("[2] 《睡眠分期》");
    expect(text.indexOf("[1]")).toBeLessThan(text.indexOf("[2]"));
    expect(text).toContain("你的笔记：第二篇的笔记");
    expect(text).toContain("保存");
    expect(text).toContain("VicBot");
    expect(text).toContain("确认");
    expect(text).not.toContain("lib_s1");
    expect(text).not.toContain("https://example.org");
    expect(text.includes("\n1. ")).toBe(false);
    expect(text.includes("\n2. ")).toBe(false);
  });

  test("the parent builder resolves the same numbers to the same sources", () => {
    store.putSavedSource(source("s1", "睡眠与记忆"));
    const first = item("睡眠与记忆", [activity("saved", { sourceId: "s1", evidenceId: "source:s1" })], { key: "source:s1" });
    const text = renderPersonalAnswer(display({ items: [first], total: 1 }));
    const presentation = buildAnswerPresentation({ kind: "library", text, language: "zh", items: [first] });

    expect(presentation.body).toContain("[1]");
    expect(presentation.sources).toHaveLength(1);
    expect(presentation.sources[0]?.target).toBe("s1");
  });

  test("a partial list says so instead of presenting itself as complete", () => {
    store.putSavedSource(source("s1", "睡眠与记忆"));
    const first = item("睡眠与记忆", [activity("saved", { sourceId: "s1" })], { key: "source:s1" });
    const text = renderPersonalAnswer(display({ items: [first], total: 1, partial: true }));
    expect(text).toContain("部分检索");
  });
});

describe("empty, zero and unavailable", () => {
  test("an empty Library is not the same as a filter with zero matches", () => {
    const empty = renderPersonalAnswer(display({ language: "en", emptyLibrary: true }));
    expect(empty).toContain("no saved sources");
    expect(empty).not.toContain("matches 0");

    const zero = renderPersonalAnswer(display({
      language: "en",
      emptyLibrary: false,
      total: 0,
      query: personalQuery({ operation: "search", include: [["sleep"]] }),
    }));
    expect(zero).toContain("isn't empty");
    expect(zero).toContain("0 saved records");
    expect(zero).toContain("sleep");
    expect(zero).not.toContain("no saved sources");
  });

  test("a partial zero-match search is bounded by what actually completed", () => {
    const zero = renderPersonalAnswer(display({
      language: "en",
      emptyLibrary: false,
      partial: true,
      query: personalQuery({ operation: "search", include: [["sleep"]] }),
    }));
    expect(zero).toContain("0 saved records");
    expect(zero).toContain("part of the search");
  });

  test("a count can be answered without a display row", () => {
    const text = renderPersonalAnswer(display({
      language: "en",
      total: 4,
      items: [],
      query: personalQuery({ operation: "count" }),
    }));
    expect(text).toContain("4 saved sources");
  });
});

describe("reading proof", () => {
  test("history names saves and VicBot access without calling either a personal read", () => {
    store.putSavedSource(source("s1", "睡眠与记忆"));
    store.putSavedSource(source("s2", "睡眠分期"));
    const saved = item("睡眠与记忆", [activity("saved", { sourceId: "s1", evidenceId: "source:s1" })], { key: "source:s1" });
    const bot = item("睡眠分期", [activity("bot-read", { sourceId: "s2", evidenceId: "source:s2", coverage: "abstract" })], { key: "source:s2", order: 1 });

    const text = renderPersonalAnswer(display({
      items: [saved, bot],
      total: 2,
      query: personalQuery({ operation: "history" }),
    }));

    expect(text).toContain("我找到 2 条记录");
    expect(text).toContain("你保存过");
    expect(text).toContain("VicBot 读取过");
    expect(text).toContain("还不能确认你本人读过原文");
    expect(text).not.toContain("你已读");
  });

  test("a confirmed read is named, and the other records are kept separate", () => {
    store.putSavedSource(source("s1", "睡眠与记忆"));
    store.putSavedSource(source("s2", "睡眠分期"));
    const confirmed = item("睡眠与记忆", [activity("confirmed-read", { sourceId: "s1", coverage: "full" })], { key: "source:s1" });
    const saved = item("睡眠分期", [activity("saved", { sourceId: "s2" })], { key: "source:s2", order: 1 });

    const text = renderPersonalAnswer(display({
      items: [confirmed, saved],
      total: 2,
      query: personalQuery({ operation: "history" }),
    }));

    expect(text).toContain("其中 [1] 有你本人确认读过的记录");
    expect(text).toContain("其余记录只有保存、转发、讨论、推荐或 VicBot 读取");
  });

  test("a detail answer separates a commentary from the original and labels the note", () => {
    store.putSavedSource(source("s1", "睡眠解读", {
      articleEvidence: [evidence("这篇解读认为睡眠巩固很重要。")],
    }));
    const commentary = item("睡眠解读", [activity("saved", {
      sourceId: "s1",
      role: "commentary",
      coverage: "full",
      quote: "作者认为睡眠对记忆很重要。",
    })], { key: "source:s1" });

    const text = renderPersonalAnswer(display({
      language: "en",
      items: [commentary],
      total: 1,
      query: personalQuery({ operation: "detail" }),
    }));

    expect(text).toContain("Record summary: 这篇解读认为睡眠巩固很重要。");
    expect(text).toContain("Commentary excerpt: 作者认为睡眠对记忆很重要。");
    expect(text).toContain("commentary on the original, not the original itself");
    expect(text).toContain("Record coverage: full text");
    expect(text).toContain("You saved this source");
    expect(text).toContain("none of this confirms that you read the original yourself");
  });

  test("a detail answer with paper evidence says what the record covers", () => {
    store.putSavedSource(source("s2", "原始研究", {
      articleEvidence: [evidence("原始研究在两组参与者中比较了睡眠条件。")],
    }));
    const original = item("原始研究", [activity("confirmed-read", {
      sourceId: "s2",
      role: "paper",
      coverage: "full",
      quote: "原始摘要：两组参与者。",
    })], { key: "source:s2" });

    const text = renderPersonalAnswer(display({
      language: "en",
      items: [original],
      total: 1,
      query: personalQuery({ operation: "detail", ordinal: 1 }),
    }));

    expect(text).toContain("points to the original material");
    expect(text).toContain("You confirmed reading it (coverage: full text).");
    expect(text).not.toContain("commentary");
  });

  test("an empty Library is still empty when a detail ordinal is asked for", () => {
    const text = renderPersonalAnswer(display({
      language: "en",
      emptyLibrary: true,
      query: personalQuery({ operation: "detail", ordinal: 3 }),
    }));
    expect(text).toContain("no saved sources");
    expect(text).not.toContain("There is no item 3");
  });
});
