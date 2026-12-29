import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { bus } from "./bus";
import type { Actor, IntakeResult } from "./engine/tasks";
import { intakeMessage } from "./engine/intake";
import { statusSummary, taskStatus } from "./engine/host";
import type { LookupDeps } from "./lookup";
import { db } from "./store";
import { oneLine } from "./urls";
import { safeWechatError, wechatConfig, wechatProblem, type WechatConfig } from "./wechat-config";
import { readingAbstractText } from "./reading-abstract";
import { readingReport } from "./reading-report";
import { readingCardText, routeReading } from "./reading-flow";
import { queueWechatReading } from "./wechat-reading";
import { decodeHtml, wechatArticleUrls, type WechatArticle } from "./wechat-article";
import { wechatInbox, type WechatIntakeResult } from "./wechat-intake";
import { articleReportLines } from "./article-report";
import { resolveContentReading } from "./content-policy";

/**
 * WeChat Official Account bridge: one opt-in callback listener, no main-daemon exposure.
 *
 * The listener verifies the official signature (and decrypts in safe mode), answers the URL check,
 * serves only allowlisted OpenIDs, and feeds the same paper inbox as the web, CLI and Telegram. It
 * never grants full trust: a WeChat sender is a standard-scope actor. A passive reply is returned
 * within WeChat's five-second window; if processing runs longer, the callback acknowledges and the
 * result is sent with the customer-service API when AppSecret is configured, or is left in VicBot.
 */

const MAX_BODY = 1_000_000;
const MAX_TEXT_BYTES = 1800;
const MAX_WORK_MS = 3800;
/** WeChat timestamps are seconds; a signed request older than this is refused. */
const MAX_SKEW_SEC = 300;

export const WECHAT_HELP = `VicBot paper inbox
Send a paper link (DOI, arXiv or publisher URL), or forward a WeChat article card.
/read <article link> fetches a WeChat article page, extracts metadata/evidence and starts article understanding.
/paper save <link> saves and recalls without starting a briefing or content understanding.
/id shows your OpenID.
Only allowlisted WeChat users are served. Open VicBot for the full record and briefing.`;

export const WECHAT_CHAT_HELP = `VicBot
Send a message to start or continue a conversation.
/new <message> starts a new conversation.
/status shows current work.
/paper <post> saves a paper and starts a briefing.
/paper save <post> saves without a briefing.
/read <WeChat article link> opts into fetching that article and understanding its evidence.
/id shows your OpenID.
/help shows this text.

Only allowlisted WeChat users are served. Reports stay in VicBot unless the account has a verified
enterprise customer-service channel.`;

function helpFor(cfg: WechatConfig): string {
  return cfg.chat ? WECHAT_CHAT_HELP : WECHAT_HELP;
}

export interface WechatState {
  /** Conversation root → the OpenID that started it, for final reports. */
  rootOpenid: Map<string, string>;
  /** The conversation a WeChat user is currently continuing when chat mode is enabled. */
  current: Map<string, string>;
}

export function newWechatState(): WechatState {
  return { rootOpenid: new Map(), current: new Map() };
}

export interface WechatMessage {
  mediaId?: string | null;
  to: string;
  from: string;
  type: string;
  content: string;
  title: string | null;
  description: string | null;
  url: string | null;
  event: string | null;
  msgId: string | null;
  createTime: number | null;
}

export type WechatSender = (openid: string, text: string) => Promise<boolean>;

export interface WechatDeps {
  now?: () => number;
  deadlineMs?: number;
  send?: WechatSender | null;
  article?: (url: string) => Promise<WechatArticle>;
  lookup?: LookupDeps;
  /** Override article fetching for one request; defaults to the account config. */
  readArticle?: boolean;
  fetch?: typeof fetch;
}

// ── signatures, encryption and XML ───────────────────────────────────────

export function wechatSignature(token: string, timestamp: string, nonce: string, encrypt?: string | null): string {
  const parts = [token, timestamp, nonce];
  if (encrypt) parts.push(encrypt);
  parts.sort();
  return createHash("sha1").update(parts.join("")).digest("hex");
}

