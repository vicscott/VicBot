import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArticleClaim, ArticleEvidence, ArticleUnderstanding, SavedSource, Task } from "../src/types";
import type { CapabilityHost } from "../src/capabilities/types";

/**
 * Delivery is the boundary between a validated reading and a person. These fixtures are entirely
 * synthetic: a small WeChat source, no network, no model and no real library. Every auxiliary step
 * is allowed to fail without changing what the person receives.
 */

const home = mkdtempSync(join(tmpdir(), "vicbot-reading-delivery-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = join(home, "memory");

const { articleReadingCapability } = await import("../src/capabilities/article-reading");
const { articleReadingMeta } = await import("../src/article-reading");
const { createTask } = await import("../src/engine/create");
const { saveSource } = await import("../src/library");
const { db, Store, useStore } = await import("../src/store");
const { paperAttribution, paperIdentity } = await import("../src/paper-attribution");
const { renderArticleBrief } = await import("../src/article-brief");
const {
  normalizedOmittedFields, preserveReadingGrade, readingDeliveryLevel, runOptionalArticleStep,
  safeArticleDeliveryDiagnostic, validateDurableArticleBrief,
} = await import("../src/article-delivery");
const { saveArticleMemoryState } = await import("../src/article-memory");

const WECHAT = "https://mp.weixin.qq.com/s/reading-grade-delivery";
const PAPER = "https://doi.org/10.1038/s41467-026-79367-y";
const DOI = "10.1038/s41467-026-79367-y";

const evidence: ArticleEvidence[] = [
  { id: "wechat-e1", section: "body", text: "合成正文证据一，仅用于投递测试。", sourceUrl: WECHAT },
  { id: "wechat-e2", section: "body", text: "合成正文证据二，仅用于投递测试。", sourceUrl: WECHAT },
];

const paperEvidence: ArticleEvidence[] = [
  { id: "paper-p1", section: "paper:Abstract", text: "合成论文摘要证据。", sourceUrl: PAPER },
  { id: "paper-p2", section: "paper:Results", text: "合成论文结果证据。", sourceUrl: PAPER },
];

afterAll(() => rmSync(home, { recursive: true, force: true }));

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function source(items: ArticleEvidence[] = evidence): SavedSource {
  return saveSource({ url: WECHAT, articleUrl: WECHAT, title: "合成阅读测试", articleEvidence: items }).item;
}

function taskFor(saved: SavedSource, overrides: Record<string, string> = {}): Task {
  const remember = overrides.articleDelivery !== "save" && overrides.articleDelivery !== "summarize";
  const text = overrides.articleDelivery === "save" ? `只收藏 ${WECHAT}` : overrides.articleDelivery === "summarize" ? `只总结 ${WECHAT}` : remember ? `阅读并记住 ${WECHAT}` : `阅读 ${WECHAT}`;
  return createTask({
    goal: text,
    route: "explore",
    effort: "standard",
    web: true,
    meta: {
      ...articleReadingMeta({ url: WECHAT, language: "zh", delivery: overrides.articleDelivery === "save" ? "save" : overrides.articleDelivery === "summarize" ? "summarize" : "read-and-remember", text }),
      articleSourceId: saved.id,
      articleUnderstanding: saved.id,
      articlePrepared: "1",
      readingPhase: "analysis",
      readingStartedAt: String(Date.now() - 1_000),
      actorDevice: "test",
      actorScope: "full",
      ...overrides,
    },
  });
}

function answer(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    summary: "合成摘要：测试材料只用于验证交付边界。",
    summaryEvidenceIds: ["wechat-e1"],
    researchQuestion: "合成研究问题？",
    researchQuestionEvidenceIds: ["wechat-e1"],
    conclusions: [{ text: "合成结论一。", evidenceIds: ["wechat-e1"] }],
    methods: [{ text: "合成方法。", evidenceIds: ["wechat-e2"] }],
    data: [{ name: "合成数据", source: "合成来源", sample: "合成样本", variables: ["变量"], availability: null, evidenceIds: ["wechat-e2"] }],
    findings: [{ text: "合成发现。", evidenceIds: ["wechat-e2"] }],
    limitations: [],
    wechatCommentary: [],
    vicbotCommentary: [],
    keywords: ["合成"],
    gaps: [],
    evidenceIds: ["wechat-e1", "wechat-e2"],
    language: "zh",
    ...extra,
  });
}

function host(overrides: Partial<CapabilityHost> = {}): CapabilityHost {
  return {
    commitMemory: () => [],
    proposeMemory: () => [null],
    ...overrides,
  } as CapabilityHost;
}

