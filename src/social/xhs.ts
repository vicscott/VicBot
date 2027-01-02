import { contentPrimaryOf } from "../content-plan";
import { resolveContentReading } from "../content-policy";
import { contentPreview } from "../content-preview";
import { emptyArticleRecord, makeArticleEvidence, storeArticleContent } from "../article-store";
import { LIBRARY, saveableUrl, updateArticleSource } from "../library";
import {
  cleanSocialShareText,
  isShareOnly,
  isShareWithTitle,
  shareKindOf,
  shareTitleFrom,
  sharesIn,
  type Share,
} from "../share-intake";
import { db } from "../store";
import type { ArticleEvidence, ArticleMetadata, SavedSource } from "../types";
import { clip, oneLine } from "../urls";
import { saveXiaohongshuShare } from "./intake";
import { xhsPluginView } from "./xhs-plugin";
import { canonicalShareUrl, shareDedupeKey, xhsNoteIdOf, isXhsErrorPage, XHS_ERROR_MESSAGE } from "./links";
import { xhsShareRef } from "./xhs-ref";
import { readXhsNote, type XhsReadResult } from "./xhs-reader";

/**
 * One Xiaohongshu path for every door.
 *
 * The bookmark and the read are deliberately separate. A share is saved first, from the text and the
 * canonical link the person sent; only then may the independent reader open the page. A failure, a
 * login wall or a timeout therefore leaves a truthful bookmark and a readable explanation instead of
 * an empty record or a claim that the note was read.
 *
 * The reader receives the exact address the person shared, including any signature it needs, through
 * a private key/value record. The saved row, every API view and every reply keep only the canonical
 * address: no `xsec_token`, share id or reader protocol crosses that boundary.
 */

const READ_TIMEOUT_MS = 30_000;
const MAX_BODY_CHARS = 100_000;
const MAX_IMAGES = 32;

/** Automatic reading is an explicit opt-in, like the existing article reading switches. */
export function xhsReadShares(channelDefault = false): boolean {
  return xhsPluginView(channelDefault).autoRead;
}

export type XhsReadStatus = XhsReadResult["status"];

export interface XhsCardShare {
  url: string;
  title: string | null;
  summary: string | null;
  text: string;
}

export interface SavedXhsShare {
  item: SavedSource;
  created: boolean;
  canonicalUrl: string;
  noteId: string | null;
  title: string | null;
  summary: string;
  /** A title the person typed is never replaced by the reader's page title. */
  titleSource: "person" | "share";
}

export interface XhsReadView {
  status: XhsReadStatus;
  /** True only when readable body text was stored; a status alone never claims the page was read. */
  read: boolean;
  noteId: string | null;
  title: string | null;
  author: string | null;
  publishedAt: string | null;
  tags: string[];
  images: string[];
  reason: string | null;
}

export interface XhsSaveOptions {
  title?: string | null;
  /** Whether `title` came from the person or from the share card. */
  titleSource?: "person" | "share";
  summary?: string | null;
  note?: string;
  tags?: string[];
  taskId?: string;
  actor?: { device: string } | null;
  originDetail?: string | null;
}

export interface XhsReadOptions extends XhsSaveOptions {
  reader?: (url: string) => Promise<XhsReadResult>;
  timeoutMs?: number;
  /** Overrides `VICBOT_XHS_READ_SHARES` for a channel that already has a reading setting. */
  read?: boolean;
}

export type XhsHandleMode = "save" | "auto" | "read";

export interface XhsHandleOptions extends XhsReadOptions {
  mode?: XhsHandleMode;
  language?: "zh" | "en";
}

export interface XhsHandleResult {
  shares: SavedXhsShare[];
  reads: XhsReadView[];
  saved: number;
  reply: string;
}

type XhsReader = (url: string) => Promise<XhsReadResult>;

const inFlight = new Map<string, Promise<XhsReadResult>>();

