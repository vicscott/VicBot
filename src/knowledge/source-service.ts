/**
 * The first Evidence Service: one read over every saved local material about a research object.
 *
 * The library row is the entry point, but it is not the whole record. The WeChat page, the paper
 * catalogue, the exact excerpts a reader extracted, the full text artifact, the brief that was shown
 * and a PubMed abstract that arrived in a different conversation are stored in different places and
 * with different authority. This module puts them beside one another without merging them:
 *
 * - `bibliographic` is a title, author, year, venue, DOI, PMID or arXiv id. It identifies a work; it
 *   is not evidence for what the work says.
 * - `wechat-body` is the shared article's own text.
 * - `author-abstract` is the paper's abstract as the authors wrote it, usually retrieved from PubMed.
 * - `paper-fulltext` is bounded paper text or a local content artifact. An excerpt is never called a
 *   complete full text: the availability field says how much is actually stored.
 *
 * A quick view and a structured understanding are derived readings, not source text. They are kept in
 * `derived` and `reading` and are always labelled, so a model summary cannot become a quotation.
 *
 * The service is read-only and offline. It never opens a URL, never fetches a paper and never writes
 * long-term memory. Every call rechecks the grant, the source's recall state, its conversation root and
 * the exact version it read, and a source that changed during assembly is refused rather than returned
 * with a stale locator.
 */
import { type Grant } from "../context/scope";
import { talkAllowsRoot } from '../context/talk-history';
import { personalScope } from "../recent-topic";
import { db } from "../store";
import { readArticleArtifact } from "../article-store";
import { contentCoverage, type ContentCoverageLevel } from "../content-coverage";
import { contentHash } from "../hash";
import { normalizeDoi } from "../lookup";
import { normalizeUrl } from "../urls";
import { isWechatArticleUrl } from "../wechat-identity";
import { matchTerms } from "../continuity/intent";
import { joinBrokenText, matchedSnippet } from "./text";
import type {
  ArticleClaim,
  ArticleEvidence,
  ArticleMemoryStatus,
  ArticleUnderstanding,
  SavedSource,
  Task,
  ThreadRow,
  UnderstandingStatus,
} from "../types";

export const SOURCE_LIBRARY_CAP = 2000;
const MAX_CONTENT_CHARS = 50_000;
const MAX_HISTORY_ROWS = 4000;
const MAX_ACTIVITY_ROWS = 12;
const ABSTRACT_PREFIX = "论文原文摘要 · ";
const QUICK_VIEW_PREFIX = "公众号速览";

/** The four kinds of stored material, plus a generic web body for a non-WeChat shared page. */
export type ResearchSourceMaterialKind =
  | "bibliographic"
  | "wechat-body"
  | "source-body"
  | "author-abstract"
  | "paper-fulltext";

/** A host summary, the structured reading and the person's own note are derived, not source text. */
export type ResearchSourceDerivedKind = "quick-view" | "understanding" | "library-note";

export type ResearchSourceTextKind = ResearchSourceMaterialKind | ResearchSourceDerivedKind;

export type ResearchSourceAvailabilityLevel = "content" | "excerpt" | "abstract" | "bibliographic" | "none";

export type ResearchSourceReadStatus = "available" | "removed" | "denied" | "disabled" | "version-changed";

/** The exact fragment a result points at. It never grants access to a source by itself. */
export interface ResearchSourceLocator {
  sourceId: string;
  /** The library row's version (`updatedAt`, falling back to `createdAt`). */
  sourceVersion: string;
  material: ResearchSourceTextKind;
  /** An `articleEvidence.id`, `content`, `metadata-description`, or a message id for a derived row. */
  evidenceId?: string;
  row?: number;
  section?: string;
  url?: string;
  capturedAt?: number;
}

export interface ResearchSourceIdentity {
  kind: "doi" | "pmid" | "arxiv" | "url" | "title";
  value: string;
  /** True only when a bibliographic identifier or the source itself establishes identity. */
  verified: boolean;
}

/** Bibliographic and page metadata, kept apart from source text. */
export interface ResearchSourceCatalog {
  title: string;
  paperTitle: string | null;
  articleTitle: string | null;
  savedTitle: string | null;
  authors: string[];
  year: number | null;
  venue: string | null;
  doi: string | null;
  pmid: string | null;
  arxiv: string | null;
  accountName: string | null;
  articleAuthor: string | null;
  publishedAt: string | null;
  /** The page's own description; metadata, not the article body. */
  description: string | null;
  savedUrl: string;
  articleUrl: string | null;
  origin: SavedSource["origin"];
  tags: string[];
  /** The person's own note. It is not source text and carries no authority. */
  note: string;
}

export interface ResearchSourceMaterial {
  kind: ResearchSourceMaterialKind;
  origin: "catalog" | "wechat" | "web" | "pubmed" | "paper";
  text: string;
  locator: ResearchSourceLocator;
  evidenceIds: string[];
  truncated: boolean;
}

export interface ResearchSourceActivity {
  kind: "saved" | "forwarded" | "preview" | "confirmed-read" | "discussed" | "bot-read" | "abstract-read";
  actor: "user" | "vicbot";
  at: number;
  evidenceId: string;
  row?: number;
  taskId?: string;
  coverage: "metadata" | "abstract" | "excerpt" | "full" | "unknown";
  quote?: string;
  locator: ResearchSourceLocator;
}

export type ResearchSourceClaimField =
  | "research-question"
  | "conclusion"
  | "method"
  | "finding"
  | "limitation"
  | "wechat-commentary"
  | "vicbot-commentary";

export interface ResearchSourceClaim {
  field: ResearchSourceClaimField;
  text: string;
  evidenceIds: string[];
  /** Evidence ids that resolve to a material segment in this same view. */
  quotedEvidenceIds: string[];
}

/** A structured model reading. It is not a source and cannot stand in for one. */
export interface ResearchSourceReading {
  status: UnderstandingStatus;
  language: "zh" | "en";
  generatedAt: number | null;
  claims: ResearchSourceClaim[];
  data: ArticleUnderstanding["data"];
  keywords: string[];
  gaps: string[];
  briefText: string | null;
  locator: ResearchSourceLocator;
}

export interface ResearchSourceDerived {
  kind: ResearchSourceDerivedKind;
  authority: "host-summary" | "model-reading" | "person-note";
  text: string;
  at: number;
  locator: ResearchSourceLocator;
  evidenceIds: string[];
  caveat: string;
}

export interface ResearchSourceAvailability {
  /** `content` means a local content artifact exists; it still does not prove a complete paper. */
  local: ResearchSourceAvailabilityLevel;
  /** The saved link's own reachability state. It is not a statement about local readability. */
  link: SavedSource["status"];
  recall: "enabled" | "disabled";
  state: "available" | "partial" | "link-unavailable" | "unavailable";
  coverage: ContentCoverageLevel;
  gaps: string[];
}

