import { normalizeUrl } from "./urls";

const WECHAT_HOST = "mp.weixin.qq.com";

/** Parameters that identify an article, in a stable order. Everything else is share/device noise. */
const ARTICLE_KEYS = ["__biz", "mid", "idx", "sn"] as const;
const LEGACY_KEYS = ["__biz", "appmsgid", "itemidx", "sign"] as const;

/**
 * The same WeChat article arrives with different `chksm`, `scene`, `exportkey` and device parameters
 * depending on where it was opened. Those are not identity. `/s/<token>` links already carry their
 * identity in the path; the older query form carries it in `__biz` + `mid` + `idx` + `sn`.
 */
export function canonicalWechatArticleUrl(raw: string): string | null {
  const normalized = normalizeUrl(raw);
  if (!normalized) return null;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return null;
  }
  if (url.hostname.toLowerCase().replace(/^www\./, "") !== WECHAT_HOST) return null;

  const path = url.pathname.replace(/\/+$/, "") || "/";
  const query = url.searchParams;
  const picked = (keys: readonly string[]): URLSearchParams | null => {
    const out = new URLSearchParams();
    for (const key of keys) {
      const value = query.get(key);
      if (!value) return null;
      out.set(key, value);
    }
    return out;
  };

  if (path.startsWith("/s/") && path.length > 3) {
    return `https://${WECHAT_HOST}${path}`;
  }
  if (path === "/s") {
    const article = picked(ARTICLE_KEYS);
    if (article) return `https://${WECHAT_HOST}/s?${article.toString()}`;
    return `https://${WECHAT_HOST}/s${query.toString() ? `?${stableQuery(query)}` : ""}`;
  }
  if (path === "/mp/appmsg/show") {
    const legacy = picked(LEGACY_KEYS);
    if (legacy) return `https://${WECHAT_HOST}/mp/appmsg/show?${legacy.toString()}`;
  }
  return `https://${WECHAT_HOST}${path}${query.toString() ? `?${stableQuery(query)}` : ""}`;
}

/** Preserve unknown parameters for non-standard forms, but sort them for a stable dedupe key. */
function stableQuery(query: URLSearchParams): string {
  return [...query.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
}

export function isWechatArticleUrl(raw: string): boolean {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, "") === WECHAT_HOST;
  } catch {
    return false;
  }
}

/** Labels produced by old intake code or a failed page read are not real article titles. */
export function isGenericArticleTitle(raw: string | null | undefined): boolean {
  if (!raw) return true;
  const value = raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\-_—–:：/\\|·]+/g, "")
    .trim();
  return (
    value === "" ||
    /^(?:wechat|weixin|微信公众号?|微信|公众号)(?:article|文章)?$/u.test(value) ||
    /^untitledpaper(?:—|[-])?.+$/u.test(value) ||
    /^微信(?:公众号)?文章$/u.test(value) ||
    /^wechatarticle$/u.test(value)
  );
}
