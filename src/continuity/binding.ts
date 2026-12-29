import { db } from "../store";

/**
 * The reference a follow-up points back to.
 *
 * "Why?" and "then rerun it" are meaningless without the sentence before them, and a session that
 * forgets its subject between two messages is a session that asks the person to repeat themselves.
 * The binding is deliberately short-lived and explicitly versioned: it holds the topic id and the
 * revision that was shown, so a changed snapshot is a reason to re-read rather than to answer from
 * something that has moved.
 */

export interface Binding {
  key: string;
  topicId: string;
  revision: number;
  /** Topic ids offered in a clarification, in the order they were shown. */
  alternatives: string[];
  expiresAt: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS continuity_answer (
  key TEXT NOT NULL,
  digest TEXT NOT NULL,
  person_row INTEGER NOT NULL,
  host_row INTEGER NOT NULL,
  topic_id TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (key, digest)
);
CREATE TABLE IF NOT EXISTS continuity_binding (
  key TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  alternatives TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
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

export const BINDING_TTL_MS = 30 * 60_000;

export function bindTopic(key: string, topicId: string, revision: number, alternatives: string[] = [], ttlMs = BINDING_TTL_MS, now = Date.now()): Binding {
  const binding: Binding = { key, topicId, revision, alternatives, expiresAt: now + ttlMs };
  handle()
    .query(
      `INSERT INTO continuity_binding (key, topic_id, revision, alternatives, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET topic_id = excluded.topic_id, revision = excluded.revision,
         alternatives = excluded.alternatives, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
    )
    .run(key, topicId, revision, JSON.stringify(alternatives), binding.expiresAt, now);
  return binding;
}

/** The live binding for a session key, or null when it has expired. Expired rows are not returned. */
export function boundTopic(key: string, now = Date.now()): Binding | null {
  const row = handle().query("SELECT * FROM continuity_binding WHERE key = ?").get(key) as
    | { key: string; topic_id: string; revision: number; alternatives: string; expires_at: number }
    | null;
  if (!row) return null;
  if (row.expires_at <= now) {
    clearBinding(key);
    return null;
  }
  return {
    key: row.key,
    topicId: row.topic_id,
    revision: row.revision,
    alternatives: safeList(row.alternatives),
    expiresAt: row.expires_at,
  };
}

function safeList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function clearBinding(key: string): void {
  handle().query("DELETE FROM continuity_binding WHERE key = ?").run(key);
}

export type Alternative = { ordinal: number } | { topicId: string } | { skip: true };

/** The semantic layer resolves language. A choice is valid only within this binding. */
export function chooseAlternative(binding: Binding, choice: Alternative): {topicId: string | null; skipped: boolean} {
  if ("skip" in choice) return { topicId: null, skipped: true };
  const id = "topicId" in choice ? choice.topicId : binding.alternatives[choice.ordinal - 1];
  return { topicId: id && binding.alternatives.includes(id) ? id : null, skipped: false };
}

export const ANSWER_TTL_MS = 120_000;

/**
 * A repeated request, recognised as a retry.
 *
 * A client that lost the response must be able to ask again without producing a second answer, and a
 * person who types the same sentence twice on purpose is answered twice only after this window. The
 * row ids are kept so the retry returns the messages the first attempt wrote, not copies of them.
 */
export function recentAnswer(key: string, digest: string, now = Date.now()): { personRow: number; hostRow: number; topicId: string | null } | null {
  const row = handle().query("SELECT person_row, host_row, topic_id, at FROM continuity_answer WHERE key = ? AND digest = ?").get(key, digest) as
    | { person_row: number; host_row: number; topic_id: string | null; at: number }
    | null;
  if (!row) return null;
  if (now - row.at > ANSWER_TTL_MS) {
    handle().query("DELETE FROM continuity_answer WHERE key = ? AND digest = ?").run(key, digest);
    return null;
  }
  return { personRow: row.person_row, hostRow: row.host_row, topicId: row.topic_id };
}

/** Records a written answer. The topic is stored so a cached reply can be checked against the binding. */
export function rememberAnswer(key: string, digest: string, personRow: number, hostRow: number, topicId: string | null, now = Date.now()): void {
  handle()
    .query("INSERT OR REPLACE INTO continuity_answer (key, digest, person_row, host_row, topic_id, at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(key, digest, personRow, hostRow, topicId, now);
  // Housekeeping on write, so the table cannot grow without bound on a long-lived install.
  handle().query("DELETE FROM continuity_answer WHERE at < ?").run(now - 24 * 3_600_000);
}
