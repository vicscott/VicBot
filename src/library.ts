import { bibText, bibUrl, risText } from "./bibliography";
import { normalizeDoi } from "./lookup";
import { fetchPage, privateAddress, localHostname, type FetchedPage } from "./retrieval";
import { db, newId } from "./store";
import type { LibraryTag, LibraryView, PaperCandidate, PaperProvider, SavedSource, SavedSourceOrigin, SavedSourceStatus } from "./types";
import { normalizeUrl } from "./urls";
import { canonicalWechatArticleUrl, isGenericArticleTitle, isWechatArticleUrl } from "./wechat-identity";

/**
 * The saved-source library is a durable, person-curated list. It is deliberately separate from the
 * conversation ledger: saving copies a URL and its provenance out of a conversation, and later ledger
 * changes never rewrite the saved row. A check records reachability only; it never stores a response
 * body and never claims that a page supports a claim.
 */

export const LIBRARY = {
  /** The library refuses new sources at this size, so list and export never silently truncate. */
  maxItems: 2000,
  urlChars: 2000,
  titleChars: 300,
  noteChars: 4000,
  originDetailChars: 300,
  tagChars: 32,
  tags: 8,
  authors: 50,
  authorChars: 200,
  venueChars: 300,
  yearMin: 1000,
  yearMax: 2100,
};

export interface SaveSourceInput {
  url: unknown;
  /** The forwarded WeChat article URL, when the saved work is a paper linked from that article. */
  articleUrl?: unknown;
  title?: unknown;
  note?: unknown;
  tags?: unknown;
  taskId?: unknown;
  origin?: unknown;
  originDetail?: unknown;
  authors?: unknown;
  year?: unknown;
  venue?: unknown;
  doi?: unknown;
  metadataSource?: unknown;
}

export interface UpdateSourceInput {
  title?: unknown;
  note?: unknown;
  tags?: unknown;
  authors?: unknown;
  year?: unknown;
  venue?: unknown;
  doi?: unknown;
}

export interface SaveSourceResult {
  item: SavedSource;
  created: boolean;
  /** The existing row that was updated instead of adding a duplicate. */
  mergedBy?: "url" | "doi" | "article";
}

type LibrarySource = SavedSource & { articleUrl?: string | null };

interface SourceMetadata {
  authors?: string[];
  year?: number | null;
  venue?: string | null;
  doi?: string | null;
  metadataSource?: PaperProvider | null;
}

type Actor = { device: string } | null;

const ORIGINS: readonly SavedSourceOrigin[] = ["manual", "observed", "reported", "cited"];
const ORIGIN_RANK: Record<SavedSourceOrigin, number> = { manual: 0, observed: 1, reported: 2, cited: 3 };
const CONTROL = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁯﻿]+/g;
const METADATA_SOURCES: readonly PaperProvider[] = ["openalex", "crossref", "pubmed"];

function optionalLine(v: unknown, field: string, max: number): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") throw new Error(`${field} must be a string`);
  const s = v.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (s.length > max) throw new Error(`${field} is longer than ${max} characters`);
  return s || null;
}

function optionalAuthors(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (v === null) return [];
  if (!Array.isArray(v)) throw new Error("authors must be an array of names");
  const out: string[] = [];
  for (const raw of v) {
    if (typeof raw !== "string") throw new Error("authors must be an array of names");
    const name = raw.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
    if (!name) continue;
    if (name.length > LIBRARY.authorChars) throw new Error(`an author name is longer than ${LIBRARY.authorChars} characters`);
    if (!out.includes(name)) out.push(name);
  }
  if (out.length > LIBRARY.authors) throw new Error(`a source can have at most ${LIBRARY.authors} authors`);
  return out;
}

function optionalYear(v: unknown): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{4}$/.test(v.trim()) ? Number(v.trim()) : NaN;
  if (!Number.isInteger(n) || n < LIBRARY.yearMin || n > LIBRARY.yearMax) throw new Error("year must be a four-digit publication year");
  return n;
}

