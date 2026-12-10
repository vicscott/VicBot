import { beforeEach, expect, test } from "bun:test";
import { articleReadingMeta, articleReadingRequest } from "../src/article-reading";
import { paperUrlFromArticleText, prepareArticleReading } from "../src/article-intake";
import { emptyArticleRecord, makeArticleEvidence } from "../src/article-store";
import { createTask } from "../src/engine/create";
import { cancel, intake } from "../src/engine/tasks";
import { saveSource } from "../src/library";
import { db, Store, useStore } from "../src/store";
import type { FetchedPage } from "../src/retrieval";
import type { ArticleRecord, Task } from "../src/types";

const wechat = "https://mp.weixin.qq.com/s/reading-test";
const paperUrl = "https://www.nature.com/articles/s41467-026-79367-y";
const paperHtml = `<html><head>
  <meta name="citation_title" content="Precision functional imaging in infants using multi-echo fMRI at 7T">
  <meta name="citation_author" content="Julia Moser">
  <meta name="citation_doi" content="10.1038/s41467-026-79367-y">
  <meta name="citation_pdf_url" content="${paperUrl}.pdf">
  <meta name="citation_author_institution" content="Masonic Institute for the Developing Brain, University of Minnesota">
  </head><body><article><div class="c-article-body"><section><h2>Abstract</h2>
  <p>We compare precision functional mapping in six infants with multi-echo fMRI at 3 T and 7 T during natural sleep.</p>
  </section></div></article></body></html>`;

const actor = { device: "test", scope: "full" as const };

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function readingTask(over: Partial<Task> = {}): Task {
  return createTask({
    goal: `阅读并记忆「${paperUrl}」及其延伸内容。`,
    title: "阅读并记忆",
    route: "explore",
    effort: "standard",
    shape: "single",
    web: true,
    meta: { ...articleReadingMeta({ url: paperUrl, language: "zh", delivery: "read-and-remember", text: paperUrl }), actorDevice: actor.device, actorScope: actor.scope },
    ...over,
  });
}

function page(url: string, html: string): FetchedPage {
  return { url, finalUrl: url, status: 200, contentType: "text/html", bytes: html.length, text: null, html, error: null, blocked: false };
}

function pdf(text: string, url = `${paperUrl}.pdf`): ArticleRecord {
  const record = emptyArticleRecord();
  record.paper = {
    doi: "10.1038/s41467-026-79367-y", pmid: null, arxiv: null,
    title: "Precision functional imaging in infants using multi-echo fMRI at 7T", authors: ["Julia Moser"],
    year: 2026, venue: "Nature Communications", type: "pdf", url, volume: null, issue: null, pages: null,
    firstAuthor: "Julia Moser", correspondingAuthors: [], affiliations: [], firstAffiliation: null,
  };
  record.evidence = makeArticleEvidence([{ section: "paper", text }], url);
  record.content = { textChars: text.length, htmlChars: 0, excerpt: text.slice(0, 2400), truncated: false };
  return record;
}

test("a pure link becomes one reading task with Chinese inherited from the conversation", () => {
  const context = createTask({ goal: "请用中文阅读论文", route: "explore", effort: "quick", meta: { articleLanguage: "zh" } });
  const result = intake(paperUrl, { context: context.id }, actor);
  expect(result.task).toBeUndefined();
  expect(result.row?.taskId).toBe(context.id);
  const reopened = db().task(context.id)!;
  expect(reopened).toMatchObject({ goal: `阅读「${paperUrl}」及其延伸内容。`, shape: "single", effort: "standard", route: "explore", web: true });
  expect(reopened.meta).toMatchObject({ articleReading: "1", articleLanguage: "zh", articleDelivery: "read-and-remember" });
  expect(db().tasks()).toHaveLength(1);
});

test("a Chinese reading request stays Chinese without an inherited conversation", () => {
  const result = intake(`记住 ${paperUrl}`, { fresh: true }, actor);
  expect(result.task?.meta.articleLanguage).toBe("zh");
  expect(result.task?.goal).toBe(`阅读并记忆「${paperUrl}」及其延伸内容。`);
});

