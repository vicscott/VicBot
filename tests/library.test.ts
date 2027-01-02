import { beforeEach, expect, test } from "bun:test";
import { createPairCode, redeemPairCode } from "../src/auth";
import { createTask } from "../src/engine/create";
import { annotateSaved, checkSource, checkedStatus, exportLibrary, libraryView, removeSource, saveSource, saveableUrl, updateSource, LIBRARY } from "../src/library";
import { routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import type { FetchedPage } from "../src/retrieval";
import type { LibraryView, PaperCandidate, PaperLookupResult, SavedSource } from "../src/types";

beforeEach(() => {
  useStore(new Store(":memory:"));
});

const page = (over: Partial<FetchedPage> = {}): FetchedPage => ({
  url: "https://example.com/a",
  finalUrl: "https://example.com/a",
  status: 200,
  contentType: "text/html",
  bytes: 12,
  text: "page body",
  error: null,
  blocked: false,
  ...over,
});

test("saving normalizes and dedupes by URL, merges tags and keeps the strongest provenance", () => {
  const task = createTask({ goal: "Read the policy", route: "explore", effort: "standard" });
  const first = saveSource(
    {
      url: " https://Example.COM:443/a?b=1#frag ",
      title: "  A   paper ",
      note: "why I saved it",
      tags: ["AI", "#ai", " Methods "],
      origin: "reported",
      originDetail: "reported via web_search",
      taskId: task.id,
    },
    { device: "d_full" },
  );
  expect(first.created).toBe(true);
  expect(first.item).toMatchObject({
    url: "https://example.com/a?b=1",
    title: "A paper",
    note: "why I saved it",
    tags: ["ai", "methods"],
    origin: "reported",
    originDetail: "reported via web_search",
    taskId: task.id,
    rootId: task.rootId,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
  });
  expect(first.item.id.startsWith("lib_")).toBe(true);
  expect(db().countSavedSources()).toBe(1);
  expect(db().savedSourceByUrl("https://example.com/a?b=1")?.id).toBe(first.item.id);

  const second = saveSource({ url: "https://example.com/a?b=1", title: "Better title", tags: ["review"], origin: "cited", originDetail: "cited in answer", taskId: task.id }, { device: "d_full" });
  expect(second.created).toBe(false);
  expect(second.item.id).toBe(first.item.id);
  expect(second.item.title).toBe("A paper");
  expect(second.item.note).toBe("why I saved it");
  expect(second.item.tags).toEqual(["ai", "methods", "review"]);
  expect(second.item.origin).toBe("cited");
  expect(second.item.originDetail).toBe("cited in answer");
  expect(second.item.createdAt).toBe(first.item.createdAt);
  expect(second.item.updatedAt).toBeGreaterThanOrEqual(first.item.updatedAt);

  const weaker = saveSource({ url: "https://example.com/a?b=1", origin: "manual", note: "a different note", title: "A different title" });
  expect(weaker.item.origin).toBe("cited");
  expect(weaker.item.note).toBe("why I saved it");
  expect(weaker.item.title).toBe("A paper");
  expect(db().countSavedSources()).toBe(1);

  const manual = saveSource({ url: "https://example.org/manual", origin: "manual" });
  expect(manual.item.title).toBeNull();
  const upgraded = saveSource({ url: "https://example.org/manual", title: "Filled later", origin: "observed", originDetail: "seen in a tool input", taskId: task.id });
  expect(upgraded.item.origin).toBe("observed");
  expect(upgraded.item.originDetail).toBe("seen in a tool input");
  expect(upgraded.item.title).toBe("Filled later");
  expect(upgraded.item.taskId).toBe(task.id);
  expect(manual.item.id).toBe(upgraded.item.id);
});

test("saving refuses local, credentialed and otherwise unfetchable URLs", () => {
  for (const url of [
    "http://localhost/x",
    "http://127.0.0.1/x",
    "http://10.0.0.5/x",
    "http://172.16.0.1/x",
    "http://192.168.1.4/x",
    "http://[::1]/x",
    "http://example.local/x",
    "https://example.internal/x",
    "http://home.arpa/x",
    "http://local/x",
    "https://printer.lan/x",
    "ftp://example.com/x",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://user:pw@example.com/x",
    "https://example.com:8443/x",
    "https://example.com/truncated…",
  ]) {
    expect(() => saveSource({ url })).toThrow();
  }
  expect(() => saveSource({ url: "https://user:pw@example.com/x" })).toThrow("credentials");
  expect(() => saveSource({ url: "https://example.com:8443/x" })).toThrow("ports 80");
  expect(() => saveSource({ url: "http://10.0.0.5/x" })).toThrow("local and private");
  for (const url of ['http://192.0.2.1/x', 'http://198.51.100.1/x', 'https://198.18.1.134/x']) {
    expect(saveSource({ url }).item.url).toBe(url);
  }
  expect(saveableUrl("https://EXAMPLE.com")).toBe("https://example.com/");
  expect(saveableUrl("https://example.com/a#frag")).toBe("https://example.com/a");
});

test("the library refuses a new source at its cap but still merges an existing one", () => {
  const original = LIBRARY.maxItems;
  LIBRARY.maxItems = 2;
  try {
    saveSource({ url: "https://example.com/one" });
    saveSource({ url: "https://example.com/two" });
    expect(() => saveSource({ url: "https://example.com/three" })).toThrow("full");
    const merged = saveSource({ url: "https://example.com/one", tags: ["kept"] });
    expect(merged.created).toBe(false);
    expect(merged.item.tags).toEqual(["kept"]);
    expect(db().countSavedSources()).toBe(2);
  } finally {
    LIBRARY.maxItems = original;
  }
});

test("saving validates the person's fields and provenance", () => {
  expect(() => saveSource({ url: "https://example.com/a", title: "x".repeat(LIBRARY.titleChars + 1) })).toThrow("title is longer");
  expect(() => saveSource({ url: "https://example.com/a", note: "x".repeat(LIBRARY.noteChars + 1) })).toThrow("note is longer");
  expect(() => saveSource({ url: "https://example.com/a", tags: ["x".repeat(LIBRARY.tagChars + 1)] })).toThrow("tag is longer");
  expect(() => saveSource({ url: "https://example.com/a", tags: Array.from({ length: LIBRARY.tags + 1 }, (_, i) => `t${i}`) })).toThrow("at most");
  expect(() => saveSource({ url: "https://example.com/a", tags: "policy" })).toThrow("array");
  expect(() => saveSource({ url: "https://example.com/a", origin: "invented" })).toThrow("origin");
  expect(() => saveSource({ url: "https://example.com/a", taskId: "t_missing" })).toThrow("no such task");
  expect(() => saveSource({ url: "" })).toThrow("url");
});

test("library search, edits and removal work over saved fields", () => {
  const a = saveSource({ url: "https://example.com/a", title: "Policy brief", note: "The policy changed in 2026", tags: ["policy", "health"] }).item;
  const b = saveSource({ url: "https://example.org/b", title: "Methods", note: "Cohort methods", tags: ["methods"] }).item;
  const c = saveSource({ url: "https://example.net/c", title: "Dataset", note: "Open dataset", tags: ["data"] }).item;

  const all = libraryView();
  expect(all).toMatchObject({ total: 3, matched: 3, cap: LIBRARY.maxItems });
  expect(all.items.map((x) => x.id)).toEqual([c.id, b.id, a.id]);
  expect(all.tags).toEqual(
    expect.arrayContaining([
      { tag: "policy", count: 1 },
      { tag: "methods", count: 1 },
      { tag: "data", count: 1 },
    ]),
  );

  expect(libraryView("policy").items.map((x) => x.id)).toEqual([a.id]);
  expect(libraryView("POLICY").matched).toBe(1);
  expect(libraryView("health").items.map((x) => x.id)).toEqual([a.id]);
  expect(libraryView("", "methods").items.map((x) => x.id)).toEqual([b.id]);
  expect(libraryView("", "#METHODS").matched).toBe(1);
  expect(libraryView("nothing matches").matched).toBe(0);
  expect(libraryView("", "missing").matched).toBe(0);

  const edited = updateSource(a.id, { title: "", note: "Revised note", tags: ["review", "policy"] }, { device: "d_standard" });
  expect(edited.title).toBeNull();
  expect(edited.note).toBe("Revised note");
  expect(edited.tags).toEqual(["review", "policy"]);
  expect(libraryView("changed").matched).toBe(0);
  expect(libraryView("revised").items.map((x) => x.id)).toEqual([a.id]);
  expect(libraryView("", "health").matched).toBe(0);
  expect(libraryView("", "review").matched).toBe(1);
  expect(() => updateSource(a.id, { tags: Array.from({ length: LIBRARY.tags + 1 }, (_, i) => `t${i}`) })).toThrow("at most");
  expect(db().savedSource(a.id)!.tags).toEqual(["review", "policy"]);
  expect(() => updateSource("lib_missing", { note: "x" })).toThrow("no such saved source");

  expect(db().ledgerRows().map((r) => r.action)).toEqual(expect.arrayContaining(["library.save", "library.update"]));
  expect(removeSource(a.id, { device: "d_standard" })).toBe(true);
  expect(removeSource(a.id)).toBe(false);
  expect(libraryView().total).toBe(2);
  expect(db().ledgerRows()[0]).toMatchObject({ action: "library.remove" });
});

test("catalog metadata fills blanks, dedupes by DOI, and is searchable", () => {
  const first = saveSource({
    url: "https://publisher.example/paper",
    title: "My title",
    note: "my note",
    doi: "https://doi.org/10.1038/NATURE12373",
    authors: ["Ada Lovelace"],
    year: 2014,
    venue: "Nature",
    metadataSource: "openalex",
  });
  expect(first.created).toBe(true);
  expect(first.item).toMatchObject({
    doi: "10.1038/nature12373",
    authors: ["Ada Lovelace"],
    year: 2014,
    venue: "Nature",
    metadataSource: "openalex",
  });
  expect(first.item.metadataFetchedAt).toBeGreaterThan(0);

  const second = saveSource({
    url: "https://doi.org/10.1038/nature12373",
    title: "Catalog title",
    note: "catalog note",
    doi: "10.1038/nature12373",
    authors: ["Different Author"],
    venue: "Other venue",
    metadataSource: "crossref",
  });
  expect(second.created).toBe(false);
  expect(second.mergedBy).toBe("doi");
  expect(second.item.id).toBe(first.item.id);
  expect(second.item.url).toBe("https://publisher.example/paper");
  expect(second.item.title).toBe("My title");
  expect(second.item.note).toBe("my note");
  expect(second.item.authors).toEqual(["Ada Lovelace"]);
  expect(second.item.venue).toBe("Nature");
  expect(second.item.metadataSource).toBe("openalex");
  expect(db().countSavedSources()).toBe(1);

  expect(libraryView("Ada Lovelace").items.map((x) => x.id)).toEqual([first.item.id]);
  expect(libraryView("nature").matched).toBe(1);
  expect(libraryView("10.1038/nature12373").matched).toBe(1);
  expect(libraryView("2014").matched).toBe(1);

  const edited = updateSource(first.item.id, { authors: ["Grace Hopper"], year: 1952, venue: "Proceedings", doi: "10.1000/other" });
  expect(edited).toMatchObject({
    authors: ["Grace Hopper"],
    year: 1952,
    venue: "Proceedings",
    doi: "10.1000/other",
    metadataSource: null,
    metadataFetchedAt: null,
  });
  expect(() => updateSource(first.item.id, { doi: "not a doi" })).toThrow("doi");
  expect(() => saveSource({ url: "https://example.com/x", authors: Array.from({ length: LIBRARY.authors + 1 }, (_, i) => `A${i}`) })).toThrow("at most");
  expect(() => saveSource({ url: "https://example.com/x", year: 999 })).toThrow("four-digit");
  expect(() => saveSource({ url: "https://example.com/x", metadataSource: "google" })).toThrow("metadataSource");
});

test("WeChat share parameters dedupe, and reading a card upgrades the same row to its paper", () => {
  const base = "https://mp.weixin.qq.com/s?__biz=MzA1&mid=265&idx=1&sn=fixture";
  const article = `${base}&chksm=old&scene=21#wechat_redirect`;
  const first = saveSource({
    url: article,
    articleUrl: article,
    title: "WeChat article",
    note: "NEJM Evidence重磅｜DIPLOMA-2 #PDAC #RPD",
    tags: ["pdac", "rpd"],
  });
  expect(first.created).toBe(true);
  expect(first.item.url).toBe(base);
  expect((first.item as SavedSource & { articleUrl?: string }).articleUrl).toBe(base);
  expect(db().countSavedSources()).toBe(1);

  const sharedAgain = saveSource({
    url: `${base}&chksm=new&scene=7`,
    articleUrl: `${base}&exportkey=share`,
  });
  expect(sharedAgain.created).toBe(false);
  expect(sharedAgain.item.id).toBe(first.item.id);
  expect(sharedAgain.item.tags).toEqual(["pdac", "rpd"]);
  expect(db().countSavedSources()).toBe(1);

  const paper = saveSource({
    url: "https://doi.org/10.1056/NEJMoa2401234",
    articleUrl: `${base}&chksm=third&scene=1`,
    title: "DIPLOMA-2: Adjuvant therapy in pancreatic cancer",
    doi: "10.1056/NEJMoa2401234",
    authors: ["A. Author"],
    year: 2026,
    venue: "NEJM Evidence",
    metadataSource: "crossref",
  });
  expect(paper.created).toBe(false);
  expect(paper.mergedBy).toBe("article");
  expect(paper.item.id).toBe(first.item.id);
  expect(paper.item.url).toBe("https://doi.org/10.1056/NEJMoa2401234");
  expect(paper.item.title).toBe("DIPLOMA-2: Adjuvant therapy in pancreatic cancer");
  expect(paper.item.note).toContain("DIPLOMA-2");
  expect(paper.item.tags).toEqual(["pdac", "rpd"]);
  expect(paper.item.authors).toEqual(["A. Author"]);
  expect(paper.item.venue).toBe("NEJM Evidence");
  expect(db().countSavedSources()).toBe(1);

  const candidate: PaperCandidate = {
    url: base,
    title: "DIPLOMA-2",
    authors: [],
    year: 2026,
    venue: null,
    doi: null,
    kind: null,
    provider: "url",
    match: "url",
    savedId: null,
  };
  expect(annotateSaved([candidate])[0]!.savedId).toBe(first.item.id);
});

test("lookup candidates are marked saved by URL or exact DOI", () => {
  const saved = saveSource({ url: "https://publisher.example/paper", doi: "10.1038/nature12373" }).item;
  const candidate = (over: Partial<PaperCandidate>): PaperCandidate => ({
    url: "https://doi.org/10.1038/nature12373",
    title: "A paper",
    authors: [],
    year: null,
    venue: null,
    doi: "10.1038/nature12373",
    kind: "article",
    provider: "openalex",
    match: "doi",
    savedId: null,
    ...over,
  });
  const [byDoi, byUrl, none] = annotateSaved([
    candidate({}),
    candidate({ doi: null, url: "https://publisher.example/paper" }),
    candidate({ doi: "10.1000/other", url: "https://example.com/other" }),
  ]);
  expect(byDoi!.savedId).toBe(saved.id);
  expect(byUrl!.savedId).toBe(saved.id);
  expect(none!.savedId).toBeNull();
  expect(annotateSaved([])).toEqual([]);
});

test("a check records reachability only and never stores the page body", async () => {
  const saved = saveSource({ url: "https://example.com/a", title: "A" }).item;
  const text = "SECRET PAGE BODY that must never be persisted";
  const reachable = await checkSource(saved.id, { device: "d_full" }, async (url) => page({ url, text, bytes: text.length }));
  expect(reachable).toMatchObject({ status: "reachable", httpStatus: 200, contentType: "text/html", bytes: text.length, checkError: null });
  expect(reachable.checkedAt).toBeGreaterThan(0);
  expect(JSON.stringify(db().savedSources())).not.toContain("SECRET PAGE BODY");
  expect(JSON.stringify(db().ledgerRows())).not.toContain("SECRET PAGE BODY");

  const unreadable = await checkSource(saved.id, null, async (url) => page({ url, status: 200, contentType: "application/pdf", text: null, bytes: 999, error: null }));
  expect(unreadable).toMatchObject({ status: "unreadable", httpStatus: 200, contentType: "application/pdf", bytes: 999 });

  const blocked = await checkSource(saved.id, null, async (url) => page({ url, blocked: true, status: null, contentType: null, text: null, bytes: 0, error: "blocked: local hostname" }));
  expect(blocked).toMatchObject({ status: "blocked", httpStatus: null, checkError: "blocked: local hostname" });

  const failed = await checkSource(saved.id, null, async (url) => page({ url, status: 404, text: null, bytes: 0, error: "HTTP 404" }));
  expect(failed).toMatchObject({ status: "failed", httpStatus: 404, checkError: "HTTP 404" });
  expect(db().savedSource(saved.id)!.status).toBe("failed");
  expect(db().ledgerRows().map((r) => r.action)).toContain("library.check");

  expect(checkedStatus(page({ status: 204, text: null, contentType: null }))).toBe("unreadable");
  expect(checkedStatus(page({ status: 500, text: null }))).toBe("failed");
  expect(() => checkSource("lib_missing", null, async () => page())).toThrow("no such saved source");

  const doomed = saveSource({ url: "https://example.org/doomed" }).item;
  await expect(
    checkSource(doomed.id, null, async () => {
      removeSource(doomed.id);
      return page();
    }),
  ).rejects.toThrow("removed during");
  expect(db().savedSource(doomed.id)).toBeNull();

  let release: ((p: FetchedPage) => void) | undefined;
  const pending = checkSource(saved.id, null, () => new Promise<FetchedPage>((resolve) => (release = resolve)));
  await Bun.sleep(1);
  let secondError = "";
  try {
    await checkSource(saved.id, null, async () => page());
  } catch (err) {
    secondError = (err as Error).message;
  }
  expect(secondError).toContain("already running");
  release!(page());
  await pending;
});

test("BibTeX and RIS exports escape fields and state what the check means", async () => {
  expect(exportLibrary("bibtex").body).toContain("No saved sources");
  expect(exportLibrary("ris").body).toBe("");
  expect(() => exportLibrary("pdf")).toThrow("format");

  const saved = saveSource({
    url: "https://example.com/paper?q=1&x=2",
    title: "Research & Methods {A} 100%_#",
    note: "First line\nsecond line",
    tags: ["methods", "review"],
    origin: "cited",
    originDetail: "cited in an answer",
  }).item;
  await checkSource(saved.id, null, async (url) => page({ url, text: "body", bytes: 4 }));

  const bib = exportLibrary("bibtex");
  expect(bib.filename).toBe("vicbot-library.bib");
  expect(bib.contentType).toContain("x-bibtex");
  expect(bib.body).toContain("@misc{vicbot");
  expect(bib.body).toContain("title = {Research \\& Methods \\textbraceleft{}A\\textbraceright{} 100\\%\\_\\#}");
  expect(bib.body).toContain("\\url{https://example.com/paper?q=1&x=2}");
  expect(bib.body).toContain("keywords = {methods, review}");
  expect(bib.body).toContain("Retrieval: reachable HTTP 200");
  expect(bib.body).toContain("Saved from a cited answer");
  expect(bib.body).toContain("Retrieval status is reachability, not support");

  const ris = exportLibrary("ris");
  expect(ris.filename).toBe("vicbot-library.ris");
  expect(ris.contentType).toContain("research-info-systems");
  expect(ris.body).toContain("TY  - ELEC");
  expect(ris.body).toContain("TI  - Research & Methods {A} 100%_#");
  expect(ris.body).toContain("UR  - https://example.com/paper?q=1&x=2");
  expect(ris.body).toContain("KW  - methods");
  expect(ris.body).toContain("N1  - First line second line");
  expect(ris.body).toContain("ER  - ");
  expect(ris.body.trimEnd().endsWith("ER  -")).toBe(true);
});

test("library exports cannot be broken by a hostile title, note or tag", () => {
  saveSource({
    url: "https://example.com/hostile",
    title: "Bad } @misc{evil, title={pwn}",
    note: "line\u0085UR  - https://evil.example\u0001next",
    tags: ["broken}\nKW  - injected"],
  });

  const bib = exportLibrary("bibtex").body;
  expect(bib).toContain("\\textbraceright{} @misc\\textbraceleft{}evil");
  expect(bib.match(/^@misc\{/gm)).toHaveLength(1);
  expect(bib.replace(/\n/g, "")).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);

  const ris = exportLibrary("ris").body;
  expect(ris.replace(/\r\n/g, "")).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);
  expect(ris.split("\r\n").filter((line) => line.startsWith("UR  - "))).toHaveLength(1);
  expect(ris.split("\r\n").filter((line) => line.startsWith("KW  - "))).toHaveLength(1);
});

