import { afterEach, beforeEach, expect, test } from "bun:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindFeishuByCode,
  decryptFeishuEvent,
  feishuSend,
  feishuView,
  handleFeishuMessage,
  readFeishuEvent,
  saveFeishuApp,
  setFeishuInstalled,
  splitFeishuText,
} from "../src/feishu";

let dir = "";
const realFetch = globalThis.fetch;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-feishu-"));
  process.env.VICBOT_FEISHU_DIR = dir;
  process.env.VICBOT_FEISHU_BASE = "https://feishu.test";
  delete process.env.VICBOT_FEISHU_APP_ID;
  delete process.env.VICBOT_FEISHU_APP_SECRET;
  delete process.env.VICBOT_FEISHU_VERIFICATION_TOKEN;
  delete process.env.VICBOT_FEISHU_ENCRYPT_KEY;
  delete process.env.VICBOT_PUBLIC_URL;
  setFeishuInstalled(false);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

function feishuCalls(): { url: string; body: unknown }[] {
  const calls: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ url, body });
    if (url.endsWith("/auth/v3/tenant_access_token/internal")) return Response.json({ code: 0, tenant_access_token: "t-1", expire: 7200 });
    if (url.endsWith("/auth/v3/app_access_token/internal")) return Response.json({ code: 0, app_access_token: "a-1", expire: 7200 });
    if (url.endsWith("/bot/v3/info")) return Response.json({ code: 0, bot: { app_name: "VicBot", open_id: "ou_bot" } });
    if (url.includes("/im/v1/messages")) return Response.json({ code: 0, data: { message_id: "om_1" } });
    if (url.includes("/authen/v1/oidc/access_token")) return Response.json({ code: 0, data: { open_id: "ou_person", name: "周翔", access_token: "u-1" } });
    return Response.json({ code: 1, msg: "unexpected" }, { status: 404 });
  }) as typeof fetch;
  return calls;
}

const encrypt = (payload: unknown, key: string): string => {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(key).digest(), iv);
  return Buffer.concat([iv, cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]).toString("base64");
};

test("without a verification token or encrypt key, every event is refused", async () => {
  feishuCalls();
  await expect(readFeishuEvent({ type: "url_verification", challenge: "c", token: "anything" })).rejects.toThrow(/verification token or the encrypt key/);
});

test("a saved app id and secret are proven against Feishu before they are kept", async () => {
  const calls = feishuCalls();
  setFeishuInstalled(true);
  const bot = await saveFeishuApp({ appId: "cli_a1b2c3d4e5f6g7h8", appSecret: "secret-value", verificationToken: "vt" });
  expect(bot).toEqual({ name: "VicBot", openId: "ou_bot" });
  expect(calls.some((call) => call.url.endsWith("/bot/v3/info"))).toBe(true);
  expect(feishuView().configured).toBe(true);

  // A rejected app must not replace the working one.
  globalThis.fetch = (async () => Response.json({ code: 10003, msg: "invalid app_secret" })) as unknown as typeof fetch;
  await expect(saveFeishuApp({ appId: "cli_bad", appSecret: "bad-secret" })).rejects.toThrow(/invalid app_secret/);
  expect(feishuView().configured).toBe(true);
});

test("a malformed app id is refused before any request", async () => {
  const calls = feishuCalls();
  await expect(saveFeishuApp({ appId: "not-an-app", appSecret: "secret-value" })).rejects.toThrow(/cli_/);
  expect(calls).toHaveLength(0);
});

test("an encrypted event is decrypted with the configured key, and a challenge is echoed", async () => {
  feishuCalls();
  setFeishuInstalled(true);
  await saveFeishuApp({ appId: "cli_a1b2c3d4e5f6g7h8", appSecret: "secret-value", verificationToken: "vt", encryptKey: "ek-1234" });
  const inner = { type: "url_verification", challenge: "challenge-1", token: "vt" };
  expect(await readFeishuEvent({ encrypt: encrypt(inner, "ek-1234") })).toEqual({ challenge: "challenge-1" });
  // The key is not a suggestion: the wrong one cannot decode the body.
  expect(() => decryptFeishuEvent(encrypt(inner, "another-key"), "ek-1234")).toThrow();
});

test("a text message from a bound account becomes an inbound message; a stranger is refused", async () => {
  feishuCalls();
  setFeishuInstalled(true);
  await saveFeishuApp({ appId: "cli_a1b2c3d4e5f6g7h8", appSecret: "secret-value", verificationToken: "vt" });
  const event = (openId: string) => ({
    schema: "2.0",
    header: { event_type: "im.message.receive_v1", token: "vt" },
    event: {
      sender: { sender_id: { open_id: openId } },
      message: { chat_id: "oc_1", message_type: "text", content: JSON.stringify({ text: "@_user_1 帮我看一下这篇论文" }) },
    },
  });
  await expect(readFeishuEvent(event("ou_stranger"))).rejects.toThrow(/not bound/);
  await bindFeishuByCode("code-1");
  const parsed = await readFeishuEvent(event("ou_person"));
  expect(parsed.message).toEqual({ openId: "ou_person", name: "周翔", text: "帮我看一下这篇论文", chatId: "oc_1" });
});

test("a reply goes to the open id as plain text, split when it is long", async () => {
  const calls = feishuCalls();
  setFeishuInstalled(true);
  await saveFeishuApp({ appId: "cli_a1b2c3d4e5f6g7h8", appSecret: "secret-value", verificationToken: "vt" });
  const sent = await feishuSend("ou_person", "x".repeat(9000));
  expect(sent).toBe(2);
  const messages = calls.filter((call) => call.url.includes("/im/v1/messages"));
  expect(messages).toHaveLength(2);
  expect(messages[0]!.body).toMatchObject({ receive_id: "ou_person", msg_type: "text" });
  expect(splitFeishuText("short")).toEqual(["short"]);
  expect(splitFeishuText("   ")).toEqual([]);
});

test("an inbound message without a task is answered instead of silently dropped", async () => {
  feishuCalls();
  setFeishuInstalled(true);
  await saveFeishuApp({ appId: "cli_a1b2c3d4e5f6g7h8", appSecret: "secret-value", verificationToken: "vt" });
  const said: string[] = [];
  await handleFeishuMessage({ openId: "ou_person", name: "周翔", text: "/ping", chatId: "oc_1" }, async (_id, text) => {
    said.push(text);
  });
  expect(said[0]).toContain("connected");
});
