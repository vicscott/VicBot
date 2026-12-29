import {db} from '../store';
import type {Task, ThreadRow} from '../types';

/** Read an answer through its live question row, never through a global card search.
 * Do not persist another copy of its text, or promote a button/approval to a user instruction. */
export function answeredQuestion(row: ThreadRow, owner: Task): ThreadRow | null {
  if (row.delivery !== 'sent' || row.kind !== 'card' || row.author !== 'host' || !row.cardId ||
      row.taskId !== owner.id || owner.meta.articleReading || owner.meta.actorScope === 'notify') return null;
  const card = db().card(row.cardId);
  if (card?.taskId !== owner.id || card.kind !== 'question' || card.status !== 'answered' ||
      !card.allowText || card.data?.readingStage || card.data?.omissionFollowup || !card.answeredAt ||
      card.answer?.option !== null || !card.answer.text?.trim()) return null;
  return {...row, kind:'say', author:'person', ts:card.answeredAt, text:card.answer.text.trim()};
}
