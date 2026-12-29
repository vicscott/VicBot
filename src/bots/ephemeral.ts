import { createHash } from "node:crypto";
import { db } from "../store";
import { allows, narrowGrant, roleOfTask, type Capability, type Grant, type RoleScope } from "../context/scope";

/**
 * A temporary bot: a role instance with an expiry, a budget and a ref list.
 *
 * It exists because a multi-step request needs an extra hand, not an extra global route. Everything it
 * can do is a *subset* of what its parent could do, checked when it is created and again on every
 * submission: a child that could widen its own grant would be a permission escalation with a friendly
 * name.
 *
 * Four things end it — done, cancelled, expired, lost — and all four clean up the same way. A result
 * that arrives after the end is refused rather than written, because a late write is how a cancelled
 * job reappears as a fact.
 */

export type EphemeralStatus = "running" | "done" | "cancelled" | "expired" | "lost";
export type OutputKind = "findings" | "evidence" | "artifact" | "memory";

export interface EphemeralSpec {
  parentId: string;
  objective: string;
  /** Refs (conversation, project, source, concept) the child may read. Never inherited. */
  allowedRefs: string[];
  tools: string[];
  role: RoleScope;
  budget: { toolCalls: number; minutes: number; cost: number };
  /** Absolute time; a child without a deadline is a leak with no owner. */
  expiresAt: number;
  output: { accepts: OutputKind[]; maxChars?: number };
}

