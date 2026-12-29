import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Acceptance evidence for durable operation receipts.
 *
 * Every path is synthetic: a fresh home/memory directory, an in-memory or temporary SQLite store,
 * a scripted semantic understanding, injected senders and a fetch shim that only answers the
 * customer-service API paths this test exercises. No real model, network, WeChat instance or
 * production data is touched.
 */
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-accept-receipts-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-accept-receipts-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;

const { Store, db, useStore } = await import("../src/store");
const { createTask } = await import("../src/engine/create");
const { hostSay } = await import("../src/engine/host");
const { removeSource, saveSource } = await import("../src/library");
const { ensureMemory } = await import("../src/wake/memory");
const { seedTemplates } = await import("../src/templates");
const { resetWecomKfTokenCache, handleWecomKfMessage, newWecomKfState } = await import("../src/wecom-kf");
const { setSemanticServiceForTest } = await import("../src/semantics");
const { captureConversationTargetWindow } = await import("../src/answer/conversation-targets");
const { resolveConversationTurn } = await import("../src/answer/conversation-entry");
const {
  clearOperationReceipts,
  latestOperationReceipt,
  operationReceiptReply,
  operationReceiptScope,
  recordMediaOutcome,
  recordOperationReceipt,
  recordRemoveSourceOutcome,
} = await import("../src/answer/operation-receipt");
const { storeSourceImage } = await import("../src/media/store");
type SemanticPlan = import("../src/semantics/intake").SemanticPlan;
type SemanticService = import("../src/semantics").SemanticService;
type SemanticRequest = import("../src/semantics/types").SemanticRequest;
type SemanticUnderstanding = import("../src/semantics/types").SemanticUnderstanding;
type ConversationTargetWindow = import("../src/answer/conversation-targets").ConversationTargetWindow;
type OperationReceiptScope = import("../src/answer/operation-receipt").OperationReceiptScope;
type WecomKfConfig = import("../src/wecom-kf-config").WecomKfConfig;
type SavedSource = import("../src/types").SavedSource;
type Task = import("../src/types").Task;

const OPEN_KF_ID = "wk_accept_receipts";
const USER_ID = "wm_accept_receipts";
const DEVICE = `wecom-kf:${USER_ID}`;
const LANE = "kf:" + new Bun.CryptoHasher("sha256").update(`${OPEN_KF_ID}:${USER_ID}`).digest("hex");
const ACTOR = { device: DEVICE, scope: "standard" as const };
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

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
  resetWecomKfTokenCache();
  setSemanticServiceForTest(null);
});

afterEach(() => {
  setSemanticServiceForTest(null);
  clearOperationReceipts();
});

function config(): WecomKfConfig {
  return {
    corpId: "ww_accept_receipts", corpSecret: "synthetic-secret", token: "synthetic-token", aesKey: "synthetic-aes-key",
    publicHost: "localhost", callbackHost: "127.0.0.1", callbackPort: 0, path: "/wecom-kf",
    api: "http://wecom.invalid", users: new Set([USER_ID]), openKfIds: new Set(), open: false,
    welcome: null, allowPublicBind: false, readArticles: false, readXhs: false, chat: true,
  };
}

function understanding(overrides: Record<string, unknown> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "request", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "followup",
    informationNeed: "合成消息",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  } as unknown as SemanticUnderstanding;
}

/** Script a validated receipt query at the host boundary. */
function lastOperationUnderstanding(): SemanticUnderstanding {
  return understanding({
    intents: [{ kind: "question", confidence: 0.95 }],
    conversationRequest: { action: "status", target: null, ordinals: [], all: false, subject: "last-operation" },
  });
}

function mediaUnderstanding(code: string): SemanticUnderstanding {
  return understanding({
    conversationRequest: { action: "media", target: code, ordinals: [1, 2, 3], all: false },
  });
}

function confirmUnderstanding(): SemanticUnderstanding {
  return understanding({
    intents: [{ kind: "confirmation", confidence: 1 }],
    conversationRequest: { action: "confirm", target: null, ordinals: [], all: false },
  });
}

