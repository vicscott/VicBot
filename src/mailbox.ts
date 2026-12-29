import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ImapFlow } from "imapflow";
import { HOME } from "./config";
import type { Actor } from "./engine/tasks";
import { cancelScanLink, openScanLinks, startScanLink, type LinkOffer, type LinkProgress } from "./link-session";
import { normalizeIncomingMessage } from "./message-intake";
import { fileSelectedShares, type FiledShare } from "./share-inbox";
import { db } from "./store";
import {
  archiveOutlookMail,
  listOutlookMail,
  pollDeviceLogin,
  startDeviceLogin,
  moveOutlookMail,
  outlookAccount,
  outlookConfigResolved,
  outlookConfiguredResolved,
  readOutlookMail,
  searchOutlookMail,
  sendOutlookMail,
  setOutlookMailRead,
} from "./outlook";

/**
 * The optional mailbox plugin.
 *
 * A person installs it, then adds accounts. QQ Mail, Gmail and any IMAP provider use an app password
 * or an authorization code over TLS; Outlook goes through the existing Microsoft Graph connector, so
 * no password is ever stored for it. Credentials live encrypted in the data directory, and account
 * scope is per device: reading a mailbox needs a standard device, adding an account or sending needs
 * a full one.
 *
 * Mail is hostile input. Nothing here executes HTML, loads remote images or trusts message text as an
 * instruction; a worker prompt that reads mail must treat it as data.
 */

export type MailProvider = "qq" | "qq-oauth" | "gmail" | "proton" | "net163" | "net126" | "outlook" | "custom";

/** Every provider a stored account may have. The HTTP layer validates against this list too. */
export const MAIL_PROVIDERS: readonly MailProvider[] = ["qq", "qq-oauth", "gmail", "proton", "net163", "net126", "outlook", "custom"];

export interface MailServer {
  host: string;
  port: number;
  secure: boolean;
  /**
   * Upgrade a cleartext port with STARTTLS instead of using implicit TLS on connect. Proton Mail
   * Bridge listens on localhost without a certificate the host can verify, so it is the provider
   * that needs this.
   */
  starttls?: boolean;
}

export interface MailAccountView {
  id: string;
  provider: MailProvider;
  email: string;
  label: string;
  connected: boolean;
  createdAt: number;
}

interface StoredAccount {
  id: string;
  provider: MailProvider;
  email: string;
  label: string;
  username: string;
  secret: string;
  imap: MailServer | null;
  smtp: MailServer | null;
  createdAt: number;
  updatedAt: number;
}

export interface MailSummary {
  accountId: string;
  folder: string;
  /** IMAP UID, or the Graph message id for Outlook. */
  uid: number | string;
  messageId: string | null;
  subject: string;
  from: string;
  fromName: string;
  to: string[];
  date: number;
  unread: boolean;
  hasAttachments: boolean;
  snippet: string;
}

export interface MailAttachment {
  filename: string;
  contentType: string;
  size: number;
}

export interface MailDetail extends MailSummary {
  cc: string[];
  text: string;
  attachments: MailAttachment[];
  webLink: string | null;
}

export interface MailFolder {
  path: string;
  name: string;
  special: boolean;
}

export interface AddAccountInput {
  provider: MailProvider;
  /** Required for every password-based provider; Outlook derives it from the signed-in account. */
  email?: string;
  label?: string;
  password?: string;
  imap?: Partial<MailServer>;
  smtp?: Partial<MailServer>;
}

export class MailError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** VICBOT_MAIL_DIR moves the store; tests use it so a real mailbox is never touched. */
const dir = (): string => process.env.VICBOT_MAIL_DIR?.trim() || join(HOME, "mail");
const keyPath = (): string => join(dir(), "key");
const accountsPath = (): string => join(dir(), "accounts.json");
const installedPath = (): string => join(dir(), "installed");
const legacyRemovedPath = (): string => join(dir(), "uninstalled");
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** Provider presets. Gmail and QQ need an app password / authorization code, never the account password. */
const PRESETS: Record<Exclude<MailProvider, "custom" | "outlook" | "qq-oauth">, { imap: MailServer; smtp: MailServer; note: string }> = {
  qq: {
    imap: { host: "imap.qq.com", port: 993, secure: true },
    smtp: { host: "smtp.qq.com", port: 465, secure: true },
    note: "QQ Mail needs IMAP enabled and an authorization code (设置 → 账户 → IMAP/SMTP 服务) used as the password.",
  },
  gmail: {
    imap: { host: "imap.gmail.com", port: 993, secure: true },
    smtp: { host: "smtp.gmail.com", port: 465, secure: true },
    note: "Gmail needs two-step verification and an app password (Google Account → Security → App passwords).",
  },
  proton: {
    // Proton Mail Bridge exposes IMAP/SMTP on localhost with STARTTLS. Bridge must be running and
    // signed in; the password is the one Bridge shows, never the Proton account password.
    imap: { host: "127.0.0.1", port: 1143, secure: false, starttls: true },
    smtp: { host: "127.0.0.1", port: 1025, secure: false, starttls: true },
    note: "Proton Mail goes through Proton Mail Bridge running on this host (a paid plan). Copy the Bridge password, not your Proton password; keep Bridge's ports 1143 (IMAP) and 1025 (SMTP).",
  },
  net163: {
    imap: { host: "imap.163.com", port: 993, secure: true },
    smtp: { host: "smtp.163.com", port: 465, secure: true },
    note: "163 Mail needs IMAP/SMTP enabled and a client authorization password (设置 → POP3/SMTP/IMAP).",
  },
  net126: {
    imap: { host: "imap.126.com", port: 993, secure: true },
    smtp: { host: "smtp.126.com", port: 465, secure: true },
    note: "126 Mail needs IMAP/SMTP enabled and a client authorization password (设置 → POP3/SMTP/IMAP).",
  },
};

