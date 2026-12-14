import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOME } from "./config";
import { connectorDir, ensureConnectorDir, readJson, writeJson } from "./connector-store";

/**
 * Microsoft 365 / Outlook connector over Microsoft Graph.
 *
 * Authentication uses the OAuth device-code flow, so a personal or work account can sign in from a
 * terminal without exposing a callback listener. Tokens stay under VICBOT_HOME with owner-only
 * permissions. Mail and calendar calls happen only when the person (or an explicitly instructed
 * worker) runs a command; nothing is polled in the background.
 */

export const OUTLOOK = {
  scopes: ["offline_access", "User.Read", "Mail.ReadWrite", "Mail.Send", "Calendars.ReadWrite"],
  maxResponseBytes: 4 * 1024 * 1024,
  maxMessageChars: 200_000,
  maxSubjectChars: 255,
  maxRecipients: 50,
  maxBatchItems: 25,
  maxSearchChars: 200,
  maxFolders: 100,
  requestTimeoutMs: 30_000,
};

/** Settings a generated service file must carry so the connector behaves like the shell. */
export const OUTLOOK_ENV_KEYS = [
  "VICBOT_OUTLOOK_CLIENT_ID",
  "VICBOT_OUTLOOK_TENANT",
  "VICBOT_OUTLOOK_LOGIN",
  "VICBOT_OUTLOOK_GRAPH",
  "VICBOT_OUTLOOK_TOKEN_FILE",
] as const;

export interface OutlookConfig {
  clientId: string;
  tenant: string;
  scopes: string[];
  loginBase: string;
  graphBase: string;
  tokenFile: string;
}

export interface OutlookTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scope: string;
  tokenType: string;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
  message: string;
}

export interface OutlookAccount {
  displayName: string | null;
  mail: string | null;
  userPrincipalName: string | null;
  id: string;
}

export interface OutlookMail {
  id: string;
  subject: string;
  from: string | null;
  to: string[];
  receivedAt: string | null;
  isRead: boolean;
  hasAttachments: boolean;
  preview: string;
  webLink: string | null;
}

export interface OutlookMailDetail extends OutlookMail {
  cc: string[];
  body: string;
  bodyTruncated: boolean;
}

export interface OutlookMailFolder {
  id: string;
  displayName: string;
  parentFolderId: string | null;
  wellKnownName: string | null;
  childFolderCount: number;
  totalItemCount: number;
  unreadItemCount: number;
}

export interface OutlookEvent {
  id: string;
  subject: string;
  start: string | null;
  end: string | null;
  timeZone: string | null;
  location: string | null;
  organizer: string | null;
  isAllDay: boolean;
  webLink: string | null;
  onlineMeeting: string | null;
}

export class OutlookError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface OutlookDeps {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Test seam; production uses OUTLOOK.requestTimeoutMs. */
  timeoutMs?: number;
  tokenFile?: string;
}

function cleanBase(raw: string | undefined, fallback: string): string {
  const value = (raw ?? fallback).trim().replace(/\/+$/, "");
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !/^[a-z]+:\/\/[^/]*@/i.test(url.href) ? url.toString().replace(/\/+$/, "") : fallback;
  } catch {
    return fallback;
  }
}

function tenantName(raw: string | undefined): string {
  const value = (raw ?? "common").trim();
  return /^(?:common|organizations|consumers|[A-Za-z0-9.-]{2,255})$/.test(value) ? value : "common";
}

export function outlookTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.VICBOT_OUTLOOK_TOKEN_FILE?.trim();
  return configured || join(HOME, "outlook.json");
}

/** Null means no app registration is configured; the daemon should show setup instructions. */
export function outlookConfig(env: NodeJS.ProcessEnv = process.env): OutlookConfig | null {
  const clientId = env.VICBOT_OUTLOOK_CLIENT_ID?.trim();
  if (!clientId || clientId.length > 200 || !/^[A-Za-z0-9._~-]+$/.test(clientId)) return null;
  return {
    clientId,
    tenant: tenantName(env.VICBOT_OUTLOOK_TENANT),
    scopes: [...OUTLOOK.scopes],
    loginBase: cleanBase(env.VICBOT_OUTLOOK_LOGIN, "https://login.microsoftonline.com"),
    graphBase: cleanBase(env.VICBOT_OUTLOOK_GRAPH, "https://graph.microsoft.com/v1.0"),
    tokenFile: outlookTokenPath(env),
  };
}

export function outlookConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return outlookConfig(env) !== null;
}

/* ── the Azure app, saved instead of only read from the environment ──────── */