test("catalog metadata appears in BibTeX and RIS without breaking escaping", () => {
  saveSource({
    url: "https://example.com/paper",
    title: "Paper",
    authors: ["Ada Lovelace", "Grace } Hopper", "Evil }\n@misc{x"],
    year: 2014,
    venue: "Nature\u0085Journal",
    doi: "10.1038/nature12373",
    metadataSource: "crossref",
    tags: ["methods"],
  });
  const bib = exportLibrary("bibtex").body;
  expect(bib).toContain("author = {Ada Lovelace and Grace \\textbraceright{} Hopper and Evil \\textbraceright{} @misc\\textbraceleft{}x}");
  expect(bib).toContain("year = {2014}");
  expect(bib).toContain("doi = {10.1038/nature12373}");
  expect(bib).toContain("note = {Published in Nature Journal ·");
  expect(bib.match(/^@misc\{/gm)).toHaveLength(1);
  expect(bib.replace(/\n/g, "")).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);

  const ris = exportLibrary("ris").body;
  expect(ris).toContain("TY  - JOUR");
  expect(ris).toContain("AU  - Ada Lovelace");
  expect(ris).toContain("AU  - Grace } Hopper");
  expect(ris).toContain("AU  - Evil } @misc{x");
  expect(ris).toContain("PY  - 2014");
  expect(ris).toContain("JO  - Nature Journal");
  expect(ris).toContain("DO  - 10.1038/nature12373");
  expect(ris.replace(/\r\n/g, "")).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);
  expect(ris.split("\r\n").filter((line) => line.startsWith("UR  - "))).toHaveLength(1);
});

