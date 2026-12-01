import { LIMITS } from "../config";
import { LEASE_MS } from "../engine/execute";
import { wake } from "../engine/loop";
import { dailyCapReason, dailyCapSnapshot, releaseAdmissionsFor } from "../engine/spend";
import { db } from "../store";
import { consumeShutdownAbort, resetScanGate } from "../engine/live";
import { logEvent } from "../log";
import type { Task } from "../types";
import { setKicker } from "./kick";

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
  for (const taskId of store.pendingTasks()) {
    if (capNoticed.has(taskId)) continue;
    capNoticed.add(taskId);
    store.event(taskId, null, { kind: "notice", text: `Waiting for the daily spending guard. ${dailyCapReason(cap)}` });
  }
  return true;
}

/** Claims runnable tasks up to the concurrency limit. A task with a job, or whose cwd has one, waits. */
export function tick(): void {
  scheduled = false;
  if (stopped) return;
  const store = db();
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
    if (!store.claimJob(taskId, WORKER, LEASE_MS, task.cwd)) continue;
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
  const failed = store.transition(taskId, ["working", "verifying", "queued"], "failed", {}, reason);
  if (failed) store.ledger({ taskId, runId: null, action: "task.failed", initiator: "engine", device: null, detail: { reason } });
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
  for (const run of store.runsWhere("running")) store.putRun({ ...run, status: "ended", outcome: "orphaned", endedAt: Date.now() });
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
