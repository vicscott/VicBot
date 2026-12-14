import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetScanLinks } from "../src/link-session";
import { startTelegram, stopTelegram } from "../src/telegram";
import {
  connectTelegramBot,
  disconnectTelegramChat,
  setTelegramInstalled,
  startTelegramBind,
  telegramBindSeen,
  telegramInstalled,
  telegramView,
  telegramViewWithBot,
} from "../src/telegram-plugin";
import { telegramChatIds } from "../src/telegram-config";

let dir = "";
const realFetch = globalThis.fetch;
const env = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-telegram-"));
  process.env.VICBOT_TELEGRAM_DIR = dir;
  process.env.VICBOT_TELEGRAM_API = "https://telegram.test";
  delete process.env.VICBOT_TELEGRAM_TOKEN;
  delete process.env.VICBOT_TELEGRAM_CHATS;
  setTelegramInstalled(false);
  resetScanLinks();
});

afterEach(() => {
  // The bridge is a module-level singleton: a test that leaves it running leaks into the next one.
  stopTelegram();
  globalThis.fetch = realFetch;
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

const stub = () => {
  const calls: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return Response.json({ ok: true, result: { id: 42, username: "vicbot_bot", first_name: "VicBot" } });
  }) as typeof fetch;
  return calls;
};

test("a bot that was never installed does not start, whatever the environment says", () => {
  process.env.VICBOT_TELEGRAM_TOKEN = "123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  process.env.VICBOT_TELEGRAM_CHATS = "12345";
  expect(telegramInstalled()).toBe(false);
  expect(startTelegram()).toBeNull();
});

test("a deployment that already ran a bot keeps running after the plugin exists", () => {
  // A clean directory: no marker at all, which is the state an upgraded install is in.
  rmSync(join(dir, "installed"), { force: true });
  rmSync(join(dir, "uninstalled"), { force: true });
  process.env.VICBOT_TELEGRAM_TOKEN = "123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  process.env.VICBOT_TELEGRAM_CHATS = "12345";
  // No marker yet: an existing configured bot is adopted once, then the marker makes it removable.
  expect(telegramInstalled()).toBe(true);
  expect(telegramInstalled()).toBe(true);
  setTelegramInstalled(false);
  expect(telegramInstalled()).toBe(false);
});

