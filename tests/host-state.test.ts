import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, db, useStore, closeDb } from '../src/store';
import { createTask } from '../src/engine/create';
import { acknowledgeState, checkoutState, considerStateProposal, currentState, publishHostState, statePath } from '../src/engine/host-state';
import { readReviewVerdict, readVerdict } from '../src/engine/verdict';
import { startHostPublisher, watchState } from '../src/engine/host-publisher';
import { bindHostInputs, computePercentage, numericSources, percentageFailure, calculationFailure, validHost } from '../src/engine/host-interpretation';
import { effectiveConversation } from '../src/context/talk-frame';
import type { Run,Task } from '../src/types';
let home:string;
beforeEach(()=>{
  home=mkdtempSync(join(tmpdir(),'host-revision-'));
  useStore(new Store(join(home,'state.db')));
});
afterEach(()=>{closeDb();rmSync(home,{recursive:true,force:true});});
function task(){return createTask({goal:'count',role:'chat',route:'explore',effort:'quick',cwd:home,meta:{actorScope:'full',actorDevice:'local'}});}
function say(t:Task,text:string){return db().addThread({taskId:t.id,author:'person',kind:'say',text,cardId:null,pointer:null,delivery:'sent'});}
function restart(){const file=db().path;db().close();useStore(new Store(file));}
test('Host publishes one version, restores a damaged mirror and invalidates old leases after restart',()=>{
  const t=task();say(t,'private source');
  const w=checkoutState(t,'explore')!,v=checkoutState(t,'verify')!;
  expect(w.lease.basis).toBe(v.lease.basis);
  expect(acknowledgeState(w.lease)).toBeTrue();
  const file=statePath(t.id),original=readFileSync(file,'utf8');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(original).not.toContain('private source');
  writeFileSync(file,'forged');restart();
  expect(currentState(w.lease)).toBeTrue();expect(readFileSync(file,'utf8')).toBe(original);
  say(t,'new data');publishHostState(t.id);restart();
  expect(acknowledgeState(w.lease)).toBeFalse();
  expect(db().db.query('SELECT loaded,required FROM host_subscriptions WHERE consumer=?').get(w.lease.consumer)).toEqual({loaded:1,required:2});
  expect(acknowledgeState(checkoutState(t,'explore')!.lease)).toBeTrue();
  expect(currentState(v.lease)).toBeFalse();
  expect(db().db.query('SELECT count(*) n FROM host_changes').get()).toEqual({n:2});
});
test('a running consumer receives a notice after commit but no invalidation on ordinary progress or rollback',async()=>{
  const t=task();say(t,'actual data');
  const w=checkoutState(t,'chat')!;
  const stop=startHostPublisher();let count=0;
  const off=watchState('live',w.lease,()=>{count++;});
  try {
    expect(()=>db().tx(()=>{say(t,'not committed');throw Error('rollback');})).toThrow();
    await Promise.resolve();expect(count).toBe(0);
    db().patchTask(t.id,{status:'done',result:'not duplicated'});
    await Promise.resolve();expect(count).toBe(0);expect(currentState(w.lease)).toBeTrue();
    expect(readFileSync(statePath(t.id),'utf8')).not.toContain('not duplicated');
    say(t,'new information');await Promise.resolve();expect(count).toBe(1);
    expect(currentState(w.lease)).toBeFalse();
    db().patchTask(t.id,{status:'cancelled'});await Promise.resolve();
    expect(readFileSync(statePath(t.id),'utf8')).toContain('"unavailable": true');
  } finally {off();stop();}
});
test('numeric index cannot invent a fact, promote an assumption or substitute an unknown ID',()=>{
  const t=task();say(t,'Silver 33 votes, Amber 67 votes, hypothetical 100 votes');
  const view=effectiveConversation(t)!;
  expect(numericSources(view.inputs).map(n=>n.number)).toEqual(['33','67','100']);
  expect(bindHostInputs(view,{activeSourceIds:['s1','s2'],assumptions:['hypothetical 100 votes']},[])?.facts).toHaveLength(2);
  expect(bindHostInputs(view,{activeSourceIds:['s3'],assumptions:['hypothetical 100 votes']},[])).toBeNull();
  expect(bindHostInputs(view,{activeSourceIds:['s4']},[])).toBeNull();
});
test('only check an asserted count equation against current Host facts in an explicit calculation',()=>{
  const t=task();say(t,'登记 193 人，缺席 28 人，中途退出 6 人。');
  const request='一行给实际到场人数和算式';say(t,request);
  const view=effectiveConversation(t)!;const values={equationSource:'到场人数和算式',activeSourceIds:['s1','s2','s3']};
  const host=bindHostInputs(view,values,[request])!;
  expect(validHost(host)).toBeTrue();expect(validHost({...host,equationSource:42})).toBeFalse();
  for(const bad of ['实际到场 161 人（193 − 28 = 161，中途退出 6 人仍算到场）。','193-28=166人','193 ＋ 28 ＝ 220 人'])
    expect(calculationFailure(t,bad,host)).toContain('193');
  for(const good of ['193 − 28 = 165 人','193 + 28 = 221 人','193 − 28 = 165 − 0','1193 − 28 = 99','193.193-28=1','193-28=165.0',
                     '193 - 28 = 161/2','193-28=161%','−193-28=161','2 × 193 - 28 = 161','193-28≈161'])
    expect(calculationFailure(t,good,host)).toBeNull();
  expect(bindHostInputs(view,{...values,toolNameSource:request},[request])?.toolNameSource).toBe(request);
  expect(bindHostInputs(view,{...values,toolNameSource:'unquoted'},[request])).toBeNull();
  expect(bindHostInputs(view,{...values,equationSource:'not in the request'},[request])).toBeNull();
  const quoted=bindHostInputs(view,{activeSourceIds:['s1','s2']},['分析一个错误例子'])!;
  expect(calculationFailure(t,'193 - 28 = 161',quoted)).toBeNull();
  say(t,'new source');expect(calculationFailure(t,'193 - 28 = 165',host)).toContain('changed');
});

