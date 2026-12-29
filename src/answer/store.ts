/**
 * Durable answer state: what was shown, and what a reply chose.
 *
 * The rules this file enforces are the ones a chat transcript cannot: a follow-up resolves against
 * the exact snapshot it refers to, a selection carries the authorization and version it was made
 * under, and repeating the same reply does not repeat the write. The rows survive a restart because
 * the question "which of the 13?" is asked minutes later, often in another process.
 */
import type { Task } from "../types";
import { db } from "../store";
import { configuredMemoryEpoch } from "./epoch";
import { permissionDigest as grantDigest, type Grant } from "../context/scope";

// Answer state is channel-local even if two devices have identical read permissions.
function permissionDigest(grant: Grant & { answerChannel?: string }) {
  const key = grantDigest(grant);
  return grant.answerChannel ? new Bun.CryptoHasher("sha256").update(JSON.stringify([key,grant.answerChannel])).digest("hex") : key;
}

export function channelGrant(grant: Grant, device: string, scope: string, parallel?: string | null) {
  return { ...grant, answerChannel: JSON.stringify(parallel == null ? [device, scope] : [device, scope, parallel]) };
}
import type { AnswerCandidate, AnswerSelection, AnswerSnapshot, SnapshotItem } from "./types";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS answer_snapshot (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  intent TEXT NOT NULL,
  language TEXT NOT NULL,
  filter TEXT NOT NULL,
  ordering TEXT NOT NULL,
  scopes TEXT NOT NULL,
  permission_digest TEXT NOT NULL,
  memory_epoch TEXT NOT NULL,
  total INTEGER NOT NULL,
  matched INTEGER NOT NULL,
  unit TEXT NOT NULL,
  items TEXT NOT NULL,
  source_status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS answer_snapshot_recent ON answer_snapshot(permission_digest, at DESC);
CREATE TABLE IF NOT EXISTS answer_selection (
  key TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL,
  permission_digest TEXT NOT NULL,
  memory_epoch TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  candidates TEXT NOT NULL,
  completed TEXT
);
CREATE TABLE IF NOT EXISTS answer_action (
  digest TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  result TEXT NOT NULL
);
`;

export const ANSWER_SNAPSHOT_TTL_MS = 30 * 60_000;
export const ANSWER_SELECTION_TTL_MS = 30 * 60_000;

let ensured: unknown = null;

function handle() {
  const h = db().db;
  if (ensured !== h) {
    h.exec(SCHEMA);
    ensured = h;
  }
  return h;
}

function safe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface RememberSnapshotInput {
  intent: AnswerSnapshot["intent"];
  language: AnswerSnapshot["language"];
  filter: string;
  ordering: string;
  grant: Grant;
  memoryEpoch?: string | null;
  total: number;
  matched: number;
  unit: AnswerSnapshot["unit"];
  items: SnapshotItem[];
  sourceStatus: AnswerSnapshot["sourceStatus"];
  now?: number;
  ttlMs?: number;
}

/** Freeze the visible view a follow-up must use. The id is generated here, never by a model. */
export function rememberSnapshot(input: RememberSnapshotInput): AnswerSnapshot {
  const snapshot = prepareSnapshot(input);
  persistSnapshot(snapshot);
  return snapshot;
}

/** A private draft can be checked for delivery without changing the last visible list. */
export function prepareSnapshot(input: RememberSnapshotInput): AnswerSnapshot {
  const now = input.now ?? Date.now();
  return {
    id: (input.intent === "reading-history" ? "ans-reading3-" : "ans-") + crypto.randomUUID(),
    at: now,
    expiresAt: now + (input.ttlMs ?? ANSWER_SNAPSHOT_TTL_MS),
    intent: input.intent,
    language: input.language,
    filter: input.filter,
    ordering: input.ordering,
    scopes: [...new Set(input.grant.scopes)].sort(),
    permissionDigest: permissionDigest(input.grant),
    memoryEpoch: input.memoryEpoch || configuredMemoryEpoch() || "0",
    total: Math.max(0, input.total),
    matched: Math.max(0, input.matched),
    unit: input.unit,
    items: input.items,
    sourceStatus: input.sourceStatus,
  };
}

export function persistSnapshot(snapshot: AnswerSnapshot): void {
  handle().query("DELETE FROM answer_snapshot WHERE expires_at <= ?").run(snapshot.at);
  handle()
    .query(
      `INSERT INTO answer_snapshot (id, at, expires_at, intent, language, filter, ordering, scopes, permission_digest,
        memory_epoch, total, matched, unit, items, source_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      snapshot.id,
      snapshot.at,
      snapshot.expiresAt,
      snapshot.intent,
      snapshot.language,
      snapshot.filter,
      snapshot.ordering,
      JSON.stringify(snapshot.scopes),
      snapshot.permissionDigest,
      snapshot.memoryEpoch,
      snapshot.total,
      snapshot.matched,
      snapshot.unit,
      JSON.stringify(snapshot.items),
      JSON.stringify(snapshot.sourceStatus),
    );
}

