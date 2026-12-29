import { beforeEach, expect, test } from "bun:test";
import {
  LIBRARY_CARD_VERSION,
  libraryCard,
  libraryCardBackfillState,
  libraryCardFingerprint,
  libraryCardTopics,
  pauseLibraryCardBackfill,
  resumeLibraryCardBackfill,
  runLibraryCardBackfill,
  setLibraryCardOverride,
  stopLibraryCardBackfill,
} from "../src/library-card";
import { db, Store, useStore } from "../src/store";
import { EMPTY_ARTICLE_UNDERSTANDING } from "../src/types";
import type { ArticleEvidence, ArticleUnderstanding, LibraryCard, SavedSource } from "../src/types";

function articleUnderstanding(over: Partial<ArticleUnderstanding> = {}): ArticleUnderstanding {
  return {
    ...EMPTY_ARTICLE_UNDERSTANDING,
    status: "complete",
    language: "zh",
    generatedAt: 1,
    ...over,
  };
}

const evidence: ArticleEvidence[] = [
  { id: "e1", section: "摘要", text: "研究评估大语言模型在临床诊断中的准确性，并比较患者数据上的表现。", sourceUrl: "https://example.org/a" },
];

function source(over: Partial<SavedSource> = {}): SavedSource {
  return {
    id: "lib_card",
    url: "https://example.org/a",
    title: null,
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
    ...over,
  };
}

beforeEach(() => {
  useStore(new Store(":memory:"));
});

test("a card takes its topics from saved tags, reading keywords and localized content labels", () => {
  const item = source({
    title: "大语言模型在临床诊断中的应用",
    tags: ["AI"],
    articleEvidence: evidence,
    articleUnderstanding: articleUnderstanding({
      contentPrimary: "paper",
      contentTags: ["review"],
      summary: "研究评估大语言模型在临床诊断中的准确性。",
      summaryEvidenceIds: ["e1"],
      researchQuestion: "大语言模型能否辅助临床诊断？",
      researchQuestionEvidenceIds: ["e1"],
      conclusions: [{ text: "模型可以提高诊断准确性。", evidenceIds: ["e1"] }],
      methods: [{ text: "在患者数据上评估模型。", evidenceIds: ["e1"] }],
      keywords: ["LLM", "clinical diagnosis"],
      evidenceIds: ["e1"],
    }),
  });

  expect(libraryCardTopics(item, "zh")).toEqual([
    { id: "tag:ai", path: "AI", label: "AI", origin: "tag" },
    { id: "keyword:llm", path: "LLM", label: "LLM", origin: "keyword" },
    { id: "keyword:clinical diagnosis", path: "clinical diagnosis", label: "clinical diagnosis", origin: "keyword" },
    { id: "content:review", path: "文献综述", label: "文献综述", origin: "content" },
  ]);

  const zh = libraryCard(item, "zh");
  expect(zh.kindId).toBe("paper");
  expect(zh.kind).toBe("论文");
  expect(zh.topics).toEqual(["AI", "LLM", "clinical diagnosis", "文献综述"]);
  expect(zh.topicIds).toEqual(["tag:ai", "keyword:llm", "keyword:clinical diagnosis", "content:review"]);
  expect(zh.topicLabels).toEqual(zh.topics);
  expect(zh.summary).toBe("研究评估大语言模型在临床诊断中的准确性。");
  expect(zh.brief).toContain("**类型**: 论文");
  expect(zh.brief).toContain("**主题**: AI · LLM · clinical diagnosis · 文献综述");
  expect(zh.brief).toContain("模型可以提高诊断准确性。");

  const en = libraryCard(item, "en");
  expect(en.kind).toBe("Paper");
  expect(en.topics).toEqual(["AI", "LLM", "clinical diagnosis", "Review"]);
  expect(en.topicIds).toEqual(zh.topicIds);
  expect(en.brief).toContain("**Key points**:");
});

