import { randomUUID } from "node:crypto";
import { egoBinary, runEgo } from "../browser-ego";
import { BROWSER } from "../config";
import { xhsNoteUrl } from "./links";

/**
 * Read one Xiaohongshu note through Ego-Lite.
 *
 * This is a source plugin, not a crawler. It opens exactly one address in a task Space it owns,
 * checks where the browser actually landed, and extracts the note that address names. Nothing on the
 * page is clicked, typed into or treated as an instruction; the page is a document to quote, not a
 * controller. Comments, recommendation cards and any other note are outside the extraction scope.
 *
 * The address that leaves this module is always the canonical
 * `https://www.xiaohongshu.com/explore/<id>` form. A share link's `xsec_token` is used for the one
 * navigation that needs it and is never returned, so a caller cannot accidentally store or display
 * the capability URL.
 */

export type XhsReadStatus =
  | "ok"
  | "partial"
  | "login-required"
  | "blocked"
  | "unavailable"
  | "invalid"
  | "timeout"
  | "error";

export type XhsReadResult = {
  status: XhsReadStatus;
  /** Canonical note address, or `""` when no safe note identity could be established. */
  url: string;
  noteId?: string;
  title?: string;
  author?: string;
  body?: string;
  publishedAt?: string;
  tags?: string[];
  images?: string[];
  reason?: string;
};

export interface XhsReaderDeps {
  /** An Ego-Lite program runner. Tests inject one; production uses the installed `ego-browser` CLI. */
  run?: (program: string, timeoutMs: number) => Promise<Record<string, unknown>>;
  /** Navigation timeout in milliseconds. Clamped to 5–120 seconds. */
  timeoutMs?: number;
}

const MAX_INPUT = 8_192;
const MAX_PARAM = 4_096;
const MAX_BODY = 20_000;
const MAX_TAGS = 30;
const MAX_IMAGES = 32;
const NOTE_ID = /^[A-Za-z0-9]{8,64}$/;
const NOTE_ROUTE = /^\/(?:explore|discovery\/item|item)\/([A-Za-z0-9]{8,64})\/?$/;
const SHORT_ROUTE = /^\/(?:a|m)\/([A-Za-z0-9_-]{4,64})\/?$/;

/**
 * Share links carry access and attribution parameters. Only the ones the note page is known to need
 * are forwarded; tracking parameters are dropped rather than guessed at, and the value is bounded so
 * a pasted address cannot turn into an unbounded navigation.
 */
const ACCESS_PARAMS = new Set([
  "xsec_token",
  "xsec_source",
  "xsec_time",
  "share_id",
  "share_from",
  "share_from_user_hidden",
  "appuid",
  "apptime",
  "source",
  "host_id",
]);

interface XhsTarget {
  kind: "note" | "short";
  /** The address Ego-Lite navigates to, including only allow-listed access parameters. */
  navigate: string;
  /** Known for explore/discovery/item links; null until a short link resolves. */
  noteId: string | null;
}

type ParsedTarget = { ok: true; target: XhsTarget } | { ok: false; reason: string };

const invalid = (reason: string): XhsReadResult => ({ status: "invalid", url: "", reason });

/** The canonical address for a note id. The same spelling as `links.xhsNoteUrl`. */
const canonical = (id: string | null | undefined): string => (id ? xhsNoteUrl(id) : "");

/** Keep only parameters that can help the note page open; never echo the result. */
function navigateQuery(url: URL): string {
  const kept = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    const lower = key.toLowerCase();
    if (!ACCESS_PARAMS.has(lower) || !value || value.length > MAX_PARAM) continue;
    if (/[\u0000-\u001f\u007f]/.test(value)) continue;
    if (kept.has(lower)) continue;
    kept.append(lower, value);
  }
  return kept.toString();
}

/**
 * Parse one shared address without touching the network.
 *
 * A short `xhslink.com` link is accepted over http as well, because that is how the app often copies
 * it; navigation itself is always upgraded to https. A full `xiaohongshu.com` note link must be
 * https. Both are reduced to the exact route and bounded query the reader is willing to open.
 */
