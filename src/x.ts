import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { connectorDir, connectorInstalled, ensureConnectorDir, readJson, secretBox, setConnectorInstalled, writeJson } from "./connector-store";
import { publicBaseUrl, publicUrlView, setPublicUrl } from "./public-url";
import { settleScanLink, startScanLink, type LinkOffer } from "./link-session";

/**
 * The X (Twitter) connector.
 *
 * X has no bot channel and no webhook a self-hosted daemon can rely on, so this plugin is honest
 * about what it is: an authorized account the daemon can post from and read. Authorization is OAuth
 * 2.0 with PKCE, which needs no client secret and no callback the person has to type — they scan the
 * consent URL, approve on the phone, and X redirects to this host.
 *
 * What it will not do: mentions, DMs or a filtered stream. Those require a paid API tier, and
 * pretending otherwise would produce a plugin that looks connected and silently sees nothing.
 */

const DEFAULT_AUTHORIZE = "https://twitter.com/i/oauth2/authorize";
const DEFAULT_TOKEN = "https://api.twitter.com/2/oauth2/token";
const DEFAULT_API = "https://api.twitter.com/2";
const SCOPES = ["tweet.read", "tweet.write", "users.read", "offline.access"];
const TIMEOUT_MS = 12_000;

export interface XUser {
  id: string;
  username: string;
  name: string;
}

interface XStored {
  version: 1;
  clientId: string | null;
  clientSecret: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number;
  user: XUser | null;
}

const EMPTY: XStored = { version: 1, clientId: null, clientSecret: null, accessToken: null, refreshToken: null, expiresAt: 0, user: null };

export class XError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const dir = (): string => connectorDir("x", "VICBOT_X_DIR");
const configPath = (): string => join(dir(), "config.json");
const box = () => secretBox(dir());

function stored(): XStored {
  return { ...EMPTY, ...readJson<Partial<XStored>>(configPath(), {}) };
}

function save(next: XStored): void {
  ensureConnectorDir(dir());
  writeJson(configPath(), next);
}

const apiBase = (): string => (process.env.VICBOT_X_API?.trim() || DEFAULT_API).replace(/\/$/, "");
const tokenUrl = (): string => process.env.VICBOT_X_TOKEN_URL?.trim() || DEFAULT_TOKEN;
const authorizeUrl = (): string => process.env.VICBOT_X_AUTHORIZE_URL?.trim() || DEFAULT_AUTHORIZE;

export function xCallbackUrl(): string {
  return `${publicBaseUrl()}/v1/x/oauth/callback`;
}

/**
 * Saves the address X calls back on. X refuses a plain-http redirect URI, so this one insists on
 * https rather than letting the person register a callback X will reject at authorisation time.
 */
export function saveXPublicUrl(url: string | null): { publicUrl: string; reach: string; pinnedByEnv: boolean } {
  setPublicUrl(url, { https: true });
  return publicUrlView();
}

export function xInstalled(): boolean {
  return connectorInstalled(dir(), !!process.env.VICBOT_X_CLIENT_ID?.trim());
}

export function setXInstalled(installed: boolean): void {
  setConnectorInstalled(dir(), installed);
}

export function xConfigured(): boolean {
  return !!(stored().clientId || process.env.VICBOT_X_CLIENT_ID?.trim());
}

function client(): { id: string; secret: string | null } {
  const row = stored();
  const seals = box();
  const id = row.clientId || process.env.VICBOT_X_CLIENT_ID?.trim() || "";
  if (!id) throw new XError("X needs an OAuth 2.0 client id from the developer portal first", 409);
  let secret: string | null = null;
  if (row.clientSecret) {
    try {
      secret = seals.open(row.clientSecret);
    } catch (error) {
      throw new XError((error as Error).message, 500);
    }
  } else if (process.env.VICBOT_X_CLIENT_SECRET?.trim()) {
    secret = process.env.VICBOT_X_CLIENT_SECRET.trim();
  }
  return { id, secret };
}

