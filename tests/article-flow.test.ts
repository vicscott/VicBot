import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authorise } from "./authorisation";
import { prepareArticleReading } from "../src/article-intake";
import { emptyArticleRecord, makeArticleEvidence } from "../src/article-store";
import { captureBrief } from "../src/engine/brief";
import { finish } from "../src/engine/loop";
import { intake, submit } from "../src/engine/tasks";
import { live } from "../src/engine/live";
import { db, Store, useStore } from "../src/store";
import { saveSource } from "../src/library";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory, searchMemory } from "../src/wake/memory";
import { buildBundle } from "../src/context/bundle";
import type { FetchedPage } from "../src/retrieval";
import type { ArticleRecord } from "../src/types";
import { busy, idle, startWorker, stopWorker } from "../src/wake/worker";
import { loadHarnesses } from "../src/harness/registry";
import { articleReadingCapability } from "../src/capabilities/article-reading";
import { registerCapability } from "../src/capabilities/registry";
import type { Capability } from "../src/capabilities/types";

const url = "https://mp.weixin.qq.com/s/flow-test";
const paperUrl = "https://www.nature.com/articles/s41467-026-79367-y";
const actor = { device: "test", scope: "full" as const };
let previousMemory: string | undefined;
let memoryDir: string;

beforeAll(async () => {
  await loadHarnesses();
});

afterAll(() => stopWorker());

beforeEach(() => {
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  memoryDir = mkdtempSync(join(tmpdir(), "vicbot-article-flow-"));
  process.env.VICBOT_MEMORY_DIR = memoryDir;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(memoryDir, { recursive: true, force: true });
});

function answer(evidenceIds: string[]): string {
  return JSON.stringify({
    researchQuestion: "7 T 能否改善婴儿脑功能图谱的精细度和稳定性？",
    researchQuestionEvidenceIds: [evidenceIds[0]],
    conclusions: [{ text: "7 T 方案可获得更精细的婴儿脑功能图谱。", evidenceIds: [evidenceIds[0]] }],
    methods: [{ text: "同一批婴儿接受 3 T 和 7 T 多回波 fMRI。", evidenceIds: [evidenceIds[0]] }],
    data: [{ name: "婴儿多回波 fMRI 数据", source: "本研究", sample: "6 名 5–12 周龄婴儿，其中 4 名进入稳定性比较", variables: ["场强", "数据时长"], availability: null, evidenceIds: [evidenceIds[0]] }],
    findings: [{ text: "4 名婴儿约 3–8 分钟的 7 T 数据达到各自 10 分钟 3 T 数据的图谱稳定性。", evidenceIds: [evidenceIds[0]] }],
    limitations: [], wechatCommentary: [{ text: "公众号作者强调小样本和固定扫描顺序。", evidenceIds: [evidenceIds[0]] }],
    vicbotCommentary: [{ text: "同人比较减少个体差异，但不能单独估计磁场强度的收益。", evidenceIds: [evidenceIds[0]] }],
    firstAuthor: "Julia Moser", correspondingAuthors: ["Julia Moser"], affiliations: ["Masonic Institute for the Developing Brain, University of Minnesota"],
    firstAffiliation: "Masonic Institute for the Developing Brain, University of Minnesota", authorEvidenceIds: [evidenceIds[0]],
    language: "zh", keywords: ["7T", "infants", "fMRI"], evidenceIds, gaps: [],
  });
}

function page(url: string, html: string): FetchedPage {
  return { url, finalUrl: url, status: 200, contentType: "text/html", bytes: html.length, text: null, html, error: null, blocked: false };
}

const paperHtml = `<html><head>
  <meta name="citation_title" content="Precision functional imaging in infants using multi-echo fMRI at 7T">
  <meta name="citation_author" content="Julia Moser">
  <meta name="citation_doi" content="10.1038/s41467-026-79367-y">
  <meta name="citation_pdf_url" content="${paperUrl}.pdf">
  <meta name="citation_author_institution" content="Masonic Institute for the Developing Brain, University of Minnesota">
  </head><body><article><div class="c-article-body"><section><h2>Abstract</h2>
  <p>We compare precision functional mapping in six infants with multi-echo fMRI at 3 T and 7 T during natural sleep.</p>
  </section></div></article></body></html>`;

