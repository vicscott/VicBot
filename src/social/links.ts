import type { ShareKind } from "../share-intake";
import { normalizeUrl } from "../urls";
import { xPostIdOf, xPostUrl } from "../x";

/**
 * The addresses a shared social link can be written as, reduced to one.
 *
 * A person forwards what their app gives them. The same Xiaohongshu note arrives as
 * `xhslink.com/a/XXXX` on one phone and `xiaohongshu.com/explore/<id>?xsec_token=…` on another, and
 * the same X post as `twitter.com/<user>/status/<id>?s=20&t=…`, `mobile.x.com/…` or `x.com/…`. The
 * library dedupes by URL, so "the same post" has to become the same string before it is saved, or
 * the person ends up with three rows for one note.
 *
 * Nothing here fetches anything. A short link is never expanded, so a `xhslink.com` address is the
 * whole identity available for that note: two short links are assumed to be two notes, because
 * proving otherwise would mean opening the page, and this path never opens a Xiaohongshu page.
 */

const XHS_HOST = /^(?:www\.)?(?:xiaohongshu|rednote)\.com$/i;
export const XHS_ERROR_MESSAGE = "这是小红书的错误页面，未读取或收藏。请在小红书 App 里打开原笔记，点「分享 → 复制链接」后重新发送。";
export function isXhsErrorPage(raw: string): boolean {
  try {
    const url = new URL(raw);
    return XHS_HOST.test(url.hostname) && /^\/404(?:\/|$)/.test(url.pathname);
  } catch { return false; }
}
const XHS_SHORT_HOST = /^(?:www\.)?xhslink\.com$/i;
const XHS_NOTE_PATH = /^\/(?:explore|discovery\/item|note)\/([A-Za-z0-9]{8,64})(?:\/|$)/;

/**
 * Query parameters that only describe where a link was copied from.
 *
 * These are stripped before the address is compared or stored. Everything else is kept: a
 * Xiaohongshu share can put the real address in the query, and a guess about which parameter
 * "looks like tracking" is how a saved link stops opening.
 */
const TRACKING = new Set([
  "s", "t", "ref_src", "ref_url", "src", "fbclid", "gclid", "igshid", "mc_cid", "mc_eid", "si",
  "xsec_token", "xsec_source", "xsec_time", "appuid", "apptime", "share_id", "share_from", "share_from_user_hidden",
]);

/** The note id in a full Xiaohongshu address, or null for a short link and anything else. */
export function xhsNoteIdOf(ref: string): string | null {
  let url: URL;
  try {
    url = new URL(ref.trim());
  } catch {
    return null;
  }
  if (!XHS_HOST.test(url.hostname.toLowerCase())) return null;
  const id = XHS_NOTE_PATH.exec(url.pathname)?.[1];
  if (id) return id;
  const fromQuery = url.searchParams.get("noteId") ?? url.searchParams.get("note_id");
  return fromQuery && /^[A-Za-z0-9]{8,64}$/.test(fromQuery) ? fromQuery : null;
}

/** The one address for a note whose id is known. A short link never gets one. */
export function xhsNoteUrl(id: string): string {
  return `https://www.xiaohongshu.com/explore/${id}`;
}

/**
 * A shared link in the form this product stores and compares, or null when it is not a web address.
 *
 * For X the username is preserved as the sharer wrote it. It is a label on the link, not the
 * attribution: attribution comes from reading the post (`xReadPost`), which is why a saved X row
 * is keyed by the status id and its address is rebuilt from the API's author.
 */
export function canonicalShareUrl(kind: ShareKind, raw: string): string | null {
  const normalized = normalizeUrl(raw.trim());
  if (!normalized) return null;
  const url = new URL(normalized);
  for (const key of [...url.searchParams.keys()]) if (TRACKING.has(key.toLowerCase())) url.searchParams.delete(key);
  if (kind === "x") {
    const id = xPostIdOf(normalized);
    if (!id) return url.toString();
    const user = /^\/([A-Za-z0-9_]{1,15})\/status(?:es)?\/\d+/.exec(url.pathname)?.[1];
    return xPostUrl(id, user && !/^(?:i|web)$/i.test(user) ? user : null);
  }
  if (kind === "xiaohongshu") {
    if (isXhsErrorPage(raw)) return null;
    const id = xhsNoteIdOf(normalized);
    if (id) return xhsNoteUrl(id);
    if (XHS_SHORT_HOST.test(url.hostname.toLowerCase())) return url.toString();
  }
  return url.toString();
}

/**
 * The comparison key for one shared link.
 *
 * An id is the identity when the address carries one, so `twitter.com/a/status/1` and
 * `x.com/b/status/1` collide as they should. A short Xiaohongshu link has no id until it is
 * resolved, so its own address is the key — and it is not equated with a full link that may or may
 * not be the same note.
 */
export function shareDedupeKey(kind: ShareKind, raw: string): string {
  if (kind === "x") {
    const id = xPostIdOf(raw);
    if (id) return `x:${id}`;
  }
  if (kind === "xiaohongshu") {
    const id = xhsNoteIdOf(raw);
    if (id) return `xhs:${id}`;
  }
  return `${kind}:${canonicalShareUrl(kind, raw) ?? raw.trim()}`;
}
