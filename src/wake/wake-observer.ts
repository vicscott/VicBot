import { createHash } from "node:crypto";
import { terms } from "../semantic";
import { db } from "../store";
import type { WakeNote } from "../types";

/**
 * The auto-wake gate, judged *before* the stage searches.
 *
 * Round 10 measured the gate but took its "would suggest a check" from the notes the search had just
 * returned, which is the one thing a pre-check must not do: the answer was always "suggest" after a
 * hit and "nothing" after a miss. This version splits the two halves.
 *
 * `precheck` answers, using only what was already visible — this request's earlier stages, their
 * evidence list, and the note metadata (key and subject) the recall is allowed to use:
 *
 *   - is the gate open, from the request's *first* stage?
 *   - what does the current request name that this request does not already hold?
 *   - multiplied by the experiment's decay, is that score high enough to suggest a look?
 *
 * It takes no hits, no prompt and no title. `postcheck` then records what the ordinary search
 * actually did, and the two are stored side by side. The prompt builder still treats them as
 * measurements. M17.5's dynamic recall reads the same `WakePrior` for an execution-stage search:
 * the gate and the 1/n weight are the same values, not a second scoring scheme.
 */

export interface WakePrior {
  /** Independent successes recorded for this request before the stage being measured. */
  successes: number;
  /** Whether the request's *first* recorded stage succeeded. The gate, and only the gate. */
  early: boolean;
  /** `id@version` already in this request's evidence list. */
  held: Set<string>;
  /** Query hashes this request has already run. */
  queries: string[];
  /**
   * Signals this request has already judged, as `stage:hash`.
   *
   * Keyed by stage because the same words reach the front desk and the worker with different reach:
   * the front desk takes two notes, the worker three, so the worker may legitimately judge the same
   * message again. Re-running the *same* stage on the same words is the repeat this suppresses.
   */
  signals: string[];
  /** Stages this request has already recorded. */
  stages: string[];
  /**
   * False when the bounded read cannot prove which stage came first: the window was full and did not
   * reach the start of this request. The gate is then conservatively shut.
   */
  complete: boolean;
}

export interface CatalogueEntry {
  id: string;
  version: number | string;
  /** The concept name and its subject — metadata only, never the body. */
  key: string;
  subject: string;
}

export interface WakeHit {
  id: string;
  version: number | string;
  key: string;
  subject: string;
  text: string;
  /** The task that committed the note, when it says so. Empty means the provenance is not recorded. */
  source?: string;
}

/** Test constants. They are experiment parameters, not production policy. */
export interface PreOptions {
  /** Below this score nothing is suggested. */
  threshold: number;
  /** A concept name or alias found in the request. */
  alias: number;
  /** A shared local term. */
  term: number;
  /** Whether the 1/n decay applies at all — the control run turns it off. */
  decay: boolean;
}

export const EXPERIMENT: PreOptions = { threshold: 0.5, alias: 1, term: 0.6, decay: true };

export interface PreNote {
  /** The gate, from the request's first stage; unchanged by anything this stage finds. */
  gate: WakeNote["pre"]["gate"];
  gateReason: WakeNote["pre"]["gateReason"];
  priorSuccesses: number;
  weight: number | null;
  /** The current request's own words, hashed. Never the title, never the whole prompt. */
  signalHash: string;
  signal: "new" | "repeat";
  /** Matches this request does not already hold, and matches it does. */
  fresh: number;
  covered: number;
  /** Best match weight before the coefficient, and the score after it. */
  base: number;
  score: number;
  suggest: boolean;
  reason: "gate-closed" | "no-match" | "already-held" | "repeat-signal" | "below-threshold" | "suggest" | "metadata-unavailable";
  threshold: number;
  decay: boolean;
  /** Where the candidate metadata came from: this turn's own catalogue, or nowhere. */
  metadata: "turn-catalogue" | "not-read";
}

export interface PostNote {
  hits: number;
  added: number;
  repeated: number;
  /** Notes this request itself wrote and then read back — its own words, never a success. */
  self: number;
  /** Notes whose provenance is not recorded: counted apart, never as a success. */
  unproven: number;
  match: "none" | "alias" | "term";
  verdict: "new-evidence" | "reuse" | "no-match" | "skipped" | "unknown";
  newIds: string[];
}

const EMPTY: WakePrior = { successes: 0, early: false, held: new Set(), queries: [], signals: [], stages: [], complete: true };

/** A stable, non-reversible signature of one request's own words. */
export function signalHash(text: string): string {
  return createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 12);
}

/** The words that carry information, from the local tokenizer the recall already uses. */
export function signalTerms(text: string): string[] {
  return [...new Set(terms(text))].filter((term) => term.length >= 2 && !/^\d+$/.test(term));
}

