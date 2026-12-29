import { db } from "../store";

/**
 * The signed address a share arrived with, kept out of the saved row.
 *
 * A Xiaohongshu share can carry an `xsec_token` that the reader needs and that must not appear in a
 * library row, a list, an export, a model prompt or a chat reply. The row keeps the canonical address
 * without tracking parameters; this private record keeps the exact address for the reader only. It is
 * stored separately and deleted by foreign-key cascade when the source is removed.
 */

/** Remember the address exactly as shared. Invalid or non-Xiaohongshu input is ignored. */
export function rememberXhsShareRef(canonicalUrl: string, sharedUrl: string): void {
  let url: URL;
  try {
    url = new URL(sharedUrl.trim());
  } catch {
    return;
  }
  if (!/(^|\.)(?:xhslink\.com|xiaohongshu\.com|rednote\.com)$/i.test(url.hostname.toLowerCase())) return;
  if (url.protocol !== "https:" && url.protocol !== "http:") return;
  const source = db().savedSourceByUrl(canonicalUrl);
  if (!source) return;
  // An unsigned re-share must not replace an existing signed reading address.
  const previous = xhsShareRef(canonicalUrl);
  if (!url.searchParams.has("xsec_token") && previous && new URL(previous).searchParams.has("xsec_token")) return;
  db().db.query("INSERT INTO xhs_reader_refs (source_id, address) VALUES (?, ?) ON CONFLICT(source_id) DO UPDATE SET address=excluded.address").run(source.id, sharedUrl.trim());
}

/** The signed address for one canonical row, or null when only the canonical address is known. */
export function xhsShareRef(canonicalUrl: string): string | null {
  const saved = db().db.query("SELECT address AS url FROM xhs_reader_refs JOIN library ON source_id=library.id WHERE library.url=?").get(canonicalUrl) as { url?: unknown } | null;
  return typeof saved?.url === "string" && saved.url.trim() ? saved.url.trim() : null;
}
