import { BOUNDS, dailyCapUsd } from "./config";
import { db } from "./store";
import type { DailyCapView, Run, Usage, UsageRoot, UsageRun, UsageTotals, UsageView } from "./types";

/** Bounds a roll-up over a long-lived data directory; the view says when older runs were not scanned. */
export const USAGE_RUN_LIMIT = 20_000;
export const USAGE_TOP_ROOTS = 10;
export const USAGE_RECENT_RUNS = 20;

const BASIS = "Completed runs by their end time; today is the host's local calendar day. Runs in flight are excluded until they end.";

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cost: 0, runs: 0, reportedRuns: 0, unreportedRuns: 0, unknownRuns: 0, partialRuns: 0, costUnknownRuns: 0 };
}

interface RootTotals extends UsageTotals {
  rootId: string;
  lastEndedAt: number;
}

interface EndedRun {
  run: Run;
  rootId: string;
  endedAt: number;
}

/** Legacy rows may contain a value written before validation existed; never let it poison a total. */
function safe(value: unknown): { value: number; bad: boolean } {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return { value: 0, bad: true };
  return { value, bad: false };
}

function reading(run: Run): { usage: Usage; issues: string[]; partial: boolean } {
  const raw = run.usage ?? { input: 0, output: 0, cacheRead: 0, cost: 0 };
  const input = safe(raw.input);
  const output = safe(raw.output);
  const cacheRead = safe(raw.cacheRead);
  const cost = safe(raw.cost);
  const issues = [...(run.usageIssues ?? [])];
  if ((input.bad || output.bad || cacheRead.bad || cost.bad) && !issues.length) issues.push("recorded usage contained invalid values");
  return {
    usage: { input: input.value, output: output.value, cacheRead: cacheRead.value, cost: cost.value },
    issues,
    partial: issues.length > 0,
  };
}

function add(totals: UsageTotals, usage: Usage, reported: Run["usageReported"], partial: boolean, costReported: Run["usageCostReported"]): void {
  totals.runs += 1;
  if (reported === true) totals.reportedRuns += 1;
  else if (reported === false) totals.unreportedRuns += 1;
  else totals.unknownRuns += 1;
  if (partial) totals.partialRuns += 1;
  // A run that reported nothing contributes no numbers. A legacy run contributes its recorded values
  // but is counted as unknown, so it cannot look complete.
  if (reported === false) return;
  totals.input += usage.input;
  totals.output += usage.output;
  totals.cacheRead += usage.cacheRead;
  // Tokens and dollars are separate reports. Codex reports tokens but not dollars; that is a
  // lower-bound cost, not a free run. Legacy rows have no flag, so their recorded dollars are kept
  // and the legacy count warns that completeness is unknown.
  if (costReported === false) totals.costUnknownRuns += 1;
  else totals.cost += usage.cost;
}

function dayStart(now: number): number {
  const local = new Date(now);
  return new Date(local.getFullYear(), local.getMonth(), local.getDate()).getTime();
}

function nextDayStart(now: number): number {
  const local = new Date(now);
  return new Date(local.getFullYear(), local.getMonth(), local.getDate() + 1).getTime();
}

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

/**
 * The host-wide daily spending guard. It is deliberately conservative and independent of any
 * task's budget:
 *
 * - Recorded dollars count when a run ended today and its harness reported a usable dollar cost.
 * - A run that reported no usage, no dollars, partly rejected usage, or was orphaned by a restart
 *   holds the greater of its admitted ceiling and any dollars it did report. A legacy row without
 *   reporting flags is treated the same way. That is a budget hold, not an estimate of the
 *   provider's bill. Without it a cost-silent harness would never consume the guard, and a restart
 *   could erase the day's spend.
 * - A run still in flight holds the greater of its admitted ceiling and its reported dollars. When
 *   it ends, its reported dollars replace the hold, so two runs admitted together cannot each
 *   spend the same remaining allowance.
 * - A capture stopped before the harness started is marked `harnessStarted: false` and holds nothing.
 * - If the day scan hits its row cap, the total cannot be verified. The state is marked `reached`,
 *   `remainingUsd` is zero, and new runs are refused rather than admitted against an incomplete total.
 *
 * The guard can only stop on what VicBot can account for. An unreported final increment, or a
 * provider charging more than the harness reports, can exceed it; this is not a billing control.
 */
