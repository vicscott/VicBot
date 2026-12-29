import { db } from "../store";
import { normalizeDoi } from "../lookup";
import { normalizeUrl } from "../urls";
import { redactSourceText, safeSourceUrl } from "./source-format";
import { researchSource as providerResearchSource, searchResearchSources as providerSearch } from "./source-service";
import {
  SOURCE_LIMITS,
  type ResearchEvidenceKind,
  type ResearchSourceBasis,
  type ResearchSourceHit,
  type ResearchSourceIdentity,
  type ResearchSourceMaterialText,
  type ResearchSourcePart,
  type ResearchSourceProvenance,
  type ResearchSourceRead,
  type ResearchSourceReadPart,
  type ResearchSourceRecord,
  type ResearchSourceSearch,
} from "./source-contract";
import type { Grant } from "../context/scope";
import type { ArticleMetadata, SavedSourceOrigin, SavedSourceStatus, UnderstandingStatus } from "../types";

/**
 * The one boundary between the host tools and an Evidence Service implementation.
 *
 * `source-service.ts` is the local fallback, but the production service in the other tree returns a
 * richer envelope (`{ ok, status, reason, source }` and `{ hits, ... }`) rather than the local
 * normalized record. This adapter accepts either shape and normalizes it for the tool layer, so a
 * production module can be copied into the tools tree for integration testing without changing the
 * gateway, protocol or tool handlers.
 */

type Obj = Record<string, unknown>;

const isRecord = (value: unknown): value is Obj => !!value && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const number = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item.trim()).map((item) => item.trim()) : [];

function localRecord(value: unknown): value is ResearchSourceRecord {
  return isRecord(value) && typeof value.id === "string" && typeof value.version === "string" &&
    isRecord(value.provenance) && isRecord(value.parts) && Array.isArray(value.evidence) && Array.isArray(value.materials);
}

function localSearch(value: unknown): value is ResearchSourceSearch {
  return isRecord(value) && Array.isArray(value.sources) && typeof value.query === "string";
}

function productionResult(value: unknown): value is Obj & { ok: boolean; status: string; source: unknown } {
  return isRecord(value) && typeof value.ok === "boolean" && "source" in value && "status" in value;
}

function productionSearch(value: unknown): value is Obj & { hits: unknown[]; status: string } {
  return isRecord(value) && Array.isArray(value.hits) && typeof value.status === "string";
}

function originOf(value: unknown): SavedSourceOrigin {
  return value === "manual" || value === "observed" || value === "reported" || value === "cited" ? value : "manual";
}

function statusOf(value: unknown): SavedSourceStatus {
  return value === "unchecked" || value === "reachable" || value === "unreadable" || value === "blocked" || value === "failed" ? value : "unchecked";
}

function identitiesOf(value: unknown): ResearchSourceIdentity[] {
  const out: ResearchSourceIdentity[] = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (!isRecord(item)) continue;
    const kind = item.kind;
    if (kind === "url") {
      const url = safeSourceUrl(string(item.value));
      if (url) out.push({ kind: "url", value: url, verified: item.verified === true });
    } else if (kind === "doi" || kind === "pmid" || kind === "arxiv") {
      const value = string(item.value);
      if (value) out.push({ kind, value, verified: item.verified === true });
    }
  }
  return out;
}

function materialPart(kind: string): ResearchSourcePart | null {
  if (kind === "wechat-body") return "wechat";
  if (kind === "paper-fulltext" || kind === "author-abstract") return "paper";
  if (kind === "source-body") return "web";
  return null;
}

function materialBasis(kind: string, evidenceId: string | null): ResearchSourceBasis {
  if (kind === "author-abstract") return "abstract";
  if (evidenceId === "content") return kind === "wechat-body" ? "saved-article-text" : "saved-page-text";
  return "evidence-excerpts";
}

function evidenceKindOf(kind: string): ResearchEvidenceKind {
  if (kind === "wechat-body") return "wechat";
  if (kind === "paper-fulltext" || kind === "author-abstract") return "paper";
  return "source";
}

