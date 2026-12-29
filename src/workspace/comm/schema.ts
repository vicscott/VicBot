import type { Database } from 'bun:sqlite';

/**
 * The communication tables, owned by this module.
 *
 * The plan puts the roster and the message index in the same SQLite file as tasks, runs and events, so
 * a message and the work it unblocks commit together. Nothing here stores a transcript, a private draft
 * or a permission: a message is a bounded body plus references, and `ask_wait` is the only row that can
 * hold a work item open. Delivery state is a column, not a file's existence.
 */
export const COMM_SCHEMA = `
CREATE TABLE IF NOT EXISTS team_member (
  root_task_id TEXT NOT NULL, instance_id TEXT NOT NULL, role TEXT NOT NULL, talk_id TEXT NOT NULL,
  task_id TEXT, duty TEXT NOT NULL DEFAULT '', generation INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active', visible INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(root_task_id, instance_id));
CREATE INDEX IF NOT EXISTS team_by_task ON team_member(root_task_id, task_id);
CREATE INDEX IF NOT EXISTS team_by_status ON team_member(root_task_id, status);

CREATE TABLE IF NOT EXISTS bot_message (
  id TEXT PRIMARY KEY, root_task_id TEXT NOT NULL, talk_id TEXT NOT NULL, run_id TEXT,
  from_instance TEXT NOT NULL, from_role TEXT NOT NULL, from_generation INTEGER NOT NULL,
  kind TEXT NOT NULL, schema TEXT NOT NULL, to_json TEXT NOT NULL, body TEXT NOT NULL, refs TEXT NOT NULL,
  thread_id TEXT, reply_to TEXT, dedupe_key TEXT NOT NULL, body_sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
  blocking INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, deadline_at INTEGER, rounds INTEGER NOT NULL DEFAULT 0,
  assignment_revision INTEGER NOT NULL DEFAULT 1, brief_revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  withdrawn_at INTEGER, withdrawn_by TEXT, reason TEXT, invalidated_at INTEGER, invalidation TEXT,
  UNIQUE(root_task_id, from_instance, dedupe_key));
CREATE INDEX IF NOT EXISTS message_by_root ON bot_message(root_task_id, created_at);
CREATE INDEX IF NOT EXISTS message_by_thread ON bot_message(thread_id, created_at);
CREATE INDEX IF NOT EXISTS message_by_dedupe ON bot_message(root_task_id, dedupe_key);

CREATE TABLE IF NOT EXISTS bot_delivery (
  message_id TEXT NOT NULL, recipient_instance TEXT NOT NULL, recipient_generation INTEGER NOT NULL,
  recipient_talk_id TEXT, recipient_task_id TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  projected_at INTEGER, read_at INTEGER, closed_at INTEGER, error TEXT,
  PRIMARY KEY(message_id, recipient_instance));
CREATE INDEX IF NOT EXISTS delivery_inbox ON bot_delivery(recipient_instance, state);
CREATE INDEX IF NOT EXISTS delivery_by_message ON bot_delivery(message_id);

CREATE TABLE IF NOT EXISTS ask_wait (
  ask_id TEXT PRIMARY KEY, root_task_id TEXT NOT NULL, asker_instance TEXT NOT NULL, asker_talk_id TEXT NOT NULL,
  asker_task_id TEXT NOT NULL, answerer_instance TEXT NOT NULL, answerer_task_id TEXT,
  answerer_generation INTEGER NOT NULL, deadline_at INTEGER NOT NULL, depth INTEGER NOT NULL,
  state TEXT NOT NULL, answer_id TEXT, parked_at INTEGER, resumed_at INTEGER, ended_at INTEGER, reason TEXT,
  created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS wait_open ON ask_wait(state, deadline_at);
CREATE INDEX IF NOT EXISTS wait_by_asker ON ask_wait(asker_instance, state);
CREATE INDEX IF NOT EXISTS wait_by_answerer ON ask_wait(answerer_instance, state);
CREATE INDEX IF NOT EXISTS wait_by_task ON ask_wait(asker_task_id, state);
`;

