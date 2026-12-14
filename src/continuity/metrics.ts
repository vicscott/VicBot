import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Continuity instrumentation: the numbers a reviewer needs to tell "the answer was slow" from
 * "the answer went to a model", and to tell a 40 ms local read from a 4 s worker.
 *
 * Two rules shape this file. Timing is monotonic (`performance.now`), because wall-clock time can
 * step under NTP and a negative duration would read as a fast path. Identifiers are hashed before
 * they are recorded, because a log that holds conversation titles, file paths or prompts is a copy
 * of the user's work in a second place.
 */

export type ContinuityPath = "L0" | "L1" | "L2" | "L3" | "none";

export interface CallCounts {
  /** Harness invocations of any kind (chat, triage, worker, reviewer). */
  model: number;
  triage: number;
  worker: number;
  /** Long-term retrieval passes: wiki, memory notes, library, knowledge graph. */
  retrieval: number;
}

export interface RowCounts {
  read: number;
  write: number;
}

export interface ContinuityRecord {
  requestId: string;
  path: ContinuityPath;
  /** Scope ids the answer was allowed to read, hashed. */
  scopeHits: string[];
  candidates: number;
  snapshotVersion: string | null;
  fallbackReason: string | null;
  /** Time spent reading the short-term snapshot, ms. */
  readMs: number | null;
  /** Time until the person has a usable answer (L0/L1/L2), ms. */
  answerMs: number | null;
  /** Time until the task was durably queued and visible (L3), ms. */
  acceptMs: number | null;
  calls: CallCounts;
  rows: RowCounts;
  tokens: number | null;
  outcome: "ok" | "failed" | "degraded";
  /** Server-side total, ms. */
  totalMs: number;
  at: number;
}

const MAX_KEPT = 5000;
const kept: ContinuityRecord[] = [];

let logDir: string | null = null;

/** Where finished records are appended as JSONL, when the operator asked for a file. */
export function continuityLogPath(path: string | null): void {
  logDir = path;
  if (path) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
}