interface OutlookAppStore {
  version: 1;
  clientId: string | null;
}

const appDir = (): string => connectorDir("outlook", "VICBOT_OUTLOOK_DIR");
const appFile = (): string => join(appDir(), "client.json");
// A GUID is the common shape, but the permission is the same as the environment's check above, so a
// tenant with a non-GUID identifier is not rejected for cosmetic reasons. The hyphen must be last in
// the class, or it becomes a range.
const CLIENT_ID_SHAPE = /^[A-Za-z0-9._~-]{1,200}$/;

/** The app id saved from the plugin page, if any. */
export function savedOutlookClientId(): string {
  const value = readJson<Partial<OutlookAppStore>>(appFile(), {}).clientId;
  return typeof value === "string" && CLIENT_ID_SHAPE.test(value) ? value : "";
}

/**
 * Saves the Azure application (client) id, which the device-code flow cannot start without.
 *
 * A client id is not a secret — it is printed in every authorization URL — so it is stored in the
 * clear rather than sealed. What mattered was where it lived: only the environment could set it, and
 * a daemon started by a service manager or a shell without that variable could not scan at all, with
 * the button failing on an English message about a variable the person never typed.
 */
export function saveOutlookClientId(clientId: string | null): string {
  const clean = (clientId ?? "").trim();
  if (clean && !CLIENT_ID_SHAPE.test(clean)) {
    throw new OutlookError(400, "an Azure application (client) id looks like 00000000-0000-0000-0000-000000000000");
  }
  ensureConnectorDir(appDir());
  writeJson(appFile(), { version: 1, clientId: clean || null });
  return clean;
}

/**
 * The configuration every Outlook call must use.
 *
 * The environment still wins, because an operator who set it meant it and a saved copy must not
 * silently shadow a deployment's own value. Otherwise the id saved from the page is used, which is
 * what makes the scan work on a host whose daemon was started without the variable.
 */
export function outlookConfigResolved(env: NodeJS.ProcessEnv = process.env): OutlookConfig | null {
  if (env.VICBOT_OUTLOOK_CLIENT_ID?.trim()) return outlookConfig(env);
  const saved = savedOutlookClientId();
  return saved ? outlookConfig({ ...env, VICBOT_OUTLOOK_CLIENT_ID: saved }) : null;
}

export function outlookConfiguredResolved(): boolean {
  return outlookConfigResolved() !== null;
}

function tokenPath(cfg: OutlookConfig, deps: OutlookDeps): string {
  return deps.tokenFile ?? cfg.tokenFile;
}

function validTokenShape(raw: unknown): raw is OutlookTokens {
  if (!raw || typeof raw !== "object") return false;
  const t = raw as Record<string, unknown>;
  return (
    typeof t.accessToken === "string" &&
    t.accessToken.length > 0 &&
    typeof t.refreshToken === "string" &&
    t.refreshToken.length > 0 &&
    typeof t.expiresAt === "number" &&
    Number.isFinite(t.expiresAt) &&
    typeof t.scope === "string" &&
    typeof t.tokenType === "string"
  );
}

export function loadOutlookTokens(cfg: OutlookConfig, deps: OutlookDeps = {}): OutlookTokens | null {
  const path = tokenPath(cfg, deps);
  let info;
  try {
    info = lstatSync(path);
  } catch {
    return null;
  }
  if (!info.isFile()) throw new OutlookError(500, `${path} is not a regular token file`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new OutlookError(500, `cannot read the Outlook token file at ${path}; run "vic outlook login" again`);
  }
  if (!validTokenShape(raw)) throw new OutlookError(500, `the Outlook token file at ${path} is malformed; run "vic outlook login" again`);
  return raw;
}

/** Write the token file atomically. Symlinks are refused so a local path cannot redirect the secret. */
export function saveOutlookTokens(cfg: OutlookConfig, tokens: OutlookTokens, deps: OutlookDeps = {}): void {
  const path = tokenPath(cfg, deps);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if (lstatSync(path).isSymbolicLink()) throw new OutlookError(409, `refusing to write Outlook tokens through the symlink ${path}`);
  } catch (err) {
    if (err instanceof OutlookError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new OutlookError(500, `cannot inspect the Outlook token path: ${(err as Error).message}`);
  }
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, JSON.stringify(tokens), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw new OutlookError(500, `cannot save the Outlook token file: ${(err as Error).message}`);
  }
}