function removalUnderstanding(): SemanticUnderstanding {
  return understanding({
    conversationRequest: { action: "remove-source", target: null, ordinals: [], all: false },
  });
}

function installOutputs(...outputs: SemanticUnderstanding[]): { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  let index = 0;
  const service = {
    async understand(request: SemanticRequest) {
      calls.push(request);
      const value = outputs[Math.min(index, outputs.length - 1)]!;
      index += 1;
      return {
        ok: true as const,
        value,
        meta: { provider: "accept-receipts-scripted", model: null, cached: false, elapsedMs: 0 },
      };
    },
  } as unknown as SemanticService;
  setSemanticServiceForTest(service);
  return { calls };
}

function task(title = "合成回执会话"): Task {
  return createTask({
    title,
    goal: title,
    route: "explore",
    effort: "quick",
    meta: { actorDevice: DEVICE, actorScope: "standard", parallel: LANE, project: "receipts" },
  });
}

function savedPost(root: Task, title: string, images: readonly string[]): SavedSource {
  const saved = saveSource({
    url: `https://mp.weixin.qq.com/s/${encodeURIComponent(title)}`,
    title,
    taskId: root.id,
    origin: "manual",
  }, ACTOR).item;
  const source: SavedSource = {
    ...saved,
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
      affiliations: [],
    },
  };
  db().putSavedSource(source);
  hostSay(title, root.id, "say", source.id);
  return db().savedSource(source.id)!;
}

async function storeImages(root: Task, source: SavedSource, ordinals: readonly number[]): Promise<void> {
  for (const ordinal of ordinals) {
    await storeSourceImage(
      { actor: ACTOR, parallel: LANE, taskId: root.id },
      db().savedSource(source.id) ?? source,
      { ordinal, mime: "image/jpeg", bytes: JPEG },
    );
  }
}

function boundState(root: Task) {
  const state = newWecomKfState();
  state.current.set(`${OPEN_KF_ID}:${USER_ID}`, root.id);
  state.rootTarget.set(root.id, { externalUserId: USER_ID, openKfId: OPEN_KF_ID });
  return state;
}

function transport(failMediaId: string | null = null) {
  let uploads = 0;
  const sentMedia: string[] = [];
  const texts: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/cgi-bin/gettoken")) {
      return Response.json({ errcode: 0, access_token: "synthetic-access", expires_in: 7200 });
    }
    if (path.endsWith("/cgi-bin/media/upload")) {
      uploads += 1;
      return Response.json({ errcode: 0, type: "image", media_id: `synthetic-media-${uploads}` });
    }
    if (path.endsWith("/cgi-bin/kf/send_msg")) {
      const mediaId = `synthetic-media-${uploads}`;
      sentMedia.push(mediaId);
      return Response.json({ errcode: mediaId === failMediaId ? 1 : 0 });
    }
    throw new Error(`unexpected synthetic request: ${path}`);
  }) as typeof fetch;
  return { fetch: fetchFn, texts, sentMedia };
}

async function sendTextMessage(
  text: string,
  msgid: string,
  state: ReturnType<typeof newWecomKfState>,
  deps: { send: (target: { externalUserId: string; openKfId: string }, text: string) => Promise<boolean>; fetch?: typeof fetch },
): Promise<string | null> {
  return handleWecomKfMessage({
    msgid,
    origin: 3,
    open_kfid: OPEN_KF_ID,
    external_userid: USER_ID,
    msgtype: "text",
    text: { content: text },
  }, config(), state, deps);
}

function windowFor(root: Task): ConversationTargetWindow {
  const window = captureConversationTargetWindow({ context: root.id, parallel: LANE }, ACTOR);
  if (!window) throw new Error("synthetic conversation projection refused");
  return window;
}

function planWith(understandingIn: SemanticUnderstanding): SemanticPlan {
  return {
    ownerTaskId: "",
    text: "合成消息",
    action: "chat",
    targetTaskId: null,
    answerTaskId: null,
    capabilityIds: [],
    language: "zh",
    clarification: null,
    reason: "synthetic receipt test",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true, knowledgeOnly: false },
    understanding: understandingIn,
  };
}