function readingOf(value: unknown): ResearchSourceRecord["reading"] {
  if (!isRecord(value)) return null;
  const claims = Array.isArray(value.claims) ? value.claims.filter(isRecord) : [];
  const texts = (field: string): string[] => claims.filter((claim) => claim.field === field).map((claim) => string(claim.text) ?? "").filter(Boolean);
  return {
    status: (value.status === "complete" || value.status === "partial" || value.status === "unavailable" || value.status === "pending" ? value.status : "pending") as UnderstandingStatus,
    language: value.language === "en" ? "en" : "zh",
    researchQuestion: texts("research-question")[0] ?? null,
    conclusions: texts("conclusion"),
    methods: texts("method"),
    findings: texts("finding"),
    limitations: texts("limitation"),
    keywords: strings(value.keywords),
    gaps: strings(value.gaps),
    generatedAt: number(value.generatedAt),
    briefGeneratedAt: null,
    briefChars: typeof value.briefText === "string" ? value.briefText.length : 0,
  };
}

function eventsOf(updatedAt: number, savedAt: number, readingGeneratedAt: number | null): ResearchSourceRecord["events"] {
  const events: ResearchSourceRecord["events"] = [{ at: savedAt || updatedAt, action: "saved" }];
  if (updatedAt > savedAt) events.push({ at: updatedAt, action: "updated" });
  if (readingGeneratedAt) events.push({ at: readingGeneratedAt, action: "reading-generated" });
  return events.sort((a, b) => b.at - a.at);
}

function productionView(value: unknown): ResearchSourceRecord {
  if (!isRecord(value)) throw new Error("no such saved source in this grant");
  const catalog = isRecord(value.catalog) ? value.catalog : {};
  const rawMaterials = Array.isArray(value.materials) ? value.materials.filter(isRecord) : [];
  const derived = Array.isArray(value.derived) ? value.derived.filter(isRecord) : [];
  const version = string(value.version) ?? "0";
  const doi = normalizeDoi(catalog.doi ?? null);
  const pmid = string(catalog.pmid);
  const arxiv = string(catalog.arxiv);
  const identities = identitiesOf(value.identities);
  const materials: ResearchSourceMaterialText[] = [];
  const evidence: ResearchSourceRecord["evidence"] = [];
  let abstractText: string | null = null;
  let description: string | null = null;
  for (const [index, material] of rawMaterials.entries()) {
    const kind = string(material.kind) ?? "";
    const text = string(material.text);
    if (!text) continue;
    const locator = isRecord(material.locator) ? material.locator : {};
    const evidenceId = string(locator.evidenceId);
    const part = materialPart(kind);
    if (part) {
      materials.push({
        part,
        basis: materialBasis(kind, evidenceId),
        text,
        chars: text.length,
        truncated: material.truncated === true,
        evidenceIds: strings(material.evidenceIds),
      });
    }
    if (kind === "author-abstract" && !abstractText) abstractText = text.slice(0, SOURCE_LIMITS.abstractChars);
    if (kind === "bibliographic" && evidenceId === "metadata-description" && !description) description = text;
    if (kind !== "bibliographic" && evidenceId !== "content" && evidenceId !== "metadata-description") {
      evidence.push({
        id: evidenceId ?? `${kind}:${index + 1}`,
        kind: evidenceKindOf(kind),
        section: string(locator.section) ?? kind,
        text,
        sourceUrl: safeSourceUrl(string(locator.url)),
      });
    }
  }
  const note = string(catalog.note) ?? string(derived.find((item) => item.kind === "library-note")?.text) ?? "";
  const wechat = materials.some((item) => item.part === "wechat") || !!string(catalog.articleUrl);
  const paper = materials.some((item) => item.part === "paper") || !!doi || !!string(catalog.paperTitle);
  const kind = wechat && paper ? "wechat-paper" : wechat ? "wechat" : paper ? "paper" : "web";
  const contentMaterial = materials.find((item) => item.basis === "saved-article-text" || item.basis === "saved-page-text");
  const savedActivity = Array.isArray(value.activities) ? value.activities.find((activity) => isRecord(activity) && activity.kind === "saved") : null;
  const savedAt = savedActivity && isRecord(savedActivity) ? number(savedActivity.at) ?? 0 : 0;
  const updatedAt = Number(version) || savedAt;
  const status = statusOf(isRecord(value.availability) ? value.availability.link : null);
  const provenance: ResearchSourceProvenance = {
    url: safeSourceUrl(string(catalog.savedUrl)),
    articleUrl: safeSourceUrl(string(catalog.articleUrl)),
    origin: originOf(catalog.origin),
    savedAt: savedAt || updatedAt,
    updatedAt,
    status,
    checkedAt: null,
    httpStatus: null,
    contentType: null,
  };
  const wechatMaterials = materials.filter((item) => item.part === "wechat");
  const paperMaterials = materials.filter((item) => item.part === "paper");
  const wechatContent = wechatMaterials.find((item) => item.basis === "saved-article-text");
  const paperContent = paperMaterials.find((item) => item.basis === "saved-page-text");
  const articleMemory = isRecord(value.articleMemory) ? value.articleMemory : null;
  return {
    id: string(value.id) ?? "",
    version,
    kind,
    title: string(value.title) ?? string(catalog.title) ?? string(catalog.paperTitle) ?? string(value.id) ?? "",
    identities,
    doi,
    pmid,
    arxiv,
    authors: strings(catalog.authors),
    year: number(catalog.year),
    venue: string(catalog.venue),
    metadataSource: null,
    metadataFetchedAt: null,
    article: {
      title: string(catalog.articleTitle),
      accountName: string(catalog.accountName),
      accountAlias: null,
      author: string(catalog.articleAuthor),
      description,
      publishedAt: string(catalog.publishedAt),
      articleType: "unknown" as ArticleMetadata["articleType"],
      source: null,
      affiliations: [],
    },
    paper: {
      doi,
      pmid,
      arxiv,
      title: string(catalog.paperTitle),
      authors: strings(catalog.authors),
      year: number(catalog.year),
      venue: string(catalog.venue),
      type: null,
      url: doi ? safeSourceUrl(`https://doi.org/${doi}`) : null,
      volume: null,
      issue: null,
      pages: null,
      firstAuthor: null,
      correspondingAuthors: [],
      affiliations: [],
      firstAffiliation: null,
    },
    abstractText,
    abstractChars: abstractText?.length ?? 0,
    note,
    provenance,
    content: contentMaterial ? { part: contentMaterial.part, chars: contentMaterial.chars, truncated: contentMaterial.truncated } : null,
    materials,
    evidence,
    parts: {
      wechat: {
        content: !!wechatContent,
        contentChars: wechatContent?.chars ?? 0,
        evidence: wechatMaterials.filter((item) => item.basis === "evidence-excerpts").length,
      },
      paper: {
        metadata: paper,
        abstract: !!abstractText,
        pageText: !!paperContent,
        pageTextChars: paperContent?.chars ?? 0,
        evidence: paperMaterials.filter((item) => item.basis === "evidence-excerpts").length,
      },
      web: {
        content: materials.some((item) => item.part === "web" && item.basis === "saved-page-text"),
        contentChars: materials.find((item) => item.part === "web" && item.basis === "saved-page-text")?.chars ?? 0,
      },
    },
    reading: readingOf(value.reading),
    memory: articleMemory
      ? { status: string(articleMemory.status) ?? "not_requested", updatedAt: number(articleMemory.updatedAt), verifiedAt: number(articleMemory.verifiedAt) }
      : null,
    recovery: null,
    events: eventsOf(updatedAt, provenance.savedAt, readingOf(value.reading)?.generatedAt ?? null),
  };
}