function toSnapshot(row: Record<string, unknown>): AnswerSnapshot {
  return {
    id: String(row.id),
    at: Number(row.at),
    expiresAt: Number(row.expires_at),
    intent: String(row.intent) as AnswerSnapshot["intent"],
    language: String(row.language) as AnswerSnapshot["language"],
    filter: String(row.filter),
    ordering: String(row.ordering),
    scopes: safe<string[]>(String(row.scopes), []),
    permissionDigest: String(row.permission_digest),
    memoryEpoch: String(row.memory_epoch),
    total: Number(row.total),
    matched: Number(row.matched),
    unit: String(row.unit) as AnswerSnapshot["unit"],
    items: safe<SnapshotItem[]>(String(row.items), []),
    sourceStatus: safe<AnswerSnapshot["sourceStatus"]>(String(row.source_status), []),
  };
}

export function readSnapshot(id: string): AnswerSnapshot | null {
  const row = handle().query("SELECT * FROM answer_snapshot WHERE id = ?").get(id) as Record<string, unknown> | null;
  return row ? toSnapshot(row) : null;
}

/**
 * The newest unexpired snapshot of one kind that this grant may still use.
 *
 * Selection by intent is deliberate: a count follow-up must not resolve to yesterday's candidate
 * card, and a library follow-up must not resolve to a research-history answer.
 */
export function latestSnapshot(
  grant: Grant,
  intent: AnswerSnapshot["intent"],
  options: { memoryEpoch?: string | null; now?: number } = {},
): AnswerSnapshot | null {
  const now = options.now ?? Date.now();
  const row = handle()
    .query("SELECT * FROM answer_snapshot WHERE intent = ? AND permission_digest = ? AND expires_at > ? ORDER BY at DESC, rowid DESC LIMIT 1")
    .get(intent, permissionDigest(grant), now) as Record<string, unknown> | null;
  if (!row) return null;
  const snapshot = toSnapshot(row);
  return snapshotValidity(snapshot, grant, options.memoryEpoch, now).valid ? snapshot : null;
}

/** The newest snapshot of any kind, for "open source 1" typed right after the answer. */
export function latestSnapshotAny(
  grant: Grant,
  options: { memoryEpoch?: string | null; now?: number } = {},
): AnswerSnapshot | null {
  const now = options.now ?? Date.now();
  const row = handle()
    .query("SELECT * FROM answer_snapshot WHERE permission_digest = ? AND expires_at > ? ORDER BY at DESC, rowid DESC LIMIT 1")
    .get(permissionDigest(grant), now) as Record<string, unknown> | null;
  if (!row) return null;
  const snapshot = toSnapshot(row);
  // Leave an invalid newest view in place until expiry. Retrying the same ordinal must
  // never silently select a paper from a different, older list.
  return snapshotValidity(snapshot, grant, options.memoryEpoch, now).valid ? snapshot : null;
}