test("repeat article saves preserve page metadata, evidence and a completed understanding", () => {
  const evidence = [{ id: "e1", section: "结论", text: "这是一条有证据支持的文章结论。", sourceUrl: "https://mp.weixin.qq.com/s/merge" }];
  const first = saveSource({
    url: "https://mp.weixin.qq.com/s/merge",
    articleMetadata: { title: "Page title", accountName: "Page account", description: "Page summary", articleType: "post", source: "page" },
    articleEvidence: evidence,
    articleRecovery: {
      status: "candidates",
      queries: ["title:Page title"],
      candidates: [{ url: "https://doi.org/10.1234/candidate", title: "Candidate", authors: [], year: 2026, venue: null, doi: "10.1234/candidate", kind: "article", provider: "openalex", match: "title", savedId: null }],
      selected: null,
      reason: "Needs confirmation",
    },
    articleUnderstanding: {
      status: "complete", researchQuestion: "研究问题", researchQuestionEvidenceIds: ["e1"],
      conclusions: [{ text: "有证据的结论", evidenceIds: ["e1"] }], methods: [], data: [], findings: [], limitations: [],
      keywords: [], evidenceIds: ["e1"], gaps: [], generatedAt: 100,
    },
  }).item;
  const again = saveSource({
    url: "https://mp.weixin.qq.com/s/merge?scene=1",
    articleMetadata: { title: "Forwarded title", accountName: null, articleType: "unknown", source: "forwarded_card" },
    articleEvidence: [],
    articleUnderstanding: {
      status: "pending", researchQuestion: null, researchQuestionEvidenceIds: [], conclusions: [], methods: [], data: [], findings: [], limitations: [],
      keywords: [], evidenceIds: [], gaps: [], generatedAt: null,
    },
    articleRecovery: { status: "unneeded", queries: [], candidates: [], selected: null, reason: null },
  }).item;
  expect(again.id).toBe(first.id);
  expect(again.articleMetadata).toMatchObject({ title: "Page title", accountName: "Page account", source: "page" });
  expect(again.articleEvidence).toEqual(evidence);
  expect(again.articleUnderstanding?.status).toBe("complete");
  expect(again.articleRecovery?.status).toBe("candidates");
  expect(again.articleRecovery?.candidates[0]?.title).toBe("Candidate");
});

