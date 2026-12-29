import { db } from '../../store';
import { kick } from '../../wake/kick';
import { ensureCommunicationSchema, toWait, type DeliveryRow, type WaitRow, type WaitState } from './schema';
import { deliveryRow, inboxFiles, messageRow, projectDelivery, projectPending } from './delivery';
import { memberRow } from './members';
import { clip } from './util';

/**
 * The waiting graph.
 *
 * Only a blocking Ask creates an edge. A cycle is refused before the edge is written, a depth past
 * three is refused the same way, and every end — answer, deadline, withdrawal, a recipient that left,
 * an asker that stopped — resolves the wait exactly once and records why. A wait that was answered is
 * resumed by one compare-and-set, so a duplicate answer, a restart or a second sweep cannot start the
 * work twice.
 */

export function waitForAsk(askId: string): WaitRow | null {
  ensureCommunicationSchema(db().db);
  const row = db().db.query('SELECT * FROM ask_wait WHERE ask_id=?').get(askId) as Record<string, unknown> | null;
  return row ? toWait(row) : null;
}

/** The wait that keeps this work item parked, if one does. */
export function waitingAskFor(taskId: string): WaitRow | null {
  ensureCommunicationSchema(db().db);
  const row = db()
    .db.query("SELECT * FROM ask_wait WHERE asker_task_id=? AND state='waiting' ORDER BY created_at LIMIT 1")
    .get(taskId) as Record<string, unknown> | null;
  return row ? toWait(row) : null;
}

export function openWaits(rootTaskId: string): WaitRow[] {
  ensureCommunicationSchema(db().db);
  return (db().db.query("SELECT * FROM ask_wait WHERE root_task_id=? AND state='waiting' ORDER BY created_at").all(rootTaskId) as Record<string, unknown>[]).map(toWait);
}

/** Every settled wait of one root, newest first: the record a restart reads back. */
export function recentWaits(rootTaskId: string, limit = 50): WaitRow[] {
  ensureCommunicationSchema(db().db);
  return (db()
    .db.query('SELECT * FROM ask_wait WHERE root_task_id=? ORDER BY created_at DESC LIMIT ?')
    .all(rootTaskId, limit) as Record<string, unknown>[]).map(toWait);
}

function edges(rootTaskId: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const wait of openWaits(rootTaskId)) {
    const list = map.get(wait.askerInstance) ?? [];
    list.push(wait.answererInstance);
    map.set(wait.askerInstance, list);
  }
  return map;
}

/**
 * The chain from one instance to another, when one exists.
 *
 * Returned rather than a boolean so the refusal can name the people who would be waiting in a circle,
 * which is what the Host needs to break it.
 */
function chainTo(map: Map<string, string[]>, from: string, target: string, seen = new Set<string>(), path: string[] = []): string[] | null {
  if (from === target) return [...path, from];
  if (seen.has(from) || path.length > 12) return null;
  seen.add(from);
  for (const next of map.get(from) ?? []) {
    const found = chainTo(map, next, target, seen, [...path, from]);
    if (found) return found;
  }
  return null;
}

/** The cycle a new blocking edge would close, if it would close one. */
export function cycleIfAsked(rootTaskId: string, asker: string, answerer: string): string[] | null {
  const map = edges(rootTaskId);
  const downstream = chainTo(map, answerer, asker);
  return downstream ? [asker, ...downstream] : null;
}

/** How many waits already sit between this instance and the work it depends on. */
export function waitDepth(rootTaskId: string, instance: string): number {
  const map = edges(rootTaskId);
  const walk = (node: string, seen: Set<string>): number => {
    if (seen.has(node)) return 0;
    seen.add(node);
    let best = 0;
    for (const next of map.get(node) ?? []) best = Math.max(best, 1 + walk(next, seen));
    return best;
  };
  return walk(instance, new Set());
}

/**
 * How deep the graph would be through a new blocking edge.
 *
 * The chain is what the person sees: whoever already waits on the asker, then the new edge, then
 * whoever the answerer already waits on. Counting only the part below the answerer would let a long
 * chain grow one link at a time.
 */
