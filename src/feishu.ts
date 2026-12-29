import { createHash, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { bus } from "./bus";
import { connectorDir, connectorInstalled, ensureConnectorDir, readJson, secretBox, setConnectorInstalled, writeJson } from "./connector-store";
import { publicBaseUrl, publicUrlView, setPublicUrl } from "./public-url";
import type { Actor } from "./engine/tasks";
import { intakeMessage } from "./engine/intake";
import { settleScanLink, startScanLink, type LinkOffer } from "./link-session";
import { db } from "./store";

/**
 * The Feishu (Lark) connector.
 *
 * Feishu is a webhook channel, not a poller: Feishu calls the daemon when a message arrives, so the
 * inbound side is a route and the module only has to verify, parse and answer. Outbound is the open
 * platform's message API with a tenant token.
 *
 * Two decisions worth stating:
 *
 * 1. Nothing is trusted because it arrived. A payload must carry the verification token the person
 *    configured, and encrypted events are decrypted with the key they configured first. Without one
 *    of those two, the route refuses every event instead of accepting unauthenticated chat.
 * 2. Only bound people are served. Binding happens once, by scanning an authorization QR, which
 *    yields their open_id; a stranger who finds the webhook URL can make Feishu call it but cannot
 *    start a task.
 */

const DEFAULT_BASE = "https://open.feishu.cn";
const TIMEOUT_MS = 12_000;

export interface FeishuUser {
  openId: string;
  name: string;
  boundAt: number;
}

interface FeishuStored {
  version: 1;
  appId: string | null;
  appSecret: string | null;
  verificationToken: string | null;
  encryptKey: string | null;
  bot: { name: string; openId: string } | null;
  users: FeishuUser[];
}

const EMPTY: FeishuStored = { version: 1, appId: null, appSecret: null, verificationToken: null, encryptKey: null, bot: null, users: [] };

export class FeishuError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const dir = (): string => connectorDir("feishu", "VICBOT_FEISHU_DIR");
const configPath = (): string => join(dir(), "config.json");
const box = () => secretBox(dir());

function stored(): FeishuStored {
  const raw = readJson<Partial<FeishuStored>>(configPath(), {});
  return { ...EMPTY, ...raw, users: Array.isArray(raw.users) ? raw.users : [] };
}

function save(next: FeishuStored): void {
  ensureConnectorDir(dir());
  writeJson(configPath(), next);
}

function base(): string {
  return (process.env.VICBOT_FEISHU_BASE?.trim() || DEFAULT_BASE).replace(/\/$/, "");
}

/** The address Feishu calls back on. A webhook only works if this is reachable from the internet. */
export function feishuCallbackBase(): string {
  return publicBaseUrl();
}

/** Saves the address Feishu calls back on; see public-url.ts for why loopback is refused. */
export function saveFeishuPublicUrl(url: string | null): { publicUrl: string; reach: string; pinnedByEnv: boolean } {
  setPublicUrl(url);
  return publicUrlView();
}

export function feishuWebhookUrl(): string {
  return `${feishuCallbackBase()}/v1/feishu/event`;
}

export function feishuOauthRedirect(): string {
  return `${feishuCallbackBase()}/v1/feishu/oauth/callback`;
}

/* ── app credentials ────────────────────────────────────────────────────── */

export function feishuInstalled(): boolean {
  return connectorInstalled(dir(), feishuLegacyConfigured());
}

/** A deployment that already had app credentials in the environment keeps working after the plugin. */
function feishuLegacyConfigured(): boolean {
  return !!process.env.VICBOT_FEISHU_APP_ID?.trim() && !!process.env.VICBOT_FEISHU_APP_SECRET?.trim();
}

export function setFeishuInstalled(installed: boolean): void {
  setConnectorInstalled(dir(), installed);
}

function app(): { appId: string; appSecret: string } {
  const row = stored();
  if (row.appId && row.appSecret) {
    try {
      return { appId: row.appId, appSecret: box().open(row.appSecret) };
    } catch (error) {
      throw new FeishuError((error as Error).message, 500);
    }
  }
  const appId = process.env.VICBOT_FEISHU_APP_ID?.trim();
  const appSecret = process.env.VICBOT_FEISHU_APP_SECRET?.trim();
  if (appId && appSecret) return { appId, appSecret };
  throw new FeishuError("Feishu needs an app id and app secret from the open platform first", 409);
}

export function feishuConfigured(): boolean {
  const row = stored();
  return !!((row.appId && row.appSecret) || (process.env.VICBOT_FEISHU_APP_ID?.trim() && process.env.VICBOT_FEISHU_APP_SECRET?.trim()));
}

/* ── API client ─────────────────────────────────────────────────────────── */

let token: { value: string; expiresAt: number } | null = null;

async function call(method: string, path: string, options: { token?: string; body?: unknown } = {}): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(`${base()}${path}`, {
      method,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new FeishuError(`cannot reach Feishu: ${(error as Error).message}`, 502);
  }
  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new FeishuError(`Feishu returned an unreadable answer (HTTP ${res.status})`, 502);
  }
  // Feishu answers 200 with a non-zero code for most failures.
  if (!res.ok || (typeof data.code === "number" && data.code !== 0)) {
    const message = typeof data.msg === "string" ? data.msg : res.statusText;
    throw new FeishuError(`Feishu: ${message || "request failed"}`, res.status >= 500 ? 502 : 400);
  }
  return data;
}

