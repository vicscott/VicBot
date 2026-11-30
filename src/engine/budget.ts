import { BOUNDS } from "../config";
import type { Budget, Effort, Run, Task } from "../types";

export type Reserve = Budget;

/** What the runs still in flight have spent, for views that must not wait for a run to end. */
export interface LiveUsage {
  toolCalls: number;
  minutes: number;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
}

export function liveUsage(runs: Run[], now = Date.now()): LiveUsage | null {
  const running = runs.filter((r) => r.status === "running");
  if (!running.length) return null;
  return running.reduce<LiveUsage>(
    (sum, r) => ({
      toolCalls: sum.toolCalls + r.toolCalls,
      minutes: sum.minutes + Math.max(0, now - r.startedAt) / 60_000,
      cost: sum.cost + r.usage.cost,
      input: sum.input + r.usage.input,
      output: sum.output + r.usage.output,
      cacheRead: sum.cacheRead + r.usage.cacheRead,
    }),
    { toolCalls: 0, minutes: 0, cost: 0, input: 0, output: 0, cacheRead: 0 },
  );
}

export function remaining(root: Task): Budget {
  return {
    toolCalls: root.budget.toolCalls - root.used.toolCalls,
    minutes: root.budget.minutes - root.used.minutes,
    cost: root.budget.cost - root.used.cost,
  };
}

/** What one run may spend: its effort ceiling, capped by what the root has left. */
export function reserve(root: Task, effort: Effort): Reserve | null {
  const left = remaining(root);
  if (left.toolCalls <= 0 || left.minutes <= 0.05 || left.cost <= 0) return null;
  const cap = BOUNDS[effort];
  return {
    toolCalls: Math.max(1, Math.min(cap.toolCalls, left.toolCalls)),
    minutes: Math.max(0.5, Math.min(cap.minutes, left.minutes)),
    cost: Math.min(cap.cost, left.cost),
  };
}

export function charge(root: Task, spent: Budget): Budget {
  return {
    toolCalls: root.used.toolCalls + spent.toolCalls,
    minutes: Math.round((root.used.minutes + spent.minutes) * 100) / 100,
    cost: Math.round((root.used.cost + spent.cost) * 10000) / 10000,
  };
}
