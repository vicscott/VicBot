import { spyOn, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as model from '../src/engine/model-call';
import { authorizeMemoryOperation } from '../src/engine/memory-permission';
import type { MemoryManagerContext, MemoryAddArgs, MemoryQueryArgs, MemoryUpdateArgs, MemoryDeleteArgs } from '../src/memory/manager';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { db, Store, useStore } from '../src/store';
import { createTask } from '../src/engine/create';
import { hostSay, personSaid } from '../src/engine/host';
import {
  appendWorkingStateIncrement,
  buildUnifiedTurnContext,
  contextCrud,
  prepareContext,
  readWorkingState,
  saveAuxiliaryWorkingState,
  selectFactsForModel,
} from '../src/context/manager';
import { isRecallAllowedForTurn } from '../src/context/recall-policy';
import { memoryManager } from '../src/memory/manager';
import { ensureMemory, longNote, setLongNoteBackend } from '../src/wake/memory';
import { controlMemory, correctMemory } from '../src/memory-commit';
import { codeTool } from '../src/harness/pi-codemode';
import {
  buildHostPlanCPrompt,
  eligibleHostPlanC,
  emptyHostRunReceipts,
  prepareHostPlanCStage2,
  streamingPolicyForTurn,
  verifyHostPlanCDelivery,
} from '../src/engine/host-direct';
import { applyEventWithSemantics } from '../src/server';
import { piSdkEvents } from '../src/harness/pi-worker';
import { pumpBackgroundJobs, schedulePostDeliveryJobs } from '../src/wake/background';
import { setSemanticServiceForTest } from '../src/semantics';
import { semanticTestService } from './semantic-stub';
import { createConversation } from '../src/conversations';
import type { Actor } from '../src/engine/tasks';

const ACTOR: Actor = { device: 'local-test', scope: 'full' };

let memDir: string;
const prevMemDir = process.env.VICBOT_MEMORY_DIR;
const prevPlanC = process.env.VICBOT_HOST_PLAN_C;
const prevDebounce = process.env.VICBOT_BG_LLM_DEBOUNCE_MS;
const prevBgLlm = process.env.VICBOT_BACKGROUND_LLM;

beforeEach(() => {
  memDir = mkdtempSync(join(tmpdir(), 'vicbot-v10-test-'));
  process.env.VICBOT_MEMORY_DIR = memDir;
  process.env.VICBOT_HOST_PLAN_C = '1';
  process.env.VICBOT_BACKGROUND_LLM = '0';
  useStore(new Store(':memory:'));
  ensureMemory();
  setLongNoteBackend('sqlite');
});

afterEach(() => {
  rmSync(memDir, { recursive: true, force: true });
  setSemanticServiceForTest(semanticTestService());
  if (prevMemDir === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = prevMemDir;
  if (prevPlanC === undefined) delete process.env.VICBOT_HOST_PLAN_C;
  else process.env.VICBOT_HOST_PLAN_C = prevPlanC;
  if (prevDebounce === undefined) delete process.env.VICBOT_BG_LLM_DEBOUNCE_MS;
  else process.env.VICBOT_BG_LLM_DEBOUNCE_MS = prevDebounce;
  if (prevBgLlm === undefined) delete process.env.VICBOT_BACKGROUND_LLM;
  else process.env.VICBOT_BACKGROUND_LLM = prevBgLlm;
});

function chatTask(goal: string) {
  return createTask({
    goal,
    role: 'chat',
    route: 'explore',
    effort: 'quick',
    trust: 'read',
    meta: { actorScope: 'full', actorDevice: 'local-test', hostPlanC: '1' },
  });
}

// Replace only the Pi response. Exercise the real row, action, grant and revision checks.
async function authorize(ctx: MemoryManagerContext, action: 'add'|'query'|'update'|'delete', args: object, reads: {id:string;version:string}[]=[], allowed=true) {
  ctx.sourceRowId ??= personSaid(ctx.message,ctx.task.id).id;
  const stub = spyOn(model,'runToolFreeModel').mockResolvedValue({ok:true,text:JSON.stringify({allowed,confidence:1}),reason:null,detail:null,retryable:false,runId:null,model:null,usage:null});
  try { return await authorizeMemoryOperation(ctx,action,{...args},reads); }
  finally { stub.mockRestore(); }
}
async function save(ctx:MemoryManagerContext,args:MemoryAddArgs) {
  expect(await authorize(ctx,'add',args)).toBe(true);
  return memoryManager.add(ctx,args);
}
async function query(ctx:MemoryManagerContext,args:MemoryQueryArgs) {
  expect(await authorize(ctx,'query',args)).toBe(true);
  return memoryManager.query(ctx,args);
}
async function change(ctx:MemoryManagerContext,args:MemoryUpdateArgs) {
  const seen=await query(ctx,{id:args.id});
  if(!seen.note) throw Error('Missing update target');
  await authorize(ctx,'update',args,[{id:seen.note.id,version:String(seen.note.version)}]);
  return memoryManager.update(ctx,args);
}
async function remove(ctx:MemoryManagerContext,args:MemoryDeleteArgs) {
  const seen=await query(ctx,{id:args.id});
  if(!seen.note) throw Error('Missing deletion target');
  await authorize(ctx,'delete',args,[{id:seen.note.id,version:String(seen.note.version)}]);
  return memoryManager.delete(ctx,args);
}

describe('v10 Architecture Convergence', () => {
  test('single-use consent binds the exact operation, current speaker and content',async()=>{
    const message='不需要记住，实验代号 Cedarwind 共有52份。';
    const task=chatTask(message);
    const ctx={task,actor:ACTOR,message,sourceRowId:personSaid(message,task.id).id};
    const args={text:'实验代号 Cedarwind 共有52份',consentQuote:message};
    expect(await authorize(ctx,'add',args,[],false)).toBe(false);
    expect(memoryManager.add(ctx,args).committed).toBe(false);
    ctx.message='保存实验代号 Cedarwind 共有52份';
    ctx.sourceRowId=personSaid(ctx.message,task.id).id;
    args.consentQuote=ctx.message;
    expect(await authorize(ctx,'add',{...args,text:'实验代号 Cedarwind 共有999份'})).toBe(false);
    expect(await authorize(ctx,'add',args)).toBe(true);
    expect(memoryManager.add(ctx,{...args,text:'其他信息'}).committed).toBe(false);
    expect(memoryManager.add(ctx,args).committed).toBe(false);
    expect(await authorize(ctx,'add',args)).toBe(true);
    personSaid('取消',task.id);
    expect(memoryManager.add(ctx,args).committed).toBe(false);
  });
  test('ContextManager CRUD: add, update supersedes old value and invalidates derived items, delete removes temporary item', () => {
    const task = chatTask('一共84份问卷，7份没过筛选');
    const r1 = personSaid('一共84份问卷，7份没过筛选', task.id);
    const snap = prepareContext(task, 'req-ctx-1', null, 'mv-1')!;
    expect(snap).not.toBeNull();

    const totalAdded = contextCrud(snap, 'add', {
      kind: 'fact',
      object: '问卷',
      field: '总数',
      value: '84',
      unit: '份',
      sourceRow: r1.id,
    }) as { committed: boolean; item: { id: string; version: number } };
    expect(totalAdded.committed).toBe(true);

    const failedAdded = contextCrud(snap, 'add', {
      kind: 'fact',
      object: '问卷',
      field: '未过筛选',
      value: '7',
      unit: '份',
      sourceRow: r1.id,
    }) as { committed: boolean; item: { id: string } };
    expect(failedAdded.committed).toBe(true);

    const derived = contextCrud(snap, 'add', {
      kind: 'fact',
      object: '问卷',
      field: '剩余有效',
      value: '77',
      unit: '份',
      derivedFrom: [totalAdded.item.id, failedAdded.item.id],
    }) as { committed: boolean; item: { id: string } };
    expect(derived.committed).toBe(true);

    // Updating total from 84 -> 70 must keep failed=7 intact, supersede 84, and invalidate derived=77!
    const updated = contextCrud(snap, 'update', {
      id: totalAdded.item.id,
      value: '70',
      expectedItemVersion: 1,
    }) as { committed: boolean; item: { id: string; version: number; value: string }; supersededId: string; invalidatedDerived: string[] };
    expect(updated.committed).toBe(true);
    expect(updated.item.value).toBe('70');
    expect(updated.item.version).toBe(2);
    expect(updated.supersededId).toBe(totalAdded.item.id);
    expect(updated.invalidatedDerived).toContain(derived.item.id);

    // Query active facts: 70 and 7 remain active; 84 and 77 are superseded.
    const active = contextCrud(snap, 'query', {}) as { facts: Array<{ field: string; value: string; status: string }> };
    expect(active.facts.some(f => f.field === '总数' && f.value === '70')).toBe(true);
    expect(active.facts.some(f => f.field === '未过筛选' && f.value === '7')).toBe(true);
    expect(active.facts.some(f => f.field === '剩余有效' && f.value === '77')).toBe(false);

    // Query with includeSuperseded=true still exposes historical 84!
    const withHist = contextCrud(snap, 'query', { includeSuperseded: true }) as { facts: Array<{ field: string; value: string; status: string }> };
    expect(withHist.facts.some(f => f.field === '总数' && f.value === '84' && f.status === 'superseded')).toBe(true);

    // Temporary assumption can be added and deleted cleanly.
    const assumption = contextCrud(snap, 'add', { kind: 'assumption', field: '假设淘汰率', value: '10%', scope: 'turn' }) as { item: { id: string } };
    const removed = contextCrud(snap, 'delete', { id: assumption.item.id }) as { committed: boolean; removedId: string };
    expect(removed.committed).toBe(true);
    expect(removed.removedId).toBe(assumption.item.id);
  });

  test('MemoryManager CRUD: consentQuote, same-chat update, cross-chat readonly receipt, recall-off zero-leak, no permanent delete', async () => {
    const task1 = chatTask('请记住我的青梧项目：当前共有52份有效样本');
    const row1 = personSaid('请记住我的青梧项目：当前共有52份有效样本', task1.id);

    // 1. Missing/fabricated consentQuote is deterministically rejected.
    const badConsent = memoryManager.add(
      { task: task1, actor: ACTOR, message: '请记住我的青梧项目：当前共有52份有效样本', sourceRowId: row1.id },
      { text: '青梧项目：52份有效样本', consentQuote: '这句话不在原消息里' },
    );
    expect(badConsent.committed).toBe(false);
    expect(badConsent.error).toBe('consent-quote-not-in-message');

    // 2. Global scope requires confirmation (never silent write).
    const globalTry = memoryManager.add(
      { task: task1, actor: ACTOR, message: '请记住我的青梧项目：当前共有52份有效样本', sourceRowId: row1.id },
      { text: '青梧项目：52份有效样本', consentQuote: '请记住我的青梧项目', visibility: 'global' },
    );
    expect(globalTry.committed).toBe(false);
    expect(globalTry.requiresConfirmation).toBe(true);

    // 3. Valid project-scoped add commits directly and returns real receipt.
    const saved = await save(
      { task: task1, actor: ACTOR, message: '请记住我的青梧项目：当前共有52份有效样本', sourceRowId: row1.id },
      { text: '青梧项目：当前共有52份有效样本', consentQuote: '请记住我的青梧项目', topic: '青梧项目', area: 'research' },
    );
    expect(saved.committed).toBe(true);
    const noteId = saved.note!.id;
    expect(saved.note!.version).toBe(1);

    // 4. Cross-conversation query sees note as readonly (editableHere=false), and update refuses with source receipt!
    const another = chatTask('青梧项目');
    db().putTask({...another,meta:{...another.meta,projectId:'unrelated',projectBound:'1'}});
    const isolated = await query({task:another,actor:ACTOR,message:'查询青梧项目'}, {id:noteId});
    expect(isolated.found).toBe(false);
    expect(JSON.stringify(isolated)).not.toContain('52份');
    const task2 = chatTask('把青梧项目改成49份');
    personSaid('把青梧项目改成49份', task2.id);
    const queriedForeign = await query(
      { task: task2, actor: ACTOR, message: '把青梧项目改成49份' },
      { query: '青梧项目' },
    ) as { notes: Array<{ id: string; version: number; editableHere: boolean }> };
    expect(queriedForeign.notes.length).toBe(1);
    expect(queriedForeign.notes[0]!.editableHere).toBe(false);

    const recordedSources: Array<{ id: string; version: string; readonly?: boolean }> = [];
    const foreignUpdate = await change(
      { task: task2, actor: ACTOR, message: '把青梧项目改成49份', onNoteSource: s => recordedSources.push(s) },
      { id: noteId, expectedVersion: 1, consentQuote: '把青梧项目改成49份', text: '青梧项目：当前共有49份有效样本' },
    );
    expect(foreignUpdate.committed).toBe(false);
    expect(foreignUpdate.error).toBe('cross-conversation-readonly');
    expect(recordedSources.some(s => s.id === noteId && s.readonly === true)).toBe(true);

    // 5. Original conversation update with wrong expectedVersion fails; matching version commits v2.
    const wrongVer = await change(
      { task: task1, actor: ACTOR, message: '复核完剩49份，帮我改一下青梧项目记忆' },
      { id: noteId, expectedVersion: 99, consentQuote: '帮我改一下青梧项目记忆', text: '青梧项目：当前共有49份有效样本' },
    );
    expect(wrongVer.committed).toBe(false);
    expect(wrongVer.error).toBe('version-conflict');
    expect(longNote(noteId)?.version).toBe(1);

    const okUpdate = await change(
      { task: task1, actor: ACTOR, message: '复核完剩49份，帮我改一下青梧项目记忆' },
      { id: noteId, expectedVersion: 1, consentQuote: '帮我改一下青梧项目记忆', text: '青梧项目：当前共有49份有效样本' },
    );
    expect(okUpdate.committed).toBe(true);
    expect(okUpdate.version).toBe(2);
    expect(longNote(noteId)?.text).toContain('49份');

    // 6. Model-initiated delete NEVER permanently erases and always requires user confirmation.
    const delTry = await remove(
      { task: task1, actor: ACTOR, message: '删掉青梧项目这条记忆' },
      { id: noteId, expectedVersion: 2, consentQuote: '删掉青梧项目这条记忆', mode: 'soft-delete' },
    );
    expect(delTry.committed).toBe(false);
    expect(delTry.requiresConfirmation).toBe(true);
    expect(delTry.permanentEraseAllowed).toBe(false);
    expect(longNote(noteId)?.deleted).toBeFalsy();

    // 7. After user disables recall, query from another chat leaks ZERO notes and ZERO raw messages!
    controlMemory(noteId, { recall: false }, ACTOR);
    const task3 = chatTask('青梧项目现在有多少有效样本？');
    const afterOff = await query(
      { task: task3, actor: ACTOR, message: '青梧项目现在有多少有效样本？' },
      { query: '青梧项目' },
    ) as { notes: unknown[]; knowledgeHits: unknown[] };
    expect(afterOff.notes).toHaveLength(0);
    expect(afterOff.knowledgeHits).toHaveLength(0);
  });

  test('Code Mode sandbox exposes nested tools.context.* and tools.memory.* namespaces plus api("context")/api("memory")', async () => {
    const called: string[] = [];
    const tool = codeTool(
      ['context__query', 'context__add', 'memory__query', 'memory__add'],
      async () => {},
      async (_parent, name, args) => {
        called.push(name);
        if (name === 'context__query') return { ok: true, tool: name, result: { version: 'v1', facts: [] } };
        if (name === 'memory__query') return { ok: true, tool: name, result: { ok: true, hits: [{ kind: 'note', id: 'mn_1', version: 2, snippet: '49份' }] } };
        return { ok: true, tool: name, result: { version: 'v1', received: args } };
      },
    );

    const out = await tool.execute(
      'call-1',
      {
        code: `
          const [ctx, mem, ctxApi, memApi] = await Promise.all([
            tools.context.query({}),
            tools.memory.query({ query: "青梧" }),
            api("context"),
            api("memory"),
          ]);
          return {
            ctxVersion: ctx.result.version,
            memCount: mem.result.hits.length,
            hasCtxApi: String(ctxApi).includes("context"),
            hasMemApi: String(memApi).includes("memory"),
          };
        `,
      },
      new AbortController().signal,
      undefined,
      undefined as never,
    );
    const parsed = JSON.parse((out.content[0] as { text: string }).text);
    expect(parsed.ctxVersion).toBe('v1');
    expect(parsed.memCount).toBe(1);
    expect(parsed.hasCtxApi).toBe(true);
    expect(parsed.hasMemApi).toBe(true);
    expect(called.sort()).toEqual(['context__query', 'memory__query']);
  });

  test('Host Plan C bypasses serial talk.understand for ordinary Talk and recovers full history from SQLite on session wipe', async () => {
    let semanticCalls = 0;
    setSemanticServiceForTest({
      understand() {
        semanticCalls++;
        throw new Error('Plan C should NOT call talk.understand');
      },
    } as never);

    expect(eligibleHostPlanC('一共84份问卷，7份没过筛选', {}, ACTOR)).toBe(true);
    expect(eligibleHostPlanC('https://arxiv.org/abs/2401.00001', {}, ACTOR)).toBe(false);
    expect(eligibleHostPlanC('/status', {}, ACTOR)).toBe(false);
    expect(eligibleHostPlanC('普通问题', { attachments: ['a1'] }, ACTOR)).toBe(false);
    expect(eligibleHostPlanC('普通问题', {}, { device: 'wecom-kf:u1', scope: 'full' })).toBe(false);
    expect(eligibleHostPlanC('普通问题', {}, { device: 'local', scope: 'notify' })).toBe(false);

    const conv = createConversation({ type: 'talk.create', id: 'c-planc-1' }, ACTOR) as { conversation: { id: string } };
    const r1 = await applyEventWithSemantics(
      { type: 'say', id: 'msg-1', clientMsgId: 'cm-1', conversationId: conv.conversation.id, text: '一共84份问卷，7份没过筛选，剩多少？' },
      ACTOR,
    ) as { task: { id: string; meta: Record<string, string> } };
    expect(semanticCalls).toBe(0);
    expect(r1.task.meta.hostPlanC).toBe('1');

    // Simulate delivered host reply + Turn 2 correction + Pi native session loss recovery.
    hostSay('84 - 7 = 77份。', r1.task.id, 'report');
    personSaid('哦不对，总数其实是70份，前面说错了', r1.task.id);
    hostSay('更新为70份后，剩余 70 - 7 = 63份。', r1.task.id, 'report');
    personSaid('核对一下现在总数、原来总数和没过筛选的各是多少？', r1.task.id);

    const delta = buildHostPlanCPrompt(db().task(r1.task.id)!, 'delta', '核对一下现在总数、原来总数和没过筛选的各是多少？');
    expect(delta.prompt).toBe('核对一下现在总数、原来总数和没过筛选的各是多少？');
    expect(delta.system.length).toBeLessThan(3_000);

    const recovered = buildHostPlanCPrompt(db().task(r1.task.id)!, 'recovery', '核对一下现在总数、原来总数和没过筛选的各是多少？');
    expect(recovered.prompt).toContain('84份问卷');
    expect(recovered.prompt).toContain('70份');
    expect(recovered.prompt).toContain('63份');
  });

  test('Safe-path live streaming: piSdkEvents emits text_delta only for text_delta updates', () => {
    const ev1 = piSdkEvents({
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '还剩', partial: {} },
    } as never);
    expect(ev1).toEqual([{ kind: 'text_delta', delta: '还剩' }]);

    const ev2 = piSdkEvents({
      type: 'message_update',
      message: { role: 'assistant', content: [] },
      assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'secret', partial: {} },
    } as never);
    expect(ev2).toEqual([]);
  });

  test('Decision 4A: short Turn 1 enqueues only Priority 0 local jobs; LLM jobs respect idle debounce', async () => {
    process.env.VICBOT_BG_LLM_DEBOUNCE_MS = '60000';
    const task = chatTask('84份中7份没过');
    personSaid('84份中7份没过', task.id);
    db().patchTask(task.id, { status: 'done', result: '77份' });

    schedulePostDeliveryJobs(task.id, 'conv-bg-1');
    const jobs = db().db.query('SELECT kind, priority, state FROM background_jobs ORDER BY priority, kind').all() as Array<{ kind: string; priority: number; state: string }>;
    expect(jobs.map(j => j.kind)).toEqual(['prepare-next-context', 'update-index']);
    expect(jobs.every(j => j.priority === 0)).toBe(true);

    // Long title triggers Priority 1 update-title, which stays queued during 60s debounce while Priority 0 runs immediately.
    const longTask = chatTask('这是一个超过二十六个字符的非常非常长的科研课题讨论标题用来测试后台防抖调度机制');
    personSaid('这是一个超过二十六个字符的非常非常长的科研课题讨论标题用来测试后台防抖调度机制', longTask.id);
    db().patchTask(longTask.id, { status: 'done', result: '好的' });
    schedulePostDeliveryJobs(longTask.id, 'conv-bg-2');

    await pumpBackgroundJobs();
    const after = db().db.query("SELECT kind, state FROM background_jobs WHERE conversation_id='conv-bg-2' ORDER BY kind").all() as Array<{ kind: string; state: string }>;
    expect(after).toEqual([
      { kind: 'prepare-next-context', state: 'done' },
      { kind: 'update-index', state: 'done' },
      { kind: 'update-title', state: 'queued' },
    ]);
  });

  test('BUG-01: MemoryManager rejects un-authorized substrings, recall questions, and fabricated numbers', () => {
    const task = chatTask('一共84份问卷，7份没过筛选');
    const r1 = personSaid('一共84份问卷，7份没过筛选', task.id);

    // Copying a non-authorizing substring from the message MUST be rejected
    const noAuth = memoryManager.add(
      { task, actor: ACTOR, message: '一共84份问卷，7份没过筛选', sourceRowId: r1.id },
      { text: '一共84份问卷，7份没过筛选', consentQuote: '一共84份问卷' },
    );
    expect(noAuth.committed).toBe(false);
    expect(noAuth.error).toBe('authorization-required');

    // A pure recall question MUST NOT authorize saving
    const qTry = memoryManager.add(
      { task, actor: ACTOR, message: '你还记得青梧项目有多少份吗？', sourceRowId: r1.id },
      { text: '青梧项目有52份', consentQuote: '还记得' },
    );
    expect(qTry.committed).toBe(false);

    // Fabricated numeric value not in user message MUST be rejected even with explicit "请记住"
    const fabricated = memoryManager.add(
      { task, actor: ACTOR, message: '请记住我的青梧项目有52份样本', sourceRowId: r1.id },
      { text: '青梧项目有999份样本', consentQuote: '请记住我的青梧项目' },
    );
    expect(fabricated.committed).toBe(false);
    expect(fabricated.error).toBe('authorization-required');
  });

  test('BUG-02 & BUG-03: Recall prohibition blocks Stage 2 clues and MemoryManager; disabled notes leak zero titles', async () => {
    const task1 = chatTask('请记住我的青梧项目：52份样本');
    const r1 = personSaid('请记住我的青梧项目：52份样本', task1.id);
    const saved = await save(
      { task: task1, actor: ACTOR, message: '请记住我的青梧项目：52份样本', sourceRowId: r1.id },
      { text: '青梧项目：52份样本', consentQuote: '请记住我的青梧项目', topic: '青梧项目' },
    );
    expect(saved.committed).toBe(true);
    const noteId = saved.note!.id;

    // BUG-02: "别查以前的记忆" stops Stage 2 clues AND MemoryManager.query BEFORE any lookup
    const deniedMsg = '别查以前的记忆，只看当前对话，青梧项目有多少份？';
    expect(prepareHostPlanCStage2(deniedMsg, {}, ACTOR, "denied").prep.memoryHits).toHaveLength(0);
    expect(isRecallAllowedForTurn({...task1,meta:{...task1.meta,conversationOnly:'1'}})).toBe(false);
    const stage2Denied = prepareHostPlanCStage2(deniedMsg, {}, ACTOR, 'dig-denied');
    expect(stage2Denied.prep.memoryHits).toHaveLength(0);
    expect(stage2Denied.clues).toBeNull();
    expect(stage2Denied.prep.memoryHits).toHaveLength(0);

    const task2 = chatTask(deniedMsg);
    const deniedQuery = memoryManager.query(
      { task: task2, actor: ACTOR, message: deniedMsg },
      { query: '青梧项目' },
    ) as { recallProhibited?: boolean; notes: unknown[] };
    expect(deniedQuery.recallProhibited).toBe(true);
    expect(deniedQuery.notes).toHaveLength(0);

    // BUG-03: Disable recall -> zero title disclosure across Stage 2, query, foreign update, foreign delete
    controlMemory(noteId, { recall: false }, ACTOR);
    const stage2AfterOff = prepareHostPlanCStage2('青梧项目有多少份？', {}, ACTOR, 'dig-off');
    expect(stage2AfterOff.clues).toBeNull();
    expect(stage2AfterOff.prep.memoryHits).toHaveLength(0);

    const task3 = chatTask('把青梧项目改成49份');
    const foreignUpd = memoryManager.update(
      { task: task3, actor: ACTOR, message: '把青梧项目改成49份' },
      { id: noteId, expectedVersion: 2, consentQuote: '改成49份', text: '青梧项目：49份' },
    );
    expect(foreignUpd.committed).toBe(false);
    expect(foreignUpd.error).toBe('not-found');
    expect(JSON.stringify(foreignUpd)).not.toContain('青梧项目');

    const foreignDel = memoryManager.delete(
      { task: task3, actor: ACTOR, message: '删除青梧项目记忆' },
      { id: noteId, expectedVersion: 2, consentQuote: '删除青梧项目记忆' },
    );
    expect(foreignDel.committed).toBe(false);
    expect(foreignDel.error).toBe('not-found');
    expect(JSON.stringify(foreignDel)).not.toContain('青梧项目');
  });

  test('BUG-04: ContextManager recovery omits historical Host replies citing updated or recall-disabled memories', async () => {
    const task1 = chatTask('请记住青梧项目：52份样本');
    const r1 = personSaid('请记住青梧项目：52份样本', task1.id);
    const saved = await save(
      { task: task1, actor: ACTOR, message: '请记住青梧项目：52份样本', sourceRowId: r1.id },
      { text: '青梧项目：52份样本', consentQuote: '请记住青梧项目', topic: '青梧项目' },
    );
    const noteId = saved.note!.id;

    // Chat 2 previously answered "52份" citing noteId@v1
    const task2 = chatTask('青梧项目有多少份？');
    personSaid('青梧项目有多少份？', task2.id);
    const answerRow = hostSay('青梧项目目前有52份样本。', task2.id, 'report');
    db().db.query('INSERT INTO answer_note_source(answer_id,note_id,version) VALUES(?,?,?)')
      .run(answerRow.id, noteId, '1');

    // While v1 is still active and recall=true, recovery keeps the reply
    const beforeChange = buildUnifiedTurnContext(task2, 'recovery', '再确认一下？', { allowRecall: true });
    expect(beforeChange.omittedStaleReplies).toBe(0);
    expect(beforeChange.prompt).toContain('52份样本');

    // After M1 is updated to v2 (or recall disabled), recovery MUST omit stale A1!
    correctMemory(noteId, '青梧项目：49份样本', ACTOR);
    const afterUpdate = buildUnifiedTurnContext(task2, 'recovery', '再确认一下？', { allowRecall: true });
    expect(afterUpdate.omittedStaleReplies).toBe(1);
    expect(afterUpdate.prompt).not.toContain('52份样本');

    // And when recall is disabled for the turn, recovery also omits memory-cited replies
    const afterProhibit = buildUnifiedTurnContext(task2, 'recovery', '别查历史记忆，再确认一下？', { allowRecall: false });
    expect(afterProhibit.omittedStaleReplies).toBe(1);
    expect(afterProhibit.prompt).not.toContain('52份样本');
  });

  test('BUG-05 & BUG-06: Background never overwrites committed facts, and >24 facts persist completely without truncation', () => {
    const task = chatTask('记录多组实验参数');
    const r1 = personSaid('记录多组实验参数', task.id);
    const snap = prepareContext(task, 'req-35', null, 'mv-1')!;
    const cid = snap.identity.conversation ?? task.id;

    // BUG-06: Add 35 distinct authoritative facts -> ALL 35 must persist durably in SQLite!
    for (let i = 1; i <= 35; i++) {
      const res = contextCrud(snap, 'add', {
        kind: 'fact',
        object: `样本组${i}`,
        field: `指标${i}`,
        value: `${i * 10}`,
        sourceRow: r1.id,
      }) as { committed: boolean };
      expect(res.committed).toBe(true);
    }
    const persisted = readWorkingState(cid)!;
    expect(persisted.facts.length).toBe(35);

    // Model view dynamically prunes to <=24 without touching SQLite persistence
    const modelView = selectFactsForModel(persisted.facts as never, '样本组1', 24);
    expect(modelView.selected.length).toBe(24);
    expect(modelView.totalActive).toBe(35);
    expect(modelView.truncated).toBe(true);
    expect(readWorkingState(cid)!.facts.length).toBe(35);

    // BUG-05: Background auxiliary save & incremental merge NEVER overwrite or erase the 35 facts!
    const auxOk = saveAuxiliaryWorkingState({
      conversationId: cid,
      taskId: task.id,
      sourceVersion: snap.identity.revision,
      summary: '后台摘要更新',
      focus: '样本组1',
      topics: ['实验参数'],
    });
    expect(auxOk).toBe(true);
    expect(readWorkingState(cid)!.facts.length).toBe(35);
    expect(readWorkingState(cid)!.summary).toBe('后台摘要更新');

    // Incremental merge skips conflicting field "指标1" and rejects stale revision
    const staleInc = appendWorkingStateIncrement({
      conversationId: cid,
      taskId: task.id,
      expectedSourceVersion: 'stale-version-xyz',
      addFacts: [{ label: '指标1', value: '错误覆盖值' }],
    });
    expect(staleInc).toBe(false);

    const freshInc = appendWorkingStateIncrement({
      conversationId: cid,
      taskId: task.id,
      expectedSourceVersion: snap.identity.revision,
      addFacts: [
        { label: '指标1', value: '不应该覆盖已提交值' },
        { label: '新增观察', value: '批内稳定' },
      ],
    });
    expect(freshInc).toBe(true);
    const afterInc = readWorkingState(cid)!;
    expect(afterInc.facts.length).toBe(36);
    expect(afterInc.facts.find(f => f.field === '指标1')?.value).toBe('10');
    expect(afterInc.facts.find(f => f.field === '新增观察')?.value).toBe('批内稳定');
  });

  test('BUG-07 & BUG-08: Turn-scoped temporary assumptions auto-expire and multi-hop M1->F1->F2->F3 invalidates completely', async () => {
    // 1. Multi-hop M1 -> F1 -> F2 -> F3 transitive invalidation
    const memTask = chatTask('请记住青梧项目基线：100份');
    const mr1 = personSaid('请记住青梧项目基线：100份', memTask.id);
    const memRes = await save(
      { task: memTask, actor: ACTOR, message: '请记住青梧项目基线：100份', sourceRowId: mr1.id },
      { text: '青梧项目基线：100份', consentQuote: '请记住青梧项目基线', topic: '青梧基线' },
    );
    const m1Id = memRes.note!.id;

    const workTask = chatTask('按青梧基线分析');
    const wr1 = personSaid('按青梧基线分析', workTask.id);
    expect((await query({task:workTask,actor:ACTOR,message:wr1.text,sourceRowId:wr1.id},{id:m1Id})).found).toBe(true);
    const snap1 = prepareContext(workTask, 'req-chain-1', null, 'mv-1')!;
    const cid = snap1.identity.conversation ?? workTask.id;

    const f1 = (contextCrud(snap1, 'add', {
      kind: 'fact', field: '基线样本', value: '100', sourceRow: wr1.id,
      dependencies: [{ kind: 'note', id: m1Id, version: '1' }],
    }) as { item: { id: string } }).item;
    const f2 = (contextCrud(snap1, 'add', {
      kind: 'fact', field: '计算有效数', value: '90', derivedFrom: [f1.id],
    }) as { item: { id: string } }).item;
    const f3 = (contextCrud(snap1, 'add', {
      kind: 'fact', field: '分析结论', value: '达标', derivedFrom: [f2.id],
    }) as { item: { id: string } }).item;

    // Also add a turn-scoped temporary assumption + derived fact at Turn 1
    const tempA = (contextCrud(snap1, 'add', {
      kind: 'assumption', field: '临时淘汰率假设', value: '15%', scope: 'turn',
    }) as { item: { id: string } }).item;
    const tempDerived = (contextCrud(snap1, 'add', {
      kind: 'fact', field: '假设下预计剩余', value: '85', derivedFrom: [tempA.id],
    }) as { item: { id: string } }).item;

    expect(JSON.stringify(contextCrud(snap1,'query',{},false))).not.toContain(f3.id);
    expect(buildUnifiedTurnContext(workTask,'recovery','核对',{allowRecall:false}).prompt).not.toContain(f3.id);
    expect(JSON.stringify(contextCrud(snap1,'query',{},true))).toContain(f3.id);
    // BUG-07: User sends Turn 2 -> cutoff advances past originRow -> temporary assumption auto-expires AND invalidates tempDerived!
    personSaid('接下来看正式结果', workTask.id);
    const snap2 = prepareContext(workTask, 'req-chain-2', null, 'mv-1')!;
    const qAfterTurn2 = contextCrud(snap2, 'query', { includeSuperseded: true }) as { facts: Array<{ id: string; status: string }> };
    expect(qAfterTurn2.facts.find(f => f.id === tempA.id)?.status).toBe('expired');
    expect(qAfterTurn2.facts.some(f=>f.id===tempDerived.id)).toBe(false);
    expect(readWorkingState(cid)?.facts.find(f=>f.id===tempDerived.id)?.status).toBe('invalidated');
    // Meanwhile F1, F2, F3 are still active before M1 changes
    expect(qAfterTurn2.facts.find(f => f.id === f3.id)?.status).toBe('current');

    // BUG-08: Updating M1 (v1 -> v2) transitively invalidates F1 -> F2 -> F3 ALL THREE HOPS!
    correctMemory(m1Id, '青梧项目基线：80份', ACTOR);
    const afterM1Update = readWorkingState(cid)!;
    expect(afterM1Update.facts.find(f => f.id === f1.id)?.status).toBe('invalidated');
    expect(afterM1Update.facts.find(f => f.id === f2.id)?.status).toBe('invalidated');
    expect(afterM1Update.facts.find(f => f.id === f3.id)?.status).toBe('invalidated');
  });

  test('BUG-09 & BUG-10: Host delivery guard enforces real write receipts & live versions; streaming policy gates by scenario', async () => {
    const task = chatTask('请记住青梧项目：52份');
    const r1 = personSaid('请记住青梧项目：52份', task.id);

    // No text alone proves a draft is safe to publish.
    expect(streamingPolicyForTurn(task, '用一句话解释什么是p值')).toBe('buffered');
    expect(streamingPolicyForTurn(task, '只回答现在还剩多少，其他别写')).toBe('buffered');
    expect(streamingPolicyForTurn(task, '请记住我的青梧项目：52份样本')).toBe('buffered');
    expect(streamingPolicyForTurn(task, '青梧项目现在有多少有效样本？')).toBe('buffered');
    expect(streamingPolicyForTurn({ ...task, meta: { ...task.meta, planCClues: 'match' } }, '帮我看一下')).toBe('buffered');

    // BUG-09: Claiming "已记住" without a real committed write receipt fails delivery guard -> rework
    const unbacked = verifyHostPlanCDelivery({
      task,
      latestAsk: '请记住青梧项目：52份',
      reply: '已记住：青梧项目有52份样本。',
      allowRecall: true,
      receipts: emptyHostRunReceipts(),
    });
    expect(unbacked.ok).toBe(false);
    expect(unbacked.action).toBe('block');
    expect(unbacked.code).toBe('unverified-host-reply');

    // With a real committed receipt for a live note, delivery guard passes!
    const saved = await save(
      { task, actor: ACTOR, message: '请记住青梧项目：52份', sourceRowId: r1.id },
      { text: '青梧项目：52份', consentQuote: '请记住青梧项目' },
    );
    const noResults = emptyHostRunReceipts();
    noResults.usedMemoryQuery = true;
    noResults.evidence = [];
    const empty = verifyHostPlanCDelivery({task,latestAsk:'根据之前的笔记查询',reply:'49份。',allowRecall:true,receipts:noResults});
    expect(empty.replacement).toContain('无法据此确认');
    expect(empty.replacement).not.toContain('49');
    expect(verifyHostPlanCDelivery({task,latestAsk:'禁止召回',reply:'49份。',allowRecall:false,receipts:noResults}).ok).toBe(false);
    const receipts = emptyHostRunReceipts();
    receipts.writeCommits.push({ action: 'add', id: saved.note!.id, version: String(saved.note!.version) });
    receipts.evidence=[{kind:'note',id:saved.note!.id,version:String(saved.note!.version),text:saved.note!.text}];
    receipts.review={kind:'add',refs:[0]};
    const backed = verifyHostPlanCDelivery({
      task,
      latestAsk: '请记住青梧项目：52份',
      reply: '已记住：青梧项目有52份样本。',
      allowRecall: true,
      receipts,
    });
    expect(backed.ok).toBe(true);

    // If that note was disabled before delivery, delivery guard blocks!
    controlMemory(saved.note!.id, { recall: false }, ACTOR);
    const revoked = verifyHostPlanCDelivery({
      task,
      latestAsk: '请记住青梧项目：52份',
      reply: '已记住：青梧项目有52份样本。',
      allowRecall: true,
      receipts,
    });
    expect(revoked.ok).toBe(false);
    expect(revoked.action).toBe('block');
    expect(revoked.code).toBe('source-memory-invalidated');

    // Recall prohibition breach blocks delivery!
    const breachReceipts = emptyHostRunReceipts();
    breachReceipts.usedMemoryQuery = true;
    const breach = verifyHostPlanCDelivery({
      task,
      latestAsk: '别查以前的记忆',
      reply: '根据之前的记录是52份',
      allowRecall: false,
      receipts: breachReceipts,
    });
    expect(breach.ok).toBe(false);
    expect(breach.action).toBe('block');
    expect(breach.code).toBe('recall-prohibition-breach');
  });
});
