import { memoryOwner } from '../memory/owner';
import { historyAccess } from './history-access';
import { projectScope } from '../recent-topic';
import { db } from '../store';
import type { Task } from '../types';
import { projectForTask } from '../wake/memory';
import type { Grant } from './scope';

const REMOTE = /^(?:wechat|wecom-kf|telegram|feishu|mail|x):/;

/** Common boundary for Host recall and tool reads, before offering any candidate. */
export function readableConversation(root: Task, input: {
  grant: Grant;
  actor: {device:string;scope:string};
  projectId: string;
  excludeRootId: string;
  query: string;
}, access?:ReturnType<typeof historyAccess>): boolean {
  if (root.id === input.excludeRootId) return false;
  if (root.parentId || root.meta.mergedInto || root.status === 'cancelled') return false;
  const active = db().task(input.excludeRootId);
  if ((root.meta.parallel ?? '') !== (active?.meta.parallel ?? '')) return false;
  if (root.meta.actorScope === 'notify' || root.meta.workspaceOnly === '1' || root.meta.conversationOnly === '1') return false;
  if (active?.meta.projectBound==='1' && (input.actor.scope!=='full' || !active.meta.project ||
      active.meta.project!==root.meta.project || !input.grant.scopes.includes(projectScope(active.meta.project))))return false;
  if (projectForTask(root).id !== input.projectId) return false;
  if (input.projectId !== 'general') {
    const label = (root.meta.project ?? '').trim();
    if (!input.grant.scopes.some(scope => scope === projectScope(input.projectId) || (label && scope === projectScope(label)))) return false;
  }
  const owner=memoryOwner(root.id);
  if(owner && !(access??historyAccess()).readable(owner)) return false;
  const device = root.meta.actorDevice ?? 'daemon';
  if (REMOTE.test(input.actor.device) || input.actor.scope !== 'full') return device === input.actor.device;
  return true;
}

/** Additional restriction on task-backed sources, never a substitute for the source's own grant. */
export function talkAllowsRoot(grant: Grant, rootId: string): boolean {
  if (grant.talkRecall === undefined) return true;
  const active = grant.taskId && db().task(grant.taskId);
  if (!active || active.parentId || active.status === 'cancelled' || active.meta.actorScope === 'notify') return false;
  if (rootId === active.id) return grant.scopes.includes(`conv:${rootId}`);
  if (!grant.talkRecall || !grant.knowledge || active.meta.workspaceOnly==='1' || active.meta.conversationOnly==='1') return false;
  const root = db().task(rootId);
  return !!root && readableConversation(root, {
    grant, actor: { device: grant.device, scope: active.meta.actorScope ?? 'standard' },
    projectId: projectForTask(active).id, excludeRootId: active.id, query: '',
  });
}
