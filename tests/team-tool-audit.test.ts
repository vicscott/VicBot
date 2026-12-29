import { expect, test } from 'bun:test';
import { fixture, runFor } from './workspace-comm-support';
import { readOnlyTeamEvidence } from '../src/workspace/runtime';
import { report } from '../src/engine/host';

test('team tool audit requires complete matching Pi records and stays stable during tool-free review',()=>{
  const {store,root,res,restore} = fixture();
  try {
    const task = store.putTask({...root,role:'explore',meta:{teamExchanges:'[{"from":"a","to":"b","kind":"ask","require":"answered"}]'}});
    expect(readOnlyTeamEvidence(task)).toBeNull();
    const run=runFor(store,res.id,{id:'worker',status:'ended',harness:'pi',toolCalls:1});
    expect(readOnlyTeamEvidence(task)).toBeNull();
    store.event(res.id,run.id,{kind:'tool',phase:'start',id:'tool-1',name:'team_inbox',input:'sensitive content'});
    const receipt=readOnlyTeamEvidence(task);
    expect(receipt).toMatchObject({webToolCalls:0,fileWriteToolCalls:0,tools:['team_inbox']});
    expect(JSON.stringify(receipt)).not.toContain('sensitive');
    runFor(store,task.id,{id:'judge',purpose:'verify',status:'running',harness:'pi'});
    expect(readOnlyTeamEvidence(task)).toEqual(receipt);
    store.putRun({...run,toolCalls:2});
    store.event(res.id,run.id,{kind:'tool',phase:'start',id:'tool-2',name:'bash',input:'echo hello'});
    expect(readOnlyTeamEvidence(task)).toBeNull();
  } finally {restore();}
});

test('the delivered strict task report preserves the one-line verified answer',()=>{
  const {store,root,restore}=fixture();
  try {
    const task=store.putTask({...root,role:'explore',status:'done',result:'图 4 改为图 7。',meta:{deliveryCoverage:'1'}});
    report(task);
    const row=store.db.query("SELECT text FROM thread WHERE task_id=? AND kind='report'").get(task.id);
    expect(row).toEqual({text:task.result});
  } finally {restore();}
});