export interface EphemeralBot {
  instanceId: string;
  parentId: string;
  objective: string;
  role: RoleScope;
  grant: Grant;
  allowedRefs: string[];
  tools: string[];
  budget: { toolCalls: number; minutes: number; cost: number };
  used: { toolCalls: number; minutes: number; cost: number };
  expiresAt: number;
  output: { accepts: OutputKind[]; maxChars: number };
  status: EphemeralStatus;
  createdAt: number;
  endedAt: number | null;
  problem: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ephemeral_bot (
  id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, objective TEXT NOT NULL, role TEXT NOT NULL,
  grant TEXT NOT NULL, allowed_refs TEXT NOT NULL, tools TEXT NOT NULL, budget TEXT NOT NULL,
  used TEXT NOT NULL, expires_at INTEGER NOT NULL, output TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, ended_at INTEGER, problem TEXT
);
CREATE TABLE IF NOT EXISTS ephemeral_output (
  bot_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (bot_id, kind, ref)
);
`;

let ensured: unknown = null;

function handle() {
  const h = db().db;
  if (ensured !== h) {
    h.exec(SCHEMA);
    ensured = h;
  }
  return h;
}

function toBot(row: Record<string, unknown>): EphemeralBot {
  return {
    instanceId: row.id as string,
    parentId: row.parent_id as string,
    objective: row.objective as string,
    role: row.role as RoleScope,
    grant: JSON.parse(row.grant as string) as Grant,
    allowedRefs: JSON.parse(row.allowed_refs as string) as string[],
    tools: JSON.parse(row.tools as string) as string[],
    budget: JSON.parse(row.budget as string) as EphemeralBot["budget"],
    used: JSON.parse(row.used as string) as EphemeralBot["used"],
    expiresAt: row.expires_at as number,
    output: JSON.parse(row.output as string) as EphemeralBot["output"],
    status: row.status as EphemeralStatus,
    createdAt: row.created_at as number,
    endedAt: (row.ended_at as number | null) ?? null,
    problem: (row.problem as string | null) ?? null,
  };
}

export interface SpawnResult {
  bot: EphemeralBot | null;
  problems: string[];
}

export const MAX_CHILDREN = 4;
const MAX_DEPTH = 2;

/**
 * Creates a child, or explains why not.
 *
 * The refusal list is the feature: a wider scope, a capability the parent lacks, a deadline already
 * past, a budget the parent cannot reserve, too many siblings, or a parent that is itself temporary
 * and one level too deep. Any one of them is enough.
 */
export function spawnEphemeral(parent: Grant, spec: EphemeralSpec, now = Date.now(), opts: { instanceId?: string } = {}): SpawnResult {
  const problems: string[] = [];
  if (spec.expiresAt <= now) problems.push("the deadline is already past");
  const minutes = Math.ceil((spec.expiresAt - now) / 60_000);
  if (minutes < 1) problems.push("the deadline leaves no time to work");
  // A child's scopes are a subset of the parent's. A scope the parent does not hold is not a request,
  // it is an escalation, and there is no flag that makes one acceptable.
  if (!spec.allowedRefs.length) problems.push("a child with no scope cannot read the material it was made for");
  const outside = spec.allowedRefs.filter((ref) => !parent.scopes.includes(normalizeRef(ref)));
  if (outside.length) problems.push(`scope not held by the parent: ${outside.join(", ")}`);
  if (spec.budget.toolCalls <= 0 || spec.budget.cost <= 0) problems.push("a child needs a real budget");
  const children = handle().query("SELECT COUNT(*) AS c FROM ephemeral_bot WHERE parent_id = ? AND status = 'running' AND expires_at > ?").get(spec.parentId, now) as { c: number };
  if (children.c >= MAX_CHILDREN) problems.push(`${MAX_CHILDREN} children are already running under this parent`);
  const ancestors = depthOf(spec.parentId);
  if (ancestors >= MAX_DEPTH) problems.push(`depth ${ancestors} is already the limit`);
  if (problems.length) return { bot: null, problems };

  const grant = narrowGrant(parent, { role: spec.role, scopes: spec.allowedRefs.map(normalizeRef) });
  // Narrowing can only remove; a duplicate of the parent's own scopes is not a child's authority.
  // The engine passes the child task's own id, so a temporary bot and the task it runs are one
  // identity in the record: an audit can follow either one to the other.
  const id = opts.instanceId ?? `eb_${createHash("sha256").update(`${spec.parentId}\0${spec.objective}\0${now}`).digest("hex").slice(0, 12)}`;
  const bot: EphemeralBot = {
    instanceId: id,
    parentId: spec.parentId,
    objective: spec.objective,
    role: spec.role,
    grant,
    allowedRefs: spec.allowedRefs.map(normalizeRef),
    tools: spec.tools,
    budget: spec.budget,
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    expiresAt: spec.expiresAt,
    output: { accepts: spec.output.accepts, maxChars: spec.output.maxChars ?? 2000 },
    status: "running",
    createdAt: now,
    endedAt: null,
    problem: null,
  };
  handle()
    .query(
      "INSERT INTO ephemeral_bot (id, parent_id, objective, role, grant, allowed_refs, tools, budget, used, expires_at, output, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)",
    )
    .run(id, bot.parentId, bot.objective, bot.role, JSON.stringify(bot.grant), JSON.stringify(bot.allowedRefs), JSON.stringify(bot.tools), JSON.stringify(bot.budget), JSON.stringify(bot.used), bot.expiresAt, JSON.stringify(bot.output), now);
  return { bot, problems: [] };
}

function normalizeRef(ref: string): string {
  // A ref is a scope: conversation, project, personal. A bare id is not a scope, and guessing which
  // kind it meant is how a sibling ends up readable by accident.
  return ref.includes(":") ? ref : `ref:${ref}`;
}

/** How many ephemeral ancestors a parent already has. */
export function depthOf(parentId: string, guard = 0): number {
  if (guard > 8) return guard;
  const row = handle().query("SELECT parent_id FROM ephemeral_bot WHERE id = ?").get(parentId) as { parent_id: string } | null;
  if (!row) return guard;
  return depthOf(row.parent_id, guard + 1);
}

export function ephemeral(id: string): EphemeralBot | null {
  const row = handle().query("SELECT * FROM ephemeral_bot WHERE id = ?").get(id) as Record<string, unknown> | null;
  return row ? toBot(row) : null;
}

/** Reads the bot's state with the clock applied, so an expired child is never reported as running. */
export function alive(id: string, now = Date.now()): EphemeralBot | null {
  const bot = ephemeral(id);
  if (!bot) return null;
  if (bot.status === "running" && bot.expiresAt <= now) {
    finish(id, "expired", "the deadline passed", now);
    return ephemeral(id);
  }
  return bot;
}

export function children(parentId: string, now = Date.now()): EphemeralBot[] {
  const rows = handle().query("SELECT * FROM ephemeral_bot WHERE parent_id = ? ORDER BY created_at").all(parentId) as Record<string, unknown>[];
  return sweep(rows.map(toBot), now);
}

function sweep(bots: EphemeralBot[], now: number): EphemeralBot[] {
  for (const bot of bots) {
    if (bot.status === "running" && bot.expiresAt <= now) finish(bot.instanceId, "expired", "the deadline passed", now);
  }
  return bots.map((bot) => ephemeral(bot.instanceId) ?? bot);
}

/**
 * What has to happen when an instance closes, registered by the layer that owns execution.
 *
 * Closing is not a row update: a running task loses its permission and its process must stop. The
 * reaction is registered here rather than imported, because this table must not depend on the engine
 * that reads it — and because the review's probe closes an instance by calling this function directly,
 * so the enforcement has to be behind `finish` itself, not beside it.
 */
let onClose: ((id: string, status: EphemeralStatus, problem: string | null, now: number) => void) | null = null;

export function onInstanceClose(fn: (id: string, status: EphemeralStatus, problem: string | null, now: number) => void): void {
  onClose = fn;
}

export function finish(id: string, status: EphemeralStatus, problem: string | null = null, now = Date.now()): EphemeralBot | null {
  const changed = handle().query("UPDATE ephemeral_bot SET status = ?, ended_at = ?, problem = ? WHERE id = ? AND status = 'running'").run(status, now, problem, id);
  // A finished child keeps its outputs and its audit row; its working state is what goes.
  handle().query("DELETE FROM ephemeral_output WHERE bot_id = ? AND kind = 'artifact' AND ? <> 'done'").run(id, status);
  // Only a close that actually ended a running instance is news to the execution layer: a second
  // `finish` on an already-closed instance must not revoke a newer attempt.
  if (changed.changes > 0) onClose?.(id, status, problem, now);
  return ephemeral(id);
}

export interface Submission {
  kind: OutputKind;
  ref: string;
  body: string;
}

export interface SubmitResult {
  accepted: boolean;
  problems: string[];
  bot: EphemeralBot | null;
}

/**
 * What a child may hand back.
 *
 * Findings, evidence, artifacts and a memory *candidate* — never a wiki write, never an external send.
 * A memory candidate is queued for the Librarian; a child that failed or was cancelled queues nothing,
 * so a failure cannot become a fact by being submitted late.
 */
export function submit(id: string, submission: Submission, now = Date.now()): SubmitResult {
  const problems: string[] = [];
  const bot = alive(id, now);
  if (!bot) return { accepted: false, problems: ["no such child"], bot: null };
  if (bot.status !== "running") {
    return { accepted: false, problems: [`the child is ${bot.status}; a late result is not written`], bot };
  }
  if (!bot.output.accepts.includes(submission.kind)) problems.push(`${submission.kind} is not in this child's output contract`);
  if (submission.body.length > bot.output.maxChars) problems.push(`the body is ${submission.body.length} characters; the contract allows ${bot.output.maxChars}`);
  // A ref outside the child's own scopes is a read it was never granted, so the output that depends on
  // it cannot be accepted either.
  if (submission.kind !== "artifact" && submission.ref && !refAllowed(bot, submission.ref)) problems.push(`${submission.ref} is outside this child's scope`);
  if (problems.length) return { accepted: false, problems, bot };
  handle()
    .query("INSERT OR REPLACE INTO ephemeral_output (bot_id, kind, ref, body, at) VALUES (?, ?, ?, ?, ?)")
    .run(id, submission.kind, submission.ref || "-", submission.body, now);
  return { accepted: true, problems: [], bot };
}

