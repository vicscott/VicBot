import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suppliedContext } from "../src/evidence";
import { saveSource } from "../src/library";
import { paperInbox, parseForwarded, recallFor } from "../src/papers";
import { db, Store, useStore } from "../src/store";
import { ensureMemory, remember } from "../src/wake/memory";

let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  process.env.VICBOT_MEMORY_DIR = mkdtempSync(join(tmpdir(), "vicbot-papers-"));
  useStore(new Store(":memory:"));
  ensureMemory();
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previous;
});

const actor = { device: "test", scope: "full" as const };

test("a forwarded post yields the paper identifier, tags and a title hint", () => {
  const arxiv = parseForwarded("New paper: https://arxiv.org/abs/2401.12345 is worth reading #RAG #LLM");
  expect(arxiv.kind).toBe("arxiv");
  expect(arxiv.arxiv).toBe("2401.12345");
  expect(arxiv.query).toBe("https://arxiv.org/abs/2401.12345");
  expect(arxiv.tags).toEqual(["rag", "llm"]);

  const doi = parseForwarded("Interesting findings: 10.1038/s41586-020-2649-2. #science");
  expect(doi.kind).toBe("doi");
  expect(doi.doi).toBe("10.1038/s41586-020-2649-2");

  const chinese = parseForwarded("NEJM Evidence重磅｜DIPLOMA-2 10.1016/j.ccell.2024.08.005（点击收藏） #PDAC");
  expect(chinese.kind).toBe("doi");
  expect(chinese.doi).toBe("10.1016/j.ccell.2024.08.005");

  const text = parseForwarded("arxiv:2401.12345 changed how I think about retrieval");
  expect(text.kind).toBe("arxiv");

  const direct = parseForwarded("Title: Array programming with NumPy\nhttps://www.nature.com/articles/s41586-020-2649-2");
  expect(direct.kind).toBe("url");
  expect(direct.titleHint).toBe("Array programming with NumPy");
});

test("a social link alone cannot identify a paper, and a paper link inside a post wins", () => {
  expect(() => parseForwarded("this is wild https://x.com/someone/status/12345")).toThrow(/no paper link/);
  const mixed = parseForwarded("https://x.com/someone/status/12345 — paper: https://arxiv.org/pdf/1706.03762v5.pdf");
  expect(mixed.kind).toBe("arxiv");
  expect(mixed.arxiv).toBe("1706.03762");
  expect(mixed.social).toContain("https://x.com/someone/status/12345");
});

test("recall names exact authors, tags, titles and notes from the saved library and memory", () => {
  const prior = saveSource({
    url: "https://example.org/prior",
    title: "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks",
    note: "The original RAG paper. Relevant to the hallucination question.",
    tags: ["rag", "retrieval"],
    authors: ["Grace Hopper", "Alan Turing"],
    year: 2020,
  }).item;
  saveSource({
    url: "https://example.org/unrelated",
    title: "A Field Guide to Soil Fungi",
    note: "Nothing to do with language models.",
    tags: ["biology"],
    authors: ["Barbara McClintock"],
  }).item;
  const target = saveSource({
    url: "https://example.org/target",
    title: "Retrieval quality and hallucination in long-form answers",
    note: "Forwarded from social media: retrieval can reduce hallucination when the retrieved passages are relevant.",
    tags: ["rag", "hallucination"],
    authors: ["Grace Hopper", "Mei Chen"],
  }).item;
  remember("t_note", { key: "rag-gap", subject: "rag-hallucination", text: "Retrieval quality and hallucination in long-form answers remains an open question; the saved evidence is task-specific.", scope: "long" });

  const recall = recallFor(target);
  const top = recall.matches[0]!;
  expect(top.item.id).toBe(prior.id);
  expect(top.why.join(" ")).toContain("same author name: grace hopper");
  expect(top.why.join(" ")).toContain("shared tag: #rag");
  expect(top.why.join(" ")).not.toMatch(/\b(?:https?|arxiv|abs|pdf|doi)\b/i);
  expect(recall.matches.some((m) => m.item.url.includes("unrelated"))).toBe(false);
  expect(recall.notes[0]?.note.key).toBe("rag-gap");
  expect(recall.notes[0]?.why.join(" ")).toContain("the note names this paper by title");
});

