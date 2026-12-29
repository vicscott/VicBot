import type { Grant } from '../context/scope';
import type { RetrievalHit } from '../knowledge/retrieve';
import { conversationScope } from '../recent-topic';
import { db } from '../store';

/** Offer recent original messages in order of recency. Only the semantic service may
 * decide which statement is a correction or answers the request. Never scan other chats. */
export function personMessageHits(grant: Grant, context: string | null, device: string, limit: number): RetrievalHit[] {
  if (!context || !grant.knowledge || grant.role !== 'host') return [];
  const task = db().task(context);
  if (!task || task.meta.mergedInto || task.status === 'cancelled' || task.meta.actorScope === 'notify' ||
      (task.meta.actorDevice && task.meta.actorDevice !== device)) return [];
  const scope = conversationScope(task.rootId || task.id);
  if (!grant.scopes.includes(scope)) return [];
  const rows = db().threadFor([task.id], 120);
  const withdrawn = db().withdrawnBeforeDelivery(rows);
  return rows.reverse().filter(row => row.author === 'person' && row.kind === 'say' && row.delivery === 'sent' &&
    !withdrawn.has(row.id) && row.text.trim() && row.text.length <= 1200).slice(0, limit).map(row => ({
      id: `thread:${row.id}`, kind: 'message', evidence: {layer:'memory', record:'message', origin:'person'},
      title: 'User message', snippet: row.text, at: row.ts, state: 'verbatim', scope, why: [], score: 0, ref: String(row.id),
    }));
}