function optionalDoi(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v !== "string") throw new Error("doi must be a string");
  const doi = normalizeDoi(v);
  if (!doi) throw new Error("doi must look like 10.1234/…");
  return doi;
}

function parseMetadataSource(v: unknown): PaperProvider | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !METADATA_SOURCES.includes(v as PaperProvider)) throw new Error("metadataSource must be openalex, crossref or pubmed");
  return v as PaperProvider;
}

function optionalNote(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (v === null) return "";
  if (typeof v !== "string") throw new Error("note must be a string");
  const s = v.replace(/\r\n?/g, "\n").trim();
  if (s.length > LIBRARY.noteChars) throw new Error(`note is longer than ${LIBRARY.noteChars} characters`);
  return s;
}

function normalizeTags(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (v === null) return [];
  if (!Array.isArray(v)) throw new Error("tags must be an array of strings");
  const out: string[] = [];
  for (const raw of v) {
    if (typeof raw !== "string") throw new Error("tags must be an array of strings");
    const tag = raw
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
      .replace(/^#+/, "");
    if (!tag) continue;
    if (tag.length > LIBRARY.tagChars) throw new Error(`a tag is longer than ${LIBRARY.tagChars} characters`);
    if (!out.includes(tag)) out.push(tag);
  }
  if (out.length > LIBRARY.tags) throw new Error(`a source can have at most ${LIBRARY.tags} tags`);
  return out;
}

function optionalArticleUrl(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  if (typeof v !== "string") throw new Error("articleUrl must be a string");
  const normalized = saveableUrl(v);
  return canonicalWechatArticleUrl(normalized) ?? null;
}

function parseOrigin(v: unknown): SavedSourceOrigin {
  if (v === undefined || v === null || v === "") return "manual";
  if (typeof v !== "string" || !ORIGINS.includes(v as SavedSourceOrigin)) throw new Error(`origin must be ${ORIGINS.join(", ")}`);
  return v as SavedSourceOrigin;
}

/**
 * Saving does not resolve DNS, so a hostname can still point at a private address; the explicit
 * check resolves and refuses it. This rejects the shapes we already know are local, plus credentials
 * and non-standard ports that the guarded fetcher would refuse later.
 */
export function saveableUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("url must be a non-empty string");
  if (raw.length > LIBRARY.urlChars) throw new Error(`url is longer than ${LIBRARY.urlChars} characters`);
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("only public http(s) URLs can be saved");
  }
  if (parsed.username || parsed.password) throw new Error("credentials in a URL cannot be saved");
  if (raw.trim().endsWith("…")) throw new Error("a truncated URL cannot be saved");
  const normalized = normalizeUrl(raw.trim());
  if (!normalized) throw new Error("only public http(s) URLs can be saved");
  const canonical = canonicalWechatArticleUrl(normalized) ?? normalized;
  const u = new URL(canonical);
  if (u.port !== "" && u.port !== "80" && u.port !== "443") throw new Error("only ports 80 and 443 can be saved");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (localHostname(host)) throw new Error("local and private hosts cannot be saved");
  if (host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    if (privateAddress(host)) throw new Error("local and private hosts cannot be saved");
  }
  return canonical;
}

function taskProvenance(raw: unknown): { taskId: string | null; rootId: string | null } {
  if (raw === undefined || raw === null || raw === "") return { taskId: null, rootId: null };
  if (typeof raw !== "string") throw new Error("taskId must be a string");
  const task = db().task(raw);
  if (!task) throw new Error("no such task");
  return { taskId: task.id, rootId: task.rootId };
}

function provenanceText(item: SavedSource): string {
  const how =
    item.origin === "cited"
      ? "Saved from a cited answer"
      : item.origin === "reported"
        ? "Saved from a harness-reported fetch (unverified)"
        : item.origin === "observed"
          ? "Saved from the source ledger"
          : "Saved manually";
  const from = item.rootId ? ` in #${item.rootId}` : "";
  const extra = item.originDetail && item.originDetail.toLowerCase() !== how.toLowerCase() ? `; ${item.originDetail}` : "";
  return `${how}${from}${extra}`;
}

