import { beforeEach, expect, test } from "bun:test";
import { clearLookupCache, LOOKUP, lookupPapers, normalizeDoi, parseLookupQuery } from "../src/lookup";

const NOW = 1_700_000_000_000;
const publicDns = async () => [{ address: "93.184.216.34" }];

function response(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function work(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "https://openalex.org/W123",
    doi: "https://doi.org/10.1038/nature12373",
    title: "A paper",
    publication_year: 2014,
    authorships: [{ author: { display_name: "Ada Lovelace" } }],
    primary_location: { source: { display_name: "Nature" } },
    type: "article",
    cited_by_count: 12,
    ...over,
  };
}

function crossref(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "ok",
    message: {
      DOI: "10.1038/nature12373",
      title: ["A paper"],
      author: [{ given: "Ada", family: "Lovelace" }],
      issued: { "date-parts": [[2014]] },
      "container-title": ["Nature"],
      type: "journal-article",
      URL: "https://example.com/paper",
      ...over,
    },
  };
}

function fake(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    request: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return handler(url, init);
    },
  };
}

const deps = (f: ReturnType<typeof fake>, now: () => number = () => NOW) => ({ request: f.request, lookupHost: publicDns, now });

beforeEach(() => {
  clearLookupCache();
});

test("one box parses identifiers before free text and leaves search queries explicit", () => {
  expect(parseLookupQuery("10.1038/nature12373")).toEqual({ kind: "doi", doi: "10.1038/nature12373" });
  expect(parseLookupQuery("doi: 10.1038/nature12373.")).toEqual({ kind: "doi", doi: "10.1038/nature12373" });
  expect(parseLookupQuery("https://doi.org/10.1038%2Fnature12373")).toEqual({ kind: "doi", doi: "10.1038/nature12373" });
  expect(parseLookupQuery("https://dx.doi.org/10.1038/NATURE12373")).toEqual({ kind: "doi", doi: "10.1038/nature12373" });
  expect(parseLookupQuery("https://arxiv.org/abs/1706.03762v5")).toEqual({ kind: "doi", doi: "10.48550/arxiv.1706.03762" });
  expect(parseLookupQuery("https://arxiv.org/pdf/1706.03762v5.pdf")).toEqual({ kind: "doi", doi: "10.48550/arxiv.1706.03762" });
  expect(parseLookupQuery("arXiv:1706.03762v2")).toEqual({ kind: "doi", doi: "10.48550/arxiv.1706.03762" });
  expect(parseLookupQuery("https://Example.COM/paper?x=1#section")).toEqual({ kind: "url", url: "https://example.com/paper?x=1" });

  expect(parseLookupQuery('"Attention Is All You Need" by Vaswani')).toEqual({ kind: "title", title: "Attention Is All You Need", author: "Vaswani" });
  expect(parseLookupQuery("attention is all you need by Vaswani")).toEqual({ kind: "title", title: "attention is all you need", author: "Vaswani" });
  expect(parseLookupQuery("title: Array programming with NumPy")).toEqual({ kind: "title", title: "Array programming with NumPy" });
  expect(parseLookupQuery("author: Vaswani")).toEqual({ kind: "author", author: "Vaswani" });
  expect(parseLookupQuery("Vaswani")).toEqual({ kind: "author", author: "Vaswani" });
  expect(parseLookupQuery("single-cell RNA-seq clustering 2024")).toEqual({ kind: "title", title: "single-cell RNA-seq clustering", year: 2024 });
  expect(parseLookupQuery("topic:single-cell RNA-seq clustering 2024")).toEqual({ kind: "topic", topic: "single-cell RNA-seq clustering", year: 2024 });

  expect(normalizeDoi(" https://doi.org/10.1038%2FNATURE12373 ")).toBe("10.1038/nature12373");
  expect(normalizeDoi("10.1/x")).toBeNull();
  expect(() => parseLookupQuery("https://user:pw@example.com/x")).toThrow("credentials");
  expect(() => parseLookupQuery("ftp://example.com/x")).toThrow("only public");
  expect(() => parseLookupQuery("")).toThrow("enter a title");
  expect(() => parseLookupQuery("x".repeat(LOOKUP.maxQueryChars + 1))).toThrow("longer than");
});

