import { db } from '../store';
import type { Task, PlanItem } from '../types';
import { workspaceProblem } from './projection';
import { identityForTask } from './comm/members';
import { bindingProblem } from './binding';

export type Exchange = { from: string; to: string; kind: 'notice' | 'ask'; require: 'delivered' | 'read' | 'answered' };
export const INVALID_EXCHANGES = 'Invalid exchanges. Use exactly four fields per exchange: from, to, kind and require. Use distinct existing part keys, notice with delivered/read or ask with answered, and no circular waits. Put dependsOn and covers only on plan items.';
export function validateExchanges(plan: PlanItem[], value: unknown): string | null {
  if (value === undefined) return null;
  const bad = INVALID_EXCHANGES;
  if (!Array.isArray(value) || value.length > 12) return bad;
  const graph = new Map(plan.map((p) => [p.key, [...p.dependsOn]]));
  const seen = new Set<string>();
  for (const x of value) {
    if (
      !x ||
      typeof x !== 'object' ||
      Object.keys(x).length !== 4 ||
      !graph.has(x.from) ||
      !graph.has(x.to) ||
      x.from === x.to ||
      !((x.kind === 'notice' && ['delivered', 'read'].includes(x.require)) || (x.kind === 'ask' && x.require === 'answered'))
    )
      return bad;
    const key = JSON.stringify([x.from, x.to, x.kind]);
    if (seen.has(key)) return bad;
    seen.add(key);
    graph.get(x.to)!.push(x.from);
    if (x.kind === 'ask' && plan.find((p) => p.key === x.to)!.dependsOn.length) return bad;
  }
  function cycle(key: string, path: string[]): boolean {
    return path.includes(key) || (graph.get(key) ?? []).some((next) => cycle(next, [...path, key]));
  }
  return plan.some((p) => cycle(p.key, [])) ? bad : null;
}
export function contracts(task: Task): Exchange[] {
  if (!task.meta.teamExchanges) return [];
  return JSON.parse(task.meta.teamExchanges) as Exchange[];
}
function pair(parent: Task, x: Exchange) {
  const parts = db().children(parent.id);
  return [x.from, x.to].map((k) => parts.find((t) => t.planKey === `${parent.renewals}:${k}`));
}
export function instructions(task: Task) {
  const parent = task.parentId ? db().task(task.parentId) : null;
  if (!parent) return [];
  return contracts(parent).flatMap((x) => {
    const [a, b] = pair(parent, x);
    if (!a || !b || ![a.id, b.id].includes(task.id)) return [];
    return [
      {
        ...x,
        sender: identityForTask(a).instanceId,
        recipient: identityForTask(b).instanceId,
        side: a.id === task.id ? 'send' : 'receive',
        senderTask: a.id,
      },
    ];
  });
}
type Receipt = {
  id: string;
  kind: string;
  sender: string;
  recipient: string;
  source: string;
  target: string;
  senderGeneration: number;
  recipientGeneration: number;
  assignment: number;
  brief: number;
  runId: string;
  state: string;
  deliveredAt: number | null;
  readAt: number | null;
  replyTo: string | null;
  replyStatus: string | null;
  valid: number;
  refs: string;
};
export function receipts(parent: Task) {
  const sql = db().db;
  const rows = sql
    .query(
      `SELECT m.id,m.kind,m.from_instance sender,d.recipient_instance recipient,r.task_id source,d.recipient_task_id target,
    m.from_generation senderGeneration,d.recipient_generation recipientGeneration,m.assignment_revision assignment,m.brief_revision brief,m.run_id runId,
    m.created_at sentAt,json_extract(r.data,'$.endedAt') runEndedAt,json_extract(m.body,'$.priority') priority,
    d.state,d.projected_at deliveredAt, d.read_at readAt,m.reply_to replyTo,json_extract(m.body,'$.status') replyStatus,m.refs,
    (m.state='sent' AND m.invalidated_at IS NULL AND m.expires_at>? AND d.state IN ('available','read','answered') AND w.status='bound' AND w.assignment_revision=m.assignment_revision
    AND m.brief_revision=COALESCE((SELECT MAX(revision) FROM task_brief_versions WHERE task_id=r.task_id),1)) valid
    FROM bot_message m JOIN bot_delivery d ON d.message_id=m.id JOIN runs r ON r.id=m.run_id LEFT JOIN workspace_run w ON w.run_id=r.id
    WHERE m.root_task_id=? ORDER BY m.created_at DESC`,
    )
    .all(Date.now(), parent.rootId || parent.id) as Receipt[];
  const checks = contracts(parent).map((x) => {
    const [a, b] = pair(parent, x);
    const valid = (r: Receipt, from: Task, to: Task) => {
      const sender = identityForTask(from),
        receiver = identityForTask(to);
      return (
        !!r.valid &&
        !!r.deliveredAt &&
        r.source === from.id &&
        r.target === to.id &&
        r.sender === sender.instanceId &&
        r.recipient === receiver.instanceId &&
        r.senderGeneration === sender.generation &&
        r.recipientGeneration === receiver.generation &&
        !bindingProblem(from) &&
        !bindingProblem(to) &&
        !workspaceProblem(from, r.runId)
      );
    };
    const candidates = a && b ? rows.filter((r) => r.kind === x.kind && valid(r, a, b)) : [];
    let answer: Receipt | undefined;
    const match = candidates.find((r) => {
      if (x.require === 'answered') {
        answer = rows.find(
          (s) =>
            s.kind === 'answer' &&
            s.replyTo === r.id &&
            s.replyStatus === 'answered' &&
            valid(s, b!, a!) &&
            !!s.readAt &&
            !sql.query("SELECT 1 FROM ask_wait WHERE ask_id=? AND (state<>'answered' OR answer_id IS NOT ?)").get(r.id, s.id),
        );
        return !!answer && !!r.readAt;
      }
      return x.require === 'delivered' || !!r.readAt;
    });
    return { ...x, fromTask: a?.id, toTask: b?.id, met: !!match, receipt: match ?? candidates[0] ?? null, answer: answer ?? null };
  });
  const reads = sql
    .query(
      `SELECT l.task_id part,l.run_id run,l.ts,json_extract(l.detail,'$.ref') ref,json_extract(l.detail,'$.version') version,
    json_extract(l.detail,'$.digest') digest FROM ledger l JOIN workspace_run w ON w.run_id=l.run_id WHERE w.root_id=? AND w.status='bound'
    AND l.action='workspace.read' AND l.initiator='engine' ORDER BY l.id DESC LIMIT 16`,
    )
    .all(parent.rootId || parent.id);
  const members = db()
    .children(parent.id)
    .filter((child) => child.planKey?.startsWith(`${parent.renewals}:`));
  const parts = members.map((child) => ({ key: child.planKey!.split(':').slice(1).join(':'), task: child.id, status: child.status, dependsOn: child.dependsOn }));
  return { checks, parts, reads, events: rows.slice(0, 12) };
}
export function exchangeProblem(task: Task) {
  if (!task.meta.teamExchanges) return null;
  const missing = receipts(task).checks.filter((x) => !x.met);
  return missing.length ? `Missing team evidence: ${missing.map((x) => `${x.from} → ${x.to} ${x.kind} (${x.require})`).join(', ')}` : null;
}
// A receiver that finishes first yields its slot. It never owns a user question or an Ask wait.
/**
 * Whether a message actually reached this waiter's current instance.
 *
 * A delivery names the generation that existed when the sender wrote it. A row left for an earlier
 * generation proves that an older branch existed; it is not a message this waiter can read, so it
 * neither ends a peer wait nor satisfies the exchange. The same generation check is what `receipts`
 * applies to final evidence, and the inbox projection applies to `pendingFor`.
 */