/** Every Xiaohongshu link in a message, in order, after the share boilerplate is removed. */
export function xhsSharesIn(text: string): Share[] {
  return sharesIn(cleanSocialShareText(text)).filter((share) => share.kind === "xiaohongshu");
}

/**
 * The canonical address for one shared note.
 *
 * Tracking and signing parameters are stripped. A short `xhslink.com` link stays the whole identity
 * until a reader resolves it; saving must never invent a note id it has not read.
 */
export function xhsCanonicalUrl(raw: string): string | null {
  if (shareKindOf(raw) !== "xiaohongshu") return null;
  return canonicalShareUrl("xiaohongshu", raw);
}

/** The structured parts of a WeCom `link` card, including a multi-line description. */
export function xhsCardShare(card: { title?: string | null; desc?: string | null; url?: string | null } | null | undefined): XhsCardShare | null {
  if (!card?.url || !card.url.trim() || shareKindOf(card.url.trim()) !== "xiaohongshu") return null;
  const url = card.url.trim();
  const title = card.title?.trim() ? clip(oneLine(card.title), 240) : null;
  const summary = card.desc?.trim() ? clip(card.desc.replace(/\r\n?/g, "\n").trim(), 2000) : null;
  return { url, title, summary, text: [title, summary, url].filter(Boolean).join("\n") };
}

/** What is left of a share once its links are gone; the title line is kept in the shared text. */
function sharedTextOnly(text: string, shares: readonly Share[]): string {
  let rest = cleanSocialShareText(text);
  for (const share of shares) rest = rest.split(share.url).join(" ");
  return rest
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

function remainder(text: string, shares: readonly Share[]): string {
  let rest = cleanSocialShareText(text);
  for (const share of shares) rest = rest.split(share.url).join(" ");
  return rest.replace(/\s+/g, " ").trim();
}

/**
 * A verb that asks for work, not a title the app supplied.
 *
 * Kept narrow on purpose: the Xiaohongshu share preface ends in "快来看吧", and a note title can
 * contain a question word without being a question to VicBot. Only an explicit request at the start
 * of the remainder turns a share back into conversation.
 */
const INSTRUCTION = /^(?:请|please|帮我|帮忙|麻烦|给我|能不能|可以)?\s*(?:总结|概括|阅读|解读|分析|翻译|解释|读一下|读一读|读读|看看这|评价|提取|整理|列出|保存|收藏|下载|搜索|查一下|summari[sz]e|explain|analy[sz]e|translate|read|review|summarise|save|bookmark|download|search)/iu;

/** A message that is a share on its own, not a request to talk about it. */
export function xhsShareMessage(text: string): { shares: Share[]; title: string | null; summary: string } | null {
  // A slash command is an instruction even when its argument is the only link in the message.
  if (/^\s*\//.test(text)) return null;
  const cleaned = cleanSocialShareText(text);
  const shares = xhsSharesIn(cleaned);
  if (!shares.length) return null;
  const rest = remainder(cleaned, shares);
  // The share sheet's own preface often ends in "快来看吧！". It is a title, not a chat line, even
  // though the shared title helper treats a trailing exclamation as commentary to be answered.
  const appPreface = /(?:发布了一篇小红书笔记|分享了一篇小红书笔记|快来看吧)/u.test(rest) && !/[?？]/u.test(rest);
  const lines = cleaned.trim().split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const caption = lines.slice(0, -1);
  const multilineCard = shares.length === 1 && lines.at(-1) === shares[0]?.url &&
    caption.length >= 2 && caption.length <= 12 && caption[0]!.length <= 240 && rest.length <= 2200 &&
    !caption.some(line => INSTRUCTION.test(line) || /https?:\/\/|^(?:你觉得|你怎么看|怎么看|这和|这跟|能否|是否可以|what do you|could you|can you)/iu.test(line));
  if (!isShareOnly(cleaned) && !isShareWithTitle(cleaned) && !appPreface && !multilineCard) return null;
  if (INSTRUCTION.test(rest)) return null;
  return { shares, title: shareTitleFrom(cleaned, shares), summary: sharedTextOnly(cleaned, shares) };
}

function titleFor(saved: SavedXhsShare, current: SavedSource, candidate: string | undefined): string | null {
  if (saved.titleSource === "person") return null;
  const next = candidate?.trim();
  if (!next) return null;
  if (!current.title?.trim()) return clip(oneLine(next), LIBRARY.titleChars);
  // The app's preface is not the note's title. A title the person edited is never replaced.
  if (saved.title && current.title.trim() === saved.title.trim()) return clip(oneLine(next), LIBRARY.titleChars);
  return null;
}

function yearOf(value: string | null | undefined): number | null {
  const year = /(?:^|\D)(\d{4})(?:\D|$)/.exec(value ?? "")?.[1];
  if (!year) return null;
  const n = Number(year);
  return n >= LIBRARY.yearMin && n <= LIBRARY.yearMax ? n : null;
}

function imageUrls(raw: string[] | undefined): string[] {
  const out: string[] = [];
  for (const value of raw ?? []) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || !saveableUrl(url.toString())) continue;
      const normalized = url.toString();
      if (!out.includes(normalized)) out.push(normalized);
    } catch {
      // An unusable image URL does not invalidate the readable note.
    }
    if (out.length >= MAX_IMAGES) break;
  }
  return out;
}

