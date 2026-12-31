import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { db } from '../store';
import { memoryObjectId, revokeMemoryObject } from '../memory/core';

/** Called only by confirmed whole-conversation erasure. SQL runs in the caller's transaction.
 * Projections are disposable. Refuse a redirected directory before deleting any children. */
export function forgetWorkspaces(taskIds: readonly string[]): void {
  const sql = db().db;
  const tables = new Set((sql.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(row=>row.name));
  const home = resolve(process.env.VICBOT_WORKSPACE_DIR?.trim() || join(process.env.VICBOT_HOME || join(homedir(), '.vicbot'), 'workspaces'));
  for (const id of taskIds) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('Invalid workspace identifier during erasure');
    const tasks = join(home,'tasks');
    if (existsSync(tasks)) {
      if (lstatSync(tasks).isSymbolicLink() || lstatSync(home).isSymbolicLink() || realpathSync(tasks) !== join(realpathSync(home),'tasks')) throw Error('Workspace erasure refused a redirected task directory');
      rmSync(join(tasks,id),{recursive:true,force:true});
    }
    if (tables.has('bot_message')) {
      sql.query('DELETE FROM bot_delivery WHERE message_id IN (SELECT id FROM bot_message WHERE root_task_id=?)').run(id);
      for (const table of ['ask_wait','bot_message','team_member']) sql.query(`DELETE FROM ${table} WHERE root_task_id=?`).run(id);
    }
    if (tables.has('chair_binding')) {
      sql.query('DELETE FROM chair_receipt WHERE conversation_id IN (SELECT conversation_id FROM chair_binding WHERE root_task_id=?)').run(id);
      for (const table of ['chair_binding','talk_binding']) sql.query(`DELETE FROM ${table} WHERE root_task_id=?`).run(id);
    }
    if (tables.has('workspace_revision')) {
      const objects = sql.query('SELECT DISTINCT domain, ref FROM workspace_revision WHERE root_id=?').all(id) as {domain:string;ref:string}[];
      for (const obj of objects) {
        revokeMemoryObject(memoryObjectId('workspace', `${id}:${obj.domain}:${obj.ref}`), {
          status: 'forgotten',
          reason: 'permanent forget of workspace',
        });
      }
      const hashes = sql.query('SELECT DISTINCT digest FROM workspace_revision WHERE root_id=?').all(id) as {digest:string}[];
      for (const table of ['workspace_message_input','workspace_dependency','workspace_proof','workspace_read','workspace_artifact','workspace_grant','workspace_head','workspace_assignment','workspace_run','workspace_event','workspace_revision']) {
        sql.query(`DELETE FROM ${table} WHERE root_id=?`).run(id);
      }
      for (const {digest} of hashes) sql.query('DELETE FROM workspace_object WHERE digest=? AND NOT EXISTS (SELECT 1 FROM workspace_revision WHERE digest=?)').run(digest,digest);
    }
  }
}
