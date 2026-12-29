/**
 * Durable delivered-image history.
 *
 * The reply layer can already say what it actually sent, but its default state lives in one
 * process. A restart would then forget the set the person just saw, and a follow-up would have to
 * guess. This module stores that same `MediaReplySession` in the existing SQLite store, keyed by
 * device, conversation, task and parallel lane, so the partition survives a restart unchanged.
 *
 * Only metadata is stored: the per-turn candidate code, its bounded title, the source/message
 * identity and version, the original one-based ordinals the channel accepted, and timestamps. No
 * image bytes, path, URL, locator or reader result enters the row; a resend re-reads the original
 * through `media/store`, which checks authorization, version, withdrawal and expiry again.
 *
 * A row that cannot be read is never treated as an empty history: it is reported as malformed so a
 * target-less follow-up refuses instead of guessing another article. Rows older than the reply
 * history's hard ceiling are pruned on write; expiry itself is still decided per batch by reply.
 */
import { db } from "../store";
import {
  mediaBindingKey,
  type MediaBinding,
  type MediaReplySession,
  type MediaReplyState,
} from "./reply";

/** The table lives in the existing store, beside the other media metadata, never in a second database. */
export const MEDIA_REPLY_HISTORY_TABLE = "media_reply_history";

/** A bounded session is a few small batches; anything larger is corruption, not a real history. */
const MAX_SESSION_CHARS = 64 * 1024;

/** The reply's history TTL is capped at seven days, so an older row can never become fresh again. */
const MAX_SESSION_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const prepared = new WeakSet<object>();

function ensureTable(): void {
  const store = db();
  if (prepared.has(store)) return;
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS ${MEDIA_REPLY_HISTORY_TABLE} (
      key TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  prepared.add(store);
}

/**
 * The durable `MediaReplyState` a host may inject or let `prepareMediaPlan` use by default.
 *
 * Reads and writes resolve the current `db()` per call, so a reopened database in the same process
 * (tests, restore) and a fresh process (restart) both see the same rows. Writes are synchronous
 * upserts: one binding has one row, and the reply layer has already serialized sends per binding.
 */
export function createDurableMediaReplyState(): MediaReplyState {
  return {
    read(binding: MediaBinding): MediaReplySession | null {
      if (!binding || typeof binding !== "object") return null;
      ensureTable();
      const row = db().db
        .query(`SELECT data FROM ${MEDIA_REPLY_HISTORY_TABLE} WHERE key = ?`)
        .get(mediaBindingKey(binding)) as { data?: unknown } | null;
      if (!row || typeof row.data !== "string") return null;
      if (row.data.length > MAX_SESSION_CHARS) throw new Error("the stored delivered-image session is too large");
      const parsed = JSON.parse(row.data) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("the stored delivered-image session is not an object");
      }
      return parsed as MediaReplySession;
    },
    write(session: MediaReplySession): void {
      if (!session || typeof session !== "object" || !session.binding) {
        throw new Error("a delivered-image session needs a binding");
      }
      ensureTable();
      const data = JSON.stringify(session);
      if (data.length > MAX_SESSION_CHARS) throw new Error("the delivered-image session is too large to store");
      const updatedAt = Number.isFinite(session.updatedAt) ? session.updatedAt : Date.now();
      const store = db();
      store.db
        .query(`INSERT INTO ${MEDIA_REPLY_HISTORY_TABLE} (key, data, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
        .run(mediaBindingKey(session.binding), data, updatedAt);
      store.db
        .query(`DELETE FROM ${MEDIA_REPLY_HISTORY_TABLE} WHERE updated_at < ?`)
        .run(updatedAt - MAX_SESSION_AGE_MS);
    },
  };
}
