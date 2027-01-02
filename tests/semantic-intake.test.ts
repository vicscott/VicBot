import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promptsForTurn, uploadAttachment } from "../src/attachments";
import { sessionGrantKey } from '../src/engine/session';
import { grantForTask } from '../src/context/scope';
import { intake } from '../src/engine/tasks';
import { effectiveConversation } from '../src/context/talk-frame';
import type { PersonalQuery } from "../src/answer/personal-query";
import { saveSource, updateSource } from "../src/library";
import { createTask } from "../src/engine/create";
import { attachTurn, createConversation } from "../src/conversations";
import { knowledgeOnlyTask } from "../src/knowledge/intent";
import { intakeMessage, planMessage } from "../src/engine/intake";
import { wake } from '../src/engine/loop';
import { seedTemplates } from '../src/templates';
import { harnesses,setHarnesses,type Installed } from '../src/harness/registry';
import { parseManifest } from '../src/harness/manifest';
import { registerIntentCapability, intentCapability } from "../src/capabilities/intents";
import { setSemanticServiceForTest } from "../src/semantics";
import { isolateSemanticMemory } from './semantic-memory-fixture';
import { ensureMemory, longNotes, remember, setLongNoteBackend } from '../src/wake/memory';
import { semanticTestProvider, semanticTestService } from "./semantic-stub";
import { SemanticService } from "../src/semantics/service";
import {
  SemanticProviderError,
  type SemanticProvider,
  type SemanticProviderCall,
  type SemanticRequest,
  type SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { Actor, IntakeResult } from "../src/engine/tasks";

const ACTOR: Actor = { device: "test-device", scope: "full" };

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "what the person asked",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    ...overrides,
  };
}

function scripted(
  answer: Partial<SemanticUnderstanding> | ((request: SemanticRequest) => SemanticUnderstanding | Promise<SemanticUnderstanding>),
  delayMs = 0,
  matching: string[] = [],
): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "scripted",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      if (delayMs) await Bun.sleep(delayMs);
      const output = call.request.operation === "extract" && typeof answer !== "function"
        ? { values: Object.fromEntries((call.request.fields ?? []).map(f => [f.name, f.name === "matching" ? matching : []])) }
        : typeof answer === "function" ? await answer(call.request) : understanding(answer);
      return { output, model: "scripted-model" };
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

function liveTasks() {
  return db().tasks().filter((task) => task.status !== "cancelled");
}