export function removeOutlookTokens(cfg: OutlookConfig, deps: OutlookDeps = {}): boolean {
  const path = tokenPath(cfg, deps);
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new OutlookError(409, `refusing to remove the symlink ${path}`);
    unlinkSync(path);
    return true;
  } catch (err) {
    if (err instanceof OutlookError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new OutlookError(500, `cannot remove the Outlook token file: ${(err as Error).message}`);
  }
}

async function boundedText(res: Response, max = OUTLOOK.maxResponseBytes): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) {
        await reader.cancel().catch(() => {});
        throw new OutlookError(502, "Microsoft returned too much data");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return text + decoder.decode();
}

function clip(text: string, max = OUTLOOK.maxMessageChars): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: `${text.slice(0, max - 1)}…`, truncated: true };
}

function requestBody(params: Record<string, string>): URLSearchParams {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) body.set(key, value);
  return body;
}

async function withTimeout<T>(cfg: OutlookConfig, deps: OutlookDeps, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? OUTLOOK.requestTimeoutMs);
  try {
    return await fn(controller.signal);
  } catch (err) {
    if (controller.signal.aborted) throw new OutlookError(504, "Microsoft did not answer before the timeout");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface MicrosoftErrorBody extends Record<string, unknown> {
  error?: unknown;
  error_description?: unknown;
  error_codes?: unknown;
}

function microsoftError(data: MicrosoftErrorBody | null, raw: string, status: number): OutlookError {
  const code = typeof data?.error === "string" ? data.error : "";
  const description = typeof data?.error_description === "string" ? data.error_description : raw.trim();
  return new OutlookError(status === 401 || status === 400 ? 401 : 502, `Microsoft ${code || `HTTP ${status}`}: ${description.slice(0, 400) || "request failed"}`);
}

async function tokenCall(cfg: OutlookConfig, params: Record<string, string>, deps: OutlookDeps): Promise<Record<string, unknown>> {
  const url = `${cfg.loginBase}/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/token`;
  let res: Response;
  try {
    res = await withTimeout(cfg, deps, (signal) =>
      (deps.fetch ?? fetch)(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: requestBody(params),
        signal,
        redirect: "error",
      }),
    );
  } catch (err) {
    if (err instanceof OutlookError) throw err;
    throw new OutlookError(502, `cannot reach Microsoft sign-in: ${(err as Error).message}`);
  }
  const raw = await boundedText(res, 128 * 1024);
  let data: MicrosoftErrorBody | null = null;
  try {
    data = raw ? (JSON.parse(raw) as MicrosoftErrorBody) : null;
  } catch {}
  if (!res.ok) throw microsoftError(data, raw, res.status);
  if (!data) throw new OutlookError(502, "Microsoft sign-in returned no JSON");
  return data;
}

function tokenFromResponse(data: Record<string, unknown>, previousRefresh: string | null, now: number): OutlookTokens {
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token : previousRefresh;
  if (!accessToken || !refreshToken) throw new OutlookError(502, "Microsoft sign-in returned no usable access or refresh token");
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 3600;
  return {
    accessToken,
    refreshToken,
    expiresAt: now + Math.max(60, expiresIn - 60) * 1000,
    scope: typeof data.scope === "string" ? data.scope : OUTLOOK.scopes.join(" "),
    tokenType: typeof data.token_type === "string" ? data.token_type : "Bearer",
  };
}

export async function startDeviceLogin(cfg: OutlookConfig, deps: OutlookDeps = {}): Promise<DeviceCode> {
  let res: Response;
  const url = `${cfg.loginBase}/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/devicecode`;
  try {
    res = await withTimeout(cfg, deps, (signal) =>
      (deps.fetch ?? fetch)(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: requestBody({ client_id: cfg.clientId, scope: cfg.scopes.join(" ") }),
        signal,
        redirect: "error",
      }),
    );
  } catch (err) {
    if (err instanceof OutlookError) throw err;
    throw new OutlookError(502, `cannot reach Microsoft sign-in: ${(err as Error).message}`);
  }
  const raw = await boundedText(res, 128 * 1024);
  let data: MicrosoftErrorBody | null = null;
  try {
    data = raw ? (JSON.parse(raw) as MicrosoftErrorBody) : null;
  } catch {}
  if (!res.ok) throw microsoftError(data, raw, res.status);
  if (!data) throw new OutlookError(502, "Microsoft sign-in returned no device code");
  const deviceCode = typeof data.device_code === "string" ? data.device_code : "";
  const userCode = typeof data.user_code === "string" ? data.user_code : "";
  const verificationUri = typeof data.verification_uri === "string" ? data.verification_uri : "";
  if (!deviceCode || !userCode || !verificationUri) throw new OutlookError(502, "Microsoft sign-in returned an incomplete device code");
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 900;
  const interval = typeof data.interval === "number" && Number.isFinite(data.interval) ? Math.max(1, data.interval) : 5;
  return {
    deviceCode,
    userCode,
    verificationUri,
    expiresIn,
    interval,
    message: typeof data.message === "string" ? data.message : `Open ${verificationUri} and enter ${userCode}.`,
  };
}

