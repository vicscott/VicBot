import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { uploadAttachment } from "../src/attachments";
import { applyEventWithSemantics, savedSay } from "../src/server";
import { setSemanticServiceForTest } from "../src/semantics";
import { semanticTestService } from "./semantic-stub";
import { SemanticService } from "../src/semantics/service";
import {
  SemanticProviderError,
  type SemanticProvider,
  type SemanticProviderCall,
  type SemanticRequest,
  type SemanticUnderstanding,
} from "../src/semantics/types";
import { db, Store, useStore } from "../src/store";
import { indexKnowledgeMessage } from '../src/knowledge/extract';
import { effectiveConversation } from '../src/context/talk-frame';
import { refreshTopic, topicForRoot } from '../src/recent-topic';
import { isolateSemanticMemory } from './semantic-memory-fixture';
import { longNotes } from '../src/wake/memory';
import { saveSource } from "../src/library";
import { createConversation } from "../src/conversations";
import type { Actor } from "../src/engine/tasks";
import { planMessage } from '../src/engine/intake';
import { claimTrace, measureIntake, observeIntakeRun, spansFor, traceById, traceByClientMessage, traceView } from '../src/trace';
import { consumeStorageGrant } from '../src/semantics/intake';

const ACTOR: Actor = { device: "test-device", scope: "full" };

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "smalltalk", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "say hello",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

function scripted(delayMs = 0, overrides: Partial<SemanticUnderstanding> = {}): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "scripted",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      if (delayMs) await Bun.sleep(delayMs);
      if(call.request.operation==='classify' && call.request.labels?.includes('save_only')) return {output:{label:'save_only',confidence:1}};
      return { output: understanding(overrides), model: "scripted-model" };
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

