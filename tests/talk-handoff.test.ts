import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachTurn, conversation, createConversation } from "../src/conversations";
import { bindHostInputs, formatFailure, hostInputs } from '../src/engine/host-interpretation';
import { effectiveConversation, reviewPersonEvidence, resolveTalkFrame, revokeTalkFrame, talkContextForRun } from "../src/context/talk-frame";
import { grantForTask } from '../src/context/scope';
import { createTask } from "../src/engine/create";
import { handoffPacketForRun, resolveHandoffPacket, revokeHandoffPacket } from "../src/engine/handoff-packet";
import { handoffSheet } from "../src/engine/handoff-sheet";
import { recoveryInputs } from '../src/engine/self-check';
import { answerCard, intake } from '../src/engine/tasks';
import { wake } from "../src/engine/loop";
import { createChildren } from "../src/engine/plan";
import { resetAdmissionState } from "../src/engine/spend";
import { settle } from "../src/engine/settle";
import { buildWorkSummary, recordWorkSummary, workSummaryFor, workSummaryMarkdown } from "../src/engine/work-summary";
import { parseManifest } from "../src/harness/manifest";
import { matches } from '../templates/contracts/fields';
import { transferV1 } from '../templates/contracts/handoff';
import { summaryV1 } from '../templates/contracts/summary';
import { talkV1 } from '../templates/contracts/context';
import { applyEvent, applyEventWithSemantics } from "../src/server";
import { resolveRequirementState } from '../src/engine/delivery-coverage';
import { claimTrace, linkTrace, messageDigest, traceById } from '../src/trace';
import { openingDigest } from '../src/semantics/talk-needs';
import { planMessage } from '../src/engine/intake';
import { setHarnesses, type Installed } from "../src/harness/registry";
import { db, Store, useStore } from "../src/store";
import { SemanticService, setSemanticServiceForTest } from '../src/semantics';
import { semanticTestProvider } from './semantic-stub';
import { hashText, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { PlanItem, VEvent } from "../src/types";

const actor = { device: "test", scope: "full" as const };
const MARKER = "FROZEN-TEACHING-WITNESS";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-talk-handoff-"));
  process.env.VICBOT_HOME = dir;
  process.env.VICBOT_MEMORY_DIR = join(dir, "memory");
  process.env.VICBOT_WORK_DIR = join(dir, "work");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  setSemanticServiceForTest(new SemanticService({provider:{id:'blind-requirements', async run({request}) {
    expect(request.operation).toBe('extract');
    expect(request.text).not.toContain(MARKER);
    expect(request.text).not.toContain('part answer');
    const opening = JSON.parse(request.text).openingGoal;
    const blank = opening === '交付空白成绩表，不写入答案';
    if (opening === '核对教学卡') return {output:{values:{product:'completed',quotes:['核对教学卡'],tests:['核对教学卡内容']}}};
    return {output:{values:blank ? {product:'requested-template',quotes:['空白成绩表'],tests:['Return blank answer cells']} :
      {product:'completed',quotes:['教学卡','1/2'],tests:['Check answers','Check score']}}};
  }}}));
});

afterEach(() => {
  setSemanticServiceForTest(null);
  setHarnesses([]);
  resetAdmissionState();
  rmSync(dir, { recursive: true, force: true });
});

/** A visible row in a standalone Talk conversation. The product's normal path binds this by task. */
function talkRow(conversationId: string, author: "person" | "host", text: string, kind: "say" | "report" | "status" = "say", quote = null) {
  const row = db().addThread({
    author,
    kind,
    text,
    taskId: null,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote,
    frame: null,
    attachments: null,
  });
  db().db.query("UPDATE thread SET conversation_id=? WHERE id=?").run(conversationId, row.id);
  return row;
}

function talk(cwd = dir) {
  return (createConversation({ type: "talk.create", cwd }, actor) as { conversation: { id: string; revision: number } }).conversation;
}

test('turn corrections expire on the next input and conversation corrections survive handoff only under the original scope',()=>{
  const c=talk();
  const src=createTask({goal:'核对材料',role:'chat',route:'explore',effort:'quick',meta:{actorDevice:actor.device}});
  attachTurn(c.id,{task:src},actor);
  function correction(scope:'turn'|'conversation',text:string) {
    const note=db().putNote({id:`n_${scope}`,taskId:src.id,text,correctionScope:scope,mode:'push',status:'read',device:actor.device,createdAt:Date.now(),readAt:Date.now()});
    db().addThread({taskId:src.id,kind:'say',author:'person',text,cardId:null,pointer:null,delivery:'sent',frame:{decision:'continue',taskId:src.id,reason:'explicit',confidence:1,alt:null,noteId:note.id}});
    return note;
  }
  correction('turn','临时取 152');
  expect(effectiveConversation(src)?.rows.at(-1)?.text).toBe('临时取 152');
  const note=correction('conversation','更正为 118');
  expect(effectiveConversation(src)?.rows.map(r=>r.text)).toEqual(['更正为 118']);
  const {task}=createConversation({type:'talk.convert',conversationId:c.id,expectedRevision:conversation(c.id).revision,goal:'核对原始数据'},actor) as {task:{id:string}};
  const root=db().task(task.id)!;
  expect(effectiveConversation(root)?.corrections.map(c=>c.scope)).toEqual(['conversation']);
  expect(reviewPersonEvidence(root)).not.toContain('152');
  expect(reviewPersonEvidence(root)).toContain('118');
  db().putNote({...note,correctionScope:'long'});
  expect(effectiveConversation(root)).toBeNull();
});

test('confirmed conversion carries the visible question reply and invalidates it on source change', () => {
  const c=talk();
  const src=createTask({goal:'核对材料',role:'chat',route:'explore',effort:'quick',meta:{actorDevice:actor.device}});
  attachTurn(c.id,{task:src},actor);
  const card=db().putCard({id:'question',taskId:src.id,kind:'question',title:'Question',body:'补充材料',options:[],allowText:true,
    status:'answered',answer:{option:null,text:'实际发放 130 份',device:actor.device},createdAt:Date.now(),answeredAt:Date.now()});
  const row=db().addThread({taskId:src.id,kind:'card',author:'host',text:card.title,cardId:card.id,pointer:null,delivery:'sent'});
  expect(row.conversationId).toBe(c.id);
  expect(conversation(c.id).kind).toBe('standalone');
  const {task}=createConversation({type:'talk.convert',conversationId:c.id,expectedRevision:conversation(c.id).revision,goal:'核对刚才发放的份数'},actor) as {task:{id:string}};
  const frame=resolveTalkFrame(task.id);
  expect(frame.state).toBe('ok');
  expect(frame.frame?.items.map(x=>x.text)).toEqual(['实际发放 130 份']);
  expect(recoveryInputs(db().task(task.id)!,'发放量是多少？').map(row=>row.text)).toContain('实际发放 130 份');
  expect(reviewPersonEvidence(db().task(task.id)!)).toContain('实际发放 130 份');
  db().putCard({...card,status:'expired'});
  expect(recoveryInputs(db().task(task.id)!,'发放量是多少？')).toEqual([]);
  expect(reviewPersonEvidence(db().task(task.id)!)).toBeNull();
  expect(resolveTalkFrame(task.id).frame).toBeNull();
});

test('independent calculation evidence includes person inputs but no assistant answer or confirmation token', () => {
  const c = talk();
  talkRow(c.id,'person','发放 130，回收 94，无效 7');
  talkRow(c.id,'host','不可信的旧答案是 73.8%', 'report');
  talkRow(c.id,'person','回收改为 96，其余不变。 /confirm secret-token');
  const {task} = convert(c,'计算有效份数和比例');
  const root = db().task(task.id)!;
  const evidence = reviewPersonEvidence(root);
  expect(evidence).toContain('无效 7');
  expect(evidence).toContain('回收改为 96');
  expect(evidence).not.toContain('73.8%');
  expect(evidence).not.toContain('secret-token');
  revokeTalkFrame(root.id);
  expect(reviewPersonEvidence(root)).toBeNull();
});

