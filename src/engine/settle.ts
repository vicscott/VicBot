import { db } from "../store";
import { attemptById, currentAttempt, endAttemptById, permissionProblem, revokeAttempt, submissionProblem } from "./attempt";
import { onInstanceClose } from "../bots/ephemeral";
import { FINAL, type Status, type Task } from "../types";
import { kick } from "../wake/kick";
import { appendProgress } from "../wake/memory";
import { humanizeSourcePaths } from "../references";
import { report } from "./host";
import { allOpenTracesForTask, consumedTracesForAttempt, endTrace, linkAnswerRow, markTrace, restingTracesForTask, traceById, withTrace } from "../trace";
import { cancelReservedAdmission } from "./spend";
import { recordWorkspaceFiles } from "./workspace-index";
import { settleChild } from "../bots/child";

/**
 * Moves a task to a resting status and does everything that follows from it: the host report,
 * the progress line, the parent's wake, and delivery of notes that arrived meanwhile.
 */
export type SettleActor = "engine" | "executor" | "person";

export interface SettleOptions {
  /**
   * The attempt that is asking for this status.
   *
   * A run may only end the attempt it belongs to, and only while that attempt is still the one that may
   * run. Naming it is what stops an execution that was revoked or superseded while it was unwinding
   * from writing a result, publishing a finding or notifying the parent.
   */
  attemptId?: string | null;
  /**
   * Who is asking. The two kinds are not the same question:
   *
   * - `engine` and `person` are decisions *about the task* — cancel, terminate, a budget that ran out,
   *   an approval, a plan that was renewed. They are trusted, and they never close an attempt they did
   *   not name: the revocation paths already ended it.
   * - `executor` is a *submission* of what an execution produced. It must name its attempt and is
   *   refused outright when that attempt is gone.
   *
   * The distinction is the review's point: an empty attempt id used to close the newest attempt, which
   * made "nobody said which one" indistinguishable from "the current one".
   */
  actor?: SettleActor;
}

export function settle(taskId: string, to: Status, reason?: string, patch: Partial<Task> = {}, options: SettleOptions = {}): Task | null {
  // Which request this ending answers. The attempt being closed names it; without one, the task's live
  // attempt does. Nothing is guessed from "the newest trace of the task".
  const attemptId = options.attemptId ?? null;
  const trace = (attemptId ? attemptById(attemptId) : currentAttempt(taskId))?.traceId ?? null;
  // Scoped synchronously, so every row this ending writes — the report, the parent's notice — records
  // the request it answers. A client binds "the answer is on screen" to that id, which is why it must
  // come from the ending itself and not from a lookup afterwards.
  return withTrace(trace, () => settleInner(taskId, to, reason, patch, options, trace));
}

