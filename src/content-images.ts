import { decodeHtml } from "./html-literal";

/**
 * WeChat article body images for the vision reading path. Pure: the caller owns fetching the page
 * and the model call. Only images inside `js_content` on WeChat's own https image CDN are returned;
 * trackers, icons, QR codes and verification/login walls are dropped.
 */

const BODY_IMAGE_HOSTS = new Set(["mmbiz.qpic.cn", "mmbiz.qlogo.cn"]);
const MAX_IMAGES = 10;

export function webBodyImages(html: string, base: string): string[] {
  const clean = stripInactive(html);
  const body = (clean.match(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/i)?.[2] ?? clean.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? clean).slice(0, MAX_BODY_CHARS);
  const urls = new Set<string>();
  for (const match of body.matchAll(IMG_TAG)) {
    const attrs = attributes(match[0]);
    if (isFurniture(attrs)) continue;
    const src = attrs.get("data-src") || attrs.get("data-original") || attrs.get("src");
    if (!src || src.length > MAX_URL_CHARS) continue;
    try {
      const url = new URL(src, base);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port && !isFurnitureUrl(url.href)) urls.add(url.href);
    } catch { continue; }
    if (urls.size === MAX_IMAGES) break;
  }
  return [...urls];
}
const MAX_BODY_CHARS = 300_000;
const MAX_URL_CHARS = 4096;
const WALL_TEXT_CHARS = 600;
const ICON_PIXELS = 64;

// A wall may contain a CDN image, so wall phrases are checked before reading image tags. The
// length limit keeps ordinary articles that merely mention verification or logging in usable.
const WALL_TEXT = /(?:环境异常|当前环境异常|完成验证后|去验证|安全验证|人机验证|滑块验证|请完成(?:下方)?验证|访问过于频繁|请在微信客户端打开链接|请在微信中打开|微信扫一扫登录|请使用微信登录|扫码登录|扫描二维码登录|使用微信扫描二维码登录|登录后(?:即可|才能)?(?:查看|阅读|继续)|请登录后(?:查看|阅读|继续)|请先登录|登录查看全文|需要登录|立即登录|verify (?:that )?you are (?:a )?human|complete (?:the )?verification|unusual traffic|captcha|please (?:log|sign) ?in|log ?in to (?:continue|view)|sign ?in to (?:continue|view)|login required)/iu;

const QR_CONTEXT = /(?:扫码|扫描二维码|扫一扫|长按(?:识别|二维码)|识别二维码|二维码|扫码关注|关注公众号|公众号二维码|加(?:客服|微信)|qrcode|qr code|scan (?:the )?qr|follow (?:us|our))/iu;

const FURNITURE_ATTR = /(?:^|[\s_-])(?:icon|icons|iconfont|qr|qrcode|qr_code|二维码|扫码|avatar|headimg|logo|emoji|emoticon|smiley|sticker|tracker|tracking|pixel|beacon|spacer|transparent|blank|1x1|svg)(?:$|[\s_-])/i;

const FURNITURE_URL = /(?:^|[/_.-])(?:mmbiz_svg|pixel|tracker|beacon|spacer|1x1|qrcode|qr_code)(?:[/_.?&=-]|$)|[?&]wx_fmt=(?:svg|ico)(?:&|$)/i;

const TRACKER_STYLE = /(?:display:none|visibility:hidden|width:0(?:px)?(?:;|$)|height:0(?:px)?(?:;|$))/i;

const IMG_TAG = /<img\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const BODY_TOKEN = /<([a-z][\w:-]*)\b(?:"[^"]*"|'[^']*'|[^'">])*>|<\/([a-z][\w:-]*)\s*>/gi;

function stripInactive(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
}

/** The inside of the article body, or null when the page has no `js_content` element. */
export function bodyContent(html: string, requireComplete = false): string | null {
  const cleaned = stripInactive(html);
  const marker = /<([a-z][\w:-]*)\b[^>]*\sid\s*=\s*(?:"js_content"|'js_content'|js_content)(?=[\s/>])[^>]*>/i.exec(cleaned);
  if (!marker) return null;
  const tagName = marker[1]!.toLowerCase();
  const start = (marker.index ?? 0) + marker[0].length;
  const rest = cleaned.slice(start, start + MAX_BODY_CHARS);
  let depth = 1;
  for (const match of rest.matchAll(BODY_TOKEN)) {
    if (match[2]) {
      if (match[2].toLowerCase() !== tagName) continue;
      depth -= 1;
      if (depth === 0) return rest.slice(0, match.index ?? 0);
    } else if (match[1]?.toLowerCase() === tagName && !/\/\s*>$/.test(match[0])) {
      depth += 1;
    }
  }
  return requireComplete ? null : rest;
}

