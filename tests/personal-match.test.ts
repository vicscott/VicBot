import { beforeEach, expect, test } from "bun:test";
import { Store, db, newId, useStore } from "../src/store";
import { matchPersonalItems } from "../src/answer/personal-match";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { AnswerHistoryEvidence, ReadingActivity, SnapshotItem } from "../src/answer/types";
import type { EmbeddingProvider } from "../src/semantic";
import type {
  ArticleUnderstanding,
  LibraryCard,
  SavedSource,
} from "../src/types";
import { EMPTY_ARTICLE_UNDERSTANDING } from "../src/types";

const NOW = 1_700_000_000_000;
let serial = 0;

function query(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "search",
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

function understanding(overrides: Partial<ArticleUnderstanding> = {}): ArticleUnderstanding {
  return { ...EMPTY_ARTICLE_UNDERSTANDING, status: "complete", language: "en", ...overrides };
}

function card(overrides: Partial<LibraryCard> = {}): LibraryCard {
  return {
    topics: [],
    summary: "",
    kind: "",
    brief: "",
    kindId: "general",
    topicIds: [],
    topicLabels: [],
    language: "en",
    version: 2,
    fingerprint: "test",
    generatedAt: NOW,
    overridden: false,
    titleSuppressed: false,
    ...overrides,
  };
}

function saved(overrides: Partial<SavedSource> = {}): SavedSource {
  const id = overrides.id ?? newId("lib_test_");
  const source: SavedSource = {
    id,
    url: `https://example.org/${id}`,
    title: null,
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: NOW,
    updatedAt: NOW,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...overrides,
  };
  db().putSavedSource(source);
  return source;
}

function readingActivity(
  kind: ReadingActivity["kind"],
  actor: ReadingActivity["actor"] = "user",
  sourceId?: string,
  quote?: string,
): ReadingActivity {
  return {
    kind,
    actor,
    at: NOW + ++serial,
    evidenceId: `${kind}:${serial}`,
    coverage: "metadata",
    ...(sourceId ? { sourceId } : {}),
    ...(quote ? { quote } : {}),
  };
}

function history(overrides: Partial<AnswerHistoryEvidence> = {}): AnswerHistoryEvidence {
  return {
    sourceIds: [],
    confirmedRead: [],
    saved: [],
    discussed: [],
    forwarded: [],
    aiRead: [],
    recommended: [],
    originalPaper: null,
    quote: null,
    matchedBy: "content",
    personRead: false,
    ...overrides,
  };
}

function item(title: string, source: SavedSource | null, overrides: Partial<SnapshotItem> = {}): SnapshotItem {
  const activities = overrides.activities
    ?? (source ? [readingActivity("saved", source.origin === "manual" ? "user" : "vicbot", source.id)] : []);
  return {
    order: ++serial,
    key: source ? `source:${source.id}` : `unverified:${title}`,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "title", value: title.toLowerCase(), verified: false },
    relevance: "direct",
    state: "current",
    activities,
    scope: "personal:test",
    version: "1",
    objectKind: source ? "library" : "message",
    ...overrides,
  };
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  serial = 0;
});

test("include clauses combine as any or all, accept bilingual spellings, and exclusions win", async () => {
  const both = saved({ title: "Depression treatment trial" });
  const depression = saved({ title: "Depression cohort study" });
  const treatment = saved({ title: "Treatment adherence study" });
  const chinese = saved({ title: "抑郁症的治疗方法" });
  const unrelated = saved({ title: "Coral reef ecology" });
  const items = [
    item("Depression treatment trial", both),
    item("Depression cohort study", depression),
    item("Treatment adherence study", treatment),
    item("抑郁症的治疗方法", chinese),
    item("Coral reef ecology", unrelated),
  ];
  const clauses = [["depression", "抑郁症"], ["treatment", "治疗"]];

  const any = await matchPersonalItems(items, query({ include: clauses, combine: "any" }));
  expect(any.map((entry) => entry.title)).toEqual([
    "Depression treatment trial",
    "抑郁症的治疗方法",
    "Depression cohort study",
    "Treatment adherence study",
  ]);

  const all = await matchPersonalItems(items, query({ include: clauses, combine: "all" }));
  expect(all.map((entry) => entry.title)).toEqual(["Depression treatment trial", "抑郁症的治疗方法"]);

  const excluded = await matchPersonalItems(items, query({
    include: clauses,
    combine: "any",
    exclude: [["depression", "抑郁症"]],
  }));
  expect(excluded.map((entry) => entry.title)).toEqual(["Treatment adherence study"]);

  const noUnrelated = await matchPersonalItems(items, query({ include: [["depression"]], combine: "all" }));
  expect(noUnrelated.some((entry) => entry.title === "Coral reef ecology")).toBe(false);
});

