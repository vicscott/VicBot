/**
 * Recency-first hybrid ordering over candidates that are already authorized and relevant.
 *
 * The two input lists describe the same candidates in two orders: newest first and most relevant
 * first. The output alternates one candidate from each list, starting with recency, and skips a
 * candidate already emitted. This is the ranking compared by the offline history evaluation and
 * used by the final associative recall; keeping it here means both paths share one definition.
 *
 * The function only reorders. It never adds a candidate that the caller did not pass, never
 * mutates either input list, and stops at `limit` unique keys.
 */
export interface AlternateHybridRankInput<T> {
  /** Candidates ordered newest first. */
  recent: readonly T[];
  /** Candidates ordered most relevant first. */
  semantic: readonly T[];
  /** Stable identity used to skip a duplicate. */
  key: (item: T) => string;
  /** Maximum unique candidates to return; zero or less returns an empty list. */
  limit: number;
}

export function alternateHybridRank<T>(input: AlternateHybridRankInput<T>): T[] {
  const limit = Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : 0;
  if (!limit) return [];
  const out: T[] = [];
  const seen = new Set<string>();
  const depth = Math.max(input.recent.length, input.semantic.length);
  for (let index = 0; index < depth && out.length < limit; index += 1) {
    for (const item of [input.recent[index], input.semantic[index]]) {
      if (item === undefined) continue;
      const key = input.key(item);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
      if (out.length >= limit) break;
    }
  }
  return out;
}
