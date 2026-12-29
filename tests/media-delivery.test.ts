import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every runtime path here is synthetic and isolated before any product module is loaded: a fresh
// temporary home, memory directory and work directory, an in-memory database, injected image
// loaders and a fetch guard. No real daemon data, model, network or WeChat request is touched.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const previousWork = process.env.VICBOT_WORK_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-media-delivery-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-media-delivery-memory-"));
const work = mkdtempSync(join(tmpdir(), "vicbot-media-delivery-work-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;
process.env.VICBOT_WORK_DIR = work;

const realFetch = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error("the media-delivery test must not reach the network");
}) as unknown as typeof fetch;

const { ATTACHMENT_DIR } = await import("../src/config");
const { uploadAttachment, claimForTask } = await import("../src/attachments");
const { createTask } = await import("../src/engine/create");
const { ensureMemory } = await import("../src/wake/memory");
const { seedTemplates } = await import("../src/templates");
const { Store, db, useStore } = await import("../src/store");
const { setMemoryEpochSource } = await import("../src/answer/epoch");
const {
  CONVERSATION_TARGET_WINDOW_TTL_MS,
  captureConversationTargets,
  conversationRequestTargets,
  revalidateConversationTarget,
} = await import("../src/answer/conversation-targets");
const {
  resolveConversationRequest,
} = await import("../src/answer/conversation-request");
const {
  MEDIA_DELIVERY_RETRY_ATTEMPTS,
  deliverMediaPlan,
  prepareMediaPlan,
} = await import("../src/media/delivery");
const {
  createMediaReplier,
  createMemoryMediaReplyState,
} = await import("../src/media/reply");
const {
  storeSourceImage,
} = await import("../src/media/store");
type Actor = import("../src/engine/tasks").Actor;
type IntakeOptions = import("../src/engine/tasks").IntakeOptions;
type SavedSource = import("../src/types").SavedSource;
type Task = import("../src/types").Task;
type ThreadRow = import("../src/types").ThreadRow;
type SemanticPlan = import("../src/semantics/intake").SemanticPlan;
type SemanticUnderstanding = import("../src/semantics/types").SemanticUnderstanding;
type AttachmentRef = import("../src/types").AttachmentRef;
type ConversationTargetWindow = import("../src/answer/conversation-targets").ConversationTargetWindow;
type ConversationRequestResolution = import("../src/answer/conversation-request").ConversationRequestResolution;
type MediaDeliveryResult = import("../src/media/delivery").MediaDeliveryResult;
type MediaImage = import("../src/media/reply").MediaImage;
type MediaReplyState = import("../src/media/reply").MediaReplyState;

const ACTOR: Actor = { device: "wecom-kf:delivery-user", scope: "standard" };
const PARALLEL = "wecom-kf:delivery-lane";
const NOW = 1_700_000_000_000;
const EPOCH = "media-delivery-epoch";
const CONTRACT = { acceptance: [], constraints: [], artifacts: [] };

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const PNG = new Uint8Array(40);
PNG.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
PNG.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 12);

afterAll(() => {
  globalThis.fetch = realFetch;
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  if (previousWork === undefined) delete process.env.VICBOT_WORK_DIR;
  else process.env.VICBOT_WORK_DIR = previousWork;
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  setMemoryEpochSource(() => EPOCH);
  rmSync(ATTACHMENT_DIR, { recursive: true, force: true });
});

afterEach(() => {
  setMemoryEpochSource(null);
});

let taskSeq = 0;

function task(): Task {
  taskSeq += 1;
  return createTask({
    title: `Synthetic media conversation ${taskSeq}`,
    goal: "synthetic conversation for media delivery",
    route: "explore",
    effort: "quick",
    meta: {
      actorDevice: ACTOR.device,
      actorScope: ACTOR.scope,
      parallel: PARALLEL,
      project: "alpha",
    },
  });
}

let sourceSeq = 0;