async function tenantToken(): Promise<string> {
  if (token && token.expiresAt > Date.now() + 60_000) return token.value;
  const { appId, appSecret } = app();
  const data = await call("POST", "/open-apis/auth/v3/tenant_access_token/internal", { body: { app_id: appId, app_secret: appSecret } });
  const value = typeof data.tenant_access_token === "string" ? data.tenant_access_token : "";
  if (!value) throw new FeishuError("Feishu returned no tenant token", 502);
  const expire = typeof data.expire === "number" ? data.expire : 7200;
  token = { value, expiresAt: Date.now() + Math.max(60, expire - 120) * 1000 };
  return value;
}

async function appAccessToken(): Promise<string> {
  const { appId, appSecret } = app();
  const data = await call("POST", "/open-apis/auth/v3/app_access_token/internal", { body: { app_id: appId, app_secret: appSecret } });
  const value = typeof data.app_access_token === "string" ? data.app_access_token : "";
  if (!value) throw new FeishuError("Feishu returned no app token", 502);
  return value;
}

export async function feishuBot(): Promise<{ name: string; openId: string }> {
  const data = await call("GET", "/open-apis/bot/v3/info", { token: await tenantToken() });
  const bot = (data.bot ?? {}) as Record<string, unknown>;
  const openId = typeof bot.open_id === "string" ? bot.open_id : "";
  const name = typeof bot.app_name === "string" ? bot.app_name : "Feishu bot";
  if (!openId) throw new FeishuError("Feishu returned no bot identity; check that the app has the bot capability enabled", 400);
  return { name, openId };
}

/** Splits on the platform's 150 KB text ceiling; the practical limit is much smaller. */
export function splitFeishuText(text: string, max = 8_000): string[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  const out: string[] = [];
  let rest = clean;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const at = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" "));
    const cut = at > max * 0.5 ? at : max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

export async function feishuSend(openId: string, text: string): Promise<number> {
  const parts = splitFeishuText(text);
  if (!parts.length) return 0;
  const token = await tenantToken();
  let sent = 0;
  for (const part of parts) {
    await call("POST", "/open-apis/im/v1/messages?receive_id_type=open_id", {
      token,
      body: { receive_id: openId, msg_type: "text", content: JSON.stringify({ text: part }) },
    });
    sent += 1;
  }
  return sent;
}

/* ── connecting an account by scanning ──────────────────────────────────── */

/** A scan is only useful while its state nonce is fresh; the OAuth code itself expires in minutes. */
const pendingScan = new Map<string, { expiresAt: number; sessionId: string }>();

export async function startFeishuScan(): Promise<LinkOffer> {
  if (!feishuInstalled()) throw new FeishuError("install the Feishu plugin first", 409);
  const { appId } = app();
  const state = randomBytes(12).toString("hex");
  const url = new URL(`${base()}/open-apis/authen/v1/authorize`);
  url.searchParams.set("app_id", appId);
  url.searchParams.set("redirect_uri", feishuOauthRedirect());
  url.searchParams.set("state", state);
  const offer = await startScanLink({
    provider: "feishu",
    url: url.toString(),
    instruction: "Scan with Feishu to approve access for this host.",
    ttlMs: 5 * 60_000,
  });
  pendingScan.set(state, { expiresAt: Date.now() + 5 * 60_000, sessionId: offer.id });
  return offer;
}

