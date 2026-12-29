import { sha256 } from "./auth";
import { db, newId } from "./store";
import type { Actor } from "./engine/tasks";
import type { SavedSource, Task } from "./types";

/**
 * An explicit, one-time handoff of one reading from the device (or channel) that owns it to one
 * other paired device.
 *
 * A reading task is deliberately bound to the device and channel that started it: a phone share
 * must not become readable from every browser that happens to hold a full-scope token. This module
 * is the exception the person can grant on purpose. The owner shows a short code; the receiving
 * device redeems it with its own token. The code is stored hashed, expires, works once, and pins the
 * source version it was issued against. Revocation stops the receiver; a source changed before
 * redemption invalidates the offer. Neither changes the original owner's own access.
 */

const CODE_LENGTH = 8;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DEFAULT_TTL_MS = 10 * 60_000;
const MAX_TTL_MS = 60 * 60_000;

export class ReadingHandoffError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 400) {
    super(message);
    this.name = "ReadingHandoffError";
  }
}

export interface ReadingHandoff {
  version: 1;
  id: string;
  taskId: string;
  sourceDevice: string;
  sourceChannel: string;
  sourceConversationId: string;
  sourceVersion: string;
  targetDevice: string | null;
  targetScope: string | null;
  status: "offered" | "redeemed" | "revoked";
  createdAt: number;
  expiresAt: number;
  redeemedAt: number | null;
  revokedAt: number | null;
  revokedReason: string | null;
}

interface StoredReadingHandoff extends ReadingHandoff {
  codeHash: string;
}

export interface ReadingHandoffView extends Omit<ReadingHandoff, "version"> {
  state: "offered" | "redeemed" | "revoked" | "expired";
  /** True once the current source no longer matches the version the offer was pinned to. */
  stale: boolean;
}

export interface ReadingHandoffOffer {
  handoff: ReadingHandoffView;
  code: string;
  expiresAt: number;
}

export interface ReadingHandoffContinuation {
  handoff: ReadingHandoffView;
  task: Pick<Task, "id" | "title" | "goal" | "status" | "updatedAt" | "contract" | "result">;
  source: Pick<SavedSource, "id" | "title" | "url" | "updatedAt"> | null;
  conversation: { id: string; revision: number };
  decisions: {
    goal: string;
    status: Task["status"];
    acceptance: Task["contract"]["acceptance"];
    constraints: string[];
    artifacts: string[];
    result: string | null;
  };
}

function table(): void {
  db().db.exec(`
    CREATE TABLE IF NOT EXISTS reading_handoffs (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL,
      source_device TEXT NOT NULL,
      target_device TEXT,
      status TEXT NOT NULL,
      source_version TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reading_handoffs_task ON reading_handoffs(task_id);
    CREATE INDEX IF NOT EXISTS reading_handoffs_target ON reading_handoffs(target_device, status);
  `);
}

function parse(raw: unknown): StoredReadingHandoff | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as StoredReadingHandoff;
    return value?.version === 1 && value.id && value.taskId ? value : null;
  } catch {
    return null;
  }
}

function read(column: "id" | "code_hash", value: string): StoredReadingHandoff | null {
  table();
  const row = db().db.query(`SELECT data FROM reading_handoffs WHERE ${column} = ?`).get(value) as { data?: string } | null;
  return parse(row?.data);
}

function write(record: StoredReadingHandoff): void {
  db().db
    .query(
      `INSERT INTO reading_handoffs (id, code_hash, task_id, source_device, target_device, status, source_version, data, created_at, expires_at)
       VALUES ($id, $code, $task, $source, $target, $status, $version, $data, $created, $expires)
       ON CONFLICT(id) DO UPDATE SET target_device = $target, status = $status, data = $data`,
    )
    .run({
      id: record.id,
      code: record.codeHash,
      task: record.taskId,
      source: record.sourceDevice,
      target: record.targetDevice,
      status: record.status,
      version: record.sourceVersion,
      data: JSON.stringify(record),
      created: record.createdAt,
      expires: record.expiresAt,
    });
}

function codeHash(code: string): string {
  return sha256(code.trim().toUpperCase());
}

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return [...bytes].map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
}

function sourceForTask(task: Task): SavedSource | null {
  const id = (task.meta.articleSourceId ?? task.meta.readingSourceId ?? "").trim();
  // A named source that was deleted is missing, never an excuse to borrow another row with the
  // same address.
  if (id) return db().savedSource(id);
  const url = (task.meta.articleUrl ?? task.meta.readingSourceUrl ?? "").trim();
  if (!url) return null;
  return db().savedSources(2000).find((item) => item.url === url || item.articleUrl === url) ?? null;
}

/** The version a handoff is pinned to. Any later save of the source makes that offer stale. */
export function readingSourceVersion(source: SavedSource | null): string {
  return source ? `${source.id}@${source.updatedAt || source.createdAt}` : "";
}

