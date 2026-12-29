import { libraryCard } from "./library-card";
import { bibText, bibUrl, risText } from "./bibliography";
import { normalizeDoi } from "./lookup";
import { fetchPage, privateAddress, localHostname, type FetchedPage } from "./retrieval";
import { invalidateKnowledgeSource } from "./knowledge/graph";
import { db, newId } from "./store";
import type { ArticleEntity, ArticleMetadata, ArticleRecord, ArticleRecovery, ArticleUnderstanding, LibraryTag, LibraryView, PaperCandidate, PaperProvider, SavedSource, SavedSourceOrigin, SavedSourceStatus } from "./types";
import { contentPrimaryOf, contentTagsOf } from "./content-plan";
import { normalizeUrl } from "./urls";
import { xPostIdOf } from "./x";
import { canonicalWechatArticleUrl, isGenericArticleTitle, isWechatArticleUrl } from "./wechat-identity";
import { articleSearchText } from "./article-brief";

/** Derived graph indexing is best-effort: a saved row is authoritative even when it fails. */
function indexRecordDerived(id: string): void {
  try {
    const { indexKnowledgeRecord } = require("./knowledge/extract") as typeof import("./knowledge/extract");
    indexKnowledgeRecord(id);
    const { ingestKnowledgeGraph } = require("./knowledge/ingest") as typeof import("./knowledge/ingest");
    ingestKnowledgeGraph({ source: { kind: "source", id } });
  } catch {}
}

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
  articleMetadata?: unknown;
  articlePaper?: unknown;
  articleEvidence?: unknown;
  articleContentPath?: unknown;
  articleRecovery?: unknown;
  articleUnderstanding?: unknown;
  articleMemory?: unknown;
  understandingTaskId?: unknown;
}

export interface UpdateSourceInput {
  title?: unknown;
  note?: unknown;
  tags?: unknown;
  authors?: unknown;
  year?: unknown;
  venue?: unknown;
  doi?: unknown;
  articleMetadata?: unknown;
  articlePaper?: unknown;
  articleEvidence?: unknown;
  articleContentPath?: unknown;
  articleRecovery?: unknown;
  articleUnderstanding?: unknown;
  articleMemory?: unknown;
  understandingTaskId?: unknown;
  /** Internal provenance patch used when a reader upgrades a bookmarked share. */
  originDetail?: unknown;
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
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F​-‏‪-‮⁠-⁯﻿]+/g;
const METADATA_SOURCES: readonly PaperProvider[] = ["openalex", "crossref", "pubmed", "arxiv"];

function optionalImages(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (v === null) return [];
  if (!Array.isArray(v) || v.length > 32) throw new Error("article images must contain at most 32 URLs");
  const out: string[] = [];
  for (const raw of v) {
    if (typeof raw !== "string") throw new Error("article image URLs must be strings");
    try {
      const url = saveableUrl(raw);
      if (!out.includes(url)) out.push(url);
    } catch {
      // A page may advertise an unusable image next to a usable one. The reader keeps the usable set.
    }
  }
  return out;
}

function optionalArticleMetadata(v: unknown): ArticleMetadata | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("articleMetadata must be an object");
  const value = v as Record<string, unknown>;
  const images = optionalImages(value.images);
  const out: ArticleMetadata = {
    title: optionalLine(value.title, "article title", 300) ?? null,
    accountName: optionalLine(value.accountName, "article account name", 200) ?? null,
    accountAlias: optionalLine(value.accountAlias, "article account alias", 200) ?? null,
    author: optionalLine(value.author, "article author", 200) ?? null,
    description: optionalLine(value.description, "article description", 2000) ?? null,
    publishedAt: optionalLine(value.publishedAt, "article publication date", 100) ?? null,
    coverImage: null,
    articleType: "unknown",
    copyright: null,
    source: value.source === "forwarded_card" ? "forwarded_card" : value.source === "attachment" ? "attachment" : "page",
    affiliations: value.affiliations === undefined ? [] : optionalAuthors(value.affiliations),
    ...(images !== undefined ? { images } : {}),
  };
  if (typeof value.coverImage === "string") {
    try {
      out.coverImage = saveableUrl(value.coverImage);
    } catch {
      out.coverImage = null;
    }
  }
  if (["post", "video", "image", "voice", "text", "repost", "unknown"].includes(String(value.articleType))) {
    out.articleType = value.articleType as ArticleMetadata["articleType"];
  }
  if (typeof value.copyright === "boolean") out.copyright = value.copyright;
  return out;
}

