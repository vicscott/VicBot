import { libraryView, saveSource } from "../library";
import { enrichSavedSource, type EnrichDeps } from "../library-enrich";
import type { SavedSource, Scope, Task } from "../types";
import { articleSearchText } from "../article-brief";

/**
 * Small, deterministic Library entry points shared by intake and worker context.
 *
 * Nothing here reads a page body: the local library stores only the person's saved metadata and
 * the latest reachability result. Matching is deliberately local and bounded.
 */

export const LIBRARY_LIST_LIMIT = 8;
export const LIBRARY_WORKER_LIMIT = 3;

export type LibraryIntent =
  | { kind: "save"; url: string; wechat: boolean; text: string }
  | { kind: "list"; query: string };

export interface LibraryIntentActor {
  device: string;
  scope: Scope;
}

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const TRAILING_URL_PUNCTUATION = /[)\]}>.,;!?，。；！？）】」』]+$/u;
const SAVE_TARGET = String.raw`(?:library|saved\s+sources?|knowledge[\s-]*base|favorites?|收藏夹?|知识库|资料库|文献库)`;
const SAVE_EN = new RegExp(
  String.raw`^(?:(?:please|kindly)\s+)?(?:(?:can|could|would)\s+you\s+)?(?:(?:please|kindly)\s+)?(?:also\s+)?(?:save|add|store|bookmark|file|archive|put|keep)\b[\s\S]{0,160}\b(?:in|to|into)\s+(?:my\s+|the\s+|our\s+)?${SAVE_TARGET}(?:\s+(?:please|thanks|thank\s+you|for\s+me))?[\s:;,.!?]*$`,
  "i",
);
const SAVE_ZH = new RegExp(
  String.raw`^(?:请|麻烦|帮我|帮忙)?(?:把|将)?(?:这个|这篇|该|此)?(?:网页|文章|链接|网址|页面|资料)?[\s\S]{0,160}(?:保存|收藏|存入|存|添加|加入|加到|收录|放到|放进|放入)(?:到|进|在|至)?(?:我的)?(?:收藏夹|收藏|知识库|资料库|文献库|library)(?:\s*(?:收藏|收藏夹))?(?:里|中|下)?(?:吧|谢谢|可以吗|好吗)?[。！？!?]*$`,
  "u",
);
const SAVE_ZH_BOOKMARK =
  /^(?:请|麻烦|帮我|帮忙)?(?:把|将)?[\s\S]{0,24}(?:收藏|保存|存)(?:一下|起来)?(?:这个|这篇|该|此)?(?:网页|文章|链接|网址|页面|资料)?(?:吧|谢谢)?[。！？!?]*$/u;
