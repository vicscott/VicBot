import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rememberedCountAnswer, rememberedPersonNotes } from "../src/answer/memory-recall";
import { intakeMessage, planMessage } from "../src/engine/intake";
import type { Actor } from "../src/engine/tasks";
import { commitPersonMemory, commitSemanticPersonMemory, controlMemory, personMemoryRequest } from "../src/memory-commit";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { SemanticPlan } from "../src/semantics/intake";
import type { SemanticProvider, SemanticProviderCall, SemanticUnderstanding } from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import { attachTurn, createConversation } from '../src/conversations';
import { correctMemory, readOnlyCorrectionSources } from '../src/memory-commit';
import { talkProjectMeta } from '../src/context/talk-project';
import { ensureMemory, longNotes, projectForTask, remember, searchMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * Explicit person memory and remembered-fact recall over one isolated store.
 *
 * The scenarios are the acceptance failures: a saved fact must survive a semantic timeout, a
 * correction must replace the old value it names, and a later question about that fact must be
 * answered from memory instead of an empty Library count. The negative cases are as important:
 * an ambiguous correction writes nothing, a paused note stays out of recall, another project and a
 * non-owner channel cannot read it.
 */

const ACTOR: Actor = { device: "memory-repair-device", scope: "full" };
let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vicbot-memory-repair-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
  setSemanticServiceForTest(null);
});

afterEach(() => {
  setSemanticServiceForTest(null);
  rmSync(home, { recursive: true, force: true });
});

function task(id: string, goal: string, meta: Record<string, string> = {}): Task {
  const now = Date.now();
  return {
    id, title: goal, goal,
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto", shape: "single", route: "explore", effort: "quick",
    trust: "read", ceiling: "read", mode: "interactive", role: "chat",
    status: "queued", statusReason: null, rootId: id, parentId: null, depth: 0,
    planKey: null, dependsOn: [], cwd: "/tmp", harness: "null", designated: null,
    visited: ["explore"], escalated: false, renewals: 0, reworks: 0, loopTrips: 0,
    meta: { actorDevice: ACTOR.device, ...meta },
    budget: { toolCalls: 20, minutes: 10, cost: 1 }, used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null, tokens: 0, cacheRead: 0, inputTokens: 0, cost: 0,
    createdAt: now, updatedAt: now,
  };
}

function countQuery(): PersonalQuery {
  return {
    operation: "count", scope: "all", combine: "all",
    include: [["校准星", "星舟项目"]], exclude: [],
    activity: "any", kind: "any", ordinal: null,
  };
}

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.95 }],
    entities: [{ text: "星舟项目", type: "topic" }],
    references: [],
    relation: "new",
    informationNeed: "星舟项目采用多少颗校准星",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: ["knowledge.library.count"],
    personalQuery: countQuery(),
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

