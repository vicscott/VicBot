import type { Database } from "bun:sqlite";
import { db, newId } from "../store";
import type { Task } from "../types";

/**
 * Who manages one Talk, decided from persisted rows.
 *
 * A Task does not carry its own authority. The row is the durable record: a standalone or main Talk
 * is managed by the Host, and a branch is managed by exactly one Chair instance at a time. Nothing
 * here reads a model name, a task shape, a working directory or the word "chair" in a message: those
 * were all ways a turn could claim management it had not been granted.
 *
 * The tables live here rather than in store.ts because this is the only module that reads or writes
 * them. They are created on first use against the store that is open at that moment, so an in-memory
 * test store and the daemon's file store each get their own migration.
 */

export type BindingKind = "standalone" | "main" | "branch";
export type TalkManager = "host" | "chair";
export type ChairStatus = "current" | "paused" | "revoked" | "closed" | "replaced";

export interface TalkBinding {
  /** The root task of the Talk; null for a standalone Talk that is not a Task yet. */
  rootTaskId: string | null;
  talkId: string;
  kind: BindingKind;
  manager: TalkManager;
  /** The management generation. Host management is 1; a branch Chair's increments on replacement. */
  generation: number;
  /** The managing instance. "host" for Host management, otherwise the Chair instance id. */
  instanceId: string;
}

export interface ChairRecord {
  talkId: string;
  rootTaskId: string;
  instanceId: string;
  generation: number;
  status: ChairStatus;
  createdAt: number;
  updatedAt: number;
  reason: string | null;
}

export interface ChairRef {
  instanceId: string;
  generation: number;
}

export type ChairChange = { ok: true; chair: ChairRecord } | { ok: false; reason: string };

/**
 * A Talk whose manager could not be resolved. `rebindRequired` is the display contract: such a Talk
 * is shown read-only with the reason, and no turn may act on the person's behalf as a manager.
 */
export type ResolvedTalk =
  | { ok: true; binding: TalkBinding }
  | { ok: false; talkId: string; kind: BindingKind; rootTaskId: string | null; reason: string; rebindRequired: boolean };

const HOST: TalkManager = "host";
const HOST_INSTANCE = "host";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS talk_binding(
  conversation_id TEXT PRIMARY KEY,
  root_task_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('standalone','main','branch')),
  manager TEXT NOT NULL CHECK(manager IN ('host','chair')),
  generation INTEGER NOT NULL,
  instance_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chair_binding(
  conversation_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  instance_id TEXT NOT NULL,
  root_task_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('current','paused','revoked','closed','replaced')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  reason TEXT,
  PRIMARY KEY(conversation_id, generation));