let ensured: unknown = null;

/** Idempotent, per open database. Called by the store's migration and by every entry point here. */
export function ensureCommunicationSchema(sql: Database): void {
  if (ensured === sql) return;
  sql.exec(COMM_SCHEMA);
  // A database written before the invalidation columns existed is repaired, not remembered.
  const columns = new Set((sql.query("PRAGMA table_info('bot_message')").all() as { name: string }[]).map((row) => row.name));
  if (!columns.has('invalidated_at')) sql.exec('ALTER TABLE bot_message ADD COLUMN invalidated_at INTEGER');
  if (!columns.has('invalidation')) sql.exec('ALTER TABLE bot_message ADD COLUMN invalidation TEXT');
  if (!columns.has('assignment_revision')) sql.exec('ALTER TABLE bot_message ADD COLUMN assignment_revision INTEGER NOT NULL DEFAULT 1');
  if (!columns.has('brief_revision')) sql.exec('ALTER TABLE bot_message ADD COLUMN brief_revision INTEGER NOT NULL DEFAULT 1');
  ensured = sql;
}

export type MemberRole = 'host' | 'chair' | 'researcher' | 'coder' | 'operator' | 'verifier' | 'reviewer';
export type MemberStatus = 'active' | 'paused' | 'gone' | 'revoked';
export type MessageKind = 'notice' | 'ask' | 'answer';
export type MessageState = 'sent' | 'withdrawn' | 'expired';
export type DeliveryState = 'queued' | 'available' | 'read' | 'answered' | 'expired' | 'withdrawn' | 'failed';
export type WaitState = 'waiting' | 'answered' | 'expired' | 'cancelled' | 'failed';