function install(run: (call: SemanticProviderCall) => Promise<{ output: unknown; model?: string | null }>): void {
  const provider: SemanticProvider = { id: "memory-repair", run };
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

function personNotes() {
  return longNotes().filter((note) => note.origin === "person");
}

const FIRST = "请长期记住我的星舟项目采用 17 颗校准星";
const CORRECTION = "更正为 29 颗并替换 17 颗。";

describe("explicit person memory", () => {
  test("an explicit request is visible in the note store after the commit returns", () => {
    const t = task("t_memory_persist", FIRST);
    db().putTask(t);

    const paths = commitPersonMemory(t, FIRST, ACTOR, "row:1");

    expect(paths).toHaveLength(1);
    const note = personNotes()[0]!;
    expect(note).toMatchObject({ origin: "person", recall: true, text: FIRST });
    expect(searchMemory("星舟项目 校准星").map((hit) => hit.note.id)).toContain(note.id);
  });

  test("a correction replaces the value it names and keeps only the current wording in recall", () => {
    const t = task("t_memory_correct", FIRST);
    db().putTask(t);
    commitPersonMemory(t, FIRST, ACTOR, "row:1");

    expect(personMemoryRequest(t, "请把校准星改成 29 颗，替换 17 颗。")).toBeNull();

    const paths = commitPersonMemory(t, CORRECTION, ACTOR, "row:2");

    expect(paths).toHaveLength(1);
    expect(personNotes()).toHaveLength(1);
    const note = personNotes()[0]!;
    expect(note.text).toContain("29");
    expect(note.text).not.toContain("17");
    expect(note.version).toBe(2);
    expect(note.subject).not.toContain("17");
    expect(searchMemory("星舟项目 校准星").map((hit) => hit.note.text)).toEqual([note.text]);
  });

  test("a number inside another value cannot select a correction target", () => {
    const t = task("t_long_value", FIRST);
    db().putTask(t);
    commitPersonMemory(t, FIRST.replace("17", "117"), ACTOR, "row:1");
    expect(commitSemanticPersonMemory(
      t, { text: "29 颗", scope: "long", area: "general", visibility: "project", correction: true }, CORRECTION, ACTOR, "row:2",
    )).toEqual([]);
    expect(personNotes().map(n => n.text)).toEqual([FIRST.replace("17", "117")]);
  });

  test("a correction that states the retired value before the new one also replaces it", () => {
    const t = task("t_memory_old_before_new", FIRST);
    db().putTask(t);
    commitPersonMemory(t, FIRST, ACTOR, "row:1");

    commitPersonMemory(t, "更正：17 颗改为 29 颗。", ACTOR, "row:2");

    expect(personNotes()).toHaveLength(1);
    expect(personNotes()[0]!.text).toContain("29");
    expect(personNotes()[0]!.text).not.toContain("17");
  });

  test('a mixed request saves only the authorized clause, never the conversation title or private suffix',()=>{
    const message='请长期记住：使用矢量图。临时编号 XQ-753 不要保存。';
    const t=db().putTask(task('mixed_turn',message));
    const note={text:'使用矢量图',storageRequest:'请长期记住',scope:'long' as const,visibility:'global' as const,area:'general' as const};
    expect(commitSemanticPersonMemory({...t,title:message},note,message,ACTOR,'row:1')).toHaveLength(1);
    expect(personNotes()[0]?.subject).not.toContain('XQ-753');
    expect(personNotes()[0]?.text).toBe('使用矢量图');
    db().patchTask(t.id,{meta:{...t.meta,conversationOnly:'1'}});
    expect(commitSemanticPersonMemory(t,note,message,ACTOR,'row:2')).toHaveLength(0);
  });

  test('an overlong authorized fact cannot be cut before the final qualification',()=>{
    const t=db().putTask(task('long_note','study limits'));
    const storageRequest='请长期记住';
    const text='这项规则适用的前提是'+'甲'.repeat(1993)+'，只适用于第一期。';
    expect(text.length).toBeGreaterThan(2000);
    const note={text,storageRequest,scope:'long' as const,visibility:'project' as const,area:'general' as const};
    expect(commitSemanticPersonMemory(t,note,storageRequest+'：'+text,ACTOR,'row:1')).toEqual([]);
    expect(personNotes()).toHaveLength(0);
    expect(db().ledgerRows(t.id).filter(e=>e.action==='memory.commit')).toHaveLength(0);
  });

  test('the write boundary rejects embedded, intersecting and ambiguous storage spans',()=>{
    const t=db().putTask(task('overlap','temporary survey'));
    const candidate={scope:'long' as const,visibility:'project' as const,area:'general' as const};
    for(const [message,storageRequest,text] of [
      ['新调查。南组 29 份。先只回收到。','新调查。南组 29 份。','南组 29 份。'],
      ['新调查。南组 29 份。先只回收到。','新调查。南组','南组 29 份。'],
      ['请记住。讨论“请记住”。南组 29 份。','请记住','南组 29 份。'],
      ['新调查。南组  29 份。先只回收到。','新调查。南组  29 份。','南组 29 份。'],
    ] as const) expect(commitSemanticPersonMemory(t,{...candidate,storageRequest,text},message,ACTOR,'row:1')).toEqual([]);
    expect(personNotes()).toHaveLength(0);
  });

  test('a copied user fact alone cannot authorize a persistent write', () => {
    const t = db().putTask(task('t_not_authorized', FIRST));
    const fact = {text:FIRST, scope:'long' as const, area:'general' as const,visibility:'project' as const};
    for (const storageRequest of [undefined,FIRST,'unrelated words']) {
      expect(commitSemanticPersonMemory(t,{...fact,storageRequest},FIRST,ACTOR,'row:1')).toEqual([]);
    }
    expect(personNotes()).toHaveLength(0);
  });

  test("a model memory that copies only the new value still corrects the named note", () => {
    const t = task("t_memory_model_value", FIRST);
    db().putTask(t);
    commitPersonMemory(t, FIRST, ACTOR, "row:1");

    expect(commitSemanticPersonMemory(
      t, { text: "29 颗", storageRequest:'更正', scope: "long", area: "general", visibility: "project", correction: true }, CORRECTION, ACTOR, "row:2",
    )).toHaveLength(1);

    expect(personNotes()).toHaveLength(1);
    expect(personNotes()[0]!.text).toContain("29");
    expect(personNotes()[0]!.text).not.toContain("17");
  });

  test("an ambiguous correction names no single note and writes nothing", () => {
    const t = task("t_memory_ambiguous", FIRST);
    db().putTask(t);
    commitPersonMemory(t, "请长期记住我的星舟项目采用 17 颗校准星", ACTOR, "row:1");
    commitPersonMemory(t, "请长期记住我的白杨项目采用 17 颗校准星", ACTOR, "row:2");
    const before = personNotes().map((note) => note.text).sort();

    expect(personMemoryRequest(t, CORRECTION)).toBeNull();
    expect(commitPersonMemory(t, CORRECTION, ACTOR, "row:3")).toEqual([]);
    expect(commitSemanticPersonMemory(
      t, { text: CORRECTION, scope: "long", area: "general", visibility: "project", correction: true }, CORRECTION, ACTOR, "row:4",
    )).toEqual([]);
    expect(personNotes().map((note) => note.text).sort()).toEqual(before);
  });

  test("ordinary task wording inside a remember request is not treated as a correction", () => {
    const t = task("t_memory_not_a_correction", "记住：简历项目准备更新");
    db().putTask(t);
    commitPersonMemory(t, "记住：简历项目准备更新", ACTOR, "row:1");
    const before = personNotes().map((note) => note.text);

    commitPersonMemory(t, "记住：我要更新简历", ACTOR, "row:2");

    expect(personNotes()).toHaveLength(2);
    expect(personNotes().map((note) => note.text)).toEqual(expect.arrayContaining([...before, "记住：我要更新简历"]));
  });

  test("a correction updates a paused note without putting it back into recall", () => {
    const t = task("t_memory_paused", FIRST);
    db().putTask(t);
    commitPersonMemory(t, FIRST, ACTOR, "row:1");
    const note = personNotes()[0]!;
    controlMemory(note.id, { recall: false }, ACTOR);

    commitPersonMemory(t, CORRECTION, ACTOR, "row:2");

    expect(personNotes()).toHaveLength(1);
    expect(personNotes()[0]!.text).toContain("29");
    expect(personNotes()[0]!.recall).toBe(false);
    expect(searchMemory("星舟项目 校准星")).toHaveLength(0);
  });
});

describe("semantic failure never writes or changes memory", () => {
  test("a timed-out decision leaves no task, no message and no note behind", async () => {
    install(async () => {
      throw new Error("the semantic call exceeded 30000 ms");
    });

    await expect(intakeMessage(FIRST, {}, ACTOR)).rejects.toMatchObject({ reason: "provider-failed", retryable: true });

    expect(db().tasks().filter((entry) => entry.status !== "cancelled")).toHaveLength(0);
    expect(db().db.query("select count(*) n from thread where author='person'").get()).toEqual({ n: 0 });
    expect(personNotes()).toHaveLength(0);
  });

  test("a timed-out correction in the same conversation leaves the old value untouched", async () => {
    const target = task("t_memory_timeout", FIRST);
    db().putTask(target);
    commitPersonMemory(target, FIRST, ACTOR, "row:1");
    install(async () => {
      throw new Error("the semantic call exceeded 30000 ms");
    });

    await expect(intakeMessage(CORRECTION, { taskId: target.id }, ACTOR)).rejects.toMatchObject({ reason: "provider-failed" });

    expect(personNotes()).toHaveLength(1);
    expect(personNotes()[0]!.text).toBe(FIRST);
    expect(personNotes()[0]!.text).toContain("17");
  });

  test("the planning path also fails instead of inventing a memory plan", async () => {
    install(async () => {
      throw new Error("the semantic call exceeded 30000 ms");
    });

    await expect(planMessage(FIRST, {}, ACTOR)).rejects.toMatchObject({ reason: "provider-failed" });

    expect(db().tasks().filter((entry) => entry.status !== "cancelled")).toHaveLength(0);
    expect(personNotes()).toHaveLength(0);
  });
});

describe("the semantic decision owns correction, not a keyword", () => {
  test("a correction-shaped message the model calls new is saved as a new note", () => {
    const t = task("t_semantic_new", FIRST);
    db().putTask(t);
    commitPersonMemory(t, FIRST, ACTOR, "row:1");

    const paths = commitSemanticPersonMemory(
      t, { text: CORRECTION, storageRequest:'请长期记住', scope: "long", area: "general", visibility: "project" }, `请长期记住${CORRECTION}`, ACTOR, "row:2",
    );

    expect(paths).toHaveLength(1);
    expect(personNotes()).toHaveLength(2);
    expect(personNotes().map((note) => note.text)).toEqual(expect.arrayContaining([FIRST, CORRECTION]));
  });

  test("a convention correction with no earlier rule writes nothing", () => {
    const t = task("t_semantic_convention_no_target", "更正海棠课题组的长期约定：产物放 ArchiveTwo。");
    db().putTask(t);
    const text = "更正海棠课题组的长期约定：产物放 ArchiveTwo。";

    expect(commitSemanticPersonMemory(
      t, { text, scope: "long", area: "general", visibility: "project", correction: true }, text, ACTOR, "row:1",
    )).toEqual([]);
    expect(personNotes()).toHaveLength(0);
  });

  test("a convention-shaped new memory without the correction flag does not retire the old rule", () => {
    const t = task("t_semantic_convention_new", "记住：以后我的科研分析统一用双侧 α=0.05。");
    db().putTask(t);
    const oldRule = "记住：以后我的科研分析统一用双侧 α=0.05。";
    const newRule = "记住：以后我的科研分析统一用单侧 α=0.025，之前那条规则作废。";
    commitPersonMemory(t, oldRule, ACTOR, "row:1");

    expect(commitSemanticPersonMemory(
      t, { text: newRule, storageRequest:'记住', scope: "long", area: "general", visibility: "global" }, newRule, ACTOR, "row:2",
    )).toHaveLength(1);

    const notes = personNotes();
    expect(notes).toHaveLength(2);
    expect(notes.find((note) => note.text === newRule)?.corrects ?? null).toBeNull();
  });

  test("a semantic correction with no single earlier target writes nothing", () => {
    const t = task("t_semantic_correction_no_target", FIRST);
    db().putTask(t);

    expect(commitSemanticPersonMemory(
      t, { text: CORRECTION, scope: "long", area: "general", visibility: "project", correction: true }, CORRECTION, ACTOR, "row:1",
    )).toEqual([]);
    expect(personNotes()).toHaveLength(0);
  });

});

describe("project facts are not Library counts", () => {
  test("a new conversation answers a remembered quantity from memory", async () => {
    const saved = task("t_fact_saved", FIRST);
    db().putTask(saved);
    commitPersonMemory(saved, FIRST, ACTOR, "row:1");
    install(async () => ({ output: understanding(), model: "memory-repair" }));

    const result = await intakeMessage("我的星舟项目采用多少颗校准星？", {}, ACTOR);

    expect(result.answer?.text).toContain("17");
    expect(result.answer?.text).not.toContain("资料库里还没有保存的来源");
  });

  test("the same conversation also answers the remembered quantity from memory", async () => {
    const saved = task("t_fact_saved_conversation", FIRST);
    db().putTask(saved);
    commitPersonMemory(saved, FIRST, ACTOR, "row:1");
    install(async () => ({
      output: understanding({ relation: "followup", informationNeed: "星舟项目采用多少颗校准星" }),
      model: "memory-repair",
    }));

    const result = await intakeMessage("我的星舟项目采用多少颗校准星？", { taskId: saved.id }, ACTOR);

    expect(result.answer?.text).toContain("17");
    expect(result.answer?.text).not.toContain("资料库里还没有保存的来源");
  });

  test("a memory-only decision becomes the chat that can carry the write", async () => {
    install(async ({request}) => request.operation==='classify' ? {output:{label:'save_only',confidence:1}} : ({
      output: understanding({
        memoryOnly: true,
        intents: [{ kind: "request", confidence: 0.95 }],
        personalQuery: null,
        capabilityIds: [],
        memory: { text: FIRST, storageRequest: '请长期记住', scope: "long", area: "general", visibility: "project" },
        execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
      }),
      model: "memory-repair",
    }));

    const result = await intakeMessage(FIRST, {}, ACTOR);

    expect(result.task?.role).toBe("chat");
    expect(personNotes().map((note) => note.text)).toEqual([FIRST]);
  });

  test("an external chat cannot turn a semantic memory instruction into the owner's note", async () => {
    install(async () => ({
      output: understanding({
        memoryOnly: true,
        intents: [{ kind: "request", confidence: 0.95 }],
        personalQuery: null,
        capabilityIds: [],
        memory: { text: FIRST, storageRequest: '请长期记住', scope: "long", area: "general", visibility: "project" },
        execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
      }),
      model: "memory-repair",
    }));

    const result = await intakeMessage(FIRST, {}, { device: "telegram:42", scope: "full" });

    expect(result.task).toBeTruthy();
    expect(personNotes()).toHaveLength(0);
  });

  test("a decision that omits memory does not invent one from the wording", async () => {
    install(async () => ({
      output: understanding({ intents: [{ kind: "request", confidence: 0.9 }], personalQuery: null, capabilityIds: [], execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true } }),
      model: "memory-repair",
    }));

    const result = await intakeMessage(FIRST, {}, ACTOR);

    expect(result.task?.id).toBeTruthy();
    expect(personNotes()).toHaveLength(0);
  });

  test('fresh stage question wins over a proposed Library search with no sources', async()=>{
    const source='请长期记住《山雀迁徙》初筛80份，复核后剩47份';
    const owner=task('t_stage_route',source);db().putTask(owner);
    commitPersonMemory(owner,source,ACTOR,'row:1');
    install(async()=>({output:understanding({relation:'followup',entities:[{text:'山雀迁徙',type:'topic'}],
      informationNeed:'复核后剩余数量',capabilityIds:[],personalQuery:{...countQuery(),operation:'search',include:[['山雀迁徙']]}})}));
    const {conversation}=createConversation({type:'talk.create',home:true},ACTOR) as {conversation:{id:string}};
    const result=await intakeMessage('之前那个山雀迁徙啊，复核过完还剩多少呀',{fresh:true,conversationId:conversation.id},ACTOR);
    expect(result.answer?.text).toContain('47');
    expect(db().db.query('SELECT note_id FROM answer_note_source WHERE answer_id=?').get(result.answer!.id)).toBeTruthy();
  });

  test('recall a named stage without treating an unrelated Library count as a study value',()=>{
    const source='请长期记住《山雀迁徙》初筛80份，复核后剩47份';
    const owner=task('t_named_stage',source);db().putTask(owner);
    commitPersonMemory(owner,source,ACTOR,'row:1');
    const plan={language:'zh',understanding:{entities:[],personalQuery:null}} as unknown as SemanticPlan;
    const ask=(text:string)=>rememberedCountAnswer(text,plan,{},ACTOR,true);
    expect(ask('之前那个山雀迁徙啊，复核过完还剩多少呀')?.reply).toContain('47');
    expect(ask('之前那个山雀迁徙啊，复核后还有多少篇未读') ).toBeNull();
    expect(ask('另一个项目复核后还剩多少')).toBeNull();
    expect(ask('山雀迁徙随访后剩多少')).toBeNull();
    expect(ask('那个山雀迁徙我有点忘了，最后留下来多少份来着')?.reply).toBe('最后留下了47份。');
    expect(ask('那个山雀迁徙最后保留了几人')).toBeNull();
    expect(ask('那个山雀迁徙资料库最后剩几份')).toBeNull();
    expect(ask('另一个项目最后留下多少份')).toBeNull();
    const other=task('t_another_stage','请长期记住《山雀迁徙》初筛90份，复核完剩66份');
    db().putTask(other);
    commitPersonMemory(other,other.goal,ACTOR,'row:2');
    expect(ask('山雀迁徙最后留下来多少份')).toBeNull();
  });

  test("another project's note and a non-owner channel are not used as the answer", () => {
    const other = task("t_other_project", "请长期记住我的丁香项目采用 17 颗校准星", { project: "丁香", projectLabel: "丁香" });
    db().putTask(other);
    commitPersonMemory(other, "请长期记住我的丁香项目采用 17 颗校准星", ACTOR, "row:1");
    const plan = { language: "zh", understanding: { entities: [], personalQuery: countQuery() } } as unknown as SemanticPlan;

    expect(rememberedCountAnswer("我的星舟项目采用多少颗校准星？", plan, {}, ACTOR)).toBeNull();
    expect(rememberedPersonNotes("我的星舟项目采用多少颗校准星？", plan, {}, ACTOR)).toEqual([]);
    expect(rememberedCountAnswer("我的丁香项目采用多少颗校准星？", plan, {}, ACTOR)?.reply).toContain("17");
    expect(rememberedCountAnswer("我的丁香项目采用多少颗校准星？", plan, {}, { device: "telegram:42", scope: "full" })).toBeNull();
    expect(rememberedCountAnswer("我的丁香项目采用多少颗校准星？", plan, {}, { device: "paired", scope: "notify" })).toBeNull();
  });

  test('an explicitly selected Talk project cannot use a different named note in a question or prompt',()=>{
    const owner=task('t_source',FIRST,{project:'星舟'});db().putTask(owner);
    commitPersonMemory(owner,FIRST,ACTOR,'row:1');
    const text='我的星舟项目采用多少颗校准星？';
    const plan={language:'zh',understanding:{entities:[],personalQuery:countQuery()}} as unknown as SemanticPlan;
    for(const project of ['星舟','丁香']) {
      const {conversation:c}=createConversation({type:'talk.create',project},ACTOR) as {conversation:{id:string}};
      const opts={fresh:true,conversationId:c.id};
      const current=task('t_'+c.id,text,talkProjectMeta(c.id,ACTOR));db().putTask(current);
      const expected=project==='星舟'?1:0;
      expect(searchMemory(text,{project:projectForTask(current)})).toHaveLength(expected);
      expect(rememberedPersonNotes(text,plan,opts,ACTOR)).toHaveLength(expected);
      expect(rememberedPersonNotes(text,{...plan,answerTaskId:current.id},{...opts,fresh:false,context:current.id},ACTOR)).toHaveLength(expected);
    }
  });

  test('manual corrections replace derived subjects without rewriting independent labels or logging the fact',()=>{
    const original='《初雪》初筛63份，复核完剩51份';
    const current='《初雪》初筛63份，复核完剩49份';
    const t=db().putTask(task('t_manual',original));
    for(const [key,subject] of [['person-aaaa1111',original],['person-bbbb2222','复核说明']] as const){
      remember(t.id,{key,subject,text:original,scope:'long',visibility:'global',area:'research',origin:'person'});
      const note=longNotes().find(n=>n.key===key)!;
      correctMemory(note.id,current,ACTOR);
      const updated=longNotes().find(n=>n.id===note.id)!;
      expect(updated.subject).toBe(subject===original?current:subject);
      expect(updated.version).toBe(2);
      expect(updated.text).toBe(current);
    }
    expect(JSON.stringify(db().ledgerRows(t.id).filter(row=>row.action==='memory.correct'))).not.toContain('49份');
  });

  test('a fresh correction cannot discover another project through a read-only source link',()=>{
    const text='紫杉季度复核共有 39 份记录';
    const owner=db().putTask(task('t_scope_owner',text,{project:'南组'}));
    const {conversation}=createConversation({type:'talk.create'},ACTOR) as {conversation:{id:string}};
    attachTurn(conversation.id,{task:owner},ACTOR);
    remember(owner.id,{key:'review',subject:'紫杉季度复核',text,scope:'long',visibility:'project',area:'research',origin:'person'});
    for(const project of ['南组','北组','']) {
      const execution=task('t_scope_reader','更正复核记录',{project});
      expect(readOnlyCorrectionSources(null,execution,text,ACTOR)).toHaveLength(project==='南组'?1:0);
      execution.meta.conversationOnly='1';
      expect(readOnlyCorrectionSources(null,execution,text,ACTOR)).toHaveLength(0);
    }
  });

  test("mentioning another project in a scoped note does not authorize cross-project recall", () => {
    const other = task("t_cross_scope", FIRST, { project: "丁香", projectLabel: "丁香" });
    db().putTask(other);
    commitPersonMemory(other, FIRST, ACTOR, "row:1");
    const plan = { language: "zh", understanding: { entities: [], personalQuery: countQuery() } } as unknown as SemanticPlan;
    expect(rememberedCountAnswer("我的星舟项目采用多少颗校准星？", plan, {}, ACTOR)).toBeNull();
  });

  test("a saved-source count is not answered by a remembered number", () => {
    const saved = task("t_fact_vs_library", FIRST);
    db().putTask(saved);
    commitPersonMemory(saved, FIRST, ACTOR, "row:1");
    const library = {
      language: "zh",
      understanding: {
        entities: [],
        personalQuery: { ...countQuery(), include: [["论文", "paper"], ["星舟项目"]] },
      },
    } as unknown as SemanticPlan;

    expect(rememberedCountAnswer("我有多少篇关于星舟项目的论文？", library, {}, ACTOR)).toBeNull();
  });

  test("a note whose stored project label predates the name is still recalled when the question names it", () => {
    remember("t_legacy_project", {
      key: "stargazer-calibration", subject: "project setup",
      text: "星舟项目采用 17 颗校准星", scope: "long", area: "general", origin: "person",
    });
    const plan = { language: "zh", understanding: { entities: [], personalQuery: countQuery() } } as unknown as SemanticPlan;

    expect(rememberedCountAnswer("我的星舟项目采用多少颗校准星？", plan, {}, ACTOR)?.reply).toContain("17");
  });

  test("a paused fact is not recalled by a quantity question", () => {
    const saved = task("t_fact_paused", FIRST);
    db().putTask(saved);
    commitPersonMemory(saved, FIRST, ACTOR, "row:1");
    controlMemory(personNotes()[0]!.id, { recall: false }, ACTOR);
    const plan = { language: "zh", understanding: { entities: [], personalQuery: countQuery() } } as unknown as SemanticPlan;

    expect(rememberedCountAnswer("我的星舟项目采用多少颗校准星？", plan, {}, ACTOR)).toBeNull();
  });
});
