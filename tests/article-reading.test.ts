import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "../src/config";
import { articleReadingMeta, articleReadingRequest } from "../src/article-reading";
import { WECHAT_PAGE_UA, paperUrlFromArticleText, prepareArticleReading } from "../src/article-intake";
import { addReadingAbstract } from "../src/reading-abstract";
import { pauseReading } from '../src/reading-flow';
import { emptyArticleRecord, makeArticleEvidence } from "../src/article-store";
import { type ContentPrimary } from "../src/content-plan";
import { createTask } from "../src/engine/create";
import { cancel, intake } from "../src/engine/tasks";
import { saveSource } from "../src/library";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import { db, Store, useStore } from "../src/store";
import type { FetchedPage } from "../src/retrieval";
import type { ArticleRecord, Task } from "../src/types";
import { semanticTestProvider, semanticTestService } from "./semantic-stub";

const wechat = "https://mp.weixin.qq.com/s/reading-test";
const paperUrl = "https://www.nature.com/articles/s41467-026-79367-y";
test('links supplied as programming examples are inert, including in incomplete snippets', () => {
  for (const text of [
    `请定位阅读暂停的回归问题。调用函数 fetchSample('${wechat}','阅读', actor) 返回 {id}。`,
    `Review this code:\n\`\`\`ts\nconst url = "${wechat}";\n\`\`\``,
    `Review the diff:\n~~~diff\n+read(${wechat})`,
    `分析断言 \`expect(url).toBe('${wechat}')\` 为什么失败`,
    `Explain this setting: {"article": "${wechat}"}`,
    `请分析提取逻辑。\n\`\`\`\n${wechat}\n\`\`\``,
    `请分析 trace 的归属，不联网。${wechat}`,
    `Review the reader's failure without accessing the web. ${wechat}`,
  ]) expect(articleReadingRequest(text)).toBeNull();
  expect(articleReadingRequest(`请帮我阅读这篇文章 ${wechat}`)?.url).toBe(wechat);
  expect(articleReadingRequest(`Read [this paper](${paperUrl})`)?.url).toBe(paperUrl);
  expect(articleReadingRequest(wechat)?.url).toBe(wechat);
});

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

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
});

/** A trusted classifier output for cases whose evidence depends on the semantic content type. */
function classifyAs(primary: ContentPrimary, tags: ContentPrimary[] = []): void {
  setSemanticServiceForTest(new SemanticService({
    cacheTtlMs: 0,
    provider: {
      id: "article-reading-structured",
      async run(call) {
        if (call.request.operation === "classify") {
          return { output: { label: primary, labels: [primary, ...tags], confidence: 1 }, model: "test" };
        }
        return semanticTestProvider.run(call);
      },
    },
  }));
}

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

/** A WeChat article page as the parser sees it: one js_content body and an og:title. */
function wechatPage(title: string, body: string): string {
  return `<html><head><meta property="og:title" content="${title}"></head><body><div id="js_content"><p>${body}</p></div></body></html>`;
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

test("articleLookup=0 reads and delivers the article without optional paper lookups", async () => {
  saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" });
  const source = db().savedSources()[0]!;
  const task = createTask({
    goal: `阅读「${wechat}」。`, route: "explore", effort: "standard", shape: "single", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "summarize", text: wechat }), articleSourceId: source.id, articleLookup: "0", actorDevice: actor.device, actorScope: actor.scope },
  });
  let externalLookups = 0;
  const deps = { request: async () => { externalLookups += 1; throw new Error("unexpected public lookup"); } };
  await addReadingAbstract(task, { ...emptyArticleRecord(), evidence: makeArticleEvidence([{ section: "body", text: "文章公开列出论文 DOI 10.1038/s41467-026-79367-y。" }], wechat) }, deps);
  await prepareArticleReading(task, {
    lookup: deps,
    page: async url => page(url, wechatPage("婴儿脑功能图谱", "文章公开列出论文 DOI 10.1038/s41467-026-79367-y。")),
  });
  expect(externalLookups).toBe(0);
  expect(db().savedSource(source.id)?.articleEvidence?.length).toBeGreaterThan(0);
});

