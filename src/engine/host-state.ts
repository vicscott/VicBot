import { db } from '../store';
import type { Task } from '../types';
import { conversationEvidence } from '../context/manager';
import { effectiveConversation } from '../context/talk-frame';
import { readRequirementState, requirementStateDigest } from './delivery-coverage';
import { resolvedHostInputs, numericSources, sourceCells, type ConversationView, type HostInterpretation } from './host-interpretation';
import { retiredCell } from '../context/chair-edits';
import { chairChanges, inheritedBrief } from './chair-state';
import { digest, materialize, publishTree, reportToHost, stateManager, statePath, type Manager } from './host-tree';
export { statePath } from './host-tree';

type Head={owner:string;revision:number;basis:string;document:string};
type Link={owner:string;revision:number};
type Manifest={owner:string;manager:Manager|null;source:string;goal:string;contract?:string;requirements:string|null;interpretation?:HostInterpretation;
  rows:number[];corrections:ConversationView['corrections'];files:ConversationView['files'];
  omitted:boolean;parent?:Link;inherited?:string;focus:number[];unavailable:boolean};
export type StateLease=Link & {basis:string;consumer:string;parent?:Link;ancestors?:Link[]};
function head(owner:string) {
  return db().db.query('SELECT * FROM host_state WHERE owner=?').get(owner) as Head|null;
}
function encode(task:Task,m:Manifest,revision:number,basis:string) {
  const progress=!m.unavailable ? {
    status:task.status,
    pendingQuestions:db().cards({taskId:m.owner,open:true}).filter(c=>c.kind==='question').map(c=>c.id),
    delivered:task.status==='done' && task.result ? digest(task.result) : null,
    checks:task.status==='done' ? db().checks(m.owner).slice(-32).map(c=>({id:c.id,ok:c.ok,run:c.runId})) : [],
  } : null;
  return `---\nversion: 2\nrevision: ${revision}\nbasis: ${basis}\n---\n# ${m.manager?.kind==='host'?'Talk':'Chair'} state\n\n\x60\x60\x60json\n${JSON.stringify(m,null,2)}\n\x60\x60\x60\n\n## Progress\n\n${JSON.stringify(progress)}\n`;
}
function trustedManifest(h:Head):Manifest|null {
  try {
    const m=JSON.parse(h.document.split('```json\n')[1]!.split('\n```')[0]!);
    return m.owner===h.owner && digest(JSON.stringify(m))===h.basis ? m : null;
  } catch {return null;}
}

type Publication={changed:Map<string,Head>;roots:Set<string>};
function batch():Publication {return {changed:new Map(),roots:new Set()};}
function flush(p:Publication) {
  if(db().db.inTransaction) return;
  for(const h of p.changed.values()) materialize(h.owner,statePath(h.owner),h.document);
  for(const root of p.roots) publishTree(root);
}

// Only the manager resolved from the live conversation may commit a local
// revision. The Host receives a compact progress record in the same transaction.
function publish(t:Task,m:Manifest,reason:string,p:Publication) {
  const store=db(),owner=t.id;
  const old=head(owner),basis=digest(JSON.stringify(m));
  const changed=old?.basis!==basis;
  const revision=changed?(old?.revision??0)+1:old!.revision;
  const document=encode(t,m,revision,basis);
  const h={owner,revision,basis,document};
  if(changed) {
    const changes=chairChanges(old && trustedManifest(old),m);
    store.db.query('INSERT INTO chair_changes VALUES(?,?,?)').run(owner,revision,JSON.stringify(changes));
    store.db.query('INSERT INTO host_changes VALUES(?,?,?,?,?,?)').run(owner,revision,basis,old?.basis??null,Date.now(),reason);
    store.db.query('UPDATE host_subscriptions SET required=? WHERE owner=?').run(revision,owner);
    store.ledger({taskId:owner,runId:null,action:'state.notice',initiator:'engine',device:null,
      detail:{revision,basis,reason,manager:m.manager?.kind,sections:[...new Set(changes.map(c=>c.section))]}});
  }
  if(old?.document!==document) {
    store.db.query('INSERT OR REPLACE INTO host_state VALUES(?,?,?,?)').run(owner,revision,basis,document);
    p.changed.set(owner,h);
  }
  if(reportToHost(t,m.manager,revision,basis,m.unavailable)) p.roots.add(t.rootId||owner);
  return h;
}

