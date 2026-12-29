import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Synthetic only. Every runtime path is isolated before a product module is loaded: a fresh home,
// memory directory and work directory, a private SQLite file per test, an injected image reader,
// an injected transport and an injected acquisition loader. No real daemon data, model, network or
// channel request is touched.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const previousWork = process.env.VICBOT_WORK_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-accept-history-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-accept-history-memory-"));
const work = mkdtempSync(join(tmpdir(), "vicbot-accept-history-work-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;
process.env.VICBOT_WORK_DIR = work;

const realFetch = globalThis.fetch;
globalThis.fetch = (() => {
  throw new Error("the accept-history test must not reach the network");
}) as unknown as typeof fetch;

const { ATTACHMENT_DIR } = await import("../src/config");
const { createTask } = await import("../src/engine/create");
const { ensureMemory } = await import("../src/wake/memory");
const { seedTemplates } = await import("../src/templates");
const { Store, closeDb, db, useStore } = await import("../src/store");
const { setMemoryEpochSource } = await import("../src/answer/epoch");
const {
  captureConversationTargets,
  conversationRequestTargets,
} = await import("../src/answer/conversation-targets");
const { resolveConversationRequest } = await import("../src/answer/conversation-request");
const { deliverMediaPlan, hasPreparedMedia, prepareMediaPlan } = await import("../src/media/delivery");
const {
  MEDIA_REPLY_LIMITS,
  createMediaReplier,
} = await import("../src/media/reply");
const { MEDIA_REPLY_HISTORY_TABLE, createDurableMediaReplyState } = await import("../src/media/history");
const { storeSourceImage } = await import("../src/media/store");
type MediaAccess = import("../src/media/reply").MediaAccess;
type MediaCandidate = import("../src/media/reply").MediaCandidate;
type MediaDeliveryRecord = import("../src/media/reply").MediaDeliveryRecord;
type MediaImage = import("../src/media/reply").MediaImage;
type MediaImageReader = import("../src/media/reply").MediaImageReader;
type MediaReplyLimits = import("../src/media/reply").MediaReplyLimits;
type MediaReplyState = import("../src/media/reply").MediaReplyState;
type MediaScope = import("../src/media/reply").MediaScope;
type Actor = import("../src/engine/tasks").Actor;
type IntakeOptions = import("../src/engine/tasks").IntakeOptions;
type SavedSource = import("../src/types").SavedSource;
type Task = import("../src/types").Task;
type ThreadRow = import("../src/types").ThreadRow;
type SemanticPlan = import("../src/semantics/intake").SemanticPlan;
type SemanticUnderstanding = import("../src/semantics/types").SemanticUnderstanding;
type ConversationTargetWindow = import("../src/answer/conversation-targets").ConversationTargetWindow;
type ConversationRequestResolution = import("../src/answer/conversation-request").ConversationRequestResolution;
type MediaDeliveryResult = import("../src/media/delivery").MediaDeliveryResult;

const ACTOR: Actor = { device: "wecom-kf:history-user", scope: "standard" };
const PARALLEL = "wecom-kf:history-lane";
const NOW = 1_700_000_000_000;
const EPOCH = "accept-history-epoch";
const BINDING = { device: ACTOR.device, conversation: "root-1", taskId: "root-1", parallel: PARALLEL } as const;

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const PNG = new Uint8Array(40);
PNG.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
const JPEG_ALT = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x02, 0xff, 0xd9]);

