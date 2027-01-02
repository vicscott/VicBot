import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { LOG_FILE, LOG_MAX_BYTES, LOG_MAX_FILES, VERSION } from "./config";

export type LogLevel = "info" | "warn" | "error";
export type LogEventName =
  | "daemon.starting"
  | "workspace.chairs.adopted"
  | "daemon.started"
  | "daemon.start_failed"
  | "daemon.rebound"
  | "daemon.rebind_failed"
  | "daemon.stopping"
  | "daemon.stopped"
  | "relay.disconnected"
  | "relay.start_failed"
  | "task.engine_error"
  | "keeper.error"
  | "followup.error"
  | "watch.start_failed"
  | "harness.hot_reload"
  | "harness.watch_error"
  | "harness.isolation";

/**
 * The only details a log record may carry. This is deliberately an allowlist: prompts, message
 * bodies, model output, request headers and the environment have no place in the event log.
 */
export interface LogDetails {
  taskId?: string;
  runId?: string;
  watchId?: string;
  harnessId?: string;
  route?: string;
  status?: string;
  reason?: string;
  error?: unknown;
  version?: string;
  count?: number;
  recovered?: number;
  durationMs?: number;
  host?: string;
  port?: number;
}

const DETAIL_KEYS: readonly (keyof LogDetails)[] = [
  "taskId",
  "runId",
  "watchId",
  "harnessId",
  "route",
  "status",
  "reason",
  "error",
  "version",
  "count",
  "recovered",
  "durationMs",
  "host",
  "port",
];

/** Values configured under these names are secret regardless of their shape. */
const SECRET_ENV = new Set([
  "VICBOT_TELEGRAM_TOKEN",
  "VICBOT_WECHAT_TOKEN",
  "VICBOT_WECHAT_AES_KEY",
  "VICBOT_WECHAT_APP_SECRET",
  "VICBOT_TOKEN",
  "VICBOT_BROWSER_TOKEN",
  "VICBOT_OPENALEX_KEY",
]);