function tagList(existing: string[], incoming: (string | null | undefined)[] | undefined, noteTags: string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of [...existing, ...(incoming ?? []), ...(noteTags ?? [])]) {
    if (typeof raw !== "string") continue;
    const tag = raw.replace(/^#+/, "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!tag || tag.length > LIBRARY.tagChars || out.includes(tag)) continue;
    out.push(tag);
    if (out.length >= LIBRARY.tags) break;
  }
  return out;
}

function evidenceFor(body: string, sourceUrl: string): ArticleEvidence[] {
  const evidence = makeArticleEvidence([{ section: "xhs:body", text: body }], sourceUrl);
  if (evidence.length) return evidence;
  return [{ id: "e1", section: "xhs:body", text: clip(body.trim(), 900), sourceUrl }];
}

/** `reason` is the reader's words, but a URL or a signature in it must not reach a row or a reply. */
function safeReason(reason: string | undefined): string | null {
  if (!reason?.trim()) return null;
  return clip(
    reason
      .replace(/https?:\/\/\S+/gi, "[link]")
      .replace(/\b(?:xsec_token|xsec_source|xsec_time|appuid|apptime|share_id)=\S+/gi, "[redacted]"),
    300,
  );
}

function viewOf(saved: SavedXhsShare, result: XhsReadResult, read: boolean): XhsReadView {
  return {
    status: result.status,
    read,
    noteId: typeof result.noteId === "string" && result.noteId.trim() ? result.noteId.trim().slice(0, 80) : saved.noteId,
    title: result.title?.trim() ? clip(oneLine(result.title), LIBRARY.titleChars) : null,
    author: result.author?.trim() ? clip(oneLine(result.author), LIBRARY.authorChars) : null,
    publishedAt: result.publishedAt?.trim() ? clip(oneLine(result.publishedAt), 100) : null,
    tags: (result.tags ?? []).filter((tag): tag is string => typeof tag === "string").slice(0, LIBRARY.tags),
    images: imageUrls(result.images),
    reason: safeReason(result.reason),
  };
}