test('a requested total can use verified subtotals, never a suffix of a different expression',()=>{
  const t=task(), request='Calculate the total and hand it to the buyer.';
  say(t,'4 boxes, each costs 7, 3 crates, each costs 11, fee 5.'); say(t,request);
  const host=bindHostInputs(effectiveConversation(t)!,{equationSource:'Calculate the total',activeSourceIds:['s1','s2','s3','s4','s5']},[request])!;
  const items='4 × 7 = 28\n3 × 11 = 33\n';
  const total='28 ＋ 33 + 5 ＝ **67 units**';
  expect(calculationFailure(t,items+total,host)).toContain('66');
  expect(calculationFailure(t,'4 × 7 = **27**',host)).toContain('28');
  expect(calculationFailure(t,items+'28 + 33 − 5 = 55',host)).toContain('56');
  for (const other of ['28 + 33 + 5 = 66', '28 + 33 + 5 = 67%', '28 + 33 + 5 = 67.8', '28 + 33 + 5 = 67 / 2',
    '28 + 33 + 5 = 67 × 2', '2 × 28 + 33 + 5 = 67', '4.28 + 33 + 5 = 67', '28 + 33 + 5 ≈ 67',
    '2 + 33 + 5 = 67', '28 + 33 + 5 = 67 = 68', '“'+total+'”', '`'+total+'`', '```txt\n'+total+'\n```']) {
    expect(calculationFailure(t,items+other,host)).toBeNull();
  }
  expect(calculationFailure(t,total,host)).toBeNull();
  expect(calculationFailure(t,items+total,{...host,equationSource:undefined})).toBeNull();
});

