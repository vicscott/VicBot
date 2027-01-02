import { afterEach,beforeEach,expect,test } from 'bun:test';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store,closeDb,db,useStore } from '../src/store';
import { createTask } from '../src/engine/create';
import { checkoutState,currentState,acknowledgeState,considerStateProposal,statePath,publishHostState } from '../src/engine/host-state';
import { hostTree,treePath } from '../src/engine/host-tree';
import { ensureBranchChair,replaceChair,endChair,pauseChair,resumeChair } from '../src/workspace/binding';
import { bindEdit, bindPositions, editCandidates, nextEditView, applyEdits, type ChairEdit } from '../src/context/chair-edits';
import { decideTalkRequestSemantics, matchesPreviousValue, NO_TALK_REQUEST } from '../src/answer/talk-semantic';
import { rememberAccepted } from '../src/engine/loop';
import { localCorrectionDuration } from '../src/semantics/intake';
import { SemanticService, setSemanticServiceForTest } from '../src/semantics';
import { semanticTestService } from './semantic-stub';
import { effectiveConversation, reviewPersonEvidence } from '../src/context/talk-frame';
import { bindHostInputs, resolvedHostInputs } from '../src/engine/host-interpretation';
import { startHostPublisher,watchState } from '../src/engine/host-publisher';
import { readReviewVerdict } from '../src/engine/verdict';
import { answerEvidence, resolveAnswerEvidence, coverageProblem, resolveRequirementState } from '../src/engine/delivery-coverage';
import { sanitizeDeliveredText } from '../src/answer/presentation';
import type {Task,Run} from '../src/types';
let home:string;
beforeEach(()=>{home=mkdtempSync(join(tmpdir(),'vic-chair-'));useStore(new Store(join(home,'state.db')));});
afterEach(()=>{closeDb();rmSync(home,{recursive:true,force:true});});
function root(){return createTask({goal:'Global report',role:'explore',route:'explore',effort:'quick',cwd:home,contract:{constraints:['Use English'],acceptance:[],artifacts:[]},meta:{actorScope:'full',actorDevice:'local'}});}
function child(parent:Task,name:string){
  const t=createTask({goal:name,route:'explore',effort:'quick',parent,planKey:name,cwd:home});
  const chair=ensureBranchChair(t.id,t.rootId)!;
  return {t,chair};
}
function say(t:Task,text:string){return db().addThread({taskId:t.id,author:'person',kind:'say',text,cardId:null,pointer:null,delivery:'sent'});}
function restart(){const file=db().path;closeDb();useStore(new Store(file));}

test('Host indexes Chair reports without importing branch material or invalidating sibling work',()=>{
  const main=root(),a=child(main,'part1'),b=child(main,'part2');
  const sub=child(a.t,'part3');
  say(a.t,'PRIVATE_LOCAL_MATERIAL');
  const before=checkoutState(main,'plan')!,other=checkoutState(b.t,'explore')!;
  const first=checkoutState(a.t,'explore')!,leaf=checkoutState(sub.t,'explore')!;
  expect(before.state.manager?.kind).toBe('task-chair');
  expect(first.state.manager?.instance).toBe(a.chair.instanceId);
  expect(leaf.text).toContain('Use English');
  expect(leaf.text).not.toContain('PRIVATE_LOCAL_MATERIAL');
  say(a.t,'BRANCH_CHANGE');publishHostState(a.t.id);
  expect(currentState(first.lease)).toBeFalse();
  expect(currentState(leaf.lease)).toBeFalse();
  expect(currentState(before.lease)).toBeTrue();
  expect(currentState(other.lease)).toBeTrue();
  const tree=hostTree(main.id);
  expect(tree.nodes.map(n=>n.owner).sort()).toEqual([main.id,a.t.id,b.t.id,sub.t.id].sort());
  expect(tree.nodes.find(n=>n.owner===sub.t.id)?.parent).toBe(a.t.id);
  expect(readFileSync(treePath(main.id),'utf8')).not.toContain('PRIVATE_LOCAL_MATERIAL');
  expect(readFileSync(statePath(a.t.id),'utf8')).toContain('branch-chair');
  restart();expect(hostTree(main.id)).toEqual(tree);
  expect(currentState(other.lease)).toBeTrue();
});

function addChange(t:Task,text:string,edit:ChairEdit,scope:'turn'|'conversation'='conversation') {
  const note=db().putNote({id:crypto.randomUUID(),taskId:t.id,text,correctionScope:scope,chairEdit:edit,mode:'push',status:'read',device:'local',createdAt:Date.now(),readAt:Date.now()});
  return db().addThread({taskId:t.id,kind:'say',author:'person',text,cardId:null,pointer:null,delivery:'sent',frame:{decision:'continue',taskId:t.id,reason:'explicit',confidence:1,alt:null,noteId:note.id}});
}
test('a source-bound change preserves unrelated counts and excludes obsolete values through restart and expiry',()=>{
  const t=root();say(t,'发放 130 份，回收 94 份，无效 7 份。');
  const view=()=>effectiveConversation(t)!;
  const original=checkoutState(t,'explore')!;
  const text='本会话回收改为 96 份，其他不变。';
  const edit=bindEdit(view().inputs,text,{operation:'replace',previous:'回收 94 份',replacement:'本会话回收改为 96 份'})!;
  addChange(t,text,edit);restart();
  expect(currentState(original.lease)).toBeFalse();
  expect(view().edits.unresolved).toEqual([]);
  const current=checkoutState(t,'explore')!;
  expect(current.text).not.toContain('回收 94 份');
  for (const role of ['plan','verify']) {
    const handoff = checkoutState(t,role)!;
    expect(handoff.text).toContain('Use the corrected version of a source');
    expect(handoff.text).toContain('96 份');
    expect(handoff.text).not.toContain('回收 94 份');
  }
  for(const value of ['130','96','7'])expect(current.text).toContain(value+' 份');
  const goal='报告有效回收数和百分比，保留一位小数。';
  const spec={activeFacts:['发放 130 份','无效 7 份','本会话回收改为 96 份'],percentNumerator:['s4','-s3'],percentDenominator:['s1'],percentSource:goal,percentPlaces:1,supersededSourceIds:['s2']};
  const bound=bindHostInputs(view(),spec,[goal])!;
  expect(resolvedHostInputs(t,bound)).toMatchObject({computedPercentage:'68.5%',computedCounts:{numerator:'89',denominator:'130'}});
  expect(bindHostInputs(view(),{...spec,activeFacts:['回收 94 份']},[goal])).toBeNull();
  const turn='临时取回收 88 份';
  addChange(t,turn,bindEdit(view().inputs,turn,{operation:'replace',previous:'本会话回收改为 96 份',replacement:turn})!,'turn');
  expect(checkoutState(t,'chat')!.text).not.toContain('本会话回收改为 96 份');
  say(t,'继续');restart();
  const restored=checkoutState(t,'chat')!;
  expect(restored.text).toContain('96 份');expect(restored.text).not.toContain('88 份');
  expect(restored.text).not.toContain('94 份');
});

