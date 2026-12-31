import { matches } from '../../../templates/contracts/fields';
import { answerV1, askV1, noticeV1 } from '../../../templates/contracts/communication';
import { db } from '../../store';
import { kick } from '../../wake/kick';
import type { Task } from '../../types';
import { BODY_FIELDS, COMM_LIMITS, type BodySchema } from './limits';
import { messageRow, messageView, projectDelivery, removeDeliveryFile } from './delivery';
import { contactFor, identityForTask, memberEntry, type Identity } from './members';
import { ensureCommunicationSchema, toDelivery, toMessage, type MessageKind } from './schema';
import { cycleIfAsked, closeWait, resumeWait, waitDepthThrough, waitForAsk } from './waits';
import { absoluteTime, canonical, clip, isSafeToken, referenceValid, sha256, utf8Bytes } from './util';

/**
 * The one send entry point.
 *
 * A Bot states an intention — a template, its recipients and the business fields. It cannot name
 * itself, set a read receipt, choose an envelope id or a version, or address another root. Every
 * refusal happens before a row is written; a stored message is projected to its recipients only
 * after the transaction that recorded it commits.
 */

export interface SubmitResult {
  blocking: boolean;
  problem?: string;
}

interface Prepared {
  kind: MessageKind;
  schema: BodySchema;
  body: Record<string, unknown>;
  recipients: string[];
  refs: { ref: string; version: number; digest: string }[];
  dedupeKey: string;
  blocking: boolean;
  deadlineAt: number | null;
  replyTo: string | null;
}

const SCHEMAS: Record<string, BodySchema> = { 'notice.v1': 'notice.v1', 'ask.v1': 'ask.v1', 'answer.v1': 'answer.v1' };
const KINDS: Record<BodySchema, MessageKind> = { 'notice.v1': 'notice', 'ask.v1': 'ask', 'answer.v1': 'answer' };

function parseSubmission(value: unknown): { input: Record<string, unknown> } | { problem: string } {
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return { problem: 'the submission is not valid JSON' };
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { problem: 'the submission must be one object, one message per call' };
  return { input: raw as Record<string, unknown> };
}

function schemaProblem(input: Record<string, unknown>): { schema: BodySchema } | { problem: string } {
  const name = typeof input.schema === 'string' ? input.schema : '';
  const schema = SCHEMAS[name];
  if (!schema) return { problem: `unknown schema "${clip(name || '(missing)', 40)}"; use notice.v1, ask.v1 or answer.v1` };
  const allowed = new Set<string>(BODY_FIELDS[schema]);
  const extra = Object.keys(input).filter((key) => !allowed.has(key));
  if (extra.length) return { problem: `${schema}: ${extra.join(', ')} cannot be set by a Bot; identity, time, version and read state belong to the Core` };
  const missing = BODY_FIELDS[schema].filter((key) => !(key in input));
  if (missing.length) return { problem: `${schema}: missing ${missing.join(', ')}` };
  return { schema };
}

