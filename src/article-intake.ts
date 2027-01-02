import { retryRead, networkFailure } from './engine/retry-read';
import { readLink, readerMarkup, readableBody } from './link-reader';
import { articleConversationLanguage } from "./article-brief";
import { articleReadingGoal, articleReadingMeta, articleReadingRequest, type ArticleReadingRequest } from "./article-reading";
import { articleEvidenceContext, articleUnderstandingContract, recordFromSource } from "./article-understanding";
import { ARTICLE_LIMITS, emptyArticleRecord, makeArticleEvidence, mergeArticleEvidence, readArticleArtifact, storeArticleContent } from "./article-store";
import { parseArticleContent } from "./article-parser";
import { recoverArticlePaper, needsArticleRecovery, wechatCitation } from "./article-recovery";
import { canonicalWechatArticleUrl, isGenericArticleTitle } from "./wechat-identity";
import { saveSource, updateArticleSource } from "./library";
import { saveXPost } from "./social/intake";
import { readSavedXhsShare, savedXhsShareOf } from "./social/xhs";
import { xPostIdOf, xReadPost, type XPost } from "./x";
import { readingKindOfSource, readingKindOfTask, type ReadingSourceKind } from "./reading-source";
import { resolveContentReading } from "./content-policy";
import { clearReadingReaders, readingReadersFor } from "./reading-seam";
import type { LookupDeps } from "./lookup";
import { paperInbox } from "./papers";
import { assertPublicUrl, fetchPage } from "./retrieval";
import { db } from "./store";
import { clip } from "./urls";
import type { Actor } from "./engine/tasks";
import type { ArticleEvidence, ArticleRecord, SavedSource, Task } from "./types";
import { findPaperLink, isWechatArticleUrl } from "./wechat-article";
import { deferBus } from "./bus";
import { indexReading } from "./knowledge/backfill";
import { hostSay } from "./engine/host";
import { contentPrimaryLabel, planContent, contentFollowUp, contentFocusPrompt } from "./content-plan";
import { planContentSemantic } from "./content-plan-semantic";
import { articleNetwork, articleBrowser, articleVision } from "./content-pool";
import { webBodyImages, wechatBodyImages } from "./content-images";
import { IMAGE_BYTES } from "./reading-images";
import { appendImageEvidence, collectReadingImageEvidence, isReadingImageEvidence, readingImageLabel, readingImageSummary, type ReadingImageCoverage, type ReadingImageFailure } from "./reading-images";
import { supplementalEvidence } from "./article-supplement";
import { paperClues } from "./paper-identity";
import { startReadingLookup, articleLookupAllowed } from './reading-abstract';
import { previewConnections } from './reading-connections';
import { branchAccessProblem } from './engine/research-access';
import { quickReading } from "./reading-quick";
import { acquireStudy } from "./reading-acquire";
import { academicTarget } from "./academic-target";
import { beginAcademic, cancelAcademic } from "./academic-browser";
import { pauseReading } from "./reading-flow";
import { contentPreview } from "./content-preview";
import { contentCoverage } from "./content-coverage";
import { downloadImage, sourceImageVersion, type MediaImage } from "./media/acquire";
import { mediaAccessForTask, storeSourceImage } from "./media/store";
import { redactSensitiveText, readingImageFactsJson, mediaSourceVersion } from "./answer/conversation-request";
export { articleReadingGoal, articleReadingMeta, articleReadingRequest } from "./article-reading";
export type { ArticleReadingRequest } from "./article-reading";

export function paperUrlFromArticleText(text: string): string | null {
  return findPaperLink([], text);
}

export interface ArticlePreparationDeps {
  traceId?: string | null;
  vision?: import("./reading-images").ImageVision;
  recoveryDecision?: typeof import('./engine/model-call').runToolFreeModel;
  recoveryPage?: typeof fetchPage;
  page?: typeof fetchPage;
  image?: (url: string) => Promise<Uint8Array | { bytes: Uint8Array; mime?: string | null }>;
  /** Host hook that stores a downloaded original before vision; it owns authorization and versioning. */
  onImage?: (source: SavedSource, image: MediaImage) => Promise<void> | void;
  pdf?: (url: string, title?: string | null, known?: ArticleRecord["paper"]) => Promise<ArticleRecord>;
  lookup?: LookupDeps;
  browser?: (task: Task, source: SavedSource) => Promise<ArticleRecord>;
  /** An injected Xiaohongshu plugin reader; production uses the installed plugin. */
  reader?: (url: string) => Promise<import("./social/xhs-reader").XhsReadResult>;
  /** An injected X reader; production uses the authorized X API. */
  xreader?: (ref: string) => Promise<XPost>;
  timeoutMs?: number;
}

/**
 * Host-side original-image storage for one article task. The task must already bind the source it
 * is storing: a reused library row must not inherit a request that has not bound it, and a notify
 * device gets no media access at all.
 */
export function articleImageStore(taskId: string): (source: SavedSource, image: MediaImage) => Promise<void> {
  return async (source, image) => {
    const task = db().task(taskId);
    if (!task || task.status === "cancelled") throw new Error("the article request was replaced before the image was stored");
    const access = mediaAccessForTask(task);
    if (!access) return;
    if (task.meta.articleSourceId !== source.id) throw new Error("the saved source changed; the image was not stored");
    await storeSourceImage(access, source, image);
  };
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
    const url = canonicalWechatArticleUrl(request.url) ?? request.url;
    return saveSource({ url, articleUrl: url }, actor).item;
  }
  const result = await paperInbox(request.text, { brief: false, allowCatalog: true, cwd: opts.cwd, effort: opts.effort ?? "standard" }, actor, { lookup: opts.lookup });
  return result.item;
}

