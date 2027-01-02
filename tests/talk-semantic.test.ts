import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { priorConversationRecall } from "../src/answer/cross-conversation";
import { talkDelivery, talkTurnMaterial } from "../src/answer/talk-material";
import { decideTalkRequestSemantics, inlineToolRequest, NO_TALK_REPLY, NO_TALK_REQUEST } from "../src/answer/talk-semantic";
import { bindEdit } from '../src/context/chair-edits';
import { effectiveConversation } from '../src/context/talk-frame';
import { grantForTask } from "../src/context/scope";
import { projectForTask } from "../src/wake/memory";
import { SemanticService, setSemanticServiceForTest } from "../src/semantics";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest } from "../src/semantics/types";
import { SemanticProviderError } from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { Actor } from "../src/engine/tasks";
import { conversationCandidates } from "../src/semantics/intake";
import { latestPersonRequest } from "../src/engine/loop";
import type { AttachmentRef, Card, Task } from "../src/types";

/**
 * The Talk semantic migration: the host uses the validated reading, not local word lists, and a
 * failed model is explicit rather than a quiet lexical fallback.
 */

const ACTOR: Actor = { device: "phone", scope: "full" };

beforeEach(() => {
  useStore(new Store(":memory:"));
});

afterEach(() => {
  setSemanticServiceForTest(null);
});