function normalize(input: Record<string, unknown>, schema: BodySchema): Prepared | { problem: string } {
  const prepared: Record<string, unknown> = { ...input };
  let deadlineAt: number | null = null;
  if (schema === 'ask.v1') {
    const deadline = absoluteTime(prepared.deadline);
    if (deadline === null) return { problem: 'ask.v1: deadline must be an absolute time (epoch milliseconds or ISO-8601)' };
    deadlineAt = deadline;
    prepared.deadline = deadline;
  }
  const checker = schema === 'notice.v1' ? noticeV1 : schema === 'ask.v1' ? askV1 : answerV1;
  if (!matches(checker, prepared)) return { problem: `${schema}: the message does not match its closed template` };
  const kind = KINDS[schema];
  const dedupeKey = String(prepared.dedupeKey);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(dedupeKey)) return { problem: 'dedupeKey must be 1-120 letters, digits, dot, underscore, colon or dash' };
  const recipients = kind === 'answer' ? [] : (prepared.to as string[]);
  if (kind !== 'answer') {
    if (new Set(recipients).size !== recipients.length) return { problem: 'to repeats a recipient' };
    for (const recipient of recipients) if (!isSafeToken(recipient)) return { problem: `to contains an invalid instance id "${clip(recipient, 40)}"` };
  }
  const body = { ...prepared };
  const limit = kind === 'notice' ? COMM_LIMITS.noticeBytes : kind === 'ask' ? COMM_LIMITS.askBytes : COMM_LIMITS.answerBytes;
  const bytes = utf8Bytes(canonical(body));
  if (bytes > limit) return { problem: `${schema} is ${bytes} bytes; this template allows ${limit}` };
  return {
    kind,
    schema,
    body,
    recipients,
    refs: (prepared.refs as Prepared['refs']) ?? [],
    dedupeKey,
    blocking: kind === 'ask' ? prepared.blocking === true : false,
    deadlineAt,
    replyTo: typeof prepared.replyTo === 'string' ? prepared.replyTo : null,
  };
}

/** Refs are references, not addresses: no traversal, no absolute path, and no other root's task. */
function refProblem(rootTaskId: string, refs: Prepared['refs']): string | null {
  if (refs.length > COMM_LIMITS.maxRefs) return `refs has ${refs.length} entries; the limit is ${COMM_LIMITS.maxRefs}`;
  for (const entry of refs) {
    if (!referenceValid(entry.ref)) return `"${clip(entry.ref, 80)}" is not a reference this task may cite`;
    if (!Number.isInteger(entry.version) || entry.version < 1) return `${entry.ref} has no valid version`;
    const cut = entry.ref.indexOf(':');
    const scheme = entry.ref.slice(0, cut);
    const id = entry.ref.slice(cut + 1);
    if (scheme === 'task') {
      const known = db().task(id);
      if (known && (known.rootId || known.id) !== rootTaskId) return `${entry.ref} belongs to another task`;
    }
    if (scheme === 'msg') {
      const known = messageRow(id);
      if (known && known.rootTaskId !== rootTaskId) return `${entry.ref} belongs to another task`;
    }
  }
  return null;
}

function briefRevision(taskId: string | null): number {
  if (!taskId) return 1;
  try {
    const row = db().db.query('SELECT max(revision) n FROM task_brief_versions WHERE task_id=?').get(taskId) as { n: number | null } | null;
    return row?.n && row.n > 0 ? row.n : 1;
  } catch {
    return 1;
  }
}

function messageCount(rootTaskId: string): number {
  return (db().db.query('SELECT COUNT(*) n FROM bot_message WHERE root_task_id=?').get(rootTaskId) as { n: number }).n;
}

/**
 * A spent budget is the Host's decision, not a Bot's. The correspondence itself is cheap, but a task
 * that cannot pay for the next turn should not open a question nobody can answer.
 */
function budgetProblem(rootTaskId: string): string | null {
  const task = db().task(rootTaskId);
  if (!task) return 'unknown root task';
  const spent =
    task.used.cost >= task.budget.cost ||
    task.used.toolCalls >= task.budget.toolCalls ||
    task.used.minutes >= task.budget.minutes;
  return spent ? 'the task budget is spent; the Host must decide before new questions or notices' : null;
}

function openAskCount(rootTaskId: string): number {
  return (db().db.query("SELECT COUNT(*) n FROM ask_wait WHERE root_task_id=? AND state='waiting'").get(rootTaskId) as { n: number }).n;
}

function deliveriesFor(messageId: string) {
  return (db().db.query('SELECT * FROM bot_delivery WHERE message_id=?').all(messageId) as Record<string, unknown>[]).map(toDelivery);
}

/**
 * A blocked wait that would close a circle is kept as a question and escalated, not written as a
 * blocking edge. The engine can then continue with the answer when it arrives instead of both sides
 * stopping for ever.
 */