CREATE UNIQUE INDEX IF NOT EXISTS chair_binding_live ON chair_binding(conversation_id) WHERE status IN ('current','paused');
CREATE INDEX IF NOT EXISTS chair_by_root ON chair_binding(root_task_id, status);
CREATE TABLE IF NOT EXISTS chair_receipt(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  instance_id TEXT,
  kind TEXT NOT NULL,
  ref TEXT,
  accepted INTEGER NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS chair_receipt_by_talk ON chair_receipt(conversation_id, id);
`;

interface TalkRow {
  id: string;
  kind: BindingKind;
  taskId: string | null;
  executionId: string | null;
}

interface ChairRow {
  conversation_id: string;
  generation: number;
  instance_id: string;
  root_task_id: string;
  status: ChairStatus;
  created_at: number;
  updated_at: number;
  reason: string | null;
}

let migrated: Database | null = null;

/** The tables this module owns, created once per open store. */
function schema(): Database {
  const raw = db().db;
  if (migrated !== raw) {
    raw.exec(SCHEMA);
    migrated = raw;
  }
  return raw;
}

/** The Talk a task's work belongs to: its own branch first, then the conversation bound to it. */
function talkRowForTask(taskId: string): TalkRow | null {
  const raw = schema();
  return (raw
    .query(
      `SELECT c.id,c.kind,c.task_id taskId,c.execution_id executionId
       FROM conversations c
       WHERE c.owner_scope='workspace'
         AND (c.execution_id=? OR c.id IN (SELECT conversation_id FROM conversation_execution WHERE task_id=?))
       ORDER BY (c.execution_id=?) DESC, c.rowid
       LIMIT 1`,
    )
    .get(taskId, taskId, taskId) as TalkRow | null) ?? null;
}

function talkRow(talkId: string): TalkRow | null {
  const raw = schema();
  return (raw
    .query("SELECT id,kind,task_id taskId,execution_id executionId FROM conversations WHERE id=? AND owner_scope='workspace'")
    .get(talkId) as TalkRow | null) ?? null;
}

function liveChair(talkId: string): ChairRecord | null {
  const row = schema()
    .query(
      `SELECT conversation_id,generation,instance_id,root_task_id,status,created_at,updated_at,reason
       FROM chair_binding WHERE conversation_id=? AND status IN ('current','paused')
       ORDER BY generation DESC LIMIT 1`,
    )
    .get(talkId) as ChairRow | null;
  return row ? chairRecord(row) : null;
}

function chairRecord(row: ChairRow): ChairRecord {
  return {
    talkId: row.conversation_id,
    rootTaskId: row.root_task_id,
    instanceId: row.instance_id,
    generation: row.generation,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    reason: row.reason,
  };
}

function latestChairRow(talkId: string): ChairRow | null {
  return (schema()
    .query("SELECT * FROM chair_binding WHERE conversation_id=? ORDER BY generation DESC LIMIT 1")
    .get(talkId) as ChairRow | null) ?? null;
}

function bindingFor(talk: TalkRow): TalkBinding {
  if (talk.kind === "branch") {
    const chair = liveChair(talk.id);
    if (!chair) throw Error("a branch without a live Chair has no binding");
    return {
      rootTaskId: chair.rootTaskId,
      talkId: talk.id,
      kind: "branch",
      manager: "chair",
      generation: chair.generation,
      instanceId: chair.instanceId,
    };
  }
  return {
    // A main Talk belongs to its root task; a standalone Talk has no task yet.
    rootTaskId: talk.kind === "main" ? talk.taskId : null,
    talkId: talk.id,
    kind: talk.kind,
    manager: HOST,
    generation: 1,
    instanceId: HOST_INSTANCE,
  };
}

/**
 * The one ownership resolution: persisted conversation, root task and Chair generation in, manager out.
 *
 * Returns null when the manager cannot be determined. A branch with no live Chair is the case that
 * matters: it is a fact about the row, not a guess to be filled in from the task's shape.
 */
export function resolveBinding(task: Task): TalkBinding | null {
  const talk = talkRowForTask(task.id);
  if (!talk) return null;
  if (talk.kind === "branch" && !liveChair(talk.id)) return null;
  return bindingFor(talk);
}

/**
 * The Talk resolution for an id, including the reason a manager is missing.
 *
 * A paused Chair still owns its branch, so the binding is returned and the pause is read from the
 * Chair record. A missing, revoked or closed Chair has no manager to return: the Talk is displayed
 * read-only with the reason and a rebind is required.
 */
export function resolveTalk(talkId: string): ResolvedTalk | null {
  const talk = talkRow(talkId);
  if (!talk) return null;
  if (talk.kind === "branch" && !liveChair(talk.id)) {
    const last = latestChairRow(talk.id);
    return {
      ok: false,
      talkId: talk.id,
      kind: "branch",
      rootTaskId: last?.root_task_id ?? talk.taskId,
      reason: last
        ? `this branch's Chair ${last.instance_id} (generation ${last.generation}) is ${last.status}; bind a new Chair before it can be managed again`
        : "this branch has no registered Chair; bind a Chair before it can be managed again",
      rebindRequired: true,
    };
  }
  return { ok: true, binding: bindingFor(talk) };
}

