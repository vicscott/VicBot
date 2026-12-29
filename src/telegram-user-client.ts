import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { connectorDir, ensureConnectorDir, readJson, secretBox, writeJson } from "./connector-store";
import { removeTelegramUserSources } from "./telegram-source";

/**
 * The personal Telegram account path, using Telegram's own MTProto API.
 *
 * The person creates an application at my.telegram.org, saves its api_id/api_hash locally, and
 * authorises a **new** session by scanning a QR with the official Telegram app. VicBot never asks for
 * a phone number, a login code or a password in chat, never reads a `tdata` directory, and never
 * imports an existing session. A 2FA password, when the account requires one, is entered only in the
 * local plugin form and is used once; it is not persisted.
 *
 * The MTProto library is loaded only when this account path is used, so the ordinary bot bridge and
 * public-channel reader stay independent of it.
 */

const dir = (): string => connectorDir("telegram", "VICBOT_TELEGRAM_DIR");
const accountPath = (): string => join(dir(), "account.json");

interface StoredAccount {
  version: 1;
  apiId: number | null;
  /** Sealed by the connector key; never returned by the API. */
  apiHash: string | null;
  /** Sealed string session for this dedicated account connection. */
  session: string | null;
  account: { id: string; name: string; username: string | null } | null;
}

function stored(): StoredAccount {
  return { version: 1, apiId: null, apiHash: null, session: null, account: null, ...readJson<Partial<StoredAccount>>(accountPath(), {}) };
}

function saveStored(next: StoredAccount): void {
  ensureConnectorDir(dir());
  writeJson(accountPath(), next);
}

function box() {
  return secretBox(dir());
}

function openSecret(value: string | null): string | null {
  if (!value) return null;
  try {
    return box().open(value);
  } catch {
    return null;
  }
}

function sealSecret(value: string): string {
  return box().seal(value);
}

export interface TelegramUserAccountView {
  configured: boolean;
  authorized: boolean;
  account: { id: string; name: string; username: string | null } | null;
  problem: string | null;
}

export function userAccountView(): TelegramUserAccountView {
  const row = stored();
  const configured = typeof row.apiId === "number" && row.apiId > 0 && !!row.apiHash;
  const session = openSecret(row.session);
  const authorized = configured && !!session;
  return {
    configured,
    authorized,
    account: authorized ? row.account : null,
    problem: !configured
      ? "Save an api_id and api_hash from my.telegram.org first."
      : !authorized
        ? "Authorise a new read-only session by scanning the QR with your official Telegram app."
        : !row.account
          ? "The stored session has no account metadata; disconnect and authorise again."
          : null,
  };
}

function credentials(): { apiId: number; apiHash: string } {
  const row = stored();
  const apiHash = openSecret(row.apiHash);
  if (typeof row.apiId !== "number" || row.apiId <= 0 || !apiHash) throw new Error("save the api_id and api_hash from my.telegram.org first");
  return { apiId: row.apiId, apiHash };
}

/** A changed application id must not silently keep a session issued under another application. */
export function saveUserAppCredentials(apiIdRaw: unknown, apiHashRaw: unknown): TelegramUserAccountView {
  const apiId = typeof apiIdRaw === "number" ? apiIdRaw : Number(apiIdRaw);
  const apiHash = typeof apiHashRaw === "string" ? apiHashRaw.trim() : "";
  if (!Number.isInteger(apiId) || apiId <= 0 || apiId > 2_147_483_647) throw new Error("api_id must be a positive integer from my.telegram.org");
  if (!/^[a-f0-9]{32}$/i.test(apiHash)) throw new Error("api_hash must be the 32-character value from my.telegram.org");
  const row = stored();
  if (login) throw new Error("cancel the pending Telegram login before changing application credentials");
  if (row.session) throw new Error("disconnect the current account before changing its application credentials");
  saveStored({ ...row, apiId, apiHash: sealSecret(apiHash) });
  return userAccountView();
}

/** A dialog is readable only when it is a channel or group; a user private chat is never a source. */
export function isReadableUserDialog(dialog: { isChannel?: boolean; isGroup?: boolean }): boolean {
  return dialog.isChannel === true || dialog.isGroup === true;
}