function checkText(item: SavedSource): string {
  const when = item.checkedAt ? ` on ${new Date(item.checkedAt).toISOString().slice(0, 10)}` : "";
  const http = item.httpStatus === null ? "" : ` HTTP ${item.httpStatus}`;
  switch (item.status) {
    case "reachable":
      return `Retrieval: reachable${http}${when}`;
    case "unreadable":
      return `Retrieval: reachable${http}, no readable text${item.contentType ? ` (${item.contentType})` : ""}${when}`;
    case "blocked":
      return `Retrieval: blocked by the URL policy${when}`;
    case "failed":
      return `Retrieval: failed${http}${when}`;
    default:
      return "Retrieval: not checked";
  }
}

function hasMetadata(m: SourceMetadata): boolean {
  return Boolean(m.authors?.length || m.year != null || m.venue || m.doi);
}

function newMetadata(m: SourceMetadata, now: number): Partial<SavedSource> {
  if (!hasMetadata(m)) return {};
  return {
    authors: m.authors ?? [],
    year: m.year ?? null,
    venue: m.venue ?? null,
    doi: m.doi ?? null,
    metadataSource: m.metadataSource ?? null,
    metadataFetchedAt: now,
  };
}

/**
 * Metadata a lookup supplied fills only blanks. A person's title, note, DOI or publication details are
 * never replaced by a catalog, and an existing DOI is never rewritten from a second record.
 */
function fillMetadata(existing: SavedSource, m: SourceMetadata, now: number): Partial<SavedSource> {
  const patch: Partial<SavedSource> = {};
  let filled = false;
  if (!existing.authors?.length && m.authors?.length) {
    patch.authors = m.authors;
    filled = true;
  }
  if (existing.year == null && m.year != null) {
    patch.year = m.year;
    filled = true;
  }
  if (!existing.venue && m.venue) {
    patch.venue = m.venue;
    filled = true;
  }
  if (!existing.doi && m.doi) {
    patch.doi = m.doi;
    filled = true;
  }
  if (filled) {
    patch.metadataSource = existing.metadataSource ?? m.metadataSource ?? null;
    patch.metadataFetchedAt = existing.metadataFetchedAt ?? now;
  } else if (!existing.metadataSource && m.metadataSource && (existing.doi || existing.authors?.length)) {
    patch.metadataSource = m.metadataSource;
    patch.metadataFetchedAt = existing.metadataFetchedAt ?? now;
  }
  return patch;
}

function sourceByDoi(doi: string): SavedSource | null {
  const needle = doi.toLowerCase();
  return db().savedSources(LIBRARY.maxItems).find((item) => {
    const existing = item.doi ? normalizeDoi(item.doi) : null;
    return existing === needle;
  }) ?? null;
}

function sourceByArticle(url: string): LibrarySource | null {
  return (db().savedSources(LIBRARY.maxItems) as LibrarySource[]).find((item) => {
    const alias = item.articleUrl ? canonicalWechatArticleUrl(item.articleUrl) : null;
    return alias === url || (isWechatArticleUrl(item.url) && canonicalWechatArticleUrl(item.url) === url);
  }) ?? null;
}

function libraryUrlIdentity(url: string): string {
  return canonicalWechatArticleUrl(url) ?? url;
}

function richerTitle(existing: string | null, incoming: string | null | undefined): string | null {
  if (!isGenericArticleTitle(existing)) return existing;
  return incoming && !isGenericArticleTitle(incoming) ? incoming : (existing ?? incoming ?? null);
}

function mergeTags(left: string[], right: string[] | undefined): string[] {
  return [...new Set([...left, ...(right ?? [])])].slice(0, LIBRARY.tags);
}

