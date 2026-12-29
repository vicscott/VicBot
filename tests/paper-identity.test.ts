import { expect, test } from "bun:test";
import { emptyArticleRecord } from "../src/article-store";
import { LOOKUP, parseLookupQuery } from "../src/lookup";
import { confirmPaper, paperClues } from "../src/paper-identity";
import type { ArticleRecord, PaperCandidate } from "../src/types";

type Paper = NonNullable<ArticleRecord["paper"]>;

function article(lead: string, title = "WeChat article"): ArticleRecord {
  const value = emptyArticleRecord();
  value.metadata.title = title;
  value.evidence = lead ? [{ id: "e1", section: "body", text: lead, sourceUrl: "https://mp.weixin.qq.com/s/test" }] : [];
  value.content.textChars = lead.length;
  return value;
}

function paper(overrides: Partial<Paper> = {}): Paper {
  const base: Paper = {
    doi: null, pmid: null, arxiv: null, title: null, authors: [], year: null, venue: null, type: null,
    url: null, volume: null, issue: null, pages: null, firstAuthor: null, correspondingAuthors: [],
    affiliations: [], firstAffiliation: null,
  };
  return Object.assign(base, overrides);
}

let candidateSeq = 0;
function candidate(overrides: Partial<PaperCandidate> = {}): PaperCandidate {
  candidateSeq += 1;
  const base: PaperCandidate = {
    url: `https://openalex.org/W${candidateSeq}`,
    title: "Untitled paper",
    authors: [],
    year: null,
    venue: null,
    doi: null,
    kind: "article",
    provider: "openalex",
    match: "title",
    savedId: null,
  };
  return Object.assign(base, overrides);
}

function expectLookupQueries(queries: string[]): void {
  expect(queries.length).toBeLessThanOrEqual(3);
  for (const query of queries) {
    expect(query.length).toBeLessThanOrEqual(LOOKUP.maxQueryChars);
    expect(() => parseLookupQuery(query)).not.toThrow();
  }
}

test("the opening title, identifier, year, venue and dataset produce at most three lookup queries", () => {
  const value = article(
    "2024年，该团队在 Nature 期刊发表题为“Single-cell atlas of the human brain”的论文，研究使用 UK Biobank 数据，DOI: 10.1038/s41586-024-00001-1。",
  );
  const clues = paperClues(value);
  expect(clues.titles).toEqual(["Single-cell atlas of the human brain"]);
  expect(clues.dois).toEqual(["10.1038/s41586-024-00001-1"]);
  expect(clues.queries).toEqual([
    "10.1038/s41586-024-00001-1",
    "title:Single-cell atlas of the human brain",
    "topic:UK Biobank Nature 2024",
  ]);
  expectLookupQueries(clues.queries);
  expect(clues.queries.map((query) => parseLookupQuery(query).kind)).toEqual(["doi", "title", "topic"]);
});

test("reference DOIs and bylines are not paper clues and cannot confirm a candidate", () => {
  const value = article("近日，某团队发表了一项研究。", "Cell丨一项新研究");
  value.metadata.author = "公众号编辑";
  value.evidence = [
    { id: "e1", section: "body", text: "近日，某团队发表了一项研究，讨论了疾病的治疗。", sourceUrl: "https://mp.weixin.qq.com/s/test" },
    { id: "e2", section: "参考文献", text: "Smith J. A cited paper. DOI: 10.1000/reference.123", sourceUrl: "https://mp.weixin.qq.com/s/test" },
  ];
  const clues = paperClues(value);
  expect(clues.titles).toEqual([]);
  expect(clues.dois).toEqual([]);
  expect(clues.queries).toEqual([]);

  const cited = candidate({ title: "A cited paper", doi: "10.1000/reference.123", authors: ["公众号编辑"] });
  const bylineOnly = confirmPaper(value, [cited]);
  expect(bylineOnly.selected).toBeNull();
  expect(bylineOnly.reason).toContain("kept for review");

  const prose = article("该研究引用了 DOI: 10.1000/other.456 的方法，但没有给出论文题名。");
  expect(paperClues(prose).dois).toEqual(["10.1000/other.456"]);
  const unrelated = confirmPaper(prose, [candidate({ title: "Some other paper", doi: "10.1000/other.456" })]);
  expect(unrelated.selected).toBeNull();
});

