import { paperClues } from "./paper-identity";
import { arxivStudies, crossrefDoiStudy, crossrefTitleStudy, normalizeDoi, openAlexDoiStudy, type LookupDeps, type LookupStudyRecord } from "./lookup";
import type { ArticleRecord, PaperCandidate } from "./types";

/**
 * The featured study in a WeChat reading.
 *
 * Chinese public-account posts often end with a short reference list instead of a DOI in the lead.
 * This module reads only that local evidence. It never treats a news item as the featured study and
 * refuses to choose when more than one distinct study is listed.
 */

export interface CitedStudy {
  title: string;
  venue: string;
  year: number;
  author: string;
}

export interface LocatedStudy {
  candidate: PaperCandidate;
  abstract: string;
  pmcUrl: string | null;
}

const HYPHENS = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
const DOI_TEXT = /10\.\d{4,9}\/[^\s"'<>“”‘’「」『』，。；：！？、（）【】《》]+/i;
const REFERENCE_MARK = /(?:参考资料|参考文献|引用文献|参考书目|文献列表|\bReferences?\b|\bBibliography\b|\bLiterature\s+cited\b|\bWorks\s+cited\b)/i;
const NEWS_MARK = /\[\s*(?:news|editorial|comment|correspondence)\s*\]/i;
const NEWS_DOI = /^10\.1038\/d41586-/i;
const YEAR = /\((1[5-9]\d{2}|20\d{2}|21\d{2})(?:,[^)]*)?\)/u;

const asciiHyphens = (value: string): string => value.normalize("NFKC").replace(HYPHENS, "-");
const textKey = (value: string): string => asciiHyphens(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

function referenceText(record: ArticleRecord): string {
  const evidence = record.evidence ?? [];
  const marked = evidence.filter((item) => REFERENCE_MARK.test(item.section));
  if (marked.length) return asciiHyphens(marked.map((item) => item.text).join("\n"));
  const body = evidence.map((item) => item.text).join("\n");
  const tail = referenceTail(body);
  if (tail !== null) return asciiHyphens(tail);
  if (/\[\d{1,3}\]/.test(body)) return asciiHyphens(body);
  for (const source of [record.content?.excerpt ?? "", record.metadata?.description ?? ""]) {
    const sourceTail = referenceTail(source);
    if (sourceTail !== null) return asciiHyphens(sourceTail);
    if (/\[\d{1,3}\]/.test(source)) return asciiHyphens(source);
  }
  return asciiHyphens(body);
}

function referenceTail(text: string): string | null {
  const marks = [...text.matchAll(new RegExp(REFERENCE_MARK.source, "gi"))];
  const last = marks[marks.length - 1];
  return last ? text.slice((last.index ?? 0) + last[0].length) : null;
}

function referenceEntries(text: string): string[] {
  const marks = [...text.matchAll(/\[\s*\d{1,3}\s*\]/g)];
  const entries: string[] = [];
  for (let index = 0; index < marks.length; index += 1) {
    const mark = marks[index]!;
    const end = marks[index + 1]?.index ?? text.length;
    const entry = text.slice((mark.index ?? 0) + mark[0].length, end).trim();
    if (entry) entries.push(entry);
  }
  return entries;
}

function firstAuthor(beforeYear: string): string {
  const head = beforeYear.replace(/^[\s[\](){}.,;:，；、&]+/u, "").replace(/\s+/g, " ").trim();
  const comma = head.search(/[,，]/u);
  const surname = (comma >= 0 ? head.slice(0, comma) : head).trim();
  return surname.replace(/[.\s]+$/u, "").slice(0, 80);
}

function doiOf(entry: string): string | null {
  const match = DOI_TEXT.exec(entry);
  return match ? normalizeDoi(match[0]) : null;
}

function cleanVenue(value: string): string {
  const withoutLabels = value.replace(/\[[^\]]*\]/g, " ");
  const head = (withoutLabels.split(/[,;，；]/u)[0] ?? "").trim();
  return head
    .replace(/^\s*(?:in|on|at)\s+/i, "")
    .replace(/\s+\d+\s*$/u, "")
    .replace(/[.\s]+$/u, "")
    .trim();
}

function plausibleVenue(value: string): boolean {
  if (value.length < 2 || value.length > 100 || !/[\p{L}]/u.test(value)) return false;
  if (/[?!。！？]/u.test(value)) return false;
  return value.split(/\s+/).filter(Boolean).length <= 8;
}