describe("last-operation answer is a receipt, not ordinary task status", () => {
  test("the subject answer reads actual media positions and never falls through to status", () => {
    const root = task();
    const window = windowFor(root);
    const scope = operationReceiptScope(window)!;
    recordMediaOutcome({
      operationId: "synthetic-media-receipt",
      scope,
      action: "media",
      deliveredOrdinals: [1, 3],
      failed: [{ ordinal: 2, reason: "send-failed" }],
    });

    const turn = resolveConversationTurn({
      plan: planWith(lastOperationUnderstanding()),
      window,
      opts: { context: root.id, parallel: LANE },
      actor: ACTOR,
    });

    expect(turn.kind).toBe("plan");
    if (turn.kind !== "plan") return;
    expect(turn.plan.action).toBe("answer");
    expect(turn.plan.answerTaskId).toBe(root.id);
    expect(turn.plan.answerReply).toContain("图片发送部分成功");
    const query = lastOperationUnderstanding();
    query.conversationRequest!.subject = "last-removal";
    const other = resolveConversationTurn({ plan: planWith(query), window, opts: { context: root.id, parallel: LANE }, actor: ACTOR });
    expect(other.kind === "plan" && other.plan.answerReply).toContain("无法确认");
    expect(turn.plan.answerReply).toContain("第 1、3 张");
    expect(turn.plan.answerReply).toContain("第 2 张");
    expect(turn.plan.answerReply).toContain("发送失败");
    expect(turn.plan.answerReply).not.toContain("状态：");
  });

  test("a subject with a target or image positions is refused before any status answer", () => {
    const root = task();
    const window = windowFor(root);
    const request = {
      action: "status", target: "p1", ordinals: [1], all: false, subject: "last-operation",
    } as unknown as SemanticUnderstanding["conversationRequest"];
    const turn = resolveConversationTurn({
      plan: planWith(understanding({ conversationRequest: request })),
      window,
      opts: { context: root.id, parallel: LANE },
      actor: ACTOR,
    });

    expect(turn.kind).toBe("plan");
    if (turn.kind !== "plan") return;
    expect(turn.plan.action).toBe("clarify");
    expect(turn.plan.clarification).toContain("只接受");
    expect(turn.plan.clarification).not.toContain("状态：");
  });

  test("a changed grant is refused without exposing the recorded positions", () => {
    const root = task("合成撤权回执");
    const window = windowFor(root);
    recordMediaOutcome({
      operationId: "revoked-media-receipt",
      scope: operationReceiptScope(window)!,
      action: "media",
      deliveredOrdinals: [1, 3],
    });
    db().patchTask(root.id, { meta: { ...db().task(root.id)!.meta, grantRev: "2" } });

    const turn = resolveConversationTurn({
      plan: planWith(lastOperationUnderstanding()),
      window,
      opts: { context: root.id, parallel: LANE },
      actor: ACTOR,
    });
    expect(turn.kind).toBe("plan");
    if (turn.kind !== "plan") return;
    expect(turn.plan.action).toBe("answer");
    expect(turn.plan.answerReply).toContain("权限已经变化");
    expect(turn.plan.answerReply).not.toContain("第 1");
    expect(turn.plan.answerReply).not.toContain("第 3");
  });

  test("no receipt is a short honest answer, not the conversation task's status", () => {
    const root = task();
    db().patchTask(root.id, { status: "failed" });
    const turn = resolveConversationTurn({
      plan: planWith(lastOperationUnderstanding()),
      window: windowFor(root),
      opts: { context: root.id, parallel: LANE },
      actor: ACTOR,
    });
    expect(turn.kind).toBe("plan");
    if (turn.kind !== "plan") return;
    expect(turn.plan.answerReply).toContain("最近没有可查询的操作结果");
    expect(turn.plan.answerReply).not.toContain("状态：failed");
  });
});