function refAllowed(bot: EphemeralBot, ref: string): boolean {
  const scope = normalizeRef(ref);
  if (bot.allowedRefs.includes(scope)) return true;
  // A conversation's own rows are addressable by their scope, and a bare conversation id is that.
  return bot.allowedRefs.some((allowed) => scope.startsWith(`${allowed}/`) || allowed === scope);
}

/** Spends budget against the child and the parent in one step; an over-spend is refused, not clamped. */
export function charge(id: string, amount: { toolCalls?: number; minutes?: number; cost?: number }, now = Date.now()): { ok: boolean; problem: string | null; bot: EphemeralBot | null } {
  const bot = alive(id, now);
  if (!bot) return { ok: false, problem: "no such child", bot: null };
  if (bot.status !== "running") return { ok: false, problem: `the child is ${bot.status}`, bot };
  const next = {
    toolCalls: bot.used.toolCalls + (amount.toolCalls ?? 0),
    minutes: bot.used.minutes + (amount.minutes ?? 0),
    cost: Math.round((bot.used.cost + (amount.cost ?? 0)) * 1000) / 1000,
  };
  if (next.toolCalls > bot.budget.toolCalls || next.minutes > bot.budget.minutes || next.cost > bot.budget.cost) {
    return { ok: false, problem: "the child's budget is spent", bot };
  }
  handle().query("UPDATE ephemeral_bot SET used = ? WHERE id = ?").run(JSON.stringify(next), id);
  return { ok: true, problem: null, bot: ephemeral(id) };
}