/**
 * A WeChat card often saves the article first, then `/read` discovers the paper URL. These are one
 * work, not two: keep the card's note/tags, upgrade the primary URL to the paper, and remember the
 * article URL for later reads from another share link.
 */
function mergeDuplicateRows(
  existing: LibrarySource,
  duplicate: LibrarySource,
  incoming: { title: string | null; note: string; tags: string[]; origin: SavedSourceOrigin; originDetail: string | null; taskId: string | null; rootId: string | null },
): LibrarySource {
  const keepExisting = !isWechatArticleUrl(existing.url) || isWechatArticleUrl(duplicate.url);
  const primary = keepExisting ? existing : duplicate;
  const secondary = primary === existing ? duplicate : existing;
  const item: LibrarySource = {
    ...primary,
    title: richerTitle(richerTitle(primary.title, secondary.title), incoming.title),
    note: primary.note || secondary.note || incoming.note,
    tags: mergeTags(mergeTags(primary.tags, secondary.tags), incoming.tags),
    articleUrl: primary.articleUrl ?? secondary.articleUrl ?? (isWechatArticleUrl(primary.url) ? canonicalWechatArticleUrl(primary.url) : null),
    authors: primary.authors?.length ? primary.authors : (secondary.authors ?? []),
    year: primary.year ?? secondary.year ?? null,
    venue: primary.venue ?? secondary.venue ?? null,
    doi: primary.doi ?? secondary.doi ?? null,
    metadataSource: primary.metadataSource ?? secondary.metadataSource ?? null,
    metadataFetchedAt: primary.metadataFetchedAt ?? secondary.metadataFetchedAt ?? null,
    createdAt: Math.min(primary.createdAt, secondary.createdAt),
  };
  if (ORIGIN_RANK[incoming.origin] > ORIGIN_RANK[item.origin]) {
    item.origin = incoming.origin;
    item.originDetail = incoming.originDetail ?? null;
    item.taskId = incoming.taskId;
    item.rootId = incoming.rootId;
  }
  return item;
}

