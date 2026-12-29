import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { db, Store, useStore } from "../src/store";
import { makeTask } from "./workspace-comm-support";
import { deliveryFiles } from "../src/engine/verify";
import { inspectInput, optionalPresentation, recoverInput, researchBasis } from "../src/engine/self-check";
import { turnKey } from '../src/engine/task-progress';
import { semanticService } from "../src/semantics";
import { openingDigest } from '../src/semantics/talk-needs';
import { followupTick, prepareFollowup, prepareSuggestion, updatePreferences } from "../src/followups";
let home: string;
const meta = { actorDevice: "local", actorScope: "full", customCwd: "1", workspaceOnly: "1" };
const make = () => makeTask({ id: "test", cwd: home, meta, goal: "Check R1/paper.txt", status: "working" });
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-check-"));
  useStore(new Store(":memory:"));
  mkdirSync(join(home, "R1"));
  writeFileSync(join(home, "R1/paper.txt"), "sample 4673");
});
afterEach(() => {
  db().close();
  rmSync(home, { recursive: true, force: true });
});
for (const scenario of ['initial','change','incomplete','late','scope','attachment','missing','previous','unavailable'] as const)
  test(`an opening restatement can recover overlooked initial data without editing a prior record: ${scenario}`,async()=>{
    const baseline='练习组的第一项是上限，第二项是当前量，当前量为 54。';
    const future='以后如有更正以最近一次为准。';
    const goal=baseline+future;
    const needs={plugin:false,memory:false,needsMaterial:scenario==='attachment',refersToFile:scenario==='attachment',wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    const openingNeeds=JSON.stringify({digest:openingDigest(goal,'local','full'),needs});
    const task=db().putTask(makeTask({id:'t_share',cwd:home,status:'working',role:'chat',trust:'read',web:false,goal,
      meta:{actorDevice:'local',actorScope:'full',semanticKnowledgeOnly:'1',semanticAction:'chat',semanticRelation:'new',openingNeeds}}));
    const say=(text:string)=>db().addThread({taskId:task.id,author:'person',kind:'say',text,cardId:null,pointer:null,delivery:'sent'});
    if(scenario==='previous')say('上一条待确认。');
    if(scenario!=='missing')say(goal);
    const service=semanticService(),{extract}=service;let calls=0;
    try{
      service.extract=async req=>{
        calls++;
        if(scenario==='unavailable')throw Error('offline');
        if(scenario==='late')say('请暂缓。');
        if(scenario==='scope')db().patchTask(task.id,{meta:{...task.meta,actorScope:'notify'}});
        return {ok:true,meta:{provider:'fixture',model:'fixture',cached:false,elapsedMs:1},value:{values:{
          use:scenario==='change'?'change':'baseline',baseline,future:scenario==='incomplete'?'以后':future}}};
      };
      const result=await inspectInput(task,'要更正哪一条？','probe');
      if(scenario==='initial'){
        expect(result).toContain(baseline);expect(result).toContain('future');
        expect(db().ledgerRows(task.id).find(r=>r.action==='input.self-check')?.detail.used).toEqual(['msg-1']);
      } else if(scenario==='previous') {
        // An older, still-active row of this conversation remains eligible for recovery.
        expect(result).toContain('上一条待确认。');expect(result).not.toContain('future');
        expect(result).not.toContain(baseline);
      } else expect(result).toBeNull();
      expect(calls).toBe(['missing','attachment','previous'].includes(scenario)?0:1);
      expect(db().ledgerRows(task.id).some(r=>r.action==='memory.commit')).toBeFalse();
    }finally{service.extract=extract;}
  });

test('a local missing-input check does not offer an unrelated Talk to the semantic reader',async()=>{
  const makeChat=(id:string)=>db().putTask(makeTask({id,cwd:home,status:'working',role:'chat',trust:'read',web:false,
    goal:'工作坊回访表',meta:{actorDevice:'local',actorScope:'full',semanticKnowledgeOnly:'1'}}));
  const unrelated=makeChat('t_unrelated');
  db().addThread({taskId:unrelated.id,author:'person',kind:'say',text:'工作坊回访表，另一场的签收数为 738。',cardId:null,pointer:null,delivery:'sent'});
  db().patchTask(unrelated.id,{status:'done'});
  const local=makeChat('t_local');
  const service=semanticService(),{relevance}=service;let observed='';
  try {
    service.relevance=async request=>{
      observed+=JSON.stringify(request.candidates);
      return {ok:true,meta:{provider:'fixture',model:'fixture',cached:false,elapsedMs:1},value:{items:(request.candidates??[]).map(c=>({id:c.id,relevant:true,reason:null}))}};
    };
    const answer=await inspectInput(local,'工作坊回访表的签收数是多少？','probe');
    expect(observed).not.toContain('738');expect(answer).toBeNull();
    const recalled=await inspectInput(local,'工作坊回访表的签收数是多少？','explicit',false,true);
    expect(observed).toContain('738');expect(recalled).toContain('738');
  }finally{service.relevance=relevance;}
});

test('only an unambiguous discretionary layout on a read-only root may continue without an answer', async () => {
  const task = makeTask({id:'draft',status:'working',role:'explore',trust:'read',web:false,
    meta:{actorScope:'full',actorDevice:'local',deliveryCoverage:'1'},
    contract:{acceptance:[{kind:'judge',id:'review',rubric:'review the draft'}],artifacts:[],constraints:[]}});
  const service = semanticService(), saved=service.classify;
  let calls=0;
  try {
    service.classify=async()=>({ok:true,value:{label:'optional_presentation',labels:['optional_presentation'],confidence:++calls===1?0.99:0.5},meta:{provider:'fixture',model:'fixture',cached:false,elapsedMs:1}});
    const decide=(t:typeof task)=>optionalPresentation(t,t.goal,'Table or bullets?',t.id);
    expect(await decide(task)).toBe(true);
    expect(await decide({...task,web:true})).toBe(false);
    expect(await decide({...task,trust:'workspace'})).toBe(false);
    expect(await decide({...task,parentId:'parent'})).toBe(false);
    expect(await decide({...task,meta:{...task.meta,presentationRetry:turnKey(task,task.goal)}})).toBe(false);
    expect(await decide({...task,contract:{...task.contract,artifacts:['draft.md']}})).toBe(false);
    expect(calls).toBe(1);
    expect(await decide(task)).toBe(false);
    service.classify=async()=>{throw Error('offline')};
    expect(await decide(task)).toBe(false);
  } finally {service.classify=saved;}
});

test("self-check reads an authorized document, excludes hidden files, credentials, links and foreign sessions", () => {
  const t = make();
  symlinkSync(join(home, "R1/paper.txt"), join(home, "link.txt"));
  writeFileSync(join(home, ".hidden.txt"), "private");
  writeFileSync(join(home, "auth.json"), "{}");
  expect(researchBasis(t, "sample", true)).toEqual([{ kind: "file", ref: "R1/paper.txt", text: "sample 4673" }]);
  for (const change of [
    { actorScope: "notify" },
    { actorScope: "standard" },
    { actorDevice: "telegram:1" },
    { readingSnapshot: "1" },
    { knowledgeOnly: "1" },
  ] as Record<string, string>[])
    expect(researchBasis({ ...t, meta: { ...meta, ...change } }, "sample", true)).toHaveLength(0);
  expect(researchBasis({ ...t, parentId: "other" }, "sample", true)).toHaveLength(0);
});
test('only a confirmed missing fact after a complete check can reopen a failed request for input', async () => {
  const task=db().putTask({...make(),role:'explore',trust:'read',shape:'single',web:false,meta:{...meta,deliveryCoverage:'1'}});
  const service=semanticService(), {classify,relevance}=service;
  const info={provider:'fixture',model:'fixture',cached:false,elapsedMs:1};
  let confidence=0.98;
  try {
    service.classify=async()=>({ok:true,value:{label:'missing_material',labels:['missing_material'],confidence},meta:info});
    service.relevance=async()=>({ok:true,value:{items:[{id:'e0',relevant:false,reason:null}]},meta:info});
    const inspect=()=>inspectInput(task,'The second survey count is missing','probe',true);
    expect(await inspect()).toEqual({missing:true});
    confidence=0.4;
    expect(await inspect()).toBeNull();
    confidence=0.98;
    service.relevance=async()=>({ok:true,value:{items:[]},meta:info});
    expect(await inspect()).toBeNull();
    service.relevance=async()=>{throw Error('offline')};
    expect(await inspect()).toBeNull();
  } finally {service.classify=classify;service.relevance=relevance;}
});

test("self-check discards a file that changes while the semantic service is reading", async () => {
  const task = db().putTask(make());
  const service = semanticService(),
    original = service.relevance;
  try {
    service.relevance = async () => {
      writeFileSync(join(home, "R1/paper.txt"), "new");
      return {
        ok: true,
        value: { items: [{ id: "e0", relevant: true, reason: "matches" }] },
        meta: { provider: "fixture", model: "fixture", cached: false, elapsedMs: 1 },
      };
    };
    expect(await recoverInput(task, "sample?", "probe")).toBeNull();
  } finally {
    service.relevance = original;
  }
});
test("the verifier can ground exact quotes in deliverables and referenced source files but refuses symlinks", () => {
  const t = make();
  t.meta = { ...meta, fileDelivery: "1" };
  t.contract.artifacts = ["reply.txt"];
  writeFileSync(join(home, "reply.txt"), "reply");
  expect(deliveryFiles(t)).toContain("sample 4673");
  expect(deliveryFiles(t)).toContain("reply.txt SHA256");
  rmSync(join(home, "reply.txt"));
  symlinkSync(join(home, "R1/paper.txt"), join(home, "reply.txt"));
  expect(() => deliveryFiles(t)).toThrow();
});
test("a proactive comparison must cite the target and independent evidence, and revoked project suggestions never post", async () => {
  const t = db().putTask(
    makeTask({
      id: "study",
      web: true,
      status: "done",
      meta: { actorScope: "full", actorDevice: "local", project: "project" },
      result: "Draft 2014",
    }),
  );
  updatePreferences(
    {
      level: "high",
      quietFrom: 0,
      quietTo: 0,
      project: "project",
      researchTask: t.id,
      publicQuery: "Deep learning",
      suggestResearch: true,
    },
    "local",
  );
  await prepareFollowup(Date.now(), async () => ({ candidates: [{ title: "Deep learning", year: 2015, provider: "fixture" }] }));
  expect(await prepareSuggestion(Date.now(), async (_, rows) => ({ used: rows, reply: "Check publication year" }))).toBeTrue();
  expect(
    await prepareSuggestion(Date.now(), async () => {
      throw Error("must deduplicate");
    }),
  ).toBeFalse();
  db().patchTask(t.id, { status: "cancelled" });
  expect(followupTick()).toBe(0);
});
