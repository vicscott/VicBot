import type { DisclosureLevel, Grant, MemoryPurpose, MemoryRecipient } from "../context/scope";
import { SOURCE_LIMITS, type ResearchSourceHit, type ResearchSourceReading, type ResearchSourceRecord } from "./source-contract";
import { redactSourceText } from "./source-format";
import { loadResearchSource, readResearchSourceForTools, searchResearchSourcesForTools } from "./source-provider";

/**
 * The seven source tools behind the Memory Gateway.
 *
 * The gateway has already re-read the task, attempt, grant, memory epoch and budget before this
 * file runs. These handlers only shape an authorized saved source for the recipient: a person's note
 * and recall state stay on the host, every URL loses its query string, and a saved artifact is read
 * through the bounded reader in `article-store` rather than by naming a filesystem path.
 */

export interface SourceToolContext {
  taskId: string;
  attemptId: string;
  grant: Grant;
  recipient: MemoryRecipient;
  purpose: MemoryPurpose;
}

export interface SourceToolResult {
  level: DisclosureLevel;
  result: unknown;
}

type Input = Record<string, unknown>;

function text(input: Input, name: string, max: number, required = false): string | undefined {
  const value = input[name];
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`${name} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  const trimmed = value.trim();
  if (!trimmed && required) throw new Error(`${name} is required`);
  return trimmed.slice(0, max);
}

function integer(input: Input, name: string, min: number, max: number, fallback: number): number {
  const value = input[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function choice<T extends string>(input: Input, name: string, allowed: readonly T[], fallback: T): T {
  const value = input[name];
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new Error(`${name} must be one of ${allowed.join(", ")}`);
  return value as T;
}

function clean(value: string | null): string | null {
  return value ? redactSourceText(value) : null;
}

function metadataView(record: ResearchSourceRecord): Record<string, unknown> {
  return {
    id: record.id,
    version: record.version,
    kind: record.kind,
    title: redactSourceText(record.title),
    identities: record.identities.map((identity) => ({ ...identity, value: redactSourceText(identity.value) })),
    doi: record.doi,
    pmid: record.pmid,
    arxiv: record.arxiv,
    authors: record.authors.map(redactSourceText),
    year: record.year,
    venue: clean(record.venue),
    metadataSource: record.metadataSource,
    metadataFetchedAt: record.metadataFetchedAt,
    article: record.article
      ? {
          ...record.article,
          title: clean(record.article.title),
          accountName: clean(record.article.accountName),
          accountAlias: clean(record.article.accountAlias),
          author: clean(record.article.author),
          description: clean(record.article.description),
          publishedAt: clean(record.article.publishedAt),
          affiliations: record.article.affiliations.map(redactSourceText),
        }
      : null,
    paper: record.paper
      ? {
          ...record.paper,
          title: clean(record.paper.title),
          authors: record.paper.authors.map(redactSourceText),
          venue: clean(record.paper.venue),
          firstAuthor: clean(record.paper.firstAuthor),
          correspondingAuthors: record.paper.correspondingAuthors.map(redactSourceText),
          affiliations: record.paper.affiliations.map(redactSourceText),
          firstAffiliation: clean(record.paper.firstAffiliation),
        }
      : null,
    provenance: record.provenance,
  };
}

function readingView(reading: ResearchSourceReading | null): ResearchSourceReading | null {
  if (!reading) return null;
  const clean = (values: string[]): string[] => values.map(redactSourceText);
  return {
    ...reading,
    researchQuestion: reading.researchQuestion ? redactSourceText(reading.researchQuestion) : null,
    conclusions: clean(reading.conclusions),
    methods: clean(reading.methods),
    findings: clean(reading.findings),
    limitations: clean(reading.limitations),
    keywords: clean(reading.keywords),
    gaps: clean(reading.gaps),
  };
}

function sourceSearch(input: Input, ctx: SourceToolContext): SourceToolResult {
  const query = text(input, "query", 512, true)!;
  const limit = integer(input, "limit", 1, 20, 8);
  const kind = choice(input, "kind", ["all", "wechat", "paper"] as const, "all");
  const found = searchResearchSourcesForTools(query, ctx.grant, Math.min(SOURCE_LIMITS.searchMax, limit * 4));
  const filtered: ResearchSourceHit[] = kind === "all"
    ? found.sources
    : found.sources.filter((source) => kind === "paper"
      ? source.kind === "paper" || source.kind === "wechat-paper"
      : source.kind === "wechat" || source.kind === "wechat-paper");
  return {
    level: "project",
    result: {
      query,
      sources: filtered.slice(0, limit).map((source) => ({
        ...source,
        title: redactSourceText(source.title),
        authors: source.authors.map(redactSourceText),
        venue: clean(source.venue),
        excerpt: redactSourceText(source.excerpt),
      })),
      total: filtered.length,
      truncated: filtered.length > limit || found.truncated,
      gaps: found.gaps,
    },
  };
}

function sourceGet(input: Input, ctx: SourceToolContext): SourceToolResult {
  const id = text(input, "id", 120, true)!;
  const record = loadResearchSource(id, ctx.grant);
  return {
    level: "project",
    result: {
      ...metadataView(record),
      abstract: record.abstractText ? redactSourceText(record.abstractText) : null,
      abstractChars: record.abstractChars,
      note: ctx.recipient === "pi" ? record.note : undefined,
      noteWithheld: ctx.recipient === "pi" ? undefined : true,
      reading: readingView(record.reading),
      fullText: {
        stored: record.content !== null,
        chars: record.content?.chars ?? 0,
        parts: {
          wechat: record.parts.wechat.content,
          paper: record.parts.paper.pageText,
          web: record.parts.web.content,
        },
        paperEvidence: record.parts.paper.evidence,
        abstract: !!record.abstractText,
        readTool: "source_read",
      },
      evidence: {
        total: record.evidence.length,
        wechat: record.evidence.filter((item) => item.kind === "wechat").length,
        paper: record.evidence.filter((item) => item.kind === "paper").length,
      },
    },
  };
}

function sourceMetadata(input: Input, ctx: SourceToolContext): SourceToolResult {
  const id = text(input, "id", 120, true)!;
  const record = loadResearchSource(id, ctx.grant);
  return {
    level: "project",
    result: {
      ...metadataView(record),
      abstractAvailable: !!record.abstractText,
      fullTextAvailable: record.content !== null,
      paperFullTextAvailable: record.parts.paper.pageText,
      evidenceCount: record.evidence.length,
    },
  };
}

function sourceRead(input: Input, ctx: SourceToolContext): SourceToolResult {
  const id = text(input, "id", 120, true)!;
  const part = choice(input, "part", ["auto", "wechat", "paper"] as const, "auto");
  const maxChars = integer(input, "maxChars", 500, SOURCE_LIMITS.readMaxChars, SOURCE_LIMITS.readDefaultChars);
  return { level: "project", result: readResearchSourceForTools(id, ctx.grant, part, maxChars) };
}

function sourceEvidence(input: Input, ctx: SourceToolContext): SourceToolResult {
  const id = text(input, "id", 120, true)!;
  const evidenceId = text(input, "evidenceId", 80);
  const limit = integer(input, "limit", 1, 40, 12);
  const record = loadResearchSource(id, ctx.grant);
  let rows = record.evidence;
  if (evidenceId) {
    rows = rows.filter((item) => item.id === evidenceId);
    if (!rows.length) throw new Error("no such evidence in this source");
  }
  const evidence: Record<string, unknown>[] = [];
  let used = 0;
  let clipped = false;
  for (const row of rows) {
    if (evidence.length >= limit) break;
    const room = SOURCE_LIMITS.evidenceTotalChars - used;
    if (room <= 0) break;
    const full = redactSourceText(row.text);
    const body = full.slice(0, Math.min(SOURCE_LIMITS.evidenceChars, room));
    const truncated = body.length < full.length;
    evidence.push({ ...row, section: redactSourceText(row.section), text: body, truncated });
    used += body.length;
    if (truncated) clipped = true;
  }
  return {
    level: "project",
    result: {
      id: record.id,
      version: record.version,
      kind: record.kind,
      title: record.title,
      provenance: record.provenance,
      evidence,
      total: rows.length,
      truncated: clipped || evidence.length < rows.length,
    },
  };
}

function sourceHistory(input: Input, ctx: SourceToolContext): SourceToolResult {
  const id = text(input, "id", 120, true)!;
  const limit = integer(input, "limit", 1, 50, 20);
  const record = loadResearchSource(id, ctx.grant);
  const reading = readingView(record.reading);
  const events = record.events
    .filter((event) => ctx.recipient === "pi" || !event.action.startsWith("memory:"))
    .slice(0, limit);
  return {
    level: "project",
    result: {
      id: record.id,
      version: record.version,
      kind: record.kind,
      title: redactSourceText(record.title),
      status: record.provenance.status,
      savedAt: record.provenance.savedAt,
      updatedAt: record.provenance.updatedAt,
      checkedAt: record.provenance.checkedAt,
      httpStatus: record.provenance.httpStatus,
      contentType: record.provenance.contentType,
      metadataSource: record.metadataSource,
      metadataFetchedAt: record.metadataFetchedAt,
      recovery: record.recovery,
      reading: reading
        ? {
            status: reading.status,
            language: reading.language,
            generatedAt: reading.generatedAt,
            briefGeneratedAt: reading.briefGeneratedAt,
            briefChars: reading.briefChars,
          }
        : null,
      events,
      memory: ctx.recipient === "pi" ? record.memory : undefined,
      memoryWithheld: ctx.recipient === "pi" ? undefined : true,
    },
  };
}

function sourceAvailability(input: Input, ctx: SourceToolContext): SourceToolResult {
  const id = text(input, "id", 120, true)!;
  const record = loadResearchSource(id, ctx.grant);
  const reading = readingView(record.reading);
  return {
    level: "project",
    result: {
      id: record.id,
      version: record.version,
      kind: record.kind,
      title: redactSourceText(record.title),
      status: record.provenance.status,
      metadata: {
        title: !!record.title,
        doi: !!record.doi,
        authors: record.authors.length > 0,
        year: record.year !== null,
        venue: !!record.venue,
      },
      abstract: { available: !!record.abstractText, chars: record.abstractChars },
      wechat: record.parts.wechat,
      paper: record.parts.paper,
      web: record.parts.web,
      evidence: {
        total: record.evidence.length,
        wechat: record.evidence.filter((item) => item.kind === "wechat").length,
        paper: record.evidence.filter((item) => item.kind === "paper").length,
      },
      reading: reading
        ? { status: reading.status, brief: reading.briefChars > 0, generatedAt: reading.generatedAt }
        : null,
      recall: ctx.recipient === "pi" ? record.memory : undefined,
      recallWithheld: ctx.recipient === "pi" ? undefined : true,
      readTool: "source_read",
    },
  };
}

export function invokeSourceTool(name: string, input: Input, ctx: SourceToolContext): SourceToolResult {
  switch (name) {
    case "source_search": return sourceSearch(input, ctx);
    case "source_get": return sourceGet(input, ctx);
    case "source_metadata": return sourceMetadata(input, ctx);
    case "source_read": return sourceRead(input, ctx);
    case "source_evidence": return sourceEvidence(input, ctx);
    case "source_history": return sourceHistory(input, ctx);
    case "source_availability": return sourceAvailability(input, ctx);
    default: throw new Error(`unknown source tool ${name}`);
  }
}