/**
 * The redirect Feishu lands on after the scan. It exchanges the code for the person's identity and
 * binds their open_id, which is all a reply needs.
 */
export async function handleFeishuOauth(code: string, state: string): Promise<{ openId: string; name: string }> {
  const entry = pendingScan.get(state);
  if (!entry || entry.expiresAt <= Date.now()) throw new FeishuError("this sign-in has expired; scan again", 400);
  pendingScan.delete(state);
  const data = await call("POST", "/open-apis/authen/v1/oidc/access_token", {
    token: await appAccessToken(),
    body: { grant_type: "authorization_code", code },
  });
  const payload = (data.data ?? {}) as Record<string, unknown>;
  const openId = typeof payload.open_id === "string" ? payload.open_id : "";
  if (!openId) throw new FeishuError("Feishu approved the sign-in but returned no open id; scan again", 502);
  const name = [payload.name, payload.en_name].find((value): value is string => typeof value === "string" && !!value.trim()) ?? openId.slice(0, 12);
  bindUser({ openId, name: name.trim(), boundAt: Date.now() });
  settleScanLink(entry.sessionId, { state: "done", value: { openId, name: name.trim() } });
  return { openId, name: name.trim() };
}

function bindUser(user: FeishuUser): void {
  const row = stored();
  const users = row.users.filter((existing) => existing.openId !== user.openId);
  users.push(user);
  save({ ...row, users });
}

export function unbindFeishuUser(openId: string): void {
  const row = stored();
  save({ ...row, users: row.users.filter((user) => user.openId !== openId) });
}

/** Exchanges an authorization code outside a scan session, for the CLI and tests. */
export async function bindFeishuByCode(code: string): Promise<FeishuUser> {
  const data = await call("POST", "/open-apis/authen/v1/oidc/access_token", {
    token: await appAccessToken(),
    body: { grant_type: "authorization_code", code },
  });
  const payload = (data.data ?? {}) as Record<string, unknown>;
  const openId = typeof payload.open_id === "string" ? payload.open_id : "";
  if (!openId) throw new FeishuError("Feishu returned no open id for that code", 400);
  const name = typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : openId.slice(0, 12);
  const user = { openId, name, boundAt: Date.now() };
  bindUser(user);
  return user;
}

/* ── saving credentials ─────────────────────────────────────────────────── */

export async function saveFeishuApp(input: { appId: string; appSecret: string; verificationToken?: string; encryptKey?: string }): Promise<{ name: string; openId: string }> {
  const appId = input.appId.trim();
  const appSecret = input.appSecret.trim();
  if (!/^cli_[A-Za-z0-9]+$/.test(appId)) throw new FeishuError("a Feishu app id looks like cli_a1b2c3d4e5f6g7h8");
  if (appSecret.length < 8) throw new FeishuError("the Feishu app secret looks too short");
  const seals = box();
  const previous = stored();
  // Write first so the probe below uses the new credentials through the normal path, then roll back
  // if Feishu rejects them: a bad app id must not leave the connector unusable.
  save({
    ...previous,
    appId,
    appSecret: seals.seal(appSecret),
    verificationToken: input.verificationToken?.trim() ? seals.seal(input.verificationToken.trim()) : previous.verificationToken,
    encryptKey: input.encryptKey?.trim() ? seals.seal(input.encryptKey.trim()) : previous.encryptKey,
  });
  token = null;
  try {
    const bot = await feishuBot();
    const row = stored();
    save({ ...row, bot });
    return bot;
  } catch (error) {
    save(previous);
    token = null;
    throw error;
  }
}

function verificationSecrets(): { token: string | null; encryptKey: string | null } {
  const row = stored();
  const seals = box();
  return {
    token: row.verificationToken ? seals.open(row.verificationToken) : (process.env.VICBOT_FEISHU_VERIFICATION_TOKEN?.trim() || null),
    encryptKey: row.encryptKey ? seals.open(row.encryptKey) : (process.env.VICBOT_FEISHU_ENCRYPT_KEY?.trim() || null),
  };
}