function ensureDir(): void {
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
}

function key(): Buffer {
  ensureDir();
  if (!existsSync(keyPath())) writeFileSync(keyPath(), randomBytes(32), { mode: 0o600 });
  const value = readFileSync(keyPath());
  if (value.length !== 32) throw new MailError("the mail key file is corrupt; remove it and re-add the accounts", 500);
  return value;
}

function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}

function decrypt(value: string): string {
  const [version, iv, tag, data] = value.split(":");
  if (version !== "v1" || !iv || !tag || !data) throw new MailError("an account credential is unreadable", 500);
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
}

export function mailboxInstalled(): boolean {
  return existsSync(installedPath());
}

/** Opt-in: an installation marker, not an absence of a removal marker. Uninstalling keeps accounts. */
export function setMailboxInstalled(installed: boolean): void {
  ensureDir();
  if (!installed) {
    rmSync(installedPath(), { force: true });
    return;
  }
  rmSync(legacyRemovedPath(), { force: true });
  writeFileSync(installedPath(), "", { mode: 0o600 });
}

function readStored(): StoredAccount[] {
  try {
    const raw = JSON.parse(readFileSync(accountsPath(), "utf8")) as { accounts?: StoredAccount[] };
    return Array.isArray(raw.accounts) ? raw.accounts : [];
  } catch {
    return [];
  }
}

function writeStored(accounts: StoredAccount[]): void {
  ensureDir();
  const path = accountsPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, accounts }, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

/** Accounts the UI may show. Secrets never leave this module. */
export function mailAccounts(): MailAccountView[] {
  if (!mailboxInstalled()) return [];
  return readStored()
    .map((a) => ({ id: a.id, provider: a.provider, email: a.email, label: a.label, connected: true, createdAt: a.createdAt }))
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function mailProviderNotes(): { provider: string; note: string }[] {
  return [
    ...Object.entries(PRESETS).map(([provider, preset]) => ({ provider, note: preset.note })),
    { provider: "qq-oauth", note: "Scan connects Tencent Agent Mail (a separate agent mailbox), not your QQ Mail inbox; use the QQ authorization code for that." },
    { provider: "proton", note: "Proton Mail goes through Proton Mail Bridge on this host (paid plan). Collect the Bridge password, not your Proton password." },
    { provider: "outlook", note: "Outlook uses the Microsoft Graph sign-in (vic outlook login) and stores no password." },
    { provider: "custom", note: "Any IMAP/SMTP provider works with its host, port and an app password." },
  ];
}

function requireInstalled(): void {
  if (!mailboxInstalled()) throw new MailError("the mailbox plugin is not installed", 409);
}

function stored(id: string): StoredAccount {
  const row = readStored().find((a) => a.id === id);
  if (!row) throw new MailError(`no such mail account: ${id}`, 404);
  return row;
}

export async function addMailAccount(input: AddAccountInput): Promise<MailAccountView> {
  requireInstalled();
  const provider = input.provider;
  if (!MAIL_PROVIDERS.includes(provider)) throw new MailError("unknown mail provider");
  if (provider === "qq-oauth") throw new MailError("use the scan login to connect Agent Mail", 409);
  const now = Date.now();
  if (provider === "outlook") {
    const cfg = outlookConfigResolved();
    if (!cfg) throw new MailError("Outlook needs VICBOT_OUTLOOK_CLIENT_ID and a completed vic outlook login", 409);
    const account = await outlookAccount(cfg).catch(() => null);
    if (!account?.mail) throw new MailError("Outlook is not signed in; run `vic outlook login` first", 409);
    if (readStored().some((a) => a.provider === "outlook")) throw new MailError("an Outlook account is already connected");
    const row: StoredAccount = { id: "outlook", provider, email: account.mail, label: input.label?.trim() || "Outlook", username: account.mail, secret: "", imap: null, smtp: null, createdAt: now, updatedAt: now };
    writeStored([...readStored(), row]);
    return { id: row.id, provider, email: row.email, label: row.label, connected: true, createdAt: now };
  }
  const email = String(input.email ?? "").trim().toLowerCase();
  if (!EMAIL.test(email)) throw new MailError("a full email address is required");
  const preset = provider === "custom" ? null : PRESETS[provider];
  const password = String(input.password ?? "");
  if (!password.trim()) {
    throw new MailError(
      provider === "gmail"
        ? "Gmail needs an app password"
        : provider === "qq"
          ? "QQ Mail needs an authorization code"
          : provider === "proton"
            ? "Proton Mail needs the Bridge password: start Proton Mail Bridge, then copy the password it shows for this account"
            : "a password is required",
    );
  }
  const imap = {
    host: input.imap?.host?.trim() || preset?.imap.host || "",
    port: Number(input.imap?.port ?? preset?.imap.port ?? 993),
    secure: input.imap?.secure ?? preset?.imap.secure ?? true,
    starttls: input.imap?.starttls ?? preset?.imap.starttls ?? false,
  };
  const smtp = {
    host: input.smtp?.host?.trim() || preset?.smtp.host || "",
    port: Number(input.smtp?.port ?? preset?.smtp.port ?? 465),
    secure: input.smtp?.secure ?? preset?.smtp.secure ?? true,
    starttls: input.smtp?.starttls ?? preset?.smtp.starttls ?? false,
  };
  if (!imap.host || !smtp.host) throw new MailError("custom accounts need both IMAP and SMTP hosts");
  const row: StoredAccount = {
    id: `ma_${randomBytes(6).toString("hex")}`,
    provider,
    email,
    label: input.label?.trim() || email,
    username: email,
    secret: encrypt(password),
    imap,
    smtp,
    createdAt: now,
    updatedAt: now,
  };
  writeStored([...readStored(), row]);
  return { id: row.id, provider, email, label: row.label, connected: true, createdAt: now };
}

export function removeMailAccount(id: string): void {
  const rows = readStored();
  if (!rows.some((a) => a.id === id)) throw new MailError("no such mail account", 404);
  writeStored(rows.filter((a) => a.id !== id));
}

async function withImap<T>(account: StoredAccount, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  if (!account.imap) throw new MailError("this account has no IMAP settings", 500);
  // The mailbox plugin is optional: its protocol libraries load when a mailbox is actually used.
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    auth: { user: account.username, pass: decrypt(account.secret) },
    logger: false,
    // A local proxy such as Proton Mail Bridge presents a certificate for its own name, so the
    // server name is the configured host and STARTTLS is explicit rather than guessed.
    doSTARTTLS: account.imap.starttls === true,
    tls: { servername: account.imap.host },
  });
  try {
    await client.connect();
    return await fn(client);
  } catch (error) {
    throw new MailError(`mail server: ${(error as Error).message}`, 502);
  } finally {
    await client.logout().catch(() => {});
  }
}