function optionalArticleUnderstanding(v: unknown): ArticleUnderstanding | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("articleUnderstanding must be an object");
  const value = v as Record<string, unknown>;
  if (!["pending", "complete", "partial", "unavailable"].includes(String(value.status))) throw new Error("invalid article understanding status");
  const list = (raw: unknown, max: number, chars: number): string[] => {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > max) throw new Error(`invalid article understanding list (at most ${max})`);
    return [...new Set(raw.map((item) => optionalLine(item, "article understanding item", chars) ?? "").filter(Boolean))];
  };
  const claims = (raw: unknown): import("./types").ArticleClaim[] => {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > 20) throw new Error("invalid article claims");
    return raw.flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid article claim");
      const row = item as Record<string, unknown>;
      const text = optionalLine(row.text, "article claim", 2000);
      const evidenceIds = list(row.evidenceIds, 20, 80);
      if (text && !evidenceIds.length) throw new Error("article understanding claim has no evidence id");
      return text ? [{ text, evidenceIds }] : [];
    });
  };
  const data: ArticleUnderstanding["data"] = [];
  if (value.data !== undefined && value.data !== null) {
    if (!Array.isArray(value.data) || value.data.length > 12) throw new Error("invalid article data list");
    data.push(...value.data.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid article data description");
      const row = item as Record<string, unknown>;
      return {
        name: optionalLine(row.name, "dataset name", 300) ?? null,
        source: optionalLine(row.source, "dataset source", 1000) ?? null,
        sample: optionalLine(row.sample, "dataset sample", 1000) ?? null,
        variables: list(row.variables, 20, 200),
        availability: optionalLine(row.availability, "dataset availability", 500) ?? null,
        evidenceIds: list(row.evidenceIds, 20, 80),
      };
    }));
  }
  const entities: ArticleEntity[] = [];
  if (value.entities !== undefined && value.entities !== null) {
    if (!Array.isArray(value.entities) || value.entities.length > 40) throw new Error("invalid article entity list");
    const kinds = new Set(["person", "organization", "place", "work", "dataset", "product", "event", "other"]);
    entities.push(...value.entities.flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid article entity");
      const row = item as Record<string, unknown>;
      const name = optionalLine(row.name, "article entity", 300);
      if (!name) throw new Error("article entity has no name");
      if (typeof row.kind !== "string" || !kinds.has(row.kind)) throw new Error("invalid article entity kind");
      const ids = list(row.evidenceIds, 20, 80);
      if (!ids.length) throw new Error("article entity has no evidence id");
      return [{ name, kind: row.kind as ArticleEntity["kind"], evidenceIds: ids }];
    }));
  }
  const primary = contentPrimaryOf(value.contentPrimary) ?? undefined;
  const contentTags = contentTagsOf(value.contentTags, primary ?? "general");
  const summary = optionalLine(value.summary, "article summary", 3000) ?? null;
  const summaryEvidenceIds = list(value.summaryEvidenceIds, 20, 80);
  if (summary && !summaryEvidenceIds.length) throw new Error("article understanding summary has no evidence id");
  if (value.researchQuestion && !list(value.researchQuestionEvidenceIds, 20, 80).length) {
    throw new Error("article understanding research question has no evidence id");
  }
  for (const dataset of data) {
    if (!dataset.evidenceIds.length) throw new Error("article understanding data description has no evidence id");
  }
  return {
    status: value.status as ArticleUnderstanding["status"],
    ...(value.deliveryLevel === "complete" || value.deliveryLevel === "partial" || value.deliveryLevel === "summary_only" || value.deliveryLevel === "unavailable"
      ? { deliveryLevel: value.deliveryLevel } : {}),
    ...(Array.isArray(value.omittedFields) ? { omittedFields: list(value.omittedFields, 24, 64).filter(field => [
      "contentPrimary", "contentTags", "summary", "entities", "researchQuestion", "conclusions", "methods", "data", "findings", "limitations",
      "wechatCommentary", "vicbotCommentary", "firstAuthor", "correspondingAuthors", "affiliations", "firstAffiliation", "authorEvidenceIds", "keywords", "gaps", "evidenceIds",
    ].includes(field)) } : {}),
    ...(primary ? { contentPrimary: primary } : {}),
    contentTags,
    summary,
    summaryEvidenceIds,
    entities,
    researchQuestion: optionalLine(value.researchQuestion, "research question", 2000) ?? null,
    researchQuestionEvidenceIds: list(value.researchQuestionEvidenceIds, 20, 80),
    conclusions: claims(value.conclusions),
    methods: claims(value.methods),
    data,
    findings: claims(value.findings),
    limitations: claims(value.limitations),
    wechatCommentary: claims(value.wechatCommentary),
    vicbotCommentary: claims(value.vicbotCommentary),
    firstAuthor: optionalLine(value.firstAuthor, "first author", 200) ?? null,
    correspondingAuthors: list(value.correspondingAuthors, 20, 200),
    affiliations: list(value.affiliations, 20, 500),
    firstAffiliation: optionalLine(value.firstAffiliation, "first affiliation", 500) ?? null,
    authorEvidenceIds: list(value.authorEvidenceIds, 20, 80),
    language: value.language === "en" ? "en" : "zh",
    ...(value.reportStyle === "guided" ? { reportStyle: "guided" as const } : {}),
    briefText: optionalBrief(value.briefText),
    briefGeneratedAt: typeof value.briefGeneratedAt === "number" && Number.isFinite(value.briefGeneratedAt) ? value.briefGeneratedAt : null,
    keywords: list(value.keywords, 20, 100),
    evidenceIds: list(value.evidenceIds, 40, 80),
    gaps: list(value.gaps, 20, 1000),
    generatedAt: typeof value.generatedAt === "number" && Number.isFinite(value.generatedAt) ? value.generatedAt : null,
  };
}