const LIBRARY_EN = String.raw`(?:library|saved\s+sources?|knowledge[\s-]*base|favorites?)`;
const LIST_TAIL = String.raw`(?:\s+(?:about|matching|containing|for)\s+.+)?(?:\s+please)?[\s.!?]*$`;
const LIST_EN = [
  String.raw`^(?:(?:can|could|would)\s+you\s+)?(?:(?:please|kindly)\s+)?(?:list|show|display|print|enumerate|inventory)\b[\s\S]{0,120}\b${LIBRARY_EN}\b(?:\s+(?:contents?|entries?|items?|sources?|articles?|papers?|links?|inventory))?${LIST_TAIL}`,
  String.raw`^(?:what(?:'s| is| are)|whats)\s+(?:in|saved\s+in|inside)\s+(?:my\s+|the\s+)?${LIBRARY_EN}(?:\s+(?:contents?|entries?|items?|sources?|articles?|papers?|links?))?${LIST_TAIL}`,
  String.raw`^what\s+have\s+i\s+saved\s+(?:in|to)\s+(?:my\s+|the\s+)?${LIBRARY_EN}${LIST_TAIL}`,
  String.raw`^what\s+(?:do\s+i\s+have|have\s+i\s+got)\s+saved\s+(?:in|to)\s+(?:my\s+|the\s+)?${LIBRARY_EN}${LIST_TAIL}`,
  String.raw`^(?:do\s+i\s+have|have\s+i)\s+(?:anything|something|sources?|articles?|papers?|links?|items?)\s+saved\s+(?:in|to)\s+(?:my\s+|the\s+)?${LIBRARY_EN}${LIST_TAIL}`,
  String.raw`^(?:what|which)\s+(?:saved\s+)?(?:sources?|articles?|papers?|links?|items?)\s+(?:do\s+i\s+have|have\s+i)\s+(?:saved\s+)?(?:in|to)\s+(?:my\s+|the\s+)?${LIBRARY_EN}${LIST_TAIL}`,
  String.raw`^how\s+many\s+(?:saved\s+)?(?:sources?|articles?|papers?|links?|items?)\s+(?:are\s+)?(?:in|do\s+i\s+have\s+in)\s+(?:my\s+|the\s+)?${LIBRARY_EN}${LIST_TAIL}`,
  String.raw`^${LIBRARY_EN}\s+(?:inventory|contents?)${LIST_TAIL}`,
].map((pattern) => new RegExp(pattern, "i"));
const LIST_ZH = [
  /^(?:请|麻烦|帮我)?(?:列出|显示|查看|看看|盘点|清点)(?:一下)?(?:我的)?(?:知识库|收藏夹?|资料库|文献库|library|saved\s+sources?)(?:里|中)?(?:的)?(?:收藏|内容|条目|文章|资料|来源|文献)?(?:有(?:什么|哪些|多少))?(?:(?:关于|有关|包含|匹配)\s*[^。！？!?]{1,120})?[。！？!?]*$/u,
  /^(?:我的)?(?:知识库|收藏夹?|资料库|文献库|library|saved\s+sources?)(?:里|中)?(?:的)?(?:收藏|内容|条目|文章|资料|来源|文献)?(?:有|存了|收藏了|保存了)(?:什么|哪些|多少|几篇|几条)[^。！？!?]{0,120}[。！？!?]*$/u,
  /^(?:请|麻烦|帮我)?(?:看看|列出|显示)?(?:我)?(?:都)?(?:收藏|保存)了(?:哪些|什么)[^。！？!?]{0,120}[。！？!?]*$/u,
  /^(?:知识库|收藏夹?)(?:清单|列表|目录|盘点)[。！？!?]*$/u,
];
const NEGATED_SAVE_EN = /\b(?:do\s+not|don't|dont|never|not)\b[^.!?]{0,24}\b(?:save|add|store|file|archive|put|keep)\b/i;
const NEGATED_SAVE_ZH = /(?:不要|别|无需|不用|切勿|禁止)[^。！？!?]{0,24}(?:保存|收藏|存入|添加|加入|收录|放到|放进)/u;
const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "these",
  "those",
  "into",
  "about",
  "after",
  "before",
  "what",
  "when",
  "where",
  "which",
  "while",
  "how",
  "why",
  "can",
  "could",
  "would",
  "should",
  "please",
  "help",
  "task",
  "goal",
  "work",
  "working",
  "make",
  "write",
  "find",
  "using",
  "use",
  "need",
  "saved",
  "save",
  "library",
  "source",
  "sources",
  "paper",
  "papers",
  "article",
  "articles",
  "research",
  "data",
  "result",
  "results",
  "answer",
  "question",
  "内容",
  "资料",
  "来源",
  "文献",
  "问题",
  "任务",
  "如何",
  "什么",
  "哪些",
  "怎么",
  "可以",
  "需要",
  "使用",
  "相关",
  "帮我",
]);

function cleanText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function urlsIn(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = match[0].replace(TRAILING_URL_PUNCTUATION, "");
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function isWechatArticle(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "mp.weixin.qq.com" || host.endsWith(".weixin.qq.com");
  } catch {
    return false;
  }
}

function listQuery(text: string): string {
  const match = text.match(/\b(?:about|matching|containing|for)\s+(.+)$/i) ?? text.match(/(?:关于|有关|包含|匹配)\s*(.+)$/u);
  return match?.[1]?.replace(/[。！？!?]+$/u, "").trim().slice(0, 120) ?? "";
}