function sameHex(a: string, b: string): boolean {
  const left = Buffer.from(a.toLowerCase(), "utf8");
  const right = Buffer.from(b.toLowerCase(), "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifyWechatSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypt: string | null,
  signature: string | null,
): boolean {
  if (!signature || !timestamp || !nonce) return false;
  return sameHex(wechatSignature(token, timestamp, nonce, encrypt), signature);
}

function keyBytes(aesKey: string): Buffer {
  const key = Buffer.from(`${aesKey}=`, "base64");
  if (key.length !== 32) throw new Error("the WeChat AES key is not 32 bytes");
  return key;
}

function unpad(buf: Buffer): Buffer {
  const pad = buf.at(-1) ?? 0;
  if (pad < 1 || pad > 32 || pad > buf.length) throw new Error("bad WeChat padding");
  for (let i = buf.length - pad; i < buf.length; i++) if (buf[i] !== pad) throw new Error("bad WeChat padding");
  return buf.subarray(0, buf.length - pad);
}

/** Decrypt an official WeChat AES envelope and verify the AppID inside it. */
export function decryptWechat(encrypted: string, aesKey: string, appId: string | null): string {
  const key = keyBytes(aesKey);
  const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  const plain = unpad(Buffer.concat([decipher.update(Buffer.from(encrypted, "base64")), decipher.final()]));
  if (plain.length < 20) throw new Error("the WeChat envelope is too short");
  const len = plain.readUInt32BE(16);
  if (len < 1 || 20 + len > plain.length) throw new Error("the WeChat envelope has a bad length");
  const xml = plain.subarray(20, 20 + len).toString("utf8");
  const gotApp = plain.subarray(20 + len).toString("utf8");
  if (appId && gotApp !== appId) throw new Error("the WeChat envelope belongs to another AppID");
  return xml;
}

/** Encrypt a passive reply for safe mode. */
export function encryptWechat(xml: string, aesKey: string, appId: string | null): string {
  const key = keyBytes(aesKey);
  const prefix = Buffer.alloc(20);
  randomBytes(16).copy(prefix, 0);
  prefix.writeUInt32BE(Buffer.byteLength(xml, "utf8"), 16);
  const plain = Buffer.concat([prefix, Buffer.from(xml, "utf8"), Buffer.from(appId ?? "", "utf8")]);
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString("base64");
}

function cdata(value: string): string {
  return `<![CDATA[${value.replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Read one flat WeChat XML field. DTDs and entities are rejected before any field is read. */
export function tagValue(xml: string, tag: string): string | null {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("XML declarations and entities are not accepted");
  const safe = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<${safe}(?:\\s[^>]*)?>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))\\s*</${safe}>`, "i");
  const m = re.exec(xml);
  if (!m) return null;
  return decodeHtml((m[1] ?? m[2] ?? "").trim());
}

export function parseWechatMessage(xml: string): WechatMessage {
  return {
    to: tagValue(xml, "ToUserName") ?? "",
    from: tagValue(xml, "FromUserName") ?? "",
    type: tagValue(xml, "MsgType") ?? "",
    ...(tagValue(xml, "MediaId") ? { mediaId: tagValue(xml, "MediaId") } : {}),
    content: tagValue(xml, "Content") ?? "",
    title: tagValue(xml, "Title"),
    description: tagValue(xml, "Description"),
    url: tagValue(xml, "Url"),
    event: tagValue(xml, "Event"),
    msgId: tagValue(xml, "MsgId"),
    createTime: Number(tagValue(xml, "CreateTime") ?? "") || null,
  };
}

export function textReplyXml(to: string, from: string, text: string, createTime: number): string {
  return [
    "<xml>",
    `<ToUserName>${cdata(to)}</ToUserName>`,
    `<FromUserName>${cdata(from)}</FromUserName>`,
    `<CreateTime>${createTime}</CreateTime>`,
    `<MsgType>${cdata("text")}</MsgType>`,
    `<Content>${xmlEscape(text)}</Content>`,
    "</xml>",
  ].join("");
}