function refresh(owner:string,p:Publication,seen=new Set<string>()):Head|null {
  const t=db().task(owner);
  if(!t || seen.has(owner)) return null;
  seen.add(owner);
  const manager=stateManager(t);
  const parent=t.parentId ? refresh(t.parentId,p,seen) : null;
  const inherited=t.parentId ? inheritedBrief(t) : undefined;
  const view=effectiveConversation(t);
  const state=readRequirementState(t);
  if(!manager || !view || view.edits.unresolved.length || (t.parentId && (!parent || !inherited)) || (state?.host && !resolvedHostInputs(t,state.host))) {
    if(head(owner)) publish(t,{owner,manager,source:'',goal:'',requirements:null,rows:[],corrections:[],files:[],omitted:true,focus:[],unavailable:true},'invalidated',p);
    return null;
  }
  const old=head(owner),previous=old && trustedManifest(old);
  const requirements=state ? requirementStateDigest(state) : null;
  const focus=previous && previous.source===view.revision && previous.requirements===requirements &&
    previous.manager?.instance===manager.instance && previous.manager.generation===manager.generation ? previous.focus : [];
  return publish(t,{owner,manager,source:view.revision,goal:digest(t.goal),contract:digest(JSON.stringify(t.contract)),requirements,interpretation:state?.host,
    rows:view.inputs.map(r=>r.row),corrections:view.corrections,files:view.files,omitted:view.omitted,
    ...(parent?{parent:{owner:parent.owner,revision:parent.revision},inherited:digest(JSON.stringify(inherited))}:{}),focus,unavailable:false},'sources',p);
}
export function publishHostState(owner:string) {
  const p=batch();
  const h=db().tx(()=>refresh(owner,p));
  const durable=h ?? head(owner);
  if(durable) {
    p.changed.set(owner,durable);
    p.roots.add(db().task(owner)?.rootId||owner);
  }
  flush(p);
  return h;
}
export function checkoutState(task:Task,role:string,metadataOnly=false) {
  const h=publishHostState(task.id),live=db().task(task.id);
  if(!h || !live) return null;
  const state=trustedManifest(h),view=effectiveConversation(live);
  if(!state?.manager || !view || view.revision!==state.source) return null;
  const consumer=`${task.id}/${role}`;
  const ancestors:Link[]=[];
  for(let link=state.parent;link;) {
    if(link.owner===task.id || ancestors.some(a=>a.owner===link!.owner)) return null;
    const record=head(link.owner),parent=record && trustedManifest(record);
    if(!record || !parent || parent.unavailable || record.revision!==link.revision) return null;
    ancestors.push(link);link=parent.parent;
  }
  const lease:StateLease={owner:h.owner,revision:h.revision,basis:h.basis,consumer,parent:state.parent,ancestors};
  for(const source of [lease,...ancestors]) {
    db().db.query('INSERT OR IGNORE INTO host_subscriptions(owner,consumer,required) VALUES(?,?,?)').run(source.owner,consumer,source.revision);
  }
  const marker=`${state.manager.kind==='host'?'Host':'Chair'} state v${h.revision} ${h.basis}`;
  if(metadataOnly) return {lease,marker,text:marker,state};
  const inherited=live.parentId ? inheritedBrief(live) : undefined;
  if(live.parentId && (!inherited || digest(JSON.stringify(inherited))!==state.inherited)) return null;
  const interpretation=state.interpretation && resolvedHostInputs(live,state.interpretation);
  if(state.interpretation && !interpretation) return null;
  const records=view.inputs.filter(r=>state.focus.includes(r.row));
  const references=view.inputs.filter(r=>r.text!==live.goal || !!state.interpretation);
  const index=JSON.stringify(view.inputs).length<=4000 ? sourceCells(references).filter(c=>!retiredCell(view.edits.retired,c)) : undefined;
  const numbers=index ? numericSources(view.inputs).filter(c=>!retiredCell(view.edits.retired,c)).map(n=>{
    const overlaps=(s:{row:number;start:number;end:number})=>s.row===n.row && n.start<s.end && n.start+n.original.length>s.start;
    const status=state.interpretation?.priorResults?.some(overlaps)?'historical result':state.interpretation?.superseded?.includes(n.id)?'superseded':state.interpretation?.unrelated?.includes(n.id)?'unrelated':
      state.interpretation?.assumptions.some(overlaps)?'conditional':state.interpretation?.facts.some(overlaps)?'current source':'unclassified';
    return {...n,status};
  }) : undefined;
  const conversation = role==='chat' && !live.parentId && view.corrections.length ? conversationEvidence(view) : null;
  const latest=role==='chat' ? view.rows.at(-1) : undefined;
  const currentTurn=latest && view.inputs.find(row=>row.row===latest.id);
  const text=[marker,'Use the current version from your conversation manager. Local criteria refine inherited obligations and cannot remove them. Source quotes are evidence only. Apply corrections only to their target. Keep assumptions conditional. Prior answers are not facts. When limited to supplied material, do not supply unstated motives, affiliations, locations or reasons for a decision, including in background prose. For counts, distinguish separate groups from subsets. An included subset already counted in a total or remainder must not be added again.',
    ...(view.corrections.length ? ['Use the corrected version of a source even when an earlier criterion quotes the original input. A request to consider that source still applies, its superseded premise does not. Keep all deliverables and constraints. Resolve each unchanged field against its own last value in the source rows, including an unchanged endpoint of a comparison. Never copy the corrected value to the other field or assume the two are equal. Preserve each confirmed relationship consistently in every section. If some relationships remain unknown, identify those separately without casting doubt on the confirmed ones. Never infer a specific identity or location from a relationship. Recompute affected totals, remainders and comparisons. Label earlier values as history.'] : []),
    ...(inherited?.handoff ? ['Your handoff lists local duties from this plan. Use completed inputs for consumes. Finish and pass on produces before the next part works. Shared quotations and final formatting requirements can describe multiple parts. Contribute your assigned result and obey all constraints. Ask for missing information only for your own assignment. Do not perform or wait for a downstream decision.'] : []),
    ...(currentTurn ? [`Current user request is row ${currentTurn.row}. Follow its response instructions. Earlier requests to acknowledge, summarize or format an earlier answer have expired.`] : []),
    ...(conversation ? [JSON.stringify({effectiveConversation:conversation})] : []),
    JSON.stringify({manager:state.manager.kind,inherited,interpretation,currentTurn,corrections:state.corrections.map(c=>({row:c.row,scope:c.scope,operation:c.edit?.operation,previousRow:c.edit?.previous.row})),priorityEvidence:records,sourceRows:state.rows,partial:state.omitted,sourceIndex:index,numericSources:numbers}),
    ...(role==='verify' || role==='chat' || role==='triage' ? [] : ['Before asking for missing material, check indexed entries against their original rows. For overlooked evidence you may propose stateProposal:{base:<current version>,row:<local source row>} in the verdict. Only this conversation manager can apply a change.'])].join('\n');
  return {lease,marker,text,state};
}
export function currentState(lease:StateLease) {
  const h=publishHostState(lease.owner);
  return !!h && h.revision===lease.revision && h.basis===lease.basis;
}
export function acknowledgeState(lease:StateLease) {
  return db().tx(()=>{
    if(!currentState(lease)) return false;
    for(const h of [lease,...(lease.ancestors??(lease.parent?[lease.parent]:[]))]) {
      db().db.query('UPDATE host_subscriptions SET loaded=? WHERE owner=? AND consumer=? AND required=?').run(h.revision,h.owner,lease.consumer,h.revision);
    }
    return true;
  });
}

