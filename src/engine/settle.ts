import { db } from "../store";
import { FINAL, type Status, type Task } from "../types";
import { kick } from "../wake/kick";
import { appendProgress } from "../wake/memory";
import { humanizeSourcePaths } from "../references";
import { report } from "./host";
import { cancelReservedAdmission } from "./spend";
import { recordWorkspaceFiles } from "./workspace-index";

/**
 * Moves a task to a resting status and does everything that follows from it: the host report,
 * the progress line, the parent's wake, and delivery of notes that arrived meanwhile.
 */
export function settle(taskId: string, to: Status, reason?: string, patch: Partial<Task> = {}): Task | null {
  const store = db();
  const existing = store.task(taskId);
  const basePatch = to === "done" && typeof patch.result === "string" ? { ...patch, result: humanizeSourcePaths(patch.result) } : { ...patch };
  if (to === "done") {
    const meta = basePatch.meta ?? existing?.meta;
    if (meta?.researchTurnActive === "1" || meta?.strictPlanReview === "1" || meta?.synthesized === "1") {
      basePatch.meta = {
        ...meta,
        ...(meta.researchTurnActive === "1" ? { researchTurnActive: "0" } : {}),
        ...(meta.strictPlanReview === "1" ? { strictPlanReview: "0" } : {}),
        ...(meta.synthesized === "1" ? { synthesized: "0" } : {}),
      };
    }
  }
  const clean = basePatch;
  const task = store.transition(taskId, ["needs_route", "queued", "working", "waiting_approval", "waiting_input", "waiting_child", "waiting_timer", "verifying", "done", "blocked", "failed"], to, clean, reason);
  if (!task) return null;
  if (to === "done") recordWorkspaceFiles(task);
  appendProgress(task.id, `${to}${reason ? `: ${reason}` : ""}`);
  if (FINAL.includes(to)) {
    cancelReservedAdmission(task.id);
    // A proposal card is actionable only while its review is done. Leaving done by any other final
    // status retires the card first, so a stale approval cannot start work from a failed re-run.
    if (to !== "done") store.expireCards(task.id, "proposal");
    // A final status is not a blocked state. Callers that block open a fresh card after this call,
    // so any card still asking about a block belongs to a state the task has left.
    store.expireCards(task.id, "blocked");
    store.expireCards(task.id, "budget");
    // Likewise, a task that reaches any resting status is no longer waiting for an approval or an
    // answer. Retiring these here also covers resumes refused before a run could start.
    store.expireCards(task.id, "approval");
    store.expireCards(task.id, "question");
    report(task);
    if (task.parentId) store.enqueue(task.parentId, "child", { childId: task.id, status: to });
    // A finished task delivers a note that arrived while it was finishing. A blocked or failed task
    // must not: the same step that just failed would run again, and queueing the note here turns
    // one deterministic failure into an endless retry. Those tasks wait for the person, whose next
    // message enqueues its own note from the send path.
    if (to === "done" && store.notes(task.id, "queued").length) store.enqueue(task.id, "note", { reason: "notes arrived while finishing" });
    store.ledger({ taskId: task.id, runId: null, action: `task.${to}`, initiator: "engine", device: null, detail: { reason: reason ?? null } });
  }
  kick();
  return task;
}
