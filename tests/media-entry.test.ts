import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "../src/engine/tasks";
import type { ConversationHandlerInput } from "../src/engine/intake";
import type {
  SemanticProvider,
  SemanticProviderCall,
  SemanticRequest,
  SemanticUnderstanding,
} from "../src/semantics/types";
import type { AttachmentRef, SavedSource, Task } from "../src/types";

/**
 * The real entry over an isolated synthetic store.
 *
 * Every task, note, image message, saved source and answer is created here. VICBOT_HOME and
 * VICBOT_MEMORY_DIR point at fresh temporary directories, the store is in memory, and the semantic
 * provider is scripted. No production data, network, model, channel, deployment or send is used.
 */

const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vic-media-entry-home-"));
const memory = mkdtempSync(join(tmpdir(), "vic-media-entry-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;

const { createTask } = await import("../src/engine/create");
const { intakeMessage, planMessage } = await import("../src/engine/intake");
const { setSemanticServiceForTest } = await import("../src/semantics");
const { SemanticService } = await import("../src/semantics/service");
const { Store, db, useStore } = await import("../src/store");
const { ensureMemory } = await import("../src/wake/memory");

const ACTOR: Actor = { device: "entry-device", scope: "standard" };
const PARALLEL = "entry-lane";
afterAll(() => {
  setSemanticServiceForTest(null);
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  setSemanticServiceForTest(null);
});

afterEach(() => {
  setSemanticServiceForTest(null);
});

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "the recorded outcome of the previous post",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

type ProviderOutput = Partial<SemanticUnderstanding> | ((request: SemanticRequest) => Partial<SemanticUnderstanding>);

function install(output: ProviderOutput): SemanticRequest[] {
  const calls: SemanticRequest[] = [];
  const provider: SemanticProvider = {
    id: "media-entry-script",
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      if (call.request.operation !== "understand") throw new Error(`unexpected semantic operation ${call.request.operation}`);
      const value = typeof output === "function" ? output(call.request) : output;
      return { output: understanding(value), model: "media-entry-script" };
    },
  };
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
  return calls;
}

function conversation(status: Task["status"], meta: Record<string, string> = {}): Task {
  const task = createTask({
    goal: "Synthetic conversation",
    title: "Synthetic conversation",
    route: "explore",
    effort: "quick",
    role: "chat",
    meta: { actorDevice: ACTOR.device, actorScope: ACTOR.scope, parallel: PARALLEL, ...meta },
  });
  return db().patchTask(task.id, { status })!;
}

function imageRef(id: string): AttachmentRef {
  return {
    id,
    name: `/tmp/synthetic/${id}.jpg`,
    mime: "image/jpeg",
    bytes: 10,
    status: "ready",
    pages: null,
    textChars: 0,
    textTruncated: false,
    createdAt: 1,
  };
}

function imageMessage(taskId: string, noteId: string, attachments: AttachmentRef[]): number {
  const row = db().addThread({
    author: "person",
    kind: "say",
    text: "synthetic image message body",
    taskId,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: { decision: "continue", taskId, reason: "followup", confidence: 0.9, alt: null, noteId },
    attachments,
  });
  return row.id;
}

function queuedNote(taskId: string, id: string): void {
  db().putNote({
    id,
    taskId,
    text: "synthetic note body",
    mode: "push",
    status: "queued",
    device: ACTOR.device,
    createdAt: 1,
    readAt: null,
    attachments: null,
  });
}

let sourceSerial = 0;

function deliveredPost(taskId: string, images: string[] = []): { source: SavedSource; rowId: number } {
  const id = `source_entry_${++sourceSerial}`;
  const source: SavedSource = {
    id,
    url: `https://example.org/${id}`,
    articleUrl: null,
    title: "Synthetic delivered post",
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId,
    rootId: taskId,
    createdAt: 1,
    updatedAt: 1,
    status: "reachable",
    checkedAt: null,
    httpStatus: 200,
    contentType: "text/html",
    bytes: 10,
    checkError: null,
    articleMetadata: {
      title: "Synthetic delivered post",
      accountName: null,
      accountAlias: null,
      author: null,
      description: null,
      publishedAt: null,
      coverImage: null,
      articleType: "post",
      copyright: null,
      source: "page",
      images,
    },
  };
  db().putSavedSource(source);
  const row = db().addThread({
    author: "host",
    kind: "say",
    text: "synthetic delivered preview body",
    taskId,
    cardId: null,
    pointer: `task:${taskId}`,
    delivery: "sent",
    quote: null,
    frame: null,
    attachments: null,
  }, source.id);
  return { source, rowId: row.id };
}

function options(task: Task, extra: Record<string, unknown> = {}) {
  return { context: task.id, parallel: PARALLEL, ...extra };
}

describe("the real entry's conversation targets", () => {
  test("a completed conversation answers status in place without a note or a new task", async () => {
    const task = conversation("done");
    const calls = install({ conversationRequest: { action: "status", target: "c1" } });
    const result = await intakeMessage("这个会话现在到哪一步了？", options(task), ACTOR);

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("状态：done");
    expect(db().task(task.id)?.status).toBe("done");
    expect(db().notes(task.id)).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.candidates?.some((candidate) => candidate.id === "c1" && candidate.kind === "conversation")).toBeTrue();
  });

  test("a waiting conversation keeps its state and is answered in place", async () => {
    const task = conversation("waiting_input");
    const calls = install({ conversationRequest: { action: "status", target: "c1" } });
    const result = await intakeMessage("还在等我吗？", options(task), ACTOR);

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("状态：waiting_input");
    expect(db().task(task.id)?.status).toBe("waiting_input");
    expect(db().notes(task.id)).toHaveLength(0);
    expect(calls).toHaveLength(1);
  });

  test('diagnosis and recognition retry use the claimed message and one decision',async()=>{
    const {uploadAttachment,refOf}=await import('../src/attachments');
    const {prepareMessageImages}=await import('../src/engine/message-vision');
    const task=conversation('done');
    const bytes=new Uint8Array(40);bytes.set([137,80,78,71,13,10,26,10]);bytes.set([73,72,68,82],12);
    const image=await uploadAttachment(new Request('http://127.0.0.1:7420/v1/attachments',{method:'POST',headers:{'content-type':'image/png','x-vicbot-name':'retry.png'},body:bytes}),ACTOR);
    db().claimAttachments([image.id],task.id,task.id,ACTOR.device);
    const rowId=imageMessage(task.id,'note_retry',[refOf(image)]);
    const calls=install({conversationRequest:{action:'recognize-images',target:'p1'}});
    const result=await intakeMessage('解释识别失败并重新识别',options(task),ACTOR);
    expect(calls).toHaveLength(1);
    expect(result.answer?.text).toContain('已保存 1');
    expect(result.note?.recognitionRowId).toBe(rowId);
    expect(db().inbox(task.id).some(e=>e.payload.noteId===result.note!.id)).toBe(true);
    await prepareMessageImages(task.id,async()=>['recognized'],[rowId]);
    expect(db().storedAttachment(image.id)?.text).toContain('recognized');
  });

  test("a historical image failure is copied verbatim from host records", async () => {
    const task = conversation("done", {
      readingError: "image fetch timed out",
      readingImageNote: "历史记录：第 2 张图片获取失败",
    });
    imageMessage(task.id, "note_entry_failure", [imageRef("img_entry_one"), imageRef("img_entry_two")]);
    queuedNote(task.id, "note_entry_failure");
    const calls = install({ conversationRequest: { action: "diagnose", target: "p1" } });
    const result = await intakeMessage("上次的图片为什么没出来？", options(task), ACTOR);

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("历史图片记录（原文）：历史记录：第 2 张图片获取失败");
    expect(result.answer?.text).toContain("记录的原因：image fetch timed out");
    expect(result.answer?.text).toContain("状态：done");
    expect(result.answer?.text).toContain("已发现数量：未知");
    expect(db().task(task.id)?.status).toBe("done");
    expect(db().notes(task.id)).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.candidates?.some((candidate) => candidate.id === "p1" && candidate.kind === "post")).toBeTrue();
  });

  test("a message withdrawn after inference becomes a safe clarification and runs nothing", async () => {
    const task = conversation("done");
    imageMessage(task.id, "note_entry_withdrawn", [imageRef("img_entry_withdrawn")]);
    queuedNote(task.id, "note_entry_withdrawn");
    const handlerCalls: unknown[] = [];
    install((request) => {
      db().moveNote("note_entry_withdrawn", "queued", "withdrawn");
      return { conversationRequest: { action: "media", target: "p1" } };
    });

    const result = await intakeMessage("把上次那张图再发一次", options(task, {
      conversationHandler: async (input: ConversationHandlerInput) => {
        handlerCalls.push(input);
        return input.plan;
      },
    }), ACTOR);

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("没有执行任何操作");
    expect(handlerCalls).toHaveLength(0);
    expect(db().notes(task.id, "withdrawn")).toHaveLength(1);
    expect(db().task(task.id)?.status).toBe("done");
  });

  test("another channel and another parallel lane never receive this conversation's targets", async () => {
    const task = conversation("done", { actorDevice: "telegram:111", parallel: "lane-a" });
    imageMessage(task.id, "note_entry_channel", [imageRef("img_entry_channel")]);
    queuedNote(task.id, "note_entry_channel");
    const rowsBefore = db().threadFor([task.id], 20).length;
    const calls = install({ conversationRequest: { action: "status", target: "p1" } });

    await expect(intakeMessage("那边怎么样？", {
      context: task.id,
      parallel: "lane-a",
    }, { device: "telegram:222", scope: "standard" })).rejects.toThrow("not bound to this channel");
    expect(calls).toHaveLength(0);
    expect(db().threadFor([task.id], 20)).toHaveLength(rowsBefore);

    await expect(intakeMessage("那边怎么样？", {
      context: task.id,
      parallel: "lane-b",
    }, { device: "telegram:111", scope: "standard" })).rejects.toMatchObject({ reason: "unknown-id" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.candidates?.some((candidate) => candidate.id === "p1")).toBeFalse();
    expect(db().threadFor([task.id], 20)).toHaveLength(rowsBefore);
  });

  test("legacy conversation candidates do not cross an external parallel lane", async () => {
    const current = conversation("done", { actorDevice: "telegram:111", parallel: "lane-a" });
    const otherLane = conversation("done", { actorDevice: "telegram:111", parallel: "lane-b" });
    const calls = install({
      needsClarification: true,
      clarification: "你要看哪个会话？",
      relation: "new",
    });

    await planMessage("刚才那个呢？", {
      context: current.id,
      parallel: "lane-a",
    }, { device: "telegram:111", scope: "standard" });

    expect(calls).toHaveLength(1);
    const ids = (calls[0]!.candidates ?? []).map((candidate) => candidate.id);
    expect(ids).toContain(current.id);
    expect(ids).not.toContain(otherLane.id);
  });

  test("a model-supplied task id is not a conversation target code", async () => {
    const task = conversation("done");
    imageMessage(task.id, "note_entry_id", [imageRef("img_entry_id")]);
    queuedNote(task.id, "note_entry_id");
    let handlerCalls = 0;
    const calls = install({ conversationRequest: { action: "media", target: task.id, ordinals: [1] } });

    const result = await intakeMessage("把上次那张图再发一次", options(task, {
      conversationHandler: async (input: ConversationHandlerInput) => {
        handlerCalls += 1;
        return input.plan;
      },
    }), ACTOR);

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("没有执行任何操作");
    expect(handlerCalls).toBe(0);
    expect(calls).toHaveLength(1);
    expect(db().notes(task.id, "queued")).toHaveLength(1);
  });

  test("media without a wired handler is explicitly refused", async () => {
    const task = conversation("done");
    imageMessage(task.id, "note_entry_media", [imageRef("img_entry_media")]);
    queuedNote(task.id, "note_entry_media");
    const calls = install({ conversationRequest: { action: "media", target: "p1", ordinals: [1] } });

    const result = await intakeMessage("把上次那张图再发一次", options(task), ACTOR);

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("没有接入会话操作处理器");
    expect(calls).toHaveLength(1);
    expect(db().notes(task.id)).toHaveLength(1);
  });

  test("a wired handler owns media and no personal/capability routing runs", async () => {
    const task = conversation("done");
    imageMessage(task.id, "note_entry_handled", [imageRef("img_entry_handled")]);
    queuedNote(task.id, "note_entry_handled");
    const calls = install({ conversationRequest: { action: "media", target: "p1", ordinals: [1] } });
    const handled: unknown[] = [];

    const result = await intakeMessage("把上次那张图再发一次", options(task, {
      conversationHandler: async (input: ConversationHandlerInput) => {
        handled.push(input);
        return {
          ...input.plan,
          action: "answer",
          targetTaskId: null,
          answerTaskId: input.resolution.target.taskId,
          answerReply: "媒体操作已交给宿主处理器",
          answerEvidence: [],
          answerGaps: [],
          clarification: null,
        };
      },
    }), ACTOR);

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toBe("媒体操作已交给宿主处理器");
    expect(handled).toHaveLength(1);
    const received = handled[0] as {
      resolution: { action: string; ordinals: number[]; target: { code: string; mediaOrdinals: number[] } };
      window: { targets: { code: string; mediaOrdinals: number[] }[] };
    };
    expect(received.resolution.action).toBe("media");
    expect(received.resolution.ordinals).toEqual([1]);
    expect(received.resolution.target.code).toBe("p1");
    expect(received.window.targets.find((target) => target.code === "p1")!.mediaOrdinals).toEqual([1]);
    expect(calls).toHaveLength(1);
    expect(db().notes(task.id)).toHaveLength(1);
  });

  test("confirm needs a delivered current preview, not media positions", async () => {
    const task = conversation("done");
    deliveredPost(task.id);
    const calls = install({
      intents: [{ kind: "confirmation", confidence: 0.95 }],
      conversationRequest: { action: "confirm", target: "p1" },
    });
    const handled: unknown[] = [];

    const result = await intakeMessage("确认，发送这个预览", options(task, {
      conversationHandler: async (input: ConversationHandlerInput) => {
        handled.push(input);
        return {
          ...input.plan,
          action: "answer",
          targetTaskId: null,
          answerTaskId: input.resolution.target.taskId,
          answerReply: "已确认当前投递预览",
          answerEvidence: [],
          answerGaps: [],
          clarification: null,
        };
      },
    }), ACTOR);

    expect(result.answer?.text).toBe("已确认当前投递预览");
    expect(handled).toHaveLength(1);
    const received = handled[0] as {
      resolution: {
        action: string;
        ordinals: number[];
        confirmedDelivery: boolean;
        target: { delivered: boolean; mediaOrdinals: number[] };
      };
    };
    expect(received.resolution.action).toBe("confirm");
    expect(received.resolution.ordinals).toEqual([]);
    expect(received.resolution.confirmedDelivery).toBeTrue();
    expect(received.resolution.target.delivered).toBeTrue();
    expect(received.resolution.target.mediaOrdinals).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  test("planMessage never invokes the handler and writes no message", async () => {
    const task = conversation("done");
    imageMessage(task.id, "note_entry_plan", [imageRef("img_entry_plan")]);
    queuedNote(task.id, "note_entry_plan");
    const rowsBefore = db().threadFor([task.id], 20).length;
    install({ conversationRequest: { action: "media", target: "p1", ordinals: [1] } });
    let handlerCalls = 0;

    const plan = await planMessage("把上次那张图再发一次", options(task, {
      conversationHandler: async () => {
        handlerCalls += 1;
        throw new Error("a planning call must not execute the host handler");
      },
    }), ACTOR);

    expect(plan.action).toBe("clarify");
    expect(plan.clarification).toContain("没有接入会话操作处理器");
    expect(handlerCalls).toBe(0);
    expect(db().threadFor([task.id], 20)).toHaveLength(rowsBefore);
    expect(db().notes(task.id)).toHaveLength(1);
  });
});
