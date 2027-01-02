import { assertPublicUrl, htmlToText } from "./retrieval";
import type { PaperCandidate, PaperLookupParsed, PaperLookupResult, PaperProvider } from "./types";
import { clip, normalizeUrl } from "./urls";

/**
 * Paper lookup for the saved-source library.
 *
 * A DOI or URL is an identifier and resolves to one candidate. A title, author, keyword phrase or
 * topic is a search:
 * the result is always a small set of metadata candidates, never an automatic save or a claim that a
 * paper is the one the person meant. The daemon is the only caller of the fixed OpenAlex and Crossref
 * endpoints; the raw query is sent in a POST body, is not written to the ledger, and is kept in the
 * short-lived cache only as a hash. Provider fields are untrusted data and are reduced to bounded
 * one-line text before they leave this module.
 *
 * OpenAlex is preferred because its title and author filters are materially better than Crossref's
 * bibliographic search. PubMed's E-utilities are the fallback for a search with no usable OpenAlex
 * result, and Crossref confirms a DOI record.
 */

export const LOOKUP = {
  timeoutMs: 8_000,
  maxBytes: 512_000,
  maxCandidates: 3,
  maxQueryChars: 500,
  maxTitleChars: 300,
  maxAuthorChars: 200,
  maxAuthors: 50,
  maxVenueChars: 300,
  maxDoiChars: 300,
  cacheMs: 5 * 60_000,
  cacheEntries: 50,
};

export interface LookupDeps {
  /** Test seam; production uses global fetch. */
  request?: (url: string, init: RequestInit) => Promise<Response>;
  /** Test seam for the DNS check used by assertPublicUrl. */
  lookupHost?: (host: string) => Promise<{ address: string }[]>;
  now?: () => number;
  openAlexKey?: string;
}

