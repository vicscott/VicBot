import { accessSync, constants, statSync } from "node:fs";
import { db } from "../store";
import { recordStartFailure, recordStartSuccess } from "../harness/health";
import type { HarnessPolicy, HarnessRun, RunSpec } from "../harness/types";
import type { Installed } from "../harness/registry";
import type { Run, Session, Status, Task, Usage } from "../types";
import { interrupted, live } from "./live";
import { LoopGuard } from "./loopguard";
import { noteRun, noteToolCall } from "../continuity/metrics";
import { endSpan, mirrorTracesForAttempt, startSpan } from "../trace";
import { attemptById, endAttemptById, markRunning, permitFor } from "./attempt";

export interface Executed {
  final: string | null;
  toolCalls: number;
  usage: Usage;
  /** Usage messages received. Zero means the harness reported nothing, not that the run was free. */
  usageEvents: number;
  /** Reported values rejected as invalid; the totals include only accepted values. */
  usageIssues: string[];
  /** True only when every usage message carried a usable dollar cost. */
  usageCostReported: boolean;
  minutes: number;
  limit: { reason: "budget" | "cost" | "time" | "usage" | "auth" | "quota"; text: string } | null;
  trip: string | null;
  exitCode: number | null;
  spawnError: string | null;
  /**
   * Why the permission ended, when it did.
   *
   * Not a failure and not a ceiling: a run whose authorisation was revoked, whose parent was
   * cancelled or whose instance was closed leaves the work unpublished. What it actually spent stays
   * in `usage` and `toolCalls`, because a stopped run is not a free one.
   */
  refused: string | null;
  /** What the task should become when the refusal ends the run; null leaves the status to the caller. */
  refusedStatus: Status | null;
}

export const LEASE_MS = 120_000;

/**
 * Whether a harness is a real model or a stand-in.
 *
 * The `null` adapter answers with a canned reply, and counting its replies as model calls would make the
 * L0 claim ("no model call") untestable by construction. A manifest marked `test: true` is the same kind
 * of thing for a freshly written adapter.
 */
export function fakeAdapter(installed: Installed): boolean {
  return installed.manifest.id === "null" || installed.manifest.test === true;
}

/** A provider refusing the credentials. Retrying the same run repeats the refusal. */
const AUTH_ERROR = /\b(?:401|403)\b|permission_error|authentication_error|invalid[ _-]?api[ _-]?key|unauthori[sz]ed|api key/i;

/** A provider billing/quota exhaustion error (HTTP 402, budget/allowance exhausted). */
const QUOTA_ERROR =
  /(?:^|\b(?:http|status)\s*)402\b|\b402\s*(?:payment|error|:|mistral)|payment required|api budget exhausted|insufficient[_ ]quota|quota exceeded|out of (?:its|your) allowance|credit balance is too low|billing[_ ]hard[_ ]limit/i;

export function isAuthError(text: string): boolean {
  return AUTH_ERROR.test(text);
}

export function isQuotaError(text: string): boolean {
  return QUOTA_ERROR.test(text);
}
/** A single usage message is a delta. These caps reject poison without guessing at a real bill. */
export const USAGE_MAX_TOKENS = 50_000_000;
export const USAGE_MAX_COST = 10_000;

/**
 * A usage message must be a delta of finite, non-negative numbers. Malformed values are rejected to
 * zero and named; valid fields survive. A missing cost is not an issue: it means "not reported", and
 * `costKnown` stays false so zero cannot be mistaken for free work. An invalid report stops the run
 * before a rejected dollar amount could slip past the cost ceiling.
 */
