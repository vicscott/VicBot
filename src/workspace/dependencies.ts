import { db } from '../store';
import type { Task } from '../types';
import { workspaceProblem } from './projection';
import { exchangeProblem } from './exchanges';
import { parallelEvidence, PARALLEL_MISSING } from './parallel-evidence';

const digest = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex');
function inputs(task: Task) {
  const store = db();
  const children = store.children(task.id).filter((c) => c.status === 'done' && (!c.planKey || c.planKey.startsWith(`${task.renewals}:`)));
  const upstream =
    task.parentId && task.dependsOn.length
      ? store.children(task.parentId).filter((c) => c.planKey && task.dependsOn.includes(c.planKey) && c.status === 'done')
      : [];
  return [...children, ...upstream];
}
function latest(id: string) {
  return (
    db().db.query('SELECT run_id id FROM workspace_run WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(id) as {
      id: string;
    } | null
  )?.id;
}
export function pinInputs(task: Task, runId: string) {
  const sql = db().db;
  for (const input of inputs(task)) {
    if (input.rootId !== task.rootId) throw Error('Workspace dependency crosses a root');
    sql
      .query('INSERT OR IGNORE INTO workspace_dependency(root_id,run_id,source_id,source_run,result_hash) VALUES(?,?,?,?,?)')
      .run(task.rootId, runId, input.id, latest(input.id) ?? null, digest(input.result ?? ''));
  }
}
/** Walk the active plan and handoff tree iteratively. Historical rounds do not taint replacements. */
export function dependencyState(task: Task) {
  const stack = [task],
    seen = new Set<string>(),
    facts: string[] = [];
  let problem: string | null = null;
  while (stack.length) {
    const item = stack.pop()!;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.rootId !== task.rootId) {
      problem = 'Cross-root dependency';
      break;
    }
    const run = latest(item.id);
    if (run) {
      const reason = workspaceProblem(item, run);
      if (reason) {
        problem = `Workspace input for ${item.id} changed: ${reason}`;
        break;
      }
      const messages = db()
        .db.query(
          `WITH RECURSIVE sources(id) AS (
          SELECT ? UNION SELECT e.source_run FROM workspace_input_edges e JOIN sources s ON s.id=e.run_id WHERE e.root_id=?
        ) SELECT i.message_id id,i.source_run source,w.task_id task,m.state,m.invalidated_at invalidated,m.body_sha256 digest
          FROM sources s JOIN workspace_message_input i ON i.run_id=s.id
          LEFT JOIN bot_message m ON m.id=i.message_id AND m.root_task_id=i.root_id
          LEFT JOIN workspace_run w ON w.run_id=i.source_run AND w.root_id=i.root_id`,
        )
        .all(run, item.rootId) as {
        id: string;
        source: string;
        task: string | null;
        state: string;
        invalidated: number | null;
        digest: string;
      }[];
      for (const message of messages) {
        const sender = message.task ? db().task(message.task) : null;
        if (!sender || message.state !== 'sent' || message.invalidated !== null || workspaceProblem(sender, message.source)) {
          problem = `Team input ${message.id} is no longer current`;
          break;
        }
        facts.push(JSON.stringify([message.id, message.source, message.digest]));
      }
      if (problem) break;
      const edges = db().db.query('SELECT source_id,source_run,result_hash FROM workspace_dependency WHERE run_id=?').all(run) as {
        source_id: string;
        source_run: string | null;
        result_hash: string;
      }[];
      for (const edge of edges) {
        const source = db().task(edge.source_id);
        if (
          !source ||
          source.status !== 'done' ||
          source.rootId !== item.rootId ||
          (latest(source.id) ?? null) !== edge.source_run ||
          digest(source.result ?? '') !== edge.result_hash
        ) {
          problem = `Upstream result ${edge.source_id} changed`;
          break;
        }
        stack.push(source);
      }
      if (problem) break;
      facts.push(JSON.stringify([item.id, run, item.id === task.id ? null : digest(item.result ?? '')]));
    }
    const parallel = parallelEvidence(item);
    if (parallel) {
      if (!parallel.met) {
        problem = `${PARALLEL_MISSING} for ${parallel.required} independent branches in the current plan. A delivery receipt alone cannot establish overlapping work.`;
        break;
      }
      facts.push(JSON.stringify([item.id, parallel]));
    }
    problem = exchangeProblem(item);
    if (problem) break;
    stack.push(...inputs(item));
  }
  return { problem, hash: facts.length ? digest(JSON.stringify(facts.sort())) : null };
}