export interface MemberRow {
  rootTaskId: string;
  instanceId: string;
  role: MemberRole;
  talkId: string;
  taskId: string | null;
  duty: string;
  generation: number;
  status: MemberStatus;
  visible: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface MessageRow {
  id: string;
  rootTaskId: string;
  talkId: string;
  runId: string | null;
  from: string;
  fromRole: MemberRole;
  fromGeneration: number;
  kind: MessageKind;
  schema: string;
  to: string[];
  body: Record<string, unknown>;
  refs: { ref: string; version: number; digest: string }[];
  threadId: string | null;
  replyTo: string | null;
  dedupeKey: string;
  bodySha256: string;
  bytes: number;
  blocking: boolean;
  state: MessageState;
  deadlineAt: number | null;
  rounds: number;
  assignmentRevision: number;
  briefRevision: number;
  createdAt: number;
  expiresAt: number;
  withdrawnAt: number | null;
  withdrawnBy: string | null;
  reason: string | null;
  /** Set when a version this message cited was revoked: a record, not a permission or a status. */
  invalidatedAt: number | null;
  invalidation: string | null;
}

export interface DeliveryRow {
  messageId: string;
  recipientInstance: string;
  recipientGeneration: number;
  recipientTalkId: string | null;
  recipientTaskId: string | null;
  state: DeliveryState;
  attempts: number;
  projectedAt: number | null;
  readAt: number | null;
  closedAt: number | null;
  error: string | null;
}

export interface WaitRow {
  askId: string;
  rootTaskId: string;
  askerInstance: string;
  askerTalkId: string;
  askerTaskId: string;
  answererInstance: string;
  answererTaskId: string | null;
  answererGeneration: number;
  deadlineAt: number;
  depth: number;
  state: WaitState;
  answerId: string | null;
  parkedAt: number | null;
  resumedAt: number | null;
  endedAt: number | null;
  reason: string | null;
  createdAt: number;
}

type Row = Record<string, unknown>;

/** Tolerant readers: a row written by an older build is displayed, never allowed to grant anything. */
export function toMember(row: Row): MemberRow {
  return {
    rootTaskId: row.root_task_id as string,
    instanceId: row.instance_id as string,
    role: row.role as MemberRole,
    talkId: row.talk_id as string,
    taskId: (row.task_id as string | null) ?? null,
    duty: (row.duty as string) ?? '',
    generation: Number(row.generation ?? 1) || 1,
    status: row.status as MemberStatus,
    visible: Number(row.visible ?? 1) !== 0,
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function toMessage(row: Row): MessageRow {
  return {
    id: row.id as string,
    rootTaskId: row.root_task_id as string,
    talkId: row.talk_id as string,
    runId: (row.run_id as string | null) ?? null,
    from: row.from_instance as string,
    fromRole: row.from_role as MemberRole,
    fromGeneration: Number(row.from_generation ?? 1) || 1,
    kind: row.kind as MessageKind,
    schema: row.schema as string,
    to: JSON.parse(row.to_json as string) as string[],
    body: JSON.parse(row.body as string) as Record<string, unknown>,
    refs: JSON.parse(row.refs as string) as MessageRow['refs'],
    threadId: (row.thread_id as string | null) ?? null,
    replyTo: (row.reply_to as string | null) ?? null,
    dedupeKey: row.dedupe_key as string,
    bodySha256: row.body_sha256 as string,
    bytes: Number(row.bytes ?? 0),
    blocking: Number(row.blocking ?? 0) !== 0,
    state: row.state as MessageState,
    deadlineAt: row.deadline_at === null || row.deadline_at === undefined ? null : Number(row.deadline_at),
    rounds: Number(row.rounds ?? 0),
    assignmentRevision: Number(row.assignment_revision ?? 1) || 1,
    briefRevision: Number(row.brief_revision ?? 1) || 1,
    createdAt: Number(row.created_at ?? 0),
    expiresAt: Number(row.expires_at ?? 0),
    withdrawnAt: row.withdrawn_at === null || row.withdrawn_at === undefined ? null : Number(row.withdrawn_at),
    withdrawnBy: (row.withdrawn_by as string | null) ?? null,
    reason: (row.reason as string | null) ?? null,
    invalidatedAt: row.invalidated_at === null || row.invalidated_at === undefined ? null : Number(row.invalidated_at),
    invalidation: (row.invalidation as string | null) ?? null,
  };
}

export function toDelivery(row: Row): DeliveryRow {
  return {
    messageId: row.message_id as string,
    recipientInstance: row.recipient_instance as string,
    recipientGeneration: Number(row.recipient_generation ?? 1) || 1,
    recipientTalkId: (row.recipient_talk_id as string | null) ?? null,
    recipientTaskId: (row.recipient_task_id as string | null) ?? null,
    state: row.state as DeliveryState,
    attempts: Number(row.attempts ?? 0),
    projectedAt: row.projected_at === null || row.projected_at === undefined ? null : Number(row.projected_at),
    readAt: row.read_at === null || row.read_at === undefined ? null : Number(row.read_at),
    closedAt: row.closed_at === null || row.closed_at === undefined ? null : Number(row.closed_at),
    error: (row.error as string | null) ?? null,
  };
}

export function toWait(row: Row): WaitRow {
  return {
    askId: row.ask_id as string,
    rootTaskId: row.root_task_id as string,
    askerInstance: row.asker_instance as string,
    askerTalkId: row.asker_talk_id as string,
    askerTaskId: row.asker_task_id as string,
    answererInstance: row.answerer_instance as string,
    answererTaskId: (row.answerer_task_id as string | null) ?? null,
    answererGeneration: Number(row.answerer_generation ?? 1) || 1,
    deadlineAt: Number(row.deadline_at ?? 0),
    depth: Number(row.depth ?? 1) || 1,
    state: row.state as WaitState,
    answerId: (row.answer_id as string | null) ?? null,
    parkedAt: row.parked_at === null || row.parked_at === undefined ? null : Number(row.parked_at),
    resumedAt: row.resumed_at === null || row.resumed_at === undefined ? null : Number(row.resumed_at),
    endedAt: row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at),
    reason: (row.reason as string | null) ?? null,
    createdAt: Number(row.created_at ?? 0),
  };
}
