import { randomBytes } from "node:crypto";
import {
  addTelegramChat,
  removeTelegramChat,
  saveTelegramToken,
  telegramChatIds,
  telegramConfig,
  telegramToken,
} from "./telegram-config";
import { connectorDir, connectorInstalled, setConnectorInstalled } from "./connector-store";
import { settleScanLink, startScanLink, type LinkOffer } from "./link-session";

/**
 * Telegram as a plugin, and as a scan.
 *
 * The bridge itself already existed — long polling, allowlisted private chats, reports, cards and
 * voice notes — and this module adds the two things it was missing to behave like every other
 * connector: an installation the person opts into, and a way to connect a chat without hunting for a
 * numeric id.
 *
 * Binding happens over the bridge's own poll rather than a second consumer of `getUpdates`: Telegram
 * allows one long poll at a time, so a bind QR must be answered by the loop that is already running.
 * That is why this module only stores the nonce and the bridge reports it back.
 */

const dir = (): string => connectorDir("telegram", "VICBOT_TELEGRAM_DIR");

/** A bot that was already configured from the environment keeps working after the plugin exists. */
function legacyConfigured(): boolean {
  return !!process.env.VICBOT_TELEGRAM_TOKEN?.trim() && !!(process.env.VICBOT_TELEGRAM_CHATS ?? "").trim();
}

export function telegramInstalled(): boolean {
  return connectorInstalled(dir(), legacyConfigured());
}

export function setTelegramInstalled(installed: boolean): void {
  setConnectorInstalled(dir(), installed);
}

export function telegramConfigured(): boolean {
  return !!telegramToken();
}

interface TelegramBotInfo {
  id: number;
  username: string;
  name: string;
}

const api = (): string => (process.env.VICBOT_TELEGRAM_API ?? "https://api.telegram.org").replace(/\/$/, "");

