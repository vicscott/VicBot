import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { HOME } from "./config";

/**
 * Enterprise WeChat Customer Service (企业微信·微信客服, kf.weixin.qq.com) callback configuration.
 *
 * Like the Official Account bridge, this runs on its own opt-in callback listener (default
 * 127.0.0.1:7422) and is NEVER mounted on the main `/v1` daemon listener so a reverse proxy cannot
 * turn a public request into loopback full trust.
 */

export interface WecomKfConfig {
  /** Enterprise WeChat CorpID (ww...). Checked inside every decrypted callback envelope. */
  corpId: string;
  /** Secret for the WeChat Customer Service app (微信客服 Secret). */
  corpSecret: string;
  /** Callback Token configured in the WeCom KF console. */
  token: string;
  /** 43-character EncodingAESKey configured in the WeCom KF console (mandatory for WeCom). */
  aesKey: string;
  /** Public hostname Tencent calls, enforced against the incoming Host header. */
  publicHost: string;
  callbackHost: string;
  callbackPort: number;
  path: string;
  /** Base URL for the WeCom API. Default https://qyapi.weixin.qq.com (override in tests). */
  api: string;
  /**
   * Allowed external_userids (wm... / wo...). Empty runs in discovery mode unless `open` is true:
   * unknown senders are told their external_userid and nothing is processed.
   */
  users: Set<string>;
  /**
   * Optional allowlist of open_kfid accounts (wk...). When non-empty, callbacks for other KF
   * accounts under the same CorpID are ignored.
   */
  openKfIds: Set<string>;
  pairAccount?: string;
  relayPort?: number;
  /** SSH destination for the callback alone, independent of the device relay. */
  relayTarget?: string;
  pollOwner?: boolean;
  /**
   * Explicit opt-in for customer-facing deployments: allow any external_userid to chat at
   * standard scope without pre-listing them in VICBOT_WECOM_USERS. Off by default (fail-closed).
   */
  open: boolean;
  /** Optional greeting sent via send_msg_on_event when a user enters a KF session. */
  welcome: string | null;
  /** Allow binding the callback listener beyond loopback/private interfaces. */
  allowPublicBind: boolean;
  /** Fetch `mp.weixin.qq.com` article pages automatically. Off by default (AUP/robots). */
  readArticles: boolean;
  /** Read a shared Xiaohongshu note automatically. Off by default; explicit /read still reads. */
  readXhs: boolean;
  /** Treat allowlisted text/cards as ordinary conversation (default true for KF chat). */
  chat: boolean;
}

export const WECOM_ENV_KEYS = [
  "VICBOT_WECOM_CORP_ID",
  "VICBOT_WECOM_CORP_SECRET",
  "VICBOT_WECOM_TOKEN",
  "VICBOT_WECOM_AES_KEY",
  "VICBOT_WECOM_PUBLIC_HOST",
  "VICBOT_WECOM_CALLBACK_HOST",
  "VICBOT_WECOM_CALLBACK_PORT",
  "VICBOT_WECOM_PATH",
  "VICBOT_WECOM_API",
  "VICBOT_WECOM_USERS",
  "VICBOT_WECOM_OPEN_KFIDS",
  "VICBOT_WECOM_PAIR_ACCOUNT",
  "VICBOT_WECOM_RELAY_PORT",
  "VICBOT_WECOM_RELAY_SSH",
  "VICBOT_WECOM_POLL_OWNER",
  "VICBOT_WECOM_OPEN",
  "VICBOT_WECOM_WELCOME",
  "VICBOT_WECOM_ALLOW_PUBLIC_BIND",
  "VICBOT_WECOM_READ_ARTICLES",
  "VICBOT_XHS_READ_SHARES",
  "VICBOT_WECOM_CHAT",
] as const;

export type WecomKfProblem = string | null;

const DEFAULT_PORT = 7422;
const DEFAULT_PATH = "/wecom-kf";
let warnedUnreadableConfig = false;

function port(raw: string | undefined): number {
  const n = Number(raw ?? DEFAULT_PORT);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : DEFAULT_PORT;
}

function flag(raw: string | undefined, fallback = false): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  return /^(?:1|true|yes|on)$/i.test(raw.trim());
}

function csv(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function privateBindHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host === "127.0.0.1") return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(host)) return true;
  return false;
}

