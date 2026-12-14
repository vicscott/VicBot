import { resolve, sep } from "node:path";
import { db, newId } from "../store";
import type { Task } from "../types";
import { grantForContext, grantForTask, type Capability, type Grant } from "./scope";

/**
 * Delegation: one task lending a capability to another, on the record.
 *
 * The V2 contract (M3, M7) says a child's authorisation is a subset of its parent's, and that a route
 * never grants a capability by itself. M9.1 got that half right: it refused a capability that had been
 * *withdrawn*. What it never asked was whether the capability was ever *granted* — so a build child of
 * a research parent wrote its file with an authorisation that had never included write, and the review
 * was right that "choosing Build" is not a permission.
 *
 * This file is the explicit alternative. A parent that really holds write can lend it to a child:
 * named source, named target, named capabilities, a workspace the source may actually write in, and a
 * deadline. The delegation is a row, so an audit can answer "who let this run write, where, and until
 * when". Nothing here widens a role: a researcher cannot lend write because it does not have write,
 * and adding write to every researcher is exactly what this must not do.
 */

export type DelegatableCapability = Extract<Capability, "write" | "network" | "external">;

export const DELEGATABLE: readonly DelegatableCapability[] = ["write", "network", "external"];

export interface Delegation {
  id: string;
  fromTaskId: string;
  toTaskId: string;
  caps: DelegatableCapability[];
  /** The one directory the lent capability may be used in. */
  workspace: string;
  issuedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  by: "person" | "engine";
  reason: string | null;
}

export type DelegationResult = { ok: true; delegation: Delegation } | { ok: false; reason: string };

const DEFAULT_MINUTES = 60;
const MAX_MINUTES = 24 * 60;

let schemaFor: unknown = null;

function handle() {
  const store = db();
  if (schemaFor !== store.db) {
    store.db.run(`CREATE TABLE IF NOT EXISTS task_delegation (
      id TEXT PRIMARY KEY,
      from_task TEXT NOT NULL,
      to_task TEXT NOT NULL,
      caps TEXT NOT NULL,
      workspace TEXT NOT NULL,
      issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      by TEXT NOT NULL,
      reason TEXT
    )`);
    store.db.run("CREATE INDEX IF NOT EXISTS task_delegation_to ON task_delegation (to_task)");
    store.db.run("CREATE INDEX IF NOT EXISTS task_delegation_from ON task_delegation (from_task)");
    schemaFor = store.db;
  }
  return store;
}

function row(input: Record<string, unknown>): Delegation {
  return {
    id: String(input.id),
    fromTaskId: String(input.from_task),
    toTaskId: String(input.to_task),
    caps: JSON.parse(String(input.caps)) as DelegatableCapability[],
    workspace: String(input.workspace),
    issuedAt: Number(input.issued_at),
    expiresAt: Number(input.expires_at),
    revokedAt: input.revoked_at === null || input.revoked_at === undefined ? null : Number(input.revoked_at),
    by: String(input.by) as "person" | "engine",
    reason: input.reason === null || input.reason === undefined ? null : String(input.reason),
  };
}