test("generic WeChat fallback titles and furniture do not recall each other", async () => {
  const first = await paperInbox(
    "Title: WeChat article\nhttps://mp.weixin.qq.com/s/generic-first",
    { brief: false, allowCatalog: false },
    actor,
  );
  const second = await paperInbox(
    "Title: WeChat article\nhttps://mp.weixin.qq.com/s/generic-second",
    { brief: false, allowCatalog: false },
    actor,
  );
  const untitled = await paperInbox("https://mp.weixin.qq.com/s/generic-untitled", { brief: false, allowCatalog: false }, actor);
  remember("t_generic_title", {
    key: "generic-title-note",
    subject: "wechat-article",
    text: "WeChat article — 微信公众号文章，阅读原文。",
    scope: "long",
  });

  expect(first.item.id).not.toBe(second.item.id);
  expect(untitled.item.title).toBe("Untitled paper — mp.weixin.qq.com");
  const recall = recallFor(second.item);
  expect(recall.matches).toEqual([]);
  expect(recall.notes).toEqual([]);
});

test("stem variants of generic article, title and sharing words do not create recall", () => {
  saveSource({
    url: "https://example.org/generic-stems-a",
    title: "Studies of methods and results",
    note: "Shared saved articles, forwarded posts and titles from the library.",
    tags: [],
    authors: [],
  });
  const target = saveSource({
    url: "https://example.org/generic-stems-b",
    title: "Sharing papers: a review of reports",
    note: "Saving studies, sharing articles and forwarding posts from the library.",
    tags: [],
    authors: [],
  }).item;
  expect(recallFor(target).matches).toEqual([]);
});

test("shared distinctive terms still recall records with generic fallback titles", () => {
  const prior = saveSource({
    url: "https://example.org/generic-distinct-a",
    title: "WeChat article",
    note: "Title: WeChat article\nRetrieval quality for grounded long-form answers.",
    tags: [],
    authors: [],
  }).item;
  const target = saveSource({
    url: "https://example.org/generic-distinct-b",
    title: "WeChat article",
    note: "Title: WeChat article\nEvidence selection improves retrieval quality in long-form answers.",
    tags: [],
    authors: [],
  }).item;

  const match = recallFor(target).matches.find((m) => m.item.id === prior.id)!;
  expect(match).toBeDefined();
  expect(match.why.join(" ")).toContain("shared terms:");
  expect(match.why.join(" ")).toContain("quality");
  expect(match.why.join(" ")).not.toMatch(/\b(?:wechat|article|title)\b/i);
});

test("Chinese WeChat furniture is generic, while Chinese content terms still recall", () => {
  saveSource({
    url: "https://example.org/chinese-generic-a",
    title: "微信公众平台文章",
    note: "微信公众号文章 阅读原文 链接",
    tags: [],
    authors: [],
  });
  const generic = saveSource({
    url: "https://example.org/chinese-generic-b",
    title: "微信公众平台文章",
    note: "微信公众号文章 阅读原文 链接",
    tags: [],
    authors: [],
  }).item;
  expect(recallFor(generic).matches).toEqual([]);

  const prior = saveSource({
    url: "https://example.org/chinese-content-a",
    title: "WeChat article",
    note: "单细胞测序与空间转录组",
    tags: [],
    authors: [],
  }).item;
  const target = saveSource({
    url: "https://example.org/chinese-content-b",
    title: "WeChat article",
    note: "单细胞测序的质量控制",
    tags: [],
    authors: [],
  }).item;
  const match = recallFor(target).matches.find((m) => m.item.id === prior.id)!;
  expect(match).toBeDefined();
  expect(match.why.join(" ")).toContain("shared terms:");
});

test("generic titles do not disable exact title matching for a real saved title", () => {
  const prior = saveSource({
    url: "https://example.org/exact-title-a",
    title: "Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks",
    note: "The original RAG paper.",
    tags: [],
    authors: [],
  }).item;
  const target = saveSource({
    url: "https://example.org/exact-title-b",
    title: "WeChat article",
    note: "Title: WeChat article\nReading Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks again.",
    tags: [],
    authors: [],
  }).item;

  const match = recallFor(target).matches.find((m) => m.item.id === prior.id)!;
  expect(match.why.join(" ")).toContain("the forwarded post names your saved paper");
});