/**
 * Waits for one device code to be approved and saves the tokens.
 *
 * Split from `loginOutlook` so a caller that already holds a device code — the scan sign-in in the
 * mailbox, which shows the code as a QR — can wait on that same code instead of starting a second,
 * invisible one.
 */
export async function pollDeviceLogin(cfg: OutlookConfig, code: DeviceCode, deps: OutlookDeps = {}): Promise<OutlookTokens> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + Math.max(1, code.expiresIn) * 1000;
  let interval = Math.max(1, code.interval);
  while (now() < deadline) {
    await sleep(interval * 1000);
    try {
      const data = await tokenCall(
        cfg,
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: cfg.clientId,
          device_code: code.deviceCode,
        },
        deps,
      );
      const tokens = tokenFromResponse(data, null, now());
      saveOutlookTokens(cfg, tokens, deps);
      return tokens;
    } catch (err) {
      if (!(err instanceof OutlookError)) throw err;
      if (/authorization_pending/i.test(err.message)) continue;
      if (/slow_down/i.test(err.message)) {
        interval = Math.min(60, interval + 5);
        continue;
      }
      if (/expired_token|code_expired/i.test(err.message)) throw new OutlookError(401, "the Microsoft sign-in code expired; run login again");
      throw err;
    }
  }
  throw new OutlookError(401, "the Microsoft sign-in code expired; run login again");
}

export async function loginOutlook(cfg: OutlookConfig, onCode: (code: DeviceCode) => void, deps: OutlookDeps = {}): Promise<OutlookTokens> {
  const code = await startDeviceLogin(cfg, deps);
  onCode(code);
  return pollDeviceLogin(cfg, code, deps);
}

async function refreshOutlookTokens(cfg: OutlookConfig, tokens: OutlookTokens, deps: OutlookDeps = {}): Promise<OutlookTokens> {
  let data: Record<string, unknown>;
  try {
    data = await tokenCall(
      cfg,
      {
        grant_type: "refresh_token",
        client_id: cfg.clientId,
        refresh_token: tokens.refreshToken,
        scope: cfg.scopes.join(" "),
      },
      deps,
    );
  } catch (err) {
    if (err instanceof OutlookError && err.status === 401) throw new OutlookError(401, "the Outlook sign-in expired; run \"vic outlook login\" again");
    throw err;
  }
  const next = tokenFromResponse(data, tokens.refreshToken, (deps.now ?? Date.now)());
  saveOutlookTokens(cfg, next, deps);
  return next;
}

async function freshTokens(cfg: OutlookConfig, deps: OutlookDeps = {}, forceRefresh = false): Promise<OutlookTokens> {
  const tokens = loadOutlookTokens(cfg, deps);
  if (!tokens) throw new OutlookError(401, "Outlook is not signed in; run \"vic outlook login\"");
  const now = (deps.now ?? Date.now)();
  return forceRefresh || tokens.expiresAt <= now + 60_000 ? refreshOutlookTokens(cfg, tokens, deps) : tokens;
}

function graphUrl(cfg: OutlookConfig, path: string, query?: Record<string, string>): string {
  const url = new URL(`${cfg.graphBase}${path.startsWith("/") ? path : `/${path}`}`);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  return url.toString();
}