function teachingTalk() {
  const c = talk();
  const unrelated = talk();
  talkRow(unrelated.id, "person", "UNRELATED-SECRET must never enter another conversation's frame.");
  talkRow(c.id, "person", "请讲解两道科学哲学题：1B 和 2A，并判断 1/2。");
  talkRow(c.id, "host", `1B 判为 1/2，因为理论发表与共同体接受不同。${MARKER}`, "report");
  talkRow(c.id, "person", "更正：1B 仍是 1/2；2A 也是 1/2，保留引用顺序和来源定位。https://example.org/philosophy 10.1234/lesson.1");
  talkRow(c.id, "host", "2A 判为 1/2。1B、2A 和 1/2 都保留。", "report");
  talkRow(c.id, "host", "Started #tabcdef0123: explore · quick", "status");
  return c;
}

function convert(c: { id: string }, goal = "把刚才的讲解做成教学卡，必须保留 1B、2A 和 1/2 的判定。") {
  return createConversation({ type: "talk.convert", conversationId: c.id, expectedRevision: 1, goal }, actor) as {
    conversation: { id: string };
    task: { id: string; meta: Record<string, string> };
  };
}

function scriptedHarness(id: string, roles: string[], answer: (prompt: string) => string) {
  const manifest = parseManifest({
    id,
    name: id,
    protocol: "1.0",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["explore"],
    roles,
    serves: [],
  });
  const prompts: string[] = [];
  const installed: Installed = {
    manifest,
    available: true,
    version: "t",
    problem: null,
    adapter: {
      manifest,
      spawn: (spec) => {
        const full = `${spec.prompt}\n${spec.system ?? ""}`;
        prompts.push(full);
        const events = async function* (): AsyncGenerator<VEvent> {
          yield { kind: "text", text: answer(full) };
          yield { kind: "usage", input: 1, output: 1, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "exit", code: 0 };
        };
        return { events: events(), sessionId: () => null, kill: () => {} };
      },
    },
  };
  return { installed, prompts };
}

function teachingHarnesses() {
  const plan = {
    decision: "pass",
    reason: "plan",
    plan: [
      { key: "a", covers:[1], goal: "整理 1B 与 2A 的判定", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
      { key: "b", covers:[2], goal: "汇总 1/2 与来源顺序", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    ],
  };
  const chair = scriptedHarness("chair", ["chair"], prompt => {
    const output = prompt.includes('交付空白成绩表') ? {...plan,plan:plan.plan.map(part=>({...part,covers:[1]}))} : plan;
    return `<verdict>${JSON.stringify(output)}</verdict>`;
  });
  const worker = scriptedHarness("worker", ["worker"], (prompt) => `part answer ${prompt.includes(MARKER) ? "SAW-CONTEXT" : "NO-CONTEXT"} 教学卡 1B、2A 得分 1/2\n<verdict>${JSON.stringify({ decision: "pass", reason: "part complete" })}</verdict>`);
  const verify = scriptedHarness("verify", ["verify"], (prompt) => `review ${prompt.includes(MARKER) ? "LEAKED" : "CLEAN"}\n<verdict>${JSON.stringify({ decision: "pass", reason: "checked", coverage:{form:'completed',items:[{id:1,status:'met',evidence:'教学卡 1B、2A',finding:'Both requested answers match'}, {id:2,status:'met',evidence:'得分 1/2',finding:'Score equals one of two'}],missing:[]} })}</verdict>`);
  return { chair, worker, verify };
}

async function drain(id: string) {
  const events = db().claimInbox(id);
  if (!events.length) return;
  await wake(id, events);
  db().finishInbox(events.map((event) => event.id));
}

for (const scenario of ['retry', 'repeat', 'changed', 'revoked', 'cancelled'] as const) test(`initial handoff binding failure has a source-bound retry (${scenario})`, async()=>{
  const c=talk();
  const source=talkRow(c.id,'person','本次调查共 42 份。');
  const goal='只报告总数';
  const {task}=createConversation({type:'talk.convert',conversationId:c.id,expectedRevision:conversation(c.id).revision,goal,strategy:'single'},actor) as {task:{id:string}};
  let calls=0;
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'bad-span',async run(){
    return {output:{values:{product:'completed',quotes:[goal],tests:['报告总数'],activeFacts:[++calls<=2?'虚构值':'共 42 份']}}};
  }}}));
  const worker=scriptedHarness('worker',['worker'],()=>`42 份\n<verdict>{"decision":"pass","reason":"reported"}</verdict>`);
  setHarnesses([worker.installed]);
  await drain(task.id);
  expect(db().task(task.id)?.status).toBe('blocked');
  expect(calls).toBe(2);
  expect(worker.prompts).toHaveLength(0);
  const [card]=db().cards({taskId:task.id,open:true});
  expect(card?.options[0]?.label).toBe('重新核对');
  expect(card?.body).not.toContain('Host input');
  expect(()=>answerCard(card!.id,'retry',null,{device:'secondary',scope:'notify'})).toThrow();
  if (scenario==='revoked') revokeTalkFrame(task.id);
  if (scenario==='changed') db().db.query('UPDATE thread SET text=? WHERE id=?').run('本次调查共 84 份。',source.id);
  if (scenario==='cancelled') settle(task.id,'cancelled','cancelled');
  if (scenario==='repeat') {
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:false,knowledgeOnly:false} as const;
    const reply=intake(goal,{taskId:task.id,semantic:{ownerTaskId:task.id,text:goal,action:'clarify',targetTaskId:null,answerTaskId:task.id,
      capabilityIds:[],language:'zh',clarification:'请提供原始数据',reason:'missing',execution,understanding:{
        language:'zh',intents:[],entities:[],references:[],relation:'followup',informationNeed:goal,freshness:'none',conditions:[],
        needsClarification:true,clarification:'请提供原始数据',capabilityIds:[],execution,
        talkNeeds:{plugin:false,memory:false,needsMaterial:true,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false}
      }}},actor);
    expect(reply.answer).toBeUndefined();
    expect(reply.note?.taskId).toBe(task.id);
    expect(()=>answerCard(card!.id,'retry',null,actor)).toThrow();
    await drain(task.id);
    expect(worker.prompts).toHaveLength(1);
  } else if (scenario==='retry') {
    answerCard(card!.id,'retry',null,actor);
    expect(db().task(task.id)?.status).toBe('queued');
    expect(db().notes(task.id)).toHaveLength(0);
    await drain(task.id);
    expect(worker.prompts).toHaveLength(1);
  } else {
    expect(()=>answerCard(card!.id,'retry',null,actor)).toThrow();
    expect(db().claimInbox(task.id)).toHaveLength(0);
  }
});