test("articleLookup=1 rejects non-full scope before any optional lookup", async () => {
  saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" });
  const source = db().savedSources()[0]!;
  const task = createTask({
    goal: `阅读「${wechat}」。`, route: "explore", effort: "standard", shape: "single", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "summarize", text: wechat }), articleSourceId: source.id, articleLookup: "1", actorDevice: "paired", actorScope: "standard" },
  });
  let externalLookups = 0;
  await addReadingAbstract(task, { ...emptyArticleRecord(), evidence: makeArticleEvidence([{ section: "body", text: "Article cites DOI 10.1038/s41467-026-79367-y." }], wechat) }, { request: async () => { externalLookups += 1; throw new Error("unexpected lookup"); } });
  expect(externalLookups).toBe(0);
  expect(db().task(task.id)?.meta.readingAbstractRequest).toBeUndefined();
});

test("the authorized second lookup appends one explicit failure result after the reading is waiting", async () => {
  const source = saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" }).item;
  const task = createTask({ goal: `阅读「${wechat}」。`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "summarize", text: wechat }), articleSourceId: source.id, articleLookup: "1", actorDevice: actor.device, actorScope: actor.scope } });
  const waiting = pauseReading(task,'choice','首答已经交付');
  const record = { ...emptyArticleRecord(), paper: { doi: "10.1038/s41467-026-79367-y", pmid: null, arxiv: null, title: "Precision functional imaging in infants using multi-echo fMRI at 7T", authors: [], year: 2026, venue: null, type: "journal", url: "https://doi.org/10.1038/s41467-026-79367-y", volume: null, issue: null, pages: null, firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null }, evidence: makeArticleEvidence([{ section: "body", text: "文章公开列出 DOI 10.1038/s41467-026-79367-y。" }], wechat) };
  await addReadingAbstract(waiting, record, { lookupHost:async()=>[{address:'1.1.1.1'}], request: async () => { throw new Error('offline fixture'); } }, true);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(db().task(task.id)?.meta.readingAbstractRequest).toBe(task.meta.articleRequestId);
  expect(db().thread().some(row => row.taskId === task.id && row.text.includes("公开线索补查"))).toBe(true);
  expect(db().task(task.id)?.meta.readingSummary).toBe("首答已经交付");
});

test("a cancelled authorized second lookup cannot append a late message", async () => {
  const source = saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" }).item;
  const task = createTask({ goal: `阅读「${wechat}」。`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "summarize", text: wechat }), articleSourceId: source.id, articleLookup: "1", actorDevice: actor.device, actorScope: actor.scope } });
  const waiting = pauseReading(task,'choice','先读到的原文');
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = Promise.withResolvers<void>();
  const lookup = addReadingAbstract(waiting, { ...emptyArticleRecord(), evidence: makeArticleEvidence([{ section: 'body', text: 'DOI 10.1038/s41467-026-79367-y' }], wechat) }, {lookupHost:async()=>[{address:'1.1.1.1'}], request: async () => { started.resolve(); await pending; throw new Error('cancelled'); } }, true);
  await started.promise;
  db().patchTask(task.id, { status: "cancelled" });
  release();
  await lookup;
  expect(db().task(task.id)?.meta.readingAbstractRequest).toBeUndefined();
  expect(db().thread().some(row => row.taskId === task.id && row.text.includes("补查"))).toBe(false);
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
  classifyAs("paper");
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
    // Keep bibliographic enrichment offline just like the page and PDF fixtures.
    lookup: { request: async () => Response.json({}, { status: 404 }) },
    // The browser is the fallback, not the first read: a WeChat article is served to an ordinary GET.
    browser: async () => { throw new Error("the browser should not run when the page is readable"); },
    // The body names its source paper, so the linked-paper read has something to resolve and the
    // article's own evidence stays separate from the paper's.
    page: async (url) => page(url, url === wechat
      ? wechatPage("婴儿脑功能图谱", "公众号作者强调小样本和固定扫描顺序会限制结论推广。论文来源 DOI: 10.1038/s41467-026-79367-y")
      : paperHtml),
    pdf: async (url) => pdf(`Methods\nWe scanned six infants aged 5-12 weeks old.\n\nResults\nFour infants entered the stability comparison. About 3-8 min of 7 T data reached 10 min 3 T stability.`, url),
  });
  const source = db().savedSources()[0]!;
  expect(source.articleEvidence?.some((item) => item.id.startsWith("wechat-e") && item.sourceUrl === wechat)).toBe(true);
  expect(source.articleEvidence?.some((item) => item.id.startsWith("paper-p") && item.sourceUrl === `${paperUrl}.pdf`)).toBe(true);
  expect(source.articleEvidence?.every((item) => Object.keys(item).sort().join(",") === "id,section,sourceUrl,text")).toBe(true);
  expect(source.articleEvidence!.reduce((sum, item) => sum + item.text.length, 0)).toBeLessThanOrEqual(30_000);
});

