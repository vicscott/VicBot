import { accessSync, constants, statSync } from "node:fs";
import { db } from "../store";
import { recordStartFailure, recordStartSuccess } from "../harness/health";
import type { HarnessPolicy, HarnessRun, RunSpec } from "../harness/types";
import type { Installed } from "../harness/registry";
import type { Run, Session, Task, Usage } from "../types";
import { interrupted, live } from "./live";
import { LoopGuard } from "./loopguard";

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
}

export const LEASE_MS = 120_000;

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
  const out: Executed = { final: null, toolCalls: 0, usage, usageEvents: 0, usageIssues: [], usageCostReported: false, minutes: 0, limit: null, trip: null, exitCode: null, spawnError: null };
  // A cancel can land while verification is fetching pages, when no harness handle exists to mark
  // in `interrupted`. The durable status is the authority in that window.
  const cancelledNow = (): boolean => interrupted.has(task.id) || store.task(task.id)?.status === "cancelled";
  let produced = false;
  let startProblem: string | null = null;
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
    return out;
  }
  live.set(task.id, handle);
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
        const read = cleanUsage(ev);
        for (const issue of read.issues) if (!out.usageIssues.includes(issue)) out.usageIssues.push(issue);
        usage.input += read.usage.input;
        usage.output += read.usage.output;
        usage.cacheRead += read.usage.cacheRead;
        usage.cost += read.usage.cost;
        out.usageCostReported = out.usageEvents === 1 ? read.costKnown : out.usageCostReported && read.costKnown;
        // The raw transcript keeps only the accepted values; the run record carries the issue list.
        recorded = { kind: "usage", ...read.usage, costReported: read.costKnown, ...(ev.model ? { model: ev.model } : {}) };
        if (ev.model) run.model = ev.model;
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
        out.toolCalls += 1;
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
  // An abnormal exit before any meaningful event is a start failure, not a task failure. A run
  // stopped on purpose (cancel, budget, loop or time ceiling) is excluded.
  if (!produced && !out.spawnError && !out.limit && !out.trip && !cancelledNow() && out.exitCode !== null && out.exitCode !== 0) {
    recordStartFailure(h, startProblem ?? `exited ${out.exitCode} before producing output`);
  }
  store.putSession({ ...session, usedAt: Date.now() });
  return out;
}