export function escalate(identity: Identity, messageId: string | null, reason: string): void {
  const store = db();
  const text = `Communication needs the Host: ${clip(reason, 280)}${messageId ? ` (${messageId})` : ''}`;
  store.event(identity.rootTaskId, null, { kind: 'notice', text });
  if (identity.taskId && identity.taskId !== identity.rootTaskId) store.event(identity.taskId, null, { kind: 'notice', text });
  store.ledger({
    taskId: identity.taskId,
    runId: null,
    action: 'comm.escalate',
    initiator: 'engine',
    device: null,
    detail: { messageId, reason: clip(reason, 300) },
  });
}

// Only the plan coordinator can supply the first upstream result packet.
// Notices remain in bot_delivery and are read on the recipient's first turn.
export function awaitingPlanStart(task: Task): boolean {
  return task.status === 'queued' && !!task.parentId && !!task.planKey && task.dependsOn.length > 0 &&
    !db().runs(task.id).some(run => ['work', 'continue', 'rework'].includes(run.purpose) && run.outcome !== 'semantics-read');
}

/**
 * A notification is merged into the next wake unless it is an Ask, an Answer or a high-priority
 * notice. The inbox event is deduplicated by message and recipient, so a retried projection cannot
 * wake a recipient twice for one message.
 */
function notify(message: { id: string; rootTaskId: string; from: string; to: string[] }, kind: MessageKind, priority: string | null): boolean {
  const store = db();
  if (kind === 'notice' && priority !== 'high') return false;
  let woke = false;
  for (const recipient of message.to) {
    const taskId = memberEntry(message.rootTaskId, recipient)?.entry.taskId ?? null;
    if (!taskId) continue;
    // A note is not a reason to reopen work that is waiting for the person, is blocked or is already
    // finished. The recipient reads the message on its next real turn.
    const target = store.task(taskId);
    if (!target || !['queued', 'working', 'verifying'].includes(target.status) || awaitingPlanStart(target)) continue;
    if (store.enqueue(taskId, 'note', { comm: 'message', messageId: message.id, from: message.from, kind }, `comm:msg:${message.id}:${recipient}`) !== null) woke = true;
  }
  return woke;
}

/**
 * Stores one message, its per-recipient deliveries, its wait and its notification in one transaction.
 *
 * `blocking` is true only when a blocking Ask actually became a waiting edge. An Ask kept as a
 * question (a cycle or a fourth wait layer) is stored and delivered, but never parks the work item.
 */
