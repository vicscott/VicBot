import { Type } from 'typebox';
import { choices, count, flag, id, nullable, record, text } from './fields';

const digest = Type.String({ minLength: 8, maxLength: 80, pattern: '^(sha256:)?[0-9a-f]{8,64}$' });
const version = Type.Integer({ minimum: 1, maximum: 1_000_000_000 });
const dedupeKey = Type.String({ minLength: 1, maxLength: 120, pattern: '\\S' });
const refs = Type.Array(record({ ref: Type.String({ minLength: 3, maxLength: 240 }), version, digest }), { maxItems: 24 });

/**
 * What a Bot submits, and what the Core stores.
 *
 * The submission is intent only: the recipient list and the business fields. Identity, time, version,
 * routing, delivery state and read receipts are filled by the Core, so a closed submission schema
 * cannot name itself, its sender, an envelope id or a read state. A notice never requires a reply —
 * a question is an Ask, which is the only template that can block a work item.
 */
export const noticeV1 = record({
  schema: Type.Literal('notice.v1'),
  to: Type.Array(id, { minItems: 1, maxItems: 8 }),
  category: choices('complete', 'update', 'risk', 'correction', 'ready'),
  priority: choices('low', 'normal', 'high'),
  subject: Type.String({ minLength: 1, maxLength: 200, pattern: '\\S' }),
  content: Type.String({ minLength: 1, maxLength: 4000 }),
  impact: Type.String({ maxLength: 1000 }),
  requiresReply: Type.Literal(false),
  refs,
  dedupeKey,
});

export const ASK_STATUSES = ['answered', 'partial', 'unknown', 'needs_clarification', 'disputed', 'unauthorized'] as const;

/**
 * A question with one intended responder. `deadline` is absolute (epoch milliseconds or ISO-8601):
 * a wait with no end is a task nobody can cancel from the record. `blocking` is the only way a Bot
 * can park its own work item; it is refused when the wait graph would close a cycle.
 */
export const askV1 = record({
  schema: Type.Literal('ask.v1'),
  to: Type.Array(id, { minItems: 1, maxItems: 1 }),
  question: Type.String({ minLength: 1, maxLength: 1200, pattern: '\\S' }),
  context: Type.String({ maxLength: 4000 }),
  blocking: flag,
  expectedAnswer: Type.String({ minLength: 1, maxLength: 800, pattern: '\\S' }),
  deadline: Type.Union([Type.Integer({ minimum: 1 }), Type.String({ minLength: 10, maxLength: 40 })]),
  replyTo: nullable(id),
  refs,
  dedupeKey,
});

/** An answer is a record, not acceptance. Its recipient is the ask's sender, never a chosen Bot. */
export const answerV1 = record({
  schema: Type.Literal('answer.v1'),
  replyTo: id,
  status: choices(...ASK_STATUSES),
  answer: Type.String({ minLength: 1, maxLength: 8000 }),
  basis: Type.String({ maxLength: 2000 }),
  limitations: Type.String({ maxLength: 1000 }),
  refs,
  dedupeKey,
});

/** The Core-written envelope. A recipient sees this and the canonical business body. */
export const envelopeV1 = record({
  version: Type.Literal(1),
  id,
  rootTaskId: id,
  talkId: id,
  from: id,
  fromRole: choices('host', 'chair', 'researcher', 'coder', 'operator', 'verifier', 'reviewer'),
  fromGeneration: version,
  kind: choices('notice', 'ask', 'answer'),
  schema: choices('notice.v1', 'ask.v1', 'answer.v1'),
  to: Type.Array(id, { minItems: 1, maxItems: 8 }),
  threadId: nullable(id),
  replyTo: nullable(id),
  assignmentRevision: version,
  briefRevision: version,
  createdAt: count,
  expiresAt: count,
  refs,
  dedupeKey,
  bodySha256: id,
  bytes: count,
  blocking: flag,
  state: choices('sent', 'withdrawn', 'expired'),
});

/** One roster row. It says who exists and whether it may be contacted — never what it privately knows. */
export const rosterEntryV1 = record({
  instanceId: id,
  role: choices('host', 'chair', 'researcher', 'coder', 'operator', 'verifier', 'reviewer'),
  talkId: id,
  taskId: nullable(id),
  duty: Type.String({ maxLength: 300 }),
  status: choices('active', 'paused', 'gone', 'revoked'),
  generation: version,
  self: flag,
  contact: record({ notice: flag, ask: flag, answer: flag }),
});

export const rosterV1 = record({
  version: Type.Literal(1),
  rootTaskId: id,
  viewer: nullable(record({ instanceId: id, role: choices('host', 'chair', 'researcher', 'coder', 'operator', 'verifier', 'reviewer'), talkId: id, taskId: nullable(id), generation: version })),
  members: Type.Array(rosterEntryV1, { maxItems: 200 }),
  contacts: record({ notice: Type.Array(id, { maxItems: 200 }), ask: Type.Array(id, { maxItems: 200 }), answer: Type.Array(id, { maxItems: 200 }) }),
  openAsks: count,
  pending: count,
  problem: nullable(text),
});
