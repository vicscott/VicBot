import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "../src/config";
import { createTask } from "../src/engine/create";
import { openCard } from "../src/engine/host";
import { wake } from "../src/engine/loop";
import { planAmendmentHeld, planAmendments, revisitDeliveredPlan, revisionComparison, schedulePlanAmendmentReplan } from "../src/engine/plan-amendment";
import { inheritedBrief } from '../src/engine/chair-state';
import { normalize } from '../src/engine/verdict';
import { coordinate, createChildren } from "../src/engine/plan";
import { settle } from "../src/engine/settle";
import { answerCard, cancel, editContract, message, withdraw } from "../src/engine/tasks";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { PlanItem, Run, Task } from "../src/types";
import { makeRun } from './workspace-comm-support';
import { ensureMemory } from "../src/wake/memory";

const me = { device: "test", scope: "full" as const };

const parts: PlanItem[] = [
  { key: "collect", goal: "Collect the inputs.", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
  { key: "write", goal: "Write the integrated answer.", route: "explore", effort: "quick", dependsOn: ["collect"], artifacts: [] },
];

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

function planParent(meta: Record<string, string> = {}): Task {
  return createTask({
    goal: "Produce one integrated answer",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd: mkdtempSync(join(tmpdir(), "vicbot-plan-amendment-")),
    contract: { acceptance: [], constraints: ["Keep the existing requirements."], artifacts: [] },
    contractTier: "edited",
    meta,
  });
}

function installedPlan(meta: Record<string, string> = {}): { parent: Task; kids: Task[] } {
  const parent = planParent(meta);
  expect(createChildren(parent, parts)).toBeNull();
  return { parent, kids: db().children(parent.id) };
}

function donePlan(meta: Record<string, string> = {}): { parent: Task; kids: Task[] } {
  const plan = installedPlan(meta);
  for (const kid of plan.kids) settle(kid.id, "done", "part complete", { result: `${kid.planKey} result` });
  return { parent: db().task(plan.parent.id)!, kids: db().children(plan.parent.id) };
}

test('a correction can revisit a delivered read-only plan once, keeping the old results and trace', () => {
  const {parent,kids} = donePlan({deliveryCoverage:'1',synthesized:'1'});
  db().finishInboxFor(parent.id);
  settle(parent.id,'done','review passed',{result:'old comparison'});
  const delivered=db().task(parent.id)!;
  const note=message(parent.id,'Return to the evidence discussion and revise the conclusion.','push',me);
  expect(db().task(parent.id)!.status).toBe('done');
  expect(revisitDeliveredPlan(delivered,note,me)).toBe(true);
  expect(revisitDeliveredPlan(delivered,note,me)).toBe(false);
  coordinate(db().task(parent.id)!);
  const next=db().task(parent.id)!;
  expect(next.renewals).toBe(1);
  expect(db().children(parent.id).map(k=>k.result)).toEqual(kids.map(k=>k.result));
  const starts=db().inbox(parent.id).filter(e=>e.kind==='start'&&e.payload.plan);
  expect(starts).toHaveLength(1);
  expect(starts[0]!.payload.evidence).toContain('old comparison');
  expect(starts[0]!.payload.evidence).toContain('Reopen the named discussion');
  expect(starts[0]!.payload.evidence).toContain('[["collect","write"]]');
  expect(starts[0]!.traceId).toBe(note.traceId??null);
});

test('a written revisit after a rejected synthesis replaces only that failed review and its open card',()=>{
  const {parent,kids}=donePlan({deliveryCoverage:'1',synthesized:'1',actorDevice:me.device,actorScope:me.scope});
  const store=db();
  store.finishInboxFor(parent.id);
  const meta={...parent.meta,pendingAttempt:'review-a',pendingResult:'rejected synthesis',pendingSince:'20',pendingProducerRun:'old-worker',pendingProducerProof:'old-proof'};
  store.patchTask(parent.id,{meta,contract:{...parent.contract,acceptance:[{id:'review',kind:'judge',rubric:'Check the table'}]}});
  settle(parent.id,'blocked','review failed twice',{result:null});
  const card=openCard({taskId:parent.id,kind:'blocked',title:'Paused',body:'review failed twice',allowText:true,
    options:[{id:'retry',label:'Retry'},{id:'close',label:'Close'}]});
  const live=()=>store.task(parent.id)!;
  const queued=message(parent.id,'Update the table, then have the presenter revise the conclusion.','push',me);
  const note=store.putNote({...queued,correctionScope:'conversation',traceId:'trace-correction'});
  const revisit=()=>revisitDeliveredPlan(live(),note,me);
  expect(revisit()).toBeFalse();
  store.putRun(makeRun(parent.id,{purpose:'verify',outcome:'fail',attemptId:'wrong',startedAt:30,endedAt:40}));
  expect(revisit()).toBeFalse();
  store.putRun(makeRun(parent.id,{purpose:'verify',outcome:'fail',attemptId:meta.pendingAttempt,startedAt:50,endedAt:60}));
  store.putRun(makeRun(parent.id,{purpose:'work',outcome:'semantics-read',startedAt:70,endedAt:80}));
  store.patchTask(kids[0]!.id,{web:true});
  expect(revisit()).toBeFalse();
  store.patchTask(kids[0]!.id,{web:false});
  expect(revisitDeliveredPlan(live(),note,{...me,scope:'notify'})).toBeFalse();
  expect(store.cards({taskId:parent.id,open:true})).toHaveLength(1);
  expect(revisit()).toBeTrue();
  expect(revisit()).toBeFalse();
  expect(live().status).toBe('waiting_child');
  expect(()=>answerCard(card.id,'retry',null,me)).toThrow();
  coordinate(live());
  expect(live().renewals).toBe(1);
  for(const name of Object.keys(meta).filter(n=>n.startsWith('pending')))expect(live().meta[name]).toBeUndefined();
  const starts=store.inbox(parent.id).filter(e=>e.kind==='start'&&e.payload.plan);
  expect(starts).toHaveLength(1);
  expect(starts[0]!.traceId).toBe('trace-correction');
  expect(starts[0]!.payload.evidence).toContain(note.text);
  expect(starts[0]!.payload.evidence).not.toContain('rejected synthesis');
  expect(store.children(parent.id).map(k=>k.result)).toEqual(kids.map(k=>k.result));
});

test('a revisit compares current table entries only against the delivered revision under its original grant',()=>{
  const {parent}=donePlan({deliveryCoverage:'1',synthesized:'1'});
  const old='| Ref | Route |\n|---|---|\n| SKY | Plane |\n| ROAD | Truck |\n\nEarlier wording only.';
  const draft=old.replace('SKY','ROAD-A').replace('Plane','Coach').replace('Earlier wording only.','Current text.');
  db().finishInboxFor(parent.id);
  settle(parent.id,'done','review passed',{result:old});
  const delivered=db().task(parent.id)!;
  const row=db().threadFor([parent.id]).find(r=>r.kind==='report'&&r.text===old)!;
  expect(row).toBeDefined();
  const note=message(parent.id,'Revisit the comparison. Keep the truck entry.','push',me);
  expect(revisitDeliveredPlan(delivered,note,me)).toBe(true);
  coordinate(db().task(parent.id)!);
  const next=db().task(parent.id)!;
  expect(createChildren(next,parts)).toBeNull();
  const live=db().patchTask(parent.id,{status:'verifying',result:draft})!;
  const summary=revisionComparison(live,draft);
  expect(summary).toContain('ROAD-A');expect(summary).toContain('Coach');
  for(const hidden of ['SKY','Plane','Earlier wording only.','Truck'])expect(summary).not.toContain(hidden);
  expect(revisionComparison(delivered,draft)).toBe('');
  expect(revisionComparison({...live,renewals:2},draft)).toBe('');
  expect(revisionComparison({...live,meta:{...live.meta,grantRev:'2'}},draft)).toBe('');
  expect(revisionComparison({...live,meta:{...live.meta,actorScope:'notify'}},draft)).toBe('');
  expect(revisionComparison({...live,parentId:'another'},draft)).toBe('');
  db().db.query('update thread set text=? where id=?').run('tampered',row.id);
  expect(revisionComparison(live,draft)).toBe('');
  db().db.query("update thread set text=?, delivery='suppressed' where id=?").run(old,row.id);
  expect(revisionComparison(live,draft)).toBe('');
});

test('a downstream-only change receives the exact named draft without rerunning its author',()=>{
  const {parent,kids}=donePlan({deliveryCoverage:'1'});
  const source=kids[0]!;
  const draft='Record key\n```js\nconst value = `r:${round}`;\n```';
  db().patchTask(source.id,{result:draft});
  message(parent.id,'Keep the original key. Add the replay check.','push',me);
  coordinate(db().task(parent.id)!);
  const next=db().task(parent.id)!;
  const plan=normalize({decision:'pass',reason:'acceptance only',plan:[{...parts[1]!,dependsOn:[],previousPart:'collect'}]})!.plan!;
  expect(createChildren(next,plan)).toBeNull();
  const changed=db().children(parent.id).filter(c=>c.planKey?.startsWith('1:'));
  expect(changed.map(c=>c.planKey)).toEqual(['1:write']);
  const consumer=changed[0]!;
  expect(consumer.status).toBe('queued');
  expect(consumer.result).toBeNull();
  expect(inheritedBrief(consumer)?.previousDraft).toMatchObject({key:'0:collect',text:draft});
  expect(inheritedBrief({...consumer,meta:{...consumer.meta,grantRev:'2'}})).toBeNull();
  db().patchTask(source.id,{result:'different key'});
  expect(inheritedBrief(consumer)).toBeNull();
});

for(const problem of ['unknown','revoked','invalid','withdrawn','external','changed','dependent','ambiguous'] as const) test(`an unavailable draft cannot become an amended input (${problem})`,()=>{
  const {parent,kids}=donePlan({deliveryCoverage:'1'});
  if(problem==='external')db().patchTask(kids[0]!.id,{route:'operate'});
  if(problem==='invalid')db().patchTask(kids[0]!.id,{result:'<verdict>{"decision":"pass"}</verdict>'});
  if(problem==='withdrawn')db().patchTask(kids[0]!.id,{meta:{...kids[0]!.meta,deliveryInvalid:'1'}});
  if(problem==='ambiguous')db().patchTask(kids[1]!.id,{planKey:'0:collect',dependsOn:[]});
  message(parent.id,'Revise the evidence table.','push',me);
  coordinate(db().task(parent.id)!);
  const next=db().task(parent.id)!;
  if(problem==='revoked')db().patchTask(parent.id,{meta:{...next.meta,grantRev:'3'}});
  if(problem==='changed')db().patchTask(kids[0]!.id,{result:'another answer'});
  const previousPart=problem==='unknown'?'missing':problem==='dependent'?'write':'collect';
  expect(createChildren(db().task(parent.id)!,[{...parts[0]!,previousPart}])).toContain('previousPart');
  expect(db().children(parent.id).filter(c=>c.planKey?.startsWith('1:'))).toHaveLength(0);
});

test('successive revisions expose only the last independent draft and recheck its original source',()=>{
  const {parent,kids}=donePlan({deliveryCoverage:'1'});
  const live=()=>db().task(parent.id)!;
  const revise=()=>{
    message(parent.id,'Revise the table again, preserving the codes.','push',me);
    coordinate(live());
    expect(createChildren(live(),[{...parts[0]!,previousPart:'collect'},parts[1]!])).toBeNull();
    return db().children(parent.id).filter(k=>k.planKey?.startsWith(`${live().renewals}:`));
  };
  const first=revise();
  const source=first.find(k=>k.planKey==='1:collect')!;
  expect(inheritedBrief(source)?.previousDraft?.text).toBe('0:collect result');
  for(const kid of first)settle(kid.id,'done','revised',{result:`revision of ${kid.planKey}`});
  const second=revise();
  const next=second.find(k=>k.planKey==='2:collect')!;
  expect(inheritedBrief(next)?.previousDraft).toMatchObject({key:'1:collect',text:'revision of 1:collect'});
  expect(inheritedBrief(second.find(k=>k.dependsOn.length)!)?.previousDraft).toBeUndefined();
  const root=kids.find(k=>k.planKey==='0:collect')!;
  db().patchTask(root.id,{meta:{...root.meta,grantRev:'2'}});
  expect(inheritedBrief(next)).toBeNull();
  db().patchTask(root.id,{meta:root.meta});
  expect(inheritedBrief(next)?.previousDraft?.key).toBe('1:collect');
  db().patchTask(source.id,{meta:{...source.meta,previousDraft:next.meta.previousDraft!}});
  expect(inheritedBrief(next)).toBeNull();
  db().patchTask(source.id,{meta:source.meta});
  db().patchTask(root.id,{result:'replaced'});
  expect(inheritedBrief(next)).toBeNull();
});

test('a downstream assignment receives only the revised input even if the plan also names its old draft',()=>{
  const {parent}=donePlan({deliveryCoverage:'1'});
  message(parent.id,'Revise the table and use the new table in the report.','push',me);
  coordinate(db().task(parent.id)!);
  const next=db().task(parent.id)!;
  expect(createChildren(next,parts.map(part=>({...part,previousPart:part.key})))).toBeNull();
  const [producer,consumer]=db().children(parent.id).filter(c=>c.planKey?.startsWith('1:')).sort((a,b)=>a.dependsOn.length-b.dependsOn.length);
  expect(inheritedBrief(producer!)?.previousDraft?.text).toBe('0:collect result');
  expect(inheritedBrief(consumer!)?.previousDraft).toBeUndefined();
  expect(db().inbox(consumer!.id)).toHaveLength(0);
  settle(producer!.id,'done','updated',{result:'revised evidence'});
  coordinate(db().task(parent.id)!);
  const packet=JSON.stringify(db().inbox(consumer!.id).filter(e=>e.kind==='start'));
  expect(packet).toContain('revised evidence');
  expect(packet).not.toContain('0:write result');
});

test('a still unanswered correction prevents the old plan publishing a stale report',()=>{
  const {parent}=donePlan({deliveryCoverage:'1'});
  const row={taskId:parent.id,author:'person' as const,kind:'say' as const,cardId:null,pointer:null,delivery:'sent' as const};
  db().addThread({...row,text:'The identifiers cannot be matched',frame:{decision:'ack',reason:'stopped',taskId:parent.id,confidence:1,noteId:null,alt:null,unappliedChange:'clarify'}});
  for(let i=0;i<24;i++)db().addThread({...row,author:'host',kind:'status',text:'working'});
  settle(parent.id,'done','review passed',{result:'Two matching records.'});
  expect(db().task(parent.id)!.status).toBe('blocked');
  expect(db().task(parent.id)!.result).toBeNull();
  expect(db().threadFor([parent.id]).some(r=>r.text.includes('Two matching records.'))).toBeFalse();
  db().addThread({...row,text:'Count names only.'});
  db().transition(parent.id,['blocked'],'working',{},'clarification received');
  settle(parent.id,'done','review passed',{result:'Two equal names, identity unknown.'});
  expect(db().task(parent.id)!.status).toBe('done');
});

test('a bound clarification can restart a withheld synthesis once without publishing its pending draft',()=>{
  const {parent,kids}=donePlan({deliveryCoverage:'1',synthesized:'1',actorDevice:me.device,actorScope:me.scope});
  const store=db(),live=()=>store.task(parent.id)!;
  const row={taskId:parent.id,author:'person' as const,kind:'say' as const,cardId:null,pointer:null,delivery:'sent' as const};
  store.finishInboxFor(parent.id);
  store.patchTask(parent.id,{meta:{...parent.meta,pendingAttempt:'a1',pendingResult:'obsolete matching claim'},
    contract:{...parent.contract,acceptance:[{id:'review',kind:'judge',rubric:'Check the revision'}]}});
  store.addThread({...row,text:'The codes are local',frame:{decision:'ack',reason:'stopped',taskId:parent.id,confidence:1,noteId:null,alt:null,unappliedChange:'clarify'}});
  store.putRun(makeRun(parent.id,{purpose:'verify',outcome:'pass',attemptId:'a1',startedAt:30,endedAt:40}));
  settle(parent.id,'done','review passed',{result:'obsolete matching claim'});
  const held=live();
  expect(held.status).toBe('blocked');
  expect(held.result).toBeNull();
  const text='Only one pair is confirmed. Have the table owner revise it, then the presenter use the table.';
  const note=store.putNote({...message(parent.id,text,'push',me),correctionScope:'conversation',traceId:'new-trace'});
  const revisit=()=>revisitDeliveredPlan(live(),note,me);
  expect(revisit()).toBeFalse();
  store.addThread({...row,text,frame:{decision:'continue',reason:'explicit',taskId:parent.id,confidence:1,noteId:note.id,alt:null}});
  store.patchTask(parent.id,{statusReason:'authorization needed'});
  expect(revisit()).toBeFalse();
  store.patchTask(parent.id,{statusReason:held.statusReason});
  store.patchTask(kids[0]!.id,{web:true});expect(revisit()).toBeFalse();store.patchTask(kids[0]!.id,{web:false});
  store.putNote({...note,correctionScope:'turn'});expect(revisit()).toBeFalse();store.putNote(note);
  expect(revisitDeliveredPlan(live(),note,{...me,scope:'notify'})).toBeFalse();
  expect(revisit()).toBeTrue();
  expect(revisit()).toBeFalse();
  coordinate(live());
  expect(live().renewals).toBe(1);
  expect(live().meta.pendingResult).toBeUndefined();
  const starts=store.inbox(parent.id).filter(e=>e.kind==='start'&&e.payload.plan);
  expect(starts).toHaveLength(1);
  expect(starts[0]!.traceId).toBe('new-trace');
  expect(starts[0]!.payload.evidence).toContain(text);
  expect(starts[0]!.payload.evidence).not.toContain('obsolete matching claim');
  expect(store.threadFor([parent.id]).some(r=>r.text.includes('obsolete matching claim'))).toBeFalse();
  expect(store.children(parent.id).map(k=>k.result)).toEqual(kids.map(k=>k.result));
});

test('a delivered plan with privileged operations cannot reopen through a correction', () => {
  const {parent,kids}=donePlan({deliveryCoverage:'1',synthesized:'1'});
  db().patchTask(kids[0]!.id,{route:'operate'});
  settle(parent.id,'done','review passed',{result:'complete'});
  const note=message(parent.id,'Amend the comparison.','push',me);
  expect(revisitDeliveredPlan(db().task(parent.id)!,note,me)).toBe(false);
  expect(db().task(parent.id)!.status).toBe('done');
  expect(planAmendments(db().task(parent.id)!)).toHaveLength(0);
});

function blockedCard(taskId: string, data: Record<string, string>): ReturnType<typeof openCard> {
  return openCard({
    taskId,
    kind: "blocked",
    title: "Retry",
    body: "Choose Try again.",
    options: [
      { id: "retry", label: "Try again" },
      { id: "close", label: "Close it" },
    ],
    allowText: true,
    data,
  });
}

test("a message while waiting on plan children is a durable amendment and keeps the normal note queued", () => {
  const { parent } = installedPlan();
  const note = message(parent.id, "Use CSV rather than Markdown.", "push", me);

  const waiting = db().task(parent.id)!;
  expect(waiting.status).toBe("waiting_child");
  expect(note.status).toBe("queued");
  expect(planAmendments(waiting)).toMatchObject([
    {
      noteId: note.id,
      kind: "message",
      text: "Use CSV rather than Markdown.",
      state: "pending",
      renewal: 0,
    },
  ]);
  expect(db().inbox(parent.id).filter((event) => event.kind === "note")).toHaveLength(0);

  withdraw(note.id, me);
  expect(planAmendments(db().task(parent.id)!)[0]!.state).toBe("cancelled");
  expect(planAmendmentHeld(db().task(parent.id)!)).toBe(false);
});

test("an amendment waits for active work, then cancels a queued external part at the boundary", () => {
  const parent = planParent();
  expect(createChildren(parent, [parts[0]!, { ...parts[1]!, route: "operate" }])).toBeNull();
  const kids = db().children(parent.id);
  expect(db().claimJob(kids[0]!.id, "test", 60_000, parent.cwd)).toBe(true);
  expect(
    db().patchTask(parent.id, {
      trust: "workspace",
      ceiling: "workspace",
      result: "Partial result from the first round.",
      meta: { ...parent.meta, triageApproved: "1", synthesized: "1" },
    }),
  ).not.toBeNull();
  message(parent.id, "Deliver a CSV as well.", "push", me);
  message(parent.id, "Do not change the source files.", "push", me);

  const early = schedulePlanAmendmentReplan(db().task(parent.id)!);
  expect(early.action).toBe("waiting");
  expect(db().task(parent.id)!.status).toBe("waiting_child");
  expect(db().task(parent.id)!.renewals).toBe(0);

  settle(kids[0]!.id, "done", "first part", { result: "Collected." });
  db().releaseJob(kids[0]!.id);

  coordinate(db().task(parent.id)!);
  const updated = db().task(parent.id)!;
  expect(db().task(kids[1]!.id)?.status).toBe("cancelled");
  expect(db().inbox(kids[1]!.id)).toHaveLength(0);
  expect(updated.status).toBe("queued");
  expect(updated.statusReason).toContain("person amendment");
  expect(updated.renewals).toBe(1);
  expect(updated.trust).toBe("workspace");
  expect(updated.ceiling).toBe("workspace");
  expect(updated.meta.triageApproved).toBe("1");
  expect(updated.meta.synthesized).toBeUndefined();
  expect(updated.contract.constraints).toContain("Keep the existing requirements.");
  expect(updated.contract.constraints.join("\n")).toContain("Deliver a CSV as well.");
  expect(updated.result).toBe("Partial result from the first round.");
  expect(planAmendments(updated).every((item) => item.state === "scheduled")).toBe(true);

  const starts = db().inbox(parent.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  expect(starts[0]!.dedupe).toBe(`amendment:${parent.id}:1`);
  expect(starts[0]!.payload).toMatchObject({ plan: true, initiator: "person" });
  expect(starts[0]!.payload.chair).toBeUndefined();
  expect(String(starts[0]!.payload.evidence)).toContain("Deliver a CSV as well.");
  expect(String(starts[0]!.payload.evidence)).toContain("Do not change the source files.");
  expect(String(starts[0]!.payload.evidence)).toContain("cannot grant trust");
  expect(String(starts[0]!.payload.evidence)).toContain("Existing parent result (preserved)");
  expect(String(starts[0]!.payload.evidence)).toContain("Partial result from the first round.");

  expect(schedulePlanAmendmentReplan(updated).action).toBe("none");
});

test('a paused branch and late old-round completion cannot close the revised goal',async()=>{
  const {applyEvent}=await import('../src/server');
  const {parent,kids}=installedPlan();
  const stale=db().task(parent.id)!;
  applyEvent({type:'branch.pause',id:'pause-old',conversationId:kids[1]!.id,expectedRevision:1},me);
  expect(db().claimJob(kids[0]!.id,'active',60000,parent.cwd)).toBe(true);
  message(parent.id,'Include the revised appendix','push',me);
  coordinate(stale);
  expect(db().task(parent.id)?.renewals).toBe(0);
  settle(kids[0]!.id,'done','late',{result:'old round result'});
  db().releaseJob(kids[0]!.id);
  coordinate(stale);
  const revised=db().task(parent.id)!;
  expect(revised.renewals).toBe(1);
  expect(db().task(kids[1]!.id)?.status).toBe('cancelled');
  expect(createChildren(revised,parts)).toBeNull();
  coordinate(stale);
  expect(db().task(parent.id)).toMatchObject({status:'waiting_child',renewals:1});
  expect(db().task(parent.id)?.contract.constraints).toEqual(['Keep the existing requirements.',`[Plan amendment ${planAmendments(revised)[0]!.id}] Include the revised appendix`]);
  expect(db().children(parent.id).filter(t=>!kids.some(k=>k.id===t.id))).toHaveLength(2);
});

test('a Task follow-up intake is never the handoff child, including while its decision is in flight', () => {
  const { parent, kids } = installedPlan();
  const draft = createTask({ goal: 'Update the sample', route: 'explore', effort: 'quick', parent, cwd: parent.cwd, meta: { kind: 'semantic-intake' } });
  settle(kids[0]!.id, 'done', 'collected', { result: 'original sample' });
  coordinate(db().task(parent.id)!);
  expect(db().inbox(kids[1]!.id).some(e => e.kind === 'start')).toBeTrue();
  message(parent.id, 'Use the corrected sample.', 'push', me);
  db().patchTask(draft.id, { status: 'cancelled', meta: { ...draft.meta, mergedInto: parent.id } });
  coordinate(db().task(parent.id)!);
  expect(db().task(parent.id)).toMatchObject({ status: 'queued', renewals: 1 });
  expect(db().inbox(parent.id).filter(e => e.payload.plan)).toHaveLength(1);
});

test("a failure renewal folds amendments into its one existing renewal", () => {
  const { parent, kids } = installedPlan();
  message(parent.id, "Use the approved schema.", "push", me);
  settle(kids[0]!.id, "failed", "schema mismatch");

  coordinate(db().task(parent.id)!);
  const updated = db().task(parent.id)!;
  const starts = db().inbox(parent.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  const evidence = String(starts[0]!.payload.evidence);
  expect(evidence).toContain("schema mismatch");
  expect(evidence).toContain("Use the approved schema.");
  expect(updated.renewals).toBe(1);
  expect(updated.status).toBe("queued");
  expect(planAmendments(updated)[0]!.state).toBe("scheduled");
  expect(updated.contract.constraints.join("\n")).toContain("Use the approved schema.");
});

test("the lifetime renewal cap blocks instead of dropping a pending amendment", () => {
  const draft = planParent();
  db().patchTask(draft.id, { renewals: LIMITS.renewals });
  const parent = db().task(draft.id)!;
  expect(createChildren(parent, parts)).toBeNull();
  const kids = db().children(parent.id);
  for (const kid of kids) settle(kid.id, "done", "part complete", { result: "done" });
  message(parent.id, "Add the audit appendix.", "push", me);

  const result = schedulePlanAmendmentReplan(db().task(parent.id)!);
  const blocked = db().task(parent.id)!;
  expect(result.action).toBe("blocked");
  expect(blocked.status).toBe("blocked");
  expect(blocked.renewals).toBe(LIMITS.renewals);
  expect(planAmendments(blocked)[0]!.state).toBe("pending");
  expect(db().inbox(parent.id).filter((event) => event.kind === "start")).toHaveLength(0);
  expect(db().cards({ taskId: parent.id, open: true }).some((card) => card.kind === "blocked")).toBe(true);
});

test("an explicit contract edit on a waiting plan is applied once and deferred to its boundary", () => {
  const { parent, kids } = installedPlan();
  const before = db().task(parent.id)!;
  const contract = {
    acceptance: [{ id: "format", kind: "file" as const, path: "result.csv", contains: "id,value" }],
    constraints: ["Keep the existing requirements.", "UTF-8 only."],
    artifacts: ["result.csv"],
  };

  const edited = editContract(parent.id, contract, me);
  expect(edited.contract).toEqual(contract);
  expect(edited.status).toBe("waiting_child");
  expect(edited.trust).toBe(before.trust);
  expect(edited.ceiling).toBe(before.ceiling);
  expect(planAmendments(edited)).toMatchObject([
    { kind: "contract-edit", state: "pending", text: expect.stringContaining("Explicit contract edit") },
  ]);

  for (const kid of kids) settle(kid.id, "done", "part complete", { result: "done" });
  const scheduled = schedulePlanAmendmentReplan(db().task(parent.id)!);
  expect(scheduled.action).toBe("scheduled");
  const updated = db().task(parent.id)!;
  expect(updated.renewals).toBe(1);
  expect(updated.contract).toEqual(contract);
  expect(planAmendments(updated)[0]!.state).toBe("scheduled");
});

test("cancelling a plan closes its amendments and their pending notes", () => {
  const { parent } = installedPlan();
  const note = message(parent.id, "Use a different source.", "push", me);
  cancel(parent.id, me);

  expect(db().task(parent.id)!.status).toBe("cancelled");
  expect(db().note(note.id)!.status).toBe("withdrawn");
  expect(planAmendments(db().task(parent.id)!)[0]!.state).toBe("cancelled");
  expect(db().inbox(parent.id).filter((event) => event.kind === "start")).toHaveLength(0);
});

test("discussion-round messages are held for the next boundary without waking or interrupting the chair", () => {
  const parent = planParent({ discussionRoundReview: "1" });
  const participant = createTask({
    goal: "Argue the security position.",
    route: "explore",
    effort: "quick",
    parent,
    planKey: "discussion:0:1:security",
  });
  db().transition(participant.id, "any", "working");
  const note = message(parent.id, "Add a privacy constraint before synthesis.", "interrupt", me);

  expect(note.status).toBe("queued");
  expect(db().inbox(parent.id).filter((event) => event.kind === "note")).toHaveLength(0);
  expect(planAmendments(db().task(parent.id)!)[0]!.state).toBe("pending");
  expect(schedulePlanAmendmentReplan(db().task(parent.id)!).action).toBe("waiting");

  settle(participant.id, "done", "argument complete", { result: "Privacy is an unresolved objection." });
  const scheduled = schedulePlanAmendmentReplan(db().task(parent.id)!);
  expect(scheduled.action).toBe("scheduled");
  const updated = db().task(parent.id)!;
  expect(updated.status).toBe("queued");
  expect(updated.renewals).toBe(1);
  expect(db().notes(updated.id, "queued").map((item) => item.text)).toEqual(["Add a privacy constraint before synthesis."]);
  const starts = db().inbox(updated.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  expect(String(starts[0]!.payload.evidence)).toContain("discussion round reached its boundary");
  expect(String(starts[0]!.payload.evidence)).toContain("Privacy is an unresolved objection.");
});

test("amendment replan evidence preserves the partial result and prior external action receipts", () => {
  const parent = planParent();
  const actionParts: PlanItem[] = [
    { key: "submit", goal: "Submit the already-approved form.", route: "operate", effort: "quick", dependsOn: [], artifacts: [] },
  ];
  expect(createChildren(parent, actionParts)).toBeNull();
  const action = db().children(parent.id)[0]!;
  settle(action.id, "done", "form submitted", { result: "Submitted the form." });
  const run: Run = {
    id: "r_receipt",
    taskId: action.id,
    harness: "browser-worker",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "workspace",
    status: "ended",
    outcome: "pass",
    initiator: "person",
    toolCalls: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cost: 0 },
    templateRole: "operate",
    templateVersion: 1,
    templateHash: "receipt",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: "Submitted the form and saw the confirmation page.",
    startedAt: Date.now(),
    endedAt: Date.now(),
  };
  db().putRun(run);
  db().event(action.id, run.id, { kind: "tool", id: "b1", name: "browser.click", phase: "end", input: "button.submit", ok: true });
  db().event(action.id, run.id, { kind: "source", url: "https://example.org/confirmed", title: "Confirmed" });
  db().patchTask(parent.id, { result: "Partial package prepared; only the confirmation page was observed." });
  message(parent.id, "Add a timestamp to the package.", "push", me);

  const scheduled = schedulePlanAmendmentReplan(db().task(parent.id)!);
  expect(scheduled.action).toBe("scheduled");
  const evidence = String(db().inbox(parent.id).find((event) => event.kind === "start")!.payload.evidence);
  expect(evidence).toContain("Partial package prepared");
  expect(evidence).toContain("## Prior action receipts");
  expect(evidence).toContain("browser.click");
  expect(evidence).not.toContain("https://example.org/confirmed");
  expect(evidence).toContain("Do not repeat them blindly");
});

test("strict-review retry verifies the existing parent result without text", () => {
  const task = createTask({ goal: "Review the finished result", route: "explore", effort: "quick" });
  settle(task.id, "blocked", "review unavailable", { result: "The existing synthesis." });
  const card = blockedCard(task.id, { retryPlanReview: "1" });

  answerCard(card.id, "retry", null, me);

  expect(db().task(task.id)!.status).toBe("queued");
  const verify = db().inbox(task.id).filter((event) => event.kind === "verify");
  expect(verify).toHaveLength(1);
  expect(verify[0]!.dedupe).toBe(`plan-review-retry:${card.id}`);
  expect(db().inbox(task.id).filter((event) => event.kind === "start")).toHaveLength(0);
  expect(db().notes(task.id)).toHaveLength(0);
});

test("a queued synthesis is superseded by the amended brief before it can start", async () => {
  const { parent } = donePlan();
  coordinate(parent);
  expect(db().task(parent.id)?.status).toBe("queued");
  message(parent.id, "Use the revised question.", "fold", me);
  await wake(parent.id, db().claimInbox(parent.id));
  expect(db().runs(parent.id)).toHaveLength(0);
  const [replan] = db().inbox(parent.id).filter((event) => event.status === "pending" && event.kind === "start");
  expect(replan?.payload).toMatchObject({ plan: true, evidence: expect.stringContaining("Use the revised question.") });
  expect(replan?.payload.chair).toBeUndefined();
});

test("strict-review retry with text amends a completed plan instead of reviewing stale output", () => {
  const { parent } = donePlan();
  settle(parent.id, "blocked", "strict review unavailable", { result: "Old integrated answer." });
  const card = blockedCard(parent.id, { retryPlanReview: "1" });

  answerCard(card.id, "retry", "Return CSV instead.", me);

  const updated = db().task(parent.id)!;
  expect(updated.status).toBe("queued");
  expect(updated.renewals).toBe(1);
  expect(updated.result).toBe("Old integrated answer.");
  expect(planAmendments(updated).at(-1)).toMatchObject({ kind: "message", state: "scheduled", text: "Return CSV instead." });
  expect(db().inbox(parent.id).filter((event) => event.kind === "verify")).toHaveLength(0);
  const starts = db().inbox(parent.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  expect(starts[0]!.payload.plan).toBe(true);
  expect(starts[0]!.payload.chair).toBeUndefined();
  expect(db().notes(parent.id, "queued").map((note) => note.text)).toEqual(["Return CSV instead."]);
});

test("a corrected plan retry queues a management turn and preserves optional text as a note", () => {
  const task = createTask({ goal: "Plan the work", route: "explore", effort: "standard", shape: "orchestrated" });
  settle(task.id, "blocked", "the chair plan was invalid");
  const noText = blockedCard(task.id, { retryChair: "1" });

  answerCard(noText.id, "retry", null, me);

  expect(db().task(task.id)!.status).toBe("queued");
  let starts = db().inbox(task.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  expect(starts[0]!.payload).toMatchObject({ plan: true, initiator: "person" });
  expect(starts[0]!.payload.chair).toBeUndefined();
  expect(db().notes(task.id)).toHaveLength(0);

  settle(task.id, "blocked", "the chair plan was invalid again");
  const withText = blockedCard(task.id, { retryChair: "1" });
  answerCard(withText.id, "retry", "Keep it to two parts.", me);

  expect(db().notes(task.id, "queued").map((note) => note.text)).toEqual(["Keep it to two parts."]);
  expect(db().inbox(task.id).filter((event) => event.kind === "note")).toHaveLength(0);
  starts = db().inbox(task.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(2);
  expect(starts[1]!.payload).toMatchObject({ plan: true, initiator: "person" });
  expect(starts[1]!.payload.chair).toBeUndefined();
});