/** getMe, with the token redacted from any error: it appears in the request URL. */
export async function telegramBotInfo(token = telegramToken()): Promise<TelegramBotInfo> {
  if (!token) throw new Error("Telegram needs a bot token from @BotFather first");
  let res: Response;
  try {
    res = await fetch(`${api()}/bot${token}/getMe`, { signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    throw new Error(`cannot reach Telegram: ${(error as Error).message.split(token).join("[redacted]")}`);
  }
  const raw = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: { id?: number; username?: string; first_name?: string } };
  if (!res.ok || !raw.ok || !raw.result?.username) {
    const why = (raw.description ?? res.statusText).split(token).join("[redacted]");
    throw new Error(`Telegram rejected the bot token: ${why}`);
  }
  return { id: raw.result.id ?? 0, username: raw.result.username, name: raw.result.first_name ?? raw.result.username };
}

/** Saves a token after proving it works, so a typo fails here instead of at the next poll. */
export async function connectTelegramBot(token: string): Promise<TelegramBotInfo> {
  const info = await telegramBotInfo(token.trim());
  saveTelegramToken(token);
  return info;
}

/* ── binding a chat by scanning ─────────────────────────────────────────── */

/** nonce → the scan session waiting for that chat. A nonce is single-use and dies with its session. */
const binds = new Map<string, { sessionId: string; expiresAt: number }>();

let restart: (() => void) | null = null;

/** The server supplies this: a new allowlisted chat needs the bridge rebuilt to serve it. */
export function setTelegramRestart(fn: (() => void) | null): void {
  restart = fn;
}

/** The bind session a person most recently opened, so a hand-typed /start has one to settle. */
function newestBind(): string | null {
  let best: { nonce: string; expiresAt: number } | null = null;
  const now = Date.now();
  for (const [nonce, entry] of binds) {
    if (entry.expiresAt <= now) {
      binds.delete(nonce);
      continue;
    }
    if (!best || entry.expiresAt > best.expiresAt) best = { nonce, expiresAt: entry.expiresAt };
  }
  return best?.nonce ?? null;
}

export async function startTelegramBind(): Promise<LinkOffer> {
  if (!telegramInstalled()) throw new Error("install the Telegram plugin first");
  const bot = await telegramBotInfo();
  const nonce = randomBytes(8).toString("hex");
  const offer = await startScanLink({
    provider: "telegram",
    // A t.me start link opens the bot and sends `/start <nonce>`, which the running poll sees.
    url: `https://t.me/${bot.username}?start=${nonce}`,
    instruction: "Scan with the camera, press Start in Telegram, and this chat is connected.",
    ttlMs: 5 * 60_000,
  });
  binds.set(nonce, { sessionId: offer.id, expiresAt: Date.now() + 5 * 60_000 });
  return offer;
}

/**
 * Called by the bridge for every message before the allowlist is applied: a chat that is not
 * allowed yet is exactly what a bind is for.
 *
 * The three answers are deliberately distinct, because "nothing happened" is the worst thing to
 * tell a person who just pressed Start: `bound` connected this chat, `expired` means the QR is stale
 * and needs a fresh one, and `none` means no scan is open at all on the host.
 */
export type BindOutcome = "bound" | "expired" | "none";

export function telegramBindSeen(chatId: string, text: string): BindOutcome {
  const trimmed = text.trim();
  const match = /^\/start(?:@\w+)?(?:\s+([a-f0-9]{16}))?$/i.exec(trimmed);
  if (!match) return "none";
  // With a nonce it is the QR; without one it is the same flow typed by hand — a desktop Telegram
  // cannot scan its own screen, and a bot that only accepts the QR leaves that person stuck.
  const typed = match[1]?.toLowerCase();
  const nonce = typed ?? newestBind();
  const entry = nonce ? binds.get(nonce) : undefined;
  if (!entry || entry.expiresAt <= Date.now()) {
    if (nonce) binds.delete(nonce);
    return typed ? "expired" : "none";
  }
  binds.delete(nonce!);
  try {
    addTelegramChat(chatId);
  } catch (error) {
    settleScanLink(entry.sessionId, { state: "error", detail: (error as Error).message });
    return "expired";
  }
  settleScanLink(entry.sessionId, { state: "done", value: { chatId } });
  // The running loop captured its allowlist at startup; rebuilding it is what makes the bind real.
  restart?.();
  return "bound";
}

export function disconnectTelegramChat(chatId: string): void {
  removeTelegramChat(chatId);
  restart?.();
}

/* ── plugin surface ─────────────────────────────────────────────────────── */

export interface TelegramChatView {
  id: string;
  /** A bound chat is always a private one; a negative id could only come from the environment. */
  private: boolean;
}

type PollState = "stopped" | "starting" | "ok" | "failed";
let polling: { state: PollState; at: number } = { state: "stopped", at: 0 };

export function recordTelegramPoll(state: PollState): void {
  polling = { state, at: Date.now() };
}

/** A configured token is not proof that the daemon is receiving Telegram updates. */
export function telegramStatusReply(zh: boolean, view = telegramView(), now = Date.now()): string {
  if (!view.installed || !view.configured) return zh ? "Telegram Bot 尚未启用或配置。" : "Telegram Bot is disabled or unconfigured.";
  if (polling.state === "stopped") return zh ? "Telegram Bot 已配置，当前未启动消息轮询。" : "Telegram Bot is configured but polling is stopped.";
  if (polling.state === "failed") return zh ? "Telegram Bot 最近一次消息轮询失败，正在重试。" : "The last Telegram poll failed. Retrying.";
  if (polling.state !== "ok" || now - polling.at > ((view.pollSec ?? 25) + 30) * 1000) return zh ? "Telegram Bot 已启动，正在等待新的轮询结果，暂时无法确认连接。" : "Waiting for a recent successful Telegram poll to confirm the connection.";
  const count = view.chats.filter(c => c.private).length;
  if (!count) return zh ? "Telegram Bot 已连接，尚未绑定私聊。" : "Telegram Bot is connected. No private chat is linked.";
  return zh ? `Telegram Bot 已连接，最近一次消息轮询成功，已绑定 ${count} 个私聊。` : `Telegram Bot is connected. The latest poll succeeded. Linked private chats: ${count}.`;
}

export interface TelegramView {
  installed: boolean;
  configured: boolean;
  bot: { username: string; name: string } | null;
  chats: TelegramChatView[];
  api: string;
  pollSec: number | null;
  polling?: { state: PollState; at: number };
  problem: string | null;
}

export function telegramView(): TelegramView {
  const cfg = telegramConfig();
  const chats = telegramChatIds().map((id) => ({ id, private: /^[1-9]\d*$/.test(id) }));
  let problem: string | null = null;
  if (!telegramInstalled()) problem = null;
  else if (!cfg) problem = "Add a bot token from @BotFather to start the bridge.";
  else if (!chats.some((chat) => chat.private)) problem = "The bridge needs at least one private chat; scan the QR to connect yours.";
  return {
    installed: telegramInstalled(),
    configured: !!cfg,
    bot: null,
    chats,
    api: api(),
    pollSec: cfg?.pollSec ?? null,
    polling: { ...polling },
    problem,
  };
}

/** The bot identity, resolved on demand so a page load never blocks on the Telegram API. */
export async function telegramViewWithBot(): Promise<TelegramView> {
  const view = telegramView();
  if (!view.configured) return view;
  try {
    const bot = await telegramBotInfo();
    // Keep the view's own problem: reaching the bot says nothing about whether a chat is bound, and
    // clearing it here hid the one hint that tells the person what to do next.
    return { ...view, bot: { username: bot.username, name: bot.name } };
  } catch (error) {
    return { ...view, problem: (error as Error).message };
  }
}