/** Why a task has no manager, or null when it has one. Used for the blocked reason and the UI. */
export function bindingProblem(task: Task): string | null {
  const talk = talkRowForTask(task.id);
  if (!talk)
    return `#${task.id} has no Talk binding; its manager cannot be determined, so it cannot be re-planned until a binding is created`;
  if (talk.kind !== "branch") return null;
  const chair = liveChair(talk.id);
  if (!chair) {
    const last = latestChairRow(talk.id);
    if (!last) return `branch #${task.id} has no registered Chair; the branch is paused until a Chair is bound`;
    return `branch #${task.id} Chair ${last.instance_id} (generation ${last.generation}) is ${last.status}; bind a new Chair before it can be managed again`;
  }
  if (chair.status === "paused")
    return `branch #${task.id} is paused under Chair ${chair.instanceId} (generation ${chair.generation})`;
  return null;
}

/** The branch Talk bound to a task, whether or not it has a Chair. */
export function branchTalkFor(taskId: string): string | null {
  const talk = talkRowForTask(taskId);
  return talk?.kind === "branch" ? talk.id : null;
}

export function chairForTalk(talkId: string): ChairRecord | null {
  return liveChair(talkId);
}

/** The Chair of the branch a task belongs to, or null for a Host-managed task. */
export function chairForTask(task: Task): ChairRecord | null {
  const talk = talkRowForTask(task.id);
  return talk?.kind === "branch" ? liveChair(talk.id) : null;
}

/** Records/replaces the ownership row for a Host-managed Talk. Never turns a branch into a Host Talk. */
export function recordHostTalk(talkId: string, kind: "standalone" | "main", rootTaskId: string | null, at = Date.now()): void {
  const raw = schema();
  const existing = raw.query("SELECT kind,manager FROM talk_binding WHERE conversation_id=?").get(talkId) as { kind: BindingKind; manager: TalkManager } | null;
  if (existing?.manager === "chair" || existing?.kind === "branch") return;
  raw
    .query(
      `INSERT INTO talk_binding(conversation_id,root_task_id,kind,manager,generation,instance_id,updated_at)
       VALUES(?,?,?,?,1,?,?)
       ON CONFLICT(conversation_id) DO UPDATE SET root_task_id=excluded.root_task_id,kind=excluded.kind,
         manager=excluded.manager,updated_at=excluded.updated_at`,
    )
    .run(talkId, rootTaskId, kind, HOST, HOST_INSTANCE, at);
}

/**
 * The branch conversation a newly created plan child runs in, or null when the child shares another
 * Talk. The conversation trigger already creates a branch row for a planned task; this is the explicit
 * read so binding does not depend on a trigger. A legacy child whose only binding is its root's Talk
 * keeps that binding: it is managed by the Host and is not turned into a branch after the fact.
 */
export function branchTalkForChild(childTaskId: string): string | null {
  const raw = schema();
  const owned = raw.query("SELECT id,kind FROM conversations WHERE execution_id=?").get(childTaskId) as { id: string; kind: BindingKind } | null;
  if (owned) return owned.kind === "branch" ? owned.id : null;
  if (raw.query("SELECT 1 FROM conversation_execution WHERE task_id=?").get(childTaskId)) return null;
  const id = newId("c_");
  raw.query("INSERT INTO conversations(id,kind,task_id,execution_id,created_at) VALUES(?,'branch',?,?,?)").run(id, null, childTaskId, Date.now());
  raw.query("INSERT INTO conversation_execution(task_id,conversation_id) VALUES(?,?)").run(childTaskId, id);
  return id;
}

/**
 * The one call a branch-producing path makes: the branch Talk exists and has its Chair. A child that
 * already shares a Talk has no branch of its own, so there is nothing to bind and null is returned.
 */
export function ensureBranchChair(childTaskId: string, rootTaskId: string): ChairRecord | null {
  const talkId = branchTalkForChild(childTaskId);
  if (!talkId) return null;
  return liveChair(talkId) ?? bindChair(talkId, rootTaskId, { reason: `branch #${childTaskId} created` });
}

