import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { EmbeddingProvider } from "../src/semantic";
import { clearProjectVectors, rankProjectVectors } from "../src/knowledge/vector-index";

function vectorFor(text: string, dimensions = 2): Float32Array {
  const alpha = text.includes("alpha") ? 1 : 0;
  const beta = text.includes("beta") ? 1 : 0;
  const norm = Math.hypot(alpha, beta) || 1;
  const vector = new Float32Array(dimensions);
  vector[0] = alpha / norm;
  if (dimensions > 1) vector[1] = beta / norm;
  return vector;
}

class RecordingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly version: string;
  readonly dimensions: number;
  calls: { purpose: "query" | "document"; texts: string[] }[] = [];

  constructor(id = "test-space", version = "v1", dimensions = 2) {
    this.id = id;
    this.version = version;
    this.dimensions = dimensions;
  }

  async embed(texts: readonly string[], purpose: "query" | "document", signal?: AbortSignal): Promise<readonly Float32Array[]> {
    signal?.throwIfAborted();
    this.calls.push({ purpose, texts: [...texts] });
    return texts.map((text) => vectorFor(text, this.dimensions));
  }
}

function entryIds(db: Database): string[] {
  return (db.query("SELECT entry_id FROM project_vector ORDER BY entry_id").all() as { entry_id: string }[])
    .map((row) => row.entry_id);
}

function projectRows(db: Database): Record<string, unknown>[] {
  return db.query("SELECT * FROM project_vector").all() as Record<string, unknown>[];
}

function meter(counter: { calls: number }): () => string | null {
  return () => {
    counter.calls += 1;
    return null;
  };
}

test("reuses cached document vectors while re-encoding the query and metering each request", async () => {
  const db = new Database(":memory:");
  const provider = new RecordingProvider();
  const entries = [
    { id: "a", text: "secret alpha decision" },
    { id: "b", text: "secret beta plan" },
  ];
  const counter = { calls: 0 };

  const first = await rankProjectVectors(
    db, provider, "proj:alpha", "secret alpha query", entries, new AbortController().signal, meter(counter),
  );

  expect([...first]).toEqual([["a", 1], ["b", 0]]);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(provider.calls[1]!.texts).toEqual(["secret alpha decision", "secret beta plan"]);
  expect(counter.calls).toBe(2);

  const rows = projectRows(db);
  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows)).not.toContain("secret alpha decision");
  expect(JSON.stringify(rows)).not.toContain("secret alpha query");
  expect(rows.some((row) => "text" in row)).toBe(false);

  provider.calls = [];
  counter.calls = 0;
  const second = await rankProjectVectors(
    db, provider, "proj:alpha", "secret alpha query", entries, new AbortController().signal, meter(counter),
  );

  expect([...second]).toEqual([...first]);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query"]);
  expect(counter.calls).toBe(1);
  db.close();
});

test("purges revoked entries and re-encodes changed text in the same slot", async () => {
  const db = new Database(":memory:");
  const provider = new RecordingProvider();
  const firstEntries = [
    { id: "a", text: "alpha decision" },
    { id: "b", text: "beta plan" },
  ];
  await rankProjectVectors(db, provider, "proj:alpha", "alpha", firstEntries, new AbortController().signal, () => null);
  expect(entryIds(db)).toEqual(["a", "b"]);

  const before = db.query("SELECT content_hash FROM project_vector WHERE entry_id = ?").get("a") as { content_hash: string };

  provider.calls = [];
  const kept = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", [firstEntries[0]!], new AbortController().signal, () => null,
  );

  expect([...kept.keys()]).toEqual(["a"]);
  expect(entryIds(db)).toEqual(["a"]);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query"]);

  provider.calls = [];
  const changed = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", [{ id: "a", text: "gamma decision" }], new AbortController().signal, () => null,
  );

  expect([...changed.keys()]).toEqual(["a"]);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(provider.calls[1]!.texts).toEqual(["gamma decision"]);
  const after = db.query("SELECT content_hash FROM project_vector WHERE entry_id = ?").get("a") as { content_hash: string };
  expect(after.content_hash).not.toBe(before.content_hash);

  const empty = await rankProjectVectors(db, provider, "proj:alpha", "alpha", [], new AbortController().signal, () => null);
  expect(empty.size).toBe(0);
  expect(entryIds(db)).toEqual([]);
  db.close();
});