/**
 * GramJS marks peer type into the stable id (channels -100…, chats -…, users positive). A bare
 * entity.id is not enough: the same number can exist as different peer types.
 */
export async function stableDialogPeerId(client: { getPeerId?: (entity: unknown, addMark?: boolean) => Promise<string> }, entity: unknown): Promise<string> {
  if (!client.getPeerId) throw new Error("the installed Telegram client cannot provide a stable peer id");
  const id = await client.getPeerId(entity, true);
  if (!/^-?\d{1,20}$/.test(id)) throw new Error("Telegram returned an unusable peer id");
  return id;
}

export interface TelegramDialogsView {
  dialogs: {
    id: string;
    title: string;
    username: string | null;
    type: "channel" | "group";
    selected: boolean;
  }[];
  note: string;
}

interface ClientLike {
  connect(): Promise<unknown>;
  disconnect(): Promise<unknown>;
  getMe?(): Promise<unknown>;
  getDialogs(params?: Record<string, unknown>): Promise<unknown[]>;
  getMessages(entity: unknown, params?: Record<string, unknown>): Promise<unknown[]>;
  getPeerId?(entity: unknown, addMark?: boolean): Promise<string>;
  logOut?(): Promise<unknown>;
  session?: { save(): string };
  signInUserWithQrCode?(credentials: { apiId: number; apiHash: string }, params: Record<string, unknown>): Promise<unknown>;
}

async function loadTelegram(): Promise<{ TelegramClient: new (session: unknown, apiId: number, apiHash: string, options?: Record<string, unknown>) => ClientLike; StringSession: new (value?: string) => unknown }> {
  const [{ TelegramClient }, { StringSession }] = await Promise.all([import("telegram"), import("telegram/sessions/index.js")]);
  return { TelegramClient: TelegramClient as unknown as new (session: unknown, apiId: number, apiHash: string, options?: Record<string, unknown>) => ClientLike, StringSession: StringSession as unknown as new (value?: string) => unknown };
}

async function makeClient(session = ""): Promise<ClientLike> {
  const creds = credentials();
  const { TelegramClient, StringSession } = await loadTelegram();
  const client = new TelegramClient(new StringSession(session), creds.apiId, creds.apiHash, {
    connectionRetries: 2,
    useWSS: true,
    deviceModel: "VicBot",
    appVersion: "1.5",
    langCode: "en",
  });
  await client.connect();
  return client;
}

async function qrDataUrl(link: string): Promise<string> {
  const QRCode = (await import("qrcode")).default;
  return QRCode.toDataURL(link, { width: 280, margin: 2, errorCorrectionLevel: "M" });
}

export type UserLoginPhase = "pending" | "qr" | "password" | "done" | "error" | "cancelled";

export interface UserLoginStatus {
  id: string;
  phase: UserLoginPhase;
  url: string | null;
  qr: string | null;
  expiresAt: number | null;
  instruction: string | null;
  hint: string | null;
  error: string | null;
  account: { id: string; name: string; username: string | null } | null;
}

interface LoginState extends UserLoginStatus {
  client: ClientLike;
  passwordResolver: ((password: string) => void) | null;
  startedAt: number;
}

let login: LoginState | null = null;

function statusOf(state: LoginState): UserLoginStatus {
  return {
    id: state.id,
    phase: state.phase,
    url: state.phase === "qr" ? state.url : null,
    qr: state.phase === "qr" ? state.qr : null,
    expiresAt: state.expiresAt,
    instruction: state.phase === "qr" ? "Scan with the official Telegram app: Settings → Devices → Scan QR. This creates a new read-only session for VicBot." : null,
    hint: state.hint,
    error: state.error,
    account: state.account,
  };
}

function accountFromUser(user: unknown): { id: string; name: string; username: string | null } | null {
  if (!user || typeof user !== "object") return null;
  const value = user as { id?: unknown; firstName?: unknown; lastName?: unknown; username?: unknown };
  if (value.id === undefined || value.id === null) return null;
  const name = [value.firstName, value.lastName].filter((part): part is string => typeof part === "string" && !!part.trim()).join(" ") || (typeof value.username === "string" ? value.username : "Telegram account");
  return { id: String(value.id), name, username: typeof value.username === "string" ? value.username : null };
}