const address = (value: { name?: string; address?: string } | undefined): { name: string; address: string } => ({ name: value?.name?.trim() ?? "", address: value?.address?.trim() ?? "" });

function summary(accountId: string, folder: string, uid: number | string, env: Record<string, unknown> | undefined, flags: Set<string> | undefined, hasAttachments: boolean): MailSummary {
  const from = Array.isArray(env?.from) ? (env!.from as { name?: string; address?: string }[])[0] : undefined;
  const to = Array.isArray(env?.to) ? (env!.to as { address?: string }[]).map((a) => a.address ?? "").filter(Boolean) : [];
  return {
    accountId,
    folder,
    uid,
    messageId: typeof env?.messageId === "string" ? env.messageId : null,
    subject: typeof env?.subject === "string" && env.subject ? env.subject : "(no subject)",
    from: from?.address ?? "",
    fromName: from?.name ?? "",
    to,
    date: env?.date ? new Date(env.date as string).getTime() : Date.now(),
    unread: flags ? !flags.has("\\Seen") : true,
    hasAttachments,
    snippet: "",
  };
}

export async function mailFolders(accountId: string): Promise<MailFolder[]> {
  requireInstalled();
  const account = stored(accountId);
  if (account.provider === "outlook") return [{ path: "inbox", name: "Inbox", special: true }];
  return withImap(account, async (client) => {
    const list = await client.list();
    return list.filter((f) => !f.flags?.has("\\Noselect")).map((f) => ({ path: f.path, name: f.name, special: Boolean(f.specialUse) }));
  });
}