async function call(path: string, init: RequestInit): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(path.startsWith("http") ? path : `${apiBase()}${path}`, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    throw new XError(`cannot reach X: ${(error as Error).message}`, 502);
  }
  const raw = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    throw new XError(`X returned an unreadable answer (HTTP ${res.status})`, 502);
  }
  if (!res.ok) {
    const detail = (data.detail ?? data.title ?? data.error_description ?? data.error ?? res.statusText) as string;
    // 401/403 from X is usually a tier or scope problem; say so rather than implying a bug.
    const hint = res.status === 403 ? " (the app may not have write access on this API tier)" : res.status === 429 ? " (rate limited)" : "";
    throw new XError(`X: ${typeof detail === "string" ? detail : "request failed"}${hint}`, res.status === 429 ? 429 : res.status === 401 || res.status === 403 ? 403 : 502);
  }
  return data;
}

function form(values: Record<string, string>): { body: string; headers: Record<string, string> } {
  return {
    body: new URLSearchParams(values).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  };
}

async function exchange(values: Record<string, string>): Promise<void> {
  const { id, secret } = client();
  const payload = { ...values, client_id: id };
  const request = form(payload);
  const headers = { ...request.headers, ...(secret ? { authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}` } : {}) };
  const data = await call(tokenUrl(), { method: "POST", headers, body: request.body });
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token : "";
  if (!accessToken) throw new XError("X approved the sign-in but returned no access token", 502);
  const seals = box();
  const row = stored();
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 7200;
  save({
    ...row,
    accessToken: seals.seal(accessToken),
    refreshToken: refreshToken ? seals.seal(refreshToken) : row.refreshToken,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
  });
}

/** A stored token is refreshed when it is close to expiring; a failed refresh drops the account. */
async function accessToken(): Promise<string> {
  const row = stored();
  if (!row.accessToken) throw new XError("X is not connected; scan the authorization code first", 409);
  const seals = box();
  if (row.expiresAt > Date.now() + 60_000) return seals.open(row.accessToken);
  if (!row.refreshToken) throw new XError("the X sign-in has expired; connect again", 401);
  try {
    await exchange({ grant_type: "refresh_token", refresh_token: seals.open(row.refreshToken) });
  } catch (error) {
    save({ ...stored(), accessToken: null, refreshToken: null, expiresAt: 0 });
    throw new XError(`the X sign-in expired; connect again (${(error as Error).message})`, 401);
  }
  const next = stored();
  if (!next.accessToken) throw new XError("the X sign-in expired; connect again", 401);
  return box().open(next.accessToken);
}

export function xConnected(): boolean {
  const row = stored();
  return !!row.accessToken && !!row.user;
}

export function xUser(): XUser | null {
  return stored().user ?? null;
}

/* ── connecting by scanning ─────────────────────────────────────────────── */

/** state → the PKCE verifier that must accompany the callback's code. */
const pending = new Map<string, { verifier: string; sessionId: string; expiresAt: number }>();

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url").slice(0, 96);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export async function startXScan(): Promise<LinkOffer> {
  if (!xInstalled()) throw new XError("install the X plugin first", 409);
  const { id } = client();
  const { verifier, challenge } = pkce();
  const state = randomBytes(12).toString("hex");
  const url = new URL(authorizeUrl());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", id);
  url.searchParams.set("redirect_uri", xCallbackUrl());
  url.searchParams.set("scope", SCOPES.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  const offer = await startScanLink({
    provider: "x",
    url: url.toString(),
    instruction: "Scan with X, then approve access for this host.",
    ttlMs: 5 * 60_000,
  });
  pending.set(state, { verifier, sessionId: offer.id, expiresAt: Date.now() + 5 * 60_000 });
  return offer;
}

/** The redirect X lands on after the scan: exchange the code, then read the account it belongs to. */
export async function handleXCallback(code: string, state: string): Promise<XUser> {
  const entry = pending.get(state);
  if (!entry || entry.expiresAt <= Date.now()) throw new XError("this sign-in has expired; scan again", 400);
  pending.delete(state);
  await exchange({ grant_type: "authorization_code", code, redirect_uri: xCallbackUrl(), code_verifier: entry.verifier });
  let user: XUser;
  try {
    user = await fetchMe();
  } catch (error) {
    // The exchange succeeded but the token cannot read the account: that is a scope or app-permission
    // problem, and saying so is more useful than echoing "Unauthorized".
    throw new XError(`the X sign-in did not grant access to the account (${(error as Error).message}); check that users.read is enabled`, 401);
  }
  save({ ...stored(), user });
  settleScanLink(entry.sessionId, { state: "done", value: user });
  return user;
}

export async function saveXClient(input: { clientId: string; clientSecret?: string }): Promise<{ callbackUrl: string }> {
  const clientId = input.clientId.trim();
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(clientId)) throw new XError("that does not look like an X OAuth 2.0 client id");
  const seals = box();
  save({
    ...stored(),
    clientId,
    clientSecret: input.clientSecret?.trim() ? seals.seal(input.clientSecret.trim()) : stored().clientSecret,
  });
  return { callbackUrl: xCallbackUrl() };
}

/* ── using the account ──────────────────────────────────────────────────── */

async function fetchMe(): Promise<XUser> {
  const data = await call(`/users/me?user.fields=username,name`, { headers: { authorization: `Bearer ${await accessToken()}` } });
  const row = (data.data ?? {}) as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id : "";
  const username = typeof row.username === "string" ? row.username : "";
  if (!id || !username) throw new XError("X returned no account for this sign-in", 502);
  return { id, username, name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : username };
}

/** Posts one message. X counts characters by weight, so the caller's text is not re-wrapped here. */
export async function xPost(text: string): Promise<{ id: string; url: string }> {
  const body = text.trim();
  if (!body) throw new XError("a post needs text");
  if (body.length > 25_000) throw new XError("that post is longer than X accepts");
  const data = await call("/tweets", {
    method: "POST",
    headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" },
    body: JSON.stringify({ text: body }),
  });
  const row = (data.data ?? {}) as Record<string, unknown>;
  const id = typeof row.id === "string" ? row.id : "";
  if (!id) throw new XError("X accepted the request but returned no post id", 502);
  const user = stored().user;
  return { id, url: user ? `https://x.com/${user.username}/status/${id}` : `https://x.com/i/web/status/${id}` };
}

export async function xTimeline(limit = 10): Promise<{ id: string; text: string; createdAt: string; url: string }[]> {
  const row = stored();
  if (!row.user) throw new XError("X is not connected", 409);
  const count = Math.max(1, Math.min(50, Math.floor(limit)));
  const data = await call(`/users/${row.user.id}/tweets?max_results=${count}&exclude=retweets,replies`, {
    headers: { authorization: `Bearer ${await accessToken()}` },
  });
  const rows = Array.isArray(data.data) ? (data.data as Record<string, unknown>[]) : [];
  return rows.map((post) => ({
    id: String(post.id ?? ""),
    text: String(post.text ?? ""),
    createdAt: String(post.created_at ?? ""),
    url: `https://x.com/${row.user!.username}/status/${String(post.id ?? "")}`,
  }));
}

export function disconnectX(): void {
  const row = stored();
  save({ ...row, accessToken: null, refreshToken: null, expiresAt: 0, user: null });
}

/* ── plugin surface ─────────────────────────────────────────────────────── */

export interface XView {
  installed: boolean;
  configured: boolean;
  connected: boolean;
  user: XUser | null;
  callbackUrl: string;
  /** The origin the callback is built from, and how far a provider's server can reach it. */
  publicUrl: string;
  reach: "public" | "private" | "loopback";
  pinnedByEnv: boolean;
  scopes: string[];
  problem: string | null;
}

export function xView(): XView {
  const row = stored();
  let problem: string | null = null;
  try {
    if (!xConfigured()) problem = "Set an OAuth 2.0 client id, then connect the account by scanning.";
    else if (!row.accessToken) problem = "Approved client, no account connected yet.";
  } catch (error) {
    problem = (error as Error).message;
  }
  return {
    installed: xInstalled(),
    configured: xConfigured(),
    connected: xConnected(),
    user: row.user,
    callbackUrl: xCallbackUrl(),
    ...publicUrlView(),
    scopes: [...SCOPES],
    problem,
  };
}