/** An irreversible identifier: the first 12 hex characters of a SHA-256. */
export function opaque(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export interface Span {
  readonly requestId: string;
  path: ContinuityPath;
  scopeHits: string[];
  candidates: number;
  snapshotVersion: string | null;
  fallbackReason: string | null;
  calls: CallCounts;
  rows: RowCounts;
  tokens: number | null;
  setPath(path: ContinuityPath): void;
  setScopes(scopes: readonly string[]): void;
  setCandidates(count: number): void;
  setSnapshot(version: string | null): void;
  fallback(reason: string): void;
  countModel(kind?: "model" | "triage" | "worker"): void;
  countRetrieval(): void;
  addRows(read: number, write?: number): void;
  markAnswer(): void;
  markAccept(): void;
  markRead(): void;
  finish(outcome?: ContinuityRecord["outcome"]): ContinuityRecord;
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Number(process.hrtime.bigint() / 1000000n);
}

let counter = 0;

/**
 * Opens a request span. `requestId` is generated here and returned to the caller, so a UI can show
 * the same id the log holds without anything personal in it.
 */
/**
 * The request currently being handled, if any.
 *
 * Call counters live at the boundary that does the work — a harness spawn, a retrieval, a tool call —
 * not in the code that decides to call it. A counter incremented by the caller reports an intention as
 * if it were a fact, which is how a queued follow-up came to claim one model call while no model had
 * run. `null` is a normal answer: a worker run has no intake request in flight.
 */
let active: Span | null = null;

export function activeSpan(): Span | null {
  return active;
}

export function beginRequest(id?: string): Span {
  const started = now();
  const requestId = id ?? `r${Date.now().toString(36)}${(counter += 1).toString(36)}`;
  let readAt: number | null = null;
  let answerAt: number | null = null;
  let acceptAt: number | null = null;
  const span: Span = {
    requestId,
    path: "none",
    scopeHits: [],
    candidates: 0,
    snapshotVersion: null,
    fallbackReason: null,
    calls: { model: 0, triage: 0, worker: 0, retrieval: 0 },
    rows: { read: 0, write: 0 },
    tokens: null,
    setPath(path) { span.path = path; },
    setScopes(scopes) { span.scopeHits = scopes.map(opaque); },
    setCandidates(count) { span.candidates = count; },
    setSnapshot(version) { span.snapshotVersion = version; },
    fallback(reason) { span.fallbackReason = reason; },
    countModel(kind = "model") {
      span.calls.model += 1;
      if (kind === "triage") span.calls.triage += 1;
      if (kind === "worker") span.calls.worker += 1;
    },
    countRetrieval() { span.calls.retrieval += 1; },
    addRows(read, write = 0) { span.rows.read += read; span.rows.write += write; },
    markRead() { readAt = readAt ?? now(); },
    markAnswer() { answerAt = answerAt ?? now(); },
    markAccept() { acceptAt = acceptAt ?? now(); },
    finish(outcome = "ok") {
      const ended = now();
      const record: ContinuityRecord = {
        requestId: span.requestId,
        path: span.path,
        scopeHits: [...span.scopeHits],
        candidates: span.candidates,
        snapshotVersion: span.snapshotVersion,
        fallbackReason: span.fallbackReason,
        readMs: readAt === null ? null : Math.round((readAt - started) * 100) / 100,
        answerMs: answerAt === null ? null : Math.round((answerAt - started) * 100) / 100,
        acceptMs: acceptAt === null ? null : Math.round((acceptAt - started) * 100) / 100,
        calls: { ...span.calls },
        rows: { ...span.rows },
        tokens: span.tokens,
        outcome,
        totalMs: Math.round((ended - started) * 100) / 100,
        at: Date.now(),
      };
      remember(record);
      if (active === span) active = null;
      return record;
    },
  };
  active = span;
  return span;
}

/**
 * Totals counted where the work happens, not where the decision was made.
 *
 * A queued turn outlives the request that queued it: the harness starts in the worker, after the answer
 * to that request has already been sent. Attributing the run to the request is what made an L1 turn
 * report a model call before anything ran, and reporting nothing at all would hide the run entirely.
 * These totals are the honest floor for the whole process; a request's own span still carries whatever
 * happened inside it.
 */
const boundary = {
  model: 0,
  triage: 0,
  worker: 0,
  retrieval: 0,
  toolCalls: 0,
};

export function boundaryCounts(): typeof boundary {
  return { ...boundary };
}

export function resetBoundaryCounts(): void {
  boundary.model = 0;
  boundary.triage = 0;
  boundary.worker = 0;
  boundary.retrieval = 0;
  boundary.toolCalls = 0;
}

/** Counts one real run at the boundary that started it. */
export function noteRun(kind: "model" | "triage" | "worker" = "model"): void {
  boundary.model += 1;
  if (kind === "triage") boundary.triage += 1;
  if (kind === "worker") boundary.worker += 1;
  active?.countModel(kind);
}

/** Counts one retrieval at the boundary that performed it. */
export function noteRetrievalCall(): void {
  boundary.retrieval += 1;
  active?.countRetrieval();
}

/** Counts one tool call at the boundary that observed it. */
export function noteToolCall(): void {
  boundary.toolCalls += 1;
  active?.addRows(0, 1);
}

function remember(record: ContinuityRecord): void {
  kept.push(record);
  if (kept.length > MAX_KEPT) kept.splice(0, kept.length - MAX_KEPT);
  if (logDir) {
    try {
      appendFileSync(logDir, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // A log that cannot be written must never fail the answer it was measuring.
    }
  }
}

export function continuityRecords(): ContinuityRecord[] {
  return kept.map((record) => ({ ...record }));
}

export function resetContinuityRecords(): void {
  kept.length = 0;
}

/** Nearest-rank percentile over a sample, rounded to 0.01 ms. Empty sample returns null, never 0. */
export function percentile(sample: readonly number[], p: number): number | null {
  const values = sample.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!values.length) return null;
  const rank = Math.min(values.length - 1, Math.max(0, Math.ceil((p / 100) * values.length) - 1));
  return Math.round(values[rank]! * 100) / 100;
}

export function stats(sample: readonly number[]): { n: number; p50: number | null; p95: number | null; max: number | null; mean: number | null } {
  const values = sample.filter((value) => Number.isFinite(value));
  if (!values.length) return { n: 0, p50: null, p95: null, max: null, mean: null };
  const sum = values.reduce((total, value) => total + value, 0);
  return {
    n: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.round(Math.max(...values) * 100) / 100,
    mean: Math.round((sum / values.length) * 100) / 100,
  };
}
