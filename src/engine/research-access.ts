import { db } from '../store';
import type { Task } from '../types';

// Public lookups are distinct from an OS network grant and from use of a
// signed-in browser. A plan can narrow these choices but never create them.
export function researchAccess(task: Task) {
  let web = task.web === true;
  let browser = task.meta.browser === '1';
  const seen = new Set<string>();
  let node = task;
  for (;;) {
    if (seen.has(node.id) || node.rootId !== task.rootId || node.meta.actorScope === 'notify' ||
        node.status === 'cancelled' || node.status === 'failed') return { web: false, browser: false };
    seen.add(node.id);
    web = web && node.web === true && node.meta.knowledgeOnly !== '1';
    browser = browser && node.meta.browser === '1';
    if (!node.parentId) return node.id === task.rootId ? { web, browser } : { web: false, browser: false };
    const parent = db().task(node.parentId);
    if (!parent) return { web: false, browser: false };
    node = parent;
  }
}

export function branchAccessProblem(task: Task): string | null {
  if (!task.parentId || (!task.web && !(task.planKey && task.meta.browser === '1'))) return null;
  const live = db().task(task.id);
  if (!live || live.parentId !== task.parentId || live.rootId !== task.rootId) return 'the branch authorization changed';
  const allowed = researchAccess(live);
  if (task.web && !allowed.web) return 'the parent did not grant web research or withdrew permission';
  // A person-approved operate handoff has its own external delegation. A
  // planned browser step always needs a browser grant in its parent chain.
  if (task.planKey && task.meta.browser === '1' && !allowed.browser) return 'the parent did not grant browser access or withdrew permission';
  return null;
}