function savedSource(images: readonly string[], overrides: Partial<SavedSource> = {}): SavedSource {
  sourceSeq += 1;
  const id = overrides.id ?? `lib_delivery_${sourceSeq}`;
  const title = overrides.title ?? `Synthetic illustrated post ${sourceSeq}`;
  return {
    id,
    url: `https://example.org/${id}`,
    articleUrl: null,
    title,
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: NOW,
    updatedAt: NOW,
    status: "reachable",
    checkedAt: null,
    httpStatus: 200,
    contentType: "text/html",
    bytes: 100,
    checkError: null,
    articleMetadata: {
      title,
      accountName: null,
      accountAlias: null,
      author: null,
      description: null,
      publishedAt: null,
      coverImage: null,
      articleType: "post",
      copyright: null,
      source: "page",
      images: [...images],
    },
    ...overrides,
  };
}

function addPost(root: Task, source: SavedSource): ThreadRow {
  db().putSavedSource({ ...source, taskId: root.id, rootId: root.id });
  return db().addThread({
    author: "host",
    kind: "say",
    text: "delivered preview body that must never enter a model candidate",
    taskId: root.id,
    cardId: null,
    pointer: `task:${root.id}`,
    delivery: "sent",
    quote: null,
    frame: null,
    attachments: null,
  }, source.id);
}

function options(over: Partial<IntakeOptions> = {}): IntakeOptions {
  return { context: over.context, parallel: PARALLEL, ...over } as IntakeOptions;
}

function windowFor(root: Task, now = NOW): ConversationTargetWindow {
  const captured = captureConversationTargets({ context: root.id, parallel: PARALLEL }, ACTOR, { now: () => now });
  if (captured.kind !== "captured") throw new Error(`capture refused: ${captured.reason}`);
  return captured.window;
}

function understanding(request: SemanticUnderstanding["conversationRequest"]): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "request", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "send the requested stored images",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    conversationRequest: request,
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
  };
}

function semanticPlan(root: Task, request: SemanticUnderstanding["conversationRequest"], text = "发送图片"): SemanticPlan {
  return {
    ownerTaskId: root.id,
    text,
    action: "answer",
    targetTaskId: null,
    answerTaskId: root.id,
    capabilityIds: [],
    language: "zh",
    clarification: null,
    reason: "synthetic media request",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: false },
    understanding: understanding(request),
  };
}

function resolve(
  plan: SemanticPlan,
  window: ConversationTargetWindow,
): ConversationRequestResolution {
  return resolveConversationRequest({
    understanding: plan.understanding,
    targets: conversationRequestTargets(window),
    current: window.currentCode,
    language: "zh",
  });
}

function prepared(
  root: Task,
  window: ConversationTargetWindow,
  request: SemanticUnderstanding["conversationRequest"],
  state: MediaReplyState,
  text = "发送图片",
  overrides: Partial<IntakeOptions> = {},
) {
  const plan = semanticPlan(root, request, text);
  const resolution = resolve(plan, window);
  const answer = prepareMediaPlan({
    plan,
    window,
    resolution,
    actor: ACTOR,
    opts: options(overrides),
    state,
    now: () => NOW,
    limits: { maxImagesPerReply: 10, maxBatches: 4 },
  });
  return { plan, resolution, answer };
}

async function sourceImage(root: Task, source: SavedSource, ordinal: number, bytes: Uint8Array, mime: string): Promise<void> {
  await storeSourceImage(
    { actor: { device: ACTOR.device, scope: "standard" }, parallel: PARALLEL, taskId: root.id },
    db().savedSource(source.id) ?? source,
    { bytes, mime, ordinal },
  );
}

async function uploadImage(root: Task, name: string, bytes: Uint8Array): Promise<AttachmentRef> {
  const file = await uploadAttachment(
    new Request("http://127.0.0.1:7420/v1/attachments", {
      method: "POST",
      headers: { host: "127.0.0.1:7420", "content-type": "image/jpeg", "x-vicbot-name": name },
      body: bytes as unknown as BodyInit,
    }),
    { device: ACTOR.device },
  );
  return claimForTask([db().storedAttachment(file.id)!], root.id, { device: ACTOR.device })[0]!;
}

function addImageMessage(root: Task, attachments: AttachmentRef[], noteId: string | null): ThreadRow {
  return db().addThread({
    author: "person",
    kind: "say",
    text: "person's image message",
    taskId: root.id,
    cardId: null,
    pointer: null,
    delivery: "sent",
    quote: null,
    frame: noteId
      ? { decision: "continue", taskId: root.id, reason: "followup", confidence: 0.9, alt: null, noteId }
      : null,
    attachments,
  });
}