function peerDelivery(task: Task, senderInstance: string, kind: string, onlyUnread: boolean) {
  const identity = identityForTask(task);
  return db()
    .db.query(
      `SELECT 1 FROM bot_message m JOIN bot_delivery d ON d.message_id=m.id
       WHERE m.root_task_id=? AND m.from_instance=? AND d.recipient_task_id=?
         AND d.recipient_instance=? AND d.recipient_generation=? AND m.kind=?
         AND m.state='sent' AND m.invalidated_at IS NULL AND m.expires_at>?
         AND d.state IN (${onlyUnread ? "'available'" : "'available','read','answered'"})`,
    )
    .get(task.rootId, senderInstance, task.id, identity.instanceId, identity.generation, kind, Date.now());
}
// Give an already-running sender a short window to deliver a required Notice
// during the recipient's single inbox call. Never hold a slot for queued work.
export async function awaitPeerNotice(task: Task, cancelled: () => boolean) {
  const required = instructions(task).filter(x => x.side === 'receive' && x.require === 'read');
  const deadline = performance.now() + 2500;
  while (required.length && !cancelled() && performance.now() < deadline) {
    if (required.some(x => peerDelivery(task, x.sender, x.kind, false)) ||
        !required.some(x => db().task(x.senderTask)?.status === 'working')) return;
    await Bun.sleep(50);
  }
}
export function waitForPeer(task: Task, runId: string) {
  const store = db();
  const expected = instructions(task).filter((x) => x.side === 'receive');
  for (const x of expected) {
    const sender = store.task(x.senderTask);
    if (!sender || !['queued', 'working', 'verifying'].includes(sender.status)) continue;
    const found = peerDelivery(task, x.sender, x.kind, false);
    if (found || task.meta.peerExpired === '1') continue;
    const live = store.task(task.id)!;
    return !!store.transition(
      task.id,
      ['working', 'queued'],
      'waiting_input',
      { meta: { ...live.meta, peerWait: sender.id, peerKind: x.kind, peerUntil: String(Date.now() + 120000), peerRun: runId } },
      `Awaiting ${x.kind} from part ${x.from}`,
    );
  }
  return false;
}
export function resumePeers() {
  const store = db();
  for (const { id } of store.db
    .query(`SELECT id FROM tasks WHERE status='waiting_input' AND json_extract(data,'$.meta.peerWait')<>''`)
    .all() as { id: string }[]) {
    const task = store.task(id)!;
    const peer = store.task(task.meta.peerWait!);
    if (task.meta.commWait) continue;
    const expired = Number(task.meta.peerUntil) <= Date.now();
    const arrived = peer && peerDelivery(task, peer.id, task.meta.peerKind ?? '', true);
    if (!expired && !arrived && peer && ['queued', 'working', 'verifying'].includes(peer.status)) continue;
    store.tx(() => {
      if (
        store.transition(
          id,
          ['waiting_input'],
          'queued',
          { meta: { ...task.meta, peerWait: '', peerKind: '', peerRun: '', peerUntil: '', peerExpired: expired ? '1' : '' } },
          'Recheck team inbox',
        )
      )
        store.enqueue(
          id,
          'note',
          { comm: 'checkpoint', priorRun: task.meta.peerRun, initiator: 'engine' },
          `peer:${id}:${task.meta.peerUntil}`,
        );
    });
  }
}