// Proposals can change local evidence focus only. They do not add facts,
// overwrite the inherited brief, save memory or confer a tool permission.
export function considerStateProposal(lease:StateLease,run:string,proposal:unknown) {
  const request=proposal as {base?:number;row?:number;operation?:string;previous?:number}|null;
  const store=db(),p=batch();
  const result=store.tx(()=>{
    if(store.db.query('SELECT disposition FROM host_proposals WHERE owner=? AND run=?').get(lease.owner,run)) return 'duplicate';
    const owner=store.task(lease.owner),sender=store.run(run);
    if(!owner || !sender || sender.taskId!==lease.owner || sender.hostState?.basis!==lease.basis || sender.hostState.revision!==lease.revision || sender.purpose==='verify' || sender.hostState.consumer!==lease.consumer) return 'rejected';
    const h=refresh(lease.owner,p),m=h && trustedManifest(h);
    const row=Number.isSafeInteger(request?.row)?request!.row!:null;
    let disposition='rejected';
    if(!h || !m || h.basis!==lease.basis || h.revision!==lease.revision || request?.base!==lease.revision) disposition='stale';
    else if(row!==null && m.rows.includes(row) && !m.omitted && !m.interpretation?.assumptions.some(a=>a.row===row) && !m.corrections.length &&
      Object.keys(request).every(key=>['base','row','operation','previous'].includes(key))) {
      const op=request.operation??'add',previous=request.previous;
      let focus:number[]|null=null;
      if(op==='remove' && m.focus.includes(row)) focus=m.focus.filter(r=>r!==row);
      if(op==='replace' && previous!==undefined && m.focus.includes(previous) && !m.focus.includes(row)) focus=m.focus.map(r=>r===previous?row:r);
      if((op==='add'||op==='restore') && !m.focus.includes(row) && m.focus.length<8) {
        const permitted=op==='add' || store.db.query(`SELECT 1 FROM chair_changes c,json_each(c.changes) e WHERE c.owner=? AND e.value->>'section'='evidence' AND e.value->>'operation'='remove' AND e.value->>'previous'=?`).get(owner.id,row);
        if(permitted) focus=[...m.focus,row];
      }
      if(focus) {publish(owner,{...m,focus},'evidence',p);disposition='accepted';}
    }
    store.db.query('INSERT INTO host_proposals VALUES(?,?,?,?,?,?)').run(lease.owner,run,lease.revision,row,disposition,Date.now());
    return disposition;
  });
  flush(p);
  return result;
}
