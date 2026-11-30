/**
 * Web URL extraction shared by the source ledger and claim citations. Dependency-free so the two
 * readers can use it without importing each other.
 */

export const TITLE_CHARS = 200;
export const EXCERPT_CHARS = 280;

const LINK = /\[([^\]\n]{1,300})\]\(\s*(https?:\/\/[^\s)]+)\s*\)/g;
// CJK punctuation is not whitespace, so a URL pasted into Chinese text must stop there explicitly.
const BARE = /https?:\/\/[^\s<>"'`\]。，；：！？、（）【】「」]+/g;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1"]);

export const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
export const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Remove the punctuation a sentence or markdown wrapper leaves on a bare URL. */
export function trimUrl(raw: string): { url: string; partial: boolean } {
  let s = raw;
  let partial = false;
  if (s.endsWith("…")) {
    partial = true;
    s = s.slice(0, -1);
  }
  for (;;) {
    const before = s;
    s = s.replace(/[.,;:!?。，；：！？]+$/, "").replace(/\*+$/, "").replace(/~+$/, "");
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]] as const) {
      if (s.endsWith(close) && s.split(open).length < s.split(close).length) s = s.slice(0, -1);
    }
    if (s === before) break;
  }
  return { url: s, partial };
}

/** Lowercase the host, drop the fragment and credentials, and refuse anything that is not the web. */
export function normalizeUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.startsWith("127.") || LOOPBACK.has(host)) return null;
  u.hostname = host;
  u.username = "";
  u.password = "";
  u.hash = "";
  if (u.pathname === "") u.pathname = "/";
  return u.toString();
}

export interface Candidate {
  url: string;
  title: string | null;
  partial: boolean;
  excerpt: string;
}

function excerptAt(text: string, at: number, len: number): string {
  const start = Math.max(0, at - 100);
  const end = Math.min(text.length, at + len + 140);
  return clip(oneLine(text.slice(start, end)), EXCERPT_CHARS);
}

/** Markdown links first (they carry a title), then bare URLs with the link spans blanked out. */
export function scanUrls(text: string): Candidate[] {
  if (!text) return [];
  const out: Candidate[] = [];
  const masked = text.split("");
  for (const m of text.matchAll(LINK)) {
    const at = m.index ?? 0;
    const label = clip(oneLine(m[1] ?? ""), TITLE_CHARS);
    const { url, partial } = trimUrl(m[2]!);
    out.push({ url, title: label || null, partial, excerpt: excerptAt(text, at, m[0].length) });
    for (let i = at; i < at + m[0].length; i++) masked[i] = " ";
  }
  const rest = masked.join("");
  for (const m of rest.matchAll(BARE)) {
    const { url, partial } = trimUrl(m[0]);
    out.push({ url, title: null, partial, excerpt: excerptAt(text, m.index ?? 0, m[0].length) });
  }
  return out;
}