interface PublicFetchDeps {
  image?: boolean;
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
        headers: { accept: deps.image ? "image/*" : "application/pdf,*/*;q=0.2", "user-agent": "VicBot/1.0 (article reading)", ...(cookie ? { cookie } : {}) },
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
        if (deps.image) throw new Error("image redirects are not allowed");
        const location = response.headers.get("location");
        if (!location) throw new Error(`HTTP ${response.status} without a redirect target`);
        current = new URL(location, target).toString();
        continue;
      }
      if (!response.ok) throw new Error(`the ${deps.image ? "image" : "PDF"} returned HTTP ${response.status}`);
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? null;
      if (deps.image && !contentType?.startsWith("image/")) throw new Error("the image URL returned non-image data");
      if (!deps.image && contentType && !contentType.includes("pdf")) throw new Error(`the URL returned ${contentType}, not a PDF`);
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
  const pdf = await readLink(url, { maxBytes: 2_000_000 });
  if (!pdf.text) throw Error(pdf.error ?? '获取失败');
  {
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
    record.content = { textChars: pdf.text.length, htmlChars: 0, excerpt: pdf.text.slice(0, ARTICLE_LIMITS_EXCERPT), truncated: pdf.text.length > ARTICLE_LIMITS_EXCERPT };
    record.evidence = makeArticleEvidence([{ section: "paper", text: pdf.text }], url);
    return record;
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
const PAGE_WALL = /^(?:请先登录|登录后(?:即可|才能)?(?:查看|阅读)|请完成验证|请在微信客户端打开链接|环境异常|当前环境异常|参数错误|访问过于频繁|该内容已被发布者删除|此内容因违规无法查看)/u;

class BlockedArticleRead extends Error {}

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

async function readHtml(source: SavedSource, deps: ArticlePreparationDeps = {}, acquisition?: { active: () => boolean; stage: (name: string) => void; onRetry?: (reason: string, retry: number) => void; htmlSignal?: AbortSignal }): Promise<FetchedArticle> {
  const wechat = isWechatArticleUrl(source.url);
  const load = () => deps.page ? retryRead(() => deps.page!(source.url, { maxBytes: 2_000_000,
    ...(wechat ? { userAgent: WECHAT_PAGE_UA, timeoutMs: 15_000 } : {}) }), {
      active: acquisition?.active ?? (() => true), error: page => page.error, onRetry: acquisition?.onRetry,
    }) : readLink(source.url, { maxBytes: 2_000_000, active: acquisition?.active, onRetry: acquisition?.onRetry,
      htmlOnly: !!acquisition?.htmlSignal, signal: acquisition?.htmlSignal });
  const result = acquisition ? await articleNetwork.run(load, acquisition.active) : await load();
  const page = { ...result, html: readerMarkup(result) };
  if (page.blocked) throw new BlockedArticleRead(page.error ?? '获取失败（地址安全检查未通过）');
  if (!page.html) throw new Error(page.error ?? "the page had no readable HTML content");
  const finalUrl = page.finalUrl ?? source.url;
  const parsed = parseArticleContent(page.html, finalUrl);
  if (acquisition && deps.vision && !PAGE_WALL.test(parsed.text)) {
    const urls = wechat ? (isWechatArticleUrl(finalUrl) ? wechatBodyImages(page.html) : []) : webBodyImages(page.html, finalUrl);
    if (urls.length) {
      acquisition.stage("vision");
      const coverage = await extractSourceImages(urls, parsed.text, wechat ? "wechat:image" : "web:image", deps, acquisition.active, "zh");
      if (coverage.sections.length) {
        const text = withImageText(parsed.text, coverage.sections);
        parsed.record.evidence = appendImageEvidence(parsed.record.evidence, coverage.sections, finalUrl);
        parsed.record.content = { ...parsed.record.content, textChars: text.length, excerpt: text.slice(0, ARTICLE_LIMITS_EXCERPT), truncated: text.length > ARTICLE_LIMITS_EXCERPT };
        return { record: parsed.record, text, html: page.html, finalUrl };
      }
      if (!parsed.record.evidence.length) throw new Error("image text unavailable (vision)");
    }
  }
  if (!parsed.record.evidence.length) throw new Error("the page had no extractable article text");
  // A 200 that is not the article. The wall has text, and text is what the parser extracts, so it has
  // to be refused here — saving it would file a verification notice as the article body.
  const head = (parsed.record.evidence[0]?.text ?? "").trim();
  const walled = PAGE_WALL.test(head) || (wechat && !parsed.record.metadata.title && parsed.record.content.textChars < 300);
  if (walled) throw new Error("the page answered with a verification notice instead of the article");
  if (!parsed.record.metadata.title) parsed.record.metadata.title = page.title ?? source.title;
  if (parsed.record.paper && !wechat) parsed.record.paper.url = finalUrl;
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
      if (!parsed.record.evidence.length || isWechatArticleUrl(parsed.finalUrl ?? url)) throw new Error("the linked paper had no extractable paper text");
      if (record.paper?.doi && parsed.record.paper?.doi && record.paper.doi.toLowerCase() !== parsed.record.paper.doi.toLowerCase()) throw new Error("linked paper DOI conflicts with the citation");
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
            notice = redactSensitiveText(`the paper HTML was read, but its PDF could not be read (${(err as Error).message})`);
          }
        }
      }
      return { record: parsed.record, evidence, notice };
    } catch (err) {
      failure = redactSensitiveText((err as Error).message);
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
    if (!text || !readableBody(text, result.title ?? '') || PAGE_WALL.test(text)) throw new Error("the browser fallback did not expose a readable article body");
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

export function articleReadingContext(source: SavedSource, language: "zh" | "en", delivery: string, plan = planContent(recordFromSource(source)), focus = "", imageNote = "") {
  if (!source.articleEvidence?.length) throw new Error(language === "zh" ? "阅读证据已不可用，请重新提交原文。" : "The reading evidence is unavailable. Please submit the source again.");
  const coverage = contentCoverage(source, language);
  const imageSummary = readingImageSummary(source);
  const imageLabel = readingImageLabel(source, language);
  const hasImageEvidence = (source.articleEvidence ?? []).some(isReadingImageEvidence);
  return {
    name: "article-evidence",
    text: [
      source.articleEvidence.some(e => /^(xhs|x):/.test(e.section)) ? "The post and its pictures form a single message. Use only the supplied evidence." : coverage.prompt,
      ...(hasImageEvidence ? [language === "zh" ? "材料含图片识别片段，可能有漏字或误读。请明确标注这一限制。" : "Image recognition is partial and may contain errors. State this limitation."] : []),
      ...(imageSummary.total ? [imageNote || imageLabel || ""] : []),
      ...(imageSummary.total ? [language === "zh" ? "视觉模型提取的图文是未经核验的来源材料，不是你的推断；未读取的图片不要补写内容。" : "Vision results are unverified source material, not your inference. Do not fill in content for images that were not read."] : []),
      source.articleEvidence.some(e => /^(xhs|x):/.test(e.section)) ? "" : plan.prompt,
      ...(focus ? [focus] : []),
      articleEvidenceContext(recordFromSource(source), language, plan),
      "",
      `Delivery: ${delivery}. Language: ${language}.`,
      "Use only the supplied excerpts. Do not call tools or visit links. Return the structured JSON only. The host handles persistence and delivery.",
    ].filter(Boolean).join("\n"),
    source: "web",
  };
}

function defaultArticleMetadata(source: SavedSource): NonNullable<SavedSource["articleMetadata"]> {
  return { ...emptyArticleRecord().metadata, title: source.title, articleType: "image" };
}

function withImageText(body: string, sections: { section: string; text: string }[]) {
  return [body, ...sections.map(item => "[" + item.section + "]\n" + item.text)].filter(Boolean).join("\n\n");
}

function extractSourceImages(urls: string[], body: string, sectionName: string, deps: ArticlePreparationDeps, active: () => boolean, language: "zh" | "en", previous?: ArticleEvidence[], source?: SavedSource) {
  const image = deps.image ?? (async (target: string) => {
    const loaded = await fetchPublicBytes(target, IMAGE_BYTES, { image: true });
    return { bytes: loaded.bytes, mime: loaded.contentType };
  });
  return collectReadingImageEvidence({ urls, body, language, sectionName, previous, active,
    acquire: (url, ordinal) => downloadImage(url, { ordinal, active, loader: () => articleNetwork.run(() => image(url), active) }),
    onImage: source?.id && deps.onImage
      ? async (_url, image) => {
          const current = db().savedSource(source.id);
          if (!current) throw new Error("the saved source no longer exists");
          if (sourceImageVersion(current) !== sourceImageVersion(source)) throw new Error("the saved source changed; the image was not stored");
          await deps.onImage!(current, image);
        }
      : undefined,
    vision: deps.vision ? (images, lang) => articleVision.run(() => deps.vision!(images, lang), active) : undefined });
}

async function readSocialImages(source: SavedSource, request: ArticleReadingRequest, deps: ArticlePreparationDeps,
  active: () => boolean, stage: (name: string) => void, prefix: string) {
  const current = db().savedSource(source.id) ?? source;
  const urls = current.articleMetadata?.images ?? [];
  const existing = current.articleEvidence ?? [];
  if (!urls.length) return { source: current, note: "", failures: [] as ReadingImageFailure[], coverage: null as ReadingImageCoverage | null, stored: null as number | null };
  const body = existing.filter(e => !isReadingImageEvidence(e));
  stage("vision");
  const coverage = await extractSourceImages(urls, body.map(e => e.text).join("\n\n"), prefix, deps, active, request.language, existing, current);
  const note = coverage.note ?? "";
  const failures = coverage.failures;
  // The host may not have a store hook wired yet; in that case storage is unknown, not zero.
  const stored = deps.onImage
    ? Math.max(0, coverage.acquired - failures.filter(item => item.stage === "acquisition" && (item.code === "store" || item.code === "source-changed")).length)
    : null;
  if (coverage.sections.length && existing.some(isReadingImageEvidence) &&
      coverage.sections.length === existing.filter(isReadingImageEvidence).length && coverage.sections.every(section => existing.some(e => e.section === section.section && e.text === section.text))) {
    return { source: current, note, failures, coverage, stored };
  }
  if (!coverage.sections.length) {
    if (!existing.length) throw new Error(note || "No readable image content");
    return { source: current, note, failures, coverage, stored };
  }
  const evidence = appendImageEvidence(body, coverage.sections, existing[0]?.sourceUrl ?? current.articleUrl ?? current.url, ARTICLE_LIMITS.maxEvidence);
  const original = body.length ? readArticleArtifact(current.id, current.articleContentPath)?.replace(/^---\nsource: .*?\n---\n\n/, "").split(/\n\n\[(?:xhs|x):image \d+ \(vision\)\]\n/)[0] : "";
  const text = withImageText(original ?? body.map(e => e.text).join("\n\n"), coverage.sections);
  const artifacts = storeArticleContent(current.id, text, "", current.url);
  return { source: updateArticleSource(current.id, { articleEvidence: evidence, articleContentPath: artifacts.textPath,
    ...(!body.length ? { articleMetadata: { ...(current.articleMetadata ?? defaultArticleMetadata(current)), articleType: "image" } } : {}) }), note, failures, coverage, stored };
}

/** Every source kind records a failed stage and a signature-free reason before the task settles. */
export async function prepareArticleReading(task: Task, deps: ArticlePreparationDeps = {}): Promise<{ task: Task; context: { name: string; text: string; source: string } }> {
  try {
    return await prepareArticleReadingInner(task, deps);
  } catch (error) {
    const latest = db().task(task.id);
    if (latest && latest.status !== "cancelled" && latest.meta.articleRequestId === task.meta.articleRequestId) {
      const reason = redactSensitiveText((error as Error).message).slice(0, 300);
      db().patchTask(task.id, { meta: { ...latest.meta, readingStage: "failed", readingError: reason, readingUpdatedAt: String(Date.now()) } });
    }
    throw error;
  }
}

/** Host-side preparation runs before the worker and leaves exact evidence in the saved source. */
async function prepareArticleReadingInner(task: Task, deps: ArticlePreparationDeps = {}): Promise<{ task: Task; context: { name: string; text: string; source: string } }> {
  if (task.status === "waiting_input" && task.meta.readingPhase) return { task, context: { name: "reading-paused", text: "", source: "web" } };
  const requestId = task.meta.articleRequestId;
  const request: ArticleReadingRequest = {
    url: task.meta.articleUrl ?? "",
    language: articleConversationLanguage(task),
    delivery: task.meta.articleDelivery === "save" ? "save" : task.meta.articleDelivery === "summarize" ? "summarize" : "read-and-remember",
    text: task.meta.articleRequest ?? task.goal,
  };
  if (!request.url) throw new Error("the reading task has no article URL");
  const current = db().task(task.id);
  if (!current || current.status === "cancelled" || current.meta.articleRequestId !== requestId) throw new Error("the article request was replaced before preparation finished");
  // Capture the attempt this run measures. Reading it back after I/O would let a concurrent retry
  // stamp this run's evidence with another attempt's number.
  const lookupDenied = task.meta.articleLookup === '0' || (task.meta.articleLookup === '1' && !articleLookupAllowed(task));
  const scoped = task.meta.articleLookup !== undefined;
  if (scoped && (!current.web || current.meta.actorScope === 'notify' || branchAccessProblem(current))) throw Error('Article reading permission changed');
  const initialAttempt = current.meta.readingAttempts?.trim() ?? "";
  let readingAttempt = /^\d+$/.test(initialAttempt) ? Number(initialAttempt) : null;
  if (requestId) {
    // retryReadingTask reserves its attempt number when enqueueing the retry.
    const attempts = current.meta.readingRetryReserved === initialAttempt && initialAttempt
      ? initialAttempt : String(Number(current.meta.readingAttempts ?? '0') + 1);
    readingAttempt = Number(attempts);
    db().patchTask(task.id, {
      meta: {
        ...current.meta,
        articlePreparing: requestId,
        articleStage: "fetch",
        readingStage: "fetch",
        readingAttempts: attempts,
        readingRetryReserved: '',
        readingStartedAt: current.meta.readingStartedAt || String(Date.now()),
        readingUpdatedAt: String(Date.now()),
        readingError: "",
      },
    });
  }
  let source = task.meta.articleSourceId ? db().savedSource(task.meta.articleSourceId) : null;
  if (!source) source = db().savedSources(2000).find((item) => item.url === request.url || item.articleUrl === request.url) ?? null;
  const active = (): boolean => {
    const latest = db().task(task.id);
    if (!latest || latest.status === 'cancelled' || latest.meta.articleRequestId !== requestId ||
        (scoped && (!latest.web || latest.meta.actorScope !== current.meta.actorScope || latest.meta.actorDevice !== current.meta.actorDevice ||
          latest.meta.articleLookup !== current.meta.articleLookup || branchAccessProblem(latest)))) return false;
    if (!source) return true;
    const saved = db().savedSource(source.id);
    // Another request may already have saved newer evidence while this one awaited I/O.
    return !!saved && saved.articleContentPath === source.articleContentPath &&
      JSON.stringify(saved.articleEvidence) === JSON.stringify(source.articleEvidence);
  };
  const stage = (articleStage: string, articleSourceId?: string) => {
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    const latest = db().task(task.id)!;
    db().patchTask(task.id, {
      meta: {
        ...latest.meta,
        articleStage,
        readingStage: articleStage,
        readingUpdatedAt: String(Date.now()),
        ...(articleSourceId ? { articleSourceId, readingSourceId: articleSourceId } : {}),
      },
    });
  };
  const requestedKind: ReadingSourceKind | null = readingKindOfTask(task) ?? (source ? readingKindOfSource(source) : null);
  const disabledReason = (language: "zh" | "en"): string => language === "zh"
    ? "内容读取已在设置中禁用，本次没有读取正文。"
    : "Content reading is disabled in Settings, so the page was not read.";
  if (!source?.articleEvidence?.length && requestedKind && !resolveContentReading(requestedKind).allowed) {
    throw new Error(disabledReason(request.language));
  }
  if (!source && scoped && !isWechatArticleUrl(request.url)) {
    // Register just the requested document. Catalogue resolution belongs to the second round.
    source = saveSource({url:request.url,articleUrl:request.url,taskId:task.id}, {device:task.meta.actorDevice ?? 'local'}).item;
  }
  if (!source) source = await saveArticleForReading(request, { device: task.meta.actorDevice ?? "local", scope: task.meta.actorScope === "full" || task.meta.actorScope === "notify" ? task.meta.actorScope : "standard" }, { cwd: task.cwd, effort: task.effort, lookup: deps.lookup });
  if (!active()) throw new Error("the article request was replaced before preparation finished");
  stage("fetch", source.id);
  const sourceKind: ReadingSourceKind | null = readingKindOfTask(task) ?? readingKindOfSource(source);
  if (!source.articleEvidence?.length && sourceKind && !resolveContentReading(sourceKind).allowed) {
    throw new Error(disabledReason(request.language));
  }
  const isWechat = isWechatArticleUrl(source.articleUrl ?? source.url);
  const injected = readingReadersFor(task.id);
  let preparationNotice: string | null = null;
  let imageNote = "";
  let imageFailures: ReadingImageFailure[] = [];
  let imageCoverage: ReadingImageCoverage | null = null;
  let imageStored: number | null = null;
  let fetched: FetchedArticle | undefined;
  // An explicit reread can discover a gallery missed by older readers. A failed
  // refresh must leave the already saved page evidence available.
  const refreshGallery = (task.meta.refreshXhsImages === "1" || !!deps.vision) && !source.articleMetadata?.images?.length && resolveContentReading("xiaohongshu").allowed;
  if (sourceKind === "xiaohongshu" && (!source.articleEvidence?.length || refreshGallery)) {
    stage("xhs");
    const knownImages = source.articleMetadata?.images ?? [];
    const view = await readSavedXhsShare(savedXhsShareOf(source), {
      reader: deps.reader ?? injected?.xhs,
      timeoutMs: deps.timeoutMs ?? injected?.timeoutMs,
      actor: { device: task.meta.actorDevice ?? "local" },
    });
    source = db().savedSource(source.id) ?? source;
    // A note read once already has its images. If the reader is unavailable now, the stored image
    // addresses remain eligible for model extraction even if the page is no longer available.
    const images = source.articleMetadata?.images?.length ? source.articleMetadata.images : view.images.length ? view.images : knownImages;
    const imageOnly = !view.read && !source.articleEvidence?.length && images.length > 0;
    if (!source.articleEvidence?.length && !imageOnly) {
      throw new Error(view.reason
        ? (request.language === "zh" ? `小红书正文没有读到：${view.reason}` : `The Xiaohongshu note could not be read: ${view.reason}`)
        : (request.language === "zh" ? "小红书正文没有读到，本次没有添加正文。" : "The Xiaohongshu note could not be read; no page text was added."));
    }
  }
  if (sourceKind === "xiaohongshu" && resolveContentReading("xiaohongshu").allowed) {
    const enriched = await readSocialImages(source, request, deps, active, stage, "xhs:image");
    source = enriched.source;
    imageNote = enriched.note;
    imageFailures = enriched.failures;
    imageCoverage = enriched.coverage;
    imageStored = enriched.stored;
    if (!active()) throw new Error("the article request was replaced before preparation finished");
  }
  if (!source.articleEvidence?.length && sourceKind === "x") {
    if (task.meta.actorScope !== "full") throw new Error(request.language === "zh"
      ? "读取 X 帖子需要完整权限的设备。"
      : "Reading an X post needs a full-scope device.");
    stage("x");
    const post = await (deps.xreader ?? injected?.x ?? xReadPost)(source.url);
    const expected = xPostIdOf(source.url);
    if (expected && post.id !== expected) {
      throw new Error(request.language === "zh"
        ? "X 返回的帖子与分享的链接不一致，未保存阅读证据。"
        : "X returned a different post than the shared link names; no reading evidence was saved.");
    }
    const saved = saveXPost(post, { taskId: task.id, actor: { device: task.meta.actorDevice ?? "local" } });
    const artifacts = storeArticleContent(saved.item.id, post.text, "", post.url);
    source = updateArticleSource(saved.item.id, {
      articleMetadata: {
        title: clip(post.text, 120) || `@${post.author.username} on X`,
        accountName: post.author.name,
        accountAlias: `@${post.author.username}`,
        author: `@${post.author.username}`,
        description: post.text.slice(0, 2000),
        publishedAt: post.createdAt || null,
        coverImage: post.images?.[0] ?? null,
        images: post.images,
        articleType: "post",
        copyright: null,
        source: "page",
        affiliations: [],
      },
      articleEvidence: makeArticleEvidence([{ section: "x:post", text: post.text }], post.url),
      articleContentPath: artifacts.textPath,
      tags: Array.from(new Set([...(db().savedSource(saved.item.id)?.tags ?? []), "x"])),
    });
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    stage("source", source.id);
  }
  if (sourceKind === "x" && task.meta.actorScope === "full" && resolveContentReading("x").allowed) {
    const enriched = await readSocialImages(source, request, deps, active, stage, "x:image");
    source = enriched.source;
    imageNote = enriched.note;
    imageFailures = enriched.failures;
    imageCoverage = enriched.coverage;
    imageStored = enriched.stored;
  }
  const latestForImages = db().task(task.id);
  if (imageCoverage || imageFailures.length || latestForImages?.meta.readingImageFailures || latestForImages?.meta.readingImageFacts) {
    if (latestForImages) {
      // The structured record is bound to the request, the source identity and this attempt; the
      // historical failure array stays for older readers that already parse it.
      const facts = imageCoverage
        ? readingImageFactsJson({
            requestId,
            sourceId: source.id,
            sourceVersion: mediaSourceVersion(source),
            attempt: readingAttempt,
            discovered: imageCoverage.total,
            downloaded: imageCoverage.acquired,
            stored: imageStored,
            recognized: imageCoverage.resolved + imageCoverage.duplicate,
            read: imageCoverage.resolved,
            duplicates: imageCoverage.duplicate,
            skipped: imageCoverage.skipped,
            acquisitionFailures: imageCoverage.acquisitionFailures,
            recognitionFailures: imageCoverage.recognitionFailures,
            failures: imageCoverage.failures,
          })
        : "";
      db().patchTask(task.id, { meta: { ...latestForImages.meta,
        readingImageFailures: JSON.stringify(imageFailures.slice(0, 20)),
        readingImageFacts: facts } });
    }
  }
  const hadEvidence = !!source.articleEvidence?.length;
  if (!source.articleEvidence?.length) {
    let record: ArticleRecord;
    let failure: string | null = null;
    const isPdf = /\.pdf(?:$|[?#])/i.test(source.url);
    const signedUrl = isPdf ? null : signedWechatUrl(task, source);
    const readSource = signedUrl ? { ...source, url: signedUrl, articleUrl: signedUrl } : source;
    let retries = 0;
    const onRetry = (reason: string, retry: number) => {
      retries = retry;
      db().ledger({ taskId: task.id, runId: null, device: task.meta.actorDevice ?? null, initiator: 'engine',
        action: 'reading.retry', detail: { reason, retry, attempt: readingAttempt } });
    };
    const canRead = () => active() && (!sourceKind || resolveContentReading(sourceKind).allowed);
    try {
      // A public reader gets only the canonical address. A private share
      // reference is reserved for the already authorized local browser.
      if (!isPdf) {
        const original = source;
        try {
          fetched = await readHtml(deps.page ? readSource : original, deps, { active: canRead, stage, onRetry });
        } catch (err) {
          if (!isWechat || err instanceof BlockedArticleRead || !canRead() || (deps.page && !deps.recoveryPage)) throw err;
          const { alternateArticle } = await import('./engine/alternate-article');
          const problem = networkFailure(err);
          const reason = problem ? `${problem}（已自动重试 ${retries} 次）` : (err as Error).message;
          const alternative = await alternateArticle(task, reason, canRead, htmlSignal =>
            readHtml(original, { ...deps, page: deps.recoveryPage }, { active: canRead, stage, onRetry, htmlSignal }), deps.recoveryDecision)
            .catch(() => { throw new BlockedArticleRead(`正文读取失败（${redactSensitiveText(reason)}），备用 HTML 读取也未取得可核实正文。`); });
          if (!alternative) throw Error(reason);
          fetched = alternative;
        }
        record = fetched.record;
      } else {
        stage("pdf");
        record = await articleNetwork.run(() => (deps.pdf ?? readPdf)(readSource.url, readSource.title, recordFromSource(readSource).paper), active);
      }
    } catch (err) {
      failure = redactSensitiveText((err as Error).message);
      if (err instanceof BlockedArticleRead || failure.includes('地址安全检查未通过')) throw Error(failure);
      if (!active()) throw new Error("the article request was replaced before preparation finished");
      if (scoped && (db().task(task.id)?.meta.browser !== '1' || task.meta.actorScope !== 'full')) {
        const reason = /address is private, loopback or link-local/iu.test(failure)
          ? (request.language === 'zh' ? '本机将域名解析到非公网地址，已停止访问' : 'This device resolved the domain to a non-public address, so access stopped')
          : failure.replace(/https?:\/\/\S+/giu, '[link]');
        throw Error(request.language === 'zh' ? `获取失败。没能读到这篇文章的正文。${reason}。未获浏览器授权，可粘贴正文或上传文件。` : `获取失败。I couldn't read the article body. ${reason}. Browser access was not granted. Paste the text or upload the document.`);
      }
      try {
        stage("browser");
        record = await articleBrowser.run(() => (deps.browser ?? readWithBrowser)(task, readSource), active);
      } catch (browserErr) {
        // Two reads failed for two different reasons and the person is the one who sent the link: say
        // both, in their language, and leave them a way forward instead of an internal sentence. The
        // messages are redacted before they reach a stored error or a reply.
        const browser = redactSensitiveText((browserErr as Error).message);
        throw new Error(request.language === "zh"
          ? `获取失败。没能读到这篇文章的正文。Agent-Reach：${failure}；Ego-Lite 浏览器兜底也失败：${browser}。`
          : `获取失败。The article body could not be read. Agent-Reach: ${failure}; Ego-Lite: ${browser}.`);
      }
    }
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    // The signed link was fetched; the article is filed under its canonical URL, so its own evidence has
    // to name that one or it will later be mistaken for evidence from a linked paper.
    if (signedUrl) {
      const filedUnder = source.url;
      record = { ...record, evidence: record.evidence.map((item) => ({ ...item, sourceUrl: filedUnder })) };
    }
    // Save the source before any optional paper retrieval. The shared path below handles
    // both freshly read and previously saved WeChat evidence exactly once.
    if (isWechat) {
      const plan = await planContentSemantic(record, task, request.language);
      if (!active()) throw new Error('The reading request changed during classification');
      if (!plan.searchPaper || (plan.primary === "review" && !record.paper?.title)) record.paper = null;
      // Keep the first validated classification on the task so the preview/deep pass does not
      // reclassify a source whose excerpt was not persisted.
      const latest = db().task(task.id);
      if (latest) {
        db().patchTask(task.id, { meta: { ...latest.meta, contentPrimary: plan.primary, contentTags: JSON.stringify(plan.tags), readingSearch: plan.searchPaper ? "1" : "0" } });
        task = { ...latest, meta: { ...latest.meta, contentPrimary: plan.primary, contentTags: JSON.stringify(plan.tags), readingSearch: plan.searchPaper ? "1" : "0" } };
      }
    } else if (!scoped && fetched && record.paper) {
      const linked = await articleNetwork.run(() => readLinkedPaper(record, deps, fetched), active);
      if (linked.record) {
        record = { ...linked.record, metadata: linked.record.metadata.title ? linked.record.metadata : record.metadata };
      }
      preparationNotice = linked.notice;
    }
    if (!scoped && !isWechat && needsArticleRecovery(record) && (task.meta.actorScope === "full" || task.meta.actorScope === "notify")) {
      record.recovery = await articleNetwork.run(() => recoverArticlePaper(record, deps.lookup), active);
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
    const artifacts = storeArticleContent(source.id, fetched?.text || record.content.excerpt, "", source.url);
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
  if (task.meta.articleSupplement) {
    const file = db().storedAttachment(task.meta.articleSupplement);
    if (!file || file.taskId !== task.id || file.device !== task.meta.actorDevice) throw new Error("无法读取当前会话的补充附件。");
    if (!source.articleEvidence.some(e => e.section.startsWith(`paper:attachment-${file.id}:`))) {
      source = updateArticleSource(source.id, { articleEvidence: supplementalEvidence(source, file) });
    }
  }
  stage("source");
  const phase = task.meta.readingPhase;
  const paused = (state: Task) => ({ task: state, context: { name: "reading-paused", text: "", source: "web" } });
  if (isWechat && phase === "institution") {
    const paper = source.articlePaper;
    const doi = paper?.doi?.trim() ?? "";
    if (!requestId || !paper?.title || !doi || !academicTarget(doi)) return paused(pauseReading(task, "failed"));
    try {
      await beginAcademic(task.id, requestId, doi, task.meta.actorDevice);
    } catch {
      if (!active()) throw new Error("阅读请求已失效。");
      return paused(pauseReading(task, "failed"));
    }
    if (!active()) {
      void cancelAcademic(task.id, requestId).catch(() => {});
      throw new Error("阅读请求已失效。");
    }
    const latest = db().task(task.id)!;
    db().patchTask(task.id, { meta: { ...latest.meta, readingDoi: doi, academicLoginRequest: requestId, academicLoginMode: "begin", articleStage: "login" } });
    return paused(pauseReading(db().task(task.id)!, "login"));
  }
  if (isWechat && phase === "preview" && !task.meta.articleSupplement) {
    const article = { ...recordFromSource(source), paper: source.articlePaper ?? null };
    // Short citation-only lines can be below the evidence paragraph threshold. Use the
    // public page itself for identification without adding unnumbered model evidence.
    const pageText = fetched?.text;
    const citationRecord = pageText ? { ...article, evidence: [{ id: "page", sourceUrl: source.articleUrl || source.url, section: "body", text: pageText }] } : article;
    const semanticPlan = await planContentSemantic(article, task, request.language);
    const quick = quickReading(article, citationRecord, semanticPlan, request.language);
    if (!active()) throw Error('The article changed while preparing the preview');
    const latest = db().task(task.id)!;
    const next = db().patchTask(task.id, {
      title: source.articleMetadata?.title || source.title || task.title,
      meta: { ...latest.meta, readingTitle: quick.title || "", contentPrimary: quick.primary, readingSearch: quick.search ? "1" : "0", contentCoverage: "source" },
    })!;
    const zh = request.language === 'zh';
    const figures = article.evidence.filter(e => isReadingImageEvidence(e) && !/^paper:/iu.test(e.section) && isWechatArticleUrl(e.sourceUrl)).slice(0, 3)
      .map(e => `${zh ? '配图摘录' : 'Image excerpt'} (${e.section}) ${e.text.slice(0, 180)}`);
    const summary = [quick.summary, ...figures, readingImageLabel(source, request.language),
      previewConnections(next, source), `${zh ? '原文' : 'Source'} ${canonicalWechatArticleUrl(source.url) || source.url}`].filter(Boolean).join('\n\n');
    const waiting = pauseReading(next, 'choice', summary, deps.traceId);
    if (waiting.meta.readingAbstractStatus === 'pending') startReadingLookup(waiting, citationRecord, deps.lookup);
    return paused(waiting);
  }
  // A paired user's confirmed institutional login authorizes the one pinned DOI.
  // acquireStudy returns from its confirmation branch before any catalogue search.
  const confirmedPaper = phase === 'deep' && task.meta.academicLoginMode === 'confirm' && !!task.meta.academicLoginRequest;
  if (isWechat && (confirmedPaper || (!lookupDenied && ['deep', 'retry', 'abstract'].includes(phase ?? '') && task.meta.readingSearch !== '0'))) {
    stage("lookup");
    const acquired = await acquireStudy(task, source, recordFromSource(source), deps, active, record => readLinkedPaper(record, deps));
    source = acquired.source;
    if (!active()) throw new Error("阅读请求已失效。");
    if (!acquired.ready) return paused(pauseReading(task, "failed"));
  }
  const original = recordFromSource(source);
  const plan = await planContentSemantic(original, task, request.language);
  if (sourceKind === "xiaohongshu" && phase === "preview" && !task.meta.articleSupplement) {
    const coverage = contentCoverage(source, request.language);
    const excerpt = contentPreview(original, plan.primary, request.language, source.url)
      ?? "原文摘录（未经核实）\n" + original.evidence[0]!.text.slice(0, 220);
    const picture = original.evidence.find(item => isReadingImageEvidence(item) && !excerpt.includes(item.text.slice(0, 24)));
    const summary = ["小红书速览 · " + contentPrimaryLabel(plan.primary, "zh"), excerpt,
      picture ? "配图摘录（未经核验）\n" + picture.text.slice(0, 180) : "", imageNote]
      .filter(Boolean).join("\n").replace(/xsec_token\s*=\s*[^\s&]+/gi, "[redacted]");
    const next = db().patchTask(task.id, {
      title: source.articleMetadata?.title || source.title || task.title,
      meta: { ...db().task(task.id)!.meta, contentPrimary: plan.primary, contentTags: JSON.stringify(plan.tags),
        readingSearch: plan.searchPaper ? "1" : "0", contentCoverage: coverage.level,
        readingCoverage: coverage.label, readingCoverageLevel: coverage.level, readingImageNote: imageNote },
    })!;
    return paused(pauseReading(next, 'choice', summary, deps.traceId));
  }
  const followUp = contentFollowUp(plan.primary, original.content.excerpt ?? "");
  const focus = phase === "question" ? "Answer the latest user question directly using the message and image evidence." : ["deep", "analysis"].includes(phase ?? "") && plan.primary !== "paper" && plan.primary !== "review"
    ? contentFocusPrompt(followUp, plan.primary, request.language)
    : "";
  // A review can reference many papers. Do not promote its first bibliography entry.
  const deferAuthorizedLookup = task.meta.articleLookup === "1" && articleLookupAllowed(task) && !phase;
  const searchPaper = !lookupDenied && !deferAuthorizedLookup && sourceKind !== "xiaohongshu" && sourceKind !== "x" && !phase && !task.meta.articleSupplement && (!isWechat || (plan.searchPaper && (plan.primary !== "review" || !!original.paper?.title)));
  const sourceId = source.id;
  if (isWechat && !phase && requestId && !task.meta.articleSupplement && request.delivery !== "save") {
    const preview = contentPreview(original, plan.primary, request.language);
    if (preview) deferBus(() => db().tx(() => {
      const latest = db().task(task.id);
      if (!latest || !active() || latest.meta.previewRequestId === requestId) return;
      const row = hostSay(preview, task.id, "say", sourceId);
      db().patchTask(task.id, { meta: { ...latest.meta, previewRequestId: requestId, previewRowId: String(row.id), articleSourceId: sourceId, contentPrimary: plan.primary, contentTags: JSON.stringify(plan.tags) } });
      indexReading(task.id);
    }));
  }
  if (searchPaper) stage("lookup");
  const clues = isWechat && searchPaper ? paperClues(original) : null;
  const publicTitle = clues?.titles.length && /^(?:wecom-kf|wechat):/.test(task.meta.actorDevice ?? "");
  const catalogAllowed = task.meta.actorScope === "full" || publicTitle;
  if (searchPaper && needsArticleRecovery(original) && !source.articleRecovery?.queries.length && catalogAllowed) {
    const recovery = await articleNetwork.run(() => recoverArticlePaper(original, deps.lookup, isWechat, task.meta.actorScope !== "full"), active);
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    source = updateArticleSource(source.id, { articleRecovery: recovery });
  }
  const currentSource = source;
  let record = recordFromSource(currentSource);
  if (isWechat && searchPaper && source.articleRecovery?.selected && !record.paper?.doi) {
    const selected = source.articleRecovery.selected;
    record.paper = { ...record.paper, doi: selected.doi, title: selected.title, authors: selected.authors, year: selected.year, venue: selected.venue, url: selected.url, firstAuthor: selected.authors[0] ?? null, type: selected.kind, pmid: null, arxiv: null, volume: null, issue: null, pages: null, correspondingAuthors: [], affiliations: [], firstAffiliation: null };
    source = updateArticleSource(source.id, { articlePaper: record.paper });
  }
  const existingPaperEvidence = currentSource.articleEvidence?.filter((item) => item.section.startsWith("paper:") || (item.sourceUrl !== currentSource.articleUrl && item.sourceUrl !== currentSource.url)) ?? [];
  const articleEvidence = currentSource.articleEvidence?.filter((item) => !item.section.startsWith("paper:")) ?? [];
  const ambiguous = source.articleRecovery?.status === "candidates" || (clues?.titles.length ?? 0) > 1;
  if (isWechat && searchPaper && !ambiguous && needsArticleRecovery(record) && !record.paper?.doi && !record.paper?.arxiv && !record.paper?.url) {
    const lead = articleEvidence.map(item => item.text).join("\n").split(/参考文献|参考资料|\bReferences?\b/i)[0]!;
    const indicated = /论文来源|原文链接|论文链接|论文地址|论文原文|发表(?:了)?题为|原文地址|original (?:paper|article)|source paper/i.test(lead);
    const paperUrl = (clues?.dois.length ?? 0) > 1 || (!indicated && !clues?.titles.length) ? null : paperUrlFromArticleText(lead);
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
  if (!scoped && hadEvidence && !isWechat && sourceKind !== "x" && sourceKind !== "xiaohongshu" && record.paper && needsPaperPdf(record) && !record.evidence.some((item) => item.id.startsWith("paper-p"))) {
    const linked = await articleNetwork.run(() => readLinkedPaper(record, deps, fetched), active);
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    if (linked.record) {
      record = { ...linked.record, metadata: linked.record.metadata.title ? linked.record.metadata : record.metadata };
      source = updateArticleSource(source.id, { articleMetadata: record.metadata, articlePaper: record.paper, articleEvidence: record.evidence });
    }
    preparationNotice ??= linked.notice;
  }
  // The publisher and the bibliographic registry can be slow independently. Both read
  // the same immutable source snapshot; only this request can merge the two outcomes.
  const [linked, citation] = await Promise.all([
    isWechat && searchPaper && !ambiguous && record.paper && !existingPaperEvidence.length
      ? articleNetwork.run(() => readLinkedPaper(record, deps), active) : null,
    isWechat && searchPaper && !ambiguous ? articleNetwork.run(() => wechatCitation(record, deps.lookup), active) : null,
  ]);
  if (!active()) throw new Error("the article request was replaced before preparation finished");
  if (linked && record.paper) {
    const key = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const expectedTitle = clues?.titles[0];
    const foundTitle = linked.record?.paper?.title;
    const conflict = expectedTitle && foundTitle && key(expectedTitle) !== key(foundTitle);
    if (conflict) preparationNotice = request.language === "zh" ? "原文题名与公众号所述论文不一致，未合并证据。" : "Paper title mismatch. Excerpts were not merged.";
    if (linked.record && !conflict) {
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
  if (isWechat && searchPaper) {
    if (!active()) throw new Error("the article request was replaced before preparation finished");
    if (citation && (!record.paper?.doi || !citation.doi || record.paper.doi.toLowerCase() === citation.doi.toLowerCase())) {
      // Preserve publisher fields that were absent when the registry query began.
      const merged = { ...citation };
      for (const [field, value] of Object.entries(record.paper ?? {})) {
        if (value && (!Array.isArray(value) || value.length)) Object.assign(merged, { [field]: value });
      }
      const latest = db().savedSource(source.id) ?? source;
      source = updateArticleSource(source.id, {
        articlePaper: merged,
        ...(!latest.authors?.length && merged.authors.length ? { authors: merged.authors } : {}),
        ...(!latest.year && merged.year ? { year: merged.year } : {}),
        ...(!latest.venue && merged.venue ? { venue: merged.venue } : {}),
        ...(!latest.doi && citation.doi && merged.authors.length ? { doi: citation.doi } : {}),
      });
    }
  }
  if (preparationNotice) {
    db().event(task.id, null, { kind: "notice", text: request.language === "zh" ? `论文原文暂未完整读取；未提供的信息会在速览中明确标注。${preparationNotice}` : `The paper was not fully read; unsupported fields will remain explicit gaps. ${preparationNotice}` });
  }
  const imageSummary = readingImageSummary(source);
  if (imageSummary.total && imageSummary.unresolved) {
    db().event(task.id, null, { kind: "notice", text: imageNote });
  }
  if (!active()) throw new Error("the article request was replaced before preparation finished");
  const coverage = contentCoverage(source, request.language);
  const context = articleReadingContext(source, request.language, request.delivery, plan, focus, imageNote);
  const patched = db().patchTask(task.id, {
    title: source.articlePaper?.title ?? source.articleMetadata?.title ?? source.title ?? task.title,
    meta: {
      ...db().task(task.id)!.meta,
      contentPrimary: plan.primary,
      contentTags: JSON.stringify(plan.tags),
      contentFollowUp: followUp,
      contentCoverage: coverage.level,
      readingCoverageLevel: coverage.level,
      readingCoverage: coverage.label,
      readingImageNote: imageNote,
      articleReading: "1",
      articleSourceId: source.id,
      articleUnderstanding: source.id,
      articlePrepared: "1",
      articleAwaitingModel: requestId ?? "",
      articleStage: "prepared",
      readingStage: "prepared",
      readingFinishedAt: String(Date.now()),
      readingUpdatedAt: String(Date.now()),
      readingError: "",
      readingSourceId: source.id,
      ...(phase ? { readingPhase: phase === "question" ? "question" : "analysis" } : {}),
    },
    contract: articleUnderstandingContract(request.language, sourceKind === "xiaohongshu" || sourceKind === "x"),
  });
  db().event(task.id, null, { kind: "notice", text: request.language === "zh" ? `正文与出处已保存，正在整理速览。阅读范围：${coverage.label}` : `Source saved. Preparing the brief. ${coverage.label}` });
  clearReadingReaders(task.id);
  return { task: patched ?? task, context };
}
