import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WORK_DIR } from '../config';
import { db } from '../store';
import type { Run, Task } from '../types';
import { briefChanged } from './brief';
import { artifactBytes } from './artifact-bytes';
import { fileReceipt } from './verify';
import {validateReader} from '../harness/pi-contract';

const hash = (text:string) => createHash('sha256').update(text).digest('hex');
function allowed(task:Task, path:string) {
  const root=process.env.VICBOT_WORK_DIR ?? WORK_DIR;
  return task.meta.taskWorkspace==='1' && task.meta.fileDelivery==='1' && task.meta.workspaceOnly==='1' &&
    task.meta.actorScope==='full' && !task.parentId && task.trust==='workspace' && (!task.web || task.meta.publicLookup==='1') && task.shape==='single' &&
    task.contract.artifacts.includes(path) && !path.startsWith('.') && !/[\/\\:\x00-\x1f]/.test(path) &&
    resolve(task.cwd)===resolve(root,task.id) && !lstatSync(task.cwd).isSymbolicLink() &&
    realpathSync(task.cwd)===join(realpathSync(root),task.id);
}
function prior(task:Task,path:string) {
  return db().deliveryCreation(task.id,path);
}
// The caller checks the live attempt and the enclosing script immediately before entry.
// No asynchronous gap between the grant check and exclusive creation. A crash before
// ledger commit leaves an unknown file that even a byte-identical retry cannot claim.
export function deliverText(task:Task,run:Run,input:unknown) {
  validateReader('deliver_file',input,true);
  const {path,content}=input as {path:string;content:string};
  if(!allowed(task,path) || run.taskId!==task.id || !run.brief || briefChanged(run.brief,task) || !run.attemptId || run.harness!=='pi') throw Error('Unauthorized file delivery');
  const sha256=hash(content), bytes=Buffer.byteLength(content);
  const existing=prior(task,path);
  if(existing && (existing.detail.sha256!==sha256 || existing.detail.brief!==run.brief.hash)) throw Error('Output already exists with another version');
  if(!existing) writeFileSync(join(task.cwd,path),content,{flag:'wx',mode:0o600});
  const observed=fileReceipt(task.cwd,path);
  if(observed.sha256!==sha256 || observed.bytes!==bytes)throw Error('File could not be confirmed. Check the output before retrying.');
  if(!existing)db().ledger({taskId:task.id,runId:run.id,action:'delivery.created',initiator:'engine',device:null,
    detail:{path,sha256,bytes,attempt:run.attemptId,brief:run.brief.hash}});
  return JSON.stringify({ok:true,tool:'deliver_file',result:{path,sha256,bytes,replay:!!existing}});
}
export function deliveredBytes(task:Task,path:string) {
  if(task.status!=='done' || task.resultInvalid || !allowed(task,path)) throw Error('No current delivery');
  const entry=prior(task,path),run=entry?.runId && db().run(entry.runId);
  if(!entry || !run || run.taskId!==task.id || !run.brief || briefChanged(run.brief,task) || entry.detail.brief!==run.brief.hash || run.attemptId!==entry.detail.attempt) throw Error('No matching producer');
  const check=db().checks(task.id).findLast(c=>c.kind==='artifact' && c.receipt && 'path' in c.receipt && c.receipt.path===path);
  const data=artifactBytes(task.cwd,path,64000);
  const digest=createHash('sha256').update(data).digest('hex');
  if(!check?.ok || !check.receipt || !('sha256' in check.receipt) || check.receipt.sha256!==digest || entry.detail.sha256!==digest) throw Error('File changed after delivery');
  return data;
}

export function deliveryReceipts(task:Task) {
  if(task.meta.taskWorkspace!=='1')return '';
  return task.contract.artifacts.flatMap(path=>{
    const entry=prior(task,path),run=entry?.runId && db().run(entry.runId);
    if(!entry || !run || !run.brief || run.taskId!==task.id || run.attemptId!==entry.detail.attempt || run.brief.hash!==entry.detail.brief || briefChanged(run.brief,task) || !allowed(task,path))return [];
    const receipt=fileReceipt(task.cwd,path);
    if(!receipt.exists || receipt.sha256!==entry.detail.sha256 || receipt.bytes!==entry.detail.bytes)return [];
    const id=hash(JSON.stringify([task.id,entry.id,entry.runId,receipt])).slice(0,16);
    const events=db().events(task.id).flatMap(({runId,event})=>runId===run.id && event.kind==='tool' ? [event] : []);
    const names=task.goal.match(/[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu)??[];
    const calls=events.flatMap((e,i)=>{
      if(e.phase!=='start')return [];
      const end=events.slice(i+1).find(f=>f.phase==='end' && f.id===e.id && f.name===e.name && f.parentToolCallId===e.parentToolCallId);
      const file=e.name==='read' && end?.ok && task.meta.inputDir && names.find(n=>end.resultState==='read-ok:'+hash(n));
      return [`${e.name}${file?' '+JSON.stringify(file):''} (${end?.ok===true?'succeeded':end?.ok===false?'failed':'unconfirmed'})`];
    });
    const sequence=calls.length && calls.length===run.toolCalls ? ` Producer operations in start order with completion status: ${calls.join(' → ')}. These establish actions only, not result contents.` : '';
    const inputs=task.meta.inputDir ? ', with read-only access to the chosen input folder' : '';
    return [`[tool-${id}] Core exclusively created ${JSON.stringify(path)} in this task's temporary folder, with overwrite prohibited. The writer had only Code Mode and authorized file creation${inputs}${task.web?', with public lookup permitted':', offline'}, no shell, raw network or other file access. Core reread ${receipt.bytes} bytes, SHA-256 ${receipt.sha256}.${sequence}`];
  }).join('\n');
}
