import { LIMITS } from "../config";
import { LEASE_MS } from "../engine/execute";
import { charge, preflight } from "../engine/budget";
import { planWorkHeadroom } from "../engine/plan-discussion";
import { wake } from "../engine/loop";
import { planAmendmentHeld } from "../engine/plan-amendment";
import { canAutoResumePaused, resumePausedTask } from "../engine/pause";
import { dailyCapReason, dailyCapSnapshot, releaseAdmissionsFor, reservedBudget } from "../engine/spend";
import { db } from "../store";
import { consumeShutdownAbort, resetScanGate } from "../engine/live";
import { settle } from "../engine/settle";
import { logEvent } from "../log";
import type { Run, Task, TaskPause } from "../types";
import { setKicker } from "./kick";
import { parallelPlanReader } from "./queue";
import { sweep } from "../autonomy/reminders";
import { afterRestart } from "../autonomy/recovery";
import { resumePeers } from '../workspace/exchanges';
import { pumpCommunication, recoverCommunication } from "../workspace/comm/waits";

const WORKER = `w-${process.pid}`;
export type Lane = "quick" | "heavy";
export interface LaneCounts {
  quick: number;
  heavy: number;
}

// Claimed preparation jobs retain their cwd lease, but do not consume a model slot.
const preparing = new Set<string>();
import { foregroundBusy, scheduleBackgroundPump, whenIdle } from './background';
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

/** Background work reserves a quick slot. An interactive turn may fill the last slot after quick work. */
export function canStartLane(counts: Readonly<LaneCounts>, lane: Lane, concurrency = LIMITS.concurrency, interactive = false): boolean {
  if (counts.quick + counts.heavy >= concurrency) return false;
  return interactive || lane === "quick" || counts.heavy < Math.max(1, concurrency - 1);
}

function runningByLane(): LaneCounts {
  const counts: LaneCounts = { quick: 0, heavy: 0 };
  for (const [id, lane] of running) if (!preparing.has(id)) counts[lane]++;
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
  // Startup recovery and resumption after a foreground lane held the previous timer.
  scheduleBackgroundPump();
  // The optional KAG model pass rides the existing scheduler. It is a no-op when no endpoint is
  // configured, and it never blocks a task turn: the promise is not awaited here.
  if (process.env.VICBOT_KAG_LLM === "1") {
    try {
      const { pumpKnowledgeRelations } = require("../knowledge/relations") as typeof import("../knowledge/relations");
      void whenIdle(()=>pumpKnowledgeRelations({limit:1})).catch((err) => console.error("VicBot: knowledge relation extraction failed:", err instanceof Error ? err.message : String(err)));
    } catch (err) {
      console.error("VicBot: could not start knowledge relation extraction:", err instanceof Error ? err.message : String(err));
    }
  }
  const store = db();
  clearRecoveredCapPauses(store);
  resumePausedTasks(store);
  // A parked step keeps its question visible: the sweep moves it to a newer input version and sends the
  // one reminder the record allows. It is throttled inside and never starts work by itself. A failure
  // here must not stop the scheduler from claiming work, so it is contained.
  try {
    sweep();
  } catch (err) {
    console.error("VicBot: could not sweep waiting steps:", err instanceof Error ? err.message : String(err));
  }
  // Answers, deadlines and recipients that left end a wait exactly once. The sweep only records and
  // queues; starting the resumed work stays with the normal scheduler below.
  try {
    pumpCommunication();
    resumePeers();
  } catch (err) {
    console.error("VicBot: could not settle waiting bot communications:", err instanceof Error ? err.message : String(err));
  }
  if (deferredByDailyCap(store)) return;
  try {
    const {pumpObjectives}=require('./objectives') as typeof import('./objectives');
    pumpObjectives();
  } catch (err) {
    logEvent('error','task.engine_error',{taskId:'objectives',error:String(err)});
  }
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
  const isBackgroundTask = (t: Task) => t.role === "tune" || t.meta.kind === "self-review" || t.meta.knowledgeMaintenance === "1";
  const priority = (item: typeof pending[number]) => isBackgroundTask(item.task) ? 3 : item.task.meta.articleReading === "1" ? 2 : item.lane === "quick" ? 0 : 1;
  const ordered = pending.sort((a, b) => priority(a) - priority(b));
  for (const { task, lane } of ordered) {
    if (isBackgroundTask(task) && (foregroundBusy() || running.size > 0)) continue;
    const article = task.meta.articleReading === "1" && !!task.meta.articleRequestId;
    const acquisition = article && task.meta.articlePrepared !== "1" && task.meta.capabilityPrepared !== "1";
    if (running.size >= LIMITS.concurrency) break;
    // Reserve room for live chat while background reads wait for network, browser or model vision.
    if (article && running.size >= Math.max(1, LIMITS.concurrency - 1)) continue;
    // Background analysis keeps a quick slot free even for messages from interactive channels.
    if (!canStartLane(runningByLane(), lane, LIMITS.concurrency, !article && !!task.meta.parallel && !task.parentId)) continue;
    const taskId = task.id;
    if (task.status === "queued" && task.planKey && task.parentId) {
      const parent = store.task(task.parentId);
      if (parent && planAmendmentHeld(parent) && !store.runs(taskId).length) continue;
    }
    const readerParentId = parallelPlanReader(task) ? task.parentId : null;
    // A sibling can temporarily reserve the entire remainder. Leave the job in
    // the inbox until settlement releases it, without consuming a retry or asking
    // the person for more money. Genuine exhaustion still goes to admission.
    if (readerParentId) {
      const root = store.task(task.rootId || readerParentId);
      const holdBack = planWorkHeadroom(task);
      if (root && preflight(root, task.effort, { holdBack }).reserve &&
          !preflight(root, task.effort, { holdBack, reserved: reservedBudget(root.id) }).reserve) continue;
    }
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
    void wake(taskId, batch, acquisition ? () => {
      preparing.add(taskId);
      kickSoon();
    } : undefined)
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
        const yielded = preparing.delete(taskId);
        if (yielded && current && current.meta.articleAwaitingModel === task.meta.articleRequestId &&
            current.meta.articleRequestId === task.meta.articleRequestId && !["cancelled", "blocked", "failed", "done"].includes(current.status)) {
          store.yieldInbox(taskId, batch.map(e => e.id));
        } else if (!preserve) store.finishInbox(batch.map((e) => e.id));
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
  // The turn that threw is over, whether or not the task can still be settled: `wake()` awaits every
  // run it starts, so a rejection means this task's `running` rows belong to a turn that has already
  // unwound. Left alone they stay `running` for ever, and `dailyCapState` counts a running row on
  // every later day (its window has no date for one), so a single engine error used to hold the day's
  // ceiling until the process restarted.
  reconcileDeadRunsOfTask(taskId);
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
 * One dead run, reconciled exactly once. This is the single rule boot and an engine failure share:
 *
 * - a row that already carries `billedAt` was charged; only its terminal state was lost;
 * - otherwise the row ends as an orphan and its cost is charged to its root in the same transaction
 *   that writes the marker, so a second pass cannot charge it again;
 * - a fully reported cost is charged as reported (including a report above the ceiling, which is the
 *   amount the provider said it spent); anything unknown or incomplete holds the greater of what it
 *   reported and the ceiling it was admitted with, because "no report" is not "free".
 *
 * The caller decides *which* rows are dead. Nothing here re-queues, clears jobs, or touches another
 * task's rows.
 */
function reconcileDeadRun(store: ReturnType<typeof db>, run: Run, now: number, via: Record<string, unknown> = {}): void {
  if (run.billedAt) {
    store.putRun({ ...run, status: "ended", outcome: "orphaned", endedAt: now });
    return;
  }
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
    detail: { ...via, outcome: "orphaned", toolCalls: run.toolCalls, minutes, cost, usageReported: run.usageReported === true, costReported: run.usageCostReported === true },
  });
}

