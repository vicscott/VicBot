import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { lookup as dnsLookup } from "node:dns/promises";
import { claimsForAnswer } from "./citations";
import { terms } from "./engine/frame";
import { clip, normalizeUrl } from "./urls";
import type { Check, Task } from "./types";

/**
 * An opt-in retrieval check: fetch the public URLs cited in the final answer and report whether they
 * were reached. It is reachability, not entailment. Term overlap is reported as an advisory lexical
 * signal and never decides the check. Response bodies are never stored.
 */

export const RETRIEVAL = {
  timeoutMs: 10_000,
  maxBytes: 1_000_000,
  maxRedirects: 4,
  maxPages: 12,
  maxTextChars: 400_000,
  /** Below this share of claim terms, the advisory note calls the overlap low. */
  lowTerms: 0.34,
};

export interface FetchedPage {
  /** A reader's success does not imply an observed origin HTTP status. */
  reader?: 'agent-reach' | 'ego-lite';
  url: string;
  finalUrl: string | null;
  status: number | null;
  contentType: string | null;
  bytes: number;
  /** Visible text for text pages; null for binary or unreadable responses. Never persisted. */
  text: string | null;
  /** Optional bounded page title extracted from HTML metadata (<meta citation_title/og:title> or <title>). */
  title?: string | null;
  /** Optional DOI extracted from HTML academic meta tags (citation_doi / dc.identifier). */
  doi?: string | null;
  /** Raw HTML for explicit article reads. Never persisted by a reachability-only check. */
  html?: string | null;
  /** Structured metadata parsed from the HTML head. */
  metadata?: {
    title: string | null;
    authors: string[];
    description: string | null;
    publishedAt: string | null;
    doi: string | null;
    journal: string | null;
    volume: string | null;
    issue: string | null;
    pages: string | null;
  } | null;
  error: string | null;
  /** The URL policy refused before any request was made. */
  blocked: boolean;
}

export interface FetchDeps {
  /** Test seam; production uses the system resolver. */
  lookup?: (host: string) => Promise<{ address: string }[]>;
  /** Test seam; production uses global fetch. */
  request?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  maxBytes?: number;
  /** Fixed catalogue endpoints only. Never follow redirects carrying the query. */
  catalogueJson?: boolean;
  /**
   * Who to say we are. The default names this program honestly; a caller that knows the page is walled
   * to anything but a browser (a WeChat article is) may ask for the browser the page is written for.
   */
  userAgent?: string;
}

const defaultLookup = async (host: string): Promise<{ address: string }[]> => dnsLookup(host, { all: true, verbatim: true });

function privateV4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    ip === '192.0.0.192' || // host-local cloud metadata service
    (a >= 224 && a <= 239) || ip === '255.255.255.255'
  );
}

/** Expand an IPv6 literal to eight hextets, accepting a dotted IPv4 suffix. */
function ipv6Hextets(raw: string): number[] | null {
  let s = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const v4 = dotted[2]!.split(".").map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    s = `${dotted[1]}${(((v4[0]! << 8) | v4[1]!) >>> 0).toString(16)}:${(((v4[2]! << 8) | v4[3]!) >>> 0).toString(16)}`;
  }
  if (!s.includes(":")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves[1] ? halves[1].split(":") : [];
  if (![...head, ...tail].every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  return [...head.map((g) => Number.parseInt(g, 16)), ...Array<number>(fill).fill(0), ...tail.map((g) => Number.parseInt(g, 16))];
}

const v4FromPair = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

// Match equivalent IPv6 spellings, including addresses with a local interface scope.
function addressKey(value: string): string {
  const address = value.trim().replace(/^\[|\]$/g, '').split('%')[0]!;
  return address.includes(':') ? ipv6Hextets(address)?.join(':') ?? '' : address;
}

function protectedIps(): Set<string> {
  const addresses = new Set((process.env.VICBOT_BLOCKED_IPS ?? '').split(/[,\s]+/).filter(Boolean).map(addressKey));
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) addresses.add(addressKey(entry.address));
  }
  return addresses;
}

