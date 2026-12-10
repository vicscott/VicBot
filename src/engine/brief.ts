import { hashText } from "../templates";
import type { Contract, RunBrief, Task } from "../types";

/** A stable copy of the task as one run saw it. JSON is enough: a contract is plain data. */
export function captureBrief(task: Task): RunBrief {
  const contract = JSON.parse(JSON.stringify(task.contract)) as Contract;
  return {
    goal: task.goal,
    contract,
    hash: briefHash(task.goal, contract),
    ...(task.meta.capability ? { capability: task.meta.capability, capabilityRequestId: task.meta.capabilityRequestId || task.meta.articleRequestId } : task.meta.articleReading === "1" || task.meta.articleUnderstanding ? { articleRequestId: task.meta.articleRequestId } : {}),
  };
}

export function briefHash(goal: string, contract: Contract): string {
  return hashText(JSON.stringify({ goal, contract }));
}

/** True when the task changed after the run's brief was captured. */
export function briefChanged(brief: RunBrief, task: Task): boolean {
  return brief.hash !== briefHash(task.goal, task.contract)
    || (!!brief.capabilityRequestId && (brief.capability !== task.meta.capability || brief.capabilityRequestId !== (task.meta.capabilityRequestId || task.meta.articleRequestId)))
    || (!!brief.articleRequestId && brief.articleRequestId !== task.meta.articleRequestId);
}

/** A replaced article request may still be billed, but its result must not overwrite the new request. */
export function articleRequestCurrent(brief: RunBrief | undefined, task: Task): boolean {
  if (!brief) return true;
  if (brief.capabilityRequestId) return brief.capability === task.meta.capability && brief.capabilityRequestId === (task.meta.capabilityRequestId || task.meta.articleRequestId);
  if (task.meta.articleRequestId) return brief.articleRequestId === task.meta.articleRequestId;
  return true;
}