/** Returns a config when any core WeCom KF variable is set, or null when unconfigured. */
export function wecomKfConfig(): WecomKfConfig | null {
  let saved: ReturnType<typeof parseEnv> = {};
  try {
    saved = parseEnv(readFileSync(join(HOME, "wecom-kf.env"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !warnedUnreadableConfig) {
      warnedUnreadableConfig = true;
      console.warn("WeCom KF: could not read wecom-kf.env; using environment variables.");
    }
  }
  const get = (key: typeof WECOM_ENV_KEYS[number]) => process.env[key] ?? saved[key];
  const corpId = get("VICBOT_WECOM_CORP_ID")?.trim() ?? "";
  const token = get("VICBOT_WECOM_TOKEN")?.trim() ?? "";
  if (!corpId && !token) return null;
  const path = get("VICBOT_WECOM_PATH")?.trim() || DEFAULT_PATH;
  const welcome = get("VICBOT_WECOM_WELCOME")?.trim() || null;
  const relayPort = get("VICBOT_WECOM_RELAY_PORT")?.trim();
  return {
    corpId,
    corpSecret: get("VICBOT_WECOM_CORP_SECRET")?.trim() ?? "",
    token,
    aesKey: get("VICBOT_WECOM_AES_KEY")?.trim() ?? "",
    publicHost: get("VICBOT_WECOM_PUBLIC_HOST")?.trim().toLowerCase() ?? "",
    callbackHost: get("VICBOT_WECOM_CALLBACK_HOST")?.trim() || "127.0.0.1",
    callbackPort: port(get("VICBOT_WECOM_CALLBACK_PORT")),
    path: path.startsWith("/") ? path : `/${path}`,
    api: (get("VICBOT_WECOM_API") ?? "https://qyapi.weixin.qq.com").replace(/\/$/, ""),
    users: csv(get("VICBOT_WECOM_USERS")),
    openKfIds: csv(get("VICBOT_WECOM_OPEN_KFIDS")),
    pairAccount: get("VICBOT_WECOM_PAIR_ACCOUNT")?.trim() || undefined,
    relayPort: relayPort ? Number(relayPort) : undefined,
    relayTarget: get("VICBOT_WECOM_RELAY_SSH")?.trim() || undefined,
    pollOwner: flag(get("VICBOT_WECOM_POLL_OWNER")),
    open: flag(get("VICBOT_WECOM_OPEN"), false),
    welcome: welcome ? welcome.slice(0, 500) : null,
    allowPublicBind: flag(get("VICBOT_WECOM_ALLOW_PUBLIC_BIND"), false),
    readArticles: flag(get("VICBOT_WECOM_READ_ARTICLES"), false),
    readXhs: flag(get("VICBOT_XHS_READ_SHARES"), false),
    chat: flag(get("VICBOT_WECOM_CHAT"), true),
  };
}

/** Explains why a present WeCom KF configuration cannot start, without echoing any secret. */
export function wecomKfProblem(cfg: WecomKfConfig | null = wecomKfConfig()): WecomKfProblem {
  if (!cfg) return null;
  if (!cfg.corpId) return "VICBOT_WECOM_CORP_ID is required";
  if (!cfg.corpSecret) return "VICBOT_WECOM_CORP_SECRET is required for kf/sync_msg and kf/send_msg";
  if (!cfg.token) return "VICBOT_WECOM_TOKEN is required for callback signature verification";
  if (!/^[A-Za-z0-9+/]{43}$/.test(cfg.aesKey)) return "VICBOT_WECOM_AES_KEY must be the 43-character EncodingAESKey";
  if (!cfg.publicHost) return "VICBOT_WECOM_PUBLIC_HOST is required for the Host check";
  if (!/^[a-z0-9.-]+(?::[0-9]+)?$/.test(cfg.publicHost)) return "VICBOT_WECOM_PUBLIC_HOST must be a hostname, optionally with a port";
  if (!/^\/[A-Za-z0-9_./-]{1,118}$/.test(cfg.path)) return "VICBOT_WECOM_PATH must be a short path such as /wecom-kf";
  if (cfg.pairAccount && (!/^wk[A-Za-z0-9_-]+$/.test(cfg.pairAccount) || (cfg.openKfIds.size && !cfg.openKfIds.has(cfg.pairAccount)))) {
    return "VICBOT_WECOM_PAIR_ACCOUNT must be an allowed open_kfid";
  }
  if (cfg.pollOwner && !cfg.pairAccount) return "VICBOT_WECOM_POLL_OWNER requires VICBOT_WECOM_PAIR_ACCOUNT";
  if (cfg.relayTarget && !/^[a-z_][a-z0-9_-]*@[a-z0-9][a-z0-9.-]*$/i.test(cfg.relayTarget)) {
    return "VICBOT_WECOM_RELAY_SSH must be user@host";
  }
  if (cfg.relayTarget && cfg.relayPort === undefined) return "VICBOT_WECOM_RELAY_SSH requires VICBOT_WECOM_RELAY_PORT";
  if (cfg.relayPort !== undefined && (!Number.isInteger(cfg.relayPort) || cfg.relayPort < 1024 || cfg.relayPort > 65535)) {
    return "VICBOT_WECOM_RELAY_PORT must be between 1024 and 65535";
  }
  if (!cfg.allowPublicBind && !privateBindHost(cfg.callbackHost)) {
    return "VICBOT_WECOM_CALLBACK_HOST must be loopback or a private address; set VICBOT_WECOM_ALLOW_PUBLIC_BIND=1 to override";
  }
  return null;
}

export function wecomKfConfigured(): boolean {
  const cfg = wecomKfConfig();
  return !!cfg && !wecomKfProblem(cfg);
}

export function wecomKfReady(): boolean {
  const cfg = wecomKfConfig();
  return !!cfg && !wecomKfProblem(cfg) && (cfg.open || cfg.users.size > 0 || !!cfg.pairAccount);
}

/** Never let CorpSecret, callback Token, AES key or access tokens leak into logs. */
export function safeWecomError(cfg: WecomKfConfig, err: unknown, extraSecrets: readonly string[] = []): string {
  let message = err instanceof Error ? err.message : String(err);
  for (const secret of [cfg.corpSecret, cfg.token, cfg.aesKey, ...extraSecrets]) {
    if (secret) message = message.split(secret).join("[redacted]");
  }
  return message.replace(/access_token=[^&\s]+/gi, "access_token=[redacted]");
}
