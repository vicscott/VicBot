import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOME } from "./config";

/**
 * WeChat ClawBot / iLink configuration.
 *
 * The bridge is outbound-only: VicBot long-polls Tencent's iLink endpoint and never exposes a
 * callback listener. The QR login yields a bot token that is kept under VICBOT_HOME with owner-only
 * permissions. It is intentionally separate from the WeChat Official Account and WeCom KF secrets.
 */

export const DEFAULT_WEIXIN_BOT_API = "https://ilinkai.weixin.qq.com";
export const DEFAULT_WEIXIN_BOT_CHANNEL = "2.4.10";

export interface WeixinBotSession {
  token: string;
  baseUrl: string;
  accountId: string | null;
  userId: string | null;
  users: string[];
  savedAt: string;
}

export interface WeixinBotConfig {
  token: string;
  baseUrl: string;
  api: string;
  channel: string;
  users: Set<string>;
  open: boolean;
  chat: boolean;
  readArticles: boolean;
  session: WeixinBotSession | null;
  sessionPath: string;
  cursorPath: string;
}

export const WEIXIN_BOT_ENV_KEYS = [
  "VICBOT_WEIXIN_BOT_TOKEN",
  "VICBOT_WEIXIN_BOT_BASE_URL",
  "VICBOT_WEIXIN_BOT_API",
  "VICBOT_WEIXIN_BOT_CHANNEL",
  "VICBOT_WEIXIN_BOT_USERS",
  "VICBOT_WEIXIN_BOT_OPEN",
  "VICBOT_WEIXIN_BOT_CHAT",
  "VICBOT_WEIXIN_BOT_READ_ARTICLES",
] as const;

export function weixinBotSessionPath(): string {
  return join(HOME, "weixin-bot.json");
}

export function weixinBotCursorPath(): string {
  return join(HOME, "weixin-bot-cursor.json");
}

function flag(raw: string | undefined, fallback = false): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  return /^(?:1|true|yes|on)$/i.test(raw.trim());
}

function csv(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function validWeixinBotBaseUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && loopbackHost(url.hostname);
  } catch {
    return false;
  }
}

/** Corrupt or partial session files are treated as absent; they never crash daemon startup. */
export function loadWeixinBotSession(path = weixinBotSessionPath()): WeixinBotSession | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<WeixinBotSession>;
    if (typeof raw.token !== "string" || !raw.token.trim() || raw.token.length > 4096) return null;
    const baseUrl = typeof raw.baseUrl === "string" && validWeixinBotBaseUrl(raw.baseUrl) ? raw.baseUrl : DEFAULT_WEIXIN_BOT_API;
    const users = Array.isArray(raw.users)
      ? raw.users.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim())
      : [];
    return {
      token: raw.token.trim(),
      baseUrl,
      accountId: typeof raw.accountId === "string" && raw.accountId.trim() ? raw.accountId.trim() : null,
      userId: typeof raw.userId === "string" && raw.userId.trim() ? raw.userId.trim() : null,
      users,
      savedAt: typeof raw.savedAt === "string" ? raw.savedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveWeixinBotSession(session: WeixinBotSession, path = weixinBotSessionPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(session, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

export function clearWeixinBotSession(path = weixinBotSessionPath()): void {
  try {
    unlinkSync(path);
  } catch {}
}

/** Add a discovered sender to the local session allowlist, preserving the login token. */
export function addWeixinBotUser(id: string, path = weixinBotSessionPath()): WeixinBotSession {
  const clean = id.trim();
  if (!clean || clean.length > 512 || /[\u0000-\u001f\u007f]/.test(clean)) throw new Error("invalid WeChat user id");
  const session = loadWeixinBotSession(path);
  if (!session) throw new Error("ClawBot is not logged in on this host");
  if (!session.users.includes(clean)) session.users.push(clean);
  saveWeixinBotSession({ ...session, savedAt: new Date().toISOString() }, path);
  return loadWeixinBotSession(path)!;
}

/** A config exists when either the QR session or an explicit env token supplies credentials. */
export function weixinBotConfig(): WeixinBotConfig | null {
  const envToken = process.env.VICBOT_WEIXIN_BOT_TOKEN?.trim();
  const session = envToken ? null : loadWeixinBotSession();
  const token = envToken || session?.token || "";
  if (!token) return null;
  const users = new Set(csv(process.env.VICBOT_WEIXIN_BOT_USERS));
  for (const id of session?.users ?? []) users.add(id);
  if (session?.userId) users.add(session.userId);
  return {
    token,
    baseUrl: (process.env.VICBOT_WEIXIN_BOT_BASE_URL?.trim() || session?.baseUrl || DEFAULT_WEIXIN_BOT_API).replace(/\/$/, ""),
    api: (process.env.VICBOT_WEIXIN_BOT_API?.trim() || DEFAULT_WEIXIN_BOT_API).replace(/\/$/, ""),
    channel: process.env.VICBOT_WEIXIN_BOT_CHANNEL?.trim() || DEFAULT_WEIXIN_BOT_CHANNEL,
    users,
    open: flag(process.env.VICBOT_WEIXIN_BOT_OPEN),
    chat: flag(process.env.VICBOT_WEIXIN_BOT_CHAT, true),
    readArticles: flag(process.env.VICBOT_WEIXIN_BOT_READ_ARTICLES),
    session,
    sessionPath: weixinBotSessionPath(),
    cursorPath: weixinBotCursorPath(),
  };
}

export function weixinBotProblem(cfg: WeixinBotConfig | null = weixinBotConfig()): string | null {
  if (!cfg) return null;
  if (!cfg.token) return "the ClawBot token is missing";
  if (!validWeixinBotBaseUrl(cfg.baseUrl)) return "the ClawBot message base URL must be HTTPS, or HTTP on loopback";
  if (!validWeixinBotBaseUrl(cfg.api)) return "the ClawBot API URL must be HTTPS, or HTTP on loopback";
  if (!cfg.channel || cfg.channel.length > 64) return "the ClawBot channel version is invalid";
  return null;
}

export function weixinBotConfigured(): boolean {
  const cfg = weixinBotConfig();
  return !!cfg && !weixinBotProblem(cfg);
}

/** Network errors can quote request headers or URLs; never let the bot token reach a log. */
export function safeWeixinBotError(cfg: Partial<Pick<WeixinBotConfig, "token" | "session">> | null, err: unknown): string {
  let message = err instanceof Error ? err.message : String(err);
  const secrets = [cfg?.token, cfg?.session?.token].filter((s): s is string => !!s);
  for (const secret of secrets) message = message.split(secret).join("[redacted]");
  return message.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
}