function view(record: ReadingHandoff, now = Date.now()): ReadingHandoffView {
  const task = db().task(record.taskId);
  const current = readingSourceVersion(task ? sourceForTask(task) : null);
  const state = record.status === "offered" && record.expiresAt <= now ? "expired" : record.status;
  return {
    id: record.id,
    taskId: record.taskId,
    sourceDevice: record.sourceDevice,
    sourceChannel: record.sourceChannel,
    sourceConversationId: record.sourceConversationId,
    sourceVersion: record.sourceVersion,
    targetDevice: record.targetDevice,
    targetScope: record.targetScope,
    status: record.status,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    redeemedAt: record.redeemedAt,
    revokedAt: record.revokedAt,
    revokedReason: record.revokedReason,
    state,
    stale: current !== record.sourceVersion,
  };
}

function taskForReading(taskId: string): Task {
  const task = db().task(taskId);
  if (!task) throw new ReadingHandoffError("no such reading", 404);
  if (task.meta.articleReading !== "1" || task.status === "cancelled" || task.meta.mergedInto)
    throw new ReadingHandoffError("that task is not a readable source", 409);
  return task;
}

function conversationFor(task: Task): { id: string; revision: number } {
  const row = db().db.query("SELECT conversation_id FROM conversation_execution WHERE task_id=? LIMIT 1").get(task.id) as
    | { conversation_id: string }
    | null;
  const id = row?.conversation_id ?? task.id;
  const current = db().db.query("SELECT revision FROM conversations WHERE id=?").get(id) as { revision: number } | null;
  return { id, revision: current?.revision ?? 0 };
}

/** True while this device holds a live, redeemed handoff for the task. */
export function readingHandoffAllows(taskId: string, device: string): boolean {
  if (!device || device === "anonymous" || device === "daemon") return false;
  table();
  const rows = db().db
    .query("SELECT data FROM reading_handoffs WHERE task_id=? AND target_device=? AND status='redeemed' ORDER BY created_at DESC")
    .all(taskId, device) as { data?: string }[];
  for (const row of rows) {
    const record = parse(row.data);
    if (!record || record.status !== "redeemed" || record.targetDevice !== device) continue;
    if (record.revokedAt !== null || record.expiresAt <= 0) continue;
    const task = db().task(taskId);
    if (!task || task.meta.articleReading !== '1' || task.status === "cancelled" || task.meta.mergedInto ||
        task.meta.readingOwner !== record.sourceDevice || readingSourceVersion(sourceForTask(task)) !== record.sourceVersion) continue;
    return true;
  }
  return false;
}

/** True when this device holds a handed-off reading bound to the conversation. */
export function readingHandoffAllowsConversation(conversationId: string, device: string): boolean {
  if (!conversationId || !device) return false;
  table();
  const rows = db().db
    .query(
      `SELECT e.task_id FROM conversation_execution e
       JOIN reading_handoffs h ON h.task_id=e.task_id
       WHERE e.conversation_id=? AND h.target_device=? AND h.status='redeemed'`,
    )
    .all(conversationId, device) as { task_id: string }[];
  return rows.some((row) => readingHandoffAllows(row.task_id, device));
}

/** The owner (or the trusted local host for a channel-owned reading) may create a handoff. */
export function createReadingHandoff(
  taskId: string,
  actor: Actor,
  options: { expiresInMs?: number } = {},
): ReadingHandoffOffer {
  if (actor.scope === "notify") throw new ReadingHandoffError("a notify device cannot hand off a reading", 403);
  const task = taskForReading(taskId);
  const source = sourceForTask(task);
  if (!source) throw new ReadingHandoffError("this reading has no saved source to continue", 409);
  const owner = (task.meta.readingOwner ?? "").trim();
  const localHost = actor.device === "local" && actor.scope === "full";
  if (!localHost && owner !== actor.device)
    throw new ReadingHandoffError("only the device or channel that owns this reading can hand it off", 403);
  const requested = Number(options.expiresInMs ?? DEFAULT_TTL_MS);
  const ttl = Number.isFinite(requested) && requested > 0 ? Math.min(Math.max(Math.floor(requested), 1000), MAX_TTL_MS) : DEFAULT_TTL_MS;
  const now = Date.now();
  const code = randomCode();
  const record: StoredReadingHandoff = {
    version: 1,
    codeHash: codeHash(code),
    id: newId("rh_"),
    taskId: task.id,
    sourceDevice: owner || actor.device,
    sourceChannel: (task.meta.readingChannel ?? "").trim() || (owner.startsWith("wechat:") || owner.startsWith("wecom-kf:") ? "channel" : "app"),
    sourceConversationId: (task.meta.readingConversationId ?? "").trim(),
    sourceVersion: readingSourceVersion(source),
    targetDevice: null,
    targetScope: null,
    status: "offered",
    createdAt: now,
    expiresAt: now + ttl,
    redeemedAt: null,
    revokedAt: null,
    revokedReason: null,
  };
  table();
  db().tx(() => {
    write(record);
    db().ledger({
      taskId: task.id,
      runId: null,
      action: "reading.handoff.offer",
      initiator: "person",
      device: actor.device,
      detail: { handoff: record.id, sourceVersion: record.sourceVersion, expiresAt: record.expiresAt },
    });
  });
  return { handoff: view(record), code, expiresAt: record.expiresAt };
}

