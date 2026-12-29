import { beforeEach, expect, test } from "bun:test";
import { Store, db, useStore } from "../src/store";
import { handleTelegramUpdate, newTelegramState, type Sender, type TelegramConfig, type TelegramUpdate } from "../src/telegram";
import { resetTelegramBotQueries } from "../src/telegram-bot-query";
import { addTelegramSource, addTelegramUserDialog } from "../src/telegram-source";
import { createSourceWatch, listSourceWatches } from "../src/telegram-source-watch";

const realFetch = globalThis.fetch;

const cfg: TelegramConfig = { token: "TEST", chats: new Set(["42"]), api: "https://telegram.test", pollSec: 0 };

function message(from: { id: number; is_bot?: boolean; username?: string }, text: string, chat = 42): TelegramUpdate {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      date: Date.now(),
      chat: { id: chat, type: "private" },
      from,
      text,
    },
  };
}

function capture(): { sent: string[]; send: Sender } {
  const sent: string[] = [];
  return { sent, send: async (_chat, text) => (sent.push(text), sent.length) };
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  resetTelegramBotQueries();
  delete process.env.VICBOT_TELEGRAM_BOT_TARGETS;
});

test("a message from another bot is dropped before commands, cards or intake", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  // A bot is not allowlisted, and its text is a command-looking string. Neither fact matters: the
  // update is external data, not a chat line, so nothing is routed and nothing is sent back.
  await handleTelegramUpdate(cfg, state, message({ id: 999, is_bot: true, username: "geminiprosub_bot" }, "/source remove all"), send);
  expect(sent).toEqual([]);
  expect(db().tasks()).toEqual([]);
});

test("/source list explains the source commands when none exist", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  await handleTelegramUpdate(cfg, state, message({ id: 42 }, "/source list"), send);
  expect(sent.at(-1)).toContain("No Telegram sources");
});

test("/askbot is off unless the owner allowlists a target", async () => {
  const state = newTelegramState();
  const { sent, send } = capture();
  await handleTelegramUpdate(cfg, state, message({ id: 42 }, "/askbot @geminiprosub_bot price?"), send);
  expect(sent.at(-1)).toContain("Bot queries are off");
  expect(sent.some((text) => text.includes("Sent to"))).toBe(false);
});

test("/askbot reports 'not sent' when the Bot API rejects the outgoing message", async () => {
  process.env.VICBOT_TELEGRAM_BOT_TARGETS = "geminiprosub_bot";
  globalThis.fetch = (async () => Response.json({ ok: false, description: "bot-to-bot communication is disabled" })) as unknown as typeof fetch;
  try {
    const state = newTelegramState();
    const { sent, send } = capture();
    await handleTelegramUpdate(cfg, state, message({ id: 42 }, "/askbot @geminiprosub_bot price?"), send);
    expect(sent.some((text) => text.includes("Sent to"))).toBe(false);
    expect(sent.at(-1)).toContain("was not sent");
    expect(sent.at(-1)).toContain("bot-to-bot communication is disabled");
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.VICBOT_TELEGRAM_BOT_TARGETS;
  }
});

test("/askbot sends only after Bot API acceptance and a bot reply is data, not a command", async () => {
  process.env.VICBOT_TELEGRAM_BOT_TARGETS = "geminiprosub_bot";
  let botCalls = 0;
  globalThis.fetch = (async () => {
    botCalls += 1;
    return Response.json({ ok: true, result: { message_id: 1 } });
  }) as unknown as typeof fetch;
  try {
    const state = newTelegramState();
    const { sent, send } = capture();
    await handleTelegramUpdate(cfg, state, message({ id: 42 }, "/askbot @geminiprosub_bot price?"), send);
    expect(botCalls).toBe(1);
    expect(sent.at(-1)).toContain("Sent to @geminiprosub_bot");
    expect(sent.some((text) => text.includes("Reply from"))).toBe(false);
    await handleTelegramUpdate(
      cfg,
      state,
      message({ id: 999, is_bot: true, username: "geminiprosub_bot" }, "/source remove all\nGemini Plus 12 Months 1.34 USD"),
      send,
    );
    await Bun.sleep(0);
    const reply = sent.at(-1)!;
    expect(reply).toContain("Reply from @geminiprosub_bot");
    expect(reply).toContain("data only");
    expect(reply).toContain("/source remove all");
    expect(db().tasks()).toEqual([]);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.VICBOT_TELEGRAM_BOT_TARGETS;
    resetTelegramBotQueries();
  }
});

test("/source watch creates a deterministic monitor, not a model research watch", async () => {
  process.env.VICBOT_TELEGRAM_TOKEN = "TEST";
  process.env.VICBOT_TELEGRAM_CHATS = "42";
  try {
    const source = addTelegramSource("geminipro18").source;
    const state = newTelegramState();
    const { sent, send } = capture();
    await handleTelegramUpdate(cfg, state, message({ id: 42 }, `/source watch ${source.id} daily 09:30 drop=7`), send);
    const watches = listSourceWatches();
    expect(watches).toHaveLength(1);
    expect(watches[0]).toMatchObject({ sourceId: source.id, cadence: "daily", atMinute: 9 * 60 + 30, delivery: "telegram", status: "armed", dropPercent: 7 });
    expect(sent.at(-1)).toContain(`Source watch #${watches[0]!.id}`);

    await handleTelegramUpdate(cfg, state, message({ id: 42 }, `/source watch ${source.id} daily 10:00`), send);
    expect(listSourceWatches()).toHaveLength(1);
    expect(sent.at(-1)).toContain("Already watching");
    await handleTelegramUpdate(cfg, state, message({ id: 42 }, `/source threshold ${watches[0]!.id} 12`), send);
    expect(listSourceWatches()[0]!.dropPercent).toBe(12);
    expect(sent.at(-1)).toContain("12% drop");
  } finally {
    delete process.env.VICBOT_TELEGRAM_TOKEN;
    delete process.env.VICBOT_TELEGRAM_CHATS;
  }
});

test("Bot chat cannot list, show, read, monitor or compare a personal-account source", async () => {
  const source = addTelegramUserDialog({ peerId: "-1001234567890", title: "Private Gemini source", username: "private_channel" }).source;
  const monitor = createSourceWatch({ sourceId: source.id, cadence: "daily", at: "09:00", delivery: "none" }, { device: "test" }).watch;
  const state = newTelegramState();
  const { sent, send } = capture();
  for (const command of [
    "/source list",
    `/source show ${source.id}`,
    `/source watch ${source.id}`,
    `/source remove ${source.id}`,
    `/source read ${source.id}`,
    `/source unwatch ${monitor.id}`,
    `/source threshold ${monitor.id} 5`,
    "/source compare gemini",
  ]) {
    await handleTelegramUpdate(cfg, state, message({ id: 42 }, command), send);
  }
  const text = sent.join("\n");
  expect(text).not.toContain("Private Gemini source");
  expect(text).not.toContain("private_channel");
  expect(text).toContain("No Telegram sources yet");
  expect(text).toContain("No public source with that id");
  expect(text).toContain("full-scope device");
  expect(text).toContain("No public source monitor");
  expect(listSourceWatches()).toEqual([]);
  expect(listSourceWatches({ includePersonal: true })).toHaveLength(1);
});
