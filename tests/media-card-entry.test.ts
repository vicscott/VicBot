import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SemanticProvider, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";
import type { Card, Task } from "../src/types";
import type { WecomKfConfig } from "../src/wecom-kf-config";

// Every path here is synthetic: a fresh home and memory directory per run, an in-memory store, an
// injected sender and a scripted semantic provider. No production data, network, model or channel
// instance is used.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-card-entry-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-card-entry-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;

const { db, Store, useStore } = await import("../src/store");
const { createTask } = await import("../src/engine/create");
const { openCard } = await import("../src/engine/host");
const { planMessage } = await import("../src/engine/intake");
const { seedTemplates } = await import("../src/templates");
const { ensureMemory } = await import("../src/wake/memory");
const { setSemanticServiceForTest, SemanticService, validateSemanticOutput } = await import("../src/semantics");
const { handleWecomKfMessage, applyWecomKfPendingInteraction, newWecomKfState } = await import("../src/wecom-kf");
const { semanticTestProvider, semanticTestService } = await import("./semantic-stub");

const OPEN_KF_ID = "wk_card_entry";
const USER_ID = "wm_card_entry";
const DEVICE = `wecom-kf:${USER_ID}`;
const AUTH = { taskId: "t_card_entry_validation", requestId: null, kinds: ["answer"], scope: "standard" as const };
let requestSerial = 0;
let messageSerial = 0;

afterAll(() => {
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  setSemanticServiceForTest(semanticTestService());
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
});

function config(): WecomKfConfig {
  return {
    corpId: "ww_card_entry", corpSecret: "synthetic-secret", token: "synthetic-token", aesKey: "synthetic-aes-key",
    publicHost: "localhost", callbackHost: "127.0.0.1", callbackPort: 0, path: "/wecom-kf",
    api: "http://wecom.invalid", users: new Set([USER_ID]), openKfIds: new Set(), open: false,
    welcome: null, allowPublicBind: false, readArticles: false, readXhs: false, chat: true,
  };
}

function waitingTask(title = "合成待处理任务"): Task {
  const task = createTask({
    title,
    goal: title,
    route: "explore",
    effort: "quick",
    meta: { actorDevice: DEVICE, actorScope: "standard" },
  });
  return db().transition(task.id, ["queued"], "waiting_input")!;
}

function boundState(task: Task) {
  const state = newWecomKfState();
  const target = { externalUserId: USER_ID, openKfId: OPEN_KF_ID };
  state.current.set(`${OPEN_KF_ID}:${USER_ID}`, task.id);
  state.rootTarget.set(task.id, target);
  return { state, target };
}

function questionCard(taskId: string, options: Card["options"] = [], allowText = true): Card {
  return openCard({
    taskId,
    kind: "question",
    title: "需要你的回复",
    body: "请补充继续处理所需的信息。",
    options,
    allowText,
  });
}

function approvalCard(taskId: string, options: Card["options"]): Card {
  return openCard({
    taskId,
    kind: "approval",
    title: "待确认操作",
    body: "是否继续执行？",
    options,
    allowText: false,
  });
}

/** Validate first, as the production intake does, so every semantic input here is an accepted shape. */
function understanding(
  overrides: Partial<SemanticUnderstanding> = {},
  request: Partial<SemanticRequest> = {},
): SemanticUnderstanding {
  requestSerial += 1;
  const result = validateSemanticOutput({
    requestId: `req-card-entry-${requestSerial}`,
    operation: "understand",
    text: "这是一条合成消息",
    authorization: AUTH,
    ...request,
  }, {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "当前问题",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  });
  if (!result.ok) throw new Error(result.detail);
  return result.value as SemanticUnderstanding;
}

/** Install one scripted understanding and count every `understand` request the channel makes. */
function installUnderstanding(output: SemanticUnderstanding): { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  const provider: SemanticProvider = {
    id: "card-entry-scripted",
    async run(call) {
      if (call.request.operation === "understand") {
        calls.push(call.request);
        return { output, model: "card-entry-scripted" };
      }
      return semanticTestProvider.run(call);
    },
  };
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
  return { calls };
}