for(const scenario of ['selected','changed','scope','project','legacy','unbound','new','overview','unrequested','partial','specific','invented','offline','saved-fact','document','overlap','duplicate','record-material','wrong-material','denied-material','broken-material'] as const)
  test(`a knowledge-only opening keeps the Host recall decision for this project follow-up (${scenario})`,async()=>{
    const overviewClaim=['overview','unrequested','specific','invented','offline','duplicate','overlap'].includes(scenario);
    const material=scenario==='document'||scenario.endsWith('-material');
    const goal=scenario==='overview'?'请概述本项目最近的工作和决定。':scenario==='specific'?'本项目有讲座签到数的记录吗？':scenario==='record-material'?'继续周三讲座，计算到场人数和比例。':
      scenario==='saved-fact'?'之前记过讲座签到数吗？':scenario==='document'?'请阅读之前保存的讲座文章并概括要点。':
      scenario==='duplicate'?'概述和概述本项目最近的工作和决定有什么区别？':scenario==='overlap'?'这句话写的是概述本项目最近的工作和决定。':'继续统计讲座的签到人数。';
    const needs={plugin:false,memory:['saved-fact','document'].includes(scenario),needsMaterial:material,refersToFile:false,wantsImage:false,conferenceSchedule:false,
      recallEarlierConversation:scenario!=='unrequested',projectOverview:scenario==='partial'?goal.slice(1):overviewClaim?goal:null};
    const digest=scenario==='legacy'?messageDigest(goal):openingDigest(goal,scenario==='changed'?'another':actor.device,
      scenario==='scope'?'standard':actor.scope,scenario==='unbound'?undefined:scenario==='project'?'另一讲座':'讲座');
    const task=createTask({goal,role:'chat',route:'explore',effort:'quick',shape:'single',trust:'read',web:false,
      meta:{actorDevice:actor.device,actorScope:actor.scope,semanticKnowledgeOnly:'1',semanticRelation:scenario==='new'?'new':'followup',
        ...(scenario==='unbound'?{}:{projectBound:'1',project:'讲座'}),openingNeeds:JSON.stringify({digest,needs})}});
    let probes=0,overviewChecks=0,materialChecks=0;
    setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'project-opening',async run(call){
      if(call.request.operation==='extract' && call.request.requestId.endsWith(':project-material')){
        materialChecks++;
        expect(JSON.parse(call.request.text)).toEqual({message:goal});
        if(scenario==='broken-material')throw Error('offline');
        return {output:{values:{use:scenario==='record-material'?'record':scenario==='denied-material'?'unclear':'material',
          scope:'之前保存的讲座文章',request:'阅读'}}};
      }
      if(call.request.operation==='extract' && call.request.requestId.endsWith(':project-overview')){
        overviewChecks++;
        expect(JSON.parse(call.request.text)).toEqual({message:goal});
        if(scenario==='offline')throw Error('unavailable');
        return {output:{values:{use:scenario==='specific'?'record':'overview',scope:scenario==='overlap'?'概述本项目最近的工作和决定':'本项目最近的工作和决定',request:'概述'}}};
      }
      if(call.request.operation==='extract' && call.request.requestId.endsWith(':talk-request'))probes++;
      return semanticTestProvider.run(call);
    }}}));
    const worker=scriptedHarness('chat-worker',['worker'],()=>`当前记录未提供签到数。\n<verdict>{"decision":"pass","reason":"reported"}</verdict>`);
    setHarnesses([worker.installed]);db().enqueue(task.id,'start',{initiator:'person'});
    await drain(task.id);
    expect(worker.prompts).toHaveLength(1);
    const reused=overviewClaim || material || ['selected','new','partial','saved-fact'].includes(scenario);
    expect(materialChecks).toBe(material?1:0);
    expect(overviewChecks).toBe(overviewClaim && scenario!=='unrequested'?1:0);
    expect(probes).toBe(reused?0:1);
    if(reused){
      const run=db().runs(task.id).find(r=>r.templateRole==='chat')!;
      expect(run.talkHistory).toEqual({recall:scenario!=='unrequested',overview:scenario==='overview',
        ...(!['overview','unrequested','document'].includes(scenario)?{recordSearch:true}:{})});
    }
  });

for (const repair of ['fixed','same','unavailable','unchanged'] as const) test(`a source-bound restatement conflict is rechecked before delivery: ${repair}`,async()=>{
  const text='第一项是报名，第二项是签到，原值为 46。';
  const task=createTask({goal:text,role:'chat',route:'explore',effort:'quick',shape:'single'});
  const {traceId}=claimTrace({clientMsgId:'field-'+repair});linkTrace(traceId,task.id);
  let calls=0,reads=0;
  setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'check-fields',async run(call){
    const response=await semanticTestProvider.run(call);
    if(call.request.operation==='extract' && call.request.fields?.some(f=>f.name==='conflictingFieldClaim')) {
      reads++;
      if(reads>1 && repair==='unavailable')throw Error('unavailable');
      if(reads===1 || repair==='same')Object.assign((response.output as {values:object}).values,{
        conflictingFieldSource:'第二项是签到，原值为 46',conflictingFieldClaim:'报名为 46'});
    }
    return response;
  }}}));
  const worker=scriptedHarness('chat-worker',['worker'],()=>`${++calls===1 || repair==='same' || repair==='unchanged'?'报名为 46':'第一项是报名，第二项是签到，签到为 46。'}\n<verdict>{"decision":"pass","reason":"reported"}</verdict>`);
  setHarnesses([worker.installed]);db().enqueue(task.id,'start',{initiator:'person'},undefined,traceId);
  await drain(task.id);
  expect(db().checks(task.id).some(c=>c.checkId==='restatement' && !c.ok)).toBeTrue();
  expect(db().inbox(task.id).find(e=>e.kind==='rework')?.traceId).toBe(traceId);
  expect(db().threadFor([task.id],10).filter(r=>r.kind==='report')).toHaveLength(0);
  await drain(task.id);
  expect(calls).toBe(2);
  expect(db().checks(task.id).filter(c=>c.checkId==='restatement').map(c=>c.ok)).toEqual([false,repair==='fixed']);
  const answers=db().threadFor([task.id],10).filter(r=>r.kind==='report');
  if(repair==='fixed'){
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({traceId,text:'第一项是报名，第二项是签到，签到为 46。'});
    expect(traceById(traceId)).toMatchObject({status:'done',answerRow:answers[0]!.id});
  }else{
    expect(db().task(task.id)?.status).toBe('blocked');
    // The Host reports the pause to the user, without delivering either draft.
    expect(answers).toHaveLength(1);
    expect(answers[0]?.text).toContain('暂停');
    expect(answers[0]?.text).not.toContain('46');
    expect(db().task(task.id)?.result).toBeNull();
    expect(db().cards({taskId:task.id,open:true}).map(c=>c.kind)).toEqual(['blocked']);
    expect(db().inbox(task.id).filter(e=>e.kind==='rework').map(e=>e.status)).toEqual(['done']);
  }
});

for (const mode of ['echo','different','incomplete','twice','negative','extra','code','literal','persistent'] as const)
  test(`ordinary Talk delivers one readable answer without acting on an untagged protocol record (${mode})`,async()=>{
    const goal=mode==='literal'?'请引用 <delivery> 这段标记。':'讲座签到改成 83 人，其他值不变。';
    const task=createTask({goal,role:'chat',route:'explore',effort:'quick',shape:'single'});
    const {traceId}=claimTrace({clientMsgId:'envelope-'+mode});linkTrace(traceId,task.id);
    const body='周末讲座报名 95 人，签到 83 人。';
    const lead='已更新：'+body;
    const block=`<delivery>${body}</delivery>`;
    const suffix=JSON.stringify({decision:mode==='negative'?'fail':'pass',reason:'done',...(mode==='extra'?{wake:{afterMinutes:3,note:'extra'}}:{})});
    const draft=mode==='code'?'```xml\n'+block+'\n```':mode==='literal'?block:mode==='incomplete'?lead+'<delivery>'+body:
      mode==='twice'||mode==='persistent'?block+block:(mode==='different'?lead.replace('83','85'):lead)+block+' '+suffix;
    const repair=!['echo','code','literal'].includes(mode);
    let calls=0;
    const worker=scriptedHarness('chat-worker',['worker'],()=>++calls===1 || mode==='persistent'?draft:body+'\n<verdict>{"decision":"pass","reason":"ok"}</verdict>');
    setSemanticServiceForTest(new SemanticService({provider:semanticTestProvider}));
    setHarnesses([worker.installed]);db().enqueue(task.id,'start',{initiator:'person'},undefined,traceId);
    await drain(task.id);
    if(repair){
      expect(db().threadFor([task.id],10).filter(r=>r.kind==='report')).toHaveLength(0);
      expect(db().inbox(task.id).find(e=>e.kind==='rework')?.traceId).toBe(traceId);
      await drain(task.id);
    }
    expect(calls).toBe(repair?2:1);
    const reports=db().threadFor([task.id],10).filter(r=>r.kind==='report');
    expect(reports).toHaveLength(1);
    if(repair)expect(db().checks(task.id).filter(r=>r.checkId==='reply-envelope').map(r=>r.ok)).toEqual([false,mode!=='persistent']);
    if(mode==='persistent'){
      expect(db().task(task.id)).toMatchObject({status:'blocked',result:null});
      expect(reports[0]!.text).not.toMatch(/delivery|83|decision/);
      return;
    }
    expect(reports[0]).toMatchObject({traceId,text:repair?body:mode==='echo'?lead:draft});
    expect(traceById(traceId)).toMatchObject({status:'done',answerRow:reports[0]!.id});
    expect(db().runs(task.id).find(r=>r.templateRole==='chat')?.verdict?.wake).toBeUndefined();
  });

