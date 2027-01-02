import { traceById } from '../src/trace';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { intakeMessage } from '../src/engine/intake';
import type { Actor } from '../src/engine/tasks';
import { setSemanticServiceForTest } from '../src/semantics';
import { SemanticService } from '../src/semantics/service';
import type { SemanticProvider, SemanticProviderCall, SemanticRequest } from '../src/semantics/types';
import { Store, db, useStore } from '../src/store';
import { attachTurn, createConversation, conversation } from '../src/conversations';
import { isolateSemanticMemory } from './semantic-memory-fixture';

const ACTOR: Actor = { device: 'talk-candidate-test', scope: 'full' };
const conversationId = 'candidate-conversation';

function provider(review: 'pass' | 'fail' | 'combined') {
  const calls: SemanticRequest[] = [];
  const implementation: SemanticProvider & { calls: SemanticRequest[] } = {
    id: 'candidate-fixture',
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      if (call.request.operation === 'understand') return {
        model: 'candidate-fixture-model',
        output: {
          language: 'en', intents: [{ kind: 'smalltalk', confidence: 1 }], entities: [], references: [],
          relation: 'new', informationNeed: 'greet the person', freshness: 'none', conditions: [],
          talkNeeds: { plugin: false, memory: false, needsMaterial: false, refersToFile: false, wantsImage: false,
            conferenceSchedule: false, recallEarlierConversation: false },
          ...(review==='combined'?{candidateClaims:[]}:{}),
          candidateReply: 'Hello! Good to hear from you.',
          needsClarification: false, clarification: null, capabilityIds: [], memory: null, personalQuery: null,
          execution: { route: 'explore', effort: 'quick', shape: 'single', web: false, research: false, chat: true, knowledgeOnly: false },
        },
      };
      if (review === 'fail') throw new Error('review unavailable');
      const values: Record<string, unknown> = {};
      for (const field of call.request.fields ?? []) {
        if (field.name === 'needsMaterial') values[field.name] = false;
        else if (field.name === 'refersToFile' || field.name === 'wantsImage' || field.name === 'conferenceSchedule' || field.name === 'recallEarlierConversation') values[field.name] = false;
        else if (field.name === 'describesImage' || field.name === 'claimsOriginal' || field.name === 'acknowledgesMissingMaterial' || field.name === 'asksForMaterial' || field.name === 'reportsGap') values[field.name] = false;
        else if (field.name === 'attributionClaims' || field.name === 'hypothesisAsFact') values[field.name] = [];
      }
      return { model: 'candidate-fixture-model', output: { values } };
    },
  };
  return implementation;
}

function freshTalk() {
  return (createConversation({ type: 'talk.create' }, ACTOR) as { conversation: { id: string } }).conversation.id;
}

function install(review: 'pass' | 'fail' | 'combined') {
  const scripted = provider(review);
  setSemanticServiceForTest(new SemanticService({ provider: scripted, cacheTtlMs: 0 }));
  return scripted;
}


describe('same-turn Talk candidate', () => {
  isolateSemanticMemory();
  beforeEach(() => useStore(new Store(':memory:')));
  afterEach(() => setSemanticServiceForTest(null));

  test('delivers an eligible fresh candidate after exactly one understanding and one normal Talk review call', async () => {
    const scripted = install('pass');
    const id = freshTalk();
    const result = await intakeMessage('hi', { fresh: true, conversationId: id }, ACTOR);
    expect(result.answer?.text).toBe('Hello! Good to hear from you.');
    expect(result.task?.role).toBe('chat');
    expect(result.task?.status).toBe('done');
    expect(traceById(result.traceId!)).toMatchObject({answerRow:result.answer!.id,answerAt:result.answer!.ts,status:'answered'});
    const attached = attachTurn(id, result, ACTOR);
    expect(conversation(id).executionId).toBe(result.task!.id);
    const visible = db().conversationRows(id, 0).filter(row => row.taskId === result.task!.id);
    expect(visible.map(row => [row.author, row.text])).toEqual([
      ['person', 'hi'],
      ['host', 'Hello! Good to hear from you.'],
    ]);
    expect(attached.answer?.conversationId).toBe(id);
    expect(scripted.calls.map(call => call.operation)).toEqual(['understand', 'extract']);
    const review = db().ledgerRows().find(entry => entry.action === 'talk.candidate.review');
    expect(review?.detail).toMatchObject({ outcome: 'accepted', sourceRunId: null });
  });

  test('v8 handles a conversational draft and its empty claim inventory in one call', async()=>{
    const scripted=install('combined');
    const result=await intakeMessage('hi',{fresh:true,conversationId:freshTalk()},ACTOR);
    expect(result.answer?.text).toBe('Hello! Good to hear from you.');
    expect(scripted.calls.map(c=>c.operation)).toEqual(['understand']);
    expect(db().ledgerRows().some(e=>e.action==='talk.candidate.review' && e.detail.combined===true)).toBeTrue();
  });

  test('keeps the ordinary worker path when candidate review fails', async () => {
    const scripted = install('fail');
    const id = freshTalk();
    const result = await intakeMessage('hi', { fresh: true, conversationId: id }, ACTOR);
    expect(result.answer).toBeUndefined();
    expect(result.task?.role).toBe('chat');
    expect(scripted.calls.map(call => call.operation)).toEqual(['understand', 'extract']);
    expect(db().ledgerRows().some(entry => entry.action === 'talk.candidate.review' && entry.detail.outcome === 'rejected')).toBeTrue();
  });

  test('leaves recognized article links to the registered reading capability', async () => {
    const scripted = install('pass');
    const id = freshTalk();
    const previous = process.env.VICBOT_WECOM_READ_ARTICLES;
    process.env.VICBOT_WECOM_READ_ARTICLES = '1';
    const result = await intakeMessage('https://mp.weixin.qq.com/s/route-fixture', { fresh: true, conversationId: id }, ACTOR).finally(() => {
      if (previous === undefined) delete process.env.VICBOT_WECOM_READ_ARTICLES;
      else process.env.VICBOT_WECOM_READ_ARTICLES = previous;
    });
    expect(result.task?.meta.articleReading).toBe('1');
    expect(db().ledgerRows().some(entry => entry.action === 'talk.candidate.review')).toBeFalse();
    expect(scripted.calls.map(call => call.operation)).toEqual(['understand']);
  });

  test('does not use a candidate when a conversation context exists', async () => {
    const scripted = install('pass');
    const id = freshTalk();
    const previous = await intakeMessage('hi', { fresh: true, conversationId: id }, ACTOR);
    attachTurn(id, previous, ACTOR);
    const reviewsBefore = db().ledgerRows().filter(entry => entry.action === 'talk.candidate.review').length;
    const nextId = freshTalk();
    const next = await intakeMessage('hi again', { conversationId: nextId, context: previous.task?.id }, ACTOR);
    expect(next.answer).toBeUndefined();
    expect(db().ledgerRows().filter(entry => entry.action === 'talk.candidate.review')).toHaveLength(reviewsBefore);
    expect(scripted.calls.map(call => call.operation)).toEqual(['understand', 'extract', 'understand']);
  });
});
