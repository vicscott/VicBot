/**
 * Which candidate result a decision is about.
 *
 * A review card shows a person one piece of work. Between the card and the turn that acts on it, the
 * task's pending candidate can be replaced — a newer attempt stages its own — and a decision made about
 * the first must not approve the second. The identity is the pair (producer attempt, content digest):
 * the attempt says who produced it, the digest says which version, and neither is re-derived at publish
 * time.
 *
 * This module exists so the card, the answer, the issuance and the takeover all speak about a candidate
 * the same way. One token format, one parser, one comparison.
 */

export interface CandidateId {
  /** The attempt that produced the text. */
  attemptId: string;
  /** A short digest of the text itself, so two versions from one attempt are still two candidates. */
  digest: string;
}

/** A stable short digest of the candidate text. */
export function candidateDigest(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
}

/** The candidate a task currently holds, from the meta the write path sets. */
export function candidateOf(meta: Record<string, string>): CandidateId | null {
  const attemptId = meta.pendingAttempt;
  const text = meta.pendingResult;
  if (!attemptId || typeof text !== "string") return null;
  return { attemptId, digest: candidateDigest(text) };
}

/** Remove only the candidate being accepted or superseded by a revision. */
export function withoutPending(meta: Record<string, string>, owner: string | null = null): Record<string, string> {
  const next = { ...meta };
  if (owner !== null && (meta.pendingAttempt ?? null) !== owner) return next;
  delete next.pendingResult;
  delete next.pendingAttempt;
  delete next.pendingSince;
  delete next.pendingProducerRun;
  delete next.pendingProducerProof;
  return next;
}

/** The card/event form. Short enough for a card data row, unambiguous to parse back. */
export function candidateToken(candidate: CandidateId | null): string | null {
  return candidate ? `${candidate.attemptId}:${candidate.digest}` : null;
}

export function parseCandidateToken(token: unknown): CandidateId | null {
  if (typeof token !== "string" || !token.includes(":")) return null;
  const [attemptId, digest] = token.split(":");
  if (!attemptId || !digest || digest.length !== 16) return null;
  return { attemptId, digest };
}

export function sameCandidate(a: CandidateId | null, b: CandidateId | null): boolean {
  if (!a || !b) return false;
  return a.attemptId === b.attemptId && a.digest === b.digest;
}

/** A one-line description for the record, never the candidate text itself. */
export function describeCandidate(candidate: CandidateId | null): string {
  return candidate ? `${candidate.attemptId}/${candidate.digest}` : "no candidate";
}
