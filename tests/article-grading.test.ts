import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  articleBriefCheck,
  articleEvidenceCheck,
  failArticleUnderstanding,
  gradeArticleUnderstanding,
  parseArticleUnderstanding,
  persistArticleUnderstanding,
} from "../src/article-understanding";
import { saveSource } from "../src/library";
import { db, Store, useStore } from "../src/store";
import type { ArticleEvidence } from "../src/types";

/**
 * Synthetic 32-excerpt article. The grader is a salvage path for optional fields; it never turns a
 * missing excerpt, an unsupported core or a malformed response into an accepted reading.
 */
const URL = "https://example.org/synthetic-grading";
const evidence: ArticleEvidence[] = Array.from({ length: 32 }, (_, index) => ({
  id: `wechat-e${index + 1}`,
  section: "正文",
  text: `第 ${index + 1} 段合成证据，仅用于测试字段级校验，不来自真实资料。`,
  sourceUrl: URL,
}));
const allIds = evidence.map((item) => item.id);
const FORGED = "wechat-e404";

function partialAnswer(overrides: Record<string, unknown> = {}): string {
  const findings = Array.from({ length: 11 }, (_, index) => ({
    text: index === 3 ? "" : `合成发现 ${index + 1}。`,
    evidenceIds: index === 7 ? [FORGED] : index === 9 ? [] : [`wechat-e${index + 6}`],
  }));
  return JSON.stringify({
    contentPrimary: "paper",
    contentTags: ["review"],
    summary: "合成摘要：32 段证据支持一个明确结论。",
    summaryEvidenceIds: ["wechat-e1"],
    entities: [
      { name: "合成机构", kind: "organization", evidenceIds: ["wechat-e17"] },
      { name: "缺少编号的人物", kind: "person", evidenceIds: [] },
      { name: "伪造编号的人物", kind: "person", evidenceIds: [FORGED] },
    ],
    researchQuestion: "合成研究问题？",
    researchQuestionEvidenceIds: ["wechat-e2"],
    conclusions: [{ text: "合成结论。", evidenceIds: ["wechat-e3"] }],
    methods: [{ text: "合成方法。", evidenceIds: ["wechat-e4"] }],
    data: [{ name: "合成数据集", source: "合成来源", sample: "合成样本", variables: ["x"], availability: null, evidenceIds: ["wechat-e5"] }],
    findings,
    limitations: [{ text: "合成局限。", evidenceIds: ["wechat-e7"] }],
    wechatCommentary: [{ text: "合成公众号评论。", evidenceIds: ["wechat-e8"] }],
    vicbotCommentary: [{ text: "合成点评。", evidenceIds: ["wechat-e9"] }],
    firstAuthor: "合成作者",
    correspondingAuthors: ["合成通讯作者"],
    affiliations: ["合成机构"],
    firstAffiliation: "合成机构",
    authorEvidenceIds: [],
    keywords: ["synthetic"],
    gaps: ["未说明合成数据的外部效度。"],
    evidenceIds: allIds,
    language: "zh",
    ...overrides,
  });
}

function summaryOnly(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    contentPrimary: "general",
    summary: "合成摘要：这段资料只有一个可交付的总体结论。",
    summaryEvidenceIds: ["wechat-e1"],
    gaps: [],
    evidenceIds: allIds,
    language: "zh",
    ...overrides,
  });
}

let home = "";
let savedHome: string | undefined;
let savedMemory: string | undefined;