export function dailyCapState(now = Date.now(), limit = USAGE_RUN_LIMIT): DailyCapView {
  const { usd, problem } = dailyCapUsd();
  const since = dayStart(now);
  if (usd === null && !problem) {
    return {
      limitUsd: null,
      problem: null,
      spentUsd: 0,
      recordedUsd: 0,
      heldUsd: 0,
      reservedUsd: 0,
      remainingUsd: null,
      reached: false,
      resetsAt: nextDayStart(now),
      costUnknownRuns: 0,
      runningRuns: 0,
      truncated: false,
    };
  }
  const rows = problem ? [] : db().runsForCap(since, Math.max(1, limit));
  let recorded = 0;
  let held = 0;
  let reserved = 0;
  let costUnknownRuns = 0;
  let runningRuns = 0;
  for (const run of rows) {
    // A capture that failed or was cancelled before the harness started never spends money and is
    // not a run. Legacy rows have no flag and are treated as started. If such a row nevertheless
    // reported usage, count it rather than trusting the flag over the record.
    if (run.outcome === "snapshot-failed") continue;
    const read = reading(run);
    if (run.status === "running") {
      runningRuns += 1;
      // A run can report an increment above its admitted ceiling before execute stops it. Never
      // reserve less than dollars it has already reported.
      reserved += Math.max(run.reservedCostUsd ?? BOUNDS[run.effort].cost, read.usage.cost);
      continue;
    }
    if (run.status !== "ended") continue;
    if (run.harnessStarted === false && run.usageReported !== true) {
      // A no-harness marker with dollars attached is contradictory; count the dollars anyway.
      if (read.usage.cost > 0) recorded += read.usage.cost;
      continue;
    }
    // An orphan may have died before its last usage event. Legacy rows predate the reporting flags.
    // Neither can prove its recorded dollars are complete, so both hold their admitted ceiling.
    const hold =
      run.usageReported !== true ||
      run.usageCostReported !== true ||
      read.partial ||
      run.outcome === "orphaned";
    if (hold) {
      held += Math.max(run.reservedCostUsd ?? BOUNDS[run.effort].cost, read.usage.cost);
      costUnknownRuns += 1;
    } else {
      recorded += read.usage.cost;
    }
  }
  recorded = round4(recorded);
  const truncated = rows.length >= Math.max(1, limit);
  const spentUsd = round4(recorded + held + reserved);
  return {
    limitUsd: usd,
    problem,
    spentUsd,
    recordedUsd: recorded,
    heldUsd: round4(held),
    reservedUsd: round4(reserved),
    // A truncated scan proves neither the total nor the headroom; report zero rather than a total
    // that may be missing runs.
    remainingUsd: usd === null ? null : truncated ? 0 : round4(Math.max(0, usd - spentUsd)),
    reached: problem !== null || truncated || (usd !== null && spentUsd >= usd - 0.00005),
    resetsAt: nextDayStart(now),
    costUnknownRuns,
    runningRuns,
    truncated,
  };
}

/**
 * A deliberately read-only roll-up over the run record. It never reads task.cost or root.used.cost,
 * because those overlap: the root's budget is charged for every run under it, while a task's cost is
 * only its own. Each run is counted exactly once, at the root it belonged to.
 */