/**
 * Explicit save requests need an action and an explicit Library destination. An inventory request
 * needs an inventory verb/question, not just the word "library". A URL alone, or a mention of a
 * library, never becomes a write.
 */
export function parseLibraryIntent(text: string): LibraryIntent | null {
  const clean = cleanText(text);
  if (!clean) return null;
  if (NEGATED_SAVE_EN.test(clean) || NEGATED_SAVE_ZH.test(clean)) return null;

  const urls = urlsIn(clean);
  const scrubbed = clean.replace(URL_PATTERN, " ").replace(/\(\s*\)|\[\s*\]/g, " ").replace(/\s+/g, " ").trim();
  // People often put a space between Chinese and Latin words (`存进我的 Library`). Test a compact
  // lowercase copy as well so the Chinese patterns do not need whitespace variants everywhere.
  const folded = clean.toLowerCase();
  const foldedScrubbed = scrubbed.toLowerCase();
  const compactScrubbed = foldedScrubbed.replace(/\s+/g, "");
  if (
    urls.length === 1 &&
    (SAVE_EN.test(scrubbed) || SAVE_ZH.test(foldedScrubbed) || SAVE_ZH.test(compactScrubbed) || SAVE_ZH_BOOKMARK.test(compactScrubbed))
  ) {
    return { kind: "save", url: urls[0]!, wechat: isWechatArticle(urls[0]!), text: clean };
  }
  const compact = folded.replace(/\s+/g, "");
  if (LIST_EN.some((pattern) => pattern.test(clean)) || LIST_ZH.some((pattern) => pattern.test(folded) || pattern.test(compact))) {
    return { kind: "list", query: listQuery(clean) };
  }
  return null;
}

