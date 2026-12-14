import { flag } from "../flags";
import { conversationScope } from "../recent-topic";
import { grantForTask } from "../context/scope";
import type { Status, Task } from "../types";
import { alive, ephemeral, finish, spawnEphemeral, submit, syncUsage, type EphemeralBot, type EphemeralStatus } from "./ephemeral";
import { db } from "../store";
import { admissionFor, currentAttempt, revokeAttempt } from "../engine/attempt";

/**
 * Temporary bots as the engine actually uses them.
 *
 * `createTask` registers the child as a role instance with its own expiry, ref list and budget, and
 * `settle` ends it. The identifier is the child task's own id, so the task record and the bot record
 * are the same thing seen twice rather than two records that must be reconciled.
 *
 * Nothing here may fail a run: a bookkeeping table that can block work is worse than the leak it was
 * added to prevent.
 */

const TOOLS: Record<string, string[]> = {
  explore: ["read", "retrieve", "cite"],
  build: ["read", "write"],
  operate: ["read", "network", "external"],
};

function refs(parent: Task): string[] {
  const grant = grantForTask(parent);
  const refs = grant.scopes.filter((scope) => scope.startsWith("conv:") || scope.startsWith("proj:"));
  // A child may always read the conversation it belongs to, and a project only when the parent holds
  // it: this is the list the child's own grant is narrowed from.
  if (!refs.includes(conversationScope(parent.rootId || parent.id))) refs.push(conversationScope(parent.rootId || parent.id));
  return [...new Set(refs)];
}

export function registerChild(child: Task, parent: Task, now = Date.now()): { bot: EphemeralBot | null; problems: string[] } {
  if (!flag("bots.ephemeral")) return { bot: null, problems: ["bots.ephemeral is off"] };
  const minutes = Math.max(1, Math.min(child.budget.minutes, 240));
  const result = spawnEphemeral(
    grantForTask(parent),
    {
      parentId: parent.id,
      objective: child.title || child.goal,
      allowedRefs: refs(parent),
      tools: TOOLS[child.route ?? "explore"] ?? TOOLS.explore!,
      role: "temporary",
      budget: { ...child.budget },
      // A child outlives its turn but not its budget: the deadline is the time it is allowed to take.
      expiresAt: now + minutes * 60_000,
      output: { accepts: ["findings", "evidence", "artifact", "memory"], maxChars: 4000 },
    },
    now,
    { instanceId: child.id },
  );
  return { bot: result.bot, problems: result.problems };
}

