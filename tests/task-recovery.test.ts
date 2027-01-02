import { beforeEach, afterEach, expect, test } from 'bun:test';
import { db, Store, useStore } from '../src/store';
import { createTask } from '../src/engine/create';
import { openAttempt, markRunning } from '../src/engine/attempt';
import { createChildren } from '../src/engine/plan';
import { deferInterrupted, resumeInterrupted } from '../src/engine/long-run';
import { taskTiming } from '../src/engine/team';
import { scales } from '../ui/features/task/usage';
import { wake } from '../src/engine/loop';
import { loadHarnesses, harnesses, setHarnesses } from '../src/harness/registry';
import { seedTemplates } from '../src/templates';
import { makeRun } from './workspace-comm-support';

beforeEach(() => useStore(new Store(':memory:')));
afterEach(() => db().close());
function interrupted(toolCalls = 0) {
  const parent = createTask({goal:'Summarize', route:'explore', shape:'orchestrated', effort:'standard', web:true});
  expect(createChildren(parent,[{key:'read',goal:'Summarize A',route:'explore',effort:'quick',artifacts:[],dependsOn:[]}])).toBeNull();
  const task = db().children(parent.id)[0]!;
  const attempt = openAttempt(task);
  markRunning(attempt.attemptId, null);
  const current = db().patchTask(task.id, { status:'working' })!;
  const run = makeRun(task.id,{id:'r_recovery', attemptId:attempt.attemptId, trust:'read', status:'ended', endedAt:Date.now(), toolCalls});
  db().putRun(run);
  return { current, run, parent };
}

test('a settled read step retries once after backoff with the original budget', () => {
  const {current, run, parent} = interrupted();
  expect(deferInterrupted(current,run.id)).toBe(true);
  const timer = db().timers()[0]!;
  expect(resumeInterrupted(timer,timer.dueAt - 1)).toBe(false);
  expect(resumeInterrupted(timer,timer.dueAt)).toBe(true);
  expect(resumeInterrupted(timer,timer.dueAt)).toBe(false);
  expect(db().task(parent.id)?.budget).toEqual(parent.budget);
});
test('a step with unconfirmed tool effects never replays automatically', () => {
  const {current,run} = interrupted(1);
  expect(deferInterrupted(current,run.id)).toBe(false);
});
for(const change of ['permission','budget','goal','root goal']) test(`a delayed read cannot resume after a ${change} change`,()=>{
  const {current,run,parent}=interrupted();
  expect(deferInterrupted(current,run.id)).toBe(true);
  const timer=db().timers()[0]!;
  if(change==='goal' || change==='root goal') db().patchTask(change==='goal'?current.id:parent.id,{goal:'changed'});
  else db().patchTask(parent.id,change==='permission'?{web:false}:{used:parent.budget});
  expect(resumeInterrupted(timer,timer.dueAt)).toBe(false);
  expect(db().task(current.id)?.status).toBe('blocked');
  expect(db().cards({taskId:current.id,open:true}).some(c=>c.kind==='blocked')).toBeTrue();
});
for (const issue of ['HTTP 503, upstream_unavailable', 'Error reading response: malformed server-sent event JSON.', 'empty'])
  test(`a real branch wake settles ${issue} before one retry and pauses a second failure`,async()=>{
    await loadHarnesses();seedTemplates();
    const previous=harnesses();let calls=0;
    setHarnesses(previous.map(h=>({...h,adapter:{...h.adapter,spawn(){calls++;return {
      events:(async function*(){
        if(issue!=='empty')yield {kind:'error' as const,text:issue};
        yield {kind:'exit' as const,code:issue==='empty'?0:1};
      })(),kill(){},sessionId:()=>null,
    };}}})));
    try {
      const parent=createTask({goal:'Summarize',route:'explore',shape:'orchestrated',effort:'standard',web:false});
      expect(createChildren(parent,[{key:'a',route:'explore',effort:'quick',goal:'Read A',artifacts:[],dependsOn:[]}])).toBeNull();
      const id=db().children(parent.id)[0]!.id;
      await wake(id,db().claimInbox(id));
      expect(db().task(id)?.status,db().task(id)?.statusReason ?? '').toBe('waiting_timer');
      expect(db().runs(id).every(r=>r.status==='ended')).toBeTrue();
      const timer=db().timers().find(t=>t.taskId===id)!;
      expect(resumeInterrupted(timer,timer.dueAt)).toBeTrue();
      await wake(id,db().claimInbox(id));
      expect(calls).toBe(2);
      expect(db().task(id)?.status).toBe('blocked');
      expect(db().cards({taskId:id,open:true}).some(c=>c.kind==='blocked')).toBeTrue();
    } finally {setHarnesses(previous);}
  });
test('elapsed time, parallel overlap, first output and rounded remaining allowance stay distinct',()=>{
  const task=createTask({goal:'Compare', route:'explore',effort:'standard'});
  const runs=[makeRun(task.id,{id:'a',startedAt:1000,endedAt:61000,status:'ended'}),makeRun(task.id,{id:'b',startedAt:21000,endedAt:91000,status:'ended'})];
  expect(taskTiming({...task,createdAt:1000,updatedAt:2122000,status:'waiting_child'},runs,new Map([['a',5000],['b',24000]]))).toMatchObject({elapsedMs:2121000,overlapMs:40000,waitingMs:7000});
  const used=scales({minutes:44.99,toolCalls:29,cost:0},{minutes:45,toolCalls:240,cost:9});
  expect(used[0]!.text).toStartWith('44.99/45');
  expect(used[1]!.left).toBe('211');
  expect(used[2]!.share).toBeNull();
  const reported = scales({minutes:0.49,toolCalls:3,cost:0.0022},{minutes:45,toolCalls:240,cost:9});
  expect(reported[2]!.text).toBe('$0.0022/$9');
  expect(reported[2]!.left).toBe('$8.9978');
});
