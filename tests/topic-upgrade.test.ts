import { beforeEach, expect, test } from "bun:test";
import { Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { saveSource } from "../src/library";
import { resetFlags } from "../src/flags";
import { grantForContext } from "../src/context/scope";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { readLibrary } from "../src/answer/library";
import { readPersonalHistory } from "../src/answer/history";
import { planAnswer } from "../src/answer/plan";
import { answerHostTurn } from "../src/answer/decide";
import { matchPersonalItems } from "../src/answer/personal-match";
import type { PersonalQuery } from "../src/answer/personal-query";

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setMemoryEpochSource(null);
});

const grant = () => grantForContext(null, "full");

/**
 * The caller supplies every spelling of the concept. The host only matches these literal terms;
 * it does not own a psychiatry/psychiatric synonym table.
 */
const PSYCHIATRY = [
  "精神医学", "精神病学", "精神科", "精神病", "精神疾病", "精神障碍", "精神健康", "心理健康",
  "psychiatry", "psychiatric", "psychiatric disorder", "psychiatric disorders",
  "mental illness", "mental health", "mental disorder", "mental disorders", "psychosis", "psychotic",
];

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

function source(title: string, options: { note?: string; contentPrimary?: string } = {}) {
  return saveSource({
    url: `https://example.org/${crypto.randomUUID()}`,
    title,
    note: options.note ?? "",
    origin: "manual",
    ...(options.contentPrimary
      ? { articleUnderstanding: { status: "pending", contentPrimary: options.contentPrimary } }
      : {}),
  }).item;
}

test("a structured reading-history query is planned as history; an unclassified message is not a record answer", () => {
  const plan = planAnswer({
    intent: "reading-history",
    original: "Have I read any psychiatry papers?",
    subject: "psychiatry",
    terms: ["psychiatry"],
    objectScope: "history",
    language: "en",
    now: 1,
  });
  expect(plan.intent).toBe("reading-history");
  expect(plan.objectScope).toBe("history");
  expect(plan.subject).toBe("psychiatry");
  expect(plan.terms).toContain("psychiatry");

  const answer = answerHostTurn({
    text: "Have I read any psychiatry papers?",
    grant: grant(),
    question: { kind: "personal", query: personal([PSYCHIATRY]), subject: "psychiatry" },
  });
  expect(answer?.kind).toBe("reading-history");

  // No structured question means no guessed intent, even when the text looks like a question.
  expect(answerHostTurn({ text: "Have I read any psychiatry papers?", grant: grant() })).toBeNull();
});

test("the caller's concept reaches both languages and rejects adjacent subjects", () => {
  source("Rare coding variants and psychiatric risk");
  source("Sleep and memory consolidation");
  source("Psychometric validation of an attention scale");
  source("神经科影像诊断进展");

  for (const subject of ["精神科", "psychiatry"]) {
    const read = readPersonalHistory(subject, grant(), {}, personal([PSYCHIATRY]));
    expect(read.items.map((item) => item.title)).toEqual(["Rare coding variants and psychiatric risk"]);
  }
});

test("an English concept also reaches a Chinese record", () => {
  source("精神疾病多基因风险与脑结构异常");
  source("睡眠与记忆巩固");
  const read = readPersonalHistory("psychiatry", grant(), {}, personal([PSYCHIATRY]));
  expect(read.items.map((item) => item.title)).toEqual(["精神疾病多基因风险与脑结构异常"]);
});

test("a fragment of a concept does not match an adjacent subject", () => {
  source("基因编辑与疾病模型");
  source("神经科影像诊断进展");
  const read = readPersonalHistory("精神疾病", grant(), {}, personal([["精神疾病", "psychiatry"]]));
  expect(read.matched).toBe(0);
});

test("an original-papers-only filter uses the structured kind and drops reviews and commentary", () => {
  source("Rare coding variants and psychiatric risk", { contentPrimary: "paper" });
  source("Psychiatry in the clinic", { contentPrimary: "review" });
  source("Psychiatry in the news", { contentPrimary: "news" });

  const all = readPersonalHistory("psychiatry", grant(), {}, personal([PSYCHIATRY]));
  expect(all.items).toHaveLength(3);

  const original = readPersonalHistory("psychiatry", grant(), {}, personal([PSYCHIATRY], { kind: "original" }));
  expect(original.items.map((item) => item.title)).toEqual(["Rare coding variants and psychiatric risk"]);
});

test("the original-paper qualifier is structured, not part of the concepts", () => {
  const query = personal([PSYCHIATRY], { kind: "original" });
  expect(query.include).toEqual([PSYCHIATRY]);
  expect(query.kind).toBe("original");
  expect(query.include.flat()).not.toContain("original papers only");
});

test("the reading-history answer and the Library matcher use the same caller-supplied concepts", async () => {
  source("Rare coding variants and psychiatric risk");
  source("Sleep and memory consolidation");

  const read = readPersonalHistory("Have I read any psychiatry papers?", grant(), {}, personal([PSYCHIATRY]));
  const titles = read.items.map((item) => item.title);
  expect(titles).toContain("Rare coding variants and psychiatric risk");
  expect(titles).not.toContain("Sleep and memory consolidation");

  const answer = answerHostTurn({
    text: "Have I read any psychiatry papers?",
    grant: grant(),
    question: { kind: "personal", query: personal([PSYCHIATRY]), subject: "psychiatry" },
  });
  expect(answer?.kind).toBe("reading-history");
  expect(answer?.reply).toContain("Rare coding variants and psychiatric risk");
  expect(answer?.reply).not.toContain("Sleep and memory consolidation");

  const library = readLibrary("", grant());
  const matched = await matchPersonalItems(library.all, personal([PSYCHIATRY]));
  expect(matched.map((item) => item.title)).toEqual(["Rare coding variants and psychiatric risk"]);
});

test("the planner records the caller's subject, terms and object scope instead of extracting them", () => {
  const english = planAnswer({
    intent: "reading-history",
    original: "What papers have I read about sleep",
    subject: "sleep",
    terms: ["sleep"],
    expanded: ["睡眠"],
    objectScope: "history",
    language: "en",
    now: 1,
  });
  expect(english.intent).toBe("reading-history");
  expect(english.objectScope).toBe("history");
  expect(english.subject).toBe("sleep");
  expect(english.terms).toContain("sleep");
  expect(english.expanded).toContain("睡眠");

  const chinese = planAnswer({
    intent: "reading-history",
    original: "我之前看过哪些关于精神病研究的文章",
    subject: "精神病",
    terms: ["精神病"],
    expanded: ["psychiatry"],
    objectScope: "history",
    language: "zh",
    now: 1,
  });
  expect(chinese.subject).toBe("精神病");
  expect(chinese.expanded).toContain("psychiatry");
});
