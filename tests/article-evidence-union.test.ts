import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { articleEvidenceCheck, parseArticleUnderstanding, persistArticleUnderstanding } from "../src/article-understanding";
import { saveSource } from "../src/library";
import { db, Store, useStore } from "../src/store";
import type { ArticleEvidence } from "../src/types";

/**
 * The model may cite an excerpt in a validated field while omitting it from the top-level
 * evidenceIds list. Coverage and persistence must use the same union of both sides, without
 * inventing an id, reading an unknown field, or counting an empty placeholder.
 */

const WECHAT_URL = "https://mp.weixin.qq.com/s/evidence-union";
const MISSING = "wechat-e6";

/** Synthetic 32-excerpt reading: the top-level list has 31 ids and all other fields are valid. */
const evidence: ArticleEvidence[] = Array.from({ length: 32 }, (_, index) => ({
  id: `wechat-e${index + 1}`,
  section: "正文",
  text: `第 ${index + 1} 段合成证据，仅用于验证合并与覆盖，不来自真实资料。`,
  sourceUrl: WECHAT_URL,
}));
const declared = evidence.map((item) => item.id).filter((id) => id !== MISSING);
const allIds = evidence.map((item) => item.id);

function answer(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    contentPrimary: "paper",
    summary: "合成摘要，仅用于测试。",
    summaryEvidenceIds: ["wechat-e1"],
    entities: [{ name: "合成机构", kind: "organization", evidenceIds: [MISSING] }],
    researchQuestion: "合成研究问题？",
    researchQuestionEvidenceIds: ["wechat-e2"],
    conclusions: [{ text: "合成结论。", evidenceIds: [MISSING] }],
    methods: [{ text: "合成方法。", evidenceIds: ["wechat-e3"] }],
    data: [{ name: "合成数据集", source: null, sample: null, variables: [], availability: null, evidenceIds: ["wechat-e4"] }],
    findings: [{ text: "合成发现。", evidenceIds: [MISSING] }],
    limitations: [{ text: "合成局限。", evidenceIds: ["wechat-e5"] }],
    wechatCommentary: [{ text: "合成公众号评论。", evidenceIds: [MISSING] }],
    vicbotCommentary: [{ text: "合成点评。", evidenceIds: [MISSING] }],
    firstAuthor: "合成作者",
    correspondingAuthors: ["合成通讯作者"],
    affiliations: ["合成机构"],
    firstAffiliation: "合成机构",
    authorEvidenceIds: ["wechat-e7"],
    keywords: ["synthetic"],
    gaps: [],
    evidenceIds: declared,
    language: "zh",
    ...overrides,
  });
}

/** No valid field cites the omitted excerpt; used to prove a real omission is still rejected. */
const withoutMissing = {
  entities: [{ name: "合成机构", kind: "organization", evidenceIds: ["wechat-e7"] }],
  conclusions: [{ text: "合成结论。", evidenceIds: ["wechat-e1"] }],
  findings: [{ text: "合成发现。", evidenceIds: ["wechat-e2"] }],
  wechatCommentary: [{ text: "合成公众号评论。", evidenceIds: ["wechat-e3"] }],
  vicbotCommentary: [{ text: "合成点评。", evidenceIds: ["wechat-e4"] }],
};

let home = "";
let savedHome: string | undefined;
let savedMemory: string | undefined;

