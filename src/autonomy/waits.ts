/**
 * A step that cannot proceed until the person answers, and everything needed to pick it up again.
 *
 * The wait is a durable record on the step's own task row: why the step stopped, which version of the
 * subject the answer is about, whether a card was opened for it, and how many times it has been resumed.
 * It is
 * written in the same transaction as the status change, so a restart finds either "the step is waiting
 * and here is the question" or "the step is queued" — never a parked status with no reason.
 *
 * Waiting is local. Only this step's task is parked; the task holds no worker lease and no inbox event
 * while it waits, which is what releases the execution resource. Sibling steps keep their own status.
 */
import { db } from "../store";
import type { Task } from "../types";

/** Task meta key holding this step's wait. One wait per step and subject. */
export const WAIT_META = "autonomyWait";

export type WaitState = "waiting" | "released" | "expired" | "suppressed";
export type WaitDecision = "approved" | "rejected" | null;
/**
 * What is parked. A step is a plan part and leaves the queue while it waits; a synthesis is the
 * parent's own final turn, which keeps the plan's `waiting_child` status but must not start.
 */
export type WaitScope = "step" | "synthesis";

export interface StepWait {
  /** Stable for the step and subject, so retargeting a correction does not orphan the card. */
  id: string;
  rootId: string;
  taskId: string;
  scope: WaitScope;
  /** The subject whose version the person is being asked about. */
  subject: string;
  /** The version the question names. A newer version makes this answer stale. */
  version: number;
  /** Why the step stopped, in the person's terms. Persisted, not re-derived. */
  reason: string;
  requestedAt: number;
  state: WaitState;
  cardId: string | null;
  decision: WaitDecision;
  /** Times this step has been resumed. One boot may resume a blocked step once, not once per tick. */
  resumeCount: number;
  /** The one reminder already sent, if any. Reminders are deduplicated by the ledger key too. */
  remindedAt: number | null;
  answeredAt: number | null;
}

const STATES: readonly WaitState[] = ["waiting", "released", "expired", "suppressed"];

export function waitIdFor(taskId: string, subject: string): string {
  return `w:${taskId}:${subject}`;
}

function parseWait(raw: string | undefined): StepWait | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const id = typeof v.id === "string" && v.id ? v.id : null;
  const taskId = typeof v.taskId === "string" && v.taskId ? v.taskId : null;
  const rootId = typeof v.rootId === "string" && v.rootId ? v.rootId : null;
  const subject = typeof v.subject === "string" && v.subject ? v.subject : null;
  const version = typeof v.version === "number" && Number.isInteger(v.version) && v.version > 0 ? v.version : null;
  const state = STATES.includes(v.state as WaitState) ? (v.state as WaitState) : null;
  if (!id || !taskId || !rootId || !subject || version === null || !state) return null;
  const scope: WaitScope = v.scope === "synthesis" ? "synthesis" : "step";
  return {
    id,
    rootId,
    taskId,
    scope,
    subject,
    version,
    reason: typeof v.reason === "string" ? v.reason : "",
    requestedAt: typeof v.requestedAt === "number" ? v.requestedAt : 0,
    state,
    cardId: typeof v.cardId === "string" ? v.cardId : null,
    decision: v.decision === "approved" || v.decision === "rejected" ? v.decision : null,
    resumeCount: typeof v.resumeCount === "number" && Number.isInteger(v.resumeCount) ? v.resumeCount : 0,
    remindedAt: typeof v.remindedAt === "number" ? v.remindedAt : null,
    answeredAt: typeof v.answeredAt === "number" ? v.answeredAt : null,
  };
}

export function waitOf(task: Pick<Task, "meta">): StepWait | null {
  return parseWait(task.meta[WAIT_META]);
}

function withWait(meta: Record<string, string>, wait: StepWait): Record<string, string> {
  return { ...meta, [WAIT_META]: JSON.stringify(wait) };
}

export interface ParkInput {
  task: Task;
  subject: string;
  version: number;
  reason: string;
  scope?: WaitScope;
  now?: number;
}

/**
 * Parks one step. The status change and the wait record commit together; a step that was already
 * waiting on the same subject and version keeps its existing record instead of accumulating a second
 * one, so re-running the schedule is not a new question.
 */
