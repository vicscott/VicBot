import { allSpans, traceById, traces, type SpanRow } from "./trace";

/**
 * The measurement, computed from the trace rows rather than from counters.
 *
 * Two rules shape every number here.
 *
 * 1. **A stage is a real observation or it is absent.** "First answer" is the first answer a person could
 *    read, not the moment the work was queued; "model requests" is what an adapter told us, not the number
 *    of runs. When an adapter cannot say, the value is `unknown` — never the run count, never an estimate.
 * 2. **A fake adapter is not a model.** The `null` harness produced the reply in the fixture world, and
 *    counting it as a model call would make the L0 claim ("zero model calls") untestable by construction.
 */

export interface StageStats {
  n: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export interface TraceReport {
  sample: { traces: number; spans: number; window: string };
  stages: Record<string, StageStats>;
  model: {
    /** Spans from a harness that is a real model. */
    realRuns: number;
    /** Spans from the null/fake adapter. Never counted as model calls. */
    fakeRuns: number;
    /** Real runs whose adapter reported at least one request. */
    observable: number;
    /** Real runs whose adapter could not say. The report says "unknown" for these. */
    unknown: number;
    /** Sum of observed requests, or null when nothing observable was seen. */
    requests: number | null;
    /**
     * Tokens and cost, with their coverage.
     *
     * A total is only a total over the runs that reported one. The report used to add null as zero, so a
     * run whose adapter never mentioned cost was counted as free — an unknown turned into a measurement.
     * Now the sum is null when nothing reported, and the counts beside it say how much of the sample it
     * covers, so "12.5 (3/4 reported)" can be read and "0" cannot be mistaken for it.
     */
    tokens: number | null;
    tokensReported: number;
    tokensUnknown: number;
    cost: number | null;
    costReported: number;
    costUnknown: number;
  };
  /** Harness runs: asked to start, actually started, and failed before producing anything. */
  runs: { attempted: number; started: number; startFailed: number };
  /**
   * Per execution path, the same three questions, because "L0 is free" is a comparison and a comparison
   * needs both sides. The previous report counted only L0, so a world where *nothing* reached retrieval
   * produced the same clean-looking zeros as a world where L0 was isolated — the number could not fail.
   * L2 now has to show its retrievals for L0's zero to mean anything.
   */
  paths: Record<string, { traces: number; withModel: number; withRun: number; withRetrieval: number }>;
  outcomes: Record<string, number>;
}

function percentiles(sample: readonly number[]): StageStats {
  const sorted = [...sample].sort((a, b) => a - b);
  const at = (p: number): number | null => {
    if (!sorted.length) return null;
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Math.round(sorted[index]! * 100) / 100;
  };
  return { n: sorted.length, p50: at(50), p95: at(95), p99: at(99), max: sorted.length ? Math.round(sorted[sorted.length - 1]! * 100) / 100 : null };
}

/**
 * One report over the traces in the window.
 *
 * `window` is advisory: a caller that wants "this eval run" passes a trace id prefix or a start time, and
 * the sample count is printed beside every percentile so a number is never read without its n.
 */
export function traceReport(options: { limit?: number; since?: number } = {}): TraceReport {
  const rows = traces(options.limit ?? 2000).filter((row) => (options.since ? row.receivedAt >= options.since : true));
  const ids = new Set(rows.map((row) => row.traceId));
  const spans = allSpans(20000).filter((span) => ids.has(span.traceId));
  const byTrace = new Map<string, SpanRow[]>();
  for (const span of spans) {
    const list = byTrace.get(span.traceId) ?? [];
    list.push(span);
    byTrace.set(span.traceId, list);
  }

  const stages: Record<string, number[]> = { queued: [], attemptIssued: [], runAttempted: [], runStarted: [], firstModelRequest: [], firstUsage: [], firstRetrieval: [], firstTool: [], firstAnswer: [], visible: [], painted: [], ended: [] };
  const runs = { attempted: 0, started: 0, startFailed: 0 };
  const model = { realRuns: 0, fakeRuns: 0, observable: 0, unknown: 0, requests: 0, tokens: 0, cost: 0 };
  let sawRequests = false;
  let tokensReported = 0;
  let tokensUnknown = 0;
  let costReported = 0;
  let costUnknown = 0;
  /** Runs are counted by identity: a batch of messages shares one run, so its spans must not add up. */
  const seenRuns = new Set<string>();
  const paths: TraceReport["paths"] = {};
  const outcomes: Record<string, number> = {};

  for (const row of rows) {
    const traceSpans = byTrace.get(row.traceId) ?? [];
    const firstOf = (kind: string, keep: (span: SpanRow) => boolean = () => true) =>
      traceSpans.filter((span) => span.kind === kind && keep(span)).map((span) => span.startedAt).sort((a, b) => a - b)[0] ?? null;
    const push = (name: string, at: number | null) => {
      if (at !== null) stages[name]!.push(Math.max(0, at - row.receivedAt));
    };
    push("queued", row.enqueueAt);
    push("attemptIssued", firstOf("attempt"));
    const firstRun = (pick: (span: SpanRow) => number | null) =>
      traceSpans
        .filter((span) => span.kind === "run" && span.charged)
        .map(pick)
        .filter((at): at is number => at !== null)
        .sort((a, b) => a - b)[0] ?? null;
    push("runAttempted", firstRun((span) => span.startedAt));
    // When the harness was first seen alive — not when we asked it to start, which is the line above.
    push("runStarted", firstRun((span) => span.startAt));
    // Only a request an adapter reported as *starting*. A usage event is a completion, so it cannot stand
    // in for this number; it is reported as its own stage below.
    push(
      "firstModelRequest",
      traceSpans
        .filter((span) => span.kind === "model" && span.charged && span.real)
        .map((span) => span.requestStartAt)
        .filter((at): at is number => at !== null)
        .sort((a, b) => a - b)[0] ?? null,
    );
    push(
      "firstUsage",
      traceSpans
        .filter((span) => span.kind === "model" && span.charged && span.real)
        .map((span) => span.startedAt)
        .sort((a, b) => a - b)[0] ?? null,
    );
    push("firstRetrieval", firstOf("retrieval"));
    push("firstTool", firstOf("tool"));
    push("firstAnswer", row.answerAt);
    push("visible", row.visibleAt);
    push("painted", row.paintedAt);
    push("ended", row.endedAt);

    for (const span of traceSpans.filter((entry) => entry.kind === "run")) {
      const runId = span.runId ?? span.spanId;
      if (seenRuns.has(runId)) continue;
      seenRuns.add(runId);
      runs.attempted += 1;
      if (span.started) runs.started += 1;
      else if (span.status === "start-failed") runs.startFailed += 1;
    }

    for (const span of traceSpans.filter((entry) => entry.kind === "model" && entry.charged)) {
      if (span.real) {
        model.realRuns += 1;
        if (span.modelRequests === null) model.unknown += 1;
        else {
          model.observable += 1;
          model.requests += span.modelRequests;
          sawRequests = true;
        }
        // Undefined is not zero. A run that said nothing about tokens is counted as unknown, and the
        // total stays the sum of the reports rather than a sum over a sample that quietly grew.
        if (span.tokens === null) tokensUnknown += 1;
        else {
          tokensReported += 1;
          model.tokens += span.tokens;
        }
        if (span.cost === null) costUnknown += 1;
        else {
          costReported += 1;
          model.cost += span.cost;
        }
      } else {
        model.fakeRuns += 1;
      }
    }

    const path = row.path;
    if (path) {
      const entry = (paths[path] ??= { traces: 0, withModel: 0, withRun: 0, withRetrieval: 0 });
      entry.traces += 1;
      if (traceSpans.some((span) => span.kind === "model" && span.real)) entry.withModel += 1;
      if (traceSpans.some((span) => span.kind === "run")) entry.withRun += 1;
      if (traceSpans.some((span) => span.kind === "retrieval")) entry.withRetrieval += 1;
    }
    const status = row.status ?? "open";
    outcomes[status] = (outcomes[status] ?? 0) + 1;
  }

  return {
    sample: { traces: rows.length, spans: spans.length, window: options.since ? `since ${new Date(options.since).toISOString()}` : "all recorded traces" },
    stages: Object.fromEntries(Object.entries(stages).map(([name, sample]) => [name, percentiles(sample)])),
    runs,
    model: {
      ...model,
      // No observable request at all is "unknown", not zero: a real adapter that never says how many calls
      // it made has not told us that it made none.
      requests: sawRequests ? model.requests : null,
      tokens: tokensReported ? model.tokens : null,
      tokensReported,
      tokensUnknown,
      cost: costReported ? Math.round(model.cost * 1e6) / 1e6 : null,
      costReported,
      costUnknown,
    },
    paths,
    outcomes,
  };
}

/** A one-page rendering, for the eval note and for `vic trace`. */
export function renderTraceReport(report: TraceReport): string {
  const line = (name: string, s: StageStats) => `| ${name} | ${s.n} | ${s.p50 ?? "—"} | ${s.p95 ?? "—"} | ${s.p99 ?? "—"} | ${s.max ?? "—"} |`;
  const model = report.model;
  const requests =
    model.realRuns === 0
      ? "not applicable (no real adapter ran; the null fixture is not a model)"
      : model.requests === null
        ? `unknown (${model.unknown} real run(s) could not say)`
        : String(model.requests);
  return [
    `# Trace report — ${report.sample.traces} trace(s), ${report.sample.spans} span(s) (${report.sample.window})`,
    "",
    "| Stage (ms from receipt) | n | P50 | P95 | P99 | max |",
    "|---|---|---|---|---|---|",
    ...Object.entries(report.stages).map(([name, stats]) => line(name, stats)),
    "",
    `Model requests: ${requests}. Real runs: ${model.realRuns} (${model.observable} observable, ${model.unknown} unknown). Fake/null runs: ${model.fakeRuns} — not counted as model calls.`,
    `Harness runs: ${report.runs.attempted} attempted, ${report.runs.started} started, ${report.runs.startFailed} failed to start.`,
    model.realRuns === 0
      ? "Tokens and cost: not applicable (no real adapter ran)."
      : `Tokens: ${model.tokens === null ? "unknown" : model.tokens} (${model.tokensReported} reported, ${model.tokensUnknown} unknown). Cost: ${model.cost === null ? "unknown" : model.cost} (${model.costReported} reported, ${model.costUnknown} unknown — an unreported cost is not free).`,
    ...(Object.keys(report.paths).length
      ? [
          "",
          "| Path | traces | with a run | with a retrieval | with a real model request |",
          "|---|---|---|---|---|",
          ...Object.entries(report.paths)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([path, p]) => `| ${path} | ${p.traces} | ${p.withRun} | ${p.withRetrieval} | ${p.withModel} |`),
          "",
        ]
      : []),
    `Outcomes: ${Object.entries(report.outcomes).map(([status, n]) => `${status}=${n}`).join(", ") || "none"}.`,
  ].join("\n");
}

/** Whether a trace recorded its own L0 promises. Used by the tests and the acceptance report. */
export function l0IsClean(traceId: string): boolean {
  const trace = traceById(traceId);
  if (!trace) return false;
  const spans = allSpans(20000).filter((span) => span.traceId === traceId);
  return !spans.some((span) => span.kind === "run" || span.kind === "retrieval" || (span.kind === "model" && span.real));
}