export function privateAddress(ip: string): boolean {
  const s = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!isIP(s)) return true;
  const protectedSet = protectedIps();
  if (protectedSet.has(addressKey(s))) return true;
  const blockedV4 = (address: string) => privateV4(address) || protectedSet.has(address);
  if (!s.includes(':')) return privateV4(s);
  if (s === "::" || s === "::1") return true;
  const g = ipv6Hextets(s);
  if (!g) return true; // malformed IPv6: fail closed
  const first = g[0]!;
  if ((first & 0xfe00) === 0xfc00 || first >= 0xfe80) return true; // ULA, link/site-local and multicast
  const embedded = v4FromPair(g[6]!, g[7]!);
  const prefix = g.slice(0, 6);
  // IPv4-compatible (::a.b.c.d), IPv4-mapped (::ffff:a.b.c.d), IPv4-translated
  // (::ffff:0:a.b.c.d) and the NAT64 well-known prefix (64:ff9b::/96).
  const compatible = prefix.every((x) => x === 0);
  const mapped = prefix.every((x, i) => (i === 5 ? x === 0xffff : x === 0));
  const translated = prefix.every((x, i) => (i === 4 ? x === 0xffff : x === 0));
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && prefix.slice(2).every((x) => x === 0);
  if (compatible || mapped || translated || nat64) return blockedV4(embedded);
  // Other 64:ff9b subprefixes are local-use NAT64 prefixes, not the global well-known prefix.
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;
  if (g[0] === 0x2002) return blockedV4(v4FromPair(g[1]!, g[2]!)); // 6to4 embeds IPv4 in bits 16-47
  return false;
}

const LOCAL_SUFFIX = /\.(local|internal|lan|home\.arpa|localhost)$/i;
const SPECIAL_HOSTS = new Set(["local", "internal", "lan", "home.arpa", "localhost"]);

/** Special-use names that never point at public content, with or without a leading label. */
export function localHostname(host: string): boolean {
  return SPECIAL_HOSTS.has(host) || LOCAL_SUFFIX.test(host);
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

/**
 * Normalize a URL and refuse anything that is not a public web address on a standard port. Every
 * redirect target must pass through here again. DNS is resolved before the request; a determined
 * rebinding attack between resolution and connection is not fully preventable with the runtime fetch.
 */
export async function assertPublicUrl(raw: string, lookup: (host: string) => Promise<{ address: string }[]> = defaultLookup): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("blocked: not a public http(s) URL");
  }
  if (parsed.username || parsed.password) throw new Error("blocked: credentials in the URL");
  const normalized = normalizeUrl(raw);
  if (!normalized) throw new Error("blocked: not a public http(s) URL");
  const u = new URL(normalized);
  if (u.port !== "" && u.port !== "80" && u.port !== "443") throw new Error("blocked: only ports 80 and 443 are allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || localHostname(host)) throw new Error("blocked: local hostname");
  let addrs: { address: string }[];
  try {
    addrs = isIP(host) ? [{ address: host }] : await withTimeout(lookup(host), 5_000, "blocked: DNS lookup timed out");
  } catch (err) {
    const message = (err as Error).message;
    throw new Error(message.startsWith("blocked:") ? message : `blocked: cannot resolve ${clip(host, 100)}`);
  }
  if (!addrs.length) throw new Error("blocked: host did not resolve");
  // Synthetic IPs are usable unless they belong to the host or the user's deny list.
  for (const a of addrs) if (privateAddress(a.address)) throw new Error("blocked: address is private, loopback or link-local");
  return u;
}

const codePoint = (n: number): string => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");

/** Fold a small set of HTML entities; page text is for term overlap only, never displayed. */
export function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => codePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => codePoint(Number(d)))
    .replace(/\s+/g, " ")
    .trim();
}

const READABLE = /^(text\/html|application\/xhtml\+xml|text\/plain|text\/markdown)\b/i;
const TEXT_ANY = /^text\/[a-z0-9.+-]+\b/i;