test("a page identifier confirms one candidate without using the WeChat byline as a paper author", () => {
  const value = article("本文介绍一项新的研究。");
  value.metadata.author = "公众号编辑";
  value.paper = paper({ doi: "10.1234/trusted" });
  const found = candidate({ title: "A paper title never printed in the article", doi: "10.1234/trusted", authors: ["Grace Hopper"] });
  const result = confirmPaper(value, [found]);
  expect(result.selected).toBe(found);
  expect(result.reason).toContain("identifier");

  const unrelated = confirmPaper(value, [candidate({ title: "Another paper", doi: "10.1234/other" })]);
  expect(unrelated.selected).toBeNull();
});

test("an explicit title confirms one candidate but same-title candidates stay unselected", () => {
  const value = article("文章题为“Deep learning for protein structure prediction”，作者讨论了 AlphaFold。");
  value.metadata.author = "公众号编辑";
  const exact = candidate({ title: "Deep learning for protein structure prediction" });
  expect(confirmPaper(value, [exact]).selected).toBe(exact);

  const first = candidate({ title: "Deep learning for protein structure prediction", doi: "10.1234/first" });
  const second = candidate({ title: "Deep learning for protein structure prediction", doi: "10.1234/second" });
  const ambiguous = confirmPaper(value, [first, second]);
  expect(ambiguous.selected).toBeNull();
  expect(ambiguous.reason).toContain("same-title");
});

test("multiple main papers keep every candidate unselected", () => {
  const value = article("本文比较两项研究。第一项题为“Single-cell atlas of the human brain”，第二项题为“Spatial transcriptomics of the mouse cortex”。");
  const one = candidate({ title: "Single-cell atlas of the human brain" });
  const two = candidate({ title: "Spatial transcriptomics of the mouse cortex" });
  const clues = paperClues(value);
  expect(clues.titles).toEqual(["Single-cell atlas of the human brain", "Spatial transcriptomics of the mouse cortex"]);
  expect(clues.queries).toEqual([
    "title:Single-cell atlas of the human brain",
    "title:Spatial transcriptomics of the mouse cortex",
  ]);
  expectLookupQueries(clues.queries);
  const result = confirmPaper(value, [one, two]);
  expect(result.selected).toBeNull();
  expect(result.reason).toContain("more than one paper");
});

test("a page identifier and an explicit title that disagree keep the candidates", () => {
  const value = article("文章题为“A study of protein folding”，并给出了 DOI: 10.1234/page。");
  value.paper = paper({ doi: "10.1234/page" });
  const byId = candidate({ title: "A completely different paper", doi: "10.1234/page" });
  const byTitle = candidate({ title: "A study of protein folding", doi: "10.1234/other" });
  const conflict = confirmPaper(value, [byId, byTitle]);
  expect(conflict.selected).toBeNull();
  expect(conflict.reason).toContain("different papers");

  const titleOnly = confirmPaper(value, [byTitle]);
  expect(titleOnly.selected).toBeNull();
  expect(titleOnly.reason).toContain("DOI conflicts");
});