export function submitCommunication(task: Task, runId: string, value: unknown, now = Date.now()): SubmitResult {
  const store = db();
  ensureCommunicationSchema(store.db);
  if (task.meta.kind === 'self-review') return { blocking: false, problem: 'a reviewer records only; it may not send business messages' };
  const current = store.task(task.id);
  if (!current || current.status === 'done' || current.status === 'failed' || current.status === 'cancelled')
    return { blocking: false, problem: 'this task has finished; a late message is not delivered' };
  const run = runId ? store.run(runId) : null;
  if (!run || run.taskId !== task.id) return { blocking: false, problem: 'the run does not belong to this task' };
  if (run.purpose==='verify' || run.purpose==='tune' || run.initiator?.startsWith('model-call:')) return {blocking:false,problem:'this run cannot send team messages'};
  const assignment=(store.db.query('SELECT assignment_revision AS revision FROM workspace_run WHERE run_id=? AND task_id=?').get(run.id,task.id) as {revision:number}|null)?.revision;
  const identity = identityForTask(task, { purpose: run.purpose === 'chair' ? 'chair' : 'work' });
  if (identity.role === 'reviewer') return { blocking: false, problem: 'a reviewer records only; it may not send business messages' };
  const parsed = parseSubmission(value);
  if ('problem' in parsed) return { blocking: false, problem: parsed.problem };
  const named = schemaProblem(parsed.input);
  if ('problem' in named) return { blocking: false, problem: named.problem };
  const prepared = normalize(parsed.input, named.schema);
  if ('problem' in prepared) return { blocking: false, problem: prepared.problem };
  const refs = refProblem(identity.rootTaskId, prepared.refs);
  if (refs) return { blocking: false, problem: refs };

  const outcome = store.tx((): SubmitResult & { id?: string; resume?: string; replay?: boolean; wake?: boolean } => {
    const replay = store.db
      .query('SELECT * FROM bot_message WHERE root_task_id=? AND from_instance=? AND dedupe_key=?')
      .get(identity.rootTaskId, identity.instanceId, prepared.dedupeKey) as Record<string, unknown> | null;
    if (replay) {
      const existing = toMessage(replay);
      if (existing.bodySha256 !== `sha256:${sha256(canonical(prepared.body))}`)
        return { blocking: false, problem: `dedupeKey "${prepared.dedupeKey}" was already used for a different message` };
      // A replay is answered from the record: no new row, no new delivery, no second wake.
      return { blocking: existing.blocking, id: existing.id, replay: true };
    }

    let recipients = prepared.recipients;
    const replyTo = prepared.replyTo;
    let threadId: string | null = null;
    let rounds = 0;
    let blocking = prepared.blocking;
    let escalation: string | null = null;

    if (prepared.kind === 'answer') {
      const ask = replyTo ? messageRow(replyTo) : null;
      if (!ask) return { blocking: false, problem: 'answer.v1: replyTo does not name a stored question' };
      if (ask.kind !== 'ask') return { blocking: false, problem: 'answer.v1: replyTo must name an Ask' };
      if (ask.rootTaskId !== identity.rootTaskId) return { blocking: false, problem: 'the question belongs to another task' };
      if (ask.state === 'withdrawn') return { blocking: false, problem: 'the question was withdrawn; an answer would revive a decision that was taken' };
      if (ask.to[0] !== identity.instanceId) return { blocking: false, problem: 'only the instance the question was addressed to may answer it' };
      if (ask.from === identity.instanceId) return { blocking: false, problem: 'a question cannot be answered by its sender' };
      const delivery = db()
        .db.query('SELECT * FROM bot_delivery WHERE message_id=? AND recipient_instance=?')
        .get(ask.id, identity.instanceId) as Record<string, unknown> | null;
      if (!delivery || toDelivery(delivery).recipientGeneration !== identity.generation || toDelivery(delivery).recipientTalkId!==identity.talkId)
        return { blocking: false, problem: 'the question was addressed to an earlier generation of this instance' };
      const askerEntry = memberEntry(identity.rootTaskId, ask.from);
      if (!askerEntry || askerEntry.entry.status === 'gone') return { blocking: false, problem: 'the asker is no longer part of this task' };
      if (askerEntry.entry.generation!==ask.fromGeneration || !contactFor(identity,askerEntry.entry).notice) return {blocking:false,problem:'the original sender is no longer authorized'};
      recipients = [ask.from];
      threadId = ask.threadId ?? ask.id;
      rounds = ask.rounds;
      blocking = false;
    } else {
      if (prepared.kind === 'ask') {
        if (prepared.replyTo) {
          const parent = messageRow(prepared.replyTo);
          if (!parent) return { blocking: false, problem: 'ask.v1: replyTo does not name a stored message' };
          if (parent.rootTaskId !== identity.rootTaskId) return { blocking: false, problem: 'the referenced exchange belongs to another task' };
          threadId = parent.kind === 'answer' ? (parent.threadId ?? parent.replyTo) : (parent.threadId ?? parent.id);
          rounds = parent.rounds + 1;
          if (rounds > COMM_LIMITS.maxRounds)
            return { blocking: false, problem: `this exchange has used its ${COMM_LIMITS.maxRounds} rounds; the Host decides what happens next` };
        }
        if (openAskCount(identity.rootTaskId) >= COMM_LIMITS.openAsksPerRoot)
          return { blocking: false, problem: `this task already has ${COMM_LIMITS.openAsksPerRoot} open questions; close one or ask the Host` };
      }
      for (const recipient of recipients) {
        const raw = memberEntry(identity.rootTaskId, recipient);
        if (!raw) return { blocking: false, problem: `"${clip(recipient, 60)}" is not a member of this task` };
        raw.entry.self = raw.entry.instanceId === identity.instanceId;
        const allowed = contactFor(identity, raw.entry);
        if (prepared.kind === 'notice' && !allowed.notice) return { blocking: false, problem: `"${clip(recipient, 60)}" may not receive notices from you` };
        if (prepared.kind === 'ask' && !allowed.ask) return { blocking: false, problem: `"${clip(recipient, 60)}" may not be asked by you` };
      }
      if (messageCount(identity.rootTaskId) >= COMM_LIMITS.messagesPerRoot)
        return { blocking: false, problem: `this task has reached ${COMM_LIMITS.messagesPerRoot} messages; only answers may still be sent` };
      const budget = budgetProblem(identity.rootTaskId);
      if (budget) return { blocking: false, problem: budget };
    }

    // The wait graph is decided in this transaction: a cycle or a fourth layer never becomes an edge.
    let depth = 0;
    if (prepared.kind === 'ask' && blocking) {
      const answerer = recipients[0]!;
      const cycle = cycleIfAsked(identity.rootTaskId, identity.instanceId, answerer);
      const recipientTask = memberEntry(identity.rootTaskId, answerer)?.entry.taskId;
      const target = recipientTask ? store.task(recipientTask) : null;
      if (target && awaitingPlanStart(target)) {
        blocking = false;
        escalation = 'the recipient is waiting for its plan prerequisites';
      } else if (cycle) {
        blocking = false;
        escalation = `a blocking question would close a waiting cycle: ${cycle.join(' → ')}`;
      } else {
        depth = waitDepthThrough(identity.rootTaskId, identity.instanceId, answerer);
        if (depth > COMM_LIMITS.maxWaitDepth) {
          blocking = false;
          escalation = `the question would be ${depth} waits deep; the limit is ${COMM_LIMITS.maxWaitDepth}`;
        }
      }
    }

    const id = `m_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const canonicalBody = canonical(prepared.body);
    const bodySha256 = `sha256:${sha256(canonicalBody)}`;
    const bytes = utf8Bytes(canonicalBody);
    const expiresAt = prepared.kind === 'ask' ? prepared.deadlineAt! : now + (prepared.kind === 'answer' ? 30 : 7) * 24 * 60 * 60_000;
    store.db
      .query(
        `INSERT INTO bot_message(id,root_task_id,talk_id,run_id,from_instance,from_role,from_generation,kind,schema,to_json,body,refs,
          thread_id,reply_to,dedupe_key,body_sha256,bytes,blocking,state,deadline_at,rounds,assignment_revision,brief_revision,created_at,expires_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id, identity.rootTaskId, identity.talkId, runId, identity.instanceId, identity.role, identity.generation,
        prepared.kind, prepared.schema, JSON.stringify(recipients), canonicalBody, JSON.stringify(prepared.refs),
        threadId, replyTo, prepared.dedupeKey, bodySha256, bytes, blocking ? 1 : 0, 'sent',
        prepared.kind === 'ask' ? prepared.deadlineAt : null, rounds, assignment ?? identity.generation, briefRevision(identity.taskId), now, expiresAt,
      );
    for (const recipient of recipients) {
      const target = memberEntry(identity.rootTaskId, recipient);
      if (!target) continue;
      store.db
        .query("INSERT INTO bot_delivery(message_id,recipient_instance,recipient_generation,recipient_talk_id,recipient_task_id,state) VALUES(?,?,?,?,?,'queued')")
        .run(id, recipient, target.entry.generation, target.entry.talkId, target.entry.taskId);
    }
    let resume: string | undefined;
    // An answer wakes the asker only when it answers a question that is still open and not blocking,
    // or when `resume` below releases the parked work item. A late, duplicate or withdrawn answer is
    // a record; it must not start another turn.
    let wake: boolean | undefined;
    if (prepared.kind === 'ask') {
      const answerer = memberEntry(identity.rootTaskId, recipients[0]!)!;
      if (blocking) {
        store.db
          .query(
            `INSERT INTO ask_wait(ask_id,root_task_id,asker_instance,asker_talk_id,asker_task_id,answerer_instance,answerer_task_id,
              answerer_generation,deadline_at,depth,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'waiting',?)`,
          )
          .run(id, identity.rootTaskId, identity.instanceId, identity.talkId, identity.taskId ?? identity.rootTaskId,
            answerer.entry.instanceId, answerer.entry.taskId, answerer.entry.generation, prepared.deadlineAt, depth, now);
      } else if (escalation) {
        // The edge was refused; the question is kept, and the Host is told why it cannot block.
        store.db
          .query(
            `INSERT INTO ask_wait(ask_id,root_task_id,asker_instance,asker_talk_id,asker_task_id,answerer_instance,answerer_task_id,
              answerer_generation,deadline_at,depth,state,created_at,ended_at,reason) VALUES(?,?,?,?,?,?,?,?,?,?,'cancelled',?,?,?)`,
          )
          .run(id, identity.rootTaskId, identity.instanceId, identity.talkId, identity.taskId ?? identity.rootTaskId,
            answerer.entry.instanceId, answerer.entry.taskId, answerer.entry.generation, prepared.deadlineAt, depth, now, now, escalation);
      }
    }
    if (prepared.kind === 'answer' && replyTo) {
      const wait = waitForAsk(replyTo);
      wake = wait === null;
      if (wait && wait.state === 'waiting') {
        if (wait.deadlineAt <= now) closeWait(replyTo, 'expired', 'the answer arrived after the deadline', now);
        else if (wait.answererGeneration !== identity.generation) closeWait(replyTo, 'cancelled', 'the recipient was replaced', now);
        else if (
          store.db
            .query("UPDATE ask_wait SET state='answered',answer_id=?,ended_at=? WHERE ask_id=? AND state='waiting'")
            .run(id, now, replyTo).changes
        ) {
          store.db
            .query("UPDATE bot_delivery SET state='answered',closed_at=? WHERE message_id=? AND recipient_instance=? AND state IN('queued','available','read')")
            .run(now, replyTo, identity.instanceId);
          resume = replyTo;
        }
      }
    }
    store.ledger({
      taskId: identity.taskId,
      runId,
      action: prepared.kind === 'answer' ? 'comm.answer' : 'comm.send',
      initiator: 'bot',
      device: null,
      detail: { messageId: id, kind: prepared.kind, to: recipients, blocking, bytes, replyTo, threadId, rounds },
    });
    if (escalation) escalate(identity, id, escalation);
    return { blocking, id, resume, wake };
  });

  if (outcome.problem) return { blocking: false, problem: outcome.problem };
  if (outcome.replay) return { blocking: outcome.blocking };
  const id = outcome.id!;
  const message = messageRow(id)!;
  for (const delivery of deliveriesFor(id)) projectDelivery(message, delivery, now);
  const priority = prepared.kind === 'notice' ? String(prepared.body.priority ?? '') : null;
  const woke = prepared.kind === 'answer' ? (outcome.wake === true ? notify(message, prepared.kind, priority) : false) : notify(message, prepared.kind, priority);
  if (outcome.resume) {
    const closed = waitForAsk(outcome.resume);
    if (closed) resumeWait(closed, `answered by ${identity.instanceId}`, now);
  }
  if (woke || prepared.kind === 'ask' || outcome.resume || outcome.wake) kick();
  return { blocking: outcome.blocking };
}