/** Whether `path` is the same directory as `root` or inside it. Both are resolved first. */
export function inside(path: string, root: string): boolean {
  const child = resolve(path);
  const parent = resolve(root);
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/**
 * Records a delegation, or says why it cannot be recorded.
 *
 * Every refusal is a sentence the person can act on, and none of them is "ask again later": the source
 * either holds the capability now or it does not, and the workspace either belongs to the source or it
 * does not. Granting a capability the source has itself would be a laundering step, so it is refused
 * here rather than checked at use time only.
 */
/**
 * The person's own authority, as a delegation source.
 *
 * A person who says "yes, this may write here" is the origin of the permission — not a task borrowing
 * from another task. Recording it as `person` keeps that visible in the audit ("you allowed this") and
 * keeps the rule intact: the *engine* still never grants a capability by itself, and a task without
 * write still cannot lend it.
 */
export const PERSON = "person" as const;

/**
 * What a task holds: its role, plus what the person has lent it.
 *
 * One level on purpose. A task may pass on what it holds — including what the person lent it — and a
 * chain longer than that is not a delegation, it is a role. Anything deeper would let a child inherit
 * through two intermediaries with no row naming the origin.
 */
/**
 * What the person may lend: their own work, which includes reaching outside.
 *
 * `grantForContext` describes what the host may *read* when it answers a message, and that grant has no
 * business holding `external`. The person's authority over their own tasks is wider: they may start an
 * operate task, so they may also allow one. The loan is still bounded - one folder, one deadline, one
 * row - and the engine never issues it by itself.
 */
function personGrant(): Grant {
  const grant = grantForContext(null);
  return { ...grant, caps: { ...grant.caps, network: true, external: true } };
}

function heldBy(task: Task, now = Date.now()): Record<Capability, boolean> {
  const caps = { ...grantForTask(task).caps };
  const person = personGrant();
  for (const delegation of validFor(task.id, now)) {
    if (delegation.fromTaskId !== PERSON) continue;
    if (!inside(task.cwd, delegation.workspace)) continue;
    for (const cap of delegation.caps) if (person.caps[cap]) caps[cap] = true;
  }
  return caps;
}

function sourceGrant(from: Task | typeof PERSON): Grant {
  return from === PERSON ? personGrant() : grantForTask(from);
}

function sourceHolds(from: Task | typeof PERSON, caps: DelegatableCapability[]): DelegatableCapability[] {
  const caps_ = from === PERSON ? personGrant().caps : heldBy(from);
  return caps.filter((cap) => !caps_[cap]);
}

export function delegate(request: {
  from: Task | typeof PERSON;
  to: Task;
  caps: DelegatableCapability[];
  workspace?: string;
  minutes?: number;
  by?: "person" | "engine";
  reason?: string;
  now?: number;
}): DelegationResult {
  const now = request.now ?? Date.now();
  const store = handle();
  const from = request.from === PERSON ? PERSON : (store.task(request.from.id) ?? request.from);
  const to = store.task(request.to.id) ?? request.to;
  const caps = [...new Set(request.caps)].filter((cap) => DELEGATABLE.includes(cap));
  if (!caps.length) return { ok: false, reason: "a delegation has to name at least one capability" };
  const missing = sourceHolds(request.from, caps);
  if (missing.length) {
    const who = request.from === PERSON ? "you" : request.from.id;
    return {
      ok: false,
      reason: `${who} ${request.from === PERSON ? "do" : "does"} not hold ${missing.join(" and ")}, so ${request.from === PERSON ? "you cannot lend it" : "it cannot lend it"}; a delegation gives away a permission, never creates one`,
    };
  }
  if (request.from !== PERSON && (to.rootId || to.id) !== (request.from.rootId || request.from.id)) {
    return { ok: false, reason: "a delegation stays inside one conversation; these two tasks belong to different ones" };
  }
  const workspace = resolve(request.workspace ?? to.cwd);
  if (request.from !== PERSON && !inside(workspace, request.from.cwd)) {
    return { ok: false, reason: `${request.from.id} may only lend work inside its own folder (${request.from.cwd}), not ${workspace}` };
  }
  if (!inside(to.cwd, workspace)) {
    return { ok: false, reason: `${to.id} works in ${to.cwd}, which is outside the workspace being delegated (${workspace})` };
  }
  const minutes = Math.max(1, Math.min(MAX_MINUTES, Math.round(request.minutes ?? DEFAULT_MINUTES)));
  // Two delegations for the same target and capability covering the same workspace would be two rows
  // that can disagree. One is returned so a retried call is not a second permission.
  // Idempotent for the *same* delegation, never across sources: a task may be given the same capability
  // in the same folder by its parent and by the person, and those are two independent loans that must be
  // revocable one at a time. Deduplicating on target, folder and capability meant withdrawing the
  // person's loan silently withdrew the parent's as well.
  const source = from === PERSON ? PERSON : from.id;
  const existing = validFor(to.id, now).find(
    (entry) => entry.fromTaskId === source && entry.workspace === workspace && caps.every((cap) => entry.caps.includes(cap)),
  );
  if (existing) return { ok: true, delegation: existing };
  const delegation: Delegation = {
    id: `dl_${newId().slice(0, 12)}`,
    fromTaskId: from === PERSON ? PERSON : from.id,
    toTaskId: to.id,
    caps,
    workspace,
    issuedAt: now,
    expiresAt: now + minutes * 60_000,
    revokedAt: null,
    by: request.by ?? "engine",
    reason: request.reason ?? null,
  };
  store.db
    .query("INSERT INTO task_delegation (id, from_task, to_task, caps, workspace, issued_at, expires_at, revoked_at, by, reason) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)")
    .run(delegation.id, delegation.fromTaskId, delegation.toTaskId, JSON.stringify(delegation.caps), delegation.workspace, delegation.issuedAt, delegation.expiresAt, delegation.by, delegation.reason);
  store.event(to.id, null, {
    kind: "permit",
    action: "delegated",
    reason: `${from === PERSON ? "you" : from.id} lent ${caps.join(", ")} in ${workspace} for ${minutes} min`,
  });
  store.ledger({
    taskId: to.id,
    runId: null,
    action: "grant.delegate",
    initiator: delegation.by,
    device: null,
    detail: { from: from === PERSON ? PERSON : from.id, caps, workspace, minutes },
  });
  return { ok: true, delegation };
}

export function revokeDelegation(id: string, reason: string, now = Date.now()): Delegation | null {
  const store = handle();
  store.db.query("UPDATE task_delegation SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id);
  const found = store.db.query("SELECT * FROM task_delegation WHERE id = ?").get(id) as Record<string, unknown> | null;
  if (!found) return null;
  const delegation = row(found);
  store.event(delegation.toTaskId, null, { kind: "permit", action: "refused", reason: `the delegation was withdrawn: ${reason}` });
  return delegation;
}

/** Every delegation a task holds, including expired and revoked ones, for the audit view. */
export function allDelegations(taskId: string): Delegation[] {
  const rows = handle().db.query("SELECT * FROM task_delegation WHERE to_task = ? ORDER BY issued_at ASC").all(taskId) as Record<string, unknown>[];
  return rows.map(row);
}

/** The delegations a task may currently rely on. */
export function validFor(taskId: string, now = Date.now()): Delegation[] {
  return allDelegations(taskId).filter((entry) => entry.revokedAt === null && entry.expiresAt > now);
}

/**
 * The capabilities lent to this task right now, for the folder it works in and from a source that still
 * holds them.
 *
 * The source's current grant is checked on every read: a parent that loses write while its child is
 * running withdraws the loan at that moment, which is what makes "withdrawn mid-run" and "never
 * granted" the same answer at the boundary rather than two different ones.
 */
export function delegatedCaps(task: Task, now = Date.now()): DelegatableCapability[] {
  const store = handle();
  const held = new Set<DelegatableCapability>();
  for (const delegation of validFor(task.id, now)) {
    if (!inside(task.cwd, delegation.workspace)) continue;
    if (delegation.fromTaskId === PERSON) {
      // The person's own authority does not lapse because a task moved on; it lapses when it expires.
      const grant = personGrant();
      for (const cap of delegation.caps) if (grant.caps[cap]) held.add(cap);
      continue;
    }
    const from = store.task(delegation.fromTaskId);
    if (!from) continue;
    if (from.status === "cancelled" || from.status === "failed") continue;
    const caps = heldBy(from, now);
    for (const cap of delegation.caps) if (caps[cap]) held.add(cap);
  }
  return [...held];
}

/** Why a delegation is not usable for this task, or null when it is. Used by the tests and the gate. */
export function delegationProblem(delegation: Delegation, task: Task, now = Date.now()): string | null {
  if (delegation.revokedAt !== null) return "the delegation was withdrawn";
  if (delegation.expiresAt <= now) return "the delegation expired";
  if (!inside(task.cwd, delegation.workspace)) return `the work is outside the delegated workspace (${delegation.workspace})`;
  if (delegation.fromTaskId === PERSON) {
    const grant = personGrant();
    const absent = delegation.caps.filter((cap) => !grant.caps[cap]);
    return absent.length ? `the person's grant no longer includes ${absent.join(" and ")}` : null;
  }
  const from = db().task(delegation.fromTaskId);
  if (!from) return "the task that lent this capability is gone";
  const grant = grantForTask(from);
  const missing = delegation.caps.filter((cap) => !grant.caps[cap]);
  if (missing.length) return `the task that lent this capability no longer holds ${missing.join(" and ")}`;
  return null;
}
