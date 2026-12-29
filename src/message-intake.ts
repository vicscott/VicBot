import type { Actor } from "./engine/tasks";
import {bindReading} from './conversations';
import { deferBus } from './bus';
import { deferWake } from './wake/kick';
import { hostSay, personSaid } from "./engine/host";
import { db } from "./store";
import {
  cleanSocialShareText,
  isShareOnly,
  isShareWithTitle,
  shareKindOf,
  shareTitleFrom,
  sharesIn,
  type Share,
  type ShareKind,
} from "./share-intake";
import { fileSelectedShares, type FiledShare, type ShareChannel, type ShareFileResult } from "./share-inbox";
import {
  readSavedXhsShare,
  savedXhsShareOf,
  xhsAlreadyRead,
  xhsNotePreview,
  xhsReadReply,
  xhsReceiptText,
  xhsSavedReply,
  xhsShareMessage,
} from "./social/xhs";
import { canonicalShareUrl } from "./social/links";
import {
  readingSourceKindOf,
  readingSourceLabel,
  type ReadingSourceKind,
} from "./reading-source";
import { resolveContentReading, type ContentReadingDecision } from "./content-policy";
import { startSourceReading, type StartedSourceReading } from "./reading-task";
import type { XhsReadResult } from "./social/xhs-reader";
import type { XPost } from "./x";
import type { Task, ThreadRow } from "./types";
import { clip, oneLine } from "./urls";

/**
 * One message, whichever door it came through.
 *
 * A channel's job is authentication and transport: it proves who the sender is, reads the payload,
 * and hands the result here. This module owns what a message *is* (its source), what the person
 * meant (its intent), whether it was already handled (dedupe), and where the answer goes (the shared
 * conversation record plus one delivery callback). Channels that only used to know about
 * Xiaohongshu pastes — WeCom customer service, Telegram — no longer carry a second share branch.
 *
 * Two rules are load-bearing:
 *
 * - Source and intent are separate. A link card, a mini-program card, a merged forward and a mail
 *   body are data. A `?` or a line starting with `/` inside them is not a person's command, not an
 *   answer to an open card and not an instruction to run. Only a typed message can be a command.
 * - A share is filed, not obeyed. The text of an external message is scanned for links and nothing
 *   else; no sentence in it becomes a note, a decision or a task. Reading a page is a separate,
 *   explicit step: a durable task owns the lifecycle and each source's own reader (WeChat page,
 *   Xiaohongshu plugin, X API, public page/PDF) does the fetch behind its existing permission and
 *   plugin gate.
 *
 * The return value carries the normalized message and the fileable links, so the next general
 * reading stage has one entry (`normalizeIncomingMessage` / `handleIncomingMessage`) instead of one
 * per channel.
 */

export type MessageChannel = ShareChannel | "wecom-kf" | "app";

/** Where the bytes came from. This is not what the person meant. */
export type MessageSource = "text" | "link-card" | "mini-program" | "merged-message" | "mail-body" | "app-share";

/** What the person meant. A command is only possible for a typed message. */
export type MessageIntent = "share" | "read" | "save" | "command" | "chat";

export type MessageCommand = "read" | "paper" | "paper-save" | "new" | "status" | "help" | "id" | "other";

export interface MessageCard {
  title?: string | null;
  description?: string | null;
  url?: string | null;
}

export interface IncomingMessage {
  channel: MessageChannel;
  /** The channel's own conversation key: a chat id, a WeCom customer id, a device id. */
  conversationId: string;
  /** The channel's delivery id. Used for dedupe when it has one. */
  messageId?: string | null;
  sender?: string | null;
  text: string;
  source?: MessageSource;
  card?: MessageCard | null;
  /** A channel that already attached files must not turn the text into a bare share. */
  attachments?: boolean;
  receivedAt?: number;
}

export interface NormalizedMessage extends IncomingMessage {
  source: MessageSource;
  /** The cleaned text. Share boilerplate is removed; everything else is kept byte-for-byte. */
  body: string;
  shares: Share[];
  intent: MessageIntent;
  command: MessageCommand | null;
  card: MessageCard | null;
}