export function saveSource(input: SaveSourceInput, actor: Actor = null): SaveSourceResult {
  const url = saveableUrl(input.url);
  const articleUrl = optionalArticleUrl(input.articleUrl);
  const title = optionalLine(input.title, "title", LIBRARY.titleChars);
  const note = optionalNote(input.note);
  const tags = normalizeTags(input.tags);
  const origin = parseOrigin(input.origin);
  const originDetail = optionalLine(input.originDetail, "origin detail", LIBRARY.originDetailChars);
  const metadata: SourceMetadata = {
    authors: optionalAuthors(input.authors),
    year: optionalYear(input.year),
    venue: optionalLine(input.venue, "venue", LIBRARY.venueChars),
    doi: optionalDoi(input.doi),
    metadataSource: parseMetadataSource(input.metadataSource),
  };
  const { taskId, rootId } = taskProvenance(input.taskId);
  const store = db();
  const now = Date.now();
  const byUrl = store.savedSourceByUrl(url);
  const byArticle = articleUrl ? sourceByArticle(articleUrl) : null;
  // The same DOI is the same work even when two catalogs or a publisher redirect offer different
  // landing-page URLs. This is a deliberate, exact-identifier dedupe; similar titles never merge.
  const byDoi = metadata.doi ? sourceByDoi(metadata.doi) : null;
  const candidates = [byUrl, byArticle, byDoi]
    .filter((item): item is SavedSource => !!item)
    .filter((item, index, all) => all.findIndex((other) => other.id === item.id) === index) as LibrarySource[];
  const existing = candidates.sort((a, b) => Number(b.url === url) - Number(a.url === url) || Number(!isWechatArticleUrl(b.url)) - Number(!isWechatArticleUrl(a.url)))[0] ?? null;
  const mergedBy: "url" | "doi" | "article" | undefined =
    candidates.length > 1 ? "article" : byUrl ? "url" : byArticle ? "article" : byDoi ? "doi" : undefined;

  if (existing) {
    let item: LibrarySource = isWechatArticleUrl(existing.url) && !isWechatArticleUrl(url)
      ? { ...existing, url }
      : existing;
    if (articleUrl) item.articleUrl = articleUrl;
    for (const duplicate of candidates) {
      if (duplicate.id === existing.id) continue;
      item = mergeDuplicateRows(item, duplicate, {
        title: title ?? null,
        note: note ?? "",
        tags: tags ?? [],
        origin,
        originDetail: originDetail ?? null,
        taskId,
        rootId,
      });
    }
    const mergedTags = mergeTags(item.tags, tags);
    if (mergedTags.length > LIBRARY.tags) throw new Error(`a source can have at most ${LIBRARY.tags} tags`);
    item = {
      ...item,
      ...fillMetadata(item, metadata, now),
      title: richerTitle(item.title, title),
      articleUrl: articleUrl ?? item.articleUrl ?? null,
      // Saving the same source again fills missing fields and unions tags; it never overwrites the
      // person's title or note. The edit form is the explicit way to change or clear them.
      note: item.note || note || "",
      tags: mergedTags,
      updatedAt: now,
    };
    if (ORIGIN_RANK[origin] > ORIGIN_RANK[item.origin]) {
      item.origin = origin;
      item.originDetail = originDetail ?? null;
      item.taskId = taskId;
      item.rootId = rootId;
    }
    store.putSavedSource(item);
    for (const duplicate of candidates) {
      if (duplicate.id !== item.id) store.deleteSavedSource(duplicate.id);
    }
    store.ledger({
      taskId: item.taskId,
      runId: null,
      action: "library.save",
      initiator: "person",
      device: actor?.device ?? null,
      detail: { source: item.id, url: item.url, created: false, mergedBy, incomingUrl: url },
    });
    return { item, created: false, ...(mergedBy ? { mergedBy } : {}) };
  }

  if (store.countSavedSources() >= LIBRARY.maxItems) throw new Error(`the library is full (${LIBRARY.maxItems} sources); remove one first`);
  const item: SavedSource = {
    id: newId("lib_"),
    url,
    ...(articleUrl ? { articleUrl } : {}),
    title: title ?? null,
    note: note ?? "",
    tags: tags ?? [],
    origin,
    originDetail: originDetail ?? null,
    taskId,
    rootId,
    createdAt: now,
    updatedAt: now,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...newMetadata(metadata, now),
  };
  store.putSavedSource(item);
  store.ledger({ taskId: item.taskId, runId: null, action: "library.save", initiator: "person", device: actor?.device ?? null, detail: { source: item.id, url, created: true } });
  return { item, created: true };
}

export function updateSource(id: string, patch: UpdateSourceInput, actor: Actor = null): SavedSource {
  const store = db();
  const existing = store.savedSource(id);
  if (!existing) throw new Error("no such saved source");
  const title = optionalLine(patch.title, "title", LIBRARY.titleChars);
  const note = optionalNote(patch.note);
  const tags = normalizeTags(patch.tags);
  const authors = optionalAuthors(patch.authors);
  const year = optionalYear(patch.year);
  const venue = optionalLine(patch.venue, "venue", LIBRARY.venueChars);
  const doi = optionalDoi(patch.doi);
  const fields: string[] = [];
  const item: SavedSource = { ...existing, updatedAt: Date.now() };
  if (title !== undefined) {
    item.title = title;
    fields.push("title");
  }
  if (note !== undefined) {
    item.note = note;
    fields.push("note");
  }
  if (tags !== undefined) {
    item.tags = tags;
    fields.push("tags");
  }
  if (authors !== undefined) {
    item.authors = authors;
    fields.push("authors");
  }
  if (year !== undefined) {
    item.year = year;
    fields.push("year");
  }
  if (venue !== undefined) {
    item.venue = venue;
    fields.push("venue");
  }
  if (doi !== undefined) {
    item.doi = doi;
    fields.push("doi");
  }
  if (authors !== undefined || year !== undefined || venue !== undefined || doi !== undefined) {
    // Once a person corrects catalog metadata, the row is no longer a faithful copy of the record.
    item.metadataSource = null;
    item.metadataFetchedAt = null;
  }
  store.putSavedSource(item);
  store.ledger({ taskId: item.taskId, runId: null, action: "library.update", initiator: "person", device: actor?.device ?? null, detail: { source: id, fields } });
  return item;
}

