import { scanUrls } from "./urls";
import { isWechatArticleUrl } from "./wechat-article";

/**
 * The shared vocabulary for a forwarded social link.
 *
 * Every channel — the official-account bridge, WeCom customer service, Telegram, the mail and X
 * connectors — receives the same paste: a title line, some commentary, a `xhslink.com` / `mp.weixin.qq.com` /
 * `x.com` URL, and a boilerplate tail ("复制本条信息…"). Before this module that knowledge lived inside the
 * customer-service bridge, so the same paste behaved differently depending on which door it came through:
 * Telegram kept the boilerplate in the note, and nothing but WeCom customer service recognised a Xiaohongshu
 * card at all. Nothing here does I/O: a channel decides what to do with the answer, this only parses.
 */

/** What a pasted link is, in the terms the rest of the product already uses. */
export type ShareKind = "wechat-article" | "xiaohongshu" | "x" | "other";

export interface Share {
  kind: ShareKind;
  url: string;
}

/**
 * The share-preface templates the apps append when you copy a note.
 *
 * They are noise in the record: the note should read like what the person sent, not like what Xiaohongshu
 * wanted to advertise. The URL and the commentary beside them are kept.
 */
const BOILERPLATE = [
  /复制本条信息[，,]?\s*打开【小红书】App查看精彩内容[！!]?/gi,
  /复制后打开【?小红书】?查看(?:笔记|精彩内容)?[！!]?/gi,
  /打开小红书App查看精彩内容[！!]?/gi,
];

const XHS_HOST = /(^|\.)(?:xhslink\.com|xiaohongshu\.com|rednote\.com)$/i;
const X_HOST = /(^|\.)(?:x\.com|twitter\.com|t\.co)$/i;

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** True when the text carries one of the "copy this and open the app" tails. */
export function hasShareBoilerplate(text: string): boolean {
  return BOILERPLATE.some((re) => {
    // `test` on a global regex keeps state, so ask a fresh copy each time.
    return new RegExp(re.source, re.flags).test(text);
  });
}

/**
 * Strips share boilerplate and collapses the blank lines it leaves behind.
 *
 * Kept byte-compatible with the customer-service bridge's original implementation: channels switch over
 * one at a time, and a note must not change shape because it arrived on a different day.
 */
export function cleanSocialShareText(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n").trim();
  for (const re of BOILERPLATE) text = text.replace(re, "");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

/** Classifies one absolute URL, or `null` when it is not a URL this product knows. */
export function shareKindOf(url: string): ShareKind | null {
  const host = hostOf(url);
  if (!host) return null;
  if (isWechatArticleUrl(url)) return "wechat-article";
  if (XHS_HOST.test(host)) return "xiaohongshu";
  if (X_HOST.test(host)) return "x";
  return "other";
}

/**
 * Every share in one message, in the order it appeared, without duplicates.
 *
 * A truncated candidate ("…") is dropped: an address we only half saw cannot be fetched, and pretending it
 * was the share would save the wrong thing.
 */
export function sharesIn(text: string): Share[] {
  const seen = new Set<string>();
  const out: Share[] = [];
  for (const candidate of scanUrls(text)) {
    if (candidate.partial) continue;
    const url = candidate.url.trim();
    if (!url || seen.has(url)) continue;
    const kind = shareKindOf(url);
    if (!kind) continue;
    seen.add(url);
    out.push({ kind, url });
  }
  return out;
}

/** What is left of a paste once its links are gone. */
function remainder(text: string, shares: readonly Share[]): string {
  let rest = cleanSocialShareText(text);
  for (const share of shares) rest = rest.split(share.url).join(" ");
  return rest
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * A message that is nothing but links.
 *
 * Used where a channel needs to be certain: "only this link arrived" means there is nothing to answer.
 */
export function isShareOnly(text: string): boolean {
  const shares = sharesIn(text);
  if (!shares.length) return false;
  // A paste may wrap a URL in punctuation or markdown; what remains must still read as nothing.
  return remainder(text, shares).replace(/[\s,，。、;；:：\-–—_*`~()（）[\]【】<>"'“”‘’|/\\]/gu, "") === "";
}

/**
 * A share, with the title the app put above it.
 *
 * This is what a forwarded note actually looks like: one short title line, the link, and the copy-this tail.
 * A line that asks something or reads as commentary is not a title — that message gets answered, not filed.
 */
export function isShareWithTitle(text: string): boolean {
  const shares = sharesIn(text);
  if (!shares.length) return false;
  const rest = remainder(text, shares);
  if (!rest) return true;
  if (isShareOnly(text)) return true;
  const lines = rest.split("\n").filter(Boolean);
  if (lines.length > 1) return false;
  const line = lines[0]!;
  if (/[?？!！]\s*$/u.test(line)) return false;
  if (/[。；;]/u.test(line) && line.length > 60) return false;
  return line.length <= 120;
}

/**
 * The title a share came with, if it has one.
 *
 * The first line that is not a link and not boilerplate. Channels show it while the page is being read; the
 * record itself still takes its title from the page, never from here.
 */
export function shareTitleFrom(text: string, shares: readonly Share[] = sharesIn(text)): string | null {
  const cleaned = cleanSocialShareText(text);
  const lines = cleaned.split("\n").map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    if (shares.some((share) => line.includes(share.url))) continue;
    if (/^https?:\/\//i.test(line)) continue;
    return line.slice(0, 200);
  }
  return null;
}