function optionalArticleMemory(v: unknown): import("./types").ArticleMemoryStatus | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("articleMemory must be an object");
  const value = v as Record<string, unknown>;
  if (!["pending", "review", "saved", "verified", "failed", "disabled", "not_requested"].includes(String(value.status))) throw new Error("invalid article memory status");
  const strings = (raw: unknown): string[] => {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > 12) throw new Error("invalid article memory queries");
    return [...new Set(raw.map((item) => optionalLine(item, "article memory query", 500) ?? "").filter(Boolean))];
  };
  const at = (raw: unknown): number | null => typeof raw === "number" && Number.isFinite(raw) ? raw : null;
  return {
    status: value.status as import("./types").ArticleMemoryStatus["status"],
    key: optionalLine(value.key, "article memory key", 120) ?? null,
    updatedAt: at(value.updatedAt),
    verifiedAt: at(value.verifiedAt),
    queries: strings(value.queries),
    error: optionalLine(value.error, "article memory error", 1000) ?? null,
  };
}

function validateArticleUnderstanding(value: ArticleUnderstanding, evidence: import("./types").ArticleEvidence[]): void {
  if (value.status === "pending" || value.status === "unavailable") return;
  const allowed = new Set(evidence.map((item) => item.id));
  if (!allowed.size) throw new Error("article understanding requires saved evidence");
  const claims = value.conclusions ?? [];
  if (value.researchQuestion && !value.researchQuestionEvidenceIds.length) throw new Error("researchQuestion has no evidence id");
  for (const [field, values] of [
    ["conclusions", claims],
    ["methods", value.methods ?? []],
    ["findings", value.findings ?? []],
    ["limitations", value.limitations ?? []],
    ["wechatCommentary", value.wechatCommentary ?? []],
    ["vicbotCommentary", value.vicbotCommentary ?? []],
  ] as const) {
    for (const claim of values) if (!claim.evidenceIds.length) throw new Error(`${field} claim has no evidence id`);
  }
  for (const dataset of value.data ?? []) if (!dataset.evidenceIds.length) throw new Error("data description has no evidence id");
  if (value.summary && !(value.summaryEvidenceIds ?? []).length) throw new Error("summary has no evidence id");
  for (const entity of value.entities ?? []) if (!entity.evidenceIds.length) throw new Error("entity has no evidence id");
  const check = (ids: string[], field: string): void => {
    for (const id of ids) if (!allowed.has(id)) throw new Error(`${field} names unknown evidence id ${id}`);
  };
  check(value.researchQuestionEvidenceIds, "researchQuestionEvidenceIds");
  check(value.summaryEvidenceIds ?? [], "summaryEvidenceIds");
  check(value.evidenceIds, "evidenceIds");
  check(value.authorEvidenceIds, "authorEvidenceIds");
  if ([...allowed].some((id) => !value.evidenceIds.includes(id))) throw new Error("the understanding did not inspect every saved evidence excerpt");
  for (const claim of [...value.conclusions, ...value.methods, ...value.findings, ...value.limitations, ...(value.wechatCommentary ?? []), ...(value.vicbotCommentary ?? [])]) check(claim.evidenceIds, "claim evidenceIds");
  for (const dataset of value.data) check(dataset.evidenceIds, "data evidenceIds");
  for (const entity of value.entities ?? []) check(entity.evidenceIds, "entity evidenceIds");
}