export function removeSource(id: string, actor: Actor = null): boolean {
  const store = db();
  const existing = store.savedSource(id);
  if (!existing) return false;
  store.deleteSavedSource(id);
  store.ledger({ taskId: existing.taskId, runId: null, action: "library.remove", initiator: "person", device: actor?.device ?? null, detail: { source: id, url: existing.url } });
  return true;
}

/** Reachability, not support: a 2xx text page is reachable; a 2xx binary page is unreadable. */
export function checkedStatus(page: FetchedPage): SavedSourceStatus {
  if (page.blocked) return "blocked";
  if (page.status !== null && page.status >= 200 && page.status < 300) return page.text === null ? "unreadable" : "reachable";
  return "failed";
}

const checking = new Set<string>();

/**
 * Fetch one saved URL with the guarded fetcher and keep only the outcome. The response text is used
 * to decide reachability and then discarded; it is never written to the database or the ledger.
 */
export async function checkSource(id: string, actor: Actor = null, fetcher: (url: string) => Promise<FetchedPage> = fetchPage): Promise<SavedSource> {
  const store = db();
  const before = store.savedSource(id);
  if (!before) throw new Error("no such saved source");
  if (checking.has(id)) throw new Error("a check is already running for this source");
  checking.add(id);
  try {
    const page = await fetcher(before.url);
    // An edit or removal can happen while the fetch is in flight; apply the result to the current row
    // and do not resurrect a removed one.
    const current = store.savedSource(id);
    if (!current) throw new Error("the saved source was removed during the check");
    const item: SavedSource = {
      ...current,
      status: checkedStatus(page),
      checkedAt: Date.now(),
      httpStatus: page.status,
      contentType: page.contentType,
      bytes: page.bytes,
      checkError: page.error,
      updatedAt: Date.now(),
    };
    store.putSavedSource(item);
    store.ledger({ taskId: item.taskId, runId: null, action: "library.check", initiator: "person", device: actor?.device ?? null, detail: { source: id, url: item.url, status: item.status, httpStatus: page.status } });
    return item;
  } finally {
    checking.delete(id);
  }
}

