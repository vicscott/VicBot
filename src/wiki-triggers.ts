import { createHash } from "node:crypto";
import { flag } from "./flags";
import { grantForTask } from "./context/scope";
import { db } from "./store";
import { enqueueWikiJob, pageId, reportBindingFromBody, reportPageBody, reportProblem, slugFor, type ReportBinding, type Suggestion, type WikiPage } from "./wiki";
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
 *
 * A job carries the report row it came from. The row is resolved here and named in the payload, so
 * the drain can look the row up again instead of trusting whatever the task's result says today: a
 * task keeps one result and a conversation keeps every answer it delivered.
 */

export interface WikiTrigger {
  enqueued: string | null;
  reason: string | null;
}

/**
 * Which delivered report this text is, when the caller did not name one.
 *
 * The row is found by its own words, not by the task's latest result. Two reports with the same body
 * cannot be told apart from the text alone, so that case is refused with a reason rather than
 * resolved by picking the newest: naming the wrong row is how a correct page inherits a wrong check.
 */
function bindReport(task: Task, body: string, named?: number): { ref: ReportBinding | null; problem: string | null } {
  const rows = db()
    .db.query("SELECT id, text, delivery FROM thread WHERE task_id = ? AND author = 'host' AND kind = 'report' ORDER BY id DESC")
    .all(task.id) as { id: number; text: string; delivery: string }[];
  if (named !== undefined) {
    const row = rows.find((entry) => Number(entry.id) === named);
    if (!row) return { ref: null, problem: "report row #" + named + " does not exist on this task" };
    if (row.text.trim() !== body) return { ref: null, problem: "the named report does not match this text" };
    return { ref: { taskId: task.id, threadId: named }, problem: null };
  }
  if (!rows.length) return { ref: null, problem: "no delivered report exists for this task" };
  const same = rows.filter((row) => row.text.trim() === body);
  if (same.length === 1) {
    const only = same[0]!;
    if (only.delivery !== "sent") return { ref: null, problem: "report #" + only.id + " was not delivered to the person" };
    return { ref: { taskId: task.id, threadId: Number(only.id) }, problem: null };
  }
  if (same.length > 1) return { ref: null, problem: same.length + " reports of this task have this text; name the row" };
  return { ref: null, problem: "no report of this task carries this text" };
}

export function queueWikiFromReport(task: Task, text: string, now = Date.now(), reportThreadId?: number): WikiTrigger {
  // A permission is not a flag: no grant, no job, whatever the switch says.
  const grant = grantForTask(task);
  if (!grant.knowledge) return { enqueued: null, reason: "this role does not read or write organized knowledge" };
  if (!flag("wiki.write")) return { enqueued: null, reason: "wiki.write is off" };
  if (task.status !== "done") return { enqueued: null, reason: `the task is ${task.status}, not an accepted outcome` };
  const body = text.trim();
  if (body.length < 80) return { enqueued: null, reason: "the answer is too short to be a page" };
  // A candidate rests on a delivered answer or on nothing at all. The op is refused here when the
  // conflict is already on the record; when it lands later, the drain refuses it.
  const binding = bindReport(task, body, reportThreadId);
  if (!binding.ref) return { enqueued: null, reason: binding.problem ?? "missing report" };
  const blocked = reportProblem(binding.ref, body);
  if (blocked) return { enqueued: null, reason: blocked };
  const title = (task.title || task.goal).trim().slice(0, 80);
  const slug = slugFor(title, (task.meta.project ?? "").trim());
  const job = enqueueWikiJob(
    {
      pageId: pageId("topics", slug),
      reason: "task-done",
      payload: JSON.stringify({
        kind: "topics",
        title,
        body: reportPageBody(title, body, binding.ref),
        scope: grant.scopes.find((scope) => scope.startsWith("proj:")) ?? grant.scopes.find((scope) => scope.startsWith("personal:")) ?? `conv:${task.id}`,
        project: (task.meta.project ?? "").trim(),
        sources: [{ id: task.id, kind: "task", version: String(task.updatedAt) }],
        report: binding.ref,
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

export interface WikiReportUpdate {
  suggestion: Suggestion;
  binding: ReportBinding;
  reportThreadId: number;
}

/**
 * A newer page body drawn from an actual delivered report, without publishing it.
 *
 * Only the latest delivered report is eligible. An unchecked replacement cannot resurrect an
 * older conclusion. A null page means a first draft in an explicitly authorized project.
 * A row is usable only when the same checks the delivery trigger applies (`reportProblem`)
 * still accept it. The returned suggestion is a candidate for the review
 * inbox: `reportUpdateForPage` never writes a page and never enqueues a job, so nothing changes until
 * a person accepts it.
 *
 * A conflict in a newer report is returned as `conflict` rather than hidden behind an older, still
 * consistent report: the page's task has said two different things, and that is a person's decision.
 */
export function reportUpdateForPage(task: Task, page: WikiPage | null): { update: WikiReportUpdate | null; conflict: string | null } {
  if (!flag("wiki.write")) return { update: null, conflict: null };
  if ((page && page.kind !== 'topics') || task.status !== 'done' || task.parentId || task.meta.mergedInto ||
      task.meta.actorScope === 'notify' || task.meta.knowledgeMaintenance === '1' || task.resultInvalid || task.meta.deliveryInvalid === '1') return { update: null, conflict: null };
  const grant = grantForTask(task);
  if (!grant.knowledge) return { update: null, conflict: null };
  if (page && reportBindingFromBody(page.body)?.taskId !== task.id) return { update: null, conflict: null };
  const rows = db()
    .db.query("SELECT id, text, delivery FROM thread WHERE task_id = ? AND author = 'host' AND kind = 'report' AND delivery='sent' ORDER BY id DESC LIMIT 1")
    .all(task.id) as { id: number; text: string; delivery: string }[];
  const title = (task.title || task.goal).trim().slice(0, 80);
  const project = (task.meta.project ?? "").trim();
  const scope = grant.scopes.find((entry) => entry.startsWith("proj:")) ?? grant.scopes.find((entry) => entry.startsWith("personal:")) ?? `conv:${task.id}`;
  for (const row of rows) {
    if (row.delivery !== "sent") continue;
    const words = row.text.trim();
    if (words.length < 80) continue;
    const binding: ReportBinding = { taskId: task.id, threadId: Number(row.id) };
    const checked = reportProblem(binding, words);
    if (checked) {
      if (checked.startsWith("the delivered answer conflicts")) return { update: null, conflict: checked };
      // A report without a delivered-answer check cannot inherit the check by being newer.
      continue;
    }
    const suggestion: Suggestion = {
      kind: "topics",
      title,
      body: reportPageBody(title, words, binding),
      scope,
      project,
      sources: [{ id: task.id, kind: "task", version: String(task.updatedAt) }],
      expectedVersion: page?.version ?? 0,
    };
    const pageProblem = reportProblem(binding, suggestion.body, suggestion);
    if (pageProblem) {
      if (pageProblem.startsWith("the delivered answer conflicts") || pageProblem.startsWith("the report page no longer matches")) {
        return { update: null, conflict: pageProblem };
      }
      continue;
    }
    // The newest usable report already produced this page: there is no report update to suggest.
    if (suggestion.body === page?.body) return { update: null, conflict: null };
    return { update: { suggestion, binding, reportThreadId: Number(row.id) }, conflict: null };
  }
  return { update: null, conflict: null };
}