async function sendText(text: string, state: ReturnType<typeof boundState>["state"], delivered = true): Promise<{ reply: string | null; sent: string[] }> {
  messageSerial += 1;
  const sent: string[] = [];
  const reply = await handleWecomKfMessage({
    msgid: `card-entry-${messageSerial}`,
    origin: 3,
    open_kfid: OPEN_KF_ID,
    external_userid: USER_ID,
    msgtype: "text",
    text: { content: text },
  }, config(), state, {
    send: async (_target, value) => {
      sent.push(value);
      return delivered;
    },
  });
  return { reply, sent };
}

describe("WeCom KF card entry", () => {
  for (const delivered of [false, true]) test(`only a delivered removal may be confirmed (sent=${delivered})`, async () => {
    const {saveSource} = await import('../src/library');
    const {hostSay} = await import('../src/engine/host');
    const parallel = 'kf:' + new Bun.CryptoHasher('sha256').update(`${OPEN_KF_ID}:${USER_ID}`).digest('hex');
    const task = createTask({goal:'saved post', title:'Saved post', route:'explore', effort:'quick', meta:{actorDevice:DEVICE, actorScope:'standard', parallel}});
    const source = saveSource({url:'https://mp.weixin.qq.com/s/OnlyOne',title:'OnlyOne',taskId:task.id,origin:'manual'}, {device:DEVICE}).item;
    hostSay('Saved post', task.id, 'say',source.id);
    db().patchTask(task.id,{status:'done'});
    const {state}=boundState(task);
    installUnderstanding(understanding({intents:[{kind:'request',confidence:1}],conversationRequest:{action:'remove-source',subject:null}}));
    const preview = await sendText('刚才那条帮我取消收藏',state,delivered);
    expect(preview.reply).toContain('/confirm ');
    expect(db().savedSource(source.id)).toBeTruthy();
    const provider=installUnderstanding(understanding({intents:[{kind:'confirmation',confidence:1}],conversationRequest:{action:'confirm',subject:null}}));
    await sendText('确认取消收藏',state);
    expect(provider.calls).toHaveLength(1);
    expect(JSON.stringify(provider.calls)).not.toContain(preview.reply!.split('/confirm ')[1]!.slice(0,32));
    expect(!!db().savedSource(source.id)).toBe(!delivered);
    expect(db().task(task.id)?.status).toBe('done');
    await sendText('确认取消收藏',state);
    expect(db().ledgerRows(undefined,100).filter(r=>r.action==='library.remove')).toHaveLength(delivered?1:0);
  });
  for (const revoke of [false,true]) test(`previous post image uses the original bytes and is rechecked after upload (revoked=${revoke})`, async () => {
    const {saveSource,removeSource} = await import('../src/library');
    const {hostSay} = await import('../src/engine/host');
    const {storeSourceImage} = await import('../src/media/store');
    const parallel = 'kf:' + new Bun.CryptoHasher('sha256').update(`${OPEN_KF_ID}:${USER_ID}`).digest('hex');
    const actor = {device:DEVICE,scope:'standard' as const};
    async function article(n:number) {
      const title = `Post ${n}`;
      const task=createTask({goal:title,title,route:'explore',effort:'quick',meta:{actorDevice:DEVICE,actorScope:'standard',parallel}});
      const saved=saveSource({url:`https://mp.weixin.qq.com/s/gallery${n}`,title,taskId:task.id,origin:'manual'},actor).item;
      const images=Array.from({length:n},(_,i)=>`https://example.org/gallery/${n}/${i}.jpg`);
      const source={...saved,articleMetadata:{title,images,accountName:null,accountAlias:null,author:null,description:null,publishedAt:null,coverImage:images[0]!,articleType:'image' as const,copyright:null,source:'page' as const,affiliations:[]}};
      db().putSavedSource(source);
      db().patchTask(task.id,{status:'done',meta:{...task.meta,articleSourceId:source.id}});
      hostSay(title,task.id,'say',source.id);
      const bytes=Uint8Array.from([255,216,255,224,n,3,255,217]);
      await storeSourceImage({actor,parallel,taskId:task.id},source,{ordinal:3,mime:'image/jpeg',bytes});
      return {task,source,bytes};
    }
    const first=await article(9),second=await article(10);
    const {state}=boundState(second.task);
    const request = {action:'media' as const,target:'h1',ordinals:[3]};
    const provider=installUnderstanding(understanding({conversationRequest:request},{candidates:[{id:'h1',kind:'post',title:'previous',text:'previous'}]}));
    const uploaded:Uint8Array[]=[],sent:string[]=[],text:string[]=[];
    const reply=await handleWecomKfMessage({msgid:`media-e2e-${++messageSerial}`,origin:3,open_kfid:OPEN_KF_ID,external_userid:USER_ID,msgtype:'text',text:{content:'把上一篇的第三张图再发一次'}},config(),state,{
      send:async(_,t)=>{text.push(t);return true;},
      fetch:(async (input,init)=>{
        const path=new URL(String(input)).pathname;
        if(path.endsWith('/gettoken')) return Response.json({errcode:0,access_token:'test',expires_in:7200});
        if(path.endsWith('/media/upload')) {
          const file=(init!.body as FormData).get('media') as Blob;
          uploaded.push(new Uint8Array(await file.arrayBuffer()));
          if(revoke) removeSource(first.source.id,actor);
          return Response.json({errcode:0,type:'image',media_id:'previous-3'});
        }
        if(path.endsWith('/kf/send_msg')) {sent.push(JSON.parse(String(init!.body)).image.media_id);return Response.json({errcode:0});}
        throw Error('unexpected request');
      }) as typeof fetch,
    });
    expect(provider.calls).toHaveLength(1);
    expect({uploaded,reply:uploaded.length?'':reply}).toEqual({uploaded:[first.bytes],reply:''});
    expect(sent).toEqual(revoke?[]:['previous-3']);
    expect(text.length).toBe(revoke?1:0);
    expect(state.current.get(`${OPEN_KF_ID}:${USER_ID}`)).toBe(second.task.id);
  });

  test("an option id is the explicit protocol and spends no semantic decision", async () => {
    const task = waitingTask();
    const card = questionCard(task.id, [{ id: "alpha", label: "整理成清单" }, { id: "beta", label: "换个角度" }]);
    const { state } = boundState(task);
    const provider = installUnderstanding(understanding({ intents: [{ kind: "request", confidence: 0.9 }] }));

    const { reply, sent } = await sendText("alpha", state);

    expect(provider.calls).toHaveLength(0);
    expect(db().card(card.id)?.status).toBe("answered");
    expect(db().card(card.id)?.answer?.option).toBe("alpha");
    expect(reply ?? "").toContain("已收到你的回复");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBe(reply!);
  });

  test("a task-targeted option is explicit protocol and spends no semantic decision", async () => {
    const task = waitingTask();
    const card = questionCard(task.id, [{ id: "yes", label: "是" }, { id: "no", label: "否" }]);
    const { state } = boundState(task);
    const provider = installUnderstanding(understanding({ intents: [{ kind: "request", confidence: 0.9 }] }));

    const { reply } = await sendText(`#${task.id} 2`, state);

    expect(provider.calls).toHaveLength(0);
    expect(db().card(card.id)?.status).toBe("answered");
    expect(db().card(card.id)?.answer?.option).toBe("no");
    expect(reply).toContain("已收到你的回复");
  });

  test("a bare option number uses the one validated understanding and never calls the model twice", async () => {
    const task = waitingTask();
    const card = questionCard(task.id, [{ id: "yes", label: "是" }, { id: "no", label: "否" }]);
    const { state } = boundState(task);
    const provider = installUnderstanding(understanding({ relation: "new", intents: [{ kind: "request", confidence: 0.9 }] }));

    const { reply } = await sendText("2", state);

    expect(provider.calls).toHaveLength(1);
    expect(db().card(card.id)?.status).toBe("answered");
    expect(db().card(card.id)?.answer?.option).toBe("no");
    expect(reply ?? "").toContain("已收到你的回复");
  });

  test("a diagnostic follow-up is not swallowed by an open question card", async () => {
    const task = waitingTask();
    const card = questionCard(task.id);
    const { state } = boundState(task);
    const provider = installUnderstanding(understanding({
      intents: [{ kind: "question", confidence: 0.95 }],
      relation: "followup",
      conversationRequest: { action: "diagnose", target: null, ordinals: [], all: false },
    }));

    const { reply } = await sendText("为什么上次没有返回图片？", state);

    expect(provider.calls).toHaveLength(1);
    expect(db().card(card.id)?.status).toBe("open");
    expect(db().card(card.id)?.answer).toBeNull();
    expect(reply).not.toBeNull();
    expect(reply).not.toContain("已收到你的回复");
  });

  test("a personal query is not swallowed by an open question card", async () => {
    const task = waitingTask();
    const card = questionCard(task.id);
    const { state } = boundState(task);
    const provider = installUnderstanding(understanding({
      intents: [{ kind: "request", confidence: 0.9 }],
      relation: "followup",
      personalQuery: {
        operation: "list", scope: "all", combine: "all", include: [], exclude: [],
        activity: "any", kind: "any", ordinal: null,
      },
    }));

    const { reply } = await sendText("看看我最近收藏了什么", state);

    expect(provider.calls).toHaveLength(1);
    expect(db().card(card.id)?.status).toBe("open");
    expect(db().card(card.id)?.answer).toBeNull();
    expect(reply).not.toBeNull();
    expect(reply).not.toContain("已收到你的回复");
  });

  test("a cancel-favourite request whose text equals a card label stays a conversation request", async () => {
    const task = waitingTask();
    const card = questionCard(task.id, [{ id: "keep", label: "取消收藏" }], false);
    const { state } = boundState(task);
    const provider = installUnderstanding(understanding({
      intents: [{ kind: "request", confidence: 0.9 }],
      relation: "followup",
      conversationRequest: { action: "remove-source", target: null, ordinals: [], all: false },
    }));

    const { reply } = await sendText("取消收藏", state);

    expect(provider.calls).toHaveLength(1);
    expect(db().card(card.id)?.status).toBe("open");
    expect(db().card(card.id)?.answer).toBeNull();
    expect(reply).not.toBeNull();
    expect(reply).not.toContain("已收到你的回复");
  });

  test("an approval never guesses the first option when no protocol option exists", async () => {
    const task = waitingTask();
    const card = approvalCard(task.id, [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }]);
    const { state } = boundState(task);
    const provider = installUnderstanding(understanding({
      intents: [{ kind: "confirmation", confidence: 0.95 }],
      relation: "followup",
    }));

    const { reply } = await sendText("确认", state);

    expect(provider.calls).toHaveLength(1);
    expect(db().card(card.id)?.status).toBe("open");
    expect(db().card(card.id)?.answer).toBeNull();
    expect(reply).toContain("没有可执行的确认选项");
  });

  test("a validated confirmation answers only the exact approve protocol option", async () => {
    const task = waitingTask();
    const card = approvalCard(task.id, [{ id: "approve", label: "Approve" }, { id: "cancel", label: "Cancel" }]);
    const { state } = boundState(task);
    const provider = installUnderstanding(understanding({
      intents: [{ kind: "confirmation", confidence: 0.95 }],
      relation: "followup",
    }));

    const { reply } = await sendText("好的", state);

    expect(provider.calls).toHaveLength(1);
    expect(db().card(card.id)?.status).toBe("answered");
    expect(db().card(card.id)?.answer?.option).toBe("approve");
    expect(reply).toContain("已确认");
  });

  test("the exported seam can be called after a validated plan and before intake", async () => {
    const task = waitingTask();
    const card = questionCard(task.id);
    const { state, target } = boundState(task);
    const provider = installUnderstanding(understanding({
      intents: [{ kind: "request", confidence: 0.9 }],
      relation: "followup",
    }));

    const plan = await planMessage("请用三点概括", { context: task.id }, { device: DEVICE, scope: "standard" });
    const applied = applyWecomKfPendingInteraction({ text: "请用三点概括", target, state, plan });

    expect(provider.calls).toHaveLength(1);
    expect(applied.handled).toBeTrue();
    expect(applied.decision.kind).toBe("answer");
    expect(db().card(card.id)?.status).toBe("answered");
    expect(db().card(card.id)?.answer?.text).toBe("请用三点概括");
    expect(applied.reply).toContain("已收到你的回复");
  });

  test("a completed reading keeps its recovery protocol before any card or semantic decision", async () => {
    const task = waitingTask("已完成阅读");
    const done = db().patchTask(task.id, {
      status: "done",
      result: "已记住公众号速览",
      meta: {
        ...task.meta,
        readingPhase: "remember",
        contentPrimary: "paper",
        articleReading: "1",
        actorDevice: DEVICE,
        actorScope: "standard",
      },
    })!;
    const { state } = boundState(done);
    const provider = installUnderstanding(understanding({ relation: "new", intents: [{ kind: "request", confidence: 0.9 }] }));

    const { reply } = await sendText("深入解读", state);

    expect(provider.calls).toHaveLength(0);
    expect(reply).toContain("已恢复阅读");
    expect(db().task(done.id)?.status).toBe("queued");
    expect(db().task(done.id)?.meta.readingPhase).toBe("deep");
  });
});