export interface ResearchSourceView {
  id: string;
  /** The library row version this view was assembled from. */
  version: string;
  /** A content fingerprint over the material segments, for detecting a changed artifact. */
  fingerprint: string;
  scope: string;
  title: string;
  identity: ResearchSourceIdentity;
  identities: ResearchSourceIdentity[];
  catalog: ResearchSourceCatalog;
  materials: ResearchSourceMaterial[];
  activities: ResearchSourceActivity[];
  derived: ResearchSourceDerived[];
  reading: ResearchSourceReading | null;
  availability: ResearchSourceAvailability;
  articleMemory: ArticleMemoryStatus | null;
}

export interface ResearchSourceResult {
  ok: boolean;
  status: ResearchSourceReadStatus;
  reason: string | null;
  source: ResearchSourceView | null;
}

export interface ResearchSourceMatch {
  textKind: ResearchSourceTextKind;
  evidenceId?: string;
  row?: number;
  section?: string;
  terms: string[];
  snippet: string;
  locator: ResearchSourceLocator;
}

export interface ResearchSourceSearchHit {
  sourceId: string;
  version: string;
  title: string;
  identity: ResearchSourceIdentity;
  identities: ResearchSourceIdentity[];
  scope: string;
  score: number;
  /** The strongest matched material/derived kind, for rendering the right label. */
  material: ResearchSourceTextKind;
  snippet: string;
  terms: string[];
  matches: ResearchSourceMatch[];
}

export interface ResearchSourceSearchResult {
  query: string;
  hits: ResearchSourceSearchHit[];
  total: number;
  scanned: number;
  status: "complete" | "partial" | "denied";
  /** A source the grant could never read, reported rather than silently treated as absent. */
  refused: string[];
  gaps: string[];
}

export interface ResearchSourceBoundRow {
  row: ThreadRow;
  task: Task | null;
}

export type ResearchSourceBindingCache = Map<string, ResearchSourceBoundRow[]>;

function versionOf(source: SavedSource): string {
  return String(source.updatedAt || source.createdAt);
}

function clean(value: string | null | undefined): string {
  return joinBrokenText(value ?? "").trim();
}

function clip(text: string, max: number): string {
  const cleanText = text.replace(/\s+/g, " ").trim();
  return cleanText.length > max ? `${cleanText.slice(0, Math.max(0, max - 1))}…` : cleanText;
}

function taskRootId(task: Task): string | null {
  return task.rootId || task.id || null;
}

/** The same two-axis visibility the history reader uses: grant first, conversation second. */
export function taskVisibleByGrant(task: Task | null, grant: Grant, allowTask?: (task: Task | null) => boolean): boolean {
  if (!task || task.status === "cancelled" || task.meta.mergedInto) return false;
  if (allowTask && !allowTask(task)) return false;
  const root = taskRootId(task);
  if (!root || !talkAllowsRoot(grant,root)) return false;
  if (grant.scopes.includes(personalScope(grant.userId))) return true;
  if (grant.scopes.includes(`conv:${root}`) || grant.scopes.includes(`conv:${task.id}`)) return true;
  const project = (task.meta.project ?? "").trim();
  return !!project && grant.scopes.includes(`proj:${project}`);
}

interface SourceAuthorization {
  allowed: boolean;
  reason: string | null;
  scope: string;
}

/**
 * A saved source is readable when the grant holds it and recall was not disabled.
 *
 * A source with no `rootId` is not automatically public: its `article_message` bindings are its
 * provenance, and at least one bound conversation must be readable. Only a source with neither a root
 * nor a binding falls back to the personal scope, which is the Home reader.
 */
function authorizeSource(
  source: SavedSource,
  grant: Grant,
  allowTask: ((task: Task | null) => boolean) | undefined,
  ignoreRecall: boolean,
): SourceAuthorization {
  if (!grant.caps.read) return { allowed: false, reason: "this role has no read capability", scope: "" };
  if (!ignoreRecall && source.articleMemory?.status === "disabled") {
    return { allowed: false, reason: "recall is disabled for this saved source", scope: "" };
  }
  const personal = grant.scopes.includes(personalScope(grant.userId));
  const root = source.rootId ? db().task(source.rootId) : null;
  if (source.rootId) {
    if (!root) return { allowed: false, reason: "the saved source's conversation no longer exists", scope: "" };
    if (!taskVisibleByGrant(root, grant, allowTask)) {
      return { allowed: false, reason: "the saved source's conversation is outside this grant", scope: "" };
    }
    return { allowed: true, reason: null, scope: grant.scopes.includes(personalScope(grant.userId)) ? personalScope(grant.userId) : `conv:${root.rootId || root.id}` };
  }
  const bound = db().db.query("SELECT DISTINCT task_id AS taskId FROM article_message WHERE source_id=?").all(source.id) as { taskId: string }[];
  const tasks = bound.map((entry) => db().task(entry.taskId)).filter((task): task is Task => !!task);
  if (bound.length) {
    const visible = tasks.find((task) => taskVisibleByGrant(task, grant, allowTask));
    if (!visible) return { allowed: false, reason: "no conversation bound to this source is readable by this grant", scope: "" };
    return { allowed: true, reason: null, scope: personal ? personalScope(grant.userId) : `conv:${visible.rootId || visible.id}` };
  }
  if (personal) return { allowed: true, reason: null, scope: personalScope(grant.userId) };
  return { allowed: false, reason: "the saved source has no readable conversation or personal scope", scope: "" };
}

export function authorizeResearchSource(
  source: SavedSource,
  grant: Grant,
  allowTask?: (task: Task | null) => boolean,
): SourceAuthorization {
  return authorizeSource(source, grant, allowTask, false);
}

/** Scope only: used to count a recall-disabled source instead of reporting it as absent. */
function sourceScopeReadable(source: SavedSource, grant: Grant): boolean {
  return authorizeSource(source, grant, undefined, true).allowed;
}

export function sourceVisibleByGrant(source: SavedSource, grant: Grant, allowTask?: (task: Task | null) => boolean): boolean {
  return authorizeResearchSource(source, grant, allowTask).allowed;
}

function activeTask(taskId: string | null): Task | null {
  const task = taskId ? db().task(taskId) : null;
  return task && task.status !== "cancelled" && !task.meta.mergedInto ? task : null;
}

/**
 * Every delivered article-bound row this grant may read, grouped by source.
 *
 * One query and one withdrawn check for the whole call. A row is dropped when its delivery failed, its
 * note was withdrawn, its task is gone or it belongs to a source the grant does not hold.
 */
