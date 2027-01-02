import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { answerFromRecord } from "../src/answer/semantic-record";
import { createTask } from "../src/engine/create";
import { personSaid } from "../src/engine/host";
import { controlMemory, correctMemory, setMemoryDeleted } from '../src/memory-commit';
import { ensureMemory, longNotes, noteReads, remember } from "../src/wake/memory";
import { intakeMessage } from "../src/engine/intake";
import { setSemanticServiceForTest } from "../src/semantics";
import { semanticTestService } from "./semantic-stub";
import { SemanticService } from "../src/semantics/service";
import { SemanticProviderError, type SemanticProvider, type SemanticProviderCall, type SemanticRequest, type SemanticUnderstanding } from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { Actor } from "../src/engine/tasks";

const ACTOR: Actor = { device: "test-device", scope: "full" };

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.95 }],
    entities: [{ text: "样本量", type: "topic" }],
    references: [],
    relation: "new",
    informationNeed: "what the sample size is",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

interface Script {
  answer?: (request: SemanticRequest) => unknown;
  rank?: (request: SemanticRequest) => unknown;
  understand?: SemanticUnderstanding;
}

function provider(script: Script = {}): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "record-test",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      switch (call.request.operation) {
        case 'classify':
          if (!call.request.labels?.includes('save_only')) throw Error('Unexpected classification');
          return {output:{label:'save_only',confidence:1}};
        case "understand":
          return { output: script.understand ?? understanding(), model: "test" };
        case "rank":
          return { output: script.rank ? script.rank(call.request) : { order: (call.request.candidates ?? []).map((candidate) => candidate.id) }, model: "test" };
        case "answer":
          return script.answer
            ? { output: script.answer(call.request), model: "test" }
            : { output: { format: "answer", reply: "样本量是 44 [e1]。", usedIds: [(call.request.candidates ?? [])[0]?.id ?? "e1"], gaps: [], confident: true }, model: "test" };
        default:
          throw new Error(`unexpected operation ${call.request.operation}`);
      }
    },
  };
}

function install(p: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider: p, cacheTtlMs: 0 }));
}

function contextWithDevice(actorDevice: string) {
  return createTask({ goal: "External chat", route: "explore", effort: "quick", meta: { actorDevice } });
}

function seeded(text = "队列甲主分析样本量定为 44", actorDevice = "test-device") {
  const task = createTask({ goal: text, route: "explore", effort: "quick", meta: { actorDevice } });
  personSaid(text, task.id);
  return task;
}