export function cleanUsage(raw: { input?: unknown; output?: unknown; cacheRead?: unknown; cost?: unknown; costReported?: unknown }): { usage: Usage; costKnown: boolean; issues: string[] } {
  const issues: string[] = [];
  const tokens = (value: unknown, label: string): number => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push(`${label} was not a finite number`);
      return 0;
    }
    if (value < 0) {
      issues.push(`${label} was negative`);
      return 0;
    }
    if (value > USAGE_MAX_TOKENS) {
      issues.push(`${label} was implausibly large`);
      return 0;
    }
    return value;
  };
  const input = tokens(raw.input, "input");
  const output = tokens(raw.output, "output");
  const cacheRead = tokens(raw.cacheRead, "cacheRead");
  let cost = 0;
  let costKnown = false;
  if (raw.costReported === false) {
    // Explicitly unavailable dollars (for example codex): tokens still count, cost does not.
  } else if (raw.cost === undefined || raw.cost === null) {
    if (raw.costReported === true) issues.push("cost was marked reported but missing");
  } else if (typeof raw.cost !== "number" || !Number.isFinite(raw.cost)) {
    issues.push("cost was not a finite number");
  } else if (raw.cost < 0) {
    issues.push("cost was negative");
  } else if (raw.cost > USAGE_MAX_COST) {
    issues.push("cost was implausibly large");
  } else {
    cost = raw.cost;
    costKnown = true;
  }
  return { usage: { input, output, cacheRead, cost }, costKnown, issues };
}

/**
 * Owns one harness process: streams its events into the transcript, enforces the run ceilings and the
 * loop guard at every step, and records the native session id.
 */
