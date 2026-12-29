/**
 * What makes two rows the same research.
 *
 * A title is a name, not an identity. DOI, PMID and arXiv identifiers are the only values that merge
 * two records; a URL is the same saved object when it normalizes to the same public address; a title
 * alone stays a candidate. The distinction matters because merging two similar-looking papers turns
 * two sources into one and hides that the person saw both.
 */
import type { SavedSource } from "../types";
import { normalizeDoi } from "../lookup";
import { normalizeUrl } from "../urls";
import type { AnswerIdentity } from "./types";

export interface IdentityInput {
  title?: string | null;
  doi?: string | null;
  pmid?: string | null;
  arxiv?: string | null;
  url?: string | null;
}

/** A DOI's normalized form, or null when the value is not a DOI. */
export function doiIdentity(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = normalizeDoi(value);
  return normalized || null;
}

function cleanIdentifier(value: string | null | undefined): string | null {
  const clean = value?.trim().replace(/^https?:\/\/(?:www\.)?(?:pubmed\.ncbi\.nlm\.nih\.gov\/|arxiv\.org\/(?:abs|pdf)\/)/i, "");
  return clean && clean.length >= 3 ? clean.replace(/[),.;]+$/, "") : null;
}

const DOI_IN_TEXT = /10\.\d{4,9}\/[-._;()/:A-Z0-9]+/giu;
const PMID_IN_TEXT = /PMID\s*[:：]?\s*(\d{5,10})\b/giu;
const ARXIV_IN_TEXT = /arXiv\s*[:：]?\s*((?:\d{4}\.\d{4,5})(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?\b/gu;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`）】]+/giu;

function pushIdentity(into: AnswerIdentity[], identity: AnswerIdentity | null): void {
  if (!identity) return;
  const value = identity.value.toLowerCase();
  if (into.some((item) => item.kind === identity.kind && item.value.toLowerCase() === value)) return;
  into.push(identity);
}

/**
 * Identifiers a public URL itself states. A DOI link, a PubMed record and an arXiv abstract are the
 * same work as the bare identifier, so a saved URL and a saved DOI must merge instead of becoming
 * two studies with two histories.
 */
export function identitiesFromUrl(raw: string | null | undefined): AnswerIdentity[] {
  const normalized = raw ? normalizeUrl(raw) : null;
  if (!normalized) return [];
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return [];
  }
  const found: AnswerIdentity[] = [];
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "doi.org" || host === "dx.doi.org") {
    let path = url.pathname;
    try {
      path = decodeURIComponent(path);
    } catch {}
    const doi = doiIdentity(path.replace(/^\/+|\/+$/gu, ""));
    if (doi) pushIdentity(found, { kind: "doi", value: doi, verified: true });
  }
  if (host === "pubmed.ncbi.nlm.nih.gov") {
    const pmid = cleanIdentifier(/\/(\d{5,10})\/?$/u.exec(url.pathname)?.[1]);
    if (pmid) pushIdentity(found, { kind: "pmid", value: pmid, verified: true });
  }
  if (host === "arxiv.org") {
    const match = /^\/(?:abs|pdf)\/(.+?)(?:\.pdf)?\/?$/u.exec(url.pathname);
    const arxiv = cleanIdentifier(match?.[1])?.replace(/v\d+$/iu, "") ?? null;
    if (arxiv) pushIdentity(found, { kind: "arxiv", value: arxiv, verified: true });
  }
  return found;
}

/** Every bibliographic identifier or public URL a message states, strongest first. */
export function identitiesInText(text: string): AnswerIdentity[] {
  const found: AnswerIdentity[] = [];
  for (const match of text.matchAll(DOI_IN_TEXT)) {
    const value = doiIdentity(match[0]);
    if (value) pushIdentity(found, { kind: "doi", value, verified: true });
  }
  for (const match of text.matchAll(PMID_IN_TEXT)) {
    const value = cleanIdentifier(match[1]);
    if (value) pushIdentity(found, { kind: "pmid", value, verified: true });
  }
  for (const match of text.matchAll(ARXIV_IN_TEXT)) {
    const value = cleanIdentifier(match[1]);
    if (value) pushIdentity(found, { kind: "arxiv", value, verified: true });
  }
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const value = normalizeUrl(match[0]);
    if (value) pushIdentity(found, { kind: "url", value, verified: true });
    for (const identity of identitiesFromUrl(match[0])) pushIdentity(found, identity);
  }
  return found;
}

/** All identifiers one saved source states, so a message can match it by any of them. */
export function sourceIdentities(source: SavedSource): AnswerIdentity[] {
  const found: AnswerIdentity[] = [];
  const doi = doiIdentity(source.doi ?? source.articlePaper?.doi ?? null);
  if (doi) pushIdentity(found, { kind: "doi", value: doi, verified: true });
  const pmid = cleanIdentifier(source.articlePaper?.pmid ?? null);
  if (pmid) pushIdentity(found, { kind: "pmid", value: pmid, verified: true });
  const arxiv = cleanIdentifier(source.articlePaper?.arxiv ?? null)?.replace(/v\d+$/iu, "") ?? null;
  if (arxiv) pushIdentity(found, { kind: "arxiv", value: arxiv, verified: true });
  for (const raw of [source.url, source.articleUrl, source.articlePaper?.url]) {
    const url = raw ? normalizeUrl(raw) : "";
    if (url) pushIdentity(found, { kind: "url", value: url, verified: true });
    for (const identity of identitiesFromUrl(raw)) pushIdentity(found, identity);
  }
  return found;
}

/** The titles a source may be recognised by, without treating an alias or keyword as its title. */
export function sourceTitles(source: SavedSource): string[] {
  const titles = [source.articlePaper?.title, source.articleMetadata?.title, source.title]
    .map((value) => value?.trim() ?? "")
    .filter((value, index, all) => value.length >= 2 && all.indexOf(value) === index);
  return titles;
}

/** The strongest identity a source states, with `verified` true only for a bibliographic id. */
export function sourceIdentity(source: SavedSource): AnswerIdentity {
  const identities = sourceIdentities(source);
  for (const kind of ["doi", "pmid", "arxiv", "url"] as const) {
    const found = identities.find((identity) => identity.kind === kind);
    if (found) return found;
  }
  return { kind: "title", value: source.title?.trim().toLowerCase() || source.id, verified: false };
}

/** The identity a loose row states, or a title candidate. */
export function rowIdentity(input: IdentityInput): AnswerIdentity {
  const doi = doiIdentity(input.doi);
  if (doi) return { kind: "doi", value: doi, verified: true };
  const pmid = cleanIdentifier(input.pmid);
  if (pmid) return { kind: "pmid", value: pmid, verified: true };
  const arxiv = cleanIdentifier(input.arxiv)?.replace(/v\d+$/iu, "") ?? null;
  if (arxiv) return { kind: "arxiv", value: arxiv, verified: true };
  const fromUrl = identitiesFromUrl(input.url)[0];
  if (fromUrl) return fromUrl;
  const url = input.url ? normalizeUrl(input.url) : "";
  if (url) return { kind: "url", value: url, verified: true };
  return { kind: "title", value: (input.title ?? "").trim().toLowerCase(), verified: false };
}

/** The key two verified copies share. Unverified titles stay unique by `fallback`. */
export function identityKey(identity: AnswerIdentity, fallback: string): string {
  return identity.verified ? `${identity.kind}:${identity.value.toLowerCase()}` : `unverified:${fallback}`;
}

/** The title a source is displayed under, without inventing one when the record has none. */
export function sourceTitle(source: SavedSource): string {
  return (
    source.articlePaper?.title?.trim() ||
    source.articleMetadata?.title?.trim() ||
    source.title?.trim() ||
    source.url
  );
}

/** The venue and year the source states, preferring the paper catalog over page metadata. */
export function sourceCatalog(source: SavedSource): { venue: string | null; year: number | null } {
  return {
    venue: source.articlePaper?.venue?.trim() || source.venue?.trim() || source.articleMetadata?.accountName?.trim() || null,
    year: source.articlePaper?.year ?? source.year ?? null,
  };
}

export function sourceAliases(source: SavedSource): string[] {
  const aliases = [
    ...(source.articlePaper?.authors ?? []),
    ...(source.authors ?? []),
    ...(source.articleUnderstanding?.keywords ?? []),
    source.articlePaper?.venue ?? "",
    source.venue ?? "",
  ];
  return [...new Set(aliases.map((value) => value.trim()).filter((value) => value.length >= 2))].slice(0, 12);
}