afterAll(() => {
  closeStore();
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

let storeSerial = 0;
let storePath = "";

function closeStore(): void {
  closeDb();
}

function openStore(): void {
  storeSerial += 1;
  storePath = join(home, `accept-history-${storeSerial}.sqlite`);
  useStore(new Store(storePath));
}

/** A restart keeps the same SQLite file, not the process-local store handle. */
function restartStore(): void {
  closeStore();
  useStore(new Store(storePath));
}

beforeEach(() => {
  openStore();
  seedTemplates();
  ensureMemory();
  setMemoryEpochSource(() => EPOCH);
  rmSync(ATTACHMENT_DIR, { recursive: true, force: true });
});

afterEach(() => {
  setMemoryEpochSource(null);
  closeStore();
});

// ── reply-level harness: durable state, injected reader and transport ──────────────────────────

function accessOf(overrides: { device?: string; scope?: MediaScope; taskId?: string; parallel?: string } = {}): MediaAccess {
  return {
    actor: { device: overrides.device ?? ACTOR.device, scope: overrides.scope ?? "standard" },
    parallel: overrides.parallel ?? PARALLEL,
    taskId: overrides.taskId ?? BINDING.taskId,
  };
}

type SourceCandidateOverrides = Partial<Omit<Extract<MediaCandidate, { kind: "source" }>, "kind" | "code" | "title">>;
type MessageCandidateOverrides = Partial<Omit<Extract<MediaCandidate, { kind: "message" }>, "kind" | "code" | "title">>;

function sourceCandidate(code: string, title: string, overrides: SourceCandidateOverrides = {}): MediaCandidate {
  return {
    code,
    title,
    kind: "source",
    source: { id: `lib-${code}` },
    imageCount: 2,
    version: "v1",
    binding: { ...BINDING },
    ...overrides,
  };
}

function messageCandidate(code: string, title: string, rowId: number, overrides: MessageCandidateOverrides = {}): MediaCandidate {
  return {
    code,
    title,
    kind: "message",
    row: { id: rowId, taskId: BINDING.taskId },
    imageCount: 1,
    version: "m1",
    binding: { ...BINDING },
    ...overrides,
  };
}

function imageMap(locator: string, ordinals: readonly number[], missing: readonly number[] = []): Map<string, Uint8Array | null> {
  const map = new Map<string, Uint8Array | null>();
  for (const ordinal of ordinals) {
    map.set(`${locator}:${ordinal}`, missing.includes(ordinal) ? null : new TextEncoder().encode(`${locator}-byte-${ordinal}`));
  }
  return map;
}

interface ReplyHarnessOptions {
  images?: Map<string, Uint8Array | null>;
  reader?: MediaImageReader;
  textOk?: boolean;
  imageOk?: (image: MediaImage) => boolean;
  now?: () => number;
  limits?: MediaReplyLimits;
  state?: MediaReplyState;
  recordDelivery?: (record: MediaDeliveryRecord) => void | Promise<void>;
}

function replyHarness(options: ReplyHarnessOptions = {}) {
  const reads: { locator: string; ordinal: number }[] = [];
  const texts: string[] = [];
  const images: MediaImage[] = [];
  const records: MediaDeliveryRecord[] = [];
  const reader: MediaImageReader = options.reader ?? {
    async readSourceImage(_access, source, ordinal) {
      reads.push({ locator: `source:${source.id}`, ordinal });
      const value = options.images?.get(`source:${source.id}:${ordinal}`);
      return value ? { bytes: value, mime: "image/png", ordinal } : null;
    },
    async readMessageImage(_access, row, ordinal) {
      reads.push({ locator: `message:${row.id}`, ordinal });
      const value = options.images?.get(`message:${row.id}:${ordinal}`);
      return value ? { bytes: value, mime: "image/png", ordinal } : null;
    },
  };
  const replier = createMediaReplier<{ chat: string }>({
    reader,
    sendText: async (_target, text) => {
      texts.push(text);
      return options.textOk ?? true;
    },
    sendImage: async (_target, image) => {
      images.push(image);
      return options.imageOk ? options.imageOk(image) : true;
    },
    now: options.now,
    state: options.state ?? createDurableMediaReplyState(),
    recordDelivery: async (record) => {
      records.push(record);
      await options.recordDelivery?.(record);
    },
    ...(options.limits ?? {}),
  });
  return { replier, reads, texts, images, records };
}

function sendInput(
  candidates: readonly MediaCandidate[],
  request: { target?: string | null; ordinals?: readonly number[] | null; all?: boolean; post?: "current" | "previous" },
  extras: { text?: string; access?: MediaAccess; conversation?: string } = {},
) {
  return {
    access: extras.access ?? accessOf(),
    conversation: extras.conversation ?? BINDING.conversation,
    target: { chat: "chat-1" },
    candidates,
    request,
    ...(extras.text !== undefined ? { text: extras.text } : {}),
  };
}

function durableRows(): string[] {
  return (db().db.query(`SELECT data FROM ${MEDIA_REPLY_HISTORY_TABLE}`).all() as { data: string }[])
    .map((row) => row.data);
}

// ── delivery-level fixtures: synthetic task, source, post, window and semantic plan ────────────

let taskSerial = 0;

function task(createdAt = NOW): Task {
  taskSerial += 1;
  const created = createTask({
    title: `Synthetic history conversation ${taskSerial}`,
    goal: "synthetic conversation for delivered-image history",
    route: "explore",
    effort: "quick",
    meta: {
      actorDevice: ACTOR.device,
      actorScope: ACTOR.scope,
      parallel: PARALLEL,
      project: "alpha",
    },
  });
  return db().patchTask(created.id, { createdAt }) ?? created;
}

let sourceSerial = 0;

function savedSource(images: readonly string[], overrides: Partial<SavedSource> = {}): SavedSource {
  sourceSerial += 1;
  const id = overrides.id ?? `lib_history_${sourceSerial}`;
  const title = overrides.title ?? `Synthetic history post ${sourceSerial}`;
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

function options(root: Task): IntakeOptions {
  return { context: root.id, parallel: PARALLEL } as IntakeOptions;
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

function resolve(plan: SemanticPlan, window: ConversationTargetWindow): ConversationRequestResolution {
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
  overrides: { text?: string; now?: number; limits?: MediaReplyLimits; state?: MediaReplyState } = {},
) {
  const plan = semanticPlan(root, request, overrides.text ?? "发送图片");
  const resolution = resolve(plan, window);
  const answer = prepareMediaPlan({
    plan,
    window,
    resolution,
    actor: ACTOR,
    opts: options(root),
    ...(overrides.state ? { state: overrides.state } : {}),
    now: () => overrides.now ?? NOW,
    ...(overrides.limits ? { limits: overrides.limits } : {}),
  });
  return { plan, resolution, answer };
}

async function sourceImage(root: Task, source: SavedSource, ordinal: number, image: Uint8Array, mime: string): Promise<void> {
  await storeSourceImage(
    { actor: { device: ACTOR.device, scope: "standard" }, parallel: PARALLEL, taskId: root.id },
    db().savedSource(source.id) ?? source,
    { bytes: image, mime, ordinal },
  );
}

function transport() {
  const texts: string[] = [];
  const sent: MediaImage[] = [];
  const sendText = async (_target: { chat: string }, text: string): Promise<boolean> => {
    texts.push(text);
    return true;
  };
  const sendImage = async (_target: { chat: string }, image: MediaImage, revalidate: () => Promise<boolean>): Promise<boolean> => {
    if (!(await revalidate())) return false;
    sent.push(image);
    return true;
  };
  return { texts, sent, sendText, sendImage, target: { chat: "chat-1" } };
}

async function deliver(answer: SemanticPlan, overrides: { text?: string; imageLoader?: (url: string) => Promise<{ bytes: Uint8Array; mime: string }> } = {}) {
  const h = transport();
  const result = await deliverMediaPlan(answer, {
    target: h.target,
    sendText: h.sendText,
    sendImage: h.sendImage,
    ...(overrides.text !== undefined ? { text: overrides.text } : {}),
    ...(overrides.imageLoader ? { imageLoader: overrides.imageLoader, retryDelayMs: 0 } : {}),
  });
  return { result, sent: h.sent, texts: h.texts };
}

function deliveryOrdinals(result: MediaDeliveryResult): number[] {
  return result.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : []);
}

// ── durable reply history ────────────────────────────────────────────────────────────────────

describe("durable delivered-image history", () => {
  test("the actual set survives a restart and a bare resend reuses exactly its ordinals", async () => {
    const candidate = sourceCandidate("A", "图集 A", { imageCount: 3 });
    const h = replyHarness({
      images: imageMap("source:lib-A", [1, 2, 3]),
      imageOk: (image) => image.ordinal !== 2,
    });

    const first = await h.replier.send(sendInput([candidate], { target: "A", all: true }));
    expect(first.ok).toBeTrue();
    if (!first.ok) return;
    expect(first.complete).toBeFalse();
    expect(first.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 3]);

    const stored = durableRows();
    expect(stored).toHaveLength(1);
    expect(stored[0]!).toContain('"ordinals":[1,3]');
    // Metadata only: no image bytes, no base64, no reader result and no path.
    for (const hidden of ["source:lib-A-byte", "Uint8Array", "data:image", "base64", "/tmp/"]) {
      expect(stored[0]!).not.toContain(hidden);
    }

    restartStore();
    const after = replyHarness({ images: imageMap("source:lib-A", [1, 2, 3]) });
    expect(after.replier.history(BINDING).current?.ordinals).toEqual([1, 3]);
    expect(after.replier.history(BINDING).stored).toBeTrue();

    const resend = await after.replier.send(sendInput([], {}));
    expect(resend.ok).toBeTrue();
    if (!resend.ok) return;
    expect(resend.complete).toBeTrue();
    expect(resend.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 3]);
    expect(after.reads.map((read) => read.ordinal)).toEqual([1, 3]);
    expect(after.images.map((image) => image.ordinal)).toEqual([1, 3]);
    expect(after.replier.history(BINDING).current?.ordinals).toEqual([1, 3]);
  });

  test("a bare request means the actual set, never the current post's full image list", async () => {
    const sentCandidate = sourceCandidate("A", "图集 A", { imageCount: 3 });
    const other = sourceCandidate("B", "别的图集", { source: { id: "lib-B" }, imageCount: 3, version: "v9" });
    const h = replyHarness({ images: imageMap("source:lib-A", [1, 2, 3]) });

    const first = await h.replier.send(sendInput([sentCandidate], { target: "A", ordinals: [2] }));
    expect(first.ok).toBeTrue();
    expect(h.replier.history(BINDING).current?.ordinals).toEqual([2]);

    const resend = await h.replier.send(sendInput([sentCandidate, other], {}));
    expect(resend.ok).toBeTrue();
    if (!resend.ok) return;
    expect(resend.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([2]);
    expect(h.reads.at(-1)?.locator).toBe("source:lib-A");
    expect(h.reads.at(-1)?.ordinal).toBe(2);
  });

  test("a new turn's code for another article is refused, never substituted", async () => {
    const h = replyHarness({ images: imageMap("source:lib-A", [1, 2]) });
    await h.replier.send(sendInput([sourceCandidate("p1", "旧文章", { source: { id: "lib-A" }, imageCount: 2 })], { target: "p1", all: true }));
    const before = h.reads.length;

    const replacement = sourceCandidate("p1", "新文章", {
      source: { id: "lib-B" },
      imageCount: 2,
      version: "vB",
    });
    const refused = await h.replier.resolve(sendInput([replacement], {}));
    expect(refused.ok).toBeFalse();
    if (refused.ok) return;
    expect(refused.reason).toBe("stale");
    expect(h.reads).toHaveLength(before);

    // The same article offered under a new slot is reattached by identity and version, and the
    // plan carries the current code so a later host lookup cannot pick the occupied old slot.
    const moved = await h.replier.resolve(sendInput([replacement, sourceCandidate("p2", "旧文章", { source: { id: "lib-A" }, imageCount: 2 })], {}));
    expect(moved.ok).toBeTrue();
    if (!moved.ok) return;
    expect(moved.plan.candidate.code).toBe("p2");
    expect(moved.plan.locator).toEqual({ kind: "source", source: { id: "lib-A" }, version: "v1" });
    expect(moved.plan.parts.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 2]);

    const changed = await h.replier.resolve(sendInput([
      sourceCandidate("p1", "同一来源新版本", { source: { id: "lib-A" }, imageCount: 2, version: "v2" }),
    ], {}));
    expect(changed.ok).toBeFalse();
    if (changed.ok) return;
    expect(changed.reason).toBe("stale");
  });

  test("another device, conversation, task or parallel lane never reuses the set", async () => {
    const h = replyHarness({ images: imageMap("source:lib-A", [1]) });
    await h.replier.send(sendInput([sourceCandidate("A", "图集 A", { imageCount: 1 })], { target: "A", ordinals: [1] }));
    const before = h.reads.length;

    for (const binding of [
      { ...BINDING, device: "telegram:someone-else" },
      { ...BINDING, conversation: "root-2" },
      { ...BINDING, taskId: "task-2" },
      { ...BINDING, parallel: "lane-2" },
    ]) {
      expect(h.replier.history(binding).current).toBeNull();
      expect(h.replier.history(binding).stored).toBeFalse();
    }

    const foreign = await h.replier.send(sendInput([], {}, {
      access: accessOf({ device: "telegram:someone-else", taskId: "task-2" }),
      conversation: "root-2",
    }));
    expect(foreign.ok).toBeFalse();
    if (foreign.ok) return;
    expect(foreign.reason).toBe("missing");
    expect(h.reads).toHaveLength(before);

    const notify = await h.replier.send(sendInput([], {}, { access: accessOf({ scope: "notify" }) }));
    expect(notify.ok).toBeFalse();
    if (notify.ok) return;
    expect(notify.reason).toBe("not-authorized");
    expect(h.reads).toHaveLength(before);

    const foreignCandidate = sourceCandidate("F", "别处", { binding: { ...BINDING, device: "telegram:someone-else" } });
    const notAuthorized = await h.replier.send(sendInput([foreignCandidate], { target: "F", ordinals: [1] }));
    expect(notAuthorized.ok).toBeFalse();
    if (notAuthorized.ok) return;
    expect(notAuthorized.reason).toBe("not-authorized");
    expect(h.reads).toHaveLength(before);
  });

  test("an expired set is refused instead of falling back to another post", async () => {
    let clock = NOW;
    const h = replyHarness({
      images: imageMap("source:lib-A", [1]),
      now: () => clock,
    });
    await h.replier.send(sendInput([sourceCandidate("A", "图集 A", { imageCount: 1 })], { target: "A", ordinals: [1] }));
    const before = h.reads.length;
    clock += MEDIA_REPLY_LIMITS.historyTtlMs + 1;

    expect(h.replier.history(BINDING).current).toBeNull();
    expect(h.replier.history(BINDING).stored).toBeTrue();
    const expired = await h.replier.send(sendInput([sourceCandidate("B", "新文章", { source: { id: "lib-B" }, imageCount: 1 })], {}));
    expect(expired.ok).toBeFalse();
    if (expired.ok) return;
    expect(expired.reason).toBe("expired");
    expect(h.reads).toHaveLength(before);
  });

  test("partial, failed and withdrawn sends never claim that a position reached the person", async () => {
    const clock = NOW;
    const candidate = messageCandidate("M", "截图", 42, { imageCount: 2 });
    const first = replyHarness({ images: imageMap("message:42", [1, 2]), now: () => clock });
    const both = await first.replier.send(sendInput([candidate], { target: "M", all: true }));
    expect(both.ok).toBeTrue();
    expect(first.replier.history(BINDING).current?.ordinals).toEqual([1, 2]);

    restartStore();
    const withdrawn = replyHarness({ images: imageMap("message:42", [1], [2]), now: () => clock });
    const partial = await withdrawn.replier.send(sendInput([], {}));
    expect(partial.ok).toBeTrue();
    if (!partial.ok) return;
    expect(partial.complete).toBeFalse();
    expect(partial.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1]);
    expect(partial.failed).toEqual([{ ordinal: 2, reason: "missing" }]);
    expect(withdrawn.images.map((image) => image.ordinal)).toEqual([1]);

    const textFailure = replyHarness({ images: imageMap("message:42", [1]), textOk: false });
    const noText = await textFailure.replier.send(sendInput([candidate], { target: "M", ordinals: [1] }, { text: "说明" }));
    expect(noText.ok).toBeFalse();
    expect(textFailure.images).toEqual([]);

    const fresh = replyHarness({ images: new Map() });
    const otherBinding = { ...BINDING, conversation: "root-2", taskId: "root-2" };
    const noImage = await fresh.replier.send(sendInput(
      [sourceCandidate("Z", "坏图", { source: { id: "lib-Z" }, imageCount: 1, binding: otherBinding })],
      { target: "Z", ordinals: [1] },
      { access: accessOf({ taskId: "root-2" }), conversation: "root-2" },
    ));
    expect(noImage.ok).toBeFalse();
    if (noImage.ok) return;
    expect(noImage.failed).toEqual([{ ordinal: 1, reason: "missing" }]);
    expect(fresh.replier.history(otherBinding).current).toBeNull();
  });

  test("concurrent sends on one binding are serialized and merge only confirmed ordinals", async () => {
    const h = replyHarness({ images: imageMap("source:lib-A", [1, 2]) });
    const candidate = sourceCandidate("A", "图集 A", { imageCount: 2 });

    const results = await Promise.all([
      h.replier.send(sendInput([candidate], { target: "A", ordinals: [1] })),
      h.replier.send(sendInput([candidate], { target: "A", ordinals: [2] })),
    ]);

    expect(results.every((result) => result.ok)).toBeTrue();
    expect(h.replier.history(BINDING).current?.ordinals).toEqual([1, 2]);
    expect([...new Set(h.images.map((image) => image.ordinal))].sort()).toEqual([1, 2]);

    const resend = await h.replier.send(sendInput([], {}));
    expect(resend.ok).toBeTrue();
    if (!resend.ok) return;
    expect(resend.sent.flatMap((part) => part.type === "image" ? [part.ordinal] : [])).toEqual([1, 2]);
  });
});