function optionalArticlePaper(v: unknown): ArticleRecord["paper"] | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("articlePaper must be an object");
  const value = v as Record<string, unknown>;
  const arxiv = optionalLine(value.arxiv, "paper arXiv id", 100);
  const pmid = optionalLine(value.pmid, "paper PMID", 20);
  if (arxiv && !/^(?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?$/i.test(arxiv)) throw new Error("invalid paper arXiv id");
  if (pmid && !/^\d{5,10}$/.test(pmid)) throw new Error("invalid paper PMID");
  return {
    doi: optionalDoi(value.doi) ?? null,
    pmid: pmid ?? null,
    arxiv: arxiv ?? null,
    title: optionalLine(value.title, "paper title", 300) ?? null,
    authors: optionalAuthors(value.authors) ?? [],
    year: optionalYear(value.year) ?? null,
    venue: optionalLine(value.venue, "paper venue", 300) ?? null,
    type: optionalLine(value.type, "paper type", 40) ?? null,
    url: value.url ? saveableUrl(value.url) : null,
    volume: optionalLine(value.volume, "paper volume", 50) ?? null,
    issue: optionalLine(value.issue, "paper issue", 50) ?? null,
    pages: optionalLine(value.pages, "paper pages", 100) ?? null,
    firstAuthor: optionalLine(value.firstAuthor, "paper first author", 200) ?? null,
    correspondingAuthors: optionalAuthors(value.correspondingAuthors) ?? [],
    affiliations: optionalAuthors(value.affiliations) ?? [],
    firstAffiliation: optionalLine(value.firstAffiliation, "paper first affiliation", 500) ?? null,
  };
}

function optionalArticleRecovery(v: unknown): ArticleRecovery | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("articleRecovery must be an object");
  const value = v as Record<string, unknown>;
  if (!["unneeded", "not_found", "candidates", "resolved"].includes(String(value.status))) throw new Error("invalid article recovery status");
  const list = (raw: unknown, max: number, chars: number): string[] => {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > max) throw new Error("invalid article recovery list");
    return raw.map((item) => optionalLine(item, "article recovery item", chars) ?? "").filter(Boolean);
  };
  const candidate = (raw: unknown): PaperCandidate => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid article recovery candidate");
    const row = raw as Record<string, unknown>;
    const provider = String(row.provider);
    const match = String(row.match);
    if (!["openalex", "crossref", "pubmed", "arxiv", "url"].includes(provider)) throw new Error("invalid article candidate provider");
    if (!["doi", "url", "title", "author", "topic", "keywords"].includes(match)) throw new Error("invalid article candidate match");
    return {
      url: saveableUrl(row.url),
      title: optionalLine(row.title, "candidate title", 300) ?? "Untitled paper",
      authors: optionalAuthors(row.authors) ?? [],
      year: optionalYear(row.year) ?? null,
      venue: optionalLine(row.venue, "candidate venue", 300) ?? null,
      doi: optionalDoi(row.doi) ?? null,
      kind: optionalLine(row.kind, "candidate kind", 40) ?? null,
      provider: provider as PaperCandidate["provider"],
      match: match as PaperCandidate["match"],
      savedId: optionalLine(row.savedId, "candidate saved id", 80) ?? null,
    };
  };
  const candidates = value.candidates === undefined || value.candidates === null ? [] : value.candidates;
  if (!Array.isArray(candidates) || candidates.length > 3) throw new Error("articleRecovery accepts at most three candidates");
  return {
    status: value.status as ArticleRecovery["status"],
    queries: list(value.queries, 12, 500),
    candidates: candidates.map(candidate),
    selected: value.selected ? candidate(value.selected) : null,
    reason: optionalLine(value.reason, "article recovery reason", 1000) ?? null,
  };
}

