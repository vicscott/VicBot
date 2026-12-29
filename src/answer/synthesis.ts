import { historyAccess } from "./access";
import { grantForContext, type Grant } from "../context/scope";
import { db } from "../store";
import type { Task } from "../types";
import { channelGrant, readSnapshot, snapshotValidity } from "./store";
import type { AnswerSnapshot } from "./types";

export interface SynthesisState {
  current: boolean;
  /** A stable reason when the queued synthesis may no longer run. */
  reason: string | null;
  /** The exact view a synthesis was built from, when it had one. */
  snapshot: AnswerSnapshot | null;
  /** The grant to recheck the snapshot and a generated answer with. */
  grant: Grant | null;
  /** The channel's own visibility rule, captured with the task. */
  allowTask: ((task: Task | null) => boolean) | null;
}

const STALE: SynthesisState = { current: true, reason: null, snapshot: null, grant: null, allowTask: null };

/** The snapshot, grant and channel rule behind a queued synthesis. */
export function synthesisState(task: Task): SynthesisState {
  const { readingSnapshot, readingContext, actorScope, actorDevice } = task.meta;
  if (!readingSnapshot) return STALE;
  if (!actorDevice || (actorScope !== "standard" && actorScope !== "full")) {
    return { ...STALE, current: false, reason: "the requesting device or scope is missing" };
  }
  const context = readingContext ? db().task(readingContext) : null;
  if (readingContext && (!context || context.status === "cancelled" || context.meta.mergedInto)) {
    return { ...STALE, current: false, reason: "the conversation that asked no longer exists" };
  }
  const { allowed } = historyAccess(context, { device: actorDevice, scope: actorScope }, task.meta.readingParallel);
  if (context && !allowed(context)) return { ...STALE, current: false, reason: "the conversation is no longer readable" };
  const grant = channelGrant(grantForContext(context?.id ?? null, actorScope), actorDevice, actorScope);
  const snapshot = readSnapshot(readingSnapshot);
  if (!snapshot || !snapshot.items.length) return { ...STALE, current: false, reason: "the answer snapshot is gone" };
  const validity = snapshotValidity(snapshot, grant, undefined, undefined, allowed);
  if (!validity.valid) return { ...STALE, current: false, reason: validity.reason ?? "the snapshot is no longer usable", snapshot, grant, allowTask: allowed };
  return { current: true, reason: null, snapshot, grant, allowTask: allowed };
}

/** A queued synthesis must still be allowed to see the exact view used to build its brief. */
export function synthesisCurrent(task: Task): boolean {
  return synthesisState(task).current;
}