/**
 * Start a fresh QR authorisation. The previous pending attempt, if any, is cancelled first; no
 * existing login or session is reused.
 */
export async function startUserLogin(): Promise<UserLoginStatus> {
  credentials();
  if (login) await cancelUserLogin();
  const client = await makeClient();
  const state: LoginState = {
    id: randomUUID(),
    phase: "pending",
    url: null,
    qr: null,
    expiresAt: null,
    instruction: null,
    hint: null,
    error: null,
    account: null,
    client,
    passwordResolver: null,
    startedAt: Date.now(),
  };
  login = state;
  let ready: ((status: UserLoginStatus) => void) | null = null;
  const firstQr = new Promise<UserLoginStatus>((resolve) => {
    ready = resolve;
  });
  const creds = credentials();
  const onError = async (err: Error): Promise<boolean> => {
    state.phase = "error";
    state.error = err.message.slice(0, 500);
    ready?.(statusOf(state));
    ready = null;
    return true;
  };
  const qrCode = async ({ token, expires }: { token: Buffer; expires: number }): Promise<void> => {
    const link = `tg://login?token=${Buffer.from(token).toString("base64url")}`;
    state.phase = "qr";
    state.url = link;
    state.qr = await qrDataUrl(link);
    state.expiresAt = expires > 1_000_000_000_000 ? expires : expires * 1000;
    state.error = null;
    ready?.(statusOf(state));
    ready = null;
  };
  const password = async (hint?: string): Promise<string> => {
    state.phase = "password";
    state.hint = hint?.slice(0, 200) ?? null;
    state.url = null;
    state.qr = null;
    ready?.(statusOf(state));
    ready = null;
    return new Promise<string>((resolve) => {
      state.passwordResolver = resolve;
    });
  };
  if (!client.signInUserWithQrCode) throw new Error("the installed MTProto client cannot start a QR login");
  void client
    .signInUserWithQrCode(creds, { qrCode, password, onError })
    .then(async (user) => {
      const session = client.session?.save();
      if (!session) throw new Error("Telegram did not return a session");
      const account = accountFromUser(user);
      const row = stored();
      saveStored({ ...row, session: sealSecret(session), account });
      state.phase = "done";
      state.account = account;
      state.qr = null;
      state.url = null;
      state.error = null;
      await client.disconnect().catch(() => undefined);
    })
    .catch((error: unknown) => {
      state.phase = "error";
      state.error = (error as Error).message.slice(0, 500);
    })
    .finally(() => {
      void client.disconnect().catch(() => undefined);
    });
  // The QR callback is the first proof this attempt reached Telegram. It can take a few seconds.
  return Promise.race([
    firstQr,
    new Promise<UserLoginStatus>((resolve) => setTimeout(() => resolve(statusOf(state)), 15_000)),
  ]);
}

export function pollUserLogin(id: string): UserLoginStatus {
  if (!login || login.id !== id) throw new Error("this login attempt is no longer open; start a new QR");
  return statusOf(login);
}

/** The 2FA password is used once in memory; it is never written to a file, a log or a Telegram chat. */
export function submitUserPassword(id: string, password: string): UserLoginStatus {
  const state = login;
  if (!state || state.id !== id) throw new Error("this login attempt is no longer open");
  if (state.phase !== "password" || !state.passwordResolver) throw new Error("this login is not waiting for a password");
  const value = password;
  if (!value.trim()) throw new Error("the 2FA password cannot be empty");
  if (value.length > 512) throw new Error("the 2FA password is too long");
  const resolve = state.passwordResolver;
  state.passwordResolver = null;
  state.phase = "pending";
  state.hint = null;
  resolve(value);
  return statusOf(state);
}

export async function cancelUserLogin(): Promise<void> {
  const state = login;
  if (!state) return;
  if (state.passwordResolver) {
    state.passwordResolver("");
    state.passwordResolver = null;
  }
  await state.client.disconnect().catch(() => undefined);
  state.phase = "cancelled";
  state.qr = null;
  state.url = null;
  login = null;
}