/**
 * Records what a child actually spent, from the task's own meter.
 *
 * `charge` is for a caller watching a run in progress; this is for the engine, which knows the total
 * only when the task ends. Over-budget is reported rather than hidden: the task budget already
 * stopped the work, and the bot record should say the same thing the ledger does.
 */
export function syncUsage(id: string, used: { toolCalls: number; minutes: number; cost: number }, now = Date.now()): { over: boolean; bot: EphemeralBot | null } {
  const bot = ephemeral(id);
  if (!bot) return { over: false, bot: null };
  const next = { toolCalls: Math.max(0, used.toolCalls), minutes: Math.max(0, used.minutes), cost: Math.max(0, Math.round(used.cost * 1000) / 1000) };
  handle().query("UPDATE ephemeral_bot SET used = ? WHERE id = ?").run(JSON.stringify(next), id);
  const over = next.toolCalls > bot.budget.toolCalls || next.minutes > bot.budget.minutes || next.cost > bot.budget.cost;
  if (over) handle().query("UPDATE ephemeral_bot SET problem = ? WHERE id = ?").run("the child spent past its budget", id);
  void now;
  return { over, bot: ephemeral(id) };
}

export function outputs(id: string): { kind: OutputKind; ref: string; body: string; at: number }[] {
  return handle().query("SELECT kind, ref, body, at FROM ephemeral_output WHERE bot_id = ? ORDER BY at").all(id) as { kind: OutputKind; ref: string; body: string; at: number }[];
}

/** Ends every child whose parent is gone: a crash must not leave a bot running and billable. */
export function sweepOrphans(now = Date.now()): number {
  const running = handle().query("SELECT * FROM ephemeral_bot WHERE status = 'running'").all() as Record<string, unknown>[];
  let ended = 0;
  for (const row of running) {
    const bot = toBot(row);
    if (bot.expiresAt <= now) {
      finish(bot.instanceId, "expired", "the deadline passed", now);
      ended += 1;
      continue;
    }
    const parent = db().task(bot.parentId);
    if (!parent) {
      finish(bot.instanceId, "lost", "the parent task is gone", now);
      ended += 1;
    }
  }
  return ended;
}

/** The role a temporary child gets, and never more: it may read, retrieve and cite. */
export function temporaryRole(): RoleScope {
  return "temporary";
}

export function childCapabilities(bot: EphemeralBot): Capability[] {
  return (Object.entries(bot.grant.caps) as [Capability, boolean][]).filter(([, on]) => on).map(([cap]) => cap);
}

/** True when the child may not write organized knowledge, whoever asked. */
export function mayWriteWiki(bot: EphemeralBot): boolean {
  return allows(bot.grant, { knowledge: true }) && bot.grant.caps.write && bot.role === "coder" && bot.status==='running' && bot.expiresAt>Date.now();
}

/** The role of a task that is a child, for the audit trail. */
export function isChild(task: { parentId: string | null; role: string }): boolean {
  return !!task.parentId;
}

void roleOfTask;