function identityValue(identities: ResearchSourceIdentity[], kind: ResearchSourceIdentity["kind"]): string | null {
  return identities.find((identity) => identity.kind === kind)?.value ?? null;
}

function productionHit(value: unknown): ResearchSourceHit | null {
  if (!isRecord(value)) throw new Error("the evidence service returned an invalid search hit");
  const identities = identitiesOf(value.identities);
  const doi = identityValue(identities, "doi");
  const pmid = identityValue(identities, "pmid");
  const arxiv = identityValue(identities, "arxiv");
  const matches = Array.isArray(value.matches) ? value.matches.filter(isRecord) : [];
  const usable = matches.filter((match) => string(match.textKind) !== "library-note");
  // The person's note is not a search surface. A hit that touched it is dropped even when another
  // field also matched, so the result cannot confirm what the private note says.
  if (matches.some((match) => string(match.textKind) === "library-note") || string(value.material) === "library-note") return null;
  if (!usable.length && matches.length) return null;
  const kinds = new Set(usable.map((match) => string(match.textKind) ?? ""));
  const material = string(value.material) === "library-note" ? (string(usable[0]?.textKind) ?? "") : string(value.material) ?? "";
  const snippet = string(usable[0]?.snippet) ?? string(value.snippet) ?? "";
  const wechat = kinds.has("wechat-body") || material === "wechat-body";
  const paper = kinds.has("paper-fulltext") || kinds.has("author-abstract") || material === "paper-fulltext" || !!doi || !!pmid || !!arxiv;
  const kind = wechat && paper ? "wechat-paper" : wechat ? "wechat" : paper ? "paper" : "web";
  const version = string(value.version) ?? "0";
  return {
    id: string(value.sourceId) ?? "",
    version,
    kind,
    title: string(value.title) ?? string(value.sourceId) ?? "",
    doi,
    pmid,
    arxiv,
    authors: [],
    year: null,
    venue: null,
    why: [...new Set([...usable.flatMap((match) => strings(match.terms)), ...strings(value.terms)])],
    excerpt: redactSourceText(snippet).slice(0, SOURCE_LIMITS.excerptChars),
    excerptKind: material === "bibliographic" ? "metadata" : "evidence",
    provenance: {
      url: identityValue(identities, "url"),
      articleUrl: null,
      origin: "manual",
      savedAt: 0,
      updatedAt: Number(version) || 0,
      status: "unchecked",
      checkedAt: null,
      httpStatus: null,
      contentType: null,
    },
    availability: {
      wechatText: material === "wechat-body" || kinds.has("wechat-body"),
      paperText: material === "paper-fulltext" || kinds.has("paper-fulltext"),
      paperEvidence: matches.filter((match) => string(match.textKind) === "paper-fulltext").length,
      evidence: matches.length,
      understanding: material === "understanding" || kinds.has("understanding"),
    },
  };
}

