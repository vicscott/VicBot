import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extractPdf } from "./attachments";
import { articleConversationLanguage } from "./article-brief";
import { articleReadingGoal, articleReadingMeta, articleReadingRequest, type ArticleReadingRequest } from "./article-reading";
import { ARTICLE_DIR } from "./config";
import { articleEvidenceContext, articleUnderstandingContract, recordFromSource } from "./article-understanding";
import { ARTICLE_LIMITS, emptyArticleRecord, makeArticleEvidence, mergeArticleEvidence, storeArticleContent } from "./article-store";
import { parseArticleContent } from "./article-parser";
import { recoverArticlePaper, needsArticleRecovery } from "./article-recovery";
import { canonicalWechatArticleUrl, isGenericArticleTitle } from "./wechat-identity";
import { saveSource, updateArticleSource } from "./library";
import type { LookupDeps } from "./lookup";
import { paperInbox } from "./papers";
import { assertPublicUrl, fetchPage } from "./retrieval";
import { db } from "./store";
import type { Actor } from "./engine/tasks";
import type { ArticleEvidence, ArticleRecord, SavedSource, Task } from "./types";
import { findPaperLink, isWechatArticleUrl } from "./wechat-article";
import { wechatInbox } from "./wechat-intake";
export { articleReadingGoal, articleReadingMeta, articleReadingRequest } from "./article-reading";
export type { ArticleReadingRequest } from "./article-reading";

export function paperUrlFromArticleText(text: string): string | null {
  return findPaperLink([], text);
}

export interface ArticlePreparationDeps {
  page?: typeof fetchPage;
  pdf?: (url: string, title?: string | null, known?: ArticleRecord["paper"]) => Promise<ArticleRecord>;
  lookup?: LookupDeps;
  browser?: (task: Task, source: SavedSource) => Promise<ArticleRecord>;
}

interface FetchedArticle {
  record: ArticleRecord;
  text: string;
  html: string;
  finalUrl: string;
}

export async function saveArticleForReading(request: ArticleReadingRequest, actor: Actor, opts: { cwd?: string; effort?: "quick" | "standard" | "deep"; lookup?: LookupDeps } = {}): Promise<SavedSource> {
  if (actor.scope === "notify") throw new Error("this device is read-only, so the article was not saved");
  if (isWechatArticleUrl(request.url)) {
    const result = await wechatInbox(request.text, { brief: false, understand: false, allowCatalog: true, allowRecovery: true, cwd: opts.cwd, effort: opts.effort ?? "standard" }, actor, { readArticle: true, lookup: opts.lookup });
    return result.item;
  }
  const result = await paperInbox(request.text, { brief: false, allowCatalog: true, cwd: opts.cwd, effort: opts.effort ?? "standard" }, actor, { lookup: opts.lookup });
  return result.item;
}

interface PublicFetchDeps {
  request?: (url: string, init: RequestInit) => Promise<Response>;
  lookup?: (host: string) => Promise<{ address: string }[]>;
}

function responseCookies(response: Response): string[] {
  const getSetCookie = response.headers.getSetCookie?.bind(response.headers);
  return getSetCookie ? getSetCookie() : response.headers.get("set-cookie")?.split(/,(?=\s*[^;,\s]+=)/g) ?? [];
}

function cookieDomain(host: string, attribute: string | undefined): string | null {
  const domain = (attribute ?? host).trim().replace(/^\./, "").toLowerCase();
  if (!domain || !domain.includes(".") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(domain)) return null;
  return host === domain || host.endsWith(`.${domain}`) ? domain : null;
}

function cookieHeader(host: string, cookies: Map<string, Map<string, string>>): string {
  const parts: string[] = [];
  for (const [domain, values] of cookies) {
    if (host !== domain && !host.endsWith(`.${domain}`)) continue;
    parts.push(...[...values].map(([name, value]) => `${name}=${value}`));
  }
  return parts.join("; ");
}