test("year, venue and an English fragment can confirm only a uniquely corroborated candidate", () => {
  const value = article("2023年，研究团队在 Nature 期刊发表了一项关于 single-cell transcriptomics atlas of the human brain 的工作。");
  const matched = candidate({ title: "A single-cell transcriptomics atlas of the human brain", year: 2023, venue: "Nature" });
  const result = confirmPaper(value, [matched]);
  expect(result.selected).toBe(matched);
  expect(result.reason).toContain("corroborated");

  const rival = candidate({ title: "Single-cell transcriptomics atlas of the human brain", year: 2023, venue: "Nature", doi: "10.1234/rival" });
  const ambiguous = confirmPaper(value, [matched, rival]);
  expect(ambiguous.selected).toBeNull();
  expect(ambiguous.reason).toContain("Several candidates");

  const weak = article("2023年，研究团队在 Nature 期刊发表了一项新工作。");
  const weakMatch = candidate({ title: "An unrelated paper", year: 2023, venue: "Nature" });
  expect(confirmPaper(weak, [weakMatch]).selected).toBeNull();

  const wrongYear = candidate({ title: "A single-cell transcriptomics atlas of the human brain", year: 2020, venue: "Nature" });
  expect(confirmPaper(value, [wrongYear]).selected).toBeNull();
});

test("a dataset accession forms a bounded topic query and corroborates a single match", () => {
  const value = article("研究使用 GSE123456 数据集，2022年发表于 Nature。");
  const clues = paperClues(value);
  expect(clues.titles).toEqual([]);
  expect(clues.dois).toEqual([]);
  expect(clues.queries).toEqual(["topic:GSE123456 Nature 2022"]);
  expectLookupQueries(clues.queries);

  const matched = candidate({ title: "Single-cell atlas (GSE123456)", year: 2022, venue: "Nature" });
  expect(confirmPaper(value, [matched]).selected).toBe(matched);
});

test("an explicit Chinese title is kept separate from its journal", () => {
  const value = article("2021年，作者在《中华医学杂志》发表题为“单细胞测序揭示肿瘤免疫微环境”的论文。");
  const clues = paperClues(value);
  expect(clues.titles).toEqual(["单细胞测序揭示肿瘤免疫微环境"]);
  expect(clues.queries).toEqual(["title:单细胞测序揭示肿瘤免疫微环境"]);
  expectLookupQueries(clues.queries);
  expect(parseLookupQuery(clues.queries[0]!).kind).toBe("title");
});

test("a page arXiv identifier is queried and matched through its DOI form", () => {
  const value = article("本文介绍一项新的研究。");
  value.paper = paper({ arxiv: "2101.12345" });
  const clues = paperClues(value);
  expect(clues.queries).toEqual(["arxiv:2101.12345"]);
  expectLookupQueries(clues.queries);
  expect(parseLookupQuery(clues.queries[0]!).kind).toBe("doi");

  const found = candidate({ title: "A preprint about protein folding", doi: "10.48550/arXiv.2101.12345" });
  expect(confirmPaper(value, [found]).selected).toBe(found);
});

test("a page PMID confirms the matching PubMed candidate", () => {
  const value = article("本文介绍一项新的研究。");
  value.paper = paper({ pmid: "12345678" });
  const found = candidate({ title: "A paper found by its PubMed record", url: "https://pubmed.ncbi.nlm.nih.gov/12345678/" });
  const result = confirmPaper(value, [found]);
  expect(result.selected).toBe(found);
  expect(result.reason).toContain("identifier");
});

test("duplicate catalog rows for one DOI do not create a false same-title ambiguity", () => {
  const value = article("文章题为“A paper about protein folding”。");
  const first = candidate({ title: "A paper about protein folding", doi: "10.1234/same", url: "https://openalex.org/W1" });
  const second = candidate({ title: "A paper about protein folding", doi: "10.1234/same", url: "https://openalex.org/W2" });
  const result = confirmPaper(value, [first, second]);
  expect(result.selected).toBe(first);
});

test("the WeChat headline is not an explicit paper title", () => {
  const value = article("近日，一篇综述总结了该领域进展。", "Deep learning for protein structure prediction");
  const headlineOnly = candidate({ title: "Deep learning for protein structure prediction" });
  expect(paperClues(value).titles).toEqual([]);
  expect(confirmPaper(value, [headlineOnly]).selected).toBeNull();
});
