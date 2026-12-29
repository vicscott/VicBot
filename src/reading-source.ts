import { shareKindOf, sharesIn } from "./share-intake";
import { canonicalShareUrl, shareDedupeKey } from "./social/links";
import { canonicalWechatArticleUrl } from "./wechat-identity";
import { normalizeUrl } from "./urls";
import type { SavedSource, Task } from "./types";

/**
 * The source kinds one reading task can carry.
 *
 * This is the classification every door uses before a reading task exists: the shared link is
 * reduced to the address the library will file and the kind the preparation step knows how to read.
 * It decides routing only. Fetching stays with the source's own reader — the WeChat page reader,
 * the Xiaohongshu plugin, the X API, the public page/PDF reader — so this module never opens a URL.
 */
export type ReadingSourceKind = "wechat-article" | "xiaohongshu" | "x" | "web" | "pdf";

const KINDS: readonly ReadingSourceKind[] = ["wechat-article", "xiaohongshu", "x", "web", "pdf"];

function webUrl(raw: string | null | undefined): URL | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function isPdfPath(url: URL): boolean {
  return /\.pdf$/i.test(url.pathname);
}

/** What kind of source a shared or typed address is, or null when it is not a public web address. */
export function readingSourceKindOf(raw: string | null | undefined): ReadingSourceKind | null {
  const url = webUrl(raw);
  if (!url) return null;
  const share = shareKindOf(url.toString());
  if (share === "wechat-article" || share === "xiaohongshu" || share === "x") return share;
  return isPdfPath(url) ? "pdf" : "web";
}

/**
 * The address a reading task and its library row use.
 *
 * A signed Xiaohongshu or tracking X address never becomes the task's address: the social canonical
 * form is what the row, the task and every reply carry. The original signed address stays in the
 * private reader reference the social save path already keeps.
 */
export function readingSourceUrl(kind: ReadingSourceKind, raw: string): string {
  if (kind === "wechat-article") return canonicalWechatArticleUrl(raw) ?? raw.trim();
  if (kind === "xiaohongshu" || kind === "x") return canonicalShareUrl(kind, raw) ?? raw.trim();
  return normalizeUrl(raw) ?? raw.trim();
}

/** The stable identity used to reuse an in-flight or completed reading task. */
export function readingSourceKey(kind: ReadingSourceKind, raw: string): string {
  if (kind === "xiaohongshu" || kind === "x") return shareDedupeKey(kind, raw);
  return `${kind}:${readingSourceUrl(kind, raw)}`;
}

export function isReadingSourceKind(value: string | null | undefined): value is ReadingSourceKind {
  return !!value && (KINDS as readonly string[]).includes(value);
}

/** The declared kind, or the kind the task's address implies for tasks created before it was recorded. */
export function readingKindOfTask(task: Pick<Task, "meta"> | null | undefined): ReadingSourceKind | null {
  if (!task) return null;
  if (isReadingSourceKind(task.meta.readingSourceKind)) return task.meta.readingSourceKind;
  return readingSourceKindOf(task.meta.articleUrl ?? task.meta.readingSourceUrl ?? "");
}

export function readingKindOfSource(source: Pick<SavedSource, "url" | "articleUrl"> | null | undefined): ReadingSourceKind | null {
  if (!source) return null;
  return readingSourceKindOf(source.articleUrl ?? source.url);
}

/** A human label for progress and reports; never used to decide what the source contains. */
export function readingSourceLabel(kind: ReadingSourceKind, language: "zh" | "en"): string {
  const zh = language === "zh";
  switch (kind) {
    case "wechat-article": return zh ? "公众号文章" : "WeChat article";
    case "xiaohongshu": return zh ? "小红书笔记" : "Xiaohongshu note";
    case "x": return zh ? "X 帖子" : "X post";
    case "pdf": return "PDF";
    case "web": return zh ? "网页" : "web page";
  }
}

/**
 * Replace every private share address in a person's message with the canonical one before the text
 * is stored on a task. A reading task keeps what the person asked for, not a signature.
 */
export function publicReadingText(text: string): string {
  let out = text;
  for (const share of sharesIn(text)) {
    if (share.kind !== "xiaohongshu" && share.kind !== "x") continue;
    const safe = readingSourceUrl(share.kind, share.url);
    if (safe && safe !== share.url) out = out.split(share.url).join(safe);
  }
  return out.replace(/xsec_token\s*=\s*[^\s&]+/giu, "xsec_token=[redacted]").slice(0, 4000);
}