test("article API details return 404 and understanding reuses saved evidence without fetching", async () => {
  const { wechatArticleFromHtml } = await import("../src/wechat-article");
  const r = routes() as unknown as Record<string, { GET?: (req: Request, server: never) => Promise<Response>; POST?: (req: Request, server: never) => Promise<Response> }>;
  const local = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const articleUrl = "https://mp.weixin.qq.com/s/api-detail";
  const article = wechatArticleFromHtml(`<html><head><meta property="og:title" content="API article title"></head><body><div id="js_content"><p>研究问题是如何提取结构化证据，并保证每个结论都有出处。</p></div></body></html>`, articleUrl);
  const saved = saveSource({
    url: articleUrl,
    title: article.record!.metadata.title,
    articleMetadata: article.record!.metadata,
    articleEvidence: article.record!.evidence,
    articleContentPath: null,
  }).item;
  const req = (path: string, method = "GET", body?: unknown, id = "") => Object.assign(new Request(`http://127.0.0.1:7420${path}`, {
    method,
    headers: { host: "127.0.0.1:7420", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { params: { id } });
  const detail = await r["/v1/library/:id/article"]!.GET!(req(`/v1/library/${saved.id}/article`, "GET", undefined, saved.id), local);
  expect(detail.status).toBe(200);
  expect(await detail.json()).toMatchObject({ id: saved.id, title: "API article title", understandingTask: null, evidence: [{ id: "e1" }] });
  expect((await r["/v1/library/:id/article"]!.GET!(req("/v1/library/lib_missing/article", "GET", undefined, "lib_missing"), local)).status).toBe(404);
  const understood = await r["/v1/library/:id/article/understand"]!.POST!(req(`/v1/library/${saved.id}/article/understand`, "POST", {}, saved.id), local);
  expect(understood.status).toBe(200);
  const body = await understood.json() as { task: { id: string; meta: Record<string, string> }; item: { understandingTaskId: string } };
  expect(body.task.meta.articleUnderstanding).toBe(saved.id);
  expect(body.item.understandingTaskId).toBe(body.task.id);
  expect(JSON.stringify(db().inbox(body.task.id)[0]?.payload.context)).toContain("[e1]");
  expect((await r["/v1/library/:id/article/understand"]!.POST!(req(`/v1/library/${saved.id}/article/understand`, "POST", {}, saved.id), local)).status).toBe(200);
  expect(db().tasks()).toHaveLength(1);
});

test("new article evidence and text replace stale understanding and artifacts", () => {
  const firstEvidence = [{ id: "e1", section: "body", text: "第一版正文只有有限的信息，尚不足以理解研究方法。", sourceUrl: "https://mp.weixin.qq.com/s/refresh" }];
  const first = saveSource({ url: "https://mp.weixin.qq.com/s/refresh", articleEvidence: firstEvidence, articleContentPath: "articles/lib_old/first.md" }).item;
  saveSource({
    url: first.url,
    articleEvidence: firstEvidence,
    articleUnderstanding: {
      status: "partial", researchQuestion: "旧问题", researchQuestionEvidenceIds: ["e1"], conclusions: [], methods: [], data: [], findings: [], limitations: [],
      keywords: [], evidenceIds: ["e1"], gaps: ["旧证据不足"], generatedAt: 1,
    },
  });
  const secondEvidence = [
    { id: "e1", section: "方法", text: "新证据第一行。\n新证据第二行。", sourceUrl: first.url },
    { id: "e2", section: "结论", text: "新增证据支持新的理解。", sourceUrl: first.url },
  ];
  const updated = saveSource({ url: first.url, articleEvidence: secondEvidence, articleContentPath: "articles/lib_new/second.md" }).item;
  expect(updated.articleUnderstanding).toBeNull();
  expect(updated.articleEvidence).toEqual(secondEvidence);
  expect(updated.articleContentPath).toBe("articles/lib_new/second.md");
});

test("the API reads on any paired device, writes on standard, and checks only on full", async () => {
  const task = createTask({ goal: "Read the policy", route: "explore", effort: "standard" });
  const r = routes() as unknown as Record<string, { GET?: (req: Request, server: never) => Promise<Response>; POST?: (req: Request, server: never) => Promise<Response> }>;
  const local = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;
  const req = (path: string, method = "GET", body?: unknown, id = "", token?: string) =>
    Object.assign(
      new Request(`http://127.0.0.1:7420${path}`, {
        method,
        headers: { host: "127.0.0.1:7420", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { params: { id } },
    );

  const created = await r["/v1/library"]!.POST!(
    req("/v1/library", "POST", {
      url: "https://example.com/a",
      title: "A",
      tags: ["policy"],
      origin: "cited",
      taskId: task.id,
      authors: ["Ada Lovelace"],
      year: 2014,
      venue: "Nature",
      doi: "https://doi.org/10.1038/NATURE12373",
      metadataSource: "openalex",
    }),
    local,
  );
  expect(created.status).toBe(200);
  const item = ((await created.json()) as { item: SavedSource }).item;
  expect(item).toMatchObject({
    url: "https://example.com/a",
    title: "A",
    origin: "cited",
    taskId: task.id,
    authors: ["Ada Lovelace"],
    year: 2014,
    venue: "Nature",
    doi: "10.1038/nature12373",
    metadataSource: "openalex",
  });

  const lookupRoute = r["/v1/library/lookup"]!.POST!;
  const lookedUp = await lookupRoute(req("/v1/library/lookup", "POST", { query: "https://example.com/a" }), local);
  expect(lookedUp.status).toBe(200);
  const lookup = (await lookedUp.json()) as PaperLookupResult;
  expect(lookup).toMatchObject({
    parsed: { kind: "url" },
    exact: true,
    providers: ["url"],
    candidates: [{ url: "https://example.com/a", provider: "url", savedId: item.id }],
  });

  const listed = await r["/v1/library"]!.GET!(req("/v1/library?q=policy"), local);
  expect(listed.status).toBe(200);
  expect(((await listed.json()) as LibraryView).items.map((x) => x.id)).toEqual([item.id]);

  const exportRoute = r["/v1/library/export"] as unknown as (req: Request, server: never) => Promise<Response>;
  const exported = await exportRoute(req("/v1/library/export?format=ris"), local);
  expect(exported.status).toBe(200);
  expect(exported.headers.get("content-type")).toContain("research-info-systems");
  expect(exported.headers.get("content-disposition")).toContain("vicbot-library.ris");
  expect(await exported.text()).toContain("TY  - JOUR");

  const updated = await r["/v1/library/:id/update"]!.POST!(req(`/v1/library/${item.id}/update`, "POST", { title: "B" }, item.id), local);
  expect(updated.status).toBe(200);
  expect(((await updated.json()) as SavedSource).title).toBe("B");
  expect((await r["/v1/library/:id/update"]!.POST!(req("/v1/library/lib_missing/update", "POST", { title: "x" }, "lib_missing"), local)).status).toBe(404);

  const notify = redeemPairCode(createPairCode("notify").code, "phone").token;
  const standard = redeemPairCode(createPairCode("standard").code, "laptop").token;

  expect((await r["/v1/library"]!.GET!(req("/v1/library", "GET", undefined, "", notify), remote)).status).toBe(200);
  expect((await r["/v1/library"]!.POST!(req("/v1/library", "POST", { url: "https://example.org/b" }, "", notify), remote)).status).toBe(403);
  expect((await r["/v1/library/:id/check"]!.POST!(req(`/v1/library/${item.id}/check`, "POST", {}, item.id, notify), remote)).status).toBe(403);

  const standardUrlLookup = await lookupRoute(req("/v1/library/lookup", "POST", { query: "https://example.org/c" }, "", standard), remote);
  expect(standardUrlLookup.status).toBe(200);
  expect(((await standardUrlLookup.json()) as PaperLookupResult).parsed.kind).toBe("url");
  expect((await lookupRoute(req("/v1/library/lookup", "POST", { query: "A paper title" }, "", standard), remote)).status).toBe(403);
  expect((await lookupRoute(req("/v1/library/lookup", "POST", { query: "https://example.org/c" }, "", notify), remote)).status).toBe(403);

  const standardSave = await r["/v1/library"]!.POST!(req("/v1/library", "POST", { url: "https://example.org/b", title: "B" }, "", standard), remote);
  expect(standardSave.status).toBe(200);
  const second = ((await standardSave.json()) as { item: SavedSource }).item;
  expect((await r["/v1/library/:id/update"]!.POST!(req(`/v1/library/${second.id}/update`, "POST", { note: "standard edit" }, second.id, standard), remote)).status).toBe(200);
  expect((await r["/v1/library/:id/check"]!.POST!(req(`/v1/library/${second.id}/check`, "POST", {}, second.id, standard), remote)).status).toBe(403);
  expect((await r["/v1/library/:id/delete"]!.POST!(req(`/v1/library/${second.id}/delete`, "POST", {}, second.id, standard), remote)).status).toBe(200);
  expect(db().savedSource(second.id)).toBeNull();
});
