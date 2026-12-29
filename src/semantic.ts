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
 * `vectorize` boundary. No provider in this module opens a network connection; the local encoder
 * is the default, and a replacement is supplied explicitly by its caller.
 */

export const DIMENSIONS = 512;

/** A provider owns one vector space. Change id when the model or preprocessing changes.
 * Return one L2-normalized vector per input, in order. Empty inputs may yield a zero vector.
 * Query and document encoders must use the same dimensions and coordinate system.
 *
 * `version` is optional metadata for a cache or index that stores vectors. A vector is reusable
 * only while the provider id, version and dimensions all still match; callers that do not persist
 * vectors can ignore it.
 */
export interface EmbeddingProvider {
  readonly id: string;
  readonly version?: string;
  readonly dimensions: number;
  embed(texts: readonly string[], purpose: "query" | "document", signal?: AbortSignal): Promise<readonly Float32Array[]>;
}

/** The identity of one encoder space, suitable for tagging cached or persisted vectors. */
export interface EmbeddingSpace {
  id: string;
  version: string | null;
  dimensions: number;
}

/** Synchronous recall uses only a local encoder. Network adapters belong on async paths. */
export interface LocalEmbeddingProvider extends EmbeddingProvider {
  embedSync(text: string, purpose: "query" | "document"): Float32Array;
}

/** Read the space a provider promises to encode in, without calling it. */
export function embeddingSpace(provider: EmbeddingProvider): EmbeddingSpace {
  const id = typeof provider.id === "string" ? provider.id.trim() : "";
  if (!id) throw new Error("the vector provider has no id");
  if (!Number.isInteger(provider.dimensions) || provider.dimensions <= 0) {
    throw new Error("the vector provider has no valid dimensions");
  }
  const version = typeof provider.version === "string" && provider.version.trim()
    ? provider.version.trim()
    : null;
  return { id, version, dimensions: provider.dimensions };
}

/** True only when both providers describe the same reusable coordinate system. */
export function sameEmbeddingSpace(left: EmbeddingSpace, right: EmbeddingSpace): boolean {
  return left.id === right.id && left.version === right.version && left.dimensions === right.dimensions;
}

export interface EmbeddingBatchInput {
  /** Every query text for this call, encoded together in one provider batch. */
  queries: readonly string[];
  /** Every document text for this call, encoded together in one provider batch. */
  documents: readonly string[];
  /** Transport or message cancellation, forwarded to both provider batches. */
  signal?: AbortSignal;
}

/** Validated output of one query batch and one document batch in the same encoder space. */
export interface EmbeddingBatch {
  space: EmbeddingSpace;
  queries: readonly Float32Array[];
  documents: readonly Float32Array[];
}

function checkedVectors(
  raw: readonly Float32Array[] | unknown,
  expected: number,
  dimensions: number,
  purpose: "query" | "document",
): readonly Float32Array[] {
  if (!Array.isArray(raw) || raw.length !== expected) {
    throw new Error(`the ${purpose} encoder returned the wrong number of vectors`);
  }
  const vectors: Float32Array[] = [];
  for (const [index, vector] of raw.entries()) {
    if (!vector || typeof vector.length !== "number" || vector.length !== dimensions) {
      throw new Error(`the ${purpose} vector ${index + 1} has the wrong dimensions`);
    }
    for (let at = 0; at < vector.length; at++) {
      if (!Number.isFinite(vector[at])) {
        throw new Error(`the ${purpose} vector ${index + 1} has a non-finite value`);
      }
    }
    vectors.push(vector);
  }
  return vectors;
}

/**
 * Encode a batch of queries and a batch of documents through one replaceable provider.
 *
 * The two purposes are separate provider calls because a provider may map them differently, but
 * every query is sent once and every document is sent once. The result carries the encoder space
 * so a caller can reject vectors tagged with a different provider id, version or dimension before
 * merging them into an index. A provider that throws, returns the wrong count, returns a vector of
 * the wrong size or returns a non-finite value rejects the whole batch; the caller decides whether
 * to degrade to `localEmbedding`. Cancellation is forwarded and rethrown, never converted into a
 * degraded result.
 */
export async function embedBatch(provider: EmbeddingProvider, input: EmbeddingBatchInput): Promise<EmbeddingBatch> {
  const space = embeddingSpace(provider);
  if (input.signal?.aborted) input.signal.throwIfAborted();

  const queries = input.queries.length
    ? checkedVectors(await provider.embed(input.queries, "query", input.signal), input.queries.length, space.dimensions, "query")
    : [];
  input.signal?.throwIfAborted();
  const documents = input.documents.length
    ? checkedVectors(await provider.embed(input.documents, "document", input.signal), input.documents.length, space.dimensions, "document")
    : [];
  input.signal?.throwIfAborted();
  return { space, queries, documents };
}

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

export const localEmbedding: LocalEmbeddingProvider = {
  id: "hashed-terms-v1",
  version: "1",
  dimensions: DIMENSIONS,
  embedSync: vectorize,
  async embed(texts, purpose, signal) {
    signal?.throwIfAborted();
    return texts.map(text => this.embedSync(text, purpose));
  },
};

export function cosine(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
  return sum;
}