describe("semantic record answers", () => {
  let previous:string|undefined;
  let home:string;
  beforeEach(() => {
    previous=process.env.VICBOT_MEMORY_DIR;
    home=mkdtempSync(join(tmpdir(),'vic-record-'));
    process.env.VICBOT_MEMORY_DIR=home;
    useStore(new Store(":memory:"));
    ensureMemory();
    setSemanticServiceForTest(null);
  });
  afterEach(() => {
    if(previous===undefined)delete process.env.VICBOT_MEMORY_DIR;
    else process.env.VICBOT_MEMORY_DIR=previous;
    rmSync(home,{recursive:true,force:true});
    setSemanticServiceForTest(semanticTestService());
  });

  test('multi-subject lookup scans notes once per synchronous evidence boundary',async()=>{
    const task=seeded();
    remember(task.id,{key:'scan-check',subject:'样本量',text:'队列甲样本量 44',origin:'person',scope:'long',visibility:'global'});
    install(provider());
    const before=noteReads.passes;
    const outcome=await answerFromRecord('队列甲样本量',{context:task.id},ACTOR,task,understanding({entities:[{text:'样本量',type:'topic'},{text:'队列甲',type:'topic'}]}));
    expect(outcome.status).toBe('answered');
    expect(noteReads.passes-before).toBeLessThanOrEqual(3);
  });

  for (const action of ['pause','edit','delete'] as const) test(`a note ${action} during generation invalidates even an uncited candidate`,async()=>{
    const task=seeded('队列甲样本量说明');
    const key=`rank-${action}`;
    remember(task.id,{key,subject:'队列甲样本量',text:'队列甲样本量 661',origin:'person',scope:'long',visibility:'global'});
    let exposed=false;
    install(provider({answer:request=>{
      const candidates=request.candidates!;
      const other=candidates.find(c=>c.text && !c.text.includes('661'));
      exposed=!!other && candidates.some(c=>c.text?.includes('661'));
      if(action==='pause') controlMemory(key,{recall:false},ACTOR);
      if(action==='edit') correctMemory(key,'队列甲样本量 662',ACTOR);
      if(action==='delete') setMemoryDeleted(key,true,ACTOR);
      return {format:'answer',reply:'661',usedIds:[other!.id],gaps:[],confident:true};
    }}));
    const outcome=await answerFromRecord('队列甲样本量',{context:task.id},ACTOR,task,understanding());
    expect(exposed).toBeTrue();
    expect(outcome.status).toBe('notice');
    expect(JSON.stringify(outcome)).not.toContain('661');
  });

  for (const stage of ['rank','answer'] as const) test(`withdrawn evidence during ${stage} cannot reach a later model or the reply`,async()=>{
    const task=seeded();
    const p=provider({[stage]:(request:SemanticRequest)=>{
      db().db.query("UPDATE thread SET delivery='suppressed' WHERE task_id=?").run(task.id);
      const ids=request.candidates!.map(c=>c.id);
      return stage==='rank' ? {order:ids} : {format:'answer',reply:'44 [e1]',usedIds:[ids[0]],gaps:[],confident:true};
    }});
    install(p);
    const outcome=await answerFromRecord('队列甲的样本量是多少？',{context:task.id},ACTOR,task,understanding());
    expect(p.calls.map(c=>c.operation)).toEqual(stage==='rank'?['rank']:['rank','answer']);
    expect(outcome.status).toBe('notice');
    expect(JSON.stringify(outcome)).not.toContain('44');
  });

  test("a record question is ranked and answered from its authorized evidence", async () => {
    const task = seeded();
    const p = provider();
    install(p);
    const result = await intakeMessage("队列甲的样本量是多少？", { context: task.id }, ACTOR);
    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("44");
    expect(result.answer?.text).toContain("来源");
    expect(p.calls.map((call) => call.operation)).toEqual(["understand", "rank", "answer"]);
    expect(p.calls[1]!.candidates?.length).toBeGreaterThan(0);
    const decision = db().ledgerRows(task.id, 20).find((row) => row.action === "semantic.decide");
    expect(decision?.detail.action).toBe("answer");
    expect(Array.isArray(decision?.detail.answerEvidence)).toBeTrue();
    expect((decision?.detail.answerEvidence as string[]).length).toBeGreaterThan(0);
  });

  test('enabled Host record ranking keeps recent evidence alongside the semantic choice', async()=>{
    const previous = process.env.VICBOT_ASSOCIATIVE_RECALL;
    try {
      process.env.VICBOT_ASSOCIATIVE_RECALL='1';
      const task = seeded('星系巡天 光谱仪校准 蓝光');
      const next = personSaid('星系巡天 光谱仪校准 红光',task.id);
      db().db.query('UPDATE thread SET ts=ts+10000 WHERE id=?').run(next.id);
      const p = provider({rank:r=>({order:[...(r.candidates??[])].sort((a,b)=>Number(a.text?.includes('红光'))-Number(b.text?.includes('红光'))).map(c=>c.id)})});
      install(p);
      await answerFromRecord('星系巡天 光谱仪校准',{context:task.id},ACTOR,task,understanding({entities:[]}));
      const chosen = p.calls.find(c=>c.operation==='answer')?.candidates;
      expect(chosen?.[0]?.text).toContain('红光');
      expect(chosen?.some(c=>c.text?.includes('蓝光'))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.VICBOT_ASSOCIATIVE_RECALL;
      else process.env.VICBOT_ASSOCIATIVE_RECALL=previous;
    }
  });

  test("insufficient evidence becomes a gap for the worker, never a template answer", async () => {
    const task = seeded();
    const p = provider({
      answer: (request) => ({ format: "gap", reply: "仅有结论，没有方法。", usedIds: [(request.candidates ?? [])[0]?.id ?? "e1"], gaps: ["缺少方法学细节"], confident: false }),
    });
    install(p);
    const result = await intakeMessage("队列甲的方法是什么？", { context: task.id }, ACTOR);
    expect(result.task?.id).toBeTruthy();
    expect(result.task?.meta.semanticGaps).toContain("缺少方法学细节");
    expect(result.answer).toBeUndefined();
  });

  test("a stale or conflicting record is reported as a gap, not asserted", async () => {
    const task = seeded("旧结论：样本量 30。更正：样本量 44。");
    const p = provider({
      answer: (request) => ({ format: "gap", reply: "记录中有两个样本量。", usedIds: [(request.candidates ?? [])[0]?.id ?? "e1"], gaps: ["新旧样本量冲突"], confident: false }),
    });
    install(p);
    const result = await intakeMessage("队列甲现在的样本量是多少？", { context: task.id }, ACTOR);
    expect(result.task?.id).toBeTruthy();
    expect(result.task?.meta.semanticGaps).toContain("冲突");
  });

  test("an explicit raw-list request can be listed with its sources", async () => {
    const task = seeded();
    const p = provider({
      answer: (request) => ({ format: "list", reply: "记录中的相关条目如下。", usedIds: [(request.candidates ?? [])[0]?.id ?? "e1"], gaps: [], confident: true }),
    });
    install(p);
    const result = await intakeMessage("把原始记录列出来", { context: task.id }, ACTOR);
    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("记录中的相关条目如下");
    expect(result.answer?.text).toContain("来源");
  });

  test("a confident answer without evidence is refused, not asserted", async () => {
    const task = seeded();
    install(provider({
      answer: () => ({ format: "answer", reply: "没有依据的结论。", usedIds: [], gaps: [], confident: true }),
    }));
    await expect(intakeMessage("队列甲的样本量是多少？", { context: task.id }, ACTOR)).rejects.toMatchObject({ reason: "invalid-output" });
  });

  test("a reply citing only e2 is numbered and sourced as [2], not [1]", async () => {
    const task = createTask({ goal: "两份记录", route: "explore", effort: "quick" });
    personSaid("队列甲的样本量是 44", task.id);
    personSaid("队列甲的样本量复核为 45", task.id);
    const p = provider({
      answer: (request) => {
        const second = request.candidates?.[1]?.id ?? request.candidates?.[0]?.id ?? "e1";
        return { format: "answer", reply: "只采用复核值 [e2]。", usedIds: [second], gaps: [], confident: true };
      },
    });
    install(p);
    const result = await intakeMessage("队列甲的样本量是多少？", { context: task.id }, ACTOR);
    expect(result.answer?.text).toContain("[2]");
    expect(result.answer?.text).toContain("来源");
    expect(result.answer?.text).not.toContain("[1]");
  });

  test("a rank failure is explicit and leaves the original message retryable", async () => {
    const task = seeded();
    const p = provider({ rank: () => { throw new SemanticProviderError("provider-failed", "model offline", true); } });
    install(p);
    await expect(intakeMessage("队列甲的样本量是多少？", { context: task.id }, ACTOR)).rejects.toMatchObject({ reason: "provider-failed" });
    expect(db().tasks()).toHaveLength(1);
  });

  test("an external channel only offers evidence from its own conversation", async () => {
    const own = seeded("本聊天的样本量是 44", "telegram:42");
    const other = seeded("别的聊天的样本量是 99", "telegram:43");
    const p = provider();
    install(p);
    await intakeMessage("样本量是多少？", { context: own.id }, { device: "telegram:42", scope: "standard" });
    const rank = p.calls.find((call) => call.operation === "rank");
    expect(rank?.candidates?.some((candidate) => candidate.text?.includes("99"))).toBeFalse();
    expect(db().task(other.id)).toBeTruthy();
  });

  test("the semantic memory structure, including a non-English request, becomes a long-term note", async () => {
    const memory = { text: "静かな場所が好き甲", storageRequest: "覚えておいて", scope: "long" as const, area: "life" as const, visibility: "project" as const };
    install(provider({ understand: understanding({ intents: [{ kind: "request", confidence: 0.95 }], memory, execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false } }) }));
    const result = await intakeMessage("静かな場所が好き甲だと覚えておいて", {}, ACTOR);
    expect(result.task?.id).toBeTruthy();
    expect(longNotes().some((note) => note.text.includes("静かな場所が好き甲"))).toBeTrue();
  });

  test("an external chat cannot write the owner's long-term memory", async () => {
    const memory = { text: "静かな場所が好き乙", storageRequest: "覚えておいて", scope: "long" as const, area: "life" as const, visibility: "project" as const };
    install(provider({ understand: understanding({ intents: [{ kind: "request", confidence: 0.95 }], memory, execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false } }) }));
    const context = contextWithDevice("telegram:42");
    const result = await intakeMessage("静かな場所が好き乙だと覚えておいて", { context: context.id }, { device: "telegram:42", scope: "standard" });
    // The task is created, but the external customer's words do not become the owner's memory.
    expect(result.task?.id).toBeTruthy();
    expect(longNotes().some((note) => note.text.includes("静かな場所が好き乙"))).toBeFalse();
  });

  test("an external follow-up cannot write memory either", async () => {
    const context = contextWithDevice("telegram:42");
    const memory = { text: "静かな場所が好き丙", storageRequest: "覚えておいて", scope: "long" as const, area: "life" as const, visibility: "project" as const };
    install(provider({ understand: understanding({
      intents: [{ kind: "request", confidence: 0.95 }],
      memory,
      relation: "followup",
      references: [{ text: "this chat", targetId: context.id }],
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    }) }));
    const result = await intakeMessage("静かな場所が好き丙だと覚えておいて", { context: context.id }, { device: "telegram:42", scope: "standard" });
    expect(result.note?.taskId).toBe(context.id);
    expect(longNotes().some((note) => note.text.includes("静かな場所が好き丙"))).toBeFalse();
  });

  test("a memory structure whose text is not in the person's message writes nothing", async () => {
    const memory = { text: "完全に捏造された文", scope: "long" as const, area: "general" as const, visibility: "project" as const };
    install(provider({ understand: understanding({ intents: [{ kind: "request", confidence: 0.95 }], memory, execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false } }) }));
    await expect(intakeMessage("覚えておいて", {}, ACTOR)).rejects.toMatchObject({ reason: "invalid-output" });
    expect(longNotes().some((note) => note.text.includes("完全に捏造された文"))).toBeFalse();
  });

  test("answerFromRecord returns none when the authorized record has no hit", async () => {
    const task = createTask({ goal: "empty", route: "explore", effort: "quick" });
    install(provider());
    const outcome = await answerFromRecord("完全不存在的问题", { context: task.id }, ACTOR, task, understanding());
    expect(outcome.status).toBe("none");
  });
});