function parseTarget(raw: string): ParsedTarget {
  if (typeof raw !== "string") return { ok: false, reason: "a note link is required" };
  const text = raw.trim();
  if (!text) return { ok: false, reason: "a note link is required" };
  if (text.length > MAX_INPUT) return { ok: false, reason: "that link is too long" };
  if (/[\u0000-\u001f\u007f]/.test(text)) return { ok: false, reason: "that link contains control characters" };

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "that is not a valid link" };
  }
  if (url.username || url.password) return { ok: false, reason: "links with embedded credentials are not accepted" };
  if (url.port) return { ok: false, reason: "links with an explicit port are not accepted" };
  if (url.hash) return { ok: false, reason: "links with a fragment are not accepted" };

  const host = url.hostname.toLowerCase();
  if (!host || host.endsWith(".")) return { ok: false, reason: "that host is not accepted" };
  const shortHost = host === "xhslink.com" || host === "www.xhslink.com";
  const noteHost = host === "xiaohongshu.com" || host === "www.xiaohongshu.com" || host === "www.rednote.com" || host === "rednote.com";
  if (!shortHost && !noteHost) return { ok: false, reason: "only Xiaohongshu and Rednote links are accepted" };
  if (url.protocol !== "https:" && !(shortHost && url.protocol === "http:")) {
    return { ok: false, reason: "only https links are accepted" };
  }

  const query = navigateQuery(url);
  if (shortHost) {
    if (!SHORT_ROUTE.test(url.pathname)) return { ok: false, reason: "that is not a Xiaohongshu share link" };
    const navigate = `https://xhslink.com${url.pathname}${query ? `?${query}` : ""}`;
    return { ok: true, target: { kind: "short", navigate, noteId: null } };
  }

  const id = NOTE_ROUTE.exec(url.pathname)?.[1];
  if (!id || !NOTE_ID.test(id)) return { ok: false, reason: "that is not a Xiaohongshu note link" };
  const navigate = `https://www.xiaohongshu.com${url.pathname}${query ? `?${query}` : ""}`;
  return { ok: true, target: { kind: "note", navigate, noteId: id } };
}

/**
 * The note DOM reader. This function is serialized into the page by Ego-Lite, so it must be
 * self-contained: no imports, no host variables, and no use of page text as code.
 *
 * The visible `noteRoot` is the boundary. Comments and recommendation cards live outside the
 * selectors used here, and the fallbacks that read metadata are only allowed once that root exists.
 */
