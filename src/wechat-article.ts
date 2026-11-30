import { clip, normalizeUrl, oneLine, scanUrls } from "./urls";

/**
 * Best-effort reading of a public WeChat article. This is deliberately narrow: only
 * `mp.weixin.qq.com` article URLs are fetched, redirects that leave that host are refused, and the
 * page is treated as untrusted text. Finding a DOI, arXiv id or publisher link is what makes the
 * post a paper; the WeChat article itself is saved as an article when no paper link exists.
 */

export const WECHAT_ARTICLE_HOST = "mp.weixin.qq.com";
const MAX_HTML = 2_000_000;
const MAX_BODY = 6000;
const MAX_EXCERPT = 1200;
const MAX_LINKS = 400;

const DOI_IN_TEXT = /\b10\.\d{4,9}\/[^\s"'<>()\[\]{}]+/g;
const ARXIV_IN_TEXT = /\barxiv(?:\.org)?(?:[:\s]*(?:abs|pdf)\/|[:\s]+)([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/i;
const ARXIV_ID = /^([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})$/i;

/** Publisher and repository hosts that identify a paper far more reliably than a generic URL. */
const PAPER_HOSTS = [
  "doi.org",
  "dx.doi.org",
  "arxiv.org",
  "biorxiv.org",
  "medrxiv.org",
  "chemrxiv.org",
  "techrxiv.org",
  "researchsquare.com",
  "ssrn.com",
  "osf.io",
  "pubmed.ncbi.nlm.nih.gov",
  "ncbi.nlm.nih.gov",
  "europepmc.org",
  "nature.com",
  "science.org",
  "sciencedirect.com",
  "springer.com",
  "link.springer.com",
  "wiley.com",
  "onlinelibrary.wiley.com",
  "ieee.org",
  "ieeexplore.ieee.org",
  "acm.org",
  "dl.acm.org",
  "cell.com",
  "pnas.org",
  "frontiersin.org",
  "mdpi.com",
  "tandfonline.com",
  "sagepub.com",
  "jmlr.org",
  "openreview.net",
  "proceedings.mlr.press",
  "papers.nips.cc",
  "aclanthology.org",
  "aps.org",
  "iop.org",
  "rsc.org",
  "cambridge.org",
  "academic.oup.com",
  "annualreviews.org",
  "nejm.org",
  "jamanetwork.com",
  "bmj.com",
  "thelancet.com",
  "plos.org",
  "journals.plos.org",
];

const SOCIAL_HOSTS = [
  "x.com",
  "twitter.com",
  "t.co",
  "bsky.app",
  "threads.net",
  "instagram.com",
  "facebook.com",
  "linkedin.com",
  "reddit.com",
  "news.ycombinator.com",
  "weibo.com",
  "zhihu.com",
  "bilibili.com",
  "douyin.com",
];

const LINK_SIGNAL = /(阅读原文|原文|论文|paper|doi|arxiv|研究|source|full\s*text)/i;
const BAD_ASSET = /\.(?:jpg|jpeg|png|gif|webp|svg|ico|css|js|woff2?|ttf|mp4|mov|mp3)(?:$|[?#])/i;

export interface WechatArticle {
  url: string;
  title: string | null;
  /** A short page excerpt, not the person's note. */
  excerpt: string;
  /** Canonical paper link found in the article, if any. */
  paperUrl: string | null;
  fetched: boolean;
  note: string | null;
}

export interface ArticleFetchDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};

export function isWechatArticleUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname.toLowerCase() === WECHAT_ARTICLE_HOST;
  } catch {
    return false;
  }
}

/** WeChat article URLs in a forwarded post, normalized and deduplicated. */
export function wechatArticleUrls(text: string): string[] {
  const out: string[] = [];
  for (const candidate of scanUrls(text)) {
    const url = normalizeUrl(candidate.url);
    if (url && isWechatArticleUrl(url) && !out.includes(url)) out.push(url);
  }
  return out;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

export function decodeHtml(raw: string): string {
  return raw.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, body: string) => {
    const key = body.toLowerCase();
    if (key.startsWith("#x")) {
      const n = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    if (key.startsWith("#")) {
      const n = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return NAMED_ENTITIES[key] ?? all;
  });
}

function stripTags(raw: string): string {
  return oneLine(decodeHtml(raw.replace(/<[^>]*>/g, " ")));
}

function bodyHtml(html: string): string {
  const marker = /<div[^>]*\bid=["']js_content["'][^>]*>/i.exec(html);
  if (!marker) return html;
  const start = (marker.index ?? 0) + marker[0].length;
  return html.slice(start, start + 200_000);
}

function bodyText(html: string): string {
  const withoutCode = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ");
  return clip(oneLine(decodeHtml(withoutCode.replace(/<[^>]*>/g, " "))), MAX_BODY);
}

function metaContent(html: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]*content=["']([^"']*)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${escaped}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]?.trim()) return oneLine(decodeHtml(m[1]));
  }
  return null;
}

function pageTitle(html: string): string | null {
  return metaContent(html, "og:title") ?? metaContent(html, "twitter:title") ?? (() => {
    const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const text = m ? stripTags(m[1]!) : "";
    return text || null;
  })();
}

interface Link {
  url: string;
  label: string;
}

function linksIn(html: string, base: string): Link[] {
  const out: Link[] = [];
  for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi)) {
    const raw = decodeHtml((m[1] ?? m[2] ?? m[3] ?? "").trim());
    if (!raw || raw.startsWith("#") || /^javascript:/i.test(raw)) continue;
    let resolved: string;
    try {
      resolved = new URL(raw, base).toString();
    } catch {
      continue;
    }
    const url = normalizeUrl(resolved);
    if (!url) continue;
    out.push({ url, label: stripTags(m[4] ?? "") });
    if (out.length >= MAX_LINKS) return out;
  }
  return out;
}

const isPaperHost = (host: string): boolean => PAPER_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
const isSocialHost = (host: string): boolean => SOCIAL_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));

