import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { ATTACHMENTS, removeAttachment, safeName, uploadAttachment } from "./attachments";
import { bus } from "./bus";
import { statusSummary } from "./engine/host";
import { wechatInbox } from "./wechat-intake";
import { articleReportLines } from "./article-report";
import { oneLine } from "./urls";
import { answerCard, intake, type Actor } from "./engine/tasks";
import { db } from "./store";
import { startWatchDelivery } from "./telegram-delivery";
import { safeTelegramError, telegramChatIds, telegramConfig, type Sender, type TelegramConfig } from "./telegram-config";
import { connectorDir } from "./connector-store";
import { telegramBindSeen, telegramInstalled } from "./telegram-plugin";
import { transcribeAudio, transcriptionConfig, type TranscriptionConfig } from "./transcribe";
import type { Card, ThreadRow } from "./types";

export { telegramConfig };
export type { Sender, TelegramConfig };

/**
 * A small Telegram bridge for a private, allowlisted chat.
 *
 * Outbound long polling only: no public webhook, no listener beyond the daemon's own. The bot token
 * comes from the environment and is never logged. A Telegram chat is a standard-scope device: it can
 * talk, read and answer questions, but it cannot pair devices or grant full trust. Only private chats
 * whose numeric id is listed in VICBOT_TELEGRAM_CHATS are served; in a group any member could act as
 * the owner, so groups are refused rather than trusted.
 */

const MAX_MESSAGE = 3800;

export interface TelegramState {
  /** Conversation root → the chat that owns it, for forwarding reports and cards. */
  rootChat: Map<string, string>;
  /** The conversation a chat is currently in, used as framing context for the next message. */
  current: Map<string, string>;
  /** `<chat>:<message id>` → card id, so a Telegram reply answers the card it replies to. */
  cardAt: Map<string, string>;
  cardSeen: Set<string>;
}

interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

interface TelegramVoice {
  file_id: string;
  duration?: number;
  mime_type?: string;
  file_size?: number;
}