function bodyText(html: string): string {
  return decodeHtml(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function isWall(body: string): boolean {
  const text = bodyText(body);
  return text.length > 0 && text.length <= WALL_TEXT_CHARS && WALL_TEXT.test(text);
}

function attributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const inner = tag.replace(/^<img\b/i, "").replace(/\/?\s*>$/, "");
  for (const match of inner.matchAll(/([a-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi)) {
    const name = match[1]!.toLowerCase();
    if (attrs.has(name)) continue;
    attrs.set(name, decodeHtml(match[2] ?? match[3] ?? match[4] ?? "").trim());
  }
  return attrs;
}

function pixels(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(value.trim());
  return match ? Number.parseFloat(match[1]!) : null;
}

function isFurniture(attrs: Map<string, string>): boolean {
  if (attrs.has("hidden") || (attrs.get("aria-hidden") ?? "").toLowerCase() === "true") return true;

  const labels = ["class", "id", "alt", "title", "data-type", "data-role", "aria-label", "data-name", "name"]
    .map((name) => attrs.get(name) ?? "")
    .join(" ");
  if (FURNITURE_ATTR.test(labels)) return true;

  const style = (attrs.get("style") ?? "").toLowerCase().replace(/\s+/g, "");
  if (TRACKER_STYLE.test(style)) return true;

  for (const value of [pixels(attrs.get("width")), pixels(attrs.get("height")), pixels(attrs.get("data-w"))]) {
    if (value !== null && value <= ICON_PIXELS) return true;
  }
  return false;
}

function allowedImageUrl(raw: string): string | null {
  const value = decodeHtml(raw).trim();
  if (!value || value.length > MAX_URL_CHARS) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (!BODY_IMAGE_HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.port || url.username || url.password) return null;
  url.hash = "";
  return url.toString();
}

function imageSource(attrs: Map<string, string>): string | null {
  // WeChat leaves the real URL in data-src and often puts a data: placeholder in src.
  for (const name of ["data-src", "src"]) {
    const raw = attrs.get(name);
    if (!raw) continue;
    const url = allowedImageUrl(raw);
    if (url) return url;
  }
  return null;
}

function isFurnitureUrl(url: string): boolean {
  return FURNITURE_URL.test(url.toLowerCase());
}

function precedingText(body: string, at: number): string {
  const window = body.slice(Math.max(0, at - 800), at);
  let lastClose: RegExpExecArray | null = null;
  for (const match of window.matchAll(/<\/(?:p|div|section|li|figure|figcaption|h[1-6]|blockquote)\s*>/gi)) lastClose = match;
  if (!lastClose) {
    let lastOpen: RegExpExecArray | null = null;
    for (const match of window.matchAll(/<(?:p|div|section|li|figure|figcaption|h[1-6]|blockquote)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi)) lastOpen = match;
    return lastOpen ? bodyText(window.slice((lastOpen.index ?? 0) + lastOpen[0].length)) : "";
  }
  const closeAt = lastClose.index ?? 0;
  const afterClose = window.slice(closeAt + lastClose[0].length);
  const inline = bodyText(afterClose);
  if (inline) return inline;
  const beforeClose = window.slice(0, closeAt);
  let lastOpen: RegExpExecArray | null = null;
  for (const match of beforeClose.matchAll(/<(?:p|div|section|li|figure|figcaption|h[1-6]|blockquote)\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi)) lastOpen = match;
  return lastOpen ? bodyText(beforeClose.slice((lastOpen.index ?? 0) + lastOpen[0].length)) : "";
}

function followingText(body: string, at: number, length: number): string {
  const tail = body.slice(at + length, Math.min(body.length, at + length + 240));
  const nextTag = tail.indexOf("<");
  return bodyText(nextTag >= 0 ? tail.slice(0, nextTag) : tail);
}

function nearQrCaption(body: string, at: number, length: number): boolean {
  return QR_CONTEXT.test(`${precedingText(body, at)} ${followingText(body, at, length)}`);
}

export function wechatBodyImages(html: string): string[] {
  if (!html) return [];
  const body = bodyContent(html);
  if (!body || isWall(body)) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(IMG_TAG)) {
    if (out.length >= MAX_IMAGES) break;
    const attrs = attributes(match[0]);
    if (isFurniture(attrs)) continue;
    const url = imageSource(attrs);
    if (!url || isFurnitureUrl(url)) continue;
    if (nearQrCaption(body, match.index ?? 0, match[0].length)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}