test("a provider version or dimension change starts a new cache namespace", async () => {
  const db = new Database(":memory:");
  const entries = [{ id: "a", text: "alpha decision" }];
  await rankProjectVectors(db, new RecordingProvider("space", "v1", 2), "proj:alpha", "alpha", entries, new AbortController().signal, () => null);

  const changed = new RecordingProvider("space", "v2", 3);
  const result = await rankProjectVectors(
    db, changed, "proj:alpha", "alpha", entries, new AbortController().signal, () => null,
  );

  expect([...result.keys()]).toEqual(["a"]);
  expect(changed.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(db.query("SELECT provider_version, dimensions FROM project_vector").all()).toEqual([
    { provider_version: "v2", dimensions: 3 },
  ]);
  db.close();
});

test("cancellation rejects before a request or before a cache write", async () => {
  const db = new Database(":memory:");
  const provider = new RecordingProvider();
  const aborted = new AbortController();
  aborted.abort();

  let reserved = 0;
  await expect(rankProjectVectors(
    db, provider, "proj:alpha", "alpha", [{ id: "a", text: "alpha decision" }], aborted.signal,
    () => {
      reserved += 1;
      return null;
    },
  )).rejects.toThrow();
  expect(provider.calls).toHaveLength(0);
  expect(reserved).toBe(0);

  const controller = new AbortController();
  class AbortDuringDocuments extends RecordingProvider {
    override async embed(texts: readonly string[], purpose: "query" | "document", signal?: AbortSignal): Promise<readonly Float32Array[]> {
      const vectors = await super.embed(texts, purpose, signal);
      if (purpose === "document") controller.abort();
      return vectors;
    }
  }
  const interrupted = new AbortDuringDocuments();
  await expect(rankProjectVectors(
    db, interrupted, "proj:alpha", "alpha", [{ id: "a", text: "alpha decision" }], controller.signal, () => null,
  )).rejects.toThrow();
  expect(interrupted.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(entryIds(db)).toEqual([]);
  db.close();
});

test("a document vector with the wrong dimensions rejects without writing the index", async () => {
  const db = new Database(":memory:");
  class WrongDocumentDimensions extends RecordingProvider {
    override async embed(texts: readonly string[], purpose: "query" | "document", signal?: AbortSignal): Promise<readonly Float32Array[]> {
      if (purpose === "document") {
        signal?.throwIfAborted();
        this.calls.push({ purpose, texts: [...texts] });
        return texts.map(() => Float32Array.from([1, 0, 0]));
      }
      return super.embed(texts, purpose, signal);
    }
  }
  const provider = new WrongDocumentDimensions();

  await expect(rankProjectVectors(
    db, provider, "proj:alpha", "alpha", [{ id: "a", text: "alpha decision" }], new AbortController().signal, () => null,
  )).rejects.toThrow(/dimensions/);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(entryIds(db)).toEqual([]);
  db.close();
});

test("the thirty-entry boundary makes at most two requests and a thirty-first is rejected", async () => {
  const db = new Database(":memory:");
  const entries = Array.from({ length: 30 }, (_, index) => ({ id: `e${index}`, text: `alpha entry ${index}` }));
  const provider = new RecordingProvider();
  const counter = { calls: 0 };

  const result = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", entries, new AbortController().signal, meter(counter),
  );

  expect(result.size).toBe(30);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(provider.calls[1]!.texts).toHaveLength(30);
  expect(counter.calls).toBe(2);
  expect(entryIds(db)).toHaveLength(30);

  provider.calls = [];
  await expect(rankProjectVectors(
    db, provider, "proj:alpha", "alpha", [...entries, { id: "extra", text: "alpha extra" }],
    new AbortController().signal, () => null,
  )).rejects.toThrow(/30/);
  expect(provider.calls).toHaveLength(0);
  expect(entryIds(db)).toHaveLength(30);
  db.close();
});

test("only an exact project scope is indexed, and clearProjectVectors drops every row", async () => {
  const db = new Database(":memory:");
  const provider = new RecordingProvider();

  await expect(rankProjectVectors(
    db, provider, "personal:owner", "alpha", [{ id: "a", text: "alpha decision" }],
    new AbortController().signal, () => null,
  )).rejects.toThrow(/proj:/);
  expect(provider.calls).toHaveLength(0);

  await rankProjectVectors(
    db, provider, "proj:alpha", "alpha",
    [{ id: "a", text: "alpha decision" }, { id: "b", text: "beta plan" }],
    new AbortController().signal, () => null,
  );

  provider.calls = [];
  const other = await rankProjectVectors(
    db, provider, "proj:beta", "alpha", [{ id: "a", text: "alpha decision" }],
    new AbortController().signal, () => null,
  );
  expect([...other.keys()]).toEqual(["a"]);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document"]);

  expect(clearProjectVectors(db)).toBe(3);
  expect(entryIds(db)).toEqual([]);
  db.close();
});

test("expanded ranking indexes sixty-five entries in two bounded rounds and then serves query-only warm", async () => {
  const db = new Database(":memory:");
  const provider = new RecordingProvider();
  const entries = Array.from({ length: 65 }, (_, index) => ({
    id: `e${String(index).padStart(2, "0")}`,
    text: `alpha entry ${index}`,
  }));
  const counter = { calls: 0 };
  const options = { maxDocumentBatches: 2, maxBatchChars: 500 };

  const first = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", entries, new AbortController().signal, meter(counter), () => true, options,
  );
  expect(first.size).toBe(60);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document", "document"]);
  const firstBatches = provider.calls.filter((call) => call.purpose === "document").map((call) => call.texts);
  expect(firstBatches.map((texts) => texts.length)).toEqual([30, 30]);
  for (const texts of firstBatches) {
    expect(texts.reduce((total, text) => total + text.length, 0)).toBeLessThanOrEqual(500);
  }
  expect(counter.calls).toBe(3);
  expect(entryIds(db)).toHaveLength(60);

  provider.calls = [];
  counter.calls = 0;
  const second = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", entries, new AbortController().signal, meter(counter), () => true, options,
  );
  expect(second.size).toBe(65);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(provider.calls[1]!.texts).toEqual(entries.slice(60).map((entry) => entry.text));
  expect(counter.calls).toBe(2);
  expect([...second.keys()]).toEqual(entries.map((entry) => entry.id));
  expect([...second.values()].every((score) => score === 1)).toBe(true);
  expect(entryIds(db)).toHaveLength(65);

  provider.calls = [];
  counter.calls = 0;
  const warm = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", entries, new AbortController().signal, meter(counter), () => true, options,
  );
  expect([...warm]).toEqual([...second]);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query"]);
  expect(counter.calls).toBe(1);
  expect(entryIds(db)).toHaveLength(65);
  db.close();
});

