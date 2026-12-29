import { LOOKUP, normalizeDoi } from "./lookup";
import type { ArticleRecord, PaperCandidate } from "./types";

/**
 * Paper identity for a WeChat article.
 *
 * The opening prose can name the featured paper, print an identifier, or give only a year, journal,
 * English fragment or dataset. Those clues are extracted here and matched against catalog
 * candidates; nothing is fetched. A DOI printed in prose is a search clue, not proof: only the
 * page-level paper metadata, a unique title match or a uniquely corroborated clue set can confirm a
 * candidate. The WeChat headline is deliberately not an explicit paper title.
 */

const MAX_QUERIES = 3;
const MAX_TITLES = 3;
const MAX_DOIS = 3;
const LEAD_EVIDENCE = 3;
const LEAD_CHARS = 2400;
const STRONG_TITLE = 0.94;
const PARTIAL_TITLE = 0.8;
const TITLE_CONFLICT = 0.5;

const REFERENCE_SECTION = /^(?:references?|bibliography|literature\s+cited|works\s+cited|参考文献|参考资料|引用文献|文献列表|参考书目)/i;
const REFERENCE_MARK = /(?:参考文献|参考资料|引用文献|参考书目|文献列表|\bReferences?\b|\bLiterature\s+cited\b|\bWorks\s+cited\b)/i;
const PAPER_SECTION = /^paper:/i;
const DOI_TEXT = /10\.\d{4,9}\/[^\s"'<>“”‘’「」『』，。；：！？、（）【】《》]+/g;
const ARXIV_TEXT = /(?:arxiv[:\s/]+|arxiv\.org\/(?:abs|pdf)\/)([a-z-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/i;
const PUBMED_URL = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/i;
const DATASET = /\b(?:GSE\d{3,}|PRJ[NE][AB]?\d{3,}|SRP\d{3,}|EGA[SD]\d{3,}|phs\d{6}|E-MTAB-\d{4,}|HRA\d{6}|UK Biobank|TCGA|GTEx|ADNI|ABCD Study|Human Connectome Project|Allen Brain Atlas|Tabula Sapiens|CELLxGENE|ImageNet|OpenNeuro)\b/gi;
const EN_RUN = /[A-Za-z][A-Za-z0-9'-]*(?:\s+[A-Za-z][A-Za-z0-9'-]*){2,}/g;
const CJK = /[\p{Script=Han}]/u;
const EN_STOP = new Set([
  "about", "after", "also", "among", "and", "are", "article", "based", "been", "between", "both", "but", "can", "data", "did", "does", "for", "from", "had", "has", "have", "how", "into", "its", "method", "methods", "more", "new", "not", "our", "paper", "research", "result", "results", "show", "shows", "study", "than", "that", "the", "their", "them", "these", "they", "this", "those", "using", "was", "were", "what", "when", "where", "which", "while", "who", "why", "with", "would",
]);

const clean = (value: string): string =>
  value.normalize("NFKC").replace(/https?:\/\/\S+/gi, " ").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
const textKey = (value: string): string => clean(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const words = (value: string): string[] => clean(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);

function similarity(left: string, right: string): number {
  const a = clean(left);
  const b = clean(right);
  if (!a || !b) return 0;
  if (textKey(a) === textKey(b)) return 1;
  if (CJK.test(a) && CJK.test(b)) {
    const grams = (value: string): Set<string> => {
      const characters = [...textKey(value)];
      const out = new Set<string>();
      for (let at = 0; at + 2 <= characters.length; at += 1) out.add(characters[at]! + characters[at + 1]!);
      return out;
    };
    const aa = grams(a);
    const bb = grams(b);
    const overlap = [...aa].filter((gram) => bb.has(gram)).length;
    return (2 * overlap) / Math.max(1, aa.size + bb.size);
  }
  const aa = new Set(words(a));
  const bb = new Set(words(b));
  const overlap = [...aa].filter((word) => bb.has(word)).length;
  const dice = (2 * overlap) / Math.max(1, aa.size + bb.size);
  const shorter = textKey(a).length <= textKey(b).length ? a : b;
  const longer = shorter === a ? b : a;
  return textKey(shorter).length >= 8 && textKey(longer).includes(textKey(shorter)) ? Math.max(dice, 0.9) : dice;
}

function mergeTitles(values: Array<string | null>): string[] {
  const titles: string[] = [];
  for (const value of values) {
    const title = value ? clean(value).slice(0, LOOKUP.maxTitleChars) : "";
    if (!title || titles.some((seen) => similarity(seen, title) >= STRONG_TITLE)) continue;
    titles.push(title);
    if (titles.length >= MAX_TITLES) break;
  }
  return titles;
}

function cleanTitle(raw: string): string | null {
  const title = clean(raw).replace(/^[\s：:，,。；;、‘’“”"「」『』《》（）()]+|[\s：:，,。；;、‘’“”"「」『』《》（）()]+$/gu, "");
  if (title.length < 4 || title.length > LOOKUP.maxTitleChars) return null;
  if (!/[\p{L}\p{N}]/u.test(title)) return null;
  if (/^(?:论文|文章|研究|成果|paper|article|study|review)$/i.test(title)) return null;
  if (!CJK.test(title) && (title.length < 6 || (words(title).length < 2 && title.length < 8))) return null;
  return title;
}

function titleAfter(rest: string): string | null {
  const quoted = /^[“"「『《]\s*/u.exec(rest);
  if (quoted) {
    const open = quoted[0]!.trim()[0] ?? "";
    const close = open === "“" ? "”" : open === "《" ? "》" : open === "「" ? "」" : open === "『" ? "』" : open === '"' ? '"' : "";
    if (!close) return null;
    const end = rest.indexOf(close, quoted[0]!.length);
    return end < 0 ? null : cleanTitle(rest.slice(quoted[0]!.length, end));
  }
  const plain = rest.split(/[。；;，,\n（(]|的(?:研究|论文|文章|成果|进展)|(?:一文|这篇|该篇)/u)[0] ?? "";
  return cleanTitle(plain);
}

function explicitTitles(lead: string): string[] {
  const found: string[] = [];
  for (const match of lead.matchAll(/(?:题为|题目为|标题为|题目是|标题是)\s*[：:]?\s*/gu)) {
    const title = titleAfter(lead.slice((match.index ?? 0) + match[0]!.length));
    if (title) found.push(title);
  }
  for (const match of lead.matchAll(/(?:(?:论文|paper|research\s+article)\s*(?:题为|名为|标题为|题目为)?|(?:研究|成果)\s*(?:题为|名为|标题为|题目为))\s*[“"「『《]\s*([^”"」』》]{4,300})\s*[”"」』》]/giu)) {
    const title = cleanTitle(match[1] ?? "");
    if (title) found.push(title);
  }
  return mergeTitles(found);
}

/** The article opening: bounded, without the paper's own appended PDF and without references. */
function leadText(record: ArticleRecord): string {
  const evidence = record.evidence.filter((item) => !PAPER_SECTION.test(item.section) && !REFERENCE_SECTION.test(item.section.trim()));
  const raw = evidence.length
    ? evidence.slice(0, LEAD_EVIDENCE).map((item) => item.text).join(" ")
    : record.metadata.description ?? "";
  return raw.split(REFERENCE_MARK)[0]!.slice(0, LEAD_CHARS);
}

function pageDoiOf(record: ArticleRecord): string | null {
  return normalizeDoi(record.paper?.doi ?? null) ?? normalizeDoi(record.paper?.url ?? null);
}

function stripArxiv(value: string): string {
  const id = ARXIV_TEXT.exec(value)?.[1] ?? value;
  return id.replace(/^arxiv[:\s/]+/i, "").replace(/\.pdf$/i, "").replace(/v\d+$/i, "").trim();
}

function arxivFromUrl(value: string | null): string | null {
  if (!value) return null;
  const id = ARXIV_TEXT.exec(value)?.[1];
  return id ? stripArxiv(id) : null;
}

function arxivFromText(text: string): string | null {
  const id = ARXIV_TEXT.exec(text)?.[1];
  return id ? stripArxiv(id) : null;
}

function paperArxiv(record: ArticleRecord): string | null {
  const stored = record.paper?.arxiv?.trim();
  return stored ? stripArxiv(stored) : arxivFromUrl(record.paper?.url ?? null);
}

const arxivDoi = (id: string): string => `10.48550/arxiv.${id}`.toLowerCase();

/** lookup.ts has no PMID query grammar; the page PMID still identifies a PubMed candidate by URL. */
function pmidRef(value: string | null | undefined): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits ? `pmid:${digits}` : null;
}

function pubmedRef(url: string): string | null {
  const id = PUBMED_URL.exec(url)?.[1];
  return id ? `pmid:${id}` : null;
}

function doisInText(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(DOI_TEXT)) {
    const doi = normalizeDoi(match[0]!);
    if (doi && !out.includes(doi)) out.push(doi);
  }
  return out;
}

function yearClue(record: ArticleRecord, text: string): number | null {
  const year = record.paper?.year;
  if (year) return year;
  const near = /(?:发表于|发表在|刊于|published(?:\s+in)?)[^。；\n]{0,80}?\b(19\d{2}|20\d{2})\b/u.exec(text);
  if (near) return Number(near[1]);
  const chinese = /(?:19\d{2}|20\d{2})\s*年/u.exec(text);
  return chinese ? Number(chinese[0]!.replace(/\D/g, "")) : null;
}

function venueClue(record: ArticleRecord, text: string): string | null {
  const stored = record.paper?.venue;
  if (stored) return clean(stored);
  const after = /(?:发表于|发表在|刊于|published\s+in)\s*[《“"]?([A-Z][\p{L}&:.' -]{2,60}?)(?=\s*[》”"]|\s*(?:[，。、；;,（(]|期刊|杂志|上|的|$))/u.exec(text)?.[1];
  if (after) return clean(after);
  const before = /(?:在|于)\s*([A-Z][\p{L}&:.' -]{2,60}?)\s*(?:期刊|杂志)/u.exec(text)?.[1];
  if (before) return clean(before);
  const chinese = /(?:发表于|发表在|刊于|在)\s*《([^》]{2,40}(?:杂志|学报|期刊|通报|科学))》/u.exec(text)?.[1];
  if (chinese) return clean(chinese);
  const prefix = /^([A-Z][A-Za-z&:.' -]{1,40})\s*[丨|｜]/u.exec(clean(record.metadata.title ?? ""))?.[1];
  return prefix ? clean(prefix) : null;
}

function datasetClue(text: string): string | null {
  return text.match(DATASET)?.[0] ?? null;
}

function englishPhrase(text: string, titles: string[]): string | null {
  const titleWords = titles.map((title) => new Set(words(title)));
  const ranked = (text.match(EN_RUN) ?? [])
    .map((run) => run.split(/\s+/).filter((word) => !EN_STOP.has(word.toLowerCase())).join(" "))
    .filter((run) => run.split(" ").filter(Boolean).length >= 3 && run.length >= 12)
    .filter((run) => {
      const tokens = words(run);
      return !titleWords.some((title) => tokens.length > 0 && tokens.every((token) => title.has(token)));
    })
    .sort((left, right) => right.length - left.length);
  return ranked[0]?.slice(0, 160) ?? null;
}

interface Clues {
  explicitTitles: string[];
  titles: string[];
  dois: string[];
  pageDoi: string | null;
  pageArxiv: string | null;
  pageIdentifiers: string[];
  arxiv: string | null;
  year: number | null;
  venue: string | null;
  phrase: string | null;
  dataset: string | null;
  queries: string[];
}

function buildQueries(clues: Omit<Clues, "queries">): string[] {
  const queries: string[] = [];
  const add = (value: string): void => {
    const query = clean(value).slice(0, LOOKUP.maxQueryChars);
    if (query.length < 4 || queries.length >= MAX_QUERIES) return;
    if (queries.some((seen) => seen.toLowerCase() === query.toLowerCase())) return;
    queries.push(query);
  };
  const pageDoi = clues.pageDoi;
  const pageArxiv = clues.pageArxiv;
  const firstDoi = clues.dois[0];
  const arxiv = clues.arxiv;
  if (pageDoi) add(pageDoi);
  else if (pageArxiv) add(`arxiv:${pageArxiv}`);
  else if (firstDoi) add(firstDoi);
  else if (arxiv) add(`arxiv:${arxiv}`);
  for (const title of clues.titles) add(`title:${title}`);
  const phrase = clues.phrase;
  const dataset = clues.dataset;
  const venue = clues.venue;
  const year = clues.year;
  const parts: string[] = [];
  if (phrase) parts.push(phrase);
  if (dataset) parts.push(dataset);
  if (venue) parts.push(venue);
  if (year) parts.push(String(year));
  const topic = parts.join(" ");
  if (topic && (phrase || dataset) && !clues.titles.some((title) => textKey(title) === textKey(topic))) {
    add(`topic:${topic}`);
  }
  return queries;
}

function collectClues(record: ArticleRecord): Clues {
  const lead = leadText(record);
  const explicit = explicitTitles(lead);
  const storedTitle = record.paper?.title;
  const paperTitle = storedTitle ? cleanTitle(storedTitle) : null;
  const titles = mergeTitles([...explicit, paperTitle]);
  const pageDoi = pageDoiOf(record);
  const pageArxiv = paperArxiv(record);
  const leadDois = doisInText(lead);
  const dois: string[] = [];
  for (const doi of [pageDoi, ...leadDois]) {
    if (doi && !dois.includes(doi)) dois.push(doi);
    if (dois.length >= MAX_DOIS) break;
  }
  const arxiv = pageArxiv ?? arxivFromText(lead);
  const pageIdentifiers: string[] = [];
  for (const id of [pageDoi, pageArxiv ? arxivDoi(pageArxiv) : null, pmidRef(record.paper?.pmid)]) {
    if (id && !pageIdentifiers.includes(id)) pageIdentifiers.push(id);
  }
  const base: Omit<Clues, "queries"> = {
    explicitTitles: explicit,
    titles,
    dois,
    pageDoi,
    pageArxiv,
    pageIdentifiers,
    arxiv,
    year: yearClue(record, lead),
    venue: venueClue(record, lead),
    phrase: englishPhrase(lead, titles),
    dataset: datasetClue(lead),
  };
  return { ...base, queries: buildQueries(base) };
}

/** Search clues for a paper: bounded lookup queries, explicit titles and page/prose DOIs. */
export function paperClues(record: ArticleRecord): { queries: string[]; titles: string[]; dois: string[] } {
  const clues = collectClues(record);
  return { queries: clues.queries, titles: clues.titles, dois: clues.dois };
}

function candidateIdentifiers(candidate: PaperCandidate): string[] {
  const out: string[] = [];
  const add = (value: string | null): void => {
    if (value && !out.includes(value)) out.push(value);
  };
  add(normalizeDoi(candidate.doi));
  add(normalizeDoi(candidate.url));
  const arxiv = arxivFromUrl(candidate.url);
  if (arxiv) add(arxivDoi(arxiv));
  const pmid = pubmedRef(candidate.url);
  if (pmid) add(pmid);
  return out;
}

function candidateKey(candidate: PaperCandidate): string {
  const id = candidateIdentifiers(candidate)[0];
  return id ? `ref:${id}` : `url:${clean(candidate.url).toLowerCase() || `title:${textKey(candidate.title)}`}`;
}

function uniqueCandidates(candidates: PaperCandidate[]): PaperCandidate[] {
  const seen = new Set<string>();
  const out: PaperCandidate[] = [];
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

function bestSimilarity(title: string, clues: string[]): number {
  return clues.reduce((best, clue) => Math.max(best, similarity(title, clue)), 0);
}

function venueMatches(clue: string | null, candidate: string | null): boolean {
  return clue !== null && candidate !== null && textKey(clue) === textKey(candidate);
}

function phraseMatches(phrase: string, title: string): boolean {
  const want = words(phrase).filter((word) => !EN_STOP.has(word) && word.length > 2);
  if (want.length < 2) return false;
  const have = new Set(words(title));
  return want.filter((word) => have.has(word)).length >= Math.ceil(want.length * 0.6);
}

function support(clues: Clues, candidate: PaperCandidate): { score: number; types: number; distinctive: boolean } {
  const title = bestSimilarity(candidate.title, clues.titles);
  const phrase = clues.phrase;
  const dataset = clues.dataset;
  const partialTitle = title >= PARTIAL_TITLE && title < STRONG_TITLE;
  const phraseHit = phrase !== null && phraseMatches(phrase, candidate.title);
  const datasetHit = dataset !== null && textKey(candidate.title).includes(textKey(dataset));
  const hits: Array<[boolean, number]> = [
    [partialTitle, 2],
    [clues.year !== null && candidate.year === clues.year, 1],
    [venueMatches(clues.venue, candidate.venue), 2],
    [phraseHit, 2],
    [datasetHit, 3],
  ];
  let score = 0;
  let types = 0;
  for (const [hit, weight] of hits) {
    if (!hit) continue;
    score += weight;
    types += 1;
  }
  return { score, types, distinctive: partialTitle || phraseHit || datasetHit };
}

function conflictsWithPage(candidate: PaperCandidate, pageIdentifiers: string[]): boolean {
  if (!pageIdentifiers.length) return false;
  const ids = candidateIdentifiers(candidate);
  return ids.length > 0 && !ids.some((id) => pageIdentifiers.includes(id));
}

const NO_CANDIDATES = "No paper candidates were supplied, so no paper can be confirmed.";
const MULTI_TITLE = "The article names more than one paper title, so the main paper is not unique; the candidates are kept for review.";
const IDENTIFIER_MULTI = "Paper identifiers point at more than one candidate, so no single paper is confirmed.";
const IDENTIFIER_CONFLICT = "The page paper identifier and the available paper title point at different papers; the candidates are kept for review.";
const IDENTIFIER_RIVAL = "The page paper identifier matches one candidate, but another candidate matches the paper title; the conflict is kept for review.";
const IDENTIFIER_SELECTED = "The page-level paper identifier matches exactly one candidate; verify the identifier against the paper before relying on the metadata.";
const SAME_TITLE = "More than one candidate matches the paper title; the same-title ambiguity is kept for review.";
const TITLE_CONFLICT_REASON = "The candidate title matches, but its DOI conflicts with the page paper identifier; the candidates are kept for review.";
const PAGE_CONFLICT = "The candidate conflicts with the page paper identifier; the candidates are kept for review.";
const TITLE_SELECTED = "The paper title matches exactly one candidate and no competing candidate has the same strength; the candidate is confirmed.";
const CORROBORATED = "A single candidate is corroborated by independent clues from the article and no title or identifier conflict was found.";
const AMBIGUOUS_CLUES = "Several candidates are supported by the available clues, so none is uniquely confirmed.";
const NO_MATCH = "No candidate could be confirmed from an explicit title, page identifier or corroborated clues; the candidates are kept for review.";

/** Confirm one candidate only from an exact page identifier, a unique title match or a uniquely corroborated clue set. */
export function confirmPaper(record: ArticleRecord, candidates: PaperCandidate[]): { selected: PaperCandidate | null; reason: string } {
  const clues = collectClues(record);
  const pool = uniqueCandidates(candidates);
  if (!pool.length) return { selected: null, reason: NO_CANDIDATES };
  if (clues.explicitTitles.length > 1) return { selected: null, reason: MULTI_TITLE };

  const matches = pool.map((candidate) => ({
    candidate,
    title: bestSimilarity(candidate.title, clues.titles),
    identifier: candidateIdentifiers(candidate).some((id) => clues.pageIdentifiers.includes(id)),
  }));

  const identified = matches.filter((match) => match.identifier);
  if (identified.length > 1) return { selected: null, reason: IDENTIFIER_MULTI };
  if (identified.length === 1) {
    const only = identified[0]!;
    if (clues.titles.length && only.candidate.title.trim() !== "" && only.title < TITLE_CONFLICT) return { selected: null, reason: IDENTIFIER_CONFLICT };
    if (matches.some((match) => match !== only && match.title >= STRONG_TITLE)) return { selected: null, reason: IDENTIFIER_RIVAL };
    return { selected: only.candidate, reason: IDENTIFIER_SELECTED };
  }

  const strong = matches.filter((match) => match.title >= STRONG_TITLE);
  if (strong.length > 1) return { selected: null, reason: SAME_TITLE };
  if (strong.length === 1) {
    const only = strong[0]!;
    if (conflictsWithPage(only.candidate, clues.pageIdentifiers)) return { selected: null, reason: TITLE_CONFLICT_REASON };
    return { selected: only.candidate, reason: TITLE_SELECTED };
  }

  const corroborated = matches
    .filter((match) => clues.year === null || match.candidate.year === null || match.candidate.year === clues.year)
    .map((match) => ({ ...match, support: support(clues, match.candidate) }))
    .filter((match) => match.support.types >= 2 && match.support.score >= 3 && match.support.distinctive)
    .sort((left, right) => right.support.score - left.support.score);
  const top = corroborated[0];
  const next = corroborated[1];
  if (top && (!next || top.support.score - next.support.score >= 2)) {
    if (conflictsWithPage(top.candidate, clues.pageIdentifiers)) return { selected: null, reason: PAGE_CONFLICT };
    return { selected: top.candidate, reason: CORROBORATED };
  }
  if (corroborated.length) return { selected: null, reason: AMBIGUOUS_CLUES };
  return { selected: null, reason: NO_MATCH };
}
