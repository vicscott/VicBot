/**
 * WeChat Official Account callback configuration. Kept separate from the protocol so `/v1/meta`,
 * startup and tests can ask whether a callback is configured without importing the listener or ever
 * logging the token, AES key or app secret.
 *
 * The callback is a separate opt-in listener. It is never mounted on the main `/v1` listener: a
 * reverse proxy that reaches the main daemon could otherwise turn a forwarded Host header into
 * loopback full trust.
 */

export interface WechatConfig {
  token: string;
  /** EncodingAESKey, 43 characters. Null means plaintext mode. */
  aesKey: string | null;
  appId: string | null;
  /** Optional: without it, replies are passive only and final reports stay in VicBot. */
  appSecret: string | null;
  /** OpenIDs allowed to use the inbox. Empty still allows discovery: an unknown sender is told their id. */
  openIds: Set<string>;
  /** The public hostname WeChat calls, used as the Host check on the callback listener. */
  publicHost: string;
  callbackHost: string;
  callbackPort: number;
  path: string;
  api: string;
  /** Reject plaintext POSTs; safe mode with an AES key and AppID is required. */
  requireSafe: boolean;
  /** Allow binding the callback listener to a non-loopback/non-private address. */
  allowPublicBind: boolean;
  /** Fetch `mp.weixin.qq.com` article bodies automatically. Off by default (AUP/robots). */
  readArticles: boolean;
  /** Treat allowlisted text as ordinary conversation instead of paper-inbox-only input. */
  chat: boolean;
}

/** The environment keys a generated service file must carry so a restart behaves like the shell. */
export const WECHAT_ENV_KEYS = [
  "VICBOT_WECHAT_TOKEN",
  "VICBOT_WECHAT_AES_KEY",
  "VICBOT_WECHAT_APP_ID",
  "VICBOT_WECHAT_APP_SECRET",
  "VICBOT_WECHAT_OPENIDS",
  "VICBOT_WECHAT_PUBLIC_HOST",
  "VICBOT_WECHAT_CALLBACK_HOST",
  "VICBOT_WECHAT_CALLBACK_PORT",
  "VICBOT_WECHAT_PATH",
  "VICBOT_WECHAT_API",
  "VICBOT_WECHAT_REQUIRE_SAFE",
  "VICBOT_WECHAT_ALLOW_PUBLIC_BIND",
  "VICBOT_WECHAT_READ_ARTICLES",
  "VICBOT_WECHAT_CHAT",
] as const;

export type WechatProblem = string | null;

const DEFAULT_PORT = 7421;
const DEFAULT_PATH = "/wechat";

function port(raw: string | undefined): number {
  const n = Number(raw ?? DEFAULT_PORT);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : DEFAULT_PORT;
}

function flag(raw: string | undefined): boolean {
  return /^(?:1|true|yes|on)$/i.test((raw ?? "").trim());
}

/** Article fetching is a separate opt-in: `mp.weixin.qq.com/robots.txt` disallows crawlers. */
export function wechatReadArticles(): boolean {
  return flag(process.env.VICBOT_WECHAT_READ_ARTICLES);
}

function privateBindHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host === "127.0.0.1") return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(host)) return true;
  return false;
}

/** A config is usable when the callback token and public host are present. */
export function wechatConfig(): WechatConfig | null {
  const token = process.env.VICBOT_WECHAT_TOKEN?.trim();
  if (!token) return null;
  const aesKey = process.env.VICBOT_WECHAT_AES_KEY?.trim() || null;
  const path = process.env.VICBOT_WECHAT_PATH?.trim() || DEFAULT_PATH;
  return {
    token,
    aesKey,
    appId: process.env.VICBOT_WECHAT_APP_ID?.trim() || null,
    appSecret: process.env.VICBOT_WECHAT_APP_SECRET?.trim() || null,
    openIds: new Set(
      (process.env.VICBOT_WECHAT_OPENIDS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
    publicHost: process.env.VICBOT_WECHAT_PUBLIC_HOST?.trim().toLowerCase() ?? "",
    callbackHost: process.env.VICBOT_WECHAT_CALLBACK_HOST?.trim() || "127.0.0.1",
    callbackPort: port(process.env.VICBOT_WECHAT_CALLBACK_PORT),
    path: path.startsWith("/") ? path : `/${path}`,
    api: (process.env.VICBOT_WECHAT_API ?? "https://api.weixin.qq.com").replace(/\/$/, ""),
    requireSafe: flag(process.env.VICBOT_WECHAT_REQUIRE_SAFE),
    allowPublicBind: flag(process.env.VICBOT_WECHAT_ALLOW_PUBLIC_BIND),
    readArticles: wechatReadArticles(),
    chat: flag(process.env.VICBOT_WECHAT_CHAT),
  };
}

/** Explains why a present config cannot start, without echoing a secret. */
export function wechatProblem(cfg: WechatConfig | null = wechatConfig()): WechatProblem {
  if (!cfg) return null;
  if (!cfg.publicHost) return "VICBOT_WECHAT_PUBLIC_HOST is required for the Host check";
  if (!/^[a-z0-9.-]+(?::[0-9]+)?$/.test(cfg.publicHost)) return "VICBOT_WECHAT_PUBLIC_HOST must be a hostname, optionally with a port";
  if (!/^\/[A-Za-z0-9_./-]{1,118}$/.test(cfg.path)) return "VICBOT_WECHAT_PATH must be a short path such as /wechat";
  if (cfg.aesKey !== null && !/^[A-Za-z0-9+/]{43}$/.test(cfg.aesKey)) return "VICBOT_WECHAT_AES_KEY must be the 43-character EncodingAESKey";
  if (cfg.aesKey !== null && !cfg.appId) return "VICBOT_WECHAT_APP_ID is required when VICBOT_WECHAT_AES_KEY is set";
  if (cfg.requireSafe && cfg.aesKey === null) return "VICBOT_WECHAT_REQUIRE_SAFE needs VICBOT_WECHAT_AES_KEY and VICBOT_WECHAT_APP_ID";
  if (!cfg.allowPublicBind && !privateBindHost(cfg.callbackHost)) {
    return "VICBOT_WECHAT_CALLBACK_HOST must be loopback or a private address; set VICBOT_WECHAT_ALLOW_PUBLIC_BIND=1 to override";
  }
  return null;
}

/** True when a callback could start, even if no sender is allowlisted yet. */
export function wechatConfigured(): boolean {
  const cfg = wechatConfig();
  return !!cfg && !wechatProblem(cfg);
}

/** True when at least one OpenID is allowlisted. A configured listener without an allowlist only discovers ids. */
export function wechatReady(): boolean {
  const cfg = wechatConfig();
  return !!cfg && !wechatProblem(cfg) && cfg.openIds.size > 0;
}

/** Network and API errors can quote URLs, tokens or keys; never let them reach a log. */
export function safeWechatError(cfg: WechatConfig, err: unknown): string {
  let message = err instanceof Error ? err.message : String(err);
  for (const secret of [cfg.token, cfg.aesKey, cfg.appSecret]) {
    if (secret) message = message.split(secret).join("[redacted]");
  }
  return message;
}