test("save-only and summarize-only requests keep their delivery scope", () => {
  expect(articleReadingRequest(`只收藏 ${wechat}`)).toMatchObject({ delivery: "save", language: "zh" });
  expect(articleReadingRequest(`只总结 ${paperUrl}`)).toMatchObject({ delivery: "summarize", language: "zh" });
  expect(articleReadingRequest(`${wechat} 和 ${paperUrl}`)).toBeNull();
  expect(articleReadingRequest("hello there")).toBeNull();
});

test("browser recovery recognizes a bare DOI in visible article text", () => {
  expect(paperUrlFromArticleText("论文来源：Moser J 等。Precision functional imaging in infants using multi-echo fMRI at 7T. DOI: 10.1038/s41467-026-79367-y。研究解读。"))
    .toBe("https://doi.org/10.1038/s41467-026-79367-y");
});

test("an explicit link reopens a finished research task and clears its old plan", () => {
  const old = createTask({
    goal: "Deep research the old topic",
    route: "explore",
    effort: "deep",
    shape: "orchestrated",
    meta: { research: "1", strictPlanReview: "1", discussionRoundReview: "1", planAmendments: "[]", synthesized: "1", turnCheckOffset: "5" },
  });
  const child = createTask({ goal: "Old part", route: "explore", effort: "quick", parent: old, planKey: "0:scope" });
  db().patchTask(old.id, { status: "done", result: "Old answer" });
  db().addTimer({ taskId: old.id, kind: "followup", dueAt: Date.now() + 60_000, everyMinutes: null, payload: {} });
  db().putCard({ id: "c_old", taskId: old.id, kind: "approval", title: "Old card", body: "Old", options: [], allowText: false, status: "open", answer: null, createdAt: Date.now(), answeredAt: null });
  const result = intake(paperUrl, { taskId: old.id }, actor);
  const current = db().task(old.id)!;
  expect(result.row?.taskId).toBe(old.id);
  expect(current).toMatchObject({ status: "queued", shape: "single", effort: "standard", result: null, statusReason: null, pause: null });
  expect(current.meta.articleReading).toBe("1");
  for (const key of ["research", "strictPlanReview", "discussionRoundReview", "planAmendments", "synthesized", "turnCheckOffset"]) expect(current.meta[key]).toBeUndefined();
  expect(db().task(child.id)?.status).toBe("cancelled");
  expect(db().timers()).toEqual([]);
  expect(db().cards({ taskId: old.id, open: true })).toEqual([]);
});

test("a direct academic page falls back to its PDF without fetching the HTML twice", async () => {
  saveSource({ url: paperUrl, title: "Untitled paper — nature.com" });
  const task = readingTask();
  const fetched: string[] = [];
  const pdfs: string[] = [];
  const text = `Abstract\nWe studied six infants aged 5-12 weeks old during natural sleep.\n\nMethods\nEvery infant completed multi-echo fMRI at 3 T and 7 T.\n\nResults\nFour infants entered the stability comparison. About 3-8 min of 7 T data reached each infant's 10 min 3 T stability.`;
  const result = await prepareArticleReading(task, {
    page: async (url) => {
      fetched.push(url);
      return page(url, paperHtml);
    },
    pdf: async (url) => {
      pdfs.push(url);
      return pdf(text, url);
    },
  });
  expect(fetched).toEqual([paperUrl]);
  expect(pdfs).toEqual([`${paperUrl}.pdf`]);
  const source = db().savedSource(task.meta.articleSourceId || db().savedSources()[0]!.id)!;
  expect(source.articlePaper).toMatchObject({ doi: "10.1038/s41467-026-79367-y", firstAuthor: "Julia Moser", firstAffiliation: "Masonic Institute for the Developing Brain, University of Minnesota" });
  expect(source.articleEvidence?.every((item) => item.section.startsWith("paper:"))).toBe(true);
  expect(source.articleEvidence?.map((item) => item.text).join(" ")).toContain("Four infants");
  expect(result.context.text).toContain("Four infants");
});