test("expanded document batches stay within thirty texts and maxBatchChars", async () => {
  const db = new Database(":memory:");
  const provider = new RecordingProvider();
  const entries = Array.from({ length: 65 }, (_, index) => ({
    id: `c${index}`,
    text: `alpha ${"x".repeat(index % 9)} ${index}`,
  }));
  const counter = { calls: 0 };

  const result = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", entries, new AbortController().signal, meter(counter), () => true,
    { maxBatchChars: 40 },
  );

  expect(result.size).toBe(65);
  expect([...result.keys()]).toEqual(entries.map((entry) => entry.id));
  const batches = provider.calls.filter((call) => call.purpose === "document").map((call) => call.texts);
  expect(batches.length).toBeGreaterThan(1);
  for (const texts of batches) {
    expect(texts.length).toBeLessThanOrEqual(30);
    expect(texts.reduce((total, text) => total + text.length, 0)).toBeLessThanOrEqual(40);
  }
  expect(batches.flat()).toEqual(entries.map((entry) => entry.text));
  expect(counter.calls).toBe(1 + batches.length);
  expect(entryIds(db)).toHaveLength(65);
  db.close();
});

test("a partial document budget ranks cached and completed batches and resumes on the next call", async () => {
  const db = new Database(":memory:");
  const provider = new RecordingProvider();
  const entries = Array.from({ length: 65 }, (_, index) => ({
    id: `p${String(index).padStart(2, "0")}`,
    text: `alpha entry ${index}`,
  }));
  const options = { maxDocumentBatches: 5, maxBatchChars: 500 };

  await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", entries.slice(0, 5), new AbortController().signal, () => null,
  );
  provider.calls = [];

  const counter = { calls: 0 };
  const allowQueryAndOneBatch = () => {
    counter.calls += 1;
    return counter.calls <= 2 ? null : "the document budget is exhausted";
  };
  const partial = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", entries, new AbortController().signal,
    allowQueryAndOneBatch, () => true, options,
  );

  expect(partial.size).toBe(35);
  expect([...partial.keys()]).toEqual(entries.slice(0, 35).map((entry) => entry.id));
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(provider.calls[1]!.texts).toEqual(entries.slice(5, 35).map((entry) => entry.text));
  expect(counter.calls).toBe(3);
  expect(entryIds(db)).toHaveLength(35);

  provider.calls = [];
  const resumed = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", entries, new AbortController().signal, () => null, () => true, options,
  );
  expect(resumed.size).toBe(65);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(provider.calls[1]!.texts).toEqual(entries.slice(35).map((entry) => entry.text));
  expect(entryIds(db)).toHaveLength(65);
  db.close();
});