export function encryptedReplyXml(encrypt: string, signature: string, timestamp: string, nonce: string): string {
  return [
    "<xml>",
    `<Encrypt>${cdata(encrypt)}</Encrypt>`,
    `<MsgSignature>${cdata(signature)}</MsgSignature>`,
    `<TimeStamp>${timestamp}</TimeStamp>`,
    `<Nonce>${cdata(nonce)}</Nonce>`,
    "</xml>",
  ].join("");
}

// ── customer-service delivery ────────────────────────────────────────────

interface TokenCache {
  key: string;
  token: string;
  until: number;
}

let tokenCache: TokenCache | null = null;
const inflight = new Map<string, Promise<string>>();

function clipUtf8(text: string, max = MAX_TEXT_BYTES): string {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(`${out}${ch}…`, "utf8") > max) break;
    out += ch;
  }
  return `${out}…`;
}

/** Split a long report under the customer-service text limit, preferring paragraph boundaries. */
export function splitWechatText(text: string, max = MAX_TEXT_BYTES): string[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  const out: string[] = [];
  let rest = clean;
  while (Buffer.byteLength(rest, "utf8") > max) {
    let cut = -1;
    let bytes = 0;
    for (let i = 0; i < rest.length; i++) {
      bytes += Buffer.byteLength(rest[i]!, "utf8");
      if (bytes > max) break;
      if (rest[i] === "\n") cut = i;
    }
    if (cut < 0) {
      let end = 0;
      let used = 0;
      for (const ch of rest) {
        const n = Buffer.byteLength(ch, "utf8");
        if (used + n > max) break;
        used += n;
        end += ch.length;
      }
      cut = end;
    }
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

async function wechatJson(cfg: WechatConfig, path: string, init: RequestInit, deps: WechatDeps): Promise<Record<string, unknown>> {
  const doFetch = deps.fetch ?? fetch;
  const res = await doFetch(`${cfg.api}${path}`, init);
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) throw new Error(`WeChat HTTP ${res.status}`);
  if (!data) throw new Error("WeChat returned no JSON");
  if (typeof data.errcode === "number" && data.errcode !== 0) {
    throw new Error(`WeChat error ${data.errcode}: ${String(data.errmsg ?? "unknown")}`);
  }
  return data;
}

export async function wechatAccessToken(cfg: WechatConfig, deps: WechatDeps = {}): Promise<string> {
  if (!cfg.appId || !cfg.appSecret) throw new Error("AppID and AppSecret are required for customer-service messages");
  const key = `${cfg.api}|${cfg.appId}|${cfg.appSecret}`;
  if (tokenCache?.key === key && tokenCache.until > Date.now()) return tokenCache.token;
  const data = await wechatJson(
    cfg,
    `/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(cfg.appId)}&secret=${encodeURIComponent(cfg.appSecret)}`,
    { method: "GET" },
    deps,
  );
  const token = typeof data.access_token === "string" ? data.access_token : "";
  if (!token) throw new Error("WeChat returned no access token");
  const expires = typeof data.expires_in === "number" ? data.expires_in : 7200;
  tokenCache = { key, token, until: Date.now() + Math.max(60, expires - 300) * 1000 };
  return token;
}

/** A sender exists only when AppSecret is configured. */
export function wechatSender(cfg: WechatConfig, deps: WechatDeps = {}): WechatSender | null {
  if (!cfg.appId || !cfg.appSecret) return null;
  return async (openid, text) => {
    const parts = splitWechatText(text);
    if (!parts.length) return true;
    for (const part of parts) {
      let token = await wechatAccessToken(cfg, deps);
      const send = (access: string) =>
        wechatJson(
          cfg,
          `/cgi-bin/message/custom/send?access_token=${encodeURIComponent(access)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ touser: openid, msgtype: "text", text: { content: part } }),
          },
          deps,
        );
      try {
        await send(token);
      } catch (err) {
        const message = (err as Error).message;
        if (!/error (?:40001|42001|40014)\b/.test(message)) throw err;
        tokenCache = null;
        token = await wechatAccessToken(cfg, deps);
        await send(token);
      }
    }
    return true;
  };
}

// ── message handling ─────────────────────────────────────────────────────

const actorFor = (openid: string): Actor => ({ device: `wechat:${openid}`, scope: "standard" });

function allowlistReply(cfg: WechatConfig, openid: string): string {
  return cfg.openIds.size === 0
    ? `VicBot's WeChat allowlist is empty. Your OpenID is ${openid}. Add it to VICBOT_WECHAT_OPENIDS and restart VicBot.`
    : `This VicBot is private. Your OpenID is ${openid}; ask the owner to add it to VICBOT_WECHAT_OPENIDS.`;
}

function formatIntake(r: WechatIntakeResult, canSend: boolean): string {
  const lines = [
    `${r.created ? "Saved" : "Already saved; existing note kept"}: ${oneLine(r.item.title ?? r.item.url).slice(0, 180)}`,
    r.item.url,
  ];
  if (r.article) {
    lines.push(`WeChat article: ${r.article.url}`);
    if (!r.article.fetched) lines.push(`Article read: ${r.article.note ?? "could not read the article"}`);
    lines.push(...articleReportLines(r.item));
    if (!r.paperFound) lines.push("No paper link was selected; the article metadata and available evidence were saved.");
  } else if (!r.paperFound) {
    lines.push("Article page not read; the card was saved. Send /read <link> to extract its content.");
  }
  if (r.lookupNote) lines.push(`Note: ${r.lookupNote}`);
  if (r.matches.length) {
    lines.push("", `Related saved record${r.matches.length === 1 ? "" : "s"}: ${r.matches.length}`);
    for (const m of r.matches.slice(0, 3)) lines.push(`- ${oneLine(m.item.title ?? m.item.url).slice(0, 140)} — ${m.why.join("; ")}`);
  } else lines.push("", "No related saved record.");
  if (r.notes.length) {
    lines.push("", `Related memory note${r.notes.length === 1 ? "" : "s"}: ${r.notes.length}`);
    for (const n of r.notes.slice(0, 2)) lines.push(`- ${n.note.key} — ${n.why.join("; ")}`);
  }
  if (r.task)
    lines.push(
      "",
      `Briefing #${r.task.id} started. The report will be in VicBot${canSend ? "; I'll also send it here when the account allows." : "."}`,
    );
  if (r.understandingTask) lines.push("", `Article understanding #${r.understandingTask.id} started (${r.understandingTask.status}).`);
  return clipUtf8(lines.join("\n"));
}

function rawFromMessage(msg: WechatMessage): string {
  if (msg.type === "link") {
    return [
      msg.title ? `Title: ${oneLine(msg.title).slice(0, 200)}` : "",
      msg.description ? oneLine(msg.description).slice(0, 800) : "",
      msg.url ?? "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return msg.content.trim();
}

function hasPaperCandidate(text: string): boolean {
  return /https?:\/\//i.test(text) || /\b10\.\d{4,9}\//.test(text) || /\barxiv\b/i.test(text);
}

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function hostReplySince(after: number): string | null {
  return (
    db()
      .thread(after, 30)
      .filter((r) => r.author === "host" && r.delivery === "sent" && r.kind !== "card")
      .at(-1)?.text ?? null
  );
}

function bindWechatConversation(state: WechatState, task: { id: string; rootId: string }, openid: string): void {
  state.current.set(openid, task.id);
  state.rootOpenid.set(task.rootId, openid);
  const root = db().task(task.rootId);
  if (root && root.meta.wechatOpenid !== openid) {
    db().patchTask(root.id, { meta: { ...root.meta, wechatOpenid: openid } });
  }
}

function openidForRoot(state: WechatState, root: string): string | null {
  return state.rootOpenid.get(root) ?? db().task(root)?.meta.wechatOpenid ?? null;
}

function formatChatResult(result: IntakeResult, openid: string, state: WechatState, before: number, canSend: boolean): string {
  if (result.answer) return clipUtf8(result.answer.text);
  if (result.task) {
    bindWechatConversation(state, result.task, openid);
    const route = result.task.route ? `${result.task.route} · ${result.task.effort}` : "waiting for a route";
    return clipUtf8(
      `#${result.task.id} ${result.task.title}\n${route}\n` +
        (result.task.route
          ? `Working in VicBot${canSend ? "; I'll send the report here when the account allows" : ""}.`
          : "Open VicBot to choose where this goes, or start over with /new."),
    );
  }
  if (result.note) {
    const taskId = result.row?.taskId ?? state.current.get(openid);
    if (taskId) {
      state.current.set(openid, taskId);
      const task = db().task(taskId);
      if (task) bindWechatConversation(state, task, openid);
      return clipUtf8(`Queued for #${taskId}; it reaches the task on its next turn.`);
    }
  }
  if (result.row?.frame?.decision === "ack" && result.row.frame.taskId) {
    return clipUtf8(`Noted in #${result.row.frame.taskId}.`);
  }
  return clipUtf8(hostReplySince(before) ?? "Noted.");
}

async function handleMessage(msg: WechatMessage, cfg: WechatConfig, state: WechatState, deps: WechatDeps): Promise<string> {
  if (!msg.from) return "";
  if (!cfg.openIds.has(msg.from)) return allowlistReply(cfg, msg.from);
  if (msg.type === "event") return msg.event === "subscribe" ? helpFor(cfg) : "";
  const image = msg.type === "image" && cfg.chat ? msg.mediaId : null;
  if (!image && msg.type !== "text" && msg.type !== "link") return helpFor(cfg);

  let body = image ? "请读取图片并总结其中的内容。" : rawFromMessage(msg);
  if (!body) return helpFor(cfg);
  if (/^\/(?:help|start)(?:@\w+)?(?:\s|$)/i.test(body)) return helpFor(cfg);
  if (/^\/id(?:@\w+)?(?:\s|$)/i.test(body)) return `Your WeChat OpenID is ${msg.from}.`;
  if (/^\/status(?:@\w+)?(?:\s|$)/i.test(body)) {
    const selected = state.current.get(msg.from);
    const current = selected && (db().task(selected)?.meta.mergedInto || selected);
    const task = current ? db().task(current) : null;
    return clipUtf8(task && task.status !== "cancelled" ? taskStatus(task) : statusSummary());
  }

  let fresh = false;
  if (/^\/new(?:@\w+)?(?:\s|$)/i.test(body)) {
    fresh = true;
    body = body.replace(/^\/new(?:@\w+)?\s*/i, "").trim();
  }
  if (!body) return helpFor(cfg);

  let brief = true;
  let read = false;
  let explicitPaper = false;
  if (/^\/read(?:@\w+)?(?:\s|$)/i.test(body)) {
    explicitPaper = true;
    read = true;
    body = body.replace(/^\/read(?:@\w+)?\s*/i, "").trim();
  }
  if (/^\/paper(?:@\w+)?(?:\s|$)/i.test(body)) {
    explicitPaper = true;
    body = body.replace(/^\/paper(?:@\w+)?\s*/i, "").trim();
    if (/^save\b/i.test(body)) {
      brief = false;
      body = body.slice(4).trim();
    }
  }
  if (/^\/[A-Za-z]/.test(body)) return "Unknown command. /help lists the commands.";
  // An explicit command always means paper intake. In chat mode, a plain link is ordinary
  // conversational input; paper-inbox-only mode keeps its existing link behaviour.
  const paper = explicitPaper || (!fresh && !cfg.chat && hasPaperCandidate(body));
  if (paper && (!body || (msg.type !== "link" && !hasPaperCandidate(body)))) return helpFor(cfg);
  if (!paper && !cfg.chat && msg.type !== "text") return helpFor(cfg);

  const key = msg.msgId ? `wechat:${cfg.appId ?? "plain"}:${msg.from}:${msg.msgId}` : null;
  if (key) {
    const cached = db().idempotent(key);
    if (typeof cached === "string") return cached;
    const running = inflight.get(key);
    if (running) {
      const got = await withDeadline(running, deps.deadlineMs ?? MAX_WORK_MS);
      return got ?? "Still processing; I'll send the result when it is ready.";
    }
  }

  const work = (async (): Promise<string> => {
    try {
      let reply: string;
      const articleDecision = resolveContentReading("wechat-article", { channel: { auto: deps.readArticle ?? cfg.readArticles, source: "channel" } });
      const wantsPage = read ? articleDecision.allowed : articleDecision.auto;
      // An explicit article provider owns its own fetch. Default callbacks enqueue Core work
      // immediately so WeChat does not have to wait for a publisher or a browser.
      const links = paper && brief && wantsPage && !deps.article ? wechatArticleUrls(body) : [];
      const decision = !paper && !fresh && msg.type === "text" ? routeReading(body, actorFor(msg.from), id => openidForRoot(state, id) === msg.from, state.current.get(msg.from)) : null;
      if (decision) reply = decision.reply || "请在原会话上传 PDF。";
      else if (!paper && !cfg.chat) return helpFor(cfg);
      else if (links.length === 1) {
        const reading = queueWechatReading(links[0]!, msg.title ?? "", actorFor(msg.from), "wechat:" + createHash("sha256").update(msg.from).digest("hex"));
        bindWechatConversation(state, db().task(reading.id)!, msg.from);
        reply = "已收藏，正在读取正文。" + (deps.send ? "稍后会发回这里。" : "请在客户端查看结果。") + " #" + reading.id;
      } else if (paper) {
        // An allowlisted sender explicitly asked for a paper; resolving public catalog metadata is
        // safe even at standard scope. Saving still happens if the catalog is unavailable.
        const r = await wechatInbox(body, { brief, allowCatalog: true, effort: "standard" }, actorFor(msg.from), {
          article: deps.article,
          lookup: deps.lookup,
          // `/paper save` never fetches a page; explicit `/read` or the account opt-in does.
          readArticle: brief && wantsPage,
        });
        if (r.task) {
          bindWechatConversation(state, r.task, msg.from);
        }
        if (r.understandingTask) bindWechatConversation(state, r.understandingTask, msg.from);
        reply = formatIntake(r, !!deps.send);
      } else {
        const before = db().thread(0, 1).at(-1)?.id ?? 0;
        const selected = fresh ? undefined : state.current.get(msg.from);
        const file = image ? await (await import("./attachments")).receiveWechatImage(cfg.api, await wechatAccessToken(cfg, deps), image, actorFor(msg.from), deps.fetch) : null;
        const result = await intakeMessage(body, {
          ...(file ? { attachments: [file.id] } : {}),
          parallel: "wechat:" + createHash("sha256").update(msg.from).digest("hex"),
          context: selected && (db().task(selected)?.meta.mergedInto || selected), fresh,
        }, actorFor(msg.from));
        reply = formatChatResult(result, msg.from, state, before, !!deps.send);
      }
      if (key) db().remember(key, reply);
      return reply;
    } catch (err) {
      const reply = clipUtf8(`${paper ? "Paper inbox" : "VicBot"}: ${(err as Error).message}`);
      if (key) db().remember(key, reply);
      return reply;
    }
  })();
  if (key) {
    inflight.set(key, work);
    void work.finally(() => {
      if (inflight.get(key) === work) inflight.delete(key);
    });
  }

  const got = await withDeadline(work, deps.deadlineMs ?? MAX_WORK_MS);
  if (got !== null) return got;
  void work
    .then(async (reply) => {
      if (deps.send) await deps.send(msg.from, reply);
    })
    .catch((err: unknown) => console.warn(`WeChat: ${safeWechatError(cfg, err)}`));
  return deps.send ? "Working on it; I'll send the result here." : "Working on it; open VicBot for the result.";
}

/** WeChat sends Unix seconds; a captured request outside the window is refused. */
function freshTimestamp(timestamp: string, nowMs: number): boolean {
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  return Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) <= MAX_SKEW_SEC;
}

async function verifyAndRead(
  req: Request,
  cfg: WechatConfig,
  deps: WechatDeps,
): Promise<{ msg: WechatMessage; encrypted: boolean } | Response> {
  const url = new URL(req.url);
  const raw = await req.text();
  if (!raw || Buffer.byteLength(raw, "utf8") > MAX_BODY) return new Response("Bad request", { status: 400 });
  const timestamp = url.searchParams.get("timestamp") ?? "";
  const nonce = url.searchParams.get("nonce") ?? "";
  if (!freshTimestamp(timestamp, deps.now?.() ?? Date.now())) return new Response("Stale request", { status: 400 });
  const encrypted = url.searchParams.get("encrypt_type") === "aes" || /<Encrypt\b/i.test(raw);
  let xml = raw;
  try {
    if (encrypted) {
      if (!cfg.aesKey) return new Response("Bad request", { status: 400 });
      const encrypt = tagValue(raw, "Encrypt");
      if (!encrypt) return new Response("Bad request", { status: 400 });
      if (!verifyWechatSignature(cfg.token, timestamp, nonce, encrypt, url.searchParams.get("msg_signature"))) {
        return new Response("Invalid signature", { status: 403 });
      }
      xml = decryptWechat(encrypt, cfg.aesKey, cfg.appId);
    } else {
      if (cfg.requireSafe) return new Response("Safe mode required", { status: 400 });
      if (!verifyWechatSignature(cfg.token, timestamp, nonce, null, url.searchParams.get("signature"))) {
        return new Response("Invalid signature", { status: 403 });
      }
    }
    return { msg: parseWechatMessage(xml), encrypted };
  } catch {
    return new Response("Bad request", { status: 400 });
  }
}

function verifyGet(req: Request, cfg: WechatConfig, deps: WechatDeps): Response {
  const url = new URL(req.url);
  const echostr = url.searchParams.get("echostr");
  const timestamp = url.searchParams.get("timestamp") ?? "";
  const nonce = url.searchParams.get("nonce") ?? "";
  if (!echostr) return new Response("Bad request", { status: 400 });
  if (!freshTimestamp(timestamp, deps.now?.() ?? Date.now())) return new Response("Stale request", { status: 400 });
  const msgSignature = url.searchParams.get("msg_signature");
  try {
    if (msgSignature) {
      if (!cfg.aesKey) return new Response("Bad request", { status: 400 });
      if (!verifyWechatSignature(cfg.token, timestamp, nonce, echostr, msgSignature)) return new Response("Invalid signature", { status: 403 });
      return new Response(decryptWechat(echostr, cfg.aesKey, cfg.appId), { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (!verifyWechatSignature(cfg.token, timestamp, nonce, null, url.searchParams.get("signature"))) {
      return new Response("Invalid signature", { status: 403 });
    }
    return new Response(echostr, { headers: { "content-type": "text/plain; charset=utf-8" } });
  } catch {
    return new Response("Bad request", { status: 400 });
  }
}

/** Compare the full Host header, normalizing only the default HTTP/HTTPS ports. */
function hostKey(value: string): string | null {
  try {
    const parsed = new URL(`http://${value}`);
    const port = parsed.port && parsed.port !== "80" && parsed.port !== "443" ? `:${parsed.port}` : "";
    return `${parsed.hostname.toLowerCase()}${port}`;
  } catch {
    return null;
  }
}

function hostMatches(req: Request, cfg: WechatConfig): boolean {
  const got = hostKey(req.headers.get("host") ?? new URL(req.url).host);
  const want = hostKey(cfg.publicHost);
  return !!got && got === want;
}

/** One callback request. Exported so the protocol can be tested without opening a listener. */
export async function handleWechatRequest(
  req: Request,
  cfg: WechatConfig,
  state: WechatState = newWechatState(),
  deps: WechatDeps = {},
): Promise<Response> {
  if (!hostMatches(req, cfg)) return new Response("Bad host", { status: 403 });
  if (req.method === "GET") return verifyGet(req, cfg, deps);
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const verified = await verifyAndRead(req, cfg, deps);
  if (verified instanceof Response) return verified;
  const { msg, encrypted } = verified;
  if (!msg.from) return new Response("Bad request", { status: 400 });
  const reply = await handleMessage(msg, cfg, state, deps);
  if (!reply) return new Response("success", { status: 200 });
  const now = deps.now?.() ?? Date.now();
  const plain = textReplyXml(msg.from, msg.to, reply, Math.floor(now / 1000));
  if (!encrypted || !cfg.aesKey) {
    return new Response(plain, { headers: { "content-type": "application/xml; charset=utf-8" } });
  }
  const timestamp = String(Math.floor(now / 1000));
  const nonce = randomBytes(8).toString("hex");
  const encryptedReply = encryptWechat(plain, cfg.aesKey, cfg.appId);
  const signature = wechatSignature(cfg.token, timestamp, nonce, encryptedReply);
  return new Response(encryptedReplyXml(encryptedReply, signature, timestamp, nonce), {
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
}

// ── final report forwarding and listener ─────────────────────────────────

/** Reports for conversations started in WeChat go back to the OpenID that started them. */
export function attachWechatForwarding(cfg: WechatConfig, state: WechatState, send: WechatSender): () => void {
  return bus.on((m) => {
    if (m.type === "card" && m.card.status === "open" && m.card.data?.readingStage && m.card.taskId) {
      const openid = openidForRoot(state, m.card.taskId);
      const body = readingCardText(m.card);
      if (openid && body) void send(openid, body).catch(err => console.warn(`WeChat: ${safeWechatError(cfg, err)}`));
      return;
    }
    if (m.type !== "thread" || m.updated || m.row.author !== "host" || m.row.delivery !== "sent" || !m.row.taskId) return;
    const task = db().task(m.row.taskId);
    const preview = m.row.kind === "say" && task?.meta.previewRowId === String(m.row.id) && task.meta.previewRequestId === task.meta.articleRequestId;
    if (preview && task?.meta.readingPhase === "choice") return;
    const abstract = task?.meta.readingAbstractRow === String(m.row.id) && task.meta.readingAbstractRequest === task.meta.articleRequestId && task.meta.readingPhase === "choice";
    if (!abstract && !preview && m.row.kind !== "report") return;
    const root = task?.rootId;
    const openid = root ? openidForRoot(state, root) : null;
    if (!openid) return;
    const source = task?.meta.articleSourceId ? db().savedSource(task.meta.articleSourceId) : null;
    const brief = source?.articleUnderstanding;
    const text = abstract && task ? readingAbstractText(task) : source && brief?.reportStyle === "guided" && brief.language === "zh" && brief.briefText === m.row.text ? readingReport(source, true) : m.row.text;
    void send(openid, text).catch((err: unknown) => console.warn(`WeChat: ${safeWechatError(cfg, err)}`));
  });
}

let started: { stop(): void } | null = null;

/**
 * Start the separate callback listener. No VICBOT_WECHAT_TOKEN means no listener. A configured but
 * invalid callback is reported and skipped; it never falls back to the main daemon listener.
 */
export function startWechat(deps: WechatDeps = {}): { stop(): void } | null {
  if (started) return started;
  const cfg = wechatConfig();
  if (!cfg) return null;
  const problem = wechatProblem(cfg);
  if (problem) {
    console.warn(`WeChat: ${problem}; the callback will not start.`);
    return null;
  }
  const state = newWechatState();
  const send = wechatSender(cfg, deps);
  const off = send ? attachWechatForwarding(cfg, state, send) : () => {};
  let server: ReturnType<typeof Bun.serve> | null = null;
  try {
    server = Bun.serve({
      hostname: cfg.callbackHost,
      port: cfg.callbackPort,
      idleTimeout: 30,
      maxRequestBodySize: MAX_BODY,
      development: false,
      routes: {
        [cfg.path]: {
          GET: (req: Request) => handleWechatRequest(req, cfg, state, { ...deps, send }),
          POST: (req: Request) => handleWechatRequest(req, cfg, state, { ...deps, send }),
        },
      },
      fetch: () => new Response("Not found", { status: 404 }),
    });
  } catch (err) {
    off();
    console.warn(`WeChat: cannot start the callback listener: ${safeWechatError(cfg, err)}`);
    return null;
  }
  console.log(
    `WeChat: callback on http://${cfg.callbackHost}:${cfg.callbackPort}${cfg.path} for ${cfg.publicHost} ` +
      `(${cfg.aesKey ? "safe mode" : "plaintext"}, ${cfg.openIds.size} allowed OpenID${cfg.openIds.size === 1 ? "" : "s"}, ` +
      `${cfg.chat ? "chat mode" : "paper inbox only"}, ${send ? "reports on" : "reports in VicBot only"}).`,
  );
  if (!cfg.openIds.size) console.log("WeChat: no OpenIDs allowlisted yet; message the account to discover yours.");
  started = {
    stop() {
      server?.stop(true);
      off();
      started = null;
      console.log("WeChat: callback stopped.");
    },
  };
  return started;
}