test('format repair preserves the original submitted request and the actual answer row',async()=>{
  const text='复述当前值，只用一行。';
  const task=createTask({goal:text,role:'chat',route:'explore',effort:'quick',shape:'single',meta:{openingOutput:JSON.stringify({lines:1})}});
  const {traceId}=claimTrace({clientMsgId:'repair-format-test'});
  linkTrace(traceId,task.id);
  let calls=0;
  const chat=scriptedHarness('chat-worker',['worker'],()=>`<delivery>${++calls===1?'42\n42':'42'}</delivery>\n<verdict>{"decision":"pass","reason":"reported"}</verdict>`);
  setHarnesses([chat.installed]);
  db().enqueue(task.id,'start',{initiator:'person'},undefined,traceId);
  await drain(task.id);
  expect(db().task(task.id)?.reworks).toBe(1);
  expect(db().inbox(task.id).find(e=>e.kind==='rework')?.traceId).toBe(traceId);
  await drain(task.id);
  const [row]=db().threadFor([task.id],10).filter(r=>r.kind==='report');
  expect(row).toMatchObject({text:'42',traceId});
  expect(traceById(traceId)).toMatchObject({status:'done',answerRow:row!.id});
});

describe('read-only questions after delivery',()=>{
  const ask='当前任务使用的是哪一组数字？只给原来的数和含义。';
  async function delivered(source:string,markedAsRecall=false) {
    const c=talk();
    const original=talkRow(c.id,'person',source);
    talkRow(c.id,'host','不可信的旧回答是 777。','report');
    const {task}=createConversation({type:'talk.convert',strategy:'single',memoryScope:'conversation',conversationId:c.id,
      expectedRevision:conversation(c.id).revision,goal:'只给合计，一行。'},actor) as {task:{id:string}};
    const events=db().claimInbox(task.id);db().finishInbox(events.map(e=>e.id));
    const root=db().task(task.id)!;
    setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'input-spans',async run(){
      return {output:{values:{product:'completed',quotes:[root.goal],tests:['只给合计'],activeFacts:source.split(/[，。]/u).filter(s=>/\d/u.test(s))}}};
    }}}));
    const state=await resolveRequirementState(root,root.goal,'delivery');
    if('error' in state)throw Error(state.error);
    db().patchTask(task.id,{status:'done',result:'原有交付 300。'});
    setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'source-question',async run({request}){
      expect(request.operation).toBe('understand');
      return {output:{language:'zh',intents:[{kind:'question',confidence:1}],references:[],relation:'followup',informationNeed:'查询本任务的原始字段',
        ...(markedAsRecall?{talkNeeds:{plugin:false,memory:false,needsMaterial:false,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:true}}:{}),
        freshness:'none',conditions:[],taskSourceRequest:ask,capabilityIds:[],execution:{route:'explore',effort:'quick',shape:'single',chat:true,web:false,research:false,knowledgeOnly:true}}};
    }}}));
    return {id:task.id,cid:c.id,original};
  }
  test('the same confirmed task answers from its frozen inputs without restarting or replacing its result',async()=>{
    const {id,cid}=await delivered('志愿者调查，报名 210 人，缺席 17 人，迟到 6 人。先不要计算。');
    const before=effectiveConversation(db().task(id)!)!.revision;
    const event={type:'say',id:'source-request',conversationId:cid,text:ask};
    await applyEventWithSemantics(event,actor);
    await applyEventWithSemantics(event,actor);
    const replies=db().threadFor([id],20).filter(row=>row.kind==='report');
    expect(replies.map(r=>r.text)).toEqual(['报名 210 人，缺席 17 人，迟到 6 人。']);
    expect(traceById(replies[0]!.traceId!)).toMatchObject({status:'answered',taskId:id,answerRow:replies[0]!.id});
    expect(db().task(id)).toMatchObject({status:'done',result:'原有交付 300。'});
    expect(effectiveConversation(db().task(id)!)!.revision).toBe(before);
    expect(db().claimInbox(id)).toHaveLength(0);
    expect(db().notes(id)).toHaveLength(0);
  });
  for(const scenario of ['marked','unmarked','resumed','other-pause','new-pause'] as const)test(`original input reads respect review pauses (${scenario})`,async()=>{
    const {id,cid}=await delivered('登记 159 人，缺席 32 人，迟到 8 人。');
    const pause={source:scenario==='other-pause'?'approval' as const:'review' as const,checkpoint:'verify' as const,reason:'awaiting review',
      autoResume:true,retryAt:null,nextCheckAt:null,resumeEvent:{kind:'verify' as const},createdAt:Date.now()};
    db().patchTask(id,{status:'blocked',pause,statusReason:'review unavailable'});
    let checks=0;
    if(scenario==='unmarked')setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'paused-source',async run({request}){
      if(request.operation==='understand')return {output:{language:'zh',intents:[{kind:'question',confidence:1}],references:[],relation:'followup',
        informationNeed:'任务来源',freshness:'none',conditions:[],capabilityIds:[],execution:{route:'explore',effort:'quick',shape:'single',chat:true,web:false,research:false,knowledgeOnly:false}}};
      checks++;expect(request.operation).toBe('extract');expect(request.text).not.toContain('159');
      return {output:{values:{intent:'all-inputs',question:ask}}};
    }}}));
    const opts={context:id,conversationId:cid};
    const plan=await planMessage(ask,opts,actor);
    if(scenario==='other-pause'){expect(plan.sourceRead).toBeUndefined();return;}
    expect(plan.sourceRead?.taskId).toBe(id);expect(plan.ownerTaskId).not.toBe(id);
    expect(checks).toBe(scenario==='unmarked'?1:0);
    const apply=()=>intake(ask,{...opts,semantic:plan},actor);
    if(scenario==='resumed' || scenario==='new-pause') {
      db().patchTask(id,scenario==='resumed'?{status:'done',pause:null}:{pause:{...pause,createdAt:pause.createdAt+1}});
      expect(apply).toThrow();
    } else {
      expect(apply().answer?.text).toBe('登记 159 人，缺席 32 人，迟到 8 人。');
      expect(db().task(id)).toMatchObject({status:'blocked',pause,result:'原有交付 300。'});
    }
    expect(db().notes(id)).toHaveLength(0);expect(db().claimInbox(id)).toHaveLength(0);
  });
  for(const scenario of ['read','other','changed','ambiguous','different','unavailable'] as const)test(`a local question missing its source marker rechecks only the new request (${scenario})`,async()=>{
    const {id,cid,original}=await delivered('登记 159 人，缺席 32 人，迟到 8 人。');
    const text=scenario==='other'?'请重新计算总数。':'请只列任务原始数字和对应含义。';
    let checks=0;
    setSemanticServiceForTest(new SemanticService({cacheTtlMs:0,provider:{id:'missing-marker',async run({request}){
      if(request.operation==='understand')return {output:{language:'zh',intents:[{kind:'question',confidence:1}],references:[],relation:'followup',
        informationNeed:'追问',freshness:'none',conditions:[],capabilityIds:[],execution:{route:'explore',effort:'quick',shape:'single',chat:true,web:false,research:false,knowledgeOnly:true}}};
      if(request.operation==='extract' && request.requestId.includes(':handoff-read:')) {
        checks++;expect(request.text).not.toContain('159');expect(request.text).not.toContain('777');
        if(scenario==='changed')db().db.query('update thread set text=? where id=?').run('已修改',original.id);
        if(scenario==='unavailable')throw Error('offline');
        return {output:{values:{intent:scenario==='other'?'other':scenario==='ambiguous'?'unclear':'all-inputs',
          question:scenario==='different'?'别的问题':scenario==='other'?null:text}}};
      }
      throw Error('unrelated execution');
    }}}));
    const read=()=>planMessage(text,{context:id,conversationId:cid},actor);
    if(scenario==='other') {
      // The decision may continue into the existing knowledge path. Never synthesize a source answer.
      const plan=await read().catch(()=>null);expect(plan?.sourceRead).toBeUndefined();
    } else if(scenario==='read') {
      const plan=await read();expect(plan.sourceRead?.taskId).toBe(id);
      expect(plan.answerReply).toBe('登记 159 人，缺席 32 人，迟到 8 人。');
      intake(text,{context:id,conversationId:cid,semantic:plan},actor);
    } else await expect(read()).rejects.toThrow();
    expect(checks).toBe(1);expect(db().task(id)).toMatchObject({status:'done',result:'原有交付 300。'});
    expect(db().notes(id)).toHaveLength(0);expect(db().claimInbox(id)).toHaveLength(0);
  });
  test('a recall hint cannot redirect an explicit local source read to another conversation',async()=>{
    const {id,cid}=await delivered('社团活动，报名 127 人，未到 13 人，提前离场 9 人。',true);
    const other=talk();talkRow(other.id,'person','报名 777 人。');
    const plan=await planMessage(ask,{context:id,conversationId:cid},actor);
    expect(plan.action).toBe('answer');
    expect(plan.answerReply).toBe('报名 127 人，未到 13 人，提前离场 9 人。');
    expect(plan.sourceRead?.taskId).toBe(id);
  });
  for(const change of ['withdrawn','edited','other-device','different-message'] as const)test(`cannot publish an old handoff after ${change}`,async()=>{
    const {id,cid,original}=await delivered('总数 210，拒绝 17，有效 193。');
    const options={context:id,conversationId:cid};
    const plan=await planMessage(ask,options,actor);
    expect(plan.action).toBe('answer');
    if(change==='withdrawn')revokeTalkFrame(id);
    if(change==='edited')db().db.query('update thread set text=? where id=?').run('总数 250',original.id);
    expect(()=>intake(change==='different-message'?'继续计算':ask,{...options,semantic:plan},change==='other-device'?{device:'other',scope:'standard'}:actor)).toThrow();
    expect(db().threadFor([id],20).filter(row=>row.kind==='report')).toHaveLength(0);
  });
});

