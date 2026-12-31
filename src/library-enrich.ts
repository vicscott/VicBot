import { LIBRARY, saveSource } from "./library";
import { lookupPapers, normalizeDoi, type LookupDeps } from "./lookup";
import { readLink } from './link-reader';
import { assertPublicUrl, fetchPage, type FetchDeps } from "./retrieval";
import { db } from "./store";
import type { PaperCandidate, PaperProvider, SavedSource } from "./types";
import { clip } from "./urls";
import { isGenericArticleTitle } from "./wechat-identity";

export type AcademicId = { kind: "doi"; doi: string } | { kind: "pmid"; pmid: string };

export interface EnrichDeps {
  request?: (url: string, init: RequestInit) => Promise<Response>;
  lookupHost?: (host: string) => Promise<{ address: string }[]>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 4_000;
const NATURE_ARTICLE_RE = /^\/articles\/([a-z][a-z0-9.-]{5,60})(?:\/.*)?$/i;
const ARXIV_PATH_RE = /^\/(?:abs|pdf)\/([a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/i;
const RXIV_PATH_RE = /^\/content\/(10\.1101\/[0-9a-zA-Z._-]+?)(?:v\d+)?(?:\.full(?:\.pdf)?)?$/i;
const PUBMED_PATH_RE = /^\/(\d{5,10})\/?$/;
const EMBEDDED_DOI_RE = /(10\.\d{4,9}\/[^?#\s"'<>]+)/i;
const DOI_TAIL_NOISE = /(?:\/(?:full|abstract|pdf|epdf|html|meta|suppl|suppinfo|references)|\.full\.pdf|\.pdf|\.html?)$/i;

/** Deterministic academic identifier extraction from publisher and preprint URLs. */
export function extractAcademicId(rawUrl: string): AcademicId | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname;
  if (host === "doi.org" || host === "dx.doi.org") {
    const doi = normalizeDoi(path.replace(/^\/+/, ""));
    if (doi) return { kind: "doi", doi };
  }
  if (host === "nature.com") {
    const m = NATURE_ARTICLE_RE.exec(path);
    if (m) {
      const slug = m[1]!.replace(/\.pdf$/i, "");
      const doi = normalizeDoi(`10.1038/${slug}`);
      if (doi) return { kind: "doi", doi };
    }
  }
  if (host === "arxiv.org") {
    const m = ARXIV_PATH_RE.exec(path);
    if (m) {
      const doi = normalizeDoi(`10.48550/arxiv.${m[1]}`);
      if (doi) return { kind: "doi", doi };
    }
  }
  if (host === "biorxiv.org" || host === "medrxiv.org") {
    const m = RXIV_PATH_RE.exec(path);
    if (m) {
      const doi = normalizeDoi(m[1]!);
      if (doi) return { kind: "doi", doi };
    }
  }
  if (host === "pubmed.ncbi.nlm.nih.gov") {
    const m = PUBMED_PATH_RE.exec(path);
    if (m) return { kind: "pmid", pmid: m[1]! };
  }
  // Generic publisher URL carrying a DOI in its path or query (e.g., science.org, nejm.org, wiley, springer, plos).
  const candidate = `${path}${u.search ? ` ${u.search}` : ""}`;
  const embedded = EMBEDDED_DOI_RE.exec(candidate);
  if (embedded) {
    let raw = embedded[1]!.replace(DOI_TAIL_NOISE, "").replace(/\/+$/, "");
    // Strip query-param bleed when extracted from `?id=10.1371/...&foo=bar`.
    const amp = raw.indexOf("&");
    if (amp > 0) raw = raw.slice(0, amp);
    const doi = normalizeDoi(raw);
    if (doi) return { kind: "doi", doi };
  }
  return null;
}

function slugTag(raw: string): string | null {
  const clean = raw
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, LIBRARY.tagChars);
  return clean.length >= 2 ? clean : null;
}

/** Derive compact, clean lowercase tags from resolved metadata or publisher hostname. */
export function autoTagsFor(info: { url: string; venue?: string | null; doi?: string | null; isAcademic: boolean }): string[] {
  const out: string[] = [];
  const add = (tag: string | null) => {
    if (!tag || out.includes(tag) || out.length >= 3) return;
    out.push(tag);
  };
  if (info.isAcademic) add("paper");
  if (info.venue) add(slugTag(info.venue));
  try {
    const host = new URL(info.url).hostname.toLowerCase().replace(/^www\./, "");
    if (host === "arxiv.org") add("arxiv");
    else if (host === "biorxiv.org") add("biorxiv");
    else if (host === "medrxiv.org") add("medrxiv");
    else if (host === "pubmed.ncbi.nlm.nih.gov") add("pubmed");
    else if (host === "github.com") add("github");
    else if (host === "nature.com" && !info.venue) add("nature");
  } catch {
    // Ignore malformed URLs.
  }
  return out;
}

interface ResolvedMeta {
  title?: string | null;
  authors?: string[];
  year?: number | null;
  venue?: string | null;
  doi?: string | null;
  metadataSource?: PaperProvider | null;
  isAcademic: boolean;
}

function fromCandidate(c: PaperCandidate): ResolvedMeta {
  return {
    title: c.title && !isGenericArticleTitle(c.title) ? c.title : null,
    authors: c.authors?.length ? c.authors : undefined,
    year: c.year ?? null,
    venue: c.venue ?? null,
    doi: c.doi ?? null,
    metadataSource: c.provider === "openalex" || c.provider === "crossref" || c.provider === "pubmed" ? c.provider : null,
    isAcademic: true,
  };
}

async function resolveByDoi(doi: string, deps: EnrichDeps): Promise<ResolvedMeta | null> {
  const lookupDeps: LookupDeps = {
    ...(deps.request ? { request: deps.request } : {}),
    ...(deps.lookupHost ? { lookupHost: deps.lookupHost } : {}),
  };
  const result = await lookupPapers(doi, lookupDeps);
  const top = result.candidates[0];
  if (!top) return null;
  return fromCandidate(top);
}

async function resolveByPmid(pmid: string, deps: EnrichDeps): Promise<ResolvedMeta | null> {
  const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${encodeURIComponent(pmid)}&retmode=json`;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await assertPublicUrl(url, deps.lookupHost);
    const req = deps.request ?? ((u: string, init: RequestInit) => fetch(u, init));
    const res = await req(url, { signal: controller.signal, headers: { accept: "application/json", "user-agent": "VicBot/1.1" } });
    if (!res.ok) return null;
    const json = (await res.json()) as { result?: Record<string, unknown> };
    const rec = json.result?.[pmid] as Record<string, unknown> | undefined;
    if (!rec || typeof rec !== "object") return null;
    const title = typeof rec.title === "string" ? clip(rec.title.replace(/\.$/, "").trim(), LIBRARY.titleChars) : null;
    const authors = Array.isArray(rec.authors)
      ? rec.authors
          .map((a) => (a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string" ? (a as { name: string }).name.trim() : ""))
          .filter(Boolean)
          .slice(0, LIBRARY.authors)
      : undefined;
    const pubdate = typeof rec.pubdate === "string" ? rec.pubdate : "";
    const ym = /\b(19|20)\d{2}\b/.exec(pubdate);
    const year = ym ? Number(ym[0]) : null;
    const venue = typeof rec.fulljournalname === "string" && rec.fulljournalname.trim()
      ? clip(rec.fulljournalname.trim(), LIBRARY.venueChars)
      : typeof rec.source === "string" && rec.source.trim()
        ? clip(rec.source.trim(), LIBRARY.venueChars)
        : null;
    let doi: string | null = null;
    if (Array.isArray(rec.articleids)) {
      for (const idRow of rec.articleids) {
        if (idRow && typeof idRow === "object" && (idRow as { idtype?: unknown }).idtype === "doi") {
          doi = normalizeDoi((idRow as { value?: unknown }).value);
          if (doi) break;
        }
      }
    }
    return { title, authors, year, venue, doi, metadataSource: "pubmed", isAcademic: true };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function shouldSkipNetwork(deps?: EnrichDeps): boolean {
  if (deps?.request || deps?.lookupHost) return false;
  if (process.env.VICBOT_LIBRARY_ENRICH === "0") return true;
  if (process.env.VICBOT_HARNESSES === "null" && process.env.VICBOT_LIBRARY_ENRICH !== "1") return true;
  return false;
}

/**
 * Best-effort, bounded metadata enrichment for a saved Library URL (academic DOI/PMID via
 * OpenAlex/Crossref/PubMed, or HTML citation/title metadata via the guarded public fetcher).
 * Fills blanks only and never overwrites person-supplied fields or fails a save.
 */
export async function enrichSavedSource(id: string, deps?: EnrichDeps): Promise<SavedSource | null> {
  const store = db();
  const initial = store.savedSource(id);
  if (!initial) return null;
  if (shouldSkipNetwork(deps)) return initial;
  const academicId = extractAcademicId(initial.url);
  const needsTitle = !initial.title || isGenericArticleTitle(initial.title);
  const needsAcademicMeta = Boolean(academicId) && (!initial.doi || !initial.venue || !initial.authors?.length);
  if (!needsTitle && !needsAcademicMeta && initial.tags.length > 0) return initial;

  const opts: EnrichDeps = deps ?? {};
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let resolved: ResolvedMeta | null = null;

  try {
    if (academicId?.kind === "doi") {
      resolved = await resolveByDoi(academicId.doi, opts);
    } else if (academicId?.kind === "pmid") {
      resolved = await resolveByPmid(academicId.pmid, opts);
    }
  } catch {
    resolved = null;
  }

  if (!resolved?.title) {
    try {
      const fetchDeps: FetchDeps = {
        timeoutMs,
        maxBytes: 256_000,
        ...(opts.request ? { request: opts.request } : {}),
        ...(opts.lookupHost ? { lookupHost: opts.lookupHost } : {}),
      };
      const page = await (opts.request ? fetchPage : readLink)(initial.url, fetchDeps);
      if (page.doi) {
        try {
          const fromHtmlDoi = await resolveByDoi(page.doi, opts);
          if (fromHtmlDoi) resolved = fromHtmlDoi;
        } catch {
          // Fall back to HTML title below.
        }
      }
      if (!resolved?.title && page.title && !isGenericArticleTitle(page.title)) {
        resolved = {
          ...(resolved ?? { isAcademic: Boolean(academicId || page.doi) }),
          title: page.title,
          doi: resolved?.doi ?? page.doi ?? null,
        };
      }
    } catch {
      // Fail-open: keep existing row untouched.
    }
  }

  if (!resolved) return store.savedSource(id);
  const current = store.savedSource(id);
  if (!current) return null;

  const room = Math.max(0, LIBRARY.tags - current.tags.length);
  const tags = autoTagsFor({
    url: current.url,
    venue: resolved.venue ?? current.venue,
    doi: resolved.doi ?? current.doi,
    isAcademic: resolved.isAcademic,
  })
    .filter((t) => !current.tags.includes(t))
    .slice(0, room);

  const fillsTitle = Boolean(resolved.title && (!current.title || isGenericArticleTitle(current.title)));
  const fillsMeta = Boolean(
    (!current.authors?.length && resolved.authors?.length) ||
      (current.year == null && resolved.year != null) ||
      (!current.venue && resolved.venue) ||
      (!current.doi && resolved.doi),
  );
  if (!fillsTitle && !fillsMeta && !tags.length) return current;

  // Re-save through saveSource so exact blank-filling, richerTitle, DOI dedupe and tag limits all apply.
  try {
    const saved = saveSource({
      url: current.url,
      title: resolved.title ?? undefined,
      tags: tags.length ? tags : undefined,
      authors: resolved.authors,
      year: resolved.year ?? undefined,
      venue: resolved.venue ?? undefined,
      doi: resolved.doi ?? undefined,
      metadataSource: resolved.metadataSource ?? undefined,
      origin: current.origin,
      originDetail: current.originDetail ?? undefined,
      taskId: current.taskId ?? undefined,
    });
    return saved.item;
  } catch {
    return store.savedSource(id);
  }
}
