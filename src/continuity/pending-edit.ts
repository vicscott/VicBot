import { db } from '../store';
import { messageDigest } from '../trace';
import type { Actor, IntakeOptions } from '../engine/tasks';
import type { Task } from '../types';
import { effectiveConversation } from '../context/talk-frame';
import { readableConversation } from '../context/talk-history';
import { grantForTask } from '../context/scope';
import { projectForTask } from '../wake/memory';

// A failed pre-commit decision is *not* a delivered message. The original stays
// in the client outbox. Retain the identity and base without copying its text
// into the conversation or reserving the accepted-message trace.
interface PendingEdit {
  operation: string; digest: string; task_id: string; base: string; project: string;
  labels: string; reason: string; device: string;
}
function operation(opts: IntakeOptions, actor: Actor) {
  const id=opts.clientMsgId?.trim();
  return id ? messageDigest(JSON.stringify([actor.device,id])) : null;
}
function labels(text:string) {
  // Only exact common record identifiers narrow a stop. They never select
  // material, authorize a change or determine the meaning of a user message.
  return [...new Set((text.match(/[\p{Script=Latin}]+[-_]?\d[\w-]*/gu)??[]).map(s=>messageDigest(s.toLowerCase())))];
}
export function checkEditRetry(text:string,opts:IntakeOptions,actor:Actor) {
  const key=operation(opts,actor);
  if(!key)return;
  const row=db().db.query('SELECT * FROM pending_talk_edit WHERE operation=?').get(key) as PendingEdit|null;
  if(!row)return;
  const task=db().task(row.task_id);
  if(row.digest!==messageDigest(text,opts) || row.device!==actor.device || !task ||
      task.id!==(opts.taskId??opts.context) || effectiveConversation(task)?.revision!==row.base)
    throw Error('更正的内容或基版已变化，请核对后重新提交。 The correction or its base changed.');
}
export function deferTalkEdit(text:string,opts:IntakeOptions,actor:Actor,task:Task,reason:string,base:string) {
  const key=operation(opts,actor);
  if(!key || task.role!=='chat' || task.parentId || task.id!==(opts.taskId??opts.context) ||
     !['timeout','budget','provider-failed','provider-unavailable'].includes(reason)) return;
  const current=effectiveConversation(task);
  if(!current || current.revision!==base)return;
  const mentioned=labels(text);
  const matching=labels(current.inputs.map(r=>r.text).join('\n')).filter(s=>mentioned.includes(s));
  db().db.query(`INSERT OR IGNORE INTO pending_talk_edit(operation,digest,task_id,base,project,labels,reason,device)
    VALUES (?,?,?,?,?,?,?,?)`).run(key,messageDigest(text,opts),task.id,base,
      task.meta.projectBound==='1'?projectForTask(task).id:'',JSON.stringify(matching),reason,actor.device);
}
export function closeTalkEdit(text:string,opts:IntakeOptions,actor:Actor,taskId:string) {
  const key=operation(opts,actor);
  if(key)db().db.query('DELETE FROM pending_talk_edit WHERE operation=? AND digest=? AND task_id=? AND device=?')
    .run(key,messageDigest(text,opts),taskId,actor.device);
}
export function pendingTalkEdit(task:Task,actor:Actor,query:string,history:boolean) {
  const project=history && task.meta.projectBound==='1' ? projectForTask(task).id : '';
  const rows=db().db.query(`SELECT * FROM pending_talk_edit WHERE task_id=? OR (project<>'' AND project=?)`).all(task.id,project) as PendingEdit[];
  if(!rows.length)return false;
  const ids=labels(query);
  return rows.some(row=>{
    const source=db().task(row.task_id);
    if(!source || source.status==='cancelled' || source.meta.mergedInto)return false;
    if(source.id!==task.id && !readableConversation(source,{grant:grantForTask(task,actor.scope),actor,
      projectId:project,excludeRootId:task.id,query}))return false;
    const bound=JSON.parse(row.labels) as string[];
    return !ids.length || !bound.length || bound.some(s=>ids.includes(s));
  });
}