function cleanDoi(raw: string): string | null {
  const doi = raw.replace(/[.,;:)\]}"'”’]+$/g, "").toLowerCase();
  return /^10\.\d{4,9}\/\S+$/.test(doi) ? doi : null;
}

function paperFromText(text: string): string | null {
  for (const m of text.matchAll(DOI_IN_TEXT)) {
    const doi = cleanDoi(m[0]);
    if (doi) return `https://doi.org/${doi}`;
  }
  const arxiv = ARXIV_IN_TEXT.exec(text);
  if (arxiv && ARXIV_ID.test(arxiv[1]!)) return `https://arxiv.org/abs/${arxiv[1]}`;
  return null;
}

function paperFromUrl(raw: string): string | null {
  const host = hostOf(raw);
  if (!host) return null;
  if (host === "doi.org" || host === "dx.doi.org") {
    try {
      const at = new URL(raw).pathname.replace(/^\//, "");
      const doi = cleanDoi(decodeURIComponent(at));
      return doi ? `https://doi.org/${doi}` : null;
    } catch {
      return null;
    }
  }
  if (host === "arxiv.org") {
    try {
      const m = /^\/(?:abs|pdf)\/([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/i.exec(new URL(raw).pathname);
      return m ? `https://arxiv.org/abs/${m[1]}` : null;
    } catch {
      return null;
    }
  }
  return isPaperHost(host) ? raw : null;
}

/** Choose the first real paper link; a WeChat-internal or social link is never a paper. */
export function findPaperLink(links: Link[], text: string): string | null {
  const fromText = paperFromText(text);
  if (fromText) return fromText;

  const usable = links.filter((l) => {
    const host = hostOf(l.url);
    return host && !isWechatArticleUrl(l.url) && !isSocialHost(host) && !BAD_ASSET.test(l.url);
  });
  for (const link of usable) {
    if (LINK_SIGNAL.test(link.label) && paperFromUrl(link.url)) return paperFromUrl(link.url);
  }
  for (const link of usable) {
    const paper = paperFromUrl(link.url);
    if (paper) return paper;
  }
  return null;
}

/**
 * Fetch one public WeChat article and look for a paper link. Never throws: a fetch or parse failure
 * is returned as `fetched: false` with a short note so the caller can still save the article itself.
 */
export async function readWechatArticle(url: string, deps: ArticleFetchDeps = {}): Promise<WechatArticle> {
  const clean = normalizeUrl(url);
  const empty = (note: string): WechatArticle => ({ url: clean ?? url, title: null, excerpt: "", paperUrl: null, fetched: false, note });
  if (!clean || !isWechatArticleUrl(clean)) return empty("not a public WeChat article URL");
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = Math.max(500, Math.min(15_000, deps.timeoutMs ?? 3500));
  let current = clean;
  let res: Response | null = null;
  try {
    for (let hop = 0; hop < 3; hop++) {
      const response = await doFetch(current, {
        redirect: "manual",
        headers: {
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.6",
          "user-agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        const next = location ? normalizeUrl(new URL(location, current).toString()) : null;
        if (!next || !isWechatArticleUrl(next)) return empty("the article redirected away from WeChat");
        current = next;
        continue;
      }
      res = response;
      break;
    }
  } catch (err) {
    return empty(`could not fetch the article (${(err as Error).message})`);
  }
  if (!res) return empty("the article redirected too many times");
  if (!res.ok) return empty(`the article returned HTTP ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (type && !/html|text/i.test(type)) return empty(`the article returned ${type}`);
  let html: string;
  try {
    html = (await res.text()).slice(0, MAX_HTML);
  } catch (err) {
    return empty(`could not read the article (${(err as Error).message})`);
  }
  const body = bodyHtml(html);
  const text = bodyText(body);
  const title = pageTitle(html);
  const description = metaContent(html, "og:description") ?? metaContent(html, "description");
  const excerpt = clip(oneLine(description || text), MAX_EXCERPT);
  const paperUrl = findPaperLink(linksIn(body, current), text);
  return {
    url: current,
    title: title ? clip(title, 200) : null,
    excerpt,
    paperUrl,
    fetched: true,
    note: null,
  };
}
