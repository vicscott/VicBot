import type { Actor } from "./engine/tasks";
import type { LookupDeps } from "./lookup";
import { paperInbox, parseForwarded, type ForwardedPost, type PaperIntakeOptions, type PaperIntakeResult } from "./papers";
import { clip, normalizeUrl, oneLine, scanUrls } from "./urls";
import { isWechatArticleUrl, readWechatArticle, wechatArticleUrls, type WechatArticle } from "./wechat-article";
import { wechatReadArticles } from "./wechat-config";

/**
 * Paper intake with one extra step for WeChat. A forwarded article is fetched best-effort; if it
 * exposes a DOI, arXiv id or publisher link, that paper is saved and briefed with the article page
 * text as labeled context. If it does not, the article itself is saved as a post without a paper
 * briefing. Non-WeChat posts take the ordinary path with no extra network call.
 */

export interface WechatIntakeResult extends PaperIntakeResult {
  article: WechatArticle | null;
  /** False means the article was saved but no paper link was found, so no briefing was started. */
  paperFound: boolean;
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

/** Paper URL first so paperInbox parses it as the saved source; article context stays labeled. */
function intakeText(
  title: string | null,
  articleLine: string,
  raw: string,
  article: WechatArticle | null,
  opts: { paperUrl?: string | null; detail?: string; alsoKnown?: string[] } = {},
): string {
  const known = [articleLine, article?.url, opts.paperUrl, ...(opts.alsoKnown ?? [])].filter(
    (url): url is string => !!url,
  );
  const person = personTextOnly(raw, known);
  return [
    `Title: ${title ?? "WeChat article"}`,
    ...(opts.paperUrl ? [opts.paperUrl] : []),
    `WeChat article: ${articleLine}`,
    ...(opts.detail ? [opts.detail] : []),
    ...(person ? ["", person] : []),
    ...(article?.excerpt ? ["", "Article excerpt (page text, unverified):", article.excerpt] : []),
  ].join("\n");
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
    return { ...result, article: null, paperFound: true };
  }

  // Article pages are crawler-disallowed and fetching them is an explicit opt-in. A forwarded card
  // can still carry a paper link in its text; the page is read only with `readArticle: true` or the
  // `/read` command.
  const wantsRead = deps.readArticle ?? wechatReadArticles();
  const article = wantsRead ? await (deps.article ? deps.article(articleUrl) : readWechatArticle(articleUrl)) : null;
  const title = titleFromRaw(raw) ?? titleFromPage(article);

  if (article?.paperUrl) {
    const text = intakeText(title, article.url, raw, article, { paperUrl: article.paperUrl, alsoKnown: [articleUrl] });
    const result = await paperInbox(text, { ...opts, article, wechatArticleUrl: articleUrl, originDetail: "Forwarded WeChat article" }, actor, { lookup: deps.lookup });
    return { ...result, article, paperFound: true };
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
    const text = intakeText(title, articleUrl, raw, article, {
      paperUrl,
      detail: `(${fallback.kind === "url" ? "paper link" : fallback.kind} from the forwarded post)`,
    });
    const result = await paperInbox(
      text,
      { ...opts, ...(article ? { article } : {}), wechatArticleUrl: articleUrl, originDetail: "Forwarded WeChat article" },
      actor,
      { lookup: deps.lookup },
    );
    return { ...result, article, paperFound: true };
  }

  const text = intakeText(title, articleUrl, raw, article);
  const result = await paperInbox(
    text,
    { ...opts, brief: false, ...(article ? { article } : {}), wechatArticleUrl: articleUrl, originDetail: "Forwarded WeChat article" },
    actor,
    { lookup: deps.lookup },
  );
  return { ...result, article, paperFound: false };
}
