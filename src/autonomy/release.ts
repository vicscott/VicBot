/**
 * Releasing one parked step, exactly once.
 *
 * The release is the only place where a person's answer turns into work: the step goes back to
 * `queued`, the wait records how it was answered, and the parent is woken so the ordinary scheduler —
 * not this module — builds the step's context and starts it. A second answer, a retried request or a
 * restart between the status change and the wake therefore cannot start the step twice: the status
 * change is compare-and-set, the parent event carries a dedupe key, and the child's own start event
 * keeps the one it already had.
 */
import { db } from "../store";
import { kick } from "../wake/kick";
import { WAIT_META, waitOf, type StepWait, type WaitDecision } from "./waits";

export interface ReleaseInput {
  wait: StepWait;
  decision: Exclude<WaitDecision, null>;
  /** The version the step will actually run on: the confirmed one, or the rejected one's fallback. */
  version: number;
  reason: string;
  now?: number;
}

/**
 * Moves the step back to the queue. Returns false when there was nothing to release — already
 * released, suppressed, or the step moved on by another path — and no side effect happens then.
 */
export function releaseWait(input: ReleaseInput): boolean {
  const store = db();
  const now = input.now ?? Date.now();
  const released = store.tx((): { wait: StepWait; parentId: string | null } | null => {
    const task = store.task(input.wait.taskId);
    if (!task) return null;
    const current = waitOf(task);
    if (!current || current.state !== "waiting") return null;
    const next: StepWait = {
      ...current,
      state: "released",
      decision: input.decision,
      version: input.version,
      answeredAt: now,
      resumeCount: current.resumeCount + 1,
      reason: input.reason,
    };
    const parentId = task.parentId;
    // One release per wait and version. The wait id is stable across a correction, so a key without the
    // version would make the second decision look like a duplicate of the first and never wake the plan.
    const releaseKey = `autonomy:release:${current.id}:${input.version}`;
    if (current.scope === "synthesis") {
      // The parent never left the plan; waking it runs the ordinary coordination, which now finds no
      // reason to hold the synthesis back.
      store.patchTask(task.id, { meta: { ...task.meta, [WAIT_META]: JSON.stringify(next) }, statusReason: input.reason });
      store.enqueue(task.id, "child", { initiator: "person", autonomyWait: current.id }, releaseKey);
      return { wait: next, parentId };
    }
    const moved = store.transition(task.id, ["waiting_input"], "queued", { meta: { ...task.meta, [WAIT_META]: JSON.stringify(next) } }, input.reason);
    if (!moved) return null;
    if (parentId) {
      // The parent's scheduler decides what the step's context is; this module only says it may run.
      store.enqueue(parentId, "child", { childId: task.id, status: "queued", initiator: "person", autonomyWait: current.id }, releaseKey);
    } else {
      store.enqueue(task.id, "start", { initiator: "person", autonomyWait: current.id }, `start:${task.id}`);
    }
    return { wait: next, parentId };
  });
  if (!released) return false;
  store.ledger({
    taskId: released.wait.taskId,
    runId: null,
    action: "autonomy.release",
    initiator: "person",
    device: null,
    detail: {
      waitId: released.wait.id,
      subject: released.wait.subject,
      version: input.version,
      decision: input.decision,
      resumeCount: released.wait.resumeCount,
    },
  });
  kick();
  return true;
}
