import { flag } from "../flags";
import { currentTrace, linkTrace, openTrace, openTracesForTask } from "../trace";
import { branchAccessProblem } from './research-access';
import { db, newId } from "../store";
import { FINAL, type Role, type Status, type Task } from "../types";
import type { Capability } from "../context/scope";
import { conversationScope } from "../recent-topic";
import { grantDigest, grantForTask, type Grant } from "../context/scope";
import { delegatedCaps } from "../context/delegation";
import { ephemeral, finish, type EphemeralBot } from "../bots/ephemeral";
import { stopRun } from "./live";

/**
 * The one authority on whether a task may execute right now — and *as which attempt*.
 *
 * A task is the durable record; an attempt is one try at it, with the authorisation it was granted,
 * the deadline it was given and the budget it is spending. Retries open new attempts.
 *
 * The second review's lesson was that one decision in four places is a decision in none. The third
 * review's lesson is the next one down: an attempt looked up **by task** is not an identity. A run that
 * started under attempt 1 could borrow attempt 2's permission, write its file and even close attempt 2,
 * because every check asked "what is this task's latest attempt" instead of "is the attempt this run
 * belongs to still the one that may run". So every check here takes an attempt id and refuses when the
 * attempt is not the current one, and closing takes an id rather than a task.
 *
 * What this file deliberately is not: a scheduler. It answers a question about one attempt and stops
 * what is already running. Choosing what runs next stays with the worker that already does it.
 */

export type AttemptState = "issued" | "running" | "succeeded" | "revoked" | "expired" | "failed";

export interface Attempt {
  attemptId: string;
  taskId: string;
  seq: number;
  state: AttemptState;
  reason: string | null;
  issuedAt: number;
  deadlineAt: number | null;
  closedAt: number | null;
  /** The scopes this attempt was granted, so a later withdrawal is a subtraction, not a guess. */
  scopes: string[];
  /** The capabilities the authorising grant held when this attempt was issued. */
  caps: Record<Capability, boolean>;
  /** Whether organized knowledge was part of what was granted. */
  knowledge: boolean;
  grantDigest: string;
  /** `parent` when the authorisation came from the parent's grant; `self` for a top-level task. */
  basis: "parent" | "self";
  runId: string | null;
  /** How this attempt came to exist: a first turn, a person's retry, a recovery after a restart. */
  origin: string;
  /** The request that caused this try. The turn's spans are charged to it, not to the task's newest trace. */
  traceId: string | null;
}

export interface Refusal {
  ok: false;
  reason: string;
  /** What the task should become. Null means: leave the status alone, this is a stale event. */
  status: Status | null;
  /** Which attempt the refusal is about, when one was named. */
  attemptId: string | null;
  /** False when the refusal is about something other than a live attempt (a task already finished). */
  live: boolean;
}

export interface Allowed {
  ok: true;
  reason: null;
  status: null;
  attempt: Attempt | null;
  attemptId: string | null;
  live: true;
}

export type Permit = Allowed | Refusal;

const ALLOWED: Allowed = { ok: true, reason: null, status: null, attempt: null, attemptId: null, live: true };

/** Statuses a late or repeated event may not take a task out of. */
export const SEALED: readonly Status[] = ["done", "cancelled"];

let schemaFor: unknown = null;

