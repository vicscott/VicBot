import type { Database } from "bun:sqlite";
import { db } from "../store";
import type { Task } from "../types";
import { botForRole } from "../bots/spec";
import { planAmendments } from "./plan-amendment";

// Snapshot only the fields of the brief. Run writes and progress never advance its revision.
export function migrateBriefs(sql: Database) {
  const fields = (ref: string) => `json_object('goal',json_extract(${ref}.data,'$.goal'),
    'description',json_extract(${ref}.data,'$.meta.hostBrief'),
    'contract',json_extract(${ref}.data,'$.contract'),
    'amendments',json_extract(${ref}.data,'$.meta.planAmendments'))`;
  sql
    .transaction(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS task_brief_versions(task_id TEXT, revision INTEGER, created_at INTEGER, body TEXT NOT NULL, PRIMARY KEY(task_id,revision));
      CREATE TABLE IF NOT EXISTS branch_holds(task_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS brief_new AFTER INSERT ON tasks WHEN NOT EXISTS(SELECT 1 FROM task_brief_versions WHERE task_id=new.id) BEGIN
        INSERT INTO task_brief_versions VALUES(new.id,1,new.updated_at,${fields("new")}); END;
      CREATE TRIGGER IF NOT EXISTS brief_change AFTER UPDATE OF data ON tasks WHEN
        json_extract(old.data,'$.meta.hostBrief') IS NOT json_extract(new.data,'$.meta.hostBrief') OR
        json_extract(old.data,'$.goal') IS NOT json_extract(new.data,'$.goal') OR
        json_extract(old.data,'$.contract') IS NOT json_extract(new.data,'$.contract') OR
        json_extract(old.data,'$.meta.planAmendments') IS NOT json_extract(new.data,'$.meta.planAmendments') BEGIN
        INSERT INTO task_brief_versions SELECT new.id,coalesce(max(revision),0)+1,new.updated_at,${fields("new")} FROM task_brief_versions WHERE task_id=new.id; END;`);
      if (!sql.query("SELECT 1 FROM index_meta WHERE name='brief_v1'").get())
        sql.exec(`
      INSERT OR IGNORE INTO task_brief_versions SELECT id,1,updated_at,${fields("tasks")} FROM tasks;
      INSERT INTO index_meta VALUES('brief_v1','1');`);
    })
    .immediate();
}
export function briefVersions(taskId: string, after = 0, latest = false) {
  const rows = db()
    .db.query(
      `SELECT revision,created_at createdAt,body FROM task_brief_versions WHERE task_id=? AND revision>? ORDER BY revision ${latest ? "DESC LIMIT 1" : "ASC LIMIT 100"}`,
    )
    .all(taskId, after) as { revision: number; createdAt: number; body: string }[];
  return rows.map(({ revision, createdAt, body }) => {
    const data = JSON.parse(body);
    const amendments = planAmendments({ meta: { planAmendments: data.amendments ?? "[]" } });
    const description = data.description ? JSON.parse(data.description) : null;
    return {
      revision,
      createdAt,
      description,
      goal: description?.goal ?? data.goal,
      originalGoal: data.goal,
      requirements: amendments
        .filter((a) => a.state !== "cancelled")
        .map((a) => ({ text: a.text, noteId: a.noteId, state: a.state })),
      constraints: data.contract?.constraints ?? [],
      deliverables: data.contract?.artifacts ?? [],
      acceptance: data.contract?.acceptance ?? [],
      assumptions: description?.assumptions ?? [],
      questions: description?.questions ?? [],
    };
  });
}
/** The brief as it stood at one revision, or null when that revision is no longer in the table. */
export function briefVersion(taskId: string, revision: number) {
  if (!Number.isInteger(revision) || revision < 1) return null;
  return briefVersions(taskId, revision - 1, false).find((entry) => entry.revision === revision) ?? null;
}

export function workItems(tasks: Task[]) {
  const query = db().db.query(
    `SELECT e.conversation_id conversationId, h.task_id IS NOT NULL paused FROM conversation_execution e LEFT JOIN branch_holds h ON h.task_id=e.task_id WHERE e.task_id=?`,
  );
  return tasks
    .filter((t) => t.parentId && t.planKey)
    .map((t) => {
      const binding = query.get(t.id) as { conversationId: string; paused: number } | null;
      return {
        key: t.planKey,
        childTaskId: t.id,
        parentId: t.parentId,
        resultChars: t.status === 'done' && !t.resultInvalid ? Array.from(t.result ?? '').length : 0,
        reusedFrom: t.meta.planReuseSource || null,
        withheldAccess: t.meta.withheldAccess || null,
        conversationId: binding?.conversationId,
        paused: !!binding?.paused,
        dependsOn: t.dependsOn,
        owner: botForRole(t.role).id,
        status: t.status,
        reason: t.statusReason,
        deliverables: t.contract.artifacts,
        acceptance: t.contract.acceptance,
      };
    });
}