function readingsOf(taskId: string) {
  const sourceId = db().task(taskId)?.meta.articleUnderstanding;
  return sourceId ? db().savedSource(sourceId) : null;
}

describe("graded reading delivery", () => {
  test("a memory commit failure is a non-blocking diagnostic, not a lost brief", () => {
    const saved = source();
    const task = taskFor(saved);
    const delivered = articleReadingCapability.deliver(task, answer(), host({
      commitMemory: () => { throw new Error("synthetic commit failure https://secret.example/?token=abc"); },
      proposeMemory: () => { throw new Error("synthetic proposal failure"); },
    }));

    expect(delivered.result).toContain("内容摘要");
    expect(delivered.result).not.toContain("已记忆");
    expect(delivered.result).not.toContain("token=abc");
    expect(delivered.checks.find((check) => check.id === "article-delivery")).toMatchObject({ ok: true });
    expect(delivered.checks.find((check) => check.id === "article-memory")).toMatchObject({ ok: false, blocking: false });
    expect(readingsOf(task.id)?.articleMemory?.status).toBe("failed");
    expect(db().task(task.id)?.meta.readingDeliveryLevel).toBe("complete");
  });

  test("a memory proposal failure still leaves the validated brief deliverable", () => {
    const saved = source();
    const task = taskFor(saved, { articleDelivery: "read-and-remember", articleRequest: `阅读 ${WECHAT}` });
    const delivered = articleReadingCapability.deliver(task, answer(), host({
      proposeMemory: () => { throw new Error("synthetic proposal failure"); },
    }));

    expect(delivered.result).toContain("内容摘要");
    expect(delivered.checks.find((check) => check.id === "article-memory")).toMatchObject({ ok: false, blocking: false });
    expect(readingsOf(task.id)?.articleMemory?.status).toBe("failed");
  });

  test("save-only delivery never claims memory work and does not call the memory host", () => {
    const saved = source();
    const task = taskFor(saved, { articleDelivery: "save" });
    let called = false;
    const delivered = articleReadingCapability.deliver(task, answer(), host({
      commitMemory: () => { called = true; return []; },
      proposeMemory: () => { called = true; return []; },
    }));

    expect(called).toBe(false);
    expect(delivered.result).toContain("已收藏并结构化保存");
    expect(delivered.result).not.toContain("已记忆");
    expect(readingsOf(task.id)?.articleMemory?.status).toBe("not_requested");
    expect(db().task(task.id)?.meta.readingDeliveryLevel).toBe("complete");
  });

  test("summary-only readings still publish the summary and record the grade", () => {
    const saved = source();
    const task = taskFor(saved);
    const delivered = articleReadingCapability.deliver(task, JSON.stringify({
      summary: "仅摘要的合成阅读。",
      summaryEvidenceIds: ["wechat-e1", "wechat-e2"],
      evidenceIds: ["wechat-e1", "wechat-e2"],
      language: "zh",
    }), host());

    expect(delivered.result).toContain("仅摘要的合成阅读");
    expect(db().task(task.id)?.meta.readingDeliveryLevel).toBe("summary_only");
    expect(delivered.checks.find((check) => check.id === "article-delivery")?.detail).toContain("摘要");
  });

  test("an auxiliary failure is isolated without exposing a secret or a URL path", () => {
    const failed = runOptionalArticleStep(() => {
      throw new Error("indexing failed at https://example.test/private/path?xsec_token=SECRET&key=abc");
    });
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error("unreachable");
    expect(failed.detail).not.toContain("SECRET");
    expect(failed.detail).not.toContain("private/path");
    expect(safeArticleDeliveryDiagnostic(new Error("Bearer abcdefghijklmnopqrstuvwxyz0123456789"))).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });
});