export function visibleArticleBindings(grant: Grant, allowTask?: (task: Task | null) => boolean): ResearchSourceBindingCache {
  const links = db().db.query("SELECT row_id AS rowId, task_id AS taskId, source_id AS sourceId FROM article_message ORDER BY row_id").all() as
    { rowId: number; taskId: string; sourceId: string }[];
  const rows = links.map((link) => db().threadRow(link.rowId)).filter((row): row is ThreadRow => !!row);
  const byRow = new Map(rows.map((row) => [row.id, row]));
  const withdrawn = db().withdrawnBeforeDelivery(rows);
  const out: ResearchSourceBindingCache = new Map();
  for (const link of links) {
    const row = byRow.get(link.rowId);
    if (!row || row.delivery !== "sent" || row.kind === "card" || row.pointer?.startsWith("topic:")) continue;
    if (withdrawn.has(row.id) || row.taskId !== link.taskId) continue;
    const task = activeTask(row.taskId);
    if (!task || !taskVisibleByGrant(task, grant, allowTask)) continue;
    const list = out.get(link.sourceId) ?? [];
    list.push({ row, task });
    out.set(link.sourceId, list);
  }
  return out;
}

function sourceTitles(source: SavedSource): string[] {
  return [source.articlePaper?.title, source.articleMetadata?.title, source.title]
    .map((value) => value?.trim() ?? "")
    .filter((value, index, all) => value.length >= 2 && all.indexOf(value) === index);
}

function cleanIdentifier(value: string | null | undefined): string | null {
  const trimmed = value?.trim().replace(/^https?:\/\/(?:www\.)?(?:pubmed\.ncbi\.nlm\.nih\.gov\/|arxiv\.org\/(?:abs|pdf)\/)/i, "") ?? "";
  return trimmed.length >= 3 ? trimmed.replace(/[),.;]+$/, "") : null;
}

function sourceIdentities(source: SavedSource): ResearchSourceIdentity[] {
  const found: ResearchSourceIdentity[] = [];
  const push = (identity: ResearchSourceIdentity | null) => {
    if (!identity) return;
    const value = identity.value.toLowerCase();
    if (found.some((item) => item.kind === identity.kind && item.value.toLowerCase() === value)) return;
    found.push(identity);
  };
  const doi = normalizeDoi(source.doi ?? source.articlePaper?.doi ?? null);
  if (doi) push({ kind: "doi", value: doi, verified: true });
  const pmid = cleanIdentifier(source.articlePaper?.pmid ?? null);
  if (pmid) push({ kind: "pmid", value: pmid, verified: true });
  const arxiv = cleanIdentifier(source.articlePaper?.arxiv ?? null);
  if (arxiv) push({ kind: "arxiv", value: arxiv, verified: true });
  for (const raw of [source.url, source.articleUrl]) {
    const url = raw ? normalizeUrl(raw) : null;
    if (url) push({ kind: "url", value: url, verified: true });
  }
  return found;
}

function strongestIdentity(source: SavedSource): ResearchSourceIdentity {
  const identities = sourceIdentities(source);
  for (const kind of ["doi", "pmid", "arxiv", "url"] as const) {
    const found = identities.find((identity) => identity.kind === kind);
    if (found) return found;
  }
  return { kind: "title", value: source.title?.trim().toLowerCase() || source.id, verified: false };
}

function sourceTitle(source: SavedSource): string {
  return source.articlePaper?.title?.trim() || source.articleMetadata?.title?.trim() || source.title?.trim() || source.url;
}

/** The title a reader should see: paper title, then WeChat/page title, then the saved title or URL. */
export function researchSourceTitle(source: SavedSource): string {
  return sourceTitle(source);
}

function catalogOf(source: SavedSource): ResearchSourceCatalog {
  const paper = source.articlePaper;
  return {
    title: sourceTitle(source),
    paperTitle: paper?.title?.trim() || null,
    articleTitle: source.articleMetadata?.title?.trim() || null,
    savedTitle: source.title?.trim() || null,
    authors: [...new Set([...(paper?.authors ?? []), ...(source.authors ?? [])].map((value) => value.trim()).filter(Boolean))].slice(0, 50),
    year: paper?.year ?? source.year ?? null,
    venue: paper?.venue?.trim() || source.venue?.trim() || null,
    doi: normalizeDoi(source.doi ?? paper?.doi ?? null) ?? source.doi?.trim() ?? paper?.doi?.trim() ?? null,
    pmid: cleanIdentifier(paper?.pmid ?? null),
    arxiv: cleanIdentifier(paper?.arxiv ?? null),
    accountName: source.articleMetadata?.accountName?.trim() || null,
    articleAuthor: source.articleMetadata?.author?.trim() || null,
    publishedAt: source.articleMetadata?.publishedAt?.trim() || null,
    description: source.articleMetadata?.description?.trim() || null,
    savedUrl: source.url,
    articleUrl: source.articleUrl ?? null,
    origin: source.origin,
    tags: [...source.tags],
    note: source.note?.trim() || "",
  };
}

function catalogText(catalog: ResearchSourceCatalog): string {
  return [
    `Title: ${catalog.title}`,
    catalog.paperTitle && catalog.paperTitle !== catalog.title ? `Paper title: ${catalog.paperTitle}` : "",
    catalog.articleTitle && catalog.articleTitle !== catalog.title ? `WeChat title: ${catalog.articleTitle}` : "",
    catalog.authors.length ? `Authors: ${catalog.authors.join("; ")}` : "",
    catalog.venue ? `Venue: ${catalog.venue}` : "",
    catalog.year != null ? `Year: ${catalog.year}` : "",
    catalog.doi ? `DOI: ${catalog.doi}` : "",
    catalog.pmid ? `PMID: ${catalog.pmid}` : "",
    catalog.arxiv ? `arXiv: ${catalog.arxiv}` : "",
    catalog.accountName ? `WeChat account: ${catalog.accountName}` : "",
    catalog.articleAuthor ? `WeChat author: ${catalog.articleAuthor}` : "",
    catalog.publishedAt ? `Article published: ${catalog.publishedAt}` : "",
    catalog.tags.length ? `Tags: ${catalog.tags.join(" ")}` : "",
    `Saved URL: ${catalog.savedUrl}`,
    catalog.articleUrl && catalog.articleUrl !== catalog.savedUrl ? `Article URL: ${catalog.articleUrl}` : "",
  ].filter(Boolean).join("\n");
}

function catalogLocator(source: SavedSource): ResearchSourceLocator {
  return {
    sourceId: source.id,
    sourceVersion: versionOf(source),
    material: "bibliographic",
    evidenceId: "catalog",
    url: source.articlePaper?.doi ? `https://doi.org/${source.articlePaper.doi}` : source.url,
    capturedAt: source.updatedAt || source.createdAt,
  };
}

