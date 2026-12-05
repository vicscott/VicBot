/**
 * Small, local vectorizer for turning a person's own words into a stance vector.
 *
 * This is deliberately not a language model. It is a hashing bag-of-words with two details that
 * matter for "same meaning" instead of "same spelling":
 *
 * - Latin words are reduced with a light Porter-style stemmer (implemented in `stem`), so
 *   "normalised", "normalising" and "normalisation" share a dimension.
 * - CJK runs are split into character bigrams, so "单细胞" and "单细胞测序" overlap without a
 *   dictionary or segmentation model.
 *
 * It is deterministic, dependency-free and runs in microseconds, including on every `/v1/events`
 * and `/v1/events/stream` request. Known limitation: synonyms with no shared stem ("glia" and
 * "astrocyte") do not match. A trained embedding model is a future upgrade behind the same
 * `vectorize` boundary.
 */

export const DIMENSIONS = 512;

const STOP = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "than", "that", "this", "these", "those",
  "is", "are", "was", "were", "be", "been", "being", "am", "do", "does", "did", "done", "doing",
  "have", "has", "had", "having", "will", "would", "can", "could", "should", "may", "might", "must",
  "i", "me", "my", "mine", "we", "us", "our", "ours", "you", "your", "yours", "he", "him", "his",
  "she", "her", "hers", "it", "its", "they", "them", "their", "theirs", "who", "whom", "whose",
  "what", "which", "when", "where", "why", "how", "there", "here", "not", "no", "nor", "so", "to",
  "of", "in", "on", "at", "by", "for", "with", "from", "as", "about", "into", "over", "under",
  "between", "through", "during", "before", "after", "above", "below", "up", "down", "out", "off",
  "again", "further", "once", "also", "very", "too", "just", "only", "more", "most", "some", "any",
  "all", "both", "each", "few", "other", "such", "own", "same", "get", "got", "make", "made", "use",
  "used", "using", "via", "per", "etc", "please", "want", "wanted", "need", "needed", "like",
]);

/**
 * A prefix-preserving light stemmer: enough for inflection, not a full Porter implementation.
 * The -ize/-ise family is folded to its base so "normalize", "normalised" and "normalisation"
 * share a dimension instead of splitting at the -tion/-e boundary.
 */
export function stem(word: string): string {
  let w = word;
  if (w.length > 7 && (w.endsWith("ization") || w.endsWith("isation"))) w = w.slice(0, -7);
  else if (w.length > 6 && (w.endsWith("izing") || w.endsWith("ising"))) w = w.slice(0, -5);
  else if (w.length > 6 && (w.endsWith("ized") || w.endsWith("ised"))) w = w.slice(0, -4);
  else if (w.length > 6 && (w.endsWith("izes") || w.endsWith("ises"))) w = w.slice(0, -4);
  else if (w.length > 7 && (w.endsWith("ize") || w.endsWith("ise"))) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 3 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith("ly")) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith("ment")) w = w.slice(0, -4);
  else if (w.length > 4 && w.endsWith("ness")) w = w.slice(0, -4);
  else if (w.length > 6 && w.endsWith("ation")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("tion")) w = w.slice(0, -4);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w.length > 1 ? w : word;
}

const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u;

/**
 * Mixed-script runs are expected in research notes ("scRNA测序", "ATAC-seq 批次").
 * A plain `\p{L}+` match would swallow the trailing Han characters into one Latin term
 * and the note would be invisible to a Chinese query, so split at every script boundary first.
 */
export function terms(text: string): string[] {
  const out: string[] = [];
  const parts = text.toLowerCase().split(new RegExp(`(${CJK_RUN.source})`, "u"));
  for (const part of parts) {
    if (!part) continue;
    if (CJK_RUN.test(part)) {
      const chars = [...part];
      if (chars.length > 1) {
        for (let i = 0; i + 1 < chars.length; i++) out.push(`${chars[i]}${chars[i + 1]}`);
      } else out.push(part);
      continue;
    }
    for (const run of part.match(/[\p{L}\p{N}]+/gu) ?? []) {
      if (run.length < 2) continue;
      if (/^\d+$/.test(run) && run.length > 4) continue;
      if (STOP.has(run)) continue;
      out.push(stem(run));
    }
  }
  return out;
}

function hash(term: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < term.length; i++) {
    h ^= term.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return Math.abs(h) % DIMENSIONS;
}

/** L2-normalized hashed vector from terms a caller has already tokenized or filtered. */
export function vectorizeTerms(tokens: Iterable<string>): Float32Array {
  const vec = new Float32Array(DIMENSIONS);
  for (const term of tokens) {
    const at = hash(term);
    vec[at] = (vec[at] ?? 0) + 1;
  }
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += (vec[i] ?? 0) * (vec[i] ?? 0);
  norm = Math.sqrt(norm);
  if (!norm) return vec;
  for (let i = 0; i < vec.length; i++) vec[i] = (vec[i] ?? 0) / norm;
  return vec;
}

/** L2-normalized hashed term vector. The empty text yields all zeros. */
export function vectorize(text: string): Float32Array {
  return vectorizeTerms(terms(text));
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}