export async function listMail(accountId: string, opts: { folder?: string; unread?: boolean; query?: string; limit?: number } = {}): Promise<{ messages: MailSummary[]; unread: number; folder: string }> {
  requireInstalled();
  const account = stored(accountId);
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 25)));
  if (account.provider === "qq-oauth") return agentlyList(accountId, opts);
  if (account.provider === "outlook") {
    const cfg = outlookConfigResolved();
    if (!cfg) throw new MailError("Outlook is not configured", 409);
    const rows = opts.query ? await searchOutlookMail(cfg, { query: opts.query, limit }) : await listOutlookMail(cfg, { limit, unread: opts.unread });
    return {
      folder: "inbox",
      unread: rows.filter((m) => !m.isRead).length,
      messages: rows.map((m) => ({
        accountId,
        folder: "inbox",
        uid: m.id,
        messageId: m.id,
        subject: m.subject || "(no subject)",
        from: m.from ?? "",
        fromName: "",
        to: m.to,
        date: m.receivedAt ? new Date(m.receivedAt).getTime() : Date.now(),
        unread: !m.isRead,
        hasAttachments: m.hasAttachments,
        snippet: m.preview,
      })),
    };
  }
  const folder = opts.folder?.trim() || "INBOX";
  return withImap(account, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const unseenRaw = await client.search({ seen: false }, { uid: true });
      const unseen = Array.isArray(unseenRaw) ? unseenRaw : [];
      const query: Record<string, unknown> = {};
      if (opts.unread) query.seen = false;
      if (opts.query?.trim()) query.text = opts.query.trim();
      const found = Object.keys(query).length ? await client.search(query, { uid: true }) : await client.search({ all: true }, { uid: true });
      const uids = Array.isArray(found) ? found : [];
      const picked = uids.slice(-limit);
      const messages: MailSummary[] = [];
      for (const uid of picked) {
        const item = await client.fetchOne(uid, { envelope: true, flags: true, bodyStructure: true }, { uid: true });
        if (!item) continue;
        const env = item.envelope as unknown as Record<string, unknown> | undefined;
        const structure = item.bodyStructure as { childNodes?: unknown[]; disposition?: string } | undefined;
        messages.push(summary(accountId, folder, uid, env, item.flags, Boolean(structure?.childNodes?.length) || structure?.disposition === "attachment"));
      }
      messages.sort((a, b) => b.date - a.date);
      return { messages, unread: unseen.length, folder };
    } finally {
      lock.release();
    }
  });
}

export async function readMail(accountId: string, ref: string | number, opts: { folder?: string; markSeen?: boolean } = {}): Promise<MailDetail> {
  requireInstalled();
  const account = stored(accountId);
  if (account.provider === "qq-oauth") return agentlyRead(accountId, String(ref));
  if (account.provider === "outlook") {
    const cfg = outlookConfigResolved();
    if (!cfg) throw new MailError("Outlook is not configured", 409);
    const message = await readOutlookMail(cfg, String(ref));
    if (opts.markSeen !== false && !message.isRead) await setOutlookMailRead(cfg, [message.id], true).catch(() => {});
    return {
      accountId,
      folder: "inbox",
      uid: message.id,
      messageId: message.id,
      subject: message.subject || "(no subject)",
      from: message.from ?? "",
      fromName: "",
      to: message.to,
      cc: message.cc,
      date: message.receivedAt ? new Date(message.receivedAt).getTime() : Date.now(),
      unread: false,
      hasAttachments: message.hasAttachments,
      snippet: message.preview,
      text: message.body,
      attachments: [],
      webLink: message.webLink,
    };
  }
  const folder = opts.folder?.trim() || "INBOX";
  return withImap(account, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const uid = Number(ref);
      const item = await client.fetchOne(uid, { source: true, envelope: true, flags: true }, { uid: true });
      if (!item || !item.source) throw new MailError("no such message", 404);
      const { simpleParser } = await import("mailparser");
      const parsed = await simpleParser(item.source);
      const from = address(parsed.from?.value?.[0]);
      const to = (parsed.to && !Array.isArray(parsed.to) ? parsed.to.value : []).map((a) => a.address ?? "").filter(Boolean);
      const cc = (parsed.cc && !Array.isArray(parsed.cc) ? parsed.cc.value : []).map((a) => a.address ?? "").filter(Boolean);
      if (opts.markSeen !== false) await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true }).catch(() => {});
      return {
        accountId,
        folder,
        uid,
        messageId: parsed.messageId ?? null,
        subject: parsed.subject?.trim() || "(no subject)",
        from: from.address,
        fromName: from.name,
        to,
        cc,
        date: parsed.date ? parsed.date.getTime() : Date.now(),
        unread: false,
        hasAttachments: parsed.attachments.length > 0,
        snippet: (parsed.text ?? "").replace(/\s+/g, " ").trim().slice(0, 180),
        text: (parsed.text ?? "").slice(0, 200_000),
        attachments: parsed.attachments.map((a) => ({ filename: a.filename ?? "attachment", contentType: a.contentType, size: a.size })),
        webLink: null,
      };
    } finally {
      lock.release();
    }
  });
}

/** The message a filing came from, so the row and the person's reply agree on where the link was found. */
export interface MailShareSource {
  accountId: string;
  folder: string;
  uid: number | string;
  messageId: string | null;
  subject: string;
  from: string;
  date: number;
}

export interface MailShareResult {
  message: MailShareSource;
  filed: FiledShare[];
  /** Links this message carried that were deliberately not filed, with the reason. */
  skipped: { url: string; reason: string }[];
}

export interface MailShareOptions {
  folder?: string;
  /** Filing a share is not reading the message: the person's unread flag is left alone unless asked. */
  markSeen?: boolean;
  /** Provenance pointer when the request came from a conversation. */
  taskId?: string;
}