/** Fetch public bytes with manual redirects and an ephemeral, same-site cookie jar. */
export async function fetchPublicBytes(url: string, maxBytes: number, deps: PublicFetchDeps = {}): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  const cookies = new Map<string, Map<string, string>>();
  try {
    let current = url;
    for (let hop = 0; hop < 5; hop += 1) {
      const target = await assertPublicUrl(current, deps.lookup);
      const cookie = cookieHeader(target.hostname, cookies);
      const response = await (deps.request ?? ((target: string, init: RequestInit) => fetch(target, init)))(target.toString(), {
        redirect: "manual", signal: controller.signal,
        headers: { accept: "application/pdf,*/*;q=0.2", "user-agent": "VicBot/1.0 (article reading)", ...(cookie ? { cookie } : {}) },
      });
      for (const raw of responseCookies(response)) {
        const [pair, ...attributes] = raw.split(";").map((part) => part.trim());
        const at = pair?.indexOf("=") ?? -1;
        if (!pair || at <= 0) continue;
        const name = pair.slice(0, at);
        const value = pair.slice(at + 1);
        if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\u0000-\u001f\u007f;]/.test(value)) continue;
        const fields = new Map(attributes.filter(Boolean).map((attribute) => {
          const separator = attribute.indexOf("=");
          return [separator < 0 ? attribute.toLowerCase() : attribute.slice(0, separator).trim().toLowerCase(), separator < 0 ? "" : attribute.slice(separator + 1).trim()] as const;
        }));
        const path = fields.get("path");
        if (path && path !== "/") continue;
        const domain = cookieDomain(target.hostname, fields.get("domain"));
        if (!domain) continue;
        const stored = cookies.get(domain) ?? new Map<string, string>();
        stored.set(name, value);
        if (stored.size > 40) stored.delete(stored.keys().next().value!);
        cookies.set(domain, stored);
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) throw new Error(`HTTP ${response.status} without a redirect target`);
        current = new URL(location, target).toString();
        continue;
      }
      if (!response.ok) throw new Error(`the PDF returned HTTP ${response.status}`);
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? null;
      if (contentType && !contentType.includes("pdf")) throw new Error(`the URL returned ${contentType}, not a PDF`);
      const reader = response.body?.getReader();
      if (!reader) throw new Error("the PDF response had no body");
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error(`the PDF is larger than the ${Math.floor(maxBytes / 1024 / 1024)} MiB reading limit`);
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return { bytes, contentType };
    }
    throw new Error("the PDF redirected too many times");
  } finally {
    clearTimeout(timer);
  }
}