test('review framing repair needs exactly one complete tagged coverage object and cannot apply to workers',()=>{
  const raw=JSON.stringify({decision:'pass',reason:'checked',coverage:{form:'completed',items:[{id:1,status:'met',evidence:'42',finding:'answer contains requested count'}],missing:[]}});
  const tag=(s:string)=>`<verdict>${s}</verdict>`;
  expect(readVerdict(null,0,tag(raw+'}')).verdict).toBeNull();
  expect(readReviewVerdict(null,0,tag(raw+'}')).verdict?.coverage?.items[0]?.evidence).toBe('42');
  for(const suffix of ['</coverage>', '</coverage>}']) {
    const redundant=tag(raw+suffix);
    expect(readVerdict(null,0,redundant).verdict).toBeNull();
    expect(readReviewVerdict(null,0,redundant).verdict).toEqual(readVerdict(null,0,tag(raw)).verdict);
    const rejected=raw.replace('"pass"','"fail"');
    expect(readReviewVerdict(null,0,tag(rejected+suffix)).verdict?.decision).toBe('fail');
  }
  for(const text of [tag(raw.slice(0,-1)+'</coverage>'),tag(raw+'</coverage></coverage>'),tag(raw+' extra</coverage>'),
    tag(raw.slice(0,-1)+'</coverage>}'),tag(raw+'{}'+'</coverage>}'),tag(raw+' extra</coverage>}'),
    raw,tag(raw+'}}'),tag(raw.slice(0,-1)),tag(raw+'}')+tag(raw+'}'),tag('{"decision":"pass","reason":"no evidence"}}')]){
    expect(readReviewVerdict(null,0,text).verdict).toBeNull();
  }
});

test('integer percentage execution uses only bound source IDs and exact requested precision',()=>{
  const t=task();say(t,'Silver 47 votes, Amber 31 votes');
  const view=effectiveConversation(t)!;
  const request='share to two decimals';
  const spec={activeSourceIds:['s1','s2'],percentNumerator:['s1'],percentDenominator:['s1','s2'],percentPlaces:2,percentSource:request};
  const h=bindHostInputs(view,spec,[request])!;
  expect(computePercentage(view,h)).toBe('60.26%');
  expect(percentageFailure(t,'total 78, Silver 60.24%',h)).toContain('60.26%');
  expect(percentageFailure(t,'total 78, Silver 60.26%',h)).toBeNull();
  for(const bad of [{percentNumerator:['s3']},{percentDenominator:['s1','-s1']},{percentNumerator:['s1','s1']},{percentSource:'unquoted'},{activeSourceIds:['s2']}]) {
    expect(bindHostInputs(view,{...spec,...bad},[request])?.percentage).toBeUndefined();
  }
  expect(percentageFailure(t,'total 78, Silver 60.26% (47/78=60.26%)',h)).toBeNull();
  expect(percentageFailure(t,'60.26% or 60.24%',h)).toContain('60.26%');
  expect(percentageFailure(t,'60.26% or −60.26%',h)).toContain('60.26%');
  say(t,'corrected total');expect(percentageFailure(t,'60.26%',h)).toContain('changed');
});

test('a stale ID and formula cannot override the Host correction or reject a corrected answer',()=>{
  const t=task();say(t,'发放 130 份，回收 94 份，无效 7 份。');
  const row=say(t,'仅在当前对话中更正回收数为 96 份，其他数字不变。');
  const view=effectiveConversation(t)!;
  view.corrections=[{row:row.id,scope:'conversation'}];
  const request='占发放量的百分比，保留一位小数';
  const values={activeFacts:['发放 130 份','回收数为 96 份','无效 7 份'],activeSourceIds:['s1','s2','s3'],percentNumerator:['s2','-s3'],percentDenominator:['s1'],percentPlaces:1,percentSource:request};
  expect(bindHostInputs(view,values,[request])).toBeNull();
  const corrected={...values,supersededSourceIds:['s2'],activeSourceIds:['s1','s3','s4'],percentNumerator:['s4','-s3']};
  expect(bindHostInputs(view,{...corrected,activeFacts:values.activeFacts.slice(0,2),percentNumerator:['s4']},[request])).toBeNull();
  expect(bindHostInputs(view,{...corrected,percentNumerator:['s4']},[request])).toBeNull();
  expect(bindHostInputs(view,{...corrected,supersededSourceIds:['s4']},[request])).toBeNull();
  const live=bindHostInputs(view,corrected,[request])!;
  expect(live.facts).toHaveLength(3);
  expect(computePercentage(view,live)).toBe('68.5%');
  expect(computePercentage(view,{...live,superseded:undefined})).toBeNull();
  expect(computePercentage(view,{...live,facts:live.facts.slice(0,2),percentage:{...live.percentage!,numerator:['s4']}})).toBeNull();
  expect(computePercentage(view,{...live,percentage:{...live.percentage!,numerator:['s2','-s3']}})).toBeNull();
  const later=say(t,'回收数再更正为 100 份');
  const next=effectiveConversation(t)!;
  next.corrections=[...view.corrections,{row:later.id,scope:'conversation'}];
  const revised=bindHostInputs(next,{...corrected,activeFacts:['发放 130 份','回收数再更正为 100 份','无效 7 份'],activeSourceIds:['s1','s3','s5'],supersededSourceIds:['s2','s4'],percentNumerator:['s5','-s3']},[request])!;
  expect(computePercentage(next,revised)).toBe('71.5%');
});

