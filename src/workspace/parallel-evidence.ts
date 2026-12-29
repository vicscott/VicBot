import { LIMITS } from '../config';
import { parallelPlanReader } from '../wake/queue';
import { db } from '../store';
import type { Task } from '../types';
import { readRequirementState } from '../engine/delivery-coverage';
import { currentState } from '../engine/host-state';
import { receipts } from './exchanges';
import { workspaceProblem } from './projection';

type Interval = { run: string; startedAt: number; endedAt: number };
export const PARALLEL_MISSING = 'Missing parallel execution evidence';

// Use only completed executions bound to the current Chair and assignment.
// A late retry cannot erase earlier valid work or resurrect a retired version.
function intervals(child: Task, parent: Task) {
  if (child.rootId !== parent.rootId || child.parentId !== parent.id || child.meta.mergedInto) return [];
  const store = db();
  return store.runs(child.id).flatMap(run => {
    if (run.taskId !== child.id || !['work', 'continue', 'rework'].includes(run.purpose) ||
        run.status !== 'ended' || run.outcome !== 'pass' || !run.hostState || run.hostState.owner !== child.id ||
        run.hostState.parent?.owner !== parent.id || !Number.isSafeInteger(run.startedAt) || !run.endedAt ||
        !Number.isSafeInteger(run.endedAt) || run.startedAt < 0 || run.endedAt <= run.startedAt ||
        !currentState(run.hostState) || workspaceProblem(child, run.id) ||
        !store.db.query("SELECT 1 FROM workspace_run WHERE run_id=? AND task_id=? AND status='bound'").get(run.id, child.id)) return [];
    return [{ run: run.id, startedAt: run.startedAt, endedAt: run.endedAt, purpose: run.purpose }];
  });
}

function overlap(runs: Interval[]) {
  return Math.max(0, Math.min(...runs.map(r => r.endedAt)) - Math.max(...runs.map(r => r.startedAt)));
}

export function canRepeatParallel(task: Task) {
  const parts = db().children(task.id).filter(t => t.planKey?.startsWith(`${task.renewals}:`));
  return task.trust === 'read' && !task.web && task.meta.browser !== '1' && task.renewals < LIMITS.renewals &&
    parts.length > 1 && parts.every(t => parallelPlanReader(t) && !t.web);
}

export function parallelEvidence(parent: Task) {
  const required = readRequirementState(parent)?.host?.parallel;
  if (!required) return null;
  const prefix = `${parent.renewals}:`;
  const members = db().children(parent.id).filter(child => child.planKey?.startsWith(prefix));
  const byTask = new Map(members.map(child => [child.id, intervals(child, parent)]));
  const work = [...byTask.values()].map(runs => runs.filter(r => r.purpose === 'work'));
  // The start of a common interval must be one of these start times.
  let witness: Interval[] = [];
  for (const { startedAt } of work.flat()) {
    const candidates = work.map(runs => runs.find(r => r.startedAt <= startedAt && startedAt < r.endedAt));
    if (candidates.every((r): r is NonNullable<typeof r> => !!r)) {
      witness = candidates;
      break;
    }
  }
  const parts = members.map((child, index) => ({
    key: child.planKey!.slice(prefix.length), task: child.id, dependsOn: child.dependsOn, work: witness[index] ?? null,
  }));
  const overlapMs = witness.length === required.count ? overlap(witness) : 0;
  // An empty inbox check can overlap while all useful work is serial. Also
  // require overlap of the actual send and input-consuming turns. A prompt
  // projection is acknowledged at commit, which may be later than its start.
  const exchanges = parent.meta.teamExchanges ? receipts(parent).checks : [];
  const reads = exchanges.filter(x => x.require === 'read').map(x => {
    const message = x.receipt;
    const sent = message && byTask.get(message.source)?.find(r => r.run === message.runId);
    const consumed = message && byTask.get(message.target)?.find(r =>
      db().db.query(`SELECT 1 FROM workspace_message_input WHERE root_id=? AND run_id=? AND message_id=? AND source_run=?`)
        .get(parent.rootId, r.run, message.id, message.runId));
    return { from: x.from, to: x.to, sent, consumed, overlapMs: x.met && sent && consumed ? overlap([sent, consumed]) : 0 };
  });
  const met = overlapMs > 0 && parts.length === required.count && new Set(parts.map(part => part.key)).size === required.count &&
    parts.every(part => part.dependsOn.length === 0) && reads.every(read => read.overlapMs > 0);
  return { required: required.count, parts, overlapMs, reads, met };
}