function statusFor(status: Status): EphemeralStatus {
  if (status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  // A failure and a lost parent look the same from the bot's side: the work will not continue, and a
  // late result must not be accepted. The problem string keeps the reason the task recorded.
  return "lost";
}

/**
 * Ends the child when its task ends.
 *
 * The order matters: the result is offered while the instance is still running, the meter is copied
 * from the task, and only then is the instance closed. A submission after the close is refused by
 * design, so closing first would throw away the one result the child produced.
 */
export function settleChild(child: Task, to: Status, reason: string | null = null, now = Date.now()): { ended: EphemeralBot | null; problems: string[] } {
  const problems: string[] = [];
  const existing = ephemeral(child.id);
  if (!existing) return { ended: null, problems };
  const usage = syncUsage(child.id, child.used, now);
  if (usage.over) problems.push("the child spent past its budget");
  if (to === "done" && child.result && child.result.trim().length >= 20) {
    const submitted = submit(child.id, { kind: "findings", ref: `conv:${child.rootId}`, body: child.result.trim().slice(0, 3800) }, now);
    if (!submitted.accepted) problems.push(...submitted.problems);
  }
  const ended = finish(child.id, statusFor(to), to === "done" ? null : reason ?? `the task ended as ${to}`, now);
  return { ended, problems };
}

/** Reads the bot record for a child task, when one exists. */
export function childBot(taskId: string): EphemeralBot | null {
  return ephemeral(taskId);
}

export interface ChildGate {
  /** True when this child may run now. */
  ok: boolean;
  /** Why it may not, in a sentence a person can act on. */
  reason: string | null;
  /** The status the child should move to when it may not run. A withdrawn permission cancels. */
  status: "blocked" | "failed" | "cancelled" | null;
}

/**
 * Whether a child may run, checked at every start rather than once at creation.
 *
 * Registration can fail (four siblings already running, a scope the parent does not hold, a budget
 * with nothing left), an instance can be cancelled by a person, a deadline can pass while a task sits
 * in the queue, a parent can be revoked, and a budget can be spent between two attempts. All five are
 * the same question at run time — *is this child still authorised and still funded* — and answering it
 * only at creation is how a cancelled helper produces one more run.
 *
 * With `bots.ephemeral` off this is a no-op: the flag turns the bookkeeping off, not the ability to
 * work, and a run must not depend on an experiment being enabled.
 */
/**
 * Whether a child may run, asked at every start rather than once at creation.
 *
 * The answer is derived, never stored twice: the temporary-bot record says what the person or the
 * engine did to the instance, and `admissionFor` says whether the authorisation behind it still holds.
 * Both are needed and neither may be skipped — an instance can be closed while the parent is fine, and
 * a parent can lose a project while the instance is still running.
 *
 * The flag's meaning is explicit, because the review found the old one inconsistent in both
 * directions: with `bots.ephemeral` on, a child must have been registered; with it off, a child that was
 * never tracked falls back to ordinary task semantics (legacy), while a child that *was* tracked keeps
 * the state it reached. Turning the feature off therefore cannot revive a closed instance, and turning
 * it on cannot block a child that never used the feature.
 */
export function childGate(task: Task, now = Date.now()): ChildGate {
  if (!task.parentId) return { ok: true, reason: null, status: null };
  const bot = ephemeral(task.id);
  if (bot) {
    if (bot.status !== "running") {
      return { ok: false, reason: `the temporary bot is ${bot.status}${bot.problem ? `: ${bot.problem}` : ""}`, status: "blocked" };
    }
    if (bot.expiresAt <= now) {
      finish(task.id, "expired", "the deadline passed", now);
      return { ok: false, reason: "the deadline passed before this run started", status: "blocked" };
    }
  } else if (task.meta.ephemeralLegacy === "1") {
    // Created while the machinery was off, so it never had an instance to lose. Turning the feature
    // back on does not retroactively require one: the task is an ordinary sub-task, and its own
    // authorisation and budget are checked below like any other.
    return admissionResult(task, now);
  } else if (flag("bots.ephemeral")) {
    return { ok: false, reason: "this child was never registered as a temporary bot, so it has no authorisation to run", status: "blocked" };
  }
  // With the flag off and no instance record there is nothing to consult: the child is an ordinary
  // sub-task and the engine's own task rules apply. That is the fallback the review asked us to keep.
  if (!bot && !flag("bots.ephemeral") && !currentAttempt(task.id)) return { ok: true, reason: null, status: null };
  return admissionResult(task, now);
}

/** The shared tail of the gate: the task's own authorisation, budget and deadline. */
function admissionResult(task: Task, now: number): ChildGate {
  const admission = admissionFor(task, now);
  if (!admission.ok) {
    const next = admission.status;
    return { ok: false, reason: admission.reason, status: next === "failed" || next === "cancelled" ? next : "blocked" };
  }
  return { ok: true, reason: null, status: null };
}

/** Ends a child that may not run, so it stops being billed and cannot be retried into the same hole. */
export function closeAfterRefusal(task: Task, reason: string, status: "blocked" | "failed" = "blocked", now = Date.now()): EphemeralBot | null {
  // The permission ends before the row does, so a run that is already in flight cannot keep writing
  // while the instance is being closed.
  revokeAttempt(task.id, reason, now);
  const bot = ephemeral(task.id);
  if (!bot || bot.status !== "running") return bot;
  return finish(task.id, status === "failed" ? "lost" : "cancelled", reason, now);
}
