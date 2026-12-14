import { createHash } from "node:crypto";
import { flag } from "./flags";
import { grantForTask } from "./context/scope";
import { enqueueWikiJob, pageId, slugFor } from "./wiki";
import type { Task } from "./types";

/**
 * What turns an accepted round into a wiki job.
 *
 * Only an accepted outcome: a report row that reached the person, on a task that is done. A failed,
 * cancelled or reworked task has nothing to record, and a draft nobody accepted is not a conclusion.
 *
 * The queue is a separate step on purpose. Deciding to write is cheap and must never fail an answer;
 * writing is reviewed and can be refused (no source, hand edit, conflict). That refusal happens in
 * `drainWikiQueue`, after the person already has their answer.
 */

export interface WikiTrigger {
  enqueued: string | null;
  reason: string | null;
}

export function queueWikiFromReport(task: Task, text: string, now = Date.now()): WikiTrigger {
  // A permission is not a flag: no grant, no job, whatever the switch says.
  const grant = grantForTask(task);
  if (!grant.knowledge) return { enqueued: null, reason: "this role does not read or write organized knowledge" };
  if (!flag("wiki.write")) return { enqueued: null, reason: "wiki.write is off" };
  if (task.status !== "done") return { enqueued: null, reason: `the task is ${task.status}, not an accepted outcome` };
  const body = text.trim();
  if (body.length < 80) return { enqueued: null, reason: "the answer is too short to be a page" };
  const title = (task.title || task.goal).trim().slice(0, 80);
  const slug = slugFor(title, (task.meta.project ?? "").trim());
  const job = enqueueWikiJob(
    {
      pageId: pageId("topics", slug),
      reason: "task-done",
      payload: JSON.stringify({
        kind: "topics",
        title,
        body: `## ${title}\n\n${body.slice(0, 2400)}\n\n_Accepted from task ${task.id}._`,
        scope: grant.scopes.find((scope) => scope.startsWith("proj:")) ?? grant.scopes.find((scope) => scope.startsWith("personal:")) ?? `conv:${task.id}`,
        project: (task.meta.project ?? "").trim(),
        sources: [{ id: task.id, kind: "task", version: String(task.updatedAt) }],
      }),
    },
    now,
  );
  return { enqueued: job.id, reason: null };
}

/** A stable id for a page suggested by a round, so the same round cannot queue twice. */
export function wikiJobId(taskId: string, at: number): string {
  return `wj_${createHash("sha256").update(`${taskId}\0${at}`).digest("hex").slice(0, 12)}`;
}