function columns(store: ReturnType<typeof db>): Set<string> {
  const rows = store.db.query("PRAGMA table_info(task_attempt)").all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

/**
 * The trace a subtask's work belongs to, opened on first use and reused after that.
 *
 * Null for a root task: a task with no parent and no request in scope was not asked for by a message,
 * and inventing a trace for it would put work nobody asked for into the measurement of what they asked
 * for.
 */
function traceForSubtask(taskId: string): string | null {
  const task = db().task(taskId);
  if (!task?.parentId) return null;
  const open = openTracesForTask(taskId);
  if (open.length) return open[0]!.traceId;
  const traceId = openTrace();
  linkTrace(traceId, taskId);
  return traceId;
}

function handle() {
  const store = db();
  if (schemaFor !== store.db) {
    store.db.run(`CREATE TABLE IF NOT EXISTS task_attempt (
      attempt_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      state TEXT NOT NULL,
      reason TEXT,
      issued_at INTEGER NOT NULL,
      deadline_at INTEGER,
      closed_at INTEGER,
      scopes TEXT NOT NULL,
      grant_digest TEXT NOT NULL,
      basis TEXT NOT NULL,
      run_id TEXT,
      trace_id TEXT
    )`);
    // Two columns were added after the table existed. Adding them in place keeps the migration
    // additive: a row written before them reads as "no capability was recorded", which is refused
    // rather than assumed (see permitFor).
    const have = columns(store);
    if (!have.has("caps")) store.db.run("ALTER TABLE task_attempt ADD COLUMN caps TEXT");
    if (!have.has("knowledge")) store.db.run("ALTER TABLE task_attempt ADD COLUMN knowledge INTEGER");
    if (!have.has("origin")) store.db.run("ALTER TABLE task_attempt ADD COLUMN origin TEXT");
    if (!have.has("trace_id")) store.db.run("ALTER TABLE task_attempt ADD COLUMN trace_id TEXT");
    store.db.run("CREATE INDEX IF NOT EXISTS task_attempt_task ON task_attempt (task_id, seq DESC)");
    schemaFor = store.db;
  }
  return store;
}

function bool(value: unknown): boolean {
  return value === 1 || value === true || value === "1";
}

function caps(value: unknown): Record<Capability, boolean> {
  const empty = { read: false, retrieve: false, cite: false, write: false, network: false, external: false, handoff: false };
  if (typeof value !== "string") return empty;
  try {
    const parsed = JSON.parse(value) as Partial<Record<Capability, boolean>>;
    return { ...empty, ...parsed };
  } catch {
    return empty;
  }
}

function row(input: Record<string, unknown>): Attempt {
  return {
    attemptId: String(input.attempt_id),
    taskId: String(input.task_id),
    seq: Number(input.seq),
    state: String(input.state) as AttemptState,
    reason: input.reason === null || input.reason === undefined ? null : String(input.reason),
    issuedAt: Number(input.issued_at),
    deadlineAt: input.deadline_at === null || input.deadline_at === undefined ? null : Number(input.deadline_at),
    closedAt: input.closed_at === null || input.closed_at === undefined ? null : Number(input.closed_at),
    scopes: JSON.parse(String(input.scopes)) as string[],
    caps: caps(input.caps),
    knowledge: bool(input.knowledge),
    grantDigest: String(input.grant_digest),
    basis: String(input.basis) as "parent" | "self",
    runId: input.run_id === null || input.run_id === undefined ? null : String(input.run_id),
    origin: input.origin === null || input.origin === undefined ? "turn" : String(input.origin),
    traceId: input.trace_id === null || input.trace_id === undefined ? null : String(input.trace_id),
  };
}

export function attemptById(attemptId: string): Attempt | null {
  const found = handle().db.query("SELECT * FROM task_attempt WHERE attempt_id = ?").get(attemptId) as Record<string, unknown> | null;
  return found ? row(found) : null;
}

export function currentAttempt(taskId: string, now = Date.now()): Attempt | null {
  const found = handle()
    .db.query("SELECT * FROM task_attempt WHERE task_id = ? ORDER BY seq DESC LIMIT 1")
    .get(taskId) as Record<string, unknown> | null;
  if (!found) return null;
  const attempt = row(found);
  // A deadline that passed while nothing was looking is not an authorisation that renews itself.
  if ((attempt.state === "issued" || attempt.state === "running") && attempt.deadlineAt !== null && attempt.deadlineAt <= now) {
    return close(attempt.attemptId, "expired", "the attempt's deadline passed", now) ?? attempt;
  }
  return attempt;
}

/** Whether an attempt id is still the one that may act for its task. */
export function isCurrent(attempt: Attempt | null, now = Date.now()): boolean {
  if (!attempt) return false;
  const live = currentAttempt(attempt.taskId, now);
  return !!live && live.attemptId === attempt.attemptId && (live.state === "issued" || live.state === "running");
}

function close(attemptId: string, state: AttemptState, reason: string | null, now: number): Attempt | null {
  handle()
    .db.query("UPDATE task_attempt SET state = ?, reason = ?, closed_at = ? WHERE attempt_id = ? AND state IN ('issued','running')")
    .run(state, reason, now, attemptId);
  return attemptById(attemptId);
}

/**
 * The grant a task's work actually runs under.
 *
 * A child holds what its parent holds: registration hands the parent's grant to the instance, so that
 * is the authorisation behind the work. Deriving it here, from the parent's record *now*, is what makes
 * a later change visible — and it is the reason a role change on the parent can withdraw a write that
 * was allowed an hour ago.
 */
export function effectiveGrant(task: Task, parent: Task | null = task.parentId ? db().task(task.parentId) : null): { grant: Grant; basis: "parent" | "self"; scopes: string[] } {
  if (!parent) {
    const grant = grantForTask(task);
    // The person can lend a capability to the task they started — that is the origin of the permission,
    // not a role change, and it is bounded by folder and deadline like any other loan.
    const lent = delegatedCaps(task);
    if (!lent.length) return { grant, basis: "self", scopes: [...grant.scopes] };
    const caps: Grant["caps"] = { ...grant.caps };
    for (const cap of lent) caps[cap] = true;
    return { grant: { ...grant, caps }, basis: "self", scopes: [...grant.scopes] };
  }
  const inherited = grantForTask(parent);
  const own = conversationScope(task.rootId || task.id);
  const scopes = inherited.scopes.filter((scope) => scope.startsWith("conv:") || scope.startsWith("proj:"));
  if (!scopes.includes(own)) scopes.push(own);
  // A parent's role is a ceiling, not a grant. Write, network reach and external reach are the
  // capabilities that cross a boundary, so a child holds them only when a task or the person lent them
  // to it — for this folder, until that deadline, checked again on every read. Reading, citing and
  // handing off are inherited, because they stay inside what the parent may already read.
  //
  // Inheriting the parent's role instead was the fourth review's finding: a revoked or expired loan left
  // `delegatedCaps` empty, the child quietly kept the parent's write, and every limit delegation exists
  // for became decorative.
  const caps: Grant["caps"] = { ...inherited.caps };
  for (const cap of EXPLICIT_CAPS) caps[cap] = false;
  for (const cap of delegatedCaps(task)) caps[cap] = true;
  return { grant: { ...inherited, caps }, basis: "parent", scopes: [...new Set(scopes)] };
}

/** The scopes a task's work is authorised to read, derived the same way every time. */
export function authorisedScopes(task: Task, parent: Task | null = task.parentId ? db().task(task.parentId) : null): { scopes: string[]; basis: "parent" | "self"; grant: Grant } {
  return effectiveGrant(task, parent);
}

/**
 * The capabilities a child may only hold by an explicit loan.
 *
 * A route says what the work needs; a parent's role says how far the work may go. Neither is a grant to
 * *this* child: writing a file, reaching the network and acting outside are the three a person authorises
 * deliberately, and they are the three a delegation records.
 */
export const EXPLICIT_CAPS: readonly Capability[] = ["write", "network", "external"];

/** What a route has to be able to do. Read is implicit and always held by the authorising grant. */
export function requiredCaps(task: Task): Capability[] {
  if (task.route === "build") return ["write"];
  if (task.route === "operate") return ["external"];
  return [];
}

/** Whether this task's role reads organized knowledge at all. */
function needsKnowledge(task: Task): boolean {
  return task.meta.kind === "librarian" || (task.role as Role) === "triage" || (task.role as Role) === "chair";
}

/**
 * Opens one try at a task. The only way an attempt comes into existence.
 *
 * Called at the entry of a turn that has already decided this event is a new request, a retry or a
 * recovery — never by the executor, and never because the previous attempt turned out to be invalid.
 * That distinction is the whole of review finding P0-2: an executor that can issue its own permission
 * when the old one lapsed has no permission model at all.
 */
export function openAttempt(
  task: Task,
  now = Date.now(),
  reason = "turn started",
  origin = "turn",
  traceId: string | null = currentTrace(),
): Attempt {
  const store = handle();
  const previous = store.db.query("SELECT seq FROM task_attempt WHERE task_id = ? ORDER BY seq DESC LIMIT 1").get(task.id) as { seq: number } | null;
  const seq = (previous?.seq ?? 0) + 1;
  // An attempt whose turn never started is not left open behind this one: it would be a second live
  // permission for the same task, which is the duplication this table exists to prevent.
  store.db.query("UPDATE task_attempt SET state = 'failed', reason = ?, closed_at = ? WHERE task_id = ? AND state IN ('issued','running')").run("superseded by a newer attempt", now, task.id);
  const { grant, basis, scopes } = effectiveGrant(task);
  const instance = ephemeral(task.id);
  // A child runs because someone's request asked for it, but it is not that request: it has its own
  // budget, its own attempt and its own end. Its spans go on a trace of its own, named by its own task,
  // and the causality stays a fact in the record — `tasks.parent_id` — instead of a process-wide
  // "current request" that a child's worker would have to inherit and could get wrong. One open trace
  // per child is reused across its attempts, so a retry does not become a second request.
  const trace = (traceId ?? currentTrace()) ?? traceForSubtask(task.id);
  const attempt: Attempt = {
    attemptId: `ta_${newId().slice(0, 12)}`,
    taskId: task.id,
    seq,
    state: "issued",
    reason,
    issuedAt: now,
    deadlineAt: instance?.expiresAt ?? null,
    closedAt: null,
    scopes,
    caps: { ...grant.caps },
    knowledge: grant.knowledge,
    grantDigest: grantDigest(grant),
    basis,
    runId: null,
    origin,
    traceId: trace,
  };
  store.db
    .query("INSERT INTO task_attempt (attempt_id, task_id, seq, state, reason, issued_at, deadline_at, closed_at, scopes, caps, knowledge, grant_digest, basis, run_id, origin, trace_id) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, ?)")
    .run(attempt.attemptId, attempt.taskId, attempt.seq, attempt.state, attempt.reason, attempt.issuedAt, attempt.deadlineAt, JSON.stringify(attempt.scopes), JSON.stringify(attempt.caps), attempt.knowledge ? 1 : 0, attempt.grantDigest, attempt.basis, attempt.origin, attempt.traceId);
  db().event(task.id, null, { kind: "permit", action: "opened", attemptId: attempt.attemptId, reason });
  return attempt;
}

/**
 * Whether a turn may open an attempt at all, decided at the scheduler entry.
 *
 * The previous attempt's state is the answer. A revoked or superseded attempt means the authorisation
 * was taken away; a start event that arrives afterwards cannot renew it, which is what the review's
 * "queued revoked then start" case did. Only an explicit authorisation — a person's retry, a recovery
 * the engine itself decided on — may follow one of those.
 */
export function mayOpenAttempt(task: Task, kinds: readonly string[]): { ok: boolean; reason: string | null } {
  const last = currentAttempt(task.id);
  if (!last) return { ok: true, reason: null };
  if (last.state === "issued" || last.state === "running") return { ok: false, reason: "an attempt is already open" };
  if (last.state === "revoked") {
    const explicit = kinds.some((kind) => kind === "retry" || kind === "recover" || kind === "answer" || kind === "note");
    return explicit ? { ok: true, reason: null } : { ok: false, reason: "the permission for this task was revoked; a new attempt needs an explicit request" };
  }
  if (last.state === "expired") {
    const explicit = kinds.some((kind) => kind === "retry" || kind === "recover" || kind === "start" || kind === "note" || kind === "answer" || kind === "verify" || kind === "rework");
    return explicit ? { ok: true, reason: null } : { ok: false, reason: "the previous attempt expired" };
  }
  return { ok: true, reason: null };
}

export function markRunning(attemptId: string, runId: string | null): Attempt | null {
  handle().db.query("UPDATE task_attempt SET state = 'running', run_id = ? WHERE attempt_id = ? AND state IN ('issued','running')").run(runId, attemptId);
  return attemptById(attemptId);
}

/** Ends one attempt by its own id. A later attempt is never touched, and a repeat is a no-op. */
export function endAttemptById(attemptId: string, state: AttemptState, reason: string | null = null, now = Date.now()): Attempt | null {
  return close(attemptId, state, reason, now);
}

/** Ends the attempt a run belongs to, which is the only one that run may close. */
export function endAttemptForRun(runId: string, state: AttemptState, reason: string | null = null, now = Date.now()): Attempt | null {
  const found = handle().db.query("SELECT * FROM task_attempt WHERE run_id = ? ORDER BY seq DESC LIMIT 1").get(runId) as Record<string, unknown> | null;
  if (!found) return null;
  const attempt = row(found);
  if (!isCurrent(attempt, now) && attempt.state !== state) return attempt;
  return close(attempt.attemptId, state, reason, now);
}

export function endAttempt(taskId: string, state: AttemptState, reason: string | null = null, now = Date.now()): Attempt | null {
  const attempt = currentAttempt(taskId, now);
  if (!attempt) return null;
  return close(attempt.attemptId, state, reason, now);
}

/**
 * Takes the permission away and stops what is running under it.
 *
 * The stop is the ordinary mechanism — the same kill a person's cancel sends — but it is not recorded
 * as an interruption: a revocation is the end of an authorisation, not a decision about the work, and
 * the two are reported differently.
 */
export function revokeAttempt(taskId: string, reason: string, now = Date.now()): Attempt | null {
  const attempt = currentAttempt(taskId, now);
  stopRun(taskId);
  if (!attempt) return null;
  const closed = close(attempt.attemptId, "revoked", reason, now);
  // A parked recovery owns no live permit. Invalidate its future wake even if close was a no-op.
  const parked = db().task(taskId);
  if (parked?.status === 'waiting_timer' && parked.meta.interruptionRetry) {
    db().patchTask(taskId, {meta:{...parked.meta, revokedRecovery: parked.meta.interruptionRetry}});
  }
  db().event(taskId, null, { kind: "permit", action: "revoked", attemptId: attempt.attemptId, reason });
  return closed;
}

function spent(task: Task): string | null {
  if (task.used.toolCalls >= task.budget.toolCalls) return `the tool-call budget is spent (${task.used.toolCalls}/${task.budget.toolCalls})`;
  if (task.used.minutes >= task.budget.minutes) return `the time budget is spent (${Math.round(task.used.minutes)}/${task.budget.minutes} min)`;
  if (task.used.cost >= task.budget.cost) return `the cost budget is spent ($${task.used.cost.toFixed(2)}/$${task.budget.cost.toFixed(2)})`;
  return null;
}

/**
 * Whether the task may start or continue work, before any attempt is considered.
 *
 * Every reason names the scope, the capability or the meter that was lost, because "not authorised" is
 * not something a person can act on. A capability that this route does not need is not checked: a
 * read-only child of a parent who lost write must keep working.
 */
/**
 * The permission half of admission: scopes, capabilities and knowledge, for the work this task needs.
 *
 * Split out because two different questions use it. `admissionFor` asks "may this task run now" — which
 * also covers budget, deadlines and a closed instance. Publication asks only "is this work still
 * authorised to act", and a review that spent its budget while checking must still be able to report
 * that it hit the ceiling; refusing the report because the meter is empty would leave the task in
 * `verifying` forever.
 */
export function permissionProblem(task: Task, now = Date.now(), parent: Task | null = task.parentId ? db().task(task.parentId) : null): string | null {
  const denied = branchAccessProblem(task);
  if (denied) return denied;
  const withdrawn = withdrawnScopes(task, parent);
  if (withdrawn.length) return `the permissions for this work were withdrawn: ${withdrawn.join(", ")}`;
  const snapshot = currentAttempt(task.id, now);
  if (!snapshot) return null;
  const basis = effectiveGrant(task, parent);
  const needed = requiredCaps(task);
  // A capability has to hold twice: what the attempt was issued with *and* what the authorisation says
  // now. Checking only the second half is how a build child of a research parent wrote a file with an
  // authorisation that never included write — comparing the grant with itself always looks like "not
  // withdrawn".
  const never = needed.filter((cap) => !basis.grant.caps[cap] && !snapshot.caps[cap]);
  if (never.length) {
    return `no authorisation to ${never.join(" and ")}: this work's grant never included it, and choosing a route does not grant a capability. A task that holds it can lend it explicitly (workspace and deadline); ask for that instead.`;
  }
  const lost = needed.filter((cap) => snapshot.caps[cap] && !basis.grant.caps[cap]);
  if (lost.length) return `the permission to ${lost.join(" and ")} was withdrawn`;
  const partial = needed.filter((cap) => !snapshot.caps[cap]);
  if (partial.length) {
    // The attempt itself was issued without a capability the route needs (a grant that changed between
    // issuance and use, or a delegation that arrived afterwards). A new attempt is the only way to hold
    // it: an authorisation cannot be widened after the fact.
    return `this attempt was authorised without ${partial.join(" and ")}, which this work needs; it cannot be widened after the fact`;
  }
  if (needsKnowledge(task) && !basis.grant.knowledge) {
    return snapshot.knowledge
      ? "the permission to read organized knowledge was withdrawn"
      : "no authorisation to read organized knowledge: this work's grant never included it";
  }
  return null;
}

export function admissionFor(task: Task, now = Date.now()): Permit {
  if (task.status === "done" || task.status === "failed" || task.status === "cancelled") {
    return { ok: false, reason: `the task is ${task.status}`, status: null, attemptId: null, live: false };
  }
  if (task.status === "blocked" && task.parentId) {
    return { ok: false, reason: "the task was blocked before this run", status: null, attemptId: null, live: false };
  }
  const parent = task.parentId ? db().task(task.parentId) : null;
  if (task.parentId && !parent) return { ok: false, reason: "the parent task is gone", status: "failed", attemptId: null, live: false };
  if (parent && parent.status !== "done" && FINAL.includes(parent.status)) {
    return { ok: false, reason: `the parent task is ${parent.status}`, status: "cancelled", attemptId: null, live: false };
  }
  const permission = permissionProblem(task, now, parent);
  if (permission) return { ok: false, reason: permission, status: "blocked", attemptId: null, live: false };
  const instance = ephemeral(task.id);
  if (instance) {
    if (instance.status !== "running") {
      // Closed is a decision about the work, so the task ends cancelled; expired is a deadline, which
      // the person may act on, so it rests blocked. The reason carries the instance's own sentence.
      const closed = instance.status === "cancelled" || instance.status === "lost" || instance.status === "done";
      return {
        ok: false,
        reason: `the temporary bot is ${instance.status}${instance.problem ? `: ${instance.problem}` : ""}`,
        status: closed ? "cancelled" : "blocked",
        attemptId: null,
        live: false,
      };
    }
    if (instance.expiresAt <= now) {
      finish(task.id, "expired", "the deadline passed", now);
      return { ok: false, reason: "the deadline for this helper passed", status: "blocked", attemptId: null, live: false };
    }
    if (instance.used.toolCalls >= instance.budget.toolCalls || instance.used.minutes >= instance.budget.minutes || instance.used.cost >= instance.budget.cost) {
      return { ok: false, reason: "the budget for this helper is spent", status: "blocked", attemptId: null, live: false };
    }
  }
  const over = spent(task);
  if (over) return { ok: false, reason: over, status: "blocked", attemptId: null, live: false };
  return ALLOWED;
}

/**
 * The scopes the task holds now, minus the ones it was granted and no longer holds.
 *
 * The record of what was granted lives in the temporary-bot row when there is one — that is what the
 * work was actually authorised by — then in the open attempt, and only then in a fresh derivation.
 * Comparing a fresh derivation with itself would always say "nothing was withdrawn", which is exactly
 * how the review's revoked-scope run kept writing.
 */
export function withdrawnScopes(task: Task, parent: Task | null = task.parentId ? db().task(task.parentId) : null): string[] {
  const instance = ephemeral(task.id);
  const attempt = currentAttempt(task.id);
  const source = instance ? instance.grant.scopes : attempt ? attempt.scopes : effectiveGrant(task, parent).scopes;
  const now = effectiveGrant(task, parent).scopes;
  return source.filter((scope) => !now.includes(scope));
}

/**
 * Whether a submission made under an attempt may still change the task.
 *
 * A result, a terminal status and every side effect that follows belong to the attempt that produced
 * them. When that attempt has been replaced, revoked or expired — or when the authorisation behind it
 * no longer holds — the submission is a late message about work that is no longer this task's. The only
 * things it may still do are record its own usage and the reason it was refused.
 *
 * This is the check `settle` and `finish` make before they write, and again inside the transaction that
 * writes: the review's probe changed the attempt between the check and the write, and a check outside
 * the write is a check the write can overtake.
 */
export function submissionProblem(taskId: string, attemptId: string, now = Date.now()): string | null {
  const attempt = attemptById(attemptId);
  if (!attempt) return "the attempt this submission belongs to no longer exists";
  if (attempt.taskId !== taskId) return "the attempt this submission names belongs to another task";
  const live = currentAttempt(taskId, now);
  if (!live || live.attemptId !== attemptId) return "this submission belongs to an attempt that has been superseded";
  if (attempt.state === "revoked") return "the permission for this attempt was revoked";
  if (attempt.state === "expired") return "the permission for this attempt expired";
  if (attempt.state === "succeeded") return "this attempt has already been completed";
  if (attempt.state === "failed") return "this attempt has already ended";
  const task = db().task(taskId);
  if (!task) return "the task no longer exists";
  // Identity, not admission. "May this execution still speak for this task" and "may this task run at
  // all" are different questions: a run that was refused because the authorisation lapsed still has to
  // be able to report the refusal and park the task, and a submission that passes here is still checked
  // against the grant before anything is published.
  return null;
}

/**
 * The full check: admission, then the attempt that is asking — named, not looked up.
 *
 * `expect.attemptId` is what makes a run unable to borrow a newer permission. Without it the check
 * answers "may this task run at all", which is the question the third review showed is not enough: the
 * run that started under attempt 1 would be told yes because attempt 2 existed.
 */
export function permitFor(task: Task, expect: { attemptId?: string | null } = {}, now = Date.now()): Permit {
  const admission = admissionFor(task, now);
  if (!admission.ok) return { ...admission, attemptId: expect.attemptId ?? null };
  const live = currentAttempt(task.id, now);
  if (!live) return { ok: false, reason: "no execution attempt is open for this task", status: "blocked", attemptId: expect.attemptId ?? null, live: false };
  // Which attempt is asking. Naming it is mandatory: a check that only asks "may this task run" answers
  // yes to an execution whose own permission was revoked, because a newer attempt exists — which is
  // exactly the defect this stage repairs. A caller with no attempt to name has no permission to check.
  const asking = expect.attemptId ?? null;
  if (!asking) {
    return { ok: false, reason: "no execution attempt was named, so there is no permission to check", status: null, attemptId: null, live: false };
  }
  {
    const named = attemptById(asking);
    if (!named) return { ok: false, reason: "the attempt this work belongs to no longer exists", status: null, attemptId: asking, live: false };
    if (named.attemptId !== live.attemptId) {
      return { ok: false, reason: "this work belongs to a superseded attempt", status: null, attemptId: named.attemptId, live: false };
    }
  }
  if (live.state === "revoked") return { ok: false, reason: `the attempt was revoked${live.reason ? `: ${live.reason}` : ""}`, status: null, attemptId: live.attemptId, live: false };
  if (live.state !== "issued" && live.state !== "running") {
    return { ok: false, reason: `the attempt is ${live.state}`, status: null, attemptId: live.attemptId, live: false };
  }
  if (live.deadlineAt !== null && live.deadlineAt <= now) {
    return { ok: false, reason: "the attempt's deadline passed", status: "blocked", attemptId: live.attemptId, live: false };
  }
  return { ok: true, reason: null, status: null, attempt: live, attemptId: live.attemptId, live: true };
}

/** Visible for the UI and the drill: the attempts of one task, newest first. */
export function attempts(taskId: string): Attempt[] {
  return (handle().db.query("SELECT * FROM task_attempt WHERE task_id = ? ORDER BY seq DESC").all(taskId) as Record<string, unknown>[]).map(row);
}

/**
 * Boot: an attempt marked running with no live run behind it is a permission from a dead process.
 *
 * Expiring it here is what makes a restart resume rather than fork: the task can open a new attempt,
 * and the stale one cannot be presented as authorisation by a late event.
 */
export function sweepAttempts(now = Date.now()): number {
  const store = handle();
  const rows = store.db.query("SELECT * FROM task_attempt WHERE state IN ('issued','running')").all() as Record<string, unknown>[];
  let ended = 0;
  for (const entry of rows) {
    close(row(entry).attemptId, "expired", "the process that issued this attempt is gone", now);
    ended += 1;
  }
  return ended;
}

/** Visible for tests and the review probe: an instance's derived view, never a second authority. */
export function instanceOf(taskId: string): EphemeralBot | null {
  return ephemeral(taskId);
}

/** Whether the ephemeral machinery is enabled now. A flag narrows; it never revives a closed child. */
export function ephemeralEnabled(): boolean {
  return flag("bots.ephemeral");
}