describe("the HTTP message path", () => {
  isolateSemanticMemory();
  beforeEach(() => {
    useStore(new Store(":memory:"));
    setSemanticServiceForTest(null);
  });
  afterEach(() => {
    setSemanticServiceForTest(semanticTestService());
  });

  test("Home answers a misrouted personal reading question once across delivery retries", async () => {
    const provider = scripted(0, { intents: [{ kind: "recall", confidence: 0.9 }], capabilityIds: ["knowledge.library"],
      personalQuery: { operation: "history", scope: "all", kind: "any", activity: "read", include: [["psychiatry", "精神疾病"]], exclude: [], ordinal: null, combine: "any" },
      entities: [{ type: "topic", text: "psychiatry" }], relation: "followup" });
    install(provider);
    saveSource({ url: "https://example.org/a", title: "精神疾病遗传研究", origin: "manual" });
    saveSource({ url: "https://example.org/b", title: "Adobe Illustrator", origin: "manual" });
    const body = { type: "say", text: "Have I read any psychiatry papers?", id: "home-history", clientMsgId: "home-recall" };
    const first = await applyEventWithSemantics(body, ACTOR);
    const originalCalls = provider.calls.length;
    const second = await applyEventWithSemantics(body, ACTOR);
    expect(JSON.stringify(first)).toContain("精神疾病遗传研究");
    expect(JSON.stringify(first)).not.toContain("Illustrator");
    expect(JSON.stringify(second)).toContain("精神疾病遗传研究");
    expect(provider.calls.filter(call => call.operation === "understand")).toHaveLength(1);
    expect(provider.calls).toHaveLength(originalCalls);
  });

  test('survey data misclassified as memory-only cannot create a project note without a storage instruction', async () => {
    const text='独立的新调查，和之前所有调查无关。南组 29 份，北组数据尚未拿到。先只回“收到”。';
    install(scripted(0,{language:'zh',memoryOnly:true,memory:{text:text.split('先只')[0]!,scope:'long',area:'research',visibility:'project'}}));
    const result=await applyEventWithSemantics({type:'say',id:'survey-data',text},ACTOR) as {task:{id:string}};
    expect(db().ledgerRows(result.task.id).some(r=>r.action==='memory.commit')).toBe(false);
    expect(db().threadFor([result.task.id]).some(row=>row.text===text)).toBe(true);
  });

  test('a classifier cannot turn a survey passage containing the note into a storage instruction',async()=>{
    const storageRequest='独立的新调查，和之前所有调查无关。南组 29 份，北组数据尚未拿到。';
    const text=storageRequest+'先只回“收到”。';
    const p=scripted(0,{language:'zh',memoryOnly:false,memory:{text:'南组 29 份，北组数据尚未拿到。',storageRequest,scope:'long',area:'general',visibility:'project'}});
    const run=p.run.bind(p);let classified=false;
    p.run=async call=>{
      if(call.request.operation!=='classify')return run(call);
      classified=true;return {output:{label:'save_and_reply',confidence:0.9}};
    };
    install(p);
    const result=await applyEventWithSemantics({type:'say',id:'overlapping-storage',text},ACTOR) as {task:{id:string}};
    expect(db().ledgerRows(result.task.id).some(r=>r.action==='memory.commit')).toBeFalse();
    expect(classified).toBeFalse();
    expect(db().threadFor([result.task.id]).some(row=>row.text===text)).toBeTrue();
  });

  for (const label of ['session_only','unavailable','ambiguous']) test(`a source-matching fragment cannot authorize memory on its own: ${label}`,async()=>{
    const text='示例指令“请长期记住”仅用于讨论。北组 11 份，先只回复收到。';
    const p=scripted(0,{language:'zh',memoryOnly:true,memory:{text:'北组 11 份',storageRequest:'请长期记住',scope:'long',area:'research',visibility:'global'}});
    const run=p.run.bind(p);
    p.run=async call=>{
      if(call.request.operation!=='classify')return run(call);
      if(label==='unavailable')throw Error('offline');
      return {output: label==='ambiguous'?{label:'save_only',labels:['save_only','session_only'],confidence:1}:{label,confidence:1}};
    };
    install(p);
    const result=await applyEventWithSemantics({type:'say',id:'not-authorized',text},ACTOR) as {task:{id:string}};
    expect(db().ledgerRows(result.task.id).some(r=>r.action==='memory.commit')).toBeFalse();
    expect(db().threadFor([result.task.id]).some(row=>row.text===text)).toBeTrue();
  });

  test('reading the current field after an expired override stays in chat even if initially routed to own messages',async()=>{
    install(scripted());
    const start=await applyEventWithSemantics({type:'say',id:'actual',text:'Actual votes 120'},ACTOR) as {task:{id:string}};
    const id=start.task.id;
    db().patchTask(id,{status:'done'});
    const text='This turn only use 88';
    const owner=db().threadFor([id]).find(r=>r.author==='person')!;
    const anchor=(s:string)=>({start:0,end:s.length,digest:new Bun.CryptoHasher('sha256').update(s).digest('hex')});
    const note=db().putNote({id:crypto.randomUUID(),taskId:id,text,correctionScope:'turn',mode:'push',status:'read',device:ACTOR.device,createdAt:Date.now(),readAt:Date.now(),
      chairEdit:{operation:'replace',previous:{row:owner.id,...anchor(owner.text)},replacement:anchor(text)}});
    db().addThread({taskId:id,kind:'say',author:'person',text,cardId:null,pointer:null,delivery:'sent',frame:{decision:'continue',taskId:id,reason:'explicit',confidence:1,alt:null,noteId:note.id}});
    const ask='Show the actual vote count';
    const p=scripted(0,{relation:'followup',references:[{text:'actual',targetId:id}],intents:[{kind:'recall',confidence:1}],
      personalQuery:{operation:'history',scope:'all',kind:'any',activity:'any',combine:'any',include:[['votes']],exclude:[],ordinal:null,recordSource:'own-messages'}});
    const run=p.run.bind(p);let probed=false;
    p.run=async call=>{
      if(call.request.operation!=='extract')return run(call);
      probed=true;
      return {output:{values:{operation:'display',source:ask,previousPosition:1,duration:'none',localOnly:true}}};
    };
    install(p);
    const plan=await planMessage(ask,{context:id},ACTOR);
    expect(probed).toBeTrue();
    expect(plan).toMatchObject({action:'followup',targetTaskId:id,understanding:{personalQuery:null}});
    expect(plan.chairChange).toBeUndefined();
    expect(plan.answerReply).toBeUndefined();
  });

  test('a correction cannot be narrowed to repeating old quantities and a character limit', async () => {
    const ask = '把 60 人更正为 55 人，补充相对增幅，保留读书节这个限制。仍在 100 字以内，只给修改后的正文。';
    install(scripted(0, { relation: 'followup', correctionScope: 'conversation', intents: [{kind:'correction', confidence:1}, {kind:'request', confidence:1}],
      output: { maxChars: 100, lengthSource: '仍在 100 字以内', repeatNumbers: '只给修改后的正文' } }));
    expect((await planMessage(ask, {}, ACTOR)).understanding.output).toEqual({ maxChars: 100 });
    install(scripted(0, { output: {repeatNumbers: '请复述'} }));
    expect((await planMessage('编号 21，记录 9， 请复述', {}, ACTOR)).understanding.output).toEqual({repeatNumbers:'请复述'});
  });

  test('only a verbatim acknowledgement in the current chat can constrain its answer', async () => {
    const ask='Acknowledge this note with “Got it”.';
    install(scripted(0,{output:{exactReply:'Got it'},execution:{route:'explore',effort:'quick',shape:'single',chat:true,web:false,research:false}}));
    expect((await planMessage(ask,{},ACTOR)).understanding.output).toEqual({exactReply:'Got it'});
    expect((await planMessage('New data arrived.',{},ACTOR)).understanding.output).toBeUndefined();
    install(scripted(0,{output:{exactReply:'Got it',lines:1},execution:{route:'explore',effort:'quick',shape:'orchestrated',chat:false,web:false,research:false}}));
    expect((await planMessage(ask,{},ACTOR)).understanding.output).toEqual({lines:1});
  });

  for(const mode of ['granted','denied','overlap','invented']) test(`repairing a whole-message note still requires distinct spans and independent consent: ${mode}`,async()=>{
    const text='请长期记住：我偏好矢量图。临时编号 XQ-753 不要保存。只回复收到。';
    const p=scripted(0,{language:'zh',memoryOnly:true,memory:{text,storageRequest:'我偏好矢量图',scope:'long',area:'general',visibility:'project'}});
    const run=p.run.bind(p);
    let permissions=0;
    p.run=async call=>{
      if(call.request.operation==='extract' && call.request.fields?.some(f=>f.name==='instruction')) {
        return {output:{values:{instruction:mode==='overlap'?'请长期记住：我偏好矢量图':'请长期记住',note:mode==='invented'?'矢量图优先':'我偏好矢量图'}}};
      }
      if(call.request.operation!=='classify')return run(call);
      permissions++;
      return {output:{label:mode==='denied'?'session_only':'save_and_reply',confidence:0.95}};
    };
    install(p);
    const result=await applyEventWithSemantics({type:'say',id:`mixed-${mode}`,text},ACTOR) as {row:{id:number},task:{id:string}};
    expect(permissions).toBe(['denied','granted'].includes(mode)?1:0);
    expect(db().ledgerRows(result.task.id).filter(r=>r.action==='memory.commit')).toHaveLength(mode==='granted'?1:0);
    if(mode==='granted')expect(longNotes().filter(n=>n.sourceRef===`row:${result.row.id}`).map(n=>n.text)).toEqual(['我偏好矢量图']);
  });

  for(const scenario of ['unclear','conversion','storage-conflict','accepted'] as const) test(`only accepted corrections can enter the current project record (${scenario})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create',project:'公开课'},ACTOR) as {conversation:{id:string}};
    const send=(id:string,text:string)=>applyEventWithSemantics({type:'say',id,text,conversationId:c.id},ACTOR);
    install(scripted());
    const first=await send('initial','秋季班报名 74 人。') as {task:{id:string}};
    const id=first.task.id;
    db().patchTask(id,{status:'done',result:'已收到。'});
    const storage=scenario==='storage-conflict';
    const p=scripted(0,{language:'zh',relation:'correction',intents:[{kind:'correction',confidence:1}],
      references:[{text:'秋季班',targetId:id}],correctionScope:storage?'long':scenario==='unclear'?'unclear':'conversation',
      memory:storage?{text:'其他保持',storageRequest:'秋季班报名改为 80 人',scope:'long',area:'research',visibility:'project',correction:true}:null,
      execution:{route:'operate',shape:'single',effort:'quick',web:false,research:false,chat:false}});
    const run=p.run.bind(p);
    p.run=async call=>{
      if(call.request.operation==='classify')return {output:{label:'session_only',confidence:1}};
      if(call.request.operation==='extract')return {output:{values:{duration:scenario==='conversion'?'conversation':storage?'unclear':'conversation',
        source:'秋季班报名改为 80 人',operation:'replace',previousPosition:1,replacementPosition:1,localOnly:scenario!=='conversion'}}};
      return run(call);
    };
    install(p);
    const text='秋季班报名改为 80 人，其他保持。';
    const result=await send('change',text) as {row:{id:number};answer?:{text:string}};
    const live=db().task(id)!;
    const accepted=scenario==='accepted';
    expect(db().threadRow(result.row.id)?.text).toBe(text);
    expect(db().notes(id).length).toBe(accepted?1:0);
    if(storage)expect(result.answer?.text).toContain('更正');
    expect(effectiveConversation(live)?.inputs.some(input=>input.row===result.row.id)).toBe(accepted);
    refreshTopic(id,{eventId:'test-rebuild'});
    expect(JSON.stringify(topicForRoot(id)).includes('80 人')).toBe(accepted);
    if(!accepted)expect(indexKnowledgeMessage(result.row.id,{force:true})).toMatchObject({indexed:false,reason:'not-eligible'});
    expect(db().ledgerRows(id).some(row=>row.action==='memory.commit')).toBeFalse();
  });

  for (const scenario of ['project','long','flag-only','missing-target','broader','ambiguous','offline','turn','bad-source','no-local'] as const)
    test(`a project classification without write authority must bind a local edit, clarify or leave a recoverable failure (${scenario})`,async()=>{
      const {conversation:c}=createConversation({type:'talk.create',project:'阅览室'},ACTOR) as {conversation:{id:string}};
      const send=(id:string,text:string)=>applyEventWithSemantics({type:'say',id,text,conversationId:c.id},ACTOR);
      install(scripted());
      const first=await send('opened','周三统计，入馆 98 人，离馆 45 人。') as {task:{id:string};row:{id:number}};
      const id=first.task.id;
      db().patchTask(id,{status:'done',result:'已收到。'});
      const text=scenario==='turn'?'仅这次入馆按 103 人，之后恢复。':scenario==='broader'?'全项目的入馆人数改为 103。':'周三入馆改为 103 人，其他保持。';
      let durationCalls=0;
      const provider=scripted(0,{language:'zh',relation:scenario==='flag-only'?'followup':'correction',
        intents:[{kind:scenario==='flag-only'?'request':'correction',confidence:1}],memory:null,
        correctionScope:scenario==='long'?'long':'project',
        talkNeeds:{plugin:false,memory:true,needsMaterial:false,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false},
        execution:{route:'explore',shape:'single',effort:'quick',web:false,research:false,chat:true,knowledgeOnly:true}});
      const raw=provider.run.bind(provider);
      provider.run=async call=>{
        if(call.request.operation!=='extract'||!call.request.requestId.endsWith(':duration'))return raw(call);
        durationCalls++;
        if(scenario==='offline' && durationCalls===1)throw Error('offline');
        return {output:{values:{duration:scenario==='turn'?'turn':scenario==='ambiguous'?'unclear':'conversation',
          source:scenario==='bad-source'?'虚构的引文':text.split('，')[0],localOnly:!['broader','no-local'].includes(scenario),
          ...(scenario==='missing-target'?{}:{operation:'replace',previousPosition:2,replacementPosition:1})}}};
      };
      install(provider);
      const pending=()=>db().db.query('SELECT reason FROM pending_talk_edit WHERE task_id=?').all(id);
      if(scenario==='offline'){
        await expect(send('change',text)).rejects.toMatchObject({status:503,deliveryCode:'intake_unavailable'});
        expect(db().notes(id)).toHaveLength(0);
        expect(db().db.query('SELECT id FROM thread WHERE task_id=? AND text=?').all(id,text)).toHaveLength(0);
        expect(pending()).toEqual([{reason:'provider-failed'}]);
        expect(db().ledgerRows(id).some(r=>['memory.authorize','memory.commit'].includes(r.action))).toBeFalse();
      }
      const result=await send('change',text) as {row:{id:number};answer?:{text:string}};
      if(scenario==='offline'){
        expect(pending()).toHaveLength(0);
        expect(await send('change',text)).toMatchObject({row:{id:result.row.id}});
        expect(db().db.query('SELECT id FROM thread WHERE task_id=? AND text=?').all(id,text)).toEqual([{id:result.row.id}]);
      }
      expect(durationCalls).toBe(scenario==='offline'?2:1);
      const accepted=['project','long','flag-only','turn','offline'].includes(scenario);
      const notes=db().notes(id);
      if(accepted){
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatchObject({correctionScope:scenario==='turn'?'turn':'conversation',chairEdit:{operation:'replace',previous:{row:first.row.id}}});
      }else{
        expect(notes).toHaveLength(0);expect(result.answer?.text).toContain('更正');
        expect(db().threadRow(result.row.id)?.frame?.unappliedChange).toBe('clarify');
      }
      expect(db().ledgerRows(id).some(r=>['memory.authorize','memory.commit'].includes(r.action))).toBeFalse();
    });

  for (const confidence of [0.85,0.97]) test(`project conversation and durable storage have separate receipts (${confidence})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create',project:'讲座'},ACTOR) as {conversation:{id:string}};
    const note='系列讲座一共 15 场，已举办 8 场。',instruction='请记住本项目的统计口径';
    const text=note+instruction+'，并复述。';
    const provider=scripted(0,{language:'zh',memoryOnly:false,memory:{text:note,storageRequest:instruction,scope:'long',area:'research',visibility:'project'}});
    const run=provider.run.bind(provider);let count=0;
    provider.run=async call=>{
      if(call.request.operation==='extract' && call.request.requestId.includes(':storage-spans'))
        return {output:{values:{instruction,note,complete:true}}};
      if(call.request.operation!=='classify')return run(call);
      count++;return {output:{label:'save_and_reply',confidence}};
    };
    install(provider);
    const body={type:'say',id:'project-memory-'+confidence,text,conversationId:c.id};
    const result=await applyEventWithSemantics(body,ACTOR) as {task:{id:string}};
    await applyEventWithSemantics(body,ACTOR);
    expect(count).toBe(1);
    const rows=db().threadFor([result.task.id]);
    const statuses=rows.filter(row=>row.kind==='status');
    expect(statuses).toHaveLength(1);
    const committed=confidence>0.9;
    expect(statuses[0]?.text).toBe(committed?'已写入本项目的长期记忆。':'消息已保留在本项目的对话中。未写入长期记忆。');
    const ledger=db().ledgerRows(result.task.id);
    expect(ledger.filter(r=>r.action==='memory.commit')).toHaveLength(committed?1:0);
    const grants=ledger.filter(r=>r.action==='memory.authorize');
    expect(grants).toHaveLength(committed?1:0);
    if(committed)expect(grants[0]?.detail).toMatchObject({label:'save_and_reply',confidence,project:'讲座',
      noteSha256:new Bun.CryptoHasher('sha256').update(note).digest('hex')});
    if(committed)expect(longNotes().filter(n=>n.source===result.task.id)).toMatchObject([{text:note,visibility:'project',projectLabel:'讲座'}]);
  });

  test('semantic memory correction resolves target note without regex and binds version and grounding', async () => {
    const {conversation:c}=createConversation({type:'talk.create',project:'资料甲'},ACTOR) as {conversation:{id:string}};
    const firstNote='R51：总样本 220 份，已核验 136 份，退回 9 份。',firstInst='请记住项目记录';
    const firstText=`${firstInst} ${firstNote}只需要确认已记住。`;
    const firstProvider=scripted(0,{language:'zh',memoryOnly:false,memory:{text:firstNote,storageRequest:firstInst,scope:'long',area:'general',visibility:'project'}});
    const firstRun=firstProvider.run.bind(firstProvider);
    firstProvider.run=async call=>{
      if(call.request.operation==='extract' && call.request.requestId.includes(':storage-spans'))
        return {output:{values:{instruction:firstInst,note:firstNote,complete:true}}};
      if(call.request.operation==='classify') return {output:{label:'save_and_reply',confidence:0.98}};
      return firstRun(call);
    };
    install(firstProvider);
    const opened=await applyEventWithSemantics({type:'say',id:'project-r51-save',text:firstText,conversationId:c.id},ACTOR) as {task:{id:string}};
    db().patchTask(opened.task.id,{status:'done',result:'已记住'});
    const savedNote=longNotes()[0]!;

    const text='把刚才那条项目记录 R51 里的已核验数更正为 141 份，并覆盖之前记住的记录。';
    const note='项目记录 R51 里的已核验数更正为 141 份',instruction='并覆盖之前记住的记录';

    // Reject invented targetId, ungrounded changedTo, and ambiguous mode without modifying the note.
    for (const [tag, bad] of [
      ['invented-id', {mode:'update',targetId:'note_fake',updatedText:'R51：总样本 220 份，已核验 141 份，退回 9 份。',changedTo:'141 份'}],
      ['ungrounded', {mode:'update',targetId:savedNote.id,updatedText:'R51：总样本 220 份，已核验 999 份，退回 9 份。',changedTo:'999 份'}],
      ['ambiguous', {mode:'ambiguous',targetId:null,updatedText:null,changedTo:null}],
    ] as const) {
      const badProvider=scripted(0,{language:'zh',relation:'correction',correctionScope:'project',memoryOnly:true,
        references:[{text:'刚才那条项目记录 R51',targetId:opened.task.id}],
        memory:{text:note,storageRequest:instruction,scope:'long',area:'general',visibility:'project',correction:true}});
      const rawRun=badProvider.run.bind(badProvider);
      badProvider.run=async call=>{
        if(call.request.operation==='extract' && call.request.requestId.includes(':storage-spans'))
          return {output:{values:{instruction,note,complete:true}}};
        if(call.request.operation==='extract' && call.request.requestId.includes(':memory-correction'))
          return {output:{values:bad}};
        if(call.request.operation==='classify') return {output:{label:'save_only',confidence:0.98}};
        return rawRun(call);
      };
      install(badProvider);
      await applyEventWithSemantics({type:'say',id:`project-correction-${tag}`,text,conversationId:c.id},ACTOR);
      expect(longNotes().map(n=>n.text)).toEqual([firstNote]);
    }

    // Valid semantic resolution updates the exact note preserving R51 and sibling fields.
    const provider=scripted(0,{language:'zh',relation:'correction',correctionScope:'project',memoryOnly:true,
      references:[{text:'刚才那条项目记录 R51',targetId:opened.task.id}],
      memory:{text:note,storageRequest:instruction,scope:'long',area:'general',visibility:'project',correction:true}});
    const run=provider.run.bind(provider);
    let extractPayload='';
    let correctionPayload='';
    provider.run=async call=>{
      if(call.request.operation==='extract' && call.request.requestId.includes(':storage-spans')){
        extractPayload=call.request.text;
        return {output:{values:{instruction,note,complete:true}}};
      }
      if(call.request.operation==='extract' && call.request.requestId.includes(':memory-correction')){
        correctionPayload=call.request.text;
        return {output:{values:{mode:'update',targetId:savedNote.id,updatedText:'R51：总样本 220 份，已核验 141 份，退回 9 份。',changedTo:'141 份'}}};
      }
      if(call.request.operation==='classify') return {output:{label:'save_only',confidence:0.98}};
      return run(call);
    };
    install(provider);
    await applyEventWithSemantics({type:'say',id:'project-correction-spans',text,conversationId:c.id},ACTOR);
    expect(extractPayload).toContain('"correction":true');
    expect(extractPayload).toContain('NON-OVERLAPPING');
    expect(correctionPayload).toContain(savedNote.id);
    expect(longNotes().map(n=>({text:n.text,vis:n.visibility,proj:n.projectLabel,v:n.version}))).toEqual([
      {text:'R51：总样本 220 份，已核验 141 份，退回 9 份。',vis:'project',proj:'资料甲',v:2},
    ]);
  });

  for(const scenario of ['bind','label','not-quoted','unknown','changed-project'] as const) test(`a project storage instruction must bind its actual data before consent (${scenario})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create',project:'研修'},ACTOR) as {conversation:{id:string}};
    const fact='公开课 D9，报名 75 人，到场 64 人。',label='本项目的统计口径',instruction='请记住'+label;
    const text=fact+instruction+'，并复述。';
    const provider=scripted(0,{language:'zh',memoryOnly:false,memory:{text:label,storageRequest:'请记住',scope:'long',area:'research',visibility:'project'}});
    const run=provider.run.bind(provider);let checked=0;
    provider.run=async call=>{
      if(call.request.operation==='extract' && call.request.requestId.includes(':storage-spans')){
        if(scenario==='unknown')throw Error('offline');
        return {output:{values:scenario==='label'?{instruction:'请记住',note:label,complete:false}:{instruction,note:scenario==='not-quoted'?'到场 66 人。':fact,complete:true}}};
      }
      if(call.request.operation!=='classify')return run(call);
      checked++;expect(call.request.text).toContain(JSON.stringify({proposedNote:fact}).slice(1,-1));
      if(scenario==='changed-project')db().db.query('UPDATE conversation_project SET project=? WHERE conversation_id=?').run('别的项目',c.id);
      return {output:{label:'save_and_reply',confidence:1}};
    };
    install(provider);
    const request=applyEventWithSemantics({type:'say',id:'project-binding-'+scenario,text,conversationId:c.id},ACTOR);
    if(scenario==='changed-project')await expect(request).rejects.toThrow();else await request;
    expect(checked).toBe(scenario==='bind'||scenario==='changed-project'?1:0);
    const notes=longNotes();expect(notes.map(n=>n.text)).toEqual(scenario==='bind'?[fact]:[]);
    expect(db().db.query("SELECT id FROM ledger WHERE action='memory.commit'").all()).toHaveLength(notes.length);
    if(scenario==='bind'){
      expect(notes[0]?.projectLabel).toBe('研修');
      const graph=db().db.query("SELECT n.scope FROM kag_node n JOIN kag_evidence e ON e.node_id=n.id WHERE e.source_kind='note' AND e.source_id=? AND e.status='active'").all(notes[0]!.id);
      expect(graph).toContainEqual({scope:'proj:研修'});
    }
  });

  test('an unconfirmed memory-only correction cannot launch tools or become an applied change',async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const note='复核完剩51份';
    install(scripted(0,{language:'zh',memoryOnly:true,memory:{text:note,storageRequest:'请记住',scope:'long',area:'general',visibility:'global'}}));
    const opened=await applyEventWithSemantics({type:'say',id:'save-in-chat',text:'请记住'+note,conversationId:c.id},ACTOR) as {task:{id:string}};
    const id=opened.task.id;
    const provider=scripted(0,{language:'zh',relation:'correction',intents:[{kind:'correction',confidence:0.95}],correctionScope:'long',memoryOnly:true,
      memory:{text:'复核完剩49份',storageRequest:'帮我改一下长期记忆',scope:'long',area:'general',visibility:'global',correction:true}});
    const run=provider.run.bind(provider);
    provider.run=async call=>call.request.operation==='classify'?{output:{label:'save_only',confidence:0.88}}:run(call);
    install(provider);
    const result=await applyEventWithSemantics({type:'say',id:'correct-in-chat',text:'复核完剩49份，帮我改一下长期记忆',conversationId:c.id},ACTOR) as {answer?:{text:string}};
    expect(result.answer?.text).toContain('未更改长期记忆');
    expect(db().task(id)?.status).toBe('done');
    expect(longNotes().map(n=>n.text)).toEqual([note]);
  });

  test('a command with a separate purpose clause and two save-only readings still stops on refused consent',async()=>{
    const fact='调研报告叫《北坡》，有三页',storageRequest='帮我记住';
    const provider=scripted(0,{language:'zh',relation:'followup',intents:[{kind:'command',confidence:0.95}],memoryOnly:true,
      memory:{text:fact,storageRequest,scope:'long',area:'research',visibility:'global'}});
    const run=provider.run.bind(provider);
    provider.run=async call=>call.request.operation==='classify'?{output:{label:'save_only',confidence:0.62}}:run(call);
    install(provider);
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const result=await applyEventWithSemantics({type:'say',id:'declined-command',text:fact+'，'+storageRequest+'，周五还要用。',conversationId:c.id},ACTOR) as {task?:unknown,answer?:{text:string}};
    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain('未写入长期记忆');
    expect(longNotes()).toHaveLength(0);
  });

  test('an unconfirmed standalone save stops after the notice without starting research', async()=>{
    const fact='行程代号是晚霞',storageRequest='帮我记住哈，下次还要用';
    const provider=scripted(0,{language:'zh',intents:[{kind:'request',confidence:0.93}],memoryOnly:true,
      memory:{text:fact,storageRequest,scope:'long',area:'general',visibility:'global'}});
    const run=provider.run.bind(provider);
    provider.run=async call=>call.request.operation==='classify'?{output:{label:'save_and_reply',confidence:0.82}}:run(call);
    install(provider);
    const result=await applyEventWithSemantics({type:'say',id:'save-low',text:fact+'，'+storageRequest},ACTOR) as {task?:unknown,answer?:{text:string}};
    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain('未写入长期记忆');
    expect(longNotes()).toHaveLength(0);
  });

  test('low-confidence mixed memory consent reports no write and never retries for a grant', async () => {
    const text='请长期记住：我偏好矢量图。临时编号 XQ-753 不要保存。只回复收到。';
    const provider=scripted(0,{language:'zh',memoryOnly:true,memory:{text:'我偏好矢量图',storageRequest:'请长期记住',scope:'long',area:'general',visibility:'project'}});
    const run=provider.run.bind(provider);
    let decisions=0;
    provider.run=async call=>{
      if(call.request.operation!=='classify') return run(call);
      decisions++;
      return {output:{label:'save_and_reply',confidence:0.85}};
    };
    install(provider);
    const body={type:'say',id:'mixed-low',clientMsgId:'mixed-low',text};
    const result=await applyEventWithSemantics(body,ACTOR) as {task:{id:string}};
    await applyEventWithSemantics(body,ACTOR);
    expect(decisions).toBe(1);
    expect(db().ledgerRows(result.task.id).some(r=>r.action==='memory.commit')).toBeFalse();
    const reports=db().threadFor([result.task.id]).filter(row=>row.kind==='status' && row.text.includes('未写入长期记忆'));
    expect(reports).toHaveLength(1);
    expect(reports[0]!.text).not.toContain('XQ-753');
  });

  for(const change of ['copy','visibility','message','device','scope','destination','replay']) test(`storage permission binds a single approved plan: ${change}`,async()=>{
    const text='请长期记住：我偏好矢量图。';
    install(scripted(0,{language:'zh',memoryOnly:true,memory:{text:'我偏好矢量图',storageRequest:'请长期记住',scope:'long',area:'research',visibility:'global'}}));
    const plan=await planMessage(text,{},ACTOR);
    expect(plan.understanding.memory).toBeTruthy();
    if(change==='visibility') plan.understanding.memory!.visibility='project';
    const applied=change==='copy'?structuredClone(plan):plan;
    const actor:Actor=change==='device'?{...ACTOR,device:'other'}:change==='scope'?{...ACTOR,scope:'standard'}:ACTOR;
    expect(consumeStorageGrant(applied,change==='message'?text+'附言':text,change==='destination'?{conversationId:'elsewhere'}:{},actor)).toBe(change==='replay');
    expect(consumeStorageGrant(applied,text,{},ACTOR)).toBeFalse();
  });

  test('a confirmed memory-only turn returns the actual report once without an operate run', async () => {
    const text = '请长期记住：蓝湾项目有 17 名独立供者。';
    install(scripted(0,{language:'zh',memoryOnly:true, memory:{text,storageRequest:'请长期记住',scope:'long',area:'research',visibility:'global'},
      intents:[{kind:'request',confidence:1}],execution:{route:'operate',effort:'quick',shape:'single',chat:false,web:false,research:false}}));
    const body={type:'say',id:'remember-turn',clientMsgId:'remember-one',text};
    const result = await applyEventWithSemantics(body,ACTOR) as {task?:{id:string};answer?:{text:string}};
    expect(result.answer?.text).toBe('已记住。');
    await applyEventWithSemantics(body,ACTOR);
    expect(db().threadFor([result.task!.id]).filter(row=>row.kind==='report')).toHaveLength(1);
    expect(db().inbox(result.task!.id)).toHaveLength(0);
  });

  test('a saved follow-up is linked to its own message exactly once',async()=>{
    install(scripted());
    const first=await applyEventWithSemantics({type:'say',id:'open-preferences',text:'图表展示'},ACTOR) as {task:{id:string}};
    const id=first.task.id;
    db().patchTask(id,{status:'done'});
    const text='请长期记住另一项个人偏好：我偏好深色图表。';
    install(scripted(0,{language:'zh',relation:'followup',memoryOnly:true,references:[{text:'另一项',targetId:id}],
      memory:{text:'我偏好深色图表',scope:'long',storageRequest:'请长期记住',area:'research',visibility:'global'}}));
    const body={type:'say',id:'follow-up-save',clientMsgId:'follow-up-save',context:id,text};
    const saved=await applyEventWithSemantics(body,ACTOR) as {row:{id:number;taskId:string};answer?:{text:string}};
    expect(saved.row.taskId).toBe(id);
    expect(saved.answer?.text).toBe('已记住。');
    await applyEventWithSemantics(body,ACTOR);
    expect(longNotes().filter(n=>n.text==='我偏好深色图表').map(n=>n.sourceRef)).toEqual([`row:${saved.row.id}`]);
    expect(db().ledgerRows(id).filter(e=>e.action==='memory.commit')).toHaveLength(1);
  });

  test("a say is decided once and a retry with the same delivery id replays it", async () => {
    const provider = scripted();
    install(provider);
    const body = { type: "say", text: "hello there", id: "d1", clientMsgId: "m1" };
    const first = await applyEventWithSemantics(body, ACTOR) as { task?: { id: string } };
    expect(first.task?.id).toBeTruthy();
    const calls = provider.calls.length;
    const second = await applyEventWithSemantics(body, ACTOR) as { task?: { id: string } };
    expect(second.task?.id).toBe(first.task?.id);
    expect(provider.calls).toHaveLength(calls);
  });

  test('the request clock includes semantic preparation without accepting a client clock or a phantom call', async () => {
    let began=0;
    install({id:'delayed',async run(){
      began ||= Date.now();
      await Bun.sleep(15);
      return {output:understanding()};
    }});
    const body={type:'say',id:'clock-1',text:'How are you?',clientMsgId:'clock-1',receivedAt:1,traceStart:1};
    const before=Date.now();
    const first=await applyEventWithSemantics(body,ACTOR) as {traceId:string};
    const record=traceById(first.traceId)!;
    expect(record.receivedAt).toBeGreaterThanOrEqual(before);
    expect(record.receivedAt).toBeLessThanOrEqual(began);
    expect(spansFor(first.traceId)).toHaveLength(0);
    await applyEventWithSemantics({...body,id:'clock-2'},ACTOR);
    expect(traceById(first.traceId)?.receivedAt).toBe(record.receivedAt);
  });

  test('overlapping decisions buffer only their own observed runs and commit once on a matching claim',async()=>{
    const decide=(id:string,wait:number)=>measureIntake(id,async()=>{
      const began=Date.now();
      await Bun.sleep(wait);
      const at=Date.now();
      observeIntakeRun({taskId:'task-'+id,attemptId:'attempt-'+id,runId:'run-'+id,harness:'pi',began,ended:at,
        real:true,started:true,status:'ran',startAt:began,model:{at,status:'observed',modelRequests:1,tokens:4,cost:null}});
      return {plan:{}};
    });
    const [a,b]=await Promise.all([decide('A',15),decide('B',1)]);
    expect(traceByClientMessage('A')).toBeNull();
    const different=claimTrace({digest:'wrong',preparation:a.plan});
    expect(spansFor(different.traceId)).toHaveLength(0);
    for(const [id,preparation] of [['A',a.plan],['B',b.plan]] as const){
      const request={digest:id,clientMsgId:id,preparation};
      const first=claimTrace(request);
      expect(claimTrace(request).state).toBe('same');
      expect(spansFor(first.traceId).map(s=>[s.runId,s.kind,s.modelRequests,s.requestStartAt])).toEqual([
        ['run-'+id,'run',null,null],['run-'+id,'model',1,null]
      ]);
      expect(spansFor(claimTrace({...request,clientMsgId:id+'-new'}).traceId)).toHaveLength(0);
    }
  });

  test("a failed decision answers an error and leaves the delivery retryable", async () => {
    const failing: SemanticProvider = {
      id: "offline",
      async run() {
        throw new SemanticProviderError("provider-failed", "model offline", true);
      },
    };
    install(failing);
    const body = { type: "say", text: "现在帮我看看", id: "d2", clientMsgId: "m2" };
    await expect(applyEventWithSemantics(body, ACTOR)).rejects.toMatchObject({ status: 503, deliveryCode: "intake_unavailable", message: expect.stringContaining("语义服务暂时不可用") });
    expect(traceByClientMessage('m2')).toBeNull();
    install(scripted());
    const retried = await applyEventWithSemantics(body, ACTOR) as { replayed?: boolean; task?: { id: string } };
    expect(retried.replayed).toBeUndefined();
    expect(retried.task?.id).toBeTruthy();
  });

  for (const outcome of ['success','timeout','provider-failed'] as const) test(`fresh intake recovers a read timeout under one delivery id: ${outcome}`, async () => {
    let calls = 0;
    install({id:'fresh-read',async run() {
      calls++;
      if (calls === 1) throw new SemanticProviderError('timeout','first read timed out',true);
      if (outcome !== 'success') throw new SemanticProviderError(outcome,'second failure',true);
      return {output:understanding()};
    }});
    const body = {type:'say',fresh:true,id:'timeout-once',clientMsgId:'stable-id',text:'hello after timeout'};
    if (outcome === 'success') {
      const first = await applyEventWithSemantics(body,ACTOR) as {task:{id:string}};
      const replay = await applyEventWithSemantics(body,ACTOR) as {task:{id:string}};
      expect(first.task.id).toBe(replay.task.id);
    } else await expect(applyEventWithSemantics(body,ACTOR)).rejects.toMatchObject({status:503});
    expect(calls).toBe(2);
    expect(db().db.query("select count(*) n from thread where author='person' and text=?").get(body.text)).toEqual({n:outcome==='success'?1:0});
  });

  test('a fresh Talk retries only while its conversation is still empty', async () => {
    for (const changed of [false,true]) {
      const {conversation} = createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
      let calls=0;
      install({id:'conversation-timeout',async run(){
        calls++;
        if (calls===1) {
          if (changed) createConversation({type:'talk.convert',conversationId:conversation.id,expectedRevision:1,goal:'A separate confirmed task'},ACTOR);
          throw new SemanticProviderError('timeout','first read timed out',true);
        }
        return {output:understanding()};
      }});
      const body={type:'say',conversationId:conversation.id,id:`delivery-${changed}`,clientMsgId:`message-${changed}`,text:'hello'};
      if (changed) await expect(applyEventWithSemantics(body,ACTOR)).rejects.toMatchObject({status:503});
      else await applyEventWithSemantics(body,ACTOR);
      expect(calls).toBe(changed?1:2);
    }
  });

  test('durable Talk accepts before planning, retains timeout, and applies one retry', async () => {
    const actor:Actor={device:'local',scope:'full'};
    const {conversation}=createConversation({type:'talk.create'},actor) as {conversation:{id:string}};
    const body={type:'say',conversationId:conversation.id,id:'timeout-once',clientMsgId:'stable-id',text:'hello after timeout'};
    const status={type:'say.status',id:body.id};
    let calls=0;
    install({id:'outage',async run(){calls++;throw new SemanticProviderError('timeout','timeout',false);}});
    expect(()=>savedSay({...body,attachments:['missing']},actor)).toThrow();
    expect(db().db.query('SELECT count(*) n FROM pending_say').get()).toEqual({n:0});
    expect(savedSay(body,actor)).toMatchObject({receipt:{state:'queued'}});
    expect(savedSay(body,actor)).toMatchObject({receipt:{state:'queued'}});
    expect(savedSay({...body,id:'alternate'},actor)).toMatchObject({receipt:{state:'queued'}});
    expect(()=>savedSay({...body,id:'alternate',clientMsgId:'different'},actor)).toThrow();
    expect(()=>savedSay({...body,text:'changed'},actor)).toThrow();
    expect(calls).toBe(0);
    await Bun.sleep(40);
    expect(savedSay(status,actor)).toMatchObject({receipt:{state:'failed',reason:'timeout',attempt:1}});
    expect(db().db.query("SELECT json_extract(payload,'$.text') original FROM pending_say").get()).toEqual({original:body.text});
    install(scripted());
    for(let i=0;i<2;i++) savedSay({...status,action:'retry',attempt:1},actor);
    await Bun.sleep(80);
    expect(await savedSay({...status,id:'alternate'},actor)).toMatchObject({row:{text:body.text}});
    expect(await savedSay(status,actor)).toMatchObject({row:{text:body.text}});
    expect(await savedSay(body,actor)).toMatchObject({row:{text:body.text}});
    expect(db().db.query("SELECT count(*) n FROM thread WHERE author='person'").get()).toEqual({n:1});
    expect(db().db.query('SELECT attempt,payload FROM pending_say').get()).toEqual({attempt:2,payload:null});
    const trace = traceByClientMessage(body.clientMsgId)!;
    const attempts = traceView(trace.traceId)!.intakeAttempts;
    expect(attempts.map(a => [a.attempt,a.state,a.reason])).toEqual([[1,'failed','timeout'],[2,'applied',null]]);
    expect(attempts.every(a => a.queued <= a.started && a.ended !== null && a.started <= a.ended)).toBe(true);
    expect(JSON.stringify(attempts)).not.toContain(body.text);
  });

  test('cancelling an accepted turn fences late planning and keeps other sessions live', async()=>{
    const actor:Actor={device:'local',scope:'full'};
    const open=()=> (createConversation({type:'talk.create'},actor) as {conversation:{id:string}}).conversation.id;
    install(scripted(45));
    for(const id of ['slow','other']) savedSay({type:'say',id,clientMsgId:id,text:id,conversationId:open()},actor);
    await Bun.sleep(10);
    expect(savedSay({type:'say.status',id:'slow',action:'cancel',attempt:1},actor)).toMatchObject({receipt:{state:'cancelled'}});
    await Bun.sleep(180);
    expect(db().db.query("SELECT text FROM thread WHERE author='person'").all()).toEqual([{text:'other'}]);
  });

  test("timed out intake is distinguished from a lost reply and retry commits once", async () => {
    install({ id: "timed-out", async run() { throw new SemanticProviderError("timeout", "timed out", false); } });
    const body = { type: "say", text: "explain this in two short sentences", id: "slow-id", clientMsgId: "slow-client" };
    await expect(applyEventWithSemantics(body, ACTOR)).rejects.toMatchObject({ status: 503, deliveryCode: "intake_timeout" });
    const count = () => db().db.query("select count(*) n from thread where author='person' and text=?").get(body.text);
    expect(count()).toEqual({ n: 0 });
    install(scripted());
    await applyEventWithSemantics(body, ACTOR);
    await applyEventWithSemantics(body, ACTOR);
    expect(count()).toEqual({ n: 1 });
  });

  test("two concurrent copies of one delivery share one decision and one task", async () => {
    const provider = scripted(30);
    install(provider);
    const body = { type: "say", text: "hello there", id: "d4", clientMsgId: "m4" };
    const [first, second] = await Promise.all([
      applyEventWithSemantics(body, ACTOR) as Promise<{ task?: { id: string } }>,
      applyEventWithSemantics({ ...body }, ACTOR) as Promise<{ task?: { id: string } }>,
    ]);
    expect(first.task?.id).toBeTruthy();
    expect(second.task?.id).toBe(first.task?.id);
    expect(provider.calls).toHaveLength(1);
  });

  test("the same delivery id with different content conflicts before a second decision", async () => {
    const provider = scripted(30);
    install(provider);
    const first = applyEventWithSemantics({ type: "say", text: "hello there", id: "d5", clientMsgId: "m5" }, ACTOR);
    await Bun.sleep(5);
    await expect(applyEventWithSemantics({ type: "say", text: "something else", id: "d5", clientMsgId: "m5" }, ACTOR))
      .rejects.toThrow("different message");
    await first;
    expect(provider.calls).toHaveLength(1);
  });

  test("two concurrent delivery ids for one client message share one decision", async () => {
    const provider = scripted(30);
    install(provider);
    const [first, second] = await Promise.all([
      applyEventWithSemantics({ type: "say", text: "hello there", id: "d10", clientMsgId: "m10" }, ACTOR) as Promise<{ task?: { id: string } }>,
      applyEventWithSemantics({ type: "say", text: "hello there", id: "d11", clientMsgId: "m10" }, ACTOR) as Promise<{ task?: { id: string } }>,
    ]);
    expect(second.task?.id).toBe(first.task?.id);
    expect(provider.calls).toHaveLength(1);
  });

  test("one client message id replays across delivery ids and conflicts on new words", async () => {
    const provider = scripted();
    install(provider);
    const first = await applyEventWithSemantics({ type: "say", text: "hello there", id: "d7", clientMsgId: "m7" }, ACTOR) as { task?: { id: string } };
    const retried = await applyEventWithSemantics({ type: "say", text: "hello there", id: "d8", clientMsgId: "m7" }, ACTOR) as { task?: { id: string } };
    expect(retried.task?.id).toBe(first.task?.id);
    expect(provider.calls).toHaveLength(1);
    await expect(applyEventWithSemantics({ type: "say", text: "different words", id: "d9", clientMsgId: "m7" }, ACTOR))
      .rejects.toThrow("different message");
    expect(provider.calls).toHaveLength(1);
  });

  test("a Talk follow-up that names this turn's conversation code continues the chat", async () => {
    const conversation = (createConversation({ type: "talk.create" }, ACTOR) as { conversation: { id: string } }).conversation;
    install(scripted());
    const first = await applyEventWithSemantics({ type: "say", conversationId: conversation.id, id: "talk-code-1", text: "Suggest psychiatry papers" }, ACTOR) as { task?: { id: string } };
    expect(first.task?.id).toBeTruthy();
    install(scripted(0, { language: "zh", relation: "followup", references: [{ text: "该研究", targetId: "c1" }] }));
    const followup = await applyEventWithSemantics({ type: "say", conversationId: conversation.id, id: "talk-code-2", text: "请用中文指出该研究的一项局限。" }, ACTOR) as { note?: { taskId: string }; answer?: { text: string } };
    expect(followup.note?.taskId).toBe(first.task!.id);
    expect(followup.answer).toBeUndefined();
  });

  test('an ordinal reference uses the second forward through the full Host decision path',async()=>{
    const {handleIncomingMessage}=await import('../src/message-intake');
    const {db}=await import('../src/store');
    const {hostSay}=await import('../src/engine/host');
    const ids:string[]=[];
    for(const name of ['first','second','third']){
      const shared=await handleIncomingMessage({channel:'wecom-kf',conversationId:'account:customer',messageId:name,sender:'customer',source:'text',text:`https://mp.weixin.qq.com/s/${name}`},{actor:ACTOR,read:true,conversation:ids.at(-1)});
      ids.push(shared.taskId!);
    }
    for(const id of [...ids].reverse()) hostSay('brief',id,'status');
    const provider=scripted(0,{relation:'followup',references:[{text:'第二篇',targetId:ids[1]!}],intents:[{kind:'question',confidence:1}]});
    install(provider);
    const out=await applyEventWithSemantics({type:'say',context:ids[2],id:'ordinal',text:'第二篇讲了什么'},ACTOR) as {row:{taskId:string}};
    expect(provider.calls[0]?.candidates?.find(c=>c.id===ids[1])?.title).toContain('forward order 2 of 3');
    expect(out.row.taskId).toBe(ids[1]!);
    expect(db().notes(ids[0]!)).toHaveLength(0);
    expect(db().notes(ids[2]!)).toHaveLength(0);
  });

  test('live connection status and current research do not answer with private reading history',async()=>{
    saveSource({url:'https://example.org/private',title:'PRIVATE-HISTORY-ARTICLE',origin:'manual'});
    const status=scripted(0,{capabilityIds:['telegram.status'],freshness:'live',informationNeed:'connection'});
    install(status);
    const reply=await applyEventWithSemantics({type:'say',text:'现在还连接着tg的bot吗',id:'status-live'},ACTOR) as {answer:{text:string}};
    expect(reply.answer.text).toContain('Telegram');
    expect(reply.answer.text).not.toContain('PRIVATE-HISTORY-ARTICLE');
    expect(status.calls.filter(c=>c.operation==='understand')).toHaveLength(1);
    const research=scripted(0,{intents:[{kind:'request',confidence:1}],execution:{route:'explore',effort:'standard',shape:'single',web:true,research:true,chat:false}});
    install(research);
    const request=await applyEventWithSemantics({type:'say',text:'目前有哪些相关研究',id:'fresh-research'},ACTOR) as {task:{web:boolean};answer?:{text:string}};
    expect(request.task.web).toBe(true);
    expect(request.answer?.text??'').not.toContain('PRIVATE-HISTORY-ARTICLE');
    expect(research.calls.filter(c=>c.operation==='understand')).toHaveLength(1);
  });

  test("an HTTP capability with an attachment becomes a task that owns the file", async () => {
    const png = new Uint8Array(40);
    png.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    png.set([73, 72, 68, 82], 12);
    const image = await uploadAttachment(new Request("http://test.local/", {
      method: "POST",
      headers: { "content-type": "image/png", "x-vicbot-name": "screen.png" },
      body: png,
    }), { device: ACTOR.device });
    install(scripted(0, { capabilityIds: ["telegram.status"], informationNeed: "status and the image" }));
    const result = await applyEventWithSemantics({ type: "say", text: "看下这张图，顺便 TG 状态", id: "d6", attachments: [image.id] }, ACTOR) as { task?: { id: string }; answer?: { text: string } };
    expect(result.task?.id).toBeTruthy();
    expect(result.answer?.text).toContain("Telegram");
  });

  test("/new sends its body to the semantic decision and keeps the fresh boundary", async () => {
    const provider = scripted();
    install(provider);
    const result = await applyEventWithSemantics({ type: "say", text: "/new Plan a train trip", id: "d12" }, ACTOR) as { task?: { goal: string; meta: Record<string, string> } };
    expect(provider.calls[0]!.text).toBe("Plan a train trip");
    expect(result.task?.goal).toBe("Plan a train trip");
    expect(result.task?.meta.semanticAction).toBe("chat");
  });

  test("an explicit slash command never spends a model request", async () => {
    const provider = scripted();
    install(provider);
    await applyEventWithSemantics({ type: "say", text: "/status", id: "d3" }, ACTOR);
    await expect(applyEventWithSemantics({ type: "say", text: "/not-a-known-command", id: "d3b" }, ACTOR)).rejects.toThrow("unknown command");
    expect(provider.calls).toHaveLength(0);
  });
});
