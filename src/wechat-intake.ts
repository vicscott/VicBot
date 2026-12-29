import { emptyArticleRecord, storeArticleContent } from "./article-store";
import { articleRecoveryQueries, recoverArticlePaper, needsArticleRecovery } from "./article-recovery";
import { startArticleUnderstanding } from "./article-understanding";
import type { Actor } from "./engine/tasks";
import { updateArticleSource } from "./library";
import type { LookupDeps } from "./lookup";
import type { ArticleResolutionStatus, SavedSource, Task } from "./types";
import { paperInbox, parseForwarded, type ForwardedPost, type PaperIntakeOptions, type PaperIntakeResult } from "./papers";
import { clip, normalizeUrl, oneLine, scanUrls } from "./urls";
import { isWechatArticleUrl, readWechatArticle, wechatArticleUrls, type WechatArticle } from "./wechat-article";
import { wechatReadArticles } from "./wechat-config";
import { resolveContentReading } from "./content-policy";

/**
 * Paper intake with one extra step for WeChat. A forwarded article is fetched best-effort; if it
 * exposes a DOI, arXiv id or publisher link, that paper is saved and briefed with the article page
 * text as labeled context. If it does not, structured article extraction, explicit candidate
 * recovery and content understanding still run. Non-WeChat posts take the ordinary path.
 */

export interface WechatIntakeResult extends PaperIntakeResult {
  article: WechatArticle | null;
  /** False means no paper link was found in the page; the article itself was still saved and read. */
  paperFound: boolean;
  /** Content-understanding task, separate from the paper briefing. */
  understandingTask: Task | null;
  recoveryStatus: ArticleResolutionStatus | null;
}

export interface WechatIntakeDeps {
  lookup?: LookupDeps;
  article?: (url: string) => Promise<WechatArticle>;
  /** Fetch the article page. Defaults to `VICBOT_WECHAT_READ_ARTICLES`; off unless explicitly enabled. */
  readArticle?: boolean;
}

const GENERIC_TITLES = new Set([
  "wechat",
  "wechat article",
  "wechat article link",
  "weixin",
  "weixin article",
  "微信",
  "微信文章",
  "微信公众号",
  "微信公众号文章",
  "微信公众平台",
  "微信公众平台文章",
  "文章",
  "一篇文章",
  "分享",
  "转发",
  "分享一篇文章",
  "转发一篇文章",
  "article",
  "untitled",
  "title",
  "paper",
  "read more",
  "read the paper",
  "click to read",
  "阅读原文",
  "点击阅读",
  "点击收藏",
  "mp weixin qq com",
  "参数错误",
  "提示",
  "访问过于频繁",
  "环境异常",
]);
const TITLE_LINE = /^\s*(?:title|paper|paper title)\s*[:\-—]\s*(.{3,200})$/im;
const LABELLED_LINE = /^\s*(?:title|paper|paper title)\s*[:\-—]\s*(.*)$/i;
const TITLE_URL = /https?:\/\/[^\s<>"'\])}。，；：！？、（）【】「」《》]+/giu;
const TITLE_TAG = /#[\p{L}\p{N}_-]{1,64}/gu;
const CHAT_WRAPPER_PREFIX = /^(?:(?:请|麻烦|帮我|帮忙)?(?:把|将)?(?:这个|这篇|该|此)?(?:微信公众号?|微信)?(?:文章|链接|推送|内容|资料)?(?:保存|收藏|存入|存|添加|加入|加到|收录|放到|放进|放入)(?:一下|起来)?(?:到|进|在|至)?(?:我的)?(?:收藏夹|收藏|知识库|资料库|文献库|library)(?:里|中|下)?(?:吧|谢谢|[,，:：;；\s]|顺便|并|然后)*|(?:please\s+)?(?:save|add|bookmark|archive)\s+(?:this\s+)?(?:wechat\s+)?(?:article|link|post)?\s*(?:to|into|in)\s+(?:my\s+)?(?:library|knowledge\s*base)[\s,:;-]*)/iu;

/** A title from the card or commentary, not a URL, tag list or generic WeChat furniture. */
function cleanTitleText(raw: string): string | null {
  const value = oneLine(
    raw
      .replace(/\[([^\]\n]{1,300})\]\(\s*https?:\/\/[^\s)]+\s*\)/g, "$1")
      .replace(TITLE_URL, " ")
      .replace(TITLE_TAG, " ")
      .replace(CHAT_WRAPPER_PREFIX, "")
      .replace(/^[\s:：\-–—•·|]+|[\s:：\-–—•·|]+$/gu, ""),
  );
  if (value.length < 3) return null;
  if (/^(?:www\.)?[\w-]+(?:\.[\w-]+)+(?:\/\S*)?$/i.test(value)) return null;
  const key = value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return key && !GENERIC_TITLES.has(key) ? clip(value, 200) : null;
}

