import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { cosine, embeddingSpace, type EmbeddingProvider, type EmbeddingSpace } from "../semantic";

/**
 * Incremental vector index for the current, authorized entries of one project scope.
 *
 * The caller owns authorization and supplies only entries it may rank. This module never stores
 * query or document text: a cached row is reusable only while the exact project scope, provider
 * id, provider version, dimensions and SHA-256 of the text all still match. A rebuild purges rows
 * whose entry is no longer supplied, so a revoked entry cannot be ranked from a previous call.
 * The query is encoded on every call; documents are encoded only when their cached vector is
 * missing or stale. Without options, at most one query request and one document request are made,
 * each metered. With options, entries are indexed in bounded document batches; completed batches
 * are kept so a later call can continue after the per-call document budget ends, but they are only
 * published after the final currency check, so invalidated or cancelled work leaves no partial rows.
 */

const MAX_ENTRIES = 30;
const MAX_INDEXED_ENTRIES = 4096;
const MAX_BATCH_TEXTS = 30;

export interface RankProjectVectorsOptions {
  /** Maximum document embed requests made by this call; omitted means no limit. */
  maxDocumentBatches?: number;
  /** Maximum total text characters in one document batch; omitted means no limit. */
  maxBatchChars?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS project_vector (
  scope TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  provider_version TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  vector BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, entry_id)
);
`;

interface IndexedEntry {
  id: string;
  text: string;
  contentHash: string;
}

interface CachedVectorRow {
  entry_id: string;
  provider_id: string;
  provider_version: string;
  dimensions: number;
  content_hash: string;
  vector: unknown;
}

function ensureSchema(db: Database): void {
  db.exec(SCHEMA);
}

function exactProjectScope(scope: string): string {
  if (typeof scope !== "string" || !scope.startsWith("proj:") || scope.length === "proj:".length) {
    throw new Error("rankProjectVectors requires an exact proj: scope");
  }
  return scope;
}

function currentEntries(entries: readonly { id: string; text: string }[], maxEntries: number): IndexedEntry[] {
  if (entries.length > maxEntries) {
    throw new Error(`rankProjectVectors accepts at most ${maxEntries} project entries`);
  }
  const seen = new Set<string>();
  const current: IndexedEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string" || !entry.id.trim()) continue;
    if (seen.has(entry.id) || typeof entry.text !== "string" || !entry.text.trim()) continue;
    seen.add(entry.id);
    current.push({ id: entry.id, text: entry.text, contentHash: contentHash(entry.text) });
  }
  return current;
}

function contentHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

interface RankLimits {
  maxEntries: number;
  maxDocumentBatches: number;
  maxBatchChars: number;
}

function boundedOption(value: number | undefined, name: string, minimum: number): number {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`rankProjectVectors ${name} must be an integer of at least ${minimum}`);
  }
  return value;
}

function rankLimits(options: RankProjectVectorsOptions | undefined): RankLimits {
  if (options === undefined) {
    return { maxEntries: MAX_ENTRIES, maxDocumentBatches: 1, maxBatchChars: Number.POSITIVE_INFINITY };
  }
  return {
    maxEntries: MAX_INDEXED_ENTRIES,
    maxDocumentBatches: boundedOption(options.maxDocumentBatches, "maxDocumentBatches", 0),
    maxBatchChars: boundedOption(options.maxBatchChars, "maxBatchChars", 0),
  };
}

function documentBatches(entries: readonly IndexedEntry[], limits: RankLimits): IndexedEntry[][] {
  const batches: IndexedEntry[][] = [];
  let batch: IndexedEntry[] = [];
  let chars = 0;
  for (const entry of entries) {
    // A single text longer than the bound cannot form a compliant batch; leave it for a later call.
    if (entry.text.length > limits.maxBatchChars) continue;
    if (batch.length && (batch.length >= MAX_BATCH_TEXTS || chars + entry.text.length > limits.maxBatchChars)) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(entry);
    chars += entry.text.length;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function cachedRows(db: Database, scope: string, metadataOnly: boolean): Map<string, CachedVectorRow> {
  // A 4,096 x 4,096 cache is 64 MiB. The background pass only needs lengths and hashes.
  const rows = db.query(
    `SELECT entry_id, provider_id, provider_version, dimensions, content_hash, ${metadataOnly ? 'length(vector)' : 'vector'} AS vector ` +
      "FROM project_vector WHERE scope = ?",
  ).all(scope) as CachedVectorRow[];
  return new Map(rows.map((row) => [String(row.entry_id), row]));
}

function encodeVector(vector: Float32Array): Uint8Array {
  const bytes = new Uint8Array(vector.length * 4);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < vector.length; index++) view.setFloat32(index * 4, vector[index]!, true);
  return bytes;
}

function decodeVector(blob: unknown, dimensions: number): Float32Array | null {
  const bytes = blob instanceof Uint8Array
    ? blob
    : blob instanceof ArrayBuffer
      ? new Uint8Array(blob)
      : ArrayBuffer.isView(blob)
        ? new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength)
        : null;
  if (!bytes || bytes.byteLength !== dimensions * 4) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector = new Float32Array(dimensions);
  for (let index = 0; index < dimensions; index++) {
    const value = view.getFloat32(index * 4, true);
    if (!Number.isFinite(value)) return null;
    vector[index] = value;
  }
  return vector;
}

function checkedVectors(
  raw: unknown,
  count: number,
  dimensions: number,
  purpose: "query" | "document",
): Float32Array[] {
  if (!Array.isArray(raw) || raw.length !== count) {
    throw new Error(`the ${purpose} encoder returned the wrong number of vectors`);
  }
  const vectors: Float32Array[] = [];
  for (const [index, vector] of raw.entries()) {
    if (!vector || typeof vector.length !== "number" || vector.length !== dimensions) {
      throw new Error(`the ${purpose} vector ${index + 1} has the wrong dimensions`);
    }
    for (let at = 0; at < dimensions; at++) {
      if (!Number.isFinite(vector[at])) {
        throw new Error(`the ${purpose} vector ${index + 1} has a non-finite value`);
      }
    }
    vectors.push(vector as Float32Array);
  }
  return vectors;
}

function cachedVector(
  row: CachedVectorRow | undefined,
  space: EmbeddingSpace,
  hash: string,
  metadataOnly: boolean,
): Float32Array | null {
  if (!row) return null;
  if (String(row.provider_id) !== space.id) return null;
  if (String(row.provider_version) !== (space.version ?? "")) return null;
  if (Number(row.dimensions) !== space.dimensions) return null;
  if (String(row.content_hash) !== hash) return null;
  if (metadataOnly) return row.vector === space.dimensions * 4 ? new Float32Array(0) : null;
  return decodeVector(row.vector, space.dimensions);
}

/**
 * Rank the supplied entries for one query. Scores are cosine similarities clamped to zero and the
 * returned map is ordered best first, preserving the caller's order for ties. An empty query, no
 * usable entries or a refused meter returns an empty map without a request. Invalid provider output
 * and cancellation reject the whole call; a stale cache row is re-encoded instead of trusted.
 *
 * Without options this keeps the legacy contract: at most 30 entries, one query request and one
 * document request. With options it accepts up to 4096 entries and indexes missing documents in
 * deterministic batches of at most 30 texts and `maxBatchChars` characters. Valid cached vectors
 * still rank when the document budget ends; unfinished entries remain for a later call.
 */
export async function rankProjectVectors(
  db: Database,
  provider: EmbeddingProvider,
  scope: string,
  query: string,
  entries: { id: string; text: string }[],
  signal: AbortSignal,
  reserve: () => string | null,
  stillCurrent: () => boolean = () => true,
  options?: RankProjectVectorsOptions,
): Promise<Map<string, number>> {
  return updateProjectIndex(db, provider, scope, query, entries, signal, reserve, stillCurrent, options);
}

/** Refresh the authorized document directory without inventing a search or paying for a query. */
export async function warmProjectVectors(
  db: Database, provider: EmbeddingProvider, scope: string, entries: { id: string; text: string }[],
  signal: AbortSignal, reserve: () => string | null, stillCurrent: () => boolean, maxBatchChars: number,
): Promise<number> {
  const ready = await updateProjectIndex(db, provider, scope, null, entries, signal, reserve, stillCurrent,
    { maxDocumentBatches: 1, maxBatchChars });
  return ready.size;
}

async function updateProjectIndex(
  db: Database, provider: EmbeddingProvider, scope: string, query: string | null,
  entries: { id: string; text: string }[], signal: AbortSignal, reserve: () => string | null,
  stillCurrent: () => boolean, options?: RankProjectVectorsOptions,
): Promise<Map<string, number>> {
  signal.throwIfAborted();
  const project = exactProjectScope(scope);
  const background = query === null;
  // Graph candidates depend on the question. A document refresh cannot revoke them.
  const preserveGraph = background ? " AND entry_id NOT LIKE 'n:%'" : '';
  const incremental = options !== undefined;
  const limits = rankLimits(options);
  const current = currentEntries(entries, limits.maxEntries);
  ensureSchema(db);

  if (background && !stillCurrent()) return new Map();
  if (!current.length) {
    db.transaction(() => {
      db.query(`DELETE FROM project_vector WHERE scope = ?${preserveGraph}`).run(project);
    })();
    return new Map();
  }
  if (!background && (typeof query !== 'string' || !query.trim())) return new Map();

  const space = embeddingSpace(provider);
  const cached = cachedRows(db, project, background);
  const vectors = new Map<string, Float32Array>();
  const missing: IndexedEntry[] = [];
  const stale: string[] = [];
  for (const entry of current) {
    const row = cached.get(entry.id);
    const vector = cachedVector(row, space, entry.contentHash, background);
    if (vector) vectors.set(entry.id, vector);
    else {
      missing.push(entry);
      if (row) stale.push(entry.id);
    }
  }

  signal.throwIfAborted();
  let queryVector: Float32Array | undefined;
  if (!background) {
    if (reserve()) return new Map();
    queryVector = checkedVectors(await provider.embed([query], 'query', signal), 1, space.dimensions, 'query')[0]!;
    signal.throwIfAborted();
  }

  const encoded: IndexedEntry[] = [];
  const batches = documentBatches(missing, limits);
  for (const batch of batches.slice(0, limits.maxDocumentBatches)) {
    signal.throwIfAborted();
    if (incremental && !stillCurrent()) return new Map();
    if (reserve()) {
      if (!incremental) return new Map();
      break;
    }
    const documentVectors = checkedVectors(
      await provider.embed(batch.map((entry) => entry.text), "document", signal),
      batch.length,
      space.dimensions,
      "document",
    );
    signal.throwIfAborted();
    if (incremental && !stillCurrent()) return new Map();
    for (const [index, vector] of documentVectors.entries()) {
      const entry = batch[index]!;
      vectors.set(entry.id, vector);
      encoded.push(entry);
    }
  }

  if (!stillCurrent()) return new Map();
  const rebuild = db.transaction(() => {
    const marks = current.map(() => "?").join(", ");
    db.query(
      `DELETE FROM project_vector WHERE scope = ?${preserveGraph} AND entry_id NOT IN (${marks})`,
    ).run(project, ...current.map((entry) => entry.id));
    if (stale.length) {
      const remove = db.query("DELETE FROM project_vector WHERE scope = ? AND entry_id = ?");
      for (const id of stale) {
        if (!vectors.has(id)) remove.run(project, id);
      }
    }
    if (!encoded.length) return;

    const put = db.query(
      "INSERT INTO project_vector " +
        "(scope, entry_id, provider_id, provider_version, dimensions, content_hash, vector, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(scope, entry_id) DO UPDATE SET " +
        "provider_id = excluded.provider_id, provider_version = excluded.provider_version, " +
        "dimensions = excluded.dimensions, content_hash = excluded.content_hash, " +
        "vector = excluded.vector, updated_at = excluded.updated_at",
    );
    const updatedAt = Date.now();
    for (const entry of encoded) {
      const vector = vectors.get(entry.id);
      if (!vector) continue;
      put.run(
        project,
        entry.id,
        space.id,
        space.version ?? "",
        space.dimensions,
        entry.contentHash,
        encodeVector(vector),
        updatedAt,
      );
    }
  });
  rebuild();

  if (!queryVector) return new Map([...vectors.keys()].map(id => [id, 0]));
  const ranked = current
    .map((entry, index) => {
      const vector = vectors.get(entry.id);
      if (!vector) return null;
      const score = cosine(queryVector, vector);
      if (!Number.isFinite(score)) throw new Error("the project vector score is not finite");
      return { id: entry.id, score: Math.max(0, score), index };
    })
    .filter((row): row is { id: string; score: number; index: number } => row !== null)
    .sort((left, right) => right.score - left.score || left.index - right.index);
  return new Map(ranked.map(({ id, score }) => [id, score]));
}

/** Governance hook: drop every project vector. Returns the number of removed rows. */
export function clearProjectVectors(db: Database): number {
  ensureSchema(db);
  return db.query("DELETE FROM project_vector").run().changes;
}
