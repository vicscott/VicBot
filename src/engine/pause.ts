import { selectHarness } from "./policy";
import { resolveBinding } from "../workspace/binding";
import { dailyCapSnapshot } from "./spend";
import { db } from "../store";
import { kick } from "../wake/kick";
import type { Installed } from "../harness/registry";
import type { InboxKind, RunPurpose, Task } from "../types";

/**
 * The reviewer must not be the worker, and a strict plan review excludes every harness that planned,
 * participated in, or synthesized the task's work.
 */
export function reviewerHarnessFor(task: Task): Installed | null {
  const strictExclude = task.meta.strictPlanReview === "1";
  const exclude = new Set(task.harness ? [task.harness] : []);
  if (strictExclude) {
    const store = db();
    const taskIds = [task.id];
    for (const taskId of taskIds) {
      taskIds.push(...store.children(taskId).map((child) => child.id));
      for (const run of store.runs(taskId)) {
        if (run.purpose !== "verify" && run.harnessStarted !== false) exclude.add(run.harness);
      }
    }
  }
  const picked = selectHarness({
    route: task.route ?? "explore",
    effort: task.effort,
    role: "verify",
    exclude: [...exclude],
    strictExclude,
    web: task.web,
  });
  // Principle 1: Pi is the sole product execution engine; independent verification
  // runs in an isolated Pi review session rather than stalling when no second engine exists.
  if (!picked && strictExclude) {
    return selectHarness({
      route: task.route ?? "explore",
      effort: task.effort,
      role: "verify",
      web: task.web,
    });
  }
  return picked;
}

/** The event that re-enters the phase where a run ran out of host capacity. */
export function pauseResumeEventFor(
  task: Task,
  purpose: RunPurpose,
  opts: { origin?: RunPurpose; synthesis?: boolean } = {},
): { kind: InboxKind; payload?: Record<string, unknown> } {
  if (purpose === "verify" || task.status === "verifying") return { kind: "verify" };
  if (opts.synthesis || task.meta.synthesized === "1") return { kind: "start", payload: { synthesis: true } };
  // Resuming a management phase asks for management again; the binding, not this payload, decides
  // whether the Host or a branch Chair answers it. `chair: true` is kept for rows that already hold it.
  if (opts.origin === "chair" || opts.origin === "plan" || purpose === "chair" || purpose === "plan")
    return { kind: "start", payload: opts.origin === "plan" || purpose === "plan" ? { plan: true } : { chair: true } };
  if (purpose === "continue" && task.result) return { kind: "continue", payload: { nudge: "continue after the host pause cleared" } };
  return { kind: "start" };
}

function waitingRole(task: Task): "worker" | "chair" | "tune" | "plan" {
  if (task.role === "chair") return "chair";
  if (task.role === "tune") return "tune";
  return "worker";
}

/** The serve role a paused planning phase needs: the Host plans, a branch Chair chairs. */
function planningRole(task: Task): "plan" | "chair" | null {
  const binding = resolveBinding(task);
  return binding ? (binding.manager === "chair" ? "chair" : "plan") : null;
}

/** True only when the environmental condition that paused the task has cleared. */
export function canAutoResumePaused(task: Task, now = Date.now()): boolean {
  const pause = task.pause;
  if (!pause?.autoResume) return false;
  if (pause.nextCheckAt !== null && pause.nextCheckAt > now) return false;
  switch (pause.source) {
    case "daily-cap":
      return !dailyCapSnapshot(now).reached;
    case "review":
      return /no reviewer|no available|not installed|no harness|reviewer harness/i.test(pause.reason) && reviewerHarnessFor(task) !== null;
    case "harness": {
      // A planning pause asks which harness could take the management turn; the Talk binding says
      // which role that is, and an unbound branch must not resume by guessing.
      const planned = pause.checkpoint === "route";
      const role = planned ? planningRole(task) : waitingRole(task);
      if (!role) return false;
      return (
        selectHarness({
          route: task.route ?? "explore",
          effort: task.effort,
          role,
          designated: task.designated,
          web: task.web,
        }) !== null
      );
    }
    default:
      return false;
  }
}

/**
 * Re-enters the recorded phase. The compare-and-set transition makes this idempotent if both the
 * scheduler and a person's retry race; the inbox dedupe key covers a crash between the two writes.
 */
export function resumePausedTask(task: Task, reason: string): Task | null {
  const pause = task.pause;
  if (!pause) return null;
  const event: { kind: InboxKind; payload?: Record<string, unknown> } =
    pause.checkpoint === "verify" && !task.result ? { kind: "start" } : pause.resumeEvent;
  const resumed = db().transition(
    task.id,
    ["blocked", "needs_route"],
    "queued",
    { pause: null, ...(pause.source === "budget" ? { loopTrips: 0 } : {}) },
    reason,
  );
  if (!resumed) return null;
  db().event(task.id, null, { kind: "notice", text: `Resuming ${pause.checkpoint}: ${reason}` });
  db().ledger({
    taskId: task.id,
    runId: null,
    action: "task.resume",
    initiator: "engine",
    device: null,
    detail: { source: pause.source, checkpoint: pause.checkpoint, event: event.kind, reason },
  });
  db().enqueue(
    task.id,
    event.kind,
    { ...(event.payload ?? {}), initiator: "engine", resumedFromPause: pause.source },
    `resume:${task.id}:${pause.createdAt}`,
  );
  kick();
  return resumed;
}