function metaAttr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

/** Extract bounded title and DOI from HTML head metadata without storing raw markup. */
export function extractHtmlMeta(html: string): { title: string | null; doi: string | null } {
  return { title: extractHtmlMetadata(html).title, doi: extractHtmlMetadata(html).doi };
}

/** Academic and article metadata from one bounded head scan, without executing page scripts. */
export function extractHtmlMetadata(html: string): NonNullable<FetchedPage["metadata"]> {
  const head = html.slice(0, 80_000);
  let citationTitle: string | null = null;
  let ogTitle: string | null = null;
  let doi: string | null = null;
  let description: string | null = null;
  let publishedAt: string | null = null;
  let journal: string | null = null;
  let volume: string | null = null;
  let issue: string | null = null;
  let pages: string | null = null;
  const citationAuthors = new Set<string>();
  for (const m of head.matchAll(/<meta\b[^>]{1,1000}>/gi)) {
    const tag = m[0];
    const key = (metaAttr(tag, "name") ?? metaAttr(tag, "property") ?? "").trim().toLowerCase();
    const content = metaAttr(tag, "content")?.trim();
    if (!key || !content) continue;
    if (!citationTitle && (key === "citation_title" || key === "dc.title" || key === "dcterms.title")) {
      citationTitle = clip(htmlToText(content), 300) || null;
    } else if (!ogTitle && (key === "og:title" || key === "twitter:title")) {
      ogTitle = clip(htmlToText(content), 300) || null;
    } else if (!doi && (key === "citation_doi" || key === "prism.doi" || key === "dc.identifier" || key === "dc.identifier.doi")) {
      const dm = /(10\.\d{4,9}\/[^\s"'<>]+)/i.exec(content);
      if (dm) doi = dm[1]!.replace(/[.,;:]+$/, "").toLowerCase();
    } else if (key === "citation_author" || key === "dc.creator" || key === "dc.contributor.author" || key === "byl") {
      const author = clip(htmlToText(content), 200);
      if (author) citationAuthors.add(author);
    } else if (!description && ["description", "og:description", "twitter:description", "dc.description"].includes(key)) {
      description = clip(htmlToText(content), 2000) || null;
    } else if (!publishedAt && ["citation_publication_date", "citation_date", "article:published_time", "date", "dc.date", "dcterms.date", "pubdate", "publishdate"].includes(key)) {
      publishedAt = clip(htmlToText(content), 100) || null;
    } else if (!journal && ["citation_journal_title", "dc.source", "dcterms.journal"].includes(key)) {
      journal = clip(htmlToText(content), 300) || null;
    } else if (!volume && key === "citation_volume") {
      volume = clip(htmlToText(content), 50) || null;
    } else if (!issue && key === "citation_issue") {
      issue = clip(htmlToText(content), 50) || null;
    } else if (!pages && ["citation_firstpage", "citation_lastpage", "citation_pages"].includes(key)) {
      pages = clip(htmlToText(content), 100) || null;
    }
  }
  let pageTitle: string | null = null;
  const tm = /<title\b[^>]*>([\s\S]{1,1000}?)<\/title>/i.exec(head);
  if (tm) pageTitle = clip(htmlToText(tm[1]!), 300) || null;
  return {
    title: citationTitle ?? ogTitle ?? pageTitle,
    doi,
    authors: [...citationAuthors],
    description,
    publishedAt,
    journal,
    volume,
    issue,
    pages,
  };
}

export async function readCapped(res: Response, maxBytes: number): Promise<{ bytes: number; text: string }> {
  const reader = res.body?.getReader();
  if (!reader) return { bytes: 0, text: "" };
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const room = maxBytes - bytes;
    if (room <= 0) {
      await reader.cancel();
      break;
    }
    const piece = value.length > room ? value.slice(0, room) : value;
    chunks.push(piece);
    bytes += piece.length;
    if (piece.length < value.length) {
      await reader.cancel();
      break;
    }
  }
  const joined = new Uint8Array(bytes);
  let at = 0;
  for (const c of chunks) {
    joined.set(c, at);
    at += c.length;
  }
  return { bytes, text: new TextDecoder().decode(joined) };
}

/** Fetch one public page with manual redirects, a hard timeout and a byte cap. It never stores the body. */
export async function fetchPage(raw: string, deps: FetchDeps = {}): Promise<FetchedPage> {
  const request = deps.request ?? ((url: string, init: RequestInit) => fetch(url, init));
  const lookup = deps.lookup ?? defaultLookup;
  const timeoutMs = deps.timeoutMs ?? RETRIEVAL.timeoutMs;
  const maxBytes = deps.maxBytes ?? RETRIEVAL.maxBytes;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let current = raw;
  try {
    for (let hop = 0; hop <= RETRIEVAL.maxRedirects; hop++) {
      let u: URL;
      try {
        u = await assertPublicUrl(current, lookup);
      } catch (err) {
        return { url: raw, finalUrl: null, status: null, contentType: null, bytes: 0, text: null, error: (err as Error).message, blocked: true };
      }
      let res: Response;
      try {
        res = await request(u.toString(), {
          redirect: deps.catalogueJson ? 'error' : 'manual',
          signal: controller.signal,
          headers: { "user-agent": deps.userAgent ?? "VicBot/1.0 (local research check)", accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1" },
        });
      } catch (err) {
        const aborted = controller.signal.aborted;
        return {
          url: raw,
          finalUrl: u.toString(),
          status: null,
          contentType: null,
          bytes: 0,
          text: null,
          error: aborted ? `timed out after ${Math.round(timeoutMs / 1000)}s` : `request failed: ${clip((err as Error).message, 200)}`,
          blocked: false,
        };
      }
      const status = res.status;
      const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() || null;
      if (status >= 300 && status < 400) {
        if (deps.catalogueJson) return { url: raw, finalUrl: null, status, contentType, bytes: 0, text: null, error: 'catalogue redirected', blocked: true };
        const location = res.headers.get("location");
        if (!location) return { url: raw, finalUrl: u.toString(), status, contentType, bytes: 0, text: null, error: `HTTP ${status} without a Location header`, blocked: false };
        if (hop === RETRIEVAL.maxRedirects) return { url: raw, finalUrl: u.toString(), status, contentType, bytes: 0, text: null, error: "too many redirects", blocked: false };
        current = new URL(location, u).toString();
        continue;
      }
      if (status < 200 || status >= 300) {
        return { url: raw, finalUrl: u.toString(), status, contentType, bytes: 0, text: null, error: `HTTP ${status}`, blocked: false };
      }
      const readable = deps.catalogueJson ? contentType === 'application/json' : contentType && (READABLE.test(contentType) || TEXT_ANY.test(contentType));
      if (!readable) {
        return { url: raw, finalUrl: u.toString(), status, contentType, bytes: 0, text: null, error: null, blocked: false };
      }
      const body = await readCapped(res, maxBytes);
      const isHtml = contentType?.includes('html');
      const metadata = isHtml ? extractHtmlMetadata(body.text) : null;
      const text = (deps.catalogueJson ? body.text : isHtml ? htmlToText(body.text) : body.text.replace(/\s+/g, ' ').trim()).slice(0, RETRIEVAL.maxTextChars);
      return {
        url: raw,
        finalUrl: u.toString(),
        status,
        contentType,
        bytes: body.bytes,
        text,
        ...(isHtml ? { html: body.text, metadata } : {}),
        ...(metadata?.title ? { title: metadata.title } : {}),
        ...(metadata?.doi ? { doi: metadata.doi } : {}),
        error: null,
        blocked: false,
      };
    }
    return { url: raw, finalUrl: null, status: null, contentType: null, bytes: 0, text: null, error: "too many redirects", blocked: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Lexical overlap between a claim's distinctive terms and a page; null when the claim has no terms. */
export function termOverlap(claim: string, pageText: string): { share: number; matched: string[]; total: number } {
  const clean = claim
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/\[\^?\d+\]/g, " ");
  const want = [...terms(clean)].slice(0, 24);
  if (!want.length) return { share: 0, matched: [], total: 0 };
  const hay = pageText.toLowerCase();
  const matched = want.filter((t) => hay.includes(t) || hay.includes(`${t}s`));
  return { share: matched.length / want.length, matched, total: want.length };
}

export type PageFetcher = (url: string) => Promise<FetchedPage>;

function pageFor(url: string, err: Error): FetchedPage {
  return { url, finalUrl: null, status: null, contentType: null, bytes: 0, text: null, error: clip(err.message, 200), blocked: false };
}

/**
 * The check itself. A page counts when it returned a 2xx response, regardless of whether its text was
 * readable. Term overlap is reported but never changes pass/fail.
 */
export async function retrievalCheck(task: Pick<Task, "id" | "result">, check: Extract<Check, { kind: "retrieval" }>, fetcher: PageFetcher = fetchPage): Promise<{ ok: boolean; detail: string }> {
  const found = claimsForAnswer(task.result ?? "", task.id);
  const claimsByUrl = new Map<string, string[]>();
  for (const claim of found.claims) {
    for (const url of claim.sources) {
      const list = claimsByUrl.get(url) ?? [];
      if (!list.includes(claim.text)) list.push(claim.text);
      claimsByUrl.set(url, list);
    }
  }
  const urls = [...claimsByUrl.keys()];
  if (!urls.length) return { ok: false, detail: "no cited URLs were found in the final answer, so there is nothing to retrieve" };
  const maxPages = Math.min(RETRIEVAL.maxPages, Math.max(1, check.maxPages ?? 8));
  const checked = urls.slice(0, maxPages);
  const pages = await Promise.all(
    checked.map(async (url) => {
      try {
        return await fetcher(url);
      } catch (err) {
        return pageFor(url, err as Error);
      }
    }),
  );
  const reached = pages.filter((p) => p.status !== null && p.status >= 200 && p.status < 300);
  const pct = Math.round((reached.length / checked.length) * 100);
  const min = Math.round(check.minCoverage * 100);
  const failures = pages.filter((p) => !(p.status !== null && p.status >= 200 && p.status < 300));
  const readable = pages.filter((p) => p.text !== null);
  let compared = 0;
  let low = 0;
  for (const page of readable) {
    const shares = (claimsByUrl.get(page.url) ?? [])
      .map((claim) => termOverlap(claim, page.text!))
      .filter((o) => o.total > 0)
      .map((o) => o.share);
    if (!shares.length) continue;
    compared += 1;
    if (Math.max(...shares) < RETRIEVAL.lowTerms) low += 1;
  }
  const notes = [
    `${reached.length}/${checked.length} cited page(s) returned a 2xx response (${pct}%${min ? ` vs ${min}% minimum` : ""})`,
    `retrieval only, not entailment`,
    urls.length > checked.length ? `checked the first ${checked.length} of ${urls.length} cited URLs` : "",
    failures.length
      ? `failed: ${failures
          .slice(0, 3)
          .map((p) => `${clip(p.url, 120)} (${p.error ?? (p.status ? `HTTP ${p.status}` : "no response")})`)
          .join("; ")}${failures.length > 3 ? `; and ${failures.length - 3} more` : ""}`
      : "",
    readable.length
      ? compared
        ? low
          ? `lexical overlap with the claim was low (<${Math.round(RETRIEVAL.lowTerms * 100)}%) on ${low} of ${compared} readable page(s); that is a review signal, not proof`
          : `lexical overlap was at least ${Math.round(RETRIEVAL.lowTerms * 100)}% on all ${compared} readable page(s); this is not proof of support`
        : "readable pages had no distinctive claim terms to compare"
      : "no readable text pages; only reachability was checked",
  ].filter(Boolean);
  return { ok: reached.length / checked.length + 1e-9 >= check.minCoverage, detail: notes.join("; ") };
}
