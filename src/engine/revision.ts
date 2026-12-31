import {db} from '../store';
import type {ThreadRow,SessionRead} from '../types';
import {requestEvidenceForAttempt} from '../continuity/request-evidence';
import {sessionReadProblem} from '../governance/read-ledger';

// A revision addresses two immutable rows. Never take the original request from
// client text, a nearby message, or the current task title.
export function revisionSource(answer:ThreadRow) {
  if(!answer.traceId || !answer.conversationId || answer.author!=='host' || answer.kind!=='report' || answer.delivery!=='sent') return null;
  const rows=db().db.query(`SELECT id FROM thread WHERE conversation_id=? AND trace_id=? AND id<?
    AND author='person' AND kind='say' AND delivery='sent' LIMIT 2`).all(answer.conversationId,answer.traceId,answer.id) as {id:number}[];
  if(rows.length!==1) return null;
  const source=db().threadRow(rows[0]!.id);
  if (!source || source.frame?.noteId && db().notes(source.taskId!).find(n=>n.id===source.frame?.noteId)?.status==='withdrawn') return null;
  return source;
}

export function requestedRevision(taskId:string,trace:string|null|undefined) {
  if(!trace) return;
  const row=db().db.query(`SELECT id FROM thread WHERE task_id=? AND trace_id=? AND author='person' AND kind='say' AND delivery='sent' ORDER BY id DESC LIMIT 1`).get(taskId,trace) as {id:number}|null;
  const quote=row && db().threadRow(row.id)?.quote;
  return quote?.revision;
}

// A script that only inspected api(), a different run, or a failed child cannot
// establish that this answer was checked. Empty searches are gaps, not evidence.
export function independentRead(read:SessionRead,excluded:ReadonlySet<string>) {
  if (read.kind==='memory-epoch' || read.kind==='topic' || read.kind==='task-summary') return false;
  if (read.kind==='message' && excluded.has(read.id.replace(/^thread:/,''))) return false;
  return !sessionReadProblem(read);
}

export function verificationReads(taskId:string,runId:string) {
  const events=db().events(taskId).flatMap(e=>e.runId===runId && e.event.kind==='tool' ? [e.event] : []);
  const scripts=new Set(events.filter(e=>e.name==='codemode' && e.phase==='end' && e.ok && e.id).map(e=>e.id));
  const calls=events.filter(e=>e.parentToolCallId && scripts.has(e.parentToolCallId) && e.phase==='end' && e.ok &&
    ['attachment_read','memory_search','memory_recall','memory_find','memory_read','wiki_read','wiki_search','source_read','source_search','knowledge_query'].includes(e.name));
  const attempt=db().run(runId)?.attemptId;
  const record=requestEvidenceForAttempt(taskId,attempt);
  const request=record?.personRowId && db().threadRow(record.personRowId);
  const answer=request && request.quote && db().threadRow(request.quote.rowId);
  const original=answer && revisionSource(answer);
  if(!request || !answer || !original || request.conversationId!==answer.conversationId || request.quote?.revision!=='verify') return [];
  const excluded=new Set([request.id,answer.id,original.id].map(String));
  return calls.map(call=>({...call,independent:record!.batches.some(batch=>batch.complete && batch.source==='tool' &&
    batch.runId===runId && batch.attemptId===attempt && !!call.id && batch.callId===call.id &&
    batch.reads.some(read=>independentRead(read,excluded)))}));
}