beforeEach(() => {
  savedHome = process.env.VICBOT_HOME;
  savedMemory = process.env.VICBOT_MEMORY_DIR;
  // tests/setup.ts already preloads a temp VICBOT_HOME before config captures it; this per-test
  // home keeps runtime environment readers on disposable storage as well.
  home = mkdtempSync(join(tmpdir(), "vicbot-evidence-union-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
});

afterEach(() => {
  useStore(new Store(":memory:"));
  rmSync(home, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = savedHome;
  if (savedMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = savedMemory;
});

test("a 31/32 top-level list is completed by the entities, conclusions, findings and commentaries", () => {
  const value = parseArticleUnderstanding(answer(), evidence);
  expect(value.evidenceIds).toEqual([...declared, MISSING]);
  expect([...value.evidenceIds].sort()).toEqual([...allIds].sort());
  expect(new Set(value.evidenceIds).size).toBe(value.evidenceIds.length);
  expect(value.entities?.[0]?.evidenceIds).toEqual([MISSING]);
  expect(value.conclusions[0]?.evidenceIds).toEqual([MISSING]);
  expect(value.findings[0]?.evidenceIds).toEqual([MISSING]);
  expect(value.wechatCommentary[0]?.evidenceIds).toEqual([MISSING]);
  expect(value.vicbotCommentary[0]?.evidenceIds).toEqual([MISSING]);
  // The merge is deterministic: a second parse produces the same ordered set.
  expect(parseArticleUnderstanding(answer(), evidence).evidenceIds).toEqual(value.evidenceIds);

  const item = saveSource({ url: WECHAT_URL, articleEvidence: evidence }).item;
  const check = articleEvidenceCheck({ meta: { articleUnderstanding: item.id }, result: answer() });
  expect(Object.keys(check).sort()).toEqual(["detail", "ok"]);
  expect(check.ok).toBe(true);
  expect(check.detail).toContain("32/32 excerpt(s) used");
  // Deterministic validation only: no worker task and therefore no second model call.
  expect(db().tasks()).toHaveLength(0);
});

test("forged ids are rejected at the top level and inside every validated field", () => {
  const forged = "wechat-e404";
  const cases: Record<string, unknown>[] = [
    { evidenceIds: [...declared, forged] },
    { summaryEvidenceIds: [forged] },
    { researchQuestionEvidenceIds: [forged] },
    { entities: [{ name: "合成机构", kind: "organization", evidenceIds: [forged] }] },
    { conclusions: [{ text: "合成结论。", evidenceIds: [forged] }] },
    { methods: [{ text: "合成方法。", evidenceIds: [forged] }] },
    { data: [{ name: "合成数据集", evidenceIds: [forged] }] },
    { findings: [{ text: "合成发现。", evidenceIds: [forged] }] },
    { limitations: [{ text: "合成局限。", evidenceIds: [forged] }] },
    { wechatCommentary: [{ text: "合成公众号评论。", evidenceIds: [forged] }] },
    { vicbotCommentary: [{ text: "合成点评。", evidenceIds: [forged] }] },
    { firstAuthor: "合成作者", authorEvidenceIds: [forged] },
  ];
  for (const override of cases) expect(() => parseArticleUnderstanding(answer(override), evidence)).toThrow("unknown evidence id");
  expect(() => parseArticleUnderstanding(answer({ evidenceIds: "wechat-e1" }), evidence)).toThrow("must be a list of evidence ids");
  expect(() => parseArticleUnderstanding(answer({ evidenceIds: ["wechat-e1", 7] }), evidence)).toThrow("unknown evidence id");
});

test("duplicate references collapse into one ordered set", () => {
  const value = parseArticleUnderstanding(answer({
    evidenceIds: [...declared.slice(0, 4), "wechat-e1", ...declared.slice(4), "wechat-e2"],
    entities: [{ name: "合成机构", kind: "organization", evidenceIds: [MISSING, MISSING, "wechat-e1"] }],
    conclusions: [{ text: "合成结论。", evidenceIds: [MISSING, MISSING] }],
  }), evidence);
  expect(value.evidenceIds).toEqual([...declared, MISSING]);
  expect(value.evidenceIds.filter((id) => id === "wechat-e1")).toHaveLength(1);
  expect(value.evidenceIds.filter((id) => id === MISSING)).toHaveLength(1);
});

test("an excerpt cited nowhere is still rejected and is never written", () => {
  const omitted = answer(withoutMissing);
  expect(() => parseArticleUnderstanding(omitted, evidence)).toThrow("every saved evidence excerpt");

  // An unknown key carrying the id is not evidence, even beside known fields.
  const withUnknownKey = { ...JSON.parse(omitted), unknownEvidenceIds: [MISSING], notes: [{ text: "未知字段", evidenceIds: [MISSING] }] };
  expect(() => parseArticleUnderstanding(JSON.stringify(withUnknownKey), evidence)).toThrow("every saved evidence excerpt");

  const item = saveSource({ url: WECHAT_URL, articleEvidence: evidence }).item;
  const check = articleEvidenceCheck({ meta: { articleUnderstanding: item.id }, result: omitted });
  expect(check.ok).toBe(false);
  expect(check.detail).toContain("every saved evidence excerpt");
  expect(() => persistArticleUnderstanding(item.id, omitted)).toThrow("every saved evidence excerpt");
  expect(db().savedSource(item.id)!.articleUnderstanding ?? null).toBeNull();
});

test("citations beside absent summary, question, author or dataset content do not supply coverage", () => {
  const variants: Record<string, unknown>[] = [
    { summary: null, summaryEvidenceIds: [MISSING] },
    { researchQuestion: null, researchQuestionEvidenceIds: [MISSING] },
    { firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null, authorEvidenceIds: [MISSING] },
    { data: [{ name: null, source: null, sample: null, variables: [], availability: null, evidenceIds: [MISSING] }] },
  ];
  for (const variant of variants) {
    expect(() => parseArticleUnderstanding(answer({ ...withoutMissing, ...variant }), evidence)).toThrow("every saved evidence excerpt");
  }
});

test("retained summary, question, author and non-empty dataset citations do count", () => {
  const viaSummary = parseArticleUnderstanding(answer({ ...withoutMissing, summary: "合成摘要。", summaryEvidenceIds: [MISSING] }), evidence);
  expect(viaSummary.evidenceIds).toEqual([...declared, MISSING]);
  const viaQuestion = parseArticleUnderstanding(answer({ ...withoutMissing, researchQuestion: "合成问题？", researchQuestionEvidenceIds: [MISSING] }), evidence);
  expect(viaQuestion.evidenceIds).toEqual([...declared, MISSING]);
  const viaAuthor = parseArticleUnderstanding(answer({ ...withoutMissing, firstAuthor: "合成作者", authorEvidenceIds: [MISSING] }), evidence);
  expect(viaAuthor.evidenceIds).toEqual([...declared, MISSING]);
  const viaData = parseArticleUnderstanding(answer({
    ...withoutMissing,
    data: [{ name: "合成数据集", source: null, sample: null, variables: [], availability: null, evidenceIds: [MISSING] }],
  }), evidence);
  expect(viaData.evidenceIds).toEqual([...declared, MISSING]);
});

test("an empty dataset row stays valid but cannot supply coverage on its own", () => {
  const empty = { name: null, source: null, sample: null, variables: [], availability: null, evidenceIds: [MISSING] };
  const accepted = parseArticleUnderstanding(answer({ ...withoutMissing, data: [empty], conclusions: [{ text: "合成结论。", evidenceIds: [MISSING] }] }), evidence);
  expect(accepted.data).toEqual([empty]);
  expect(accepted.evidenceIds).toEqual([...declared, MISSING]);

  expect(() => parseArticleUnderstanding(answer({ ...withoutMissing, data: [empty] }), evidence)).toThrow("every saved evidence excerpt");
});

test("parsing and persistence return the same merged evidence id set", () => {
  const item = saveSource({ url: WECHAT_URL, articleEvidence: evidence }).item;
  const parsed = parseArticleUnderstanding(answer(), evidence);
  const persisted = persistArticleUnderstanding(item.id, answer());
  expect(persisted.understanding.evidenceIds).toEqual(parsed.evidenceIds);
  expect(persisted.understanding.evidenceIds).toEqual([...declared, MISSING]);
  const saved = db().savedSource(item.id)!;
  expect(saved.articleUnderstanding?.evidenceIds).toEqual(parsed.evidenceIds);
  expect(saved.understandingTaskId).toBeNull();
  expect(db().tasks()).toHaveLength(0);
  const written = JSON.parse(readFileSync(persisted.path, "utf8")) as { evidenceIds: string[] };
  expect(written.evidenceIds).toEqual(parsed.evidenceIds);
  const check = articleEvidenceCheck({ meta: { articleUnderstanding: item.id }, result: answer() });
  expect(check.ok).toBe(true);
  expect(check.detail).toContain("32/32 excerpt(s) used");
});

test("articleEvidenceCheck keeps its ok/detail contract on the linked saved source", () => {
  const item = saveSource({ url: WECHAT_URL, articleEvidence: evidence }).item;
  const ok = articleEvidenceCheck({ meta: { articleUnderstanding: item.id }, result: answer() });
  expect(Object.keys(ok).sort()).toEqual(["detail", "ok"]);
  expect(ok.ok).toBe(true);
  const forged = articleEvidenceCheck({ meta: { articleUnderstanding: item.id }, result: answer({ evidenceIds: [...declared, "wechat-e404"] }) });
  expect(forged.ok).toBe(false);
  expect(forged.detail).toContain("unknown evidence id");
  expect(articleEvidenceCheck({ meta: {}, result: answer() })).toEqual({ ok: false, detail: "the task has no linked saved article" });
  expect(articleEvidenceCheck({ meta: { articleUnderstanding: "lib_missing" }, result: answer() }).ok).toBe(false);
});