beforeEach(() => {
  savedHome = process.env.VICBOT_HOME;
  savedMemory = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-article-grading-"));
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

test("32 excerpts and 11 findings keep only valid rows, ids, entities and author metadata", () => {
  const text = partialAnswer();
  // The legacy parser stays strict: it rejects the same optional-field damage the grader repairs.
  expect(() => parseArticleUnderstanding(text, evidence)).toThrow("no evidence id");

  const graded = gradeArticleUnderstanding(text, evidence);
  expect(graded.status).toBe("partial");
  expect(graded.deliveryLevel).toBe("partial");
  expect(graded.summary).toContain("合成摘要");
  expect(graded.findings).toHaveLength(8);
  expect(graded.findings.every((claim) => claim.text && claim.evidenceIds.length > 0)).toBe(true);
  expect(graded.entities).toEqual([{ name: "合成机构", kind: "organization", evidenceIds: ["wechat-e17"] }]);
  expect(graded.firstAuthor).toBeNull();
  expect(graded.correspondingAuthors).toEqual([]);
  expect(graded.affiliations).toEqual([]);
  expect(graded.firstAffiliation).toBeNull();
  expect(graded.authorEvidenceIds).toEqual([]);
  expect(graded.gaps).toEqual(["未说明合成数据的外部效度。"]);
  expect([...graded.evidenceIds].sort()).toEqual([...allIds].sort());
  expect(JSON.stringify(graded)).not.toContain(FORGED);
  expect(graded.omittedFields).toContain("entities");
  expect(graded.omittedFields).toContain("findings");
  expect(graded.omittedFields).toContain("firstAuthor");
  expect(graded.omittedFields).toContain("authorEvidenceIds");

  const item = saveSource({ url: URL, articleEvidence: evidence }).item;
  const check = articleEvidenceCheck({ meta: { articleUnderstanding: item.id }, result: text });
  expect(check.ok).toBe(true);
  expect(check.detail).toContain("32/32 excerpt(s) used");

  const persisted = persistArticleUnderstanding(item.id, text, "zh", true);
  expect(articleBriefCheck({ meta: { articleUnderstanding: item.id } }).ok).toBe(true);
  expect(persisted.understanding.status).toBe("partial");
  expect(persisted.understanding.deliveryLevel).toBe("partial");
  expect(persisted.understanding.findings).toHaveLength(8);
  expect(persisted.understanding.firstAuthor).toBeNull();
  expect(persisted.understanding.gaps).toEqual(["未说明合成数据的外部效度。"]);
  expect(JSON.stringify(persisted.understanding)).not.toContain(FORGED);

  const saved = db().savedSource(item.id)!.articleUnderstanding!;
  expect(saved.status).toBe("partial");
  expect(saved.deliveryLevel).toBe("partial");
  expect(saved.omittedFields).toContain("entities");
  expect(saved.findings).toHaveLength(8);
  expect(saved.entities).toHaveLength(1);
  expect(saved.firstAuthor).toBeNull();
  expect(saved.gaps).toEqual(["未说明合成数据的外部效度。"]);
  expect([...saved.evidenceIds].sort()).toEqual([...allIds].sort());
  expect(JSON.stringify(saved)).not.toContain(FORGED);

  const artifact = JSON.parse(readFileSync(persisted.path, "utf8")) as Record<string, unknown>;
  expect(artifact.deliveryLevel).toBe("partial");
  expect(artifact.omittedFields).toContain("entities");
  expect(JSON.stringify(artifact)).not.toContain(FORGED);
});

test("a fully covered valid summary alone is marked summary_only", () => {
  const text = summaryOnly();
  const parsed = parseArticleUnderstanding(text, evidence);
  expect(parsed.status).toBe("complete");
  const graded = gradeArticleUnderstanding(text, evidence);
  expect(graded.status).toBe("complete");
  expect(graded.deliveryLevel).toBe("summary_only");
  expect(graded.summary).toBe(parsed.summary);
  expect(graded.evidenceIds).toEqual(allIds);

  // The same shape survives field-level repair; the level still names summary-only delivery.
  const repaired = gradeArticleUnderstanding(summaryOnly({ entities: [{ name: "缺少编号", kind: "person", evidenceIds: [] }] }), evidence);
  expect(repaired.status).toBe("partial");
  expect(repaired.deliveryLevel).toBe("summary_only");
  expect(repaired.entities).toEqual([]);
  expect(repaired.omittedFields).toContain("entities");

  const item = saveSource({ url: URL, articleEvidence: evidence }).item;
  expect(articleEvidenceCheck({ meta: { articleUnderstanding: item.id }, result: text }).ok).toBe(true);
  const persisted = persistArticleUnderstanding(item.id, text);
  expect(persisted.understanding.deliveryLevel).toBe("summary_only");
  expect(persisted.understanding.status).toBe("complete");
});

test("a legitimate complete reading is preserved instead of being sanitized", () => {
  const complete = JSON.stringify({
    contentPrimary: "paper",
    contentTags: ["review"],
    summary: "合成完整摘要。",
    summaryEvidenceIds: ["wechat-e1"],
    entities: [{ name: "合成机构", kind: "organization", evidenceIds: ["wechat-e17"] }],
    researchQuestion: "合成研究问题？",
    researchQuestionEvidenceIds: ["wechat-e2"],
    conclusions: [{ text: "合成结论。", evidenceIds: ["wechat-e3"] }],
    methods: [{ text: "合成方法。", evidenceIds: ["wechat-e4"] }],
    data: [{ name: "合成数据集", source: "合成来源", sample: "合成样本", variables: ["x"], availability: null, evidenceIds: ["wechat-e5"] }],
    findings: [{ text: "合成发现。", evidenceIds: ["wechat-e6"] }],
    limitations: [{ text: "合成局限。", evidenceIds: ["wechat-e7"] }],
    wechatCommentary: [{ text: "合成公众号评论。", evidenceIds: ["wechat-e8"] }],
    vicbotCommentary: [{ text: "合成点评。", evidenceIds: ["wechat-e9"] }],
    firstAuthor: "Synthetic Author",
    correspondingAuthors: ["Synthetic Corresponding"],
    affiliations: ["Synthetic Institute"],
    firstAffiliation: "Synthetic Institute",
    authorEvidenceIds: ["wechat-e17"],
    keywords: ["synthetic"],
    gaps: [],
    evidenceIds: allIds,
    language: "en",
  });
  const parsed = parseArticleUnderstanding(complete, evidence);
  expect(parsed.status).toBe("complete");
  const graded = gradeArticleUnderstanding(complete, evidence);
  // Each parse stamps its own wall-clock time, even when the content is identical.
  expect(parsed.generatedAt).toBeNumber();
  expect(graded.generatedAt).toBeGreaterThanOrEqual(parsed.generatedAt!);
  expect(graded).toEqual({ ...parsed, generatedAt: graded.generatedAt, deliveryLevel: "complete" });
  expect(graded.omittedFields).toBeUndefined();
  expect(graded.firstAuthor).toBe("Synthetic Author");
});

test("missing coverage and rejected-row citations stay failures for the one repair", () => {
  const omitted = "wechat-e32";
  const withoutLast = allIds.filter((id) => id !== omitted);
  const missing = summaryOnly({ evidenceIds: withoutLast });
  expect(() => parseArticleUnderstanding(missing, evidence)).toThrow("every saved evidence excerpt");
  expect(() => gradeArticleUnderstanding(missing, evidence)).toThrow("every saved evidence excerpt");

  // A row rejected for a forged id cannot donate its valid id to coverage.
  const onlyFromRejectedRow = summaryOnly({
    summaryEvidenceIds: ["wechat-e1"],
    evidenceIds: allIds.filter((id) => id !== "wechat-e11"),
    findings: [{ text: "被拒绝的发现。", evidenceIds: ["wechat-e11", FORGED] }],
  });
  expect(() => gradeArticleUnderstanding(onlyFromRejectedRow, evidence)).toThrow("every saved evidence excerpt");

  // A finding that survives still proves the excerpt it cites.
  const retained = summaryOnly({
    evidenceIds: allIds.filter((id) => id !== "wechat-e11"),
    findings: [{ text: "保留下来的发现。", evidenceIds: ["wechat-e11"] }],
  });
  const graded = gradeArticleUnderstanding(retained, evidence);
  expect(graded.findings).toHaveLength(1);
  expect(graded.evidenceIds).toContain("wechat-e11");
});

test("no supported content, gaps-only, malformed JSON and pass tags do not bypass the check", () => {
  expect(() => gradeArticleUnderstanding("not json at all", evidence)).toThrow();
  expect(() => gradeArticleUnderstanding('<article-understanding>{"summary":</article-understanding>', evidence)).toThrow();
  expect(() => gradeArticleUnderstanding('<verdict>{"decision":"pass"}</verdict>', evidence)).toThrow();
  expect(() => gradeArticleUnderstanding(JSON.stringify({ verdict: "pass" }), evidence)).toThrow("no supported reading");
  expect(() => gradeArticleUnderstanding(JSON.stringify({ evidenceIds: allIds }), evidence)).toThrow("no supported reading");
  expect(() => gradeArticleUnderstanding(JSON.stringify({ evidenceIds: allIds, gaps: ["只有缺口。"] }), evidence)).toThrow("no supported reading");
  expect(() => gradeArticleUnderstanding(JSON.stringify({
    evidenceIds: allIds,
    conclusions: [{ text: "只有结论。", evidenceIds: ["wechat-e1"] }],
  }), evidence)).toThrow("no supported reading");
  expect(() => gradeArticleUnderstanding(JSON.stringify({
    evidenceIds: allIds,
    entities: [{ name: "只有实体", kind: "person", evidenceIds: [] }],
  }), evidence)).toThrow("no supported reading");

  // A core whose only citation is forged still fails instead of being accepted as unsupported text.
  expect(() => gradeArticleUnderstanding(JSON.stringify({
    summary: "伪造引用的摘要。",
    summaryEvidenceIds: [FORGED],
    evidenceIds: allIds,
  }), evidence)).toThrow("unknown evidence id");
  expect(() => gradeArticleUnderstanding(JSON.stringify({
    summary: "合法摘要。",
    summaryEvidenceIds: ["wechat-e1"],
    evidenceIds: [...allIds, FORGED],
  }), evidence)).toThrow("unknown evidence id");
});

test("an invalid or unsupported optional read is never persisted", () => {
  const item = saveSource({ url: URL, articleEvidence: evidence }).item;
  expect(() => persistArticleUnderstanding(item.id, summaryOnly({ evidenceIds: allIds.slice(0, 31) }))).toThrow("every saved evidence excerpt");
  expect(db().savedSource(item.id)!.articleUnderstanding ?? null).toBeNull();
  expect(() => persistArticleUnderstanding(item.id, JSON.stringify({ evidenceIds: allIds }))).toThrow("no supported reading");
  expect(db().savedSource(item.id)!.articleUnderstanding ?? null).toBeNull();
});

test("a failed retry marks an empty reading unavailable without stripping a prior graded reading", () => {
  const empty = saveSource({ url: `${URL}/failed`, articleEvidence: evidence }).item;
  failArticleUnderstanding(empty.id, "task-failed");
  const unavailable = db().savedSource(empty.id)!.articleUnderstanding!;
  expect(unavailable.status).toBe("unavailable");
  expect(unavailable.deliveryLevel).toBe("unavailable");

  const usable = saveSource({ url: `${URL}/prior`, articleEvidence: evidence }).item;
  persistArticleUnderstanding(usable.id, summaryOnly());
  const before = db().savedSource(usable.id)!.articleUnderstanding!;
  expect(before.deliveryLevel).toBe("summary_only");
  failArticleUnderstanding(usable.id, "task-failed");
  const after = db().savedSource(usable.id)!.articleUnderstanding!;
  expect(after.status).toBe(before.status);
  expect(after.summary).toBe(before.summary);
  expect(after.deliveryLevel).toBe(before.deliveryLevel);
});