export interface ReadingTarget {
  url: string;
  kind: ReadingSourceKind;
  sourceId: string;
  created: boolean;
  /** The persistent reading task, shared by every channel and visible in the task list. */
  taskId: string | null;
  /** True when the source's existing read was reused instead of opening it again. */
  cached?: boolean;
  /** True when a failed task was reopened in place. */
  retried?: boolean;
}

export interface IncomingOutcome {
  handled: boolean;
  duplicate: boolean;
  intent: MessageIntent;
  message: NormalizedMessage;
  reply: string | null;
  row: ThreadRow | null;
  answer: ThreadRow | null;
  filed: FiledShare[];
  skipped: ShareFileResult["skipped"];
  taskId: string | null;
  reading: ReadingTarget | null;
}

export interface IncomingOptions {
  actor: Actor;
  pinnedConversationId?: string;
  /** The conversation root this channel is in, for the record and for source provenance. */
  conversation?: string | null;
  /** Send the answer back to the channel. Omitted for a request/response surface that returns rows. */
  deliver?: ((text: string) => Promise<unknown> | unknown) | null;
  /** Write the person's message and the host's answer into the shared thread. Default true. */
  record?: boolean;
  /** The channel's reading setting, per share kind. An explicit `/read` always reads. */
  read?: boolean | { article?: boolean; xhs?: boolean; x?: boolean };
  language?: "zh" | "en";
  /** The private parallel key an article reading task should use. */
  parallel?: string;
  /** An injected Xiaohongshu reader. A channel that supplies one keeps its synchronous read-and-reply path. */
  reader?: (url: string) => Promise<XhsReadResult>;
  /** An injected X reader for the durable reading task. */
  xreader?: (ref: string) => Promise<XPost>;
  timeoutMs?: number;
  /** A request/response channel's delivery id, so a retried request replays instead of running twice. */
  deliveryId?: string | null;
  /** What this delivery was, for the delivery-id conflict check. */
  digest?: string | null;
  /** A channel binds the reading task it just started to this conversation. */
  onTask?: (task: Task | null) => void;
}

const FILEABLE: ReadonlySet<ShareKind> = new Set<ShareKind>(["wechat-article", "xiaohongshu", "x"]);

function isFileable(share: Share): boolean {
  return FILEABLE.has(share.kind);
}

function onlyFileable(shares: readonly Share[]): boolean {
  return shares.length > 0 && shares.every(isFileable);
}

/** Any public address a reading task can open, including a generic page or PDF. */
function isReadableShare(share: Share): boolean {
  return readingSourceKindOf(share.url) !== null;
}

