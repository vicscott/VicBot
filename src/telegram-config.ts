/**
 * Telegram bridge configuration, kept separate from the bridge so engine and delivery code can ask
 * whether a destination is available without importing the polling loop (or ever seeing the token in
 * a log or API response).
 */

import { join } from "node:path";
import { connectorDir, ensureConnectorDir, readJson, secretBox, writeJson } from "./connector-store";

const POLL_SEC = 25;

export interface TelegramConfig {
  token: string;
  chats: Set<string>;
  api: string;
  pollSec: number;
}

export type Sender = (chatId: string, text: string) => Promise<number | null>;

/**
 * Settings the person saved from the plugin page, kept apart from the environment.
 *
 * The environment stays the fallback so an existing deployment keeps working unchanged; anything
 * saved here is the token or chat a scan produced, and it is sealed with the plugin's own key.
 */
interface TelegramStored {
  version: 1;
  token: string | null;
  chats: string[];
}

const telegramDir = (): string => connectorDir("telegram", "VICBOT_TELEGRAM_DIR");
const configPath = (): string => join(telegramDir(), "config.json");

function stored(): TelegramStored {
  return { version: 1, token: null, chats: [], ...readJson<Partial<TelegramStored>>(configPath(), {}) };
}

function saveStored(next: TelegramStored): void {
  ensureConnectorDir(telegramDir());
  writeJson(configPath(), next);
}

/** The bot token: what the plugin page saved first, then the environment. Never logged or returned. */
export function telegramToken(): string {
  const row = stored();
  if (row.token) {
    try {
      return secretBox(telegramDir()).open(row.token);
    } catch {
      // A rotated or unreadable key must not silently fall back to a different bot.
      return "";
    }
  }
  return process.env.VICBOT_TELEGRAM_TOKEN?.trim() ?? "";
}

export function saveTelegramToken(token: string): void {
  const clean = token.trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(clean)) throw new Error("a Telegram bot token looks like 123456789:AAH...");
  const row = stored();
  saveStored({ ...row, token: secretBox(telegramDir()).seal(clean) });
}

/** Private chats the bot may serve: saved by a scan, plus anything the environment lists. */
export function telegramChatIds(): string[] {
  const saved = stored().chats.filter((id) => /^-?\d+$/.test(id));
  const env = (process.env.VICBOT_TELEGRAM_CHATS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...saved, ...env])];
}

export function addTelegramChat(chatId: string): void {
  const id = chatId.trim();
  if (!/^-?\d+$/.test(id)) throw new Error("a Telegram chat id is a number");
  const row = stored();
  saveStored({ ...row, chats: [...new Set([...row.chats, id])] });
}

export function removeTelegramChat(chatId: string): void {
  const row = stored();
  saveStored({ ...row, chats: row.chats.filter((id) => id !== chatId) });
}

export function telegramConfig(): TelegramConfig | null {
  const token = telegramToken();
  if (!token) return null;
  const chats = new Set(telegramChatIds());
  const rawPoll = Number(process.env.VICBOT_TELEGRAM_POLL_SEC ?? POLL_SEC);
  return {
    token,
    chats,
    api: (process.env.VICBOT_TELEGRAM_API ?? "https://api.telegram.org").replace(/\/$/, ""),
    pollSec: Number.isFinite(rawPoll) ? Math.max(0, Math.min(50, rawPoll)) : POLL_SEC,
  };
}

/** Telegram private chats have positive numeric ids; groups and channels are negative and never get watch reports. */
function privateChats(cfg: TelegramConfig): string[] {
  return [...cfg.chats].filter((id) => /^[1-9]\d*$/.test(id));
}

/** Configured means a token and at least one allowlisted private chat; a token alone is not enough. */
export function telegramReady(): boolean {
  const cfg = telegramConfig();
  return !!cfg && privateChats(cfg).length > 0;
}

/** The private-chat allowlist, in configuration order. Delivery never accepts an id from outside this set. */
export function telegramChats(): string[] {
  const cfg = telegramConfig();
  return cfg ? privateChats(cfg) : [];
}

/** Network errors can quote the request URL; never let the bot token reach a log. */
export function safeTelegramError(cfg: TelegramConfig, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return cfg.token ? message.split(cfg.token).join("[redacted]") : message;
}