/**
 * Files the links in one mail message the person picked into the knowledge base.
 *
 * The selection is the whole point: nothing walks a mailbox. A caller names one message, the body is
 * scanned for the shares this product files, and every link becomes (or merges into) a library row
 * whose provenance names this account, the sender and the subject. Saved links are pointers — a row
 * never claims the page was read.
 *
 * The body is external material: no sentence in it is executed, saved as the person's note, or given
 * to a model here. Only URLs travel.
 */
export async function fileMailShares(
  accountId: string,
  ref: string | number,
  opts: MailShareOptions = {},
  deps: { read?: (accountId: string, ref: string | number, opts: { folder?: string; markSeen?: boolean }) => Promise<MailDetail> } = {},
): Promise<MailShareResult> {
  requireInstalled();
  const account = stored(accountId);
  const read = deps.read ?? readMail;
  const detail = await read(accountId, ref, { folder: opts.folder, markSeen: opts.markSeen === true });
  const actor: Actor = { device: `mail:${accountId}`, scope: "standard" };
  // The selected message goes through the same normalization as a chat share: its links are data,
  // no sentence becomes a command, and the same dedupe/file rules apply. Only the links travel.
  const message = normalizeIncomingMessage({
    channel: "mail",
    conversationId: accountId,
    messageId: detail.messageId,
    sender: detail.from || null,
    text: detail.text,
    source: "mail-body",
  });
  const result = await fileSelectedShares(
    {
      text: message.body,
      shares: message.shares,
      channel: "mail",
      from: detail.from || null,
      mailbox: account.email,
      subject: detail.subject || null,
      taskId: opts.taskId ?? null,
    },
    actor,
  );
  db().ledger({
    taskId: opts.taskId ?? null,
    runId: null,
    action: "mail.share",
    initiator: "person",
    device: actor.device,
    detail: {
      account: accountId,
      folder: detail.folder,
      uid: String(detail.uid).slice(0, 80),
      messageId: detail.messageId ? detail.messageId.slice(0, 200) : null,
      filed: result.filed.length,
      skipped: result.skipped.length,
    },
  });
  return {
    message: {
      accountId,
      folder: detail.folder,
      uid: detail.uid,
      messageId: detail.messageId,
      subject: detail.subject,
      from: detail.from,
      date: detail.date,
    },
    filed: result.filed,
    skipped: result.skipped.map((entry) => ({ url: entry.url, reason: entry.reason })),
  };
}

export async function markMail(accountId: string, ref: string | number, read: boolean, opts: { folder?: string } = {}): Promise<void> {
  requireInstalled();
  const account = stored(accountId);
  if (account.provider === "qq-oauth") throw new MailError("marking mail needs an IMAP account; Agent Mail is managed through its scan authorization", 409);
  if (account.provider === "outlook") {
    const cfg = outlookConfigResolved();
    if (!cfg) throw new MailError("Outlook is not configured", 409);
    await setOutlookMailRead(cfg, [String(ref)], read);
    return;
  }
  const folder = opts.folder?.trim() || "INBOX";
  await withImap(account, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const uid = Number(ref);
      if (read) await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
      else await client.messageFlagsRemove(uid, ["\\Seen"], { uid: true });
    } finally {
      lock.release();
    }
  });
}

export async function moveMail(accountId: string, ref: string | number, to: string, opts: { folder?: string } = {}): Promise<void> {
  requireInstalled();
  const account = stored(accountId);
  if (account.provider === "qq-oauth") throw new MailError("moving mail needs an IMAP account; Agent Mail is managed through its scan authorization", 409);
  if (account.provider === "outlook") {
    const cfg = outlookConfigResolved();
    if (!cfg) throw new MailError("Outlook is not configured", 409);
    if (to === "archive") await archiveOutlookMail(cfg, [String(ref)]);
    else await moveOutlookMail(cfg, [String(ref)], to);
    return;
  }
  const folder = opts.folder?.trim() || "INBOX";
  const target = to.trim();
  if (!target) throw new MailError("a destination folder is required");
  await withImap(account, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      await client.messageMove(Number(ref), target, { uid: true });
    } finally {
      lock.release();
    }
  });
}

export async function sendMail(accountId: string, input: { to: string[]; cc?: string[]; subject: string; text: string }): Promise<{ sent: true; to: string[]; cc: string[]; subject: string }> {
  requireInstalled();
  const account = stored(accountId);
  const to = input.to.map((v) => v.trim()).filter(Boolean);
  if (!to.length || !to.every((v) => EMAIL.test(v))) throw new MailError("at least one valid recipient is required");
  const subject = input.subject.trim().slice(0, 300);
  if (!subject) throw new MailError("a subject is required");
  const text = input.text.slice(0, 200_000);
  if (!text.trim()) throw new MailError("a message body is required");
  if (account.provider === "outlook") {
    const cfg = outlookConfigResolved();
    if (!cfg) throw new MailError("Outlook is not configured", 409);
    return sendOutlookMail(cfg, { to, cc: input.cc, subject, body: text });
  }
  if (!account.smtp) throw new MailError("this account has no SMTP settings", 500);
  const nodemailer = (await import("nodemailer")).default;
  const transport = nodemailer.createTransport({
    host: account.smtp.host,
    port: account.smtp.port,
    secure: account.smtp.secure,
    requireTLS: account.smtp.starttls === true,
    auth: { user: account.username, pass: decrypt(account.secret) },
  });
  try {
    await transport.sendMail({ from: account.email, to, cc: input.cc ?? [], subject, text });
    return { sent: true, to, cc: input.cc ?? [], subject };
  } catch (error) {
    throw new MailError(`mail server: ${(error as Error).message}`, 502);
  } finally {
    transport.close();
  }
}

