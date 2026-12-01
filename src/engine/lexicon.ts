/**
 * Domain-neutral topic terms for conversation framing.
 *
 * The lexicon is deliberately small and local: words and CJK character pairs are extracted from
 * text, while accepted workers and chairs may name the alternate wording that matters to one
 * conversation. Nothing here contains a subject-specific vocabulary.
 */

const STOP = new Set(
  "the and for with that this what which when where how who why are was were you your can could would should will about from into have has had not but all any some more most just like also than then them they their there here our out use using get make need want know does did done its it's i'm let tell give show find please help am an as at be by do go he if in is it me my no of on or so to up us we".split(" "),
);
const STOP_CJK = new Set(
  "我们 你们 他们 这个 那个 一下 一些 可以 什么 如何 怎么 需要 现在 还有 看看 帮我 请问 是不 不是 的话 就是 因为 所以 但是 如果 或者 然后 已经 没有 这些 那些 哪些 有些 有哪 我是 我现 在做 研究 进展 最近 目前 当前 方面 问题 影响 作用 关系 关联 关于 进行 通过 由于 因此 以及 并且 而且 一个 一种".split(" "),
);
/** CJK runs create grammatical fragments at phrase boundaries; these edges are not topic words. */
const CJK_EDGE_STOP = new Set("的了着过吗呢吧啊呀么之其这那哪些个种每各该此".split(""));
const CJK_RUN = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g;

/** Stored conversation terms are bounded independently of any one harness or prompt. */
export const KEYWORD_LIMIT = 12;
export const STORED_KEYWORD_LIMIT = 32;
export const KEYWORD_MAX_CHARS = 64;
export const ROUTING_KEYWORDS_META = "routingKeywords";

/**
 * Words for English-like text and character bigrams for CJK runs; a lone CJK character is kept.
 * `short` keeps two-character acronyms and abbreviations for framing, without widening retrieval's
 * ordinary three-character vocabulary.
 */
export function terms(text: string, options: { short?: boolean } = {}): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const word of lower.replace(CJK_RUN, " ").match(/[\p{L}\p{N}][\p{L}\p{N}_-]+/gu) ?? []) {
    if (word.length < (options.short ? 2 : 3)) continue;
    if (!STOP.has(word)) out.add(word.length > 4 ? word.replace(/(?<![su])s$/, "") : word);
  }
  for (const run of lower.match(CJK_RUN) ?? []) {
    if (run.length === 1) {
      out.add(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i++) {
      const bi = run.slice(i, i + 2);
      if (!STOP_CJK.has(bi) && !CJK_EDGE_STOP.has(bi[0]!) && !CJK_EDGE_STOP.has(bi[1]!)) out.add(bi);
    }
  }
  return out;
}
/**
 * A keyword is index data, never an instruction. Strip markup and URLs, remove control characters,
 * lowercase for stable deduplication, and keep only short values with at least one letter or digit.
 */
export function normalizeKeyword(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw
    .normalize("NFC")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!clean || clean.length > KEYWORD_MAX_CHARS || !/[\p{L}\p{N}]/u.test(clean)) return null;
  return clean;
}

export function normalizeKeywords(raw: unknown, limit = KEYWORD_LIMIT): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const keyword = normalizeKeyword(value);
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    out.push(keyword);
    if (out.length >= limit) break;
  }
  return out;
}

/** The newest bounded keyword list stored on a conversation root. */
export function parseRoutingKeywords(meta: Record<string, string> | undefined): string[] {
  const raw = meta?.[ROUTING_KEYWORDS_META];
  if (!raw) return [];
  try {
    return normalizeKeywords(JSON.parse(raw), STORED_KEYWORD_LIMIT);
  } catch {
    return [];
  }
}

/** Merge without duplicating equivalent lowercase keywords; older terms keep their position. */
export function mergeRoutingKeywords(existing: readonly string[], incoming: readonly string[]): string[] {
  return normalizeKeywords([...existing, ...incoming], STORED_KEYWORD_LIMIT);
}

/** The searchable terms carried by a keyword list. A multi-word keyword contributes each part. */
export function keywordTerms(keywords: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const keyword of keywords) {
    const normalized = normalizeKeyword(keyword);
    if (normalized && normalized.length === 1 && /^[\p{L}\p{N}]$/u.test(normalized)) out.add(normalized);
    for (const term of terms(keyword, { short: true })) out.add(term);
  }
  return out;
}