/**
 * Registers the one live Chair of a branch. Branch creation and this row are written in the same
 * transaction by the caller; a second live Chair is refused by the live-binding index, not by
 * whoever remembered to check first.
 */
export function bindChair(talkId: string, rootTaskId: string, opts: { instanceId?: string; reason?: string; at?: number } = {}): ChairRecord {
  const raw = schema();
  const at = opts.at ?? Date.now();
  if (liveChair(talkId)) throw Error("this branch already has a live Chair");
  raw.query("UPDATE conversations SET kind='branch' WHERE id=?").run(talkId);
  const instanceId = opts.instanceId ?? newId("chair_");
  raw
    .query("INSERT INTO chair_binding(conversation_id,generation,instance_id,root_task_id,status,created_at,updated_at,reason) VALUES(?,?,?,?, 'current',?,?,?)")
    .run(talkId, 1, instanceId, rootTaskId, at, at, opts.reason ?? "branch created");
  recordChairTalk(talkId, rootTaskId, instanceId, 1, at);
  return {
    talkId,
    rootTaskId,
    instanceId,
    generation: 1,
    status: "current",
    createdAt: at,
    updatedAt: at,
    reason: opts.reason ?? "branch created",
  };
}

function recordChairTalk(talkId: string, rootTaskId: string, instanceId: string, generation: number, at: number): void {
  schema()
    .query(
      `INSERT INTO talk_binding(conversation_id,root_task_id,kind,manager,generation,instance_id,updated_at)
       VALUES(?,?,'branch','chair',?,?,?)
       ON CONFLICT(conversation_id) DO UPDATE SET root_task_id=excluded.root_task_id,kind='branch',
         manager='chair',generation=excluded.generation,instance_id=excluded.instance_id,updated_at=excluded.updated_at`,
    )
    .run(talkId, rootTaskId, generation, instanceId, at);
}

/** Whether the caller may act as this branch's Chair. A task's manager is not shared with another. */
export function chairAuthority(talkId: string, ref: ChairRef | null | undefined): boolean {
  if (!ref) return false;
  const chair = liveChair(talkId);
  return !!chair && chair.status === "current" && chair.generation === ref.generation && chair.instanceId === ref.instanceId;
}

function changeChair(talkId: string, generation: number | undefined, next: ChairStatus, reason: string, at = Date.now()): ChairChange {
  const raw = schema();
  const chair = liveChair(talkId);
  if (!chair) return { ok: false, reason: "this branch has no live Chair" };
  if (generation !== undefined && generation !== chair.generation)
    return { ok: false, reason: `Chair generation ${generation} is no longer current (now ${chair.generation})` };
  if (chair.status === next) return { ok: true, chair: { ...chair, updatedAt: at, reason } };
  raw.query("UPDATE chair_binding SET status=?,updated_at=?,reason=? WHERE conversation_id=? AND generation=?").run(next, at, reason, talkId, chair.generation);
  return { ok: true, chair: { ...chair, status: next, updatedAt: at, reason } };
}

/** Pausing keeps the generation: the same Chair resumes. */
export function pauseChair(talkId: string, generation?: number, reason = "paused by the person"): ChairChange {
  return changeChair(talkId, generation, "paused", reason);
}

export function resumeChair(talkId: string, generation?: number, reason = "resumed by the person"): ChairChange {
  const chair = liveChair(talkId);
  if (!chair) return { ok: false, reason: "this branch has no live Chair" };
  if (chair.status !== "paused") return { ok: false, reason: "this branch is not paused" };
  return changeChair(talkId, generation, "current", reason);
}

/** A revoked or closed Chair ends the branch's management. A new Chair is a new generation. */
export function endChair(talkId: string, status: "revoked" | "closed", generation?: number, reason = "ended"): ChairChange {
  return changeChair(talkId, generation, status, reason);
}

/**
 * Replaces the Chair with a new instance and generation. The old row stays for the record, so a
 * late receipt from the previous generation names the generation that produced it.
 */