test('the next correction sees the original record once the temporary overlay expires',()=>{
  const prior=[{row:11,text:'发放 130 份，回收 120 份，无效 7 份。'}];
  const temp='仅本轮改为 88 份';
  const spec={operation:'replace',previousPosition:2,replacementPosition:1};
  const edit=bindPositions(prior,temp,spec)!;
  const active=nextEditView([...prior,{row:12,text:temp}],[{row:12,scope:'turn',edit}]);
  expect(active).toEqual({prior,retired:[],unresolved:[]});
  const message='仅在当前对话中更正回收数为 96 份，其他数字不变。只回复收到。';
  const next=bindPositions(active.prior,message,spec)!;
  expect(next.previous).toEqual(edit.previous);
  expect(message.slice(next.replacement!.start,next.replacement!.end)).toBe('仅在当前对话中更正回收数为 96 份');
  expect(applyEdits([...prior,{row:13,text:message}],[{row:13,edit:next}])).toEqual({retired:[edit.previous],unresolved:[]});
  for(const previousPosition of [0,0.5,88,'2'])expect(bindPositions(prior,temp,{...spec,previousPosition})).toBeNull();
});

test('repeated corrections can only replace the current cell, while explicit restore can target history',()=>{
  const t=root(), initial=say(t,'演练记录：发出 160 份，回收 105 份，无效 9 份。先只回复收到。');
  const snapshot=()=>{
    const v=effectiveConversation(t)!;
    return nextEditView(v.inputs,v.corrections);
  };
  const first='在本对话中，将回收份数更正为 109 份。其他记录不变，只回复收到。';
  const spec={operation:'replace',previousPosition:3,replacementPosition:2};
  const change=bindPositions(snapshot().prior,first,spec)!;
  const updated=addChange(t,first,change);
  restart();
  const {prior,retired}=snapshot(), candidates=editCandidates(prior,retired);
  expect(candidates.restoreOnly).toEqual([{restorePosition:3,quote:'回收 105 份'}]);
  expect(candidates.prior.some(c=>c.position===3 || c.quote.includes('105'))).toBeFalse();
  const live=candidates.prior.find(c=>c.quote.includes('109'))!;
  const second='在本对话中，再把回收数改为 113 份。其他数字不变，先回复收到。';
  expect(bindPositions(prior,second,spec,retired)).toBeNull();
  expect(bindPositions(prior,second,{operation:'remove',previousPosition:3},retired)).toBeNull();
  expect(bindPositions(prior,second,{operation:'restore',restorePosition:live.position},retired)).toBeNull();
  expect(bindPositions(prior,second,{...spec,previousPosition:live.position,restorePosition:3},retired)).toBeNull();
  const next=bindPositions(prior,second,{...spec,previousPosition:live.position},retired)!;
  expect(next.previous.row).toBe(updated.id);
  addChange(t,second,next);restart();
  const final=snapshot();
  expect(final.retired.map(r=>r.row)).toEqual([initial.id,updated.id]);
  const current=checkoutState(t,'chat')!.text;
  for(const count of ['160','113','9'])expect(current).toContain(`${count} 份`);
  for(const count of ['105','109'])expect(current).not.toContain(`${count} 份`);
  const restore=bindPositions(final.prior,'恢复最初值',{operation:'restore',restorePosition:3},final.retired)!;
  addChange(t,'恢复最初值',restore);
  expect(snapshot().retired).toHaveLength(2);
  expect(bindPositions(snapshot().prior,second,spec,snapshot().retired)?.previous).toEqual(change.previous);
});

test('review separates superseded excerpts from the current evidence without losing any source text',()=>{
  const task = root();
  const original = say(task, 'Sent 160, returned 105, invalid 9.');
  const first = 'Returned 109, retain exclusions';
  const second = 'Returned 113';
  const view = () => effectiveConversation(task)!;
  const replace = (previous:string, text:string, replacement:string) =>
    addChange(task,text,bindEdit(view().inputs,text,{operation:'replace',previous,replacement})!);
  const edit = replace('returned 105', first, 'Returned 109');
  replace('Returned 109',second,second);
  restart();
  const read = () => JSON.parse(reviewPersonEvidence(task)!.split('\n').at(-1)!);
  const evidence = read();
  expect(evidence.superseded.map((s:{text:string})=>s.text)).toEqual(['returned 105','Returned 109']);
  expect(JSON.stringify(evidence.current)).not.toContain('Returned 109');
  expect(JSON.stringify(evidence.current)).toContain('retain exclusions');
  for (const input of view().inputs) {
    const spans = [...evidence.current, ...evidence.superseded].filter(s=>s.row===input.row).sort((a,b)=>a.start-b.start);
    expect(spans.map(s=>s.text).join('')).toBe(input.text);
  }
  const host = bindHostInputs(view(),{activeFacts:['Sent 160',second,'invalid 9'],percentNumerator:['s5','-s3'],percentDenominator:['s1'],
    percentPlaces:1,percentSource:task.goal,supersededSourceIds:['s2','s4']},[task.goal])!;
  const active = resolvedHostInputs(task, host)!;
  expect(active.computedCounts).toEqual({numerator:'104',denominator:'160'});
  expect(JSON.stringify(active.corrections)).not.toContain('Returned 109');
  expect(active.corrections[0]).toMatchObject({row:edit.id,previousRow:original.id});
  addChange(task,'Restore the original',bindEdit(view().inputs,'Restore the original',{operation:'restore',previous:'returned 105'})!);
  expect(JSON.stringify(read().current)).toContain('returned 105');
  expect(JSON.stringify(read().current)).not.toContain('Returned 113');
  expect(resolvedHostInputs(task,host)).toBeNull();
  db().db.query('UPDATE thread SET text=? WHERE id=?').run('Sent 160, returned 106, invalid 9.',original.id);
  expect(reviewPersonEvidence(task)).toBeNull();
});

