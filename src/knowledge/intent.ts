import type { Task } from "../types";

/**
 * A knowledge-only run reads the record; it never restores file tools.
 *
 * The semantic decision records its own answer in `semanticKnowledgeOnly`. The older structured
 * markers (`knowledgeOnly`, `readingSnapshot`, a chat role, a memory-source list) are still read so
 * a stale session does not reopen the filesystem. The goal text is deliberately not consulted:
 * guessing an intent from its wording is exactly what the semantic decision replaced.
 */
export function knowledgeOnlyTask(task: Task): boolean {
  if (task.meta.semanticKnowledgeOnly === "1") return true;
  if (task.meta.semanticKnowledgeOnly === "0") return false;
  if (task.meta.knowledgeOnly === "1" || task.meta.readingSnapshot) return true;
  if (task.parentId || task.route !== "explore" || task.meta.browser || task.meta.articleReading || task.meta.research || task.meta.attachmentIds) return false;
  return task.role === "chat" || !!task.meta.memorySources;
}