export function loadResearchSource(id: string, grant: Grant): ResearchSourceRecord {
  const raw = providerResearchSource(id, grant) as unknown;
  if (productionResult(raw)) {
    if (!raw.ok || !raw.source) {
      throw new Error(raw.status === "version-changed"
        ? "the saved source changed while it was read; request fresh evidence"
        : "no such saved source in this grant");
    }
    return productionView(raw.source);
  }
  if (localRecord(raw)) return raw;
  throw new Error("the evidence service returned an unsupported source shape");
}

function sourceDoi(source: { doi?: string | null; articlePaper?: { doi?: string | null } | null }): string | null {
  return normalizeDoi(source.doi ?? source.articlePaper?.doi ?? null);
}

function hitFromRecord(record: ResearchSourceRecord, why: string[]): ResearchSourceHit {
  const evidence = record.evidence.find((item) => item.kind !== "source") ?? record.evidence[0];
  const excerpt = evidence?.text ?? record.article?.description ?? record.title;
  return {
    id: record.id,
    version: record.version,
    kind: record.kind,
    title: record.title,
    doi: record.doi,
    pmid: record.pmid,
    arxiv: record.arxiv,
    authors: record.authors,
    year: record.year,
    venue: record.venue,
    why,
    excerpt: redactSourceText(excerpt).slice(0, SOURCE_LIMITS.excerptChars),
    excerptKind: evidence ? "evidence" : "metadata",
    provenance: record.provenance,
    availability: {
      wechatText: record.parts.wechat.content,
      paperText: record.parts.paper.pageText,
      paperEvidence: record.parts.paper.evidence,
      evidence: record.evidence.length,
      understanding: !!record.reading,
    },
  };
}

/** A DOI, public URL or library id is an exact lookup, never a lexical scan that might rank a lookalike first. */
function exactLookup(query: string, grant: Grant): ResearchSourceHit | null | undefined {
  const text = query.trim();
  const id = /^lib_[a-z0-9]+$/i.test(text);
  const doi = normalizeDoi(text);
  const url = normalizeUrl(text);
  if (!id && !doi && !url) return undefined;
  let sourceId: string | null = null;
  if (id) {
    sourceId = text;
  } else {
    const source = db().savedSources().find((item) => doi
      ? sourceDoi(item) === doi
      : [item.url, item.articleUrl].some((value) => !!value && normalizeUrl(value) === url));
    sourceId = source?.id ?? null;
  }
  if (!sourceId) return null;
  try {
    return hitFromRecord(loadResearchSource(sourceId, grant), [id ? "id" : doi ? "doi" : "url"]);
  } catch {
    return null;
  }
}

