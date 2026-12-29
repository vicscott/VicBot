import { expect, test } from "bun:test";
import { citedStudy, locateStudy } from "../src/reading-paper";
import { emptyArticleRecord } from "../src/article-store";
import type { ArticleRecord } from "../src/types";

const lookupHost = async () => [{ address: "1.1.1.1" }];

function record(text: string): ArticleRecord {
  const value = emptyArticleRecord();
  value.metadata.title = "公众号文章标题";
  value.evidence = [{ id: "e1", section: "body", text, sourceUrl: "https://mp.weixin.qq.com/s/test" }];
  return value;
}

const references =
  "参考资料 [1]Baldwin\u2011Brown, J. G., Smith, S., Reisinger, R. M., Peterson, B., Tristani\u2011Firouzi, M., Hernandez, E. H., Aston, K. I., Yandell, M., & Phadnis, N. (2026). Signatures of sex ratio distortion in humans. bioRxiv . " +
  "[2]Callaway, E. (2026, February 27). Is a ‘selfish gene’ making a Utah family have twice as many boys as girls? Nature [News]. doi:10.1038/d41586\u2011026\u201100505\u2011z。";

test("a study reference is read locally and the news reference is skipped", () => {
  expect(citedStudy(record(references))).toEqual({
    title: "Signatures of sex ratio distortion in humans",
    venue: "bioRxiv",
    year: 2026,
    author: "Baldwin-Brown",
  });
});

test("a news-only reference list does not name a study", () => {
  const newsOnly =
    "参考资料 [1]Callaway, E. (2026, February 27). Is a ‘selfish gene’ making a Utah family have twice as many boys as girls? Nature [News]. doi:10.1038/d41586\u2011026\u201100505\u2011z。";
  expect(citedStudy(record(newsOnly))).toBeNull();
});

test("two distinct study references are ambiguous", () => {
  const two =
    "参考资料 [1]Alpha, A. (2026). The first study title. Nature. [2]Beta, B. (2026). The second study title. Science.";
  expect(citedStudy(record(two))).toBeNull();
});

test("locateStudy confirms a title with Crossref and reads the PMCID from OpenAlex", async () => {
  const calls: string[] = [];
  const result = await locateStudy(record(references), {
    lookupHost,
    request: async (url) => {
      calls.push(url);
      const target = new URL(url);
      if (target.hostname === "api.crossref.org") {
        return Response.json({
          message: {
            items: [{
              DOI: "10.1234/study",
              title: ["Signatures of sex ratio distortion in humans"],
              author: [{ given: "Jason G.", family: "Baldwin-Brown" }],
              issued: { "date-parts": [[2026]] },
              "container-title": ["bioRxiv"],
              type: "posted-content",
              abstract: "<jats:p>The study <jats:italic>abstract</jats:italic>.</jats:p>",
            }],
          },
        });
      }
      if (target.hostname === "api.openalex.org") {
        return Response.json({
          id: "https://openalex.org/W1",
          doi: "https://doi.org/10.1234/study",
          title: "Signatures of sex ratio distortion in humans",
          publication_year: 2026,
          authorships: [{ author: { display_name: "Jason G. Baldwin-Brown" } }],
          primary_location: { source: { display_name: "bioRxiv" } },
          type: "preprint",
          ids: { pmcid: "https://www.ncbi.nlm.nih.gov/pmc/articles/12889636" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  expect(result?.candidate.doi).toBe("10.1234/study");
  expect(result?.candidate.provider).toBe("crossref");
  expect(result?.abstract).toBe("The study abstract.");
  expect(result?.pmcUrl).toBe("https://pmc.ncbi.nlm.nih.gov/articles/PMC12889636/");
  expect(calls).toHaveLength(2);
  const crossref = new URL(calls[0]!);
  expect(crossref.searchParams.get("query.title")).toBe("Signatures of sex ratio distortion in humans");
  expect(crossref.searchParams.get("rows")).toBe("3");
  expect(new URL(calls[1]!).hostname).toBe("api.openalex.org");
});

test("a titleless record may use an explicit non-news DOI", async () => {
  const value = emptyArticleRecord();
  value.paper = {
    doi: "10.1234/study",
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
  const work = {
    DOI: "10.1234/study",
    title: ["A title looked up by DOI"],
    author: [{ given: "Ada", family: "Lovelace" }],
    issued: { "date-parts": [[2025]] },
    "container-title": ["Journal of Tests"],
    abstract: "<jats:p>DOI abstract.</jats:p>",
  };
  const result = await locateStudy(value, {
    lookupHost,
    request: async (url) => {
      const target = new URL(url);
      if (target.hostname === "api.crossref.org") return Response.json({ message: work });
      return Response.json({
        id: "https://openalex.org/W2",
        doi: "https://doi.org/10.1234/study",
        title: "A title looked up by DOI",
        publication_year: 2025,
        authorships: [{ author: { display_name: "Generic OpenAlex Author" } }],
        primary_location: { source: { display_name: "Journal of Tests" } },
        type: "article",
      });
    },
  });
  expect(result?.candidate.doi).toBe("10.1234/study");
  expect(result?.abstract).toBe("DOI abstract.");
  expect(result?.pmcUrl).toBeNull();
});

test("a news DOI is never selected as the main paper", async () => {
  const value = emptyArticleRecord();
  value.paper = {
    doi: "10.1038/d41586-026-00505-z",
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
  let requests = 0;
  const result = await locateStudy(value, {
    lookupHost,
    request: async () => {
      requests += 1;
      return Response.json({});
    },
  });
  expect(result).toBeNull();
  expect(requests).toBe(0);
});