function optionalArticleEvidence(v: unknown): import("./types").ArticleEvidence[] | undefined {
  if (v === undefined) return undefined;
  if (v === null) return [];
  if (!Array.isArray(v) || v.length > 40) throw new Error("articleEvidence must contain at most 40 excerpts");
  const seen = new Set<string>();
  return v.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid article evidence");
    const row = item as Record<string, unknown>;
    const id = optionalLine(row.id, "evidence id", 80);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const sourceUrl = typeof row.sourceUrl === "string" ? saveableUrl(row.sourceUrl) : "";
    let text = "";
    if (typeof row.text === "string") {
      text = row.text.replace(/\r\n?/g, "\n").replace(CONTROL, " ").replace(/[\t ]+/g, " ").trim();
      if (text.length > 4000) throw new Error("evidence text is longer than 4000 characters");
    }
    return [{
      id,
      section: optionalLine(row.section, "evidence section", 120) ?? "article",
      text,
      sourceUrl,
    }];
  });
}

function optionalLine(v: unknown, field: string, max: number): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") throw new Error(`${field} must be a string`);
  const s = v.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (s.length > max) throw new Error(`${field} is longer than ${max} characters`);
  return s || null;
}

function optionalBrief(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new Error("article brief must be a string");
  const text = v.replace(CONTROL, " ").replace(/\r\n?/g, "\n").trim();
  if (text.length > 12_000) throw new Error("article brief is longer than 12000 characters");
  return text || null;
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
  if (typeof v !== "string" || !METADATA_SOURCES.includes(v as PaperProvider)) throw new Error("metadataSource must be openalex, crossref, pubmed or arxiv");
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
    const articleDoi = item.articlePaper?.doi ? normalizeDoi(item.articlePaper.doi) : null;
    return existing === needle || articleDoi === needle;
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

function mergeArticleMetadata(existing: ArticleMetadata | null | undefined, incoming: ArticleMetadata | null | undefined): ArticleMetadata | null {
  if (!existing) return incoming ?? null;
  if (!incoming) return existing;
  const primary = existing.source === "page" && incoming.source !== "page" ? existing : incoming;
  const secondary = primary === existing ? incoming : existing;
  return {
    title: primary.title ?? secondary.title,
    accountName: primary.accountName ?? secondary.accountName,
    accountAlias: primary.accountAlias ?? secondary.accountAlias,
    author: primary.author ?? secondary.author,
    description: primary.description ?? secondary.description,
    publishedAt: primary.publishedAt ?? secondary.publishedAt,
    coverImage: primary.coverImage ?? secondary.coverImage,
    articleType: primary.articleType === "unknown" ? secondary.articleType : primary.articleType,
    copyright: primary.copyright ?? secondary.copyright,
    source: primary.source,
    affiliations: primary.affiliations?.length ? primary.affiliations : (secondary.affiliations ?? []),
    ...(primary.images?.length || secondary.images?.length
      ? { images: [...new Set([...(primary.images ?? []), ...(secondary.images ?? [])])].slice(0, 32) }
      : {}),
  };
}

function mergeArticlePaper(existing: ArticleRecord["paper"] | null | undefined, incoming: ArticleRecord["paper"] | null | undefined): ArticleRecord["paper"] | null {
  if (!existing) return incoming ?? null;
  if (!incoming) return existing;
  return {
    doi: existing.doi ?? incoming.doi,
    pmid: existing.pmid ?? incoming.pmid,
    arxiv: existing.arxiv ?? incoming.arxiv,
    title: existing.title ?? incoming.title,
    authors: existing.authors.length ? existing.authors : incoming.authors,
    year: existing.year ?? incoming.year,
    venue: existing.venue ?? incoming.venue,
    type: existing.type ?? incoming.type,
    url: existing.url && isWechatArticleUrl(existing.url) && incoming.url && incoming.doi && existing.doi === incoming.doi ? incoming.url : existing.url ?? incoming.url,
    volume: existing.volume ?? incoming.volume,
    issue: existing.issue ?? incoming.issue,
    pages: existing.pages ?? incoming.pages,
    firstAuthor: existing.firstAuthor ?? incoming.firstAuthor,
    correspondingAuthors: existing.correspondingAuthors?.length ? existing.correspondingAuthors : (incoming.correspondingAuthors ?? []),
    affiliations: existing.affiliations?.length ? existing.affiliations : (incoming.affiliations ?? []),
    firstAffiliation: existing.firstAffiliation ?? incoming.firstAffiliation,
  };
}

function mergeArticleUnderstanding(existing: ArticleUnderstanding | null | undefined, incoming: ArticleUnderstanding | null | undefined): ArticleUnderstanding | null {
  if (!incoming || incoming.status === "pending") return existing ?? incoming ?? null;
  if (incoming.status === "unavailable") return existing ?? incoming;
  if (!existing || existing.status === "pending") return incoming;
  if (existing.generatedAt && incoming.generatedAt) return incoming.generatedAt >= existing.generatedAt ? incoming : existing;
  return existing.generatedAt ? existing : incoming;
}

function mergeArticleRecovery(existing: ArticleRecovery | null | undefined, incoming: ArticleRecovery | null | undefined): ArticleRecovery | null {
  if (!incoming || incoming.status === "unneeded") return existing ?? incoming ?? null;
  if (!existing || existing.status === "unneeded") return incoming;
  const rank: Record<ArticleRecovery["status"], number> = { unneeded: 0, not_found: 1, candidates: 2, resolved: 3 };
  return rank[incoming.status] >= rank[existing.status] ? incoming : existing;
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
    articleMetadata: mergeArticleMetadata(primary.articleMetadata, secondary.articleMetadata),
    articlePaper: mergeArticlePaper(primary.articlePaper, secondary.articlePaper),
    articleEvidence: primary.articleEvidence?.length ? primary.articleEvidence : (secondary.articleEvidence ?? []),
    articleContentPath: primary.articleContentPath ?? secondary.articleContentPath ?? null,
    articleRecovery: mergeArticleRecovery(primary.articleRecovery, secondary.articleRecovery),
    articleUnderstanding: mergeArticleUnderstanding(primary.articleUnderstanding, secondary.articleUnderstanding),
    articleMemory: primary.articleMemory ?? secondary.articleMemory ?? null,
    understandingTaskId: primary.understandingTaskId ?? secondary.understandingTaskId ?? null,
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
  const articleMetadata = optionalArticleMetadata(input.articleMetadata);
  const articlePaper = optionalArticlePaper(input.articlePaper);
  const articleEvidence = optionalArticleEvidence(input.articleEvidence);
  const articleRecovery = optionalArticleRecovery(input.articleRecovery);
  const articleUnderstanding = optionalArticleUnderstanding(input.articleUnderstanding);
  const articleMemory = optionalArticleMemory(input.articleMemory);
  const articleContentPath = optionalLine(input.articleContentPath, "article content path", 1000);
  const understandingTaskId = optionalLine(input.understandingTaskId, "understanding task id", 80);
  const { taskId, rootId } = taskProvenance(input.taskId);
  const store = db();
  const now = Date.now();
  // The same status can arrive via an old handle, a mobile URL or a later API read.
  const statusId = xPostIdOf(url);
  const byUrl = store.savedSourceByUrl(url) ?? (statusId
    ? store.savedSources(LIBRARY.maxItems).find(item => xPostIdOf(item.url) === statusId)
    : undefined);
  const byArticle = articleUrl ? sourceByArticle(articleUrl) : null;
  // The same DOI is the same work even when two catalogs or a publisher redirect offer different
  // landing-page URLs. This is a deliberate, exact-identifier dedupe; similar titles never merge.
  const byDoi = metadata.doi ? sourceByDoi(metadata.doi) : null;
  const candidates = [byUrl, byArticle, byDoi]
    .filter((item): item is SavedSource => !!item)
    .filter((item, index, all) => all.findIndex((other) => other.id === item.id) === index) as LibrarySource[];
  const existing = candidates.sort((a, b) => Number(b.url === url) - Number(a.url === url) || Number(!isWechatArticleUrl(b.url)) - Number(!isWechatArticleUrl(a.url)))[0] ?? null;
  if (articleUnderstanding) validateArticleUnderstanding(articleUnderstanding, articleEvidence?.length ? articleEvidence : (existing?.articleEvidence ?? []));
  const mergedBy: "url" | "doi" | "article" | undefined =
    candidates.length > 1 ? "article" : byUrl ? "url" : byArticle ? "article" : byDoi ? "doi" : undefined;

  if (existing) {
    const verifiedPost = statusId && metadata.authors?.length && tags?.includes("x");
    let item: LibrarySource = verifiedPost || (isWechatArticleUrl(existing.url) && !isWechatArticleUrl(url))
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
    const evidenceChanged = Boolean(articleEvidence?.length && JSON.stringify(articleEvidence) !== JSON.stringify(item.articleEvidence ?? []));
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
      articleMetadata: mergeArticleMetadata(item.articleMetadata, articleMetadata),
      articlePaper: mergeArticlePaper(item.articlePaper, articlePaper),
      articleEvidence: articleEvidence?.length ? articleEvidence : (item.articleEvidence ?? articleEvidence),
      articleRecovery: mergeArticleRecovery(item.articleRecovery, articleRecovery),
      articleUnderstanding: evidenceChanged ? articleUnderstanding ?? null : mergeArticleUnderstanding(item.articleUnderstanding, articleUnderstanding),
      articleMemory: evidenceChanged ? null : (articleMemory ?? item.articleMemory ?? null),
      articleContentPath: articleContentPath ?? item.articleContentPath ?? null,
      understandingTaskId: evidenceChanged ? null : (understandingTaskId ?? item.understandingTaskId ?? null),
    };
    if (articleEvidence?.length && item.articleUnderstanding) validateArticleUnderstanding(item.articleUnderstanding, item.articleEvidence ?? []);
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
    indexRecordDerived(item.id);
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
    ...(articleMetadata !== undefined ? { articleMetadata } : {}),
    ...(articlePaper !== undefined ? { articlePaper } : {}),
    ...(articleEvidence !== undefined ? { articleEvidence } : {}),
    ...(articleContentPath !== undefined ? { articleContentPath } : {}),
    ...(articleRecovery !== undefined ? { articleRecovery } : {}),
    ...(articleUnderstanding !== undefined ? { articleUnderstanding } : {}),
    ...(articleMemory !== undefined ? { articleMemory } : {}),
    ...(understandingTaskId !== undefined ? { understandingTaskId } : {}),
    ...newMetadata(metadata, now),
  };
  store.putSavedSource(item);
  indexRecordDerived(item.id);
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
  const articleMetadata = optionalArticleMetadata(patch.articleMetadata);
  const articlePaper = optionalArticlePaper(patch.articlePaper);
  const articleEvidence = optionalArticleEvidence(patch.articleEvidence);
  const articleRecovery = optionalArticleRecovery(patch.articleRecovery);
  const articleUnderstanding = optionalArticleUnderstanding(patch.articleUnderstanding);
  const articleMemory = optionalArticleMemory(patch.articleMemory);
  const evidenceChanged = Boolean(articleEvidence?.length && JSON.stringify(articleEvidence) !== JSON.stringify(existing.articleEvidence ?? []));
  const articleContentPath = optionalLine(patch.articleContentPath, "article content path", 1000);
  const understandingTaskId = optionalLine(patch.understandingTaskId, "understanding task id", 80);
  const originDetail = optionalLine(patch.originDetail, "origin detail", LIBRARY.originDetailChars);
  if (articleUnderstanding) validateArticleUnderstanding(articleUnderstanding, articleEvidence !== undefined ? articleEvidence ?? [] : (existing.articleEvidence ?? []));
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
  if (articleMetadata !== undefined) {
    item.articleMetadata = articleMetadata;
    fields.push("articleMetadata");
  }
  if (articlePaper !== undefined) {
    item.articlePaper = articlePaper;
    fields.push("articlePaper");
  }
  if (articleEvidence !== undefined) {
    item.articleEvidence = articleEvidence;
    fields.push("articleEvidence");
  }
  if (articleRecovery !== undefined) {
    item.articleRecovery = articleRecovery;
    fields.push("articleRecovery");
  }
  if (articleUnderstanding !== undefined || evidenceChanged) {
    item.articleUnderstanding = articleUnderstanding;
    fields.push("articleUnderstanding");
  }
  if (articleMemory !== undefined) {
    item.articleMemory = articleMemory;
    fields.push("articleMemory");
  }
  if (articleContentPath !== undefined) {
    item.articleContentPath = articleContentPath;
    fields.push("articleContentPath");
  }
  if (understandingTaskId !== undefined) {
    item.understandingTaskId = understandingTaskId;
    fields.push("understandingTaskId");
  }
  if (originDetail !== undefined) {
    item.originDetail = originDetail;
    fields.push("originDetail");
  }
  if (authors !== undefined || year !== undefined || venue !== undefined || doi !== undefined) {
    // Once a person corrects catalog metadata, the row is no longer a faithful copy of the record.
    item.metadataSource = null;
    item.metadataFetchedAt = null;
  }
  if (articleMemory?.status === "disabled" || fields.some(key => ["title", "note", "doi", "articleEvidence"].includes(key))) {
    invalidateKnowledgeSource({sourceKind: "source", sourceId: id, reason: "library.update"});
  }
  store.putSavedSource(item);
  indexRecordDerived(item.id);
  store.ledger({ taskId: item.taskId, runId: null, action: "library.update", initiator: "person", device: actor?.device ?? null, detail: { source: id, fields } });
  return item;
}