test("source content, keywords, title, card and note are all searchable", async () => {
  const source = saved({
    title: "marker-title",
    note: "marker-note",
    tags: ["marker-tag"],
    articleEvidence: [{
      id: "e1",
      section: "abstract",
      text: "marker-evidence",
      sourceUrl: "https://example.org/evidence",
    }],
    articleUnderstanding: understanding({
      contentPrimary: "paper",
      keywords: ["marker-keyword"],
      summary: "marker-summary",
    }),
    libraryCard: card({
      topics: ["marker-card-topic"],
      summary: "marker-card-summary",
      kind: "marker-card-kind",
      brief: "marker-card-brief",
    }),
  });
  const record = item("marker-title", source);

  for (const term of [
    "marker-title",
    "marker-note",
    "marker-tag",
    "marker-evidence",
    "marker-keyword",
    "marker-summary",
    "marker-card-topic",
    "marker-card-summary",
    "marker-card-kind",
    "marker-card-brief",
  ]) {
    const result = await matchPersonalItems([record], query({ include: [[term]] }));
    expect(result).toHaveLength(1);
  }
  expect(await matchPersonalItems([record], query({ include: [["marker-absent"]] }))).toEqual([]);
});

test("history evidence is searchable, including a quote and the original-paper title", async () => {
  const row = item("A discussed row", null, {
    historyEvidence: history({
      quote: {
        text: "marker-history-quote",
        evidenceId: "message:1",
        actor: "user",
        coverage: "excerpt",
      },
      originalPaper: {
        title: "marker-original-title",
        doi: "10.1234/original",
        pmid: null,
        arxiv: null,
        url: null,
        sourceIds: [],
        paperText: true,
      },
    }),
  });
  expect(await matchPersonalItems([row], query({ include: [["marker-history-quote"]] }))).toEqual([row]);
  expect(await matchPersonalItems([row], query({ include: [["marker-original-title"]] }))).toEqual([row]);
});

test("a saved source is resolved from an activity sourceId, never from an item key or history ids", async () => {
  const source = saved({ title: "Library row", note: "only-in-library-note" });
  const keyOnly = item("History row", null, { key: `source:${source.id}` });
  expect(await matchPersonalItems([keyOnly], query({ include: [["only-in-library-note"]] }))).toEqual([]);

  const evidenceOnly = item("History row", null, {
    historyEvidence: history({ sourceIds: [source.id] }),
  });
  expect(await matchPersonalItems([evidenceOnly], query({ include: [["only-in-library-note"]] }))).toEqual([]);

  const linked = item("History row", source);
  expect(await matchPersonalItems([linked], query({ include: [["only-in-library-note"]] }))).toEqual([linked]);
});

test("kind paper includes a related commentary, while original stays strict", async () => {
  const paper = saved({
    title: "An original paper",
    doi: "10.1234/paper",
    articleUnderstanding: understanding({ contentPrimary: "paper" }),
  });
  const commentary = saved({
    url: "https://mp.weixin.qq.com/s/commentary",
    title: "A commentary on the paper",
    articleUnderstanding: understanding({ contentPrimary: "paper" }),
  });
  const review = saved({
    title: "A systematic review",
    articleUnderstanding: understanding({ contentPrimary: "review" }),
  });
  const tutorial = saved({
    title: "A practical tutorial",
    articleUnderstanding: understanding({ contentPrimary: "tutorial" }),
  });
  const cachedReview = saved({
    title: "Notes on a topic",
    libraryCard: card({ kindId: "review", kind: "Review", summary: "A cached card states the kind." }),
  });
  const items = [
    item("An original paper", paper),
    item("A commentary on the paper", commentary),
    item("A systematic review", review),
    item("A practical tutorial", tutorial),
    item("Notes on a topic", cachedReview),
  ];

  const papers = await matchPersonalItems(items, query({ kind: "paper" }));
  expect(papers.map((entry) => entry.title)).toEqual(["An original paper", "A commentary on the paper"]);

  const original = await matchPersonalItems(items, query({ kind: "original" }));
  expect(original.map((entry) => entry.title)).toEqual(["An original paper"]);

  const reviews = await matchPersonalItems(items, query({ kind: "review" }));
  expect(reviews.map((entry) => entry.title)).toEqual(["A systematic review", "Notes on a topic"]);

  const tutorials = await matchPersonalItems(items, query({ kind: "tutorial" }));
  expect(tutorials.map((entry) => entry.title)).toEqual(["A practical tutorial"]);
});

