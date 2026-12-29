import { paperClues, confirmPaper } from "./paper-identity";
import { crossrefCitation, lookupPapers, type LookupDeps } from "./lookup";
import type { ArticleRecord, ArticleRecovery, PaperCandidate } from "./types";

const EN_STOP = new Set([
  "about", "after", "also", "among", "and", "are", "article", "based", "been", "between", "both", "but", "can", "could", "data", "did", "does", "doi", "for", "from", "had", "has", "have", "how", "into", "its", "method", "methods", "more", "new", "not", "our", "paper", "research", "result", "results", "show", "shows", "study", "than", "that", "the", "their", "them", "these", "they", "this", "those", "using", "was", "were", "what", "when", "where", "which", "while", "who", "why", "with", "would", "wechat", "weixin", "abstract", "introduction", "background", "conclusion", "conclusions", "discussion",
]);
const ZH_STOP = new Set(["我们", "你们", "他们", "本文", "文章", "研究", "结果", "方法", "结论", "发现", "通过", "以及", "其中", "这个", "这些", "那些", "一个", "一种", "进行", "可以", "没有", "不是", "因为", "所以", "如果", "但是", "然而", "目前", "已经", "需要", "相关", "问题", "内容", "作者", "来源", "公众号", "微信", "阅读", "原文", "论文", "数据", "分析", "使用", "表明", "显示", "探讨", "提出", "摘要", "前言", "背景", "讨论", "总结", "关键词", "局限性"]);
const CJK_RUN = /[\p{Script=Han}]+/gu;
const HAS_CJK = /[\p{Script=Han}]/u;

const norm = (value: string): string => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const clean = (value: string): string => value.replace(/https?:\/\/\S+/gi, " ").replace(/[\r\n\t]+/g, " ").trim();

function meaningful(value: string): boolean {
  const text = norm(value);
  if (text.length < 4 || /^(?:wechat|weixin|untitled|article|title|paper)$/i.test(text)) return false;
  if (/\s/.test(text) && new Set(text.split(" ")).size === 1) return false;
  return [...text.replace(/\s/g, "")].some((character) => /[\p{L}]/u.test(character));
}

function cjkGrams(value: string): Set<string> {
  const characters = [...value];
  const grams = new Set<string>();
  for (const size of [2, 3]) {
    for (let at = 0; at + size <= characters.length; at += 1) grams.add(characters.slice(at, at + size).join(""));
  }
  return grams;
}

function titleSimilarity(left: string, right: string): number {
  const a = norm(left);
  const b = norm(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const cjk = HAS_CJK.test(a) && HAS_CJK.test(b);
  if (cjk) {
    const aa = cjkGrams(a);
    const bb = cjkGrams(b);
    const overlap = [...aa].filter((gram) => bb.has(gram)).length;
    return (2 * overlap) / Math.max(1, aa.size + bb.size);
  }
  const aa = new Set(a.split(" ").filter(Boolean));
  const bb = new Set(b.split(" ").filter(Boolean));
  const overlap = [...aa].filter((token) => bb.has(token)).length;
  const dice = (2 * overlap) / Math.max(1, aa.size + bb.size);
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  const contained = shorter.length >= 8 && longer.includes(shorter);
  return contained ? Math.max(dice, 0.9) : dice;
}

function candidateScore(record: ArticleRecord, candidate: PaperCandidate): number {
  let score = titleSimilarity(record.metadata.title ?? "", candidate.title) * 10;
  const articleYear = record.metadata.publishedAt?.slice(0, 4);
  if (articleYear && candidate.year && articleYear !== String(candidate.year)) score -= 1;
  if (candidate.doi && record.paper?.doi && candidate.doi.toLowerCase() !== record.paper.doi.toLowerCase()) score -= 10;
  if (candidate.authors.length) score += 0.25;
  return score;
}

/** Turn page headings and prose into a few useful catalog queries, not raw HTML or UI furniture. */
export function articleRecoveryQueries(record: ArticleRecord): string[] {
  const title = clean(record.metadata.title ?? "");
  const description = clean(record.metadata.description ?? "");
  const prose = record.evidence.map((item) => item.text).join(" ");
  const headingText = record.evidence.map((item) => item.section).join(" ");
  const queries: string[] = [];
  const add = (value: string, prefix = "title"): void => {
    const query = clean(value).slice(0, 300);
    if (!meaningful(query) || queries.length >= 3) return;
    const full = `${prefix}:${query}`;
    if (!queries.includes(full)) queries.push(full);
  };
  add(title);
  if (meaningful(description)) add(description.split(/[。.!?！？]/u)[0] ?? description);
  const latin = [...new Set((`${headingText} ${prose}`.match(/[\p{L}][\p{L}\p{N}-]{2,39}/gu) ?? []).filter((word) => !EN_STOP.has(word.toLowerCase())))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 6);
  if (latin.length) add(latin.join(" "), "topic");
  const zhCounts = new Map<string, number>();
  for (const run of `${headingText} ${description} ${prose}`.match(CJK_RUN) ?? []) {
    if (ZH_STOP.has(run)) continue;
    const characters = [...run];
    for (const size of [4, 3, 2]) {
      for (let at = 0; at + size <= characters.length; at += 1) {
        const phrase = characters.slice(at, at + size).join("");
        if (ZH_STOP.has(phrase) || (size === 2 && [...ZH_STOP].some((word) => word.includes(phrase)))) continue;
        zhCounts.set(phrase, (zhCounts.get(phrase) ?? 0) + 1);
      }
    }
  }
  const zh = [...zhCounts].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, 4).map(([phrase]) => phrase);
  if (zh.length) add(zh.join(" "), "topic");
  return queries;
}

