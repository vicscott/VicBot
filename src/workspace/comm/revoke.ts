import { db } from '../../store';
import { ensureCommunicationSchema, toMessage } from './schema';
import { removeDeliveryFile } from './delivery';
import { closeWait, resumeWait, waitForAsk } from './waits';
import { clip, referenceValid } from './util';

/**
 * A revoked source invalidates what cited it.
 *
 * Without a read ledger there is no trustworthy "this product came from that version" graph, so the
 * rule is conservative rather than clever: a message that cited a revoked version is withdrawn if it
 * has not been acted on, and an answer that cited one is marked invalidated and escalated to the Host
 * instead of being silently reused. Versions are monotonic: revoking version 2 also invalidates a
 * citation of version 1, and never a citation of version 3.
 */
export interface RevokeInput {
  rootTaskId: string;
  ref: string;
  version: number;
  reason: string;
  now?: number;
}

export interface RevokeReport {
  withdrawn: number;
  invalidated: number;
  resumed: number;
  problem: string | null;
}

export function revokeReference(input: RevokeInput): RevokeReport {
  const store = db();
  ensureCommunicationSchema(store.db);
  const report: RevokeReport = { withdrawn: 0, invalidated: 0, resumed: 0, problem: null };
  if (!referenceValid(input.ref)) {
    return { ...report, problem: `"${clip(input.ref, 80)}" is not a reference this task may cite` };
  }
  if (!Number.isInteger(input.version) || input.version < 1) return { ...report, problem: 'a revoked version must be a positive integer' };
  const now = input.now ?? Date.now();
  const reason = clip(`a cited version was revoked: ${input.reason}`, 300);
  const affected = store.tx((): { withdrawn: number; asks: string[]; answers: string[]; messageIds: string[] } => {
    const rows = store.db
      .query(
        `SELECT * FROM bot_message WHERE root_task_id=? AND state='sent'
         AND EXISTS(SELECT 1 FROM json_each(bot_message.refs) j
           WHERE json_extract(j.value,'$.ref')=? AND json_extract(j.value,'$.version')<=?)`,
      )
      .all(input.rootTaskId, input.ref, input.version) as Record<string, unknown>[];
    const asks: string[] = [];
    const answers: string[] = [];
    const messageIds: string[] = [];
    let withdrawn = 0;
    for (const raw of rows) {
      const message = toMessage(raw);
      if (message.kind === 'answer') {
        // A delivered judgement is not erased. It is invalidated, and the Host is told to re-check it.
        store.db.query('UPDATE bot_message SET invalidated_at=?,invalidation=? WHERE id=?').run(now, reason, message.id);
        answers.push(message.id);
        continue;
      }
      withdrawn++;
      messageIds.push(message.id);
      store.db
        .query("UPDATE bot_message SET state='withdrawn',withdrawn_at=?,withdrawn_by='engine',reason=? WHERE id=? AND state='sent'")
        .run(now, reason, message.id);
      store.db
        .query("UPDATE bot_delivery SET state='withdrawn',closed_at=?,error=? WHERE message_id=? AND state IN('queued','available')")
        .run(now, reason, message.id);
      if (message.kind === 'ask') asks.push(message.id);
    }
    store.ledger({
      taskId: input.rootTaskId,
      runId: null,
      action: 'comm.invalidate',
      initiator: 'engine',
      device: null,
      detail: { ref: input.ref, version: input.version, reason: clip(input.reason, 300), withdrawn, answers: answers.length },
    });
    return { withdrawn, asks, answers, messageIds };
  });
  report.withdrawn = affected.withdrawn;
  for (const messageId of affected.messageIds)
    for (const delivery of deliveriesOf(messageId))
      if (delivery.state === 'withdrawn') removeDeliveryFile(input.rootTaskId, delivery.recipient, messageId);
  for (const askId of affected.asks) {
    if (waitForAsk(askId)?.state === 'waiting') {
      if (closeWait(askId, 'cancelled', reason, now)) {
        const closed = waitForAsk(askId);
        if (closed && resumeWait(closed, `${reason}; continue without the answer`, now)) report.resumed++;
      }
    }
  }
  report.invalidated = affected.answers.length;
  if (affected.answers.length) {
    const message = `Cited material was revoked; re-check these answers before relying on them: ${affected.answers.join(', ')} (${clip(reason, 200)})`;
    store.event(input.rootTaskId, null, { kind: 'notice', text: message });
    store.ledger({
      taskId: input.rootTaskId,
      runId: null,
      action: 'comm.escalate',
      initiator: 'engine',
      device: null,
      detail: { messageId: affected.answers.join(','), reason: clip(reason, 300) },
    });
  }
  return report;
}

function deliveriesOf(messageId: string) {
  return (db().db.query('SELECT message_id id,recipient_instance recipient,state FROM bot_delivery WHERE message_id=?').all(messageId) as {
    id: string;
    recipient: string;
    state: string;
  }[]);
}