test("legacy WeChat evidence without paper metadata is linked by its bare DOI", async () => {
  classifyAs("paper");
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

test("a verification wall is not an article: the browser reads it and the log says why", async () => {
  const source = saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" }).item;
  const task = createTask({
    goal: `阅读并记忆「${wechat}」及其延伸内容。`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "read-and-remember", text: wechat }), articleSourceId: source.id, actorDevice: actor.device, actorScope: actor.scope },
  });
  // WeChat answers an automated client with this page, status 200. It has text, and text is what the
  // parser extracts, so it has to be refused rather than saved as the body.
  const wall = `<html><head></head><body><div id="js_content"><p>环境异常 当前环境异常，完成验证后即可继续访问。 去验证</p></div></body></html>`;
  const article = emptyArticleRecord();
  article.metadata.title = "婴儿脑功能图谱";
  article.evidence = makeArticleEvidence([{ section: "body", text: "公众号作者强调小样本和固定扫描顺序会限制结论推广。".repeat(3) }], wechat);
  await prepareArticleReading(task, {
    page: async (url) => page(url, wall),
    browser: async () => article,
    // The article names no paper, so recovery would otherwise search a catalog over the network.
    lookup: { request: async () => Response.json({}, { status: 404 }) },
  });
  const saved = db().savedSource(source.id)!;
  expect(saved.articleEvidence?.length).toBeGreaterThan(0);
  expect(saved.articleEvidence?.some((item) => item.text.includes("环境异常"))).toBe(false);
  const notices: string[] = [];
  for (const entry of db().events(task.id)) if (entry.event.kind === "notice") notices.push(String(entry.event.text));
  expect(notices.join(" ")).toContain("直接读取正文失败");
  expect(notices.join(" ")).toContain("verification notice");
});

test("two failed reads are reported together, in the person's own language", async () => {
  const source = saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" }).item;
  const task = createTask({
    goal: `阅读并记忆「${wechat}」及其延伸内容。`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "read-and-remember", text: wechat }), articleSourceId: source.id, actorDevice: actor.device, actorScope: actor.scope },
  });
  const attempt = prepareArticleReading(task, {
    page: async () => { throw new Error("request failed: socket hang up"); },
    browser: async () => { throw new Error("the browser fallback did not expose a readable article body"); },
  });
  await expect(attempt).rejects.toThrow(/没能读到这篇文章的正文/);
  await expect(attempt).rejects.toThrow(/socket hang up/);
  await expect(attempt).rejects.toThrow(/浏览器兜底也失败/);
});

test("the English report of a double failure says the same thing", async () => {
  const source = saveSource({ url: wechat, articleUrl: wechat, title: "Infant brain map" }).item;
  const task = createTask({
    goal: `Read and remember「${wechat}」`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "en", delivery: "read-and-remember", text: wechat }), articleSourceId: source.id, actorDevice: actor.device, actorScope: actor.scope },
  });
  await expect(prepareArticleReading(task, {
    page: async () => { throw new Error("timed out after 20s"); },
    browser: async () => { throw new Error("the browser was not reachable"); },
  })).rejects.toThrow(/The article body could not be read/);
});