function pointerNote(root: Task, id: string, status: "queued" | "withdrawn" = "queued"): void {
  db().putNote({
    id,
    taskId: root.id,
    text: "person's image message",
    mode: "push",
    status,
    device: ACTOR.device,
    createdAt: NOW,
    readAt: null,
    attachments: null,
  });
}

interface Target {
  chat: string;
}

interface TransportOptions {
  textOk?: boolean;
  beforeRevalidate?: (image: MediaImage) => void | Promise<void>;
  failFirst?: number;
  failFirstFor?: readonly number[];
  alwaysFail?: boolean;
}

function transport(options: TransportOptions = {}) {
  const texts: string[] = [];
  const uploads: MediaImage[] = [];
  const sent: MediaImage[] = [];
  const attempts = new Map<number, number>();
  const sendText = async (_target: Target, text: string): Promise<boolean> => {
    texts.push(text);
    return options.textOk ?? true;
  };
  const sendImage = async (_target: Target, image: MediaImage, revalidate: () => Promise<boolean>): Promise<boolean> => {
    uploads.push(image);
    const count = (attempts.get(image.ordinal) ?? 0) + 1;
    attempts.set(image.ordinal, count);
    await options.beforeRevalidate?.(image);
    if (!(await revalidate())) return false;
    if (options.alwaysFail) return false;
    if (options.failFirst !== undefined
      && (options.failFirstFor === undefined || options.failFirstFor.includes(image.ordinal))
      && count <= options.failFirst) return false;
    sent.push(image);
    return true;
  };
  return { texts, uploads, sent, attempts, sendText, sendImage, target: { chat: "chat-1" } as Target };
}

function replayHistory(state: MediaReplyState, root: Task) {
  const replier = createMediaReplier<unknown>({
    reader: {
      async readSourceImage() { return null; },
      async readMessageImage() { return null; },
    },
    sendText: async () => false,
    sendImage: async () => false,
    state,
    now: () => NOW,
  });
  return replier.history({
    device: ACTOR.device,
    conversation: root.id,
    taskId: root.id,
    parallel: PARALLEL,
  });
}

function sentOrdinals(result: MediaDeliveryResult): number[] {
  return result.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : []);
}