describe("Talk to Task context", () => {
  test("conversion freezes the visible Q&A with authors and sources, and excludes other conversations and status chatter", () => {
    const c = teachingTalk();
    const converted = convert(c);
    const root = db().task(converted.task.id)!;
    expect(root.meta.talkFrameId).toBeTruthy();
    expect(grantForTask(root).knowledge).toBe(false);
    expect(grantForTask(root).scopes.some(scope => scope.startsWith('personal:'))).toBe(false);
    const resolved = resolveTalkFrame(root.id);
    expect(resolved.state).toBe("ok");
    const frame = resolved.frame!;
    expect(matches(talkV1, {...frame, actor:{...frame.actor, elevated:true}})).toBe(false);
    expect(JSON.stringify(db().recentEvents(root.id,'talk-context'))).not.toContain(MARKER);
    expect(frame.items.map((item) => item.author)).toEqual(["person", "host", "person", "host"]);
    expect(frame.items.map((item) => item.text).join("\n")).toContain("1B");
    expect(frame.items.map((item) => item.text).join("\n")).toContain("2A");
    expect(frame.items.map((item) => item.text).join("\n")).toContain("1/2");
    expect(frame.items.map((item) => item.text).join("\n")).not.toContain("UNRELATED-SECRET");
    expect(frame.items.map((item) => item.text).join("\n")).not.toContain("Started #tabcdef0123");
    expect(frame.sources.map((source) => source.kind)).toEqual(["url", "doi"]);
    expect(frame.sources[0]!.ref).toBe("https://example.org/philosophy");
    expect(frame.goal).toContain("教学卡");
    expect(frame.goalRevision).toHaveLength(12);
    const sheet = handoffSheet(root.id)!;
    expect(sheet.context).toMatchObject({ sourceConversationId: c.id, valid: true });
    expect(sheet.summary.taskId).toBe(root.id);
  });

  test('a long input keeps its trailing change and invalidates the handoff on an edit outside the excerpt', () => {
    const c = talk();
    const body = '表格说明' + '甲'.repeat(4000) + '最后更正为回收 105 份。';
    const row = talkRow(c.id,'person',body);
    const {task} = convert(c,'按更正计算');
    const root = db().task(task.id)!;
    expect(reviewPersonEvidence(root)).toContain('最后更正为回收 105 份');
    expect(talkContextForRun(root,{audience:'worker',query:'计算'}).text).toContain('最后更正为回收 105 份');
    db().db.query('UPDATE thread SET text=? WHERE id=?').run(body.slice(0,2700)+'乙'+body.slice(2701),row.id);
    expect(resolveTalkFrame(root.id).frame).toBeNull();
    expect(reviewPersonEvidence(root)).toBeNull();
  });

  test('a direct task retains source passages embedded in its opening goal with either review setting',()=>{
    for (const citationSupport of [false,true]) {
      const goal='记录 A：图书馆开放至晚上九点。列出闭馆时间和编号。';
      const {task}=applyEvent({type:'task.create',id:`direct-source-${citationSupport}`,goal,citationSupport,strategy:'single'},actor) as {task:{id:string}};
      const root=db().task(task.id)!;
      const view=effectiveConversation(root)!;
      const host=bindHostInputs(view,{activeFacts:['图书馆开放至晚上九点'],factLabels:['图书馆'],factValues:['晚上九点']},[goal])!;
      expect(host.fields).toHaveLength(1);
      expect(hostInputs(root,host)).toContain('晚上九点');
      expect(reviewPersonEvidence(root)).toContain('记录 A');
    }
  });

  test('Host binds facts, assumptions and exact line count to the authorized conversation version', () => {
    const c=talk();
    talkRow(c.id,'person','甲 13 件，乙 17 件。假设未登记 3 件。');
    talkRow(c.id,'person','更正乙为 19 件。');
    const {task}=convert(c,'用一行给出合计');
    const root=db().task(task.id)!;
    const view=effectiveConversation(root)!;
    const facts=['甲 13 件','乙为 19 件'];
    const spec={activeFacts:facts,assumptions:['假设未登记 3 件'],answerLines:1,lineSource:'用一行'};
    const bound=bindHostInputs(view,spec,[root.goal])!;
    expect(JSON.stringify(bound)).not.toContain('甲 13');
    const projection=hostInputs(root,bound)!;
    expect(projection).toContain('假设未登记 3 件');
    expect(projection).not.toContain('乙 17 件');
    for (const text of facts) {
      expect(projection).toContain(text);
      expect(reviewPersonEvidence(root)).toContain(text);
      expect(JSON.stringify(recoveryInputs(root,'合计'))).toContain(text);
    }
    expect(bindHostInputs(view,{...spec,activeFacts:['未提供的值']},[root.goal])).toBeNull();
    expect(bindHostInputs(view,{...spec,lineSource:'三行'},[root.goal])).toBeNull();
    expect(formatFailure('共 32 件。',bound)).toBeNull();
    expect(formatFailure('共 32 件。\n\n计算如下',bound)).toBeTruthy();
    db().patchTask(root.id,{meta:{...root.meta,grantRev:'7'}});
    expect(hostInputs(root,bound)).toBeNull();
  });

  test('an authorized middle condition survives conversion in the shared view, worker and review',()=>{
    const c=talk();
    const field='只有符合条件的 36 份计入合计';
    const row=talkRow(c.id,'person','甲'.repeat(1600)+field+'乙'.repeat(1600));
    const {task}=convert(c,'列出符合条件的总数');
    const root=db().task(task.id)!;
    const state=effectiveConversation(root)!;
    const host=bindHostInputs(state,{activeFacts:[field]},[root.goal])!;
    expect(hostInputs(root,host)).toContain(field);
    expect(talkContextForRun(root,{audience:'worker',query:root.goal}).text).toContain(field);
    expect(reviewPersonEvidence(root)).toContain(field);
    db().db.query('UPDATE thread SET text=replace(text,?,?) WHERE id=?').run(field,'另一个条件',row.id);
    expect(hostInputs(root,host)).toBeNull();
    expect(reviewPersonEvidence(root)).toBeNull();
  });

  test('an abbreviated correction can only bind a unique label and value in the same source cell',()=>{
    const c=talk();
    talkRow(c.id,'person','发放 130 份，回收 94 份，无效 7 份。');
    talkRow(c.id,'person','仅在本次对话中更正回收数为 96 份，其他不变。');
    const {task}=convert(c,'按更正给出统计');
    const root=db().task(task.id)!;
    const view=effectiveConversation(root)!;
    const input={activeFacts:['回收 96 份'],factLabels:['回收'],factValues:['96 份']};
    const host=bindHostInputs(view,input,[root.goal])!;
    expect(hostInputs(root,host)).toContain('回收数为 96 份');
    expect(hostInputs(root,host)).not.toContain('94 份');
    expect(bindHostInputs(view,{...input,activeFacts:['回收 7 份'],factValues:['7 份']},[root.goal])).toBeNull();
    expect(bindHostInputs({...view,inputs:[...view.inputs,...view.inputs]},input,[root.goal])).toBeNull();
    expect(bindHostInputs(view,{...input,activeFacts:['回收 98 份'],factValues:['98 份']},[root.goal])).toBeNull();
  });

  test('a legacy excerpt fingerprint restores only its originally captured prefix', () => {
    const c = talk();
    const original = '旧'.repeat(3000)+'未进入旧版交接的内容';
    talkRow(c.id,'person',original);
    const {task} = convert(c,'核对原文');
    const prefix = original.slice(0,2399)+'…';
    db().db.query(`UPDATE events SET data=json_set(data,'$.frame.items[0].text',?) WHERE task_id=? AND json_extract(data,'$.kind')='talk-context'`).run(hashText(prefix),task.id);
    expect(resolveTalkFrame(task.id).frame?.items[0]?.text).toBe(prefix);
    expect(reviewPersonEvidence(db().task(task.id)!)).not.toContain('未进入旧版交接的内容');
  });

  test('a worker cannot publish a question or candidate after a handoff is withdrawn', async () => {
    const {task} = convert(teachingTalk());
    const {chair,verify} = teachingHarnesses();
    const worker = scriptedHarness('worker',['worker'],()=>{
      revokeTalkFrame(task.id);
      return 'PRIVATE-CANDIDATE\n<verdict>{"decision":"human","reason":"missing","ask":"PRIVATE-QUESTION?"}</verdict>';
    });
    setHarnesses([chair.installed,worker.installed,verify.installed]);
    await drain(task.id);
    const kids = db().children(task.id);
    expect(kids.length).toBeGreaterThan(0);
    await drain(kids[0]!.id);
    expect(worker.prompts).toHaveLength(1);
    const child = db().task(kids[0]!.id)!;
    expect(child.status).toBe('blocked');
    expect(child.result).toBeNull();
    expect(db().threadFor([child.id],20).some(row=>row.kind==='card')).toBe(false);
  });

  test('conversion can exclude other memory while retaining the authorized handoff and its child scopes', async () => {
    const c=talk('');
    talkRow(c.id,'person','教学卡 1B、2A，判定 1/2。');
    talkRow(c.id,'host',MARKER,'report');
    const {task}=createConversation({type:'talk.convert',conversationId:c.id,expectedRevision:1,goal:'把刚才的讲解做成教学卡，必须保留 1B、2A 和 1/2 的判定。',memoryScope:'conversation'},actor) as {task:{id:string}};
    const root=db().task(task.id)!;
    expect(grantForTask(root).knowledge).toBe(false);
    expect(resolveTalkFrame(root.id).state).toBe('ok');
    const {chair,worker,verify}=teachingHarnesses();
    setHarnesses([chair.installed,worker.installed,verify.installed]);
    await drain(root.id);
    const kids=db().children(root.id);
    expect(kids.length).toBeGreaterThan(0);
    expect(kids.every(k=>!grantForTask(k).knowledge)).toBe(true);
    expect(chair.prompts[0]).toContain(MARKER);
  });

  test('conversation-only work and review share live post-conversion answers, including their expiry', () => {
    const c=talk('');
    talkRow(c.id,'person','南组 29 份');
    const {task}=createConversation({type:'talk.convert',conversationId:c.id,expectedRevision:1,goal:'计算两组合计',memoryScope:'conversation',strategy:'single'},actor) as {task:{id:string}};
    const root=db().task(task.id)!;
    const card=db().putCard({id:'late-data',taskId:root.id,kind:'question',title:'Question',body:'请补充',options:[],allowText:true,
      status:'answered',answer:{option:null,text:'北组共 11 份 /confirm secret-value',device:actor.device},createdAt:Date.now(),answeredAt:Date.now()});
    db().addThread({taskId:root.id,kind:'card',author:'host',text:card.title,cardId:card.id,pointer:null,delivery:'sent'});
    const views=()=>[reviewPersonEvidence(root),talkContextForRun(root,{audience:'worker',query:'继续'}).text];
    for(const text of views()) {
      expect(text).toContain('北组共 11 份');
      expect(text).toContain('南组 29 份');
      expect(text).not.toContain('secret-value');
    }
    db().putCard({...card,status:'expired'});
    for(const text of views()) expect(text).not.toContain('北组共 11 份');
  });

  test('a single worker cannot ask using withdrawn material', async () => {
    const c=teachingTalk();
    const {task}=createConversation({type:'talk.convert',strategy:'single',conversationId:c.id,expectedRevision:1,goal:'核对教学卡'},actor) as {task:{id:string}};
    const worker=scriptedHarness('worker',['worker'],()=>{
      revokeTalkFrame(task.id);
      return 'PRIVATE-CANDIDATE\n<verdict>{"decision":"human","reason":"missing","ask":"PRIVATE-QUESTION?"}</verdict>';
    });
    setHarnesses([worker.installed,teachingHarnesses().verify.installed]);
    await drain(task.id);
    expect(worker.prompts).toHaveLength(1);
    expect(db().task(task.id)?.status).toBe('blocked');
    expect(db().task(task.id)?.result).toBeNull();
    expect(db().threadFor([task.id],20).some(row=>row.kind==='card')).toBe(false);
  });

  test('a withdrawal after work but before publication blocks the late result', () => {
    const {task} = convert(teachingTalk());
    revokeTalkFrame(task.id);
    const late = settle(task.id,'done','late completion',{result:'PRIVATE-OUTDATED-ANSWER'});
    expect(late?.status).toBe('blocked');
    expect(late?.statusReason).toBe('talk-source-invalid');
    expect(late?.result).toBeNull();
    const report = db().threadFor([task.id],20).findLast(row=>row.kind==='report');
    expect(report?.text).toContain('已撤回');
    expect(report?.text).not.toContain('重试验收');
    expect(db().threadFor([task.id],20).map(row=>row.text).join(' ')).not.toContain('PRIVATE-OUTDATED-ANSWER');
  });

  test('an old correction surrounded by status rows remains visible to work and review', () => {
    const c=talk();
    talkRow(c.id,'person','起初发放 200 份');
    for(let i=0;i<405;i++) talkRow(c.id,'host',`进度 ${i}`,'status');
    talkRow(c.id,'person','更正为发放 240 份');
    for(let i=0;i<405;i++) talkRow(c.id,'host',`进度 ${i}`,'status');
    talkRow(c.id,'person','回收 120 份');
    const {task}=convert(c,'算回收率');
    const root = db().task(task.id)!;
    expect(reviewPersonEvidence(root)).toContain('更正为发放 240 份');
    expect(talkContextForRun(root,{audience:'worker',query:root.goal}).text).toContain('更正为发放 240 份');
  });

  test('the latest person correction survives a long trailing host report and source list', () => {
    const c=talk();
    talkRow(c.id,'person','原始目标'+'背景'.repeat(1100));
    talkRow(c.id,'person','改为仅统计乙组。');
    const links = Array.from({length:24},(_,i)=>`https://example.org/${i}/${'x'.repeat(75)}`).join(' ');
    talkRow(c.id,'host',links,'report');
    for(let i=0;i<6;i++) talkRow(c.id,'host','旧背景'.repeat(780),'report');
    const {task}=convert(c,'按最新口径统计');
    const text=talkContextForRun(db().task(task.id)!,{audience:'worker',query:'统计',maxChars:2200}).text;
    expect(text.length).toBeLessThanOrEqual(2200);
    expect(text).toContain('改为仅统计乙组。');
  });

  test('conversion beyond the first 400 rows preserves the opening and most recent correction', () => {
    const c=talk();
    talkRow(c.id,'person','最初要求写初稿');
    for(let i=0;i<405;i++) talkRow(c.id,'host',`讨论 ${i}`);
    talkRow(c.id,'person','改为只写绪论，保留引用');
    const {task}=convert(c,'只写绪论，保留引用');
    const frame=resolveTalkFrame(task.id).frame!;
    expect(frame.items[0]?.text).toBe('最初要求写初稿');
    expect(frame.items.at(-1)?.text).toBe('改为只写绪论，保留引用');
    expect(frame.items.length).toBeLessThanOrEqual(24);
  });

  test("a frame over budget keeps the first request and the latest correction and records what was omitted", () => {
    const c = talk();
    talkRow(c.id, "person", "FIRST-REQUEST 请讲解 1B。");
    for (let i = 0; i < 9; i++) talkRow(c.id, "host", `OLD-MIDDLE-${i} ${"背景说明。".repeat(900)}`, "report");
    talkRow(c.id, "person", "LATEST-CORRECTION 1B 判为 1/2，不要再写 1。");
    const converted = convert(c, "把 1B 的最终判定做成教学卡。");
    const frame = resolveTalkFrame(converted.task.id).frame!;
    expect(frame.omitted?.count).toBeGreaterThan(0);
    expect(frame.omitted!.rowIds).not.toContain(frame.items[0]!.rowId);
    expect(frame.items.at(-1)!.text).toContain("LATEST-CORRECTION");
    const text = talkContextForRun(db().task(converted.task.id)!, { audience: "chair", query: "教学卡" }).text;
    expect(text).toContain("FIRST-REQUEST");
    expect(text).toContain("LATEST-CORRECTION");
    expect(text).toContain("omitted");
  });

  for (const recover of [true, false]) test(`non-verbatim requirements get one blind retry (recover=${recover})`, async () => {
    const {task} = convert(teachingTalk());
    let calls = 0;
    setSemanticServiceForTest(new SemanticService({provider:{id:'quote-retry', async run({request}) {
      expect(request.text).not.toContain('part answer');
      expect(request.text).not.toContain(MARKER);
      const exact = ++calls === 2 && recover;
      return {output:{values:{product:'completed',quotes:['教学卡',exact?'1/2':'虚构的得分'],tests:['Check answers','Check score']}}};
    }}}));
    const {chair,worker,verify} = teachingHarnesses();
    setHarnesses([chair.installed,worker.installed,verify.installed]);
    await drain(task.id);
    for (const kid of db().children(task.id)) await drain(kid.id);
    await drain(task.id);
    await drain(task.id);
    expect(calls).toBe(2);
    expect(db().task(task.id)?.status).toBe(recover?'done':'blocked');
    expect(db().ledgerRows(task.id).some(r=>r.action==='verify.coverage')).toBe(recover);
    if (!recover) expect(verify.prompts).toHaveLength(0);
  });

  test('a verifier cannot pass by dropping an obligation even when every excerpt is genuine', async () => {
    const {task} = convert(teachingTalk());
    const {chair,worker} = teachingHarnesses();
    const verify = scriptedHarness('verify',['verify'],()=>`<verdict>${JSON.stringify({decision:'pass',reason:'looks complete',
      coverage:{form:'completed',items:[{id:1,status:'met',evidence:'教学卡 1B、2A',finding:'Both answers match'}],missing:[]}})}</verdict>`);
    setHarnesses([chair.installed,worker.installed,verify.installed]);
    await drain(task.id);
    for (const kid of db().children(task.id)) await drain(kid.id);
    await drain(task.id);
    await drain(task.id);
    expect(verify.prompts).toHaveLength(2);
    expect(verify.prompts[1]).toContain('missing requirement IDs: 2');
    expect(db().task(task.id)?.status).toBe('blocked');
    expect(db().ledgerRows(task.id).some(r=>r.action==='verify.coverage')).toBe(false);
  });

  test('an explicitly requested blank form needs a distinct verified form receipt after a generic pass', async () => {
    const {task} = convert(teachingTalk(),'交付空白成绩表，不写入答案');
    const table = '| 题号 | 答案 |\n| --- | --- |\n| | |';
    const {chair} = teachingHarnesses();
    const worker = scriptedHarness('worker',['worker'],()=>`${table}\n<verdict>{"decision":"pass","reason":"draft"}</verdict>`);
    let reviews = 0;
    const verify = scriptedHarness('verify',['verify'],()=>`<verdict>${JSON.stringify({decision:'pass',reason:'checked',
      coverage:{form:++reviews===1?'completed':'requested-template',items:[{id:1,status:'met',evidence:table,finding:'One blank answer cell, no values'}],missing:[]}})}</verdict>`);
    setHarnesses([chair.installed,worker.installed,verify.installed]);
    await drain(task.id);
    for (const kid of db().children(task.id)) await drain(kid.id);
    await drain(task.id);
    await drain(task.id);
    expect(verify.prompts[0]).toContain('coverage.form="requested-template"');
    expect(reviews).toBe(2);
    expect(db().task(task.id)?.status).toBe('done');
    expect(db().task(task.id)?.result).toBe(table);
    expect(db().ledgerRows(task.id).filter(r=>r.action==='verify.coverage').map(r=>r.detail.form)).toEqual(['requested-template']);
  });

  test("the chair, every plan part and the final synthesis receive the same frozen basis; verify does not", async () => {
    const c = teachingTalk();
    const converted = convert(c);
    const { chair, worker, verify } = teachingHarnesses();
    setHarnesses([chair.installed, worker.installed, verify.installed]);

    await drain(converted.task.id);
    expect(db().task(converted.task.id)?.status).toBe("waiting_child");
    const kids = db().children(converted.task.id);
    expect(kids.every(kid => kid.meta.workspaceOnly === '1' && !grantForTask(kid).knowledge)).toBe(true);
    expect(kids).toHaveLength(2);
    expect(chair.prompts[0]).toContain("Authorized Talk history");
    expect(chair.prompts[0]).toContain(MARKER);
    expect(chair.prompts[0]).toContain("person");
    expect(chair.prompts[0]).toContain("VicBot (host)");

    for (const kid of kids) {
      expect(handoffPacketForRun(kid).state).toBe("ok");
      await drain(kid.id);
      expect(db().task(kid.id)?.status).toBe("done");
    }
    const packets = kids.map((kid) => db().recentEvents(kid.id, "handoff-packet", 10).at(-1)!.event);
    expect(packets.every((event) => event.kind === "handoff-packet" && event.packet?.from.taskId === converted.task.id)).toBe(true);

    await drain(converted.task.id);
    await drain(converted.task.id);
    expect(db().task(converted.task.id)?.status).toBe("done");
    expect(worker.prompts.length).toBeGreaterThanOrEqual(3);
    expect(worker.prompts.every((prompt) => prompt.includes(MARKER))).toBe(true);
    expect(worker.prompts.slice(0, 2).every((prompt) => prompt.includes("Task handoff (validated)"))).toBe(true);
    const synthesis = worker.prompts.find((prompt) => prompt.includes("## Final synthesis"))!;
    expect(synthesis).toContain("Authorized Talk history");
    expect(synthesis).toContain(MARKER);
    expect(verify.prompts).toHaveLength(1);
    expect(verify.prompts[0]).not.toContain("Authorized Talk history");
    expect(verify.prompts[0]).not.toContain(MARKER);
  });

  test("a revoked frame and a narrowed permission are refused with a reason instead of being replayed", () => {
    const c = teachingTalk();
    const converted = convert(c);
    const root = db().task(converted.task.id)!;
    const before = talkContextForRun(root, { audience: "chair", query: root.goal });
    expect(before.state).toBe("ok");
    expect(before.text).toContain(MARKER);

    revokeTalkFrame(root.id, "person withdrew the conversion context");
    expect(resolveTalkFrame(root.id).state).toBe("revoked");
    const after = talkContextForRun(db().task(root.id)!, { audience: "chair", query: root.goal });
    expect(after.state).toBe("revoked");
    expect(after.text).toContain("不可用");
    expect(after.text).not.toContain(MARKER);
    const sheet = handoffSheet(root.id)!;
    expect(sheet.context?.valid).toBe(false);
    expect(sheet.context?.reason).toContain("withdrawn");
  });

  test("the revoke event is accepted by the API and keeps prior artifacts intact", () => {
    const c = teachingTalk();
    const converted = convert(c);
    applyEvent({ type: "talk.context.revoke", id: "revoke-1", conversationId: c.id, reason: "the person changed their mind" }, actor);
    expect(resolveTalkFrame(converted.task.id).state).toBe("revoked");
    expect(db().task(converted.task.id)).not.toBeNull();
    expect(db().recentEvents(converted.task.id, "talk-context", 20).some((row) => row.event.kind === "talk-context" && row.event.phase === "frozen")).toBe(true);
  });

  test("a permission revision change invalidates the frozen frame", () => {
    const c = teachingTalk();
    const converted = convert(c);
    const root = db().task(converted.task.id)!;
    db().patchTask(root.id, { meta: { ...db().task(root.id)!.meta, grantRev: "2" } });
    expect(resolveTalkFrame(root.id).state).toBe("permission-changed");
    expect(talkContextForRun(db().task(root.id)!, { audience: "chair", query: root.goal }).text).not.toContain(MARKER);
  });

  test("a direct task has no frame and receives no Talk block", () => {
    const task = createTask({ goal: "direct work", route: "explore", effort: "quick" });
    expect(resolveTalkFrame(task.id).state).toBe("not-applicable");
    const context = talkContextForRun(task, { audience: "worker", query: task.goal });
    expect(context.state).toBe("not-applicable");
    expect(context.text).toBe("");
  });
});