export async function execute(task: Task, h: Installed, run: Run, spec: RunSpec, policy: HarnessPolicy, session: Session, otherSpent?: () => number): Promise<Executed> {
  const store = db();
  const started = Date.now();
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cost: 0 };
  const out: Executed = { final: null, toolCalls: 0, usage, usageEvents: 0, usageIssues: [], usageCostReported: false, minutes: 0, limit: null, trip: null, exitCode: null, spawnError: null, refused: null, refusedStatus: null };
  // The attempt is issued at the scheduler entry and bound to this run there. The executor does not
  // create one: an executor that can issue its own permission when the old one lapsed has no
  // permission model, and a run that cannot name its attempt is a run nobody can attribute.
  if (!run.attemptId) {
    out.refused = "this run has no execution attempt";
    out.refusedStatus = null;
    store.event(task.id, run.id, { kind: "permit", action: "refused", reason: out.refused });
    return out;
  }
  const attemptId = run.attemptId;
  // Before the harness exists. A queued turn can outlive its permission, and starting a process for
  // work that may no longer run is the expensive half of getting this wrong. The check names the
  // attempt: a permission issued for a newer try is not this run's to borrow.
  const before = permitFor(task, { attemptId });
  if (!before.ok) {
    out.refused = before.reason;
    out.refusedStatus = before.status;
    store.event(task.id, run.id, { kind: "permit", action: "refused", attemptId, reason: before.reason });
    return out;
  }
  // A cancel can land while verification is fetching pages, when no harness handle exists to mark
  // in `interrupted`. The durable status is the authority in that window.
  const cancelledNow = (): boolean => interrupted.has(task.id) || store.task(task.id)?.status === "cancelled";
  let produced = false;
  /** When the harness was first observed alive. The attempt to start is a different moment. */
  let startedAt: number | null = null;
  /** When the first usage arrived: a completion time, kept apart from any request start. */
  let firstUsageAt: number | null = null;
  let startProblem: string | null = null;
  // The boundary: a harness is about to run. Counters live here rather than in the caller that decided
  // to run it, so a queued or blocked run cannot report a model call it never made.
  noteRun(task.role === "triage" ? "triage" : "worker");
  // The two boundaries an adapter can actually be observed at: a run and its tools. A model request is a
  // third, and it exists only if the adapter reports one — see the end of this function, where a run that
  // said nothing is recorded as unknown rather than counted as one call.
  // The request that caused this run, from the attempt it was issued for. `traceForTask` would answer
  // with whatever request touched the task most recently, which is a different question.
  const trace = attemptById(attemptId)?.traceId ?? null;
  const realHarness = !fakeAdapter(h);
  // Opened at the attempt to start, not at success: a harness that never answers still cost a spawn, and
  // `started` is what separates "it ran" from "we asked it to". Statuses here are the run's, not the task's.
  const runSpan = trace ? startSpan({ traceId: trace, kind: "run", taskId: task.id, attemptId, runId: run.id, detail: h.manifest.id, started: false }) : null;
  // One execution, possibly several requests. The run's counters are recorded once, on the request that
  // paid for it; every other request consumed by this turn gets the run's identity with charged false, so
  // "which run answered this message" is answerable without billing the same model call twice.
  const mirrorSpans = trace
    ? mirrorTracesForAttempt(attemptId, trace).map((other) =>
        startSpan({ traceId: other, kind: "run", taskId: task.id, attemptId, runId: run.id, detail: h.manifest.id, started: false, charged: false }),
      )
    : [];
  const toolSpans = new Map<string, string>();
  let handle: HarnessRun;
  try {
    handle = h.adapter.spawn(spec);
  } catch (err) {
    out.spawnError = (err as Error).message;
    // A task directory that vanished is not evidence against the harness; only a spawn failure
    // with a usable working directory counts toward the start-failure breaker.
    let cwdOk = true;
    try {
      cwdOk = statSync(spec.cwd).isDirectory();
      if (cwdOk) accessSync(spec.cwd, constants.R_OK | constants.X_OK);
    } catch {
      cwdOk = false;
    }
    if (cwdOk && !cancelledNow()) recordStartFailure(h, `could not start: ${out.spawnError}`);
    store.event(task.id, run.id, { kind: "error", text: `could not start ${h.manifest.id}: ${out.spawnError}` });
    // The run span was opened at the attempt to start, so it has to be closed here too: a harness that
    // never started is a fact about the run, not an absence of one.
    if (runSpan) endSpan(runSpan, { status: "start-failed", real: realHarness, started: false });
    for (const spanId of mirrorSpans) endSpan(spanId, { status: "start-failed", real: realHarness, started: false });
    return out;
  }
  live.set(task.id, handle);
  markRunning(attemptId, run.id);
  const guard = new LoopGuard();
  const timer = setTimeout(() => {
    out.limit = { reason: "time", text: `the run reached its ${policy.maxMinutes} min ceiling` };
    handle.kill();
  }, policy.maxMinutes * 60_000);
  const lease = setInterval(() => store.renewJob(task.id, LEASE_MS), 30_000);
  try {
    for await (const ev of handle.events) {
      // A session, output, tool, source, usage or notice proves the command runs. Errors and an
      // exit alone do not: those are what a broken startup looks like.
      if (!produced && (ev.kind === "session" || ev.kind === "text" || ev.kind === "thinking" || ev.kind === "tool" || ev.kind === "source" || ev.kind === "usage" || ev.kind === "notice")) {
        produced = true;
        startedAt = Date.now();
        // A cancelled task is draining; its last events are not evidence about harness health.
        if (!cancelledNow()) recordStartSuccess(h);
      }
      if (!produced && ev.kind === "error") startProblem = ev.text;
      if (ev.kind === "error" && !out.limit && isAuthError(ev.text)) {
        out.limit = { reason: "auth", text: `the model provider rejected the credentials: ${ev.text.replace(/\s+/g, " ").slice(0, 300)}` };
        handle.kill();
      } else if (ev.kind === "error" && !out.limit && isQuotaError(ev.text)) {
        out.limit = { reason: "quota", text: `the model provider reported exhausted quota or budget: ${ev.text.replace(/\s+/g, " ").slice(0, 300)}` };
        handle.kill();
      }
      let recorded = ev;
      let stop = false;
      if (ev.kind === "session" && ev.id !== session.nativeId) {
        session.nativeId = ev.id;
        store.putSession({ ...session, state: "live", usedAt: Date.now() });
      }
      if (ev.kind === "text" && ev.text.trim()) out.final = ev.text;
      if (ev.kind === "exit") out.exitCode = ev.code;
      if (ev.kind === "usage") {
        out.usageEvents += 1;
        if (firstUsageAt === null) firstUsageAt = Date.now();
        const read = cleanUsage(ev);
        for (const issue of read.issues) if (!out.usageIssues.includes(issue)) out.usageIssues.push(issue);
        usage.input += read.usage.input;
        usage.output += read.usage.output;
        usage.cacheRead += read.usage.cacheRead;
        usage.cost += read.usage.cost;
        out.usageCostReported = out.usageEvents === 1 ? read.costKnown : out.usageCostReported && read.costKnown;
        // The raw transcript keeps only the accepted values; the run record carries the issue list.
        recorded = { kind: "usage", ...read.usage, costReported: read.costKnown, ...(ev.model ? { model: ev.model } : {}) };
        if (ev.model && ev.model !== run.model) {
          run.model = ev.model;
          // The model the adapter actually used belongs on the task, not only on the run: a resume
          // key is computed from it, and a transcript assembled for one model must not be resumed by
          // another. Reading the task here keeps the write to the one place that learns the truth.
          const current = store.task(task.id);
          if (current && current.meta.model !== ev.model) store.patchTask(task.id, { meta: { ...current.meta, model: ev.model } });
        }
        if (read.issues.length) {
          out.limit = { reason: "usage", text: `the harness reported invalid usage (${read.issues.join("; ")}); the run was stopped because spend could not be verified` };
          stop = true;
          handle.kill();
        } else if (usage.cost > policy.maxCost && !out.limit) {
          out.limit = { reason: "cost", text: "the run reached its $" + policy.maxCost.toFixed(2) + " cost ceiling" };
          handle.kill();
        }
        // Persist as the messages arrive: a daemon crash must not turn a charged run into "no usage".
        run.usage = usage;
        run.usageReported = true;
        run.usageEvents = out.usageEvents;
        run.usageIssues = [...out.usageIssues];
        run.usageCostReported = out.usageCostReported;
        store.putRun(run);
      }
      if (ev.kind === "tool" && ev.phase === "start") {
        // The boundary a write can still be stopped at. Our adapters announce a tool before acting;
        // a CLI that acts first is stopped at the first event it does announce, which is why the
        // process is killed here rather than the event being recorded and the run allowed to finish.
        const during = permitFor(store.task(task.id) ?? task, { attemptId });
        if (!during.ok) {
          out.refused = during.reason;
          out.refusedStatus = during.status;
          store.event(task.id, run.id, { kind: "permit", action: "revoked", attemptId, reason: during.reason });
          handle.kill();
          stop = true;
        }
        out.toolCalls += 1;
        noteToolCall();
        if (trace) toolSpans.set(String(ev.id ?? out.toolCalls), startSpan({ traceId: trace, kind: "tool", taskId: task.id, attemptId, runId: run.id, detail: String(ev.name ?? "tool") }));
        // The drawer and the Board read the run row while the run is still going. Keep the count
        // there as it happens instead of waiting for the final putRun, or they show zero for a run
        // that is visibly spending.
        run.toolCalls = out.toolCalls;
        store.putRun(run);
        if (out.toolCalls + (otherSpent?.() ?? 0) > policy.maxToolCalls && !out.limit) {
          out.limit = { reason: "budget", text: `the run used its ${policy.maxToolCalls} tool calls` };
          handle.kill();
        }
      }
      const trip = guard.observe(ev);
      if (trip && !out.trip && !out.limit) {
        out.trip = trip.reason;
        handle.kill();
      }
      store.event(task.id, run.id, recorded);
      if (stop) break;
    }
  } catch (err) {
    store.event(task.id, run.id, { kind: "error", text: `harness stream failed: ${(err as Error).message}` });
  } finally {
    clearTimeout(timer);
    clearInterval(lease);
    live.delete(task.id);
  }
  out.minutes = (Date.now() - started) / 60_000;
  // After the run: a result is not published on the strength of a permission that ended mid-flight.
  if (!out.refused) {
    const after = permitFor(store.task(task.id) ?? task, { attemptId });
    if (!after.ok) {
      out.refused = after.reason;
      out.refusedStatus = after.status;
      store.event(task.id, run.id, { kind: "permit", action: "refused", attemptId, reason: after.reason });
      // The attempt this run belonged to is over; a newer one is not this run's to close.
      endAttemptById(attemptId, "revoked", after.reason);
    }
  }
  // An abnormal exit before any meaningful event is a start failure, not a task failure. A run
  // stopped on purpose (cancel, budget, loop or time ceiling) is excluded.
  if (!produced && !out.spawnError && !out.limit && !out.trip && !out.refused && !cancelledNow() && out.exitCode !== null && out.exitCode !== 0) {
    recordStartFailure(h, startProblem ?? `exited ${out.exitCode} before producing output`);
  }
  store.putSession({ ...session, usedAt: Date.now() });
  // The run and its model request, closed once with what the adapter actually told us.
  //
  // A real adapter that sent usage messages made at least that many requests, so that count is a
  // lower bound and it is recorded as observed. A real adapter that said nothing is `null` — unknown, not
  // zero: a CLI that reports no usage has not told us it made no call. The null/fake adapter is neither:
  // its reply is a fixture, and counting it would make "L0 made no model call" impossible to test.
  // A count of usage messages is a count of requests only when the adapter says so. `per-request` is that
  // promise; without it the number stays unknown, because "one usage event" means a turn for codex and an
  // assistant message for pi, and turning either into a request count is a guess dressed as a measurement.
  const declared = h.manifest.capabilities.usage === "per-request";
  const observable = realHarness && declared && out.usageEvents > 0;
  const runStatus = produced
    ? out.refused
      ? `refused: ${out.refused}`
      : out.limit
        ? `limit: ${out.limit.reason}`
        : "ran"
    : out.spawnError || (out.exitCode !== null && out.exitCode !== 0)
      ? "start-failed"
      : cancelledNow()
        ? "cancelled"
        : "stopped";
  if (runSpan) endSpan(runSpan, { status: runStatus, real: realHarness, started: produced, startAt: startedAt });
  for (const spanId of mirrorSpans) endSpan(spanId, { status: runStatus, real: realHarness, started: produced, startAt: startedAt, modelRequests: null, tokens: null, cost: null });
  for (const spanId of toolSpans.values()) endSpan(spanId, { status: "done", real: realHarness });
  // The model span is written only when there is something to say about model calls: a real adapter that
  // answered, or one that declared a countable promise. A run that never started has no model span at all,
  // and a fake adapter gets a `real: false` record so "L0 made no model call" stays measurable.
  if (trace && (realHarness ? produced : true)) {
    // A usage event says a request *finished*. Its time is recorded as what it is — the first usage —
    // and the request-start column stays empty, because no adapter here reports a start. Writing the
    // completion time as the start reported a 494 ms first request in a run that answered at 141 ms.
    const at = firstUsageAt ?? Date.now();
    const modelSpan = startSpan({ traceId: trace, kind: "model", taskId: task.id, attemptId, runId: run.id, detail: h.manifest.id, now: at });
    endSpan(modelSpan, {
      status: observable ? "observed" : realHarness ? "unknown" : "fixture",
      real: realHarness,
      requestStartAt: null,
      now: at,
      modelRequests: realHarness ? (observable ? out.usageEvents : null) : 0,
      tokens: realHarness && out.usageEvents > 0 ? out.usage.input + out.usage.output + out.usage.cacheRead : null,
      cost: realHarness && out.usageEvents > 0 && out.usageCostReported ? out.usage.cost : null,
    });
  }
  return out;
}