function titleAndVenue(afterYear: string): { title: string; venue: string } | null {
  let rest = afterYear.replace(/^[\s.。:：,，、;；-]+/u, "").trim();
  if (!rest) return null;
  rest = rest
    .replace(/\s*(?:doi:\s*)?10\.\d{4,9}\/\S+.*$/iu, "")
    .replace(/\s*https?:\/\/\S+.*$/iu, "")
    .trim();
  const parts = rest.split(/(?<=[.!?。！？])\s+/u).map((part) => part.trim()).filter(Boolean);
  let title = rest;
  let venue = "";
  if (parts.length > 1) {
    const last = cleanVenue(parts[parts.length - 1]!);
    const before = parts.slice(0, -1).join(" ").trim();
    if (plausibleVenue(last) && before.length >= 10) {
      title = before;
      venue = last;
    }
  }
  title = title
    .replace(/^[\s"'“‘「『《]+/u, "")
    .replace(/[\s"'”’」』》]+$/u, "")
    .replace(/[.。]+$/u, "")
    .trim();
  if (title.length < 10 || !/[\p{L}\p{N}]/u.test(title)) return null;
  return { title: title.slice(0, 300), venue: venue.slice(0, 100) };
}

function parseEntry(entry: string): CitedStudy | null {
  const year = YEAR.exec(entry);
  if (!year) return null;
  const author = firstAuthor(entry.slice(0, year.index ?? 0));
  if (!author) return null;
  const doi = doiOf(entry);
  if (NEWS_MARK.test(entry) || (doi !== null && NEWS_DOI.test(doi))) return null;
  const split = titleAndVenue(entry.slice((year.index ?? 0) + year[0].length));
  if (!split) return null;
  return { title: split.title, venue: split.venue, year: Number(year[1]), author };
}

export function citedStudy(record: ArticleRecord): CitedStudy | null {
  const studies = new Map<string, CitedStudy>();
  for (const entry of referenceEntries(referenceText(record))) {
    const study = parseEntry(entry);
    if (!study) continue;
    const key = `${textKey(study.title)}|${study.year}`;
    if (!studies.has(key)) studies.set(key, study);
  }
  return studies.size === 1 ? [...studies.values()][0]! : null;
}

function titleMatches(want: string, have: string): boolean {
  const a = textKey(want);
  const b = textKey(have);
  if (!a || !b) return false;
  if (a === b) return true;
  const left = new Set(a.split(" "));
  const right = new Set(b.split(" "));
  const overlap = [...left].filter((word) => right.has(word)).length;
  return overlap / Math.max(left.size, right.size) >= 0.9;
}

function authorName(value: string): string {
  const raw = asciiHyphens(value).trim();
  const comma = raw.search(/[,，]/u);
  if (comma >= 0) return textKey(raw.slice(0, comma));
  const words = raw.split(/\s+/).filter(Boolean);
  while (words.length > 1 && /^[A-Z]\.?$/iu.test(words[words.length - 1]!)) words.pop();
  return textKey(words.join(" "));
}

function authorMatches(want: string, first: string | undefined): boolean {
  const wanted = authorName(want);
  if (!wanted) return true;
  const have = authorName(first ?? "");
  if (!have) return false;
  const words = have.split(" ").filter(Boolean);
  const matched = wanted.split(" ").filter(Boolean);
  if (matched.every((word) => words.includes(word))) return true;
  const surname = matched[matched.length - 1] ?? "";
  return surname.length > 2 && words.includes(surname);
}

function candidateMatches(candidate: PaperCandidate, title: string, year: number | null, author: string | null): boolean {
  if (!titleMatches(title, candidate.title)) return false;
  if (year !== null && candidate.year !== year) return false;
  if (author && !authorMatches(author, candidate.authors[0])) return false;
  return true;
}

function newsCandidate(candidate: PaperCandidate): boolean {
  const doi = candidate.doi ? normalizeDoi(asciiHyphens(candidate.doi)) : null;
  return (candidate.kind ?? "").toLowerCase() === "news" || (doi !== null && NEWS_DOI.test(doi));
}

function candidateKey(candidate: PaperCandidate): string {
  return candidate.doi ? `doi:${candidate.doi.toLowerCase()}` : `title:${textKey(candidate.title)}|${candidate.year ?? ""}`;
}

/** OpenAlex supplies either an article URL or a bare PMCID; both become the public PMC article URL. */
function pmcUrlFrom(value: string | null): string | null {
  if (!value) return null;
  const match = /(?:^|\/articles\/)(?:PMC)?(\d{4,})/i.exec(value.trim());
  return match ? `https://pmc.ncbi.nlm.nih.gov/articles/PMC${match[1]}/` : null;
}

async function verifiedPmc(doi: string | null, deps: LookupDeps): Promise<{ pmcUrl: string | null } | null> {
  if (!doi) return { pmcUrl: null };
  try {
    const open = await openAlexDoiStudy(doi, deps);
    // A returned record with another DOI is a mismatch; an unavailable provider still leaves the
    // Crossref title/year/first-author match and its abstract usable.
    return open ? { pmcUrl: pmcUrlFrom(open.pmcid) } : null;
  } catch {
    return { pmcUrl: null };
  }
}

/**
 * Locate one study for the deep-reading phase. A title is confirmed by Crossref and its DOI by
 * OpenAlex; the caller fetches PMC itself after this module returns a canonical `pmcUrl`.
 */
export async function locateStudy(record: ArticleRecord, deps: LookupDeps = {}, previewDoi?: string): Promise<LocatedStudy | null> {
  const match = previewDoi?.startsWith("10.48550/arxiv.") ? (await arxivStudies(previewDoi, deps))[0] : previewDoi ? await crossrefDoiStudy(previewDoi, deps) : await lookupStudy(record, deps);
  if (!match || newsCandidate(match.candidate)) return null;
  if (match.candidate.provider === "arxiv") return { ...match, pmcUrl: null };
  const pmc = await verifiedPmc(match.candidate.doi, deps);
  return pmc ? { ...match, pmcUrl: pmc.pmcUrl } : null;
}

export function explicitArxiv(record: ArticleRecord): string[] {
  const lead = record.evidence.filter(e => !/^paper:/.test(e.section)).map(e=>e.text).join("\n").split(REFERENCE_MARK)[0]!;
  const ids = [...lead.matchAll(/(?:\barxiv\s*[:：]\s*|arxiv\.org\/(?:abs|pdf)\/|10\.48550\/arxiv\.)([a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?\b/gi)].map(m=>m[1]!.toLowerCase());
  if (record.paper?.arxiv) ids.push(record.paper.arxiv.replace(/v\d+$/i, "").toLowerCase());
  return [...new Set(ids)];
}

/** Citation-only lookup for the optional preview, without resolving any full-text locations. */
export async function lookupStudy(record: ArticleRecord, deps: LookupDeps): Promise<LookupStudyRecord | null> {
  const cited = citedStudy(record);
  const titles = cited ? [cited.title] : paperClues(record).titles.slice(0, 3);
  const year = cited?.year ?? record.paper?.year ?? null;
  const author = cited?.author ?? record.paper?.firstAuthor ?? record.paper?.authors[0] ?? null;
  const arxiv = explicitArxiv(record);
  if (arxiv.length) {
    if (arxiv.length !== 1 || titles.length > 1) return null;
    const result = (await arxivStudies("arxiv:" + arxiv[0], deps))[0];
    return result && (!titles[0] || titleMatches(titles[0], result.candidate.title)) ? result : null;
  }
  if (titles.length) {
    const matches = new Map<string, LookupStudyRecord>();
    for (const title of titles) {
      let records: LookupStudyRecord[];
      try {
        records = await crossrefTitleStudy(title, deps);
      } catch {
        continue;
      }
      for (const record of records) {
        if (newsCandidate(record.candidate)) continue;
        if (!candidateMatches(record.candidate, title, year, author)) continue;
        const key = candidateKey(record.candidate);
        if (!matches.has(key)) matches.set(key, record);
      }
    }
    if (!matches.size && titles.length === 1) {
      const alternatives = await arxivStudies(titles[0]!, deps).catch(() => []);
      for (const item of alternatives) if (candidateMatches(item.candidate, titles[0]!, year, author)) matches.set(candidateKey(item.candidate), item);
    }
    if (matches.size !== 1) return null;
    return [...matches.values()][0]!;
  }

  const dois = [record.paper?.doi ?? null, ...paperClues(record).dois]
    .map((value) => (value ? normalizeDoi(asciiHyphens(value)) : null))
    .filter((value): value is string => value !== null && !NEWS_DOI.test(value));
  if (new Set(dois).size !== 1) return null;
  const doi = dois[0]!;
  let match: LookupStudyRecord | null;
  try {
    match = await crossrefDoiStudy(doi, deps);
  } catch {
    return null;
  }
  if (!match || newsCandidate(match.candidate)) return null;
  return match;
}
