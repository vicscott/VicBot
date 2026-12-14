import type { Record as CaseRecord } from "./record";
import type { Scored } from "./score";

/**
 * Turning records into numbers, without inventing any.
 *
 * Three rules run through this file. A statistic is computed only from cases that reached a final state,
 * and a percentile always carries its `n` — with a dozen samples a P99 is the maximum, and saying so is
 * part of the number. A launch is a spawned adapter, not a run row: a refused admission writes a row and
 * never starts one. And a wait is reported as a wait, never as a finished task.
 */

export interface Percentiles {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

/** Nearest-rank percentiles; the smallest value whose rank covers the percentile. */
export function percentiles(values: number[]): Percentiles | null {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const at = (p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.at(-1)! };
}

export interface GroupSummary {
  group: string;
  cases: number;
  passed: number;
  failed: number;
  incomplete: number;
  tasks: number;
  subtasks: number;
  runs: number;
  launchedRuns: number;
  refusedRuns: number;
  /** Distinct refusal sentences, keyed by task and reason: one refusal re-checked at three gates is one. */
  permitRefusals: number;
  runsWithOneSpan: number;
  runsChargedOnce: number;
  runsWithoutSpan: number;
  waitingChild: number;
  handoffs: number;
  delegated: number;
  duplicateRuns: number;
  cancelled: number;
  blocked: number;
  /**
   * The request's trace, by what it recorded. `attributed` follows the M14 rule — an answer is a row —
   * and `replyRow` counts the rows the person could read. They are separate numbers because a case can
   * have a reply and still leave its request unattributed.
   */
  requests: {
    attributed: number;
    /** Of the attributed requests: the task finished done, or it came to rest blocked. A block is a
     *  reply the person reads, and it is not a success; the report keeps them apart. */
    attributedDone: number;
    attributedBlocked: number;
    replyRow: number;
    unattributedDone: number;
    superseded: number;
    cancelled: number;
    blocked: number;
    open: number;
    noTrace: number;
  };
  toolCalls: number;
  declaredToolCalls: number;
  /**
   * What reached a prompt, in two measures that are not interchangeable. `withEveryEvidence` counts
   * prompts naming every frozen id; `withAnyBody` counts prompts containing at least one source's first
   * paragraph; `withEveryBody` counts prompts containing all of them. The first is a numbering check, the
   * others are a content check — and neither says a model read anything.
   */
  evidenceInPrompts: { prompts: number; withEveryEvidence: number; withAnyBody: number; withEveryBody: number; bodyHits: number };
  /** Content coverage over the answers, computed from the frozen script — labelled SIMULATED in reports. */
  coverage: { required: number; cited: number; forbiddenCited: number };
  accessibleSources: number;
  accessibleMatches: number;
  wallMs: Percentiles | null;
  runMs: Percentiles | null;
}

/** One summary per group. `evidence` is the frozen evidence set for each case. */
export function summarise(
  group: string,
  pairs: { record: CaseRecord; scored: Scored }[],
  evidence: Record<string, string[]> = {},
  frozen: Record<string, { digest: string; body: string }> = {},
): GroupSummary {
  const records = pairs.map((pair) => pair.record);
  const tasks = records.flatMap((record) => record.tasks);
  const runs = records.flatMap((record) => record.runs);
  // A piece of work run twice is the same part or purpose started again. Deduped by run id, so a
  // mirrored charge or a repeated read of the same row cannot inflate the count.
  const seen = new Map<string, number>();
  for (const run of runs) {
    const key = `${run.taskId}/${run.purpose}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  let duplicateRuns = 0;
  for (const count of seen.values()) duplicateRuns += Math.max(0, count - 1);
  let prompts = 0;
  let withEveryEvidence = 0;
  let withAnyBody = 0;
  let withEveryBody = 0;
  let bodyHits = 0;
  for (const record of records) {
    const wanted = (evidence[record.caseId] ?? []).filter((id) => !!frozen[id]);
    if (!wanted.length) continue;
    for (const prompt of record.prompts) {
      prompts += 1;
      if (wanted.every((id) => prompt.evidence.includes(id))) withEveryEvidence += 1;
      // `prompt.bodies` holds the ids whose first paragraph was found. Comparing it with paragraph text —
      // which this line used to do — can only ever be false, and reported zero for every group while the
      // record contained twelve hits.
      const hits = wanted.filter((id) => prompt.bodies.includes(id));
      bodyHits += hits.length;
      if (hits.length) withAnyBody += 1;
      if (hits.length === wanted.length) withEveryBody += 1;
    }
  }
  const refusals = new Set<string>();
  for (const record of records) {
    for (const permit of record.permits) if (permit.action === "refused") refusals.add(`${record.caseId}/${permit.taskId}/${permit.reason}`);
  }
  const accessible = records.flatMap((record) => record.accessible);
  const matches = accessible.filter((entry) => frozen[entry.id] && entry.digest === frozen[entry.id]!.digest).length;
  return {
    group,
    cases: records.length,
    passed: pairs.filter((pair) => pair.scored.ok).length,
    failed: pairs.filter((pair) => !pair.scored.ok && !isIncomplete(pair)).length,
    incomplete: pairs.filter((pair) => isIncomplete(pair)).length,
    tasks: tasks.length,
    subtasks: records.reduce((sum, record) => sum + Math.max(0, record.tasks.length - (record.root ? 1 : 0)), 0),
    runs: runs.length,
    launchedRuns: runs.filter((run) => run.launched).length,
    refusedRuns: runs.filter((run) => !run.launched).length,
    permitRefusals: refusals.size,
    runsWithOneSpan: runs.filter((run) => run.spans.filter((span) => span.kind === "run").length === 1).length,
    runsChargedOnce: runs.filter((run) => run.spans.filter((span) => span.kind === "run" && span.charged).length === 1).length,
    // A refused run never reaches the harness, so it has no span by design; only a launched run can be
    // missing one.
    runsWithoutSpan: runs.filter((run) => run.launched && !run.spans.some((span) => span.kind === "run")).length,
    waitingChild: tasks.filter((task) => task.status === "waiting_child").length,
    handoffs: records.reduce((sum, record) => sum + Math.max(0, record.tasks.length - 1), 0),
    delegated: records.reduce((sum, record) => sum + record.permits.filter((permit) => permit.action === "delegated").length, 0),
    duplicateRuns,
    cancelled: tasks.filter((task) => task.status === "cancelled").length,
    blocked: tasks.filter((task) => task.status === "blocked").length,
    requests: {
      attributed: records.filter((record) => record.trace !== null && record.trace.answerRow !== null).length,
      attributedDone: records.filter((record) => record.trace !== null && record.trace.answerRow !== null && record.root?.status === "done").length,
      attributedBlocked: records.filter((record) => record.trace !== null && record.trace.answerRow !== null && record.root?.status !== "done").length,
      replyRow: records.filter((record) => record.answer !== null).length,
      unattributedDone: records.filter((record) => record.trace !== null && record.trace.answerRow === null && record.trace.status === "done").length,
      superseded: records.filter((record) => record.trace?.status === "superseded").length,
      cancelled: records.filter((record) => record.trace?.status === "cancelled").length,
      blocked: records.filter((record) => record.trace?.status === "blocked").length,
      open: records.filter((record) => record.trace !== null && record.trace.status === null).length,
      noTrace: records.filter((record) => record.trace === null).length,
    },
    toolCalls: records.reduce((sum, record) => sum + record.spend.toolCalls, 0),
    declaredToolCalls: records.reduce((sum, record) => sum + record.spend.declaredToolCalls, 0),
    evidenceInPrompts: { prompts, withEveryEvidence, withAnyBody, withEveryBody, bodyHits },
    coverage: {
      required: pairs.reduce((sum, pair) => sum + pair.scored.coverage.required.length, 0),
      cited: pairs.reduce((sum, pair) => sum + pair.scored.coverage.cited.length, 0),
      forbiddenCited: pairs.reduce((sum, pair) => sum + pair.scored.coverage.forbiddenCited.length, 0),
    },
    accessibleSources: accessible.length,
    accessibleMatches: matches,
    wallMs: percentiles(records.map((record) => record.wallMs)),
    runMs: percentiles(runs.map((run) => run.ms).filter((ms): ms is number => ms !== null)),
  };
}

export function isIncomplete(pair: { record: CaseRecord; scored: Scored }): boolean {
  return pair.scored.checks.some((check) => check.name === "terminal" && !check.ok);
}
