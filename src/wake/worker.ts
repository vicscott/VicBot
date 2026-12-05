import { LIMITS } from "../config";
import { LEASE_MS } from "../engine/execute";
import { charge } from "../engine/budget";
import { wake } from "../engine/loop";
import { planAmendmentHeld } from "../engine/plan-amendment";
import { canAutoResumePaused, resumePausedTask } from "../engine/pause";
import { dailyCapReason, dailyCapSnapshot, releaseAdmissionsFor } from "../engine/spend";
import { db } from "../store";
import { consumeShutdownAbort, resetScanGate } from "../engine/live";
import { settle } from "../engine/settle";
import { logEvent } from "../log";
import type { Task, TaskPause } from "../types";
import { setKicker } from "./kick";
import { parallelPlanReader } from "./queue";

const WORKER = `w-${process.pid}`;
export type Lane = "quick" | "heavy";
export interface LaneCounts {
  quick: number;
  heavy: number;
}

const running = new Map<string, Lane>();
let timer: Timer | null = null;
let scheduled = false;
let stopped = false;

let capNoticeDay = "";
const capNoticed = new Set<string>();

/** Quick user work keeps a reserved slot; reviewers, chairs and self-review are engine work. */
export function laneOf(task: Pick<Task, "effort" | "role" | "meta">): Lane {
  if (task.role === "triage") return "quick";
  const userWork = task.role === "explore" || task.role === "build" || task.role === "operate" || task.role === "chat";
  return task.effort === "quick" && userWork && task.meta.kind !== "self-review" ? "quick" : "heavy";
}

/** Heavy work leaves at least one slot for a future quick task whenever concurrency allows it. */
export function canStartLane(counts: Readonly<LaneCounts>, lane: Lane, concurrency = LIMITS.concurrency): boolean {
  if (counts.quick + counts.heavy >= concurrency) return false;
  return lane === "quick" || counts.heavy < Math.max(1, concurrency - 1);
}

function runningByLane(): LaneCounts {
  const counts: LaneCounts = { quick: 0, heavy: 0 };
  for (const lane of running.values()) counts[lane]++;
  return counts;
}

/** A queued task learns why it is waiting at most once per local day, not once per one-second tick. */
function deferredByDailyCap(store: ReturnType<typeof db>): boolean {
  const now = Date.now();
  const cap = dailyCapSnapshot(now);
  if (!cap.reached) return false;
  const day = new Date(now).toDateString();
  if (day !== capNoticeDay) {
    capNoticeDay = day;
    capNoticed.clear();
  }
  const pause: TaskPause = {
    source: "daily-cap",
    checkpoint: "work",
    reason: dailyCapReason(cap),
    autoResume: true,
    retryAt: cap.resetsAt,
    nextCheckAt: cap.resetsAt,
    resumeEvent: { kind: "start" },
    createdAt: now,
  };
  for (const taskId of store.pendingTasks()) {
    const task = store.task(taskId);
    // Do not overwrite a different pause (a review, a harness, an approval). Only queued work that
    // was waiting for capacity is marked, and the scheduler clears it when the cap recovers.
    if (
      task &&
      task.status === "queued" &&
      (!task.pause || (task.pause.source === "daily-cap" && task.pause.retryAt !== cap.resetsAt))
    ) {
      store.patchTask(taskId, { pause });
    }
    if (capNoticed.has(taskId)) continue;
    capNoticed.add(taskId);
    store.event(taskId, null, { kind: "notice", text: `Waiting for the daily spending guard. ${dailyCapReason(cap)}` });
  }
  return true;
}

/** Remove a daily-cap pause from queued work once the guard has cleared; the normal tick resumes it. */
function clearRecoveredCapPauses(store: ReturnType<typeof db>): void {
  if (dailyCapSnapshot().reached) return;
  for (const task of store.tasksIn(["queued"])) {
    if (task.pause?.source === "daily-cap") store.patchTask(task.id, { pause: null });
  }
}

/**
 * Claims runnable tasks up to the concurrency limit. Independent read-only Chair parts may share
 * their parent's cwd; every other job keeps the old cwd-wide exclusion.
 */
export function tick(): void {
  scheduled = false;
  if (stopped) return;
  const store = db();
  clearRecoveredCapPauses(store);
  resumePausedTasks(store);
  if (deferredByDailyCap(store)) return;
  const pending: { task: Task; lane: Lane }[] = [];
  for (const taskId of store.pendingTasks()) {
    if (running.has(taskId)) continue;
    const task = store.task(taskId);
    if (!task) {
      store.finishInbox(store.claimInbox(taskId).map((e) => e.id));
      continue;
    }
    pending.push({ task, lane: laneOf(task) });
  }
  const ordered = [...pending.filter((p) => p.lane === "quick"), ...pending.filter((p) => p.lane === "heavy")];
  for (const { task, lane } of ordered) {
    if (!canStartLane(runningByLane(), lane)) continue;
    const taskId = task.id;
    if (task.status === "queued" && task.planKey && task.parentId) {
      const parent = store.task(task.parentId);
      if (parent && planAmendmentHeld(parent) && !store.runs(taskId).length) continue;
    }
    const readerParentId = parallelPlanReader(task) ? task.parentId : null;
    if (!store.claimJob(taskId, WORKER, LEASE_MS, task.cwd, { readerParentId })) continue;
    const batch = store.claimInbox(taskId);
    if (!batch.length) {
      store.releaseJob(taskId);
      continue;
    }
    running.set(taskId, lane);
    // The lease covers the whole claimed job, not just the harness. Capture, rescan, context building
    // and other awaits can all take time before execute() starts renewing it.
    const lease = setInterval(() => {
      try {
        store.renewJob(taskId, LEASE_MS);
      } catch {}
    }, 30_000);
    void wake(taskId, batch)
      .catch((err: Error) => {
        console.error(`task ${taskId}:`, err);
        logEvent("error", "task.engine_error", { taskId, error: err.message });
        failOnEngineError(taskId, err);
      })
      .finally(() => {
        clearInterval(lease);
        // A shutdown abort before a harness started leaves the claimed start for the next boot.
        // After a run exists, finishing the old start is safer: boot already turns the working task
        // into a recover event instead of replaying the original work.
        const shutdownAbort = consumeShutdownAbort(taskId);
        const current = store.task(taskId);
        const preserve = shutdownAbort && !!current && current.status !== "working" && current.status !== "verifying";
        if (!preserve) store.finishInbox(batch.map((e) => e.id));
        store.releaseJob(taskId);
        running.delete(taskId);
        kickSoon();
      });
  }
}