describe("the semantic entry", () => {
  isolateSemanticMemory();
  beforeEach(() => {
    useStore(new Store(":memory:"));
    setSemanticServiceForTest(null);
  });
  afterEach(() => {
    setSemanticServiceForTest(semanticTestService());
  });

  for (const claimed of [false,true]) test(`routing an amendment cannot borrow the queued synthesis attempt (claimed=${claimed})`, async () => {
    const task = createTask({goal:'Prepare a report',route:'explore',shape:'orchestrated',effort:'standard',
      meta:{actorDevice:ACTOR.device,actorScope:'full',synthesized:'1'}});
    db().enqueue(task.id,'start',{synthesis:true},`synthesize:${task.id}:0`);
    if (claimed) db().claimInbox(task.id);
    let ownerKind: string | undefined;
    const provider = scripted(request => {
      ownerKind = db().task(request.authorization.taskId!)?.meta.kind;
      return understanding({relation:'followup'});
    });
    install(provider);
    await planMessage('Use the revised counts.', {taskId:task.id,followup:true}, ACTOR);
    expect(provider.calls[0]!.authorization.taskId).not.toBe(task.id);
    expect(ownerKind).toBe('semantic-intake');
    expect(db().inbox(task.id).map(event=>event.status)).toEqual([claimed?'claimed':'pending']);
  });

  test('typed reading in an existing Talk keeps the anchor, earlier answers and distinct reading requests', async () => {
    const anchor = createTask({ goal: 'hi', route: 'explore', role: 'chat', effort: 'quick', meta: { actorDevice: ACTOR.device, actorScope: 'full' } });
    db().patchTask(anchor.id, { status: 'done', result: 'Hi!' });
    const conversationId = (createConversation({ type: 'talk.create' }, ACTOR) as { conversation: { id: string } }).conversation.id;
    attachTurn(conversationId, { task: anchor } as IntakeResult, ACTOR);
    const entry = scripted({ execution: { route: 'explore', effort: 'quick', shape: 'single', web: true, research: false, chat: true } });
    install({ id: 'reading-entry', run: call => call.request.operation === 'understand' ? entry.run(call) : semanticTestProvider.run(call) });
    const read = async (text: string) => {
      const out = await intakeMessage(text, { conversationId, context: anchor.id }, ACTOR);
      attachTurn(conversationId, out, ACTOR);
      expect(out.row?.conversationId).toBe(conversationId);
      return db().task(out.row!.taskId!)!;
    };
    const link = 'https://mp.weixin.qq.com/s/route-fixture';
    const first = await read(`请阅读并总结 ${link}`);
    expect(first.meta).toMatchObject({ capability: 'article-reading', readingPhase: 'preview', articleLookup: '1', articleUrl: link });
    expect(first.id).not.toBe(anchor.id);
    const second = await read('请阅读 https://mp.weixin.qq.com/s/second ，只读原文，不要补查');
    expect(second.meta.articleLookup).toBe('0');
    expect(second.meta.articleRequestId).not.toBe(first.meta.articleRequestId);
    expect(db().task(first.id)?.meta.articleUrl).toBe(link);
    expect(db().task(anchor.id)?.result).toBe('Hi!');
    expect(db().notes(anchor.id)).toHaveLength(0);
    expect((await read('只收藏 https://mp.weixin.qq.com/s/save')).meta).toMatchObject({ articleDelivery: 'save', articleLookup: '0' });
    expect((await read(`不要打开或阅读 ${link}`)).meta.articleReading).toBeUndefined();
    expect((await read(`比较 ${link} 和 https://mp.weixin.qq.com/s/second`)).meta.articleReading).toBeUndefined();
  });

  test('a maintenance follow-up with a sample link stays in the original offline Talk', async () => {
    const anchor = createTask({ goal: '排查阅读暂停', route: 'explore', role: 'chat', web: false, effort: 'quick', meta: { actorDevice: ACTOR.device, actorScope: 'full' } });
    db().patchTask(anchor.id, { status: 'done', result: '请提供运行证据。' });
    const conversationId = (createConversation({ type: 'talk.create' }, ACTOR) as { conversation: { id: string } }).conversation.id;
    attachTurn(conversationId, { task: anchor } as IntakeResult, ACTOR);
    const entry = scripted({relation:'followup',intents:[{kind:'request',confidence:0.99}],
      execution:{route:'explore',effort:'standard',shape:'single',web:false,research:false,chat:true}});
    install({id:'maintenance',run:call=>call.request.operation === 'understand' ? entry.run(call) : semanticTestProvider.run(call)});
    const code = "补充运行证据。阅读暂停，写回归测试。\n```ts\nconst req = await prepare(task);\n```\nqueueWechatReading('https://mp.weixin.qq.com/s/public-sample','阅读',actor) 返回 {id}。";
    const out = await intakeMessage(code, { conversationId, context: anchor.id }, ACTOR);
    expect(out.row?.taskId).toBe(anchor.id);
    expect(out.row?.text).toBe(code);
    expect(db().task(anchor.id)?.web).toBe(false);
    expect(db().tasks().some(task => task.meta.articleReading === '1')).toBe(false);
  });

  test('a bare WeChat share follows the automatic reader even when the model asks for clarification', async () => {
    const previous = process.env.VICBOT_WECOM_READ_ARTICLES;
    const url = 'https://mp.weixin.qq.com/s/typed-bare-share';
    const conversationId = (createConversation({ type: 'talk.create' }, ACTOR) as { conversation: { id: string } }).conversation.id;
    const anchor = createTask({ goal: 'hi', route: 'explore', role: 'chat', effort: 'quick', meta: { actorDevice: ACTOR.device, actorScope: 'full' } });
    db().patchTask(anchor.id, { status: 'done', result: 'Hi!' });
    attachTurn(conversationId, { task: anchor } as IntakeResult, ACTOR);
    const opts = { conversationId, context: anchor.id };
    const ambiguous = scripted({ relation: 'ambiguous', needsClarification: true, clarification: 'What should I do with this link?',
      execution: { route: 'explore', effort: 'quick', shape: 'single', web: false, research: false, chat: true } });
    install({ id: 'ambiguous-link', run: call => call.request.operation === 'understand' ? ambiguous.run(call) : semanticTestProvider.run(call) });
    try {
      process.env.VICBOT_WECOM_READ_ARTICLES = '1';
      const existing = await intakeMessage(url, opts, ACTOR);
      attachTurn(conversationId, existing, ACTOR);
      expect(existing.task?.meta).toMatchObject({ articleUrl: url, articleLookup: '0', readingPhase: 'preview' });
      expect(existing.task?.id).not.toBe(anchor.id);
      expect(existing.row?.conversationId).toBe(conversationId);
      expect(db().task(anchor.id)?.result).toBe('Hi!');
      const fresh = (createConversation({ type: 'talk.create' }, ACTOR) as { conversation: { id: string } }).conversation.id;
      expect((await intakeMessage(url, { fresh: true, conversationId: fresh }, ACTOR)).task?.meta.readingPhase).toBe('preview');
      const switched = scripted({ relation: 'topic-switch', intents: [{ kind: 'ambiguous', confidence: 0.96 }],
        needsClarification: true, clarification: 'What would you like me to do with this link?',
        execution: { route: 'explore', effort: 'quick', shape: 'single', web: false, research: false, chat: true } });
      install({ id: 'topic-switch-link', run: call => call.request.operation === 'understand' ? switched.run(call) : semanticTestProvider.run(call) });
      const change = await intakeMessage(url, opts, ACTOR);
      expect(change.task?.meta).toMatchObject({ articleUrl: url, articleLookup: '0', readingPhase: 'preview' });
      expect(change.task?.id).not.toBe(existing.task?.id);
      for (const other of [`仅作引用 ${url}`, `不要打开 ${url}`, `${url} ${url}`, 'https://name:password@mp.weixin.qq.com/s/test']) {
        expect((await intakeMessage(other, opts, ACTOR)).task?.meta.articleReading).toBeUndefined();
      }
      process.env.VICBOT_WECOM_READ_ARTICLES = '0';
      expect((await intakeMessage(url, opts, ACTOR)).task?.meta.articleReading).toBeUndefined();
      const decided = scripted({ execution: { route: 'explore', effort: 'quick', shape: 'single', web: true, research: false, chat: true } });
      install({ id: 'unambiguous-link', run: call => call.request.operation === 'understand' ? decided.run(call) : semanticTestProvider.run(call) });
      const manual = await intakeMessage(url, opts, ACTOR);
      expect(manual.task?.meta.articleReading).toBeUndefined();
      expect(manual.answer?.text).toContain('阅读');
    } finally {
      if (previous === undefined) delete process.env.VICBOT_WECOM_READ_ARTICLES;
      else process.env.VICBOT_WECOM_READ_ARTICLES = previous;
    }
  });

  test('an empty Talk respects the same article scope and does not open a citation or denied URL', async () => {
    install(scripted({ execution: { route: 'explore', effort: 'quick', shape: 'single', web: true, research: false, chat: true } }));
    const url = 'https://mp.weixin.qq.com/s/entry';
    const read = async (text: string) => (await intakeMessage(text, { fresh: true }, ACTOR)).task?.meta;
    expect(await read(`请阅读 ${url}`)).toMatchObject({ readingPhase: 'preview', articleLookup: '1' });
    expect((await read(`Read ${url} without external research`))?.articleLookup).toBe('0');
    expect((await read(`Do not read ${url}`))?.articleReading).toBeUndefined();
    expect((await read(`仅作引用，别人说“阅读 ${url} ”`))?.articleReading).toBeUndefined();
  });

  test("an ordinal in a delivered chat answer continues that chat without opening a missing Library view", async () => {
    const task = createTask({ goal: "Suggest papers", route: "explore", role: "chat", effort: "quick", meta: { actorDevice: ACTOR.device } });
    const text = "1. Example A\n2. Example B";
    db().patchTask(task.id, { status: "done", result: text });
    db().addThread({ author: "host", kind: "report", taskId: task.id, text, pointer: `task:${task.id}`, cardId: null, delivery: "sent" });
    install(scripted({ relation: "followup", capabilityIds: ["knowledge.source"],
      personalQuery: { operation: "detail", scope: "previous", ordinal: 2, activity: "any", kind: "any", combine: "any", include: [], exclude: [] } }));
    const result = await intakeMessage("Explain the second paper", { context: task.id }, ACTOR);
    expect(result.note?.taskId).toBe(task.id);
    expect(result.answer?.text).toBeUndefined();
    expect(db().threadFor([task.id]).at(-1)?.author).toBe("person");
  });

  test("a cross-language follow-up that names this turn's conversation code stays in the chat", async () => {
    const task = createTask({ goal: "Suggest psychiatry papers", route: "explore", role: "chat", effort: "quick", meta: { actorDevice: ACTOR.device } });
    const conversation = (createConversation({ type: "talk.create" }, ACTOR) as { conversation: { id: string } }).conversation;
    attachTurn(conversation.id, { task } as IntakeResult, ACTOR);
    const provider = scripted((request) => {
      // The projection offers the stable conversation as `c1`; it is a per-turn code, not a task id.
      expect(request.candidates?.some((candidate) => candidate.id === "c1" && candidate.kind === "conversation")).toBeTrue();
      return understanding({ language: "zh", relation: "followup", references: [{ text: "该研究", targetId: "c1" }] });
    });
    install(provider);
    const result = await intakeMessage("请用中文指出该研究的一项局限。", { conversationId: conversation.id, context: task.id }, ACTOR);
    expect(result.note?.taskId).toBe(task.id);
    expect(result.answer).toBeUndefined();
  });

  test("a chat follow-up misread as a personal source detail continues the chat instead of the record capability", async () => {
    const task = createTask({ goal: "Suggest psychiatry papers", route: "explore", role: "chat", effort: "quick", meta: { actorDevice: ACTOR.device } });
    const conversation = (createConversation({ type: "talk.create" }, ACTOR) as { conversation: { id: string } }).conversation;
    attachTurn(conversation.id, { task } as IntakeResult, ACTOR);
    install(scripted({ language: "zh", relation: "followup", references: [{ text: "该研究", targetId: "c1" }],
      capabilityIds: ["knowledge.source"],
      personalQuery: { operation: "detail", scope: "previous", ordinal: null, activity: "any", kind: "any", combine: "any", include: [["Cipriani"]], exclude: [] } }));
    const result = await intakeMessage("请用中文指出该研究的一项局限。", { conversationId: conversation.id, context: task.id }, ACTOR);
    expect(result.note?.taskId).toBe(task.id);
    expect(result.answer).toBeUndefined();
    expect(db().notes(task.id)).toHaveLength(1);
  });

  test("a recorded personal view still answers a detail inside a chat conversation", async () => {
    saveSource({ title: "Vector layers tutorial", url: "https://example.org/layers", note: "Arrange shapes on separate layers.", origin: "manual" });
    saveSource({ title: "Vector shapes tutorial", url: "https://example.org/shapes", note: "Export flat shapes as SVG.", origin: "manual" });
    const task = createTask({ goal: "Discuss the saved tutorials", route: "explore", role: "chat", effort: "quick", meta: { actorDevice: ACTOR.device } });
    const conversation = (createConversation({ type: "talk.create" }, ACTOR) as { conversation: { id: string } }).conversation;
    attachTurn(conversation.id, { task } as IntakeResult, ACTOR);
    const history = { conversationId: conversation.id, context: task.id, parallel: "client" };
    install(scripted({ language: "en", personalQuery: { operation: "list", scope: "all", activity: "saved", kind: "any", combine: "any", include: [], exclude: [], ordinal: null } }));
    const list = await intakeMessage("show my tutorials", history, ACTOR);
    expect(list.answer?.text).toContain("Vector layers");
    const ordinal = list.answer!.text.indexOf("Vector layers") < list.answer!.text.indexOf("Vector shapes") ? 1 : 2;
    install(scripted({ language: "en", relation: "followup", references: [{ text: "that one", targetId: task.id }],
      capabilityIds: ["knowledge.source"],
      personalQuery: { operation: "detail", scope: "previous", ordinal, activity: "any", kind: "any", combine: "any", include: [], exclude: [] } }));
    const result = await intakeMessage("What does the chosen one say?", history, ACTOR);
    expect(result.note).toBeUndefined();
    expect(result.answer?.text).toContain("separate layers");
    expect(result.answer?.text).not.toContain("Export flat");
    expect(db().notes(task.id)).toHaveLength(0);
  });

  async function askPersonal(text: string, query: Partial<PersonalQuery>, actor = ACTOR, matching: string[] = []) {
    const personalQuery: PersonalQuery = { operation: "search", scope: "all", combine: "any", include: [], exclude: [], activity: "any", kind: "any", ordinal: null, ...query };
    // Even when a stale candidate points to the inventory, the validated clauses still apply.
    install(scripted({ language: "en", capabilityIds: ["knowledge.library.list"], personalQuery }, 0, matching));
    const result = await intakeMessage(text, { parallel: "client" }, actor);
    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toBeTruthy();
    return result.answer!.text;
  }

  test("the same words cannot trigger a manual personal query without a validated plan", async () => {
    saveSource({title:"Secret paper",url:"https://example.org/secret",origin:"manual"});
    for (const personalQuery of [undefined, null]) {
      install(scripted({ personalQuery, capabilityIds:["knowledge.library"] }));
      const result = await intakeMessage("Have I read any psychiatry papers?", {}, ACTOR);
      expect(result.answer?.text).not.toContain("Secret paper");
    }
    const answer = await askPersonal("Have I read any psychiatry papers?", {operation:"list", format:"titles"});
    expect(answer).toContain("Secret paper");
  });

  test("unknown material types need semantic confirmation and cannot establish an original", async () => {
    const title = "Introduction to acoustic mapping";
    saveSource({ title, url: "https://example.org/map", origin: "manual" });
    const query = { kind: "tutorial" as const, include: [["acoustic mapping"]], activity: "saved" as const };
    expect(await askPersonal("Which mapping guides did I save?", query)).not.toContain(title);
    expect(await askPersonal("Which mapping guides did I save?", query, ACTOR, ["w0"])).toContain(title);
    expect(await askPersonal("Any primary publications?", { ...query, kind: "original" }, ACTOR, ["w0"])).not.toContain(title);
    expect(await askPersonal("Any mapping tutorials outside acoustics?", { ...query, exclude: [["acoustic"]] }, ACTOR, ["w0"])).not.toContain(title);
  });

  test("a profile correction follows only its own channel and never becomes a saved fact", async () => {
    const correction = "My field is architecture, not medicine.";
    await askPersonal(correction, {operation:"profile", correction:true});
    const seen: string[] = [];
    install({id:"profile", async run({request}) {
      if (request.operation === "understand") return {output:understanding({language:"en", personalQuery:{operation:"profile",scope:"all",activity:"any",kind:"any",ordinal:null,combine:"any",include:[],exclude:[]}})};
      seen.push(JSON.stringify(request.candidates));
      return {output:{format:"answer",reply:"You said your field is architecture.",usedIds:["correction"],confident:true,gaps:[]}};
    }});
    const other = await intakeMessage("My field?", {parallel:"client"}, {...ACTOR, device:"other"});
    expect(other.answer?.text).not.toContain("architecture");
    expect(seen.join("")).not.toContain(correction);
    const same = await intakeMessage("My field?", {parallel:"client"}, ACTOR);
    expect(seen.at(-1)).toContain(correction);
    expect(same.answer?.text).toContain("architecture");
    expect(db().savedSources()).toHaveLength(0);
  });

  test("bound questions stay unconfirmed and a positive requires the matching verbatim record", async () => {
    const title = "A synthetic paper";
    const task = createTask({title,goal:title,route:"explore",effort:"quick",meta:{actorDevice:ACTOR.device}});
    const source = saveSource({title,url:"https://example.org/bound",doi:"10.5555/synthetic.123",taskId:task.id,origin:"manual"}).item;
    const add = (text:string) => db().addThread({author:"person",kind:"say",text,taskId:task.id,cardId:null,pointer:"task:"+task.id,delivery:"sent"},source.id);
    const question = add("我读过这篇 A synthetic paper 吗？");
    db().patchTask(task.id,{status:"done"});
    const ask = async (quote?: string, conflict=false) => {
      let offered = false;
      install({id:"activity", async run({request}) {
        if (request.operation === "understand") return {output:understanding({language:"en",personalQuery:{operation:"count",scope:"all",activity:"read",kind:"any",ordinal:null,combine:"any",include:[],exclude:[]}})};
        const messages = request.candidates?.filter(c=>c.kind === "person message") ?? [];
        offered = messages.some(c=>JSON.parse(c.text!).message === question.text);
        const id = messages.find(c=>JSON.parse(c.text!).message !== question.text)?.id;
        return {output:{values:{matching:[],read:id?[id]:[],readQuotes:quote?[quote]:[],saved:conflict&&id?[id]:[],forwarded:[]}}};
      }});
      const result = await intakeMessage("How many?",{},ACTOR);
      expect(offered).toBeTrue();
      return result.answer?.text;
    };
    expect(await ask()).toContain("0");
    const statement = add("I finished reading A synthetic paper.");
    expect(await ask(question.text)).toContain("0");
    expect(await ask(statement.text,true)).toContain("0");
    expect(await ask(statement.text)).toContain("1");
  });

  test("an unresolved original after a commentary must not silently select an unrelated paper", async () => {
    saveSource({title:"A different paper",doi:"10.5555/synthetic.123",url:"https://example.org/different",origin:"manual"});
    saveSource({title:"A commentary",url:"https://mp.weixin.qq.com/s/comment",origin:"manual"});
    await askPersonal("Show that commentary", {operation:"list",include:[["commentary"]]});
    const answer = await askPersonal("The original?", {operation:"history",activity:"read",kind:"original"});
    expect(answer).not.toContain("different paper");
    expect(answer).toContain("Which source");
  });

  test("a recommendation can cite a previously displayed note when synthesis fails", async () => {
    saveSource({title:"Study with a note",note:"Check sample coverage",url:"https://example.org/with-note",origin:"manual"});
    saveSource({title:"No note",url:"https://example.org/without-note",origin:"manual"});
    await askPersonal("My collection", {operation:"list"});
    const pick = await askPersonal("Choose one", {operation:"recommend", scope:"previous"});
    expect(pick).toContain("Study with a note");
    expect(pick).toContain("[1]");
    expect(pick).not.toContain("No note");
  });

  test("a title-only reading request cannot present saves as confirmed reads", async () => {
    saveSource({title:"Unconfirmed paper",url:"https://example.org/unconfirmed",origin:"manual"});
    const answer = await askPersonal("Only titles",{operation:"history", activity:"read",format:"titles"});
    expect(answer).not.toContain("Unconfirmed paper");
    expect(answer).toContain("0");
  });

  test("prior views, excluded positions, foreign titles and presentation preferences stay independent", async () => {
    saveSource({title:"A long English source about design tools",note:"Not part of a title",url:"https://example.org/vector",origin:"manual"});
    saveSource({title:"Another design document",url:"https://example.org/design",origin:"manual"});
    saveSource({title:"Different subject",url:"https://example.org/other",origin:"manual"});
    const first = await askPersonal("design", { include:[["design"]], format:"titles" });
    expect(first).toContain("[2]");
    expect(first).not.toContain("Not part of a title");
    expect(first).not.toContain("https://");
    await askPersonal("other", {include:[["Different"]]});
    const previous = await askPersonal("older", {operation:"list",scope:"previous",view:2,excludeOrdinals:[1],format:"table"});
    expect(previous).toContain("|---|");
    expect(previous).toContain(first.split("[2] ")[1]!);
    expect(previous).not.toContain("Different subject");
  });

  test("semantic recall sees no explicitly excluded work and can only choose offered ids", async () => {
    saveSource({title:"A study of circadian clocks",url:"https://example.org/clocks",origin:"manual"});
    saveSource({title:"Excluded cardiology notes",url:"https://example.org/cardio",origin:"manual"});
    const calls: SemanticRequest[] = [];
    install({ id:"bounded", async run({request}) {
      calls.push(request);
      const output = request.operation === "understand" ? understanding({ language:"en", personalQuery:{operation:"search",scope:"all",activity:"any",kind:"any",ordinal:null,combine:"any",include:[["chronobiology"]],exclude:[["cardiology"]]} })
        : {values:{ matching:["w0","w99"] }};
      return {output};
    }});
    const result = await intakeMessage("What do I have?",{},ACTOR);
    expect(calls.map(c => c.operation)).toEqual(["understand","extract"]);
    expect(JSON.stringify(calls[1]?.candidates)).not.toContain("cardiology");
    expect(result.answer?.text).toContain("circadian clocks");
    expect(result.answer?.text).not.toContain("Excluded cardiology notes");
  });

  test("structured requests preserve OR, AND and exclusions without reopening the inventory", async () => {
    saveSource({ title: "精神疾病与罕见变异的遗传关联", doi: "10.5555/synthetic.222", url: "https://example.org/linked", origin: "manual" });
    saveSource({ title: "Schizophrenia and sleep duration in adults", doi: "10.5555/synthetic.123", url: "https://example.org/scz", origin: "manual" });
    saveSource({ title: "儿童脑图谱工具合集", url: "https://example.org/brain", origin: "manual" });
    saveSource({ title: "Adobe Illustrator", url: "https://example.org/vector", origin: "manual" });
    const psych = ["psychiatry", "精神疾病", "schizophrenia"];
    const genetics = ["genetics", "遗传"];
    const imaging = ["brain imaging", "脑图谱"];
    const history = await askPersonal("Have I read any psychiatry papers?", { operation: "history", activity: "read", include: [psych], kind: "paper" });
    expect(history).toContain("Schizophrenia");
    expect(history).toContain("精神疾病");
    expect(history).not.toContain("Illustrator");
    const union = await askPersonal("brain imaging or psychiatry?", { include: [imaging, psych] });
    expect(union).toContain("Schizophrenia");
    expect(union).toContain("儿童脑图谱");
    expect(union).not.toContain("Illustrator");
    const both = await askPersonal("genetics AND psychiatry", { combine: "all", include: [genetics, psych] });
    expect(both).toContain("精神疾病");
    expect(both).not.toContain("Schizophrenia");
    const rest = await askPersonal("Besides psychiatry, genetics or brain imaging?", { include: [genetics, imaging], exclude: [psych] }, ACTOR, ["w0"]);
    expect(rest).toContain("儿童脑图谱");
    expect(rest).not.toContain("精神疾病");
    expect(rest).not.toContain("Schizophrenia");
    const outside = await askPersonal("that second result", { operation: "detail", scope: "previous", ordinal: 2 });
    expect(outside).not.toContain("Illustrator");
    expect(outside).toContain("outside");
  });

  test("a unique full title can correct a wrong number or refer to an older result", async () => {
    saveSource({ title: "Adobe Illustrator 科研绘图教程", url: "https://example.org/vector", note: "矢量图图层和排版。", origin: "manual" });
    saveSource({ title: "Neuroimaging methods", url: "https://example.org/brain", origin: "manual" });
    await askPersonal("Find drawing", { include: [["科研绘图"]] });
    const detail: Partial<PersonalQuery> = { operation: "detail", scope: "previous", include: [["Adobe"]] };
    const corrected = await askPersonal("第2个，Adobe Illustrator 科研绘图教程", { ...detail, ordinal: 2 });
    expect(corrected).toContain("full title");
    expect(corrected).toContain("矢量图图层和排版");
    await askPersonal("imaging?", { include: [["Neuroimaging"]] });
    const older = await askPersonal("之前那条《Adobe Illustrator 科研绘图教程》", detail);
    expect(older).toContain("矢量图图层和排版");
    expect(older).not.toContain("Neuroimaging methods");
    saveSource({ title: "Adobe Illustrator 导出教程", url: "https://example.org/export", origin: "manual" });
    const direct = await askPersonal("《Adobe Illustrator 科研绘图教程》", { ...detail, scope: "all" });
    expect(direct).toContain("矢量图图层和排版");
    expect(direct).not.toContain("导出教程");
  });

  test("a broad subject matches an explicit tag without a built-in subtype dictionary", async () => {
    saveSource({ title: "Schizophrenia and sleep duration in adults", doi: "10.5555/synthetic.123", url: "https://example.org/scz", origin: "manual" });
    updateSource(db().savedSources()[0]!.id, { tags: ["psychiatry"] });
    const answer = await askPersonal("Psychiatry?", { operation: "history", activity: "read", kind: "paper", include: [["psychiatry"]] });
    expect(answer).toContain("Schizophrenia");
  });

  test("spoken follow-ups use the previous numbered item, isolate devices and recheck edits", async () => {
    const item = saveSource({ title: "Vector layers tutorial", url: "https://example.org/layers", note: "Arrange shapes on separate layers.", origin: "manual" }).item;
    saveSource({ title: "Vector shapes tutorial", url: "https://example.org/shapes", note: "Export flat shapes as SVG.", origin: "manual" });
    const list = await askPersonal("show my tutorials", { operation: "list", activity: "saved" });
    const ordinal = list.indexOf("Vector layers") < list.indexOf("Vector shapes") ? 1 : 2;
    const choice = { operation: "detail", scope: "previous", ordinal } as const;
    const other = await askPersonal("What was that one about?", choice, { ...ACTOR, device: "other-device" });
    expect(other).not.toContain("separate layers");
    const detail = await askPersonal("I mean that one with the layers. What does it say?", choice);
    expect(detail).toContain("separate layers");
    expect(detail).not.toContain("Export flat");
    updateSource(item.id, { note: "edited evidence" });
    const expired = await askPersonal("And again?", choice);
    expect(expired).not.toContain("separate layers");
    expect(expired).not.toContain("edited evidence");
  });

  test("a second Home answer arriving during planning cannot retarget an ordinal", async () => {
    saveSource({ url: "https://example.org/old", title: "First list title", origin: "manual" });
    await askPersonal("What is saved?", { operation: "list" });
    const blocked = scripted(async () => {
      await askPersonal("A different query", { operation: "search", include: [["title"]] });
      return understanding({ language: "en", capabilityIds: ["knowledge.source"], personalQuery: {
        operation: "detail", scope: "previous", ordinal: 1, activity: "any", kind: "any", combine: "any", include: [], exclude: [],
      } });
    });
    install(blocked);
    const late = await intakeMessage("Tell me about item one", {}, ACTOR);
    expect(late.answer?.text).toContain("unavailable");
    expect(late.answer?.text).not.toContain("First list title");
  });

  test("context hints carry positions without disclosing source titles or notes", async () => {
    saveSource({ title: "Protected title", note: "Private notebook", url: "https://example.org/private", origin: "manual" });
    await askPersonal("my list", { operation: "list" });
    const followup = scripted({ language: "en", capabilityIds: ["knowledge.source"], personalQuery: {
      operation: "detail", scope: "previous", ordinal: 1, activity: "any", kind: "any", combine: "any", include: [], exclude: [],
    } });
    install(followup);
    await intakeMessage("What does the first one say?", { parallel: "client" }, ACTOR);
    const context = followup.calls[0]?.candidates?.find(candidate => candidate.id === "personal-view");
    expect(context?.text).toContain("position");
    expect(context?.text).not.toContain("Protected title");
    expect(context?.text).not.toContain("Private notebook");
    const fresh = await intakeMessage("What about the first?", { fresh: true, parallel: "client" }, ACTOR);
    expect(fresh.answer?.text).not.toContain("Private notebook");
    expect(followup.calls[1]?.candidates?.some(candidate => candidate.id === "personal-view")).toBeFalse();
  });

  test("a structured empty result never leaks a source or claims personal reading", async () => {
    saveSource({ title: "Unrelated textbook", url: "https://example.org/other", origin: "manual" });
    const gap = await askPersonal("Have I saved or read anything about bipolar disorder?", { operation: "history", activity: "read", include: [["bipolar disorder", "双相障碍"]] });
    const count = await askPersonal("how many have I read?", { operation: "count", activity: "read" });
    expect(count).toContain("0 matching records");
    expect(count).not.toContain("textbook");
    expect(gap).not.toContain("textbook");
    expect(gap.toLowerCase()).toContain("bipolar disorder");
  });

  test("Home repairs a recent-saves decision for bilingual personal paper questions", async () => {
    const title = "Cell｜超罕见基因变异与精神疾病风险";
    saveSource({ title, url: "https://example.org/psych", origin: "manual" });
    for (let n = 0; n < 11; n++) saveSource({ title: `Adobe Illustrator 教程 ${n}`, url: `https://example.org/design-${n}`, origin: "manual" });
    for (const [text, capability] of [
      ["Have I read any psychiatry papers?", "knowledge.library"],
      ["Have I read any psychiatric papers?", "knowledge.library.list"],
      ["我看过精神病学相关论文吗？", "knowledge.history"],
      ["Have I read any psychiatry papers?", ""],
    ] as const) {
      install(scripted({ language: text.startsWith("Have") ? "en" : "zh", capabilityIds: capability ? [capability] : [], relation: "followup", personalQuery: { operation: "history", scope: "all", activity: "read", kind: "any", include: [["精神疾病"]], exclude: [], combine: "any", ordinal: null } }));
      const result = await intakeMessage(text, { parallel: "client" }, ACTOR);
      expect(result.task).toBeUndefined();
      expect(result.answer?.text).toContain("超罕见基因变异");
      expect(result.answer?.text).not.toContain("Illustrator");
      expect(result.answer?.text).not.toContain("Recently saved sources:");
      expect(result.answer?.text).not.toMatch(/you (?:have )?read this|你读过这篇/iu);
    }
  });

  test("Home distinguishes zero results, inventory, topic filtering and a numbered follow-up", async () => {
    saveSource({ title: "Illustrator tutorial", url: "https://example.org/tutorial", origin: "manual" });
    saveSource({ title: "UK Biobank cardiac MRI", url: "https://example.org/cardiac", origin: "manual" });
    const missing = await askPersonal("Have I read any bipolar disorder papers?", { operation: "history", include: [["bipolar disorder"]] });
    expect(missing).not.toMatch(/Illustrator|cardiac MRI/i);
    const recent = await askPersonal("What have I saved recently?", { operation: "list" });
    expect(recent).toContain("Illustrator");
    expect(recent).toContain("cardiac MRI");
    const followup = await askPersonal("第二篇讲了什么？", { operation: "detail", scope: "previous", ordinal: 2 });
    expect(followup).toMatch(/Illustrator|cardiac MRI/);
    const filtered = await askPersonal("我收藏过哪些 Illustrator 教程？", { include: [["Illustrator"]] });
    expect(filtered).toContain("Illustrator");
    expect(filtered).not.toContain("cardiac MRI");
  });

  test("a numbered lookup stays inside the filter and external channels cannot open Home's inventory", async () => {
    saveSource({ title: "Illustrator design", url: "https://example.org/design", origin: "manual" });
    saveSource({ title: "UK Biobank data", note: "Compare cohort design", url: "https://example.org/ukb", origin: "manual" });
    const external = await askPersonal("What have I saved recently?", { operation: "list" }, { device: "telegram:customer", scope: "standard" });
    expect(external).not.toMatch(/Illustrator|Biobank/);
    const filtered = await askPersonal("Show saved sources about UK Biobank in my library", { include: [["UK Biobank"]] });
    expect(filtered).toContain("UK Biobank");
    expect(filtered).not.toContain("Illustrator");
    const outside = await askPersonal("show source 2", { operation: "detail", scope: "previous", ordinal: 2 });
    expect(outside).not.toContain("Illustrator");
    const originals = await askPersonal("只看原始论文", { scope: "previous", kind: "original" });
    expect(originals).toContain("0 saved records");
    const review = await askPersonal("What is worth revisiting?", { operation: "reread", scope: "previous", view: 2 });
    expect(review).toContain("UK Biobank");
    expect(review).not.toContain("Illustrator");
  });

  test("a mixed-language Telegram status question chooses the live capability and starts no task", async () => {
    const provider = scripted({
      language: "zh",
      intents: [{ kind: "status", confidence: 0.97 }],
      relation: "new",
      capabilityIds: ["telegram.status"],
      informationNeed: "whether the Telegram bridge is connected right now",
      freshness: "live",
    });
    install(provider);
    const result = await intakeMessage("现在tg那个bot还接着吗，Telegram 还在线吗？", {}, ACTOR);
    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("Telegram");
    expect(liveTasks()).toHaveLength(0);
    const offered = provider.calls[0]!.candidates ?? [];
    expect(offered.some((candidate) => candidate.id === "telegram.status" && candidate.kind === "capability")).toBeTrue();
  });

  test("a follow-up is written into the offered conversation, not into a second task", async () => {
    const target = createTask({ goal: "Plan the Kyoto trip", route: "explore", effort: "quick" });
    const provider = scripted((request) => {
      const current = request.candidates?.find((candidate) => candidate.title?.startsWith("current conversation: "));
      return understanding({
        relation: "correction",
        references: [{ text: "that plan", targetId: current?.id ?? target.id }],
        informationNeed: "add two garden stops to the existing plan",
      });
    });
    install(provider);
    const before = new Set(db().tasks().map((task) => task.id));
    const result = await intakeMessage("再加两个庭园，那个计划", { context: target.id }, ACTOR);
    expect(result.note?.taskId).toBe(target.id);
    expect(result.task).toBeUndefined();
    expect(new Set(db().tasks().map((task) => task.id))).toEqual(before);
    expect(db().notes(target.id)).toHaveLength(1);
  });

  test("an independent question in an article window does not become a note to the reading", async () => {
    const article = createTask({
      goal: "读这篇论文并总结",
      route: "explore",
      effort: "standard",
      meta: {
        articleReading: "1",
        articleSourceId: "lib_article",
        readingPhase: "question",
        articleRequestId: "req-article",
      },
    });
    const provider = scripted({
      relation: "topic-switch",
      informationNeed: "what time it is now",
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    });
    install(provider);
    const result = await intakeMessage("现在几点了？", { context: article.id }, ACTOR);
    expect(result.task?.id).toBeTruthy();
    expect(result.task?.id).not.toBe(article.id);
    expect(result.note).toBeUndefined();
    expect(db().notes(article.id)).toHaveLength(0);
  });

  test("an explicit new conversation cannot be turned into a follow-up by a reference", async () => {
    const context = createTask({ goal: "The conversation on screen", route: "explore", effort: "quick" });
    install(scripted({
      relation: "followup",
      informationNeed: "a deliberately different request",
    }));
    const result = await intakeMessage("一个全新的问题", { context: context.id, fresh: true }, ACTOR);
    expect(result.task?.id).toBeTruthy();
    expect(result.task?.id).not.toBe(context.id);
    expect(result.note).toBeUndefined();
    expect(db().notes(context.id)).toHaveLength(0);
  });

  test("a clarification asks one question and writes no task", async () => {
    const context = createTask({ goal: "An earlier conversation", route: "explore", effort: "quick" });
    const provider = scripted({
      needsClarification: true,
      clarification: "你指的是哪个任务？",
      relation: "ambiguous",
    });
    install(provider);
    const result = await intakeMessage("继续那个", { context: context.id }, ACTOR);
    expect(result.answer?.text).toBe("你指的是哪个任务？");
    expect(result.task).toBeUndefined();
    expect(liveTasks().map((task) => task.id)).toEqual([context.id]);
  });

  test("several read-only capabilities are answered together", async () => {
    const provider = scripted({
      capabilityIds: ["system.status", "task.list"],
      informationNeed: "what is running and which tasks exist",
    });
    install(provider);
    const result = await intakeMessage("现在在跑什么，顺便列出任务", {}, ACTOR);
    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("System status:");
    expect(result.answer?.text).toContain("List tasks:");
    expect(result.answer?.text).not.toContain("semantic-intake");
    expect(liveTasks()).toHaveLength(0);
  });

  test("a conditional request keeps its condition on the task it starts", async () => {
    install(scripted({
      relation: "new",
      conditions: ["only if the Telegram bridge is not connected"],
      informationNeed: "report the Telegram state under that condition",
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    }));
    const result = await intakeMessage("如果 Telegram 没连上，就告诉我原因", {}, ACTOR);
    expect(result.task?.meta.semanticConditions).toContain("not connected");
  });

  test("an unknown capability id is refused before it can run or start a task", async () => {
    install(scripted({ capabilityIds: ["telegram.status", "plugin.missing"] }));
    await expect(intakeMessage("现在怎么样", {}, ACTOR)).rejects.toMatchObject({ reason: "unknown-id", retryable: false });
    expect(liveTasks()).toHaveLength(0);
  });

  test("a fresh conversation is offered no earlier conversation at all", async () => {
    const old = createTask({ goal: "An older conversation", route: "explore", effort: "quick", meta: { actorDevice: ACTOR.device } });
    const provider = scripted({});
    install(provider);
    await intakeMessage("一个全新的问题", { context: old.id, fresh: true }, ACTOR);
    const offered = provider.calls[0]!.candidates ?? [];
    expect(offered.some((candidate) => candidate.kind === "conversation")).toBeFalse();
  });

  for(const scenario of ['read','changed','write','unclear','other-project','unbound','web','file','pinned','down','stale','late-revoke','late-source','late-web','late-pack','status','actual-status','chat','chat-knowledge','chat-unclear','chat-action','chat-partial','chat-offline','chat-recalled','chat-new','chat-foreign','chat-unbound','chat-stale','chat-late'] as const)
    test(`a fresh project follow-up routes conflicts through an independent read-only decision (${scenario})`,async()=>{
      const open=(project?:string)=>(createConversation({type:'talk.create',project},ACTOR) as {conversation:{id:string}}).conversation.id;
      const first=open('研讨会');
      const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
      install(scripted({execution}));
      const initial=await intakeMessage('原始人数为 85。',{conversationId:first,fresh:true},ACTOR);
      attachTurn(first,initial,ACTOR);
      const original=initial.task!.id;
      db().patchTask(original,{status:'done',result:'收到。'});
      const chat=scenario.startsWith('chat');
      const id=open(scenario==='unbound'||scenario==='chat-unbound'?undefined:scenario==='other-project'||scenario==='chat-foreign'?'另一项研究':'研讨会');
      const status=scenario==='status' || scenario==='actual-status';
      const text=scenario==='write'?'继续项目，发邮件。':scenario==='actual-status'?'上一项任务在执行吗？':'继续研讨会，原始人数的两倍是多少？';
      const opts={conversationId:id,fresh:true,...(scenario==='pinned'?{route:'operate' as const}:{})};
      let checks=0;
      install({id:'project-followup',async run({request}){
        if(request.operation==='understand')return {output:understanding({relation:scenario==='chat-new'?'new':'followup',intents:[{kind:'request',confidence:1}],
          ...(status?{capabilityIds:['task.status'],freshness:'recent' as const,intents:[{kind:'status' as const,confidence:1}]}:{}),
          execution:chat?{...execution,knowledgeOnly:scenario==='chat-knowledge'}:status?execution:{...execution,chat:false,route:'operate',effort:'standard',web:scenario==='web'},
          talkNeeds:{needsMaterial:false,refersToFile:scenario==='file',wantsImage:false,plugin:false,memory:false,recallEarlierConversation:scenario==='chat-recalled',conferenceSchedule:false}})};
        if(request.operation==='extract' && request.requestId.includes(':project-reply')){
          expect(request.text).not.toContain('85');checks++;
          if(scenario==='down'||scenario==='chat-offline')throw Error('unavailable');
          if(scenario==='stale'||scenario==='chat-stale')db().patchTask(original,{status:'cancelled'});
          return {output:{values:{use:['write','actual-status','chat-action'].includes(scenario)?'action':scenario.endsWith('unclear')?'unclear':'answer',source:scenario==='changed'||scenario==='chat-partial'?'继续':text}}};
        }
        throw Error('unexpected semantic operation');
      }});
      const plan=await planMessage(text,opts,ACTOR);
      expect(checks).toBe(['unbound','other-project','web','file','pinned','chat-recalled','chat-new','chat-foreign','chat-unbound'].includes(scenario)?0:1);
      if(scenario.startsWith('late-')||scenario==='chat-late'){
        expect(plan.projectReply).toBeTruthy();
        if(scenario==='chat-late')db().patchTask(original,{status:'cancelled'});
        if(scenario==='late-revoke')db().patchTask(original,{meta:{...db().task(original)!.meta,grantRev:'2'}});
        if(scenario==='late-source')db().patchTask(original,{status:'cancelled'});
        if(scenario==='late-web')plan.execution.web=true;
        if(scenario==='late-pack')plan.packs=[{id:'untrusted',version:'1',skills:[]}];
        expect(()=>intake(text,{...opts,semantic:plan},ACTOR)).toThrow();
      }else if(['read','status','chat','chat-knowledge','chat-recalled'].includes(scenario)){
        expect(plan.capabilityReply).toBeUndefined();
        expect(plan).toMatchObject({action:'chat',targetTaskId:null,execution:{route:'explore',chat:true,web:false,research:false}});
        const out=intake(text,{...opts,semantic:plan},ACTOR);attachTurn(id,out,ACTOR);
        expect(out.task).toMatchObject({role:'chat',trust:'read',meta:{project:'研讨会'}});
        expect(JSON.parse(out.task!.meta.openingNeeds!).needs.recallEarlierConversation).toBeTrue();
        expect(out.task!.id).not.toBe(original);
        expect(out.task!.meta.semanticKnowledgeOnly).toBe('1');
      }else if(chat){
        expect(plan.projectReply).toBeUndefined();
        expect(plan.understanding.talkNeeds?.recallEarlierConversation).toBeFalse();
        if(scenario==='chat-offline'||scenario==='chat-unclear'||scenario==='chat-new'){
          const out=intake(text,{...opts,semantic:plan},ACTOR);
          expect(out.task!.meta.semanticKnowledgeOnly).toBe('1');
          expect(JSON.parse(out.task!.meta.openingNeeds!).needs.recallEarlierConversation).toBeFalse();
        }
      }else {
        expect(plan.action).not.toBe('chat');
        if(scenario==='actual-status')expect(plan.capabilityReply).not.toContain(plan.ownerTaskId);
      }
      expect(db().notes(original)).toHaveLength(0);
      expect(db().ledgerRows(original).some(e=>e.action==='memory.commit')).toBeFalse();
    });

  for(const scenario of ['lookup','new','new-unclear','new-overview','new-memory','new-material','new-subject','new-foreign','new-store','new-overlap','new-words','unclear','other','change','mixed','file','memory','partial','unbound','unavailable','late-project','late-input','late-web','late-limit'] as const)
    test(`a project record question can be answered within the selected scope (${scenario})`,async()=>{
      const {conversation:{id}}=createConversation({type:'talk.create',...(scenario==='unbound'?{}:{project:'场地'})},ACTOR) as {conversation:{id:string}};
      const stored=['memory','new-memory','new-subject','new-foreign','new-store','new-overlap','new-words'].includes(scenario);
      const text=scenario==='new-foreign'?'切换到北馆项目查询活动的空位数。':scenario==='new-store'?'请保存另一场活动的空位数。':'另一场活动的空位数有记录吗？',opts={conversationId:id,fresh:true};
      let probes=0;
      install({id:'project-lookup',async run({request}){
        if(request.operation==='understand')return {output:understanding({relation:scenario.startsWith('new')?'new':'ambiguous',needsClarification:true,clarification:'哪个项目？',
          ...(scenario==='change'?{correctionScope:'unclear' as const}:{}),
          ...(scenario==='mixed'?{intents:[{kind:'question' as const,confidence:1},{kind:'command' as const,confidence:.8}]}:{}),
          execution:{route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true,knowledgeOnly:true},
          ...(scenario==='new-store'?{intents:[{kind:'request' as const,confidence:1}],memoryOnly:true}:{}),
          talkNeeds:{needsMaterial:scenario==='new-material',refersToFile:scenario==='file',wantsImage:false,plugin:false,memory:stored,recallEarlierConversation:true,conferenceSchedule:false,
            ...(scenario==='new-overview'?{projectOverview:text}:{})}})};
        if(request.operation==='extract' && request.requestId.includes(':project-reply:')){
          probes++;expect(JSON.parse(request.text).message).toBe(text);
          if(scenario==='unavailable')throw Error('offline');
          const spans=scenario==='memory'?{}:{subject:scenario==='new-subject'?'不存在的目标':scenario==='new-overlap'?text:'另一场活动的空位数',
            existence:scenario==='new-words'?'是否已登记':'有记录吗'};
          return {output:{values:{use:scenario.endsWith('unclear')?'unclear':['other','new-foreign'].includes(scenario)?'action':'lookup',source:scenario==='partial'?'空位数':text,
            ...((stored||scenario==='new-material')?spans:{})}}};
        }
        throw Error('unexpected operation');
      }});
      const plan=await planMessage(text,opts,ACTOR);
      expect(probes).toBe(['change','mixed','file','new-store','unbound'].includes(scenario)?0:1);
      const accepted=['lookup','new','new-overview','new-memory','new-material'].includes(scenario);
      if(accepted||scenario.startsWith('late-')){
        expect(plan.understanding.talkNeeds?.projectOverview).toBeUndefined();
        expect(plan.understanding.talkNeeds?.needsMaterial).toBeFalse();
        expect(plan.understanding.memory).toBeFalsy();
        expect(plan).toMatchObject({action:'chat',execution:{knowledgeOnly:true,chat:true,web:false},understanding:{needsClarification:false,relation:'followup'}});
        expect(plan.projectReply).toBeTruthy();
        if(scenario==='late-project')db().db.run('UPDATE conversation_project SET project=? WHERE conversation_id=?',['其他',id]);
        if(scenario==='late-input')db().db.run('UPDATE conversations SET revision=revision+1 WHERE id=?',[id]);
        if(scenario==='late-web')plan.execution.web=true;
        if(scenario==='late-limit')plan.execution.knowledgeOnly=false;
        if(accepted){
          const out=intake(text,{...opts,semantic:plan},ACTOR);
          expect(out.task).toMatchObject({role:'chat',trust:'read',meta:{project:'场地',semanticKnowledgeOnly:'1'}});
          expect(out.answer).toBeUndefined();
        }else expect(()=>intake(text,{...opts,semantic:plan},ACTOR)).toThrow();
      }else expect(plan.action).toBe('clarify');
    });

  for(const scenario of ['future','edit','partial','unclear','late','declared','other','failure'])test(`a new baseline with a future correction rule is not a request to edit a prior answer (${scenario})`,async()=>{
    const id=(createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}}).conversation.id;
    const text='样本第一项为年龄，第二项为身高，身高为 171。以后更正时以最后一次为准。';
    const opts={conversationId:id,fresh:true};let checks=0;
    install({id:'opening',async run({request}){
      if(request.operation==='understand')return {output:understanding({relation:'correction',correctionScope:'conversation',
        intents:[{kind:'correction',confidence:.85},{kind:'share',confidence:.7}],
        conditions:['initial measurement','future rule'],needsClarification:scenario==='declared',clarification:scenario==='declared'?'改哪条？':null,
        execution:{route:'explore',effort:'quick',shape:'single',web:scenario==='other',research:false,chat:true},
        talkNeeds:{plugin:false,memory:false,needsMaterial:false,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false}})};
      if(request.operation==='extract' && request.requestId.includes(':opening-rule')){
        checks++;
        if(scenario==='failure')throw Error('unavailable');
        if(scenario==='late')db().db.query('UPDATE conversations SET revision=revision+1 WHERE id=?').run(id);
        return {output:{values:{use:scenario==='edit'?'change':scenario==='unclear'?'unclear':'baseline',
          baseline:'样本第一项为年龄，第二项为身高，身高为 171。',future:scenario==='partial'?'以后':'以后更正时以最后一次为准。'}}};
      }
      throw Error('unexpected operation');
    }});
    const plan=await planMessage(text,opts,ACTOR);
    expect(checks).toBe(['declared','other'].includes(scenario)?0:1);
    expect(plan.action).toBe(scenario==='future'?'chat':'clarify');
    expect(plan.targetTaskId).toBeNull();
    expect(plan.understanding.memory).toBeFalsy();
    if(scenario==='future'){
      expect(plan.understanding.relation).toBe('new');
      expect(plan.understanding.correctionScope).toBeUndefined();
      expect(plan.understanding.intents.map(i=>i.kind)).toEqual(['share']);
    }
  });

  test('a project opening tells the decision which scope was chosen without giving it another record or a reference target',async()=>{
    const c=createConversation({type:'talk.create',project:'讲座项目'},ACTOR) as {conversation:{id:string}};
    createTask({goal:'另一项研究的个人数值',route:'explore',effort:'quick',role:'chat',meta:{project:'讲座项目',actorDevice:ACTOR.device}});
    const provider=scripted({});install(provider);
    await planMessage('这组数据有记录吗？',{conversationId:c.conversation.id,fresh:true},ACTOR);
    const opening=provider.calls.find(call=>call.operation==='understand')!;
    const context=opening.candidates?.find(x=>x.id==='selected-project');
    expect(context?.kind).toBe('context');
    expect(JSON.parse(context!.text!)).toEqual({project:'讲座项目',newConversation:true});
    expect(opening.conversationTargets?.codes).not.toContain('selected-project');
    expect(JSON.stringify(opening)).not.toContain('另一项研究的个人数值');
  });

  for(const capability of ['task.list','system.status','task.status'])test(`project capabilities cannot read other projects or report the intake envelope (${capability})`,async()=>{
    const c=createConversation({type:'talk.create',project:'北组'},ACTOR) as {conversation:{id:string}};
    const other=createTask({goal:'其他项目的私有草稿',title:'私有草稿',route:'explore',role:'chat',effort:'quick',meta:{project:'南组',actorDevice:ACTOR.device}});
    const local=createTask({goal:'本项目整理',title:'本项目整理',route:'explore',role:'chat',effort:'quick',meta:{project:'北组',actorDevice:ACTOR.device}});
    install(scripted({capabilityIds:[capability],intents:[{kind:'status',confidence:1}]}));
    const plan=await planMessage('现在的任务呢？',{fresh:true,conversationId:c.conversation.id},ACTOR);
    expect(plan.capabilityReply).not.toContain(other.id);
    expect(plan.capabilityReply).not.toContain('私有草稿');
    expect(plan.capabilityReply).not.toContain(plan.ownerTaskId);
    if(capability!=='task.status')expect(plan.capabilityReply).toContain(local.id);
  });

  test("a project conversation is not offered a task from another project", async () => {
    const context = createTask({ goal: "Alpha project note", route: "explore", effort: "quick", meta: { project: "alpha", actorDevice: "d_phone" } });
    const other = createTask({ goal: "Beta project secret", route: "explore", effort: "quick", meta: { project: "beta", actorDevice: "d_phone" } });
    const same = createTask({ goal: "Alpha methods", route: "explore", effort: "quick", meta: { project: "alpha", actorDevice: "d_other" } });
    const provider = scripted({});
    install(provider);
    await intakeMessage("继续这个项目", { context: context.id }, { device: "d_phone", scope: "standard" });
    const ids = (provider.calls[0]!.candidates ?? []).map((candidate) => candidate.id);
    expect(ids).toContain(same.id);
    expect(ids).not.toContain(other.id);
  });

  test("an external chat cannot see or write another external chat's conversation", async () => {
    const other = createTask({ goal: "Another customer's private conversation", route: "explore", effort: "quick", meta: { actorDevice: "telegram:111" } });
    const provider = scripted({
      relation: "followup",
      references: [{ text: "that conversation", targetId: other.id }],
      informationNeed: "continue it",
    });
    install(provider);
    await expect(intakeMessage("继续那个", {}, { device: "telegram:222", scope: "standard" })).rejects.toMatchObject({ reason: "unknown-id" });
    expect(db().notes(other.id)).toHaveLength(0);
    expect(provider.calls[0]!.candidates?.some((candidate) => candidate.id === other.id)).toBeFalse();
  });

  test("an explicit task from another external chat is refused before a model call", async () => {
    const other = createTask({ goal: "Another customer's task", route: "explore", effort: "quick", meta: { actorDevice: "telegram:111" } });
    const provider = scripted({});
    install(provider);
    await expect(intakeMessage("继续", { taskId: other.id }, { device: "telegram:222", scope: "standard" })).rejects.toThrow("different channel");
    expect(provider.calls).toHaveLength(0);
    expect(db().notes(other.id)).toHaveLength(0);
  });

  test("an authorized app device can continue a conversation from another paired device", async () => {
    const target = createTask({ goal: "A conversation started on the desktop", route: "explore", effort: "quick", meta: { actorDevice: "d_desktop" } });
    install(scripted({
      relation: "followup",
      references: [{ text: "that conversation", targetId: target.id }],
      informationNeed: "continue it from the phone",
    }));
    const result = await intakeMessage("继续那个", { context: target.id }, { device: "d_phone", scope: "standard" });
    expect(result.note?.taskId).toBe(target.id);
  });

  test("a capability answer never drops an attached image", async () => {
    const png = new Uint8Array(40);
    png.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    png.set([73, 72, 68, 82], 12);
    const image = await uploadAttachment(new Request("http://test.local/", {
      method: "POST",
      headers: { "content-type": "image/png", "x-vicbot-name": "screen.png" },
      body: png,
    }), { device: ACTOR.device });
    install(scripted({
      capabilityIds: ["telegram.status"],
      informationNeed: "what Telegram state the image is about",
    }));
    const result = await intakeMessage("这张图里是什么，顺便看下 TG 状态", { attachments: [image.id] }, ACTOR);
    expect(result.task?.id).toBeTruthy();
    expect(result.answer?.text).toContain("Telegram");
    expect(result.row?.attachments?.map((file) => file.id)).toContain(image.id);
    expect(db().attachmentsByIds([image.id])[0]?.taskId).toBe(result.task!.id);
  });

  const routedUploads = ['operate','edit-file','no-evidence','command','different-device','changed-scope','unavailable-operation'] as const;
  for (const scenario of ['replace','turn','missing','stale','swapped','unclear','build','scope','immediate','review','recognize-current','recognize-projected','other','unavailable',...routedUploads] as const) test(`reading a replacement upload in Talk (${scenario})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const image=async(version:number)=>{
      const bytes=new Uint8Array(40);bytes.set([137,80,78,71,13,10,26,10]);bytes.set([73,72,68,82],12);bytes[39]=version;
      return uploadAttachment(new Request('http://test.local/',{method:'POST',headers:{'content-type':'image/png','x-vicbot-name':'same.png'},body:bytes}),ACTOR);
    };
    const first=await image(1),second=await image(2);
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    install(scripted({execution,intents:[{kind:'request',confidence:1}]}));
    const opened=await intakeMessage('按图报告退款总数。',{conversationId:c.id,fresh:true,attachments:[first.id]},ACTOR);
    attachTurn(c.id,opened,ACTOR);
    const id=opened.task!.id;
    const finish=(file:string,text:string)=>db().finishAttachment(file,{status:'ready',text,textChars:text.length,pages:null,error:null,textTruncated:false});
    finish(first.id,'原始图文');db().patchTask(id,{status:'done',result:'旧结论'});
    const key=()=>sessionGrantKey(db().task(id)!,grantForTask(db().task(id)!),{harness:'pi',model:null});
    const before=key();
    const opts={context:id,conversationId:c.id,attachments:[second.id]};
    const routed=routedUploads.some(name=>name===scenario);
    const nowOnly=scenario==='immediate'||scenario==='review'||scenario==='recognize-current'||scenario==='recognize-projected'||routed;
    const text=scenario==='edit-file'?'把新图覆盖到原文件并保存。':scenario==='other'?'比较两版。':nowOnly?'只用刚上传的图回答。':scenario==='turn'?'仅这次回答以新图替换旧图。':'换成刚上传的版本，之后按新图答。';
    if(scenario==='different-device')db().patchTask(id,{meta:{...db().task(id)!.meta,actorDevice:'d_desktop'}});
    let imageReviews=0;
    const scope=scenario==='turn'?'turn':'conversation';
    install({id:'image-scope',async run({request}){
      if(request.operation==='understand' && routed)return {output:understanding({
        relation:'followup',intents:[{kind:scenario==='command'?'command':'request',confidence:0.98}],
        execution:{...execution,chat:false,route:'operate'},
        talkNeeds:{needsMaterial:true,refersToFile:true,wantsImage:false,plugin:false,memory:false,recallEarlierConversation:false,conferenceSchedule:false}})};
      if(request.operation==='understand' && (scenario==='recognize-current'||scenario==='recognize-projected')) {
        const current=request.candidates?.find(c=>c.current && c.kind==='post');
        const conversation=request.candidates?.find(c=>c.kind==='conversation' && c.id!==id);
        const projected=scenario==='recognize-projected';
        if(projected)expect(conversation).toBeDefined();
        expect(current).toBeDefined();
        return {output:understanding({intents:[{kind:'request',confidence:1}],relation:'followup',execution,
          ...(projected ? {references:[{text:'刚上传的图',targetId:conversation!.id}]} : {correctionScope:'conversation' as const}),
          conversationRequest:{action:'recognize-images',target:current!.id},
          talkNeeds:{needsMaterial:true,refersToFile:!projected,wantsImage:true,plugin:false,memory:false,recallEarlierConversation:false,conferenceSchedule:false}})};
      }
      if(request.operation==='understand')return {output:understanding({intents:[{kind:'request',confidence:1}],relation:scenario==='other'?'followup':'correction',
        correctionScope:scenario==='other'?undefined:scenario==='review'?'unclear':scope,
        ...(scenario==='review'?{needsClarification:true,clarification:'需要替换哪张图？'}:{}),
        execution:{...execution,route:scenario==='other'?'explore':scenario==='review'?'operate':'build',chat:scenario!=='build'&&scenario!=='review'},
        talkNeeds:{needsMaterial:true,refersToFile:true,wantsImage:false,plugin:false,memory:false,recallEarlierConversation:false,conferenceSchedule:false}})};
      if(request.operation==='extract' && request.requestId.includes(':image-use:')){
        ++imageReviews;
        expect(request.text).not.toContain('原始图文');
        if(scenario==='unavailable'||scenario==='unavailable-operation')throw Error('offline');
        if(scenario==='edit-file')return {output:{values:{use:'other'}}};
        return {output:{values:{use:scenario==='unclear'?'unclear':scenario==='other'?'other':'replace',
          scope:scenario==='scope'||nowOnly?'turn':scope,source:text,...(nowOnly&&scenario!=='no-evidence'?{immediate:'只用刚上传的图'}:{})}}};
      }
      return {output:{values:{duration:scope,source:text,localOnly:false}}};
    }});
    if(scenario==='unavailable'||scenario==='unavailable-operation') {
      await expect(planMessage(text,opts,ACTOR)).rejects.toThrow('语义服务暂时不可用');
      expect(db().notes(id)).toHaveLength(0);expect(db().storedAttachment(second.id)?.taskId).toBeNull();return;
    }
    const plan=await planMessage(text,opts,ACTOR);
    if(scenario==='recognize-projected')expect(imageReviews).toBe(1);
    if(routed)expect(imageReviews).toBe(scenario==='command'||scenario==='different-device'?0:1);
    if(scenario==='changed-scope')db().patchTask(id,{meta:{...db().task(id)!.meta,actorScope:'standard'}});
    if(scenario==='stale')finish(first.id,'原图重新识别');
    if(scenario==='swapped')opts.attachments=[(await image(3)).id];
    const apply=()=>intake(text,{...opts,semantic:plan},ACTOR);
    if(scenario==='edit-file')expect(plan.execution.route).toBe('operate');
    if(['stale','swapped','unclear','scope','build','edit-file','no-evidence','command','different-device','changed-scope'].includes(scenario)) {
      expect(apply).toThrow();expect(db().notes(id)).toHaveLength(0);
      expect(db().storedAttachment(opts.attachments[0]!)?.taskId).toBeNull();
      expect(promptsForTurn(id).manifest.map(a=>a.id)).toEqual([first.id]);return;
    }
    const accepted=apply();attachTurn(c.id,accepted,ACTOR);
    expect(accepted.note?.taskId).toBe(id);expect(liveTasks()).toHaveLength(1);
    expect(db().task(id)).toMatchObject({role:'chat',route:'explore',trust:'read'});
    if(scenario==='other') {
      expect(promptsForTurn(id).manifest).toHaveLength(2);return;
    }
    expect(accepted.note?.imageReplacement).toEqual({previous:first.id,current:second.id});
    expect(promptsForTurn(id).excerpts).toHaveLength(0);
    if(scenario!=='missing')finish(second.id,'新版图文');
    expect(promptsForTurn(id).excerpts.map(a=>a.excerpt)).toEqual(scenario==='missing'?[]:['新版图文']);
    expect(effectiveConversation(db().task(id)!)?.files.map(a=>a.id)).toEqual([second.id]);
    const after=key();expect(after).not.toBe(before);
    expect(db().storedAttachment(first.id)?.text).toBe('原始图文');
    db().addThread({author:'person',kind:'say',taskId:id,text:'再确认一次。',pointer:`task:${id}`,cardId:null,delivery:'sent'});
    const transient=scenario==='turn'||nowOnly;
    expect(promptsForTurn(id).manifest.map(a=>a.id)).toEqual([transient?first.id:second.id]);
    if(transient)expect(key()).not.toBe(after);
  });

  test("the HTTP preflight and the channel entry refuse the same bad attachment before the model", async () => {
    const provider = scripted({});
    install(provider);
    await expect(planMessage("看一下附件", { attachments: ["att_missing"] }, ACTOR)).rejects.toThrow("unknown attachment");
    await expect(intakeMessage("看一下附件", { attachments: ["att_missing"] }, ACTOR)).rejects.toThrow("unknown attachment");
    expect(provider.calls).toHaveLength(0);
  });

  test("two concurrent channel deliveries with one client id share one decision and one task", async () => {
    const provider = scripted({}, 30);
    install(provider);
    const [first, second] = await Promise.all([
      intakeMessage("并发同一条消息", { clientMsgId: "m-concurrent" }, ACTOR),
      intakeMessage("并发同一条消息", { clientMsgId: "m-concurrent" }, ACTOR),
    ]);
    expect(first.task?.id).toBeTruthy();
    expect(second.task?.id).toBe(first.task?.id);
    expect(provider.calls).toHaveLength(1);
  });

  test("a completed channel delivery with the same client id replays without a second decision", async () => {
    const provider = scripted({});
    install(provider);
    const first = await intakeMessage("已经完成的消息", { clientMsgId: "m-done" }, ACTOR);
    const second = await intakeMessage("已经完成的消息", { clientMsgId: "m-done" }, ACTOR);
    expect(second.task?.id).toBe(first.task?.id);
    expect(provider.calls).toHaveLength(1);
  });

  test("a client id reused with different words conflicts before a second model call", async () => {
    const provider = scripted({}, 30);
    install(provider);
    const first = intakeMessage("第一条", { clientMsgId: "m-conflict" }, ACTOR);
    await Bun.sleep(5);
    await expect(intakeMessage("第二条", { clientMsgId: "m-conflict" }, ACTOR)).rejects.toThrow("different message");
    await first;
    expect(provider.calls).toHaveLength(1);
  });

  test("a client message id cannot replay another external device's task", async () => {
    install(scripted({ intents: [{ kind: "request", confidence: 0.9 }] }));
    const first = await intakeMessage("第一条", { clientMsgId: "shared-id" }, { device: "telegram:111", scope: "standard" });
    expect(first.task?.id).toBeTruthy();
    await expect(intakeMessage("第一条", { clientMsgId: "shared-id" }, { device: "telegram:222", scope: "standard" })).rejects.toThrow("different device");
  });

  test('Host material fields are reused together or left for the ordinary probes', async () => {
    const execution = { route: 'explore', effort: 'quick', shape: 'single', web: false, research: false, chat: true } as const;
    const needs = {plugin:true,memory:true,needsMaterial:true,refersToFile:true,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:true};
    for (const [i,fields] of [needs,undefined,{...needs,needsMaterial:false},{...needs,memory:undefined}].entries()) {
      install(scripted({execution,talkNeeds:fields as SemanticUnderstanding['talkNeeds']}));
      const response = await intakeMessage(`聊聊交通 ${i}`, {fresh:true}, ACTOR);
      expect(response.task?.role).toBe('chat');
      const stored = response.task?.meta.openingNeeds;
      expect(stored && JSON.parse(stored).needs).toEqual(i===0 ? needs : undefined);
    }
  });

  test('only the grounded semantic reading can request a note method at opening',async()=>{
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true,knowledgeOnly:true} as const;
    const fields={plugin:false,memory:true,needsMaterial:true,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:true};
    const source='在一段本地脚本内查笔记并算完';
    for(const [text,method,expected] of [
      ['查项目记录，'+source+'。',{noteMethod:'singleScript',noteMethodSource:source},'singleScript'],
      ['直接读笔记。',{noteMethod:'direct',noteMethodSource:'直接读笔记'},'direct'],
      ['仅解释 tools.memory_search 和 codemode，不用执行。',{},undefined],
      ['查项目记录。',{noteMethod:'singleScript',noteMethodSource:source},undefined],
    ] as const){
      const {conversation:c}=createConversation({type:'talk.create',project:'隔离项目'},ACTOR) as {conversation:{id:string}};
      install(scripted({execution,relation:'new',talkNeeds:{...fields,...method}}));
      const result=await intakeMessage(text,{fresh:true,conversationId:c.id},ACTOR);
      expect(result.task?.meta.openingNoteLookup).toBeUndefined();
      const stored=JSON.parse(result.task!.meta.openingNeeds!);
      expect(stored.needs.noteMethod).toBe(expected);
      expect(stored.needs.noteMethodSource).toBeUndefined();
    }
  });

  test('the Host resolves a requested note method independently of tool mentions',async()=>{
    for (const explicit of [true,false]) {
      const {conversation:c}=createConversation({type:'talk.create',project:'隔离项目'},ACTOR) as {conversation:{id:string}};
      const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true,knowledgeOnly:true} as const;
      const source='直接读取项目笔记';
      const talkNeeds={plugin:false,memory:true,needsMaterial:true,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:true,
        ...(explicit?{noteMethod:'direct' as const,noteMethodSource:source}:{})};
      install(scripted({execution,talkNeeds,relation:'new',entities:explicit?[]:[{type:'tool',text:'memory_search'}],capabilityIds:['knowledge.library.search']}));
      const plan=await planMessage(explicit?source+'并算总数。':'在资料库查 memory_search 的说明。',{fresh:true,conversationId:c.id},ACTOR);
      expect(plan.capabilityIds).toEqual(explicit?[]:['knowledge.library.search']);
    }
  });

  test('an explicit read-only note tool is not replaced by a Library summary',async()=>{
    const {conversation:c}=createConversation({type:'talk.create',project:'资料项目'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true,knowledgeOnly:true} as const;
    const talkNeeds={plugin:true,memory:true,needsMaterial:false,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    install(scripted({execution,talkNeeds,relation:'new',entities:[{type:'tool',text:'memory_search'}],capabilityIds:['knowledge.library.search']}));
    const plan=await planMessage('用 memory_search 查笔记《历史清单》，用 codemode 算总量。',{fresh:true,conversationId:c.id},ACTOR);
    expect(plan.action).toBe('chat');
    expect(plan.capabilityIds).toEqual([]);
    expect(plan.understanding.talkNeeds?.recallEarlierConversation).toBeFalse();
  });

  for (const clarify of [true,false]) test(`an absent opening attachment never triggers workspace inventory (${clarify})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'standard',shape:'single',web:false,research:false,chat:true,knowledgeOnly:true} as const;
    const talkNeeds={plugin:false,memory:false,needsMaterial:true,refersToFile:true,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    install(scripted({execution,talkNeeds,relation:'new',needsClarification:clarify,clarification:clarify?'请补充原表。':null,capabilityIds:['workspace.files']}));
    const first=await intakeMessage('按我刚附上的清单计算余量。',{fresh:true,conversationId:c.id},ACTOR);attachTurn(c.id,first,ACTOR);
    expect(first.answer?.kind).toBe('card');
    expect(db().task(first.task!.id)?.status).toBe('waiting_input');
    expect(db().claimInbox(first.task!.id)).toHaveLength(0);
  });

  test('a missing upload clarification owns an answerable local Talk without starting work or converting it',async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    const needs={plugin:false,memory:false,needsMaterial:true,refersToFile:true,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    const opts={fresh:true,conversationId:c.id,clientMsgId:'missing-original'};
    const question='按刚才的附件计算有效反馈数。';
    install(scripted({execution,talkNeeds:needs,relation:'followup',needsClarification:true,clarification:'没有收到附件，请补充原表。'}));
    const first=await intakeMessage(question,opts,ACTOR);attachTurn(c.id,first,ACTOR);
    expect(first.task?.role).toBe('chat');
    const id=first.task!.id;
    expect(first.answer).toMatchObject({kind:'card',conversationId:c.id,taskId:id});
    expect(first.answer?.cardId).toBe(db().cards({taskId:id,open:true})[0]!.id);
    expect(db().task(id)?.status).toBe('waiting_input');
    expect(db().claimInbox(id)).toHaveLength(0);
    expect(db().cards({taskId:id,open:true}).map(c=>c.body)).toEqual(['没有收到附件，请补充原表。']);
    expect(db().db.query('SELECT kind,task_id,execution_id FROM conversations WHERE id=?').get(c.id)).toEqual({kind:'standalone',task_id:null,execution_id:id});
    await intakeMessage(question,opts,ACTOR);
    expect(db().cards({taskId:id,open:true})).toHaveLength(1);
    install(scripted({execution,talkNeeds:{...needs,refersToFile:false},relation:'followup'}));
    const next=await intakeMessage('补上表中原文，回收 120 份，无效 6 份。',{taskId:id,context:id,conversationId:c.id},ACTOR);
    expect(next.row?.taskId).toBe(id);
    const previous=harnesses();
    const manifest=parseManifest({id:'missing-test',name:'test',protocol:'1.0',entry:{kind:'stdio',cmd:['true']},probe:[],routes:['explore'],roles:['worker'],serves:[]});
    let prompt='';
    const worker:Installed={manifest,available:true,version:'test',problem:null,adapter:{manifest,spawn(spec){
      prompt=spec.prompt;
      async function* events(){
        yield {kind:'text' as const,text:'114 份\n<verdict>{"decision":"pass","reason":"calculated"}</verdict>'};
        yield {kind:'exit' as const,code:0};
      }
      return {events:events(),sessionId:()=>null,kill:()=>{}};
    }}};
    try {
      seedTemplates();setHarnesses([worker]);setSemanticServiceForTest(semanticTestService());
      const batch=db().claimInbox(id);expect(batch.map(x=>x.kind)).toEqual(['note']);
      await wake(id,batch);db().finishInbox(batch.map(x=>x.id));
      expect(prompt).toContain('回收 120 份');expect(db().task(id)?.status).toBe('done');
      expect(db().cards({taskId:id,open:true})).toHaveLength(0);
    } finally {setHarnesses(previous);}
    expect(db().threadFor([id],10).filter(x=>x.author==='person').map(x=>x.text)).toEqual([question,'补上表中原文，回收 120 份，无效 6 份。']);
    expect(liveTasks()).toHaveLength(1);
  });

  for(const scenario of ['clarify','unparsed-image','recognize-current','recognize-other','workspace-hint','workspace-request','uncertain','changed-file','expired-card','scope-conflict'] as const)test(`a follow-up upload after a missing-file card keeps its destination (${scenario})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    const talkNeeds={plugin:false,memory:false,needsMaterial:true,refersToFile:true,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    const missing={execution,talkNeeds,relation:'followup',needsClarification:true,clarification:'没有附件，请上传原件。'} as const;
    install(scripted(missing));
    const first=await intakeMessage('从截图读出需要的金额。',{fresh:true,conversationId:c.id},ACTOR);attachTurn(c.id,first,ACTOR);
    const id=first.task!.id;
    const png=new Uint8Array(40);png.set([137,80,78,71,13,10,26,10]);png.set([73,72,68,82],12);
    const file=await uploadAttachment(new Request('http://test.local/',{method:'POST',headers:{'content-type':'image/png','x-vicbot-name':'receipt.png'},body:png}),ACTOR);
    const text='材料补在这里。',opts={context:id,conversationId:c.id,attachments:[file.id]};
    const conflict=scenario==='scope-conflict';
    let checks=0;
    if(conflict || scenario==='clarify')install(scripted({...missing,...(conflict ? {relation:'correction',correctionScope:'unclear'} as const : {})}));
    else install({id:'upload-purpose',async run({request}){
      if(request.operation==='understand' && scenario.startsWith('recognize-')) {
        const target=request.candidates?.find(c=>c.current && c.kind==='conversation');
        expect(target).toBeDefined();
        return {output:understanding({execution,relation:'followup',talkNeeds:{...talkNeeds,refersToFile:false},
          conversationRequest:{action:'recognize-images',target:target!.id}})};
      }
      if(request.operation==='understand')return {output:understanding(scenario==='unparsed-image'
        ? {...missing,talkNeeds:{...talkNeeds,refersToFile:false}} : {execution,talkNeeds,relation:'followup',capabilityIds:['workspace.files']})};
      if(request.operation!=='extract')throw Error('unexpected operation');
      checks++;expect(request.text).not.toContain('receipt.png');
      return {output:{values:{use:scenario==='workspace-request'||scenario==='recognize-other'?'other':'supplement',source:scenario==='uncertain'?'不同的内容':text}}};
    }});
    const plan=await planMessage(text,opts,ACTOR);
    const apply=()=>db().db.transaction(()=>attachTurn(c.id,intake(text,{...opts,semantic:plan},ACTOR),ACTOR)).immediate();
    expect(checks).toBe(conflict || scenario==='clarify'?0:1);
    expect(plan.capabilityIds).toEqual([]);expect(plan.capabilityReply).toBeUndefined();
    if(scenario==='changed-file') {
      const replacement=await uploadAttachment(new Request('http://test.local/',{method:'POST',headers:{'content-type':'image/png','x-vicbot-name':'second.png'},body:png}),ACTOR);
      opts.attachments=[replacement.id];
    }
    if(scenario==='expired-card')db().db.query('delete from cards where task_id=?').run(id);
    if(scenario!=='clarify' && scenario!=='workspace-hint' && scenario!=='unparsed-image' && scenario!=='recognize-current') {
      expect(apply).toThrow();expect(db().storedAttachment(file.id)?.taskId).toBeNull();
      expect(db().notes(id)).toHaveLength(0);expect(liveTasks()).toHaveLength(1);
      expect(db().task(id)?.status).toBe('waiting_input');
    } else {
      const sent=apply();expect(sent.row?.taskId).toBe(id);expect(sent.note?.taskId).toBe(id);
      expect(db().storedAttachment(file.id)?.taskId).toBe(id);expect(db().notes(id)).toHaveLength(1);
      expect(db().db.query('SELECT kind,execution_id FROM conversations WHERE id=?').get(c.id)).toEqual({kind:'standalone',execution_id:id});
      expect(liveTasks()).toHaveLength(1);
    }
  });

  for (const sent of [true,false])test(`a claimed table needs a verified source before a count-only answer (sent claim ${sent})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const text=sent?'从刚发的登记表中报到场人数。':'依据本条登记表，到场 17 人，报到场人数。';
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    const talkNeeds={plugin:false,memory:false,needsMaterial:true,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    install({id:'claimed-material',async run({request}){
      if(request.operation==='understand')return {output:understanding({execution,talkNeeds,relation:'followup',output:{countOnly:'报到场人数'}})};
      if(request.operation==='extract' && request.requestId.endsWith(':claimed-upload'))return {output:{values:{claim:'刚发的登记表'}}};
      throw Error('unexpected decision');
    }});
    const first=await intakeMessage(text,{fresh:true,conversationId:c.id},ACTOR);
    attachTurn(c.id,first,ACTOR);
    expect(db().cards({taskId:first.task!.id,open:true})).toHaveLength(sent?1:0);
    if(sent)expect(db().cards({taskId:first.task!.id,open:true})[0]?.body).toContain('上传');
  });

  for(const operation of ['integer','quantity','999'])test(`opening numeric format is source-bound and never accepts a model-supplied value (${operation})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const quote='只回答计算结果';
    let extra=0;
    install({id:'single-format',async run({request}){
      if(request.operation==='understand')return {output:{...understanding({relation:'new',execution:{route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true},output:{quantityOnly:quote}}),numericOperation:operation}};
      if(request.operation==='extract' && request.requestId.endsWith(':numeric-output')){extra++;return {output:{values:{operation:'other'}}};}
      throw Error('unexpected reading');
    }});
    const plan=await planMessage(`12 × 3，${quote}。`,{conversationId:c.id,fresh:true},ACTOR);
    expect(plan.understanding.output).toEqual(operation==='integer'?{countOnly:quote}:operation==='quantity'?{quantityOnly:quote}:undefined);
    expect(extra).toBe(operation==='999'?1:0);
    expect(plan.answerReply).toBeUndefined();
  });

  test('a verified result quote on the opening input supersedes a guessed full recap',async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const quote='只报有效人数';
    install({id:'opening-result',async run({request}){
      if(request.operation==='understand')return {output:understanding({execution:{route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true},output:{repeatNumbers:quote}})};
      if(request.operation==='extract' && request.requestId.endsWith(':numeric-output'))return {output:{values:{operation:'integer'}}};
      throw Error('unexpected reading');
    }});
    const result=await planMessage(`登记 43 人，无效 4 人。${quote}。`,{conversationId:c.id,fresh:true},ACTOR);
    expect(result.understanding.output).toEqual({countOnly:quote});
  });

  for(const operation of ['quantity','other','196.83'])test(`numeric intent never supplies the answer (${operation})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const quote='只给出六小时后的预计数量，保留两位小数';
    install({id:'derived-quantity',async run({request}){
      if(request.operation==='understand')return {output:understanding({execution:{route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true},output:{lines:1,repeatNumbers:quote}})};
      if(request.operation==='extract' && request.requestId.endsWith(':numeric-output'))return {output:{values:{operation}}};
      throw Error('unexpected reading');
    }});
    const result=await planMessage(`初值 100，每两小时增加 15%。${quote}。`,{conversationId:c.id,fresh:true},ACTOR);
    expect(result.understanding.output).toEqual(operation==='quantity'?{lines:1,quantityOnly:quote}:
      operation==='other'?{lines:1}:{lines:1,repeatNumbers:quote});
  });

  test('rounding in a correction does not exclude a separately requested formula',async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    install(scripted({execution}));
    const first=await intakeMessage('计划 50 人，每人 3 份。',{fresh:true,conversationId:c.id},ACTOR);
    attachTurn(c.id,first,ACTOR);
    const id=first.task!.id,quote='结果保留两位小数';
    db().patchTask(id,{status:'done',result:'共 150 份'});
    install({id:'precision-with-formula',async run({request}){
      if(request.operation==='understand')return {output:understanding({execution,relation:'followup',correctionScope:'conversation',output:{quantityOnly:quote,lines:1},intents:[{kind:'correction',confidence:1}]})};
      if(request.operation==='extract' && request.requestId.endsWith(':numeric-output'))return {output:{values:{operation:'other'}}};
      if(request.operation==='extract' && request.requestId.endsWith(':duration'))return {output:{values:{duration:'conversation',operation:'replace',source:'计划改为 60 人',previousPosition:1,replacementPosition:1,localOnly:true}}};
      throw Error('unexpected reading');
    }});
    const plan=await planMessage(`计划改为 60 人，列出公式和总数，${quote}，只写一行。`,{conversationId:c.id,context:id},ACTOR);
    expect(plan.understanding.output).toEqual({lines:1});
    expect(plan.understanding.correctionScope).toBe('conversation');
  });

  for(const count of [true,false])test(`a supplied table can request one count or a full restatement (${count})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    const talkNeeds={plugin:false,memory:false,needsMaterial:true,refersToFile:true,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    install(scripted({execution,talkNeeds,relation:'followup',needsClarification:true,clarification:'请补上统计表。'}));
    const first=await intakeMessage('按刚才的表算有效人数。',{fresh:true,conversationId:c.id},ACTOR);
    attachTurn(c.id,first,ACTOR);
    const id=first.task!.id,quote=count?'只给有效人数':'只复述这两个数';
    install({id:'count-or-recap',async run({request}){
      if(request.operation==='understand')return {output:understanding({execution,relation:'followup',output:{repeatNumbers:quote},
        ...(count?{intents:[{kind:'request' as const,confidence:1},{kind:'correction' as const,confidence:0.8}]}:{})})};
      if(request.operation==='extract' && request.requestId.endsWith(':numeric-output'))return {output:{values:{operation:count?'integer':'recap',...(count?{supplement:'表里登记 86 人'}:{})}}};
      throw Error('unexpected reading');
    }});
    const next=await intakeMessage(`表里登记 86 人，其中 3 人无效。${quote}。`,{conversationId:c.id,context:id},ACTOR);
    expect(next.note?.output).toEqual(count?{countOnly:quote}:{repeatNumbers:quote});
  });

  for(const bound of [true,false])test(`an unclear duration only permits a current calculation from one bound card (${bound})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    const talkNeeds={plugin:false,memory:false,needsMaterial:true,refersToFile:true,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    install(scripted({execution,talkNeeds,relation:'followup',needsClarification:true,clarification:'请补上统计表。'}));
    const first=await intakeMessage('按表计算。',{fresh:true,conversationId:c.id},ACTOR);attachTurn(c.id,first,ACTOR);
    const id=first.task!.id,card=db().cards({taskId:id,open:true})[0]!;
    db().putCard({...card,status:'answered',answeredAt:Date.now(),answer:{text:'发出 135 份，回收 87 份。',device:ACTOR.device,option:null}});
    db().patchTask(id,{status:'done',result:'87 份'});
    install({id:'card-calculation',async run({request}){
      if(request.operation==='understand')return {output:understanding({execution,relation:'followup',correctionScope:'unclear',needsClarification:true,clarification:'只用一次？',intents:[{kind:'correction',confidence:1}],output:{percentRequest:'只给比例'}})};
      if(request.operation==='extract' && request.requestId.endsWith(':duration'))return {output:{values:{duration:'conversation',operation:'replace',source:'回收改为 93 份',previousPosition:bound?3:1,replacementPosition:1,localOnly:true}}};
      throw Error('unexpected reading');
    }});
    const plan=await planMessage('回收改为 93 份，其他不变，只给比例。',{conversationId:c.id,context:id},ACTOR);
    expect(plan.action).toBe(bound?'followup':'clarify');
    expect(plan.understanding.correctionScope).toBe(bound?'turn':'unclear');
    expect(plan.chairChange?.edit.previous.row).toBe(bound?first.answer!.id:undefined);
  });

  for(const scenario of ['bound','different','ambiguous','durable'] as const)test(`a local revision must independently identify the cited measurement (${scenario})`,async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    install(scripted({execution}));
    const first=await intakeMessage('《风速》，均值 17%；《温度》，均值 39%。',{fresh:true,conversationId:c.id},ACTOR);
    attachTurn(c.id,first,ACTOR);
    const id=first.task!.id;
    db().patchTask(id,{status:'done',result:'两条记录'});
    const text=`把《温度》的均值从 ${scenario==='different'?'33':'39'}% 改成 42%，其余不动。`;
    install({id:'cited-measurement',async run({request}){
      if(request.operation==='understand')return {output:understanding({execution,relation:scenario==='ambiguous'?'ambiguous':'correction',
        references:[{text:'《温度》',targetId:id}],correctionScope:'unclear',needsClarification:true,clarification:'范围是什么？'})};
      if(request.operation==='extract' && request.requestId.endsWith(':duration'))return {output:{values:{duration:'conversation',operation:'replace',source:text,previousPosition:4,replacementPosition:1,localOnly:scenario!=='durable'}}};
      throw Error('unexpected reading');
    }});
    const plan=await planMessage(text,{conversationId:c.id,context:id},ACTOR);
    expect(plan.action).toBe(scenario==='bound'?'followup':'clarify');
    expect(plan.understanding.correctionScope).toBe(scenario==='bound'?'conversation':'unclear');
    expect(plan.chairChange?.edit.previous.row).toBe(scenario==='bound'?first.row!.id:undefined);
    expect(plan.understanding.memory).toBeNull();
  });

  test('clarify just the grounded alternatives without applying either edit',async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    install(scripted({execution}));
    const first=await intakeMessage('分组：东组，回访 7 人；西组，回访 13 人。',{conversationId:c.id,fresh:true},ACTOR);
    attachTurn(c.id,first,ACTOR);
    const id=first.task!.id;
    db().patchTask(id,{status:'done',result:'已列出'});
    install(scripted({execution,relation:'correction',correctionScope:'unclear',needsClarification:true,clarification:'是东组还是西组？'}));
    const result=await intakeMessage('改成 12 人。',{conversationId:c.id,context:id},ACTOR);
    expect(result.answer?.text).toBe('要改的是东组还是西组？');
    expect(db().notes(id)).toHaveLength(0);
  });

  test('a timeout retains an unresolved project edit, retry binds the original id and one base',async()=>{
    const open=()=>createConversation({type:'talk.create',project:'场地'},ACTOR) as {conversation:{id:string}};
    const {conversation:c}=open();
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    install(scripted({execution}));
    const first=await intakeMessage('回访 N48，发出 250 份，收回 164 份，无效 12 份。',{conversationId:c.id,fresh:true},ACTOR);
    attachTurn(c.id,first,ACTOR);
    const id=first.task!.id;
    db().patchTask(id,{status:'done',result:'已列出'});
    ensureMemory();setLongNoteBackend('sqlite');
    remember(id,{scope:'long',key:'visit-report',text:'回访 N48，发出 250 份，收回 164 份，无效 12 份。',sourceRef:`row:${first.row!.id}`,visibility:'project',origin:'person'});
    expect(longNotes()[0]?.text).toContain('164');
    const change='回访 N48 收回数改为 179，其他保持。';
    const opts={conversationId:c.id,context:id,clientMsgId:'edit-retry'};
    let timeout=true;
    const provider:SemanticProvider={id:'correction-timeout',async run({request}){
      if(request.operation==='understand')return {output:understanding({execution,relation:'correction',correctionScope:'conversation',intents:[{kind:'correction',confidence:1}]})};
      if(request.operation==='extract' && request.requestId.endsWith(':duration')){
        if(timeout)throw new SemanticProviderError('timeout','synthetic deadline');
        return {output:{values:{duration:'conversation',operation:'replace',source:'收回数改为 179',previousPosition:3,replacementPosition:1,localOnly:true}}};
      }
      throw Error('unexpected call');
    }};
    install(provider);
    await expect(planMessage(change,opts,ACTOR)).rejects.toThrow('timeout');
    const pending=()=>db().db.query('SELECT * FROM pending_talk_edit').all();
    expect(pending()).toHaveLength(1);expect(JSON.stringify(pending())).not.toContain(change);
    await expect(planMessage(change+'!',opts,ACTOR)).rejects.toThrow('基版');
    install(scripted({execution,relation:'followup',talkNeeds:{needsMaterial:false,refersToFile:false,wantsImage:false,plugin:false,memory:true,recallEarlierConversation:true,conferenceSchedule:false}}));
    const question=await planMessage('N48 的最新收回数？',{conversationId:open().conversation.id,fresh:true},ACTOR);
    expect(question.clarification).toContain('未完成');
    expect(longNotes()[0]?.version).toBe(1);
    const other=await planMessage('Q51 的最新收回数？',{conversationId:open().conversation.id,fresh:true},ACTOR);
    expect(other.clarification??'').not.toContain('未完成');
    timeout=false;install(provider);
    const result=await intakeMessage(change,opts,ACTOR);
    expect(result.note?.chairEdit?.previous.row).toBe(first.row!.id);
    expect(pending()).toHaveLength(0);
    expect(longNotes()[0]).toMatchObject({version:1,origin:'person'});
    expect((await intakeMessage(change,opts,ACTOR)).replayed).toBeTrue();
    expect(db().notes(id)).toHaveLength(1);
  });

  test('a prepared follow-up cannot commit after the project changes',async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    install(scripted({execution}));
    const first=await intakeMessage('预算 80 元。',{fresh:true,conversationId:c.id},ACTOR);
    attachTurn(c.id,first,ACTOR);
    const task=first.task!;
    db().patchTask(task.id,{status:'done',result:'收到。'});
    install(scripted({execution,relation:'followup'}));
    const opts={conversationId:c.id,context:task.id},text='刚才的预算是多少？';
    const plan=await planMessage(text,opts,ACTOR);
    expect(plan.contextBinding?.identity.task).toBe(task.id);
    db().patchTask(task.id,{meta:{...task.meta,project:'另一个项目',projectBound:'1'}});
    const rows=db().threadFor([task.id]);
    expect(()=>intake(text,{...opts,semantic:plan},ACTOR)).toThrow(/permissions changed|权限已更改/);
    expect(db().threadFor([task.id])).toEqual(rows);
  });

  test('a question about an explicitly referenced missing table retains its answer card',async()=>{
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true,knowledgeOnly:true} as const;
    const talkNeeds={plugin:false,memory:false,needsMaterial:true,refersToFile:false,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    install(scripted({execution,talkNeeds,relation:'ambiguous',intents:[{kind:'question',confidence:0.9}],
      entities:[{text:'表',type:'other'}],references:[{text:'这个表',targetId:null}],needsClarification:true,clarification:'请贴出表格。'}));
    const first=await intakeMessage('帮我瞅瞅这个表呗，哪组掉得最厉害啊',{fresh:true,conversationId:c.id},ACTOR);
    expect(first.task).toBeDefined();
    expect(db().cards({taskId:first.task!.id,open:true}).map(card=>card.body)).toEqual(['请贴出表格。']);
  });

  test('an ambiguous edit does not become a missing-upload conversation',async()=>{
    const execution={route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true} as const;
    const talkNeeds={plugin:false,memory:false,needsMaterial:true,refersToFile:true,wantsImage:false,conferenceSchedule:false,recallEarlierConversation:false};
    for(const relation of ['correction','ambiguous'] as const){
      const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
      install(scripted({execution,talkNeeds,relation,needsClarification:true,clarification:'哪份附件？'}));
      const first=await intakeMessage('改那份表',{fresh:true,conversationId:c.id},ACTOR);
      expect(first.task).toBeUndefined();expect(first.answer?.kind).toBe('status');
    }
    expect(liveTasks()).toHaveLength(0);
  });

  test('an orchestrated recommendation cannot convert a standalone Talk or start its work', async () => {
    const {conversation:c}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    install(scripted({execution:{route:'explore',effort:'standard',shape:'orchestrated',web:false,research:true,chat:false}}));
    const result=await intakeMessage('请组织几位助手完成比较研究',{fresh:true,conversationId:c.id},ACTOR);
    attachTurn(c.id,result,ACTOR);
    expect(result.answer?.text).toContain('转为任务');
    expect(result.task).toBeUndefined();
    expect(liveTasks()).toHaveLength(0);
    expect(db().db.query('SELECT kind,task_id FROM conversations WHERE id=?').get(c.id)).toEqual({kind:'standalone',task_id:null});
  });

  test('an ambiguous correction never writes a note or commits the proposed memory', async () => {
    const t = createTask({goal:'两份统计记录',route:'explore',role:'chat',effort:'quick'});
    const original = '那个改成 96';
    install(scripted({relation:'correction', correctionScope:'unclear',memoryOnly:true,
      memory:{text:original,scope:'long',area:'general',visibility:'global',correction:true}}));
    const result=await intakeMessage(original,{context:t.id},ACTOR);
    expect(result.answer?.text).toContain('当前回答');
    expect(result.answer?.text).toContain('长期记忆');
    expect(result.note).toBeUndefined();
    expect(db().notes(t.id)).toHaveLength(0);
    expect(db().inbox(t.id)).toHaveLength(0);
  });

  test("the semantic execution, not the local router, chooses route and effort", async () => {
    install(scripted({ execution: { route: "build", effort: "deep", shape: "single", web: true, research: false, chat: false, knowledgeOnly: false } }));
    const result = await intakeMessage("实现一个新的数据导入器", {}, ACTOR);
    expect(result.task?.route).toBe("build");
    expect(result.task?.effort).toBe("deep");
    expect(result.task?.web).toBeTrue();
    expect(result.task?.role).toBe("build");
  });

  test("the semantic execution decides whether a task is knowledge-only", async () => {
    install(scripted({ execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true } }));
    const known = await intakeMessage("解释记忆里已有的结论", {}, ACTOR);
    expect(known.task?.meta.semanticKnowledgeOnly).toBe("1");
    expect(known.task?.role).not.toBe("triage");
    expect(knowledgeOnlyTask(known.task!)).toBeTrue();
    install(scripted({ execution: { route: "explore", effort: "standard", shape: "single", web: true, research: false, chat: false, knowledgeOnly: false } }));
    const work = await intakeMessage("查一下最新资料并整理", {}, ACTOR);
    expect(work.task?.meta.semanticKnowledgeOnly).toBe("0");
    expect(knowledgeOnlyTask(work.task!)).toBeFalse();
  });

  test("a provider failure keeps the message retryable and starts nothing", async () => {
    const failing: SemanticProvider = {
      id: "offline",
      async run() {
        throw new SemanticProviderError("provider-failed", "model offline", true);
      },
    };
    install(failing);
    await expect(intakeMessage("帮我看看现在的情况", {}, ACTOR)).rejects.toMatchObject({ reason: "provider-failed", retryable: true });
    expect(liveTasks()).toHaveLength(0);
    install(scripted({}));
    const result = await intakeMessage("帮我看看现在的情况", {}, ACTOR);
    expect(result.task).toBeTruthy();
    expect(liveTasks()).toHaveLength(1);
  });

  test("a notify-only device never reaches the provider", async () => {
    const provider = scripted({});
    install(provider);
    await expect(intakeMessage("现在怎么样", {}, { device: "watch", scope: "notify" })).rejects.toMatchObject({ reason: "authorization" });
    expect(provider.calls).toHaveLength(0);
  });

  test("a capability whose permission the context does not hold is not offered", async () => {
    registerIntentCapability({
      id: "test.requires-write",
      title: "Test write capability",
      description: "Never offered to a read conversation.",
      permissions: ["workspace:write"],
      freshness: "none",
      sideEffects: false,
      async run() {
        return "should not run";
      },
    });
    const provider = scripted({});
    install(provider);
    await intakeMessage("你有什么能力", {}, ACTOR);
    const offered = provider.calls[0]!.candidates ?? [];
    expect(offered.some((candidate) => candidate.id === "test.requires-write")).toBeFalse();
    expect(offered.some((candidate) => candidate.id === "system.status")).toBeTrue();
  });

  test("a side-effecting capability asks for confirmation instead of running", async () => {
    let ran = false;
    registerIntentCapability({
      id: "test.side-effect",
      title: "Test side effect",
      description: "Would write if confirmed.",
      permissions: ["tasks:read"],
      freshness: "none",
      sideEffects: true,
      async run() {
        ran = true;
        return "wrote";
      },
    });
    install(scripted({ capabilityIds: ["test.side-effect"], informationNeed: "write something" }));
    const result = await intakeMessage("把它写下来", {}, ACTOR);
    expect(ran).toBeFalse();
    expect(result.answer?.text).toContain("确认");
    expect(intentCapability("test.side-effect")?.sideEffects).toBeTrue();
  });

  test("localImageChange policy treats explicit new-version replacement as conversation scope and preserves it across follow-up turns", async () => {
    const { conversation: c } = createConversation({ type: "talk.create" }, ACTOR) as { conversation: { id: string } };
    const makePng = async (version: number) => {
      const bytes = new Uint8Array(40);
      bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
      bytes.set([73, 72, 68, 82], 12);
      bytes[39] = version;
      return uploadAttachment(new Request("http://test.local/", {
        method: "POST",
        headers: { "content-type": "image/png", "x-vicbot-name": "survey.png" },
        body: bytes,
      }), ACTOR);
    };
    const v1 = await makePng(1), v2 = await makePng(2);
    const execution = { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true } as const;
    install(scripted({ execution, intents: [{ kind: "request", confidence: 1 }] }));
    const opened = await intakeMessage("按刚发的校友活动回访表，报有效份数。", { conversationId: c.id, fresh: true, attachments: [v1.id] }, ACTOR);
    attachTurn(c.id, opened, ACTOR);
    const id = opened.task!.id;
    db().finishAttachment(v1.id, { status: "ready", text: "收到 168 份，无效 13 份", textChars: 13, pages: null, error: null, textTruncated: false });
    db().patchTask(id, { status: "done", result: "155 份" });

    const text = "图片替换为这张，只用新版。";
    let sawPolicy = "";
    install({
      id: "image-replace-version",
      async run({ request }) {
        if (request.operation === "understand") {
          return {
            output: understanding({
              intents: [{ kind: "correction", confidence: 0.92 }],
              relation: "correction",
              correctionScope: "conversation",
              execution,
              talkNeeds: { needsMaterial: true, refersToFile: true, wantsImage: false, plugin: false, memory: false, recallEarlierConversation: false, conferenceSchedule: false },
            }),
          };
        }
        if (request.operation === "extract" && request.requestId.includes(":image-use:")) {
          sawPolicy = request.text;
          return { output: { values: { use: "replace", scope: "conversation", immediate: "只用新版", source: text } } };
        }
        throw new Error(`unexpected op ${request.operation}`);
      },
    });
    const plan = await planMessage(text, { context: id, conversationId: c.id, attachments: [v2.id] }, ACTOR);
    expect(sawPolicy).toContain("supersedes the old image for this conversation");
    expect(sawPolicy).not.toContain("No future instruction means turn");
    expect(plan.imageChange?.scope).toBe("conversation");
    const replaced = intake(text, { context: id, conversationId: c.id, attachments: [v2.id], semantic: plan }, ACTOR);
    attachTurn(c.id, replaced, ACTOR);
    db().finishAttachment(v2.id, { status: "ready", text: "收到 173 份，无效 13 份", textChars: 13, pages: null, error: null, textTruncated: false });
    // Next turn in the same conversation must still see ONLY v2 and keep v1 superseded.
    db().addThread({ author: "person", kind: "say", taskId: id, text: "只按最新那一版图片回答：收到多少份、无效多少份、有效多少份？", pointer: `task:${id}`, cardId: null, delivery: "sent" });
    expect(promptsForTurn(id).manifest.map((a) => a.id)).toEqual([v2.id]);
    expect(promptsForTurn(id).excerpts.map((a) => a.excerpt)).toEqual(["收到 173 份，无效 13 份"]);
  });
});