export function searchResearchSourcesForTools(query: string, grant: Grant, limit: number): ResearchSourceSearch {
  const exact = exactLookup(query, grant);
  if (exact !== undefined) {
    return { query, sources: exact ? [exact] : [], total: exact ? 1 : 0, truncated: false, gaps: [] };
  }
  const raw = providerSearch(query, grant, limit) as unknown;
  if (productionSearch(raw)) {
    if (raw.status === "denied") throw new Error("this role does not read saved sources");
    const sources = raw.hits.slice(0, limit).map(productionHit).filter((hit): hit is ResearchSourceHit => !!hit);
    const total = number(raw.total) ?? sources.length;
    return {
      query: string(raw.query) ?? query,
      sources,
      total,
      truncated: total > sources.length,
      gaps: strings(raw.gaps),
    };
  }
  if (localSearch(raw)) return raw;
  throw new Error("the evidence service returned an unsupported search shape");
}

function joinEvidence(items: readonly ResearchSourceRecord["evidence"][number][], maxChars: number): { text: string; chars: number; truncated: boolean; evidenceIds: string[] } {
  const chunks: string[] = [];
  const evidenceIds: string[] = [];
  let used = 0;
  let truncated = false;
  for (const item of items) {
    if (used >= maxChars) {
      truncated = true;
      break;
    }
    const label = `[${item.id}] ${item.section}\n${redactSourceText(item.text)}`;
    const room = maxChars - used;
    const piece = label.length > room ? label.slice(0, room) : label;
    chunks.push(piece);
    evidenceIds.push(item.id);
    used += piece.length;
    if (piece.length < label.length) {
      truncated = true;
      break;
    }
  }
  return { text: chunks.join("\n\n"), chars: used, truncated, evidenceIds };
}

function partText(record: ResearchSourceRecord, part: ResearchSourcePart, maxChars: number): ResearchSourceReadPart | null {
  const materials = record.materials.filter((material) => material.part === part);
  const saved = materials.find((material) => material.basis === "saved-article-text" || material.basis === "saved-page-text");
  if (saved) {
    const full = redactSourceText(saved.text);
    const text = full.slice(0, maxChars);
    return {
      part,
      basis: saved.basis,
      text,
      chars: saved.chars,
      truncated: saved.truncated || text.length < full.length,
      evidenceIds: saved.evidenceIds,
    };
  }
  const evidence = record.evidence.filter((item) => part === "web" ? item.kind === "source" : item.kind === part);
  if (evidence.length) {
    const joined = joinEvidence(evidence, maxChars);
    if (joined.text) return { part, basis: "evidence-excerpts", ...joined };
  }
  const abstract = materials.find((material) => material.basis === "abstract");
  if (part === "paper" && abstract) {
    const full = redactSourceText(abstract.text);
    const text = full.slice(0, maxChars);
    return {
      part,
      basis: "abstract",
      text,
      chars: abstract.chars,
      truncated: abstract.truncated || text.length < full.length,
      evidenceIds: abstract.evidenceIds,
    };
  }
  if (part === "paper" && record.abstractText) {
    const full = redactSourceText(record.abstractText);
    const text = full.slice(0, maxChars);
    return {
      part,
      basis: "abstract",
      text,
      chars: record.abstractChars,
      truncated: text.length < full.length,
      evidenceIds: [],
    };
  }
  return null;
}

/** Read bounded text from whichever service produced the record. */
export function readResearchSourceForTools(
  id: string,
  grant: Grant,
  part: "auto" | ResearchSourcePart,
  maxChars: number,
): ResearchSourceRead {
  const record = loadResearchSource(id, grant);
  const budget = Math.max(1, Math.min(SOURCE_LIMITS.readMaxChars, Number.isFinite(maxChars) ? Math.floor(maxChars) : SOURCE_LIMITS.readDefaultChars));
  const selected: ResearchSourcePart[] = part === "auto"
    ? record.kind === "wechat-paper" ? ["wechat", "paper"]
      : record.kind === "wechat" ? ["wechat"]
        : record.kind === "paper" ? ["paper"] : ["web"]
    : [part];
  const perPart = Math.max(1, Math.floor(budget / Math.max(1, selected.length)));
  const parts: ResearchSourceReadPart[] = [];
  const omitted: string[] = [];
  for (const selectedPart of selected) {
    const built = partText(record, selectedPart, perPart);
    if (built) parts.push(built);
    else omitted.push(selectedPart);
  }
  return {
    id: record.id,
    version: record.version,
    kind: record.kind,
    part,
    maxChars: budget,
    usedChars: parts.reduce((sum, item) => sum + item.text.length, 0),
    parts,
    omitted,
    provenance: record.provenance,
  };
}