/**
 * The rows of one task whose turn has thrown.
 *
 * Only this task's rows. A sibling task's turn can still be in flight in this process, and a running
 * row from another process cannot exist while one daemon owns the data directory. Where a run's death
 * cannot be proven this way nothing is guessed: the hold stays and the next boot's `settleOrphans`
 * reconciles it.
 */
function reconcileDeadRunsOfTask(taskId: string): number {
  const store = db();
  const now = Date.now();
  const rows = store.runsWhere("running").filter((run) => run.taskId === taskId);
  for (const run of rows) reconcileDeadRun(store, run, now, { via: "engine-error" });
  return rows.length;
}

/**
 * Boot settles what the last process left behind: its jobs are gone, its running runs ended as orphans,
 * and tasks that were mid-run get a recover event so they continue from the recovery block.
 */
import { abandonIntakeTask } from '../engine/intake';

export function settleOrphans(): number {
  const store = db();
  store.clearJobs();
  store.requeueClaimed();
  const now = Date.now();
  for (const run of store.runsWhere("running")) reconcileDeadRun(store, run, now);
  // An interrupted intake owns only a model decision. The pending message
  // owns recovery. Retain the old run and its charge without scheduling it again.
  for (const draft of store.tasksIn(['queued','working'])) {
    if (draft.meta.kind === 'semantic-intake' && !draft.meta.mergedInto &&
        store.runs(draft.id).some(run => run.outcome === 'orphaned')) abandonIntakeTask(draft.id);
  }
  const stuck = store.tasksIn(["working", "verifying"]);
  const boot = Date.now();
  for (const t of stuck) {
    store.transition(t.id, ["working", "verifying"], "queued", {}, "recovering after a restart");
    store.enqueue(t.id, "recover", {}, `recover:${t.id}:${boot}`);
  }
  // A step that was waiting on the person is not "mid-run", but its record outlived the process too.
  // Reuse the question it already has, move it once if the input changed, and resume it once.
  try {
    afterRestart();
  } catch (err) {
    console.error("VicBot: could not restore a step that was waiting for the person:", err instanceof Error ? err.message : String(err));
  }
  // A message recorded before its file, or an answer recorded before its resume, is finished from the
  // record: the same decision cannot produce a second business effect on the next boot either.
  try {
    recoverCommunication();
    resumePeers();
  } catch (err) {
    console.error("VicBot: could not recover bot communications after a restart:", err instanceof Error ? err.message : String(err));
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
