import { db } from '../store';
import type { Attachment } from '../types';

/** Current evidence only. The board and media history retain the original uploads.
 * A superseded file never fills in for an unreadable or removed replacement. */
export function activeAttachments(rootId:string,limit:number):Attachment[] {
  const store=db();
  const all=store.attachmentsForRoot(rootId,-1);
  if(!all.some(file=>file.mime.startsWith('image/')))return limit<0 ? all : all.slice(0,limit);
  const hidden=new Set<string>();
  const tasks=new Set(all.flatMap(file=>file.taskId ? [file.taskId] : []));
  for(const taskId of tasks) {
    let latest:number|undefined;
    for(const row of store.threadWithAttachments([taskId])) {
      if(row.author!=='person' || row.kind!=='say' || !row.frame?.noteId)continue;
      const note=store.note(row.frame.noteId);
      const edit=note?.imageReplacement;
      if(!edit || note?.taskId!==taskId || !row.attachments?.some(file=>file.id===edit.current))continue;
      if(note.status==='withdrawn') {
        hidden.add(edit.current);
        continue;
      }
      if(note.correctionScope==='turn') {
        if(latest===undefined)for(const candidate of store.personInputCandidates(taskId)) {
          if(store.withdrawnBeforeDelivery([candidate]).size || candidate.frame?.sourceRead)continue;
          latest=candidate.id;
          break;
        }
        if(latest!==row.id) {hidden.add(edit.current);continue;}
      }
      if(note.correctionScope==='conversation' || note.correctionScope==='turn')hidden.add(edit.previous);
      if(row.delivery!=='sent')hidden.add(edit.current);
    }
  }
  const visible=all.filter(file=>!hidden.has(file.id));
  return limit<0 ? visible : visible.slice(0,limit);
}
