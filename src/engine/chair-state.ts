import { db } from '../store';
import type { Task } from '../types';
import { planHandoffs, readRequirementState, saveRequirementState, type ActiveRequirementState } from './delivery-coverage';
import { readPlanRequirementMap } from './plan-obligations';
import { previousDraft } from './plan-history';
import { stateManager, digest, type Manager } from './host-tree';
import { resolvedHostInputs, type ConversationView, type HostInterpretation } from './host-interpretation';

export type Change={operation:'add'|'remove'|'replace'|'restore';section:'inputs'|'evidence'|'requirements'|'files'|'contract'|'manager'|'inherited'|'scope';previous?:string|number;value?:string|number};
type LocalState={rows:number[];focus:number[];source:string;requirements:string|null;contract?:string;files:ConversationView['files'];manager?:Manager|null;parent?:{owner:string;revision:number};corrections:ConversationView['corrections']};

// A change points to an actual source record or an immutable value in this
// revision. No persistent identifier is minted for a fact, idea or assumption.
export function chairChanges(before:LocalState|null,after:LocalState):Change[] {
  const changes:Change[]=[];
  for(const key of ['rows','focus'] as const) {
    const section=key==='rows'?'inputs':'evidence';
    const old=before?.[key]??[],active=after[key];
    for(const previous of old) if(!active.includes(previous)) {
      const expired=key==='rows' && before?.corrections.some(c=>c.row===previous && c.scope==='turn');
      changes.push({operation:expired?'restore':'remove',section,previous});
    }
    for(const value of active) if(!old.includes(value)) changes.push({operation:'add',section,value});
  }
  for(const key of ['requirements','files','contract','manager','parent','source'] as const) {
    const previous=before?.[key],value=after[key];
    if((previous==null && value==null) || JSON.stringify(previous)===JSON.stringify(value)) continue;
    const section=key==='parent'?'inherited':key==='source'?'scope':key;
    changes.push({operation:previous==null?'add':value==null?'remove':'replace',section,
      ...(previous==null?{}:{previous:digest(JSON.stringify(previous))}),...(value==null?{}:{value:digest(JSON.stringify(value))})});
  }
  return changes;
}

// The parent's live plan, never the child's request or its local copy of an
// assignment, determines which criteria can be delegated into this branch.
export function inheritedBrief(t:Task) {
  const constraints=new Set<string>();
  const seen=new Set([t.id]);
  const criteria:{requirement:string;test:string}[]=[];
  const produces:string[]=[],consumes:string[]=[];
  let child=t;
  let draft: ReturnType<typeof previousDraft> = null;
  while(child.parentId) {
    const parent=db().task(child.parentId);
    if(!parent || parent.rootId!==t.rootId || seen.has(parent.id)) return null;
    seen.add(parent.id);
    if(parent.status==='cancelled'||parent.meta.actorScope==='notify'||!stateManager(parent)) return null;
    for(const constraint of parent.contract.constraints) constraints.add(constraint);
    if(child===t && child.meta.previousDraft) {
      draft=previousDraft(parent,child);
      if(!draft) return null;
    }
    if(child.planKey) {
      const map=readPlanRequirementMap(parent);
      const part=map?.parts.find(p=>p.taskId===child.id && p.planKey===child.planKey);
      if(parent.meta.planRequirementMap && (!part || map?.renewal!==parent.renewals)) return null;
      if(part) {
        const state=readRequirementState(parent);
        const active=state?.items??[];
        if(part.requirementIds.some(id=>!active.some(item=>item.id===id)))return null;
        // A shared quote may describe the entire workflow. Only project duties
        // assigned here by the direct parent's current handoff map.
        const edges=state && child===t ? planHandoffs(state) : [];
        for(const item of active) if(part.requirementIds.includes(item.id)) {
          criteria.push({requirement:item.requirement,test:item.test});
          if(edges.some(e=>e.producer===item.id))produces.push(item.test);
          if(edges.some(e=>e.consumer===item.id))consumes.push(item.test);
        }
      }
    }
    child=parent;
  }
  return {constraints:[...constraints],criteria,...(draft?{previousDraft:draft}:{}),
    ...(produces.length || consumes.length ? {handoff:{produces,consumes}} : {})};
}

// The self-check supplies evidence to its own Chair only. The Chair rechecks
// provenance and the full calculation before committing any enrichment.
export function acceptLocalEvidence(task:Task,runId:string,state:ActiveRequirementState,proposal:HostInterpretation) {
  return db().tx(()=>{
    const live=db().task(task.id),run=db().run(runId);
    if(!live || live.status!=='working' || !run || run.taskId!==live.id || run.purpose==='verify' ||
       !stateManager(live) || live.meta.deliveryRequirements!==task.meta.deliveryRequirements ||
       !state.host || state.host.revision!==proposal.revision || !resolvedHostInputs(live,proposal)) return false;
    const current=readRequirementState(live);
    if(!current || current.revision!==state.revision || !current.host) return false;
    const original=current.host;
    if(original.facts.some(f=>!proposal.facts.some(n=>n.digest===f.digest && n.row===f.row && n.start===f.start))) return false;
    const next={...original,facts:proposal.facts,fields:proposal.fields};
    if(!resolvedHostInputs(live,next))return false;
    return !!saveRequirementState(live.id,{...current,host:next,revision:current.revision+1});
  });
}