async function graphCall(
  cfg: OutlookConfig,
  path: string,
  init: RequestInit = {},
  query?: Record<string, string>,
  deps: OutlookDeps = {},
): Promise<Response> {
  let tokens = await freshTokens(cfg, deps);
  const send = (access: string) =>
    withTimeout(cfg, deps, (signal) =>
      (deps.fetch ?? fetch)(graphUrl(cfg, path, query), {
        ...init,
        headers: {
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers as Record<string, string> | undefined),
          authorization: `Bearer ${access}`,
          prefer: 'outlook.timezone="UTC"',
        },
        signal,
        redirect: "error",
      }),
    );
  let res: Response;
  try {
    res = await send(tokens.accessToken);
  } catch (err) {
    if (err instanceof OutlookError) throw err;
    throw new OutlookError(502, `cannot reach Microsoft Graph: ${(err as Error).message}`);
  }
  if (res.status === 401) {
    await res.body?.cancel().catch(() => {});
    tokens = await refreshOutlookTokens(cfg, tokens, deps);
    try {
      res = await send(tokens.accessToken);
    } catch (err) {
      if (err instanceof OutlookError) throw err;
      throw new OutlookError(502, `cannot reach Microsoft Graph: ${(err as Error).message}`);
    }
  }
  if (!res.ok) {
    const raw = await boundedText(res, 128 * 1024);
    let data: MicrosoftErrorBody | null = null;
    try {
      data = raw ? (JSON.parse(raw) as MicrosoftErrorBody) : null;
    } catch {}
    const detail =
      data && typeof data.error === "object" && data.error && typeof (data.error as Record<string, unknown>).message === "string"
        ? String((data.error as Record<string, unknown>).message)
        : microsoftError(data, raw, res.status).message;
    throw new OutlookError(res.status === 401 ? 401 : 502, `Microsoft Graph: ${detail.slice(0, 400)}`);
  }
  return res;
}

async function graphJson<T>(cfg: OutlookConfig, path: string, init: RequestInit = {}, query?: Record<string, string>, deps: OutlookDeps = {}): Promise<T> {
  const res = await graphCall(cfg, path, init, query, deps);
  const raw = await boundedText(res);
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new OutlookError(502, "Microsoft Graph returned malformed JSON");
  }
}

type GraphAddress = { emailAddress?: { name?: unknown; address?: unknown } };

function address(value: GraphAddress | undefined): string | null {
  const email = value?.emailAddress;
  if (!email || typeof email.address !== "string" || !email.address) return null;
  return typeof email.name === "string" && email.name ? `${email.name} <${email.address}>` : email.address;
}