test("a WeChat page is fetched as the browser it is served to, and any other page as VicBot", async () => {
  // The whole failure being repaired: mp.weixin.qq.com answers any other identity with 环境异常, so the
  // request has to introduce itself as the browser the page is written for. Every other host keeps
  // the honest name.
  const wechatSource = saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" }).item;
  const wechatTask = createTask({
    goal: `阅读并记忆「${wechat}」及其延伸内容。`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "read-and-remember", text: wechat }), articleSourceId: wechatSource.id, actorDevice: actor.device, actorScope: actor.scope },
  });
  const agents: (string | undefined)[] = [];
  await prepareArticleReading(wechatTask, {
    page: async (url, deps) => { agents.push(deps?.userAgent); return page(url, wechatPage("婴儿脑功能图谱", "公众号作者强调小样本和固定扫描顺序会限制结论推广。")); },
    lookup: { request: async () => Response.json({}, { status: 404 }) },
  });
  expect(agents).toEqual([WECHAT_PAGE_UA]);

  saveSource({ url: paperUrl, title: "Untitled paper — nature.com" });
  const paperAgents: (string | undefined)[] = [];
  await prepareArticleReading(readingTask(), {
    page: async (url, deps) => { paperAgents.push(deps?.userAgent); return page(url, paperHtml); },
    pdf: async (url) => pdf("Methods\nWe scanned six infants.\n\nResults\nFour infants entered the comparison.", url),
  });
  expect(paperAgents).toEqual([undefined]);
});

test("a notice with a reference DOI gets a notice plan without external paper requests", async () => {
  classifyAs("notice");
  const task = readingTask({ meta: { ...articleReadingMeta({ url: wechat, language: "zh", delivery: "read-and-remember", text: wechat }), actorScope: "full" } });
  const requests: string[] = [];
  const result = await prepareArticleReading(task, {
    page: async url => {
      requests.push(url);
      return page(url, wechatPage("项目申报通知", "申请人须在12月31日前提交项目申请材料和单位推荐信，逾期无法补交。参考 DOI: 10.1038/s41467-026-79367-y"));
    },
    lookup: { request: async url => { requests.push(url); return Response.json({}); } },
  });
  expect(requests).toEqual([wechat]);
  expect(result.task.meta.contentPrimary).toBe("notice");
  expect(result.context.text).toContain("截止时间");
  expect(db().savedSource(result.task.meta.articleSourceId!)?.articlePaper ?? null).toBeNull();
});

test("a signed share link is what gets read, and the canonical URL is what gets filed", async () => {
  const signed = `${wechat}?chksm=fd377679b6ac&scene=1&srcid=1212`;
  const source = saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" }).item;
  const task = createTask({
    goal: `阅读并记忆「${wechat}」及其延伸内容。`, route: "explore", effort: "standard", web: true,
    // WeChat serves an article only to the link that carried it; the canonical form is answered with a captcha.
    meta: { ...articleReadingMeta({ url: signed, language: "zh", delivery: "read-and-remember", text: signed }), articleSourceId: source.id, actorDevice: actor.device, actorScope: actor.scope },
  });
  const ending = "结尾还介绍了如何选择适龄模板。";
  const asked: string[] = [];
  await prepareArticleReading(task, {
    page: async (url) => { asked.push(url); return page(url, wechatPage("婴儿脑功能图谱", "公众号作者强调小样本和固定扫描顺序会限制结论推广。".repeat(120) + ending)); },
    lookup: { request: async () => Response.json({}, { status: 404 }) },
  });
  expect(asked).toEqual([signed]);
  // The record and its evidence keep the identity the library dedupes on, not the share URL.
  const saved = db().savedSource(source.id)!;
  expect(readFileSync(join(HOME, saved.articleContentPath!), "utf8")).toContain(ending);
  expect(saved.url).toBe(wechat);
  expect(saved.articleEvidence?.every((item) => item.sourceUrl === wechat)).toBe(true);
});

test("a steer to another article never reads it into the record on file", async () => {
  const other = "https://mp.weixin.qq.com/s/another-article";
  const source = saveSource({ url: wechat, articleUrl: wechat, title: "婴儿脑功能图谱" }).item;
  const task = createTask({
    goal: `阅读并记忆「${wechat}」及其延伸内容。`, route: "explore", effort: "standard", web: true,
    meta: { ...articleReadingMeta({ url: other, language: "zh", delivery: "read-and-remember", text: other }), articleSourceId: source.id, actorDevice: actor.device, actorScope: actor.scope },
  });
  const asked: string[] = [];
  await prepareArticleReading(task, {
    page: async (url) => { asked.push(url); return page(url, wechatPage("婴儿脑功能图谱", "公众号作者强调小样本和固定扫描顺序会限制结论推广。")); },
    lookup: { request: async () => Response.json({}, { status: 404 }) },
  });
  expect(asked).toEqual([wechat]);
});
