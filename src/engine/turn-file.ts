import {createHash} from 'node:crypto';
import {basename,dirname} from 'node:path';
import {stillAuthorized} from '../pending-say';
import {blobPath} from '../attachments';
import {requestEvidenceForAttempt} from '../continuity/request-evidence';
import {captureToolRead} from '../governance/read-ledger';
import {db} from '../store';
import {artifactBytes} from './artifact-bytes';

// Bind only small, complete plain-text uploads from this exact full-scope turn.
// Neither a filename nor a model-supplied path grants access to a blob.
export function turnFiles(taskId:string,attempt:string) {
  const store=db(), task=store.task(taskId);
  if(!task || task.parentId || task.role!=='chat' || task.meta.actorScope!=='full' || !task.meta.actorDevice || !stillAuthorized({device:task.meta.actorDevice,scope:'full'})) return [];
  const record=requestEvidenceForAttempt(taskId,attempt);
  const row=record?.personRowId && store.threadRow(record.personRowId);
  if(!row || row.taskId!==taskId || row.traceId!==record?.traceId || row.author!=='person' || row.kind!=='say' || row.delivery!=='sent' ||
    store.withdrawnBeforeDelivery([row]).size || (row.frame?.noteId && store.note(row.frame.noteId)?.status==='withdrawn'))return [];
  return (row.attachments??[]).flatMap((ref,index)=>{
    const file=store.storedAttachment(ref.id);
    if(!file || file.taskId!==taskId || file.rootId!==taskId || file.device!==task.meta.actorDevice || file.status!=='ready' ||
       file.mime!=='text/plain' || file.textTruncated || file.bytes>8192 || !file.text.trim() || !/^[a-f0-9]{64}$/.test(file.sha256))return [];
    return [{index:index+1,id:file.id,version:String(file.updatedAt),hash:file.sha256}];
  });
}

export function readTurnFile(taskId:string,attempt:string,bound:ReturnType<typeof turnFiles>,input:unknown) {
  const original=bound.find(f=>f.index===(input as {index?:number})?.index);
  const live=original && turnFiles(taskId,attempt).find(f=>f.index===original.index && f.id===original.id && f.version===original.version && f.hash===original.hash);
  if(!live)throw Error('Attachment permission or version changed');
  const path=blobPath(live.hash);
  const bytes=artifactBytes(dirname(path),basename(path),8192);
  if(createHash('sha256').update(bytes).digest('hex')!==live.hash)throw Error('Attachment changed');
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  captureToolRead({kind:'attachment',id:live.id,version:live.version});
  return JSON.stringify({ok:true,tool:'attachment_read',result:{id:live.id,version:live.version,text}});
}