/** An explicit `Title:` wins, then the card description or first meaningful line, then the page. */
function titleFromRaw(raw: string): string | null {
  const explicit = TITLE_LINE.exec(raw);
  if (explicit) {
    const value = cleanTitleText(explicit[1]!);
    if (value) return value;
  }
  for (const line of raw.replace(/\r/g, "").split("\n")) {
    const labelled = LABELLED_LINE.exec(line);
    const value = cleanTitleText(labelled ? labelled[1]! : line);
    if (value) return value;
  }
  return null;
}

function titleFromPage(article: WechatArticle | null): string | null {
  return article?.title ? cleanTitleText(article.title) : null;
}

/**
 * Keep every card/commentary line, including Chinese title, description and #tags. Already-known
 * URLs are removed because the labeled header carries them; the person's words and other links
 * remain. Empty/punctuation-only lines left behind are dropped.
 */
function personTextOnly(raw: string, knownUrls: string[]): string {
  const known = new Set(knownUrls.map((url) => normalizeUrl(url)).filter((url): url is string => !!url));
  const text = raw.replace(/\r/g, "");
  if (!known.size) return text.trim();
  let stripped = text;
  const duplicates = scanUrls(text)
    .filter((candidate) => {
      const normalized = normalizeUrl(candidate.url);
      return !!normalized && known.has(normalized);
    })
    .sort((a, b) => b.url.length - a.url.length);
  for (const candidate of duplicates) stripped = stripped.replace(candidate.url, " ");
  const kept: string[] = [];
  for (const line of stripped.split("\n")) {
    const clean = line.replace(/[ \t]+/g, " ").trim();
    if (!clean) {
      if (kept.length && kept[kept.length - 1] !== "") kept.push("");
      continue;
    }
    if (/^[\s.,;:!?<>。，；：！？、（）【】「」《》]+$/u.test(clean)) continue;
    kept.push(clean);
  }
  while (kept.at(-1) === "") kept.pop();
  return kept.join("\n").trim();
}

/**
 * Paper URL first so paperInbox parses it as the saved source; article context stays labeled.
 *
 * The labeled text is what the parser reads, not what the person wrote. `note` carries that
 * distinction: a forwarded card with no commentary reduces to a title and a link, both of which the
 * saved row already shows, so it saves no note instead of echoing its own bookkeeping.
 */
function intakeText(
  title: string | null,
  articleLine: string,
  raw: string,
  article: WechatArticle | null,
  opts: { paperUrl?: string | null; detail?: string; alsoKnown?: string[] } = {},
): { text: string; note: string | undefined } {
  const known = [articleLine, article?.url, opts.paperUrl, ...(opts.alsoKnown ?? [])].filter(
    (url): url is string => !!url,
  );
  const person = personTextOnly(raw, known);
  const text = [
    `Title: ${title ?? "WeChat article"}`,
    ...(opts.paperUrl ? [opts.paperUrl] : []),
    `WeChat article: ${articleLine}`,
    ...(opts.detail ? [opts.detail] : []),
    ...(person ? ["", person] : []),
    ...(article?.excerpt ? ["", "Article excerpt (page text, unverified):", article.excerpt] : []),
  ].join("\n");
  return { text, note: person ? undefined : "" };
}