function pdf(text: string, pdfUrl: string): ArticleRecord {
  const record = emptyArticleRecord();
  record.paper = {
    doi: "10.1038/s41467-026-79367-y", pmid: null, arxiv: null,
    title: "Precision functional imaging in infants using multi-echo fMRI at 7T", authors: ["Julia Moser"],
    year: 2026, venue: "Nature Communications", type: "pdf", url: pdfUrl, volume: null, issue: null, pages: null,
    firstAuthor: "Julia Moser", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
  };
  record.evidence = makeArticleEvidence([{ section: "paper", text }], pdfUrl);
  record.content = { textChars: text.length, htmlChars: 0, excerpt: text.slice(0, 2400), truncated: false };
  return record;
}

async function prepare(text: string): Promise<string> {
  const delivery = text.startsWith("只收藏") ? "save" : text.startsWith("只总结") ? "summarize" : "read-and-remember";
  const record = emptyArticleRecord();
  record.metadata = { ...record.metadata, title: "婴儿脑功能图谱，7 T 能看得更细吗？", accountName: "脑知社", articleType: "post", source: "page" };
  record.paper = {
    doi: "10.1038/s41467-026-79367-y", pmid: null, arxiv: null, title: "Precision functional imaging in infants using multi-echo fMRI at 7T",
    authors: ["Julia Moser"], year: 2026, venue: "Nature Communications", type: "article", url: paperUrl,
    volume: null, issue: null, pages: null, firstAuthor: "Julia Moser", correspondingAuthors: ["Julia Moser"],
    affiliations: ["Masonic Institute for the Developing Brain, University of Minnesota"], firstAffiliation: "Masonic Institute for the Developing Brain, University of Minnesota",
  };
  record.evidence = makeArticleEvidence([{ section: "body", text: "公众号作者强调小样本和固定扫描顺序会限制结论推广。" }], url);
  const source = saveSource({
    url, articleUrl: url, title: record.metadata.title, articleMetadata: record.metadata, articlePaper: record.paper,
    articleEvidence: record.evidence, articleContentPath: "articles/legacy.txt",
  }).item;
  const started = intake(text, { fresh: true }, actor);
  const taskId = started.task!.id;
  // Legacy rows predate both the preview and the per-request research scope.
  const { articleLookup: _newScope, ...legacy } = started.task!.meta;
  db().patchTask(taskId, {
    // Exercise delivery for previously queued, single-phase reads.
    meta: { ...legacy, readingPhase: "", articleSourceId: source.id, articleUnderstanding: source.id, articleLanguage: "zh", articleDelivery: delivery },
  });
  const prepared = await prepareArticleReading(db().task(taskId)!, {
    page: async (target) => page(target, paperHtml),
    pdf: async (target) => pdf(`Methods\nSix infants aged 5-12 weeks underwent multi-echo fMRI at 3 T and 7 T.\n\nResults\nFour infants entered the stability comparison. About 3-8 min of 7 T data reached each infant's 10 min 3 T map stability.`, target),
  });
  expect(prepared.task.meta.articlePrepared).toBe("1");
  expect(prepared.context.text).toContain("Four infants");
  return taskId;
}