test("a DOI resolves to exactly that record and never a different DOI", async () => {
  const f = fake(() => response(work()));
  const r = await lookupPapers("https://doi.org/10.1038/NATURE12373", deps(f));

  expect(f.calls).toHaveLength(1);
  expect(new URL(f.calls[0]!.url).hostname).toBe("api.openalex.org");
  expect(f.calls[0]!.url).toContain("/works/https://doi.org/10.1038/nature12373");
  expect(f.calls[0]!.init.redirect).toBe("error");
  expect((f.calls[0]!.init.headers as Record<string, string>)["user-agent"]).toContain("VicBot");
  expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBeUndefined();

  expect(r.parsed).toEqual({ kind: "doi", doi: "10.1038/nature12373" });
  expect(r.exact).toBe(true);
  expect(r.providers).toEqual(["openalex"]);
  expect(r.candidates).toEqual([
    {
      url: "https://doi.org/10.1038/nature12373",
      title: "A paper",
      authors: ["Ada Lovelace"],
      year: 2014,
      venue: "Nature",
      doi: "10.1038/nature12373",
      kind: "article",
      provider: "openalex",
      match: "doi",
      savedId: null,
    },
  ]);
});

test("a mismatched OpenAlex DOI is discarded, then Crossref may confirm the identifier", async () => {
  const f = fake((url) => (url.includes("openalex") ? response(work({ doi: "https://doi.org/10.9999/wrong" })) : response(crossref())));
  const r = await lookupPapers("10.1038/nature12373", deps(f));

  expect(f.calls).toHaveLength(2);
  expect(new URL(f.calls[1]!.url).hostname).toBe("api.crossref.org");
  expect(decodeURIComponent(f.calls[1]!.url)).toContain("/works/10.1038/nature12373");
  expect(r.exact).toBe(true);
  expect(r.providers).toEqual(["crossref"]);
  expect(r.candidates[0]).toMatchObject({
    url: "https://doi.org/10.1038/nature12373",
    title: "A paper",
    authors: ["Ada Lovelace"],
    year: 2014,
    venue: "Nature",
    doi: "10.1038/nature12373",
    provider: "crossref",
    match: "doi",
  });
});

test("an unknown DOI says so and does not turn into a title search", async () => {
  const f = fake(() => response({ error: "Not Found" }, 404));
  const r = await lookupPapers("10.9999/nope", deps(f));
  expect(f.calls).toHaveLength(2);
  expect(r.exact).toBe(false);
  expect(r.candidates).toEqual([]);
  expect(r.providers).toEqual([]);
  expect(r.note).toContain("No catalog record was found for DOI 10.9999/nope");
});

test("title search stays on OpenAlex, dedupes, drops datasets and never claims exactness", async () => {
  const f = fake(() =>
    response({
      results: [
        work({ title: "Attention is all you need" }),
        work({ title: "Attention is all you need (duplicate)" }),
        work({ id: "https://openalex.org/W2", doi: "https://doi.org/10.1000/b", title: "A different paper", publication_year: 2018, type: "article" }),
        work({ id: "https://openalex.org/W3", doi: "https://doi.org/10.1000/review", title: "Attention is all you need: a review", type: "review" }),
        work({ id: "https://openalex.org/W4", doi: "https://doi.org/10.1000/data", title: "Attention dataset", type: "dataset" }),
      ],
    }),
  );
  const r = await lookupPapers("Attention is all you need", deps(f));

  expect(f.calls).toHaveLength(1);
  const params = new URL(f.calls[0]!.url).searchParams;
  expect(params.get("filter")).toBe("title.search:Attention is all you need");
  expect(params.get("per-page")).toBe("10");
  expect(r.exact).toBe(false);
  expect(r.providers).toEqual(["openalex"]);
  expect(r.candidates).toHaveLength(1);
  expect(r.candidates[0]!.title).toBe("Attention is all you need");
  expect(r.candidates.some((c) => c.title.includes("dataset"))).toBe(false);
  expect(r.candidates.filter((c) => c.doi === "10.1038/nature12373")).toHaveLength(1);
  expect(r.note).toBeNull();
});

test("a vague title query keeps up to three options instead of inventing confidence", async () => {
  const f = fake(() =>
    response({
      results: [
        work({ id: "https://openalex.org/W21", doi: "https://doi.org/10.1000/att1", title: "Attention in vision" }),
        work({ id: "https://openalex.org/W22", doi: "https://doi.org/10.1000/att2", title: "Attention and memory" }),
        work({ id: "https://openalex.org/W23", doi: "https://doi.org/10.1000/att3", title: "Attention mechanisms" }),
      ],
    }),
  );
  const r = await lookupPapers("attention", deps(f));
  expect(r.parsed).toEqual({ kind: "title", title: "attention" });
  expect(r.exact).toBe(false);
  expect(r.candidates).toHaveLength(LOOKUP.maxCandidates);
});