export async function listUserDialogs(): Promise<TelegramDialogsView> {
  const row = stored();
  const session = openSecret(row.session);
  if (!session) throw new Error("connect your Telegram account first");
  const client = await makeClient(session);
  try {
    const dialogs = (await client.getDialogs({ limit: 200 })) as {
      isChannel?: boolean;
      isGroup?: boolean;
      title?: string;
      name?: string;
      entity?: { id?: unknown; username?: unknown };
    }[];
    const selected = new Set(
      (await import("./telegram-source")).listTelegramSources({ includePersonal: true }).filter((source) => source.kind === "user-read" && source.peerId).map((source) => source.peerId),
    );
    const seen = new Set<string>();
    const out: TelegramDialogsView["dialogs"] = [];
    for (const dialog of dialogs) {
      if (!isReadableUserDialog(dialog) || !dialog.entity) continue;
      let key: string;
      try {
        key = await stableDialogPeerId(client, dialog.entity);
      } catch {
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: key,
        title: (dialog.title || dialog.name || `dialog ${key}`).slice(0, 200),
        username: typeof dialog.entity?.username === "string" ? dialog.entity.username : null,
        type: dialog.isChannel ? "channel" : "group",
        selected: selected.has(key),
      });
    }
    out.sort((a, b) => a.title.localeCompare(b.title));
    return { dialogs: out, note: "Only channels and groups your account already follows are listed. Selecting one is the only way VicBot reads it." };
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}

export interface UserDialogRead {
  dialogId: string;
  title: string;
  posts: { postId: string; text: string; publishedAt: number | null }[];
}

/** Read the selected dialog, and only that dialog, through the authorised session. */
export async function readUserSelectedDialog(peerId: string, limit = 80): Promise<UserDialogRead> {
  const row = stored();
  const session = openSecret(row.session);
  if (!session) throw new Error("connect your Telegram account first");
  const client = await makeClient(session);
  try {
    const dialogs = (await client.getDialogs({ limit: 500 })) as {
      isChannel?: boolean;
      isGroup?: boolean;
      title?: string;
      name?: string;
      entity?: { id?: unknown; username?: unknown };
    }[];
    // Only a channel/group that is currently in this account's own list can be read. The marked,
    // type-aware peer id prevents a same-number user private chat from ever matching a channel.
    let matched: { entity: unknown; title: string } | null = null;
    for (const dialog of dialogs) {
      if (!isReadableUserDialog(dialog) || !dialog.entity) continue;
      let key: string;
      try {
        key = await stableDialogPeerId(client, dialog.entity);
      } catch {
        continue;
      }
      if (key === peerId) {
        matched = { entity: dialog.entity, title: (dialog.title || dialog.name || "").slice(0, 200) };
        break;
      }
    }
    if (!matched) throw new Error("the selected dialog is no longer in this account's chat list, or it is not a channel/group");
    const entity = matched.entity;
    const messages = (await client.getMessages(entity, { limit: Math.max(1, Math.min(200, limit)) })) as {
      id?: unknown;
      message?: unknown;
      date?: unknown;
    }[];
    const posts = messages
      .filter((message) => typeof message.message === "string" && message.message.trim().length > 0)
      .map((message) => ({
        postId: message.id === undefined || message.id === null ? "" : String(message.id),
        text: String(message.message).slice(0, 20_000),
        publishedAt: typeof message.date === "number" && Number.isFinite(message.date) ? message.date * 1000 : null,
      }))
      .filter((post) => !!post.postId)
      .slice(0, 200);
    return { dialogId: peerId, title: matched.title, posts };
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}

/** Revoke the local session when Telegram answers; if revocation fails, delete it locally anyway. */
export async function disconnectUserAccount(): Promise<TelegramUserAccountView> {
  await cancelUserLogin();
  const row = stored();
  const session = openSecret(row.session);
  if (session) {
    try {
      const client = await makeClient(session);
      try {
        await client.logOut?.();
      } finally {
        await client.disconnect().catch(() => undefined);
      }
    } catch {
      // An expired session is still a credential on this disk; removing it below is the useful part.
    }
  }
  saveStored({ ...row, session: null, account: null });
  removeTelegramUserSources();
  return userAccountView();
}
