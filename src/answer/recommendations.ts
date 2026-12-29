/**
 * The entries a previous answer explicitly recommended.
 *
 * A report is not a recommendation just because it has a list, a year or a DOI. Evidence sections,
 * method tables and reference lists all carry those fields, and reading them as recommendations
 * turns a paper the bot discussed into a paper the bot recommended. This reader therefore requires
 * an explicit recommendation heading and reads only the list that follows it, then keeps the entries
 * that share the question's subject.
 *
 * The caller is responsible for the author/visibility check and for merging these items into the
 * snapshot. A recommendation remains evidence that the bot suggested a work, never that the person
 * read it.
 */
import type { Task, ThreadRow } from "../types";
import { identityKey, rowIdentity } from "./identity";
import { clausesOf, excludedBy, matchesClauses, normalizeTitle, type LexicalCombine } from "./topic";
import type { AnswerItem } from "./types";
import { messageFields } from "./fields";

const HEADING_WORD = /推荐|建议阅读|值得优先了解|书单|阅读清单|reading\s+list|recommended|recommendations?|suggested/iu;
const NOT_RECOMMENDATION = /推荐信|推荐人|推荐单位|推荐理由|推荐系统|推荐算法|自荐|recommendation\s+letter|recommender\s+system/iu;
const LIST_ENTRY = /^\s*(?:[-*•·]|\d{1,2}[.、)）])\s+(.+?)\s*$/u;
const DOI = /10\.\d{4,9}\/[-._;()/:A-Z0-9]+/iu;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

