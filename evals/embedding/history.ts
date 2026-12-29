import {
  loadPersonArchive,
  type ArchivedPersonRow,
  type ParsedPersonArchive,
} from "../../scripts/replay-person";
import { cosine, localEmbedding } from "../../src/semantic";
import { alternateHybridRank } from "../../src/knowledge/hybrid-ranking";

/**
 * Local, offline recall over archived person messages.
 *
 * A same-conversation follow-up is a message whose stored frame decided `continue`. The question
 * here is narrow: among all earlier eligible messages in the archive, can `localEmbedding` rank at
 * least one message from the follow-up's own conversation into the top 1 or top 5? The recency
 * baseline answers the same question using only timestamp order. Other conversations are
 * distractors, so the comparison is not solved by restricting the pool to the same conversation.
 *
 * This is a retrieval proxy, not answer quality. The encoder is a hashed bag of stems and CJK
 * bigrams; it does not understand a paraphrase with no shared term, and a hit says nothing about
 * whether the Host's answer would be correct.
 *
 * Only aggregate counts leave this module. The archive is untrusted input, and message text, row
 * IDs, conversation IDs and paths are never reported.
 */

export const COMMAND_TEXT = /^\s*\//;

export const HISTORY_METHOD =
  "Rank all earlier non-command conversation messages by localEmbedding cosine; a follow-up is " +
  "recalled at k when any top-k message belongs to its conversation. The recency baseline ranks " +
  "the same pool by timestamp. Standalone rows and slash commands are excluded, and only messages " +
  "earlier in (ts, id) order are candidates. Hybrid alternates recency and local ranks, skipping duplicates.";

export const HISTORY_CAVEAT =
  "Local hashed-term similarity over prior self-authored messages. Same-conversation recall is a " +
  "retrieval proxy only: it does not measure answer quality, reasoning, routing or model behaviour.";

export interface CandidateCounts {
  queries: number;
  total: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
  mean: number;
}

export interface RecallCounts {
  queries: number;
  hitsAt1: number;
  hitsAt5: number;
  recallAt1: number;
  recallAt5: number;
}

export interface HistoryExclusions {
  standaloneRows: number;
  commandRows: number;
  commandFollowups: number;
}

export interface HistoryRecallReport {
  rows: number;
  followups: number;
  scored: number;
  skippedNoCandidates: number;
  candidates: CandidateCounts;
  local: RecallCounts;
  recency: RecallCounts;
  hybrid: RecallCounts;
  excluded: HistoryExclusions;
  leakage: {
    /** Eligible messages later in (ts, id) order that entered a candidate pool. Must be zero. */
    candidatesFromFuture: number;
  };
  method: string;
  caveat: string;
}

export interface HistoryRecallRun extends HistoryRecallReport {
  ok: boolean;
  offline: {
    networkAttempts: number;
  };
}

function isCommand(row: ArchivedPersonRow): boolean {
  return COMMAND_TEXT.test(row.text);
}

function byChronology(left: ArchivedPersonRow, right: ArchivedPersonRow): number {
  return left.ts - right.ts || left.id - right.id;
}

function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[at]!;
}

function rate(hits: number, total: number): number {
  return total ? Math.round((hits / total) * 10000) / 10000 : 0;
}

function summarizeCandidates(counts: readonly number[]): CandidateCounts {
  const total = counts.reduce((sum, value) => sum + value, 0);
  return {
    queries: counts.length,
    total,
    min: counts.length ? Math.min(...counts) : 0,
    p50: percentile(counts, 0.5),
    p95: percentile(counts, 0.95),
    max: counts.length ? Math.max(...counts) : 0,
    mean: counts.length ? Math.round((total / counts.length) * 1000) / 1000 : 0,
  };
}

function summarizeRecall(queries: number, hitsAt1: number, hitsAt5: number): RecallCounts {
  return {
    queries,
    hitsAt1,
    hitsAt5,
    recallAt1: rate(hitsAt1, queries),
    recallAt5: rate(hitsAt5, queries),
  };
}

interface ScoredMessage {
  row: ArchivedPersonRow;
  order: number;
}

function rankLocal(
  query: ArchivedPersonRow,
  candidates: readonly ScoredMessage[],
  vectors: Map<number, Float32Array>,
): ArchivedPersonRow[] {
  const queryVector = localEmbedding.embedSync(query.text, "query");
  return [...candidates]
    .map((candidate) => {
      let vector = vectors.get(candidate.row.id);
      if (!vector) {
        vector = localEmbedding.embedSync(candidate.row.text, "document");
        vectors.set(candidate.row.id, vector);
      }
      return {
        ...candidate,
        score: cosine(queryVector, vector),
      };
    })
    .sort((left, right) =>
      right.score - left.score ||
      right.row.ts - left.row.ts ||
      right.row.id - left.row.id ||
      right.order - left.order)
    .map((candidate) => candidate.row);
}