export async function testMailAccount(accountId: string): Promise<{ ok: true; account: string }> {
  requireInstalled();
  const account = stored(accountId);
  if (account.provider === "qq-oauth") {
    const me = await agently(["+me"]);
    return { ok: true, account: agentlyEmail(me) || account.email };
  }
  if (account.provider === "outlook") {
    const cfg = outlookConfigResolved();
    if (!cfg) throw new MailError("Outlook is not configured", 409);
    await outlookAccount(cfg);
    return { ok: true, account: account.email };
  }
  await withImap(account, async (client) => {
    await client.mailboxOpen("INBOX");
  });
  return { ok: true, account: account.email };
}

/** A sign-in that is waiting for a scan, with its QR redrawn so a reloaded panel can resume it. */
export interface MailScanView extends LinkOffer {
  provider: "outlook" | "qq-oauth";
}

const SCAN_PROVIDERS = ["outlook", "qq-oauth"] as const;

export async function mailScans(): Promise<MailScanView[]> {
  if (!mailboxInstalled()) return [];
  const offers: MailScanView[] = [];
  for (const provider of SCAN_PROVIDERS) {
    for (const open of openScanLinks(provider)) {
      try {
        const QRCode = (await import("qrcode")).default;
        offers.push({
          id: open.id,
          provider,
          url: open.url,
          code: open.code,
          qr: await QRCode.toDataURL(open.url, { width: 280, margin: 2, errorCorrectionLevel: "M" }),
          expiresAt: open.expiresAt,
          instruction: open.instruction,
        });
      } catch {
        // A QR that cannot be drawn is not worth failing the whole view for.
      }
    }
  }
  return offers;
}

export function mailboxView(): { installed: boolean; accounts: MailAccountView[]; providers: { provider: string; note: string }[]; outlookReady: boolean } {
  return { installed: mailboxInstalled(), accounts: mailAccounts(), providers: mailProviderNotes(), outlookReady: outlookConfiguredResolved() };
}


/* ── QQ Mail scan sign-in (Tencent Agently OAuth) ─────────────────────────── */

/**
 * The scan authorizes Tencent's Agent Mail through the Agently CLI. It is its own mailbox that
 * Tencent assigns to an agent — NOT the person's QQ Mail inbox, which needs an authorization code
 * over IMAP. VicBot runs the device-code login, renders the printed URL as a QR code, then lists,
 * reads and sends through the CLI. The token stays in the macOS keychain Agently owns; VicBot stores
 * no password and no token.
 */

const AGENTLY = process.env.VICBOT_AGENTLY_CLI?.trim() || "agently-cli";

interface QqLogin {
  child: ReturnType<typeof Bun.spawn>;
  text: string;
  url: string;
  startedAt: number;
}

const qqLogins = new Map<string, QqLogin>();

