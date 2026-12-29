import {
  cosine,
  embedBatch,
  embeddingSpace,
  localEmbedding,
  type EmbeddingProvider,
  type EmbeddingSpace,
} from "../../src/semantic";

/**
 * A small retrieval benchmark for an `EmbeddingProvider`.
 *
 * The corpus is synthetic and fixed: twelve queries over eighteen short records, grouped into
 * cross-language, paraphrase, version and hard-negative cases. Retrieval is scored twice against
 * the same fixed corpus: once with the built-in `localEmbedding` lexical encoder and once with the
 * supplied provider. This shows whether a model earns its cost on the cases that matter, instead
 * of only comparing aggregate recall.
 *
 * The supplied provider is called exactly twice: all queries in one batch, then all documents in
 * one batch. It must not be a network provider in a test; no provider in this module opens a
 * connection, and the caller owns the supplied provider's network policy.
 */

export const BENCHMARK_CATEGORIES = ["cross-language", "paraphrase", "version", "hard-negative"] as const;

export type BenchmarkCategory = (typeof BENCHMARK_CATEGORIES)[number];

export interface BenchmarkCase {
  id: string;
  category: BenchmarkCategory;
  query: string;
  /** Document id that answers the query. */
  expected: string;
}

export interface BenchmarkDocument {
  id: string;
  text: string;
}

/** Query sets are deliberately small so a reviewer can check every expected answer by hand. */
export const BENCHMARK_CASES: readonly BenchmarkCase[] = [
  { id: "xl-memory", category: "cross-language", query: "神经元如何存储长期记忆", expected: "doc-neuron-en" },
  { id: "xl-astrocyte", category: "cross-language", query: "how do astrocytes support synapses", expected: "doc-astrocyte-cn" },
  { id: "xl-latency", category: "cross-language", query: "脑机接口的延迟", expected: "doc-bci-en" },
  { id: "pp-phones", category: "paraphrase", query: "run models efficiently on phones", expected: "doc-devices" },
  { id: "pp-sleep", category: "paraphrase", query: "cut false alarms during sleep tracking", expected: "doc-sleep" },
  { id: "pp-rollback", category: "paraphrase", query: "how to undo a failed schema change", expected: "doc-migration" },
  { id: "ver-pipeline", category: "version", query: "What changed in pipeline v2.4?", expected: "doc-pipeline-24" },
  { id: "ver-cache", category: "version", query: "release 2024.10 cache bug fixes", expected: "doc-cache-2024" },
  { id: "ver-alpha", category: "version", query: "alpha 0.7 migration notes", expected: "doc-alpha-07" },
  { id: "hn-cafe", category: "hard-negative", query: "Does the corner cafe open on Sundays?", expected: "doc-cafe-open" },
  { id: "hn-grant", category: "hard-negative", query: "When do marine biology grant applications close?", expected: "doc-grant-close" },
  { id: "hn-glacier", category: "hard-negative", query: "Who leads the glacier project?", expected: "doc-glacier-lead" },
];

/**
 * Gold records and near-miss distractors. Wrong-version and wrong-polarity records come first so a
 * tie is resolved in favour of the distractor, which exposes a lexical encoder that cannot tell
 * "v2.4" from "v2.3" or "open" from "closed".
 */
export const BENCHMARK_DOCUMENTS: readonly BenchmarkDocument[] = [
  { id: "doc-neuron-en", text: "How neurons store long-term memory" },
  { id: "doc-astrocyte-cn", text: "星形胶质细胞支持突触的机制" },
  { id: "doc-bci-en", text: "Measuring latency in brain-computer interfaces" },
  { id: "doc-devices", text: "Running models efficiently on small devices" },
  { id: "doc-sleep", text: "Reducing spurious wake-ups in overnight sleep monitoring" },
  { id: "doc-migration", text: "Rolling back a broken database migration" },
  { id: "doc-pipeline-23", text: "Pipeline v2.3 rewrote the streaming decoder" },
  { id: "doc-pipeline-24", text: "Pipeline v2.4 rewrote the streaming decoder" },
  { id: "doc-cache-2023", text: "Release 2024.09 fixed the cache eviction bug" },
  { id: "doc-cache-2024", text: "Release 2024.10 fixed the cache eviction bug" },
  { id: "doc-alpha-06", text: "Alpha 0.6 migration notes" },
  { id: "doc-alpha-07", text: "Alpha 0.7 migration notes" },
  { id: "doc-cafe-closed", text: "The corner cafe is closed on Sundays" },
  { id: "doc-cafe-open", text: "The corner cafe is open every Sunday" },
  { id: "doc-grant-reopen", text: "Marine biology grant applications re-open on March 14" },
  { id: "doc-grant-close", text: "Marine biology grant applications close on March 14" },
  { id: "doc-glacier-left", text: "Dr. Lin left the glacier project" },
  { id: "doc-glacier-lead", text: "Dr. Lin leads the glacier project" },
];

export interface RankedDocument {
  id: string;
  score: number;
}

/** One query's outcome: its expected document's rank and the top three documents. */
export interface CaseOutcome {
  id: string;
  category: BenchmarkCategory;
  query: string;
  expected: string;
  /** 1-based rank of the expected document among all documents. */
  rank: number;
  recallAt1: boolean;
  recallAt3: boolean;
  top: RankedDocument[];
  /** Time spent ranking this query, in milliseconds. */
  ms: number;
}

export interface CategoryScore {
  category: BenchmarkCategory;
  queries: number;
  recallAt1: number;
  recallAt3: number;
}