/**
 * What this request has already recorded, read from the record itself.
 *
 * Bounded on purpose: the newest rows of one kind for one task. When the window is full and does not
 * reach the start of this request, `complete` is false — the first stage cannot be proven, so the
 * gate stays shut rather than guessing.
 */
export function readPrior(taskId: string, trace: string | null, attempt?: string | null): WakePrior {
  const prior: WakePrior = { successes: 0, early: false, held: new Set(), queries: [], signals: [], stages: [], complete: true };
  const LIMIT = 200;
  let rows: ReturnType<ReturnType<typeof db>["recentEvents"]>;
  try {
    rows = db().recentEvents(taskId, "memory", LIMIT);
  } catch {
    return { ...prior, complete: false };
  }
  const belongs = (event: { trace?: string; attempt?: string }): boolean => trace
    ? event.trace === trace
    : !!attempt && event.attempt === attempt;
  if (rows.length >= LIMIT && rows[0]) {
    // The oldest row in the window must belong to this request, or its first stage is out of sight.
    const oldest = rows[0].event as { trace?: string; attempt?: string };
    if (!belongs(oldest)) prior.complete = false;
  }
  let firstAdded: number | null = null;
  for (const row of rows) {
    const event = row.event as {
      kind: "memory";
      trace?: string;
      attempt?: string;
      stage?: string;
      queryHash?: string;
      wake?: WakeNote;
    };
    if (!belongs(event)) continue;
    if (event.stage) prior.stages.push(event.stage);
    if (event.queryHash) prior.queries.push(event.queryHash);
    if (event.wake?.pre?.signalHash) prior.signals.push(`${event.stage ?? "?"}:${event.wake.pre.signalHash}`);
    if (!event.wake?.post) continue;
    if (firstAdded === null) firstAdded = event.wake.post.added;
    if (event.wake.post.added > 0) prior.successes += 1;
    for (const held of event.wake.post.newIds) prior.held.add(held);
  }
  prior.early = (firstAdded ?? 0) > 0;
  return prior;
}

export interface WakePlan {
  trace: string | null;
  attempt: string | null;
  stage: "triage" | "worker" | "execution";
  /** The words the stage searches with. Used for the search row, never for the signal. */
  query: string;
  queryHash: string;
  prior: WakePrior;
  gate: PreNote["gate"];
  gateReason: PreNote["gateReason"];
  priorSuccesses: number;
  weight: number | null;
}

/** The gate, from a prior that is handed in: no database, no cache, no hits. */
export function decideFrom(
  prior: WakePrior,
  input: { trace?: string | null; attempt?: string | null; stage: "triage" | "worker" | "execution"; query: string; skip?: string },
): WakePlan {
  const trace = input.trace ?? null;
  const queryHash = createHash("sha256").update(input.query).digest("hex").slice(0, 12);
  const gateReason: PreNote["gateReason"] = input.skip
    ? "skipped"
    : !trace && !input.attempt
      ? "no-request-identity"
      : !prior.complete
        ? "unprovable-window"
        : prior.stages.length === 0
          ? "first-stage"
          : !prior.early
            ? "no-early-success"
            : "prior-success";
  const gate = gateReason === "prior-success" ? "open" : "closed";
  return {
    trace,
    attempt: input.attempt ?? null,
    stage: input.stage,
    query: input.query,
    queryHash,
    prior,
    gate,
    gateReason,
    priorSuccesses: prior.successes,
    // The experiment's only knob. 1/n, computed only when the gate is open and n ≥ 1.
    weight: gate === "open" && prior.successes > 0 ? Math.round((1 / prior.successes) * 1000) / 1000 : null,
  };
}

/** The live prompt: read the request's own rows, then apply the same rule. */
export function planWake(input: {
  taskId: string;
  trace?: string | null;
  attempt?: string | null;
  stage: "triage" | "worker" | "execution";
  query: string;
  skip?: string;
}): WakePlan {
  const trace = input.trace ?? null;
  const prior = trace ? readPrior(input.taskId, trace) : EMPTY;
  return decideFrom(prior, input);
}

/**
 * The judgement, taken before the search.
 *
 * `signal` is the person's current request — not the title, not the prompt. A title prefix that
 * changes the query hash must not look like new material; a request that repeats what this request
 * already asked is not new either.
 */