const OPENALEX = "https://api.openalex.org/works";
const CROSSREF = "https://api.crossref.org/works";
const PUBMED_SEARCH = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi";
const PUBMED_SUMMARY = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi";
const ALLOWED_HOSTS = new Set(["api.openalex.org", "api.crossref.org", "eutils.ncbi.nlm.nih.gov", "export.arxiv.org"]);
const OPENALEX_SELECT = "id,doi,title,publication_year,authorships,primary_location,type,cited_by_count";
const CONTROL = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁯﻿]+/g;
const DOI_RE = /(10\.\d{4,9}\/[^\s"'<>]+)/i;
const ARXIV_RE = /(?:arxiv:\s*|arxiv\.org\/(?:abs|pdf)\/)([a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/i;
const YEAR = "(1[5-9]\\d{2}|20\\d{2}|21\\d{2})";

/**
 * Journal abbreviations people actually type. Multi-word aliases are matched before one-word
 * aliases, and only at the end of the query, so a title that merely mentions a journal is not
 * stripped by accident.
 */
const JOURNALS: ReadonlyArray<readonly [string, string]> = [
  ["new england journal of medicine", "New England Journal of Medicine"],
  ["n engl j med", "New England Journal of Medicine"],
  ["nejm", "New England Journal of Medicine"],
  ["journal of clinical oncology", "Journal of Clinical Oncology"],
  ["j clin oncol", "Journal of Clinical Oncology"],
  ["jco", "Journal of Clinical Oncology"],
  ["jama oncology", "JAMA Oncology"],
  ["jama oncol", "JAMA Oncology"],
  ["jama", "JAMA"],
  ["lancet oncology", "The Lancet Oncology"],
  ["lancet oncol", "The Lancet Oncology"],
  ["the lancet", "The Lancet"],
  ["lancet", "The Lancet"],
  ["annals of surgery", "Annals of Surgery"],
  ["ann surg", "Annals of Surgery"],
  ["british journal of surgery", "British Journal of Surgery"],
  ["br j surg", "British Journal of Surgery"],
  ["clinical cancer research", "Clinical Cancer Research"],
  ["clin cancer res", "Clinical Cancer Research"],
  ["cancer discovery", "Cancer Discovery"],
  ["cancer discov", "Cancer Discovery"],
  ["nature medicine", "Nature Medicine"],
  ["nat med", "Nature Medicine"],
  ["sci transl med", "Science Translational Medicine"],
  ["science translational medicine", "Science Translational Medicine"],
  ["journal of the national cancer institute", "Journal of the National Cancer Institute"],
  ["j natl cancer inst", "Journal of the National Cancer Institute"],
  ["jnci", "Journal of the National Cancer Institute"],
  ["ca cancer j clin", "CA: A Cancer Journal for Clinicians"],
  ["ca: a cancer journal for clinicians", "CA: A Cancer Journal for Clinicians"],
  ["european journal of cancer", "European Journal of Cancer"],
  ["eur j cancer", "European Journal of Cancer"],
  ["bmj", "BMJ"],
  ["gut", "Gut"],
  ["radiology", "Radiology"],
];
const JOURNAL_ALIASES: ReadonlyArray<readonly [string, string]> = [...JOURNALS].sort((a, b) => b[0].length - a[0].length);

const AUTHOR_STOP = new Set([
  "a",
  "an",
  "and",
  "all",
  "are",
  "cancer",
  "care",
  "clinical",
  "cohort",
  "data",
  "disease",
  "efficacy",
  "for",
  "from",
  "in",
  "is",
  "journal",
  "meta",
  "model",
  "models",
  "need",
  "of",
  "on",
  "open",
  "outcomes",
  "patient",
  "patients",
  "phase",
  "randomized",
  "randomised",
  "research",
  "results",
  "review",
  "safety",
  "study",
  "the",
  "therapy",
  "to",
  "treatment",
  "trial",
  "with",
  "you",
]);

type Json = Record<string, unknown>;

interface ProviderFailure {
  provider: PaperProvider;
  status: number | null;
  message: string;
}

class ProviderHttpError extends Error {
  constructor(
    readonly provider: PaperProvider,
    readonly status: number,
    readonly retryAfter: string | null,
  ) {
    super(`${provider} returned HTTP ${status}`);
  }
}

const asRecord = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null);
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asText = (value: unknown): string => (typeof value === "string" ? value : "");

/** Provider strings are untrusted: remove markup, controls, bidi tricks and line breaks, then cap. */
function clean(value: unknown, max: number): string {
  return clip(htmlToText(asText(value)).replace(CONTROL, " ").replace(/\s+/g, " ").trim(), max);
}

function queryText(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("enter a title, author, DOI or topic");
  const text = raw.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (!text) throw new Error("enter a title, author, DOI or topic");
  if (text.length > LOOKUP.maxQueryChars) throw new Error(`the query is longer than ${LOOKUP.maxQueryChars} characters`);
  return text;
}

/** A year at either end of a free-text query is a filter hint, not part of the title phrase. */
function splitYear(text: string): { text: string; year?: number } {
  const leading = new RegExp(`^${YEAR}\\s+(.+)$`).exec(text);
  if (leading) return { text: leading[2]!, year: Number(leading[1]) };
  const trailing = new RegExp(`^(.+?)\\s+${YEAR}$`).exec(text);
  if (trailing) return { text: trailing[1]!, year: Number(trailing[2]) };
  return { text };
}

function journalAtEnd(text: string): { text: string; venue?: string } {
  const lower = text.toLowerCase();
  for (const [alias, full] of JOURNAL_ALIASES) {
    if (!lower.endsWith(alias)) continue;
    const before = text.slice(0, text.length - alias.length);
    if (before && !/[\s,;:，；：]$/u.test(before)) continue;
    const remaining = before.replace(/[\s,;:，；：]+$/u, "").trim();
    if (remaining) return { text: remaining, venue: full };
  }
  return { text };
}

/** A PubMed-style author at the end of a query is a person, not another topic keyword. */
function surnameAtEnd(text: string): { text: string; author?: string } {
  let work = text.replace(/\s+et\s+al\.?\s*$/i, "").trim();
  const words = work.split(/\s+/u);
  if (words.length < 3) return { text: work };
  let start = words.length - 1;
  if (!/^[\p{Lu}][\p{L}'-]{1,30}$/u.test(words[start]!.replace(/[.,;:]+$/u, ""))) return { text: work };
  if (/^[A-Z0-9-]{2,}$/u.test(words[start]!)) return { text: work };
  if (AUTHOR_STOP.has(words[start]!.toLowerCase())) return { text: work };
  while (start > 1 && /^(?:van|von|de|da|del|der|la|le|bin|al)$/i.test(words[start - 1]!)) start -= 1;
  if (start === 0) return { text: work };
  const author = words.slice(start).join(" ").replace(/[.,;:]+$/u, "").trim();
  work = words.slice(0, start).join(" ").trim();
  return author ? { text: work, author } : { text: work };
}

interface SearchParts {
  keywords: string;
  author?: string;
  venue?: string;
  year?: number;
}

/** Separate trailing year, journal abbreviation and author, then keep the rest as search terms. */
function searchParts(raw: string): SearchParts {
  const leadingYear = splitYear(raw.replace(/[.,;]+$/u, "").trim());
  const journal = journalAtEnd(leadingYear.text.trim());
  const trailingYear = splitYear(journal.text.trim());
  const person = surnameAtEnd(trailingYear.text);
  const year = trailingYear.year ?? leadingYear.year;
  return {
    keywords: clean(person.text, LOOKUP.maxQueryChars),
    ...(person.author ? { author: clean(person.author, LOOKUP.maxAuthorChars) } : {}),
    ...(journal.venue ? { venue: journal.venue } : {}),
    ...(year ? { year } : {}),
  };
}

function structuredSearch(raw: string): PaperLookupParsed | null {
  const parts = searchParts(raw);
  // A trailing journal or "et al." is the signal that this is a PubMed-style query rather than a
  // title. A normal sentence-cased title can end in a proper noun ("… with NumPy"), so a trailing
  // capitalised word alone is not enough evidence to strip it from the search terms.
  if (!parts.venue && !/\bet\s+al\.?\s*$/i.test(raw)) return null;
  if (tokens(parts.keywords).length < 1) return null;
  return { kind: "keywords", keywords: parts.keywords, ...(parts.author ? { author: parts.author } : {}), ...(parts.venue ? { venue: parts.venue } : {}), ...(parts.year ? { year: parts.year } : {}) };
}

const textKey = (value: string): string => clean(value, 1_000).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function tokens(value: string): string[] {
  return textKey(value)
    .split(" ")
    .filter((t) => t.length > 1);
}

function similarity(a: string, b: string): number {
  const left = tokens(a);
  const right = tokens(b);
  if (!left.length || !right.length) return 0;
  if (textKey(a) === textKey(b)) return 1;
  const want = new Set(left);
  const seen = new Set(right);
  let matched = 0;
  for (const token of want) if (seen.has(token)) matched += 1;
  return matched / Math.max(want.size, seen.size);
}

function authorOverlap(want: string, authors: string[]): number {
  const needle = tokens(want);
  if (!needle.length) return 0;
  let best = 0;
  for (const author of authors) {
    const have = new Set(tokens(author));
    const hit = needle.filter((t) => have.has(t)).length / needle.length;
    best = Math.max(best, hit);
  }
  return best;
}

function trimDoi(raw: string): string {
  let doi = raw.trim().replace(/^doi:\s*/i, "").replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "");
  try {
    doi = decodeURIComponent(doi);
  } catch {
    // Keep the original text; validDoi will reject malformed encodings.
  }
  // A pasted citation may run straight into Chinese punctuation (`…08.005（点击收藏）`).
  // DOI punctuation is ASCII, so truncate at the first CJK mark before balancing brackets.
  const cjk = doi.search(/[。，；：！？、（）【】「」《》〈〉“”‘’]/u);
  if (cjk >= 0) doi = doi.slice(0, cjk);
  for (;;) {
    const before = doi;
    doi = doi.replace(/[.,;:!?'"]+$/, "");
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]] as const) {
      if (doi.endsWith(close) && doi.split(open).length < doi.split(close).length) doi = doi.slice(0, -1);
    }
    if (doi === before) break;
  }
  return doi;
}

function validDoi(doi: string): boolean {
  return doi.length <= LOOKUP.maxDoiChars && /^10\.\d{4,9}\/\S+$/.test(doi) && !/[\u0000-\u001F\u007F-\u009F\s]/.test(doi);
}

/** Canonical DOI for storage and comparison: decoded, lowercased, without a DOI URL prefix. */
export function normalizeDoi(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const doi = trimDoi(value.replace(CONTROL, ""));
  return validDoi(doi) ? doi.toLowerCase() : null;
}

function canonicalDoi(raw: string): string | null {
  return normalizeDoi(raw);
}

/** Parse one box into an identifier or a search. DOI URLs and arXiv IDs become canonical DOIs. */
export function parseLookupQuery(raw: unknown): PaperLookupParsed {
  const query = queryText(raw);
  // Explicit prefixes win over URL parsing: `title:` and `author:` otherwise look like a scheme.
  const authorOnly = /^author:\s*(.+)$/i.exec(query);
  if (authorOnly) return { kind: "author", author: clean(authorOnly[1], LOOKUP.maxAuthorChars) };
  const titleOnly = /^title:\s*(.+)$/i.exec(query);
  if (titleOnly) return { kind: "title", title: clean(titleOnly[1], LOOKUP.maxTitleChars) };
  const topicOnly = /^topic:\s*(.+)$/i.exec(query);
  if (topicOnly) {
    const topic = splitYear(clean(topicOnly[1], LOOKUP.maxQueryChars));
    return { kind: "topic", topic: topic.text, ...(topic.year ? { year: topic.year } : {}) };
  }
  const keywordOnly = /^(?:keywords?|kw):\s*(.+)$/i.exec(query);
  if (keywordOnly) {
    const parts = searchParts(clean(keywordOnly[1], LOOKUP.maxQueryChars));
    if (!parts.keywords) throw new Error("enter at least one keyword");
    return {
      kind: "keywords",
      keywords: parts.keywords,
      ...(parts.author ? { author: parts.author } : {}),
      ...(parts.venue ? { venue: parts.venue } : {}),
      ...(parts.year ? { year: parts.year } : {}),
    };
  }

  let u: URL | null = null;
  try {
    u = new URL(query);
  } catch {
    u = null;
  }
  if (u && (u.protocol === "http:" || u.protocol === "https:")) {
    if (u.username || u.password) throw new Error("credentials in a URL cannot be looked up");
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "doi.org" || host === "dx.doi.org") {
      let doi: string | null = null;
      try {
        doi = canonicalDoi(decodeURIComponent(u.pathname.replace(/^\/+/, "")));
      } catch {
        doi = null;
      }
      if (doi) return { kind: "doi", doi };
    }
    if (host === "arxiv.org") {
      const m = /^\/(?:abs|pdf)\/([a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/i.exec(u.pathname);
      if (m) return { kind: "doi", doi: `10.48550/arxiv.${m[1]}` };
    }
    const normalized = normalizeUrl(query);
    if (normalized) return { kind: "url", url: normalized };
  }

  const doiMatch = DOI_RE.exec(query);
  if (doiMatch) {
    const doi = canonicalDoi(doiMatch[1]!);
    if (doi) return { kind: "doi", doi };
  }

  const arxiv = ARXIV_RE.exec(query);
  if (arxiv) return { kind: "doi", doi: `10.48550/arxiv.${arxiv[1]}` };

  // A dangerous or non-web scheme is not a paper query; do not send it to a provider as free text.
  if (u && /^(?:javascript|data|file|ftp|ftps|mailto|blob|ws|wss):$/i.test(u.protocol)) {
    throw new Error("only public http(s) URLs, DOIs or paper queries can be looked up");
  }

  const quoted = /["“”]([^"“”]{3,})["“”]/.exec(query);
  if (quoted) {
    const title = clean(quoted[1], LOOKUP.maxTitleChars);
    const rest = clean(query.replace(quoted[0], " "), LOOKUP.maxAuthorChars);
    const by = /^by\s+(.+)$/i.exec(rest);
    return { kind: "title", title, ...(by ? { author: clean(by[1], LOOKUP.maxAuthorChars) } : {}) };
  }

  const by = /^(.+?)\s+by\s+(.+)$/i.exec(query);
  if (by) {
    const title = splitYear(clean(by[1], LOOKUP.maxTitleChars));
    return {
      kind: "title",
      title: title.text,
      author: clean(by[2], LOOKUP.maxAuthorChars),
      ...(title.year ? { year: title.year } : {}),
    };
  }

  // PubMed-style free text: "FOLFIRINOX pancreatic cancer Conroy NEJM" or "pancreatic cancer 2024
  // NEJM". A plain title with no author, journal or explicit keywords still takes the title path,
  // preserving the existing OpenAlex behaviour.
  const structured = structuredSearch(query);
  if (structured) return structured;

  const free = splitYear(query);
  // A short name-like query is more likely an author than a title. The interpretation is shown in
  // the UI, and the person can still refine it with title: or a quoted phrase.
  if (/^[\p{Lu}][\p{L}'-]+(?:\s+[\p{Lu}][\p{L}'-]+){0,2}$/u.test(free.text)) {
    return { kind: "author", author: free.text, ...(free.year ? { year: free.year } : {}) };
  }
  // Free text searches titles. That is the best single interpretation for a pasted paper title and
  // still works for topic keywords; `topic:` opts into OpenAlex's broader title/abstract search.
  return { kind: "title", title: clean(free.text, LOOKUP.maxTitleChars), ...(free.year ? { year: free.year } : {}) };
}

/**
 * A DOI is a path, not a filter value: OpenAlex's filter parser splits on commas, which are legal in
 * a DOI suffix. The direct `/works/https://doi.org/...` form also makes "this DOI or nothing"
 * explicit, so a lookup cannot drift into a title search.
 */
function openAlexUrl(parsed: PaperLookupParsed, query: string, key?: string): string {
  const params = new URLSearchParams();
  params.set("per-page", "10");
  params.set("select", OPENALEX_SELECT);
  const apiKey = key ?? process.env.VICBOT_OPENALEX_KEY;
  if (apiKey) params.set("api_key", apiKey);
  if (parsed.kind === "doi" && parsed.doi) {
    return `${OPENALEX}/https://doi.org/${doiPath(parsed.doi)}${apiKey ? `?api_key=${encodeURIComponent(apiKey)}` : ""}`;
  }
  if (parsed.kind === "title" && parsed.title) {
    const filter = [`title.search:${parsed.title}`];
    if (parsed.author) filter.push(`raw_author_name.search:${parsed.author}`);
    params.set("filter", filter.join(","));
  } else if (parsed.kind === "keywords" && parsed.keywords) {
    params.set("search", parsed.keywords);
    const filter: string[] = [];
    if (parsed.author) filter.push(`raw_author_name.search:${parsed.author}`);
    if (parsed.year) filter.push(`publication_year:${parsed.year}`);
    if (filter.length) params.set("filter", filter.join(","));
  } else if (parsed.kind === "author" && parsed.author) {
    const filter = [`raw_author_name.search:${parsed.author}`];
    if (parsed.year) filter.push(`publication_year:${parsed.year}`);
    params.set("filter", filter.join(","));
    params.set("sort", "cited_by_count:desc");
  } else {
    params.set("search", parsed.topic ?? query);
  }
  return `${OPENALEX}?${params.toString()}`;
}

/** OpenAlex's DOI path keeps the registrant/suffix slash while encoding anything that would break a URL. */
function doiPath(doi: string): string {
  return doi
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

/**
 * Crossref is only a DOI record lookup. Its title and topic search is not reliable enough to put in
 * front of someone as "the three most likely papers"; OpenAlex is the discovery engine, and an empty
 * OpenAlex search says no result rather than substituting unrelated Crossref records.
 */
function crossrefUrl(doi: string): string {
  return `${CROSSREF}/${encodeURIComponent(doi)}`;
}

/** ESearch understands field tags, so the author and journal are filters rather than loose words. */
function pubmedTerm(parsed: PaperLookupParsed): string {
  const terms: string[] = [];
  const body = parsed.keywords ?? parsed.topic ?? parsed.title ?? "";
  if (body) terms.push(body);
  if (parsed.author) terms.push(`${parsed.author}[Author]`);
  if (parsed.venue) terms.push(`"${parsed.venue.replace(/"/g, "")}"[Journal]`);
  if (parsed.year) terms.push(`${parsed.year}[dp]`);
  return terms.join(" ").trim();
}

function pubmedSearchUrl(parsed: PaperLookupParsed): string {
  const params = new URLSearchParams({
    db: "pubmed",
    retmode: "json",
    retmax: "10",
    sort: "relevance",
    term: pubmedTerm(parsed),
  });
  return `${PUBMED_SEARCH}?${params.toString()}`;
}

function pubmedSummaryUrl(ids: string[]): string {
  const params = new URLSearchParams({ db: "pubmed", retmode: "json", id: ids.join(",") });
  return `${PUBMED_SUMMARY}?${params.toString()}`;
}

async function readJson(url: string, provider: PaperProvider, deps: LookupDeps): Promise<unknown> {
  return JSON.parse(await readMetadata(url, provider, deps, "application/json"));
}

async function readMetadata(url: string, provider: PaperProvider, deps: LookupDeps, accept: string): Promise<string> {
  const target = await assertPublicUrl(url, deps.lookupHost);
  if (!ALLOWED_HOSTS.has(target.hostname)) throw new Error(`unexpected metadata host ${target.hostname}`);
  const request = deps.request ?? ((u: string, init: RequestInit) => fetch(u, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOOKUP.timeoutMs);
  try {
    const res = await request(target.toString(), {
      redirect: "error",
      signal: controller.signal,
      headers: { "user-agent": "VicBot/1.0 (library lookup)", accept },
    });
    if (!res.ok) throw new ProviderHttpError(provider, res.status, res.headers.get("retry-after"));
    if (!res.body) throw new Error("empty metadata response");
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > LOOKUP.maxBytes) {
        controller.abort();
        throw new Error("metadata response is too large");
      }
      chunks.push(value);
    }
    return new TextDecoder().decode(concat(chunks));
  } finally {
    clearTimeout(timer);
  }
}

/** PubMed EFetch returns the citation and abstract only. Never request PMC here. */
export async function pubmedAbstractRecord(key: { pmid?: string; doi?: string; title?: string }, deps: LookupDeps) {
  let id = key.pmid;
  if (!id) {
    const value = (key.doi || key.title || "").replace(/["\[\]\r\n]/g, " ").trim();
    if (!value || value.length > 300) return null;
    const params = new URLSearchParams({ db: "pubmed", retmode: "json", retmax: "2", term: key.doi ? `"${value}"[doi]` : value.split(/\s+/).map(word => `"${word}"[Title]`).join(" AND ") });
    const result = asRecord(await readJson(PUBMED_SEARCH + "?" + params, "pubmed", deps));
    const ids = asArray(asRecord(result?.esearchresult)?.idlist);
    if (ids.length !== 1) return null;
    id = asText(ids[0]);
  }
  if (!/^\d{1,10}$/.test(id)) return null;
  const xml = await readMetadata("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&retmode=xml&id=" + id, "pubmed", deps, "application/xml");
  const article = /<PubmedArticle>([\s\S]*?)<\/PubmedArticle>/.exec(xml)?.[1];
  if (!article || /<PMID\b[^>]*>(\d+)<\/PMID>/.exec(article)?.[1] !== id) return null;
  const title = htmlToText(/<ArticleTitle>([\s\S]*?)<\/ArticleTitle>/.exec(article)?.[1] ?? "");
  const doi = normalizeDoi(/<ArticleId\b[^>]*IdType="doi"[^>]*>([^<]+)</i.exec(article.split("<ReferenceList")[0]!)?.[1]);
  const original = /<Abstract>([\s\S]*?)<\/Abstract>/.exec(article)?.[1] ?? "";
  const abstract = [...original.matchAll(/<AbstractText\b([^>]*)>([\s\S]*?)<\/AbstractText>/g)].map(m => {
    const label = /\bLabel="([^"]+)"/.exec(m[1]!)?.[1];
    return htmlToText((label ? label + ": " : "") + m[2]);
  }).filter(Boolean).join("\n\n");
  const front = article.split('<ReferenceList')[0]!;
  const field = (xml:string, key:string) => htmlToText(new RegExp(`<${key}\\b[^>]*>([\\s\\S]*?)</${key}>`).exec(xml)?.[1] ?? '');
  const authors = [...front.matchAll(/<Author\b[^>]*>([\s\S]*?)<\/Author>/g)].map(([,a]) =>
    [field(a!, 'ForeName'),field(a!, 'LastName')].filter(Boolean).join(' ') || field(a!, 'CollectiveName')).filter(Boolean);
  const affiliations = [...new Set([...front.matchAll(/<Affiliation>([\s\S]*?)<\/Affiliation>/g)].map(m=>htmlToText(m[1]!)))];
  const pmcid = /<ArticleId\b[^>]*IdType="pmc"[^>]*>(PMC\d+)</i.exec(front)?.[1] ?? null;
  const year = yearFrom(/<PubDate>[\s\S]*?<(?:Year|MedlineDate)>(\d{4})/.exec(front)?.[1]);
  return { pmid: id, title, doi, abstract, authors, affiliations, pmcid, year, venue:field(front,'Title') || null };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function doiFromProvider(value: unknown): string | null {
  const raw = clean(value, LOOKUP.maxDoiChars);
  return raw ? normalizeDoi(raw) : null;
}

function yearFrom(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 1000 && n <= 2100 ? n : null;
}

function urlFor(doi: string | null, fallback: unknown): string | null {
  if (doi) return normalizeUrl(`https://doi.org/${doiPath(doi)}`);
  return normalizeUrl(asText(fallback));
}

function openAlexCandidate(value: unknown, match: PaperLookupParsed["kind"]): PaperCandidate | null {
  const work = asRecord(value);
  if (!work) return null;
  const doi = doiFromProvider(work.doi);
  const url = urlFor(doi, work.id);
  if (!url) return null;
  const title = clean(work.title, LOOKUP.maxTitleChars) || clean(work.display_name, LOOKUP.maxTitleChars) || doi || url;
  const authors = asArray(work.authorships)
    .map((a) => clean(asRecord(asRecord(a)?.author)?.display_name, LOOKUP.maxAuthorChars))
    .filter(Boolean)
    .slice(0, LOOKUP.maxAuthors);
  const source = asRecord(asRecord(work.primary_location)?.source);
  return {
    url,
    title,
    authors,
    year: yearFrom(work.publication_year),
    venue: clean(source?.display_name, LOOKUP.maxVenueChars) || null,
    doi,
    kind: clean(work.type, 40) || null,
    provider: "openalex",
    match,
    savedId: null,
  };
}

function crossrefCandidate(value: unknown, match: PaperLookupParsed["kind"]): PaperCandidate | null {
  const work = asRecord(value);
  if (!work) return null;
  const doi = doiFromProvider(work.DOI);
  const url = urlFor(doi, work.URL);
  if (!url) return null;
  const title = clean(asArray(work.title)[0], LOOKUP.maxTitleChars) || doi || url;
  const authors = asArray(work.author)
    .map((a) => {
      const person = asRecord(a);
      if (!person) return "";
      return clean([asText(person.given), asText(person.family)].filter(Boolean).join(" ") || person.name, LOOKUP.maxAuthorChars);
    })
    .filter(Boolean)
    .slice(0, LOOKUP.maxAuthors);
  const first = [work.issued, work["published-online"], work["published-print"]]
    .map(date => asArray(asArray(asRecord(date)?.["date-parts"])[0]))
    .find(parts => yearFrom(parts[0])) ?? [];
  return {
    url,
    title,
    authors,
    year: yearFrom(first[0]),
    venue: clean(asArray(work["container-title"])[0] || asRecord(asArray(work.institution)[0])?.name, LOOKUP.maxVenueChars) || null,
    doi,
    kind: clean(work.type, 40) || null,
    provider: "crossref",
    match,
    savedId: null,
  };
}

/** Resolve one identifier even when the publisher's full text is unavailable. */
export async function crossrefCitation(raw: string, deps: LookupDeps = {}) {
  const doi = normalizeDoi(raw);
  if (!doi) return null;
  const response = asRecord(await readJson(crossrefUrl(doi), "crossref", deps));
  const work = asRecord(response?.message);
  const candidate = crossrefCandidate(work, "doi");
  if (!work || !candidate?.doi || normalizeDoi(candidate.doi) !== doi || candidate.title === candidate.doi || candidate.title === candidate.url) return null;
  return { ...candidate, volume: clean(work.volume, 50) || null, issue: clean(work.issue, 50) || null, pages: clean(work.page, 100) || null };
}

function pubmedCandidate(value: unknown, match: PaperLookupParsed["kind"]): PaperCandidate | null {
  const work = asRecord(value);
  if (!work) return null;
  const pmid = clean(work.uid, 40);
  const doi = asArray(work.articleids)
    .map((item) => {
      const id = asRecord(item);
      return id?.idtype === "doi" ? doiFromProvider(id.value) : null;
    })
    .find((value): value is string => !!value) ?? null;
  const url = urlFor(doi, pmid ? `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pmid)}/` : "");
  if (!url) return null;
  const title = clean(work.title, LOOKUP.maxTitleChars).replace(/\.$/u, "") || doi || url;
  const authors = asArray(work.authors)
    .map((author) => clean(asRecord(author)?.name, LOOKUP.maxAuthorChars))
    .filter(Boolean)
    .slice(0, LOOKUP.maxAuthors);
  const year = yearFrom(/^(?:1[5-9]\d{2}|20\d{2}|21\d{2})/.exec(clean(work.pubdate, 40))?.[0]);
  return {
    url,
    title,
    authors,
    year,
    venue: clean(work.fulljournalname, LOOKUP.maxVenueChars) || clean(work.source, LOOKUP.maxVenueChars) || null,
    doi,
    kind: clean(asArray(work.pubtype)[0], 40) || "article",
    provider: "pubmed",
    match,
    savedId: null,
  };
}

async function pubmedCandidates(parsed: PaperLookupParsed, deps: LookupDeps): Promise<PaperCandidate[]> {
  const search = asRecord(asRecord(await readJson(pubmedSearchUrl(parsed), "pubmed", deps))?.esearchresult);
  const ids = asArray(search?.idlist)
    .map((id) => clean(id, 40))
    .filter((id) => /^\d+$/.test(id))
    .slice(0, 10);
  if (!ids.length) return [];
  const summary = asRecord(asRecord(await readJson(pubmedSummaryUrl(ids), "pubmed", deps))?.result);
  if (!summary) return [];
  return ids
    .map((id) => pubmedCandidate(summary[id], parsed.kind))
    .filter((candidate): candidate is PaperCandidate => !!candidate);
}

const EXCLUDED_TYPES = new Set(["component", "dataset", "paratext", "peer-review", "libguides", "reference-entry", "standard"]);
const DEMOTED_TYPES = new Set(["review", "editorial", "erratum", "retraction", "letter"]);
const DEMOTED_TITLE = /^(?:review of|faculty opinions recommendation|correction(?: to)?|corrigendum|erratum|retraction|comment on|figure\b|table\b)/i;

/** A search should not offer a dataset or a review-of-a-paper as the paper; a DOI lookup keeps what it finds. */
function usable(candidate: PaperCandidate): boolean {
  const kind = (candidate.kind ?? "").toLowerCase();
  return !EXCLUDED_TYPES.has(kind) && !/(?:^|-)(?:component|dataset|paratext|peer-review)$/.test(kind);
}

function demoted(candidate: PaperCandidate): boolean {
  return DEMOTED_TYPES.has((candidate.kind ?? "").toLowerCase()) || DEMOTED_TITLE.test(candidate.title);
}

function score(candidate: PaperCandidate, parsed: PaperLookupParsed): number {
  let value = 0;
  let titleSim = 0;
  if (parsed.title) {
    titleSim = similarity(parsed.title, candidate.title);
    value += titleSim * 50;
    if (titleSim === 1) value += 20;
  }
  if (parsed.keywords) value += similarity(parsed.keywords, `${candidate.title} ${candidate.venue ?? ""}`) * 45;
  if (parsed.author) value += authorOverlap(parsed.author, candidate.authors) * 40;
  if (parsed.year && candidate.year === parsed.year) value += 5;
  if (parsed.venue && candidate.venue) {
    const want = textKey(parsed.venue);
    const have = textKey(candidate.venue);
    if (want === have) value += 30;
    else if (want.includes(have) || have.includes(want)) value += 12;
  }
  if (candidate.doi) value += 1;
  if (parsed.kind === "author") value += authorOverlap(parsed.author ?? "", candidate.authors) * 20;
  // A review or editorial is usually a poor answer next to the paper it discusses, but it is the
  // right answer when its title is what the person actually typed.
  if (demoted(candidate) && titleSim < 0.95) value -= 25;
  return value;
}

function dedupe(candidates: PaperCandidate[]): PaperCandidate[] {
  const seen = new Set<string>();
  const out: PaperCandidate[] = [];
  for (const candidate of candidates) {
    const key = candidate.doi
      ? `doi:${candidate.doi.toLowerCase()}`
      : `title:${textKey(candidate.title)}|${candidate.year ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

function sortCandidates(candidates: PaperCandidate[], parsed: PaperLookupParsed): PaperCandidate[] {
  return candidates
    .map((candidate, index) => ({ candidate, index, value: score(candidate, parsed) }))
    .sort((a, b) => b.value - a.value || a.index - b.index)
    .map((row) => row.candidate);
}

const PROVIDER_LABEL: Record<PaperProvider, string> = {
  openalex: "OpenAlex",
  crossref: "Crossref",
  pubmed: "PubMed",
  arxiv: "arXiv",
};

const label = (provider: PaperProvider): string => PROVIDER_LABEL[provider];

function failureNote(failures: ProviderFailure[], hasCandidates: boolean): string | null {
  if (!failures.length) return null;
  const rateLimited = failures.find((f) => f.status === 429);
  if (rateLimited) {
    return hasCandidates
      ? `${label(rateLimited.provider)} is rate-limiting lookups; these results came from the other catalog.`
      : `${label(rateLimited.provider)} is rate-limiting lookups. Try again shortly.`;
  }
  if (failures.length >= 2) {
    const names = [...new Set(failures.map((failure) => label(failure.provider)))];
    return `${names.join(" and ")} are unavailable right now. Try again later, or save a paper URL directly.`;
  }
  const one = failures[0]!;
  return hasCandidates
    ? `${label(one.provider)} was unavailable; showing results from the other catalog.`
    : `${label(one.provider)} is unavailable right now. Try again later, or save a paper URL directly.`;
}

function notFound(err: unknown): boolean {
  return err instanceof ProviderHttpError && err.status === 404;
}

async function runLookup(parsed: PaperLookupParsed, query: string, deps: LookupDeps): Promise<PaperLookupResult> {
  const now = deps.now ?? Date.now;
  if (parsed.kind === "url" && parsed.url) {
    const url = parsed.url;
    return {
      parsed,
      exact: true,
      candidates: [
        {
          url,
          title: new URL(url).hostname,
          authors: [],
          year: null,
          venue: null,
          doi: null,
          kind: null,
          provider: "url",
          match: "url",
          savedId: null,
        },
      ],
      providers: ["url"],
      fetchedAt: now(),
      note: null,
    };
  }

  const failures: ProviderFailure[] = [];
  let candidates: PaperCandidate[] = [];
  let provider: PaperProvider | null = null;

  if (parsed.doi?.startsWith("10.48550/arxiv.")) {
    try {
      candidates = (await arxivStudies(parsed.doi, deps)).map(r => r.candidate);
      if (candidates.length) provider = "arxiv";
    } catch (err) { failures.push(failureOf("arxiv", err)); }
  }
  if (!candidates.length && parsed.kind === "doi" && parsed.doi) {
    const want = parsed.doi.toLowerCase();
    // OpenAlex indexes Crossref, DataCite and arXiv DOIs; Crossref is the fallback for a DOI that
    // OpenAlex does not have. A returned DOI must equal the requested DOI; a near match is not saved.
    try {
      const json = await readJson(openAlexUrl(parsed, query, deps.openAlexKey), "openalex", deps);
      const work = asRecord(json);
      const one = work ? openAlexCandidate(work, parsed.kind) : null;
      if (one && one.doi?.toLowerCase() === want) {
        candidates = [one];
        provider = "openalex";
      }
    } catch (err) {
      if (!notFound(err)) failures.push(failureOf("openalex", err));
    }
    if (!candidates.length) {
      try {
        const json = await readJson(crossrefUrl(parsed.doi), "crossref", deps);
        const work = asRecord(asRecord(json)?.message);
        const one = work ? crossrefCandidate(work, parsed.kind) : null;
        if (one && one.doi?.toLowerCase() === want) {
          candidates = [one];
          provider = "crossref";
        }
      } catch (err) {
        if (!notFound(err)) failures.push(failureOf("crossref", err));
      }
    }
  } else if (!candidates.length) {
    try {
      const json = await readJson(openAlexUrl(parsed, query, deps.openAlexKey), "openalex", deps);
      const results = asArray(asRecord(json)?.results);
      candidates = results.map((item) => openAlexCandidate(item, parsed.kind)).filter((c): c is PaperCandidate => !!c);
      provider = "openalex";
    } catch (err) {
      if (!notFound(err)) failures.push(failureOf("openalex", err));
    }
    candidates = dedupe(candidates).filter(usable);
    // OpenAlex can miss a specialist PubMed query (or be rate-limited). PubMed also understands
    // author/journal fields, so try it only after OpenAlex produced nothing usable.
    if (!candidates.length) {
      try {
        const fallback = await pubmedCandidates(parsed, deps);
        if (fallback.length) {
          candidates = fallback;
          provider = "pubmed";
        }
      } catch (err) {
        if (!notFound(err)) failures.push(failureOf("pubmed", err));
      }
    }
  }

  if (!candidates.length && (parsed.title || parsed.topic || parsed.keywords)) {
    try {
      candidates = (await arxivStudies(parsed.title || parsed.topic || parsed.keywords!, deps, parsed.kind)).map(r => r.candidate);
      if (candidates.length) provider = "arxiv";
    } catch (err) { failures.push(failureOf("arxiv", err)); }
  }
  candidates = dedupe(candidates).filter(usable);
  candidates = sortCandidates(candidates, parsed);
  // When one title match is clearly stronger than the rest, do not pad the answer with weakly
  // related works just to reach three. A weak query still gets three options to choose from.
  if (parsed.title && tokens(parsed.title).length >= 2 && candidates.length > 1) {
    const top = score(candidates[0]!, parsed);
    if (top >= 30) candidates = candidates.filter((candidate) => score(candidate, parsed) >= top * 0.55);
  }
  candidates = candidates.slice(0, LOOKUP.maxCandidates);
  const exact = parsed.kind === "doi" && candidates.length > 0;
  let note = failureNote(failures, candidates.length > 0);
  if (!candidates.length && !note) {
    note =
      parsed.kind === "doi"
        ? `No catalog record was found for DOI ${parsed.doi}. Check the DOI, or search by title.`
        : "No matching paper was found. Try a DOI, a more specific title, or “title by author”.";
  }
  return {
    parsed,
    exact,
    candidates,
    providers: candidates.length && provider ? [provider] : [],
    fetchedAt: now(),
    note,
  };
}

function failureOf(provider: PaperProvider, err: unknown): ProviderFailure {
  if (err instanceof ProviderHttpError) return { provider, status: err.status, message: err.message };
  const message = (err as Error)?.name === "AbortError" ? "timed out" : ((err as Error)?.message ?? "request failed");
  return { provider, status: null, message: message.slice(0, 200) };
}

const cache = new Map<string, { at: number; value: PaperLookupResult }>();
const inFlight = new Map<string, Promise<PaperLookupResult>>();

function hash(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

/** Test seam: an in-memory cache should not leak between tests. */
/** Talk may reuse public metadata after a deliberate Library lookup. Never initiate network I/O here. */
export function cachedDoiLookup(doi: string): PaperLookupResult | null {
  const cached = cache.get(`doi:${doi}`);
  return cached && Date.now() - cached.at < LOOKUP.cacheMs ? cached.value : null;
}

export function clearLookupCache(): void {
  cache.clear();
  inFlight.clear();
}

/**
 * Resolve a query to at most three metadata candidates. The raw query is never returned or logged;
 * only the parsed interpretation and the provider records are. Identical in-flight queries coalesce,
 * and a successful result is cached for a short time under a hash of the query.
 */
export async function lookupPapers(raw: unknown, deps: LookupDeps = {}): Promise<PaperLookupResult> {
  const query = queryText(raw);
  const parsed = parseLookupQuery(query);
  const key = parsed.kind === "doi" ? `doi:${parsed.doi?.toLowerCase()}` : `query:${hash(query)}`;
  const now = deps.now ?? Date.now;
  const cached = cache.get(key);
  if (cached && now() - cached.at < LOOKUP.cacheMs) return cached.value;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const promise = runLookup(parsed, query, deps)
    .then((value) => {
      cache.set(key, { at: now(), value });
      while (cache.size > LOOKUP.cacheEntries) {
        const oldest = cache.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      return value;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

/**
 * Reading-phase helpers. They deliberately expose no URL builder and no raw provider payload: a
 * caller can confirm one title or DOI and receives only bounded candidate fields plus the abstract.
 */
export interface LookupStudyRecord {
  candidate: PaperCandidate;
  affiliations?: string[];
  abstract: string;
}

/** Atom metadata, never follow a link supplied by an entry. */
export async function arxivStudies(query: string, deps: LookupDeps, kind: PaperLookupParsed["kind"] = "title"): Promise<LookupStudyRecord[]> {
  const id = /^(?:10\.48550\/arxiv\.|arxiv:\s*|https?:\/\/arxiv\.org\/(?:abs|pdf)\/)([a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/i.exec(query.trim())?.[1]?.toLowerCase();
  const term = query.replace(/["\r\n]/g, " ").trim().slice(0, 300);
  if (!id && (!term || /^10\.\d+\//.test(term))) return [];
  const params = new URLSearchParams({max_results: "3"});
  if (id) params.set("id_list", id);
  else params.set("search_query", (kind === "title" ? "ti:" : "all:") + '"' + term + '"');
  const xml = await readMetadata("https://export.arxiv.org/api/query?" + params, "arxiv", deps, "application/atom+xml");
  const items: LookupStudyRecord[] = [];
  for (const entry of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const body = entry[1]!;
    const field = (name: string) => htmlToText(new RegExp("<" + name + "\\b[^>]*>([\\s\\S]*?)</" + name + ">", "i").exec(body)?.[1] ?? "");
    const match = /^https?:\/\/arxiv\.org\/abs\/([a-z-]+\/\d{7}|\d{4}\.\d{4,5})(v\d+)?$/i.exec(field("id"));
    const ref = match?.[1]?.toLowerCase();
    const title = field("title").slice(0, 300);
    if (!ref || !title || (id && ref !== id)) continue;
    const authors = [...body.matchAll(/<name>([^<]+)<\/name>/gi)].slice(0, LOOKUP.maxAuthors).map(m => htmlToText(m[1]!));
    items.push({candidate: { title, authors, year: yearFrom(field("published").slice(0,4)), venue: "arXiv", kind: "preprint", provider: "arxiv", match: id ? "doi" : kind, savedId: null,
      url: "https://arxiv.org/abs/" + ref + (match?.[2] || ""), doi: "10.48550/arxiv." + ref }, abstract: field("summary").slice(0,20000) });
    if (items.length >= 3) break;
  }
  return items;
}

function abstractText(value: unknown): string {
  const raw = asText(value);
  if (!raw) return "";
  const text = htmlToText(
    raw
      .replace(/<jats:title\b[^>]*>[\s\S]*?<\/jats:title>/gi, " ")
      .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, " "),
  )
    .replace(CONTROL, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/^abstract\b[\s:.-]*/i, "")
    .trim();
  return clip(text, 20_000);
}

function crossrefStudy(value: unknown, match: PaperLookupParsed["kind"]): LookupStudyRecord | null {
  const work = asRecord(value);
  const candidate = work ? crossrefCandidate(work, match) : null;
  const affiliations = asArray(work?.author).flatMap(author => asArray(asRecord(author)?.affiliation)
    .map(a => clean(asRecord(a)?.name, 300))).filter(Boolean);
  return candidate ? { candidate, abstract: abstractText(work?.abstract), affiliations:[...new Set(affiliations)] } : null;
}

/** Confirm an explicit title against at most three Crossref records. */
export async function crossrefTitleStudy(title: string, deps: LookupDeps = {}): Promise<LookupStudyRecord[]> {
  const query = clean(title, LOOKUP.maxTitleChars);
  if (!query) return [];
  const params = new URLSearchParams({ "query.title": query, rows: "3" });
  const json = asRecord(await readJson(`${CROSSREF}?${params.toString()}`, "crossref", deps));
  return asArray(asRecord(json?.message)?.items)
    .map((item) => crossrefStudy(item, "title"))
    .filter((item): item is LookupStudyRecord => !!item);
}

/** Read one explicitly supplied DOI from Crossref, with the same DOI check as crossrefCitation. */
export async function crossrefDoiStudy(raw: string, deps: LookupDeps = {}): Promise<LookupStudyRecord | null> {
  const doi = normalizeDoi(raw);
  if (!doi) return null;
  const json = asRecord(await readJson(crossrefUrl(doi), "crossref", deps));
  const record = crossrefStudy(asRecord(json?.message), "doi");
  return record && record.candidate.doi?.toLowerCase() === doi ? record : null;
}

/** Verify a matched DOI in OpenAlex and return its raw PMCID value for canonicalization. */
export async function openAlexDoiStudy(raw: string, deps: LookupDeps = {}): Promise<{ candidate: PaperCandidate; pmcid: string | null; pmid: string | null } | null> {
  const doi = normalizeDoi(raw);
  if (!doi) return null;
  const json = asRecord(await readJson(openAlexUrl({ kind: "doi", doi }, `https://doi.org/${doi}`, deps.openAlexKey), "openalex", deps));
  const candidate = json ? openAlexCandidate(json, "doi") : null;
  if (!candidate?.doi || candidate.doi.toLowerCase() !== doi) return null;
  const pmc = asArray(json?.locations).flatMap(location => {
    const item = asRecord(location);
    return [asText(item?.landing_page_url), asText(item?.pdf_url)];
  }).find(url => /^https?:\/\/(?:pmc\.ncbi\.nlm\.nih\.gov|www\.ncbi\.nlm\.nih\.gov\/pmc)\/articles\/PMC\d+/i.test(url));
  const pmid = /^(?:https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/)?(\d{5,10})\/?$/i.exec(asText(asRecord(json?.ids)?.pmid))?.[1] || null;
  return { candidate, pmid, pmcid: asText(asRecord(json?.ids)?.pmcid).trim() || pmc || null };
}