test("duplicate labels stay folded into one bounded topic list", () => {
  const item = source({
    tags: ["AI", "ai", "methods", "datasets", "review"],
    articleUnderstanding: articleUnderstanding({ contentPrimary: "paper", keywords: ["AI", "methodology"], contentTags: ["review"] }),
  });

  const topics = libraryCardTopics(item, "en");
  expect(topics.map((topic) => topic.path)).toEqual(["AI", "methods", "datasets", "review", "methodology"]);
  expect(topics.map((topic) => topic.id)).toEqual(["tag:ai", "tag:methods", "tag:datasets", "tag:review", "keyword:methodology"]);
});

test("generic page titles never become a card title, summary or topic", () => {
  const item = source({
    url: "https://mp.weixin.qq.com/s/generic",
    title: "微信公众平台",
    articleMetadata: {
      title: "微信公众平台文章",
      accountName: null,
      accountAlias: null,
      author: null,
      description: null,
      publishedAt: null,
      coverImage: null,
      articleType: "unknown",
      copyright: null,
    },
    articleEvidence: [{ id: "e1", section: "正文", text: "一篇关于真实研究的文章说明了可核验的结果。", sourceUrl: "https://mp.weixin.qq.com/s/generic" }],
    articleUnderstanding: articleUnderstanding({
      contentPrimary: "paper",
      summary: "文章说明了一项可核验的研究结果。",
      summaryEvidenceIds: ["e1"],
      evidenceIds: ["e1"],
    }),
  });

  const card = libraryCard(item, "zh");
  expect(card.titleSuppressed).toBe(true);
  expect(card.topics).toEqual([]);
  expect(card.summary).toBe("文章说明了一项可核验的研究结果。");
  expect(card.brief).not.toContain("微信公众平台");

  const titled = libraryCard(source({
    title: "微信公众平台",
    articlePaper: { ...EMPTY_PAPER(), title: "A real paper title" },
  }), "en");
  expect(titled.titleSuppressed).toBe(false);
  expect(titled.brief).toContain("A real paper title");
});

function EMPTY_PAPER(): NonNullable<SavedSource["articlePaper"]> {
  return {
    doi: null,
    pmid: null,
    arxiv: null,
    title: null,
    authors: [],
    year: null,
    venue: null,
    type: null,
    url: null,
    volume: null,
    issue: null,
    pages: null,
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
  };
}

test("a headline alone cannot revive the retired topic dictionary", () => {
  const item = source({
    title: "人工智能与大语言模型在临床诊断中的应用",
    articleEvidence: [{
      id: "e1",
      section: "正文",
      text: "本文讨论机器学习、深度学习、医学与临床诊断，但没有给出结构化关键词。",
      sourceUrl: "https://example.org/headline",
    }],
  });

  const card = libraryCard(item, "zh");
  expect(libraryCardTopics(item, "zh")).toEqual([]);
  expect(card.topics).toEqual([]);
  expect(card.topicIds).toEqual([]);
  expect(card.brief).not.toContain("**主题**");
  expect(card.brief).not.toContain("科技 /");
});

test("summaries fall back only to exact saved text and state when no evidence exists", () => {
  const read = libraryCard(source({
    articleEvidence: [{ id: "e1", section: "摘要", text: "文章说明了一个可核验的事实。", sourceUrl: "https://example.org/a" }],
  }), "zh");
  expect(read.summary).toBe("文章说明了一个可核验的事实。");
  expect(read.topics).toEqual([]);
  expect(read.brief).toContain("文章说明了一个可核验的事实。");

  const empty = libraryCard(source({ title: "A title without a body" }), "zh");
  expect(empty.summary).toBe("");
  expect(empty.topics).toEqual([]);
  expect(empty.brief).toContain("尚无可读正文证据");
  expect(empty.brief).toContain("A title without a body");
});

