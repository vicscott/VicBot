import { expect, test } from "bun:test";
import {
  BENCHMARK_CASES,
  BENCHMARK_CATEGORIES,
  BENCHMARK_DOCUMENTS,
  benchmark,
  type EncoderReport,
} from "../evals/embedding/benchmark";
import { localEmbedding, type EmbeddingProvider } from "../src/semantic";

function unit(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function checkReport(report: EncoderReport, documents: number): void {
  expect(report.cases).toHaveLength(BENCHMARK_CASES.length);
  expect(report.recallAt1).toBe(unit(report.cases.filter(row => row.recallAt1).length / report.cases.length));
  expect(report.recallAt3).toBe(unit(report.cases.filter(row => row.recallAt3).length / report.cases.length));
  expect(report.byCategory.map(row => row.category)).toEqual([...BENCHMARK_CATEGORIES]);
  for (const category of report.byCategory) {
    expect(category.queries).toBe(BENCHMARK_CASES.filter(row => row.category === category.category).length);
    expect(category.recallAt1).toBeGreaterThanOrEqual(0);
    expect(category.recallAt3).toBeGreaterThanOrEqual(category.recallAt1);
    expect(category.recallAt3).toBeLessThanOrEqual(1);
  }
  for (const outcome of report.cases) {
    expect(outcome.rank).toBeGreaterThanOrEqual(1);
    expect(outcome.rank).toBeLessThanOrEqual(documents);
    expect(outcome.recallAt1).toBe(outcome.rank === 1);
    expect(outcome.recallAt3).toBe(outcome.rank <= 3);
    expect(outcome.top).toHaveLength(Math.min(3, documents));
    expect(outcome.ms).toBeGreaterThanOrEqual(0);
  }
  expect(report.timings.embedMs).toBeGreaterThanOrEqual(0);
  expect(report.timings.rankMs).toBeGreaterThanOrEqual(0);
}

test("benchmark scores local vectors with one query and one document batch", async () => {
  const batches: { purpose: string; size: number }[] = [];
  const proxy: EmbeddingProvider = {
    id: "local-proxy",
    version: "test",
    dimensions: localEmbedding.dimensions,
    async embed(texts, purpose, signal) {
      batches.push({ purpose, size: texts.length });
      return localEmbedding.embed(texts, purpose, signal);
    },
  };

  const result = await benchmark(proxy);

  expect(batches).toEqual([
    { purpose: "query", size: BENCHMARK_CASES.length },
    { purpose: "document", size: BENCHMARK_DOCUMENTS.length },
  ]);
  expect(result.queries).toBe(BENCHMARK_CASES.length);
  expect(result.queries).toBeGreaterThanOrEqual(8);
  expect(result.documents).toBe(BENCHMARK_DOCUMENTS.length);
  expect(result.calls).toEqual({ queries: 1, documents: 1 });
  checkReport(result.local, result.documents);
  checkReport(result.model, result.documents);

  // The proxy returns exactly the local vectors, so both reports must resolve identical rankings.
  expect(result.model.cases.map(row => row.rank)).toEqual(result.local.cases.map(row => row.rank));
  expect(result.model.recallAt1).toBe(result.local.recallAt1);
  expect(result.model.recallAt3).toBe(result.local.recallAt3);

  expect(result.comparison.map(row => row.category)).toEqual([...BENCHMARK_CATEGORIES]);
  for (const row of result.comparison) {
    const local = result.local.byCategory.find(category => category.category === row.category);
    const model = result.model.byCategory.find(category => category.category === row.category);
    if (!local || !model) throw new Error(`the ${row.category} category is missing from a report`);
    expect(row.queries).toBe(local.queries);
    expect(row.local).toEqual({ recallAt1: local.recallAt1, recallAt3: local.recallAt3 });
    expect(row.model).toEqual({ recallAt1: model.recallAt1, recallAt3: model.recallAt3 });
  }

  const again = await benchmark(proxy);
  expect(again.model.cases.map(row => ({ id: row.id, rank: row.rank, top: row.top.map(doc => doc.id) })))
    .toEqual(result.model.cases.map(row => ({ id: row.id, rank: row.rank, top: row.top.map(doc => doc.id) })));
});

test("boundary: tied model vectors fall back to document order", async () => {
  const constant: EmbeddingProvider = {
    id: "constant-test",
    version: "1",
    dimensions: 4,
    async embed(texts) {
      return texts.map(() => new Float32Array(4));
    },
  };

  const result = await benchmark(constant);

  expect(result.calls).toEqual({ queries: 1, documents: 1 });
  for (const outcome of result.model.cases) {
    const expectedIndex = BENCHMARK_DOCUMENTS.findIndex(document => document.id === outcome.expected);
    expect(outcome.rank).toBe(expectedIndex + 1);
    expect(outcome.recallAt1).toBe(expectedIndex === 0);
    expect(outcome.recallAt3).toBe(expectedIndex < 3);
    expect(outcome.top.every(document => document.score === 0)).toBe(true);
  }
  expect(Number.isFinite(result.model.recallAt1)).toBe(true);
  expect(result.model.recallAt1).toBeGreaterThanOrEqual(0);
  expect(result.model.recallAt3).toBeLessThanOrEqual(1);
  expect(result.model.recallAt3).toBeGreaterThanOrEqual(result.model.recallAt1);
});

test("boundary: a provider that breaks the batch contract fails closed", async () => {
  const wrongDimensions: EmbeddingProvider = {
    id: "wrong-dimensions",
    dimensions: 4,
    async embed(texts) {
      return texts.map(() => new Float32Array(5));
    },
  };
  await expect(benchmark(wrongDimensions)).rejects.toThrow(/wrong dimensions/);

  const wrongCount: EmbeddingProvider = {
    id: "wrong-count",
    dimensions: 4,
    async embed() {
      return [];
    },
  };
  await expect(benchmark(wrongCount)).rejects.toThrow(/wrong number of vectors/);
});