export function parkStep(input: ParkInput): StepWait | null {
  const store = db();
  const now = input.now ?? Date.now();
  const parked = store.tx((): StepWait | null => {
    const task = store.task(input.task.id);
    if (!task) return null;
    const existing = waitOf(task);
    if (existing && existing.state === "waiting" && existing.subject === input.subject && existing.version === input.version) return existing;
    const scope = input.scope ?? "step";
    const wait: StepWait = {
      id: waitIdFor(task.id, input.subject),
      rootId: task.rootId || task.id,
      taskId: task.id,
      scope,
      subject: input.subject,
      version: input.version,
      reason: input.reason,
      requestedAt: now,
      state: "waiting",
      cardId: existing?.cardId ?? null,
      decision: null,
      resumeCount: existing?.resumeCount ?? 0,
      remindedAt: null,
      answeredAt: null,
    };
    if (scope === "synthesis") {
      // The parent stays the plan's parent: it is not a queued part and must not leave waiting_child.
      // The wait record and the reason are enough to keep it from starting, and releasing it only has
      // to wake the plan again.
      store.patchTask(task.id, { meta: withWait(task.meta, wait), statusReason: input.reason });
      return wait;
    }
    const moved = store.transition(task.id, ["queued", "needs_route"], "waiting_input", { meta: withWait(task.meta, wait) }, input.reason);
    if (!moved) return null;
    return wait;
  });
  if (!parked) return null;
  store.ledger({
    taskId: parked.taskId,
    runId: null,
    action: "autonomy.wait",
    initiator: "engine",
    device: null,
    detail: { waitId: parked.id, subject: parked.subject, version: parked.version, reason: parked.reason },
  });
  return parked;
}

/** Rewrites the answer target after a newer version appeared. The step stays parked. */
export function retargetWait(wait: StepWait, version: number, reason: string, now = Date.now()): StepWait | null {
  const store = db();
  const updated = store.tx((): StepWait | null => {
    const task = store.task(wait.taskId);
    if (!task) return null;
    const current = waitOf(task);
    if (!current || current.state !== "waiting") return null;
    const next: StepWait = { ...current, version, reason, requestedAt: now, cardId: null, remindedAt: null };
    store.patchTask(task.id, { meta: withWait(task.meta, next), statusReason: reason });
    return next;
  });
  if (updated) {
    store.ledger({
      taskId: updated.taskId,
      runId: null,
      action: "autonomy.wait.retarget",
      initiator: "engine",
      device: null,
      detail: { waitId: updated.id, subject: updated.subject, version },
    });
  }
  return updated;
}

/** Attaches the card that is currently asking about this wait. The card is the visible question. */
export function bindCard(wait: StepWait, cardId: string): StepWait | null {
  const store = db();
  return store.tx((): StepWait | null => {
    const task = store.task(wait.taskId);
    if (!task) return null;
    const current = waitOf(task);
    if (!current || current.state !== "waiting") return null;
    const next: StepWait = { ...current, cardId };
    store.patchTask(task.id, { meta: withWait(task.meta, next) });
    return next;
  });
}

export function markReminded(wait: StepWait, now = Date.now()): void {
  const store = db();
  store.tx(() => {
    const task = store.task(wait.taskId);
    const current = task ? waitOf(task) : null;
    if (!task || !current || current.state !== "waiting") return;
    store.patchTask(task.id, { meta: withWait(task.meta, { ...current, remindedAt: now }) });
  });
}

export function markResumed(wait: StepWait, now = Date.now()): StepWait | null {
  const store = db();
  return store.tx((): StepWait | null => {
    const task = store.task(wait.taskId);
    const current = task ? waitOf(task) : null;
    if (!task || !current || current.state !== "waiting") return null;
    const next: StepWait = { ...current, resumeCount: current.resumeCount + 1, requestedAt: current.requestedAt || now };
    store.patchTask(task.id, { meta: withWait(task.meta, next) });
    return next;
  });
}

/** Stops asking about this wait without releasing the step — used when the version was rejected. */
export function suppressWait(wait: StepWait, reason: string, now = Date.now()): StepWait | null {
  const store = db();
  const suppressed = store.tx((): StepWait | null => {
    const task = store.task(wait.taskId);
    const current = task ? waitOf(task) : null;
    if (!task || !current || current.state !== "waiting") return null;
    const next: StepWait = { ...current, state: "suppressed", decision: "rejected", answeredAt: now, reason };
    store.patchTask(task.id, { meta: withWait(task.meta, next), statusReason: reason });
    return next;
  });
  if (suppressed) {
    store.ledger({
      taskId: suppressed.taskId,
      runId: null,
      action: "autonomy.suppress",
      initiator: "person",
      device: null,
      detail: { waitId: suppressed.id, subject: suppressed.subject, version: suppressed.version, reason },
    });
  }
  return suppressed;
}

export interface ActiveWait {
  wait: StepWait;
  task: Task;
}

/**
 * Every step that is still parked, across statuses that can hold one. The scan is over tasks in a
 * waiting status only, so a busy install's queue does not turn the sweep into a full-table read.
 */
export function activeWaits(): ActiveWait[] {
  const out: ActiveWait[] = [];
  for (const task of db().tasksIn(["waiting_input", "waiting_child"])) {
    const wait = waitOf(task);
    if (wait && wait.state === "waiting") out.push({ wait, task });
  }
  return out;
}
