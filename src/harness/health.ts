/**
 * In-memory startup health for installed harnesses. A harness that repeatedly fails to start is
 * paused for new work with a bounded backoff; the first meaningful event of a run clears the
 * record. Nothing is persisted: a daemon restart re-probes every harness, and an explicit reload
 * clears this state. Only infrastructure failures belong here, never a task-level verdict, budget
 * stop or cancellation.
 *
 * Entries are keyed by the installed adapter object, not by manifest id. A reload leaves in-flight
 * tasks on their captured adapter; keying by id would let that old adapter fail or succeed after
 * the reload and poison the freshly installed harness with the same id.
 */
export type HarnessHealthState = "ok" | "degraded" | "blocked" | "trial";

export interface HarnessHealthInfo {
  state: HarnessHealthState;
  /** Consecutive start failures since the last successful start. */
  failures: number;
  /** Last start problem, clipped for display. */
  problem: string | null;
  /** Epoch milliseconds when a blocked harness may be tried again; null unless blocked. */
  retryAt: number | null;
  /** Milliseconds until retryAt; zero unless blocked. */
  retryInMs: number;
  lastFailureAt: number | null;
}

/** Consecutive start failures before a harness is paused. */
export const START_FAILURE_THRESHOLD = 3;
/** First pause. Each pause after another failed trial doubles, up to the cap. */
export const START_COOLDOWN_MS = 30_000;
export const START_COOLDOWN_MAX_MS = 10 * 60_000;
const MAX_PROBLEM_CHARS = 300;

interface Entry {
  failures: number;
  blockedUntil: number;
  /** Duration of the next pause, doubled after each failed trial. */
  cooldownMs: number;
  problem: string;
  lastFailureAt: number;
}

let entries = new WeakMap<object, Entry>();

function snippet(problem: string): string {
  const text = problem
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (text || "the harness did not start").slice(0, MAX_PROBLEM_CHARS);
}

/** Records one infrastructure start failure; at the threshold this incarnation is paused. */
export function recordStartFailure(incarnation: object, problem: string, now = Date.now()): void {
  const previous = entries.get(incarnation);
  const failures = (previous?.failures ?? 0) + 1;
  if (previous && previous.blockedUntil > now) {
    // Runs selected before the pause can fail during it. They count, but they are not trials:
    // they must not extend the pause or advance the backoff.
    entries.set(incarnation, { ...previous, failures, problem: snippet(problem), lastFailureAt: now });
    return;
  }
  const cooldownMs = previous?.cooldownMs ?? START_COOLDOWN_MS;
  const blockedUntil = failures >= START_FAILURE_THRESHOLD ? now + cooldownMs : 0;
  entries.set(incarnation, {
    failures,
    blockedUntil,
    // A failed trial after a completed pause waits twice as long before the next one.
    cooldownMs: blockedUntil ? Math.min(cooldownMs * 2, START_COOLDOWN_MAX_MS) : cooldownMs,
    problem: snippet(problem),
    lastFailureAt: now,
  });
}

/** A harness produced a meaningful event; this incarnation is healthy again. */
export function recordStartSuccess(incarnation: object): void {
  entries.delete(incarnation);
}

export function harnessHealth(incarnation: object | null | undefined, now = Date.now()): HarnessHealthInfo {
  const entry = incarnation ? entries.get(incarnation) : undefined;
  if (!entry || entry.failures === 0) {
    return { state: "ok", failures: 0, problem: null, retryAt: null, retryInMs: 0, lastFailureAt: null };
  }
  const base = { failures: entry.failures, problem: entry.problem, lastFailureAt: entry.lastFailureAt };
  if (entry.blockedUntil > now) {
    return { ...base, state: "blocked", retryAt: entry.blockedUntil, retryInMs: entry.blockedUntil - now };
  }
  if (entry.blockedUntil > 0) {
    // The cooldown elapsed: one trial is allowed, and a failure pauses it again.
    return { ...base, state: "trial", retryAt: null, retryInMs: 0 };
  }
  return { ...base, state: "degraded", retryAt: null, retryInMs: 0 };
}

/** Clears every entry after a successful reload or a test reset. */
export function resetHarnessHealth(): void {
  entries = new WeakMap();
}