/**
 * Withdraws an unread message.
 *
 * A sender may withdraw its own message; the Host may withdraw any message of its root, which is how a
 * wrong instruction is stopped before it is acted on. An answer that was read is never withdrawn — a
 * correction is a new Notice, because deleting the record of what somebody acted on is not a correction.
 */
export function withdrawMessage(task: Task, messageId: string, reason: string, now = Date.now()): { withdrawn: boolean; problem: string | null } {
  const store = db();
  ensureCommunicationSchema(store.db);
  if (task.meta.kind === 'self-review') return { withdrawn: false, problem: 'a reviewer may not change business records' };
  const identity = identityForTask(task);
  if (identity.role === 'reviewer') return { withdrawn: false, problem: 'a reviewer may not change business records' };
  const message = messageRow(messageId);
  if (!message) return { withdrawn: false, problem: 'no such message' };
  if (message.rootTaskId !== identity.rootTaskId) return { withdrawn: false, problem: 'the message belongs to another task' };
  if (message.from !== identity.instanceId && !identity.host) return { withdrawn: false, problem: 'only the sender or the Host may withdraw a message' };
  if (message.kind === 'answer') return { withdrawn: false, problem: 'an answer is a record; send a correction Notice instead' };
  if (message.kind === 'ask' && waitForAsk(messageId)?.state === 'answered')
    return { withdrawn: false, problem: 'the question has already been answered; send a correction Notice instead' };
  const result = store.tx((): { ok: boolean; resumed: boolean } => {
    const changed = store.db
      .query("UPDATE bot_message SET state='withdrawn',withdrawn_at=?,withdrawn_by=?,reason=? WHERE id=? AND state='sent'")
      .run(now, identity.instanceId, clip(reason, 300), messageId);
    if (!changed.changes) return { ok: false, resumed: false };
    store.db
      .query("UPDATE bot_delivery SET state='withdrawn',closed_at=?,error=? WHERE message_id=? AND state IN('queued','available')")
      .run(now, 'the sender withdrew it', messageId);
    const wait = waitForAsk(messageId);
    if (!wait || wait.state !== 'waiting') return { ok: true, resumed: false };
    closeWait(messageId, 'cancelled', 'the question was withdrawn by its sender', now);
    return { ok: true, resumed: resumeWait(waitForAsk(messageId)!, 'the question was withdrawn; continue without it', now) };
  });
  if (!result.ok) return { withdrawn: false, problem: 'the message was already withdrawn, expired or answered' };
  for (const delivery of deliveriesFor(messageId))
    if (delivery.state === 'withdrawn') removeDeliveryFile(message.rootTaskId, delivery.recipientInstance, messageId);
  store.ledger({
    taskId: identity.taskId,
    runId: null,
    action: 'comm.withdraw',
    initiator: identity.host ? 'host' : 'bot',
    device: null,
    detail: { messageId, reason: clip(reason, 300), resumed: result.resumed },
  });
  return { withdrawn: true, problem: null };
}

/** The inbox a person sees for one root: the record, not a delivery file. */
export function messagePage(rootTaskId: string, after = 0, limit = 100) {
  ensureCommunicationSchema(db().db);
  const rows = db()
    .db.query('SELECT * FROM bot_message WHERE root_task_id=? AND created_at>=? ORDER BY created_at,id LIMIT ?')
    .all(rootTaskId, after, limit) as Record<string, unknown>[];
  return rows.map((row) => {
    const message = toMessage(row);
    return {
      ...messageView(message),
      fromGeneration: message.fromGeneration,
      runId: message.runId,
      deliveries: deliveriesFor(message.id).map((delivery) => ({
        recipient: delivery.recipientInstance,
        generation: delivery.recipientGeneration,
        state: delivery.state,
        attempts: delivery.attempts,
        error: delivery.error,
      })),
    };
  });
}