/** A pasted card can repeat the link inside its description; never let that copy carry a signature into the note. */
function textWithoutXhsLinks(text: string | null | undefined): string {
  if (!text) return "";
  let out = text.replace(/\r\n?/g, "\n");
  for (const share of sharesIn(out)) {
    if (share.kind === "xiaohongshu") out = out.split(share.url).join(" ");
  }
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

/** Save one share's text and canonical link. No page is opened on this path. */
export function saveXhsShare(
  input: { url: string; title?: string | null; text?: string | null; originDetail?: string | null },
  opts: XhsSaveOptions = {},
): SavedXhsShare {
  if (isXhsErrorPage(input.url)) throw new Error(XHS_ERROR_MESSAGE);
  const canonicalUrl = xhsCanonicalUrl(input.url);
  if (!canonicalUrl) throw new Error("That is not a Xiaohongshu link this product can save.");
  const titleText = textWithoutXhsLinks(input.title);
  const result = saveXiaohongshuShare(
    { url: input.url, title: titleText || null, text: textWithoutXhsLinks(input.text), originDetail: opts.originDetail },
    { note: opts.note, tags: opts.tags, taskId: opts.taskId, actor: opts.actor },
  );
  return {
    item: result.item,
    created: result.created,
    canonicalUrl,
    noteId: xhsNoteIdOf(canonicalUrl),
    title: titleText ? clip(oneLine(titleText), LIBRARY.titleChars) : null,
    summary: textWithoutXhsLinks(input.text),
    titleSource: opts.titleSource ?? "share",
  };
}

/** One saved row as the reader's input; the private signed address is looked up by the reader. */
export function savedXhsShareOf(item: SavedSource): SavedXhsShare {
  const current = db().savedSource(item.id) ?? item;
  const canonicalUrl = canonicalShareUrl("xiaohongshu", current.url) ?? current.url;
  return {
    item: current,
    created: false,
    canonicalUrl,
    noteId: xhsNoteIdOf(canonicalUrl),
    title: current.title?.trim() ? current.title : null,
    summary: current.articleMetadata?.description ?? "",
    titleSource: "share",
  };
}

/** Save every Xiaohongshu link in one message. Returns [] when there is none. */
export function saveXhsShareText(text: string, opts: XhsSaveOptions = {}): SavedXhsShare[] {
  const cleaned = cleanSocialShareText(text);
  const shares = xhsSharesIn(cleaned);
  if (!shares.length) return [];
  const title = opts.title?.trim() ? opts.title : shareTitleFrom(cleaned, shares);
  const summary = opts.summary?.trim() ? opts.summary : sharedTextOnly(cleaned, shares);
  return shares.map((share) => saveXhsShare({ url: share.url, title, text: summary }, opts));
}

/** One read per address at a time; a duplicate share cannot launch two browser sessions. */
function readOnce(url: string, reader: XhsReader | undefined, timeoutMs: number): Promise<XhsReadResult> {
  const canonical = xhsCanonicalUrl(url) ?? url;
  const key = shareDedupeKey("xiaohongshu", canonical);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const bounded = new Promise<XhsReadResult>((resolve) => {
    let settled = false;
    const finish = (result: XhsReadResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      inFlight.delete(key);
      resolve(result);
    };
    const timer = setTimeout(() => finish({
      status: "timeout",
      url,
      reason: `The reader did not finish within ${Math.max(1, Math.round(timeoutMs / 1000))} seconds.`,
    }), Math.max(1, timeoutMs));
    Promise.resolve()
      .then(() => (reader ?? readXhsNote)(url))
      .then((result) => finish(result))
      .catch((error: unknown) => finish({
        status: "error",
        url,
        reason: error instanceof Error ? error.message : String(error),
      }));
  });
  inFlight.set(key, bounded);
  return bounded;
}

function persistRead(saved: SavedXhsShare, result: XhsReadResult, opts: XhsReadOptions): XhsReadView {
  const current = db().savedSource(saved.item.id);
  if (!current || current.url !== saved.item.url || current.articleMemory?.status === "disabled") {
    return viewOf(saved, { status: "unavailable", url: saved.canonicalUrl }, false);
  }
  const mismatched = Boolean(result.noteId && saved.noteId && result.noteId !== saved.noteId);
  let status = result.status;
  const body = (result.body ?? "").replace(/\r\n?/g, "\n").trim().slice(0, MAX_BODY_CHARS);
  if (status === "ok" && !body) status = "partial";
  const view = viewOf(saved, { ...result, status, ...(mismatched ? { reason: "The reader returned a different note than the shared link names." } : {}) }, false);
  if (!mismatched && status === "partial" && !body && view.images.length && !current.articleContentPath) {
    updateArticleSource(current.id, { articleMetadata: {
      title: view.title ?? current.title, accountName: view.author, accountAlias: null, author: view.author,
      description: null, publishedAt: view.publishedAt, coverImage: view.images[0]!, images: view.images,
      articleType: "image", copyright: null, source: "page", affiliations: [],
    }, tags: tagList(current.tags, view.tags, opts.tags) });
  }
  if (mismatched || (status !== "ok" && status !== "partial") || !body) {
    return { ...view, status: mismatched ? "invalid" : status, read: false };
  }

  // A reread that returns no gallery must not erase addresses the note already had: the saved
  // images are still the note's original pictures and remain retrievable by ordinal.
  const images = view.images.length ? view.images : (current.articleMetadata?.images ?? []);
  const evidence = evidenceFor(body, saved.canonicalUrl);
  let artifacts: { textPath: string; htmlPath: string };
  try {
    artifacts = storeArticleContent(current.id, body, "", saved.canonicalUrl);
  } catch (error) {
    return { ...view, status: "error", read: false, reason: safeReason((error as Error).message) };
  }
  const metadata: ArticleMetadata = {
    title: view.title ?? current.articleMetadata?.title ?? current.title,
    accountName: view.author ?? current.articleMetadata?.accountName ?? null,
    accountAlias: current.articleMetadata?.accountAlias ?? null,
    author: view.author ?? current.articleMetadata?.author ?? null,
    description: clip(body.replace(/\s+/g, " ").trim(), 2000) || current.articleMetadata?.description || null,
    publishedAt: view.publishedAt ?? current.articleMetadata?.publishedAt ?? null,
    coverImage: images[0] ?? current.articleMetadata?.coverImage ?? null,
    articleType: images.length && body.length < 80 ? "image" : "text",
    copyright: null,
    source: "page",
    affiliations: current.articleMetadata?.affiliations ?? [],
    ...(images.length ? { images } : {}),
  };
  const title = titleFor(saved, current, view.title ?? undefined);
  const year = current.year ?? yearOf(view.publishedAt);
  const tags = tagList(current.tags, view.tags, opts.tags);
  let updated: SavedSource;
  try {
    updated = updateArticleSource(current.id, {
      articleMetadata: metadata,
      articleEvidence: evidence,
      articleContentPath: artifacts.textPath,
      originDetail: "Shared Xiaohongshu link; the note page was read in the browser",
      ...(title ? { title } : {}),
      ...(view.author ? { authors: [view.author] } : {}),
      ...(year ? { year } : {}),
      tags,
    });
  } catch (error) {
    return { ...view, status: "error", read: false, reason: safeReason((error as Error).message) };
  }
  return {
    ...view,
    status,
    read: true,
    author: updated.articleMetadata?.author ?? view.author,
    publishedAt: updated.articleMetadata?.publishedAt ?? view.publishedAt,
    tags: updated.tags,
    images: updated.articleMetadata?.images ?? images,
  };
}

/** Read one already-saved share, using the private signed address when one was kept. */
export async function readSavedXhsShare(saved: SavedXhsShare, opts: XhsReadOptions = {}): Promise<XhsReadView> {
  if (!xhsPluginView().installed) return viewOf(saved, { status: "error", url: saved.canonicalUrl, reason: "plugin-disabled" }, false);
  if (!resolveContentReading("xiaohongshu").allowed) return viewOf(saved, { status: "error", url: saved.canonicalUrl, reason: "content-reading-disabled" }, false);
  const raw = xhsShareRef(saved.item.url) ?? saved.item.url;
  const result = await readOnce(raw, opts.reader, opts.timeoutMs ?? READ_TIMEOUT_MS);
  return persistRead(saved, result, opts);
}

function displayName(saved: SavedXhsShare): string {
  return clip(oneLine(saved.item.title ?? saved.item.url), 200);
}

/** A row that already holds a page body does not need the same automatic read again. */
export function xhsAlreadyRead(saved: SavedXhsShare): boolean {
  return Boolean(saved.item.articleContentPath && saved.item.articleMetadata?.source === "page");
}

/** A receipt sent before a read starts, so a slow page never looks like a lost message. */
export function xhsReceiptText(saved: SavedXhsShare[], language: "zh" | "en" = "en"): string {
  const name = saved[0] ? displayName(saved[0]) : "Xiaohongshu note";
  return language === "zh" ? `已收藏小红书分享：${name}。正在读取正文…` : `Saved the Xiaohongshu post: ${name}. Reading the page now…`;
}

export function xhsSavedReply(saved: SavedXhsShare[], language: "zh" | "en" = "en", readingDisabled = false): string {
  if (!saved.length) return language === "zh" ? "没有找到小红书链接。" : "No Xiaohongshu link was found.";
  const lines: string[] = [];
  for (const share of saved.slice(0, 5)) {
    const how = share.created ? (language === "zh" ? "已收藏" : "Saved") : (language === "zh" ? "知识库已有，已合并" : "Already in the Library; merged");
    lines.push(`${how}: ${displayName(share)}`);
    lines.push(share.item.url);
  }
  lines.push(
    saved.some((share) => xhsAlreadyRead(share))
      ? (language === "zh" ? "这条分享已有浏览器正文，本次保留原有结构记录。" : "The page was already read; the existing structured record was kept.")
      : readingDisabled
        ? (language === "zh" ? "只保存了分享文字和链接；内容读取已在设置中禁用。" : "Only the shared text and link were saved; content reading is disabled in Settings.")
        : (language === "zh" ? "只保存了分享文字和链接，本次没有读取正文。" : "Only the shared text and link were saved; the page was not read."),
  );
  return lines.join("\n");
}

/** Classify only the reader's evidence. A byline alone is not a paper, and a card is not the body. */
export function xhsNotePreview(share: SavedXhsShare, language: "zh" | "en"): string {
  const source = db().savedSource(share.item.id);
  if (!source || source.articleMetadata?.source !== "page" || source.url !== share.canonicalUrl) return "";
  const record = emptyArticleRecord();
  record.metadata = source.articleMetadata;
  record.evidence = (source.articleEvidence ?? []).filter(e => (e.section === "xhs:body" || e.section.startsWith("xhs:image ")) && e.sourceUrl === source.url);
  if (!record.evidence.length) return "";
  const primary = contentPrimaryOf(source.articleUnderstanding?.contentPrimary) ?? "general";
  const label = language === "zh" ? {
    paper: "论文解读", review: "文献综述", resources: "资源汇总", tutorial: "教程", notice: "通知",
    news: "新闻", lifestyle: "生活", travel: "旅行", opinion: "观点", general: "未分类",
  }[primary] : primary;
  const preview = contentPreview(record, primary, language, source.url)?.replace(/xsec_token\s*=\s*[^\s&]+/gi, "[redacted]");
  const category = language === "zh" ? "内容初判 · " + label : "Content type · " + label;
  return [category, preview].filter(Boolean).join("\n");
}

export function xhsReadReply(saved: SavedXhsShare[], reads: XhsReadView[], language: "zh" | "en" = "en"): string {
  const share = saved[0];
  if (!share) return language === "zh" ? "没有找到小红书链接。" : "No Xiaohongshu link was found.";
  const view = reads[0];
  if (!view) return xhsSavedReply(saved, language);
  const name = clip(oneLine(view.title ?? displayName(share)), 200);
  const zh = language === "zh";
  if (view.reason === "plugin-disabled") return zh ? "已收藏链接。请在「设置 → 连接与扩展 → 其他服务」启用小红书后再读取。" : "Saved the link. Enable Xiaohongshu in Settings → Connections and extensions → Other services to read it.";
  if (view.reason === "content-reading-disabled") return zh ? "已收藏链接。内容读取已在设置中禁用，本次没有读取正文。" : "Saved the link. Content reading is disabled in Settings, so the page was not read.";
  const preview = view.read ? xhsNotePreview(share, language) : "";
  const detail = preview ? `\n${preview}` : "";
  if (view.read && view.status === "ok") {
    return zh
      ? `已收藏并读取正文：${name}${view.author ? `（作者：${view.author}）` : ""}${view.publishedAt ? `（日期：${view.publishedAt}）` : ""}${detail}`
      : `Saved and read the note: ${name}${view.author ? ` (author: ${view.author})` : ""}${view.publishedAt ? ` (date: ${view.publishedAt})` : ""}${detail}`;
  }
  if (view.status === "partial") {
    return view.read
      ? (zh ? `已收藏，读取到部分正文：${name}${detail}` : `Saved the note and read part of the page: ${name}${detail}`)
      : (zh ? `已收藏，但只取得部分页面信息，本次没有添加正文：${name}` : `Saved the note, but only partial page information was available, so no page text was added: ${name}`);
  }
  const reason =
    view.status === "login-required" ? (zh ? "小红书要求登录，本次没有读取正文" : "Xiaohongshu asked for a sign-in, so the page was not read")
      : view.status === "blocked" ? (zh ? "小红书未显示这篇笔记。请在原笔记中重新复制分享链接" : "Xiaohongshu blocked the read, so the page was not read")
        : view.status === "invalid" ? (zh ? "无法确认这条笔记，本次没有添加正文" : "The note could not be confirmed, so no page text was added")
          : view.status === "timeout" ? (zh ? "读取正文超时，本次没有读取正文" : "Reading the page timed out, so it was not read")
            : view.status === "unavailable" ? (zh ? "小红书暂时无法显示这篇笔记。请在原笔记中重新复制分享链接" : "The note was not readable, so the page was not read")
              : (zh ? "读取正文失败，本次没有读取正文" : "Reading the page failed, so it was not read");
  return `${zh ? "已收藏" : "Saved"}: ${name}\n${zh ? "降级说明" : "Degraded"}: ${reason}.`;
}

/** The one entry used by the CLI, the server and a channel that already has a saved share. */
export async function handleXhsShareText(text: string, opts: XhsHandleOptions = {}): Promise<XhsHandleResult> {
  const saved = saveXhsShareText(text, opts);
  if (!saved.length) {
    return {
      shares: [],
      reads: [],
      saved: 0,
      reply: opts.language === "zh" ? "没有找到小红书链接。" : "No Xiaohongshu link was found.",
    };
  }
  const mode = opts.mode ?? "auto";
  const decision = resolveContentReading("xiaohongshu", { channel: { auto: opts.read ?? xhsReadShares(), source: "channel" } });
  const wanted = mode === "read" ? decision.allowed : (mode === "auto" && decision.auto);
  if (!wanted || saved.length !== 1 || (mode === "auto" && saved[0] && xhsAlreadyRead(saved[0]!))) {
    return { shares: saved, reads: [], saved: saved.length, reply: xhsSavedReply(saved, opts.language, !decision.allowed) };
  }
  const read = await readSavedXhsShare(saved[0]!, opts);
  return { shares: saved, reads: [read], saved: saved.length, reply: xhsReadReply(saved, [read], opts.language) };
}