/** A pause whose external condition cleared re-enters its recorded checkpoint without a new message. */
function resumePausedTasks(store: ReturnType<typeof db>): void {
  const now = Date.now();
  for (const task of store.tasksIn(["blocked", "needs_route"])) {
    if (!task.pause || !canAutoResumePaused(task, now)) continue;
    resumePausedTask(task, `the ${task.pause.source} condition that paused this task cleared`);
  }
}

/**
 * A throw inside wake() is an engine failure, not a task verdict. It ends the task through the same
 * narrow transition as before, and records the same ledger row settle() writes: the keeper's
 * evidence scan reads failures from the ledger, so an unrecorded crash would be invisible to it.
 */
export function failOnEngineError(taskId: string, err: Error): void {
  const store = db();
  // A thrown turn never reaches its normal release points; do not let its admission hold the day.
  releaseAdmissionsFor(taskId);
  const reason = `engine error: ${err.message}`;
  store.event(taskId, null, { kind: "error", text: reason });
  const current = store.task(taskId);
  if (!current || !["working", "verifying", "queued"].includes(current.status)) return;
  settle(taskId, "failed", reason);
}

function kickSoon(): void {
  if (scheduled || stopped) return;
  scheduled = true;
  queueMicrotask(tick);
}

/**
 * Boot settles what the last process left behind: its jobs are gone, its running runs ended as orphans,
 * and tasks that were mid-run get a recover event so they continue from the recovery block.
 */
export function settleOrphans(): number {
  const store = db();
  store.clearJobs();
  store.requeueClaimed();
  const now = Date.now();
  for (const run of store.runsWhere("running")) {
    // A row that already carries the billed marker was charged; only its terminal state was lost.
    if (run.billedAt) {
      store.putRun({ ...run, status: "ended", outcome: "orphaned", endedAt: now });
      continue;
    }
    // The process died before the normal end-of-run charge. Record the orphan and charge what it
    // reported exactly once, in one transaction with the billed marker. An unreported cost holds
    // its admitted ceiling instead of pretending the run was free.
    const task = store.task(run.taskId);
    const rootId = task?.rootId ?? run.taskId;
    const root = store.task(rootId) ?? task;
    const minutes = Math.max(0, (now - run.startedAt) / 60_000);
    const cost = run.usageReported === true && run.usageCostReported === true
      ? run.usage.cost
      : Math.max(run.usage.cost, run.reservedCostUsd ?? 0);
    const ended = { ...run, status: "ended" as const, outcome: "orphaned", endedAt: now, billedAt: now };
    store.tx(() => {
      store.putRun(ended);
      if (root) store.patchTask(root.id, { used: charge(root, { toolCalls: run.toolCalls, minutes, cost }) });
    });
    store.ledger({
      taskId: run.taskId,
      runId: run.id,
      action: "run.reconcile",
      initiator: "engine",
      device: null,
      detail: { outcome: "orphaned", toolCalls: run.toolCalls, minutes, cost, usageReported: run.usageReported === true, costReported: run.usageCostReported === true },
    });
  }
  const stuck = store.tasksIn(["working", "verifying"]);
  const boot = Date.now();
  for (const t of stuck) {
    store.transition(t.id, ["working", "verifying"], "queued", {}, "recovering after a restart");
    store.enqueue(t.id, "recover", {}, `recover:${t.id}:${boot}`);
  }
  return stuck.length;
}

export function startWorker(): void {
  // A daemon process exits after shutdown. This reset only matters when a test or an embedding
  // starts a new lifetime in the same module instance; it never clears a scan that is still owned.
  if (!resetScanGate()) {
    console.error("VicBot: refusing to start worker while a snapshot scan is still registered");
    stopped = true;
    return;
  }
  stopped = false;
  setKicker(kickSoon);
  timer ??= setInterval(tick, 1000);
  kickSoon();
}

export function stopWorker(): void {
  stopped = true;
  if (timer) clearInterval(timer);
  timer = null;
}

export function busy(): number {
  return running.size;
}

/** For tests: resolves when nothing is running or pending. */
export async function idle(timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    tick();
    if (!running.size && !db().pendingTasks().length) return;
    await Bun.sleep(20);
  }
  throw new Error("worker did not go idle");
}
