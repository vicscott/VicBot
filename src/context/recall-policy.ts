import type { Task } from '../types';

/** A caller may narrow the persisted scope but never grant a missing capability. */
export function isRecallAllowedForTurn(task: Task | null, _message?: string): boolean {
  return task?.meta.conversationOnly !== '1' && task?.meta.workspaceOnly !== '1' &&
    task?.meta.actorScope !== 'notify' && task?.meta.planCRecallDenied !== '1';
}