export function replaceChair(talkId: string, reason: string, opts: { instanceId?: string; rootTaskId?: string; at?: number } = {}): ChairChange {
  const raw = schema();
  const at = opts.at ?? Date.now();
  const current = liveChair(talkId);
  if (!current) return { ok: false, reason: "this branch has no live Chair" };
  const talk = talkRow(talkId);
  const rootTaskId = opts.rootTaskId ?? current.rootTaskId ?? talk?.taskId ?? "";
  const instanceId = opts.instanceId ?? newId("chair_");
  raw.query("UPDATE chair_binding SET status='replaced',updated_at=?,reason=? WHERE conversation_id=? AND generation=?").run(at, reason, talkId, current.generation);
  raw
    .query("INSERT INTO chair_binding(conversation_id,generation,instance_id,root_task_id,status,created_at,updated_at,reason) VALUES(?,?,?,?,'current',?,?,?)")
    .run(talkId, current.generation + 1, instanceId, rootTaskId, at, at, reason);
  recordChairTalk(talkId, rootTaskId, instanceId, current.generation + 1, at);
  return {
    ok: true,
    chair: { talkId, rootTaskId, instanceId, generation: current.generation + 1, status: "current", createdAt: at, updatedAt: at, reason },
  };
}

/** Moves a branch to another root task. That is a new generation: the old one may not act on it. */
export function migrateChair(talkId: string, rootTaskId: string, reason = "migrated to another root task"): ChairChange {
  return replaceChair(talkId, reason, { rootTaskId });
}

/**
 * Applies a management receipt only if it belongs to the live generation.
 *
 * The row is written either way: a refused receipt is how the record can tell "this was never
 * applied" from "it was applied and later replaced".
 */
export function acceptChairReceipt(
  talkId: string,
  ref: ChairRef | null | undefined,
  kind: "plan" | "round" | "summary" | "amendment",
  record: string | null,
  at = Date.now(),
): boolean {
  const raw = schema();
  const chair = liveChair(talkId);
  const ok = !!chair && chair.status === "current" && !!ref && chair.generation === ref.generation && chair.instanceId === ref.instanceId;
  const reason = ok ? null : chair ? `the live Chair is ${chair.instanceId} generation ${chair.generation}` : "this branch has no live Chair";
  raw
    .query("INSERT INTO chair_receipt(conversation_id,generation,instance_id,kind,ref,accepted,reason,created_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(talkId, ref?.generation ?? 0, ref?.instanceId ?? null, kind, record, ok ? 1 : 0, reason, at);
  return ok;
}

/**
 * Migration entry: gives every branch conversation that has no Chair its first Chair.
 *
 * A branch row is a determinate ownership fact, so this is an index repair rather than a guess. It is
 * never run by the loop: an operator runs it once per root task (or for the whole store) at a release
 * boundary, and the returned count is what the migration record reports. A branch whose Chair was
 * revoked or closed is left alone — that is a decision, not a missing index.
 */
export function adoptUnboundBranches(rootTaskId?: string): { adopted: number } {
  const raw = schema();
  const rows = raw
    .query(
      `SELECT c.id talk,coalesce(t.root_id,c.task_id) root
       FROM conversations c JOIN tasks t ON t.id=c.execution_id
       WHERE c.owner_scope='workspace' AND c.kind='branch'
         AND NOT EXISTS(SELECT 1 FROM chair_binding b WHERE b.conversation_id=c.id AND b.status IN ('current','paused'))
         AND NOT EXISTS(SELECT 1 FROM chair_binding b WHERE b.conversation_id=c.id)
         ${rootTaskId ? "AND t.root_id=?" : ""}
       ORDER BY c.rowid`,
    )
    .all(...(rootTaskId ? [rootTaskId] : [])) as { talk: string; root: string }[];
  db().tx(() => {
    for (const row of rows) bindChair(row.talk, row.root, { reason: "migrated branch binding" });
  });
  return { adopted: rows.length };
}