function addresses(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((item) => (address(item as GraphAddress) ? [address(item as GraphAddress)!] : [])) : [];
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function numBool(value: unknown): boolean {
  return value === true;
}

function numInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

interface GraphMessage {
  id?: unknown;
  parentFolderId?: unknown;
  subject?: unknown;
  from?: GraphAddress;
  toRecipients?: unknown;
  ccRecipients?: unknown;
  receivedDateTime?: unknown;
  isRead?: unknown;
  hasAttachments?: unknown;
  bodyPreview?: unknown;
  webLink?: unknown;
  body?: { content?: unknown; contentType?: unknown };
}

function message(raw: GraphMessage, detail = false): OutlookMail | OutlookMailDetail {
  const base: OutlookMail = {
    id: str(raw.id) ?? "",
    subject: str(raw.subject) ?? "(no subject)",
    from: address(raw.from),
    to: addresses(raw.toRecipients),
    receivedAt: str(raw.receivedDateTime),
    isRead: numBool(raw.isRead),
    hasAttachments: numBool(raw.hasAttachments),
    preview: (str(raw.bodyPreview) ?? "").slice(0, 500),
    webLink: str(raw.webLink),
  };
  if (!detail) return base;
  const content = str(raw.body?.content) ?? "";
  const plain = raw.body?.contentType === "html" ? htmlToText(content) : content;
  const body = clip(plain);
  return { ...base, cc: addresses(raw.ccRecipients), body: body.text, bodyTruncated: body.truncated };
}

const GRAPH_ID = /^[A-Za-z0-9+/=_-]{1,4096}$/;

function graphId(value: string, label: string): string {
  const id = value.trim();
  if (!GRAPH_ID.test(id)) throw new OutlookError(400, `${label} looks invalid`);
  return id;
}

function mailIds(values: string[]): string[] {
  if (!Array.isArray(values) || !values.length) throw new OutlookError(400, "at least one message id is required");
  const ids = [...new Set(values.map((value) => graphId(value, "message id")))];
  if (ids.length > OUTLOOK.maxBatchItems) throw new OutlookError(400, `at most ${OUTLOOK.maxBatchItems} messages can be changed at once`);
  return ids;
}

interface GraphFolder {
  id?: unknown;
  displayName?: unknown;
  parentFolderId?: unknown;
  wellKnownName?: unknown;
  childFolderCount?: unknown;
  totalItemCount?: unknown;
  unreadItemCount?: unknown;
}

function folder(raw: GraphFolder): OutlookMailFolder {
  return {
    id: str(raw.id) ?? "",
    displayName: str(raw.displayName) ?? "(unnamed folder)",
    parentFolderId: str(raw.parentFolderId),
    wellKnownName: str(raw.wellKnownName),
    childFolderCount: numInt(raw.childFolderCount),
    totalItemCount: numInt(raw.totalItemCount),
    unreadItemCount: numInt(raw.unreadItemCount),
  };
}

export async function outlookAccount(cfg: OutlookConfig, deps: OutlookDeps = {}): Promise<OutlookAccount> {
  const raw = await graphJson<Record<string, unknown>>(cfg, "/me", {}, undefined, deps);
  return {
    displayName: str(raw.displayName),
    mail: str(raw.mail),
    userPrincipalName: str(raw.userPrincipalName),
    id: str(raw.id) ?? "",
  };
}

export async function listOutlookMail(
  cfg: OutlookConfig,
  opts: { limit?: number; unread?: boolean; folder?: string } = {},
  deps: OutlookDeps = {},
): Promise<OutlookMail[]> {
  const limit = Math.max(1, Math.min(50, Number.isInteger(opts.limit) ? opts.limit! : 20));
  const folderId = opts.folder ? graphId(opts.folder, "folder id") : "inbox";
  const query: Record<string, string> = {
    $top: String(limit),
    $orderby: "receivedDateTime desc",
    $select: "id,subject,from,toRecipients,receivedDateTime,isRead,hasAttachments,bodyPreview,webLink",
  };
  if (opts.unread) query.$filter = "isRead eq false";
  const data = await graphJson<{ value?: GraphMessage[] }>(cfg, `/me/mailFolders/${encodeURIComponent(folderId)}/messages`, {}, query, deps);
  return (data.value ?? []).flatMap((m) => {
    const row = message(m) as OutlookMail;
    return row.id ? [row] : [];
  });
}

function searchPhrase(raw: string): string {
  const query = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!query) throw new OutlookError(400, "a search query is required");
  if (query.length > OUTLOOK.maxSearchChars) throw new OutlookError(400, `a search query is limited to ${OUTLOOK.maxSearchChars} characters`);
  return `"${query.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * KQL-style mailbox search. Search results cannot be combined with $orderby, so Graph's default
 * sent-date order is preserved. A folder narrows the endpoint; otherwise the search covers the
 * whole mailbox.
 */
export async function searchOutlookMail(
  cfg: OutlookConfig,
  opts: { query: string; folder?: string; limit?: number },
  deps: OutlookDeps = {},
): Promise<OutlookMail[]> {
  const query = searchPhrase(opts.query);
  const folderId = opts.folder ? graphId(opts.folder, "folder id") : null;
  const limit = Math.max(1, Math.min(50, Number.isInteger(opts.limit) ? opts.limit! : 20));
  const data = await graphJson<{ value?: GraphMessage[] }>(
    cfg,
    folderId ? `/me/mailFolders/${encodeURIComponent(folderId)}/messages` : "/me/messages",
    {},
    {
      $search: query,
      $top: String(limit),
      $select: "id,subject,from,toRecipients,receivedDateTime,isRead,hasAttachments,bodyPreview,webLink",
    },
    deps,
  );
  return (data.value ?? []).flatMap((m) => {
    const row = message(m) as OutlookMail;
    return row.id ? [row] : [];
  });
}

export async function listOutlookMailFolders(
  cfg: OutlookConfig,
  opts: { under?: string; limit?: number } = {},
  deps: OutlookDeps = {},
): Promise<OutlookMailFolder[]> {
  const parent = opts.under ? graphId(opts.under, "folder id") : null;
  const limit = Math.max(1, Math.min(OUTLOOK.maxFolders, Number.isInteger(opts.limit) ? opts.limit! : OUTLOOK.maxFolders));
  const data = await graphJson<{ value?: GraphFolder[] }>(
    cfg,
    parent ? `/me/mailFolders/${encodeURIComponent(parent)}/childFolders` : "/me/mailFolders",
    {},
    {
      $top: String(limit),
      $select: "id,displayName,parentFolderId,wellKnownName,childFolderCount,totalItemCount,unreadItemCount",
    },
    deps,
  );
  return (data.value ?? []).flatMap((item) => {
    const row = folder(item);
    return row.id ? [row] : [];
  });
}

export async function readOutlookMail(cfg: OutlookConfig, id: string, deps: OutlookDeps = {}): Promise<OutlookMailDetail> {
  id = graphId(id, "message id");
  const raw = await graphJson<GraphMessage>(
    cfg,
    `/me/messages/${encodeURIComponent(id)}`,
    {},
    { $select: "id,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,hasAttachments,bodyPreview,body,webLink" },
    deps,
  );
  return message(raw, true) as OutlookMailDetail;
}

export type OutlookMailChangeAction = "read" | "unread" | "move" | "archive";

export interface OutlookMailChangeResult {
  id: string;
  ok: boolean;
  isRead?: boolean;
  folderId?: string | null;
  error?: string;
}

export interface OutlookMailChangeBatch {
  action: OutlookMailChangeAction;
  completed: number;
  failed: number;
  results: OutlookMailChangeResult[];
}

async function changeBatch(
  action: OutlookMailChangeAction,
  values: string[],
  change: (id: string) => Promise<Omit<OutlookMailChangeResult, "id" | "ok">>,
): Promise<OutlookMailChangeBatch> {
  const ids = mailIds(values);
  const results: OutlookMailChangeResult[] = [];
  for (const id of ids) {
    try {
      results.push({ id, ok: true, ...(await change(id)) });
    } catch (err) {
      results.push({ id, ok: false, error: safeOutlookError(err) });
    }
  }
  const completed = results.filter((result) => result.ok).length;
  return { action, completed, failed: results.length - completed, results };
}

export async function setOutlookMailRead(
  cfg: OutlookConfig,
  ids: string[],
  read: boolean,
  deps: OutlookDeps = {},
): Promise<OutlookMailChangeBatch> {
  return changeBatch(read ? "read" : "unread", ids, async (id) => {
    const raw = await graphJson<GraphMessage>(
      cfg,
      `/me/messages/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify({ isRead: read }) },
      undefined,
      deps,
    );
    return { isRead: typeof raw.isRead === "boolean" ? raw.isRead : read };
  });
}