/** A heading, not a passing mention of "recommended" inside a paragraph. */
function isRecommendationHeading(line: string): boolean {
  const clean = line.replace(/^#{1,6}\s*/u, "").replace(/^\s*[>*_-]\s*/u, "").replace(/[*_`]/gu, "").trim();
  if (!clean || clean.length > 80) return false;
  if (NOT_RECOMMENDATION.test(clean)) return false;
  if (!HEADING_WORD.test(clean)) return false;
  if (/^(?:推荐|推荐阅读|推荐清单|推荐列表|推荐书目|书单|阅读清单|reading\s+list|recommendations?|recommended|suggested)$/iu.test(clean)) return true;
  return /[：:]\s*$/u.test(clean) || /(?:以下|如下|下列|几篇|几条|清单|列表|书目|篇目|论文|文章|阅读|papers?|reading|list)/iu.test(clean);
}

/**
 * Every list line directly under an explicit recommendation heading.
 *
 * A report can recommend a short list in one section and a follow-up list in another ("建议阅读"
 * after "推荐以下几篇"). Each section ends at the first non-list line after it, so later evidence
 * or conclusion bullets are never inherited by the recommendation parser. Fenced code is skipped:
 * a prompt or an example list is not a recommendation.
 */
function recommendationEntries(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const entries: string[] = [];
  let collecting = false;
  let fenced = false;
  for (const raw of lines) {
    if (/^\s*(?:```|~~~)/u.test(raw)) {
      fenced = !fenced;
      if (collecting) collecting = false;
      continue;
    }
    if (fenced) continue;
    if (isRecommendationHeading(raw)) {
      collecting = true;
      continue;
    }
    if (!collecting) continue;
    const line = raw.trim();
    if (!line) continue;
    const entry = LIST_ENTRY.exec(raw)?.[1];
    if (entry) {
      if (entry.trim()) entries.push(entry.trim());
      continue;
    }
    // A heading followed by prose is a mention, not a list; a list followed by prose has ended.
    collecting = false;
  }
  return entries;
}

/**
 * The structured recommendation request.
 *
 * `include` is a list of concept clauses the caller supplied. `pure` means the person asked only
 * what was recommended, so no subject filter applies; exclusions still apply because a caller may
 * have excluded a concept explicitly.
 */
export interface RecommendationQuery {
  include: string[][];
  exclude?: string[][];
  combine?: LexicalCombine;
  pure?: boolean;
}

/** A best-effort venue/year from a recommendation line; absent values stay null. */
function catalog(line: string): { venue: string | null; year: number | null } {
  const yearMatch = /\b(?:19|20)\d{2}\b/u.exec(line);
  const year = yearMatch ? Number(yearMatch[0]) : null;
  const pair = /(?:^|[，,;；|｜]\s*|\s)([A-Z][A-Za-z&.:' -]{1,32}?)\s+((?:19|20)\d{2})\b/u.exec(line);
  const parenthetical = /([A-Z][A-Za-z&.:' -]{1,32}?)\s*[（(]((?:19|20)\d{2})[）)]/u.exec(line);
  const venue = pair?.[1]?.trim() ?? parenthetical?.[1]?.trim() ?? null;
  return {
    venue: venue && !/^(?:doi|pmid|arxiv|et al\.?)$/iu.test(venue) ? venue : null,
    year: year ?? (parenthetical?.[2] ? Number(parenthetical[2]) : null),
  };
}

function displayTitle(line: string): string {
  return line
    .replace(/\*\*/gu, "")
    .replace(/^\[(.*?)\]\(.*?\)\s*/u, "$1 ")
    .replace(/https?:\/\/\S+/giu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 240);
}

/**
 * Items an earlier report explicitly recommended, limited to the current question's subject.
 *
 * `query` decides whether a topic filter applies. A pure "what did you recommend" question has no
 * subject of its own, so its list is returned whole; a reading-history question keeps only entries
 * that share its terms. Recommendations never become reading items here.
 */
export function recommendationItems(
  row: ThreadRow,
  task: Task | null,
  query: RecommendationQuery,
): AnswerItem[] {
  if (row.author !== "host") return [];
  const entries = recommendationEntries(row.text);
  if (!entries.length) return [];
  const include = clausesOf(query.include);
  const exclude = clausesOf(query.exclude);
  const terms = query.pure === true ? [] : include.flat();
  const items: AnswerItem[] = [];
  const seen = new Set<string>();
  for (const line of entries.slice(0, 12)) {
    const title = displayTitle(line);
    if (!title || /^(?:第一单位|第一作者|通讯作者|局限|未核实|公众号署名|VicBot 点评|推荐理由|方法|结论|研究局限|limitations?|methods?|affiliations?)\s*[：:]/iu.test(title)) continue;
    if (!/(?:《.+》|\bet al\b|\b(?:19|20)\d{2}\b|https?:\/\/|\b(?:PMID|arXiv)\b|10\.\d{4,9}\/)/iu.test(line)) continue;
    const haystack = `${title}\n${line}`;
    if (terms.length && !matchesClauses(haystack, include, query.combine ?? "any")) continue;
    if (excludedBy(haystack, exclude)) continue;
    const identity = rowIdentity({ title, doi: DOI.exec(line)?.[0] ?? null });
    const catalogInfo = catalog(title);
    // A repeated unverified title with the same venue/year is the same suggestion; a same-titled
    // work with a different year stays a second recommendation.
    const key = identityKey(identity, `recommendation:${row.id}:${normalizeTitle(title)}:${catalogInfo.venue ?? ""}:${catalogInfo.year ?? ""}`);
    if (seen.has(key)) continue;
    seen.add(key);
    const activities: AnswerItem["activities"] = [{
      kind: "recommended",
      actor: "vicbot",
      at: row.ts,
      evidenceId: `message:${row.id}`,
      taskId: task?.id,
      row: row.id,
      coverage: "metadata",
      quote: clip(line, 200),
    }];
    const item: AnswerItem = {
      key,
      title,
      aliases: [],
      ...catalogInfo,
      identity,
      relevance: "recommendation",
      relevanceBasis: ["listed in an earlier recommendation"],
      activities,
      state: "current",
      recommendationOnly: true,
    };
    item.fields = {
      ...messageFields(item, line, "zh", row.id),
      recommendation: {
        status: "sourced",
        basis: "an earlier answer listed this entry",
        value: "recommended",
        evidenceIds: [`thread:${row.id}`],
        citations: [`消息 #${row.id}`],
      },
    };
    items.push(item);
  }
  return items;
}
