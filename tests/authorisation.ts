import { currentAttempt, openAttempt } from "../src/engine/attempt";
import { db } from "../src/store";
import type { Task } from "../src/types";

/**
 * The authorisation a test needs to drive an executor entry point directly.
 *
 * `execute`, `review` and `supportReview` refuse to mint their own permission — that is the point of
 * the attempt table, and the defect the third review found was exactly an executor that could answer
 * "may I run" for itself. So a test that calls one of them states which attempt it is acting as, with
 * the same call a turn makes. This is not a bypass: the attempt is real, it is recorded, and a run that
 * names a superseded one is refused like any other.
 */
export function authorise(task: Task, now = Date.now()): string {
  if (!db().task(task.id)) db().putTask(task);
  const live = currentAttempt(task.id, now);
  if (live && (live.state === "issued" || live.state === "running")) return live.attemptId;
  return openAttempt(db().task(task.id)!, now, "test authorisation", "test").attemptId;
}