describe("receipts are scoped, durable and based on actual results", () => {
  function scope(overrides: Partial<OperationReceiptScope> = {}): OperationReceiptScope {
    return {
      actorDevice: DEVICE,
      actorScope: "standard",
      parallel: LANE,
      rootTaskId: "root_receipts",
      projectId: "project_receipts",
      permission: "permission-a",
      memoryEpoch: "epoch-a",
      ...overrides,
    };
  }

  test("another actor, lane, project, grant or epoch cannot read the receipt; an exact scope can", () => {
    const exact = scope();
    recordMediaOutcome({
      operationId: "scope-media",
      scope: exact,
      action: "media",
      deliveredOrdinals: [1],
      at: 1_000,
      ttlMs: 60_000,
    });

    expect(latestOperationReceipt(exact, { now: 2_000 }).kind).toBe("found");
    expect(latestOperationReceipt({ ...exact, actorDevice: "wecom-kf:other" }, { now: 2_000 })).toEqual({ kind: "none" });
    expect(latestOperationReceipt({ ...exact, parallel: "another-lane" }, { now: 2_000 }))
      .toEqual({ kind: "refused", reason: "channel-changed" });
    expect(latestOperationReceipt({ ...exact, projectId: "another-project" }, { now: 2_000 }))
      .toEqual({ kind: "refused", reason: "project-changed" });
    expect(latestOperationReceipt({ ...exact, permission: "permission-b" }, { now: 2_000 }))
      .toEqual({ kind: "refused", reason: "grant-changed" });
    expect(latestOperationReceipt({ ...exact, memoryEpoch: "epoch-b" }, { now: 2_000 }))
      .toEqual({ kind: "refused", reason: "memory-changed" });
    expect(latestOperationReceipt(exact, { now: 70_000 })).toEqual({ kind: "refused", reason: "expired" });
    expect(operationReceiptReply({ kind: "refused", reason: "grant-changed" }, "zh")).not.toContain("第 1 张");
  });

  test("the same operation id is exactly one receipt, and a new store on the same file still finds it", () => {
    const file = join(home, "receipts-restart.sqlite");
    const first = new Store(file);
    useStore(first);
    const exact = scope();
    const one = recordMediaOutcome({
      operationId: "same-operation",
      scope: exact,
      action: "media",
      deliveredOrdinals: [1, 2],
    });
    const two = recordMediaOutcome({
      operationId: "same-operation",
      scope: exact,
      action: "media",
      deliveredOrdinals: [],
      failed: [{ ordinal: 1, reason: "send-failed" }],
    });
    expect(one?.kind).toBe("media");
    expect(two?.kind).toBe("media");
    if (one?.kind !== "media" || two?.kind !== "media") return;
    expect(two.status).toBe("delivered");
    expect(two.deliveredOrdinals).toEqual([1, 2]);
    const count = db().db.query("SELECT COUNT(*) AS n FROM operation_receipt").get() as { n: number };
    expect(count.n).toBe(1);

    first.close();
    useStore(new Store(file));
    const restarted = latestOperationReceipt(exact);
    expect(restarted.kind).toBe("found");
    if (restarted.kind !== "found" || restarted.receipt.kind !== "media") return;
    expect(restarted.receipt.deliveredOrdinals).toEqual([1, 2]);
  });

  test("a removal is successful only when the live Library no longer holds the source", () => {
    const root = task("合成取消收藏");
    const saved = saveSource({
      url: "https://mp.weixin.qq.com/s/SyntheticRemovalReceipt",
      title: "SyntheticRemovalReceipt",
      taskId: root.id,
      origin: "manual",
    }, ACTOR).item;
    const exact = scope({ rootTaskId: root.id });

    const premature = recordRemoveSourceOutcome({
      operationId: "removal-premature",
      scope: exact,
      sourceId: saved.id,
      sourceExistedBefore: true,
      status: "removed",
    });
    expect(premature?.kind).toBe("remove-source");
    if (premature?.kind !== "remove-source") return;
    expect(premature.status).toBe("failed");

    removeSource(saved.id, ACTOR);
    const actual = recordRemoveSourceOutcome({
      operationId: "removal-actual",
      scope: exact,
      sourceId: saved.id,
      sourceExistedBefore: true,
      status: "removed",
    });
    expect(actual?.kind).toBe("remove-source");
    if (actual?.kind !== "remove-source") return;
    expect(actual.status).toBe("removed");
  });

  test("labels and replies never carry a URL, token or confirmation code", () => {
    const exact = scope();
    const receipt = recordMediaOutcome({
      operationId: "label-safety",
      scope: exact,
      action: "media",
      deliveredOrdinals: [1],
      label: "Synthetic https://private.test/a?token=secret /confirm abcdef123456",
    });
    expect(receipt?.kind).toBe("media");
    if (receipt?.kind !== "media") return;
    expect(receipt.label ?? "").not.toContain("https://");
    expect(receipt.label ?? "").not.toContain("secret");
    expect(receipt.label ?? "").not.toContain("abcdef123456");
    const response = operationReceiptReply({ kind: "found", receipt }, "zh");
    expect(response).not.toContain("https://");
    expect(response).not.toContain("secret");
    expect(response).not.toContain("abcdef123456");
  });
});