export function waitDepthThrough(rootTaskId: string, asker: string, answerer: string): number {
  const above = new Map<string, string[]>();
  for (const wait of openWaits(rootTaskId)) {
    const list = above.get(wait.answererInstance) ?? [];
    list.push(wait.askerInstance);
    above.set(wait.answererInstance, list);
  }
  const walk = (map: Map<string, string[]>, node: string, seen: Set<string>): number => {
    if (seen.has(node)) return 0;
    seen.add(node);
    let best = 0;
    for (const next of map.get(node) ?? []) best = Math.max(best, 1 + walk(map, next, seen));
    return best;
  };
  return walk(above, asker, new Set()) + 1 + waitDepth(rootTaskId, answerer);
}

/**
 * Parks the work item on its open Ask.
 *
 * Called by the engine at a safe point in the turn, never by the message write itself: the row says a
 * question is open, this says the work has stopped, and they are separate so a crash between them
 * leaves either a running turn with a question or a parked turn with one — never a parked turn with
 * no reason. The wait's parked_at doubles as the idempotency mark.
 */
export function parkBlockingWait(taskId: string, now = Date.now()): WaitRow | null {
  const store = db();
  const wait = waitingAskFor(taskId);
  if (!wait) return null;
  const task = store.task(taskId);
  if (!task) return null;
  if (task.status === 'waiting_input') {
    // The task is already waiting. It counts as this question's park only when this question set the
    // marker; otherwise it is waiting for the person or for something else, and this Ask must not
    // dress itself in that state.
    if (task.meta.commWait !== wait.askId) return null;
    if (wait.parkedAt === null)
      store.db.query('UPDATE ask_wait SET parked_at=? WHERE ask_id=? AND parked_at IS NULL').run(now, wait.askId);
    return waitForAsk(wait.askId);
  }
  const reason = clip(`waiting for ${wait.answererInstance} to answer ${wait.askId}`, 200);
  const parked = store.transition(
    taskId,
    ['queued', 'working', 'needs_route'],
    'waiting_input',
    { meta: { ...task.meta, commWait: wait.askId }, statusReason: reason },
    reason,
  );
  if (!parked) {
    // The task moved on (finished, cancelled or already waiting for something else). The wait is kept
    // as the record of the question; it is not a reason to reopen a decision the task already took.
    return waitingAskFor(taskId);
  }
  store.db.query('UPDATE ask_wait SET parked_at=? WHERE ask_id=? AND parked_at IS NULL').run(now, wait.askId);
  store.ledger({
    taskId,
    runId: null,
    action: 'comm.wait.park',
    initiator: 'engine',
    device: null,
    detail: { askId: wait.askId, answerer: wait.answererInstance, deadlineAt: wait.deadlineAt, depth: wait.depth },
  });
  return waitForAsk(wait.askId);
}

/** Closes the deliveries of an Ask that can no longer be answered. */
function closeAskDeliveries(askId: string, state: DeliveryRow['state'], reason: string, now: number): void {
  const rows = db().db.query('SELECT message_id id,recipient_instance r FROM bot_delivery WHERE message_id=?').all(askId) as { id: string; r: string }[];
  for (const row of rows)
    db()
      .db.query("UPDATE bot_delivery SET state=?,closed_at=?,error=? WHERE message_id=? AND recipient_instance=? AND state IN('queued','available')")
      .run(state, now, clip(reason, 300), row.id, row.r);
}

/**
 * Ends a wait once. Returns false when another path already decided it, which is how a duplicate
 * deadline, a withdrawal and a leave order become one outcome instead of three.
 */
export function closeWait(askId: string, state: Exclude<WaitState, 'waiting'>, reason: string, now = Date.now()): WaitRow | null {
  const store = db();
  const closed = store.tx((): WaitRow | null => {
    const changed = store.db
      .query("UPDATE ask_wait SET state=?,ended_at=?,reason=? WHERE ask_id=? AND state='waiting'")
      .run(state, now, clip(reason, 300), askId);
    if (!changed.changes) return null;
    const row = waitForAsk(askId);
    if (!row) return null;
    const message = messageRow(askId);
    if (message && message.state === 'sent') store.db.query("UPDATE bot_message SET state='expired' WHERE id=? AND state='sent'").run(askId);
    return row;
  });
  if (!closed) return null;
  closeAskDeliveries(askId, state === 'expired' ? 'expired' : 'withdrawn', reason, now);
  store.ledger({
    taskId: closed.askerTaskId,
    runId: null,
    action: state === 'expired' ? 'comm.expire' : 'comm.cancel',
    initiator: 'engine',
    device: null,
    detail: { askId, answerer: closed.answererInstance, reason: clip(reason, 300) },
  });
  return closed;
}

