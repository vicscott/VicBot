import type { Task } from '../types';
import { db } from '../store';
import { grantForTask } from '../context/scope';
import { isRecallAllowedForTurn } from '../context/recall-policy';
import { longNote, projectForTask, type LongNote } from '../wake/memory';
import { sourceVisibleByGrant } from '../knowledge/source-service';
import { readablePages } from '../wiki';
import { memoryObjectId, resolveEffectiveMemory, verifyDependencyChain } from './core';
import { ownsMemory } from './owner';

// Free-form task titles and goals must never change the authorization scope.
export function boundProject(task: Task) {
  return projectForTask({cwd:task.cwd,meta:task.meta});
}

// Grant scope and source lifecycle are independent. Never alter the durable head
// because a caller temporarily lacks permission to see it.
export function readableNote(task:Task, note:LongNote, scope:'current'|'project'|'global'|'all'='all') {
  if (!isRecallAllowedForTurn(task) || !grantForTask(task).knowledge || note.origin !== 'person' || note.deleted || !note.recall) return false;
  const project = boundProject(task).id;
  if (note.visibility !== 'global' && note.project !== project) return false;
  if (scope === 'current' && !ownsMemory(task.id, note)) return false;
  if (scope === 'project' && note.visibility !== 'project') return false;
  if (scope === 'global' && note.visibility !== 'global') return false;
  const scopeChain = [`project:${project}`, 'global'];
  const head = resolveEffectiveMemory(memoryObjectId('note',note.id),{scopeChain});
  return !!head && head.revision.version === note.version && verifyDependencyChain(head.ref,{scopeChain}).ok;
}

export function sourceCurrent(task:Task, ref:{kind:string;id:string;version?:string}) {
  const grant = grantForTask(task);
  if (!ref.version || !grant.knowledge || !isRecallAllowedForTurn(task)) return false;
  switch(ref.kind) {
    case 'note': {
      const note = longNote(ref.id);
      return !!note && String(note.version) === ref.version && readableNote(task,note);
    }
    case 'source': {
      const source = db().savedSource(ref.id);
      return !!source && sourceVisibleByGrant(source,grant) && String(source.updatedAt || source.createdAt) === ref.version;
    }
    case 'wiki': return readablePages(grant).some(p => p.id === ref.id && String(p.version) === ref.version);
    default: return false;
  }
}