export function precheck(
  plan: WakePlan,
  input: {
    signal: string;
    /**
     * Metadata the turn already read, or `null` when it read none. A judgement never reads the note
     * store itself: with no catalogue and an open gate it records that the metadata was unavailable
     * rather than falling back to a full-library scan.
     */
    catalogue: readonly CatalogueEntry[] | null;
    options?: PreOptions;
  },
): PreNote {
  const options = input.options ?? EXPERIMENT;
  const hash = signalHash(input.signal);
  const repeat = plan.prior.signals.includes(`${plan.stage}:${hash}`);
  const weight = plan.weight;
  const coefficient = options.decay && plan.prior.successes > 0 ? 1 / plan.prior.successes : 1;
  const base = { signalHash: hash, weight, threshold: options.threshold, decay: options.decay };

  // A shut gate performs no matching at all: a later ordinary search must never look like a wake.
  if (plan.gate !== "open") {
    return { ...base, gate: plan.gate, gateReason: plan.gateReason, priorSuccesses: plan.priorSuccesses, signal: repeat ? "repeat" : "new", fresh: 0, covered: 0, base: 0, score: 0, suggest: false, reason: "gate-closed", metadata: "not-read" };
  }
  // Open but with nothing to match against: say so instead of reading the library to find out.
  if (!input.catalogue) {
    return { ...base, gate: plan.gate, gateReason: plan.gateReason, priorSuccesses: plan.priorSuccesses, signal: repeat ? "repeat" : "new", fresh: 0, covered: 0, base: 0, score: 0, suggest: false, reason: "metadata-unavailable", metadata: "not-read" };
  }

  const words = signalTerms(input.signal);
  const wordSet = new Set(words);
  const lower = input.signal.toLowerCase();
  let best = 0;
  let fresh = 0;
  let covered = 0;
  for (const entry of input.catalogue) {
    const key = String(entry.key ?? "").trim();
    if (key.length < 2) continue;
    const alias = lower.includes(key.toLowerCase());
    const shared = !alias && signalTerms(`${key} ${entry.subject ?? ""}`).some((term) => wordSet.has(term));
    if (!alias && !shared) continue;
    const match = alias ? options.alias : options.term;
    if (plan.prior.held.has(`${entry.id}@v${entry.version}`)) covered += 1;
    else {
      fresh += 1;
      best = Math.max(best, match);
    }
  }
  const score = Math.round(best * coefficient * 1000) / 1000;
  const reason: PreNote["reason"] = repeat
    ? "repeat-signal"
    : best === 0 && covered === 0
      ? "no-match"
      : fresh === 0
        ? "already-held"
        : score < options.threshold
          ? "below-threshold"
          : "suggest";
  const metadata: PreNote["metadata"] = "turn-catalogue";
  return {
    ...base,
    gate: plan.gate,
    gateReason: plan.gateReason,
    priorSuccesses: plan.priorSuccesses,
    signal: repeat ? "repeat" : "new",
    fresh,
    covered,
    base: best,
    score,
    suggest: reason === "suggest",
    reason,
    metadata,
  };
}

/**
 * What the ordinary search then did, recorded beside the judgement.
 *
 * This half is allowed to look at the hits because it is the verification, not the prediction.
 */
export function postcheck(plan: WakePlan, hits: readonly WakeHit[], skipped = false, taskId = ""): PostNote {
  const added: string[] = [];
  let repeated = 0;
  let self = 0;
  let unproven = 0;
  for (const hit of hits) {
    const id = `${hit.id}@v${hit.version}`;
    if (plan.prior.held.has(id)) repeated += 1;
    // A note this request wrote and then recalled is its own words coming back: it must not count as
    // new evidence, and so it must never open the gate. A note that does not say who wrote it is not
    // counted either — an unproven success is not a success.
    else if (taskId && hit.source === taskId) self += 1;
    else if (!hit.source) unproven += 1;
    else added.push(id);
  }
  const match = skipped ? "none" : matchKind(plan.query, hits);
  const verdict: PostNote["verdict"] = skipped
    ? "skipped"
    : added.length > 0
      ? "new-evidence"
      : hits.length > 0
        ? "reuse"
        : "no-match";
  // A hit that only repeats what this request wrote is a reuse, not a finding.
  return { hits: hits.length, added: added.length, repeated, self, unproven, match, verdict, newIds: added.slice(0, 8) };
}

/** How the stage's words met the notes it received — verification only. */
export function matchKind(query: string, hits: readonly WakeHit[]): PostNote["match"] {
  if (!hits.length) return "none";
  const lower = query.toLowerCase();
  for (const hit of hits) {
    const alias = String(hit.key ?? "").trim().toLowerCase();
    if (alias.length >= 2 && lower.includes(alias)) return "alias";
  }
  const qt = new Set(terms(query));
  for (const hit of hits) {
    for (const term of terms(`${hit.key} ${hit.subject} ${hit.text}`)) {
      if (qt.has(term)) return "term";
    }
  }
  return "none";
}