function commandOf(text: string): { name: MessageCommand; argument: string; save: boolean } | null {
  const trimmed = text.trim();
  const read = /^\/read(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (read) return { name: "read", argument: (read[1] ?? "").trim(), save: false };
  const paper = /^\/(paper)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (paper) {
    const body = (paper[2] ?? "").trim();
    const save = /^save\b/i.test(body);
    return { name: save ? "paper-save" : "paper", argument: save ? body.replace(/^save\b/i, "").trim() : body, save };
  }
  const newMatch = /^\/new(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (newMatch) return { name: "new", argument: (newMatch[1] ?? "").trim(), save: false };
  if (/^\/status(?:@\w+)?\b/i.test(trimmed)) return { name: "status", argument: "", save: false };
  if (/^\/help(?:@\w+)?\b/i.test(trimmed)) return { name: "help", argument: "", save: false };
  if (/^\/id(?:@\w+)?\b/i.test(trimmed)) return { name: "id", argument: "", save: false };
  if (/^\/\S+/.test(trimmed)) return { name: "other", argument: "", save: false };
  return null;
}

/**
 * A command whose whole argument is one or more shares the command means.
 *
 * `/read <page or PDF>` is claimed here too: the general reading task reads every public source it
 * can classify. `/paper save <Xiaohongshu or X share>` remains a bookmark command and refuses a
 * WeChat article, whose save path belongs to the article inbox.
 */
function explicitShareCommand(body: string, command: ReturnType<typeof commandOf>): Share[] | null {
  if (!command) return null;
  if (command.name !== "read" && command.name !== "paper-save") return null;
  if (!command.argument) return null;
  const shares = sharesIn(command.argument);
  if (!shares.length) return null;
  if (command.name === "paper-save") {
    if (!onlyFileable(shares) || shares.some((share) => share.kind === "wechat-article")) return null;
  } else if (!shares.every(isReadableShare)) {
    return null;
  }
  // A title line above the link is the share's own preface, not an instruction. Anything longer or
  // that reads like a request keeps the message as a command and leaves the channel in charge.
  return isShareOnly(command.argument) || isShareWithTitle(command.argument) ? shares : null;
}

/** The share links that are the point of a non-text source. A card's own URL wins. */
function cardShares(card: MessageCard | null): Share[] {
  const raw = card?.url?.trim();
  if (!raw) return [];
  const kind = shareKindOf(raw);
  return kind ? [{ kind, url: raw }] : [];
}

export function normalizeIncomingMessage(input: IncomingMessage): NormalizedMessage {
  const source: MessageSource = input.source ?? (input.channel === "mail" ? "mail-body" : "text");
  const card = source === "link-card" || source === "mini-program" ? input.card ?? null : null;
  const body = source === "text" || source === "app-share" || source === "mail-body"
    ? cleanSocialShareText(input.text)
    : input.text.trim();
  const command = source === "text" ? commandOf(body) : null;
  const commandShares = source === "text" && !input.attachments ? explicitShareCommand(body, command) : null;
  let shares = commandShares ?? (source === "link-card" ? cardShares(card) : sharesIn(body));
  // A mini-program card carries no public address; its title and path are data, and there is
  // nothing to file. It stays chat/unsupported and is handled by the channel's card path.
  if (source === "mini-program" || input.attachments) shares = [];

  let intent: MessageIntent = "chat";
  if (commandShares) {
    intent = command?.name === "read" ? "read" : "save";
  } else if (command) {
    intent = "command";
  } else if (shares.length) {
    // A message may mix a share with a commentary link. The fileable part is the share; the rest is
    // reported as skipped, not used as a reason to drop the whole message. A plain site link in a
    // typed message is still commentary; only a card or an app share-sheet selection makes a generic
    // page the point of the message.
    const social = shares.some(isFileable);
    const explicitMaterial = source === "link-card" || source === "app-share";
    if (!social && !(explicitMaterial && shares.some(isReadableShare))) intent = "chat";
    else if (explicitMaterial) intent = "share";
    else if (source === "mail-body") intent = "share";
    else if (isShareOnly(body)) intent = "share";
    else if (shares.every((share) => share.kind === "xiaohongshu") && xhsShareMessage(body)) intent = "share";
    else intent = "chat";
  }
  return { ...input, source, body, shares, intent, command: command?.name ?? null, card };
}

function messageKey(message: NormalizedMessage, opts: IncomingOptions): string | null {
  if (opts.deliveryId) return opts.deliveryId;
  if (message.messageId) return `inbound:${message.channel}:${message.conversationId}:${message.messageId}`;
  return null;
}

/** The address a client may see: canonical, or with the query stripped when it cannot be canonicalized. */
import { canonicalWechatArticleUrl } from './wechat-identity';
function safeShareAddress(share: Share): string {
  return canonicalWechatArticleUrl(share.url) ?? canonicalShareUrl(share.kind, share.url) ?? share.url.replace(/[?#].*$/u, "");
}

/** Replace signed or tracking addresses in text a person or a client may read. */
function redactAddresses(text: string): string {
  let out = text;
  for (const share of sharesIn(text)) {
    if (!canonicalWechatArticleUrl(share.url) && share.kind !== "xiaohongshu" && share.kind !== "x") continue;
    const safe = safeShareAddress(share);
    if (safe && safe !== share.url) out = out.split(share.url).join(safe);
  }
  return out;
}

/** The normalized message as a client may see it; the raw signed address never leaves this module. */
function publicMessage(message: NormalizedMessage): NormalizedMessage {
  return {
    ...message,
    text: redactAddresses(message.text),
    body: redactAddresses(message.body),
    shares: message.shares.map((share) => ({ kind: share.kind, url: safeShareAddress(share) })),
    card: message.card
      ? {
          ...message.card,
          title: message.card.title ? redactAddresses(message.card.title) : message.card.title,
          description: message.card.description ? redactAddresses(message.card.description) : message.card.description,
          url: message.card.url ? redactAddresses(message.card.url) : message.card.url,
        }
      : null,
  };
}

function emptyOutcome(message: NormalizedMessage, overrides: Partial<IncomingOutcome> = {}): IncomingOutcome {
  return {
    handled: false,
    duplicate: false,
    intent: message.intent,
    message: publicMessage(message),
    reply: null,
    row: null,
    answer: null,
    filed: [],
    skipped: [],
    taskId: null,
    reading: null,
    ...overrides,
  };
}

function titleOf(item: { title?: string | null; url: string }): string {
  return clip(oneLine(item.title || item.url), 200);
}

function skippedLines(skipped: ShareFileResult["skipped"], language: "zh" | "en"): string[] {
  return skipped.slice(0, 3).map((entry) =>
    language === "zh" ? `未收藏：${entry.url} — ${entry.reason}` : `Not filed: ${entry.url} — ${entry.reason}`,
  );
}

function titleForSave(message: NormalizedMessage): string | null {
  const title = message.card?.title?.trim();
  return title ? redactAddresses(title) : null;
}

/**
 * What the shared conversation records as the person's message.
 *
 * A share — forwarded, pasted or chosen in an app — is external material. Its sentences must not
 * enter the thread as something the person said, because memory and triage read the thread. The
 * record keeps the title the share carried and the canonical addresses that were filed, never the
 * body, a command or a signed address.
 */
function recordTextOf(message: NormalizedMessage): string {
  const source = filingText(message);
  const title = titleForSave(message) ??
    (isShareWithTitle(source) ? shareTitleFrom(source, message.shares) : null);
  const addresses = message.shares.map(safeShareAddress).filter(Boolean);
  return [redactAddresses(title ?? ""), ...addresses].filter(Boolean).join("\n") || "分享";
}

/** The share itself, without the command prefix that selected it. */
function filingText(message: NormalizedMessage): string {
  if (message.command === "read") return message.body.replace(/^\/read(?:@\w+)?\s*/i, "").trim();
  if (message.command === "paper-save") return message.body.replace(/^\/paper(?:@\w+)?\s+save\s*/i, "").trim();
  return message.body;
}

/** One receipt for every channel: what was saved, what was not, and what was deliberately not read. */
function receipt(result: ShareFileResult, language: "zh" | "en", disabled = false): string {
  if (!result.filed.length) {
    const lines = skippedLines(result.skipped, language);
    if (lines.length) return lines.join("\n");
    return language === "zh" ? "这条消息里没有可收藏的链接。" : "This message carried no link to save.";
  }
  const lines: string[] = [];
  for (const entry of result.filed) {
    const how = entry.created
      ? (language === "zh" ? "已存入知识库" : "Saved")
      : (language === "zh" ? "知识库已有记录" : "Already in the library, kept the existing row");
    lines.push(language === "zh" ? `${how}：${titleOf(entry.item)}` : `${how}: ${titleOf(entry.item)}`);
    lines.push(entry.item.url);
  }
  lines.push(...skippedLines(result.skipped, language));
  const hasArticle = result.filed.some((entry) => entry.kind === "wechat-article");
  const hasXhs = result.filed.some((entry) => entry.kind === "xiaohongshu");
  const hasX = result.filed.some((entry) => entry.kind === "x");
  const hasWeb = result.filed.some((entry) => entry.kind === "other");
  if (disabled) return lines.join("\n");
  if (hasArticle) {
    lines.push(language === "zh"
      ? "本次仅收藏链接。发送 /read 加文章链接可尝试读取正文。"
      : "Only the link was saved. Send /read <link> to try reading the page.");
  }
  if (hasXhs) {
    lines.push(language === "zh"
      ? "只保存了分享文字和链接，本次没有读取正文。发送 /read 加链接可读取正文。"
      : "Only the shared text and link were saved; the page was not read. Send /read <link> to read it.");
  }
  if (hasX) {
    lines.push(language === "zh"
      ? "只保存了链接，帖子本身没有读取。"
      : "Only the link was saved; the post itself was not read.");
  }
  if (hasWeb) {
    lines.push(language === "zh"
      ? "只保存了网页或 PDF 链接，本次没有读取正文。"
      : "Only the web or PDF link was saved; the page was not read.");
  }
  return lines.join("\n");
}

function articleReply(name: string, language: "zh" | "en"): string {
  const safe = clip(oneLine(redactAddresses(name)), 100);
  return language === "zh"
    ? `已收到《${safe}》，链接已收藏，正在读取正文，稍后发来速览和选项。你可以继续发消息。`
    : `Reading “${safe}”. The link was saved; the page is being read now and the brief will follow.`;
}

import { deliverReceipt } from './receipt-delivery';

async function sendReceipt(outcome: IncomingOutcome, opts: IncomingOptions, started: StartedSourceReading, same: boolean) {
  if (started.created || started.retried || same) opts.onTask?.(started.task);
  if (opts.deliver && outcome.reply) {
    const id = outcome.answer?.id;
    if (id) await deliverReceipt(id, () => opts.deliver!(outcome.reply!));
    else await opts.deliver(outcome.reply);
  }
  return outcome;
}

async function deliverText(text: string, opts: IncomingOptions, conversation: string | null): Promise<ThreadRow | null> {
  const row = opts.record === false ? null : hostSay(text, conversation, "status");
  if (opts.deliver) await opts.deliver(text);
  return row;
}

/**
 * Handles a message whose intent is share/read/save. Any other intent returns `handled: false`, so a
 * channel keeps its existing chat, command, card and attachment paths untouched.
 */
export async function handleIncomingMessage(input: IncomingMessage, opts: IncomingOptions): Promise<IncomingOutcome> {
  const message = normalizeIncomingMessage(input);
  if (message.intent === "chat" || message.intent === "command") return emptyOutcome(message);
  if (!message.shares.length) return emptyOutcome(message);

  const language = opts.language ?? "en";
  // A stale conversation pointer is not an error and not a reason to write into a neighbour's
  // conversation: the share is still filed, it just carries no conversation provenance.
  const conversation = opts.conversation && db().task(opts.conversation) ? opts.conversation : null;
  const key = messageKey(message, opts);
  if (key && !opts.digest) opts = {...opts,digest:new Bun.CryptoHasher('sha256').update(JSON.stringify([message.sender,message.text,message.card,message.intent])).digest('hex')};
  if (key) {
    const seen = db().delivery(key, opts.digest);
    if (seen.state === "conflict") throw new Error("this message id was already used for a different message; nothing was executed");
    if (seen.state === "replay") {
      const stored = seen.response as Record<string, unknown> | null;
      const row = typeof stored?.rowId === "number" ? db().threadRow(stored.rowId) : null;
      const answer = typeof stored?.answerId === "number" ? db().threadRow(stored.answerId) : null;
      if (answer && opts.deliver && typeof stored?.reply === 'string') {
        const reply = stored.reply;
        await deliverReceipt(answer.id, () => {
          const task = answer.taskId ? db().task(answer.taskId) : null;
          if (task) opts.onTask?.(task);
          return opts.deliver!(reply);
        });
      }
      const filed: FiledShare[] = [];
      for (const entry of Array.isArray(stored?.filed) ? stored.filed : []) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        const item = typeof record.sourceId === "string" ? db().savedSource(record.sourceId) : null;
        if (!item || typeof record.url !== "string" || typeof record.kind !== "string" || typeof record.created !== "boolean") continue;
        filed.push({ url: record.url, kind: record.kind as ShareKind, item, created: record.created });
      }
      const skipped = Array.isArray(stored?.skipped)
        ? stored.skipped.filter((entry): entry is ShareFileResult["skipped"][number] =>
            !!entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).url === "string" &&
            typeof (entry as Record<string, unknown>).kind === "string" && typeof (entry as Record<string, unknown>).reason === "string")
        : [];
      return emptyOutcome(message, {
        handled: true,
        duplicate: true,
        intent: (stored?.intent as MessageIntent | undefined) ?? message.intent,
        reply: typeof stored?.reply === "string" ? stored.reply : null,
        row,
        answer,
        filed,
        skipped,
        taskId: typeof stored?.taskId === "string" ? stored.taskId : null,
        reading: stored?.reading ? stored.reading as ReadingTarget : null,
      });
    }
  }

  const shares = message.shares;
  const readSetting = typeof opts.read === "object" && opts.read
    ? opts.read
    : { article: opts.read === true, xhs: opts.read === true, x: opts.read === true };
  const explicitRead = message.intent === "read";
  const decisionFor = (share: Share): ContentReadingDecision | null => {
    const kind = readingSourceKindOf(share.url);
    if (!kind) return null;
    const channelAuto = kind === "wechat-article" || kind === "web" || kind === "pdf"
      ? readSetting.article === true
      : kind === "xiaohongshu"
        ? readSetting.xhs === true
        : kind === "x"
          ? readSetting.x === true
          : false;
    return resolveContentReading(kind, { channel: { auto: channelAuto, source: "channel" } });
  };
  const wantsReading = (share: Share): boolean => {
    if (message.intent === "save") return false;
    const decision = decisionFor(share);
    if (!decision || !decision.allowed) return false;
    return explicitRead || decision.auto;
  };
  // One link and one reading ask is one task. A message with several links is still filed, but it is
  // never read wholesale: the person has to say which one they mean.
  const readingShare = shares.length === 1 && wantsReading(shares[0]!) ? shares[0]! : null;
  const readingKind = readingShare ? readingSourceKindOf(readingShare.url) : null;
  const soleDecision = shares.length === 1 ? decisionFor(shares[0]!) : null;
  const readingDisabled = !!soleDecision && !soleDecision.allowed && message.intent !== "save";
  const allowWeb = explicitRead || message.source === "app-share" || message.source === "link-card";

  // The message is durable before the first side effect. A crash during filing loses the bookmark at
  // worst; the person's message and the failure still have a record.
  const durable = readingShare && readingKind && !(readingKind === 'xiaohongshu' && opts.reader);
  let row = opts.record === false || durable ? null : personSaid(recordTextOf(message), conversation);

  if (readingShare && readingKind) {
    let filed: FiledShare[] = [];
    let skipped: ShareFileResult["skipped"] = [];
    let sourceId: string | null = null;
    let sourceCreated = false;
    if (readingKind !== "wechat-article") {
      try {
        const result = await fileSelectedShares(
          {
            text: filingText(message),
            shares: message.shares,
            title: titleForSave(message),
            titleSource: titleForSave(message) ? "share" : undefined,
            channel: message.channel,
            from: message.sender ?? null,
            taskId: conversation,
            allowWeb: true,
          },
          opts.actor,
        );
        filed = result.filed;
        skipped = result.skipped;
        const entry = result.filed.find((item) => item.kind === readingShare.kind) ?? result.filed[0];
        sourceId = entry?.item.id ?? null;
        sourceCreated = entry?.created ?? false;
      } catch (error) {
        if (!row && opts.record !== false) row = personSaid(recordTextOf(message), null);
        const reply = language === "zh"
          ? `没有收藏这条分享（${(error as Error).message}），因此没有开始读取。`
          : `The share was not filed (${(error as Error).message}), so reading did not start.`;
        const answer = await deliverText(reply, opts, conversation);
        const outcome = emptyOutcome(message, { handled: true, intent: message.intent, reply, row, answer });
        if (key) db().remember(key, storeOutcome(outcome), opts.digest);
        return outcome;
      }
    }

    // A channel that supplied its own reader (the plugin seam used by the customer-service bridge,
    // Telegram and tests) keeps the existing synchronous read-and-reply behaviour. Production without
    // an injected reader goes through the durable reading task below.
    if (readingKind === "xiaohongshu" && opts.reader && sourceId) {
      const source = db().savedSource(sourceId);
      if (source) {
        const saved = savedXhsShareOf(source);
        const already = xhsAlreadyRead(saved);
        let reply: string;
        if (!explicitRead && already) {
          reply = [xhsSavedReply([saved], language), xhsNotePreview(saved, language)].filter(Boolean).join("\n");
        } else {
          const receipt = xhsReceiptText([saved], language);
          await deliverText(receipt, opts, conversation);
          try {
            const read = await readSavedXhsShare(saved, { reader: opts.reader, timeoutMs: opts.timeoutMs, actor: { device: opts.actor.device } });
            reply = xhsReadReply([saved], [read], language);
          } catch (error) {
            reply = `${xhsSavedReply([saved], language)}\n${language === "zh" ? "读取正文失败" : "Reading the page failed"}: ${(error as Error).message}`;
          }
        }
        const answer = await deliverText(reply, opts, conversation);
        const outcome = emptyOutcome(message, {
          handled: true,
          intent: message.intent,
          reply,
          row,
          answer,
          filed,
          skipped,
          reading: { url: saved.canonicalUrl, kind: "xiaohongshu", sourceId, created: sourceCreated, taskId: null, cached: true },
        });
        if (key) db().remember(key, storeOutcome(outcome), opts.digest);
        return outcome;
      }
    }

    try {
      if (key && db().delivery(key,opts.digest).state !== 'new') return handleIncomingMessage(input,opts);
      const committed = deferWake(() => deferBus(() => db().tx(() => {
      const started: StartedSourceReading = startSourceReading({
        pinnedConversationId: opts.pinnedConversationId,
        recordedShare: true,
        url: readingShare.url,
        kind: readingKind,
        title: titleForSave(message),
        text: filingText(message),
        language,
        delivery: "summarize",
        actor: opts.actor,
        sourceId,
        channel: message.channel,
        conversationId: message.conversationId,
        parallel: opts.parallel,
        reader: opts.reader,
        xreader: opts.xreader,
        timeoutMs: opts.timeoutMs,
        forceNew: explicitRead,
      });
      if (readingKind === "wechat-article") {
        filed = [{ url: started.source.url, kind: readingShare.kind, item: started.source, created: started.sourceCreated }];
      }
      const sameConversation = (started.task.meta.readingChannel ?? "") === message.channel &&
        ((started.task.meta.readingConversationId ?? "") === message.conversationId ||
          (started.task.meta.readingOwner ?? "") === opts.actor.device);
      if (opts.pinnedConversationId) bindReading(opts.pinnedConversationId, started.task.id, opts.actor, started.created);
      else if (started.created) db().db.query("UPDATE conversations SET kind='standalone',task_id=NULL WHERE execution_id=?").run(started.task.id);
      if (opts.record !== false) row = personSaid(recordTextOf(message), started.task.id);
      const label = readingSourceLabel(readingKind, language);
      const title = clip(oneLine(started.title), 80);
      const reply = started.cached
        ? (language === "zh"
            ? `这条${label}已有阅读记录（#${started.task.id}）：${title}。本次没有重复读取。`
            : `This ${label} already has a saved reading (#${started.task.id}): ${title}. It was not read again.`)
        : started.retried
          ? (language === "zh"
              ? `已重新开始读取${label}（#${started.task.id}）：${title}。`
              : `Retrying the ${label} reading (#${started.task.id}): ${title}.`)
          : started.reused
            ? (language === "zh"
                ? `这条${label}已在读取中（#${started.task.id}），完成后会发到原会话。`
                : `This ${label} is already being read (#${started.task.id}); the result will go to the conversation that started it.`)
            : readingKind === "wechat-article"
              ? articleReply(started.title, language)
              : (language === "zh"
                  ? `已收藏${label}《${title}》，正在读取正文，稍后发来速览。#${started.task.id}`
                  : `Reading the ${label} “${title}”. The link was saved; the brief will follow. #${started.task.id}`);
      const answer = opts.record === false ? null : hostSay(reply, started.task.id, 'status');
      const outcome = emptyOutcome(message, {
        handled: true,
        intent: message.intent === "read" ? "read" : "share",
        reply,
        row,
        answer,
        filed,
        skipped,
        taskId: started.task.id,
        reading: {
          url: started.url,
          kind: readingKind,
          sourceId: started.source.id,
          created: sourceCreated || started.sourceCreated,
          taskId: started.task.id,
          cached: started.cached,
          retried: started.retried,
        },
      });
      db().db.query('INSERT INTO share_bindings(delivery_key,actor,channel,scope,source_id,task_id,row_id,answer_id) VALUES(?,?,?,?,?,?,?,?)')
        .run(key,opts.actor.device,message.channel,message.conversationId,started.source.id,started.task.id,row?.id ?? null,answer?.id ?? null);
      if (answer && opts.deliver) db().db.query("INSERT INTO receipt_delivery VALUES(?,'pending',0)").run(answer.id);
      if (key) db().remember(key, storeOutcome(outcome), opts.digest);
      return {outcome,started,sameConversation};
      })));
      return sendReceipt(committed.outcome,opts,committed.started,committed.sameConversation);
    } catch (error) {
      if (opts.pinnedConversationId) throw error;
      if (opts.record !== false) row = personSaid(recordTextOf(message), null);
      const reply = language === "zh"
        ? `已收藏，但未能开始读取（${(error as Error).message}）。可以稍后重试。`
        : `Saved, but the reading task could not start (${(error as Error).message}). You can try again later.`;
      const answer = await deliverText(reply, opts, conversation);
      const outcome = emptyOutcome(message, {
        handled: true,
        intent: message.intent,
        reply,
        row,
        answer,
        filed,
        skipped,
        reading: sourceId ? { url: readingShare.url, kind: readingKind, sourceId, created: sourceCreated, taskId: null } : null,
      });
      if (key) db().remember(key, storeOutcome(outcome), opts.digest);
      return outcome;
    }
  }

  let result: ShareFileResult;
  try {
    result = await fileSelectedShares(
      {
        text: filingText(message),
        shares: message.shares,
        title: titleForSave(message),
        titleSource: titleForSave(message) ? "share" : undefined,
        channel: message.channel,
        from: message.sender ?? null,
        taskId: conversation,
        allowWeb,
      },
      opts.actor,
    );
  } catch (error) {
    const reply = language === "zh"
      ? `没有收藏这条分享（${(error as Error).message}）。`
      : `The share was not filed (${(error as Error).message}).`;
    const answer = await deliverText(reply, opts, conversation);
    const outcome = emptyOutcome(message, { handled: true, intent: message.intent, reply, row, answer });
    if (key) db().remember(key, storeOutcome(outcome), opts.digest);
    return outcome;
  }

  const reading: ReadingTarget | null = result.filed[0]
    ? {
        url: result.filed[0].item.url,
        kind: readingSourceKindOf(result.filed[0].item.url) ?? "web",
        sourceId: result.filed[0].item.id,
        created: result.filed[0].created,
        taskId: null,
      }
    : null;
  let reply = receipt(result, language, readingDisabled);
  if (!readingDisabled && message.intent === "share" && shares.length === 1 && reading?.kind === "xiaohongshu" && !soleDecision?.auto) {
    reply += language === "zh" ? "\n小红书自动读取未开启，可在设置 → 通用 → 内容读取中更改。" : "\nAutomatic Xiaohongshu reading is off. Change it in Settings → General → Content reading.";
  }
  if (explicitRead && shares.length > 1) {
    reply += language === "zh"
      ? "\n这条消息有多条链接，请单独发送要读取的那一条。"
      : "\nThis message carried more than one link; send the one to read on its own.";
  }
  if (readingDisabled) {
    reply += language === "zh"
      ? "\n内容读取已在设置中禁用，本次只保存了链接。"
      : "\nContent reading is disabled in Settings, so only the link was saved.";
  }

  const answer = await deliverText(reply, opts, conversation);
  const outcome = emptyOutcome(message, {
    handled: true,
    intent: message.intent,
    reply,
    row,
    answer,
    filed: result.filed,
    skipped: result.skipped,
    taskId: reading?.taskId ?? null,
    reading,
  });
  if (key) db().remember(key, storeOutcome(outcome), opts.digest);
  return outcome;
}

/** The small, replayable part of an outcome; the full row and item objects are re-read by id. */
function storeOutcome(outcome: IncomingOutcome): Record<string, unknown> {
  return {
    intent: outcome.intent,
    reply: outcome.reply,
    rowId: outcome.row?.id ?? null,
    answerId: outcome.answer?.id ?? null,
    taskId: outcome.taskId,
    reading: outcome.reading,
    // Keep the canonical address, never the signed share URL, in a replayable record.
    filed: outcome.filed.map((entry) => ({ url: entry.item.url, kind: entry.kind, created: entry.created, sourceId: entry.item.id })),
    skipped: outcome.skipped,
  };
}