/** Case-insensitive substring search over the saved fields. Page bodies are not stored or searched. */
export function libraryView(query = "", tag = ""): LibraryView {
  const all = db().savedSources(LIBRARY.maxItems);
  const needle = query.trim().toLowerCase();
  const want = tag
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/^#+/, "");
  const counts = new Map<string, number>();
  for (const item of all) for (const t of item.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  const tags: LibraryTag[] = [...counts].map(([name, count]) => ({ tag: name, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  const items = all.filter((item) => {
    if (want && !item.tags.includes(want)) return false;
    if (!needle) return true;
    const hay = [
      item.title ?? "",
      item.url,
      item.note,
      item.tags.join(" "),
      item.origin,
      item.originDetail ?? "",
      item.status,
      ...(item.authors ?? []),
      item.venue ?? "",
      item.doi ?? "",
      item.year === null || item.year === undefined ? "" : String(item.year),
    ]
      .join("\n")
      .toLowerCase();
    return hay.includes(needle);
  });
  return { items, total: all.length, matched: items.length, tags, cap: LIBRARY.maxItems };
}

/** Mark lookup candidates already in the library, by normalized URL or exact DOI, so the UI can say so. */
export function annotateSaved(candidates: PaperCandidate[]): PaperCandidate[] {
  if (!candidates.length) return candidates;
  const saved = db().savedSources(LIBRARY.maxItems);
  const byUrl = new Map<string, string>();
  for (const item of saved) {
    byUrl.set(libraryUrlIdentity(item.url), item.id);
    const alias = (item as LibrarySource).articleUrl;
    if (alias) byUrl.set(libraryUrlIdentity(alias), item.id);
  }
  const byDoi = new Map<string, string>();
  for (const item of saved) {
    const doi = item.doi ? normalizeDoi(item.doi) : null;
    if (doi && !byDoi.has(doi)) byDoi.set(doi, item.id);
  }
  return candidates.map((candidate) => ({
    ...candidate,
    savedId: byUrl.get(libraryUrlIdentity(candidate.url)) ?? (candidate.doi ? byDoi.get(candidate.doi.toLowerCase()) : undefined) ?? null,
  }));
}

function citeKey(item: SavedSource): string {
  const year = new Date(item.createdAt).getUTCFullYear();
  return `vicbot${year}${item.id.replace(/[^a-z0-9]/gi, "").slice(-8).toLowerCase()}`;
}

function exportNote(item: SavedSource): string {
  return [item.venue ? `Published in ${item.venue}` : null, item.note, provenanceText(item), checkText(item)]
    .map((s) => (s ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}

function titleOf(item: SavedSource): string {
  return item.title?.trim() || new URL(item.url).hostname;
}

export function exportLibrary(format = "bibtex"): { filename: string; contentType: string; body: string } {
  const kind = format.trim().toLowerCase();
  const items = db().savedSources(LIBRARY.maxItems);
  if (kind === "bibtex" || kind === "bib") {
    const body = items.length
      ? `% VicBot saved sources. Retrieval status is reachability, not support.\n\n${items
          .map((item) => {
            const fields = [
              ...(item.authors?.length ? [`author = {${item.authors.map(bibText).join(" and ")}}`] : []),
              `title = {${bibText(titleOf(item))}}`,
              `howpublished = {\\url{${bibUrl(item.url)}}}`,
              `year = {${item.year ?? new Date(item.createdAt).getUTCFullYear()}}`,
              `note = {${bibText(exportNote(item))}}`,
              ...(item.doi ? [`doi = {${bibText(item.doi)}}`] : []),
              ...(item.tags.length ? [`keywords = {${item.tags.map(bibText).join(", ")}}`] : []),
            ];
            const lines = [`@misc{${citeKey(item)},`, ...fields.map((field, i) => `  ${field}${i < fields.length - 1 ? "," : ""}`), "}"];
            return lines.join("\n");
          })
          .join("\n\n")}\n`
      : "% No saved sources yet.\n";
    return { filename: "vicbot-library.bib", contentType: "application/x-bibtex; charset=utf-8", body };
  }
  if (kind === "ris") {
    const body = items.length
      ? `${items
          .map((item) => {
            const date = new Date(item.createdAt);
            const day = `${date.getUTCFullYear()}/${String(date.getUTCMonth() + 1).padStart(2, "0")}/${String(date.getUTCDate()).padStart(2, "0")}`;
            const fields = [
              `TY  - ${item.doi || item.venue ? "JOUR" : "ELEC"}`,
              `ID  - ${citeKey(item)}`,
              ...(item.authors ?? []).map((author) => `AU  - ${risText(author)}`),
              `TI  - ${risText(titleOf(item))}`,
              `UR  - ${risText(item.url)}`,
              ...(item.year != null ? [`PY  - ${item.year}`] : []),
              ...(item.venue ? [`JO  - ${risText(item.venue)}`] : []),
              ...(item.doi ? [`DO  - ${risText(item.doi)}`] : []),
              `N1  - ${risText(exportNote(item))}`,
              `DA  - ${day}`,
              ...item.tags.map((t) => `KW  - ${risText(t)}`),
              "ER  - ",
            ];
            return fields.join("\r\n");
          })
          .join("\r\n\r\n")}\r\n`
      : "";
    return { filename: "vicbot-library.ris", contentType: "application/x-research-info-systems; charset=utf-8", body };
  }
  throw new Error("format must be bibtex or ris");
}
