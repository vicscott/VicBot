import type { Task } from "../../src/types";
import type { Conversation } from "../../src/conversations";

export type World = "talk" | "task";

const hidden = (task: Task) =>
  !!task.meta.mergedInto || task.meta.kind === "semantic-intake" || task.meta.kind === "semantic-preview" || (task.role === "triage" && task.meta.triageDone !== "1");

/**
 * Upgraded installs mark every earlier root conversation `main`, daily chats included, so the kind
 * alone would file them all under Task. Explicit tasks carry delivery coverage even with one worker.
 */
export function worldOf(c: Pick<Conversation, "kind" | "executionId">, task: Task | undefined): World | null {
  if (c.kind === "branch") return null;
  if (!c.executionId) return "talk";
  // shortcut: the task list holds the newest 300, so older conversations stay hidden until the
  // conversation list API returns a title and a time of its own.
  if (!task || hidden(task)) return null;
  return c.kind === 'main' && (task.meta.deliveryCoverage==='1' || task.shape==='orchestrated' || task.meta.knowledgeMaintenance==='1') ? 'task' : 'talk';
}