describe("durable brief validation", () => {
  test("a brief from a replaced request is never published", () => {
    const saved = source();
    const task = taskFor(saved);
    db().patchTask(task.id, { meta: { ...db().task(task.id)!.meta, articleRequestId: "replacement-request" } });

    expect(() => articleReadingCapability.deliver(task, answer(), host())).toThrow();
    expect(readingsOf(task.id)?.articleUnderstanding?.briefText).toBeUndefined();
    const check = validateDurableArticleBrief(task, saved.id);
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.code).toBe("stale-request");
  });

  test("a saved reading that does not cover every excerpt is rejected", () => {
    const saved = source();
    const task = taskFor(saved);
    const delivered = articleReadingCapability.deliver(task, answer(), host());
    expect(delivered.result).toContain("内容摘要");

    const current = readingsOf(task.id)!;
    const broken: ArticleUnderstanding = {
      ...current.articleUnderstanding!,
      evidenceIds: ["wechat-e1"],
    };
    db().putSavedSource({ ...current, articleUnderstanding: broken, updatedAt: Date.now() });
    const check = validateDurableArticleBrief(task, saved.id);
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.code).toBe("incomplete-evidence");
  });

  test("a brief whose stored text differs from the reading is rejected", () => {
    const saved = source();
    const task = taskFor(saved);
    articleReadingCapability.deliver(task, answer(), host());

    const current = readingsOf(task.id)!;
    const understanding = { ...current.articleUnderstanding!, briefText: "旧的未验证速览" };
    db().putSavedSource({ ...current, articleUnderstanding: understanding, updatedAt: Date.now() });
    const check = validateDurableArticleBrief(task, saved.id);
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.code).toBe("brief-mismatch");
  });

  test("omitted fields are carried as structural names, never as source text", () => {
    const saved = source();
    const task = taskFor(saved);
    articleReadingCapability.deliver(task, answer(), host());

    const current = readingsOf(task.id)!;
    const understanding = {
      ...current.articleUnderstanding!,
      deliveryLevel: "partial" as const,
      omittedFields: ["affiliations", "not a source field", "entities", "affiliations"],
    };
    const expectedBrief = renderArticleBrief({ ...current, articleUnderstanding: understanding }, "zh");
    db().putSavedSource({
      ...current,
      articleUnderstanding: { ...understanding, briefText: expectedBrief },
      updatedAt: Date.now(),
    });

    const check = validateDurableArticleBrief(task, saved.id);
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(check.value.level).toBe("partial");
    expect(check.value.omittedFields).toEqual(["entities", "affiliations"]);
    expect(normalizedOmittedFields(understanding)).toEqual(["entities", "affiliations"]);
  });

  test("validated grade labels survive the older library shape without changing the reading", () => {
    const saved = source();
    const task = taskFor(saved);
    articleReadingCapability.deliver(task, answer(), host());

    const current = readingsOf(task.id)!;
    const graded = {
      ...current.articleUnderstanding!,
      deliveryLevel: "partial" as const,
      omittedFields: ["entities", "affiliations"],
    };
    const gradedBrief = renderArticleBrief({ ...current, articleUnderstanding: graded }, "zh");
    db().putSavedSource({
      ...current,
      articleUnderstanding: { ...graded, briefText: gradedBrief },
      updatedAt: Date.now(),
    });
    // A memory-state update goes through the library normalizer and would otherwise drop the labels.
    saveArticleMemoryState(db().savedSource(saved.id)!, { status: "not_requested", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null }, "zh");
    preserveReadingGrade(saved.id, graded, "zh");

    const after = readingsOf(task.id)!.articleUnderstanding as ArticleUnderstanding & {
      deliveryLevel?: "complete" | "partial" | "summary_only" | "unavailable";
      omittedFields?: string[];
    };
    expect(after?.deliveryLevel).toBe("partial");
    expect(after?.omittedFields).toEqual(["entities", "affiliations"]);
    const check = validateDurableArticleBrief(task, saved.id);
    expect(check.ok).toBe(true);
  });

  test("a pending or unavailable reading cannot be delivered", () => {
    const saved = source();
    const task = taskFor(saved);
    const pending = { ...emptyUnderstanding(), status: "pending" as const };
    const brief = "等待中的速览";
    db().putSavedSource({ ...saved, articleUnderstanding: { ...pending, briefText: brief }, updatedAt: Date.now() });
    const check = validateDurableArticleBrief(task, saved.id);
    expect(check.ok).toBe(false);
    expect(check.ok ? "" : check.code).toBe("no-reading");
    expect(readingDeliveryLevel(pending)).toBe("unavailable");
  });
});

function claim(text: string, ...ids: string[]): ArticleClaim {
  return { text, evidenceIds: ids };
}

function emptyUnderstanding(overrides: Partial<ArticleUnderstanding> = {}): ArticleUnderstanding {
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
    generatedAt: Date.now(),
    ...overrides,
  };
}

