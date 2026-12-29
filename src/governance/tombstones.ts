import { createHash } from "node:crypto";
import { contentHash } from "../hash";
import { db } from "../store";

/**
 * Durable "this was permanently forgotten" markers.
 *
 * A tombstone is not a cache entry: it is what stops a rebuild, a backfill or a later extraction
 * from recreating a memory the person asked to forget from raw material that is still on disk. It
 * deliberately contains no body text and no title — only a hash, a normal form and the scope it
 * belonged to, so the marker itself cannot become a copy of what was removed.
 */
export type ForgetKind = "note" | "knowledge" | "wiki" | "source" | "task" | "concept";

export interface ForgetTombstone {
  kind: ForgetKind;
  /** The object id, a note key/scope identity, or a normalised concept label. */
  subject: string;
  norm?: string;
  scope?: string;
  fingerprint?: string;
  at: number;
  actor: string;
  reason?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS governance_forget (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  norm TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS governance_forget_kind ON governance_forget(kind, subject);
CREATE INDEX IF NOT EXISTS governance_forget_norm ON governance_forget(kind, norm);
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

export function ensureForgetSchema(): void {
  handle();
}

export function addTombstone(input: ForgetTombstone): void {
  handle();
  // A normal form is not stored as words either: it is only needed for an equality check, and a
  // label can be as identifying as a sentence.
  const norm = input.norm ? contentHash(input.norm) : "";
  const id = createHash("sha256").update(JSON.stringify([input.kind, input.subject, norm, input.scope ?? "", input.fingerprint ?? ""])).digest("hex").slice(0, 24);
  handle()
    .query(
      `INSERT OR REPLACE INTO governance_forget (id, kind, subject, norm, scope, fingerprint, at, actor, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.kind, input.subject, norm, input.scope ?? "", input.fingerprint ?? "", input.at, input.actor, (input.reason ?? "").slice(0, 240));
}

export function forgetTombstones(): ForgetTombstone[] {
  return (handle().query("SELECT * FROM governance_forget ORDER BY at, id").all() as Record<string, unknown>[]).map((row) => ({
    kind: row.kind as ForgetKind,
    subject: String(row.subject),
    norm: String(row.norm ?? ""),
    scope: String(row.scope ?? ""),
    fingerprint: String(row.fingerprint ?? ""),
    at: Number(row.at),
    actor: String(row.actor),
    reason: String(row.reason ?? ""),
  }));
}

/** Normalised note text, so a whitespace-only rewrite does not defeat the marker. */
export function noteFingerprint(text: string): string {
  return contentHash(text.replace(/\s+/g, " ").trim().toLowerCase());
}

/** The key identity a forgotten note is matched by; the key itself is not retained. */
export function noteIdentity(input: { key: string; project: string; visibility: string }): string {
  return contentHash(`${input.visibility}\u0000${input.project}\u0000${input.key}`);
}

/**
 * True when an automatic memory write would recreate a permanently forgotten note.
 *
 * Person-authored requests are allowed through: the person may deliberately remember the same
 * thing again. What must never happen is a rebuild or a model suggestion silently restoring it.
 */
export function noteForgotten(input: { key: string; project: string; visibility: string; text: string }): boolean {
  handle();
  const subject = noteIdentity(input);
  const fingerprint = noteFingerprint(input.text);
  return !!handle()
    .query("SELECT 1 FROM governance_forget WHERE kind = 'note' AND (subject = ? OR fingerprint = ?) LIMIT 1")
    .get(subject, fingerprint);
}

/** A concept label that must not be re-extracted into the legacy or graph index. */
export function knowledgeForgottenNorm(norm: string): boolean {
  if (!norm) return false;
  handle();
  return !!handle().query("SELECT 1 FROM governance_forget WHERE kind = 'knowledge' AND norm = ? LIMIT 1").get(contentHash(norm));
}

export function forgottenInScope(norm: string, scope: string): boolean {
  return !!handle().query("SELECT 1 FROM governance_forget WHERE kind = 'knowledge' AND norm = ? AND scope = ? LIMIT 1").get(contentHash(norm), scope);
}

export function wikiForgotten(id: string): boolean {
  handle();
  return !!handle().query("SELECT 1 FROM governance_forget WHERE kind = 'wiki' AND subject = ? LIMIT 1").get(id);
}

/** A source a generated wiki page may no longer cite after a permanent forget. */
export function sourceRefForgotten(kind: string, id: string): boolean {
  handle();
  const mapped = kind === "task" ? "task" : kind === "note" ? "note" : kind === "source" ? "source" : kind === "concept" ? "concept" : null;
  if (!mapped) return false;
  return !!handle().query("SELECT 1 FROM governance_forget WHERE kind = ? AND subject = ? LIMIT 1").get(mapped, id);
}

export function conversationForgotten(id: string): boolean {
  handle();
  return !!handle().query("SELECT 1 FROM governance_forget WHERE kind = 'task' AND subject = ? LIMIT 1").get(id);
}
