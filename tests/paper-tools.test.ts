import { pdfFixture } from "./fixtures/pdf";
import { expect, test } from "bun:test";
import { extract, paper_search, paper_metadata, paper_read, type Candidate } from "../src/engine/paper-tools";
import { paperSession } from "../src/engine/paper-session";
import { makeTask } from "./workspace-comm-support";
import type { LookupDeps } from "../src/lookup";

const title = "Dynamic range of optical sensors",
  doi = "10.1111/demo.76";
const candidate: Candidate = {
  title,
  doi,
  authors: ["A Smith"],
  year: 2025,
  venue: "Optics",
  provider: "crossref",
  kind: "article",
  url: `https://doi.org/${doi}`,
};
const lookupHost = async () => [{ address: "1.1.1.1" }];
const record = (other = false, full = false): LookupDeps => ({
  lookupHost,
  request: async (address) => {
    const u = new URL(address);
    if (u.hostname === "api.crossref.org")
      return Response.json({
        message: {
          title: [other ? "Misleading title" : title],
          DOI: doi,
          author: [{ given: "A", family: "Smith", affiliation: [{ name: "Optical Lab" }] }],
          abstract: "We measured the range.",
        },
      });
    if (u.hostname === "api.openalex.org" && full) return Response.json({ doi, title, ids: { pmcid: "PMC3890" } });
    if (u.hostname === "www.ebi.ac.uk")
      return new Response(
        `<article><article-title>${title}</article-title><body><sec><p>${"Observations of light. ".repeat(60)} Only in text 93182</p></sec></body></article>`,
      );
    return new Response(null, { status: 503 });
  },
});

test("extract separates works and discards ungrounded identifiers, author and institution", async () => {
  const papers = await extract(`${title} by A Smith. Another DOI ${doi}`, async () =>
    JSON.stringify({ papers: [{ title, authors: ["A Smith", "Fake"], doi: "10.7777/fake", affiliations: ["Invented"] }, { doi }] }),
  );
  expect(papers.map((x) => x.query)).toEqual([title, doi]);
  expect(papers[0]?.authors).toEqual(["A Smith"]);
  expect(papers[0]?.affiliations).toEqual([]);
  expect(await extract("hello", async () => '{"papers":[]}')).toEqual([]);
  await expect(extract("hello", async () => '{"papers":false}')).rejects.toThrow();
});

test("search adapters tolerate outage, deduplicate and retain ambiguous matches", async () => {
  const other = { ...candidate, title: title + " II", doi: "10.1111/demo.72" };
  const result = await paper_search(title, {}, [
    async () => {
      throw Error("unavailable");
    },
    async () => [other, candidate],
    async () => [candidate],
  ]);
  expect(result.partial).toBeTrue();
  expect(result.papers.map((x) => x.doi)).toEqual([other.doi, doi]);
});

test("metadata requires matching identity and distinguishes abstract from body", async () => {
  await expect(paper_metadata(candidate, record(true))).rejects.toThrow();
  const paper = await paper_metadata(candidate, record());
  expect(paper.affiliations).toEqual(["Optical Lab"]);
  expect(await paper_read(paper, record())).toMatchObject({ level: "abstract", text: "We measured the range." });
  expect((await paper_read({ ...paper, abstract: "" }, record())).level).toBe("metadata");
  const indexed = await paper_metadata(candidate, record(false, true));
  expect(indexed.pmcid).toBe("PMC3890");
  const body = await paper_read(indexed, record(false, true));
  expect(body.level).toBe("full-text");
  expect(body.text).toContain("93182");
});

test("a failed HTML read falls back to a verified PDF and rejects a different title", async () => {
  const paper = await paper_metadata(candidate, record());
  const preprint = { ...paper, title: "Optical drift", doi: "10.48550/arxiv.2401.00123", abstract: "Only abstract" };
  const deps: LookupDeps = {
    lookupHost,
    request: async (url) =>
      url.includes("/pdf/")
        ? new Response(Uint8Array.from(pdfFixture("Optical drift: measured optical drift", 24)).buffer, { headers: { "content-type": "application/pdf" } })
        : new Response(null, { status: 404 }),
  };
  const body = await paper_read(preprint, deps);
  expect(body.level).toBe("full-text");
  expect(body.text).toContain("measured optical drift");
  expect((await paper_read({ ...preprint, title: "A different article" }, deps)).level).toBe("abstract");
});

test("A PubMed response can supply metadata even without a DOI", async () => {
  const deps: LookupDeps = {
    lookupHost,
    request: async () =>
      new Response(
        `<PubmedArticle><PMID>12345678</PMID><ArticleTitle>${title}</ArticleTitle><Journal><PubDate><Year>2023</Year></PubDate><Title>Optics</Title></Journal><AuthorList><Author><ForeName>A</ForeName><LastName>Smith</LastName><AffiliationInfo><Affiliation>Optical Lab</Affiliation></AffiliationInfo></Author></AuthorList><Abstract><AbstractText>We measured light.</AbstractText></Abstract></PubmedArticle>`,
      ),
  };
  const hit = await paper_search("PMID:12345678", deps);
  const meta = await paper_metadata(hit.papers[0]!, deps);
  expect(meta).toMatchObject({ year: 2023, venue: "Optics", affiliations: ["Optical Lab"], authors: ["A Smith"], doi: null });
  expect((await paper_read(meta, deps)).text).toBe("We measured light.");
  await expect(paper_search("10.1111/demo?token=secret", deps)).rejects.toThrow("anonymous");
});

test('same-title preprint and PMC availability notices cannot establish journal full text', async () => {
  const paper = await paper_metadata(candidate, record(false, true));
  for (const marker of ['<meta name="citation_doi" content="10.1101/2025.01.01.123456">', '<h2>Full Text Availability</h2>']) {
    const deps:LookupDeps={lookupHost,request:async url=>url.includes('ebi.ac.uk')?new Response(null,{status:404}):new Response(`<title>${title}</title><body><article>${marker}<section>${'abstract content '.repeat(90)}</section></article></body>`)};
    expect(await paper_read(paper,deps)).toMatchObject({level:'abstract',text:paper.abstract});
  }
});

test("connected queries, paper and page handles are scoped to the originating run", async () => {
  const api = paperSession("hello", true);
  const live = () => makeTask({ id: "isolated" });
  for (const name of ["paper_metadata", "paper_read", "paper_search"])
    await expect(api.call(name, { query: "private", candidate: "paper_other" }, live, AbortSignal.timeout(1000))).rejects.toThrow();
  await expect(api.call("extract", { url: "https://example.org/not-from-message" }, live, AbortSignal.timeout(1000))).rejects.toThrow(
    "permission",
  );
  await expect(api.call("extract", {}, live, AbortSignal.abort())).rejects.toThrow();
});