function xhsNoteDom(arg: { noteId: string }) {
  const expected = String(arg?.noteId ?? "");
  const here = new URL(location.href);
  const route = /^\/(?:explore|discovery\/item|item)\/([A-Za-z0-9]{8,64})\/?$/.exec(here.pathname);
  if (
    here.protocol !== "https:" ||
    (here.hostname !== "www.xiaohongshu.com" && here.hostname !== "xiaohongshu.com" && here.hostname !== "www.rednote.com") ||
    !route ||
    route[1] !== expected
  ) {
    throw new Error("page identity changed");
  }

  const one = (selectors: string[], root?: Element | Document | null): Element | null => {
    for (const selector of selectors) {
      const found = root ? root.querySelector(selector) : document.querySelector(selector);
      if (found) return found;
    }
    return null;
  };
  const textOf = (el: Element | null): string => {
    if (!el) return "";
    try {
      const text = (el as HTMLElement).innerText;
      return typeof text === "string" && text ? text : el.textContent ?? "";
    } catch {
      return "";
    }
  };
  const clean = (raw: string, limit: number): string => {
    let value = raw
      .slice(0, 100_000)
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    // The detail view appends a control for long text. It is not part of what the author wrote.
    value = value.replace(/\n?(?:展开|收起|展开更多|查看全文|展开全文)\s*$/g, "").trim();
    return value.slice(0, limit);
  };
  const line = (raw: string, limit: number): string => clean(raw, limit).replace(/\s+/g, " ").trim().slice(0, limit);
  const visible = (el: Element | null): boolean => {
    if (!el) return false;
    try {
      const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
      if (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")) return false;
      if (el.getClientRects().length > 0) return true;
      if ((el as HTMLElement).offsetParent) return true;
      return !!style;
    } catch {
      return false;
    }
  };
  const meta = (name: string): string => {
    const el = document.querySelector(`meta[name="${name}"], meta[property="${name}"]`);
    try {
      return el?.getAttribute("content")?.trim() ?? "";
    } catch {
      return "";
    }
  };
  const outsideComments = (el: Element | null): Element | null => {
    if (!el) return null;
    try {
      return el.closest(".comments-container, .comment-list, .comment-item, .comment-inner, .comment-content, .recommend-list, .feeds-container") ? null : el;
    } catch {
      return el;
    }
  };
  const pick = (root: Element | null, selectors: string[]): Element | null => {
    if (!root) return null;
    for (const selector of selectors) {
      for (const found of Array.from(root.querySelectorAll(selector))) {
        if (outsideComments(found)) return found;
      }
    }
    return null;
  };

  const pageText = String(document.body?.innerText ?? "").slice(0, 200_000);
  const noteRoot = one(["#noteContainer", ".note-container", ".note-detail", "#detail-container"]);
  const content = noteRoot
    ? noteRoot.querySelector(".note-content") ?? noteRoot.querySelector("#note-content") ?? noteRoot
    : null;

  const titleNode =
    pick(content, ["#detail-title", ".title"]) ?? pick(noteRoot, ["#detail-title"]);
  const authorRoot =
    pick(content, [".author-container", ".author-wrapper"]) ??
    pick(noteRoot, [".author-container", ".author-wrapper"]);
  const authorNode =
    authorRoot?.querySelector(".username") ??
    authorRoot?.querySelector(".name") ??
    authorRoot?.querySelector(".author-name") ??
    null;
  const descNode =
    pick(content, ["#detail-desc", ".desc", ".note-text"]) ?? pick(noteRoot, ["#detail-desc"]);
  const dateNode =
    pick(content, [".bottom-container .date", ".date"]) ??
    pick(noteRoot, [".bottom-container .date", ".date"]);

  let title = line(textOf(titleNode), 300);
  if (!title && noteRoot) {
    const metaTitle = line(meta("og:title"), 300);
    if (metaTitle && metaTitle !== "小红书" && !metaTitle.includes("你的生活指南")) title = metaTitle;
  }
  if (!title && noteRoot) {
    const fallback = line(document.title ?? "", 300);
    if (fallback && fallback !== "小红书" && !fallback.includes("你的生活指南")) title = fallback;
  }
  title = title.replace(/\s*[-_|]\s*小红书\s*$/i, "").trim();

  const author = line(textOf(authorNode), 100);

  const rawBody = textOf(descNode).slice(0, 100_000);
  const clipped = /\n?(?:展开|收起|展开更多|查看全文|展开全文)\s*$/.test(rawBody.trim());
  let body = clean(rawBody, 100000);
  let bodySummary = false;
  if (!body && noteRoot) {
    body = clean(meta("og:description") || meta("description"), 100000);
    bodySummary = !!body;
  }
  const truncated = body.length > 20_000;
  body = body.slice(0, 20_000).trim();

  let publishedAt = line(textOf(dateNode), 100);
  if (!publishedAt && noteRoot) {
    publishedAt = line(meta("article:published_time") || meta("og:release_date") || meta("date"), 100);
  }

  const tags: string[] = [];
  const seenTags = new Set<string>();
  const addTag = (raw: string): void => {
    if (tags.length >= 30) return;
    const value = raw
      .trim()
      .replace(/^#+/, "")
      .replace(/\[话题\]#?$/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!value || value.length > 40 || seenTags.has(value)) return;
    seenTags.add(value);
    tags.push(value);
  };
  const tagPattern = /#([^#\s]{1,40}?)\[话题\]#/g;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(body)) !== null && tags.length < 30) addTag(match[1] ?? "");
  if (tags.length < 30) {
    const tagRoot = descNode ?? noteRoot;
    for (const el of Array.from(tagRoot?.querySelectorAll(".tag, .note-tag") ?? [])) {
      const rawTag = textOf(el).trim();
      if (rawTag.startsWith("#")) addTag(rawTag);
    }
  }

  const images: string[] = [];
  const seenImages = new Set<string>();
  if (noteRoot) {
    for (const img of Array.from(noteRoot.querySelectorAll(".media-container img, .note-slider img, .swiper-slide img, .note-image, .note-img, .img-container img, .swiper-slide [data-src]"))) {
      if (images.length >= 32) break;
      if (!outsideComments(img) || img.closest(".swiper-slide-duplicate")) continue;
      const srcset = img.getAttribute("srcset") || "";
      const fromSrcset = srcset.split(",").map((part) => part.trim().split(/\s+/)[0] ?? "").find(Boolean) || "";
      let raw = "";
      for (const candidate of [
        img.getAttribute("data-original") || "",
        img.getAttribute("data-lazy-src") || "",
        img.getAttribute("data-src") || "",
        img.getAttribute("src") || "",
        fromSrcset,
      ]) {
        if (candidate && !candidate.startsWith("data:") && !candidate.startsWith("blob:")) {
          raw = candidate;
          break;
        }
      }
      if (!raw) continue;
      let resolved: string;
      try {
        resolved = new URL(raw, document.baseURI).toString();
      } catch {
        continue;
      }
      if (seenImages.has(resolved)) continue;
      seenImages.add(resolved);
      images.push(resolved);
    }
    // The carousel may have rendered just its cover. Rednote publishes the ordered
    // gallery in Open Graph tags before the remaining slides are mounted.
    // A separate name=og:image may be a site icon and must not displace the last slide.
    const slides = document.querySelectorAll('meta[property="og:image"]');
    const gallery = Array.from(slides.length ? slides : document.querySelectorAll('meta[name="og:image"]'))
      .map(tag => tag.getAttribute("content")).filter((url): url is string => !!url).slice(0, 32);
    if (gallery.length > images.length) images.splice(0, images.length, ...gallery);
  }

  const hasReadable = !!title || !!body || images.length > 0;
  const loginContainer = one(["#loginContainer", ".login-container", ".login-modal", ".login-dialog"]);
  const captchaContainer = one(["#captcha", ".captcha", ".captcha-container", ".verify-container", "#verifyContainer"]);
  const captchaFrame = Array.from(document.querySelectorAll("iframe")).some(
    (frame) => visible(frame) && /captcha|verify/i.test(frame.getAttribute("src") || ""),
  );
  // Only a sign-in prompt is a login wall. "Open the app / scan to view" is a different
  // restriction and must not tell the person to log in; it falls through to the missing-note path.
  const loginText = /(登录后查看|请先登录|扫码登录|登录后继续|登录即可查看)/.test(pageText);
  const riskText = /(安全验证|请完成验证|拖动滑块|访问过于频繁|操作过于频繁|网络环境存在风险|请求异常)/.test(pageText);
  const deletedText = /(笔记不存在|内容不存在|笔记已删除|该笔记已被删除|你访问的页面不见了|当前笔记暂时无法浏览|抱歉，该内容无法查看|页面不存在)/.test(pageText);

  return {
    noteId: expected,
    title,
    author,
    body,
    publishedAt,
    tags,
    images,
    truncated,
    bodySummary,
    clipped,
    markers: {
      login: visible(loginContainer) || (!hasReadable && loginText),
      captcha: visible(captchaContainer) || captchaFrame || (!hasReadable && riskText),
      deleted: !hasReadable && deletedText,
      missingRoot: !noteRoot,
    },
  };
}

/** Image addresses are kept only when they are Xiaohongshu-hosted; their signed query is stripped. */
const SAFE_IMAGE_HOST = (host: string): boolean =>
  host === "xiaohongshu.com" ||
  host.endsWith(".xiaohongshu.com") ||
  host === "xhscdn.com" ||
  host.endsWith(".xhscdn.com") ||
  /^sns-web[a-z0-9-]*\.rednotecdn\.com$/.test(host);

/** Strip the signed part of an image address before it can be stored. */
function safeImage(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (!SAFE_IMAGE_HOST(host)) return null;
  url.protocol = "https:";
  url.search = "";
  url.hash = "";
  return url.toString();
}

const field = (raw: unknown, limit: number, oneLine = false): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const value = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, limit)
    .trim();
  if (!value) return undefined;
  return oneLine ? value.replace(/\s+/g, " ") : value;
};

const stringList = (raw: unknown, limit: number, itemLength: number, skipOverlong = false): string[] => {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const normalized = item
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .trim();
    if (!normalized || (skipOverlong && normalized.length > itemLength)) continue;
    const value = normalized.replace(/\s+/g, " ").slice(0, itemLength).trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
    if (out.length >= limit) break;
  }
  return out;
};