function rankRecent(candidates: readonly ScoredMessage[]): ArchivedPersonRow[] {
  return [...candidates]
    .sort((left, right) =>
      right.row.ts - left.row.ts ||
      right.row.id - left.row.id ||
      right.order - left.order)
    .map((candidate) => candidate.row);
}

function hitAt(ranked: readonly ArchivedPersonRow[], query: ArchivedPersonRow, depth: number): boolean {
  return ranked
    .slice(0, depth)
    .some((candidate) => candidate.conversationId === query.conversationId);
}

/**
 * Score every eligible same-conversation follow-up in one parsed archive.
 *
 * Rows are evaluated in `(ts, id)` order, so a candidate pool only ever contains messages that
 * precede the query. Standalone rows and slash commands are excluded before ranking. A follow-up
 * with no earlier eligible message is counted as skipped rather than as a recall failure.
 */
export function evaluateHistory(archive: ParsedPersonArchive): HistoryRecallReport {
  const all = archive.uniqueRows;
  const excluded: HistoryExclusions = {
    standaloneRows: all.filter((row) => !row.conversationId).length,
    commandRows: all.filter(isCommand).length,
    commandFollowups: all.filter((row) => row.frame?.decision === "continue" && isCommand(row)).length,
  };
  const eligible = all
    .filter((row) => row.conversationId !== null && !isCommand(row))
    .sort(byChronology);

  const vectors = new Map<number, Float32Array>();
  const counts: number[] = [];
  let followups = 0;
  let skippedNoCandidates = 0;
  let hitsLocal1 = 0;
  let hitsLocal5 = 0;
  let hitsRecent1 = 0;
  let hitsRecent5 = 0;
  let hitsHybrid5 = 0;
  let candidatesFromFuture = 0;
  const earlier: ScoredMessage[] = [];

  for (const [order, query] of eligible.entries()) {
    if (query.frame?.decision === "continue") {
      followups++;
      if (!earlier.length) {
        skippedNoCandidates++;
      } else {
        for (const candidate of earlier) {
          if (candidate.row.ts > query.ts || (candidate.row.ts === query.ts && candidate.row.id >= query.id)) {
            candidatesFromFuture++;
          }
        }
        counts.push(earlier.length);
        const local = rankLocal(query, earlier, vectors);
        const recent = rankRecent(earlier);
        if (hitAt(local, query, 1)) hitsLocal1++;
        if (hitAt(local, query, 5)) hitsLocal5++;
        if (hitAt(recent, query, 1)) hitsRecent1++;
        if (hitAt(recent, query, 5)) hitsRecent5++;
        const hybrid = alternateHybridRank({
          recent,
          semantic: local,
          limit: 5,
          key: (row) => String(row.id),
        });
        if (hitAt(hybrid, query, 5)) hitsHybrid5++;
      }
    }
    earlier.push({ row: query, order });
  }

  const scored = counts.length;
  return {
    rows: all.length,
    followups,
    scored,
    skippedNoCandidates,
    candidates: summarizeCandidates(counts),
    local: summarizeRecall(scored, hitsLocal1, hitsLocal5),
    recency: summarizeRecall(scored, hitsRecent1, hitsRecent5),
    hybrid: summarizeRecall(scored, hitsRecent1, hitsHybrid5),
    excluded,
    leakage: { candidatesFromFuture },
    method: HISTORY_METHOD,
    caveat: HISTORY_CAVEAT,
  };
}

/**
 * Evaluate exactly one archive passed on the command line. The fetch guard makes the offline claim
 * observable; the archive is read once through the parser, which never writes or prints its rows.
 */
export function runHistoryFile(path: string): HistoryRecallRun {
  const originalFetch = globalThis.fetch;
  let networkAttempts = 0;
  globalThis.fetch = (() => {
    networkAttempts++;
    throw new Error("network access is disabled during history evaluation");
  }) as unknown as typeof fetch;
  try {
    const report = evaluateHistory(loadPersonArchive(path));
    return {
      ...report,
      ok: report.scored > 0 && report.leakage.candidatesFromFuture === 0 && networkAttempts === 0,
      offline: { networkAttempts },
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function parseArgs(argv: readonly string[]): string {
  let input: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      throw new Error("usage: bun evals/embedding/history.ts --input /path/to/person.jsonl");
    }
    if (arg === "--input") {
      input = argv[++i];
      continue;
    }
    if (arg.startsWith("--input=")) {
      input = arg.slice("--input=".length);
      continue;
    }
    if (!arg.startsWith("-") && input === undefined) {
      input = arg;
      continue;
    }
    throw new Error("unknown argument");
  }
  if (!input) throw new Error("usage: bun evals/embedding/history.ts --input /path/to/person.jsonl");
  return input;
}

function main(): void {
  let path: string;
  try {
    path = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "usage: bun evals/embedding/history.ts --input /path/to/person.jsonl");
    process.exitCode = 2;
    return;
  }
  try {
    const report = runHistoryFile(path);
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ ok: false, error: "history evaluation refused" }));
    process.exitCode = 1;
  }
}

if (import.meta.main) main();
