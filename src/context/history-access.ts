import type { SessionRead } from '../types';
import { db } from '../store';
import { memoryOwner } from '../memory/owner';
import { longNotes } from '../wake/memory';

// Each permission check reads the live note versions. Only the structural
// dependency rows can be reused across read-only calls on an unchanged DB.
type Dependency={dst:string;src:string|null;kind:string;id:string;version:string};
const dependencies=new WeakMap<object,{stamp:string;reads:Dependency[]}>();
function dependencyRows() {
  const sql=db().db;
  const revision=()=>JSON.stringify(sql.query('SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version').get());
  const stamp=sql.inTransaction ? null : revision();
  const prior=dependencies.get(sql);
  if(stamp && prior?.stamp===stamp) return prior.reads;
  const reads=sql.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_evidence'").get() ? sql.query(`SELECT DISTINCT dst.conversation_id AS dst,
      CASE WHEN r.value->>'kind'='message' THEN t.conversation_id ELSE src.conversation_id END AS src,
      r.value->>'kind' AS kind,r.value->>'id' AS id,r.value->>'version' AS version
      FROM request_evidence e JOIN conversation_execution dst ON dst.task_id=e.root_id
      JOIN json_each(e.data,'$.batches') b JOIN json_each(b.value,'$.reads') r
      LEFT JOIN thread t ON r.value->>'kind'='message' AND t.id=r.value->>'id'
      LEFT JOIN conversation_execution src ON src.task_id=CASE WHEN r.value->>'kind'='topic' THEN substr(r.value->>'id',4) ELSE r.value->>'id' END
      WHERE r.value->>'kind' IN ('message','task-summary','topic','note')`).all() as Dependency[] : [];
  // Direct Host replies can have no task on their thread row. Resolve the
  // actual destination through the semantic run's trace before falling back
  // to a task binding. Never infer a dependency from the citation text.
  const direct=sql.query(`SELECT DISTINCT COALESCE(answer.conversation_id,dst.conversation_id) AS dst,
      src.conversation_id AS src,'message' AS kind,CAST(src.id AS TEXT) AS id,CAST(src.ts AS TEXT) AS version
    FROM ledger l JOIN json_each(l.detail,'$.answerEvidence') ref
    JOIN thread src ON src.id=CAST(substr(ref.value,instr(ref.value,':')+1) AS INTEGER)
      AND ref.value IN ('thread:'||src.id,'message:'||src.id)
    LEFT JOIN conversation_execution dst ON dst.task_id=l.task_id
    LEFT JOIN trace_span span ON span.task_id=l.task_id AND span.kind='run'
    LEFT JOIN trace tr ON tr.trace_id=span.trace_id
    LEFT JOIN thread answer ON answer.id=tr.answer_row AND answer.trace_id=tr.trace_id
    WHERE l.action='semantic.decide' AND src.conversation_id IS NOT NULL AND COALESCE(answer.conversation_id,dst.conversation_id) IS NOT NULL`).all() as Dependency[];
  reads.push(...direct);
  if(stamp && stamp===revision()) dependencies.set(sql,{stamp,reads});
  return reads;
}

// One synchronous validation of the recorded read set at delivery or resume.
export function historyReadCheck(taskId:string) {
  let access:ReturnType<typeof historyAccess>|undefined;
  return (read:SessionRead):string|null=>{
    if(!['message','task-summary','topic'].includes(read.kind)) return null;
    try {
      const id=read.kind==='message' ? db().threadRow(Number(read.id))?.conversationId :
        memoryOwner(read.kind==='topic' ? read.id.replace(/^tp_/,'') : read.id);
      if(!id || id===memoryOwner(taskId)) return null;
      return (access??=historyAccess()).readable(id) ? null : 'prior conversation is no longer available for recall';
    } catch { return 'could not verify conversation recall permissions'; }
  };
}

/** Rebuild after any await or permission change. Revised notes remain
 * available through their current versioned reader, independently of old transcripts. */
export function historyAccess() {
  const restricted=new Set<string>();
  const revised=new Set<string>();
  const versions=new Map<string,string>();
  const sql=db().db;
  for(const note of longNotes()) {
    if(!note.deleted && note.recall) versions.set(note.id,String(note.version));
    if(!note.deleted && note.recall && note.version===1) continue;
    const owner=memoryOwner(note.source);
    if(!owner) continue;
    if(note.deleted || !note.recall) restricted.add(owner);
    else revised.add(owner);
  }
  const citations=sql.query(`SELECT t.conversation_id AS cid,a.note_id AS note,a.version AS version
    FROM answer_note_source a JOIN thread t ON t.id=a.answer_id WHERE t.conversation_id IS NOT NULL`).all() as
      {cid:string;note:string;version:string}[];
  for(const ref of citations) if(versions.get(ref.note)!==String(ref.version)) restricted.add(ref.cid);
  // Follow message and summary dependencies, including answers that did not
  // cite their source visibly. Keep cycles bounded by the number of owners.
  if(restricted.size || revised.size) {
    const edges=new Map<string,Set<string>>();
    for(const read of dependencyRows()) {
      if(read.kind==='note') {
        if(versions.get(read.id)!==String(read.version)) restricted.add(read.dst);
      } else if(read.src && read.src!==read.dst) {
        const targets=edges.get(read.src)??new Set<string>();
        targets.add(read.dst);
        edges.set(read.src,targets);
      }
    }
    const queue=new Set([...restricted,...revised]);
    for(const source of queue) for(const target of edges.get(source)??[]) {
      restricted.add(target);
      queue.add(target);
    }
  }
  return {
    readableTask:(taskId:string)=>{
      const owner=memoryOwner(taskId);
      return !owner || (!restricted.has(owner) && !revised.has(owner));
    },
    allowed:(id:string)=>!restricted.has(id),
    readable:(id:string)=>!restricted.has(id) && !revised.has(id),
    title:(id:string,title:string)=>revised.has(id)?'原对话':title.slice(0,80),
  };
}
