import { db } from '../store';
import type { Task } from '../types';

export interface Coordination {
  taskId:string;
  chairGeneration:number|null;
  chairStatus:string|null;
  received:number;
  pendingQuestions:number;
  assignmentRevision:number|null;
}

/** Board metadata only. Reading the board does not consume a Bot's inbox. */
export function coordinationFor(tasks: Task[]): Coordination[] {
  const sql = db().db;
  const tables = new Set((sql.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
  const output:Coordination[]=[];
  for (const task of tasks) {
    if (!task.planKey) continue;
    const chair = tables.has('chair_binding') ? sql.query(`SELECT generation,status FROM chair_binding WHERE root_task_id=? AND conversation_id IN
      (SELECT id FROM conversations WHERE kind='branch' AND (task_id=? OR execution_id=?)) ORDER BY generation DESC LIMIT 1`).get(task.rootId,task.id,task.id) as {generation:number,status:string}|null : null;
    const assignment = tables.has('workspace_run') ? sql.query('SELECT assignment_revision AS rev FROM workspace_run WHERE root_id=? AND task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(task.rootId,task.id) as {rev:number}|null : null;
    const messages = tables.has('bot_delivery') ? sql.query(`SELECT count(*) AS received FROM bot_delivery d JOIN bot_message m ON m.id=d.message_id WHERE m.root_task_id=? AND d.recipient_task_id=? AND d.state IN ('available','read','answered')`).get(task.rootId,task.id) as {received:number} : null;
    const pending = tables.has('ask_wait') ? sql.query("SELECT count(*) AS waiting FROM ask_wait WHERE root_task_id=? AND asker_task_id=? AND state='waiting'").get(task.rootId,task.id) as {waiting:number} : null;
    if (chair || assignment || messages?.received || pending?.waiting) output.push({taskId:task.id,chairGeneration:chair?.generation ?? null,chairStatus:chair?.status ?? null,received:messages?.received ?? 0,pendingQuestions:pending?.waiting ?? 0,assignmentRevision:assignment?.rev ?? null});
  }
  return output;
}