function task(id: string, over: Partial<Task> = {}): Task {
  const at = Date.now() - 60_000;
  return {
    id,
    title: over.title ?? "泛基因组讨论",
    goal: over.goal ?? "泛基因组讨论",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "done",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["chat"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: { project: "泛基因组", actorDevice: ACTOR.device, actorScope: "full" },
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: at,
    updatedAt: at,
    ...over,
  } as unknown as Task;
}

function say(taskId: string, author: "person" | "host", text: string) {
  return db().addThread({ author, kind: author === "person" ? "say" : "report", text, taskId, cardId: null, pointer: null, delivery: "sent", attachments: null });
}

function sayWithAttachment(taskId: string, text: string, ref: AttachmentRef) {
  return db().addThread({ author: "person", kind: "say", text, taskId, cardId: null, pointer: null, delivery: "sent", attachments: [ref] });
}

interface Scripted extends SemanticProvider {
  calls: SemanticRequest[];
}

function scripted(run: (call: SemanticProviderCall) => Promise<unknown>): Scripted {
  const calls: SemanticRequest[] = [];
  return {
    id: "scripted",
    calls,
    async run(call) {
      calls.push(call.request);
      return { output: await run(call), model: "scripted" };
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

test('an explicit note method needs an independent reading and a source in this message',async()=>{
  const t=db().putTask(task('method'));
  const message='从旧笔记查口径，用一次本地脚本完成读取与计算。';
  const source='用一次本地脚本完成读取与计算';
  for(const [text, fields, expected] of [
    [message,{noteMethod:'singleScript',noteMethodSource:source},'singleScript'],
    ['先直接检索笔记再算。',{noteMethod:'direct',noteMethodSource:'直接检索笔记'},'direct'],
    ['解释 codemode 与 tools.memory_search 的区别，不要去查。',{},undefined],
    [message,{noteMethod:'singleScript',noteMethodSource:'not in this message'},undefined],
    [message,{noteMethod:'singleScript'},undefined],
    [message,{noteMethod:'singleScript',noteMethodSource:source,recallEarlierConversation:false},undefined],
    [message,{noteMethod:'direct',noteMethodSource:source,projectOverview:message},undefined],
  ] as const){
    install(scripted(async()=>({values:{...NO_TALK_REQUEST,recallEarlierConversation:true,...fields}})));
    const reply=await decideTalkRequestSemantics(t,text);
    expect(reply.ok).toBeTrue();
    if (reply.ok) expect(reply.value.noteMethod).toBe(expected);
  }
});

test('a self-contained tool task needs a requested operation and distinct inline input',async()=>{
  const root=task('inline-tools',{role:'explore'});db().putTask(root);
  const operation='请用可用插件数一下',input='cloud mist';
  for(const [message,values,expected] of [
    [`${operation}这段文字中的词：${input}`,{operation,input,onlyInline:true},true],
    ['请解释 plugin_read 的 count_words，不要执行。',{onlyInline:false},false],
    [`${operation}这段文字中的词：${input}，另加历史数据`,{operation,input,onlyInline:false},false],
    [`${operation}之前的材料`,{operation,input,onlyInline:true},false],
    [`${operation}这段文字中的词：${input}`,{operation,input:operation,onlyInline:true},false],
  ] as const){
    install(scripted(async()=>({values})));
    expect(await inlineToolRequest(root,message)).toBe(expected);
  }
});

describe("Talk question replies", () => {
  const original = "请根据我刚刚附上的调查表，告诉我有效回收数，只用表里的数据。";
  const pasted = "补上表格原文：发放 130 份，回收 94 份，回收中 7 份无效。只告诉我有效回收数。";
  function reply(t: Task, over: Partial<Card> = {}) {
    const card = db().putCard({ id: "answer-card", taskId: t.id, kind: "question", allowText: true,
      title: "Question", body: "请补充资料", options: [], status: "answered", createdAt: Date.now(),
      answeredAt: Date.now(), answer: { text: pasted, device: ACTOR.device, option: null }, ...over });
    db().addThread({ taskId: t.id, author: "host", kind: "card", cardId: card.id, text: card.title, pointer: null, delivery: "sent" });
  }
  test("a free-text answer supersedes the missing-file request and stays available after a correction", async () => {
    const t = task("survey", { goal: original });
    say(t.id, "person", original);
    reply(t);
    expect(latestPersonRequest(t)).toBe(pasted);
    const next = "更正为 96，其余不变。";
    say(t.id, "person", next);
    expect(latestPersonRequest(t)).toBe(next);
    const turn = await talkTurnMaterial(t, next, NO_TALK_REQUEST);
    expect(turn.material.personStatements).toEqual([original, pasted, next]);
    expect(turn.material.primaryAvailable).toBe(false);
  });
  test('an answered question requesting one calculated count cannot be reclassified as a recap by the reply check',async()=>{
    const t=task('survey',{goal:original});db().putTask(t);say(t.id,'person',original);reply(t);
    const countRequest='只告诉我有效回收数';
    install(scripted(async({request})=>({values:request.requestId.endsWith(':talk-request')
      ? {...NO_TALK_REQUEST,countRequest}
      : {...NO_TALK_REPLY,repeatRequest:countRequest}})));
    const input=await decideTalkRequestSemantics(t,pasted);
    expect(input.ok && input.value.calculatedCount).toBeTrue();
    if(!input.ok)throw Error(input.reason);
    const result=await talkDelivery(t,pasted,'87 份',input.value);
    expect(result.rework).toBeUndefined();expect(result.check.degraded).toBeNull();
  });
  test('a card count unit must be quoted from a numeric operand of the current answer',async()=>{
    const t=task('card-unit',{goal:original});db().putTask(t);say(t.id,'person',original);reply(t);
    const request='只告诉我有效回收数';
    for (const [countRequest,countUnit,expected] of [
      [request,'份','份'],[request,'回收',undefined],[request,'人',undefined],['另一问题','份',undefined],
      [request,'份，回收',undefined], [null,'份',undefined],
    ] as const) {
      install(scripted(async()=>({values:{...NO_TALK_REQUEST,countRequest,countUnit}})));
      const input=await decideTalkRequestSemantics(t,pasted);
      if(!input.ok)throw Error(input.reason);
      const span=input.value.countUnitSpan;
      expect(span && pasted.slice(span.start,span.end)).toBe(expected);
    }
  });
  test('a card answered after an intervening message takes effect at answer time', async () => {
    const t = task('survey', {goal:original});
    say(t.id, 'person', original);
    reply(t, {answeredAt:Date.now()+1000});
    const middle = '我再核对一下表格';
    say(t.id, 'person', middle);
    expect(latestPersonRequest(t)).toBe(pasted);
    const turn = await talkTurnMaterial(t, pasted, NO_TALK_REQUEST);
    expect(turn.material.personStatements).toEqual([original, middle, pasted]);
  });
  test('progress rows cannot displace a supplied answer from intake or delivery', async () => {
    const t = task('survey', {goal:original});
    db().putTask(t);
    say(t.id, 'person', original);
    reply(t);
    for (let i = 0; i < 100; i++) {
      db().addThread({taskId:t.id,author:'host',kind:'status',text:`progress ${i}`,cardId:null,pointer:null,delivery:'sent'});
    }
    expect(latestPersonRequest(t)).toBe(pasted);
    expect(conversationCandidates(t, t.id, ACTOR)[0]?.text).toContain(pasted);
    expect((await talkTurnMaterial(t,pasted,NO_TALK_REQUEST)).material.personStatements).toEqual([original,pasted]);
    db().putCard({...db().card('answer-card')!,status:'expired'});
    expect(latestPersonRequest(t)).toBe(original);
    expect(conversationCandidates(t,t.id,ACTOR)[0]?.text).not.toContain(pasted);
  });
  test('a branch uses its own input and never treats the parent reply as its own', async () => {
    const root = task('parent');
    const child = task('child',{rootId:root.id,parentId:root.id,planKey:'a',goal:'分支工作'});
    db().putTask(root);
    db().putTask(child);
    say(root.id,'person','主会话专用数据');
    expect(latestPersonRequest(child)).toBe(child.goal);
    say(child.id,'person','只讨论乙组');
    expect(latestPersonRequest(child)).toBe('只讨论乙组');
    expect((await talkTurnMaterial(child,'只讨论乙组',NO_TALK_REQUEST)).material.personStatements).toEqual(['只讨论乙组']);
  });
  test("intake sees pasted data only for the authorized active conversation", () => {
    const t = task("survey", {goal:original});
    db().putTask(t);
    say(t.id, "person", original);
    reply(t);
    say(t.id, "host", "87 份");
    expect(conversationCandidates(t, t.id, ACTOR)[0]?.text).toContain(pasted);
    expect(conversationCandidates(t, t.id, ACTOR, true)).toEqual([]);
    expect(conversationCandidates(t, t.id, {device:"other",scope:"standard"}).some(c => c.text.includes(pasted))).toBe(false);
  });
  for (const over of [{kind:"approval"}, {status:"expired"}, {taskId:"other"}, {data:{readingStage:"1"}}, {allowText:false}] as Partial<Card>[]) {
    test(`exclude unrelated cards ${JSON.stringify(over)}`, async () => {
      const t = task("missing", {goal:original});
      say(t.id, "person", original);
      reply(t, over);
      expect(latestPersonRequest(t)).toBe(original);
      const turn = await talkTurnMaterial(t, original, {...NO_TALK_REQUEST, refersToFile:true});
      expect(turn.material.personStatements).toEqual([original]);
      expect(turn.material.unavailable).toContain("附件");
    });
  }
});

describe("Talk request semantics", () => {
  test('material semantics sees the prior inline data, excluding other conversations and host output', async () => {
    const t = task('inline');
    db().putTask(t);
    say(t.id,'person','发放137，回收101，无效9。');
    say(t.id,'host','旧答案不能当作来源');
    say('other','person','别的会话');
    const latest = '回收改为105，其余不变。';
    say(t.id,'person',latest);
    const provider = scripted(async()=>({values:NO_TALK_REQUEST}));
    install(provider);
    await decideTalkRequestSemantics(t,latest);
    expect(JSON.parse(provider.calls[0]!.text).earlierPersonInputs).toEqual(['发放137，回收101，无效9。']);
  });

  test("the model's reading drives material and file decisions, not a phrase list", async () => {
    const provider = scripted(async () => ({
      values: {
        needsMaterial: true,
        refersToFile: true,
        wantsImage: false,
        conferenceSchedule: true,
        recallEarlierConversation: false,
      },
    }));
    install(provider);
    // "I sent you that file" is not decided by the words here: the controlled provider supplies it.
    const root = task("t_material");
    db().putTask(root);
    say(root.id, "person", "帮我看看那份材料，下午的场次怎么排？");
    const turn = await talkTurnMaterial(root, "帮我看看那份材料，下午的场次怎么排？");
    expect(turn.semantics.refersToFile).toBe(true);
    expect(turn.semantics.conferenceSchedule).toBe(true);
    expect(turn.material.unavailable).toEqual(["附件"]);
    expect(provider.calls.some((call) => call.operation === "extract")).toBe(true);
  });

  test("a request paraphrase can select the schedule hint without matching its old wording", async () => {
    const provider = scripted(async () => ({
      values: { ...NO_TALK_REQUEST, needsMaterial: true, conferenceSchedule: true },
    }));
    install(provider);
    const root = task("t_schedule");
    db().putTask(root);
    const decided = await decideTalkRequestSemantics(root, "帮我看下这张图里的场次安排");
    expect(decided.ok).toBe(true);
    if (!decided.ok) return;
    expect(decided.value.conferenceSchedule).toBe(true);
    expect(decided.value.conferenceSchedule).toBe(true);
  });
});

describe("Talk delivery semantics", () => {
  test('an incorrect numeric attribution needs two source-bound phrases with the same single amount',async()=>{
    const question='第一项是领取数，第二项是签收数，原值 109。';
    const answer='领取数为 109，第二项为签收数。';
    const root=task('t_fields');db().putTask(root);say(root.id,'person',question);
    for(const [source,claim,invalid] of [
      ['第二项是签收数，原值 109','领取数为 109',true],
      ['外部数据是 109','领取数为 109',false],
      ['第二项是签收数，原值 109','另一项是 109',false],
      ['第二项是签收数','领取数为 109',false],
      ['原值 109','109',false],
      ['第二项是签收数，原值 109','领取数为 10',false],
    ] as const){
      const provider=scripted(async()=>({values:{...NO_TALK_REPLY,conflictingFieldSource:source,conflictingFieldClaim:claim}}));
      install(provider);
      const delivered=await talkDelivery(root,question,answer,NO_TALK_REQUEST);
      expect(!!delivered.rework).toBe(invalid);
      expect(provider.calls).toHaveLength(1);
      expect(delivered.rework??'').not.toContain('领取数为');
    }
  });

  test('a bound correction preserves the old field verbatim except for its new amount',async()=>{
    const original='请记录：北区 L26，寄出 150 份，签收 118 份，退回 3 份。';
    const change='北区 L26 签收数量改成 126，其他照旧。';
    const root=db().putTask(task('quantity-update',{goal:original}));
    say(root.id,'person',original);
    const edit=bindEdit(effectiveConversation(root)!.inputs,change,{operation:'replace',previous:'签收 118 份',replacement:'北区 L26 签收数量改成 126'})!;
    const note=db().putNote({id:'edit',taskId:root.id,text:change,correctionScope:'conversation',chairEdit:edit,
      mode:'push',status:'read',device:ACTOR.device,createdAt:Date.now(),readAt:Date.now()});
    db().addThread({author:'person',kind:'say',text:change,taskId:root.id,cardId:null,pointer:null,delivery:'sent',
      frame:{decision:'continue',taskId:root.id,reason:'explicit',confidence:1,alt:null,noteId:note.id}});
    const check=async(answer:string,claim='签收 126 份')=>{
      install(scripted(async()=>({values:{...NO_TALK_REPLY,conflictingFieldSource:'签收数量改成 126',conflictingFieldClaim:claim}})));
      return (await talkDelivery(root,change,answer,NO_TALK_REQUEST)).rework;
    };
    const valid='北区 L26，寄出 150 份，签收 126 份，退回 3 份。';
    expect(await check(valid)).toBeUndefined();
    expect(await check('北区 L26，寄出 150 份，退回 126 份，签收 3 份。','退回 126 份')).toBeDefined();
    expect(await check('南区 L26，寄出 150 份，签收 126 份，退回 3 份。')).toBeDefined();
    expect(await check('北区 L26，寄出 150 份，未签收 126 份，退回 3 份。')).toBeDefined();
    db().putNote({...note,chairEdit:{...edit,previous:{...edit.previous,digest:'stale'}}});
    expect(await check(valid)).toBeDefined();
    db().putNote({...note,status:'withdrawn'});
    expect(await check(valid)).toBeDefined();
  });

  test('numeric quotes bind to full tokens at their own position and distinct fields',async()=>{
    const root=task('t_span');db().putTask(root);
    for (const [question,reply,source,claim] of [
      ['签收 109，补充 10。','登记 10。','签收 10','登记 10'],
      ['签收 10。','登记 109，另有 10。','签收 10','登记 10'],
      ['签收 10。','登记 10%，另有 10。','签收 10','登记 10'],
      ['签收 10。','签收：10。','签收 10','签收：10'],
      ['Returns 10.','returns: 10.','Returns 10','returns: 10'],
      ['收入 10。','成本 10，成本 10。','收入 10','成本 10'],
    ]) {
      const provider=scripted(async()=>({values:{...NO_TALK_REPLY,conflictingFieldSource:source,conflictingFieldClaim:claim}}));
      install(provider);
      expect((await talkDelivery(root,question!,reply!,NO_TALK_REQUEST)).rework).toBeUndefined();
    }
  });

  test('an explicit repeat of one figure also excludes earlier figures',async()=>{
    const root=task('t_single');db().putTask(root);
    install(scripted(async()=>({values:{...NO_TALK_REPLY,repeatRequest:'仅复述本条'}})));
    const msg='出勤 73 人，仅复述本条。';
    expect((await talkDelivery(root,msg,'出勤 73 人，之前 96 人。',NO_TALK_REQUEST)).rework).toContain('96');
    expect((await talkDelivery(root,msg,'出勤 73 人。',NO_TALK_REQUEST)).rework).toBeUndefined();
  });

  test('a cross-session recall turn is not rejected by a reply-side numeric restatement against only the record ID',async()=>{
    const root=task('t_recall_calc');db().putTask(root);
    install(scripted(async()=>({values:{...NO_TALK_REPLY,repeatRequest:'一行列出'}})));
    const msg='继续读书会反馈 R51。一行列出最新有效份数和占发放总数比例，一位小数。';
    const reply='读书会反馈 R51：有效 132 份，占发放总数 60.0%。';
    const withRecall={...NO_TALK_REQUEST,recallEarlierConversation:true};
    expect((await talkDelivery(root,msg,reply,withRecall)).rework).toBeUndefined();
  });

  test('a request to repeat only the new record excludes unrelated older numbers',async()=>{
    const root=task('t_restate');db().putTask(root);
    const question='小组 7 的场次有 219 人，请只复述本条。';say(root.id,'person',question);
    for(const [format,reply,invalid] of [
      ['请只复述本条','小组 7 的场次有 219 人。保留此前的 75 人。',true],
      ['请只复述本条','小组 7 的场次有 219 人。',false],
      ['请只复述本条','小组 7 的场次有 219 人，请只复述本条。',true],
      ['请只复述本条。','小组 7 的场次有 219 人。请只复述本条',true],
      ['请只复述本条','小组 7 的场次有 219 人，请 只 复述 本条。',true],
      ['场次','小组 7 的场次有 219 人。',false],
      ['未出现的条件','小组 7 的场次有 219 人。保留此前的 75 人。',false],
      ['', '小组 7 的场次有 219 人。保留此前的 75 人。',false],
    ] as const){
      const provider=scripted(async()=>({values:{...NO_TALK_REPLY,...(format?{repeatRequest:format}:{})}}));install(provider);
      const delivered=await talkDelivery(root,question,reply,NO_TALK_REQUEST);
      expect(!!delivered.rework).toBe(invalid);
      expect(provider.calls).toHaveLength(1);
    }
  });
  test("an image claim the model names is blocked even when the reply never says 图片", async () => {
    const provider = scripted(async () => ({
      values: {
        ...NO_TALK_REQUEST,
        ...NO_TALK_REPLY,
        needsMaterial: true,
        describesImage: true,
      },
    }));
    install(provider);
    const root = task("t_image");
    db().putTask(root);
    const at = Date.now();
    const ref: AttachmentRef = { id: "att_trip", name: "trip.png", mime: "image/png", bytes: 10, status: "ready", pages: null, textChars: 0, textTruncated: false, createdAt: at };
    db().putAttachment({ ...ref, sha256: "c".repeat(64), device: ACTOR.device, text: "", error: null, taskId: root.id, rootId: root.id, updatedAt: at });
    sayWithAttachment(root.id, "帮我看一下这张行程", ref);
    const delivered = await talkDelivery(root, "帮我看一下这张行程", "左侧是开场，右侧是主题报告。");
    expect(delivered.check.issues.map((entry) => entry.code)).toContain("image-not-read");
    expect(delivered.text).toContain("没能读取到图片内容");
  });

  test("a model failure is explicit and does not fall back to a local claim check", async () => {
    install({
      id: "offline",
      async run() {
        throw new SemanticProviderError("provider-unavailable", "offline", true);
      },
    });
    const root = task("t_offline");
    db().putTask(root);
    say(root.id, "person", "看一下我发你的预算表，总共有多少？");
    const reply = "原文说：预算是 12 万元。";
    const delivered = await talkDelivery(root, "看一下我发你的预算表，总共有多少？", reply);
    expect(delivered.text).toBe(reply);
    expect(delivered.needsInput).toBe(false);
    expect(delivered.check.degraded).toBe("provider-unavailable");
    expect(delivered.check.issues).toEqual([]);
    const turn = await talkTurnMaterial(root, "看一下我发你的预算表，总共有多少？");
    expect(turn.semanticFailure).toBe("provider-unavailable");
    expect(turn.material.unavailable).toEqual([]);
  });
});

describe("authorized recall candidates", () => {
  test("only grant-covered roots are offered, and a model-selected row need not repeat query words", async () => {
    const current = task("t_current", { title: "样本量讨论" });
    const prior = task("t_prior", { title: "队列甲记录" });
    const otherProject = task("t_other", { title: "另一个项目", meta: { project: "其他项目", actorDevice: ACTOR.device, actorScope: "full" } });
    for (const root of [current, prior, otherProject]) db().putTask(root);
    say(current.id, "person", "上次说的样本量是多少？");
    say(prior.id, "person", "队列甲改用 n=44。");
    say(otherProject.id, "person", "队列甲 n=99。");

    const calls: SemanticRequest[] = [];
    install({
      id: "relevance",
      async run(call) {
        calls.push(call.request);
        return {
          output: {
            items: (call.request.candidates ?? []).map((candidate) => ({
              id: candidate.id,
              relevant: candidate.sourceId === prior.id,
              reason: null,
            })),
          },
          model: "relevance",
        };
      },
    });

    const outcome = await priorConversationRecall({
      grant: grantForTask(current),
      actor: ACTOR,
      projectId: projectForTask(current).id,
      excludeRootId: current.id,
      query: "你记得那个数吗",
      taskId: current.id,
      requestId: null,
    });
    expect(outcome.state).toBe("ok");
    expect(outcome.hits).toHaveLength(1);
    expect(outcome.hits[0]!.rootId).toBe(prior.id);
    expect(outcome.hits[0]!.text).toContain("n=44");
    const offered = calls[0]!.candidates ?? [];
    expect(offered.every((candidate) => candidate.sourceId === prior.id)).toBe(true);
    expect(calls[0]!.authorization.allowedSourceIds).toEqual([prior.id]);
    expect(offered.some((candidate) => (candidate.text ?? "").includes("n=99"))).toBe(false);
  });

  test("a row marked irrelevant is not recalled even when it shares query words", async () => {
    const current = task("t_current2", { title: "队列讨论" });
    const prior = task("t_prior2", { title: "队列甲样本量" });
    db().putTask(current);
    db().putTask(prior);
    say(current.id, "person", "之前队列甲的样本量是多少？");
    say(prior.id, "person", "队列甲样本量定为 n=41。");
    install({
      id: "relevance-no",
      async run(call) {
        return { output: { items: (call.request.candidates ?? []).map((candidate) => ({ id: candidate.id, relevant: false, reason: "no" })) }, model: "relevance-no" };
      },
    });
    const outcome = await priorConversationRecall({
      grant: grantForTask(current),
      actor: ACTOR,
      projectId: projectForTask(current).id,
      excludeRootId: current.id,
      query: "之前队列甲的样本量是多少？",
      taskId: current.id,
      requestId: null,
    });
    expect(outcome.hits).toEqual([]);
  });

  test("an id the host did not offer fails the decision instead of widening the read", async () => {
    const current = task("t_current3", { title: "泛基因组讨论" });
    const prior = task("t_prior3", { title: "泛基因组综述" });
    db().putTask(current);
    db().putTask(prior);
    say(current.id, "person", "之前那篇泛基因组的文章讲了什么？");
    say(prior.id, "host", "综述比较了三条路线。");
    install({
      id: "invented-id",
      async run() {
        return { output: { items: [{ id: "msg-999999", relevant: true, reason: null }] }, model: "invented-id" };
      },
    });
    const outcome = await priorConversationRecall({
      grant: grantForTask(current),
      actor: ACTOR,
      projectId: projectForTask(current).id,
      excludeRootId: current.id,
      query: "之前那篇泛基因组的文章讲了什么？",
      taskId: current.id,
      requestId: null,
    });
    expect(outcome.state).toBe("failed");
    expect(outcome.reason).toBe("unknown-id");
    expect(outcome.hits).toEqual([]);
  });
});