async function moveMessages(
  cfg: OutlookConfig,
  ids: string[],
  destinationId: string,
  action: "move" | "archive",
  deps: OutlookDeps,
): Promise<OutlookMailChangeBatch> {
  const destination = graphId(destinationId, "destination folder id");
  return changeBatch(action, ids, async (id) => {
    const raw = await graphJson<GraphMessage>(
      cfg,
      `/me/messages/${encodeURIComponent(id)}/move`,
      { method: "POST", body: JSON.stringify({ destinationId: destination }) },
      undefined,
      deps,
    );
    return { folderId: str(raw.parentFolderId) ?? destination };
  });
}

export async function moveOutlookMail(
  cfg: OutlookConfig,
  ids: string[],
  destinationId: string,
  deps: OutlookDeps = {},
): Promise<OutlookMailChangeBatch> {
  return moveMessages(cfg, ids, destinationId, "move", deps);
}

/** Archive is a move to the well-known archive folder; it does not permanently delete mail. */
export async function archiveOutlookMail(cfg: OutlookConfig, ids: string[], deps: OutlookDeps = {}): Promise<OutlookMailChangeBatch> {
  return moveMessages(cfg, ids, "archive", "archive", deps);
}

export interface SendMailInput {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function recipients(values: string[], label: string): string[] {
  const clean = values.map((v) => v.trim()).filter(Boolean);
  if (!clean.length) throw new OutlookError(400, `at least one ${label} recipient is required`);
  if (clean.length > OUTLOOK.maxRecipients) throw new OutlookError(400, `at most ${OUTLOOK.maxRecipients} ${label} recipients are allowed`);
  for (const value of clean) if (value.length > 320 || !EMAIL.test(value)) throw new OutlookError(400, `invalid ${label} email address: ${value}`);
  return clean;
}

export async function sendOutlookMail(cfg: OutlookConfig, input: SendMailInput, deps: OutlookDeps = {}): Promise<{ sent: true; to: string[]; cc: string[]; subject: string }> {
  const to = recipients(input.to, "To");
  const cc = (input.cc ?? []).length ? recipients(input.cc ?? [], "Cc") : [];
  const subject = input.subject.trim().slice(0, OUTLOOK.maxSubjectChars);
  if (!subject) throw new OutlookError(400, "a subject is required");
  const body = clip(input.body.replace(/\r\n/g, "\n"), OUTLOOK.maxMessageChars).text;
  if (!body.trim()) throw new OutlookError(400, "a message body is required");
  const payload = {
    message: {
      subject,
      body: { contentType: "Text", content: body },
      toRecipients: to.map((addressValue) => ({ emailAddress: { address: addressValue } })),
      ...(cc.length ? { ccRecipients: cc.map((addressValue) => ({ emailAddress: { address: addressValue } })) } : {}),
    },
    saveToSentItems: true,
  };
  await graphCall(cfg, "/me/sendMail", { method: "POST", body: JSON.stringify(payload) }, undefined, deps);
  return { sent: true, to, cc, subject };
}

interface GraphEvent {
  id?: unknown;
  subject?: unknown;
  start?: { dateTime?: unknown; timeZone?: unknown };
  end?: { dateTime?: unknown; timeZone?: unknown };
  location?: { displayName?: unknown };
  organizer?: GraphAddress;
  isAllDay?: unknown;
  webLink?: unknown;
  onlineMeeting?: { joinUrl?: unknown };
}

function calendarEvent(raw: GraphEvent): OutlookEvent {
  return {
    id: str(raw.id) ?? "",
    subject: str(raw.subject) ?? "(no subject)",
    start: str(raw.start?.dateTime),
    end: str(raw.end?.dateTime),
    timeZone: str(raw.start?.timeZone),
    location: str(raw.location?.displayName),
    organizer: address(raw.organizer),
    isAllDay: numBool(raw.isAllDay),
    webLink: str(raw.webLink),
    onlineMeeting: str(raw.onlineMeeting?.joinUrl),
  };
}

const EVENT_SELECT = "id,subject,start,end,location,organizer,isAllDay,webLink,onlineMeeting";

export async function listOutlookCalendar(
  cfg: OutlookConfig,
  opts: { from?: string; to?: string; limit?: number } = {},
  deps: OutlookDeps = {},
): Promise<OutlookEvent[]> {
  const now = (deps.now ?? Date.now)();
  const start = opts.from ? new Date(opts.from) : new Date(now);
  const end = opts.to ? new Date(opts.to) : new Date(now + 7 * 24 * 60 * 60_000);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) throw new OutlookError(400, "from and to must be ISO dates");
  if (end.getTime() <= start.getTime()) throw new OutlookError(400, "to must be after from");
  const limit = Math.max(1, Math.min(50, Number.isInteger(opts.limit) ? opts.limit! : 20));
  const data = await graphJson<{ value?: GraphEvent[] }>(
    cfg,
    "/me/calendarView",
    {},
    {
      startDateTime: start.toISOString(),
      endDateTime: end.toISOString(),
      $top: String(limit),
      $orderby: "start/dateTime",
      $select: EVENT_SELECT,
    },
    deps,
  );
  return (data.value ?? []).flatMap((e) => {
    const event = calendarEvent(e);
    return event.id ? [event] : [];
  });
}

