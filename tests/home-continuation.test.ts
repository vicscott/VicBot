import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { escalate } from '../src/engine/loop';
import { createTask } from "../src/engine/create";
import { createConversation, attachTurn } from "../src/conversations";
import { continueHome, homeSuggestion, memoryLinks } from "../src/home-continuation";
import { controlMemory, correctMemory, eligibleCorrectionPersonNotes, setMemoryDeleted } from "../src/memory-commit";
import { remember, longNote } from "../src/wake/memory";
import { proposeCorrection } from "../src/knowledge/proposals";
import { readableConversation } from '../src/context/talk-history';
import { conversationInputFor } from '../src/answer/conversation-context';
import type { SessionRead } from '../src/types';
import { historyAccess } from '../src/context/history-access';
import { sessionReadState } from '../src/governance/read-ledger';
import { buildBundle } from '../src/context/bundle';
import { refreshTopic } from '../src/recent-topic';
import { pick, seedTemplates } from '../src/templates';
import { grantForTask, grantForContext } from '../src/context/scope';
import { retrieve } from '../src/knowledge/retrieve';
import { projectForTask } from '../src/wake/memory';
import { beginRequestEvidence, recordRequestReads } from "../src/continuity/request-evidence";
const actor = { scope: "full" as const, device: "local" };
let dir: string;
const original = process.env.VICBOT_MEMORY_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "home-memory-"));
  process.env.VICBOT_MEMORY_DIR = dir;
  useStore(new Store(":memory:"));
});
afterEach(() => {
  db().db.close();
  rmSync(dir, { recursive: true, force: true });
  if (original === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = original;
});
for(const direct of [false,true]) test(`Home retrieval without talkRecall excludes withdrawn transcripts (taskless reply: ${direct})`,()=>{
  const source=home('这篇叫《云杉回声》，初筛63份，复核完剩51份');
  const transcript=say(source.t.id,'接续旧记录 云杉回声 51份','host');
  remember(source.t.id,{key:'spruce',text:'云杉回声 51份',origin:'person',scope:'long',visibility:'global'});
  const derived=home('请按聊天记录查云杉回声');
  const reply=say(derived.t.id,'云杉回声 51份','host');
  const query=()=>retrieve('云杉回声','current',{...grantForContext(null),scopes:[`conv:${source.t.id}`,`conv:${derived.t.id}`,`conv:${source.id}`,`conv:${derived.id}`]},{limit:20,chars:3200,candidates:200}).hits.map(h=>h.id);
  expect(query()).toContain(`thread:${transcript.id}`);
  const owner=direct ? task('semantic lookup') : derived.t;
  if(direct){
    db().db.query("UPDATE thread SET task_id=NULL,trace_id='lookup' WHERE id=?").run(reply.id);
    db().db.query('UPDATE thread SET conversation_id=? WHERE id=?').run(derived.id,reply.id);
    expect(db().threadRow(reply.id)?.conversationId).toBe(derived.id);
    db().db.query("INSERT INTO trace(trace_id,received_at,answer_row) VALUES ('lookup',1,?)").run(reply.id);
    db().db.query("INSERT INTO trace_span(span_id,trace_id,kind,task_id,started_at) VALUES ('span','lookup','run',?,1)").run(owner.id);
  }
  db().ledger({action:'semantic.decide',taskId:owner.id,runId:null,initiator:'engine',device:null,detail:{answerEvidence:[`thread:${transcript.id}`]}});
  controlMemory('spruce',{recall:false},actor);
  expect(query()).not.toContain(`thread:${transcript.id}`);
  expect(historyAccess().readable(derived.id)).toBeFalse();
  expect(query()).not.toContain(`thread:${reply.id}`);
});

test('colloquial title without brackets points to the quoted original',()=>{
  const old=home('这篇就叫《云杉回声》，复核完剩51份');
  const current=home('那个云杉回声我有点忘了，最后留下来多少份来着');
  expect(homeSuggestion(current.id,actor)?.id).toBe(old.id);
});

for(const action of ['pause','delete','edit'] as const) test(`home continuation rechecks a saved source after ${action}`,()=>{
  const text='这篇叫《云杉回声》，初筛63份，复核完剩51份';
  const original=home(text);
  const row=db().conversationRows(original.id,0)[0]!;
  remember(original.t.id,{key:'spruce',subject:text,text,origin:'person',scope:'long',visibility:'global',sourceRef:`row:${row.id}`});
  const current=home('那个云杉回声最后剩多少份来着');
  const offer=homeSuggestion(current.id,actor)!;
  expect(offer.id).toBe(original.id);
  const stale={id:current.id,target:offer.id,through:offer.through};
  const readable=(source:ReturnType<typeof home>)=>readableConversation(source.t,{actor,grant:{...grantForTask(current.t),scopes:['proj:'+projectForTask(current.t).id]},projectId:projectForTask(current.t).id,excludeRootId:current.t.id,query:'云杉回声'});
  expect(readable(original)).toBeTrue();
  const copy=home('回忆上次的数值');
  const traceId='derived';
  beginRequestEvidence(copy.t,{identity:{traceId},purpose:'answer',requestText:'回忆上次的数值'});
  recordRequestReads(copy.t,`trace:${copy.t.id}:${traceId}`,[{kind:'message',id:String(row.id),version:String(row.ts)}],{source:'retrieval'});
  say(copy.t.id,'剩51份。','host');
  expect(readable(copy)).toBeTrue();
  seedTemplates();
  db().patchTask(original.t.id,{result:'复核完剩51份'});
  db().addThread({author:'host',kind:'report',text:'复核完剩51份',taskId:original.t.id,cardId:null,pointer:null,delivery:'sent'});
  const topic=refreshTopic(original.t.id,{eventId:'initial'}).topic!;
  const prompt=()=>buildBundle({task:current.t,template:pick('explore'),kind:'bundle',ask:current.t.goal,recallOtherChats:true});
  expect(topic).toBeTruthy();
  expect(prompt().memory).toContain('51份');
  expect(prompt().volatile).toContain('51份');
  const reads:SessionRead[]=[{kind:'topic',id:topic.topicId,version:String(topic.revision)},
    {kind:'task-summary',id:original.t.id,version:String(original.t.updatedAt)},
    {kind:'message',id:String(row.id),version:String(row.ts)}];
  const states=()=>reads.map(read=>sessionReadState({id:'cursor',taskId:current.t.id,cwd:dir,harness:'pi',nativeId:null,
    createdAt:1,usedAt:1,state:'live',lostReason:null,readsTracked:true,reads:[read]}).valid);
  const personal=conversationInputFor(current.t.id,actor)!;
  expect(personal.allowTask!(original.t)).toBeTrue();
  expect(states()).toEqual([true,true,true]);
  if(action==='pause') controlMemory('spruce',{recall:false},actor);
  if(action==='delete') setMemoryDeleted('spruce',true,actor);
  if(action==='edit') correctMemory('spruce',text.replace('51','49'),actor);
  expect(personal.allowTask!(original.t)).toBeFalse();
  expect(personal.allowTask!(copy.t)).toBeFalse();
  expect(states()).toEqual([false,false,false]);
  expect(historyAccess().readableTask(copy.t.id)).toBeFalse();
  expect(readable(original)).toBeFalse();
  expect(readable(copy)).toBeFalse();
  expect(prompt().memory).not.toContain('51份');
  expect(prompt().volatile).not.toContain('51份');
  const next=homeSuggestion(current.id,actor);
  if(action==='edit') {
    expect(next?.title).not.toContain('51');
    expect(next?.id).toBe(original.id);
  } else {
    expect(next).toBeNull();
    expect(()=>continueHome(stale,actor)).toThrow();
    expect(db().conversationRows(original.id,0)).toHaveLength(2);
  }
});

test('a recalled answer cannot become a fallback route after its source is paused',()=>{
  const original=home('给这篇起名《海岸回声》，最后42份。');
  remember(original.t.id,{key:'shore',text:'海岸回声42份',origin:'person',scope:'long',visibility:'global'});
  const recalled=home('《海岸回声》最后有多少？');
  const answer=say(recalled.t.id,'还有42份。','host');
  db().db.query('INSERT INTO answer_note_source(answer_id,note_id,version) VALUES(?,?,?)').run(answer.id,'shore','1');
  controlMemory('shore',{recall:false},actor);
  const current=home('还记得《海岸回声》吗？');
  expect(homeSuggestion(current.id,actor)).toBeNull();
  expect(homeSuggestion(recalled.id,actor)).toBeNull();
});

test('repeated local tool failures in Talk pause the message without starting an unrequested work branch',()=>{
  const current=home('帮我查一下刚才讨论的原始数据。');
  db().patchTask(current.t.id,{status:'working',loopTrips:2});
  const task=db().task(current.t.id)!;
  escalate(task,'the loop guard tripped twice (same error)');
  const after=db().task(task.id)!;
  expect(after.status).toBe('blocked');
  expect(after.escalated).toBeFalse();
  expect(after.shape).toBe(task.shape);
  expect(db().children(task.id)).toHaveLength(0);
  expect(db().conversationRows(current.id,0).filter(r=>r.kind==='card')).toHaveLength(1);
});

const title = "深海热泉微生物群落演替";
function task(goal = title) {
  const t = createTask({
    goal,
    cwd: dir,
    role: "chat",
    route: "explore",
    effort: "quick",
    trust: "read",
    meta: { actorScope: "full", actorDevice: "local" },
  });
  db().patchTask(t.id, { status: "done" });
  return db().task(t.id)!;
}
function say(taskId: string, text: string, author: "host" | "person" = "person") {
  return db().addThread({ taskId, author, kind: "say", text, delivery: "sent", pointer: null, cardId: null });
}
function home(text: string, fromHome = true) {
  const result = createConversation({ type: "talk.create", home: fromHome }, actor);
  if (!("conversation" in result)) throw Error("missing conversation");
  const c = result.conversation;
  const t = task(text),
    row = say(t.id, text);
  db().tx(() => attachTurn(c.id, { task: t, row }, actor));
  return { id: c.id, t };
}
test("only a home opening can be carried, exactly once, without rerunning work", () => {
  const old = task();
  const anchor = say(old.id, `读《${title}》`);
  const current = home(`上次讨论的《${title}》有哪些局限？`);
  say(current.t.id, "还需要扩大采样范围", "host");
  const offer = homeSuggestion(current.id, actor)!;
  expect(offer.row).toBe(anchor.id);
  const input = { id: current.id, target: old.id, through: offer.through };
  expect(() => continueHome({ ...input, target: current.id }, actor)).toThrow();
  continueHome(input, actor);
  continueHome(input, actor);
  expect(
    db()
      .conversationRows(old.id, 0)
      .map((r) => r.author),
  ).toEqual(["person", "host"]);
  expect(db().conversationRows(old.id, 0)[1]!.text).toContain("扩大采样范围");
  expect(homeSuggestion(current.id, actor)).toBeNull();
});
test("third turn allowed, fourth rejects stale offer, non-home and ambiguous matches stay hidden", () => {
  const a = task();
  say(a.id, title);
  expect(homeSuggestion(home("帮我看看这篇文章").id, actor)).toBeNull();
  expect(homeSuggestion(home(title, false).id, actor)).toBeNull();
  const current = home("你好");
  say(current.t.id, "另一个问题");
  say(current.t.id, `聊聊《${title}》`);
  expect(homeSuggestion(current.id, actor)).toBeNull();
  const next = home("你好");
  say(next.t.id, "聊聊海洋");
  say(next.t.id, "之前的 DOI 10.1234/vent");
  expect(homeSuggestion(next.id, actor)).toBeNull();
  say(a.id, "研究 DOI 10.4455/plankton");
  const last = home("你好");
  say(last.t.id, "我想问一下");
  say(last.t.id, "10.4455/plankton");
  const offer = homeSuggestion(last.id, actor)!;
  expect(offer.id).toBe(a.id);
  say(last.t.id, "再说一点");
  expect(homeSuggestion(last.id, actor)).toBeNull();
  expect(() => continueHome({ id: last.id, target: a.id, through: offer.through }, actor)).toThrow();
});
test("two partial subjects converge on a standalone Talk and the fourth message cannot restart the window", () => {
  const old = home("cormorant isotope");
  say(old.t.id, "pelagic carbon");
  const current = home("cormorant isotope");
  expect(homeSuggestion(current.id, actor)).toBeNull();
  say(current.t.id, "pelagic carbon");
  expect(homeSuggestion(current.id, actor)?.id).toBe(old.id);
  expect(homeSuggestion(current.id, { scope: "standard", device: "different" })).toBeNull();
});

test("independent recalls can suggest a paraphrased subject without keyword overlap", () => {
  const old = task(),
    anchor = say(old.id, "X391 样本采集条件");
  const current = home("那批数据为什么被排除了？");
  for (const n of [1, 2]) {
    if (n === 2) say(current.t.id, "能继续展开说吗？");
    const traceId = `read-${n}`,
      key = `trace:${current.t.id}:${traceId}`;
    beginRequestEvidence(current.t, { identity: { traceId }, purpose: "answer", requestText: "question" });
    recordRequestReads(current.t, key, [{ kind: "message", id: String(anchor.id), version: String(anchor.ts) }], {
      source: "retrieval",
    });
    const answer = say(current.t.id, "理由见原文", "host");
    db().db.query("UPDATE thread SET trace_id=? WHERE id=?").run(traceId, answer.id);
    expect(homeSuggestion(current.id, actor)?.id ?? null).toBe(n === 1 ? null : old.id);
  }
});

test("binding is per conversation even when branches have the same root, and false provenance cannot borrow a row", () => {
  const parent = task();
  const branch = createTask({
    goal: "复查",
    parent,
    planKey: "review",
    role: "chat",
    route: "explore",
    effort: "quick",
    trust: "read",
  });
  const anchor = say(parent.id, "原始记录");
  const write = {
    key: "original",
    text: "原始记录",
    scope: "long" as const,
    visibility: "global" as const,
    origin: "person" as const,
    sourceRef: `row:${anchor.id}`,
  };
  remember(parent.id, write);
  expect(eligibleCorrectionPersonNotes(branch, "原始记录", actor).candidates).toEqual([]);
  expect(remember(branch.id, { ...write, key: "forged" })).toBe("");
  expect(remember(branch.id, { ...write, text: "changed", sourceRef: branch.id })).toBe("");
  expect(longNote("original")?.version).toBe(1);
});

test("withdrawn permission invalidates an offer and a notify device cannot carry messages", () => {
  const a = task();
  say(a.id, title);
  const from = home(`《${title}》`);
  const offer = homeSuggestion(from.id, actor)!;
  const input = { id: from.id, target: a.id, through: offer.through };
  expect(() => continueHome(input, { scope: "notify", device: "notify" })).toThrow();
  db().patchTask(a.id, { status: "cancelled" });
  expect(() => continueHome(input, actor)).toThrow();
  expect(db().conversationRows(a.id, 0)).toHaveLength(1);
});

test("read ledger points at original row, unrelated conversations cannot rewrite or propose corrections", () => {
  const a = task(),
    row = say(a.id, title),
    b = task("提问");
  const write = {
    key: "vent",
    scope: "long" as const,
    visibility: "global" as const,
    origin: "person" as const,
    text: title,
  };
  remember(a.id, { ...write, sourceRef: `row:${row.id}` });
  const note = longNote("vent")!;
  expect(eligibleCorrectionPersonNotes(b, title, actor).candidates).toEqual([]);
  expect(remember(b.id, { ...write, text: "changed" })).toBe("");
  expect(remember(b.id, { ...write, key: "other" }, "vent@v1#1")).toBe("");
  expect(() =>
    proposeCorrection({ note, expectedVersion: 1, text: "changed" }, { taskId: b.id, attemptId: "x" }),
  ).toThrow();
  const traceId = "vent-trace",
    key = `trace:${b.id}:${traceId}`;
  beginRequestEvidence(b, { identity: { traceId }, purpose: "answer", requestText: "提问" });
  recordRequestReads(b, key, [{ kind: "note", id: "vent", version: "1" }], { source: "run" });
  const answer = say(b.id, "已查到", "host");
  db().db.query("UPDATE thread SET trace_id=? WHERE id=?").run(traceId, answer.id);
  const params = new URLSearchParams({ id: b.id, answer: String(answer.id) });
  expect(memoryLinks(params, actor).links[answer.id]).toEqual([]);
  recordRequestReads(b, key, [{ kind: "note", id: "vent", version: "1" }], { source: "retrieval" });
  expect(memoryLinks(params, actor).links[answer.id]?.[0]?.row).toBe(row.id);
  const direct=say(b.id,'direct reply','host');
  db().db.query('INSERT INTO answer_note_source VALUES(?,?,?)').run(direct.id,'vent','1');
  params.append('answer',String(direct.id));
  expect(memoryLinks(params,actor).links[direct.id]?.[0]?.row).toBe(row.id);
  remember(a.id, { ...write, text: "修订" });
  expect(longNote("vent")?.version).toBe(2);
  expect(memoryLinks(params, actor).links[answer.id]).toEqual([]);
});
