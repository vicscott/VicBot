import { beforeEach, expect, test } from "bun:test";
import { articleRecoveryQueries, needsArticleRecovery, recoverArticlePaper } from "../src/article-recovery";
import { emptyArticleRecord } from "../src/article-store";
import { clearLookupCache } from "../src/lookup";
import type { ArticleRecord } from "../src/types";

const now = 1_700_000_000_000;
const lookupHost = async () => [{ address: "93.184.216.34" }];

beforeEach(() => {
  clearLookupCache();
});

function record(title: string, text = ""): ArticleRecord {
  const value = emptyArticleRecord();
  value.metadata.title = title;
  value.metadata.description = text;
  value.content.textChars = text.length;
  value.evidence = text ? [{ id: "e1", section: "body", text, sourceUrl: "https://mp.weixin.qq.com/s/test" }] : [];
  return value;
}

function work(title: string, doi = "10.1234/test", authors = ["Ada Lovelace"]) {
  return {
    results: [{
      id: "https://openalex.org/W1",
      doi: `https://doi.org/${doi}`,
      title,
      publication_year: 2026,
      authorships: authors.map((name) => ({ author: { display_name: name } })),
      primary_location: { source: { display_name: "Test Journal" } },
      type: "article",
      cited_by_count: 1,
    }],
  };
}

test("a strong title match resolves automatically and uses bounded catalog queries", async () => {
  const value = record("A strong title match for article recovery");
  const calls: string[] = [];
  const recovery = await recoverArticlePaper(value, {
    request: async (url) => {
      calls.push(url);
      return Response.json(work(value.metadata.title!));
    },
    lookupHost,
    now: () => now,
  });
  expect(calls).toHaveLength(1);
  expect(new URL(calls[0]!).hostname).toBe("api.openalex.org");
  expect(recovery.status).toBe("resolved");
  expect(recovery.selected?.doi).toBe("10.1234/test");
  expect(recovery.candidates).toHaveLength(1);
});

test("ambiguous matches stay visible and are never selected automatically", async () => {
  const value = record("A strong title match for article recovery");
  const recovery = await recoverArticlePaper(value, {
    request: async () => Response.json({
      results: [
        ...work(value.metadata.title!).results,
        { ...work("A strong title match for article recovery", "10.1234/other").results[0], cited_by_count: 100 },
      ],
    }),
    lookupHost,
    now: () => now,
  });
  expect(recovery.status).toBe("candidates");
  expect(recovery.selected).toBeNull();
  expect(recovery.candidates).toHaveLength(2);
});

test("Chinese titles and keyword/topic queries survive normalization", async () => {
  const value = record("单细胞测序质量控制方法研究", "本文提出一种新的单细胞测序质量控制方法，并使用空间转录组数据进行验证。");
  expect(articleRecoveryQueries(value)).toContain("title:单细胞测序质量控制方法研究");
  expect(articleRecoveryQueries(value).some((query) => query.startsWith("topic:"))).toBe(true);
  const recovery = await recoverArticlePaper(value, {
    request: async () => Response.json(work("单细胞测序质量控制方法研究")),
    lookupHost,
    now: () => now,
  });
  expect(recovery.status).toBe("resolved");
});

test("provider failure is reported honestly and no match is fabricated", async () => {
  const value = record("A title that cannot be looked up right now");
  const recovery = await recoverArticlePaper(value, {
    request: async () => new Response("unavailable", { status: 503, headers: { "retry-after": "1" } }),
    lookupHost,
    now: () => now,
  });
  expect(recovery.status).toBe("not_found");
  expect(recovery.selected).toBeNull();
  expect(recovery.reason).toContain("lookup failed");
});

test("recovery is needed until a paper identity or usable article title exists", () => {
  const missing = record("A title with no evidence or paper identity");
  expect(needsArticleRecovery(missing)).toBe(true);
  const readable = record("An ordinary commentary with readable evidence", "这篇文章没有指向论文，但提供了完整的文章正文内容。".repeat(30));
  expect(needsArticleRecovery(readable)).toBe(true);
  readable.paper = { doi: "10.1234/test", pmid: null, arxiv: null, title: "Paper", authors: [], year: null, venue: null, type: null, url: null, volume: null, issue: null, pages: null, firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null };
  expect(needsArticleRecovery(readable)).toBe(false);
  readable.paper = null;
  readable.metadata.title = null;
  expect(needsArticleRecovery(readable)).toBe(true);
});

test("topic matches with different titles remain candidates and are not auto-selected", async () => {
  const value = record("单细胞测序质量控制综述", "本文讨论单细胞测序质量控制、空间转录组和数据校正方法。".repeat(30));
  const queries: string[] = [];
  const recovery = await recoverArticlePaper(value, {
    request: async (url) => {
      const query = new URL(url).searchParams.get("filter") ?? new URL(url).searchParams.get("search") ?? "";
      queries.push(query);
      return Response.json(work("A different academic title about single-cell sequencing"));
    },
    lookupHost,
    now: () => now,
  });
  expect(queries.some((query) => !query.includes("单细胞测序质量控制综述"))).toBe(true);
  expect(recovery.status).toBe("candidates");
  expect(recovery.selected).toBeNull();
  expect(recovery.candidates).toHaveLength(1);
  expect(recovery.candidates[0]?.title).toBe("A different academic title about single-cell sequencing");
});

test("an article byline neither confirms nor vetoes an academic title match", async () => {
  const value = record("A strong title match for article recovery");
  value.metadata.author = "Ada Lovelace";
  const recovery = await recoverArticlePaper(value, {
    request: async () => Response.json(work(value.metadata.title!, "10.1234/conflict", ["Grace Hopper"])),
    lookupHost,
    now: () => now,
  });
  expect(recovery.status).toBe("resolved");
  expect(recovery.selected?.authors).toEqual(["Grace Hopper"]);
  expect(recovery.reason).toContain("byline is not treated as a paper author");
});

test("two equally strong title matches remain unselected", async () => {
  const value = record("A duplicated title for article recovery");
  const recovery = await recoverArticlePaper(value, {
    request: async () => Response.json({
      results: [
        ...work(value.metadata.title!, "10.1234/first", ["Ada"]).results,
        ...work(value.metadata.title!, "10.1234/second", ["Grace"]).results,
      ],
    }),
    lookupHost,
    now: () => now,
  });
  expect(recovery.selected).toBeNull();
  expect(recovery.status).toBe("candidates");
  expect(recovery.candidates).toHaveLength(2);
});