test("a Nature article falls back to its reference PDF", async () => {
  saveSource({ url: paperUrl, title: "Untitled paper — nature.com" });
  const task = readingTask();
  const pdfs: string[] = [];
  const result = await prepareArticleReading(task, {
    page: async (url) => page(url, paperHtml),
    pdf: async (url) => {
      pdfs.push(url);
      if (!url.endsWith("_reference.pdf")) throw new Error("redirect loop");
      return pdf("Methods\nSix infants were scanned.\n\nResults\nFour infants entered the stability comparison.", url);
    },
  });
  expect(pdfs).toEqual([`${paperUrl}.pdf`, `${paperUrl}_reference.pdf`]);
  expect(result.context.text).toContain("Four infants");
});

test("WeChat and paper evidence remain separate when a PDF is merged", async () => {
  saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" });
  const task = createTask({
    goal: `阅读并记忆「${wechat}」及其延伸内容。`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "read-and-remember", text: wechat }), articleSourceId: db().savedSources()[0]!.id, actorDevice: actor.device, actorScope: actor.scope },
  });
  const article = emptyArticleRecord();
  article.metadata.title = "婴儿脑功能图谱";
  article.paper = { doi: "10.1038/s41467-026-79367-y", pmid: null, arxiv: null, title: null, authors: [], year: null, venue: null, type: "url", url: paperUrl, volume: null, issue: null, pages: null, firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null };
  article.evidence = makeArticleEvidence([{ section: "body", text: "公众号作者强调小样本和固定扫描顺序会限制结论推广。" }], wechat);
  await prepareArticleReading(task, {
    browser: async () => article,
    page: async (url) => page(url, paperHtml),
    pdf: async (url) => pdf(`Methods\nWe scanned six infants aged 5-12 weeks old.\n\nResults\nFour infants entered the stability comparison. About 3-8 min of 7 T data reached 10 min 3 T stability.`, url),
  });
  const source = db().savedSources()[0]!;
  expect(source.articleEvidence?.some((item) => item.id.startsWith("wechat-e") && item.sourceUrl === wechat)).toBe(true);
  expect(source.articleEvidence?.some((item) => item.id.startsWith("paper-p") && item.sourceUrl === `${paperUrl}.pdf`)).toBe(true);
  expect(source.articleEvidence?.every((item) => Object.keys(item).sort().join(",") === "id,section,sourceUrl,text")).toBe(true);
  expect(source.articleEvidence!.reduce((sum, item) => sum + item.text.length, 0)).toBeLessThanOrEqual(30_000);
});

test("legacy WeChat evidence without paper metadata is linked by its bare DOI", async () => {
  const body = "公众号作者强调小样本和固定扫描顺序。论文来源：Moser J 等。Precision functional imaging in infants using multi-echo fMRI at 7T. DOI: 10.1038/s41467-026-79367-y。研究解读。";
  const source = saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱", articleEvidence: makeArticleEvidence([{ section: "body", text: body }], wechat) }).item;
  const task = createTask({
    goal: `阅读并记忆「${wechat}」及其延伸内容。`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "read-and-remember", text: wechat }), articleSourceId: source.id, actorDevice: actor.device, actorScope: actor.scope },
  });
  await prepareArticleReading(task, {
    lookup: { request: async () => Response.json({}, { status: 404 }) },
    page: async (url) => page(url, paperHtml),
    pdf: async (url) => pdf(`Methods\nWe scanned six infants aged 5-12 weeks old.\n\nResults\nFour infants entered the stability comparison.`, url),
  });
  const updated = db().savedSource(source.id)!;
  expect(updated.articlePaper).toMatchObject({ doi: "10.1038/s41467-026-79367-y", url: "https://doi.org/10.1038/s41467-026-79367-y" });
  expect(updated.articleEvidence?.some((item) => item.id.startsWith("wechat-e"))).toBe(true);
  expect(updated.articleEvidence?.some((item) => item.id.startsWith("paper-p"))).toBe(true);
});