test("the host sends the complete structured brief and verifies memory in a new conversation", async () => {
  const taskId = await prepare(`记住 ${url}`);
  const sourceId = db().task(taskId)!.meta.articleUnderstanding;
  if (!sourceId) throw new Error("article preparation did not link its saved source");
  const source = db().savedSource(sourceId)!;
  expect(source.articleEvidence?.some((item) => item.id.startsWith("wechat-e"))).toBe(true);
  expect(source.articleEvidence?.some((item) => item.id.startsWith("paper-p"))).toBe(true);
  const task = db().task(taskId)!;
  await finish(db().task(task.id)!, null, answer(source.articleEvidence!.map((item) => item.id)), false, authorise(db().task(task.id)!));
  const finished = db().task(taskId)!;
  expect(finished.status).toBe("done");
  expect(finished.result).toContain("论文标题");
  expect(finished.result).toContain("公众号评论");
  expect(finished.result).toContain("VicBot 点评");
  expect(finished.result).toContain("研究数据");
  expect(finished.result).toContain("4 名");
  expect(finished.result).toContain("已记忆");
  expect(finished.result!.length).toBeGreaterThan(700);
  const report = db().thread().find((row) => row.taskId === taskId && row.author === "host" && row.kind === "report");
  expect(report?.text).toBe(finished.result ?? undefined);
  expect(report?.text.length).toBeGreaterThan(700);
  // The brief is the round where a reader decides what the article was about, so the offer rides on
  // the brief itself: the concepts sit under the answer instead of in a place to go and visit.
  expect(report?.keywords?.status).toBe("open");
  expect(report?.keywords?.items.length).toBeGreaterThan(0);
  const query = "上次那篇 7 T 婴儿影像论文，有几名婴儿进入稳定性比较？";
  const memory = searchMemory(query, { limit: 8 });
  expect(memory.some((hit) => hit.note.text.includes("4 名") && hit.note.text.includes("10.1038/s41467-026-79367-y"))).toBe(true);
  const next = intake(query, { fresh: true }, actor).task!;
  const bundle = buildBundle({ task: next, template: pick("explore"), kind: "bundle", ask: query });
  expect(bundle.memory).toContain("4 名");
  expect(bundle.memory).toContain("10.1038/s41467-026-79367-y");
});

test("summarize-only and save-only finish without claiming long-term memory", async () => {
  for (const delivery of ["summarize", "save"] as const) {
    const text = delivery === "save" ? `只收藏 ${url}` : `只总结 ${url}`;
    const taskId = await prepare(text);
    const sourceId = db().task(taskId)!.meta.articleUnderstanding;
    if (!sourceId) throw new Error("article preparation did not link its saved source");
    const source = db().savedSource(sourceId)!;
    await finish(db().task(taskId)!, null, answer(source.articleEvidence!.map((item) => item.id)), false, authorise(db().task(taskId)!));
    const finished = db().task(taskId)!;
    expect(finished.status).toBe("done");
    expect(db().savedSource(source.id)?.articleMemory?.status).toBe("not_requested");
    const report = db().thread().find((row) => row.taskId === taskId && row.author === "host" && row.kind === "report");
    expect(report?.text).toBe(finished.result ?? undefined);
    if (delivery === "save") {
      expect(report?.text).toContain("已收藏并结构化保存");
      expect(report?.text).not.toContain("论文标题");
    } else {
      expect(report?.text).toContain("论文标题");
      expect(report?.text).toContain("本次未要求长期记忆");
    }
  }
});

test("a shared article saves its brief and queues its memory for review", async () => {
  const taskId = await prepare(url);
  const source = db().savedSource(db().task(taskId)!.meta.articleUnderstanding!)!;
  await finish(db().task(taskId)!, null, answer(source.articleEvidence!.map((item) => item.id)), false, authorise(db().task(taskId)!));
  expect(db().checks(taskId).filter((check) => check.checkId === "article-reading-delivery")).toEqual([]);
  expect(db().task(taskId)).toMatchObject({ status: "done", result: expect.stringContaining("记忆建议在收件箱等待确认") });
  expect(db().memoryCandidates()).toEqual([expect.objectContaining({
    taskId, write: expect.objectContaining({ sourceRef: `library:${source.id}`, origin: "plugin", area: "research" }),
  })]);
  expect(searchMemory("10.1038/s41467-026-79367-y")).toEqual([]);
});