test("stale rows are evicted instead of trusted and removed rows are purged without a document budget", async () => {
  const db = new Database(":memory:");
  const provider = new RecordingProvider();
  const original = [
    { id: "a", text: "alpha decision" },
    { id: "b", text: "beta plan" },
    { id: "c", text: "alpha note" },
  ];
  await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", original, new AbortController().signal, () => null,
  );
  const before = db.query("SELECT content_hash FROM project_vector WHERE entry_id = ?").get("b") as { content_hash: string };
  provider.calls = [];

  const changed = [
    original[0]!,
    { id: "b", text: "alpha revised plan" },
    original[2]!,
  ];
  const cachedOnly = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", changed, new AbortController().signal, () => null, () => true,
    { maxDocumentBatches: 0 },
  );

  expect([...cachedOnly.keys()]).toEqual(["a", "c"]);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query"]);
  expect(entryIds(db)).toEqual(["a", "c"]);

  provider.calls = [];
  const refreshed = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", changed, new AbortController().signal, () => null, () => true,
    { maxDocumentBatches: 1 },
  );
  expect([...refreshed.keys()]).toEqual(["a", "b", "c"]);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(provider.calls[1]!.texts).toEqual(["alpha revised plan"]);
  const after = db.query("SELECT content_hash FROM project_vector WHERE entry_id = ?").get("b") as { content_hash: string };
  expect(after.content_hash).not.toBe(before.content_hash);

  provider.calls = [];
  const removed = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", [original[0]!, original[2]!], new AbortController().signal, () => null,
    () => true, { maxDocumentBatches: 0 },
  );
  expect([...removed.keys()]).toEqual(["a", "c"]);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query"]);
  expect(entryIds(db)).toEqual(["a", "c"]);
  db.close();
});

test("cancellation or invalidation after a completed batch publishes nothing", async () => {
  const entries = Array.from({ length: 65 }, (_, index) => ({
    id: `x${String(index).padStart(2, "0")}`,
    text: `alpha entry ${index}`,
  }));
  const options = { maxDocumentBatches: 5, maxBatchChars: 500 };

  const cancellationDb = new Database(":memory:");
  const controller = new AbortController();
  class AbortDuringSecondDocumentBatch extends RecordingProvider {
    documents = 0;
    override async embed(texts: readonly string[], purpose: "query" | "document", signal?: AbortSignal): Promise<readonly Float32Array[]> {
      const vectors = await super.embed(texts, purpose, signal);
      if (purpose === "document" && ++this.documents === 2) controller.abort();
      return vectors;
    }
  }
  const aborted = new AbortDuringSecondDocumentBatch();
  await expect(rankProjectVectors(
    cancellationDb, aborted, "proj:alpha", "alpha", entries, controller.signal, () => null, () => true, options,
  )).rejects.toThrow();
  expect(aborted.calls.map((call) => call.purpose)).toEqual(["query", "document", "document"]);
  expect(entryIds(cancellationDb)).toEqual([]);
  cancellationDb.close();

  const invalidationDb = new Database(":memory:");
  class CountDocuments extends RecordingProvider {
    documents = 0;
    override async embed(texts: readonly string[], purpose: "query" | "document", signal?: AbortSignal): Promise<readonly Float32Array[]> {
      const vectors = await super.embed(texts, purpose, signal);
      if (purpose === "document") this.documents += 1;
      return vectors;
    }
  }
  const invalidated = new CountDocuments();
  const result = await rankProjectVectors(
    invalidationDb, invalidated, "proj:alpha", "alpha", entries, new AbortController().signal, () => null,
    () => invalidated.documents < 1, options,
  );
  expect(result.size).toBe(0);
  expect(invalidated.calls.map((call) => call.purpose)).toEqual(["query", "document"]);
  expect(entryIds(invalidationDb)).toEqual([]);
  invalidationDb.close();
});

test("expanded ranking accepts 4096 entries, rejects 4097 and validates the batch options", async () => {
  const db = new Database(":memory:");
  const provider = new RecordingProvider();
  const atLimit = Array.from({ length: 4096 }, (_, index) => ({ id: `m${index}`, text: "alpha" }));
  const counter = { calls: 0 };

  const empty = await rankProjectVectors(
    db, provider, "proj:alpha", "alpha", atLimit, new AbortController().signal, meter(counter), () => true,
    { maxDocumentBatches: 0 },
  );
  expect(empty.size).toBe(0);
  expect(provider.calls.map((call) => call.purpose)).toEqual(["query"]);
  expect(counter.calls).toBe(1);
  expect(entryIds(db)).toEqual([]);

  provider.calls = [];
  await expect(rankProjectVectors(
    db, provider, "proj:alpha", "alpha", [...atLimit, { id: "extra", text: "alpha" }],
    new AbortController().signal, () => null, () => true, {},
  )).rejects.toThrow(/4096/);
  expect(provider.calls).toHaveLength(0);

  for (const options of [{ maxDocumentBatches: -1 }, { maxDocumentBatches: 1.5 }, { maxBatchChars: -1 }]) {
    await expect(rankProjectVectors(
      db, provider, "proj:alpha", "alpha", [{ id: "a", text: "alpha" }],
      new AbortController().signal, () => null, () => true, options,
    )).rejects.toThrow(/maxDocumentBatches|maxBatchChars/);
  }
  expect(provider.calls).toHaveLength(0);
  db.close();
});