test("author and topic queries use structured OpenAlex filters, not provider relevance as confidence", async () => {
  const author = fake(() => response({ results: [work({ doi: "https://doi.org/10.1000/a" }), work({ id: "https://openalex.org/W2", doi: "https://doi.org/10.1000/b", title: "Second" })] }));
  const a = await lookupPapers("Vaswani", deps(author));
  const aParams = new URL(author.calls[0]!.url).searchParams;
  expect(a.parsed).toEqual({ kind: "author", author: "Vaswani" });
  expect(aParams.get("filter")).toBe("raw_author_name.search:Vaswani");
  expect(aParams.get("sort")).toBe("cited_by_count:desc");
  expect(a.candidates).toHaveLength(2);
  expect(a.exact).toBe(false);
  expect(a.candidates[0]!.title).toBe("A paper");

  const topic = fake(() => response({ results: [work()] }));
  const t = await lookupPapers("topic:single-cell RNA-seq clustering", deps(topic));
  const tParams = new URL(topic.calls[0]!.url).searchParams;
  expect(t.parsed).toEqual({ kind: "topic", topic: "single-cell RNA-seq clustering" });
  expect(tParams.get("search")).toBe("single-cell RNA-seq clustering");
  expect(tParams.get("filter")).toBeNull();
  expect(t.exact).toBe(false);
});

test("provider failures are reported honestly and do not fall through to Crossref text search", async () => {
  const down = fake(() => response({ error: "boom" }, 500));
  const r = await lookupPapers("single-cell RNA-seq clustering", deps(down));
  expect(down.calls).toHaveLength(1);
  expect(r.candidates).toEqual([]);
  expect(r.note).toContain("OpenAlex is unavailable");

  clearLookupCache();
  const limited = fake(() => response({ error: "slow down" }, 429, { "retry-after": "30" }));
  const l = await lookupPapers("another topic query", deps(limited));
  expect(l.candidates).toEqual([]);
  expect(l.note).toContain("rate-limiting");
});

test("provider strings and URLs are treated as untrusted metadata", async () => {
  const hostile = work({
    id: "javascript:alert(1)",
    doi: "https://doi.org/10.1038/nature12373",
    title: "<script>alert(1)</script> Real\u0001Title‮evil " + "x".repeat(600),
    authorships: [
      { author: { display_name: "Ada <b>Lovelace</b>\u0085" } },
      { author: { display_name: 42 } },
      { author: { display_name: "   " } },
    ],
    primary_location: { source: { display_name: "Nature‮" } },
  });
  const f = fake(() => response(hostile));
  const r = await lookupPapers("10.1038/nature12373", deps(f));
  const c = r.candidates[0]!;
  expect(c.url).toBe("https://doi.org/10.1038/nature12373");
  expect(c.title).not.toContain("<script>");
  expect(c.title).not.toMatch(/[\u0000-\u001F\u007F-\u009F‪-‮]/);
  expect(c.title.length).toBeLessThanOrEqual(LOOKUP.maxTitleChars);
  expect(c.authors).toEqual(["Ada Lovelace"]);
  expect(c.venue).toBe("Nature");

  clearLookupCache();
  const badUrl = fake(() => response(work({ doi: "javascript:alert(1)", id: "javascript:alert(2)" })));
  const none = await lookupPapers("10.1038/nature12373", deps(badUrl));
  expect(none.candidates).toEqual([]);
  expect(none.note).toContain("No catalog record");
});

test("lookups coalesce, cache under a hash and expire without logging the query", async () => {
  let release: ((r: Response) => void) | undefined;
  const f = fake(() => new Promise<Response>((resolve) => (release = resolve)));
  let now = NOW;
  const first = lookupPapers("a distinctive query", { request: f.request, lookupHost: publicDns, now: () => now });
  const second = lookupPapers("a distinctive query", { request: f.request, lookupHost: publicDns, now: () => now });
  await Bun.sleep(1);
  expect(f.calls).toHaveLength(1);
  release!(response({ results: [work()] }));
  const [a, b] = await Promise.all([first, second]);
  expect(a).toBe(b);

  const cached = await lookupPapers("a distinctive query", { request: f.request, lookupHost: publicDns, now: () => now });
  expect(cached).toBe(a);
  expect(f.calls).toHaveLength(1);

  now += LOOKUP.cacheMs + 1;
  const refreshed = lookupPapers("a distinctive query", { request: f.request, lookupHost: publicDns, now: () => now });
  await Bun.sleep(1);
  expect(f.calls).toHaveLength(2);
  release!(response({ results: [work()] }));
  await refreshed;
});