export function usageView(rootId: string | null = null, limit = USAGE_RUN_LIMIT): UsageView {
  const store = db();
  const now = Date.now();
  const local = new Date(now);
  const daySince = new Date(local.getFullYear(), local.getMonth(), local.getDate()).getTime();
  const totalRuns = store.runCount(rootId);
  const rows = store.runsNewest(Math.max(1, limit), rootId);
  const taskTitles = new Map<string, { title: string; status: string | null }>();
  const titleOf = (id: string): { title: string; status: string | null } => {
    const cached = taskTitles.get(id);
    if (cached) return cached;
    const task = store.task(id);
    const value = { title: task?.title ?? "(removed conversation)", status: task?.status ?? null };
    taskTitles.set(id, value);
    return value;
  };

  const all = emptyTotals();
  const today = emptyTotals();
  const byRoot = new Map<string, RootTotals>();
  const ended: EndedRun[] = [];
  let running = 0;

  for (const { run, rootId: runRoot } of rows) {
    if (run.outcome === "snapshot-failed") continue;
    if (run.status === "running") {
      running += 1;
      continue;
    }
    if (run.status !== "ended") continue;
    // A capture that failed or was cancelled before the harness started is not a harness run.
    // Counting it would add a phantom "unreported" row and make the spend view less honest than the
    // event record. A row that nevertheless reported usage is still counted.
    if (run.harnessStarted === false && run.usageReported !== true) continue;
    const endedAt = run.endedAt ?? run.startedAt;
    const read = reading(run);
    add(all, read.usage, run.usageReported, read.partial, run.usageCostReported);
    if (endedAt >= daySince) add(today, read.usage, run.usageReported, read.partial, run.usageCostReported);
    let bucket = byRoot.get(runRoot);
    if (!bucket) {
      bucket = { rootId: runRoot, lastEndedAt: 0, ...emptyTotals() };
      byRoot.set(runRoot, bucket);
    }
    add(bucket, read.usage, run.usageReported, read.partial, run.usageCostReported);
    bucket.lastEndedAt = Math.max(bucket.lastEndedAt, endedAt);
    ended.push({ run, rootId: runRoot, endedAt });
  }

  const rootRows: UsageRoot[] = [...byRoot.values()]
    .sort((a, b) => b.cost - a.cost || b.lastEndedAt - a.lastEndedAt || a.rootId.localeCompare(b.rootId))
    .slice(0, USAGE_TOP_ROOTS)
    .map((r) => {
      const task = titleOf(r.rootId);
      return {
        rootId: r.rootId,
        title: task.title,
        status: task.status as UsageRoot["status"],
        cost: r.cost,
        input: r.input,
        output: r.output,
        cacheRead: r.cacheRead,
        runs: r.runs,
        unreportedRuns: r.unreportedRuns,
        unknownRuns: r.unknownRuns,
        partialRuns: r.partialRuns,
        costUnknownRuns: r.costUnknownRuns,
        lastEndedAt: r.lastEndedAt,
      };
    });

  const recent: UsageRun[] = ended
    .sort((a, b) => b.endedAt - a.endedAt)
    .slice(0, USAGE_RECENT_RUNS)
    .map(({ run, rootId: runRoot, endedAt }) => {
      const read = reading(run);
      return {
        id: run.id,
        taskId: run.taskId,
        rootId: runRoot,
        title: titleOf(runRoot).title,
        harness: run.harness,
        purpose: run.purpose,
        outcome: run.outcome,
        endedAt,
        usage: read.usage,
        reported: run.usageReported === true ? "reported" : run.usageReported === false ? "none" : "unknown",
        costReported: run.usageCostReported === true ? "reported" : run.usageCostReported === false ? "none" : "unknown",
        partial: read.partial,
        issues: read.issues,
      };
    });

  return {
    asOf: now,
    scope: { rootId, title: rootId ? titleOf(rootId).title : null },
    daySince,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "local time",
    basis: BASIS,
    today,
    allTime: all,
    byRoot: rootRows,
    roots: byRoot.size,
    rootsTruncated: byRoot.size > USAGE_TOP_ROOTS,
    recent,
    running,
    scannedRuns: rows.length,
    runLimit: limit,
    truncated: totalRuns > rows.length,
    cap: dailyCapState(now, limit),
  };
}