/** Key names that imply a secret in an error object or a redaction walk. */
const SECRET_KEY = /(?:^|[_-])(?:token|secret|password|passwd|api[_-]?key|aes[_-]?key|private[_-]?key|authorization|session|cookie|credential)$/i;
const URL_SECRET = /([?&](?:access_token|token|secret|key|signature|sig|password|passwd|api_key|apikey|aes_key)=)[^&#\s]+/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const TELEGRAM_TOKEN = /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g;
const PRIVATE_KEY = /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g;
const API_KEY_SHAPE = /\bsk-[A-Za-z0-9_-]{16,}\b/g;
const SPOKEN_SECRET = /\b((?:password|passcode|passwd|passphrase|pin|api[ _-]?key|access[ _-]?token|token|secret)\b(?:\s+(?:for|of|to)\s+[^\s:=]{1,30})?\s*(?:is|was|=|:)\s*)(["'`]?)[^\s"'`,;]*[^\s"'`,;.!?)]\2/gi;
const SPOKEN_SECRET_ZH = /((?:密码|口令|密钥|令牌|验证码)\s*(?:是|为|：|:|=)\s*)[^\s，。,；;）)]{2,}/g;

function isSecretKey(key: string): boolean {
  if (SECRET_ENV.has(key) || SECRET_KEY.test(key)) return true;
  // Object keys often use camelCase (`accessToken`, `clientSecret`) rather than snake_case.
  return SECRET_KEY.test(key.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
}

/**
 * Redact configured credentials and recognizable credential shapes from text. Env values are
 * replaced before the result is truncated, so a truncation cannot leave a partial secret behind.
 */
export function redactText(value: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = String(value);
  const secrets = new Set<string>();
  for (const [key, secret] of Object.entries(env)) {
    if (secret && secret.length >= 4 && isSecretKey(key)) secrets.add(secret);
  }
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join("[redacted]");
  out = out
    .replace(PRIVATE_KEY, "[redacted private key]")
    .replace(BEARER, "Bearer [redacted]")
    .replace(TELEGRAM_TOKEN, "[redacted telegram token]")
    .replace(API_KEY_SHAPE, "[redacted api key]")
    .replace(URL_SECRET, "$1[redacted]");
  return out;
}

/**
 * Redaction for text kept in memory: everything `redactText` removes, plus credentials a person
 * states in words ("the Wi-Fi password is …", "密码是 …").
 */
export function redactCredentials(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return redactText(value, env).replace(SPOKEN_SECRET, "$1[redacted]").replace(SPOKEN_SECRET_ZH, "$1[redacted]");
}

/** Recursive redaction for diagnostics supplied by a caller; depth and collection size are bounded. */
export function redactValue(value: unknown, env: NodeJS.ProcessEnv = process.env, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (typeof value === "string") return redactText(value, env);
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactValue(item, env, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 30)) {
      out[key] = isSecretKey(key) ? "[redacted]" : redactValue(item, env, depth + 1);
    }
    return out;
  }
  return value;
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

function errorText(value: unknown, env: NodeJS.ProcessEnv): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(redactValue(value, env));
  } catch {
    return "[unserializable error]";
  }
}

/** Keep only the allowlisted details; redact first, then truncate. */
export function sanitizeDetails(details: LogDetails = {}, env: NodeJS.ProcessEnv = process.env): Partial<LogDetails> {
  const out: Record<string, unknown> = {};
  for (const key of DETAIL_KEYS) {
    const value = details[key];
    if (value === undefined) continue;
    if (key === "error") {
      out.error = truncate(redactText(errorText(value, env), env), 2000);
    } else if (typeof value === "number") {
      if (Number.isFinite(value)) out[key] = value;
    } else if (typeof value === "string") {
      const limit = key === "reason" ? 500 : 128;
      out[key] = truncate(redactText(value, env), limit);
    }
  }
  return out as Partial<LogDetails>;
}

export interface LogSinkOptions {
  file: string;
  maxBytes?: number;
  maxFiles?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** Test/integration seam; the default writes one sanitized warning to stderr. */
  warn?: (message: string) => void;
}

type FileState = "missing" | "regular" | "unsafe";

function fileState(path: string): FileState {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() ? "regular" : "unsafe";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
}

function parentIsSafe(file: string): boolean {
  const dir = dirname(file);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * A bounded JSONL sink. It refuses symlinked files (including rotated names), rotates by size with
 * a fixed backup count, and never lets a logging failure escape into the daemon.
 */
export class LogSink {
  readonly file: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly warn: (message: string) => void;
  private warned = false;

  constructor(options: LogSinkOptions) {
    this.file = options.file;
    this.maxBytes = Math.max(256, Math.floor(options.maxBytes ?? LOG_MAX_BYTES));
    this.maxFiles = Math.max(1, Math.floor(options.maxFiles ?? LOG_MAX_FILES));
    this.now = options.now ?? Date.now;
    this.env = options.env ?? process.env;
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  write(level: LogLevel, event: LogEventName, details: LogDetails = {}): boolean {
    let line: string;
    try {
      const record = {
        ts: new Date(this.now()).toISOString(),
        level,
        event,
        version: VERSION,
        pid: process.pid,
        details: sanitizeDetails(details, this.env),
      };
      line = `${JSON.stringify(record)}\n`;
    } catch (err) {
      this.warnOnce(`VicBot log could not serialize an event: ${(err as Error).message}`);
      return false;
    }

    try {
      if (!parentIsSafe(this.file)) throw new Error("log directory is not a safe directory");
      const base = fileState(this.file);
      if (base === "unsafe") throw new Error("log file is not a regular file");
      if (base === "regular") {
        const size = statSync(this.file).size;
        if (size > 0 && size + Buffer.byteLength(line) > this.maxBytes) this.rotate();
      }
      const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | ((constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
      const fd = openSync(this.file, flags, 0o600);
      try {
        try {
          fchmodSync(fd, 0o600);
        } catch {
          // Windows does not expose POSIX mode bits; the data directory ACL remains the boundary.
        }
        writeSync(fd, line);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      this.warnOnce(`VicBot log write failed: ${(err as Error).message}`);
      return false;
    }
  }

  private rotate(): void {
    const backups = Array.from({ length: this.maxFiles }, (_, index) => `${this.file}.${index + 1}`);
    for (const path of backups) {
      if (fileState(path) === "unsafe") throw new Error(`refusing to rotate an unsafe log path: ${path}`);
    }
    for (let index = this.maxFiles; index >= 1; index -= 1) {
      const to = `${this.file}.${index}`;
      const from = index === 1 ? this.file : `${this.file}.${index - 1}`;
      const target = fileState(to);
      if (target === "unsafe") throw new Error(`refusing to replace an unsafe log path: ${to}`);
      if (target === "regular") unlinkSync(to);
      if (fileState(from) === "regular") renameSync(from, to);
    }
  }

  private warnOnce(message: string): void {
    if (this.warned) return;
    this.warned = true;
    try {
      this.warn(redactText(message, this.env));
    } catch {}
  }
}

export const defaultLogSink = new LogSink({ file: LOG_FILE, maxBytes: LOG_MAX_BYTES, maxFiles: LOG_MAX_FILES });

/** Record one allowlisted lifecycle/background event; failures are visible once and never thrown. */
export function logEvent(level: LogLevel, event: LogEventName, details: LogDetails = {}): boolean {
  return defaultLogSink.write(level, event, details);
}
