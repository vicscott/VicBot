import type { Task } from "../src/types";

const ACTIVE = new Set<Task["status"]>(["queued", "working", "verifying"]);
const PAUSED = new Set<Task["status"]>(["waiting_input", "waiting_approval", "waiting_child", "waiting_timer", "needs_route"]);

export interface WorkState {
  /** Descendants currently running or queued for a run. */
  activeParts: Task[];
  /** The task itself is not running, but an accepted message is awaiting its first update. */
  pending: boolean;
  /** The task is waiting on the person, not on work. */
  paused: boolean;
  /** The progress card should animate and remain visible. */
  busy: boolean;
}

/**
 * A waiting root is still "working" while one of its parts runs. An accepted message also needs a
 * visible placeholder until the task stream confirms queued/working; otherwise a delayed SSE event
 * makes the phone look as if nothing happened.
 */
export function workState(task: Task, tasks: Iterable<Task>, pendingAt = 0): WorkState {
  const activeParts = [...tasks].filter((candidate) => candidate.id !== task.id && candidate.rootId === task.id && ACTIVE.has(candidate.status));
  const selfBusy = ACTIVE.has(task.status);
  const pending = pendingAt > 0 && !selfBusy && !activeParts.length;
  const paused = !selfBusy && !activeParts.length && PAUSED.has(task.status);
  return { activeParts, pending, paused, busy: selfBusy || activeParts.length > 0 || pending };
}