describe("prepareMediaPlan is an inert, private authorization", () => {
  test("preparation sends nothing and only the exact returned plan can be delivered", async () => {
    const root = task();
    const source = savedSource(["https://img.example/one.jpg", "https://img.example/two.jpg"]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");
    await sourceImage(root, source, 2, PNG, "image/png");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const h = transport();
    const taskIdsBefore = db().tasks().map((entry) => entry.id);
    const rowsBefore = db().threadFor([root.id], 100).length;

    const { answer } = prepared(root, window, { action: "media", target: window.currentCode, ordinals: [], all: true }, state);
    expect(answer).not.toBeNull();
    // Preparation is read-only: no task, transcript or message row was added or changed.
    expect(db().tasks().map((entry) => entry.id)).toEqual(taskIdsBefore);
    expect(db().threadFor([root.id], 100)).toHaveLength(rowsBefore);
    expect((answer as { answerReply?: string }).answerReply).toBeUndefined();
    expect(h.texts).toEqual([]);
    expect(h.uploads).toEqual([]);
    // No source id, path, bytes or generated filename enters the plan a model-side caller sees.
    const serialized = JSON.stringify(answer);
    expect(serialized).not.toContain(source.id);
    expect(serialized).not.toContain("data:image");
    expect(serialized).not.toContain("img.example");
    expect(serialized).not.toContain("locator");

    const forged = JSON.parse(serialized) as SemanticPlan;
    const denied = await deliverMediaPlan(forged, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });
    expect(denied.status).toBe("not-prepared");
    expect(denied.deliveredOrdinals).toEqual([]);
    expect(h.texts).toEqual([]);
    expect(h.uploads).toEqual([]);

    const records: import("../src/media/reply").MediaDeliveryRecord[] = [];
    const delivered = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
      recordDelivery: async (record) => {
        records.push(record);
      },
    });
    expect(delivered.status).toBe("delivered");
    expect(records).toHaveLength(1);
    expect(records[0]!.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 2]);
    expect(delivered.recorded).toBeTrue();
    expect(delivered.ok).toBeTrue();
    expect(delivered.deliveredOrdinals).toEqual([1, 2]);
    expect(sentOrdinals(delivered)).toEqual([1, 2]);
    expect(h.sent.map((image) => image.ordinal)).toEqual([1, 2]);
    expect(h.sent[0]!.bytes).toEqual(JPEG);
    expect(h.sent[1]!.bytes).toEqual(PNG);
    expect(h.texts).toEqual([]);
    // The returned metadata is not an image and carries no internal locator or path.
    const resultJson = JSON.stringify(delivered);
    expect(resultJson).not.toContain("locator");
    expect(resultJson).not.toContain(source.id);
    expect(resultJson).not.toContain("img.example");
    expect(resultJson).not.toContain("filename");
    expect(resultJson).not.toContain("data:image");

    const replay = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });
    expect(replay.status).toBe("already-started");
    expect(h.uploads).toHaveLength(2);
  });

  test("a target that changes after preparation stops before refill or transport", async () => {
    const root = task();
    const source = savedSource(["https://img.example/late-change.jpg"]);
    addPost(root, source);
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const h = transport();
    let loads = 0;

    const { answer } = prepared(root, window, { action: "retry-images", target: window.currentCode, ordinals: [1], all: false }, state);
    db().putSavedSource({ ...db().savedSource(source.id)!, title: "changed after preparation" });
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
      imageLoader: async () => {
        loads += 1;
        return { bytes: JPEG, mime: "image/jpeg" };
      },
      retryDelayMs: 0,
    });

    expect(result.status).toBe("not-delivered");
    expect(result.reason).toBe("target-changed");
    expect(result.deliveredOrdinals).toEqual([]);
    expect(result.text).toContain("没有发送任何图片");
    expect(h.uploads).toEqual([]);
    expect(loads).toBe(0);
  });

  test("a stale or notify-only preparation returns an honest answer with no binding", async () => {
    const root = task();
    const source = savedSource(["https://img.example/one.jpg"]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const plan = semanticPlan(root, { action: "media", target: window.currentCode, ordinals: [1], all: false });
    const resolution = resolve(plan, window);

    // A source edit after capture invalidates the target before any transport exists.
    db().putSavedSource({ ...db().savedSource(source.id)!, title: "changed after capture" });
    const afterChange = prepareMediaPlan({
      plan,
      window,
      resolution,
      actor: ACTOR,
      opts: options(),
      state,
      now: () => NOW,
    });
    expect(afterChange.answerReply).toContain("没有发送任何图片");
    const noDelivery = await deliverMediaPlan(afterChange, {
      target: transport().target,
      sendText: transport().sendText,
      sendImage: transport().sendImage,
    });
    expect(noDelivery.status).toBe("not-prepared");

    const notify = prepareMediaPlan({
      plan,
      window,
      resolution,
      actor: { ...ACTOR, scope: "notify" },
      opts: options(),
      state,
      now: () => NOW,
    });
    expect(notify.answerReply).toContain("只读设备");
    expect(JSON.stringify(notify)).not.toContain("locator");
  });
});