test("a long memory note is recalled through its best chunk, not just its first line", () => {
  const padding = Array.from({ length: 20 }, (_, i) => `Baking note ${i}: sourdough needs a starter and a long fermentation.`).join(" ");
  const relevant = "Retrieval quality and hallucination remain open questions; evidence selection for long-form answers is the unsettled part.";
  remember("t_long", { key: "long-note", subject: "open-questions", text: `${padding} ${relevant}`, scope: "long" });
  const target = saveSource({
    url: "https://example.org/long-target",
    title: "Evidence selection for grounded long-form answers",
    note: "Forwarded: retrieval quality and hallucination are the interesting part.",
    tags: ["retrieval"],
    authors: ["Ada Lovelace"],
  }).item;

  const hit = recallFor(target).notes.find((n) => n.note.key === "long-note")!;
  expect(hit).toBeDefined();
  expect(hit.chunks).toBeGreaterThan(1);
  expect(hit.ord).toBeGreaterThan(0);
  expect(hit.excerpt).toContain("evidence selection");
  expect(hit.excerpt).not.toContain("Baking note 0");
  expect(hit.why.join(" ")).toContain("shared terms:");
});

test("an exact DOI mention still recalls a note whose terms do not match", () => {
  remember("t_doi", { key: "doi-note", subject: "reading-list", text: "A saved thought about soil fungi. DOI: 10.5555/example.2026.", scope: "long" });
  const target = saveSource({
    url: "https://example.org/doi-target",
    title: "An unrelated title about soil",
    note: "Forwarded post with an identifier.",
    doi: "10.5555/example.2026",
    tags: [],
    authors: [],
  }).item;
  const hit = recallFor(target).notes.find((n) => n.note.key === "doi-note")!;
  expect(hit.why.join(" ")).toContain("DOI");
  expect(hit.excerpt).toContain("10.5555/example.2026");
});

test("the briefing's memory block quotes the matching chunk with its position", async () => {
  const padding = Array.from({ length: 20 }, (_, i) => `Baking note ${i}: sourdough needs a starter and a long fermentation.`).join(" ");
  remember("t_block", {
    key: "long-note",
    subject: "open-questions",
    text: `${padding} Retrieval quality and hallucination remain open questions; evidence selection for long-form answers is the unsettled part.`,
    scope: "long",
  });
  const r = await paperInbox(
    "Title: Evidence selection for grounded long-form answers\nhttps://example.org/brief-long #retrieval",
    { brief: false, allowCatalog: false },
    actor,
  );
  const memory = r.blocks.find((b) => b.name === "memory-recall")!;
  expect(memory.text).toContain("long-note [open-questions]");
  expect(memory.text).toMatch(/Chunk \d+\/\d+ \(exact file text\):/);
  expect(memory.text).toContain("evidence selection");
  expect(memory.text).not.toContain("Baking note 0:");
});

test("paper recall still works when the chunk index cannot be read", () => {
  remember("t_fb", { key: "fallback-paper-note", subject: "notes", text: "Retrieval quality and evidence selection matter for long-form answers.", scope: "long" });
  useStore(new Store(":memory:"));
  db().db.exec("DROP TABLE memory_fts");
  const target = saveSource({
    url: "https://example.org/fallback-target",
    title: "Retrieval quality for long-form answers",
    note: "Forwarded: evidence selection is the interesting part.",
    tags: [],
    authors: [],
  }).item;
  const recall = recallFor(target);
  expect(recall.notes.some((n) => n.note.key === "fallback-paper-note")).toBe(true);
});

test("a shared surname is labeled as a surname, not as the same person", () => {
  saveSource({
    url: "https://example.org/wang-a",
    title: "Alpha methods for retrieval",
    note: "Saved for a methods comparison.",
    tags: ["alpha"],
    authors: ["Xinyu Wang"],
  });
  const target = saveSource({
    url: "https://example.org/wang-b",
    title: "Beta methods for retrieval",
    note: "A different lab entirely.",
    tags: ["beta"],
    authors: ["Wei Wang"],
  }).item;
  const match = recallFor(target).matches.find((m) => m.item.title?.startsWith("Alpha"))!;
  expect(match.why.join(" ")).toContain("shared author surname: wang");
  expect(match.why.join(" ")).not.toContain("same author name");
});

