/**
 * Provenance formatting shared by the local source service and the provider adapter.
 *
 * A library URL can carry a share signature, an access token or a tracking identifier. The tool
 * surface returns the public path and the library id; it never returns the query string. The same
 * rule is applied to URLs that appear inside an excerpt, because a saved page can quote one.
 */

export function safeSourceUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.protocol}//${url.host}${url.pathname || "/"}`;
  } catch {
    return null;
  }
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`）】]+/giu;

export function redactSourceText(text: string): string {
  return text.replace(URL_IN_TEXT, (raw) => safeSourceUrl(raw) ?? "[url removed]");
}