describe("delivery observes only confirmed parts and preserves gaps", () => {
  test("a missing middle position stays a numbered gap and the report names it", async () => {
    const root = task();
    const source = savedSource([
      "https://img.example/one.jpg",
      "https://img.example/two.jpg",
      "https://img.example/three.jpg",
    ]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");
    await sourceImage(root, source, 3, PNG, "image/png");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const h = transport();

    const { answer } = prepared(root, window, { action: "media", target: window.currentCode, ordinals: [], all: true }, state);
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });

    expect(result.status).toBe("partial");
    expect(result.ok).toBeFalse();
    expect(result.deliveredOrdinals).toEqual([1, 3]);
    expect(sentOrdinals(result)).toEqual([1, 3]);
    expect(result.failed).toEqual([{ ordinal: 2, reason: "missing" }]);
    expect(h.uploads.map((image) => image.ordinal)).toEqual([1, 3]);
    expect(h.sent.map((image) => image.ordinal)).toEqual([1, 3]);
    expect(result.text).toContain("2");
    expect(result.text).toContain("未发送");
    expect(result.textSent).toBeTrue();
    expect(h.texts.at(-1)).toBe(result.text);
    expect(replayHistory(state, root).current?.ordinals).toEqual([1, 3]);
  });

  test("a blank source position is never expanded into an unauthorized neighbour", async () => {
    const root = task();
    const source = savedSource([
      "https://img.example/kept-1.jpg",
      "",
      "https://img.example/kept-3.jpg",
    ]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");
    await sourceImage(root, source, 3, PNG, "image/png");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const h = transport();

    const { resolution, answer } = prepared(root, window, { action: "media", target: window.currentCode, ordinals: [], all: true }, state);
    expect(resolution.kind).toBe("resolved");
    if (resolution.kind === "resolved") expect(resolution.ordinals).toEqual([1, 3]);
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });

    expect(result.status).toBe("delivered");
    expect(result.deliveredOrdinals).toEqual([1, 3]);
    expect(result.failed).toEqual([]);
    expect(h.uploads.map((image) => image.ordinal)).toEqual([1, 3]);
    expect(h.sent.map((image) => image.ordinal)).toEqual([1, 3]);
  });

  test("the actual delivered set resolves a later target-less follow-up across posts", async () => {
    const root = task();
    const older = savedSource([
      "https://img.example/older-1.jpg",
      "https://img.example/older-2.jpg",
      "https://img.example/older-3.jpg",
    ]);
    const newer = savedSource([
      "https://img.example/newer-1.jpg",
      "https://img.example/newer-2.jpg",
      "https://img.example/newer-3.jpg",
    ]);
    addPost(root, older);
    addPost(root, newer);
    const olderBytes = [JPEG, PNG, new Uint8Array([0xff, 0xd8, 0xff, 0x01])];
    const newerBytes = [PNG, JPEG, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01])];
    await sourceImage(root, older, 1, olderBytes[0]!, "image/jpeg");
    // Ordinal 2 is deliberately never stored: the post keeps its original gap.
    await sourceImage(root, older, 3, olderBytes[2]!, "image/jpeg");
    await sourceImage(root, newer, 1, newerBytes[0]!, "image/png");
    await sourceImage(root, newer, 2, newerBytes[1]!, "image/jpeg");
    await sourceImage(root, newer, 3, newerBytes[2]!, "image/png");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();

    const newerPlan = prepared(root, window, { action: "media", target: "p1", ordinals: [], all: true }, state);
    const newerTransport = transport();
    const first = await deliverMediaPlan(newerPlan.answer, {
      target: newerTransport.target,
      sendText: newerTransport.sendText,
      sendImage: newerTransport.sendImage,
    });
    expect(first.deliveredOrdinals).toEqual([1, 2, 3]);

    const olderPlan = prepared(root, window, { action: "media", target: "p2", ordinals: [], all: true }, state);
    const olderTransport = transport();
    const second = await deliverMediaPlan(olderPlan.answer, {
      target: olderTransport.target,
      sendText: olderTransport.sendText,
      sendImage: olderTransport.sendImage,
    });
    expect(second.deliveredOrdinals).toEqual([1, 3]);
    expect(second.failed).toEqual([{ ordinal: 2, reason: "missing" }]);

    // The model omitted the target. The host must use the actual latest delivered set (p2), not
    // substitute the current post p1. Ordinal 3 keeps its identity across both posts.
    const follow = prepared(root, window, { action: "media", target: null, ordinals: [3], all: false }, state);
    const followTransport = transport();
    const third = await deliverMediaPlan(follow.answer, {
      target: followTransport.target,
      sendText: followTransport.sendText,
      sendImage: followTransport.sendImage,
    });
    expect(third.status).toBe("delivered");
    expect(third.deliveredOrdinals).toEqual([3]);
    expect(third.candidate?.code).toBe("p2");
    expect(followTransport.sent.map((image) => image.bytes)).toEqual([olderBytes[2]!]);

    // "All images from the previous set" stays the actually delivered set, gaps included.
    const allPrevious = prepared(root, window, { action: "media", target: null, ordinals: [], all: true }, state);
    const allTransport = transport();
    const fourth = await deliverMediaPlan(allPrevious.answer, {
      target: allTransport.target,
      sendText: allTransport.sendText,
      sendImage: allTransport.sendImage,
    });
    expect(fourth.deliveredOrdinals).toEqual([1, 3]);
    expect(fourth.failed).toEqual([]);
    expect(allTransport.sent.map((image) => image.bytes)).toEqual([olderBytes[0]!, olderBytes[2]!]);

    // A position outside the actual delivered set is reported as its original gap, not dropped
    // from the result because the other requested position was sent.
    const mixed = prepared(root, window, { action: "media", target: null, ordinals: [1, 2], all: false }, state);
    const mixedTransport = transport();
    const fifth = await deliverMediaPlan(mixed.answer, {
      target: mixedTransport.target,
      sendText: mixedTransport.sendText,
      sendImage: mixedTransport.sendImage,
    });
    expect(fifth.status).toBe("partial");
    expect(fifth.deliveredOrdinals).toEqual([1]);
    expect(fifth.failed).toEqual([{ ordinal: 2, reason: "not-delivered" }]);
    expect(mixedTransport.sent.map((image) => image.bytes)).toEqual([olderBytes[0]!]);
  });

  test("a withdrawal after upload makes the revalidation refuse before the channel send", async () => {
    const root = task();
    const attachment = await uploadImage(root, "message.jpg", JPEG);
    pointerNote(root, "note-withdraw");
    const row = addImageMessage(root, [attachment], "note-withdraw");
    expect(row.id).toBeGreaterThan(0);
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const h = transport({
      beforeRevalidate: async () => {
        const note = db().note("note-withdraw");
        db().putNote({ ...note!, status: "withdrawn" });
      },
    });

    const { answer } = prepared(root, window, { action: "media", target: window.currentCode, ordinals: [1], all: false }, state);
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });

    expect(h.uploads.map((image) => image.ordinal)).toEqual([1]);
    expect(h.sent).toEqual([]);
    expect(result.status).toBe("not-delivered");
    expect(result.deliveredOrdinals).toEqual([]);
    expect(result.failed).toEqual([{ ordinal: 1, reason: "stale" }]);
    expect(result.text).toContain("没有图片发送成功");
    expect(result.textSent).toBeTrue();
    expect(revalidateConversationTarget(window, "p1", options({ context: root.id }), ACTOR, { now: () => NOW }))
      .toEqual({ kind: "refused", reason: "message-withdrawn" });
  });

  test("revalidation is per image, so a withdrawal between uploads stops only the later image", async () => {
    const root = task();
    const first = await uploadImage(root, "first.jpg", JPEG);
    const second = await uploadImage(root, "second.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0x02, 0xff, 0xd9]));
    pointerNote(root, "note-per-image");
    addImageMessage(root, [first, second], "note-per-image");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const h = transport({
      beforeRevalidate: async (image) => {
        if (image.ordinal !== 2) return;
        const note = db().note("note-per-image");
        db().putNote({ ...note!, status: "withdrawn" });
      },
    });

    const { answer } = prepared(root, window, { action: "media", target: window.currentCode, ordinals: [], all: true }, state);
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });

    expect(h.uploads.map((image) => image.ordinal)).toEqual([1, 2]);
    expect(h.sent.map((image) => image.ordinal)).toEqual([1]);
    expect(result.status).toBe("partial");
    expect(result.deliveredOrdinals).toEqual([1]);
    expect(result.failed).toEqual([{ ordinal: 2, reason: "stale" }]);
    expect(result.text).toContain("已发送第 1");
    expect(result.text).toContain("第 2 张");
  });

  test("a text failure before any image never becomes a success claim", async () => {
    const root = task();
    const source = savedSource(["https://img.example/text-failure.jpg"]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const h = transport({ textOk: false });

    const { answer } = prepared(root, window, { action: "media", target: window.currentCode, ordinals: [1], all: false }, state);
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
      text: "未改写的原文",
    });

    expect(result.status).toBe("not-delivered");
    expect(result.deliveredOrdinals).toEqual([]);
    expect(result.sent).toEqual([]);
    expect(h.uploads).toEqual([]);
    expect(result.text).toContain("没有图片发送成功");
    expect(result.text).not.toContain("已发送");
    expect(result.captionSent).toBeFalse();
    expect(result.textSent).toBeFalse();
  });

  test("a missing original is reported as an unsent numbered position, never filled from a neighbour", async () => {
    const root = task();
    const source = savedSource(["https://img.example/only.jpg"]);
    addPost(root, source);
    // Metadata offers ordinal 1 but no bytes were ever stored for it.
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const h = transport();

    const { answer } = prepared(root, window, { action: "media", target: window.currentCode, ordinals: [1], all: false }, state);
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });

    expect(result.status).toBe("not-delivered");
    expect(result.ok).toBeFalse();
    expect(result.deliveredOrdinals).toEqual([]);
    expect(result.failed).toEqual([{ ordinal: 1, reason: "missing" }]);
    expect(h.uploads).toEqual([]);
    expect(result.text).toContain("1");
    expect(result.text).toContain("没有图片发送成功");
  });
});