async function readPdf(url: string, title: string | null = null, known: ArticleRecord["paper"] = null): Promise<ArticleRecord> {
  const { bytes } = await fetchPublicBytes(url, 20 * 1024 * 1024);
  const dir = join(ARTICLE_DIR, `pdf-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "reading-input.pdf");
  writeFileSync(path, bytes, { mode: 0o600 });
  try {
    const pdf = await extractPdf(path);
    if (!pdf.text?.trim()) throw new Error("the PDF had no extractable text");
    const record = emptyArticleRecord();
    record.metadata = { ...record.metadata, title: known?.title ?? title, source: "page" };
    record.paper = {
      doi: known?.doi ?? null, pmid: known?.pmid ?? null, arxiv: known?.arxiv ?? null,
      title: known?.title ?? title, authors: known?.authors ?? [], year: known?.year ?? null,
      venue: known?.venue ?? null, type: known?.type ?? "pdf", url: known?.url ?? url,
      volume: known?.volume ?? null, issue: known?.issue ?? null, pages: known?.pages ?? null,
      firstAuthor: known?.firstAuthor ?? known?.authors?.[0] ?? null,
      correspondingAuthors: known?.correspondingAuthors ?? [],
      affiliations: known?.affiliations ?? [], firstAffiliation: known?.firstAffiliation ?? null,
    };
    record.content = { textChars: pdf.text.length, htmlChars: 0, excerpt: pdf.text.slice(0, ARTICLE_LIMITS_EXCERPT), truncated: pdf.truncated === true };
    record.evidence = makeArticleEvidence([{ section: "paper", text: pdf.text }], url);
    return record;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ARTICLE_LIMITS_EXCERPT = 2400;

/**
 * The identity a WeChat article page is served to.
 *
 * `mp.weixin.qq.com` answers a non-browser user agent with 环境异常 — a verification wall with no
 * article in it — and the identical request with a browser user agent with the whole page. The
 * article is public and the request is the person's own forward, so this fetch says it is the browser
 * the page is written for. `wechat-article.ts` reads the same host the same way.
 */
export const WECHAT_PAGE_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** A wall dressed as a page: WeChat's verification prompt, a rate limit, or a withdrawn article. */
const PAGE_WALL = /^(?:环境异常|当前环境异常|参数错误|访问过于频繁|该内容已被发布者删除|此内容因违规无法查看)/u;

/**
 * The link to read a WeChat article from, when it is not the one on file.
 *
 * `mp.weixin.qq.com` serves an article only to the signed share link that carried it: take away
 * `chksm` and the rest of the share parameters — which is exactly what the canonical identity the
 * library dedupes on does — and the same article answers with a captcha redirect, in a browser and out
 * of one alike. So the read goes back to the URL the person sent. The article stays filed under the
 * canonical URL, and the evidence it produces is stamped with that one.
 */
function signedWechatUrl(task: Task, source: SavedSource): string | null {
  const sent = task.meta.articleUrl?.trim();
  const stored = source.articleUrl ?? source.url;
  if (!sent || sent === stored || !isWechatArticleUrl(sent) || !isWechatArticleUrl(stored)) return null;
  const a = canonicalWechatArticleUrl(sent);
  const b = canonicalWechatArticleUrl(stored);
  // Only when both name the same article: a reading task steered to a new link files that link's own
  // source, and mixing the two would read one article into another's record.
  return a && b && a === b ? sent : null;
}

async function readHtml(source: SavedSource, deps: ArticlePreparationDeps = {}): Promise<FetchedArticle> {
  const wechat = isWechatArticleUrl(source.url);
  const page = await (deps.page ?? fetchPage)(source.url, { maxBytes: 2_000_000, ...(wechat ? { userAgent: WECHAT_PAGE_UA } : {}) });
  if (!page.html) throw new Error(page.error ?? "the page had no readable HTML content");
  const finalUrl = page.finalUrl ?? source.url;
  const parsed = parseArticleContent(page.html, finalUrl);
  if (!parsed.record.evidence.length) throw new Error("the page had no extractable article text");
  // A 200 that is not the article. The wall has text, and text is what the parser extracts, so it has
  // to be refused here — saving it would file a verification notice as the article body.
  const head = (parsed.record.evidence[0]?.text ?? "").trim();
  const walled = PAGE_WALL.test(head) || (wechat && !parsed.record.metadata.title && parsed.record.content.textChars < 300);
  if (walled) throw new Error("the page answered with a verification notice instead of the article");
  if (!parsed.record.metadata.title) parsed.record.metadata.title = page.title ?? source.title;
  if (parsed.record.paper) parsed.record.paper.url = finalUrl;
  return { ...parsed, html: page.html, finalUrl };
}

function paperPdfUrl(html: string, url: string): string | null {
  const attr = (tag: string, name: string): string | null => {
    const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, "i").exec(tag);
    return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
  };
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    if ((attr(tag, "name") ?? attr(tag, "property") ?? attr(tag, "itemprop"))?.toLowerCase() !== "citation_pdf_url") continue;
    const value = attr(tag, "content");
    if (!value) continue;
    try {
      const target = new URL(value, url);
      if (target.protocol === "https:" || target.protocol === "http:") return target.toString();
    } catch {}
  }
  return null;
}

function normalizedDoi(value: string | null | undefined): string | null {
  const doi = value?.trim().toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").replace(/^doi\s*:\s*/i, "");
  return doi || null;
}

function sameDocument(url: string, fetched: FetchedArticle): boolean {
  const normalize = (value: string) => {
    try {
      const target = new URL(value);
      for (const key of [...target.searchParams.keys()]) if (key.startsWith("utm_")) target.searchParams.delete(key);
      target.hash = "";
      return target.toString();
    } catch {
      return value;
    }
  };
  if (normalize(url) === normalize(fetched.finalUrl)) return true;
  const candidateDoi = /doi\.org\//i.test(url) ? normalizedDoi(decodeURIComponent(new URL(url).pathname.slice(1))) : null;
  return !!candidateDoi && candidateDoi === normalizedDoi(fetched.record.paper?.doi);
}

function needsPaperPdf(record: ArticleRecord): boolean {
  const chars = record.evidence.reduce((total, item) => total + item.text.length, 0);
  const hasMethods = record.evidence.some((item) => /^(?:paper:)?(?:methods?|materials and methods|sample|participants?|方法|材料与方法)$/i.test(item.section));
  const hasResults = record.evidence.some((item) => /^(?:paper:)?results?|结果$/i.test(item.section));
  return chars < 16_000 || !hasMethods || !hasResults;
}

async function readLinkedPaper(record: ArticleRecord, deps: ArticlePreparationDeps = {}, prefetched?: FetchedArticle): Promise<{ record: ArticleRecord | null; evidence: ArticleEvidence[]; notice: string | null }> {
  const candidates = [
    record.paper?.url,
    record.paper?.doi ? `https://doi.org/${record.paper.doi}` : null,
    record.paper?.arxiv ? `https://arxiv.org/abs/${record.paper.arxiv}` : null,
  ].filter((url): url is string => !!url && !isWechatArticleUrl(url));
  const uniqueCandidates = [...new Set(candidates)];
  let failure: string | null = null;
  for (const url of uniqueCandidates) {
    try {
      if (/\.pdf(?:$|[?#])/i.test(url)) {
        const pdf = await (deps.pdf ?? readPdf)(url, record.paper?.title ?? null, record.paper);
        return { record: pdf, evidence: pdf.evidence, notice: null };
      }
      const parsed = prefetched && sameDocument(url, prefetched)
        ? prefetched
        : await readHtml({ url, title: record.paper?.title ?? null } as SavedSource, deps);
      if (!parsed.record.evidence.length) throw new Error("the linked paper had no extractable body text");
      parsed.record.paper = {
        ...(parsed.record.paper ?? emptyArticleRecord().paper!),
        url: parsed.finalUrl ?? url,
        doi: parsed.record.paper?.doi ?? record.paper?.doi ?? null,
      };
      const pdfUrl = paperPdfUrl(parsed.html, parsed.finalUrl ?? url);
      let evidence = parsed.record.evidence;
      let notice: string | null = null;
      if (pdfUrl && needsPaperPdf(parsed.record)) {
        const referencePdf = /^https?:\/\/(?:www\.)?nature\.com\/articles\/.+/i.test(pdfUrl) && !/_reference\.pdf(?:[?#]|$)/i.test(pdfUrl)
          ? pdfUrl.replace(/\.pdf(?=[?#]|$)/i, "_reference.pdf")
          : null;
        for (const candidate of [...new Set([pdfUrl, referencePdf].filter((item): item is string => !!item))]) {
          try {
            const pdf = await (deps.pdf ?? readPdf)(candidate, parsed.record.paper.title, parsed.record.paper);
            evidence = pdf.evidence.map((item, index) => ({ ...item, id: `paper-p${index + 1}`, section: `paper:${item.section}`.slice(0, 120) }));
            parsed.record.paper = {
              ...pdf.paper!,
              ...parsed.record.paper,
              title: parsed.record.paper.title ?? pdf.paper?.title ?? null,
              authors: parsed.record.paper.authors.length ? parsed.record.paper.authors : (pdf.paper?.authors ?? []),
              firstAuthor: parsed.record.paper.firstAuthor ?? pdf.paper?.firstAuthor ?? null,
              correspondingAuthors: parsed.record.paper.correspondingAuthors.length ? parsed.record.paper.correspondingAuthors : (pdf.paper?.correspondingAuthors ?? []),
              affiliations: parsed.record.paper.affiliations.length ? parsed.record.paper.affiliations : (pdf.paper?.affiliations ?? []),
              firstAffiliation: parsed.record.paper.firstAffiliation ?? pdf.paper?.firstAffiliation ?? null,
              url: parsed.record.paper.url,
            };
            parsed.record.content = { ...pdf.content, textChars: parsed.record.content.textChars + pdf.content.textChars };
            parsed.record.evidence = evidence;
            notice = null;
            break;
          } catch (err) {
            notice = `the paper HTML was read, but its PDF could not be read (${(err as Error).message})`;
          }
        }
      }
      return { record: parsed.record, evidence, notice };
    } catch (err) {
      failure = (err as Error).message;
    }
  }
  return { record: null, evidence: [], notice: failure };
}

async function readWithBrowser(task: Task, source: SavedSource): Promise<ArticleRecord> {
  const { browserAvailable, grantBrowser, grantFor, revokeBrowserRun, runBrowserAction } = await import("./browser");
  if (!browserAvailable()) throw new Error("the article body is unavailable and the browser fallback is disabled");
  const runId = `article-read-${task.id}`;
  const capability = grantBrowser({ taskId: task.id, runId, act: false, limit: 2 });
  if (!capability) throw new Error("the article body is unavailable and the browser fallback could not start");
  const grant = grantFor(capability.token);
  if (!grant) throw new Error("the article body is unavailable and the browser fallback could not start");
  try {
    const context = { action: "open", input: { url: source.articleUrl ?? source.url }, task, runId, act: false, grant, origin: "grant" as const, snapshotChars: 100_000 };
    await runBrowserAction(context);
    const result = await runBrowserAction({ ...context, action: "snapshot", input: {}, snapshotChars: 100_000 });
    const text = result.text.split("## Page text\n")[1]?.split("\n\n## Interactive elements")[0]?.trim();
    if (!text || text.length < 80 || /^(?:参数错误|环境异常|访问过于频繁)/u.test(text)) throw new Error("the browser fallback did not expose a readable article body");
    const record = emptyArticleRecord();
    record.metadata = { ...record.metadata, title: result.title ?? source.title, description: source.articleMetadata?.description ?? null, source: "page" };
    record.content = { textChars: text.length, htmlChars: 0, excerpt: text.slice(0, ARTICLE_LIMITS_EXCERPT), truncated: result.truncated };
    record.evidence = makeArticleEvidence([{ section: "body", text }], result.url ?? source.url);
    const paperUrl = paperUrlFromArticleText(result.text);
    if (paperUrl) record.paper = {
      doi: paperUrl.startsWith("https://doi.org/") ? decodeURIComponent(new URL(paperUrl).pathname.slice(1)) : null,
      pmid: null,
      arxiv: paperUrl.startsWith("https://arxiv.org/abs/") ? decodeURIComponent(new URL(paperUrl).pathname.slice("/abs/".length)) : null,
      title: null,
      authors: [], year: null, venue: null, type: "url", url: paperUrl, volume: null, issue: null, pages: null,
      firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null,
    };
    return record;
  } finally {
    revokeBrowserRun(runId);
  }
}

/** Host-side preparation runs before the worker and leaves exact evidence in the saved source. */
export async function prepareArticleReading(task: Task, deps: ArticlePreparationDeps = {}): Promise<{ task: Task; context: { name: string; text: string; source: string } }> {
  const requestId = task.meta.articleRequestId;
  const request: ArticleReadingRequest = {
    url: task.meta.articleUrl ?? "",
    language: articleConversationLanguage(task),
    delivery: task.meta.articleDelivery === "save" ? "save" : task.meta.articleDelivery === "summarize" ? "summarize" : "read-and-remember",
    text: task.meta.articleRequest ?? task.goal,
  };
  if (!request.url) throw new Error("the reading task has no article URL");
  let source = task.meta.articleSourceId ? db().savedSource(task.meta.articleSourceId) : null;
  if (!source) source = db().savedSources(2000).find((item) => item.url === request.url || item.articleUrl === request.url) ?? null;
  const active = (): boolean => !requestId || db().task(task.id)?.meta.articleRequestId === requestId;
  if (!source) source = await saveArticleForReading(request, { device: task.meta.actorDevice ?? "local", scope: task.meta.actorScope === "full" || task.meta.actorScope === "notify" ? task.meta.actorScope : "standard" }, { cwd: task.cwd, effort: task.effort, lookup: deps.lookup });
  if (!active()) throw new Error("the article request was replaced before preparation finished");
  let preparationNotice: string | null = null;
  let fetched: FetchedArticle | undefined;
  const hadEvidence = !!source.articleEvidence?.length;
  if (!source.articleEvidence?.length) {
    let record: ArticleRecord;
    let failure: string | null = null;
    const isPdf = /\.pdf(?:$|[?#])/i.test(source.url);
    const signedUrl = isPdf ? null : signedWechatUrl(task, source);
    const readSource = signedUrl ? { ...source, url: signedUrl, articleUrl: signedUrl } : source;
    try {
      // Every HTML page is read directly first, a WeChat article included: the page the intake just
      // took this article's title from was read that way a moment ago, and a headless browser is
      // exactly what WeChat meets with a captcha. The browser below stays the fallback for a body that
      // only appears after scripts run.
      if (!isPdf) {
        fetched = await readHtml(readSource, deps);
        record = fetched.record;
      } else {
        record = await (deps.pdf ?? readPdf)(source.url, source.title, recordFromSource(source).paper);
      }
    } catch (err) {
      failure = (err as Error).message;
      if (isPdf) throw err;
      if (!active()) throw new Error("the article request was replaced before preparation finished");
      try {
        record = await (deps.browser ?? readWithBrowser)(task, readSource);
      } catch (browserErr) {
        // Two reads failed for two different reasons and the person is the one who sent the link: say
        // both, in their language, and leave them a way forward instead of an internal sentence.
        const browser = (browserErr as Error).message;
        throw new Error(request.language === "zh"
          ? `没能读到这篇文章的正文。直接抓取失败：${failure}；浏览器兜底也失败：${browser}。可以把正文粘贴过来，或稍后重试。`
          : `The article body could not be read. The direct fetch failed: ${failure}; the browser fallback failed too: ${browser}. Paste the text in, or try again later.`);
      }
    }
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    // The signed link was fetched; the article is filed under its canonical URL, so its own evidence has
    // to name that one or it will later be mistaken for evidence from a linked paper.
    if (signedUrl) {
      const filedUnder = source.url;
      record = { ...record, evidence: record.evidence.map((item) => ({ ...item, sourceUrl: filedUnder })) };
    }
    if (isWechatArticleUrl(source.articleUrl ?? source.url) && (record.paper?.url || record.paper?.doi || record.paper?.arxiv)) {
      const linked = await readLinkedPaper(record, deps);
      if (linked.record) {
        record = {
          ...linked.record,
          metadata: record.metadata,
          evidence: mergeArticleEvidence(record.evidence, linked.evidence),
          recovery: record.recovery,
        };
      }
      preparationNotice = linked.notice;
    } else if (fetched && record.paper) {
      const linked = await readLinkedPaper(record, deps, fetched);
      if (linked.record) {
        record = { ...linked.record, metadata: linked.record.metadata.title ? linked.record.metadata : record.metadata };
      }
      preparationNotice = linked.notice;
    }
    if (needsArticleRecovery(record) && (task.meta.actorScope === "full" || task.meta.actorScope === "notify")) {
      record.recovery = await recoverArticlePaper(record, deps.lookup);
    }
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    if (record.recovery.selected) {
      const selected = record.recovery.selected;
      record.paper = {
        ...record.paper,
        pmid: record.paper?.pmid ?? null, arxiv: record.paper?.arxiv ?? null,
        type: selected.kind ?? record.paper?.type ?? null,
        volume: record.paper?.volume ?? null, issue: record.paper?.issue ?? null, pages: record.paper?.pages ?? null,
        correspondingAuthors: record.paper?.correspondingAuthors ?? [], affiliations: record.paper?.affiliations ?? [],
        firstAffiliation: record.paper?.firstAffiliation ?? null,
        firstAuthor: selected.authors[0] ?? record.paper?.firstAuthor ?? null,
        doi: selected.doi ?? record.paper?.doi ?? null,
        title: selected.title,
        authors: selected.authors.length ? selected.authors : (record.paper?.authors ?? []),
        year: selected.year ?? record.paper?.year ?? null,
        venue: selected.venue ?? record.paper?.venue ?? null,
        url: selected.url,
      };
    }
    const artifacts = storeArticleContent(source.id, record.content.excerpt, "", source.url);
    source = updateArticleSource(source.id, {
      title: isGenericArticleTitle(source.title) ? (record.metadata.title ?? source.title) : source.title,
      articleMetadata: record.metadata,
      articlePaper: record.paper,
      articleEvidence: record.evidence,
      articleRecovery: record.recovery,
      articleContentPath: artifacts.textPath,
    });
    if (failure) db().event(task.id, null, { kind: "notice", text: request.language === "zh" ? `直接读取正文失败（${failure}），已保存浏览器兜底读取的正文。` : `Direct article retrieval failed (${failure}); saved the browser-recovered body instead.` });
  }
  if (!source.articleEvidence?.length) throw new Error("no readable article evidence was saved");
  if (needsArticleRecovery(recordFromSource(source)) && !source.articleRecovery?.queries.length && task.meta.actorScope === "full") {
    const recovery = await recoverArticlePaper(recordFromSource(source), deps.lookup);
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    source = updateArticleSource(source.id, { articleRecovery: recovery });
  }
  const currentSource = source;
  let record = recordFromSource(currentSource);
  const isWechat = isWechatArticleUrl(currentSource.articleUrl ?? currentSource.url);
  const existingPaperEvidence = currentSource.articleEvidence?.filter((item) => item.section.startsWith("paper:") || (item.sourceUrl !== currentSource.articleUrl && item.sourceUrl !== currentSource.url)) ?? [];
  const articleEvidence = currentSource.articleEvidence?.filter((item) => !item.section.startsWith("paper:")) ?? [];
  if (isWechat && needsArticleRecovery(record) && !record.paper?.doi && !record.paper?.arxiv && !record.paper?.url) {
    const paperUrl = paperUrlFromArticleText(articleEvidence.map((item) => item.text).join("\n"));
    if (paperUrl) {
      record.paper = {
        doi: paperUrl.startsWith("https://doi.org/") ? decodeURIComponent(new URL(paperUrl).pathname.slice(1)) : null,
        pmid: null,
        arxiv: paperUrl.startsWith("https://arxiv.org/abs/") ? decodeURIComponent(new URL(paperUrl).pathname.slice("/abs/".length)) : null,
        title: null, authors: [], year: null, venue: null, type: "url", url: paperUrl,
        volume: null, issue: null, pages: null, firstAuthor: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null,
      };
    }
  }
  if (hadEvidence && !isWechat && record.paper && needsPaperPdf(record) && !record.evidence.some((item) => item.id.startsWith("paper-p"))) {
    const linked = await readLinkedPaper(record, deps, fetched);
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    if (linked.record) {
      record = { ...linked.record, metadata: linked.record.metadata.title ? linked.record.metadata : record.metadata };
      source = updateArticleSource(source.id, { articleMetadata: record.metadata, articlePaper: record.paper, articleEvidence: record.evidence });
    }
    preparationNotice ??= linked.notice;
  }
  if (isWechat && record.paper && !existingPaperEvidence.length) {
    const linked = await readLinkedPaper(record, deps);
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    if (linked.record) {
      const paper = {
        ...(linked.record.paper ?? record.paper),
        title: linked.record.paper?.title ?? record.paper.title,
        authors: linked.record.paper?.authors.length ? linked.record.paper.authors : record.paper.authors,
        firstAuthor: linked.record.paper?.firstAuthor ?? record.paper.firstAuthor,
        correspondingAuthors: linked.record.paper?.correspondingAuthors.length ? linked.record.paper.correspondingAuthors : record.paper.correspondingAuthors,
        affiliations: linked.record.paper?.affiliations.length ? linked.record.paper.affiliations : record.paper.affiliations,
        firstAffiliation: linked.record.paper?.firstAffiliation ?? record.paper.firstAffiliation,
        year: linked.record.paper?.year ?? record.paper.year,
        venue: linked.record.paper?.venue ?? record.paper.venue,
      };
      record.paper = {
        ...paper,
        doi: linked.record.paper?.doi ?? record.paper.doi,
        pmid: linked.record.paper?.pmid ?? record.paper.pmid,
        arxiv: linked.record.paper?.arxiv ?? record.paper.arxiv,
        url: linked.record.paper?.url ?? record.paper.url,
        volume: linked.record.paper?.volume ?? record.paper.volume,
        issue: linked.record.paper?.issue ?? record.paper.issue,
        pages: linked.record.paper?.pages ?? record.paper.pages,
      };
      record.evidence = mergeArticleEvidence(articleEvidence, linked.evidence);
      source = updateArticleSource(source.id, { articlePaper: record.paper, articleEvidence: record.evidence });
    }
    preparationNotice ??= linked.notice;
  }
  if (preparationNotice) {
    db().event(task.id, null, { kind: "notice", text: request.language === "zh" ? `论文原文暂未完整读取；未提供的信息会在速览中明确标注。${preparationNotice}` : `The paper was not fully read; unsupported fields will remain explicit gaps. ${preparationNotice}` });
  }
  if (!active()) throw new Error("the article request was replaced before preparation finished");
  const context = {
    name: "article-evidence",
    text: [
      articleEvidenceContext(recordFromSource(source), request.language),
      "",
      `Delivery: ${request.delivery}. Language: ${request.language}.`,
      "Return the structured JSON only. The host renders, sends and saves one authoritative brief, then verifies recall before marking it remembered.",
    ].join("\n"),
    source: "web",
  };
  const patched = db().patchTask(task.id, {
    title: source.articlePaper?.title ?? source.articleMetadata?.title ?? source.title ?? task.title,
    meta: {
      ...task.meta,
      articleReading: "1",
      articleSourceId: source.id,
      articleUnderstanding: source.id,
      articlePrepared: "1",
    },
    contract: articleUnderstandingContract(request.language),
  });
  db().event(task.id, null, { kind: "notice", text: request.language === "zh" ? "文章正文与出处已保存，正在核对论文和数据结构。" : "Article evidence and provenance are saved; checking the paper and data structure." });
  return { task: patched ?? task, context };
}