// ── delivery host: authorization, restart, cross-root, expiry and refill ───────────────────────

describe("delivery host re-sends the actual set after restart", () => {
  test("a partial multi-image delivery survives restart and is resent by identity, not by a reused code", async () => {
    const root = task(NOW);
    const older = savedSource([
      "https://img.example/older-1.jpg",
      "https://img.example/older-2.jpg",
      "https://img.example/older-3.jpg",
    ]);
    addPost(root, older);
    await sourceImage(root, older, 1, JPEG, "image/jpeg");
    // Ordinal 2 is never stored: the delivered set keeps the real gap.
    await sourceImage(root, older, 3, PNG, "image/png");

    const firstWindow = windowFor(root);
    const first = prepared(root, firstWindow, { action: "media", target: "p1", ordinals: [], all: true });
    expect(hasPreparedMedia(first.answer)).toBeTrue();
    const firstDelivery = await deliver(first.answer);
    expect(firstDelivery.result.status).toBe("partial");
    expect(firstDelivery.result.ok).toBeFalse();
    expect(firstDelivery.result.deliveredOrdinals).toEqual([1, 3]);
    expect(firstDelivery.result.failed).toEqual([{ ordinal: 2, reason: "missing" }]);
    expect(firstDelivery.sent.map((image) => image.ordinal)).toEqual([1, 3]);
    expect(firstDelivery.sent.map((image) => image.bytes)).toEqual([JPEG, PNG]);

    restartStore();

    // A newer post takes the p1 slot. The stored delivered article is still present as p2, so a
    // bare follow-up must find it by source identity and version, never by the old code.
    const newer = savedSource(["https://img.example/newer-1.jpg", "https://img.example/newer-2.jpg"]);
    addPost(root, newer);
    await sourceImage(root, newer, 1, JPEG_ALT, "image/jpeg");
    await sourceImage(root, newer, 2, JPEG, "image/jpeg");

    const secondWindow = windowFor(root);
    expect(secondWindow.currentCode).toBe("p1");
    expect(secondWindow.targets.find((target) => target.code === "p1")?.sourceId).toBe(newer.id);
    expect(secondWindow.targets.find((target) => target.code === "p2")?.sourceId).toBe(older.id);

    const bare = prepared(root, secondWindow, { action: "media", target: null, ordinals: [], all: false });
    expect(hasPreparedMedia(bare.answer)).toBeTrue();
    const resent = await deliver(bare.answer);

    expect(resent.result.status).toBe("delivered");
    expect(resent.result.ok).toBeTrue();
    expect(resent.result.deliveredOrdinals).toEqual([1, 3]);
    expect(resent.result.failed).toEqual([]);
    expect(resent.result.candidate?.code).toBe("p2");
    expect(resent.sent.map((image) => image.ordinal)).toEqual([1, 3]);
    expect(resent.sent.map((image) => image.bytes)).toEqual([JPEG, PNG]);
  });

  test("a delivered set from the previous root is re-sent after restart without touching the current post", async () => {
    const previous = task(NOW - 2_000);
    const older = savedSource([
      "https://img.example/root-older-1.jpg",
      "https://img.example/root-older-2.jpg",
      "https://img.example/root-older-3.jpg",
    ]);
    addPost(previous, older);
    await sourceImage(previous, older, 1, JPEG, "image/jpeg");
    await sourceImage(previous, older, 3, PNG, "image/png");

    const current = task(NOW);
    const currentWindow = windowFor(current);
    const prior = currentWindow.targets.find((target) => target.code === "h1");
    expect(prior?.taskId).toBe(previous.id);
    expect(prior?.sourceId).toBe(older.id);

    const h1 = prepared(current, currentWindow, { action: "media", target: "h1", ordinals: [], all: true });
    const h1Delivery = await deliver(h1.answer);
    expect(h1Delivery.result.status).toBe("partial");
    expect(h1Delivery.result.deliveredOrdinals).toEqual([1, 3]);

    restartStore();

    // No local post yet: the current code is the conversation, while h1 still names the previous
    // root's article. A target-less follow-up uses the actual delivered set, then reauthorizes h1.
    const bareWindow = windowFor(current);
    expect(bareWindow.currentCode).toBe("c1");
    const bare = prepared(current, bareWindow, { action: "media", target: null, ordinals: [], all: false });
    expect(hasPreparedMedia(bare.answer)).toBeTrue();
    const resent = await deliver(bare.answer);
    expect(resent.result.status).toBe("delivered");
    expect(resent.result.deliveredOrdinals).toEqual([1, 3]);
    expect(resent.result.candidate?.code).toBe("h1");
    expect(resent.sent.map((image) => image.bytes)).toEqual([JPEG, PNG]);

    // A new local post later occupies p1. The stored h1 article is still the last actual set, so it
    // is resent instead of silently switching to the new article's images.
    const local = savedSource(["https://img.example/root-current-1.jpg"]);
    addPost(current, local);
    await sourceImage(current, local, 1, JPEG_ALT, "image/jpeg");
    const changedWindow = windowFor(current);
    expect(changedWindow.currentCode).toBe("p1");
    const again = prepared(current, changedWindow, { action: "media", target: null, ordinals: [], all: false });
    const againDelivery = await deliver(again.answer);
    expect(againDelivery.result.status).toBe("delivered");
    expect(againDelivery.result.candidate?.code).toBe("h1");
    expect(againDelivery.result.deliveredOrdinals).toEqual([1, 3]);
    expect(againDelivery.sent.map((image) => image.bytes)).toEqual([JPEG, PNG]);
  });

  test("a replaced source after restart is refused instead of sending another version", async () => {
    const root = task(NOW);
    const source = savedSource(["https://img.example/replaced-original.jpg"]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");

    const window = windowFor(root);
    const first = prepared(root, window, { action: "media", target: "p1", ordinals: [1], all: false });
    expect((await deliver(first.answer)).result.deliveredOrdinals).toEqual([1]);

    restartStore();

    // The same saved source id now describes different image identity. The stored delivered set
    // must not be reattached to it just because the slot is still p1.
    db().putSavedSource({
      ...db().savedSource(source.id)!,
      title: "replaced after delivery",
      articleMetadata: {
        ...db().savedSource(source.id)!.articleMetadata!,
        images: ["https://img.example/replaced-new.jpg"],
      },
    });
    const changedWindow = windowFor(root);
    const refused = prepared(root, changedWindow, { action: "media", target: null, ordinals: [], all: false });
    expect(hasPreparedMedia(refused.answer)).toBeFalse();
    const denied = await deliver(refused.answer);
    expect(denied.result.status).toBe("not-prepared");
    expect(denied.sent).toEqual([]);
  });

  test("an expired delivered set after restart is refused before any transport", async () => {
    const root = task(NOW);
    const source = savedSource(["https://img.example/expires-history.jpg"]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");

    const window = windowFor(root);
    const first = prepared(root, window, { action: "media", target: "p1", ordinals: [1], all: false });
    expect((await deliver(first.answer)).result.status).toBe("delivered");

    restartStore();

    const later = NOW + MEDIA_REPLY_LIMITS.historyTtlMs + 1;
    const laterWindow = windowFor(root, later);
    const refused = prepared(root, laterWindow, { action: "media", target: null, ordinals: [], all: false }, { now: later });
    expect(hasPreparedMedia(refused.answer)).toBeFalse();
    expect(refused.answer.answerReply).toContain("过期");
    expect(refused.answer.answerReply).toContain("没有发送任何图片");

    const denied = await deliver(refused.answer);
    expect(denied.result.status).toBe("not-prepared");
    expect(denied.sent).toEqual([]);
  });

  test("a missing original is refilled only by the explicit retry path after restart", async () => {
    const root = task(NOW);
    const source = savedSource([
      "https://img.example/history-refill-1.jpg",
      "https://img.example/history-refill-2.jpg",
    ]);
    addPost(root, source);
    // Only ordinal 2 was stored; position 1 is a real gap.
    await sourceImage(root, source, 2, PNG, "image/png");

    const window = windowFor(root);
    const first = prepared(root, window, { action: "media", target: "p1", ordinals: [2], all: false });
    expect((await deliver(first.answer)).result.deliveredOrdinals).toEqual([2]);

    restartStore();

    const loads: string[] = [];
    const loader = async (url: string) => {
      loads.push(url);
      return { bytes: JPEG, mime: "image/jpeg" };
    };
    const afterWindow = windowFor(root);
    const media = prepared(root, afterWindow, { action: "media", target: null, ordinals: [], all: false });
    const mediaDelivery = await deliver(media.answer, { imageLoader: loader });
    expect(mediaDelivery.result.deliveredOrdinals).toEqual([2]);
    expect(mediaDelivery.sent.map((image) => image.bytes)).toEqual([PNG]);
    expect(loads).toEqual([]);

    const retry = prepared(root, afterWindow, { action: "retry-images", target: "p1", ordinals: [1, 2], all: false });
    expect(hasPreparedMedia(retry.answer)).toBeTrue();
    const retryDelivery = await deliver(retry.answer, { imageLoader: loader });
    expect(retryDelivery.result.status).toBe("delivered");
    expect(retryDelivery.result.deliveredOrdinals).toEqual([1, 2]);
    expect(retryDelivery.result.retry?.refilled).toEqual([1]);
    expect(loads).toEqual(["https://img.example/history-refill-1.jpg"]);
    expect(retryDelivery.sent.map((image) => image.bytes)).toEqual([JPEG, PNG]);
  });

  test("a prepared plan is claimed once even when two deliveries race", async () => {
    const root = task(NOW);
    const source = savedSource(["https://img.example/race-1.jpg", "https://img.example/race-2.jpg"]);
    addPost(root, source);
    await sourceImage(root, source, 1, JPEG, "image/jpeg");
    await sourceImage(root, source, 2, PNG, "image/png");

    const window = windowFor(root);
    const plan = prepared(root, window, { action: "media", target: "p1", ordinals: [], all: true });
    const left = transport();
    const right = transport();
    const [first, second] = await Promise.all([
      deliverMediaPlan(plan.answer, { target: left.target, sendText: left.sendText, sendImage: left.sendImage }),
      deliverMediaPlan(plan.answer, { target: right.target, sendText: right.sendText, sendImage: right.sendImage }),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual(["already-started", "delivered"]);
    expect(left.sent.length + right.sent.length).toBe(2);
    expect(deliveryOrdinals(first.status === "delivered" ? first : second)).toEqual([1, 2]);
  });
});