function settleInner(taskId: string, to: Status, reason: string | undefined, patch: Partial<Task>, options: SettleOptions, trace: string | null): Task | null {
  const store = db();
  const existing = store.task(taskId);
  const named = options.attemptId ?? null;
  const actor = options.actor ?? "engine";
  /** Records why the submission changed nothing. The task, its result and its parent stay untouched. */
  const refuse = (why: string): Task | null => {
    store.event(taskId, null, { kind: "permit", action: "refused", ...(named ? { attemptId: named } : {}), reason: why });
    return existing;
  };
  // A submission from an execution has to say which execution it is. Without an id there is nothing to
  // check, and "check nothing" is how a late worker published over accepted work.
  if (actor === "executor" && !named) return refuse("a result submission must name the attempt it belongs to");
  // The identity gate belongs before the write, where the old code did not have it: it checked the
  // attempt after the transition, so a superseded attempt could rewrite the task and only fail to close
  // its successor.
  if (named) {
    const problem = submissionProblem(taskId, named);
    if (problem) return refuse(problem);
  }
  // A submission is also a *use* of the permission, not only a claim about identity. A delegation
  // revoked between the run and the write has to refuse the write — otherwise an executor could publish
  // through `settle` what `finish` would have refused, and two entry points would answer the same
  // question differently. Engine decisions (cancel, budget, a plan renewed) are not submissions and are
  // not checked here: they are exactly the paths that must still be able to park a task.
  if (actor === "executor") {
    const current = store.task(taskId);
    const denied = current ? permissionProblem(current) : "the task no longer exists";
    if (denied) return refuse(denied);
  }
  // The same terminal status twice is one completion. The second call changes nothing and publishes
  // nothing: no new result, no second report, no second notification to the parent, no second finding
  // and no second memory write. The review's probe delivered "done" twice and watched the accepted
  // result be replaced by an obsolete one.
  if (existing && existing.status === to && (FINAL.includes(to) || to === "blocked")) {
    store.event(taskId, null, {
      kind: "permit",
      action: "refused",
      reason: `ignored a repeated ${to}${reason ? `: ${reason}` : ""}`,
    });
    return existing;
  }
  // A finished task is finished. A late, repeated or racing event may not move it to blocked, failed or
  // done again: doing so rewrote a completed result as "blocked" in the review's probe, and a person
  // watching the board sees work that had finished reappear as work that had stopped. The event is kept
  // on the record so the reason a second decision arrived is not lost. An explicit retry does not come
  // through here: it transitions the task first and opens a new attempt.
  if (existing && (existing.status === "done" || existing.status === "cancelled") && existing.status !== to) {
    // Leaving a finished state is allowed for one reason only: a new attempt was opened, which means
    // the work was explicitly restarted. Anything else is a late or repeated decision, and rewriting a
    // finished task with it is how "done" became "blocked" in the review's probe.
    const live = currentAttempt(taskId);
    const restarted = live !== null && (live.state === "issued" || live.state === "running");
    if (!restarted) {
      store.event(taskId, null, {
        kind: "permit",
        action: "refused",
        reason: `ignored a change to ${to} on a ${existing.status} task${reason ? `: ${reason}` : ""}`,
      });
      return existing;
    }
  }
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
  // Identity and state in one write. The gate above answered for the moment it ran; the transaction
  // answers for the moment the row changes, which is the only moment that decides whether a late
  // submission still had a permission. Nothing is modified before this point.
  const written = store.tx((): { task: Task | null; refused?: string } => {
    if (named) {
      const problem = submissionProblem(taskId, named);
      if (problem) return { task: null, refused: problem };
    }
    if (actor === "executor") {
      const current = store.task(taskId);
      const denied = current ? permissionProblem(current) : "the task no longer exists";
      if (denied) return { task: null, refused: denied };
    }
    const changed = store.transition(taskId, ["needs_route", "queued", "working", "waiting_approval", "waiting_input", "waiting_child", "waiting_timer", "verifying", "done", "blocked", "failed"], to, clean, reason);
    if (!changed) return { task: null };
    // The attempt ends with the status, and only the attempt that was named: a newer try belongs to its
    // own execution. An unnamed engine decision does not close anything — the revocation paths already
    // ended the permission before they settled, and "no id" is not "whichever is current".
    if (FINAL.includes(to) && named) endAttemptById(named, to === "done" ? "succeeded" : "failed", reason ?? null);
    return { task: changed };
  });
  if (!written.task) return written.refused ? refuse(written.refused) : null;
  const task = written.task;
  // The highest row before this ending writes its report. `null` is "no row was read", which is not
  // the same as "the table was empty": a fresh database's first row has id 1, and treating a mark of 0
  // as "no mark" left the very first answer unattributed on every new install.
  let threadMark: number | null = null;
  if (to === "done") recordWorkspaceFiles(task);
  appendProgress(task.id, `${to}${reason ? `: ${reason}` : ""}`);
  // A temporary bot ends when its task does, and its result is offered before the instance closes.
  if (task.parentId && FINAL.includes(to)) {
    try {
      settleChild(task, to, reason ?? null);
    } catch {
      // Classification of a finished child is bookkeeping; the task status is already the truth.
    }
  }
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
    // Everything the ending writes is after this mark, so the reply row can be found even when the
    // attempt that named the request has already been closed.
    threadMark = Number((store.db.query("SELECT COALESCE(MAX(id), 0) AS id FROM thread").get() as { id: number }).id);
    report(task);
    if (task.parentId) store.enqueue(task.parentId, "child", { childId: task.id, status: to });
    // A finished task delivers a note that arrived while it was finishing. A blocked or failed task
    // must not: the same step that just failed would run again, and queueing the note here turns
    // one deterministic failure into an endless retry. Those tasks wait for the person, whose next
    // message enqueues its own note from the send path.
    // A finished task delivers the notes that arrived while it was finishing, one event per note and
    // under that note's own request: a message is not charged to the work that was already ending when
    // it arrived. The dedupe key is the note's, so a note that already has an event waiting keeps it.
    if (to === "done") {
      for (const note of store.notes(task.id, "queued")) {
        store.enqueue(task.id, "note", { noteId: note.id, initiator: "person", reason: "notes arrived while finishing" }, "note:" + note.id, note.traceId ?? null);
      }
    }
    store.ledger({ taskId: task.id, runId: null, action: `task.${to}`, initiator: "engine", device: null, detail: { reason: reason ?? null } });
  }
  // The request that queued this work ends when the work does — or when it comes to rest, which is the
  // same thing for the person waiting: an answer, a block, a failure or a cancel. Every open trace of the
  // task is closed once, with the first status it reached; a retry opens a new trace and does not reopen
  // an old one.
  // Every request still waiting on this task is answered by the same resting state — that is what
  // "the task rested" means for them — but the list is this task's open requests, read by task, not a
  // slice of the host's newest traces.
  //
  // Only the requests this ending answers: the ones a turn has consumed. A message that arrived during
  // the run and has not been taken up by any turn yet is still waiting, and closing it with this status
  // would report an answer that was written before the message existed. A cancellation is the exception:
  // it is a decision about every request still on the task, consumed or not.
  const answered = to === "cancelled" ? allOpenTracesForTask(task.id) : restingTracesForTask(task.id);
  // The row this ending wrote, if it wrote one. `report(task)` runs inside `withTrace(trace)`, so the row
  // names the request that was being served and can be read back here.
  const batch = named ? consumedTracesForAttempt(named) : trace ? [trace] : [];
  // The report row this ending just wrote, if it wrote one. Matched by the mark rather than by the trace,
  // because a `finish` that names no attempt still writes the answer the person reads.
  const replyRow = threadMark !== null
    ? (store.db.query("SELECT id FROM thread WHERE id > ? AND task_id = ? AND author = 'host' ORDER BY id ASC LIMIT 1").get(threadMark, task.id) as { id: number } | null)
    : null;
  // A merged answer is allowed: one reply can serve every message this turn took up. Writing that down is
  // the difference between "shared" and "guessed" — each request names the row that answered it.
  if (replyRow) for (const id of batch) linkAnswerRow(id, Number(replyRow.id));
  // A cancellation is a decision about every request still on the task, so all of them are this
  // ending's; anything else speaks only for the requests its turn took up.
  const mine = new Set(to === "cancelled" ? answered.map((entry) => entry.traceId) : batch);
  for (const entry of answered) {
    // Only a row makes a request answered. The task's result is not evidence about *this* message: a
    // finished task used to stamp a first-answer time on every request that was still open, including one
    // whose run was replaced by a later turn before anything reached the page.
    if ((traceById(entry.traceId)?.answerRow ?? null) !== null) {
      markTrace(entry.traceId, "answer");
      endTrace(entry.traceId, to);
    } else if (mine.has(entry.traceId)) {
      // This turn is what answered it, and the status is the answer — a block, a cancel, a failure. No row,
      // so no first-answer time and nothing for a client to claim it displayed.
      endTrace(entry.traceId, to);
    } else {
      // Consumed by an earlier turn whose output was never published, and a later request answered the
      // task instead. It is not unanswered in the sense of "nobody looked"; it was superseded.
      endTrace(entry.traceId, "superseded");
    }
  }
  // The attempt that is ending names the request this ending belongs to, even when the turn never got as
  // far as consuming it (a refusal at the gate, a capability that failed to prepare). That request is
  // answered by the status, so it is closed with it — once, and only if the loop above did not do it.
  if (trace && !answered.some((entry) => entry.traceId === trace)) endTrace(trace, to);
  kick();
  return task;
}

/**
 * Closing an instance is a task decision, not a row update.
 *
 * The reaction lives here rather than beside the instance table because a terminal status has exactly
 * one entry point — this module — and that entry point is what notifies the parent, retires cards and
 * reports. A close that wrote its own transition skipped all of it, which is how a child cancelled
 * mid-run left its parent with no terminal event at all. Registering it here also means the review's
 * probe, which calls `finish` directly, gets the same behaviour as a close from the engine.
 */
onInstanceClose((id, status, problem, now) => {
  const task = db().task(id);
  if (!task || status === "done" || FINAL.includes(task.status)) return;
  revokeAttempt(id, `the temporary bot was closed as ${status}${problem ? `: ${problem}` : ""}`, now);
  settle(id, "cancelled", `the temporary bot was closed as ${status}${problem ? `: ${problem}` : ""}`);
});
