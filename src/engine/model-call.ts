import { capabilityRequestId } from "../capabilities/registry";
import { managedModel, type Operation } from '../bots/model-manager';
import { piDriver } from "../harness/pi";
import type { RunSpec } from "../harness/types";
import { db, newId } from "../store";
import type { Run, Session, Usage } from "../types";
import { currentAttempt, endAttemptById, mayOpenAttempt, openAttempt, permitFor } from "./attempt";
import { execute, fakeAdapter } from "./execute";
import { chooseHarness, policyFor } from "./policy";
import { sessionDir } from "./session";
import { settleExecution } from "./settlement";
import { admitRun } from "./spend";
import { isStreamBrokenError } from "../harness/stream-errors";
import { stopRun } from "./live";

/**
 * One charged, tool-free model request inside a task's existing permission.
 *
 * This is the shared mechanism behind image recognition and the semantic service: both need a
 * structured answer from a model that has no tools, and both must be admitted by the same budget,
 * attempt, cancellation and settlement rules as every other run. They must not mint a second
 * permission while the turn that asked for them is still running, and they must not turn a failed
 * request into a local guess. Callers validate the answer; this function only returns text.
 */
export type ModelCallReason =
  | "unavailable"
  | "authorization"
  | "cancelled"
  | "budget"
  | "timeout"
  | "auth"
  | "quota"
  | "provider-failed"
  | "stream-broken"
  | "empty-output"
  | "failed";

export interface ModelCall {
  taskId: string;
  /** The request this work belongs to. A capability request id must match the task's current one. */
  requestId: string | null;
  /** Events that may open a new attempt when none is live, as with a normal turn. */
  kinds: string[];
  operation?: Operation;
  purpose: "vision" | "semantics";
  /** Only for a preparation step with one known originating request. */
  traceId?: string | null;
  system: string;
  prompt: string;
  images?: RunSpec["images"];
  /** The actor scope the turn was created with; `notify` may never start a model call. */
  scope?: "full" | "standard" | "notify";
  /** A caller-owned cancellation signal. The run is stopped when it aborts. */
  signal?: AbortSignal;
  /** A hard wall-clock ceiling for this call, independent of the budget's minute ceiling. */
  timeoutMs?: number;
  /** Clamp the harness ceiling. Never raises the admission's own minute share. */
  maxMinutes?: number;
}

export interface ModelCallOutcome {
  ok: boolean;
  text: string | null;
  reason: ModelCallReason | null;
  detail: string | null;
  retryable: boolean;
  runId: string | null;
  model: string | null;
  usage: Usage | null;
}

const unavailable = (detail: string, reason: ModelCallReason = "unavailable", retryable = true): ModelCallOutcome => ({
  ok: false, text: null, reason, detail, retryable, runId: null, model: null, usage: null,
});

function failureReason(reason: "budget" | "cost" | "time" | "usage" | "auth" | "quota" | "busy"): ModelCallReason {
  if (reason === 'busy') return 'unavailable';
  if (reason === "cost" || reason === "budget" || reason === "usage") return "budget";
  if (reason === "time") return "timeout";
  if (reason === "auth") return "auth";
  return "quota";
}

/** A bounded ceiling so a caller's timeout cannot become an unbounded process. */
function boundedTimeout(ms: number | undefined): number | null {
  if (ms === undefined || !Number.isFinite(ms)) return null;
  return Math.max(1_000, Math.min(120_000, Math.floor(ms)));
}