test("saved and discussed are filters; read retains candidates and ranks human-confirmed reading first", async () => {
  const savedSource = saved({ title: "Saved only" });
  const discussedSource = saved({ title: "Discussed only" });
  const botDiscussedSource = saved({ title: "Bot discussed only" });
  const confirmedSource = saved({ title: "Confirmed read" });
  const botReadSource = saved({ title: "Bot read only" });
  const savedOnly = item("Saved only", savedSource, {
    activities: [readingActivity("saved", "user", savedSource.id)],
  });
  const discussed = item("Discussed only", discussedSource, {
    activities: [readingActivity("discussed", "user", discussedSource.id)],
  });
  const botDiscussed = item("Bot discussed only", botDiscussedSource, {
    activities: [readingActivity("discussed", "vicbot", botDiscussedSource.id)],
  });
  const confirmed = item("Confirmed read", confirmedSource, {
    activities: [readingActivity("confirmed-read", "user", confirmedSource.id)],
  });
  const botRead = item("Bot read only", botReadSource, {
    activities: [readingActivity("bot-read", "vicbot", botReadSource.id)],
  });
  const items = [savedOnly, botDiscussed, botRead, discussed, confirmed];

  expect((await matchPersonalItems(items, query({ activity: "saved" }))).map((entry) => entry.title)).toEqual(["Saved only"]);
  expect((await matchPersonalItems(items, query({ activity: "discussed" }))).map((entry) => entry.title)).toEqual(["Discussed only"]);

  const read = await matchPersonalItems(items, query({ activity: "read" }));
  expect(read.map((entry) => entry.title)).toEqual([
    "Confirmed read",
    "Saved only",
    "Bot discussed only",
    "Bot read only",
    "Discussed only",
  ]);
  expect(read.find((entry) => entry.title === "Saved only")?.activities.some((activity) => activity.kind === "confirmed-read")).toBe(false);
  expect(read.find((entry) => entry.title === "Saved only")?.historyEvidence?.personRead ?? false).toBe(false);
});

test("equal scores keep the caller's order", async () => {
  const first = item("alpha first", null);
  const second = item("alpha second", null);
  const result = await matchPersonalItems([second, first], query({ include: [["alpha"]] }));
  expect(result).toEqual([second, first]);
});

test("matching does not mutate the input array or its items", async () => {
  const source = saved({ title: "Frozen source", note: "frozen note" });
  const first = Object.freeze(item("Frozen source", source));
  const second = Object.freeze(item("No source", null));
  const items = Object.freeze([first, second]);
  const before = JSON.stringify(items);
  const result = await matchPersonalItems(items as SnapshotItem[], query({ include: [["frozen"]] }));
  expect(result).toEqual([first]);
  expect(JSON.stringify(items)).toBe(before);
});

test("an optional provider reranks only eligible candidates and falls back on failure", async () => {
  const plain = item("alpha plain", null);
  const target = item("alpha target", null);
  const excluded = item("alpha target excluded", null);
  const items = [plain, target, excluded];

  class FakeProvider implements EmbeddingProvider {
    readonly id = "fake";
    readonly dimensions = 2;
    readonly calls: { purpose: "query" | "document"; texts: readonly string[] }[] = [];
    async embed(texts: readonly string[], purpose: "query" | "document"): Promise<readonly Float32Array[]> {
      this.calls.push({ purpose, texts });
      return texts.map((text) =>
        Float32Array.from(purpose === "query" || text.includes("target") ? [1, 0] : [0, 1]));
    }
  }

  const provider = new FakeProvider();
  const reranked = await matchPersonalItems(items, query({ include: [["alpha"]], exclude: [["excluded"]] }), provider);
  expect(reranked).toEqual([target, plain]);
  const docs = provider.calls.find((call) => call.purpose === "document")?.texts ?? [];
  expect(docs.some((text) => text.includes("excluded"))).toBe(false);

  class BrokenProvider implements EmbeddingProvider {
    readonly id = "broken";
    readonly dimensions = 2;
    async embed(): Promise<readonly Float32Array[]> {
      throw new Error("provider unavailable");
    }
  }
  expect(await matchPersonalItems(items, query({ include: [["alpha"]], exclude: [["excluded"]] }), new BrokenProvider()))
    .toEqual([plain, target]);

  class WrongSpaceProvider implements EmbeddingProvider {
    readonly id = "wrong-space";
    readonly dimensions = 2;
    async embed(texts: readonly string[]): Promise<readonly Float32Array[]> {
      return texts.map(() => Float32Array.from([1, 0, 0]));
    }
  }
  expect(await matchPersonalItems(items, query({ include: [["alpha"]], exclude: [["excluded"]] }), new WrongSpaceProvider()))
    .toEqual([plain, target]);
});