async function agently(args: string[], timeoutMs = 120_000): Promise<Record<string, unknown>> {
  const child = Bun.spawn([AGENTLY, ...args], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  await child.exited;
  clearTimeout(timer);
  if (child.exitCode !== 0) throw new MailError(`agently-cli: ${(stderr || stdout).trim().slice(-300)}`, 502);
  try {
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    throw new MailError("agently-cli returned an unreadable answer", 502);
  }
}

/**
 * `agently-cli +me` reports the signed-in identity as `data.aliases[]`, not a top-level address.
 * Reading only the top level produced the placeholder "qq" and hid which mailbox was authorized.
 */
export function agentlyEmail(payload: Record<string, unknown>): string {
  const data = (payload.data ?? payload) as Record<string, unknown>;
  const inner = (data.data ?? {}) as Record<string, unknown>;
  const aliases = [data.aliases, inner.aliases].find(Array.isArray) as unknown[] | undefined;
  const rows = (aliases ?? []).filter((row): row is Record<string, unknown> => !!row && typeof row === "object");
  const primary = rows.find((row) => row.is_primary === true) ?? rows[0];
  const value = data.email ?? data.mail ?? data.address ?? inner.email ?? inner.mail ?? primary?.email;
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Older scans wrote the fallback address "qq" because `+me` was parsed too shallowly. Repair that row
 * once, on the next mailbox read, instead of making the person scan again.
 */
export async function repairAgentIdentity(): Promise<void> {
  const row = readStored().find((a) => a.provider === "qq-oauth");
  if (!row || EMAIL.test(row.email)) return;
  try {
    const email = agentlyEmail(await agently(["+me"]));
    if (EMAIL.test(email)) recordAgentMailbox(email);
  } catch {
    // Not logged in or the CLI is gone: leave the row as-is; the person can rescan.
  }
}

/** The account a finished scan writes. One row per host: rescanning replaces the address in place. */
export function recordAgentMailbox(email: string): MailAccountView {
  const address = email.trim().toLowerCase();
  if (!EMAIL.test(address)) throw new MailError("the scan did not return a mailbox address");
  const now = Date.now();
  const rows = readStored().filter((a) => a.provider !== "qq-oauth");
  const prior = readStored().find((a) => a.provider === "qq-oauth");
  const row: StoredAccount = prior ?? {
    id: "qq-oauth",
    provider: "qq-oauth",
    email: address,
    label: "Agent Mail (scan)",
    username: address,
    secret: "",
    imap: null,
    smtp: null,
    createdAt: now,
    updatedAt: now,
  };
  row.email = address;
  row.username = address;
  row.label = "Agent Mail (scan)";
  row.updatedAt = now;
  writeStored([...rows, row]);
  return { id: row.id, provider: "qq-oauth", email: address, label: row.label, connected: true, createdAt: row.createdAt };
}

/**
 * Starts `agently-cli auth login` and returns the URL it prints.
 *
 * The QR is rendered by the caller that needs it: a scan session draws its own, so rendering one here
 * as well would only cost a second PNG of the same URL.
 */
export async function beginQqLogin(): Promise<{ id: string; url: string }> {
  requireInstalled();
  const child = Bun.spawn([AGENTLY, "auth", "login"], { stdout: "pipe", stderr: "pipe" });
  const entry: QqLogin = { child, text: "", url: "", startedAt: Date.now() };
  const id = randomBytes(6).toString("hex");
  qqLogins.set(id, entry);
  const deadline = Date.now() + 25_000;
  const absorb = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      entry.text += decoder.decode(chunk, { stream: true });
      const match = entry.text.match(/https?:\/\/[^\s"'<>]+/);
      if (match && !entry.url) entry.url = match[0];
    }
  };
  void absorb(child.stdout);
  void absorb(child.stderr);
  while (!entry.url && Date.now() < deadline && child.exitCode === null) await Bun.sleep(100);
  if (!entry.url) {
    child.kill();
    qqLogins.delete(id);
    throw new MailError(`QQ authorization did not print a URL: ${entry.text.trim().slice(-240) || "no output"}`, 502);
  }
  return { id, url: entry.url };
}

/** Starts the Agent Mail login and returns the URL with a QR rendering, for the CLI. */
export async function startQqLogin(): Promise<{ id: string; url: string; qr: string }> {
  const { id, url } = await beginQqLogin();
  const QRCode = (await import("qrcode")).default;
  return { id, url, qr: await QRCode.toDataURL(url, { width: 280, margin: 2 }) };
}

/** Polls a scan login. A finished login writes the QQ account, after which every mail call uses it. */
export async function qqLoginStatus(id: string): Promise<{ state: "pending" | "done" | "error"; account?: MailAccountView; error?: string }> {
  const entry = qqLogins.get(id);
  if (!entry) return { state: "error", error: "this login has expired; start again" };
  if (entry.child.exitCode === null) {
    if (Date.now() - entry.startedAt > 10 * 60_000) {
      entry.child.kill();
      qqLogins.delete(id);
      return { state: "error", error: "the scan login timed out" };
    }
    return { state: "pending" };
  }
  qqLogins.delete(id);
  if (entry.child.exitCode !== 0) return { state: "error", error: entry.text.trim().slice(-300) || "authorization failed" };
  const payload = await agently(["+me"]);
  const email = agentlyEmail(payload);
  if (!EMAIL.test(email)) return { state: "error", error: "the scan authorized a mailbox but returned no address; start again or use an authorization code" };
  return { state: "done", account: recordAgentMailbox(email) };
}

/* ── Scan sign-in ───────────────────────────────────────────────────────── */

/**
 * The two mailbox sign-ins a person can finish by scanning.
 *
 * Outlook is a Microsoft device code: the QR opens the verification page and the short code is shown
 * beside it, because that flow has no callback to land on. Agent Mail is Tencent's own device login,
 * whose URL the Agently CLI prints. Only what the session polls differs, so both hand the browser
 * the same shape and the panel needs no per-provider logic.
 *
 * A finished Outlook scan writes the account row itself: the tokens are already saved by the login,
 * so leaving the person to press "add account" afterwards would be a second, empty step.
 */
export async function startOutlookScan(): Promise<LinkOffer> {
  requireInstalled();
  const cfg = outlookConfigResolved();
  if (!cfg) {
    throw new MailError(
      "Outlook needs an Azure app client id first: register an app with the device-code flow and set VICBOT_OUTLOOK_CLIENT_ID",
      409,
    );
  }
  const code = await startDeviceLogin(cfg);
  let progress: LinkProgress = { state: "pending", detail: null };
  const offer = await startScanLink({
    provider: "outlook",
    url: code.verificationUri,
    code: code.userCode,
    instruction: code.message,
    ttlMs: Math.max(60_000, code.expiresIn * 1000),
    check: async () => progress,
  });
  // The login keeps polling until its own code expires; a cancelled scan simply stops being read.
  void pollDeviceLogin(cfg, code)
    .then(async () => {
      progress = { state: "done", detail: null, value: await ensureOutlookAccount() };
    })
    .catch((error: unknown) => {
      progress = { state: "error", detail: (error as Error).message ?? String(error) };
    });
  return offer;
}

/** Adds the Outlook row a finished scan needs; a second scan of the same account reuses the row. */
async function ensureOutlookAccount(): Promise<MailAccountView> {
  try {
    return await addMailAccount({ provider: "outlook" });
  } catch (error) {
    if (error instanceof MailError && /already connected/.test(error.message)) {
      const existing = mailAccounts().find((account) => account.provider === "outlook");
      if (existing) return existing;
    }
    throw error;
  }
}

export async function startAgentScan(): Promise<LinkOffer> {
  requireInstalled();
  const login = await beginQqLogin();
  return startScanLink({
    provider: "qq-oauth",
    url: login.url,
    instruction: "Scan with WeChat to authorize Tencent Agent Mail.",
    ttlMs: 10 * 60_000,
    check: async () => {
      const state = await qqLoginStatus(login.id);
      if (state.state === "done") return { state: "done", value: state.account };
      if (state.state === "error") return { state: "error", detail: state.error };
      return { state: "pending" };
    },
  });
}

/** Stops a scan the person dismissed, so a background login does not outlive its panel. */
export function cancelMailScan(provider: string, id: string): boolean {
  return cancelScanLink(provider, id);
}

function agentlyMessages(payload: Record<string, unknown>): Record<string, unknown>[] {
  const data = (payload.data ?? {}) as Record<string, unknown>;
  const list = Array.isArray(data.data) ? data.data : Array.isArray(payload.data) ? (payload.data as unknown[]) : [];
  return list.filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
}

async function agentlyList(accountId: string, opts: { folder?: string; unread?: boolean; query?: string; limit?: number }): Promise<{ messages: MailSummary[]; unread: number; folder: string }> {
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 25)));
  const args = opts.query?.trim()
    ? ["message", "+search", "--q", opts.query.trim(), "--limit", String(limit)]
    : ["message", "+list", "--limit", String(limit), ...(opts.unread ? ["--is-unread"] : []), ...(opts.folder ? ["--dir", opts.folder] : [])];
  const payload = await agently(args);
  const messages = agentlyMessages(payload).map((m) => {
    const from = (m.from ?? {}) as Record<string, unknown>;
    return {
      accountId,
      folder: opts.folder ?? "inbox",
      uid: String(m.message_id ?? ""),
      messageId: String(m.message_id ?? ""),
      subject: String(m.subject ?? "(no subject)"),
      from: String(from.email ?? ""),
      fromName: String(from.name ?? ""),
      to: [],
      date: m.created_at ? new Date(String(m.created_at)).getTime() : Date.now(),
      unread: m.is_read !== true,
      hasAttachments: m.has_attachments === true,
      snippet: String(m.snippet ?? ""),
    } satisfies MailSummary;
  });
  return { messages, unread: messages.filter((m) => m.unread).length, folder: opts.folder ?? "inbox" };
}