/** One encoder's score on the fixed corpus. */
export interface EncoderReport {
  space: EmbeddingSpace;
  recallAt1: number;
  recallAt3: number;
  cases: CaseOutcome[];
  byCategory: CategoryScore[];
  timings: {
    /** Encoding all queries and documents with this encoder. */
    embedMs: number;
    /** Cosine ranking for every query. */
    rankMs: number;
  };
}

export interface CategoryComparison {
  category: BenchmarkCategory;
  queries: number;
  local: { recallAt1: number; recallAt3: number };
  model: { recallAt1: number; recallAt3: number };
}

export interface BenchmarkResult {
  queries: number;
  documents: number;
  /** Provider embed invocations. The contract is one query batch and one document batch. */
  calls: { queries: number; documents: number };
  local: EncoderReport;
  model: EncoderReport;
  comparison: CategoryComparison[];
  totalMs: number;
}

function rate(hits: number, total: number): number {
  return total ? Math.round((hits / total) * 10000) / 10000 : 0;
}

function millis(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function score(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function rankCases(
  cases: readonly BenchmarkCase[],
  queries: readonly Float32Array[],
  documents: readonly Float32Array[],
  documentIds: readonly string[],
): { outcomes: CaseOutcome[]; rankMs: number } {
  if (queries.length !== cases.length || documents.length !== documentIds.length) {
    throw new Error("the benchmark vectors do not match the fixed corpus");
  }
  const started = performance.now();
  const outcomes = cases.map((testCase, queryIndex) => {
    const query = queries[queryIndex];
    if (!query) throw new Error(`the query vector ${queryIndex + 1} is missing`);
    const caseStarted = performance.now();
    const ranked = documentIds
      .map((id, documentIndex) => {
        const document = documents[documentIndex];
        if (!document) throw new Error(`the document vector ${documentIndex + 1} is missing`);
        return { id, index: documentIndex, score: cosine(query, document) };
      })
      .sort((left, right) => right.score - left.score || left.index - right.index);
    const at = ranked.findIndex(row => row.id === testCase.expected);
    if (at < 0) throw new Error(`the expected document ${testCase.expected} is not in the corpus`);
    const rank = at + 1;
    return {
      id: testCase.id,
      category: testCase.category,
      query: testCase.query,
      expected: testCase.expected,
      rank,
      recallAt1: rank === 1,
      recallAt3: rank <= 3,
      top: ranked.slice(0, 3).map(row => ({ id: row.id, score: score(row.score) })),
      ms: millis(performance.now() - caseStarted),
    };
  });
  return { outcomes, rankMs: millis(performance.now() - started) };
}

function summarize(
  space: EmbeddingSpace,
  outcomes: readonly CaseOutcome[],
  embedMs: number,
  rankMs: number,
): EncoderReport {
  const byCategory = BENCHMARK_CATEGORIES.map((category): CategoryScore => {
    const rows = outcomes.filter(outcome => outcome.category === category);
    return {
      category,
      queries: rows.length,
      recallAt1: rate(rows.filter(outcome => outcome.recallAt1).length, rows.length),
      recallAt3: rate(rows.filter(outcome => outcome.recallAt3).length, rows.length),
    };
  });
  return {
    space,
    recallAt1: rate(outcomes.filter(outcome => outcome.recallAt1).length, outcomes.length),
    recallAt3: rate(outcomes.filter(outcome => outcome.recallAt3).length, outcomes.length),
    cases: [...outcomes],
    byCategory,
    timings: { embedMs, rankMs },
  };
}

/**
 * Score `provider` and `localEmbedding` on the same fixed queries and documents.
 *
 * The result is deterministic apart from timings. Provider errors, wrong vector counts, wrong
 * dimensions and non-finite values reject the whole benchmark; the caller decides whether to
 * report that as a failed live-model run rather than silently substituting the local encoder.
 */
export async function benchmark(provider: EmbeddingProvider): Promise<BenchmarkResult> {
  const started = performance.now();
  const queries = BENCHMARK_CASES.map(testCase => testCase.query);
  const documents = BENCHMARK_DOCUMENTS.map(document => document.text);
  const documentIds = BENCHMARK_DOCUMENTS.map(document => document.id);

  const modelStarted = performance.now();
  const modelBatch = await embedBatch(provider, { queries, documents });
  const modelEmbedMs = millis(performance.now() - modelStarted);

  const localStarted = performance.now();
  const localQueries = queries.map(text => localEmbedding.embedSync(text, "query"));
  const localDocuments = documents.map(text => localEmbedding.embedSync(text, "document"));
  const localEmbedMs = millis(performance.now() - localStarted);

  const localRanked = rankCases(BENCHMARK_CASES, localQueries, localDocuments, documentIds);
  const modelRanked = rankCases(BENCHMARK_CASES, modelBatch.queries, modelBatch.documents, documentIds);

  const local = summarize(embeddingSpace(localEmbedding), localRanked.outcomes, localEmbedMs, localRanked.rankMs);
  const model = summarize(modelBatch.space, modelRanked.outcomes, modelEmbedMs, modelRanked.rankMs);

  const comparison = BENCHMARK_CATEGORIES.map((category): CategoryComparison => {
    const localScore = local.byCategory.find(row => row.category === category);
    const modelScore = model.byCategory.find(row => row.category === category);
    if (!localScore || !modelScore) throw new Error(`the ${category} category is missing`);
    return {
      category,
      queries: localScore.queries,
      local: { recallAt1: localScore.recallAt1, recallAt3: localScore.recallAt3 },
      model: { recallAt1: modelScore.recallAt1, recallAt3: modelScore.recallAt3 },
    };
  });

  return {
    queries: queries.length,
    documents: documents.length,
    calls: { queries: queries.length ? 1 : 0, documents: documents.length ? 1 : 0 },
    local,
    model,
    comparison,
    totalMs: millis(performance.now() - started),
  };
}