function sharedBodyKind(source: SavedSource): Exclude<ResearchSourceMaterialKind, "bibliographic" | "author-abstract"> {
  if ((source.articleUrl && isWechatArticleUrl(source.articleUrl)) || isWechatArticleUrl(source.url)) return "wechat-body";
  if (source.articlePaper || /\.pdf(?:$|[?#])/i.test(source.url) || /^https?:\/\/doi\.org\//i.test(source.url)) return "paper-fulltext";
  return "source-body";
}

function originOf(kind: ResearchSourceMaterialKind): ResearchSourceMaterial["origin"] {
  if (kind === "bibliographic") return "catalog";
  if (kind === "wechat-body") return "wechat";
  if (kind === "author-abstract") return "pubmed";
  if (kind === "paper-fulltext") return "paper";
  return "web";
}

function isAbstractSection(value: string): boolean {
  return /^(?:abstract|summary|摘要)\s*[:：]?$/iu.test(value.trim());
}

function evidenceKind(item: ArticleEvidence, source: SavedSource, fallback: ReturnType<typeof sharedBodyKind>): ResearchSourceMaterialKind {
  const section = item.section.trim();
  if (/^paper:/i.test(section)) {
    return isAbstractSection(section.replace(/^paper:\s*/i, "")) ? "author-abstract" : "paper-fulltext";
  }
  if (/^wechat[-_:]/i.test(section)) return "wechat-body";
  const url = item.sourceUrl?.trim() ?? "";
  if (url && isWechatArticleUrl(url)) return "wechat-body";
  if (isAbstractSection(section) && (source.articlePaper || fallback === "paper-fulltext")) return "author-abstract";
  return fallback;
}

function stripArtifactHeader(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n\n?/, "").replace(/\n?\[… article cut\]$/, "").trim();
}

function readContent(source: SavedSource): { text: string; truncated: boolean; error: string | null } {
  if (!source.articleContentPath) return { text: "", truncated: false, error: null };
  try {
    const raw = readArticleArtifact(source.id, source.articleContentPath, MAX_CONTENT_CHARS);
    if (!raw) return { text: "", truncated: false, error: "the stored article content could not be read" };
    const text = stripArtifactHeader(raw);
    return { text, truncated: raw.includes("[… article cut]"), error: null };
  } catch (err) {
    return { text: "", truncated: false, error: (err as Error).message };
  }
}

interface ParsedAbstract {
  provider: string | null;
  title: string;
  abstract: string;
  url: string | null;
}

function parseAbstractRow(row: ThreadRow): ParsedAbstract | null {
  if (!row.text.startsWith(ABSTRACT_PREFIX)) return null;
  const raw = row.text.replace(/\r\n?/g, "\n").trim();
  const lines = raw.split("\n");
  const heading = lines.shift() ?? "";
  const provider = heading.slice(ABSTRACT_PREFIX.length).trim() || null;
  const urls = [...raw.matchAll(/https?:\/\/[^\s<>"'`）】]+/giu)].map((match) => match[0]);
  const url = urls.at(-1) ?? null;
  const body = lines
    .map((line) => line.trim())
    .filter((line) => line && !/^https?:\/\//i.test(line) && !/^#\S+\b/u.test(line));
  const title = body.shift() ?? "";
  const abstract = body.join("\n").trim();
  if (!abstract && !title) return null;
  return { provider, title, abstract: abstract || title, url };
}

function abstractText(parsed: ParsedAbstract): string {
  return [parsed.title, parsed.abstract].filter(Boolean).join("\n");
}

function quickViewText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith(QUICK_VIEW_PREFIX))
    .join("\n")
    .trim();
}

function hasReadingBasis(source: SavedSource): boolean {
  const status = source.articleUnderstanding?.status;
  return !!source.articleEvidence?.length || !!source.articlePaper || !!source.articleMetadata ||
    (!!status && status !== "pending" && status !== "unavailable");
}

function activityKind(row: ThreadRow, source: SavedSource): ResearchSourceActivity["kind"] {
  if (row.text.startsWith(ABSTRACT_PREFIX)) return "abstract-read";
  if (row.text.startsWith(QUICK_VIEW_PREFIX)) return "preview";
  if (row.author === "host") return hasReadingBasis(source) ? "bot-read" : "discussed";
  // The record alone establishes participation. Only a validated activity
  // decision with the bound person's verbatim statement can upgrade it.
  return "discussed";
}

function rowActivity(row: ThreadRow, source: SavedSource): ResearchSourceActivity {
  const kind = activityKind(row, source);
  const parsed = kind === "abstract-read" ? parseAbstractRow(row) : null;
  const quote = parsed ? clip(abstractText(parsed), 180) : clip(quickViewText(row.text) || row.text, 180);
  const material: ResearchSourceTextKind = kind === "abstract-read" ? "author-abstract" : kind === "preview" ? "quick-view" : "bibliographic";
  return {
    kind,
    actor: row.author === "person" ? "user" : "vicbot",
    at: row.ts,
    evidenceId: `message:${row.id}`,
    row: row.id,
    taskId: row.taskId ?? undefined,
    coverage: kind === "abstract-read" ? "abstract" : kind === "preview" ? "excerpt" : kind === "bot-read" ? "excerpt" : "metadata",
    quote: quote || undefined,
    locator: {
      sourceId: source.id,
      sourceVersion: versionOf(source),
      material,
      ...(kind === "abstract-read" ? { section: "abstract" } : {}),
      row: row.id,
      ...(parsed?.url ? { url: parsed.url } : {}),
      capturedAt: row.ts,
    },
  };
}

function sourceActivity(source: SavedSource): ResearchSourceActivity {
  return {
    kind: "saved",
    actor: source.origin === "manual" ? "user" : "vicbot",
    at: source.updatedAt || source.createdAt,
    evidenceId: `source:${source.id}`,
    coverage: "metadata",
    quote: source.note?.trim() || undefined,
    locator: catalogLocator(source),
  };
}

function understandingActivity(source: SavedSource, coverage: ResearchSourceActivity["coverage"]): ResearchSourceActivity | null {
  const reading = source.articleUnderstanding;
  if (!reading || reading.status === "pending" || reading.status === "unavailable") return null;
  return {
    kind: "bot-read",
    actor: "vicbot",
    at: reading.generatedAt ?? (source.updatedAt || source.createdAt),
    evidenceId: `source:${source.id}:understanding`,
    coverage,
    quote: source.articleEvidence?.[0] ? clip(source.articleEvidence[0].text, 180) : undefined,
    locator: { ...catalogLocator(source), material: "understanding", evidenceId: `source:${source.id}:understanding`, capturedAt: reading.generatedAt ?? source.updatedAt },
  };
}

interface SourceAssembly {
  bindings: ResearchSourceBindingCache;
  associations?: Map<string, ResearchSourceActivity[]>;
}

function materialSegments(source: SavedSource, assembly: SourceAssembly): { materials: ResearchSourceMaterial[]; gaps: string[] } {
  const version = versionOf(source);
  const fallback = sharedBodyKind(source);
  const materials: ResearchSourceMaterial[] = [];
  const gaps: string[] = [];
  const seen = new Set<string>();
  const add = (material: ResearchSourceMaterial) => {
    if (!material.text.trim()) return;
    const key = `${material.kind}\u0000${material.locator.evidenceId ?? ""}\u0000${material.text}`;
    if (seen.has(key)) return;
    seen.add(key);
    materials.push(material);
  };
  const catalog = catalogOf(source);
  const catalogBody = catalogText(catalog);
  if (catalogBody.trim()) {
    add({
      kind: "bibliographic",
      origin: "catalog",
      text: catalogBody,
      locator: catalogLocator(source),
      evidenceIds: [],
      truncated: false,
    });
  }
  for (const item of source.articleEvidence ?? []) {
    const text = clean(item.text);
    if (!text) continue;
    const kind = evidenceKind(item, source, fallback);
    add({
      kind,
      origin: originOf(kind),
      text,
      locator: { sourceId: source.id, sourceVersion: version, material: kind, evidenceId: item.id, section: item.section, url: item.sourceUrl, capturedAt: source.updatedAt },
      evidenceIds: [item.id],
      truncated: false,
    });
  }
  const content = readContent(source);
  if (content.error) gaps.push(content.error);
  if (content.text) {
    add({
      kind: fallback,
      origin: originOf(fallback),
      text: clean(content.text),
      locator: { sourceId: source.id, sourceVersion: version, material: fallback, evidenceId: "content", section: "content", url: source.articleUrl ?? source.url, capturedAt: source.updatedAt },
      evidenceIds: [],
      truncated: content.truncated,
    });
    if (content.truncated) gaps.push("the local content artifact was cut at the service's reading limit");
  }
  const boundIds = new Set<number>();
  for (const bound of assembly.bindings.get(source.id) ?? []) {
    const parsed = parseAbstractRow(bound.row);
    if (!parsed) continue;
    boundIds.add(bound.row.id);
    const text = clean(abstractText(parsed));
    add({
      kind: "author-abstract",
      origin: "pubmed",
      text,
      locator: {
        sourceId: source.id,
        sourceVersion: version,
        material: "author-abstract",
        evidenceId: `message:${bound.row.id}`,
        row: bound.row.id,
        section: "abstract",
        ...(parsed.url ? { url: parsed.url } : {}),
        capturedAt: bound.row.ts,
      },
      evidenceIds: [`message:${bound.row.id}`],
      truncated: false,
    });
  }
  // A PubMed abstract can predate the binding and still be found by its DOI or title. The backfill
  // association is computed from visible rows only, so including it here cannot widen the grant.
  for (const activity of assembly.associations?.get(source.id) ?? []) {
    if (activity.kind !== "abstract-read" || !activity.row || boundIds.has(activity.row)) continue;
    const row = db().threadRow(activity.row);
    const parsed = row ? parseAbstractRow(row) : null;
    if (!row || !parsed) continue;
    const text = clean(abstractText(parsed));
    add({
      kind: "author-abstract",
      origin: "pubmed",
      text,
      locator: {
        sourceId: source.id,
        sourceVersion: version,
        material: "author-abstract",
        evidenceId: `message:${row.id}`,
        row: row.id,
        section: "abstract",
        ...(parsed.url ? { url: parsed.url } : {}),
        capturedAt: row.ts,
      },
      evidenceIds: [`message:${row.id}`],
      truncated: false,
    });
  }
  return { materials, gaps };
}

const CLAIM_FIELDS: { field: ResearchSourceClaimField; claims: (reading: ArticleUnderstanding) => ArticleClaim[] }[] = [
  { field: "conclusion", claims: (reading) => reading.conclusions },
  { field: "method", claims: (reading) => reading.methods },
  { field: "finding", claims: (reading) => reading.findings },
  { field: "limitation", claims: (reading) => reading.limitations },
  { field: "wechat-commentary", claims: (reading) => reading.wechatCommentary },
  { field: "vicbot-commentary", claims: (reading) => reading.vicbotCommentary },
];

function readingOf(source: SavedSource): ResearchSourceReading | null {
  const reading = source.articleUnderstanding;
  if (!reading) return null;
  const evidenceIds = new Set((source.articleEvidence ?? []).map((item) => item.id));
  const claims: ResearchSourceClaim[] = [];
  if (reading.researchQuestion?.trim()) {
    claims.push({
      field: "research-question",
      text: clean(reading.researchQuestion),
      evidenceIds: [...(reading.researchQuestionEvidenceIds ?? [])],
      quotedEvidenceIds: [...(reading.researchQuestionEvidenceIds ?? [])].filter((id) => evidenceIds.has(id)),
    });
  }
  for (const { field, claims: get } of CLAIM_FIELDS) {
    for (const claim of get(reading)) {
      if (!claim.text?.trim()) continue;
      claims.push({
        field,
        text: clean(claim.text),
        evidenceIds: [...(claim.evidenceIds ?? [])],
        quotedEvidenceIds: [...(claim.evidenceIds ?? [])].filter((id) => evidenceIds.has(id)),
      });
    }
  }
  return {
    status: reading.status,
    language: reading.language,
    generatedAt: reading.generatedAt,
    claims,
    data: reading.data,
    keywords: [...(reading.keywords ?? [])],
    gaps: [...(reading.gaps ?? [])],
    briefText: reading.briefText,
    locator: { ...catalogLocator(source), material: "understanding", evidenceId: `source:${source.id}:understanding`, capturedAt: reading.generatedAt ?? source.updatedAt },
  };
}

function derivedOf(source: SavedSource, bindings: ResearchSourceBindingCache): ResearchSourceDerived[] {
  const version = versionOf(source);
  const derived: ResearchSourceDerived[] = [];
  if (source.note?.trim()) {
    derived.push({
      kind: "library-note",
      authority: "person-note",
      text: clean(source.note),
      at: source.createdAt,
      locator: { sourceId: source.id, sourceVersion: version, material: "library-note", evidenceId: "note", capturedAt: source.createdAt },
      evidenceIds: ["note"],
      caveat: "The person's note, not source text.",
    });
  }
  for (const bound of bindings.get(source.id) ?? []) {
    if (!bound.row.text.startsWith(QUICK_VIEW_PREFIX)) continue;
    const text = clean(quickViewText(bound.row.text));
    if (!text) continue;
    derived.push({
      kind: "quick-view",
      authority: "host-summary",
      text,
      at: bound.row.ts,
      locator: { sourceId: source.id, sourceVersion: version, material: "quick-view", evidenceId: `message:${bound.row.id}`, row: bound.row.id, capturedAt: bound.row.ts },
      evidenceIds: [`message:${bound.row.id}`],
      caveat: "A host-generated quick view. It is not the article body and cannot be quoted as one.",
    });
  }
  const reading = readingOf(source);
  if (reading && reading.claims.length) {
    derived.push({
      kind: "understanding",
      authority: "model-reading",
      text: reading.claims.map((claim) => claim.text).join("\n"),
      at: reading.generatedAt ?? (source.updatedAt || source.createdAt),
      locator: reading.locator,
      evidenceIds: [...new Set(reading.claims.flatMap((claim) => claim.evidenceIds))],
      caveat: "A model reading of the cited excerpts, not source text.",
    });
  }
  return derived;
}

function availabilityOf(source: SavedSource, materials: ResearchSourceMaterial[], gaps: string[]): ResearchSourceAvailability {
  const coverage = contentCoverage(source, "zh");
  const hasContent = materials.some((item) => item.locator.evidenceId === "content");
  const hasBody = materials.some((item) => ["wechat-body", "source-body", "paper-fulltext"].includes(item.kind));
  const hasAbstract = materials.some((item) => item.kind === "author-abstract");
  const hasCatalog = materials.some((item) => item.kind === "bibliographic");
  const local: ResearchSourceAvailabilityLevel = hasContent ? "content" : hasBody ? "excerpt" : hasAbstract ? "abstract" : hasCatalog ? "bibliographic" : "none";
  const linkUnavailable = source.status === "blocked" || source.status === "failed" || source.status === "unreadable";
  const state: ResearchSourceAvailability["state"] = local === "none"
    ? "unavailable"
    : linkUnavailable ? "link-unavailable"
      : local === "bibliographic" || local === "abstract" ? "partial" : "available";
  const output = [...gaps];
  if (!hasContent && !hasBody) output.push("no readable body is stored; the record identifies the work but cannot quote it");
  if (local === "abstract") output.push("only an author abstract is stored; it is not the paper body");
  if (coverage.level === "metadata") output.push("coverage is metadata only");
  if (linkUnavailable) output.push(`the saved link is ${source.status}; local material may still be readable`);
  if (source.articleUnderstanding?.status === "pending") output.push("the structured reading is still pending");
  if (source.articleUnderstanding?.status === "unavailable") output.push("the structured reading is unavailable");
  return { local, link: source.status, recall: "enabled", state, coverage: coverage.level, gaps: [...new Set(output)] };
}

function assembleView(source: SavedSource, grant: Grant, assembly: SourceAssembly): ResearchSourceView {
  const auth = authorizeResearchSource(source, grant);
  const version = versionOf(source);
  const catalog = catalogOf(source);
  const { materials, gaps } = materialSegments(source, assembly);
  const botRead = understandingActivity(source, materials.some((item) => item.locator.evidenceId === "content") ? "full" : "excerpt");
  const activities = [
    sourceActivity(source),
    ...(botRead ? [botRead] : []),
    ...(assembly.associations?.get(source.id) ?? []),
  ];
  const seen = new Set<string>();
  const uniqueActivities = activities.filter((activity) => {
    const key = `${activity.kind}:${activity.evidenceId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.at - b.at || a.evidenceId.localeCompare(b.evidenceId));
  const derived = derivedOf(source, assembly.bindings);
  return {
    id: source.id,
    version,
    fingerprint: contentHash([version, ...materials.map((item) => `${item.kind}\u0000${item.locator.evidenceId ?? ""}\u0000${item.text}`)].join("\u0000")),
    scope: auth.scope || (source.rootId ? `conv:${source.rootId}` : personalScope(grant.userId)),
    title: sourceTitle(source),
    identity: strongestIdentity(source),
    identities: sourceIdentities(source),
    catalog,
    materials,
    activities: uniqueActivities,
    derived,
    reading: readingOf(source),
    availability: availabilityOf(source, materials, gaps),
    articleMemory: source.articleMemory ?? null,
  };
}

function changedSince(sourceId: string, version: string): boolean {
  const live = db().savedSource(sourceId);
  return !live || versionOf(live) !== version;
}

/** One saved source, with every material and derived reading under the grant that asked. */
export function researchSource(id: string, grant: Grant): ResearchSourceResult {
  const source = db().savedSource(id);
  if (!source) return { ok: false, status: "removed", reason: "no such saved source", source: null };
  const auth = authorizeResearchSource(source, grant);
  if (!auth.allowed) {
    return {
      ok: false,
      status: source.articleMemory?.status === "disabled" ? "disabled" : "denied",
      reason: auth.reason,
      source: null,
    };
  }
  const version = versionOf(source);
  const bindings = visibleArticleBindings(grant);
  const associations = associateLocalEvidence([source], grant, undefined, undefined, bindings);
  const view = assembleView(source, grant, { bindings, associations });
  // A write between the first read and the final view must not leave a locator pointing at the old row.
  if (changedSince(id, version)) {
    return { ok: false, status: "version-changed", reason: "the saved source changed while it was being read", source: null };
  }
  return { ok: true, status: "available", reason: null, source: view };
}

/**
 * Associate delivered local rows with saved sources without writing a binding.
 *
 * This is the historical backfill: an old abstract or a forwarded message can mention a DOI or the
 * paper title without having been written through the article-reading flow. The association is
 * computed for this read and never persisted, so it cannot grant access or survive a later revocation.
 * An explicit `article_message` binding wins; a row bound to one source is never reassigned by text.
 */
export function associateLocalEvidence(
  sources: readonly SavedSource[],
  grant: Grant,
  rows: readonly ThreadRow[] = db().thread(0, MAX_HISTORY_ROWS + 1),
  allowTask?: (task: Task | null) => boolean,
  bindings: ResearchSourceBindingCache = visibleArticleBindings(grant, allowTask),
): Map<string, ResearchSourceActivity[]> {
  const byKey = new Map<string, SavedSource[]>();
  const byTitle = new Map<string, SavedSource[]>();
  const addKey = (key: string, source: SavedSource) => {
    const list = byKey.get(key) ?? [];
    if (!list.some((item) => item.id === source.id)) list.push(source);
    byKey.set(key, list);
  };
  for (const source of sources) {
    for (const identity of sourceIdentities(source)) addKey(`${identity.kind}:${identity.value.toLowerCase()}`, source);
    for (const title of sourceTitles(source)) {
      const norm = joinBrokenText(title).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
      if (norm.length < 6) continue;
      const list = byTitle.get(norm) ?? [];
      if (!list.some((item) => item.id === source.id)) list.push(source);
      byTitle.set(norm, list);
    }
  }
  const out = new Map<string, ResearchSourceActivity[]>();
  const bindingSource = new Map<number, string>();
  for (const [sourceId, bound] of bindings) for (const { row } of bound) bindingSource.set(row.id, sourceId);
  const dayRows = rows.slice().reverse();
  const withdrawn = db().withdrawnBeforeDelivery(dayRows);
  const taskCache = new Map<string, boolean>();
  const taskAllowed = (taskId: string | null): boolean => {
    if (!taskId) return false;
    const cached = taskCache.get(taskId);
    if (cached !== undefined) return cached;
    const ok = taskVisibleByGrant(db().task(taskId), grant, allowTask);
    taskCache.set(taskId, ok);
    return ok;
  };
  for (const row of dayRows) {
    if (row.delivery !== "sent" || row.kind === "card" || row.kind === "status" || row.pointer?.startsWith("topic:")) continue;
    if (withdrawn.has(row.id) || !taskAllowed(row.taskId)) continue;
    const bound = bindingSource.get(row.id);
    let matched: SavedSource[] = [];
    if (bound) {
      const source = sources.find((item) => item.id === bound);
      if (source) matched = [source];
    } else {
      const text = joinBrokenText(row.text);
      for (const match of text.matchAll(/10\.\d{4,9}\/[-._;()/:A-Z0-9]+/giu)) {
        const doi = normalizeDoi(match[0]);
        if (doi) matched.push(...(byKey.get(`doi:${doi.toLowerCase()}`) ?? []));
      }
      for (const match of text.matchAll(/PMID\s*[:：]?\s*(\d{5,10})\b/giu)) {
        const pmid = cleanIdentifier(match[1]);
        if (pmid) matched.push(...(byKey.get(`pmid:${pmid.toLowerCase()}`) ?? []));
      }
      for (const match of text.matchAll(/arXiv\s*[:：]?\s*((?:\d{4}\.\d{4,5})(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?\b/gu)) {
        const arxiv = cleanIdentifier(match[1]);
        if (arxiv) matched.push(...(byKey.get(`arxiv:${arxiv.toLowerCase()}`) ?? []));
      }
      for (const match of text.matchAll(/https?:\/\/[^\s<>"'`）】]+/giu)) {
        const url = normalizeUrl(match[0]);
        if (url) matched.push(...(byKey.get(`url:${url.toLowerCase()}`) ?? []));
      }
      const shorter = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
      for (const [title, list] of byTitle) if (shorter.includes(title)) matched.push(...list);
    }
    matched = [...new Map(matched.map((source) => [source.id, source])).values()];
    const unbound = !bound;
    for (const source of matched.slice(0, MAX_ACTIVITY_ROWS)) {
      // A host report that merely mentions the source is a summary of the work, not evidence read
      // from it. Only the two recognised article-bound forms — a quick view and a PubMed abstract —
      // are historical evidence when the row has no explicit binding.
      if (unbound && row.author === "host" && !row.text.startsWith(ABSTRACT_PREFIX) && !row.text.startsWith(QUICK_VIEW_PREFIX)) continue;
      const list = out.get(source.id) ?? [];
      if (list.some((activity) => activity.evidenceId === `message:${row.id}`)) continue;
      if (list.length >= MAX_ACTIVITY_ROWS) continue;
      list.push(rowActivity(row, source));
      out.set(source.id, list);
    }
  }
  return out;
}

function sourceQueryTerms(query: string): string[] {
  const out = new Set<string>();
  const stripped = query.toLowerCase();
  for (const term of matchTerms(stripped)) out.add(term);
  for (const word of stripped.matchAll(/[a-z][a-z0-9+#]{2,}/g)) out.add(word[0]);
  for (const number of stripped.matchAll(/(?<![a-z0-9])\d[\d.,]{0,12}(?![a-z0-9])/gi)) {
    const cleanNumber = number[0].replace(/[.,]$/, "");
    if (cleanNumber.length >= 1) out.add(cleanNumber);
  }
  return [...out];
}

function sourcePhrase(query: string): string | null {
  const bare = query.replace(/\s+/g, "");
  const quoted = /[“"]([^”"]{2,40})[”"]/u.exec(query)?.[1];
  if (quoted) return quoted.replace(/\s+/g, "").toLowerCase();
  return /\d/.test(bare) && bare.length <= 10 ? bare.toLowerCase() : null;
}

function overlap(text: string, terms: readonly string[]): { score: number; why: string[] } {
  const lower = text.toLowerCase();
  const why: string[] = [];
  let score = 0;
  for (const term of terms) {
    if (!term) continue;
    if (lower.includes(term)) {
      score += term.length >= 5 ? 2 : 1;
      why.push(term);
    }
  }
  return { score, why };
}

function searchNeeded(terms: readonly string[]): number {
  return terms.length >= 2 ? 2 : 1;
}

function distinctiveTerms(terms: readonly string[], docs: readonly string[]): string[] {
  if (docs.length < 4 || terms.length < 2) return [...terms];
  const lower = docs.map((doc) => doc.toLowerCase());
  const common = Math.max(1, Math.floor(docs.length * 0.4));
  const kept = terms.filter((term) => lower.filter((doc) => doc.includes(term.toLowerCase())).length <= common);
  return kept.length ? kept : [...terms];
}

interface SearchPart {
  kind: ResearchSourceTextKind;
  text: string;
  locator: ResearchSourceLocator;
  weight: number;
}

function searchParts(source: SavedSource, bindings: ResearchSourceBindingCache, associations: Map<string, ResearchSourceActivity[]>): SearchPart[] {
  const { materials } = materialSegments(source, { bindings, associations });
  const parts: SearchPart[] = materials.map((material) => ({
    kind: material.kind,
    text: material.text,
    locator: material.locator,
    weight: material.kind === "bibliographic" ? 1.4 : material.kind === "author-abstract" ? 0.9 : 1,
  }));
  for (const derived of derivedOf(source, bindings)) {
    if (derived.kind === "quick-view") parts.push({ kind: "quick-view", text: derived.text, locator: derived.locator, weight: 0.55 });
    else if (derived.kind === "library-note") parts.push({ kind: "library-note", text: derived.text, locator: derived.locator, weight: 0.4 });
    else if (derived.kind === "understanding") parts.push({ kind: "understanding", text: derived.text, locator: derived.locator, weight: 0.45 });
  }
  return parts;
}

/**
 * Source-side search. This is the indexed surface's body/title match, without a network or a model.
 * The caller receives the matched passage, not the URL, and the kind that passage came from.
 */
export function searchResearchSources(query: string, grant: Grant, limit = 8): ResearchSourceSearchResult {
  const max = Math.max(1, Math.min(limit, 50));
  if (!grant.caps.read) {
    return { query, hits: [], total: 0, scanned: 0, status: "denied", refused: ["read: this role has no read capability"], gaps: [] };
  }
  const terms = sourceQueryTerms(query);
  const phrase = sourcePhrase(query);
  if (!terms.length && !phrase) return { query, hits: [], total: 0, scanned: 0, status: "complete", refused: [], gaps: [] };
  const all = db().savedSources(SOURCE_LIBRARY_CAP + 1);
  const considered = all.slice(0, SOURCE_LIBRARY_CAP);
  const visible = considered.filter((source) => sourceVisibleByGrant(source, grant));
  const disabled = considered.filter((source) => source.articleMemory?.status === "disabled" && sourceScopeReadable(source, grant));
  const gaps: string[] = [];
  if (all.length > SOURCE_LIBRARY_CAP) gaps.push(`the library holds more than ${SOURCE_LIBRARY_CAP} sources; only the newest ${SOURCE_LIBRARY_CAP} were read`);
  if (disabled.length) gaps.push(`${disabled.length} saved source(s) have recall disabled and were not searched`);
  const refused: string[] = [];
  if (considered.length > 0 && visible.length === 0) refused.push("sources: no saved source in the library is readable by this grant");
  const bindings = visibleArticleBindings(grant);
  const historyRows = db().thread(0, MAX_HISTORY_ROWS + 1);
  if (historyRows.length > MAX_HISTORY_ROWS) gaps.push(`only the newest ${MAX_HISTORY_ROWS} thread rows were searched for historical evidence`);
  const associations = associateLocalEvidence(visible, grant, historyRows, undefined, bindings);
  const distinctive = distinctiveTerms(terms, visible.map((source) => catalogText(catalogOf(source))));
  const hits: ResearchSourceSearchHit[] = [];
  for (const source of visible) {
    if (source.articleMemory?.status === "disabled") continue;
    const version = versionOf(source);
    const parts = searchParts(source, bindings, associations);
    for (const activity of associations.get(source.id) ?? []) {
      if (!activity.quote || activity.kind === "abstract-read" || activity.kind === "preview") continue;
      parts.push({
        kind: "bibliographic",
        text: activity.quote,
        locator: activity.locator,
        weight: 0.35,
      });
    }
    const allText = parts.map((part) => part.text).join("\n");
    if (phrase && !allText.toLowerCase().replace(/\s+/g, "").includes(phrase)) continue;
    const scored: { part: SearchPart; score: number; terms: string[] }[] = [];
    for (const part of parts) {
      const matched = overlap(part.text, distinctive);
      if (!matched.score) continue;
      scored.push({ part, score: matched.score * part.weight, terms: matched.why });
    }
    if (!scored.length) continue;
    const why = [...new Set(scored.flatMap((entry) => entry.terms))];
    if (why.length < searchNeeded(distinctive)) continue;
    scored.sort((a, b) => b.score - a.score || a.part.text.length - b.part.text.length);
    const best = scored[0]!;
    const snippet = matchedSnippet(best.part.text, why, 240) || catalogOf(source).title;
    const matches: ResearchSourceMatch[] = scored.slice(0, 3).map((entry) => ({
      textKind: entry.part.kind,
      evidenceId: entry.part.locator.evidenceId,
      row: entry.part.locator.row,
      section: entry.part.locator.section,
      terms: entry.terms,
      snippet: matchedSnippet(entry.part.text, entry.terms, 240),
      locator: entry.part.locator,
    }));
    hits.push({
      sourceId: source.id,
      version,
      title: sourceTitle(source),
      identity: strongestIdentity(source),
      identities: sourceIdentities(source),
      scope: authorizeResearchSource(source, grant).scope || (source.rootId ? `conv:${source.rootId}` : personalScope(grant.userId)),
      score: scored.reduce((sum, entry) => sum + entry.score, 0),
      material: best.part.kind,
      snippet,
      terms: why,
      matches,
    });
  }
  hits.sort((a, b) => b.score - a.score || b.version.localeCompare(a.version) || a.title.localeCompare(b.title));
  const checked: ResearchSourceSearchHit[] = [];
  for (const hit of hits) {
    if (changedSince(hit.sourceId, hit.version)) {
      gaps.push(`saved source ${hit.sourceId} changed while it was being read and was not returned`);
      continue;
    }
    checked.push(hit);
  }
  return {
    query,
    hits: checked.slice(0, max),
    total: checked.length,
    scanned: visible.length,
    status: visible.length === 0 && disabled.length === 0 && considered.length > 0 ? "denied" : gaps.length ? "partial" : "complete",
    refused,
    gaps: [...new Set(gaps)],
  };
}

/**
 * The corpus a retrieval surface may score: titles and bibliographic fields in `title`, actual stored
 * material and the person's note in `body`. Derived summaries stay out, so a snippet can never become
 * a quotation of a summary.
 */
export function sourceSearchCorpus(source: SavedSource, bindings?: ResearchSourceBindingCache): { title: string; body: string; text: string } {
  const catalog = catalogOf(source);
  const title = [
    ...sourceTitles(source),
    ...(source.articleUnderstanding?.keywords ?? []),
    ...source.tags,
    ...catalog.authors,
    catalog.venue ?? "",
    catalog.year == null ? "" : String(catalog.year),
    catalog.doi ?? "",
    catalog.pmid ?? "",
    catalog.arxiv ?? "",
  ].filter(Boolean).join("\n");
  const { materials } = materialSegments(source, { bindings: bindings ?? new Map() });
  const body = [
    ...materials.filter((material) => material.kind !== "bibliographic").map((material) => material.text),
    catalog.note,
  ].filter(Boolean).join("\n");
  return { title: joinBrokenText(title), body: joinBrokenText(body), text: joinBrokenText(`${title}\n${body}`) };
}

/** The actual author abstract a source has stored, never the quick view and never the person's note. */
export function sourceAbstractText(
  source: SavedSource,
  isTaskVisible: (task: Task | null) => boolean = () => true,
): string {
  const links = db().db.query("SELECT row_id AS rowId FROM article_message WHERE source_id=? ORDER BY row_id DESC LIMIT 25").all(source.id) as { rowId: number }[];
  const rows = links.map((link) => db().threadRow(link.rowId)).filter((row): row is ThreadRow => !!row);
  const withdrawn = db().withdrawnBeforeDelivery(rows);
  for (const row of rows) {
    if (row.delivery !== "sent" || row.pointer?.startsWith("topic:") || withdrawn.has(row.id)) continue;
    const task = row.taskId ? db().task(row.taskId) : null;
    if (!isTaskVisible(task)) continue;
    const parsed = parseAbstractRow(row);
    if (parsed) return clean(parsed.abstract);
  }
  return "";
}