test('proposals identify local evidence only, reject forgeries and replay once',()=>{
  const t=task(),r=say(t,'own evidence'),foreign=say(task(),'other evidence');
  const base=checkoutState(t,'explore')!.lease;
  function propose(id:string,row:number){
    db().putRun({id,taskId:t.id,hostState:base,purpose:'work',status:'ended',startedAt:Date.now()} as Run);
    return considerStateProposal(base,id,{row,base:base.revision});
  }
  expect(propose('bad',foreign.id)).toBe('rejected');
  expect(propose('valid',r.id)).toBe('accepted');
  expect(propose('valid',r.id)).toBe('duplicate');
  expect(propose('late',r.id)).toBe('stale');
  expect( checkoutState(t,'verify')!.state.focus).toEqual([r.id]);
  expect(currentState(base)).toBeFalse();
});
test('branch notices invalidate old work without transferring private parent or sibling text',()=>{
  const parent=task();say(parent,'PARENT_PRIVATE');
  const child=db().patchTask(task().id,{parentId:parent.id,rootId:parent.id,planKey:'one'})!;
  const other=db().patchTask(task().id,{parentId:parent.id,rootId:parent.id,planKey:'two'})!;
  say(other,'SIBLING_PRIVATE');say(child,'assigned data');
  const first=checkoutState(child,'explore')!;
  expect(first.text).not.toContain('PRIVATE');expect(first.text).toContain('assigned data');
  expect(acknowledgeState(first.lease)).toBeTrue();
  say(other,'irrelevant');expect(currentState(first.lease)).toBeTrue();
  say(parent,'new condition');publishHostState(parent.id);
  expect(currentState(first.lease)).toBeFalse();
  expect(checkoutState(child,'explore')!.text).not.toContain('new condition');
  db().patchTask(parent.id,{status:'cancelled'});expect(checkoutState(child,'explore')).toBeNull();
});

test('repeated table cell literals bind only when exact multiplicity matches all source occurrences',()=>{
  const t=task();
  const prompt='甲：2023，样本量 120，未披露失访率；乙：2024，样本量 260，未披露失访率；丙：2025，样本量 95，未披露失访率';
  say(t,prompt);
  const view=effectiveConversation(t)!;
  const full=bindHostInputs(view,{
    activeFacts:['甲：2023','样本量 120','未披露失访率','乙：2024','样本量 260','未披露失访率','丙：2025','样本量 95','未披露失访率'],
    factLabels:['样本量','样本量','样本量'],
    factValues:['120','260','95'],
  },[prompt]);
  expect(full).not.toBeNull();
  expect(full!.facts).toHaveLength(9);
  const missingStarts=full!.facts.filter(f=>prompt.slice(f.start,f.end)==='未披露失访率').map(f=>f.start);
  expect(missingStarts).toHaveLength(3);
  expect(new Set(missingStarts).size).toBe(3);
  // Partial multiplicity stays ambiguous and fails closed.
  const partial=bindHostInputs(view,{activeFacts:['甲：2023','未披露失访率']},[prompt]);
  expect(partial).toBeNull();
});