export async function wechatInbox(
  raw: string,
  opts: PaperIntakeOptions,
  actor: Actor,
  deps: WechatIntakeDeps = {},
): Promise<WechatIntakeResult> {
  const articleUrl = wechatArticleUrls(raw)[0];
  if (!articleUrl) {
    const result = await paperInbox(raw, opts, actor, { lookup: deps.lookup });
    return { ...result, article: null, paperFound: true, understandingTask: null, recoveryStatus: null };
  }

  const wantsRead = (deps.readArticle ?? wechatReadArticles()) && resolveContentReading("wechat-article").allowed;
  let article = wantsRead ? await (deps.article ? deps.article(articleUrl) : readWechatArticle(articleUrl)) : null;
  let record = article?.record ?? emptyArticleRecord();
  if (!article?.record) {
    record.metadata = {
      ...record.metadata,
      title: titleFromRaw(raw) ?? titleFromPage(article),
      description: clip(oneLine(raw.replace(TITLE_URL, " ").replace(/^Title\s*[:：].*$/im, "")), 1000) || article?.excerpt || null,
      source: article?.fetched ? "page" : "forwarded_card",
    };
  } else if (titleFromRaw(raw) && titleFromRaw(raw) !== record.metadata.title) {
    record.metadata.description ||= titleFromRaw(raw);
  }
  if (wantsRead && needsArticleRecovery(record)) {
    if (actor.scope === "full" && opts.allowRecovery !== false) {
      record.recovery = await recoverArticlePaper(record, deps.lookup ?? {});
    } else {
      record.recovery = {
        status: "not_found",
        queries: articleRecoveryQueries(record),
        candidates: [],
        selected: null,
        reason: "Article search was skipped because recovery needs full scope. The article was still saved; explicit DOI/arXiv intake can use standard scope.",
      };
    }
  }
  if (record.recovery.selected && !article?.paperUrl) {
    const selected = record.recovery.selected;
    record.paper = {
      doi: selected.doi,
      pmid: null,
      arxiv: null,
      title: selected.title,
      authors: selected.authors,
      year: selected.year,
      venue: selected.venue,
      type: selected.kind,
      url: selected.url,
      volume: null,
      issue: null,
      pages: null,
      firstAuthor: null,
      correspondingAuthors: [],
      affiliations: [],
      firstAffiliation: null,
    };
  }

  // Article pages are crawler-disallowed and fetching them is an explicit opt-in. A forwarded card
  // can still carry a paper link in its text; the page is read only with `readArticle: true` or the
  // `/read` command.
  const title = titleFromRaw(raw) ?? titleFromPage(article);

  async function finishArticle(result: PaperIntakeResult): Promise<{ item: SavedSource; understandingTask: Task | null }> {
    let item = result.item;
    // Re-sharing a link must not replace a previously read page with empty evidence.
    if (result.alreadySaved && !article && item.articleMetadata) return { item, understandingTask: null };
    const artifacts = article?.record && article.text !== undefined
      ? storeArticleContent(item.id, article.text ?? record.content.excerpt, article.html ?? "", article.url)
      : null;
    item = updateArticleSource(item.id, {
      articleMetadata: record.metadata,
      articlePaper: record.paper,
      articleEvidence: record.evidence,
      articleRecovery: record.recovery,
      ...(record.evidence.length ? { articleUnderstanding: record.understanding } : {}),
      ...(artifacts ? { articleContentPath: artifacts.textPath } : {}),
    });
    let understandingTask: Task | null = null;
    if (opts.brief !== false && item.articleEvidence?.length) {
      understandingTask = startArticleUnderstanding(item, actor, { cwd: opts.cwd, effort: opts.effort }).task;
      item = updateArticleSource(item.id, { understandingTaskId: understandingTask.id });
    }
    return { item, understandingTask };
  }

  if (article?.paperUrl) {
    const intake = intakeText(title, article.url, raw, article, { paperUrl: article.paperUrl, alsoKnown: [articleUrl] });
    const result = await paperInbox(intake.text, { ...opts, note: intake.note, article, wechatArticleUrl: articleUrl, originDetail: "Forwarded WeChat article" }, actor, { lookup: deps.lookup });
    const finished = await finishArticle(result);
    return {
      ...result,
      ...finished,
      article: { ...article, record },
      paperFound: true,
      recoveryStatus: record.recovery.status,
    };
  }

  // The article page may be unavailable, but the forwarded card or text may still carry a paper
  // identifier. A WeChat article URL alone is not a paper; anything else parsed here is.
  let fallback: ForwardedPost | null = null;
  try {
    // Remove the article link first: a second, real paper link in the same forwarded card must not
    // be hidden by the article URL simply appearing earlier in the text.
    const parsed = parseForwarded(raw.split(articleUrl).join(" "));
    if (parsed.kind !== "url" || !isWechatArticleUrl(parsed.url ?? "")) fallback = parsed;
  } catch {
    fallback = null;
  }
  if (fallback) {
    // Rebuild the text with the paper link first. Passing `raw` through would let the article URL
    // win when parseForwarded picks a direct publisher URL from the original order.
    const paperUrl = fallback.url!;
    const intake = intakeText(title, articleUrl, raw, article, {
      paperUrl,
      detail: `(${fallback.kind === "url" ? "paper link" : fallback.kind} from the forwarded post)`,
    });
    const result = await paperInbox(
      intake.text,
      { ...opts, note: intake.note, ...(article ? { article } : {}), wechatArticleUrl: articleUrl, originDetail: "Forwarded WeChat article" },
      actor,
      { lookup: deps.lookup },
    );
    const finished = await finishArticle(result);
    return {
      ...result,
      ...finished,
      article: article ? { ...article, record } : null,
      paperFound: true,
      recoveryStatus: record.recovery.status,
    };
  }

  if (record.recovery.selected) {
    const selected = record.recovery.selected;
    const intake = intakeText(title, articleUrl, raw, article, { paperUrl: selected.url, detail: "(paper found by title/topic recovery; verify this candidate)" });
    const result = await paperInbox(
      intake.text,
      { ...opts, note: intake.note, article: article ? { ...article, record } : undefined, wechatArticleUrl: articleUrl, originDetail: "Forwarded WeChat article" },
      actor,
      { lookup: deps.lookup },
    );
    const finished = await finishArticle(result);
    return { ...result, ...finished, article: article ? { ...article, record } : null, paperFound: true, recoveryStatus: record.recovery.status };
  }

  const intake = intakeText(title, articleUrl, raw, article);
  const result = await paperInbox(
    intake.text,
    { ...opts, note: intake.note, brief: false, ...(article ? { article: { ...article, record } } : {}), wechatArticleUrl: articleUrl, originDetail: "Forwarded WeChat article" },
    actor,
    { lookup: deps.lookup },
  );
  const finished = await finishArticle(result);
  if (!article) article = { url: articleUrl, title: record.metadata.title, excerpt: record.metadata.description ?? "", paperUrl: null, fetched: false, note: "Article page not read; only forwarded-card metadata is available.", record };
  return {
    ...result,
    ...finished,
    article: { ...article, record },
    paperFound: false,
    recoveryStatus: record.recovery.status,
  };
}