export function removeSource(id: string, actor: Actor = null): boolean {
  const store = db();
  const existing = store.savedSource(id);
  if (!existing) return false;
  try {
    const { forgetKnowledgeSource } = require("./knowledge/extract") as typeof import("./knowledge/extract");
    forgetKnowledgeSource("source", id);
  } catch {
    invalidateKnowledgeSource({sourceKind: "source", sourceId: id, reason: "library.remove"});
  }
  store.deleteSavedSource(id);
  store.ledger({ taskId: existing.taskId, runId: null, action: "library.remove", initiator: "person", device: actor?.device ?? null, detail: { source: id, url: existing.url } });
  return true;
}

/** Internal article extraction/understanding patches are daemon writes, not person metadata edits. */
export function updateArticleSource(id: string, patch: UpdateSourceInput): SavedSource {
  const previous = db().savedSource(id);
  if (!previous) throw new Error("no such saved source");
  const articleMetadata = optionalArticleMetadata(patch.articleMetadata);
  const articlePaper = optionalArticlePaper(patch.articlePaper);
  const articleEvidence = optionalArticleEvidence(patch.articleEvidence);
  const articleRecovery = optionalArticleRecovery(patch.articleRecovery);
  const articleUnderstanding = optionalArticleUnderstanding(patch.articleUnderstanding);
  const articleMemory = optionalArticleMemory(patch.articleMemory);
  const evidenceChanged = Boolean(articleEvidence?.length && JSON.stringify(articleEvidence) !== JSON.stringify(previous.articleEvidence ?? []));
  const item = updateSource(id, {
    ...patch,
    articleMetadata: articleMetadata === undefined ? undefined : mergeArticleMetadata(previous.articleMetadata, articleMetadata),
    articlePaper: articlePaper === undefined ? undefined : mergeArticlePaper(previous.articlePaper, articlePaper),
    articleEvidence: articleEvidence?.length ? articleEvidence : undefined,
    articleRecovery: articleRecovery === undefined ? undefined : mergeArticleRecovery(previous.articleRecovery, articleRecovery),
    articleUnderstanding: articleUnderstanding === undefined ? undefined : mergeArticleUnderstanding(previous.articleUnderstanding, articleUnderstanding),
    articleMemory,
    articleContentPath: patch.articleContentPath,
  });
  const metadataEdited = ["authors", "year", "venue", "doi"].some((field) => patch[field as keyof UpdateSourceInput] !== undefined);
  if (metadataEdited) {
    const restored = { ...item, metadataSource: previous.metadataSource, metadataFetchedAt: previous.metadataFetchedAt };
    db().putSavedSource(restored);
    return restored;
  }
  return item;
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
    indexRecordDerived(item.id);
    store.ledger({ taskId: item.taskId, runId: null, action: "library.check", initiator: "person", device: actor?.device ?? null, detail: { source: id, url: item.url, status: item.status, httpStatus: page.status } });
    return item;
  } finally {
    checking.delete(id);
  }
}

/** Case-insensitive substring search over saved metadata and structured readings, never page bodies. */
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
      item.id,
      item.title ?? "",
      item.url,
      ...(item.authors ?? []),
      item.venue ?? "",
      item.doi ?? "",
      item.year == null ? "" : String(item.year),
      item.note,
      item.tags.join(" "),
      item.origin,
      item.originDetail ?? "",
      item.status,
      articleSearchText(item),
    ].join("\n").toLowerCase();
    if (hay.includes(needle)) return true;
    return (["zh", "en"] as const).some(language => {
      const card = libraryCard(item, language);
      return [...card.topics, card.kind, card.summary].join("\n").toLowerCase().includes(needle);
    });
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