test("a row with missing or malformed metadata still yields a card without inventing topics", () => {
  const legacy: SavedSource = {
    ...source({ id: "lib_legacy", url: "https://example.org/legacy", title: "Legacy row" }),
    tags: undefined as unknown as string[],
    articleMetadata: null,
    articleUnderstanding: null,
  };

  const card = libraryCard(legacy, "en");
  expect(card.topics).toEqual([]);
  expect(card.topicIds).toEqual([]);
  expect(card.kind).toBe("General");
  expect(card.brief).toContain("**Type**: General");
  expect(card.brief).toContain("No readable article evidence is saved yet.");
});

test("person overrides replace generated topics and survive a regenerated card", async () => {
  const item = source({ title: "Tutorial notes", note: "keep this note", tags: ["user-tag"] });
  db().putSavedSource(item);
  expect(libraryCard(item, "zh").topics).toEqual(["user-tag"]);

  const saved = setLibraryCardOverride(item.id, {
    topics: ["自定义 / 主题"],
    summary: "人工摘要",
    kind: "人工类型",
  });
  expect(saved?.note).toBe("keep this note");
  expect(saved?.tags).toEqual(["user-tag"]);

  const card = libraryCard(saved!, "zh");
  expect(card.topics).toEqual(["自定义 / 主题"]);
  expect(card.topicIds).toEqual([]);
  expect(card.summary).toBe("人工摘要");
  expect(card.kind).toBe("人工类型");
  expect(card.overridden).toBe(true);

  const report = await runLibraryCardBackfill({ batchSize: 10, now: 50 });
  expect(report.written).toBe(1);
  expect(db().savedSource(item.id)?.libraryCard?.topics).toEqual(["自定义 / 主题"]);
  expect(db().savedSource(item.id)?.libraryCard?.summary).toBe("人工摘要");
  expect(db().savedSource(item.id)?.note).toBe("keep this note");
  expect(db().savedSource(item.id)?.tags).toEqual(["user-tag"]);
});

test("incremental backfill writes cards without touching updatedAt, notes or tags", async () => {
  const a = source({ id: "lib_a", url: "https://example.org/a", title: "A real article", note: "keep me", tags: ["AI"], createdAt: 1, updatedAt: 7 });
  const b = source({ id: "lib_b", url: "https://example.org/b", title: "微信公众平台", note: "second note", tags: ["other"], createdAt: 2, updatedAt: 8 });
  db().putSavedSource(a);
  db().putSavedSource(b);
  const columnBefore = db().db.query("SELECT updated_at FROM library WHERE id = ?").get(a.id) as { updated_at: number };

  let report = await runLibraryCardBackfill({ batchSize: 1, now: 100 });
  expect(report.written).toBe(1);
  expect(report.remaining).toBe(1);
  report = await runLibraryCardBackfill({ batchSize: 10, now: 200 });
  expect(report.written).toBe(1);
  expect(report.remaining).toBe(0);

  const after = db().savedSource(a.id)!;
  const columnAfter = db().db.query("SELECT updated_at FROM library WHERE id = ?").get(a.id) as { updated_at: number };
  expect(after.updatedAt).toBe(7);
  expect(columnBefore.updated_at).toBe(7);
  expect(columnAfter.updated_at).toBe(7);
  expect(after.note).toBe("keep me");
  expect(after.tags).toEqual(["AI"]);
  expect(after.libraryCard?.topics).toEqual(["AI"]);
  expect(after.libraryCard?.topicIds).toEqual(["tag:ai"]);
  expect(after.libraryCardJob?.status).toBe("ready");

  const unchanged = await runLibraryCardBackfill({ batchSize: 10, now: 300 });
  expect(unchanged.written).toBe(0);
  expect(unchanged.skipped).toBe(2);

  const c = source({ id: "lib_c", url: "https://example.org/c", title: "旅行攻略", note: "new note", tags: ["travel"], createdAt: 3, updatedAt: 9 });
  db().putSavedSource(c);
  const fresh = await runLibraryCardBackfill({ batchSize: 10, now: 400 });
  expect(fresh.written).toBe(1);
  expect(db().savedSource(c.id)?.libraryCard?.topics).toEqual(["travel"]);
});