/**
 * Releases the asker exactly once.
 *
 * The marker, the status change and the inbox event commit together. An asker that has already
 * finished is not reopened: a late answer is a record the next person turn can read, never a restart
 * of a cancelled decision.
 */
export function resumeWait(wait: WaitRow, reason: string, now = Date.now()): boolean {
  const store = db();
  const resumed = store.tx((): boolean => {
    const changed = store.db.query('UPDATE ask_wait SET resumed_at=? WHERE ask_id=? AND resumed_at IS NULL').run(now, wait.askId);
    if (!changed.changes) return false;
    const current = waitForAsk(wait.askId) ?? wait;
    const task = store.task(current.askerTaskId);
    if (!task) return false;
    // The marker is the ownership: this module parked the task on this Ask, so it may release it.
    // A task waiting for the person, blocked, finished or parked on a different question is not
    // reopened by an answer; the answer stays a record the next real turn can read.
    const owned = task.meta.commWait === current.askId;
    if (!owned) return false;
    if (task.status !== 'waiting_input' && task.status !== 'queued') return false;
    const note = { comm: 'wait', askId: current.askId, state: current.state, answerId: current.answerId, reason: clip(reason, 300) };
    if (task.status === 'waiting_input') {
      store.transition(task.id, ['waiting_input'], 'queued', { meta: { ...task.meta, commWait: '' }, statusReason: reason }, reason);
    } else {
      // A queued task keeps the marker until it runs, but a second resume of the same wait is refused
      // by resumed_at above; clearing it here keeps a stale marker out of the next park check.
      store.patchTask(task.id, { meta: { ...task.meta, commWait: '' } });
    }
    // The dedupe key is the wait and its answer: a second resume, a retried sweep and a restart share it.
    store.enqueue(task.id, 'note', { ...note, initiator: 'engine' }, `comm:resume:${current.askId}:${current.answerId ?? current.state}`);
    return true;
  });
  if (resumed) {
    store.ledger({
      taskId: wait.askerTaskId,
      runId: null,
      action: 'comm.resume',
      initiator: 'engine',
      device: null,
      detail: { askId: wait.askId, state: waitForAsk(wait.askId)?.state ?? wait.state, reason: clip(reason, 300) },
    });
    kick();
  }
  return resumed;
}

