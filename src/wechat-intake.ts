import type { Actor } from "./engine/tasks";
import type { LookupDeps } from "./lookup";
import { paperInbox, parseForwarded, type ForwardedPost, type PaperIntakeOptions, type PaperIntakeResult } from "./papers";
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

function titleFromRaw(raw: string): string | null {
  const m = /^\s*(?:title|paper|paper title)\s*[:\-—]\s*(.{3,200})$/im.exec(raw);
  if (!m) return null;
  const value = m[1]!.split(/\s+https?:\/\/|\s+#/u)[0]!.trim();
  return value.length >= 3 ? value : null;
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
  const title = article?.title ?? titleFromRaw(raw);

  if (article?.paperUrl) {
    const text = [
      `Title: ${title ?? "WeChat article"}`,
      article.paperUrl,
      `WeChat article: ${article.url}`,
      ...(article.excerpt ? ["", article.excerpt] : []),
      ...(raw.includes(article.url) ? [] : ["", raw]),
    ].join("\n");
    const result = await paperInbox(text, { ...opts, article, originDetail: "Forwarded WeChat article" }, actor, { lookup: deps.lookup });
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
    const text = [
      `Title: ${title ?? "WeChat article"}`,
      paperUrl,
      `WeChat article: ${articleUrl}`,
      `(${fallback.kind === "url" ? "paper link" : fallback.kind} from the forwarded post)`,
      ...(article?.excerpt ? ["", article.excerpt] : []),
      ...(raw.includes(paperUrl) ? [] : ["", raw]),
    ].join("\n");
    const result = await paperInbox(
      text,
      { ...opts, ...(article ? { article } : {}), originDetail: "Forwarded WeChat article" },
      actor,
      { lookup: deps.lookup },
    );
    return { ...result, article, paperFound: true };
  }

  const text = [`Title: ${title ?? "WeChat article"}`, articleUrl, ...(raw.includes(articleUrl) ? [] : ["", raw])].join("\n");
  const result = await paperInbox(
    text,
    { ...opts, brief: false, ...(article ? { article } : {}), originDetail: "Forwarded WeChat article" },
    actor,
    { lookup: deps.lookup },
  );
  return { ...result, article, paperFound: false };
}