/** The lead identifies the featured work. A DOI from the references alone is insufficient. */
export async function wechatCitation(record: ArticleRecord, deps: LookupDeps = {}) {
  const lead = record.evidence.filter(e => !e.section.startsWith("paper:")).slice(0, 3).map(e => e.text).join(" ").split(/参考文献|References\s*[:：]/i)[0]!.slice(0, 2400);
  const named = /(?:题为|题目为|标题为)\s*[“《「"]?\s*([A-Za-z0-9][^”》」"（。\n]{10,299}?)(?=\s*(?:[”》」"（。]|的(?:研究|论文|文章)))/u.exec(lead)?.[1]?.trim();
  const paper = record.paper;
  if (!paper && !named) return null;
  const title = paper?.title || named;
  const key = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const match = paper?.doi && (!paper.title || !paper.authors.length || !paper.year || !paper.venue)
    ? await crossrefCitation(paper.doi, deps).catch(() => null) : null;
  const verified = match && (title ? key(match.title) === key(title) : key(lead).includes(key(match.title))) ? match : null;
  if (!verified && (!named || paper?.title)) return null;
  const authors = paper?.authors.length ? paper.authors : verified?.authors ?? [];
  return {
    doi: paper?.doi ?? null, pmid: paper?.pmid ?? null, arxiv: paper?.arxiv ?? null,
    title: verified?.title ?? title ?? null, authors, year: paper?.year ?? verified?.year ?? null,
    venue: paper?.venue ?? verified?.venue ?? /(?:在|发表于)\s*([A-Z][A-Za-z &-]{1,65}?)\s*(?:期刊|杂志)/u.exec(lead)?.[1] ?? null,
    type: paper?.type ?? verified?.kind ?? null, url: verified?.url ?? paper?.url ?? null,
    volume: paper?.volume ?? verified?.volume ?? null, issue: paper?.issue ?? verified?.issue ?? null, pages: paper?.pages ?? verified?.pages ?? null,
    firstAuthor: paper?.firstAuthor ?? authors[0] ?? null, correspondingAuthors: paper?.correspondingAuthors ?? [],
    affiliations: paper?.affiliations ?? [], firstAffiliation: paper?.firstAffiliation ?? null,
  };
}

export function needsArticleRecovery(record: ArticleRecord): boolean {
  if (record.paper?.doi || record.paper?.arxiv || record.paper?.pmid) return false;
  if (record.paper?.url) return false;
  const academicPaper = record.paper?.title && (record.paper.doi || record.paper.arxiv || record.paper.authors.length > 0 || record.paper.venue);
  if (academicPaper) return false;
  return true;
}

/**
 * Search explicit catalog queries when page extraction did not identify a paper. Similar titles
 * never merge rows; a strong match may resolve the article, while uncertain candidates stay visible
 * and unselected for the person to inspect.
 */
export async function recoverArticlePaper(record: ArticleRecord, deps: LookupDeps = {}, commentary = false, titleOnly = false): Promise<ArticleRecovery> {
  const hints = commentary ? paperClues(record) : null;
  const queries = titleOnly ? (hints?.queries ?? []).filter(q => q.startsWith("title:")).slice(0, 3)
    : [...new Set([...(hints?.queries ?? []), ...articleRecoveryQueries(record)])].slice(0, 3);
  if (!queries.length) {
    return { status: "not_found", queries: [], candidates: [], selected: null, reason: "Not enough title, description or distinctive terms to search for the article." };
  }
  const candidates: PaperCandidate[] = [];
  const failures: string[] = [];
  for (const query of queries) {
    try {
      const result = await lookupPapers(query, deps);
      for (const candidate of result.candidates) {
        const topicCandidate = query.startsWith("topic:");
        if (!commentary && !topicCandidate && candidateScore(record, candidate) < 1.8) continue;
        const duplicate = candidates.find((item) => item.url === candidate.url || (item.doi && candidate.doi && item.doi.toLowerCase() === candidate.doi.toLowerCase()));
        if (!duplicate) candidates.push(candidate);
      }
      if (!result.candidates.length && result.note) failures.push(result.note);
    } catch (err) {
      failures.push((err as Error).message);
    }
  }
  candidates.sort((a, b) => candidateScore(record, b) - candidateScore(record, a));
  if (commentary && candidates.length) {
    const { selected, reason } = confirmPaper(record, candidates);
    const ranked = selected ? [selected, ...candidates.filter(item => item !== selected)] : candidates;
    return { status: selected ? "resolved" : "candidates", queries, candidates: ranked.slice(0, 3), selected, reason };
  }
  const top = candidates.slice(0, 3);
  const best = top[0];
  const exactTitle = best ? titleSimilarity(record.metadata.title ?? "", best.title) : 0;
  const second = top[1];
  const secondTitle = second ? titleSimilarity(record.metadata.title ?? "", second.title) : 0;
  const strong = !!best && exactTitle >= 0.94
    && (!second || (secondTitle < 0.94 && candidateScore(record, best) - candidateScore(record, second) >= 3));
  if (strong) {
    return {
      status: "resolved",
      queries,
      candidates: top,
      selected: best,
      reason: "Strong title match with no competing equally strong candidate; still verify the linked paper before relying on the match. An article byline is not treated as a paper author.",
    };
  }
  return {
    status: candidates.length ? "candidates" : "not_found",
    queries,
    candidates: candidates.slice(0, 3),
    selected: null,
    reason: top.length
      ? "Possible papers found. The title or metadata is not conclusive, so none was selected automatically."
      : failures.length
        ? `No matching paper was found; catalog lookup failed (${failures[0]}).`
        : "No paper candidates were found for the extracted title and terms.",
  };
}