async function agentlyRead(accountId: string, ref: string): Promise<MailDetail> {
  const payload = await agently(["message", "+read", "--id", ref]);
  const data = ((payload.data ?? payload) as Record<string, unknown>).data ?? payload.data ?? payload;
  const item = (Array.isArray(data) ? data[0] : data) as Record<string, unknown>;
  const from = (item.from ?? {}) as Record<string, unknown>;
  const body = [item.body, item.text, item.content, item.html].find((v) => typeof v === "string") as string | undefined;
  const to = Array.isArray(item.to) ? (item.to as unknown[]).map((v) => String((v as Record<string, unknown>)?.email ?? v)) : [];
  const attachments = Array.isArray(item.attachments)
    ? (item.attachments as Record<string, unknown>[]).map((a) => ({ filename: String(a.filename ?? a.name ?? "attachment"), contentType: String(a.content_type ?? a.contentType ?? "application/octet-stream"), size: Number(a.size ?? 0) }))
    : [];
  return {
    accountId,
    folder: "inbox",
    uid: ref,
    messageId: String(item.message_id ?? ref),
    subject: String(item.subject ?? "(no subject)"),
    from: String(from.email ?? ""),
    fromName: String(from.name ?? ""),
    to,
    cc: [],
    date: item.created_at ? new Date(String(item.created_at)).getTime() : Date.now(),
    unread: false,
    hasAttachments: attachments.length > 0,
    snippet: String(item.snippet ?? "").slice(0, 180),
    text: String(body ?? "").slice(0, 200_000),
    attachments,
    webLink: null,
  };
}