describe("structured work summary and task handoff", () => {
  test("the summary separates plan, draft, execution and verification, and a self-report stays inference", () => {
    const cwd = mkdtempSync(join(dir, "work-"));
    writeFileSync(join(cwd, "paired.csv"), "donor,delta\nD1,20\nD3,30\n");
    const task = createTask({
      goal: "write the paired table",
      route: "build",
      effort: "quick",
      cwd,
      contract: { acceptance: [{ id: "table", kind: "file", path: "paired.csv" }], constraints: ["do not edit input"], artifacts: ["paired.csv", "missing.csv"] },
      contractTier: "edited",
    });
    db().addCheck({
      taskId: task.id,
      runId: null,
      checkId: "table",
      kind: "file",
      ok: true,
      detail: "paired.csv has 2 rows",
      attempt: 1,
      receipt: { path: "paired.csv", exists: true, sha256: "a".repeat(64), bytes: 24 },
    });
    settle(task.id, "done", "checks passed", { result: "I generated the paired table." });
    const summary = buildWorkSummary(db().task(task.id)!, { authorRole: "executor" });
    expect(matches(summaryV1, {...summary, stages:undefined})).toBe(false);
    expect(matches(summaryV1, {...summary, approved:true})).toBe(false);
    expect(summary.briefVersion).toBe(1);
    expect(summary.stages.planned).toContain("artifact paired.csv");
    expect(summary.stages.executed.some((row) => row.includes("paired.csv") && row.includes("sha256"))).toBe(true);
    expect(summary.stages.verified).toContain("table attempt 1");
    expect(summary.results.find((row) => row.ref === `path` || row.kind === "inference")?.kind).toBe("inference");
    const paired = summary.files.find((file) => file.path === "paired.csv")!;
    expect(paired).toMatchObject({ exists: true, bytes: 24, source: "contract" });
    expect(paired.sha256).toHaveLength(64);
    expect(summary.files.find((file) => file.path === "missing.csv")).toMatchObject({ exists: false });
    expect(summary.unresolved.some((row) => row.text.includes("missing.csv"))).toBe(true);
    expect(workSummaryMarkdown(summary)).toContain("#### 阶段区分");

    const first = recordWorkSummary(task.id, { authorRole: "executor" });
    const second = recordWorkSummary(task.id, { authorRole: "executor" });
    expect(second?.id).toBe(first?.id);
    expect(db().recentEvents(task.id, "work-summary", 10)).toHaveLength(1);
    const sheet = handoffSheet(task.id)!;
    expect(sheet.summary.taskId).toBe(task.id);
    expect(sheet.context).toBeNull();
    expect(sheet.markdown).toContain("## 工作摘要");
  });

  test("a plan packet names sender, receiver, target brief, permission ceiling and remaining budget", () => {
    const parent = createTask({
      goal: "parent plan",
      route: "explore",
      effort: "quick",
      shape: "orchestrated",
    });
    const plan: PlanItem[] = [{ key: "a", goal: "collect one fact", route: "explore", effort: "quick", dependsOn: [], artifacts: [] }];
    expect(createChildren(parent, plan)).toBeNull();
    const child = db().children(parent.id)[0]!;
    const packet = resolveHandoffPacket(child);
    expect(packet.state).toBe("ok");
    expect(packet.packet).toMatchObject({
      purpose: "plan-part",
      from: { taskId: parent.id },
      to: { taskId: child.id },
    });
    expect(matches(transferV1, {...packet.packet, budget:{...packet.packet!.budget,remainingToolCalls:-1}})).toBe(false);
    expect(packet.packet!.permissionCeiling.caps.read).toBe(true);
    expect(packet.packet!.budget.remainingToolCalls).toBeGreaterThan(0);
    expect(handoffPacketForRun(child).text).toContain("From #" + parent.id);
    expect(handoffPacketForRun(child).text).toContain("Budget:");

    db().patchTask(child.id, { goal: `${child.goal}\nchanged` });
    expect(resolveHandoffPacket(db().task(child.id)!).state).toBe("stale");
    revokeHandoffPacket(child.id, "withdrawn");
    expect(resolveHandoffPacket(db().task(child.id)!).state).toBe("revoked");
  });
});