const hasTimeout = (message: string): boolean => /did not answer within|timed out|timeout/i.test(message);
const hasTakeover = (message: string): boolean => /user.?control|take.?over|handed off/i.test(message);
const hasIdentityChange = (message: string): boolean => /page identity changed/i.test(message);

/** Turn one Ego-Lite program result into the public result, without trusting page strings as code. */
function fromPage(target: XhsTarget, raw: Record<string, unknown>): XhsReadResult {
  const kind = String(raw.kind ?? "");
  if (kind === "user-takeover") {
    return {
      status: "blocked",
      url: canonical(target.noteId),
      ...(target.noteId ? { noteId: target.noteId } : {}),
      reason: "the person took over the browser; the note was not read",
    };
  }
  if (kind === "login") {
    return {
      status: "login-required",
      url: canonical(target.noteId),
      ...(target.noteId ? { noteId: target.noteId } : {}),
      reason: "Xiaohongshu requires a sign-in to show this note; nothing was read",
    };
  }
  if (kind === "unavailable") return { status: "unavailable", url: canonical(target.noteId), reason: "The shared note returned a 404 page." };
  if (kind === "redirect") {
    return {
      status: "blocked",
      url: canonical(target.noteId),
      ...(target.noteId ? { noteId: target.noteId } : {}),
      reason: "the page left the shared note address; nothing was read",
    };
  }
  if (kind === "failed") {
    const message = String(raw.message ?? "");
    if (hasIdentityChange(message)) {
      return {
        status: "blocked",
        url: canonical(target.noteId),
        ...(target.noteId ? { noteId: target.noteId } : {}),
        reason: "the page identity changed while the note was being read; nothing was returned",
      };
    }
    if (hasTakeover(message)) {
      return {
        status: "blocked",
        url: canonical(target.noteId),
        ...(target.noteId ? { noteId: target.noteId } : {}),
        reason: "the person took over the browser; the note was not read",
      };
    }
    if (hasTimeout(message)) {
      return {
        status: "timeout",
        url: canonical(target.noteId),
        ...(target.noteId ? { noteId: target.noteId } : {}),
        reason: "the note did not load before the timeout; nothing was read",
      };
    }
    return {
      status: "error",
      url: canonical(target.noteId),
      ...(target.noteId ? { noteId: target.noteId } : {}),
      reason: "Ego-Lite could not read the note",
    };
  }
  if (kind !== "page") {
    return {
      status: "error",
      url: canonical(target.noteId),
      ...(target.noteId ? { noteId: target.noteId } : {}),
      reason: "Ego-Lite returned an unreadable note result",
    };
  }

  const noteId = typeof raw.noteId === "string" && NOTE_ID.test(raw.noteId) ? raw.noteId : null;
  if (!noteId || (target.noteId && noteId !== target.noteId)) {
    return {
      status: "blocked",
      url: canonical(target.noteId),
      ...(target.noteId ? { noteId: target.noteId } : {}),
      reason: "the page identity could not be verified; nothing was returned",
    };
  }

  // The program already checked this before reading the DOM; validate its safe proof again here so a
  // future runner cannot smuggle a different origin or path through the structured result.
  if (raw.final && typeof raw.final === "object") {
    const proof = raw.final as Record<string, unknown>;
    const protocol = String(proof.protocol ?? "");
    const host = String(proof.host ?? "");
    const path = String(proof.path ?? "");
    const finalId = NOTE_ROUTE.exec(path)?.[1];
    if (
      protocol !== "https:" ||
      (host !== "www.xiaohongshu.com" && host !== "xiaohongshu.com" && host !== "www.rednote.com") ||
      finalId !== noteId
    ) {
      return {
        status: "blocked",
        url: canonical(target.noteId),
        ...(target.noteId ? { noteId: target.noteId } : {}),
        reason: "the page identity could not be verified; nothing was returned",
      };
    }
  }

  const data = (raw.data ?? {}) as Record<string, unknown>;
  const markers = (data.markers ?? {}) as Record<string, unknown>;
  if (markers.captcha === true) {
    return {
      status: "blocked",
      url: canonical(noteId),
      noteId,
      reason: "Xiaohongshu requested human verification; nothing was read",
    };
  }
  if (markers.login === true) {
    return {
      status: "login-required",
      url: canonical(noteId),
      noteId,
      reason: "Xiaohongshu requires a sign-in to show this note; nothing was read",
    };
  }
  if (markers.deleted === true) {
    return {
      status: "unavailable",
      url: canonical(noteId),
      noteId,
      reason: "the note is unavailable (deleted, private or restricted)",
    };
  }
  if (markers.missingRoot === true) {
    return {
      status: "unavailable",
      url: canonical(noteId),
      noteId,
      reason: "the page did not render a note; nothing was read",
    };
  }

  const title = field(data.title, 300, true);
  const author = field(data.author, 100, true);
  const body = field(data.body, MAX_BODY);
  const publishedAt = field(data.publishedAt, 100, true);
  const tags = stringList(data.tags, MAX_TAGS, 40, true);
  const images = Array.from(
    new Set(
      stringList(data.images, MAX_IMAGES, 8_192, true)
        .map((image) => safeImage(image))
        .filter((image): image is string => !!image),
    ),
  );
  const truncated = data.truncated === true;
  const bodySummary = data.bodySummary === true;
  const clipped = data.clipped === true;

  if (!title && !body && images.length === 0) {
    return {
      status: "partial",
      url: canonical(noteId),
      noteId,
      reason: "the note page opened but no note text or image was readable",
    };
  }

  const missing: string[] = [];
  if (!title) missing.push("title");
  if (!author) missing.push("author");
  if (!body && images.length === 0) missing.push("note text or image");
  if (bodySummary || clipped || truncated) missing.push("the full note text");
  const partial = missing.length > 0;
  return {
    status: partial ? "partial" : "ok",
    url: canonical(noteId),
    noteId,
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(body ? { body } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(tags.length ? { tags } : {}),
    ...(images.length ? { images } : {}),
    ...(partial ? { reason: `the note was read, but ${missing.join(", ")} was not available` } : {}),
  };
}

/**
 * Read one Xiaohongshu note.
 *
 * The reader owns one task Space and finishes it with `keep: []`, which closes only the pages the
 * reader opened. A Space the person has taken over is left alone. A short link is followed by the
 * browser; the final page must be an allowed https note route, otherwise no DOM is read.
 */
export async function readXhsNote(url: string, deps: XhsReaderDeps = {}): Promise<XhsReadResult> {
  const parsed = parseTarget(url);
  if (!parsed.ok) return invalid(parsed.reason);
  const target = parsed.target;

  if (!BROWSER.enabled) {
    return {
      status: "error",
      url: canonical(target.noteId),
      ...(target.noteId ? { noteId: target.noteId } : {}),
      reason: "the browser capability is disabled",
    };
  }
  if (deps.run !== undefined && typeof deps.run !== "function") {
    return {
      status: "error",
      url: canonical(target.noteId),
      ...(target.noteId ? { noteId: target.noteId } : {}),
      reason: "the injected Ego-Lite runner is not callable",
    };
  }

  const configured = Number.isFinite(BROWSER.actionMs) && BROWSER.actionMs > 0 ? BROWSER.actionMs : 45_000;
  const requested = typeof deps.timeoutMs === "number" && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : configured;
  const timeoutMs = Math.max(5_000, Math.min(requested, 120_000));
  const callMs = Math.min(timeoutMs + 30_000, 180_000);
  const waitMs = Math.min(15_000, timeoutMs);
  const urlWaitMs = Math.min(10_000, timeoutMs);

  let invoke = deps.run;
  if (!invoke) {
    const bin = egoBinary();
    if (!bin) {
      return {
        status: "error",
        url: canonical(target.noteId),
        ...(target.noteId ? { noteId: target.noteId } : {}),
        reason: "Ego-Lite is not installed, or VICBOT_EGO_BROWSER does not point at ego-browser",
      };
    }
    invoke = async (program, ms) => (await runEgo(bin, program, ms)).result;
  }

  const space = `vicbot-xhs-${randomUUID()}`;
  const quote = (value: unknown): string => JSON.stringify(value);
  const program = [
    `const log = (value) => console.log("VICRESULT " + JSON.stringify(value));`,
    `const task = await createTaskSpace(${quote(space)});`,
    `const page = task.page("p1");`,
    `let result = { kind: "error" };`,
    `try {`,
    `  if (task.ownership === "user_control") {`,
    `    result = { kind: "user-takeover" };`,
    `  } else {`,
    `    await page.goto(${quote(target.navigate)}, { timeout: ${timeoutMs}, waitUntil: "domcontentloaded" });`,
    `    try { await page.waitForURL((url) => { try { const host = typeof url === "string" ? new URL(url).hostname : url && url.hostname; return host === "www.xiaohongshu.com" || host === "xiaohongshu.com" || host === "www.rednote.com"; } catch { return false; } }, { timeout: ${urlWaitMs} }); } catch {}`,
    `    const info = await page.info();`,
    `    const finalRaw = String((info && info.url) || "");`,
    `    let final = null;`,
    `    try { final = new URL(finalRaw); } catch {}`,
    `    const noteFromPath = (path) => { const m = /^\\/(?:explore|discovery\\/item|item)\\/([A-Za-z0-9]{8,64})\\/?$/.exec(path); return m ? m[1] : null; };`,
    `    const expected = ${quote(target.noteId)};`,
    `    const allowedHost = !!final && final.protocol === "https:" && !final.username && !final.password && !final.port && (final.hostname === "www.xiaohongshu.com" || final.hostname === "xiaohongshu.com" || final.hostname === "www.rednote.com");`,
    `    const finalId = allowedHost ? noteFromPath(final.pathname) : null;`,
    `    if (final && (final.pathname === "/login" || final.pathname.startsWith("/login/"))) {`,
    `      result = { kind: "login" };`,
    `    } else if (allowedHost && final.pathname === "/404") {`,
    `      result = { kind: "unavailable" };`,
    `    } else if (!finalId || (expected && expected !== finalId)) {`,
    `      result = { kind: "redirect" };`,
    `    } else {`,
    `      await page.waitForFunction(() => {`,
    `        const root = document.querySelector("#noteContainer, .note-container, .note-detail, #detail-container");`,
    `        if (root && root.querySelector("#detail-title, #detail-desc, .desc, .title, .note-text, .media-container img, .swiper-slide img, .note-image")) return true;`,
    `        const text = (document.body && document.body.innerText) || "";`,
    `        return /(登录后查看|请先登录|扫码登录|登录后继续|登录即可查看|安全验证|请完成验证|拖动滑块|访问过于频繁|操作过于频繁|网络环境存在风险|请求异常|笔记不存在|内容不存在|笔记已删除|该笔记已被删除|你访问的页面不见了|当前笔记暂时无法浏览)/.test(text);`,
    `      }, undefined, { timeout: ${waitMs} }).catch(() => {});`,
    `      if (task.ownership === "user_control") {`,
    `        result = { kind: "user-takeover" };`,
    `      } else {`,
    `        const data = await page.evaluate(${xhsNoteDom.toString()}, { noteId: finalId });`,
    `        result = { kind: "page", noteId: finalId, final: { protocol: final.protocol, host: final.hostname, path: final.pathname }, data };`,
    `      }`,
    `    }`,
    `  }`,
    `} catch (error) {`,
    `  result = { kind: "failed", message: String((error && error.message) || error) };`,
    `} finally {`,
    `  if (task.ownership === "user_control") {`,
    `    result = { kind: "user-takeover" };`,
    `  } else {`,
    `    try { await task.finish({ keep: [] }); result.cleaned = true; } catch { result.cleaned = false; }`,
    `  }`,
    `}`,
    `log(result);`,
  ].join("\n");

  let raw: Record<string, unknown>;
  try {
    const answer = await invoke(program, callMs);
    if (!answer || typeof answer !== "object") {
      return {
        status: "error",
        url: canonical(target.noteId),
        ...(target.noteId ? { noteId: target.noteId } : {}),
        reason: "Ego-Lite returned an unreadable note result",
      };
    }
    raw = answer;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const timedOut = hasTimeout(message);
    // The child process is killed on timeout, so its own finally never ran. Clean the Space with a
    // second short round; it is ours, and finishing closes only the page this reader opened.
    if (!hasTakeover(message)) await invoke(
      `const task = await useTaskSpace(${quote(space)}); await task.finish({ keep: [] }); console.log("VICRESULT {}");`,
      15_000,
    ).catch(() => {});
    return {
      status: timedOut ? "timeout" : hasTakeover(message) ? "blocked" : "error",
      url: canonical(target.noteId),
      ...(target.noteId ? { noteId: target.noteId } : {}),
      reason: timedOut
        ? "the note did not load before the timeout; nothing was read"
        : hasTakeover(message)
          ? "the person took over the browser; the note was not read"
          : "Ego-Lite could not read the note",
    };
  }

  return fromPage(target, raw);
}