interface TelegramMessage {
  message_id: number;
  date: number;
  chat: { id: number; type: string };
  from?: { id: number; first_name?: string; username?: string };
  text?: string;
  caption?: string;
  document?: TelegramDocument;
  photo?: unknown;
  voice?: TelegramVoice;
  audio?: unknown;
  video?: unknown;
  video_note?: unknown;
  animation?: unknown;
  sticker?: unknown;
  reply_to_message?: { message_id: number; text?: string };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface TelegramDeps {
  transcribe?: (bytes: Uint8Array, mime: string) => Promise<string>;
}

export function newTelegramState(): TelegramState {
  return { rootChat: new Map(), current: new Map(), cardAt: new Map(), cardSeen: new Set() };
}

const actorFor = (chatId: string): Actor => ({ device: `telegram:${chatId}`, scope: "standard" });

/** Plain text only: no parse mode, so model output and URLs cannot inject Telegram markup. */
export function splitMessage(text: string, max = MAX_MESSAGE): string[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  const out: string[] = [];
  let rest = clean;
  while (rest.length > max) {
    const cut = Math.max(rest.lastIndexOf("\n\n", max), rest.lastIndexOf("\n", max));
    const at = cut > max * 0.5 ? cut : max;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

async function telegramCall(cfg: TelegramConfig, method: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(`${cfg.api}/bot${cfg.token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal,
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new Error(`Telegram ${method} redirected; refusing to follow it`);
  }
  const data = (await res.json().catch(() => null)) as { ok?: boolean; result?: unknown; description?: string } | null;
  if (!res.ok || !data?.ok) throw new Error(`Telegram ${method} failed: ${data?.description ?? `HTTP ${res.status}`}`);
  return data.result;
}

/** Split long answers; return the last message id so a card can be answered by replying. */
export function telegramSender(cfg: TelegramConfig): Sender {
  return async (chatId, text) => {
    let last: number | null = null;
    for (const part of splitMessage(text)) {
      const result = (await telegramCall(cfg, "sendMessage", { chat_id: chatId, text: part, disable_web_page_preview: true })) as { message_id?: number } | null;
      if (typeof result?.message_id === "number") last = result.message_id;
    }
    return last;
  };
}

const HELP = `VicBot
Send a message to start or continue a conversation. It is framed exactly like the web composer.
Send a PDF, Markdown, text, CSV or JSON document with an optional caption to attach it to the task.

/paper <post>  save a paper/article, recall related records, and start a briefing or article understanding
/paper save <post>  save and recall without starting a briefing or content understanding
               reply /paper to a message to use that message's text
/status  what is running
/id      this chat's id
/help    this text

Research answers are reported here; open the task's Board in the web UI for sources and the evidence export.
Standing watches opted into Telegram delivery report here too.`;

function freshHostText(after: number): string | null {
  const rows = db()
    .thread(after, 20)
    .filter((r: ThreadRow) => r.author === "host" && r.delivery === "sent" && r.kind !== "card");
  return rows.at(-1)?.text ?? null;
}

function rootOf(taskId: string): string | null {
  const task = db().task(taskId);
  return task?.rootId ?? null;
}

/** Cards for the chat's conversation, newest first. */
function openCards(root: string | null): Card[] {
  if (!root) return [];
  return db()
    .cards({ open: true })
    .filter((c) => c.taskId && rootOf(c.taskId) === root);
}

async function answerVia(card: Card, text: string, chatId: string, send: Sender): Promise<void> {
  const match = card.options.find((o) => o.id.toLowerCase() === text.trim().toLowerCase() || o.label.toLowerCase() === text.trim().toLowerCase());
  try {
    answerCard(card.id, match?.id ?? null, match ? null : text.trim() || null, actorFor(chatId));
    await send(chatId, match ? `Answered: ${match.label}` : "Answer sent.");
  } catch (err) {
    await send(chatId, (err as Error).message);
  }
}

/** Forward a card once, and remember its Telegram message so a reply answers it. */
async function sendCard(state: TelegramState, chatId: string, card: Card, send: Sender): Promise<void> {
  if (state.cardSeen.has(card.id)) return;
  state.cardSeen.add(card.id);
  const lines = [card.title];
  if (card.body.trim()) lines.push("", card.body.trim().slice(0, 2500));
  if (card.options.length) lines.push("", `Options: ${card.options.map((o) => `${o.id} — ${o.label}`).join(" | ")}`);
  lines.push("", card.allowText ? "Reply to this message with an option or your answer." : "Reply to this message with an option id or label.");
  const id = await send(chatId, lines.join("\n"));
  if (id !== null) {
    if (state.cardAt.size >= 500) {
      const oldest = state.cardAt.keys().next().value;
      if (oldest) state.cardAt.delete(oldest);
    }
    state.cardAt.set(`${chatId}:${id}`, card.id);
  }
}

async function forwardCards(state: TelegramState, chatId: string, root: string, send: Sender): Promise<void> {
  for (const card of openCards(root).reverse()) await sendCard(state, chatId, card, send);
}

const PAPER_USAGE = `Paper inbox
Send /paper <post with an arXiv, DOI or publisher URL> to save it and start a briefing.
Reply /paper to a forwarded post to use that message's text.
Use /paper save <post> to save and recall without starting a briefing.`;

/** An explicit paper command may enrich a DOI or arXiv identifier from the public metadata catalogs. */
async function handlePaperCommand(state: TelegramState, chatId: string, text: string, msg: TelegramMessage, send: Sender): Promise<void> {
  let body = text.replace(/^\/paper(?:@\w+)?\s*/i, "").trim();
  let brief = true;
  if (/^save\b/i.test(body)) {
    brief = false;
    body = body.slice(4).trim();
  }
  if (!body) body = msg.reply_to_message?.text?.trim() ?? "";
  if (!body) return void (await send(chatId, PAPER_USAGE));
  try {
    const r = await wechatInbox(body, { brief, allowCatalog: true }, actorFor(chatId));
    const lines = [
      `${r.created ? "Saved" : "Already saved; existing note kept"}: ${oneLine(r.item.title ?? r.item.url).slice(0, 200)}`,
      r.item.url,
    ];
    if (r.article) {
      lines.push(`WeChat article: ${r.article.url}`);
      if (!r.article.fetched) lines.push(`Article read: ${r.article.note ?? "could not read the article"}`);
      lines.push(...articleReportLines(r.item));
      if (!r.paperFound) lines.push("No paper link was selected; the article metadata and available evidence were saved.");
    }
    if (r.lookupNote) lines.push(`Note: ${r.lookupNote}`);
    if (r.matches.length) {
      lines.push("", `Related saved record${r.matches.length === 1 ? "" : "s"}: ${r.matches.length}`);
      for (const m of r.matches.slice(0, 3)) lines.push(`- ${oneLine(m.item.title ?? m.item.url).slice(0, 160)} — ${m.why.join("; ")}`);
    } else lines.push("", "No related saved record.");
    if (r.notes.length) {
      lines.push("", `Related memory note${r.notes.length === 1 ? "" : "s"}: ${r.notes.length}`);
      for (const n of r.notes.slice(0, 2)) lines.push(`- ${n.note.key} — ${n.why.join("; ")}`);
    }
    if (r.task) {
      state.current.set(chatId, r.task.id);
      state.rootChat.set(r.task.rootId, chatId);
      lines.push("", `Briefing #${r.task.id} started; I'll report here.`);
    }
    if (r.understandingTask) {
      state.current.set(chatId, r.understandingTask.id);
      state.rootChat.set(r.understandingTask.rootId, chatId);
      lines.push("", `Article understanding #${r.understandingTask.id} started; I'll report here.`);
    }
    await send(chatId, lines.join("\n"));
    if (r.task) await forwardCards(state, chatId, r.task.rootId, send);
  } catch (err) {
    await send(chatId, `Paper inbox: ${(err as Error).message}`);
  }
}

const TEXT_EXT = new Set([".md", ".markdown", ".txt", ".csv", ".json"]);
const DOWNLOAD_TIMEOUT_MS = 30_000;

function mib(bytes: number): string {
  return `${Math.max(1, Math.floor(bytes / 1024 / 1024))} MiB`;
}

function unsupportedMedia(msg: TelegramMessage): string | null {
  if (msg.photo) return "Photos are not supported yet. Send the file as a document (PDF or UTF-8 text).";
  if (msg.audio) return "Audio files are not supported yet. Send a PDF or UTF-8 text document instead.";
  if (msg.video || msg.video_note) return "Videos are not supported yet. Send a PDF or UTF-8 text document instead.";
  if (msg.animation) return "Animations are not supported. Send a PDF or UTF-8 text document instead.";
  if (msg.sticker) return "Stickers are not supported. Send a PDF or UTF-8 text document instead.";
  return null;
}

/** Telegram voice notes are OGG/Opus; keep the download and the provider request bounded. */
async function handleVoice(
  cfg: TelegramConfig,
  chatId: string,
  msg: TelegramMessage,
  send: Sender,
  deps: TelegramDeps,
  asr: TranscriptionConfig | null = transcriptionConfig(),
): Promise<string | null> {
  const voice = msg.voice;
  if (!voice || !voice.file_id) {
    await send(chatId, "Telegram returned a voice note without a file id.");
    return null;
  }
  if (!deps.transcribe && !asr) {
    await send(chatId, "Voice transcription is not configured on this host. Send text or a PDF instead.");
    return null;
  }
  try {
    const info = (await telegramCall(cfg, "getFile", { file_id: voice.file_id }, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS))) as
      | { file_path?: unknown; file_size?: unknown }
      | null;
    const filePath = telegramFilePath(info?.file_path);
    const cap = asr?.maxBytes ?? 20 * 1024 * 1024;
    const declared = typeof voice.file_size === "number" ? voice.file_size : typeof info?.file_size === "number" ? info.file_size : null;
    if (declared !== null && (declared < 0 || declared > cap)) throw new Error(`the voice note is larger than ${mib(cap)}`);
    const bytes = await downloadTelegramFile(cfg, filePath, cap);
    const mime = typeof voice.mime_type === "string" && /^audio\//i.test(voice.mime_type) ? voice.mime_type : "audio/ogg";
    const text = deps.transcribe
      ? await deps.transcribe(bytes, mime)
      : (await transcribeAudio(bytes, mime, {}, asr)).text;
    if (!text.trim()) throw new Error("the transcription service returned no text");
    const heard = text.trim();
    await send(chatId, `Heard: ${heard.slice(0, 3500)}`);
    return heard;
  } catch (err) {
    await send(chatId, `Voice: ${safeTelegramError(cfg, err)}`);
    return null;
  }
}

/** The largest file the existing attachment store can accept for this likely kind. */
function documentLimit(name: string, mime: string): number {
  const ext = extname(name).toLowerCase();
  if (ext === ".pdf" || mime === "application/pdf") return ATTACHMENTS.maxFileBytes;
  if (mime.startsWith("text/") || mime === "application/json" || TEXT_EXT.has(ext)) return ATTACHMENTS.maxTextBytes;
  return ATTACHMENTS.maxFileBytes;
}

function documentMeta(msg: TelegramMessage, filePath: string): { name: string; mime: string } {
  const doc = msg.document as TelegramDocument;
  const rawMime = typeof doc.mime_type === "string" ? doc.mime_type.split(";")[0]!.trim().toLowerCase() : "";
  const mime = rawMime && rawMime.length <= 100 ? rawMime : "application/octet-stream";
  let name = safeName(typeof doc.file_name === "string" && doc.file_name ? doc.file_name : basename(filePath));
  if (!name) name = "telegram-document";
  if (!extname(name)) {
    if (mime === "application/pdf") name += ".pdf";
    else if (mime === "application/json") name += ".json";
    else if (mime.startsWith("text/")) name += ".txt";
  }
  return { name, mime };
}

function telegramFilePath(raw: unknown): string {
  if (typeof raw !== "string" || !raw || raw.length > 512) throw new Error("Telegram returned an unusable file path");
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {}
  if (/[\u0000-\u001f\u007f\\?#]/.test(decoded) || decoded.startsWith("/") || decoded.split("/").includes("..")) {
    throw new Error("Telegram returned an unusable file path");
  }
  return raw;
}

/** Read at most `cap` bytes before persisting anything. Telegram's declared size is a hint, not a bound. */
async function downloadTelegramFile(cfg: TelegramConfig, filePath: string, cap: number): Promise<Uint8Array> {
  const res = await fetch(`${cfg.api}/file/bot${cfg.token}/${filePath}`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new Error("Telegram file download redirected; refusing to follow it");
  }
  if (!res.ok) throw new Error(`Telegram file download failed (HTTP ${res.status})`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel();
    throw new Error(`the file is larger than ${mib(cap)}`);
  }
  if (!res.body) throw new Error("Telegram returned an empty file");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel();
        throw new Error(`the file is larger than ${mib(cap)}`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function discardUnclaimed(id: string): void {
  const a = db().attachment(id);
  if (a && !a.taskId && !a.rootId) {
    try {
      removeAttachment(id);
    } catch {}
  }
}

/** A document is claimed through the same upload/intake path as a browser file; no Telegram-only store. */
async function handleDocument(cfg: TelegramConfig, state: TelegramState, chatId: string, msg: TelegramMessage, send: Sender): Promise<void> {
  const doc = msg.document!;
  try {
    if (!doc.file_id || typeof doc.file_id !== "string") throw new Error("the document has no file id");
    const info = (await telegramCall(cfg, "getFile", { file_id: doc.file_id }, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS))) as
      | { file_path?: unknown; file_size?: unknown }
      | null;
    const filePath = telegramFilePath(info?.file_path);
    const { name, mime } = documentMeta(msg, filePath);
    if (mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/")) {
      throw new Error("only PDF and UTF-8 text documents are supported");
    }
    const cap = documentLimit(name, mime);
    const declared = typeof doc.file_size === "number" ? doc.file_size : typeof info?.file_size === "number" ? info.file_size : null;
    if (declared !== null && (!Number.isFinite(declared) || declared < 0 || declared > cap)) throw new Error(`the file is larger than ${mib(cap)}`);
    const bytes = await downloadTelegramFile(cfg, filePath, cap);
    const attachment = await uploadAttachment(
      new Request("http://telegram.local/", {
        method: "POST",
        headers: { "content-type": mime, "x-vicbot-name": encodeURIComponent(name) },
        body: bytes.buffer as ArrayBuffer,
      }),
      { device: actorFor(chatId).device },
    );
    if (attachment.status === "failed") {
      const reason = attachment.error ? `: ${attachment.error}` : "";
      discardUnclaimed(attachment.id);
      throw new Error(`could not read ${name}${reason}`);
    }
    const prompt = msg.caption?.trim() || "Summarize the attached file.";
    let result;
    try {
      result = intake(prompt, { context: state.current.get(chatId) ?? undefined, attachments: [attachment.id] }, actorFor(chatId));
    } catch (err) {
      discardUnclaimed(attachment.id);
      throw err;
    }
    const status = attachment.status === "empty" ? "\nFile: " + name + " — no text extracted (empty or scanned)" : "\nFile: " + name;
    if (result.task) {
      state.current.set(chatId, result.task.id);
      state.rootChat.set(result.task.rootId, chatId);
      await send(chatId, `#${result.task.id} ${result.task.title}\nWorking — I'll report here.${status}`);
      await forwardCards(state, chatId, result.task.rootId, send);
      return;
    }
    if (result.note) {
      const taskId = result.row?.taskId ?? state.current.get(chatId) ?? null;
      if (taskId) {
        state.current.set(chatId, taskId);
        const rootId = rootOf(taskId);
        if (rootId) {
          state.rootChat.set(rootId, chatId);
          await forwardCards(state, chatId, rootId, send);
        }
        await send(chatId, `Queued for #${taskId}. It reaches the task on its next turn.${status}`);
      } else {
        discardUnclaimed(attachment.id);
        await send(chatId, `File: ${name} was not attached because this chat has no task to attach it to.`);
      }
      return;
    }
    if (result.row?.frame?.decision === "ack") {
      await send(chatId, `Noted in #${result.row.frame.taskId}.${status}`);
      return;
    }
    await send(chatId, status.trim() || "Noted.");
  } catch (err) {
    await send(chatId, `File: ${safeTelegramError(cfg, err)}`);
  }
}

/** One update, in order. Exported so the routing and answer rules are testable without the network. */
export async function handleTelegramUpdate(
  cfg: TelegramConfig,
  state: TelegramState,
  update: TelegramUpdate,
  send: Sender,
  deps: TelegramDeps = {},
): Promise<void> {
  const msg = update.message;
  if (!msg) return;
  const chatId = String(msg.chat.id);
  // A bind is attempted before the allowlist: a chat that is not allowed yet is what it is for.
  if (msg.chat.type === "private" && msg.text) {
    const bind = telegramBindSeen(chatId, msg.text);
    if (bind === "bound") {
      await send(chatId, "Connected. Send a message to start working with VicBot.");
      return;
    }
    if (bind === "expired") {
      await send(chatId, "That connection code has expired. Open Settings → Plugin marketplace → Telegram, press Connect a chat, and scan the fresh code.");
      return;
    }
  }
  const allowed = cfg.chats.has(chatId);

  if (msg.chat.type !== "private") {
    if (allowed) await send(chatId, "VicBot only works in a private chat. In a group, any member could act as the owner.");
    return;
  }
  if (!allowed) {
    await send(chatId, `This VicBot is private. Ask the owner to connect this chat from Settings → Plugin marketplace → Telegram (its id is ${chatId}).`);
    return;
  }

  if (msg.document) return handleDocument(cfg, state, chatId, msg, send);
  const transcribed = msg.voice ? await handleVoice(cfg, chatId, msg, send, deps) : null;
  if (msg.voice && !transcribed) return;
  const unsupported = msg.voice ? null : unsupportedMedia(msg);
  if (unsupported) return void (await send(chatId, unsupported));
  const text = transcribed?.trim() ?? msg.text?.trim() ?? "";
  if (!text) return;
  if (text === "/start" || text === "/help") return void (await send(chatId, HELP));
  if (text === "/id") return void (await send(chatId, `chat id ${chatId}`));
  if (text === "/status") return void (await send(chatId, statusSummary()));
  if (/^\/paper(?:@\w+)?(?:\s|$)/i.test(text)) return handlePaperCommand(state, chatId, text, msg, send);
  if (text.startsWith("/")) return void (await send(chatId, "Unknown command. /help lists the commands."));

  const current = state.current.get(chatId) ?? null;
  const root = current ? rootOf(current) : null;

  // A reply to a card message answers that card, even with free text.
  const replied = msg.reply_to_message ? state.cardAt.get(`${chatId}:${msg.reply_to_message.message_id}`) : undefined;
  if (replied) {
    const card = db().card(replied);
    if (card && card.status === "open") return void (await answerVia(card, text, chatId, send));
  }

  // An option id or label answers the newest open card without needing a reply.
  const card = openCards(root).find((c) => c.options.some((o) => o.id.toLowerCase() === text.toLowerCase() || o.label.toLowerCase() === text.toLowerCase()));
  if (card) return void (await answerVia(card, text, chatId, send));

  const before = db().thread(0, 1).at(-1)?.id ?? 0;
  const result = intake(text, { context: current ?? undefined }, actorFor(chatId));
  if (result.task) {
    state.current.set(chatId, result.task.id);
    state.rootChat.set(result.task.rootId, chatId);
    await send(chatId, `#${result.task.id} ${result.task.title}\nWorking — I'll report here.`);
    await forwardCards(state, chatId, result.task.rootId, send);
    return;
  }
  if (result.note) {
    const taskId = result.row?.taskId ?? current;
    if (taskId) {
      state.current.set(chatId, taskId);
      const rootId = rootOf(taskId);
      if (rootId) {
        state.rootChat.set(rootId, chatId);
        await forwardCards(state, chatId, rootId, send);
      }
      await send(chatId, `Queued for #${taskId}. It reaches the task on its next turn; the web UI can withdraw it.`);
    }
    return;
  }
  if (result.row?.frame?.decision === "ack") {
    await send(chatId, `Noted in #${result.row.frame.taskId}.`);
    return;
  }
  const reply = freshHostText(before);
  await send(chatId, reply ?? "Noted.");
}

/** Reports and new cards for conversations owned by a chat. Returns an unsubscribe function. */
export function attachTelegramForwarding(cfg: TelegramConfig, state: TelegramState, send: Sender): () => void {
  return bus.on((m) => {
    if (m.type === "thread" && m.row.author === "host" && m.row.delivery === "sent" && m.row.kind === "report" && m.row.taskId) {
      const root = rootOf(m.row.taskId);
      const chat = root ? state.rootChat.get(root) : undefined;
      if (chat) void send(chat, m.row.text).catch((err: unknown) => console.warn(`Telegram: ${safeTelegramError(cfg, err)}`));
      return;
    }
    if (m.type === "card" && m.card.status === "open" && m.card.taskId) {
      const root = rootOf(m.card.taskId);
      const chat = root ? state.rootChat.get(root) : undefined;
      if (chat) void sendCard(state, chat, m.card, send).catch((err: unknown) => console.warn(`Telegram: ${safeTelegramError(cfg, err)}`));
    }
  });
}

/** The poll position lives with the rest of the plugin's state, so one directory is one bot. */
const offsetPath = (): string => join(connectorDir("telegram", "VICBOT_TELEGRAM_DIR"), "offset.json");

function loadOffset(): number {
  try {
    const raw = JSON.parse(readFileSync(offsetPath(), "utf8")) as { offset?: unknown };
    return typeof raw.offset === "number" && Number.isInteger(raw.offset) && raw.offset >= 0 ? raw.offset : 0;
  } catch {
    return 0;
  }
}

/** Persist the offset so a restart neither replays old messages nor drops new ones. */
function saveOffset(offset: number): void {
  try {
    const dir = connectorDir("telegram", "VICBOT_TELEGRAM_DIR");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${offsetPath()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ offset }), { mode: 0o600 });
    renameSync(tmp, offsetPath());
  } catch (err) {
    console.warn(`Telegram: cannot save the update offset: ${(err as Error).message}`);
  }
}

/**
 * The chat↔conversation memory outlives the loop that uses it.
 *
 * Binding a chat or removing one rebuilds the poll, and rebuilding it used to forget which chat owns
 * which conversation — so removing one chat silently stopped reports reaching every other chat until
 * each person spoke again. These maps describe the chats, not the loop.
 */
const sharedState = newTelegramState();

let started: { stop(): void } | null = null;

/** Stops the bridge if it is running; a plugin removal must take effect without a restart. */
export function stopTelegram(): void {
  started?.stop();
  started = null;
}

/**
 * Rebuilds the bridge with the current settings.
 *
 * A scan adds a chat to the allowlist, and the running loop captured that set when it started — so a
 * freshly connected chat would otherwise be answered with "this VicBot is private".
 */
export function restartTelegram(): void {
  stopTelegram();
  startTelegram();
}

/**
 * Start long polling when a bot token exists and the plugin is installed.
 *
 * A token with no allowlisted chat still polls, because that is the state a bind starts from: the
 * QR is answered by this very loop, and refusing to poll made the scan wait for a message nobody was
 * listening for. Serving is still gated per message by the allowlist, so an empty list is a bot that
 * answers "connect this chat first" — not an open bot.
 */
export function startTelegram(deps: TelegramDeps = {}): { stop(): void } | null {
  if (started) return started;
  // The market is the only entry until the person installs the plugin; a token alone is not consent.
  if (!telegramInstalled()) return null;
  const cfg = telegramConfig();
  if (!cfg) return null;
  const state = sharedState;
  const send = telegramSender(cfg);
  const off = attachTelegramForwarding(cfg, state, send);
  const stopDelivery = startWatchDelivery(cfg, send);
  const ctl = new AbortController();
  let stopped = false;
  let offset = loadOffset();

  const loop = async (): Promise<void> => {
    console.log(
      cfg.chats.size
        ? `Telegram: polling for ${cfg.chats.size} allowed chat(s).`
        : "Telegram: polling with no chat connected yet; waiting for a scan to bind one.",
    );
    // First run with no saved offset: fetch only the newest update so old messages are not replayed.
    // If that cannot be checked, do not fall through to an offset that would replay history.
    let bootstrapped = offset > 0;
    while (!bootstrapped && !stopped) {
      try {
        const last = (await telegramCall(cfg, "getUpdates", { offset: -1, timeout: 0, limit: 1 }, ctl.signal)) as TelegramUpdate[] | null;
        const newest = last?.at(-1);
        if (newest) {
          offset = newest.update_id + 1;
          saveOffset(offset);
        }
        bootstrapped = true;
      } catch (err) {
        if (stopped || ctl.signal.aborted) return;
        console.warn(`Telegram: cannot check the update offset: ${safeTelegramError(cfg, err)}`);
        await Bun.sleep(3000);
      }
    }
    while (!stopped) {
      try {
        const updates = (await telegramCall(cfg, "getUpdates", { offset, timeout: cfg.pollSec, allowed_updates: ["message"] }, ctl.signal)) as TelegramUpdate[] | null;
        for (const update of updates ?? []) {
          // A bind earlier in this same batch wrote the chat to disk but not to `cfg.chats`, which is
          // the snapshot the loop started with — so the person's first message right after pressing
          // Start would be answered "this VicBot is private", the one answer that is never right.
          cfg.chats = new Set(telegramChatIds());
          offset = Math.max(offset, update.update_id + 1);
          saveOffset(offset);
          await handleTelegramUpdate(cfg, state, update, send, deps).catch((err: unknown) => console.warn(`Telegram: ${safeTelegramError(cfg, err)}`));
        }
        if (!updates?.length && cfg.pollSec === 0) await Bun.sleep(250);
      } catch (err) {
        if (stopped || ctl.signal.aborted) break;
        console.warn(`Telegram: poll failed: ${safeTelegramError(cfg, err)}`);
        await Bun.sleep(3000);
      }
    }
  };
  void loop();
  started = {
    stop() {
      stopped = true;
      ctl.abort();
      off();
      stopDelivery();
      started = null;
      console.log("Telegram: bridge stopped.");
    },
  };
  return started;
}