test('a conversation correction stays in versioned state instead of a second task fact',()=>{
  const t=root(); say(t,'Returned 105');
  const text='Use 109 in this chat';
  addChange(t,text,bindPositions(effectiveConversation(t)!.inputs,text,{operation:'replace',previousPosition:1,replacementPosition:1})!);
  db().patchTask(t.id,{status:'done',result:'Acknowledged'});
  rememberAccepted(t.id,{decision:'pass',reason:'saved',remember:[{key:'returns',text:'Previously 105, now 109',scope:'short'}]});
  expect(db().ledgerRows(t.id).filter(r=>r.action==='memory.commit')).toHaveLength(0);
  expect(effectiveConversation(t)!.corrections).toHaveLength(1);
});

test('an adjustment adds an input without retiring or echoing the original measurement', async()=>{
  const t=root(); say(t,'Returned 105');
  const text='Exclude 9 duplicates from the returned count and revise the report.';
  let previousPosition=1;
  setSemanticServiceForTest(new SemanticService({provider:{id:'adjustment',async run(){
    return {output:{values:{duration:'conversation',source:'Exclude 9 duplicates',operation:'adjust',previousPosition,localOnly:true,echoReplacement:true}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{taskId:t.id},{device:'local',scope:'full'},t,t);
  try {
    const result=await run();
    expect(result).toEqual({duration:'conversation',localOnly:false});
    expect(effectiveConversation(t)?.edits.retired).toHaveLength(0);
    previousPosition=99;
    expect(await run()).toBeNull();
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('a Task correction preserves the rest of a compound source unless the entire record is replaced',async()=>{
  const t=createTask({goal:'Revise estimate',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,'Samples rose from 42 to 62');
  const text='Correct the second count to 57';
  let wholeRecord:boolean|undefined;
  setSemanticServiceForTest(new SemanticService({provider:{id:'partial-edit',async run(){
    return {output:{values:{duration:'conversation',operation:'replace',source:text,...(wholeRecord===undefined?{}:{wholeRecord}),previousPosition:1,replacementPosition:1,localOnly:true,echoReplacement:true}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{taskId:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    wholeRecord=false;
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    wholeRecord=true;
    expect((await run())?.chairChange?.edit.operation).toBe('replace');
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('a verified comparison keeps the other endpoint even if a single correction claims the whole source',async()=>{
  const goal='Sales rose from 30 to 48, report the increase';
  const t=createTask({goal,route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,
    contract:{constraints:[],artifacts:[],acceptance:[{id:'review',kind:'judge',rubric:'Check the increase'}]},meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,goal);
  let source='The second value was 44';
  setSemanticServiceForTest(new SemanticService({provider:{id:'comparison',async run({request}){
    return {output:{values:request.requestId.endsWith(':duration')
      ? {duration:'conversation',operation:'replace',source,wholeRecord:true,previousPosition:1,replacementPosition:1,localOnly:false}
      : {product:'completed',quotes:['report the increase'],tests:['Report growth'],activeFacts:['Sales rose from 30 to 48']}}};
  }},cacheTtlMs:0}));
  try {
    expect(await resolveRequirementState(t,goal,'baseline')).toHaveProperty('state');
    const run=()=>localCorrectionDuration(source,{taskId:t.id},{device:'local',scope:'full'},t,db().task(t.id));
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    source='Replace both values with 35 and 44';
    expect((await run())?.chairChange?.edit.operation).toBe('replace');
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('a qualifier on how to compare lists cannot retire a list as a side effect',async()=>{
  const t=createTask({goal:'Compare cohorts',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  const original='Group A: Rose、Fern、Moss';
  say(t,original+', Group B: Fern、Moss、Elm');
  const text='Identifiers are local to each group, revise the overlap';
  let wholeRecord:boolean|undefined;
  setSemanticServiceForTest(new SemanticService({provider:{id:'list-qualifier',async run(){
    return {output:{values:{duration:'conversation',operation:'replace',source:'Identifiers are local to each group',previousPosition:1,replacementPosition:1,localOnly:false,...(wholeRecord===undefined?{}:{wholeRecord})}}};
  }},cacheTtlMs:0}));
  const run=(s:string)=>localCorrectionDuration(s,{taskId:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run(text)).toEqual({duration:'conversation',localOnly:false});
    wholeRecord=false;
    expect(await run(text)).toEqual({duration:'conversation',localOnly:false});
    wholeRecord=true;
    const replacement='Group A: Rose、Pine, Identifiers are local to each group';
    const change=await run(replacement);
    expect(change?.chairChange?.edit.operation).toBe('replace');
    addChange(t,replacement,change!.chairChange!.edit);
    expect(bindHostInputs(effectiveConversation(t)!,{activeFacts:[original]},[replacement])).toBeNull();
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('a whole-record claim cannot turn a restriction into a replacement of a list',async()=>{
  const t=createTask({goal:'Review deliveries',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  const old='北仓代号为松、柏、杨',other='南仓代号为柳、杨、槐';
  say(t,old+'，'+other);
  let clause='代号只在各自仓库内有效',reply:Record<string,string>={qualifier:clause},calls=0;
  setSemanticServiceForTest(new SemanticService({provider:{id:'list-change',async run({request}){
    calls++;
    if(request.requestId.includes(':replacement-source:'))return {output:{values:reply}};
    return {output:{values:{operation:'replace',duration:'conversation',source:clause,previousPosition:1,replacementPosition:2,wholeRecord:true,localOnly:false}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration('更正，'+clause+'，请修订核对表',{context:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    expect(calls).toBe(2);
    for(reply of [{},{qualifier:'各自仓库'},{qualifier:'请修订核对表'},{previous:old,qualifier:clause}])expect(await run()).toBeNull();
    clause='北仓完整清单改为仅柳';
    reply={previous:other,replacement:clause};expect(await run()).toBeNull();
    reply={previous:old,replacement:clause};expect((await run())?.chairChange?.edit.operation).toBe('replace');
    clause='北仓完整清单改为槐、杉';calls=0;
    expect((await run())?.chairChange?.edit.operation).toBe('replace');expect(calls).toBe(1);
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('a confirmed list edit with a parenthesized old value keeps the other entries available',async()=>{
  const list='库存为东17箱、西9箱、南23箱',goal=list+'，请报告库存合计';
  const t=createTask({goal,route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,
    contract:{constraints:[],artifacts:[],acceptance:[{id:'review',kind:'judge',rubric:'Check stock'}]},meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,goal);
  let source='西区应为11箱',clause='本次更正'+source+'（原为9箱）';
  setSemanticServiceForTest(new SemanticService({provider:{id:'list-unit',async run({request}){
    const values=request.requestId.endsWith(':duration')
      ? {duration:'conversation',operation:'replace',source,wholeRecord:true,previousPosition:1,replacementPosition:1,localOnly:true}
      : request.requestId.includes(':replacement-source:') ? {previous:list,replacement:clause}
      : {product:'completed',quotes:['请报告库存合计'],tests:['计算库存总量'],activeFacts:[list]};
    return {output:{values}};
  }},cacheTtlMs:0}));
  try {
    expect(await resolveRequirementState(t,goal,'baseline')).toHaveProperty('state');
    const run=()=>localCorrectionDuration(clause,{context:t.id},{device:'local',scope:'full'},t,db().task(t.id));
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    clause=source='库存全部改为东11箱、西12箱';
    expect((await run())?.chairChange?.edit.operation).toBe('replace');
    clause=source='新清单只剩西11箱和南12箱';
    expect((await run())?.chairChange?.edit.operation).toBe('replace');
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('a verified single measurement remains replaceable when the rest of the message is retained',async()=>{
  const operation='借出4本',goal='馆藏18本，'+operation+'，现存14本。请核对库存';
  const t=createTask({goal,route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,
    contract:{constraints:[],artifacts:[],acceptance:[{id:'review',kind:'judge',rubric:'Check inventory'}]},meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,goal);
  const source='借出改成6本',text=source+'，请重算库存，其他记录不变';
  let position=2;
  setSemanticServiceForTest(new SemanticService({provider:{id:'one-field',async run({request}){
    return {output:{values:request.requestId.endsWith(':duration')
      ? {duration:'conversation',operation:'replace',source,wholeRecord:false,previousPosition:position,replacementPosition:1,localOnly:false}
      : {product:'completed',quotes:['请核对库存'],tests:['核算剩余数量'],activeFacts:['馆藏18本',operation,'现存14本']}}};
  }},cacheTtlMs:0}));
  try {
    expect(await resolveRequirementState(t,goal,'baseline')).toHaveProperty('state');
    const run=()=>localCorrectionDuration(text,{context:t.id},{device:'local',scope:'full'},t,db().task(t.id));
    position=4;expect((await run())?.chairChange).toBeUndefined();position=2;
    const change=await run();
    expect(change?.chairChange?.edit.operation).toBe('replace');
    addChange(t,text,change!.chairChange!.edit);
    const view=effectiveConversation(t)!;
    expect(bindHostInputs(view,{activeFacts:[operation]},[text])).toBeNull();
    expect(bindHostInputs(view,{activeFacts:['馆藏18本',source],priorResultIds:['s3']},[text])?.priorResults).toHaveLength(1);
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('a two-clause restriction on a list must match the contiguous source at the same position',async()=>{
  const t=createTask({goal:'Compare stock records',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  const old='东库编号为松、柏、杨';
  say(t,old+'，西库编号为杨、槐');
  const clause='编号只在各库内有效',rule=clause+'，不能合并统计';
  let qualifier=rule,source=clause,previous='',replacement='',duration='conversation',calls=0;
  setSemanticServiceForTest(new SemanticService({provider:{id:'list-scope',async run({request}){
    calls++;
    return {output:{values:request.requestId.includes(':replacement-source:')?{previous,replacement,qualifier}:
      {operation:'replace',duration,source,previousPosition:1,replacementPosition:2,wholeRecord:true,localOnly:false}}};
  }},cacheTtlMs:0}));
  const run=(message=`补充，${rule}。请修订核对表`)=>localCorrectionDuration(message,{context:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    expect(calls).toBe(2);
    expect(effectiveConversation(t)?.edits.retired).toHaveLength(0);
    for(qualifier of [rule.slice(0,-1),clause+'，请修订核对表','补充，'+clause,'不能合并统计。请修订核对表',rule+'。请修订核对表']) expect(await run()).toBeNull();
    qualifier=rule;
    expect(await run(`补充，${rule}。${rule}`)).toBeNull();
    expect(await run(`补充，${clause}，有新记录，不能合并统计`)).toBeNull();
    source='补充';expect(await run()).toBeNull();source=clause;
    previous=old;expect(await run()).toBeNull();previous='';
    replacement=clause;expect(await run()).toBeNull();replacement='';
    duration='unclear';expect(await run()).toBeNull();
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('a new observation in a read-only Task does not implicitly withdraw a prior result or resolve ambiguity',async()=>{
  const t=createTask({goal:'Check continuity',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,'Records are local to their groups');
  const text='The reviewer supplied a mapping, revise the report';
  let duration='conversation';
  let previousPosition:number|undefined;
  setSemanticServiceForTest(new SemanticService({provider:{id:'added-fact',async run(){
    return {output:{values:{operation:'omit',duration,source:'The reviewer supplied a mapping',localOnly:false,...(previousPosition?{previousPosition}:{})}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{taskId:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    duration='unclear'; expect(await run()).toBeNull();
    duration='conversation'; previousPosition=1; expect(await run()).toBeNull();
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('a corrected operand leaves the previous derived result available only for comparison',()=>{
  const t=root(); say(t,'Received 15, reviewed 6, remaining 9');
  const message='Actually reviewed 8, recalculate the rest';
  addChange(t,message,bindPositions(effectiveConversation(t)!.inputs,message,{operation:'replace',previousPosition:2,replacementPosition:1})!);
  const view=effectiveConversation(t)!;
  const values={activeSourceIds:['s1','s4'],activeFacts:['Received 15','Actually reviewed 8'],priorResultIds:['s3']};
  const host=bindHostInputs(view,values,[message])!;
  const current=resolvedHostInputs(t,host)!;
  expect(current.facts.map(s=>s?.text)).toEqual(values.activeFacts);
  expect(current.priorResults?.map(s=>s?.text)).toEqual(['remaining 9']);
  for(const id of ['s4','s2','s99']) expect(bindHostInputs(view,{...values,priorResultIds:[id]},[message])).toBeNull();
  expect(bindHostInputs(view,{...values,activeFacts:[...values.activeFacts,'remaining 9']},[message])).toBeNull();
  expect(bindHostInputs(view,{...values,activeSourceIds:['s1','s3','s4']},[message])).toBeNull();
  say(t,'Newer source'); expect(resolvedHostInputs(t,host)).toBeNull();
});

test('a threshold supplied alongside a correction stays a condition even if the secondary index selects it',()=>{
  const t=root(); say(t,'Received 15, issued 6');
  const text='Actually received 18, check if at least 10 remain';
  addChange(t,text,bindPositions(effectiveConversation(t)!.inputs,text,{operation:'replace',previousPosition:1,replacementPosition:1})!);
  const view=effectiveConversation(t)!;
  const inputs={activeSourceIds:['s2','s3','s4'],activeFacts:['issued 6','Actually received 18'],assumptions:['if at least 10 remain']};
  const host=bindHostInputs(view,inputs,[text]);
  expect(host).not.toBeNull();
  const current=resolvedHostInputs(t,host!)!;
  expect(current.facts.map(s=>s?.text)).toEqual(inputs.activeFacts);
  expect(current.assumptions.map(s=>s?.text)).toEqual(inputs.assumptions);
  expect(bindHostInputs(view,{...inputs,activeFacts:[...inputs.activeFacts,'10 remain']},[text])).toBeNull();
});

test('the same scenario quoted as an assumption and a fact stays conditional, even when indexed',()=>{
  const t=root(); say(t,'Base 82, assume 7 hours, for 6 days');
  const view=effectiveConversation(t)!;
  const assumptions=['assume 7 hours, for 6 days'];
  const values={activeSourceIds:['s1','s2','s3'],activeFacts:['Base 82',...assumptions],assumptions};
  const host=bindHostInputs(view,values,[])!;
  const current=resolvedHostInputs(t,host)!;
  expect(current.facts.map(s=>s?.text)).toEqual(['Base 82']);
  expect(current.assumptions.map(s=>s?.text)).toEqual(assumptions);
  expect(bindHostInputs(view,{...values,activeFacts:['Base 82']},[])).toBeNull();
  expect(bindHostInputs(view,{...values,activeFacts:['Base 82','assume 7 hours']},[])).toBeNull();
});

test('a Task qualifier can omit the field operation but cannot silently discard a locator',async()=>{
  const t=createTask({goal:'Inspect lists',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,'Lists use codes');
  const text='The codes are local, revise the comparison';
  let previousPosition:number|null=null,operation='omit';
  setSemanticServiceForTest(new SemanticService({provider:{id:'qualify',async run(){
    return {output:{values:{operation,duration:'conversation',source:'revise the comparison',previousPosition,localOnly:null,replacementPosition:null}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{context:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    previousPosition=1;expect(await run()).toBeNull();
    previousPosition=null;operation='unclear';expect(await run()).toBeNull();
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('supplemental Task data accompanied by an unchanged-status clause recovers via reread without retiring prior fields',async()=>{
  const t=createTask({goal:'Compare three cohorts',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,'三篇都只报了准确率，未交代各类占比。');
  const added='测试集缺失率为 20%';
  const text=`补充一条数据：乙的训练与测试均为同院，${added}；甲、丙仍未披露。请重新出表并更新发言。`;
  let qualifier:string=added;
  let calls=0;
  setSemanticServiceForTest(new SemanticService({provider:{id:'supplemental-fact',async run({request}){
    calls++;
    if (request.requestId.includes(':replacement-source:')) {
      expect(request.text).toContain('supplemental evidence');
      return {output:{values:{previous:'',replacement:'',qualifier}}};
    }
    expect(request.text).toContain('unchanged or undisclosed');
    return {output:{values:{operation:'replace',duration:'conversation',source:'甲、丙仍未披露',previousPosition:2,replacementPosition:null,localOnly:false}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{context:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    expect(calls).toBe(2);
    expect(effectiveConversation(t)?.edits.retired).toHaveLength(0);
    qualifier='未出现在原文中的补充';
    expect(await run()).toBeNull();
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('a change of category replaces the named field only, never guessing from a downstream request',async()=>{
  const t=createTask({goal:'Compare three routes',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,'甲走水路，乙走陆路，丙走空运。');
  const text='勘误，丙也走陆路。保留甲乙，更新表格和结论。';
  let response:Record<string,unknown>={operation:'adjust',source:'更新表格和结论',previousPosition:null,replacementPosition:null};
  setSemanticServiceForTest(new SemanticService({provider:{id:'category',async run({request}){
    return {output:{values:request.requestId.includes(':replacement-source:')
      ? {previous:'',replacement:'',qualifier:''}
      : {duration:'conversation',localOnly:false,...response}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{taskId:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run()).toBeNull();
    response={operation:'replace',source:'丙也走陆路',previousPosition:3,replacementPosition:2,wholeRecord:true};
    const change=await run();
    expect(change?.chairChange?.edit.operation).toBe('replace');
    addChange(t,text,change!.chairChange!.edit);
    restart();
    const view=effectiveConversation(t)!;
    const active=editCandidates(view.inputs,view.edits.retired).prior.map(c=>c.quote);
    expect(active).toContain('甲走水路'); expect(active).toContain('乙走陆路');
    expect(active).toContain('丙也走陆路'); expect(active).not.toContain('丙走空运');
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('an incomplete Task replacement can qualify an implicit premise without withdrawing a listed record',async()=>{
  const t=createTask({goal:'Compare the lists',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,'The two lists contain codes, check the overlap');
  const text='Correction, the codes are local to each list, revise the comparison';
  let quote='the codes are local to each list', mutate=false, unclear=false, adjustment=false;
  setSemanticServiceForTest(new SemanticService({provider:{id:'premise',async run({request}){
    if(request.requestId.includes(':replacement-source:')){
      if(mutate)say(t,'A new record');
      return {output:{values:{qualifier:quote}}};
    }
    return {output:{values:{operation:adjustment?'adjust':unclear?'unclear':'replace',duration:'conversation',source:'Correction',localOnly:false,previousPosition:unclear?null:1,replacementPosition:null}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{context:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    unclear=true;
    expect(await run()).toEqual({duration:'conversation',localOnly:false});
    for(adjustment of [false,true]) {
      quote='the codes are local to each list';
      expect(await run()).toEqual({duration:'conversation',localOnly:false});
      for(quote of ['', 'the numbers are local', 'codes'])expect(await run()).toBeNull();
    }
    quote='the codes are local to each list';mutate=true;expect(await run()).toBeNull();
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('a local Task replacement with no new index still requires the same old field and exact incoming clause',async()=>{
  const t=createTask({goal:'Review the routes',route:'explore',role:'explore',effort:'quick',shape:'orchestrated',cwd:home,meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'}});
  say(t,'North 15, South 8, East 12');
  const text='Correction, South is 10 (was 8), update the total';
  let previous='South 8',replacement='South is 10 (was 8)';
  setSemanticServiceForTest(new SemanticService({provider:{id:'missing-local',async run({request}){
    if(request.requestId.includes(':replacement-source:'))return {output:{values:{previous,replacement}}};
    return {output:{values:{operation:'replace',duration:'conversation',source:'South is 10 (was 8)',localOnly:true,previousPosition:2}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{context:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect((await run())?.chairChange?.edit.previous.start).toBe('North 15, '.length);
    previous='North 15';expect(await run()).toBeNull();
    previous='South 8';replacement='South is 10';expect(await run()).toBeNull();
    replacement='update the total';expect(await run()).toBeNull();
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('a crossed replacement index requires both exact sources again and cannot guess from a nearby number', async()=>{
  const t=root(); say(t,'Invited 150, returned 102, pending 48');
  const text='Correction: returned 108. Recalculate pending.';
  let quote='returned 102'; let calls=0;
  setSemanticServiceForTest(new SemanticService({provider:{id:'positions',async run({request}){
    calls++;
    if(request.requestId.includes(':replacement-source:'))return {output:{values:{previous:quote,replacement:'Correction: returned 108. Recalculate pending.'}}};
    return {output:{values:{operation:'replace',duration:'conversation',source:'returned 108',localOnly:false,previousPosition:1,replacementPosition:8}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{taskId:t.id},{device:'local',scope:'full'},t,t);
  try {
    const result=await run();
    expect(result?.chairChange?.edit.previous.start).toBe('Invited 150, '.length);
    quote='returned 100';
    expect(await run()).toBeNull();
    expect(calls).toBe(4);
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('a requested label comes from a live field in the corrected source row',async()=>{
  const t=root();say(t,'第一项是就诊数，第二项是复诊数，原值为 204。');say(t,'另一份项目的招募数。');
  const text='第二项更正为 207，请只给名称和数值。';let label='复诊数';
  setSemanticServiceForTest(new SemanticService({provider:{id:'field',async run(){
    return {output:{values:{duration:'conversation',source:'第二项更正为 207',operation:'replace',previousPosition:3,
      replacementPosition:1,localOnly:true,echoReplacement:true,echoLabel:label}}};
  }},cacheTtlMs:0}));
  const run=()=>localCorrectionDuration(text,{taskId:t.id},{device:'local',scope:'full'},t,t);
  try {
    expect(await run()).toMatchObject({echoLabel:'复诊数',echoNumber:'207'});
    for(label of ['缺诊数','招募数','复诊数<delivery>','204','复诊数，原值'])expect((await run())?.echoLabel).toBeUndefined();
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('an accepted one-turn replacement cannot be persisted as a model-authored task fact',async()=>{
  const t=root(); say(t,'Actual 120');
  const text='Only this turn use 88, show the new number';
  setSemanticServiceForTest(new SemanticService({provider:{id:'temporary',async run(){
    return {output:{values:{duration:'turn',source:'Only this turn',operation:'replace',previousPosition:1,
      replacementPosition:1,localOnly:true,echoReplacement:true}}};
  }},cacheTtlMs:0}));
  try {
    const change=await localCorrectionDuration(text,{taskId:t.id},{device:'local',scope:'full'},t,t);
    expect(change?.echoNumber).toBe('88');
    addChange(t,text,change!.chairChange!.edit,'turn');
    db().patchTask(t.id,{status:'done',result:'88'});
    rememberAccepted(t.id,{decision:'pass',reason:'done',remember:[{key:'temp',text:'88',scope:'short'}]});
    expect(db().ledgerRows(t.id).filter(r=>r.action==='memory.commit')).toHaveLength(0);
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('displaying the active field after a temporary override creates no further edit',async()=>{
  const t=root(); say(t,'Actual 120');
  const temporary='This turn only use 88';
  addChange(t,temporary,bindPositions(effectiveConversation(t)!.inputs,temporary,{operation:'replace',previousPosition:1,replacementPosition:1})!,'turn');
  const ask='Show the actual figure';
  const run=()=>localCorrectionDuration(ask,{taskId:t.id},{device:'local',scope:'full'},t,t);
  let position=1;
  setSemanticServiceForTest(new SemanticService({provider:{id:'display',async run(){
    return {output:{values:{operation:'display',duration:'none',source:ask,localOnly:true,previousPosition:position}}};
  }},cacheTtlMs:0}));
  try {
    expect(await run()).toEqual({displayOnly:true,localOnly:true});
    position=2;expect(await run()).toBeNull();
    position=1;say(t,ask);expect(await run()).toBeNull();
    expect(effectiveConversation(t)!.corrections).toHaveLength(0);
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('a mismatched duration quote can only be rebound to an explicit position in this unchanged turn',async()=>{
  const t=root();say(t,'Registered 180, absent 25');
  const text='Change absent to 17, only for this conversation, report attendance';
  const run=()=>localCorrectionDuration(text,{taskId:t.id},{device:'local',scope:'full'},t,t);
  let scope='conversation',position=2,mutate=false,calls=0,certainty='conversation';
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'quote-repair',async run({request}){
    if(request.operation!=='extract')throw Error('unexpected operation');
    calls++;
    if(!request.requestId.includes(':scope-source:'))return {output:{values:{operation:'replace',previousPosition:2,
      replacementPosition:1,duration:certainty,source:'only in this thread',localOnly:true}}};
    expect(JSON.parse(request.text).incoming[1]).toEqual({position:2,quote:'only for this conversation'});
    expect(request.text).not.toContain('absent 25');
    if(mutate)say(t,'new version');
    return {output:{values:{duration:scope,sourcePosition:position}}};
  }}}));
  try {
    const change=await run();expect(change?.duration).toBe('conversation');expect(calls).toBe(2);
    expect(change?.chairChange?.edit.operation).toBe('replace');
    scope='turn';expect(await run()).toBeNull();scope='unclear';expect(await run()).toBeNull();
    scope='conversation';position=99;expect(await run()).toBeNull();position=2;
    certainty='unclear';const before=calls;expect(await run()).toBeNull();expect(calls).toBe(before+1);
    certainty='conversation';mutate=true;expect(await run()).toBeNull();
    expect(effectiveConversation(t)!.corrections).toHaveLength(0);
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('repair a retired locator once using only live positions and reject a concurrent source change',async()=>{
  const t=root();say(t,'Total 160, returned 105, invalid 9');
  const first='returned 109';
  const change=bindPositions(effectiveConversation(t)!.inputs,first,{operation:'replace',previousPosition:2,replacementPosition:1})!;
  const updated=addChange(t,first,change);
  const text='In this thread, change returns to 113';
  const run=()=>localCorrectionDuration(text,{taskId:t.id},{device:'local',scope:'full'},t,t);
  let calls=0,mutate=false;
  setSemanticServiceForTest(new SemanticService({provider:{id:'position',async run({request}) {
    if(request.operation!=='extract') throw Error('unexpected call');
    const data=JSON.parse(request.text);
    calls++;
    if(data.restoreOnly)return {output:{values:{operation:'replace',previousPosition:2,replacementPosition:2,duration:'conversation',source:'In this thread',localOnly:true}}};
    expect(JSON.stringify(data.prior)).not.toContain('105');
    if(mutate)say(t,'Another observation');
    return {output:{values:{previousPosition:4}}};
  }},cacheTtlMs:0}));
  try {
    expect((await run())?.chairChange?.edit.previous.row).toBe(updated.id);
    expect(calls).toBe(2);
    mutate=true;expect(await run()).toBeNull();expect(calls).toBe(4);
    expect(effectiveConversation(t)!.corrections).toHaveLength(1);
  } finally {setSemanticServiceForTest(semanticTestService());}
});

test('an explicitly requested old field is distinct from derived answers, scoped to this revision and never restored',async()=>{
  const t=createTask({goal:'survey',role:'chat',route:'explore',effort:'quick',cwd:home,meta:{actorScope:'full',actorDevice:'local'}});
  say(t,'发出 175 份，收到 124 份，其中无效 11 份。');
  db().addThread({taskId:t.id,author:'host',kind:'report',text:'113份',cardId:null,pointer:null,delivery:'sent'});
  const next='本对话改为收到 127 份';
  addChange(t,next,bindEdit(effectiveConversation(t)!.inputs,next,{operation:'replace',previous:'收到 124 份',replacement:next})!);
  const ask='我刚才更正前的收到数是多少？只给旧值。';say(t,ask);restart();
  let position=1,quote='更正前的收到数',mutate=false;
  setSemanticServiceForTest(new SemanticService({provider:{id:'prior-value',async run({request}) {
    const data=JSON.parse(request.text);
    expect(data.previousValues).toEqual([{position:1,before:'收到 124 份',after:next}]);
    expect(request.text).not.toContain('113份');
    if(mutate)say(t,'later input');
    return {output:{values:{...NO_TALK_REQUEST,recallEarlierConversation:true,previousValuePosition:position,previousValueRequest:quote}}};
  }},cacheTtlMs:0}));
  const read=async()=>{
    const x=await decideTalkRequestSemantics(t,ask);
    if (!x.ok && !(mutate && x.reason==='cancelled')) throw Error(x.detail);
    return x.ok ? x.value : null;
  };
  try {
    const value=await read();expect(value?.recallEarlierConversation).toBeFalse();
    expect(value?.previousValue?.number).toBe('124');
    expect(matchesPreviousValue('113份',value!.previousValue!)).toBeFalse();
    expect(matchesPreviousValue('127份',value!.previousValue!)).toBeFalse();
    expect(matchesPreviousValue('124份',value!.previousValue!)).toBeTrue();
    expect(matchesPreviousValue('124，现为127',value!.previousValue!)).toBeFalse();
    expect(checkoutState(t,'chat')!.text).not.toContain('124 份');
    position=2;expect((await read())?.previousValue).toBeUndefined();
    position=1;quote='另一个问题';expect((await read())?.previousValue).toBeUndefined();
    quote='更正前的收到数';mutate=true;expect((await read())?.previousValue).toBeUndefined();
    expect(effectiveConversation(t)!.corrections).toHaveLength(1);
    mutate=false;
    const multi='现在收了多少？更正前的收到数呢？发出几份？按顺序说三个数';
    say(t,multi);
    const result=await decideTalkRequestSemantics(t,multi);
    if(!result.ok) throw Error(result.detail);
    const historical=result.value.previousValue!;
    expect(historical.alongsideOthers).toBeTrue();
    expect(matchesPreviousValue('127、124、175',historical)).toBeTrue();
    expect(matchesPreviousValue('124',historical)).toBeFalse();
    expect(matchesPreviousValue('127、113、175',historical)).toBeFalse();
    const current='那通过的呢，就说数字';say(t,current);quote='那通过的呢';
    const followup=await decideTalkRequestSemantics(t,current);
    if(!followup.ok) throw Error(followup.detail);
    expect(followup.value.previousValue).toBeUndefined();
  }finally{setSemanticServiceForTest(semanticTestService());}
});

test('restoring an earlier value twice keeps one active member of the replacement chain',()=>{
  const rows=['120','88','95','reset','again','final'].map((text,i)=>({row:i+1,text}));
  const changes=[['replace','120','88'],['replace','88','95'],['restore','120'],['restore','88'],['restore','95']].map(([operation,previous,replacement],i)=>({row:i+2,edit:bindEdit(rows.slice(0,i+1),rows[i+1]!.text,{operation,previous,replacement})!}));
  for(const [i,active] of [1,2,3].entries()) {
    const state=applyEdits(rows,changes.slice(0,3+i));
    expect(state.unresolved).toEqual([]);
    expect(rows.slice(0,3).filter(x=>!state.retired.some(a=>a.row===x.row)).map(x=>x.row)).toEqual([active]);
  }
});

test('remove and restore target one old source, never guessed duplicates or a stale predecessor',()=>{
  const rows=[{row:10,text:'Blue,Gold'},{row:12,text:'Amber'},{row:14,text:'Remove'},{row:18,text:'Restore'}];
  const replace=bindEdit(rows.slice(0,1),'Amber',{operation:'replace',previous:'Gold',replacement:'Amber'})!;
  const remove=bindEdit(rows,'Remove',{operation:'remove',previous:'Amber'})!;
  const restore=bindEdit(rows,'Restore',{operation:'restore',previous:'Amber'})!;
  const edits=[{row:12,edit:replace},{row:14,edit:remove},{row:18,edit:restore}];
  expect(applyEdits(rows,edits)).toEqual({unresolved:[],retired:[replace.previous]});
  expect(applyEdits(rows,edits.slice(0,2)).retired).toHaveLength(2);
  expect(applyEdits(rows.slice(1),edits).unresolved).toContain(12);
  expect(applyEdits(rows,[...edits,{row:18,edit:replace}]).unresolved).toContain(18);
  expect(bindEdit([...rows,{row:19,text:'Amber'}],'Remove',{operation:'remove',previous:'Amber'})).toBeNull();
  expect(bindEdit(rows,'Changed',{operation:'replace',previous:'Blue',replacement:'invented'})).toBeNull();
});

test('only local evidence focus changes, with a durable disposition for each authorized run',()=>{
  const t=root(),a=say(t,'first'),b=say(t,'second');
  const submit=(id:string,operation:string,row:number,previous?:number)=>{
    const lease=checkoutState(t,'explore')!.lease;
    db().putRun({id,taskId:t.id,hostState:lease,purpose:'work',status:'ended',startedAt:Date.now()} as Run);
    return considerStateProposal(lease,id,{base:lease.revision,operation,row,previous});
  };
  expect(submit('first','restore',a.id)).toBe('rejected');
  expect(submit('add','add',a.id)).toBe('accepted');
  expect(submit('wrong','replace',b.id,999)).toBe('rejected');
  expect(submit('replace','replace',b.id,a.id)).toBe('accepted');
  expect(submit('remove','remove',b.id)).toBe('accepted');restart();
  expect(submit('restore','restore',b.id)).toBe('accepted');
  expect(checkoutState(t,'verify')!.state.focus).toEqual([b.id]);
  expect( effectiveConversation(t)!.inputs.map(i=>i.text)).toEqual(['first','second']);
});

test('an ancestor notice reaches a nested Chair, acknowledgements require the new revision',async()=>{
  const main=root(),a=child(main,'a'),leaf=child(a.t,'leaf');
  const old=checkoutState(leaf.t,'explore')!.lease;
  expect(acknowledgeState(old)).toBeTrue();
  let calls=0;const stop=startHostPublisher(),off=watchState('nested',old,()=>{calls++;});
  try {
    say(main,'Global change');await Promise.resolve();
    expect(calls).toBe(1);expect(acknowledgeState(old)).toBeFalse();
    restart();expect(acknowledgeState(checkoutState(leaf.t,'explore')!.lease)).toBeTrue();
    expect(db().db.query('SELECT count(*) n FROM host_subscriptions WHERE required=loaded AND consumer=?').get(old.consumer)).toEqual({n:3});
  }finally{off();stop();}
});

test('answer references are local to one submission and cannot bypass the comparison check',()=>{
  const submission='合计 40 份，北组占比 27.50%。';
  const ref=answerEvidence(submission)[0]!.ref;
  const raw=JSON.stringify({decision:'pass',reason:'checked',coverage:{form:'completed',items:[{id:1,status:'met',evidence:ref,finding:'27.50% 保留两位小数'}],missing:[]}});
  const plan={form:'completed' as const,items:[{requirement:'保留两位小数',test:'百分比两位小数'}]};
  const record=readReviewVerdict(null,0,`<verdict>${raw}<\\/verdict>`).verdict!.coverage!;
  const resolved=resolveAnswerEvidence(record,submission);
  expect(resolved.items[0]!.evidence).toBe(submission);
  expect(coverageProblem(resolved,plan,submission)).toBeNull();
  const other='旧答案 26.51%';
  expect(coverageProblem(resolveAnswerEvidence(record,other),plan,other)).toContain('absent');
  resolved.items[0]!.finding=plan.items[0]!.test;
  expect(coverageProblem(resolved,plan,submission)).toContain('independent check');
});

test('malformed model envelopes do not leak private control records or create an approval',()=>{
  const record=JSON.stringify({decision:'pass',reason:'private'});
  expect(sanitizeDeliveredText(`收到\n\n<ver>${record}</ver>`)).toBe('收到');
  expect(sanitizeDeliveredText('<ver>ordinary text</ver>')).toContain('ordinary text');
  expect(sanitizeDeliveredText(`\`\`\`html\n<ver>${record}</ver>\n\`\`\``)).toContain(record);
  expect(readReviewVerdict(null,0,`<ver>${record}</ver>`).verdict).toBeNull();
});

test('authority change invalidates a running worker, a review, and a delayed proposal',()=>{
  const main=root(),{t,chair}=child(main,'part1');const row=say(t,'local source');
  const worker=checkoutState(t,'explore')!,review=checkoutState(t,'verify')!;
  db().putRun({id:'r',taskId:t.id,hostState:worker.lease,purpose:'work',status:'ended',startedAt:Date.now()} as Run);
  expect(replaceChair(chair.talkId,'new manager').ok).toBeTrue();
  expect(acknowledgeState(worker.lease)).toBeFalse();expect(currentState(review.lease)).toBeFalse();
  expect(considerStateProposal(worker.lease,'r',{base:worker.lease.revision,row:row.id})).toBe('stale');
  expect(checkoutState(t,'explore')!.state.manager?.generation).toBe(2);
  expect(pauseChair(chair.talkId,2).ok).toBeTrue();expect(checkoutState(t,'explore')).toBeNull();
  expect(resumeChair(chair.talkId,2).ok).toBeTrue();expect(checkoutState(t,'explore')).toBeTruthy();
  expect(endChair(chair.talkId,'revoked',2).ok).toBeTrue();expect(checkoutState(t,'verify')).toBeNull();
  expect(checkoutState(main,'plan')).toBeTruthy();
});
