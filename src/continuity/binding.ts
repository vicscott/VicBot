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

const SKIP = /^\s*(?:skip|跳过|算了|都不是|neither|none|cancel|取消)\s*[。.!！]?\s*$/i;
const ORDINAL = /^\s*(?:第\s*)?([1-9]|one|two|three|一|二|三|第一个?|第二个?|第三个?)\s*(?:个|条|项)?\s*[。.!！]?\s*$/i;

function ordinalIndex(text: string): number | null {
  const match = ORDINAL.exec(text);
  if (!match) return null;
  const raw = match[1]!.toLowerCase();
  const map: Record<string, number> = { one: 0, two: 1, three: 2, 一: 0, 二: 1, 三: 2, "第一个": 0, "第二个": 1, "第三个": 2, "第一": 0, "第二": 1, "第三": 2 };
  if (raw in map) return map[raw]!;
  const digit = Number(raw);
  return Number.isFinite(digit) ? digit - 1 : null;
}

/**
 * Reads an answer to a clarification.
 *
 * Three ways to say which one: a number, a word from the title, or "skip". Anything else is not a
 * choice, and treating an unrelated message as a choice would attach a question to the wrong topic.
 */
export function chooseAlternative(
  binding: Binding,
  text: string,
  titles: readonly { topicId: string; title: string; aliases?: readonly string[] }[],
): { topicId: string | null; skipped: boolean } {
  if (SKIP.test(text)) return { topicId: null, skipped: true };
  const index = ordinalIndex(text);
  if (index !== null) {
    const topicId = binding.alternatives[index] ?? null;
    return { topicId, skipped: false };
  }
  const trimmed = text.trim().toLowerCase();
  if (trimmed.length >= 2) {
    for (const candidate of titles) {
      if (!binding.alternatives.includes(candidate.topicId)) continue;
      // A choice is a fragment of the title, not a sentence that happens to contain a word of it:
      // "第二组" names a topic, while "上次标准化那件事的结论呢" is a new question that mentions one.
      const words = [candidate.title, ...(candidate.aliases ?? [])].map((value) => value.toLowerCase());
      if (words.some((value) => value.includes(trimmed))) return { topicId: candidate.topicId, skipped: false };
    }
  }
  return { topicId: null, skipped: false };
}

/** How long the same request is treated as a retry rather than a new message. */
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