describe("retry-images is explicit, refilled, bounded and text-preserving", () => {
  test("an explicit retry refills only its source gaps, retries twice at most and keeps the caption exact", async () => {
    const root = task();
    const source = savedSource(["https://img.example/retry-one.jpg", "https://img.example/retry-two.jpg"]);
    addPost(root, source);
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const loaded: string[] = [];
    const loaderCalls: string[] = [];
    const h = transport({ failFirst: 1, failFirstFor: [1] });
    const imageLoader = async (url: string) => {
      loaderCalls.push(url);
      loaded.push(url);
      return url.endsWith("one.jpg")
        ? { bytes: JPEG, mime: "image/jpeg" }
        : { bytes: PNG, mime: "image/png" };
    };

    const { plan, answer } = prepared(
      root,
      window,
      { action: "retry-images", target: window.currentCode, ordinals: [1, 2], all: false },
      state,
      "原文说明：两张图片",
    );
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
      text: "原文说明：两张图片",
      imageLoader,
      maxAttemptsPerImage: MEDIA_DELIVERY_RETRY_ATTEMPTS,
      retryDelayMs: 0,
    });

    expect(result.status).toBe("delivered");
    expect(result.deliveredOrdinals).toEqual([1, 2]);
    expect(result.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 2]);
    expect(h.sent.map((image) => image.bytes)).toEqual([JPEG, PNG]);
    expect(h.texts).toEqual(["原文说明：两张图片"]);
    expect(loaderCalls).toHaveLength(2);
    expect(loaded).toEqual(["https://img.example/retry-one.jpg", "https://img.example/retry-two.jpg"]);
    expect(result.retry).toMatchObject({
      action: "retry-images",
      attempts: 3,
      retried: 1,
      maxAttemptsPerImage: 2,
      refilled: [1, 2],
    });
    expect(result.retry?.refillFailures).toEqual([]);
    expect(plan.text).toBe("原文说明：两张图片");
    expect(replayHistory(state, root).current?.ordinals).toEqual([1, 2]);
  });

  test("an expired authorization is refused before any transport call", async () => {
    const root = task();
    const source = savedSource(["https://img.example/expires.jpg"]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    let clock = NOW;
    const plan = semanticPlan(root, { action: "media", target: window.currentCode, ordinals: [1], all: false });
    const resolution = resolve(plan, window);
    const answer = prepareMediaPlan({
      plan,
      window,
      resolution,
      actor: ACTOR,
      opts: options(),
      state,
      now: () => clock,
    });
    clock = NOW + CONVERSATION_TARGET_WINDOW_TTL_MS + 1;
    const h = transport();
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });

    expect(result.status).toBe("not-delivered");
    expect(result.reason).toBe("target-changed");
    expect(result.deliveredOrdinals).toEqual([]);
    expect(h.uploads).toEqual([]);
    expect(result.text).toContain("没有发送任何图片");
  });

  test("a target-less retry keeps the current target instead of an older delivered set", async () => {
    const root = task();
    const older = savedSource(["https://img.example/retry-older.jpg"]);
    const newer = savedSource(["https://img.example/retry-newer.jpg"]);
    addPost(root, older);
    addPost(root, newer);
    await sourceImage(root, older, 1, PNG, "image/png");
    await sourceImage(root, newer, 1, JPEG, "image/jpeg");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();

    // Seed history with the older post first, so a target-less retry would have a tempting
    // previous delivered set if it incorrectly reused the media follow-up path.
    const seed = prepared(root, window, { action: "media", target: "p2", ordinals: [1], all: false }, state);
    const seedTransport = transport();
    const seeded = await deliverMediaPlan(seed.answer, {
      target: seedTransport.target,
      sendText: seedTransport.sendText,
      sendImage: seedTransport.sendImage,
    });
    expect(seeded.deliveredOrdinals).toEqual([1]);
    expect(replayHistory(state, root).current?.candidate.code).toBe("p2");

    const retry = prepared(root, window, { action: "retry-images", target: null, ordinals: [1], all: false }, state);
    const h = transport();
    const result = await deliverMediaPlan(retry.answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });

    expect(result.status).toBe("delivered");
    expect(result.candidate?.code).toBe("p1");
    expect(h.sent.map((image) => image.bytes)).toEqual([JPEG]);
  });

  test("media never retries or refills, and a retry action cannot run under a media plan", async () => {
    const root = task();
    const source = savedSource(["https://img.example/no-auto-retry.jpg"]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const h = transport({ alwaysFail: true });

    const media = prepared(root, window, { action: "media", target: window.currentCode, ordinals: [1], all: false }, state);
    const result = await deliverMediaPlan(media.answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
      imageLoader: async () => {
        throw new Error("media must not refill");
      },
      maxAttemptsPerImage: 3,
      retryDelayMs: 0,
    });
    expect(result.status).toBe("not-delivered");
    expect(h.uploads.map((image) => image.ordinal)).toEqual([1]);
    expect(result.retry).toBeNull();
    expect(result.failed).toEqual([{ ordinal: 1, reason: "send-failed" }]);

    const mediaPlan = semanticPlan(root, { action: "media", target: window.currentCode, ordinals: [1], all: false });
    const retryResolution = resolve(
      semanticPlan(root, { action: "retry-images", target: window.currentCode, ordinals: [1], all: false }),
      window,
    );
    const mismatch = prepareMediaPlan({
      plan: mediaPlan,
      window,
      resolution: retryResolution,
      actor: ACTOR,
      opts: options(),
      state,
      now: () => NOW,
    });
    expect(mismatch.answerReply).toContain("没有发送任何图片");
    const denied = await deliverMediaPlan(mismatch, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });
    expect(denied.status).toBe("not-prepared");
    expect(h.uploads).toHaveLength(1);
  });

  test("a retry without an explicit position sends nothing", async () => {
    const root = task();
    const source = savedSource(["https://img.example/no-position.jpg"]);
    addPost(root, source);
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const plan = semanticPlan(root, { action: "retry-images", target: window.currentCode, ordinals: [], all: false });
    const resolution = resolve(plan, window);
    const answer = prepareMediaPlan({
      plan,
      window,
      resolution,
      actor: ACTOR,
      opts: options(),
      state,
      now: () => NOW,
    });
    expect(answer.answerReply).toContain("没有发送任何图片");
    const h = transport();
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
      imageLoader: async () => {
        throw new Error("an unauthorized retry must not refill");
      },
    });
    expect(result.status).toBe("not-prepared");
    expect(h.texts).toEqual([]);
    expect(h.uploads).toEqual([]);
  });
});

describe("no model-facing image or false success", () => {
  test("generated plans and outcomes carry ordinals and metadata but never bytes, locators or names", async () => {
    const root = task();
    const source = savedSource(["https://img.example/private-1.jpg", "https://img.example/private-2.jpg"]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");
    await sourceImage(root, source, 2, PNG, "image/png");
    const window = windowFor(root);
    const state = createMemoryMediaReplyState();
    const { answer } = prepared(root, window, { action: "media", target: window.currentCode, ordinals: [], all: true }, state);
    const h = transport();
    const result = await deliverMediaPlan(answer, {
      target: h.target,
      sendText: h.sendText,
      sendImage: h.sendImage,
    });

    const planJson = JSON.stringify(answer);
    for (const hidden of ["private-1", "private-2", "img.example", "Uint8Array", "data:image", ".jpg", "locator"]) {
      expect(planJson).not.toContain(hidden);
    }
    const resultJson = JSON.stringify(result);
    for (const hidden of ["private-1", "private-2", "img.example", "Uint8Array", "data:image", ".jpg", "locator", "filename"]) {
      expect(resultJson).not.toContain(hidden);
    }
    expect(result.sent.every((part) => part.type === "text" || typeof part.bytes === "number")).toBeTrue();
  });
});