function matches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Feishu encrypts event bodies with AES-256-CBC: the key is sha256(encrypt key), the IV is its head. */
export function decryptFeishuEvent(encrypt: string, encryptKey: string): unknown {
  const raw = Buffer.from(encrypt, "base64");
  if (raw.length < 32) throw new FeishuError("the encrypted event is too short", 400);
  const key = createHash("sha256").update(encryptKey).digest();
  const decipher = createDecipheriv("aes-256-cbc", key, raw.subarray(0, 16));
  const out = Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString("utf8");
  return JSON.parse(out) as unknown;
}

/* ── inbound events ─────────────────────────────────────────────────────── */

export interface FeishuInbound {
  openId: string;
  name: string;
  text: string;
  chatId: string;
}

/**
 * Verifies and parses one event.
 *
 * Returns the challenge for Feishu's URL check, a message for the bridge, or null for events that
 * carry nothing to answer (read receipts, card callbacks, the person's own edits).
 */
export async function readFeishuEvent(body: unknown): Promise<{ challenge?: string; message?: FeishuInbound }> {
  const { token: expectedToken, encryptKey } = verificationSecrets();
  if (!expectedToken && !encryptKey) {
    throw new FeishuError("set the verification token or the encrypt key before accepting Feishu events", 403);
  }
  let payload = body;
  if (payload && typeof payload === "object" && typeof (payload as Record<string, unknown>).encrypt === "string") {
    if (!encryptKey) throw new FeishuError("this event is encrypted; add the encrypt key first", 403);
    payload = decryptFeishuEvent((payload as Record<string, string>).encrypt!, encryptKey);
  }
  if (!payload || typeof payload !== "object") throw new FeishuError("the event body is empty", 400);
  const row = payload as Record<string, unknown>;
  if (typeof row.challenge === "string") {
    const given = typeof row.token === "string" ? row.token : "";
    if (expectedToken && given && !matches(given, expectedToken)) throw new FeishuError("the event token does not match", 403);
    return { challenge: row.challenge };
  }
  const header = (row.header ?? {}) as Record<string, unknown>;
  const given = typeof header.token === "string" ? header.token : typeof row.token === "string" ? row.token : "";
  if (expectedToken && !given) throw new FeishuError("this event carries no verification token", 403);
  if (expectedToken && given && !matches(given, expectedToken)) throw new FeishuError("the event token does not match", 403);
  const eventType = typeof header.event_type === "string" ? header.event_type : typeof row.type === "string" ? row.type : "";
  if (eventType !== "im.message.receive_v1") return {};
  const event = (row.event ?? {}) as Record<string, unknown>;
  const message = (event.message ?? {}) as Record<string, unknown>;
  const sender = (event.sender ?? {}) as Record<string, unknown>;
  const senderId = (sender.sender_id ?? {}) as Record<string, unknown>;
  const openId = typeof senderId.open_id === "string" ? senderId.open_id : "";
  const chatId = typeof message.chat_id === "string" ? message.chat_id : "";
  const messageType = typeof message.message_type === "string" ? message.message_type : "";
  if (!openId || messageType !== "text") return {};
  let text = "";
  try {
    const content = JSON.parse(String(message.content ?? "{}")) as { text?: unknown };
    text = typeof content.text === "string" ? content.text : "";
  } catch {
    return {};
  }
  // Mentions arrive as "@_user_1" placeholders; a leading /command stays intact after stripping them.
  text = text.replace(/@_user_\d+/g, " ").replace(/[ \t]{2,}/g, " ").trim();
  if (!text) return {};
  const bound = stored().users.find((user) => user.openId === openId);
  if (!bound) throw new FeishuError("this Feishu account is not bound to VicBot yet", 403);
  return { message: { openId, name: bound.name, text, chatId } };
}

/* ── the bridge ─────────────────────────────────────────────────────────── */

const CHAT_MESSAGE = 8_000;

const actorFor = (openId: string): Actor => ({ device: `feishu:${openId}`, scope: "standard" });

/** root task → the open_id that asked for it, so a report goes back to its author. */
const rootUser = new Map<string, string>();