/** Keep invalid slots in place. An edited or withdrawn result must not shift older list numbers. */
export function recentPersonalSnapshots(grant: Grant): AnswerSnapshot[] {
  const rows = handle().query(
    "SELECT * FROM answer_snapshot WHERE permission_digest = ? AND expires_at > ? ORDER BY at DESC, rowid DESC LIMIT 4",
  ).all(permissionDigest(grant), Date.now()) as Record<string, unknown>[];
  return rows.map(toSnapshot);
}

export interface SnapshotValidity {
  valid: boolean;
  reason: string | null;
  /** The items that remain visible. Empty when the whole snapshot is invalid. */
  visible: SnapshotItem[];
}

/** The one check every follow-up performs before it names a count, a title or a snippet. */
export function snapshotValidity(
  snapshot: AnswerSnapshot,
  grant: Grant,
  memoryEpoch?: string | null,
  now = Date.now(),
  allowTask?: (task: Task | null) => boolean,
  options: { allowUnknownEpoch?: boolean } = {},
): SnapshotValidity {
  if (snapshot.expiresAt <= now) return { valid: false, reason: "expired", visible: [] };
  if (snapshot.permissionDigest !== permissionDigest(grant)) return { valid: false, reason: "authorization-changed", visible: [] };
  const current = memoryEpoch ?? configuredMemoryEpoch();
  // A just-created direct answer may be delivered while the graph is unavailable and the revision
  // is unknown ("0"). That is a gap in the graph, not evidence that the answer's own sources are
  // invalid; a synthesis that outlives the turn still requires a real revision.
  const unknownEpoch = (!current || current === "0") && (!snapshot.memoryEpoch || snapshot.memoryEpoch === "0");
  if (!unknownEpoch || !options.allowUnknownEpoch) {
    if (!current || current === "0" || current !== snapshot.memoryEpoch) {
      return { valid: false, reason: "memory-changed", visible: [] };
    }
  }
  if (snapshot.intent === "reading-history" && !snapshot.id.startsWith("ans-reading3-")) {
    // Older views may contain inferred article bindings or phrase-based reading claims.
    return { valid: false, reason: "article-identity-changed", visible: [] };
  }
  const visible = snapshot.items.filter((item) => item.scope === "" || grant.scopes.includes(item.scope));
  if (visible.length !== snapshot.items.length) return { valid: false, reason: "scope-revoked", visible: [] };
  // A snapshot is not a cache that outlives revocation, deletion or a new source version. Recheck
  // each referenced row before its title or snippet can be rendered again.
  for (const item of snapshot.items) {
    const sources = new Set(item.activities.map(a => a.sourceId).filter(Boolean));
    for (const sourceId of sources) {
      if (!sourceId) continue;
      const source = db().savedSource(sourceId);
      if (!source || source.articleMemory?.status === "disabled") return { valid: false, reason: "source-removed", visible: [] };
      if (snapshot.intent === "reading-history" && source.rootId && allowTask && !allowTask(db().task(source.rootId))) {
        return { valid: false, reason: "source-revoked", visible: [] };
      }
      const version = item.activities.find(a => a.sourceId === sourceId)?.sourceVersion ?? item.version;
      if (String(source.updatedAt || source.createdAt) !== version) return { valid: false, reason: "source-version-changed", visible: [] };
    }
    for (const rowId of new Set(item.activities.map(a => a.row))) {
      if (rowId == null) continue;
      const row = db().threadRow(rowId);
      if (!row || row.delivery !== "sent" || db().withdrawnBeforeDelivery([row]).has(row.id)) return { valid: false, reason: "message-removed", visible: [] };
      const activities = item.activities.filter(activity => activity.row === rowId);
      const binding = db().articleBinding(rowId);
      if (activities.some(activity => activity.taskId && activity.taskId !== row.taskId) ||
          (binding && (binding.taskId !== row.taskId || !sources.has(binding.sourceId)))) {
        return { valid: false, reason: "message-moved", visible: [] };
      }
      if (row.taskId) {
        const task = db().task(row.taskId);
        if (!task || task.status === "cancelled" || task.meta.mergedInto || (allowTask && !allowTask(task))) return { valid: false, reason: "conversation-removed", visible: [] };
      }
    }
  }
  return { valid: true, reason: null, visible };
}