test("a replaced article request rejects the previous run's result", async () => {
  const taskId = await prepare(`记住 ${url}`);
  const previous = db().task(taskId)!;
  const source = db().savedSource(previous.meta.articleUnderstanding!)!;
  const stale = { brief: captureBrief(previous) } as unknown as Parameters<typeof finish>[1];
  intake("https://mp.weixin.qq.com/s/replacement", { taskId }, actor);
  const current = db().task(taskId)!;
  expect(current.meta.articleRequestId).not.toBe(previous.meta.articleRequestId);
  await finish(current, stale, answer(source.articleEvidence!.map((item) => item.id)), false, authorise(current));
  expect(db().task(taskId)).toMatchObject({ status: "queued", result: null });
  expect(db().thread().some((row) => row.taskId === taskId && row.kind === "report")).toBe(false);
});

test("a memory write failure leaves the structured brief available without redoing the reading", async () => {
  const taskId = await prepare(`记住 ${url}`);
  const active = db().task(taskId)!;
  const source = db().savedSource(active.meta.articleUnderstanding!)!;
  registerCapability({
    ...articleReadingCapability,
    deliver(task, result) {
      return articleReadingCapability.deliver(task, result, { commitMemory: () => [], proposeMemory: () => [] });
    },
  });
  try {
    await finish(db().task(active.id)!, null, answer(source.articleEvidence!.map((item) => item.id)), false, authorise(db().task(active.id)!));
    expect(db().task(taskId)).toMatchObject({ status: "done", reworks: 0 });
    expect(db().checks(taskId).find((check) => check.checkId === "article-memory")?.ok).toBe(false);
    expect(db().savedSource(source.id)?.articleMemory?.status).toBe("failed");
    const report = db().thread().find((row) => row.taskId === taskId && row.kind === "report");
    expect(report?.text).toContain("论文标题");
  } finally {
    registerCapability(articleReadingCapability);
  }
});

test("switching a running conversation to an article stops the old reply", async () => {
  const previousDelay = process.env.VICBOT_NULL_DELAY_MS;
  process.env.VICBOT_NULL_DELAY_MS = "200";
  const replacement: Capability = {
    ...articleReadingCapability,
    id: "article-reading",
    recognize(text, language) {
      if (text !== "https://mp.weixin.qq.com/s/running-replacement") return null;
      const match = articleReadingCapability.recognize(text, language);
      return match;
    },
    ready: () => false,
    deliver: () => ({ result: "replacement run completed", checks: [{ id: "switch-delivery", ok: true, detail: "replacement run completed" }] }),
    steps: () => [],
  };
  registerCapability(replacement);
  const old = submit("old request #null:long", { route: "explore", effort: "quick" }, actor);
  startWorker();
  try {
    for (let attempt = 0; attempt < 100 && !live.has(old.id); attempt++) await Bun.sleep(10);
    expect(live.has(old.id)).toBe(true);
    intake("https://mp.weixin.qq.com/s/running-replacement", { taskId: old.id }, actor);
    for (let attempt = 0; attempt < 100; attempt++) {
      await Bun.sleep(20);
      if (busy() || db().task(old.id)!.status !== "working") break;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    await idle(1000);
    const current = db().task(old.id)!;
    expect(current.status).toBe("done");
    expect(current.result).toBe("replacement run completed");
    const stopped = db().runs(old.id).find((run) => run.outcome === "interrupted" || run.outcome === "replaced");
    expect(stopped).toBeDefined();
    expect(stopped?.final ?? "").not.toContain("Generation R");
    expect(db().thread().some((row) => row.taskId === old.id && row.kind === "report" && row.text.includes("Generation R"))).toBe(false);
    expect(db().runs(old.id).map((run) => run.purpose).sort()).toEqual(["continue", "work"]);
  } finally {
    stopWorker();
    registerCapability(articleReadingCapability);
    process.env.VICBOT_NULL_DELAY_MS = previousDelay;
  }
});
