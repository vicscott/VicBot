import { afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHarnesses } from "../src/harness/registry";
import { Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { idle, startWorker, stopWorker } from "../src/wake/worker";
import {
  attachWeixinBotForwarding,
  createWeixinBotUpdates,
  handleWeixinBotMessage,
  loginWeixinBot,
  newWeixinBotState,
  normalizeWeixinBotMessage,
  pollWeixinBotOnce,
  splitWeixinBotText,
  startWeixinBot,
  type WeixinBotMessage,
  type WeixinBotSender,
} from "../src/weixin-bot";
import {
  addWeixinBotUser,
  clearWeixinBotSession,
  loadWeixinBotSession,
  safeWeixinBotError,
  saveWeixinBotSession,
  weixinBotConfig,
  weixinBotProblem,
  type WeixinBotConfig,
  type WeixinBotSession,
} from "../src/weixin-bot-config";

setDefaultTimeout(15_000);

const USER = "owner@im.wechat";
const TOKEN = "clawbot_test_token";

beforeAll(async () => {
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  clearWeixinBotSession();
});

afterEach(() => {
  clearWeixinBotSession();
  delete process.env.VICBOT_WEIXIN_BOT_USERS;
  delete process.env.VICBOT_WEIXIN_BOT_OPEN;
});

function cfg(over: Partial<WeixinBotConfig> = {}): WeixinBotConfig {
  return {
    token: TOKEN,
    baseUrl: "http://127.0.0.1:9999",
    api: "http://127.0.0.1:9999",
    channel: "1.0.2",
    users: new Set([USER]),
    open: false,
    chat: true,
    readArticles: false,
    session: null,
    sessionPath: join(tmpdir(), "vicbot-weixin-session.json"),
    cursorPath: join(tmpdir(), "vicbot-weixin-cursor.json"),
    ...over,
  };
}

function inbound(text: string, over: Partial<WeixinBotMessage> = {}): WeixinBotMessage {
  return {
    message_id: 1,
    from_user_id: USER,
    message_type: 1,
    context_token: "context-token",
    item_list: [{ type: 1, text_item: { text } }],
    ...over,
  };
}

function capture(): { sent: { user: string; text: string; context: string }[]; send: WeixinBotSender } {
  const sent: { user: string; text: string; context: string }[] = [];
  return {
    sent,
    send: async (target, text) => {
      sent.push({ user: target.userId, text, context: target.contextToken });
      return true;
    },
  };
}

test("session save is owner-only, reloads credentials, and keeps an allowlist", () => {
  const path = join(mkdtempSync(join(tmpdir(), "vicbot-weixin-config-")), "session.json");
  const session: WeixinBotSession = {
    token: TOKEN,
    baseUrl: "https://ilink.example.test",
    accountId: "bot-1",
    userId: USER,
    users: [],
    savedAt: "2026-12-03T00:00:00.000Z",
  };
  saveWeixinBotSession(session, path);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(loadWeixinBotSession(path)?.token).toBe(TOKEN);
  expect(addWeixinBotUser("second@im.wechat", path).users).toContain("second@im.wechat");
  expect(JSON.parse(readFileSync(path, "utf8")).token).toBe(TOKEN);

  const redacted = safeWeixinBotError(cfg(), new Error(`Authorization: Bearer ${TOKEN}`));
  expect(redacted).not.toContain(TOKEN);
  expect(redacted).toContain("[redacted]");
});

test("config rejects unsafe URLs and merges environment and QR allowlists", () => {
  saveWeixinBotSession(
    {
      token: TOKEN,
      baseUrl: "https://ilink.example.test",
      accountId: "bot-1",
      userId: USER,
      users: ["qr@im.wechat"],
      savedAt: new Date().toISOString(),
    },
  );
  process.env.VICBOT_WEIXIN_BOT_USERS = "env@im.wechat";
  const current = weixinBotConfig();
  expect(current).not.toBeNull();
  expect(current!.users.has(USER)).toBe(true);
  expect(current!.users.has("env@im.wechat")).toBe(true);
  expect(weixinBotProblem(cfg({ baseUrl: "http://example.com" }))).toContain("HTTPS");
});

test("normalizes text, voice transcription, quoted text and unsupported media", () => {
  expect(normalizeWeixinBotMessage(inbound("  你好  "))).toEqual({ kind: "ok", text: "你好", unsupported: false });
  const voice = normalizeWeixinBotMessage(
    inbound("", { item_list: [{ type: 3, voice_item: { text: "语音内容" } }] }),
  );
  expect(voice.kind).toBe("ok");
  if (voice.kind === "ok") expect(voice.text).toContain("语音内容");

  const quoted = normalizeWeixinBotMessage(
    inbound("", {
      item_list: [
        {
          type: 1,
          text_item: { text: "继续" },
          ref_msg: { title: "一篇论文", message_item: { type: 1, text_item: { text: "arXiv:1234.5678" } } },
        },
      ],
    }),
  );
  expect(quoted.kind).toBe("ok");
  if (quoted.kind === "ok") {
    expect(quoted.text).toContain("引用");
    expect(quoted.text).toContain("arXiv:1234.5678");
  }

  const media = normalizeWeixinBotMessage(inbound("", { item_list: [{ type: 2, image_item: {} }] }));
  expect(media).toEqual({ kind: "ok", text: "[图片]", unsupported: true });
  expect(normalizeWeixinBotMessage(inbound("", { item_list: [] }))).toEqual({ kind: "empty" });
  expect(splitWeixinBotText("a".repeat(8000))).toHaveLength(3);
});

test("QR login survives a timeout, follows the status host and submits the pairing code", async () => {
  const calls: string[] = [];
  let statusCalls = 0;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("get_bot_qrcode")) {
      expect(init?.method).toBe("POST");
      return new Response(JSON.stringify({ ret: 0, qrcode: "qr-1", qrcode_img_content: "https://liteapp.weixin.qq.com/q/example" }), {
        headers: { "content-type": "application/json" },
      });
    }
    statusCalls += 1;
    if (statusCalls === 1) throw new DOMException("The operation timed out.", "TimeoutError");
    if (statusCalls === 2) return Response.json({ status: "scaned_but_redirect", redirect_host: "ilinkai-sg.weixin.qq.com" });
    if (statusCalls === 3) return Response.json({ status: "need_verifycode" });
    expect(new URL(url).searchParams.get("verify_code")).toBe("123456");
    return new Response(
      JSON.stringify({
        ret: 0,
        status: "confirmed",
        bot_token: TOKEN,
        baseurl: "https://ilink.example.test/",
        ilink_bot_id: "bot-1",
        ilink_user_id: USER,
      }),
      { headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const seen: string[] = [];
  const session = await loginWeixinBot({
    api: "http://127.0.0.1:9999",
    fetch: fakeFetch,
    loginTimeoutMs: 5000,
    pollMs: 1,
    onQR: (url) => {
      seen.push(url);
    },
    onVerifyCode: async () => "123456",
  });
  expect(seen).toEqual(["https://liteapp.weixin.qq.com/q/example"]);
  expect(session.token).toBe(TOKEN);
  expect(session.baseUrl).toBe("https://ilink.example.test");
  expect(session.users).toContain(USER);
  expect(loadWeixinBotSession()?.accountId).toBe("bot-1");
  expect(calls.some((url) => url.includes("get_qrcode_status?qrcode=qr-1"))).toBe(true);
  expect(calls.at(-1)).toContain("https://ilinkai-sg.weixin.qq.com/");
});

test("unknown senders learn their id; known senders reach chat and duplicate delivery is ignored", async () => {
  const state = newWeixinBotState();
  const { sent, send } = capture();
  const unknown = inbound("你好", { from_user_id: "stranger@im.wechat" });
  await handleWeixinBotMessage(unknown, cfg(), state, { send });
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toContain("stranger@im.wechat");
  expect(sent[0]!.text).toContain("vic clawbot allow");

  useStore(new Store(":memory:"));
  seedTemplates();
  const known = capture();
  const chat = inbound("你好");
  await handleWeixinBotMessage({ ...chat, seq: 99 }, cfg(), state, { send: known.send });
  expect(known.sent).toHaveLength(1);
  expect(known.sent[0]!.context).toBe("context-token");
  await handleWeixinBotMessage(chat, cfg(), state, { send: known.send });
  expect(known.sent).toHaveLength(1);
});

test("a normal WeChat greeting gets the worker's final chat reply", async () => {
  const state = newWeixinBotState();
  const config = cfg();
  const { sent, send } = capture();
  const off = attachWeixinBotForwarding(config, state, send);
  startWorker();
  try {
    await handleWeixinBotMessage(inbound("hi"), config, state, { send });
    await idle();
    expect(sent.map(({ text }) => text)).toEqual([expect.stringContaining("已开始处理"), "null harness reply."]);
    expect(sent[1]).toMatchObject({ user: USER, context: "context-token" });
  } finally {
    off();
    stopWorker();
  }
});

test("updates request carries the cursor, auth header and channel version", async () => {
  let request: Request | null = null;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    request = new Request(input, init);
    return new Response(JSON.stringify({ ret: 0, msgs: [], get_updates_buf: "next" }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const updates = createWeixinBotUpdates(cfg(), { fetch: fakeFetch });
  const response = await updates({ cursor: "cursor-1" });
  expect(response.get_updates_buf).toBe("next");
  expect(request!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  expect(request!.headers.get("authorizationtype")).toBe("ilink_bot_token");
  expect(request!.headers.get("ilink-app-id")).toBe("bot");
  const body = (await request!.json()) as { get_updates_buf?: string; base_info?: { channel_version?: string } };
  expect(body.get_updates_buf).toBe("cursor-1");
  expect(body.base_info?.channel_version).toBe("1.0.2");
});

test("one poll handles its batch and persists the next cursor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-weixin-cursor-"));
  const cursorPath = join(dir, "cursor.json");
  const state = newWeixinBotState();
  const { sent, send } = capture();
  const handled = await pollWeixinBotOnce(
    cfg({ cursorPath, sessionPath: join(dir, "session.json") }),
    state,
    {
      send,
      updates: async () => ({ ret: 0, msgs: [inbound("/help")], get_updates_buf: "cursor-2" }),
    },
  );
  expect(handled).toBe(1);
  expect(sent[0]!.text).toContain("微信 ClawBot");
  expect(JSON.parse(readFileSync(cursorPath, "utf8")).cursor).toBe("cursor-2");
  await pollWeixinBotOnce(cfg({ cursorPath, token: "another-account-token" }), state, {
    send,
    updates: async ({ cursor }) => {
      expect(cursor).toBe("");
      return {};
    },
  });
});

test("allowlist changes apply to an in-flight poll without restarting it", async () => {
  saveWeixinBotSession({ token: TOKEN, baseUrl: "https://ilink.example.test", accountId: "bot-1", userId: USER, users: [], savedAt: "" });
  const added = "added@im.wechat";
  const { sent, send } = capture();
  let polls = 0;
  const bridge = startWeixinBot({
    send,
    async updates({ signal }) {
      if (++polls === 1) {
        await Bun.sleep(2250);
        expect(signal?.aborted).toBe(false);
        return { msgs: [inbound("/help", { from_user_id: added })] };
      }
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return {};
    },
  });
  try {
    addWeixinBotUser(added);
    await Bun.sleep(2400);
    expect(sent.map(({ text }) => text)).toEqual([expect.stringContaining("直接发消息")]);
  } finally {
    bridge?.stop();
  }
});