function taskFinished(taskId: string | null): boolean {
  if (!taskId) return false;
  const task = db().task(taskId);
  return !!task && (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled');
}

function recipientGone(wait: WaitRow): string | null {
  const row = memberRow(wait.rootTaskId, wait.answererInstance);
  if (row) {
    if (row.status === 'gone' || row.status === 'revoked') return 'the recipient is no longer available';
    if (row.generation !== wait.answererGeneration) return 'the recipient was replaced';
    return null;
  }
  const taskId = wait.answererTaskId ?? wait.answererInstance;
  if (!db().task(taskId)) return 'the recipient is no longer available';
  if (taskFinished(taskId)) return 'the recipient stopped before answering';
  return null;
}

/** Deadlines first, then recipients that left, then answers waiting to be delivered to their asker. */
export function pumpCommunication(now = Date.now()): { expired: number; cancelled: number; resumed: number; projected: number; failed: number } {
  ensureCommunicationSchema(db().db);
  let expired = 0;
  let cancelled = 0;
  let resumed = 0;
  let failed = 0;
  const open = db().db.query("SELECT * FROM ask_wait WHERE state='waiting' ORDER BY created_at").all() as Record<string, unknown>[];
  for (const raw of open.map(toWait)) {
    if (raw.deadlineAt <= now) {
      if (closeWait(raw.askId, 'expired', 'the answer deadline passed', now)) {
        expired++;
        const closed = waitForAsk(raw.askId)!;
        if (resumeWait(closed, 'the answer deadline passed; continue without it', now)) resumed++;
      }
      continue;
    }
    if (taskFinished(raw.askerTaskId)) {
      if (closeWait(raw.askId, 'cancelled', 'the asker stopped before an answer arrived', now)) cancelled++;
      continue;
    }
    const asker = memberRow(raw.rootTaskId, raw.askerInstance);
    if (asker && (asker.status === 'gone' || asker.status === 'revoked')) {
      if (closeWait(raw.askId, 'cancelled', 'the asker left the team', now)) cancelled++;
      continue;
    }
    const why = recipientGone(raw);
    if (why) {
      if (closeWait(raw.askId, 'cancelled', why, now)) {
        cancelled++;
        const closed = waitForAsk(raw.askId)!;
        if (resumeWait(closed, `${why}; continue without the answer`, now)) resumed++;
      }
    }
  }
  for (const raw of (db()
    .db.query("SELECT * FROM ask_wait WHERE state IN('answered','expired','cancelled','failed') AND resumed_at IS NULL")
    .all() as Record<string, unknown>[]).map(toWait)) {
    // A cancellation written by a leave, a replacement or a withdrawal is resumed here too: the end
    // of a wait and the release of its work item may be separated by a crash, and this is the pass
    // that closes the gap without a second business effect. An edge that never parked anything (a
    // refused cycle or depth) is not a release, so it is not woken for.
    const parked = raw.parkedAt !== null || db().task(raw.askerTaskId)?.status === 'waiting_input';
    if (!parked) continue;
    const reason = raw.state === 'answered' ? `answered by ${raw.answererInstance}` : (raw.reason ?? `the question ended as ${raw.state}`);
    if (resumeWait(raw, reason, now)) resumed++;
  }
  // A delivery to a task that has ended is kept as a record but is no longer addressable.
  for (const row of db()
    .db.query("SELECT message_id id,recipient_instance r,recipient_task_id t FROM bot_delivery WHERE state IN('queued','available')")
    .all() as { id: string; r: string; t: string | null }[]) {
    if (!taskFinished(row.t)) continue;
    const changed = db()
      .db.query("UPDATE bot_delivery SET state='failed',closed_at=?,error=? WHERE message_id=? AND recipient_instance=? AND state IN('queued','available')")
      .run(now, 'the recipient task ended', row.id, row.r);
    if (changed.changes) failed++;
  }
  // A notice, an answer or a non-blocking question that was never read before its retention ended is
  // expired on the record; a blocking question is expired through its wait, above.
  for (const row of db()
    .db.query("SELECT id FROM bot_message WHERE state='sent' AND expires_at<=? AND (kind<>'ask' OR blocking=0)")
    .all(now) as { id: string }[]) {
    const changed = db().db.query("UPDATE bot_message SET state='expired' WHERE id=? AND state='sent'").run(row.id);
    if (!changed.changes) continue;
    expired++;
    db()
      .db.query("UPDATE bot_delivery SET state='expired',closed_at=?,error=? WHERE message_id=? AND state IN('queued','available')")
      .run(now, 'it expired before it was read', row.id);
  }
  const projected = projectPending(now);
  return { expired, cancelled, resumed, projected, failed };
}

/** Boot: finish what the last process left between the message, its file and its answer. */
export function recoverCommunication(now = Date.now()): { projected: number; resumed: number; expired: number } {
  ensureCommunicationSchema(db().db);
  let projected = projectPending(now);
  // A file a cleanup removed is rebuilt; a read message is not re-delivered.
  for (const row of db()
    .db.query("SELECT message_id id,recipient_instance r FROM bot_delivery WHERE state='available' AND attempts<?")
    .all(3) as { id: string; r: string }[]) {
    const message = messageRow(row.id);
    const delivery = deliveryRow(row.id, row.r);
    if (!message || !delivery) continue;
    try {
      if (inboxFiles(message.rootTaskId, delivery.recipientInstance).some((path) => path.endsWith(`/${message.id}.json`))) continue;
    } catch {
      continue;
    }
    if (projectDelivery(message, delivery, now).ok) projected++;
  }
  const pump = pumpCommunication(now);
  return { projected: projected + pump.projected, resumed: pump.resumed, expired: pump.expired };
}
