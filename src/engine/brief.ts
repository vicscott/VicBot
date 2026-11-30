import { hashText } from "../templates";
import type { Contract, RunBrief, Task } from "../types";

/** A stable copy of the task as one run saw it. JSON is enough: a contract is plain data. */
export function captureBrief(task: Task): RunBrief {
  const contract = JSON.parse(JSON.stringify(task.contract)) as Contract;
  return { goal: task.goal, contract, hash: briefHash(task.goal, contract) };
}

export function briefHash(goal: string, contract: Contract): string {
  return hashText(JSON.stringify({ goal, contract }));
}

/** True when the task changed after the run's brief was captured. */
export function briefChanged(brief: RunBrief, task: Task): boolean {
  return brief.hash !== briefHash(task.goal, task.contract);
}