export function rememberSelection(
  key: string,
  snapshot: AnswerSnapshot,
  candidates: AnswerCandidate[],
  now = Date.now(),
): AnswerSelection {
  const selection: AnswerSelection = {
    key,
    snapshotId: snapshot.id,
    permissionDigest: snapshot.permissionDigest,
    memoryEpoch: snapshot.memoryEpoch,
    createdAt: now,
    expiresAt: now + ANSWER_SELECTION_TTL_MS,
    candidates,
  };
  handle()
    .query(
      `INSERT INTO answer_selection (key, snapshot_id, permission_digest, memory_epoch, created_at, expires_at, candidates, completed)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(key) DO UPDATE SET snapshot_id = excluded.snapshot_id, permission_digest = excluded.permission_digest,
         memory_epoch = excluded.memory_epoch, created_at = excluded.created_at, expires_at = excluded.expires_at,
         candidates = excluded.candidates, completed = NULL`,
    )
    .run(key, snapshot.id, snapshot.permissionDigest, snapshot.memoryEpoch, selection.createdAt, selection.expiresAt, JSON.stringify(candidates));
  return selection;
}

export function readSelection(key: string, now = Date.now()): AnswerSelection | null {
  const row = handle().query("SELECT * FROM answer_selection WHERE key = ?").get(key) as Record<string, unknown> | null;
  if (!row) return null;
  if (Number(row.expires_at) <= now) {
    clearSelection(key);
    return null;
  }
  const completed = row.completed ? safe<AnswerSelection["completed"]>(String(row.completed), undefined) : undefined;
  return {
    key: String(row.key),
    snapshotId: String(row.snapshot_id),
    permissionDigest: String(row.permission_digest),
    memoryEpoch: String(row.memory_epoch),
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    candidates: safe<AnswerCandidate[]>(String(row.candidates), []),
    completed,
  };
}

export function selectionUsable(selection: AnswerSelection, grant: Grant, memoryEpoch?: string | null, now = Date.now()): { usable: boolean; reason: string | null } {
  if (selection.expiresAt <= now) return { usable: false, reason: "expired" };
  if (selection.permissionDigest !== permissionDigest(grant)) return { usable: false, reason: "authorization-changed" };
  const current = memoryEpoch ?? configuredMemoryEpoch();
  if (!current || current === "0" || current !== selection.memoryEpoch) {
    return { usable: false, reason: "memory-changed" };
  }
  return { usable: true, reason: null };
}

export function completeSelection(key: string, ordinal: number, result: string, now = Date.now()): void {
  handle()
    .query("UPDATE answer_selection SET completed = ? WHERE key = ?")
    .run(JSON.stringify({ ordinal, result, at: now }), key);
}

export function clearSelection(key: string): void {
  handle().query("DELETE FROM answer_selection WHERE key = ?").run(key);
}

/** A write is executed once per digest; a repeated reply returns the first result. */
export function completedAction(digest: string): string | null {
  const row = handle().query("SELECT result FROM answer_action WHERE digest = ?").get(digest) as { result: string } | null;
  return row?.result ?? null;
}

export function rememberAction(digest: string, result: string, now = Date.now()): void {
  handle()
    .query("INSERT OR IGNORE INTO answer_action (digest, at, result) VALUES (?, ?, ?)")
    .run(digest, now, result);
  handle().query("DELETE FROM answer_action WHERE at < ?").run(now - 7 * 24 * 3_600_000);
}

/** For tests and a controlled reset: the persisted state behind the answer path. */
export function clearAnswerState(): void {
  // The conversation window is a separate table owned by `conversation-state.ts`. It may be the only
  // answer state this process has touched, so it is cleared before the lazy answer schema check.
  const connection = db().db;
  const window = connection.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'answer_conversation_state'").get();
  if (window) connection.query("DELETE FROM answer_conversation_state").run();
  if (!ensured) return;
  handle().exec("DELETE FROM answer_snapshot; DELETE FROM answer_selection; DELETE FROM answer_action;");
}