function rootOf(taskId: string): string | null {
  const task = db().task(taskId);
  return task?.rootId ?? null;
}

/** Answers one inbound message. Kept separate from the route so it can be driven by a test. */
export async function handleFeishuMessage(inbound: FeishuInbound, send: (openId: string, text: string) => Promise<unknown> = feishuSend): Promise<void> {
  const text = inbound.text.trim().slice(0, CHAT_MESSAGE);
  if (!text) return;
  if (/^\/(?:unbind|disconnect)$/i.test(text)) {
    unbindFeishuUser(inbound.openId);
    await send(inbound.openId, "This Feishu account is no longer connected.");
    return;
  }
  if (/^\/(?:ping|status)$/i.test(text)) {
    await send(inbound.openId, `VicBot is connected as ${inbound.name}.`);
    return;
  }
  try {
    const result = await intakeMessage(text, {}, actorFor(inbound.openId));
    if (!result.task) {
      await send(inbound.openId, "That message did not start a task.");
      return;
    }
    rootUser.set(result.task.rootId, inbound.openId);
    await send(inbound.openId, `#${result.task.id} ${result.task.title}\nWorking — I'll report here.`);
  } catch (error) {
    await send(inbound.openId, (error as Error).message);
  }
}

let forwarding: (() => void) | null = null;

/** Reports and open cards for a conversation are forwarded to the person who started it. */
export function attachFeishuForwarding(): () => void {
  forwarding?.();
  const off = bus.on((message) => {
    if (message.type === "thread" && message.row.author === "host" && message.row.delivery === "sent" && message.row.kind === "report" && message.row.taskId) {
      const root = rootOf(message.row.taskId);
      const openId = root ? rootUser.get(root) : undefined;
      if (openId) void feishuSend(openId, message.row.text).catch(() => {});
      return;
    }
    if (message.type === "card" && message.card.status === "open" && message.card.taskId) {
      const root = rootOf(message.card.taskId);
      const openId = root ? rootUser.get(root) : undefined;
      if (openId) void feishuSend(openId, [message.card.title, message.card.body.trim()].filter(Boolean).join("\n\n")).catch(() => {});
    }
  });
  forwarding = off;
  return off;
}

/* ── plugin surface ─────────────────────────────────────────────────────── */

export interface FeishuView {
  installed: boolean;
  configured: boolean;
  bot: { name: string; openId: string } | null;
  users: { openId: string; name: string; boundAt: number }[];
  webhookUrl: string;
  redirectUrl: string;
  /** The origin those two URLs are built from, and how far Feishu can reach it. */
  publicUrl: string;
  reach: "public" | "private" | "loopback";
  pinnedByEnv: boolean;
  verification: "token" | "encrypted" | null;
  problem: string | null;
}

export function feishuView(): FeishuView {
  const row = stored();
  let problem: string | null = null;
  let verification: "token" | "encrypted" | null = null;
  try {
    const secrets = verificationSecrets();
    verification = secrets.encryptKey ? "encrypted" : secrets.token ? "token" : null;
    if (!verification) problem = "Feishu will not be accepted until a verification token or encrypt key is saved.";
  } catch (error) {
    problem = (error as Error).message;
  }
  return {
    installed: feishuInstalled(),
    configured: feishuConfigured(),
    bot: row.bot,
    users: row.users.map((user) => ({ openId: user.openId, name: user.name, boundAt: user.boundAt })),
    webhookUrl: feishuWebhookUrl(),
    redirectUrl: feishuOauthRedirect(),
    ...publicUrlView(),
    verification,
    problem,
  };
}

/** Called when the plugin is installed: bind the bus once, and stop when it is removed. */
export function feishuRuntime(): { start(): void; stop(): void; setInstalled(installed: boolean): void } {
  return {
    start(): void {
      if (feishuInstalled()) attachFeishuForwarding();
    },
    stop(): void {
      forwarding?.();
      forwarding = null;
    },
    setInstalled(installed: boolean): void {
      setFeishuInstalled(installed);
      if (!installed) {
        forwarding?.();
        forwarding = null;
        pendingScan.clear();
      } else {
        attachFeishuForwarding();
      }
    },
  };
}

/** One runtime per process: installation and the boot hook both drive the same bus binding. */
export const feishuPlugin = feishuRuntime();