test("a token is proven with getMe before it is saved, and a bad one is not kept", async () => {
  stub();
  setTelegramInstalled(true);
  const bot = await connectTelegramBot("123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  expect(bot.username).toBe("vicbot_bot");
  expect(telegramView().configured).toBe(true);

  globalThis.fetch = (async () => Response.json({ ok: false, description: "Unauthorized" }, { status: 401 })) as unknown as typeof fetch;
  await expect(connectTelegramBot("123456789:AAcccccccccccccccccccccccccccccccc")).rejects.toThrow(/rejected/);
});

test("scanning the bind QR adds the chat that pressed Start, once", async () => {
  stub();
  setTelegramInstalled(true);
  await connectTelegramBot("123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  const offer = await startTelegramBind();
  expect(offer.url).toMatch(/^https:\/\/t\.me\/vicbot_bot\?start=[a-f0-9]{16}$/);
  const nonce = new URL(offer.url).searchParams.get("start")!;

  expect(telegramChatIds()).toEqual([]);
  expect(telegramBindSeen("777", `/start ${nonce}`)).toBe("bound");
  expect(telegramChatIds()).toEqual(["777"]);
  // The nonce is single use, and a stale one says so instead of silently doing nothing.
  expect(telegramBindSeen("888", `/start ${nonce}`)).toBe("expired");
  expect(telegramChatIds()).toEqual(["777"]);
  // A plain message is not a bind attempt.
  expect(telegramBindSeen("888", "hello")).toBe("none");
});

test("a /start typed by hand binds while a scan is open, because typing is the same act", async () => {
  stub();
  setTelegramInstalled(true);
  await connectTelegramBot("123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  // No scan open: nothing to settle, so the chat is told to connect from the page instead.
  expect(telegramBindSeen("555", "/start")).toBe("none");
  expect(telegramChatIds()).toEqual([]);

  const offer = await startTelegramBind();
  expect(telegramBindSeen("555", "/start")).toBe("bound");
  expect(telegramChatIds()).toEqual(["555"]);
  // The session is settled, so a second /start finds nothing open.
  expect(telegramBindSeen("666", "/start")).toBe("none");
  expect(telegramChatIds()).toEqual(["555"]);
  // The QR that produced the session is spent too.
  const nonce = new URL(offer.url).searchParams.get("start")!;
  expect(telegramBindSeen("777", `/start ${nonce}`)).toBe("expired");
});

test("disconnecting a chat removes it from the allowlist", async () => {
  stub();
  setTelegramInstalled(true);
  await connectTelegramBot("123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  const offer = await startTelegramBind();
  const nonce = new URL(offer.url).searchParams.get("start")!;
  expect(telegramBindSeen("777", `/start ${nonce}`)).toBe("bound");
  expect(telegramChatIds()).toEqual(["777"]);
  disconnectTelegramChat("777");
  expect(telegramChatIds()).toEqual([]);
});

test("a bot with no chat yet still polls, because that is the state a scan binds from", async () => {
  process.env.VICBOT_TELEGRAM_POLL_SEC = "0";
  stub();
  setTelegramInstalled(true);
  await connectTelegramBot("123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  expect(telegramChatIds()).toEqual([]);
  // The bug: an empty allowlist used to mean "do not start", which left the bind QR waiting for a
  // poll that did not exist — so scanning could never connect anything.
  expect(startTelegram()).not.toBeNull();
  stopTelegram();
});

test("a /start from an unconnected chat binds it, which only a running poll can see", async () => {
  process.env.VICBOT_TELEGRAM_POLL_SEC = "0";
  let bindText = "";
  let delivered = false;
  const bodies: { offset?: number; timeout?: number }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { id: 42, username: "vicbot_bot", first_name: "VicBot" } });
    if (url.endsWith("/getUpdates")) {
      bodies.push(body as { offset?: number; timeout?: number });
      // The bootstrap asks for the newest update; it is not a message and must not bind anything.
      if ((body as { offset?: number } | undefined)?.offset === -1) return Response.json({ ok: true, result: [] });
      if (!delivered && bindText) {
        delivered = true;
        const result = [{ update_id: 100, message: { message_id: 1, date: 1, chat: { id: 777, type: "private" }, text: bindText } }];
        return Response.json({ ok: true, result });
      }
      return Response.json({ ok: true, result: [] });
    }
    return Response.json({ ok: true, result: true });
  }) as typeof fetch;

  setTelegramInstalled(true);
  await connectTelegramBot("123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  const offer = await startTelegramBind();
  bindText = "/start " + new URL(offer.url).searchParams.get("start")!;
  expect(telegramChatIds()).toEqual([]);

  startTelegram();
  for (let i = 0; i < 80 && telegramChatIds().length === 0; i += 1) await Bun.sleep(25);
  stopTelegram();

  expect(telegramChatIds()).toEqual(["777"]);
  // A real long poll, not a busy loop: the bridge asked Telegram to hold the request open.
  expect(bodies.some((entry) => entry.timeout === 0)).toBe(true);
});
test("the first message right after a bind is served, not refused as a stranger", async () => {
  process.env.VICBOT_TELEGRAM_POLL_SEC = "0";
  const sent: string[] = [];
  let delivered = false;
  let bindText = "";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { id: 42, username: "vicbot_bot", first_name: "VicBot" } });
    if (url.endsWith("/getUpdates")) {
      if ((body as { offset?: number } | undefined)?.offset === -1) return Response.json({ ok: true, result: [] });
      // Both messages arrive in ONE batch: the bind, then the person's first real message. That is
      // what a phone does after pressing Start, and the loop's allowlist snapshot predates both.
      if (!delivered && bindText) {
        delivered = true;
        const result = [
          { update_id: 200, message: { message_id: 1, date: 1, chat: { id: 777, type: "private" }, text: bindText } },
          { update_id: 201, message: { message_id: 2, date: 1, chat: { id: 777, type: "private" }, text: "/id" } },
        ];
        return Response.json({ ok: true, result });
      }
      return Response.json({ ok: true, result: [] });
    }
    if (url.endsWith("/sendMessage")) {
      sent.push(String((body as { text?: string } | undefined)?.text ?? ""));
      return Response.json({ ok: true, result: { message_id: 9 } });
    }
    return Response.json({ ok: true, result: true });
  }) as typeof fetch;

  setTelegramInstalled(true);
  await connectTelegramBot("123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  const offer = await startTelegramBind();
  bindText = "/start " + new URL(offer.url).searchParams.get("start")!;
  startTelegram();
  for (let i = 0; i < 80 && !sent.some((text) => text.startsWith("chat id")); i += 1) await Bun.sleep(25);
  stopTelegram();

  expect(telegramChatIds()).toEqual(["777"]);
  expect(sent.some((text) => text.startsWith("chat id 777"))).toBe(true);
  // The bug: the bind wrote the chat to disk but not to the loop's snapshot, so this reply was
  // "This VicBot is private" — telling someone who had just connected that they were not connected.
  expect(sent.filter((text) => /is private/i.test(text))).toEqual([]);
});

test("the view reports what is missing instead of pretending to be ready", async () => {
  stub();
  setTelegramInstalled(true);
  expect(telegramView().problem).toMatch(/bot token/);
  await connectTelegramBot("123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  expect(telegramView().problem).toMatch(/private chat/);
  // Reading the bot identity must not erase the "connect a chat" hint: reaching Telegram says
  // nothing about whether any chat is bound.
  const withBot = await telegramViewWithBot();
  expect(withBot.bot?.username).toBe("vicbot_bot");
  expect(withBot.problem).toMatch(/private chat/);
});