export interface CreateEventInput {
  subject: string;
  start: string;
  end: string;
  body?: string;
  location?: string;
  attendees?: string[];
}

function eventTime(value: string, label: string): { dateTime: string; timeZone: "UTC" } {
  const text = value.trim();
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(text)) {
    throw new OutlookError(400, `${label} must include a UTC offset or Z, for example 2026-12-03T09:00:00+08:00`);
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new OutlookError(400, `${label} must be an ISO date with a time zone, for example 2026-12-03T09:00:00+08:00`);
  return { dateTime: new Date(ms).toISOString().slice(0, 19), timeZone: "UTC" };
}

export async function createOutlookEvent(cfg: OutlookConfig, input: CreateEventInput, deps: OutlookDeps = {}): Promise<OutlookEvent> {
  const subject = input.subject.trim().slice(0, OUTLOOK.maxSubjectChars);
  if (!subject) throw new OutlookError(400, "an event subject is required");
  const start = eventTime(input.start, "start");
  const end = eventTime(input.end, "end");
  if (Date.parse(`${end.dateTime}Z`) <= Date.parse(`${start.dateTime}Z`)) throw new OutlookError(400, "end must be after start");
  const attendees = input.attendees?.length ? recipients(input.attendees, "attendee") : [];
  const payload: Record<string, unknown> = {
    subject,
    start,
    end,
    ...(input.body?.trim() ? { body: { contentType: "Text", content: input.body.trim().slice(0, 100_000) } } : {}),
    ...(input.location?.trim() ? { location: { displayName: input.location.trim().slice(0, 500) } } : {}),
    ...(attendees.length ? { attendees: attendees.map((value) => ({ emailAddress: { address: value }, type: "required" })) } : {}),
  };
  const raw = await graphJson<GraphEvent>(cfg, "/me/events", { method: "POST", body: JSON.stringify(payload) }, undefined, deps);
  return calendarEvent(raw);
}

/** Redact credentials that a low-level fetch error might include. */
export function safeOutlookError(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\b(?:Bearer\s+)?[A-Za-z0-9_-]{40,}\b/g, "[redacted token]").slice(0, 800);
}