export async function runToolFreeModel(call: ModelCall): Promise<ModelCallOutcome> {
  const store = db();
  const task = store.task(call.taskId);
  if (!task || task.status === "cancelled") return unavailable("the task is no longer available", "unavailable", false);
  if (call.scope === "notify" || task.meta.actorScope === "notify") return unavailable("notify-only work may not call a model", "authorization", false);
  if (capabilityRequestId(task) !== call.requestId) return unavailable("the request this work belongs to has been replaced", "authorization", false);
  if (call.signal?.aborted) return unavailable("the caller cancelled before the call started", "cancelled", false);
  if (piDriver() !== "sdk") return unavailable("the real in-process Pi runtime is not selected", "unavailable", false);
  const { h } = chooseHarness({ route: task.route!, effort: task.effort, role: "worker", designated: task.designated, web: false }, task);
  if (!h || h.manifest.id !== "pi" || fakeAdapter(h)) return unavailable("no real tool-free Pi runtime is available", "unavailable", false);

  // A turn already holds a permission for this task; a preparation run must spend that permission
  // rather than supersede it. Only a standalone call opens and closes its own attempt.
  let attempt = currentAttempt(task.id);
  let owned = false;
  if (!attempt || (attempt.state !== "issued" && attempt.state !== "running")) {
    const allowed = mayOpenAttempt(task, call.kinds);
    if (!allowed.ok) return unavailable(allowed.reason ?? "no execution attempt is open", "authorization", false);
    attempt = openAttempt(task, Date.now(), `${call.purpose}: ${call.kinds.join(",")}`, call.purpose,call.traceId);
    owned = true;
  }
  const live = store.task(task.id) ?? task;
  const permit = permitFor(live, { attemptId: attempt.attemptId });
  if (!permit.ok) {
    if (owned) endAttemptById(attempt.attemptId, "failed", permit.reason ?? "permission refused");
    return unavailable(permit.reason ?? "the execution attempt may not run", "authorization", false);
  }

  const choice = managedModel({ taskRole: task.role, serveRole: 'worker', explicit: task.meta.modelRequest, harness: h.manifest },
    call.operation ?? (call.purpose === 'vision' ? 'knowledge.vision' : 'talk.understand'));
  const root = store.task(task.rootId) ?? task;
  const ticket = admitRun(root, "quick", { owner: task.id });
  if (!ticket.reserve) {
    if (owned) endAttemptById(attempt.attemptId, "failed", ticket.detail);
    return unavailable(ticket.detail, "budget", false);
  }
  const policy = policyFor("quick", "read", ticket.reserve, false, "none");
  policy.modelDecision = choice.decision;
  if (call.maxMinutes !== undefined) policy.maxMinutes = Math.min(policy.maxMinutes, Math.max(0.1, call.maxMinutes));
  const now = Date.now();
  const session: Session = { id: newId("s_"), taskId: `${task.id}:${call.purpose}`, nativeId: null, harness: "pi", cwd: task.cwd, state: "live", lostReason: null, createdAt: now, usedAt: now };
  const attemptId = attempt.attemptId;
  const run: Run = {
    id: newId("r_"), taskId: task.id, harness: "pi", sessionId: session.id, purpose: "work", effort: "quick", trust: "read",
    status: "running", outcome: null, initiator: `model-call:${call.purpose}`, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
    reservedCostUsd: ticket.reserve.cost, templateRole: task.role, templateVersion: 1, templateHash: `model-call:${call.purpose}`,
    promptKind: "bundle", verdict: null, verdictSource: null, final: null, startedAt: now, endedAt: null, attemptId,
    modelDecision: choice.decision, effectiveModel: choice.effective?.ref,
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let cancelled = false;
  const stop = () => {
    try { stopRun(task.id); } catch { /* an absent handle is already stopped */ }
  };
  const onAbort = () => {
    cancelled = true;
    stop();
  };
  if (call.signal) call.signal.addEventListener("abort", onAbort, { once: true });
  const timeout = boundedTimeout(call.timeoutMs);
  if (timeout !== null) {
    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeout);
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  let success = false;
  try {
    store.putRun(run);
    ticket.retain(run.id);
    const ex = await execute(task, h, run, {
      runId: run.id, cwd: task.cwd, sessionDir: sessionDir(task, "pi") + `-${call.purpose}`, resume: null,
      images: call.images, model: choice.effective, policy, system: call.system, prompt: call.prompt,
    }, policy, session);
    const final = !ex.refused && !ex.limit && !ex.trip && !ex.streamBroken && ex.exitCode === 0 && ex.final ? ex.final : null;
    success = !!final && !cancelled && !timedOut;
    const outcome = success ? `${call.purpose}-read` : ex.limit ? `${call.purpose}-${ex.limit.reason}` : `${call.purpose}-unavailable`;
    settleExecution({ store, run, root, task, ex: { ...ex, final: null }, outcome, release: ticket.settle });
    const usage = { ...ex.usage };
    if (cancelled) return { ok: false, text: null, reason: 'cancelled', detail: 'the caller cancelled the model call', retryable: false, runId: run.id, model: run.model ?? null, usage };
    if (timedOut) return { ok: false, text: null, reason: "timeout", detail: `the model call exceeded ${timeout} ms`, retryable: true, runId: run.id, model: run.model ?? null, usage };
    if (ex.refused) return { ok: false, text: null, reason: "authorization", detail: ex.refused, retryable: false, runId: run.id, model: run.model ?? null, usage };
    if (ex.limit) return { ok: false, text: null, reason: failureReason(ex.limit.reason), detail: ex.limit.text, retryable: ex.limit.reason === 'time' || ex.limit.reason === 'busy', runId: run.id, model: run.model ?? null, usage };
    const errors = store.recentEvents(task.id, 'error', 20).flatMap(e => e.runId === run.id && e.event.kind === 'error' ? [e.event.text] : []);
    const diagnostic = [ex.trip, ex.spawnError, ...errors].filter(Boolean).join('\n');
    if (!success && /(?:\b503\b|service unavailable|upstream_unavailable)/iu.test(diagnostic)) {
      return {ok:false, text:null, reason:'provider-failed', detail:'The model service was unavailable.', retryable:true, runId:run.id, model:run.model ?? null, usage};
    }
    if (!success && isStreamBrokenError(diagnostic)) {
      return {ok:false, text:null, reason:'stream-broken', detail:'The model response stream was invalid.', retryable:true, runId:run.id, model:run.model ?? null, usage};
    }
    if (ex.trip) {
      const providerFailure = /(?:HTTP\s*)?503|service unavailable|upstream|provider/iu.test(ex.trip);
      return { ok: false, text: null, reason: providerFailure ? "provider-failed" : "failed", detail: ex.trip, retryable: true, runId: run.id, model: run.model ?? null, usage };
    }
    if (ex.spawnError) return { ok: false, text: null, reason: "failed", detail: `the runtime could not start: ${ex.spawnError}`, retryable: true, runId: run.id, model: run.model ?? null, usage };
    if (!final) return { ok: false, text: null, reason: ex.streamBroken ? "stream-broken" : "empty-output", detail: ex.streamBroken ? "the runtime stream ended before a complete answer" : "the runtime returned no answer", retryable: true, runId: run.id, model: run.model ?? null, usage };
    return { ok: true, text: final, reason: null, detail: null, retryable: false, runId: run.id, model: run.model ?? null, usage };
  } catch (err) {
    return { ok: false, text: null, reason: "failed", detail: (err as Error).message || String(err), retryable: false, runId: run.id, model: null, usage: null };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (call.signal) call.signal.removeEventListener("abort", onAbort);
    ticket.release();
    if (owned) endAttemptById(attemptId, success ? "succeeded" : "failed", `model call ${success ? "completed" : "did not complete"}`);
    store.putSession({ ...session, state: "closed", nativeId: null, usedAt: Date.now() });
  }
}