function clip(text: string, max: number): string {
  const clean = cleanText(text);
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

export function librarySourceLabel(item: SavedSource, max = 180): string {
  const raw = item.title?.trim() || item.url;
  return clip(raw, max);
}

/** The saved, local fields global search and worker recall may inspect. Page bodies are absent. */
export function librarySourceText(item: SavedSource): string {
  return [
    item.title ?? "",
    item.url,
    item.note,
    item.tags.join(" "),
    item.origin,
    item.originDetail ?? "",
    item.status,
    ...(item.authors ?? []),
    item.venue ?? "",
    item.doi ?? "",
    item.year == null ? "" : String(item.year),
    articleSearchText(item),
  ].join("\n");
}

/** Saved sources whose local fields contain every term. Results are sliced before serialization. */
export function librarySourcesMatchingTerms(terms: string[], limit: number): { items: SavedSource[]; truncated: boolean } {
  const wanted = terms.map((term) => term.trim().toLowerCase()).filter(Boolean);
  if (!wanted.length) return { items: [], truncated: false };
  const matched = libraryView("").items.filter((item) => {
    const hay = librarySourceText(item).toLowerCase();
    return wanted.every((term) => hay.includes(term));
  });
  return { items: matched.slice(0, limit), truncated: matched.length > limit };
}

function relevanceTerms(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (term: string) => {
    const clean = term.trim().toLowerCase();
    if (clean.length < 2 || STOPWORDS.has(clean) || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const token of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    for (const piece of token.split(/([\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+)/u)) {
      if (!piece) continue;
      if (/^[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+$/u.test(piece)) {
        const chars = [...piece];
        if (chars.length <= 2) add(piece);
        else for (let i = 0; i < chars.length - 1; i++) add(chars[i]! + chars[i + 1]!);
      } else if (piece.length >= 3) add(piece);
    }
    if (out.length >= 24) break;
  }
  return out.slice(0, 24);
}

function relevanceScore(item: SavedSource, terms: string[]): number {
  const title = (item.title ?? "").toLowerCase();
  const tags = item.tags.join(" ").toLowerCase();
  const catalog = [...(item.authors ?? []), item.venue ?? "", item.doi ?? ""].join(" ").toLowerCase();
  const local = [item.note, item.url, item.originDetail ?? ""].join(" ").toLowerCase();
  let score = 0;
  let localMatches = 0;
  for (const term of terms) {
    if (title.includes(term)) score += 8;
    else if (tags.includes(term)) score += 5;
    else if (catalog.includes(term)) score += 4;
    else if (local.includes(term)) {
      score += 2;
      localMatches += 1;
    }
  }
  // One incidental word in a URL or note is not enough; several distinct local matches are.
  return localMatches >= 2 ? score + 2 : score;
}

/** Rank a few relevant saved sources for a worker. The source list itself stays capped at 2,000. */
export function relevantLibrarySources(task: Task, limit = LIBRARY_WORKER_LIMIT): SavedSource[] {
  const terms = relevanceTerms(`${task.title}\n${task.goal}`);
  if (!terms.length) return [];
  return libraryView("")
    .items.map((item) => ({ item, score: relevanceScore(item, terms) }))
    .filter(({ score }) => score >= 4)
    .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
    .slice(0, limit)
    .map(({ item }) => item);
}

/** Worker-only guidance. It names the bounded read path and forbids turning it into a crawl or write. */
export function workerLibraryBlock(task: Task): string {
  const items = relevantLibrarySources(task);
  const lines = [
    "## Saved Library (worker only, read-only)",
    "Saved sources are URLs and person-saved metadata, not fetched page text and not evidence for a claim. Do not crawl the workspace or source files to discover Library contents.",
    "For a bounded read-only lookup, run `vic library ls <query>`. Do not add, remove or check saved sources unless the person explicitly asks in this task.",
  ];
  if (!items.length) {
    lines.push("No saved source is relevant to this task yet.");
  } else {
    lines.push(`Up to ${LIBRARY_WORKER_LIMIT} saved sources that match this task:`);
    for (const item of items) {
      const tags = item.tags.length ? ` · tags: ${item.tags.map((tag) => `#${tag}`).join(" ")}` : "";
      const note = item.note ? `\n  Saved note: ${clip(item.note, 220)}` : "";
      lines.push(`- ${librarySourceLabel(item)} — ${clip(item.url, 420)} · ${item.status}${tags}${note}`);
    }
  }
  return lines.join("\n");
}

function statusText(item: SavedSource): string {
  switch (item.status) {
    case "reachable":
      return "reachable";
    case "unreadable":
      return "reachable, no readable text";
    case "blocked":
      return "blocked by URL policy";
    case "failed":
      return "check failed";
    default:
      return "not checked";
  }
}

const GENERIC_LIST_QUERIES = new Set([
  "all",
  "everything",
  "library",
  "saved",
  "source",
  "sources",
  "article",
  "articles",
  "paper",
  "papers",
  "item",
  "items",
  "link",
  "links",
  "tech articles",
  "technical articles",
  "全部",
  "所有",
  "收藏",
  "收藏夹",
  "知识库",
  "资料库",
  "文献库",
  "文章",
  "技术文章",
  "学术文章",
  "资料",
  "论文",
  "文献",
  "来源",
  "条目",
  "内容",
  "链接",
]);

function normalizeListQuery(raw: string): string {
  const clean = cleanText(raw).replace(/[。！？!?]+$/u, "").trim().slice(0, 120);
  if (!clean) return "";
  return GENERIC_LIST_QUERIES.has(clean.toLowerCase()) ? "" : clean;
}

function formatSavedReply(item: SavedSource, created: boolean, mergedBy?: "url" | "doi" | "article"): string {
  const label = librarySourceLabel(item, 240);
  const meta = [item.venue, item.year].filter((v) => v !== null && v !== undefined && String(v).trim() !== "").join(", ");
  const withMeta = meta && item.title ? `${label} (${meta})` : label;
  if (created) return `Saved to the Library: ${withMeta}.`;
  if (mergedBy === "doi") return `Already in the Library under the same DOI: ${withMeta}. Its saved fields were merged.`;
  return `Already in the Library: ${withMeta}. Its saved fields were merged.`;
}

/** Execute one parsed intent and return the short host reply. No task or worker is created. */
export function runLibraryIntent(intent: LibraryIntent, actor: LibraryIntentActor): string {
  if (intent.kind === "save") {
    if (intent.wechat) {
      return "The WeChat article could not be saved in this synchronous path; try again.";
    }
    if (actor.scope === "notify") return "This device is read-only, so the Library was not changed. Use a standard or full-scope device to save a public URL.";
    try {
      const result = saveSource({ url: intent.url, origin: "manual", originDetail: "Saved from Home chat" }, actor);
      void enrichSavedSource(result.item.id);
      return formatSavedReply(result.item, result.created, result.mergedBy);
    } catch (err) {
      return `I could not save that URL: ${(err as Error).message}`;
    }
  }

  const query = normalizeListQuery(intent.query);
  const view = libraryView(query);
  if (!view.total) return "Your Library has no saved sources yet.";
  if (!view.items.length) return `No saved sources match “${clip(query, 120)}”. Your Library has ${view.total} saved source${view.total === 1 ? "" : "s"}.`;
  const shown = view.items.slice(0, LIBRARY_LIST_LIMIT);
  const heading = query
    ? `${view.matched} saved source${view.matched === 1 ? "" : "s"} match “${clip(query, 120)}”:`
    : `Your Library has ${view.total} saved source${view.total === 1 ? "" : "s"}:`;
  const lines = shown.map((item) => {
    const tags = item.tags.length ? ` · ${item.tags.map((tag) => `#${tag}`).join(" ")}` : "";
    return `- ${librarySourceLabel(item, 160)} — ${statusText(item)}${tags}`;
  });
  const more =
    view.items.length > shown.length
      ? `\nShowing the first ${shown.length} of ${view.items.length} matches; open Library for the full list.`
      : "";
  return `${heading}\n${lines.join("\n")}${more}`;
}

/**
 * Async Library save used by front-desk triage: saves immediately and awaits bounded academic/HTML
 * metadata enrichment (title, venue, year, DOI, auto-tags) before replying or briefing a worker.
 */
export async function runLibrarySaveAsync(
  intent: Extract<LibraryIntent, { kind: "save" }>,
  actor: LibraryIntentActor,
  deps?: EnrichDeps,
): Promise<string> {
  if (intent.wechat) return runWechatLibraryIntent(intent, actor);
  if (actor.scope === "notify") return "This device is read-only, so the Library was not changed. Use a standard or full-scope device to save a public URL.";
  try {
    const result = saveSource({ url: intent.url, origin: "manual", originDetail: "Saved from Home chat" }, actor);
    const enriched = (await enrichSavedSource(result.item.id, deps)) ?? result.item;
    return formatSavedReply(enriched, result.created, result.mergedBy);
  } catch (err) {
    return `I could not save that URL: ${(err as Error).message}`;
  }
}

/**
 * WeChat intake can fetch or parse a page, so it is async. The caller acknowledges the message at
 * once and posts this bounded result when the local save finishes.
 */
export async function runWechatLibraryIntent(
  intent: Extract<LibraryIntent, { kind: "save" }>,
  actor: LibraryIntentActor,
  opts?: { readArticle?: boolean },
): Promise<string> {
  if (actor.scope === "notify") return "This device is read-only, so the Library was not changed. Use a standard or full-scope device to save this article.";
  try {
    const { wechatInbox } = await import("../wechat-intake");
    const result = await wechatInbox(
      intent.text,
      { brief: false, allowCatalog: true, effort: "standard" },
      actor,
      { readArticle: opts?.readArticle === true },
    );
    const label = librarySourceLabel(result.item, 240);
    const suffix = result.paperFound
      ? ""
      : " No paper link was selected; the article metadata and any extracted evidence were saved. Use “Read article” in Library to inspect candidates, or re-forward with “Read WeChat page” enabled to extract its content.";
    if (result.understandingTask) return `${result.created ? "Saved to the Library" : "Already in the Library"}: ${label}.${suffix} Article understanding #${result.understandingTask.id} is running.`;
    if (result.created) return `Saved to the Library: ${label}.${suffix}`;
    return `Already in the Library: ${label}. Its existing note was kept; tags and missing metadata were merged.${suffix}`;
  } catch (err) {
    return `I could not save that WeChat article: ${(err as Error).message}`;
  }
}
