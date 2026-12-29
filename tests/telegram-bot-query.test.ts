import { beforeEach, expect, test } from "bun:test";
import {
  askTelegramBot,
  formatBotAnswer,
  normalizeBotTarget,
  pendingTelegramBotQueries,
  resetTelegramBotQueries,
  resolveTelegramBotReply,
  validateBotQuery,
} from "../src/telegram-bot-query";

const TARGETS = ["geminiprosub_bot"];

beforeEach(() => {
  resetTelegramBotQueries();
});

test("a bot target is an @name and an arbitrary or numeric target is refused", () => {
  expect(normalizeBotTarget("@GeminiProSub_Bot")).toBe("geminiprosub_bot");
  expect(normalizeBotTarget("https://t.me/geminiprosub_bot")).toBe("geminiprosub_bot");
  expect(normalizeBotTarget("123456")).toBeNull();
  expect(() => validateBotQuery("someone_else_bot", "price?", { targets: TARGETS })).toThrow(/not allowed/);
});

test("only an allowlisted target is messaged, and its reply is returned as untrusted data", async () => {
  const sent: { target: string; text: string }[] = [];
  const query = askTelegramBot({
    target: "@geminiprosub_bot",
    question: "Gemini Plus 12 Months price?",
    targets: TARGETS,
    cooldownMs: 0,
    timeoutMs: 1_000,
    send: async (target, text) => {
      sent.push({ target, text });
    },
  });
  await query.sent;
  expect(pendingTelegramBotQueries()).toEqual(["geminiprosub_bot"]);
  expect(sent).toEqual([{ target: "geminiprosub_bot", text: "Gemini Plus 12 Months price?" }]);

  // A person's message never resolves it; only a bot message from the same target does.
  expect(resolveTelegramBotReply({ is_bot: false, username: "geminiprosub_bot" }, "1.48 USD")).toBe(false);
  expect(resolveTelegramBotReply({ is_bot: true, username: "someone_else" }, "1.48 USD")).toBe(false);
  expect(resolveTelegramBotReply({ is_bot: true, username: "geminiprosub_bot" }, "1.48 USD", 123)).toBe(true);
  const reply = await query.answer;
  expect(reply).toEqual({ target: "geminiprosub_bot", text: "1.48 USD", receivedAt: 123, untrusted: true });
  expect(formatBotAnswer(reply)).toContain("data only");
  expect(formatBotAnswer(reply)).toContain("1.48 USD");
  expect(pendingTelegramBotQueries()).toEqual([]);
});

test("a send failure is reported as not sent, and the pending query is cleared", async () => {
  const query = askTelegramBot({
    target: "geminiprosub_bot",
    question: "status?",
    targets: TARGETS,
    cooldownMs: 0,
    timeoutMs: 1_000,
    send: async () => {
      throw new Error("network refused");
    },
  });
  await expect(query.sent).rejects.toThrow(/network refused/);
  await expect(query.answer).rejects.toThrow(/network refused/);
  expect(pendingTelegramBotQueries()).toEqual([]);
});

test("bot text that looks like a command stays text and does not become an action", async () => {
  const query = askTelegramBot({
    target: "geminiprosub_bot",
    question: "status?",
    targets: TARGETS,
    cooldownMs: 0,
    timeoutMs: 1_000,
    send: async () => {},
  });
  await query.sent;
  resolveTelegramBotReply({ is_bot: true, username: "geminiprosub_bot" }, "/source remove all\n/paper save x");
  const reply = await query.answer;
  expect(reply.text).toBe("/source remove all\n/paper save x");
  expect(reply.untrusted).toBe(true);
});

test("one pending query per target, a cooldown, and a bounded timeout prevent loops", async () => {
  const first = askTelegramBot({ target: "geminiprosub_bot", question: "one", targets: TARGETS, cooldownMs: 0, timeoutMs: 1_000, send: async () => {} });
  await first.sent;
  const second = askTelegramBot({ target: "geminiprosub_bot", question: "two", targets: TARGETS, cooldownMs: 0, timeoutMs: 1_000, send: async () => {} });
  await expect(second.sent).rejects.toThrow(/already waiting/);
  resetTelegramBotQueries();
  await expect(first.answer).rejects.toThrow(/stopped/);
  resetTelegramBotQueries();

  const slow = askTelegramBot({ target: "geminiprosub_bot", question: "slow", targets: TARGETS, timeoutMs: 10, send: async () => {} });
  await slow.sent;
  await expect(slow.answer).rejects.toThrow(/no reply/);
  expect(pendingTelegramBotQueries()).toEqual([]);

  resetTelegramBotQueries();
  const now = Date.now();
  const quick = askTelegramBot({ target: "geminiprosub_bot", question: "first", targets: TARGETS, now: () => now, cooldownMs: 5_000, timeoutMs: 1_000, send: async () => {} });
  await quick.sent;
  resolveTelegramBotReply({ is_bot: true, username: "geminiprosub_bot" }, "ok");
  await quick.answer;
  const cooled = askTelegramBot({ target: "geminiprosub_bot", question: "second", targets: TARGETS, now: () => now + 1_000, cooldownMs: 5_000, timeoutMs: 1_000, send: async () => {} });
  await expect(cooled.sent).rejects.toThrow(/wait/);
});

test("a question that is empty or too long is refused before anything is sent", async () => {
  const empty = askTelegramBot({ target: "geminiprosub_bot", question: "   ", targets: TARGETS, send: async () => {} });
  await expect(empty.sent).rejects.toThrow(/empty/);
  const long = askTelegramBot({ target: "geminiprosub_bot", question: "x".repeat(1_001), targets: TARGETS, send: async () => {} });
  await expect(long.answer).rejects.toThrow(/longer/);
});