test("a card cached under the retired dictionary is rebuilt instead of reviving old topics", async () => {
  const stale: LibraryCard = {
    topics: ["科技 / 人工智能 / 大语言模型", "科学 / 医学与临床"],
    summary: "旧摘要",
    kind: "论文",
    brief: "旧卡片",
    kindId: "paper",
    topicIds: ["llm", "medicine"],
    topicLabels: ["大语言模型", "医学与临床"],
    language: "zh",
    version: LIBRARY_CARD_VERSION - 1,
    fingerprint: "retired-dictionary",
    generatedAt: 1,
    overridden: false,
    titleSuppressed: false,
  };
  const item = source({
    id: "lib_stale",
    url: "https://example.org/stale",
    title: "大语言模型在临床诊断中的应用",
    tags: ["llm"],
    libraryCard: stale,
    articleUnderstanding: articleUnderstanding({ contentPrimary: "paper", keywords: ["clinical diagnosis"] }),
  });
  db().putSavedSource(item);

  const regenerated = libraryCard(db().savedSource(item.id)!, "zh");
  expect(regenerated.version).toBe(LIBRARY_CARD_VERSION);
  expect(regenerated.topics).toEqual(["llm", "clinical diagnosis"]);
  expect(regenerated.topics.some((topic) => topic.includes("科技") || topic.includes("人工智能"))).toBe(false);

  const report = await runLibraryCardBackfill({ batchSize: 10, now: 900 });
  expect(report.written).toBe(1);
  const stored = db().savedSource(item.id)!;
  expect(stored.libraryCard?.version).toBe(LIBRARY_CARD_VERSION);
  expect(stored.libraryCard?.topics).toEqual(["llm", "clinical diagnosis"]);
  expect(stored.libraryCard?.summary).not.toBe("旧摘要");
});

test("the card fingerprint covers every topic input, so a changed tag or reading regenerates it", () => {
  const base = source({ id: "lib_fp", url: "https://example.org/fp", title: "A saved source", tags: ["alpha"] });

  expect(libraryCardFingerprint({ ...base, tags: ["alpha"] })).toBe(libraryCardFingerprint(base));
  expect(libraryCardFingerprint({ ...base, tags: ["beta"] })).not.toBe(libraryCardFingerprint(base));
  expect(libraryCardFingerprint({ ...base, articleUnderstanding: articleUnderstanding({ keywords: ["gamma"] }) })).not.toBe(libraryCardFingerprint(base));
  expect(libraryCardFingerprint({ ...base, articleUnderstanding: articleUnderstanding({ contentTags: ["review"] }) })).not.toBe(libraryCardFingerprint(base));
  expect(libraryCardFingerprint({ ...base, libraryCardOverride: { topics: ["自定义"] } })).not.toBe(libraryCardFingerprint(base));
});

test("exhausted jobs stay failed until a retry is requested, and pause/resume is observable", async () => {
  const item = source({ id: "lib_retry", url: "https://example.org/retry", title: "Retry me" });
  db().putSavedSource(item);
  db().patchLibraryCard(item.id, null, { status: "failed", attempts: 3, nextAt: null, error: "boom", updatedAt: 1 });

  const exhausted = await runLibraryCardBackfill({ batchSize: 10, now: 500, maxAttempts: 3 });
  expect(exhausted.written).toBe(0);
  expect(db().savedSource(item.id)?.libraryCard).toBeNull();

  const retried = await runLibraryCardBackfill({ batchSize: 10, now: 600, maxAttempts: 3, retryFailed: true });
  expect(retried.written).toBe(1);
  expect(db().savedSource(item.id)?.libraryCardJob?.status).toBe("ready");

  expect(pauseLibraryCardBackfill().phase).toBe("paused");
  expect(libraryCardBackfillState().phase).toBe("paused");
  const resumed = await resumeLibraryCardBackfill({ pollMs: 0 });
  expect(resumed.written).toBe(0);
  expect(stopLibraryCardBackfill().phase).toBe("stopped");
});