export function redeemReadingHandoff(code: string, actor: Actor): ReadingHandoffContinuation {
  if (actor.scope === "notify") throw new ReadingHandoffError("a notify device cannot continue a reading", 403);
  table();
  const record = read("code_hash", codeHash(code));
  if (!record) throw new ReadingHandoffError("that handoff code is wrong, used or expired");
  const now = Date.now();
  if (record.status !== "offered") throw new ReadingHandoffError("that handoff code was already used or revoked", 409);
  if (record.expiresAt <= now) throw new ReadingHandoffError("that handoff code has expired", 409);
  if (record.sourceDevice === actor.device) throw new ReadingHandoffError("redeem this handoff on the other device", 409);
  const task = taskForReading(record.taskId);
  const source = sourceForTask(task);
  if (!source) throw new ReadingHandoffError("the saved source is no longer available", 409);
  const current = readingSourceVersion(source);
  if (current !== record.sourceVersion || task.meta.readingOwner !== record.sourceDevice) {
    record.status = "revoked";
    record.revokedAt = now;
    record.revokedReason = "source-changed";
    const revoked = db().tx(() => {
      const changed = db().db
        .query("UPDATE reading_handoffs SET status='revoked', data=$data WHERE id=$id AND status='offered'")
        .run({ data: JSON.stringify(record), id: record.id }).changes;
      if (changed) {
        db().ledger({
          taskId: task.id,
          runId: null,
          action: "reading.handoff.revoke",
          initiator: "system",
          device: actor.device,
          detail: { handoff: record.id, reason: "source-changed" },
        });
      }
      return changed > 0;
    });
    if (!revoked) throw new ReadingHandoffError("that handoff code was already used or revoked", 409);
    throw new ReadingHandoffError("the saved source changed after this handoff was created; create a new handoff on the original device", 409);
  }
  record.status = "redeemed";
  record.targetDevice = actor.device;
  record.targetScope = actor.scope;
  record.redeemedAt = now;
  const claimed = db().tx(() => {
    // One winner. A second device presenting the same code a moment later cannot overwrite the
    // first target or receive the same continuation.
    const changed = db().db
      .query("UPDATE reading_handoffs SET target_device=$target, status='redeemed', data=$data WHERE id=$id AND status='offered'")
      .run({ target: record.targetDevice, data: JSON.stringify(record), id: record.id }).changes;
    if (!changed) return false;
    db().ledger({
      taskId: task.id,
      runId: null,
      action: "reading.handoff.redeem",
      initiator: "person",
      device: actor.device,
      detail: { handoff: record.id, sourceDevice: record.sourceDevice, sourceVersion: record.sourceVersion },
    });
    return true;
  });
  if (!claimed) throw new ReadingHandoffError("that handoff code was already used or revoked", 409);
  return {
    handoff: view(record),
    task: {
      id: task.id,
      title: task.title,
      goal: task.goal,
      status: task.status,
      updatedAt: task.updatedAt,
      contract: task.contract,
      result: task.result,
    },
    source: source ? { id: source.id, title: source.title, url: source.url, updatedAt: source.updatedAt } : null,
    conversation: conversationFor(task),
    decisions: {
      goal: task.goal,
      status: task.status,
      acceptance: task.contract.acceptance,
      constraints: task.contract.constraints,
      artifacts: task.contract.artifacts,
      result: task.result,
    },
  };
}

export function revokeReadingHandoff(id: string, actor: Actor, reason = "withdrawn"): ReadingHandoffView {
  const record = read("id", id);
  if (!record) throw new ReadingHandoffError("no such handoff", 404);
  const allowed = actor.device === record.sourceDevice || actor.device === record.targetDevice || (actor.device === "local" && actor.scope === "full");
  if (!allowed) throw new ReadingHandoffError("this handoff belongs to another device", 403);
  if (record.status === "revoked") return view(record);
  record.status = "revoked";
  record.revokedAt = Date.now();
  record.revokedReason = reason.trim().slice(0, 120) || "withdrawn";
  db().tx(() => {
    write(record);
    db().ledger({
      taskId: record.taskId,
      runId: null,
      action: "reading.handoff.revoke",
      initiator: "person",
      device: actor.device,
      detail: { handoff: record.id, reason: record.revokedReason },
    });
  });
  return view(record);
}

/** Handoffs this device offered or received. Other devices' codes are not listed. */
export function readingHandoffsFor(actor: Actor): ReadingHandoffView[] {
  table();
  const rows = db().db
    .query("SELECT data FROM reading_handoffs WHERE source_device=? OR target_device=? ORDER BY created_at DESC LIMIT 100")
    .all(actor.device, actor.device) as { data?: string }[];
  return rows.flatMap((row) => {
    const record = parse(row.data);
    return record ? [view(record)] : [];
  });
}
