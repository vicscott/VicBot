import {db} from '../store';
import type {Task, ThreadRow} from '../types';
import {answeredQuestion} from './question-answer';

/** Task-local, live user input. Keep the original row id for revocation and handoff.
 * Never use a parent or sibling as a fallback, even when this branch is empty. */
export function chairEditOf(row:ThreadRow) {
  if(row.author!=='person'||!row.frame?.noteId) return undefined;
  const note=db().note(row.frame.noteId);
  return note && note.taskId===row.taskId && note.status!=='withdrawn' && note.correctionScope ? note.chairEdit : undefined;
}

export function correctionScopeOf(row:ThreadRow) {
  if (row.author!=='person' || !row.frame?.noteId) return undefined;
  const note=db().note(row.frame.noteId);
  return note && note.taskId===row.taskId && note.status!=='withdrawn' ? note.correctionScope : undefined;
}

export function effectiveInputs(owner: Task, limit = 40, includeAnswers = true): ThreadRow[] {
  const store = db();
  const rows: ThreadRow[] = [];
  const seen = new Set<string>();
  for (const source of store.personInputCandidates(owner.id)) {
    if (rows.length >= limit) break;
    if (source.frame?.sourceRead && source.frame.taskId===owner.id && !source.frame.noteId) continue;
    if (source.kind === 'card') {
      if (!includeAnswers || !source.cardId || seen.has(source.cardId)) continue;
      const answer = answeredQuestion(source,owner);
      if (!answer) continue;
      seen.add(source.cardId);
      rows.push(answer);
    } else if (source.text.trim() && !store.withdrawnBeforeDelivery([source]).size) {
      if (rows.length && correctionScopeOf(source)==='turn') continue;
      rows.push(source);
    }
  }
  return rows.reverse();
}