describe("paper metadata provenance", () => {
  test("trusted metadata authors fill the paper side while absent affiliations stay absent", () => {
    const reading = emptyUnderstanding({
      status: "complete",
      researchQuestion: "合成问题？",
      researchQuestionEvidenceIds: ["paper-p1"],
      conclusions: [claim("论文结论。", "paper-p1")],
      methods: [claim("论文方法。", "paper-p1")],
      data: [{ name: "论文数据", source: null, sample: null, variables: [], availability: null, evidenceIds: ["paper-p1"] }],
      findings: [claim("论文发现。", "paper-p2")],
      firstAuthor: "公众号误写的作者",
      affiliations: ["公众号所属机构"],
      authorEvidenceIds: ["wechat-e1"],
      evidenceIds: ["paper-p1", "paper-p2", "wechat-e1"],
      wechatCommentary: [claim("公众号观点。", "wechat-e1")],
    });
    const result = paperAttribution(reading, [...paperEvidence, evidence[0]!], {
      doi: DOI, pmid: null, arxiv: null, title: "合成论文", authors: ["可信作者"], year: 2026, venue: "合成期刊",
      type: "article", url: PAPER, volume: null, issue: null, pages: null,
      firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    });

    expect(result.paper.firstAuthor).toBe("可信作者");
    expect(result.paper.affiliations).toEqual([]);
    expect(result.paper.firstAffiliation).toBeNull();
    expect(result.paper.conclusions).toEqual(reading.conclusions);
    // The unsupported model author claim was never promoted to the paper.
    expect(result.paper.correspondingAuthors).toEqual([]);
    expect(result.shared.affiliations).toEqual(["公众号所属机构"]);
    // Commentary is still commentary, even with a trusted paper identity.
    expect(result.shared.wechatCommentary).toEqual(reading.wechatCommentary);
    expect(result.paper.wechatCommentary).toEqual([]);
  });

  test("a conflicting DOI fails closed instead of attributing claims to either paper", () => {
    const reading = emptyUnderstanding({
      status: "complete",
      researchQuestion: "合成问题？",
      researchQuestionEvidenceIds: ["paper-p1"],
      conclusions: [claim("论文结论。", "paper-p1")],
      methods: [claim("论文方法。", "paper-p1")],
      data: [{ name: "论文数据", source: null, sample: null, variables: [], availability: null, evidenceIds: ["paper-p1"] }],
      findings: [claim("论文发现。", "paper-p2")],
      firstAuthor: "模型作者",
      affiliations: ["模型机构"],
      authorEvidenceIds: ["paper-p1"],
      evidenceIds: ["paper-p1", "paper-p2"],
    });
    const identity = paperIdentity({
      doi: "10.1038/other-paper", pmid: null, arxiv: null, title: null, authors: ["另一个作者"], year: null, venue: null,
      type: null, url: "https://doi.org/10.1038/other-paper", volume: null, issue: null, pages: null,
      firstAuthor: "另一个作者", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    }, paperEvidence);
    expect(identity.status).toBe("conflict");

    const result = paperAttribution(reading, paperEvidence, {
      doi: "10.1038/other-paper", pmid: null, arxiv: null, title: null, authors: ["另一个作者"], year: null, venue: null,
      type: null, url: "https://doi.org/10.1038/other-paper", volume: null, issue: null, pages: null,
      firstAuthor: "另一个作者", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    });
    expect(result.paper.status).toBe("unavailable");
    expect(result.paper.conclusions).toEqual([]);
    expect(result.paper.firstAuthor).toBeNull();
    expect(result.shared.conclusions).toEqual(reading.conclusions);
    expect(result.paper.gaps.join(" ")).toContain("身份");
    expect(result.mixed).toBe(false);
  });

  test("commentary that cites paper evidence does not become the paper's own claim", () => {
    const reading = emptyUnderstanding({
      wechatCommentary: [claim("公众号引用了论文证据后提出的观点。", "paper-p1")],
      vicbotCommentary: [claim("VicBot 的合成点评。", "paper-p2")],
      evidenceIds: ["paper-p1", "paper-p2"],
    });
    const result = paperAttribution(reading, paperEvidence, {
      doi: DOI, pmid: null, arxiv: null, title: null, authors: ["可信作者"], year: null, venue: null,
      type: null, url: PAPER, volume: null, issue: null, pages: null,
      firstAuthor: "可信作者", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    });

    expect(result.paper.status).toBe("unavailable");
    expect(result.paper.wechatCommentary).toEqual([]);
    expect(result.paper.vicbotCommentary).toEqual([]);
    expect(result.shared.wechatCommentary).toEqual(reading.wechatCommentary);
    expect(result.shared.vicbotCommentary).toEqual(reading.vicbotCommentary);
  });
});
