import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { ARTICLE_DIR, HOME } from "./config";
import { contentHash } from "./hash";
import type { ArticleEvidence, ArticleRecord } from "./types";

export const ARTICLE_LIMITS = {
  textChars: 100_000,
  htmlChars: 2_000_000,
  excerptChars: 2400,
  evidenceChars: 900,
  maxEvidence: 32,
  mergedMaxEvidence: 32,
  mergedMaxChars: 30_000,
  mergedReserveChars: 6000,
};

export const ARTICLE_EVIDENCE_CHARS = 44_000;
export const ARTICLE_CONTEXT_CHARS = 68_000;

function articleDir(sourceId: string): string {
  if (!/^lib_[a-z0-9]+$/i.test(sourceId)) throw new Error("invalid article source id");
  return join(ARTICLE_DIR, sourceId);
}

/** The caller verifies the saved row before publishing an absolute host path into it. */
export function storeArticleContent(sourceId: string, text: string, html: string, sourceUrl: string): { textPath: string; htmlPath: string } {
  const dir = articleDir(sourceId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hash = contentHash(`${sourceUrl}\n${text}`);
  const textPath = join(dir, `${hash}.md`);
  const htmlPath = join(dir, `${hash}.html`);
  const header = `---\nsource: ${JSON.stringify(sourceUrl)}\n---\n\n`;
  writeFileSync(textPath, header + text, { encoding: "utf8", mode: 0o600 });
  writeFileSync(htmlPath, html, { encoding: "utf8", mode: 0o600 });
  chmodSync(textPath, 0o600);
  chmodSync(htmlPath, 0o600);
  return { textPath: relative(HOME, textPath), htmlPath: relative(HOME, htmlPath) };
}

export function emptyArticleRecord(): ArticleRecord {
  return {
    metadata: {
      title: null,
      accountName: null,
      accountAlias: null,
      author: null,
      description: null,
      publishedAt: null,
      coverImage: null,
      articleType: "unknown",
      copyright: null,
    },
    paper: null,
    content: { textChars: 0, htmlChars: 0, excerpt: "", truncated: false },
    evidence: [],
    recovery: { status: "unneeded", queries: [], candidates: [], selected: null, reason: null },
    understanding: {
      status: "pending",
      researchQuestion: null,
      researchQuestionEvidenceIds: [],
      conclusions: [],
      methods: [],
      data: [],
      findings: [],
      limitations: [],
      keywords: [],
      evidenceIds: [],
      gaps: [],
      wechatCommentary: [],
      vicbotCommentary: [],
      firstAuthor: null,
      correspondingAuthors: [],
      affiliations: [],
      firstAffiliation: null,
      authorEvidenceIds: [],
      language: "zh",
      briefText: null,
      briefGeneratedAt: null,
      generatedAt: null,
    },
  };
}

interface EvidenceCandidate extends ArticleEvidence {
  paragraph: number;
  paragraphs: number;
}

const EXCLUDED_SECTION = /^(?:References?|Acknowledgements?|Funding|Rights and permissions|About this article|Similar content|Explore related subjects)$/i;
const BOILERPLATE = /\b(?:Fig\.|Supplementary|Article in Press|Download PDF|Rights and permissions|These authors|e-mail:|Received:|Accepted:|Published:)\b|(?:^|\n)(?:Top|Bottom):/gi;
const LIMITATION = /\b(?:limitation|limited|small sample|however|unfortunately|not practically|cannot|can't|confound|bias|counterbalanced|fixed order|scan order|rather than|instead|insufficient|infeasible|not feasible|may not|does not|did not|were not|was not)\b/giu;

function paragraphExcerpts(paragraph: string): string[] {
  if (paragraph.length <= ARTICLE_LIMITS.evidenceChars) return [paragraph];
  const overlap = 120;
  const stride = ARTICLE_LIMITS.evidenceChars - overlap;
  const out: string[] = [];
  for (let start = 0; start < paragraph.length; start += stride) {
    const text = paragraph.slice(start, start + ARTICLE_LIMITS.evidenceChars).trim();
    if (text.length >= 20) out.push(text);
    if (start + ARTICLE_LIMITS.evidenceChars >= paragraph.length) break;
  }
  return out;
}

/** Keep distinct, bounded passages with stable ids so a model answer can quote them exactly. */
export function makeArticleEvidence(sections: Array<{ section: string; text: string }>, sourceUrl: string): ArticleEvidence[] {
  const normalized = sections.map((item) => ({ section: item.section, text: item.text.replace(/\r\n?/g, "\n").trim() })).filter((item) => item.text.length >= 20);
  if (normalized.length === 1 && normalized[0]!.text.length > ARTICLE_LIMITS.evidenceChars * 2) {
    const split = articleTextSections(normalized[0]!.text).map((item) => ({ ...item, section: normalized[0]!.section === "paper" ? item.name : `${normalized[0]!.section}:${item.name}` }));
    if (split.length > 1) return makeArticleEvidence(split, sourceUrl);
  }
  const candidates: EvidenceCandidate[] = [];
  for (const item of normalized) {
    if (EXCLUDED_SECTION.test(item.section)) continue;
    const paragraphs = articleParagraphs(item.text);
    for (const [paragraphIndex, paragraph] of paragraphs.entries()) {
      for (const text of paragraphExcerpts(paragraph)) {
        candidates.push({ id: "", section: item.section.slice(0, 120), text, sourceUrl, paragraph: paragraphIndex, paragraphs: paragraphs.length });
      }
    }
  }
  return selectCandidates(candidates, ARTICLE_LIMITS.maxEvidence, ARTICLE_LIMITS.evidenceChars * ARTICLE_LIMITS.maxEvidence)
    .map((item, index) => ({ id: `e${index + 1}`, section: item.section, text: item.text, sourceUrl: item.sourceUrl }));
}

export function articleParagraphs(text: string): string[] {
  const lines = text.replace(/(\p{L})-\n(?=\p{L})/gu, "$1").split("\n")
    .map((line) => line.trim())
    .filter((line) => line
      && !/^(?:Article\s+)?https?:\/\/doi\.org\//i.test(line)
      && !/^Nature Communications Article in Press$/i.test(line)
      && !/^Fig\.\s*\d+\s*\|/i.test(line)
      && !/^(?:Top|Bottom):/i.test(line)
      && !/\bFigure (?:adapted|from)\b/i.test(line));
  const paragraphs: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const value = current.join(" ").trim();
    if (value.length >= 20) paragraphs.push(value);
    current = [];
  };
  for (const line of lines) {
    const previous = current.at(-1) ?? "";
    if (current.length && /[.!?。！？]$/.test(previous) && /^(?:[A-Z0-9]|[\p{Script=Han}])/u.test(line)) flush();
    current.push(line);
  }
  flush();
  return paragraphs;
}

/** Split plain extracted text at academic headings before taking bounded excerpts. */
export function articleTextSections(text: string): { name: string; text: string }[] {
  const heading = /^(?:Abstract|Introduction|Background|Results?|Discussion|Conclusions?|Methods?|Materials and Methods|Sample|Participants?|Data availability|Code availability|Limitations?|References?|摘要|引言|结果|讨论|结论|方法|材料与方法|局限性)\s*:?\s*$/i;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const sections: { name: string; text: string }[] = [];
  let name = "paper";
  let body: string[] = [];
  const flush = () => {
    const value = body.join("\n").trim();
    if (value) sections.push({ name, text: value });
    body = [];
  };
  for (const line of lines) {
    if (heading.test(line.trim())) {
      flush();
      name = line.trim();
    } else body.push(line);
  }
  flush();
  return sections.length > 1 ? sections : [{ name: "paper", text }];
}

/** Merge independently extracted sources while keeping every excerpt tied to its origin. */
export function mergeArticleEvidence(article: ArticleEvidence[], papers: ArticleEvidence[], max = ARTICLE_LIMITS.mergedMaxEvidence, maxChars = ARTICLE_LIMITS.mergedMaxChars): ArticleEvidence[] {
  const groups = [
    { prefix: "wechat-e", items: article },
    { prefix: "paper-p", items: papers },
  ].filter((group) => group.items.length);
  if (!groups.length) return [];
  const out: ArticleEvidence[] = [];
  let chars = 0;
  for (const group of groups) {
    const reserve = group === groups[0] && groups.length > 1 ? ARTICLE_LIMITS.mergedReserveChars : maxChars;
    const budget = Math.max(0, reserve - chars);
    const limit = group === groups[0] && groups.length > 1 ? Math.min(max, 6) : max - out.length;
    const selected = selectCandidates(group.items.map((item, paragraph) => ({ ...item, paragraph, paragraphs: group.items.length })), limit, budget);
    let ordinal = out.filter((entry) => entry.id.startsWith(group.prefix)).length + 1;
    for (const item of selected) {
      out.push({ id: `${group.prefix}${ordinal++}`, section: `${group.prefix.startsWith("wechat") ? "wechat" : "paper"}:${item.section}`.slice(0, 120), text: item.text, sourceUrl: item.sourceUrl });
      chars += item.text.length;
    }
  }
  return out;
}

function selectCandidates(items: EvidenceCandidate[], max: number, maxChars: number): EvidenceCandidate[] {
  const chosen = new Set<number>();
  let chars = 0;
  const add = (index: number): boolean => {
    if (chosen.has(index) || chosen.size >= max) return false;
    const item = items[index]!;
    if (chosen.size && chars + item.text.length > maxChars) return false;
    chosen.add(index);
    chars += item.text.length;
    return true;
  };
  const ranked = items.map((item, index) => ({ index, score: evidenceScore(item) })).sort((a, b) => b.score - a.score || a.index - b.index);
  const groups = new Map<string, { section: string; paragraph: number; entries: number[] }>();
  for (const [index, item] of items.entries()) {
    const key = `${item.section}\u0000${item.paragraph}`;
    const group = groups.get(key) ?? { section: item.section, paragraph: item.paragraph, entries: [] };
    group.entries.push(index);
    groups.set(key, group);
  }
  const paragraphs = [...groups.values()].map((group) => {
    const entries = group.entries.sort((a, b) => a - b);
    const scores = entries.map((index) => evidenceScore(items[index]!)).sort((a, b) => b - a);
    return { ...group, entries, score: scores[0]! + (scores[1] ?? 0) * 0.35 };
  }).sort((a, b) => b.score - a.score || a.entries[0]! - b.entries[0]!);
  const sections = [...new Set(items.map((item) => item.section))];
  const pick = (index: number | undefined): void => {
    if (index !== undefined) add(index);
  };
  const pickParagraph = (paragraph: typeof paragraphs[number] | undefined): void => {
    if (!paragraph) return;
    pick(paragraph.entries[0]);
    if (paragraph.entries.length > 1) pick(paragraph.entries.at(-1));
  };
  pickParagraph(paragraphs.find((paragraph) => countMatches(items[paragraph.entries[0]!]!.text, /\b(?:sample|participants?|subjects?|cohort|infants?|children|adults?|patients?|volunteers?)\b/giu) >= 1 && countMatches(items[paragraph.entries[0]!]!.text, /\b\d+(?:[–—-]\d+)?\s*(?:weeks?|months?|years?)\s*old\b/giu) >= 1));
  pickParagraph(paragraphs.find((paragraph) => countMatches(items[paragraph.entries[0]!]!.text, /\b(?:sample|participants?|subjects?|cohort)\b/giu) >= 1 && /\b(?:consists? of|comprised of|included|enrolled|total of)\b/iu.test(items[paragraph.entries[0]!]!.text) && /\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/iu.test(items[paragraph.entries[0]!]!.text)));
  pickParagraph(paragraphs.find((paragraph) => {
    const text = items[paragraph.entries[0]!]!.text;
    return /\b(?:subjects?|participants?|infants?)\b/iu.test(text)
      && /\b(?:more than|greater than|at least|exceed(?:ed|ing)?)\b/iu.test(text)
      && /\b\d+(?:\.\d+)?\s*(?:min|minutes?)\b/iu.test(text);
  }));
  pickParagraph(paragraphs.find((paragraph) => {
    const text = items[paragraph.entries[0]!]!.text;
    return /\b\d+(?:[–—-]\d+)?\s*(?:min|minutes?)\b/iu.test(text)
      && /\b(?:stability|reliability|reproducibility|functional connectivity|precision|resolution)\b/iu.test(text)
      && /\b(?:reached|achieve(?:d|s)?|comparable|equivalent|sufficient)\b/iu.test(text);
  }));
  for (const section of sections) pickParagraph(paragraphs.find((paragraph) => paragraph.section === section));
  pickParagraph(paragraphs.find((paragraph) => countMatches(items[paragraph.entries[0]!]!.text, /\b(?:limitation|small sample|confound|unfortunately|not feasible|instead|insufficient|can't|cannot)\b/giu) > 0));
  pickParagraph(paragraphs.find((paragraph) => /^(?:Results?|结果)$/i.test(paragraph.section) && paragraph.entries.reduce((sum, index) => sum + countMatches(items[index]!.text, /\b\d+(?:\.\d+)?\s*(?:min|minutes|%|mm)\b/giu), 0) >= 2));
  const methods = paragraphs.filter((paragraph) => /(?:methods?|materials and methods|sample|participants?|acquisition|preprocessing|safety assessment|analysis|protocol|cohort|data collection|材料与方法|方法)/i.test(paragraph.section));
  for (const paragraph of methods.slice(0, 5)) pickParagraph(paragraph);
  for (const paragraph of paragraphs) {
    if (chosen.size >= max) break;
    pickParagraph(paragraph);
  }
  for (const { index } of ranked) add(index);
  return [...chosen].sort((a, b) => a - b).map((index) => ({ ...items[index]!, text: items[index]!.text.trim() }));
}

function isBoilerplate(text: string): boolean {
  return countMatches(text, BOILERPLATE) > 0;
}

function countMatches(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0;
  return text.match(pattern)?.length ?? 0;
}

function evidenceScore(item: EvidenceCandidate): number {
  const text = item.text;
  const numbers = Math.min(8, countMatches(text, /\b\d+(?:\.\d+)?%?\b/g));
  const comparisons = (text.match(/\b(?:compared|comparison|between|versus|vs\.?|whereas|however|although|rather than)\b/gi) ?? []).length;
  const method = (text.match(/\b(?:sample|participants?|infants?|subjects?|method|acquisition|analysis|cohort|dataset|scanner|protocol|stability)\b/gi) ?? []).length;
  const population = countMatches(text, /\b(?:sample|participants?|subjects?|cohort|infants?|weeks? old|years? old|aged?)\b/gi);
  const interpretation = (text.match(/\b(?:suggest|demonstrate|conclusion|limitation|therefore|thus|may|could|feasible|safe|unfortunately|insufficient|instead)\b/gi) ?? []).length;
  const limitations = countMatches(text, LIMITATION);
  const boilerplate = countMatches(text, BOILERPLATE);
  const section = /^(?:results?|discussion|conclusions?|methods?|材料与方法|方法|结果|讨论|结论|局限性|局限)$/i.test(item.section) ? 5 : 0;
  const tail = item.paragraph === item.paragraphs - 1 ? 1 : 0;
  return numbers * 3 + comparisons * 2 + method + population * 8 + interpretation + limitations * 2 + section + tail - boilerplate * 8;
}

/** The exact saved evidence passed to an understanding worker and its reviewer. */
export function articleEvidenceBlock(record: ArticleRecord): string {
  const metadata = record.metadata;
  const lines = [
    `Title: ${metadata.title ?? "(unknown)"}`,
    `Account: ${metadata.accountName ?? "(unknown)"}${metadata.accountAlias ? ` (${metadata.accountAlias})` : ""}`,
    `Author: ${metadata.author ?? "(unknown)"}`,
    `Published: ${metadata.publishedAt ?? "(unknown)"}`,
    `Type: ${metadata.articleType}`,
  ];
  if (record.paper) {
    const paper = record.paper;
    lines.push(`Paper: ${paper.title ?? "(untitled)"}`);
    if (paper.doi) lines.push(`DOI: ${paper.doi}`);
    if (paper.arxiv) lines.push(`arXiv: ${paper.arxiv}`);
    if (paper.authors.length) lines.push(`Authors: ${paper.authors.join("; ")}`);
    if (paper.venue || paper.year) lines.push(`Venue/year: ${[paper.venue, paper.year].filter(Boolean).join(" · ")}`);
  }
  if (!record.evidence.length) lines.push("No readable article evidence was extracted.");
  for (const evidence of record.evidence) {
    lines.push("", `### Evidence ${evidence.id} — ${evidence.section}`, `Source: ${evidence.sourceUrl}`, evidence.text);
  }
  return lines.join("\n");
}

/** Complete supplied evidence for a reviewer; truncation is reported rather than silent. */
export function suppliedArticleContext(record: ArticleRecord): string {
  const block = articleEvidenceBlock(record);
  if (block.length <= ARTICLE_EVIDENCE_CHARS) return block;
  return `${block.slice(0, ARTICLE_EVIDENCE_CHARS)}\n[… evidence cut; ${block.length - ARTICLE_EVIDENCE_CHARS} characters omitted]`;
}

export function suppliedArticleContextChars(): number {
  return ARTICLE_CONTEXT_CHARS;
}

/** Read one previously stored artifact, refusing paths outside this source's directory. */
export function readArticleArtifact(sourceId: string, path: string | null | undefined, maxChars = ARTICLE_LIMITS.textChars): string | null {
  if (!path) return null;
  const root = resolve(articleDir(sourceId)) + sep;
  const target = resolve(isAbsolute(path) ? path : join(HOME, path));
  if (!target.startsWith(root)) throw new Error("invalid article artifact path");
  try {
    const text = readFileSync(target, "utf8");
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n[… article cut]` : text;
  } catch {
    return null;
  }
}