describe("the real WeCom entry records one actual result", () => {
  test("a partial image delivery is recorded with its real positions and queried without changing context", async () => {
    const root = task("合成多图回执");
    const source = savedPost(root, "MultiImageReceipt", [
      "https://example.test/receipt-1.jpg",
      "https://example.test/receipt-2.jpg",
      "https://example.test/receipt-3.jpg",
    ]);
    await storeImages(root, source, [1, 2, 3]);
    const state = boundState(root);
    const t = transport("synthetic-media-2");
    const calls = installOutputs(mediaUnderstanding("p1"), lastOperationUnderstanding());

    const mediaReply = await sendTextMessage("把这三张图再发一次", "receipt-media-1", state, {
      send: async (_target, text) => { t.texts.push(text); return true; },
      fetch: t.fetch,
    });
    expect(calls.calls).toHaveLength(1);
    expect(mediaReply ?? "").toContain("第 2 张");
    expect(mediaReply ?? "").toContain("未发送");
    expect(t.sentMedia).toEqual(["synthetic-media-1", "synthetic-media-2", "synthetic-media-3"]);

    const beforeContext = state.current.get(`${OPEN_KF_ID}:${USER_ID}`);
    const queryReply = await sendTextMessage("刚才图片发成功了吗", "receipt-query-1", state, {
      send: async (_target, text) => { t.texts.push(text); return true; },
      fetch: t.fetch,
    });
    expect(calls.calls).toHaveLength(2);
    expect(queryReply).toContain("图片发送部分成功");
    expect(queryReply).toContain("第 1、3 张");
    expect(queryReply).toContain("第 2 张");
    expect(queryReply).toContain("发送失败");
    expect(queryReply).not.toContain("https://");
    expect(queryReply).not.toContain("synthetic-media");
    expect(state.current.get(`${OPEN_KF_ID}:${USER_ID}`)).toBe(beforeContext);

    // The same delivered msgid is claimed before any asynchronous work; a duplicate sends nothing.
    const sentBefore = t.sentMedia.length;
    const duplicate = await sendTextMessage("把这三张图再发一次", "receipt-media-1", state, {
      send: async (_target, text) => { t.texts.push(text); return true; },
      fetch: t.fetch,
    });
    expect(duplicate).toBeNull();
    expect(t.sentMedia).toHaveLength(sentBefore);
    expect(calls.calls).toHaveLength(2);
  });

  test("a removal preview writes nothing, the real confirmation writes one success, and concurrent confirmations stay one operation", async () => {
    const root = task("合成取消收藏回执");
    const source = savedPost(root, "RemovalReceiptSource", []);
    const state = boundState(root);
    const calls = installOutputs(removalUnderstanding(), confirmUnderstanding(), confirmUnderstanding(), lastOperationUnderstanding());

    const preview = await sendTextMessage("取消收藏这篇", "receipt-remove-preview", state, {
      send: async () => true,
    });
    expect(preview ?? "").toContain("/confirm ");
    const token = /\/confirm ([A-Za-z0-9_-]{8,})/.exec(preview ?? "")?.[1] ?? "";
    expect(token.length).toBeGreaterThan(8);
    expect(db().savedSource(source.id)).toBeTruthy();
    expect(latestOperationReceipt({
      actorDevice: DEVICE, actorScope: "standard", parallel: LANE, rootTaskId: root.id,
      projectId: "receipts", permission: operationReceiptScope(windowFor(root))!.permission,
      memoryEpoch: operationReceiptScope(windowFor(root))!.memoryEpoch,
    }).kind).toBe("none");

    const [first, second] = await Promise.all([
      sendTextMessage("确认取消收藏", "receipt-remove-confirm-1", state, { send: async () => true }),
      sendTextMessage("确认取消收藏", "receipt-remove-confirm-2", state, { send: async () => true }),
    ]);
    expect([first, second].some((reply) => (reply ?? "").includes("取消收藏"))).toBeTrue();
    expect(db().savedSource(source.id)).toBeNull();
    expect(db().ledgerRows(undefined, 100).filter((row) => row.action === "library.remove")).toHaveLength(1);

    const query = await sendTextMessage("刚才取消收藏成功了吗", "receipt-remove-query", state, { send: async () => true });
    expect(calls.calls).toHaveLength(4);
    expect(query).toContain("取消收藏成功");
    expect(query).not.toContain(token);
    expect(query).not.toContain("https://");
    expect(state.current.get(`${OPEN_KF_ID}:${USER_ID}`)).toBe(root.id);
  });

  test("the explicit /confirm code records the same actual removal and its receipt", async () => {
    const root = task("合成确认码回执");
    const source = savedPost(root, "TokenReceiptSource", []);
    const state = boundState(root);
    const calls = installOutputs(removalUnderstanding(), lastOperationUnderstanding());

    const preview = await sendTextMessage("取消收藏这篇", "receipt-token-preview", state, { send: async () => true });
    const token = /\/confirm ([A-Za-z0-9_-]{8,})/.exec(preview ?? "")?.[1] ?? "";
    expect(token.length).toBeGreaterThan(8);

    const confirmed = await sendTextMessage(`/confirm ${token}`, "receipt-token-confirm", state, { send: async () => true });
    expect(confirmed ?? "").toContain("取消收藏");
    expect(db().savedSource(source.id)).toBeNull();
    expect(calls.calls).toHaveLength(1);

    const query = await sendTextMessage("刚才取消收藏成功了吗", "receipt-token-query", state, { send: async () => true });
    expect(query).toContain("取消收藏成功");
    expect(query).not.toContain(token);
  });

  test("two concurrent deliveries with one msgid execute and send only once", async () => {
    const root = task("合成重复投递");
    const state = boundState(root);
    const sent: string[] = [];
    const deps = { send: async (_target: { externalUserId: string; openKfId: string }, text: string) => { sent.push(text); return true; } };
    const [first, second] = await Promise.all([
      sendTextMessage("/id", "receipt-duplicate-id", state, deps),
      sendTextMessage("/id", "receipt-duplicate-id", state, deps),
    ]);
    expect([first, second].filter((reply) => reply !== null)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(USER_ID);
  });

  test("a model preview and an unexecuted request are never recorded as success", () => {
    const root = task("合成预览回执");
    const source = savedPost(root, "PreviewOnly", []);
    const exact: OperationReceiptScope = {
      actorDevice: DEVICE,
      actorScope: "standard",
      parallel: LANE,
      rootTaskId: root.id,
      projectId: "receipts",
      permission: "synthetic-preview-permission",
      memoryEpoch: "synthetic-preview-epoch",
    };
    const premature = recordOperationReceipt({
      operationId: "preview-only",
      scope: exact,
      result: { kind: "remove-source", status: "removed", sourceId: source.id, sourceExistedBefore: true },
    });
    expect(premature?.kind).toBe("remove-source");
    if (premature?.kind !== "remove-source") return;
    expect(premature.status).toBe("failed");
    expect(db().savedSource(source.id)).toBeTruthy();

    const unexecuted = recordOperationReceipt({
      operationId: "unexecuted-media",
      scope: exact,
      result: { kind: "media", action: "media", deliveredOrdinals: [], status: "delivered" },
    });
    expect(unexecuted?.kind).toBe("media");
    if (unexecuted?.kind !== "media") return;
    expect(unexecuted.status).toBe("not-delivered");
    expect(unexecuted.deliveredOrdinals).toEqual([]);
  });
});
