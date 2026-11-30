/**
 * Telegram bridge configuration, kept separate from the bridge so engine and delivery code can ask
 * whether a destination is available without importing the polling loop (or ever seeing the token in
 * a log or API response).
 */

const POLL_SEC = 25;

export interface TelegramConfig {
  token: string;
  chats: Set<string>;
  api: string;
  pollSec: number;
}

export type Sender = (chatId: string, text: string) => Promise<number | null>;

export function telegramConfig(): TelegramConfig | null {
  const token = process.env.VICBOT_TELEGRAM_TOKEN?.trim();
  if (!token) return null;
  const chats = new Set(
    (process.env.VICBOT_TELEGRAM_CHATS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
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
