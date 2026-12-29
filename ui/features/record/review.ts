import type { GoalOmissionReview, GoalRequirement } from "../../../src/reviewer/goal-omission";
import type { Status } from "../../../src/types";

/** The part of one review record this page reads. Older records may have no summary at all. */
export interface ReviewSummary {
  observations: number;
  failures: number;
  unconfirmedInInterval: number;
  lastStatus: Status | null;
  goalReview?: GoalOmissionReview | null;
  /** The task whose completion the goal check read. Absent on records written before it was kept. */
  taskId?: string | null;
}

export interface ReviewBatch {
  firstSeq: number;
  lastSeq: number;
  counts: Record<string, number>;
  summary: ReviewSummary | null;
}

export interface ReviewSplit {
  /** The latest batch that saw a completion, shown once as the final check. */
  final: ReviewBatch | null;
  /** Every other batch, oldest first. This is history, not a second final check. */
  history: ReviewBatch[];
}

/** A goal finding is final only when its batch contains the completion event it was judged at. */
export const hasFinalCheck = (batch: ReviewBatch): boolean => !!batch.summary?.goalReview?.final;

/** Older batches keep their own findings on record, but only the newest completion is the final check. */
export function splitReviews(batches: readonly ReviewBatch[], events: readonly { type: string; taskId: string | null; phase: string | null; seq: number }[] = [], taskId?: string | null): ReviewSplit {
  let final: ReviewBatch | null = null;
  for (const batch of batches) {
    if (!hasFinalCheck(batch) || (taskId && batch.summary?.taskId && batch.summary.taskId !== taskId)) continue;
    if (!final || batch.lastSeq > final.lastSeq) final = batch;
  }
  // Never rewrite an old receipt after a brief edit or let another task's completion certify this one.
  const goal = final?.summary?.goalReview;
  const owner = final?.summary?.taskId ?? taskId;
  if (goal?.superseded || (owner && goal?.final && goal.revision != null && events.some(event =>
    event.type === 'brief' && event.taskId === owner && event.seq > goal.final!.seq && Number(event.phase) > goal.revision!))) final = null;
  return { final, history: final ? batches.filter((batch) => batch !== final) : [...batches] };
}

export interface GoalGroups {
  /** Missing evidence: these have a real action path. */
  todo: GoalRequirement[];
  /** Read-only requirements that only a person or reviewer can confirm. */
  verify: GoalRequirement[];
  covered: number;
}

export function goalGroups(goal: GoalOmissionReview): GoalGroups {
  return {
    todo: goal.items.filter((item) => item.state === "omitted"),
    verify: goal.items.filter((item) => item.state === "unverified"),
    covered: Math.max(0, goal.covered),
  };
}

export type CheckKind = "done" | "omitted" | "unverified" | "unknown" | "none";

/** The five outcomes that read differently in the final-check heading. */
export function checkKind(goal: GoalOmissionReview): CheckKind {
  if (goal.status === "covered") return "done";
  if (goal.status === "omitted") return "omitted";
  if (goal.status === "unverified") return "unverified";
  if (goal.status === "empty") return "none";
  return "unknown";
}