test("a standard device saves a DOI or arXiv identifier without a catalog lookup", async () => {
  const phone = { device: "phone", scope: "standard" as const };
  const r = await paperInbox("https://arxiv.org/abs/2402.00001 #preprint", { brief: false, allowCatalog: false }, phone);
  expect(r.lookupNote).toContain("catalog lookup skipped");
  expect(r.item.doi).toBe("10.48550/arxiv.2402.00001");
  expect(r.item.url).toContain("arxiv.org/abs/2402.00001");
});

test("a briefing is an ordinary task with the paper meta and bounded exact blocks", async () => {
  const r = await paperInbox("A brief test https://example.org/brief-paper #methods", { brief: true, allowCatalog: false, effort: "quick" }, actor);
  expect(r.task).not.toBeNull();
  expect(r.task!.meta?.paper).toBe(r.item.id);
  expect(r.blocks.map((b) => b.name)).toEqual(["paper", "library-recall", "memory-recall"]);
  expect(r.blocks[0]!.text).toContain("https://example.org/brief-paper");
  for (const block of r.blocks) expect(block.text.length).toBeLessThanOrEqual(3900);

  // The verifier sees designated task records but never the worker's memory blocks.
  const supplied = suppliedContext(r.task!.id);
  expect(supplied).toContain("## Records supplied to the worker");
  expect(supplied).toContain("### library-recall [library]");
  expect(supplied).toContain("No saved record shares");
  expect(supplied).not.toContain('memory-recall');

  // A retry's bare start must not erase the records the review contract refers to.
  db().enqueue(r.task!.id, "start", {}, `retry:${r.task!.id}`);
  expect(suppliedContext(r.task!.id)).toContain("### library-recall [library]");
  db().enqueue(r.task!.id, 'start', {context: [
    {name:'memory-recall',source:'memory',text:'PRIVATE_NOTE'},
    {name:'paper',source:'memory',text:'PRIVATE_ALIAS'},
    {name:'future-block',source:'engine',text:'PRIVATE_UNKNOWN'},
    {name:'article-evidence',source:'web',text:'PUBLIC_ARTICLE'},
  ]}, `bounded:${r.task!.id}`);
  expect(suppliedContext(r.task!.id)).toContain('PUBLIC_ARTICLE');
  expect(suppliedContext(r.task!.id)).not.toContain('PRIVATE_');
});

test("saving a forwarded post is idempotent and keeps the person's post as the note", async () => {
  const first = await paperInbox(
    "Title: Array programming with NumPy\nA great post. https://www.nature.com/articles/s41586-020-2649-2 #python",
    { brief: false, allowCatalog: false, cwd: process.cwd() },
    actor,
  );
  expect(first.created).toBe(true);
  expect(first.item.note).toContain("A great post.");
  expect(first.item.tags).toContain("python");
  expect(first.task).toBeNull();
  expect(first.item.title).toBe("Array programming with NumPy");

  const again = await paperInbox("same paper https://www.nature.com/articles/s41586-020-2649-2", { brief: false, allowCatalog: false }, actor);
  expect(again.created).toBe(false);
  expect(again.alreadySaved).toBe(true);
  expect(again.item.id).toBe(first.item.id);

  const untitled = await paperInbox("https://example.org/no-title #misc", { brief: false, allowCatalog: false }, actor);
  expect(untitled.item.title).toBe("Untitled paper — example.org");

  // Without a catalog, an arXiv link still carries its stable DOI, so a later DOI save dedupes.
  const arxiv = await paperInbox("arxiv:2401.12345", { brief: false, allowCatalog: false }, actor);
  expect(arxiv.item.doi).toBe("10.48550/arxiv.2401.12345");
  const viaDoi = await paperInbox("https://doi.org/10.48550/arXiv.2401.12345", { brief: false, allowCatalog: false }, actor);
  expect(viaDoi.created).toBe(false);
  expect(viaDoi.item.id).toBe(arxiv.item.id);
});
