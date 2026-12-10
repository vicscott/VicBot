import { createHash, randomBytes } from "node:crypto";
import { bus } from "./bus";
import { statusSummary, taskStatus } from "./engine/host";
import { answerCard, intake, type Actor, type IntakeResult } from "./engine/tasks";
import type { LookupDeps } from "./lookup";
import { db } from "./store";
import type { Card } from "./types";
import { clip, oneLine } from "./urls";
import { decryptWechat, tagValue, verifyWechatSignature } from "./wechat";
import type { WechatArticle } from "./wechat-article";
import { wechatInbox, type WechatIntakeResult } from "./wechat-intake";
import { articleReportLines } from "./article-report";
import { safeWecomError, wecomKfConfig, wecomKfProblem, type WecomKfConfig } from "./wecom-kf-config";

/**
 * Enterprise WeChat Customer Service (企业微信·微信客服, kf.weixin.qq.com) bridge.
 *
 * WeChat users open a customer service conversation from the provider's contact link and can
 * receive asynchronous replies within the provider's 48-hour window (up to 5 replies per turn).
 *
 * Security invariants:
 * - Runs on its own opt-in callback listener (default 127.0.0.1:7422), never on `/v1`.
 * - Enforces Host header, timestamp freshness (<=300s), SHA1 signature and AES-256-CBC corpId check.
 * - Standard scope only: never grants full trust.
 * - Strict `origin === 3` filter + persistent `next_cursor` + `msgid` deduplication prevent loops.
 */

const MAX_BODY = 1_000_000;
const MAX_SKEW_SEC = 300;
/** WeCom KF text messages are capped at 2048 UTF-8 bytes. Keep a safe margin. */
const MAX_TEXT_BYTES = 1900;
const MAX_SYNC_PAGES = 10;
const MAX_CHUNKS = 2;
const PAIR_TTL_MS = 5 * 60_000;
const OWNER_POLL_INTERVAL_MS = 30_000;
const CALLBACK_RECENCY_MS = 3 * 60_000;

export const WECOM_KF_HELP = `VicBot（微信客服）
直接发消息即可开始或继续对话，也可直接转发微信公众号文章、小红书笔记卡片或论文链接（DOI / arXiv）。
/new <内容> 开启新对话
/status 查看当前任务状态
/paper <链接或内容> 保存论文并生成简报
/paper save <链接> 仅保存到知识库
/read <公众号链接> 读取该篇公众号正文并提取论文
/id 查看你的 external_userid
/help 查看帮助

收到需要确认或补充信息的卡片时，直接回复“确认/取消”或回复答案即可继续。`;

export interface WecomKfTarget {
  externalUserId: string;
  openKfId: string;
}

export interface WecomKfState {
  /** Conversation root task id → customer & KF account for async report/card forwarding. */
  rootTarget: Map<string, WecomKfTarget>;
  /** Customer and KF account → active conversation root task id. */
  current: Map<string, string>;
  lastCallbackAt: number;
}

export function newWecomKfState(): WecomKfState {
  return { rootTarget: new Map(), current: new Map(), lastCallbackAt: 0 };
}

/** One item returned by `POST /cgi-bin/kf/sync_msg`. */
export interface WecomKfRawMessage {
  msgid?: string;
  open_kfid?: string;
  external_userid?: string;
  send_time?: number;
  /** 3 = customer, 4 = system event, 5 = agent/bot reply. */
  origin?: number;
  msgtype?: string;
  text?: { content?: string };
  link?: { title?: string; desc?: string; url?: string; pic_url?: string };
  miniprogram?: { title?: string; appid?: string; pagepath?: string };
  merged_msg?: {
    title?: string;
    item?: { send_time?: number; msgtype?: string; sender_name?: string; msg_content?: string }[];
  };
  event?: {
    event_type?: string;
    open_kfid?: string;
    external_userid?: string;
    welcome_code?: string;
    scene?: string;
  };
}

export interface WecomKfSyncResponse {
  errcode: number;
  errmsg?: string;
  next_cursor?: string;
  has_more?: number;
  msg_list?: WecomKfRawMessage[];
}

export type WecomKfSender = (target: WecomKfTarget, text: string) => Promise<boolean>;
export type WecomKfWelcomeSender = (welcomeCode: string, text: string) => Promise<boolean>;
export type WecomKfSyncFn = (args: { openKfId: string; token: string; cursor: string }) => Promise<WecomKfSyncResponse>;

export interface WecomKfDeps {
  now?: () => number;
  fetch?: typeof fetch;
  send?: WecomKfSender | null;
  sendWelcome?: WecomKfWelcomeSender | null;
  sync?: WecomKfSyncFn | null;
  article?: (url: string) => Promise<WechatArticle>;
  lookup?: LookupDeps;
  readArticle?: boolean;
}

// ── UTF-8 chunking & social-share cleanup ────────────────────────────────

export function clipUtf8(text: string, maxBytes = MAX_TEXT_BYTES): string {
  const clean = text.trim();
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return clean;
  let end = clean.length;
  while (end > 0 && Buffer.byteLength(clean.slice(0, end), "utf8") > maxBytes - 4) end -= 1;
  return `${clean.slice(0, end).trimEnd()}…`;
}

/** Splits long reports into at most MAX_CHUNKS UTF-8-safe messages to preserve KF's 5-msg window. */
export function splitWecomText(text: string, maxBytes = MAX_TEXT_BYTES, maxChunks = MAX_CHUNKS): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest && chunks.length < maxChunks) {
    if (chunks.length === maxChunks - 1 || Buffer.byteLength(rest, "utf8") <= maxBytes) {
      chunks.push(clipUtf8(rest, maxBytes));
      break;
    }
    let end = Math.min(rest.length, maxBytes);
    while (end > 0 && Buffer.byteLength(rest.slice(0, end), "utf8") > maxBytes) end -= 1;
    const nl = rest.lastIndexOf("\n", end);
    const cut = nl > end * 0.5 ? nl : end;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  return chunks.filter(Boolean);
}

const XHS_BOILERPLATE = [
  /复制本条信息[，,]?\s*打开【小红书】App查看精彩内容[！!]?/gi,
  /复制后打开【?小红书】?查看(?:笔记|精彩内容)?[！!]?/gi,
  /打开小红书App查看精彩内容[！!]?/gi,
];

/**
 * Cleans boilerplate share tails from Xiaohongshu / social share pastes while keeping the real
 * title, user commentary, and `xhslink.com` / article / paper URLs intact.
 */
export function cleanSocialShareText(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n").trim();
  for (const re of XHS_BOILERPLATE) text = text.replace(re, "");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

/** Normalizes text, link, miniprogram (e.g. Xiaohongshu cards) and merged_msg into one text payload. */
export function normalizeKfMessage(msg: WecomKfRawMessage): { kind: "ok"; text: string; isCard: boolean } | { kind: "unsupported"; msgtype: string } {
  const type = (msg.msgtype ?? "").toLowerCase();
  if (type === "text") {
    const cleaned = cleanSocialShareText(msg.text?.content ?? "");
    return cleaned ? { kind: "ok", text: cleaned, isCard: false } : { kind: "unsupported", msgtype: "empty" };
  }
  if (type === "link" && msg.link) {
    const parts = [
      msg.link.title ? clip(oneLine(msg.link.title), 240) : "",
      msg.link.desc ? clip(oneLine(msg.link.desc), 400) : "",
      msg.link.url?.trim() ?? "",
    ].filter(Boolean);
    return parts.length ? { kind: "ok", text: parts.join("\n"), isCard: true } : { kind: "unsupported", msgtype: "link" };
  }
  if (type === "miniprogram" && msg.miniprogram) {
    const title = msg.miniprogram.title ? clip(oneLine(msg.miniprogram.title), 240) : "(untitled mini-program)";
    const path = msg.miniprogram.pagepath?.trim() ?? "";
    const isXhs = /xiaohongshu|xhs|小红书/i.test(`${title} ${path} ${msg.miniprogram.appid ?? ""}`);
    const tag = isXhs ? "[小红书卡片]" : "[小程序卡片]";
    const lines = [`${tag} ${title}`];
    if (path) lines.push(`path: ${path.slice(0, 300)}`);
    return { kind: "ok", text: lines.join("\n"), isCard: true };
  }
  if (type === "merged_msg" && msg.merged_msg) {
    const lines: string[] = [];
    if (msg.merged_msg.title) lines.push(`[合并转发] ${clip(oneLine(msg.merged_msg.title), 160)}`);
    for (const item of (msg.merged_msg.item ?? []).slice(0, 10)) {
      const content = cleanSocialShareText(item.msg_content ?? "");
      if (content) lines.push(`${item.sender_name ? `${item.sender_name}: ` : ""}${content.slice(0, 300)}`);
    }
    return lines.length ? { kind: "ok", text: lines.join("\n"), isCard: true } : { kind: "unsupported", msgtype: "merged_msg" };
  }
  return { kind: "unsupported", msgtype: type || "unknown" };
}

// ── WeCom API client (token cache, sync_msg, send_msg) ───────────────────

interface TokenCache {
  key: string;
  token: string;
  until: number;
}

let tokenCache: TokenCache | null = null;

export function resetWecomKfTokenCache(): void {
  tokenCache = null;
}

async function accessToken(cfg: WecomKfConfig, deps: WecomKfDeps): Promise<string> {
  const now = deps.now?.() ?? Date.now();
  const key = `${cfg.api}|${cfg.corpId}`;
  if (tokenCache && tokenCache.key === key && tokenCache.until > now) return tokenCache.token;
  const doFetch = deps.fetch ?? fetch;
  const url = `${cfg.api}/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.corpId)}&corpsecret=${encodeURIComponent(cfg.corpSecret)}`;
  const res = await doFetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`gettoken HTTP ${res.status}`);
  const data = (await res.json()) as { errcode?: number; errmsg?: string; access_token?: string; expires_in?: number };
  if (data.errcode && data.errcode !== 0) throw new Error(`gettoken errcode ${data.errcode}: ${data.errmsg ?? "error"}`);
  if (!data.access_token) throw new Error("gettoken returned no access_token");
  const ttlMs = Math.max(60, (data.expires_in ?? 7200) - 300) * 1000;
  tokenCache = { key, token: data.access_token, until: now + ttlMs };
  return data.access_token;
}

export function createWecomKfSync(cfg: WecomKfConfig, deps: WecomKfDeps): WecomKfSyncFn {
  const doFetch = deps.fetch ?? fetch;
  return async ({ openKfId, token, cursor }) => {
    const at = await accessToken(cfg, deps);
    const body: Record<string, unknown> = { open_kfid: openKfId, limit: 100 };
    if (cursor) body.cursor = cursor;
    if (token) body.token = token;
    const res = await doFetch(`${cfg.api}/cgi-bin/kf/sync_msg?access_token=${encodeURIComponent(at)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) throw new Error(`kf/sync_msg HTTP ${res.status}`);
    const data = (await res.json()) as WecomKfSyncResponse;
    if (data.errcode && data.errcode !== 0) {
      if (data.errcode === 40014 || data.errcode === 42001) tokenCache = null;
      throw new Error(`kf/sync_msg errcode ${data.errcode}: ${data.errmsg ?? "error"}`);
    }
    return data;
  };
}

export function createWecomKfSender(cfg: WecomKfConfig, deps: WecomKfDeps): WecomKfSender {
  const doFetch = deps.fetch ?? fetch;
  return async (target, text) => {
    const chunks = splitWecomText(text);
    for (const content of chunks) {
      const body = JSON.stringify({
        touser: target.externalUserId,
        open_kfid: target.openKfId,
        msgid: randomBytes(16).toString("hex"),
        msgtype: "text",
        text: { content },
      });
      for (let attempt = 0; ; attempt++) {
        const at = await accessToken(cfg, deps);
        const res = await doFetch(`${cfg.api}/cgi-bin/kf/send_msg?access_token=${encodeURIComponent(at)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) throw new Error(`kf/send_msg HTTP ${res.status}`);
        const data = (await res.json()) as { errcode?: number; errmsg?: string };
        if (!data.errcode) break;
        const expired = data.errcode === 40014 || data.errcode === 42001;
        if (expired) tokenCache = null;
        if (attempt === 0 && (expired || data.errcode === -1)) {
          if (!expired) await Bun.sleep(300);
          continue;
        }
        throw new Error(`kf/send_msg errcode ${data.errcode}: ${data.errmsg ?? "error"}`);
      }
    }
    return true;
  };
}

export function createWecomKfWelcomeSender(cfg: WecomKfConfig, deps: WecomKfDeps): WecomKfWelcomeSender {
  const doFetch = deps.fetch ?? fetch;
  return async (welcomeCode, text) => {
    const at = await accessToken(cfg, deps);
    const res = await doFetch(`${cfg.api}/cgi-bin/kf/send_msg_on_event?access_token=${encodeURIComponent(at)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: welcomeCode,
        msgtype: "text",
        text: { content: clipUtf8(text) },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`kf/send_msg_on_event HTTP ${res.status}`);
    const data = (await res.json()) as { errcode?: number; errmsg?: string };
    if (data.errcode && data.errcode !== 0) throw new Error(`kf/send_msg_on_event errcode ${data.errcode}: ${data.errmsg ?? "error"}`);
    return true;
  };
}

// ── conversation binding & command handling ──────────────────────────────

const ROOT_KEY = (rootId: string) => `wecom_kf:root:${rootId}`;
const CURSOR_KEY = (openKfId: string) => `wecom_kf:cursor:${openKfId}`;
const MSG_KEY = (msgId: string) => `wecom_kf:msg:${msgId}`;
const pairKey = (cfg: WecomKfConfig) => `wecom_kf:pair:${cfg.corpId}:${cfg.pairAccount}`;
const targetKey = (target: WecomKfTarget) => `${target.openKfId}:${target.externalUserId}`;
const currentKey = (target: WecomKfTarget) => `wecom_kf:current:${targetKey(target)}`;
const sceneHash = (scene: string) => createHash("sha256").update(scene).digest("hex");

interface PairingState {
  pending?: { hash: string; expiresAt: number };
  boundUser?: string;
  boundAt?: number;
}

function pairingState(cfg: WecomKfConfig): PairingState {
  return cfg.pairAccount ? (db().idempotent(pairKey(cfg)) as PairingState | undefined) ?? {} : {};
}

export function wecomKfBinding(cfg: WecomKfConfig, now = Date.now()) {
  const { pending, boundUser } = pairingState(cfg);
  return { enabled: !!cfg.pairAccount, bound: !!boundUser, expiresAt: pending && pending.expiresAt > now ? pending.expiresAt : null };
}

export function unbindWecomKf(cfg: WecomKfConfig): void {
  if (cfg.pairAccount) db().remember(pairKey(cfg), {});
}

export async function offerWecomKfPairing(cfg: WecomKfConfig, deps: WecomKfDeps = {}) {
  if (!cfg.pairAccount) throw new Error("请先配置 VicBot 的微信客服账号。");
  const scene = `vb_${randomBytes(18).toString("base64url")}`;
  const token = await accessToken(cfg, deps);
  const response = await (deps.fetch ?? fetch)(`${cfg.api}/cgi-bin/kf/add_contact_way?access_token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ open_kfid: cfg.pairAccount, scene }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`微信客服创建绑定链接失败（HTTP ${response.status}）。`);
  const result = await response.json() as { errcode?: number; url?: string };
  if (result.errcode || !result.url) throw new Error(`微信客服创建绑定链接失败（${result.errcode ?? "无链接"}）。`);
  const url = new URL(result.url);
  if (url.origin !== "https://work.weixin.qq.com" || !/^\/(?:kf|kfid)\/[A-Za-z0-9_-]+$/.test(url.pathname) ||
      !url.searchParams.get("enc_scene") || url.username || url.password) {
    throw new Error("微信客服返回了无效的绑定链接。");
  }
  const expiresAt = (deps.now?.() ?? Date.now()) + PAIR_TTL_MS;
  db().remember(pairKey(cfg), { ...pairingState(cfg), pending: { hash: sceneHash(scene), expiresAt } });
  return { url: result.url, expiresAt };
}

function acceptPairing(cfg: WecomKfConfig, target: WecomKfTarget, scene: string, now: number): boolean {
  if (target.openKfId !== cfg.pairAccount || !/^vb_[\w-]{24}$/.test(scene)) return false;
  const { pending } = pairingState(cfg);
  if (!pending || now >= pending.expiresAt || sceneHash(scene) !== pending.hash) return false;
  db().remember(pairKey(cfg), { boundUser: target.externalUserId, boundAt: pending.expiresAt - PAIR_TTL_MS });
  return true;
}

function actorFor(externalUserId: string): Actor {
  return { device: `wecom-kf:${externalUserId}`, scope: "standard" };
}

function bindTarget(state: WecomKfState, rootId: string, target: WecomKfTarget): void {
  state.rootTarget.set(rootId, target);
  state.current.set(targetKey(target), rootId);
  db().remember(ROOT_KEY(rootId), target);
  db().remember(currentKey(target), rootId);
}

function currentRoot(state: WecomKfState, target: WecomKfTarget): string | undefined {
  return state.current.get(targetKey(target)) ?? db().idempotent(currentKey(target)) as string | undefined;
}

function targetForRoot(state: WecomKfState, rootId: string): WecomKfTarget | null {
  const cached = state.rootTarget.get(rootId);
  if (cached) return cached;
  const saved = db().idempotent(ROOT_KEY(rootId)) as Partial<WecomKfTarget> | undefined;
  if (saved?.externalUserId && saved?.openKfId) {
    const target = { externalUserId: saved.externalUserId, openKfId: saved.openKfId };
    state.rootTarget.set(rootId, target);
    return target;
  }
  return null;
}

const APPROVE_RE = /^(?:确认|同意|批准|好的?|可以|继续|执行|ok|yes|y|approve)$/i;
const CANCEL_RE = /^(?:取消|算了|不要|停止|拒绝|no|n|cancel)$/i;

function formatIntake(r: WechatIntakeResult): string {
  const lines = [
    `${r.alreadySaved ? "知识库已有记录" : "已存入知识库"}：${clip(oneLine(r.item.title || r.item.url), 120)}`,
    r.item.url,
  ];
  if (r.article) lines.push(...articleReportLines(r.item));
  if (r.matches.length) {
    lines.push("", `相关文献（${r.matches.length}）：`, ...r.matches.slice(0, 3).map((x) => `- ${clip(oneLine(x.item.title || x.item.url), 80)} (${x.why.join("; ")})`));
  }
  if (r.task) lines.push("", `已启动简报任务 #${r.task.id}，完成后会直接发回这里。`);
  if (r.understandingTask) lines.push("", `已启动文章内容理解任务 #${r.understandingTask.id}，完成后会直接发回这里。`);
  return lines.join("\n");
}

function formatChatAck(result: IntakeResult, target: WecomKfTarget, state: WecomKfState, beforeRowId: number): string | null {
  const root = result.task?.rootId ?? result.note?.taskId ?? result.row?.taskId ?? null;
  if (root) bindTarget(state, root, target);
  const reply = db()
    .thread(beforeRowId, 20)
    .filter((r) => r.author === "host" && r.delivery === "sent" && r.kind !== "status" && r.taskId === root)
    .at(-1);
  if (reply?.text) return reply.text;
  if (result.task) return `已收到，正在处理中（#${result.task.id}），完成后会发回这里。`;
  if (result.note) return "已补充到当前对话，继续处理中。";
  return "已收到。";
}

function tryAnswerOpenCard(text: string, target: WecomKfTarget, state: WecomKfState): string | null {
  const root = currentRoot(state, target);
  if (!root) return null;
  const openCards = db()
    .cards({ open: true })
    .filter((c) => {
      if (!c.taskId) return false;
      const t = db().task(c.taskId);
      return t?.status === "waiting_input" && (t.rootId ?? c.taskId) === root && (c.kind === "question" || c.kind === "approval");
    });
  const card = openCards.at(-1);
  if (!card) return null;
  const actor = actorFor(target.externalUserId);
  if (card.kind === "approval") {
    if (APPROVE_RE.test(text)) {
      const opt = card.options.find((o) => o.id === "approve")?.id ?? card.options[0]?.id ?? null;
      answerCard(card.id, opt, null, actor);
      return "已确认，正在继续执行，完成后会把结果发回这里。";
    }
    if (CANCEL_RE.test(text)) {
      const opt = card.options.find((o) => o.id === "cancel")?.id ?? card.options.at(-1)?.id ?? null;
      answerCard(card.id, opt, null, actor);
      return "已取消该操作。";
    }
    // If the person wrote detailed guidance on an approval card that accepts text, approve with note?
    // Better fail-closed: ask them to reply 确认 or 取消 explicitly.
    return "当前有一个待确认操作，请直接回复「确认」继续执行，或回复「取消」中止。";
  }
  answerCard(card.id, null, text, actor);
  return "已收到你的回复，正在继续处理。";
}

function allowsAccount(cfg: WecomKfConfig, openKfId: string): boolean {
  return cfg.openKfIds.size === 0 || cfg.openKfIds.has(openKfId);
}

function isAllowedSender(cfg: WecomKfConfig, target: WecomKfTarget): boolean {
  return allowsAccount(cfg, target.openKfId) && (cfg.open || cfg.users.has(target.externalUserId) ||
    (target.openKfId === cfg.pairAccount && pairingState(cfg).boundUser === target.externalUserId));
}

/** Processes one inbound WeCom KF customer message and sends the reply via `send`. */
export async function handleWecomKfMessage(
  msg: WecomKfRawMessage,
  cfg: WecomKfConfig,
  state: WecomKfState,
  deps: WecomKfDeps,
): Promise<string | null> {
  const send = deps.send ?? createWecomKfSender(cfg, deps);
  // Handle session-entry welcome event (origin === 4, msgtype === "event")
  if ((msg.origin === undefined || msg.origin === 4) && msg.msgtype === "event" && msg.event?.event_type === "enter_session") {
    const externalUserId = msg.event.external_userid ?? msg.external_userid;
    const openKfId = msg.event.open_kfid ?? msg.open_kfid;
    if (!externalUserId || !openKfId || !allowsAccount(cfg, openKfId)) return null;
    const target = { externalUserId, openKfId };
    const scene = msg.event.scene ?? "";
    const paired = acceptPairing(cfg, target, scene, deps.now?.() ?? Date.now());
    const welcome = paired ? "VicBot 已绑定。发一条消息，就可以开始聊天。" : cfg.welcome;
    if (welcome && msg.event.welcome_code && (paired || !scene.startsWith("vb_"))) {
      const sendWelcome = deps.sendWelcome ?? createWecomKfWelcomeSender(cfg, deps);
      await sendWelcome(msg.event.welcome_code, welcome).catch((err: unknown) =>
        console.warn(`WeCom KF welcome: ${safeWecomError(cfg, err)}`),
      );
    }
    return null;
  }

  // Strictly process only customer-originated messages (`origin === 3`).
  if (msg.origin !== 3 || !msg.external_userid || !msg.open_kfid) return null;
  if (!allowsAccount(cfg, msg.open_kfid)) return null;

  const msgId = msg.msgid?.trim() || null;
  if (msgId && db().idempotent(MSG_KEY(msgId)) !== undefined) return null;
  if (msgId) db().remember(MSG_KEY(msgId), "1");

  const target: WecomKfTarget = { externalUserId: msg.external_userid, openKfId: msg.open_kfid };
  const normalized = normalizeKfMessage(msg);
  if (normalized.kind === "unsupported") {
    const reply = `暂不支持 ${normalized.msgtype} 类型消息；请发送文字、链接，或直接转发公众号文章 / 小红书卡片。`;
    await send(target, reply);
    return reply;
  }

  const rawText = normalized.text;
  if (/^\/id\b/i.test(rawText)) {
    const reply = `你的微信客服 external_userid：\n${target.externalUserId}\nopen_kfid：${target.openKfId}`;
    await send(target, reply);
    return reply;
  }

  if (!isAllowedSender(cfg, target)) {
    const reply = cfg.pairAccount
      ? "你的微信尚未绑定 VicBot。请在运行 VicBot 的电脑上生成绑定二维码，再用微信扫一扫。"
      : `此账号尚未加入 VicBot 白名单。\n你的 external_userid：${target.externalUserId}`;
    await send(target, reply);
    return reply;
  }

  if (/^\/help\b/i.test(rawText)) {
    await send(target, WECOM_KF_HELP);
    return WECOM_KF_HELP;
  }

  if (/^\/status\b/i.test(rawText)) {
    const cur = currentRoot(state, target);
    const task = cur ? db().task(cur) : null;
    const reply = task ? taskStatus(task) : statusSummary();
    await send(target, reply);
    return reply;
  }

  // Check if the user is answering an open question/approval card in their current conversation.
  if (!/^\/(?:new|paper|read)\b/i.test(rawText)) {
    const cardReply = tryAnswerOpenCard(rawText, target, state);
    if (cardReply) {
      await send(target, cardReply);
      return cardReply;
    }
  }

  const readMatch = /^\/read(?:\s+([\s\S]+))?$/i.exec(rawText);
  const paperMatch = /^\/paper(?:\s+(save))?(?:\s+([\s\S]+))?$/i.exec(rawText);
  const newMatch = /^\/new(?:\s+([\s\S]+))?$/i.exec(rawText);

  let reply: string | null = null;
  try {
    if (readMatch || paperMatch || (!cfg.chat && normalized.isCard)) {
      const body = (readMatch?.[1] ?? paperMatch?.[2] ?? rawText).trim();
      if (!body) {
        reply = "请在命令后附上论文链接、DOI 或转发的文章内容。";
      } else {
        const saveOnly = Boolean(paperMatch?.[1]);
        const r = await wechatInbox(body, { brief: !saveOnly, allowCatalog: true, effort: "standard" }, actorFor(target.externalUserId), {
          article: deps.article,
          lookup: deps.lookup,
          readArticle: !saveOnly && (Boolean(readMatch) || (deps.readArticle ?? cfg.readArticles)),
        });
        if (r.task) bindTarget(state, r.task.rootId ?? r.task.id, target);
        if (r.understandingTask) bindTarget(state, r.understandingTask.rootId ?? r.understandingTask.id, target);
        reply = formatIntake(r);
      }
    } else if (!cfg.chat) {
      const r = await wechatInbox(rawText, { brief: true, allowCatalog: true, effort: "standard" }, actorFor(target.externalUserId), {
        article: deps.article,
        lookup: deps.lookup,
        readArticle: deps.readArticle ?? cfg.readArticles,
      });
      if (r.task) bindTarget(state, r.task.rootId ?? r.task.id, target);
      if (r.understandingTask) bindTarget(state, r.understandingTask.rootId ?? r.understandingTask.id, target);
      reply = formatIntake(r);
    } else {
      const fresh = Boolean(newMatch);
      const body = (newMatch ? (newMatch[1] ?? "") : rawText).trim();
      if (!body) {
        reply = "请在 /new 后输入新的问题或任务。";
      } else {
        const before = db().thread(0, 1).at(-1)?.id ?? 0;
        const result = intake(body, { context: fresh ? undefined : currentRoot(state, target), fresh }, actorFor(target.externalUserId));
        reply = formatChatAck(result, target, state, before);
      }
    }
  } catch (err) {
    reply = clipUtf8(`VicBot: ${(err as Error).message}`);
  }

  if (reply) await send(target, reply);
  return reply;
}

// ── serialized cursor sync per open_kfid ─────────────────────────────────

const syncLocks = new Map<string, Promise<void>>();

function ownerPollMessage(cfg: WecomKfConfig, msg: WecomKfRawMessage, now: number): boolean {
  const { pending, boundUser, boundAt } = pairingState(cfg);
  if (msg.msgtype === "event" && msg.event?.event_type === "enter_session") {
    const scene = msg.event.scene;
    return !!pending && now < pending.expiresAt && !!scene && sceneHash(scene) === pending.hash;
  }
  return !!boundUser && msg.origin === 3 && msg.external_userid === boundUser && msg.open_kfid === cfg.pairAccount &&
    (boundAt === undefined || (msg.send_time ?? 0) >= Math.floor(boundAt / 1000));
}

/** Pulls all pending messages for one `open_kfid`, advancing its durable cursor. */
export async function syncWecomKfMessages(
  openKfId: string,
  callbackToken: string,
  cfg: WecomKfConfig,
  state: WecomKfState,
  deps: WecomKfDeps & { ownerPoll?: boolean; signal?: AbortSignal } = {},
): Promise<number> {
  if (cfg.openKfIds.size > 0 && !cfg.openKfIds.has(openKfId)) return 0;
  const sync = deps.sync ?? createWecomKfSync(cfg, deps);
  let processed = 0;

  const run = async (): Promise<void> => {
    let cursor = String(db().idempotent(CURSOR_KEY(openKfId)) ?? "");
    for (let page = 0; page < MAX_SYNC_PAGES && !deps.signal?.aborted; page++) {
      const res = await sync({ openKfId, token: callbackToken, cursor });
      const list = res.msg_list ?? [];
      for (const msg of list) {
        if (deps.signal?.aborted) return;
        if (deps.ownerPoll && !ownerPollMessage(cfg, msg, deps.now?.() ?? Date.now())) continue;
        try {
          const out = await handleWecomKfMessage(msg, cfg, state, deps);
          if (out !== null) processed += 1;
        } catch (err) {
          console.warn(`WeCom KF message error: ${safeWecomError(cfg, err)}`);
        }
      }
      if (res.next_cursor) {
        cursor = res.next_cursor;
        db().remember(CURSOR_KEY(openKfId), cursor);
      }
      if (res.has_more !== 1) break;
    }
  };

  const prev = syncLocks.get(openKfId) ?? Promise.resolve();
  const next = prev.then(run, run);
  syncLocks.set(openKfId, next);
  try {
    await next;
  } finally {
    if (syncLocks.get(openKfId) === next) syncLocks.delete(openKfId);
  }
  return processed;
}

// ── HTTP callback verification & routing ─────────────────────────────────

function freshTimestamp(timestamp: string, nowMs: number): boolean {
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  return Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) <= MAX_SKEW_SEC;
}

function hostKey(value: string): string | null {
  try {
    const parsed = new URL(`http://${value}`);
    const port = parsed.port && parsed.port !== "80" && parsed.port !== "443" ? `:${parsed.port}` : "";
    return `${parsed.hostname.toLowerCase()}${port}`;
  } catch {
    return null;
  }
}

function hostMatches(req: Request, cfg: WecomKfConfig): boolean {
  const got = hostKey(req.headers.get("host") ?? new URL(req.url).host);
  const want = hostKey(cfg.publicHost);
  return !!got && got === want;
}

function verifyGet(req: Request, cfg: WecomKfConfig, deps: WecomKfDeps): Response {
  const url = new URL(req.url);
  const msgSignature = url.searchParams.get("msg_signature");
  const timestamp = url.searchParams.get("timestamp") ?? "";
  const nonce = url.searchParams.get("nonce") ?? "";
  const echostr = url.searchParams.get("echostr");
  if (!echostr || !msgSignature) return new Response("Bad request", { status: 400 });
  if (!freshTimestamp(timestamp, deps.now?.() ?? Date.now())) return new Response("Stale request", { status: 400 });
  if (!verifyWechatSignature(cfg.token, timestamp, nonce, echostr, msgSignature)) {
    return new Response("Invalid signature", { status: 403 });
  }
  try {
    const plain = decryptWechat(echostr, cfg.aesKey, cfg.corpId);
    return new Response(plain, { headers: { "content-type": "text/plain; charset=utf-8" } });
  } catch {
    return new Response("Bad request", { status: 400 });
  }
}

/** Handles one WeCom KF callback GET or POST request (exported for direct unit testing). */
export async function handleWecomKfRequest(
  req: Request,
  cfg: WecomKfConfig,
  state: WecomKfState = newWecomKfState(),
  deps: WecomKfDeps & { waitForSync?: boolean } = {},
): Promise<Response> {
  if (!hostMatches(req, cfg)) return new Response("Bad host", { status: 403 });
  if (req.method === "GET") return verifyGet(req, cfg, deps);
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const url = new URL(req.url);
  const raw = await req.text();
  if (!raw || Buffer.byteLength(raw, "utf8") > MAX_BODY) return new Response("Bad request", { status: 400 });
  const timestamp = url.searchParams.get("timestamp") ?? "";
  const nonce = url.searchParams.get("nonce") ?? "";
  const msgSignature = url.searchParams.get("msg_signature");
  if (!freshTimestamp(timestamp, deps.now?.() ?? Date.now())) return new Response("Stale request", { status: 400 });

  let xml: string;
  try {
    const encrypt = tagValue(raw, "Encrypt");
    if (!encrypt) return new Response("Bad request", { status: 400 });
    if (!verifyWechatSignature(cfg.token, timestamp, nonce, encrypt, msgSignature)) {
      return new Response("Invalid signature", { status: 403 });
    }
    xml = decryptWechat(encrypt, cfg.aesKey, cfg.corpId);
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  const event = tagValue(xml, "Event");
  const openKfId = tagValue(xml, "OpenKfId");
  const cbToken = tagValue(xml, "Token") ?? "";
  if (event === "kf_msg_or_event" && openKfId) {
    const task = (async () => {
      for (let retry = 0; ; retry++) {
        try {
          await syncWecomKfMessages(openKfId, cbToken, cfg, state, deps);
          if (openKfId === cfg.pairAccount) state.lastCallbackAt = deps.now?.() ?? Date.now();
          return;
        } catch (error) {
          if (retry >= 2) {
            console.warn(`WeCom KF sync: ${safeWecomError(cfg, error)}`);
            return;
          }
          await Bun.sleep(300 * 2 ** retry);
        }
      }
    })();
    if (deps.waitForSync) await task;
  }
  return new Response("success", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
}

// ── async report & interactive card forwarding ───────────────────────────

function formatCardPrompt(card: Card): string {
  if (card.kind === "approval") {
    return `【需要确认】${card.title}\n\n${card.body}\n\n请直接回复「确认」继续，或回复「取消」中止。`;
  }
  if (card.kind === "question") {
    return `【需要你的回复】\n${card.body}\n\n直接在此回复你的答案即可继续。`;
  }
  return `【任务暂停】${card.title}\n${card.body}`;
}

/** Forwards final reports and open interactive cards back to the WeCom KF user who started the task. */
export function attachWecomKfForwarding(cfg: WecomKfConfig, state: WecomKfState, send: WecomKfSender): () => void {
  const sentCards = new Set<string>();
  return bus.on((m) => {
    if (m.type === "thread" && m.row.author === "host" && m.row.delivery === "sent" && m.row.kind === "report" && m.row.taskId) {
      const root = db().task(m.row.taskId)?.rootId;
      const target = root ? targetForRoot(state, root) : null;
      if (!target || !isAllowedSender(cfg, target)) return;
      void send(target, m.row.text).catch((err: unknown) => console.warn(`WeCom KF: ${safeWecomError(cfg, err)}`));
      return;
    }
    if (m.type === "card" && m.card.status === "open" && m.card.taskId && (m.card.kind === "question" || m.card.kind === "approval" || m.card.kind === "blocked")) {
      if (sentCards.has(m.card.id)) return;
      const root = db().task(m.card.taskId)?.rootId;
      const target = root ? targetForRoot(state, root) : null;
      if (!target || !isAllowedSender(cfg, target)) return;
      sentCards.add(m.card.id);
      if (sentCards.size > 500) sentCards.clear();
      void send(target, formatCardPrompt(m.card)).catch((err: unknown) => console.warn(`WeCom KF card: ${safeWecomError(cfg, err)}`));
    }
  });
}

// ── standalone opt-in listener lifecycle ─────────────────────────────────

let started: { cfg: WecomKfConfig; stop(): void } | null = null;

export function activeWecomKfConfig(): WecomKfConfig | null {
  return started?.cfg ?? null;
}

function startOwnerPoll(cfg: WecomKfConfig, state: WecomKfState, deps: WecomKfDeps): () => void {
  const account = cfg.pairAccount;
  if (!cfg.pollOwner || !account) return () => {};
  const stop = new AbortController();
  let interval = OWNER_POLL_INTERVAL_MS;
  let timer: Timer;
  async function poll(openKfId: string): Promise<void> {
    try {
      const now = deps.now?.() ?? Date.now();
      const binding = wecomKfBinding(cfg, now);
      if ((!state.lastCallbackAt || now - state.lastCallbackAt >= CALLBACK_RECENCY_MS) && (binding.bound || binding.expiresAt)) {
        await syncWecomKfMessages(openKfId, "", cfg, state, { ...deps, ownerPoll: true, signal: stop.signal });
      }
      interval = OWNER_POLL_INTERVAL_MS;
    } catch (error) {
      console.warn(`WeCom KF polling: ${safeWecomError(cfg, error)}`);
      interval = Math.min(interval * 2, 5 * 60_000);
    } finally {
      if (!stop.signal.aborted) timer = setTimeout(() => void poll(openKfId), interval);
    }
  }
  timer = setTimeout(() => void poll(account), OWNER_POLL_INTERVAL_MS);
  return () => {
    stop.abort();
    clearTimeout(timer);
  };
}

export function startWecomKf(deps: WecomKfDeps = {}): { stop(): void } | null {
  if (started) return started;
  const cfg = wecomKfConfig();
  if (!cfg) return null;
  const problem = wecomKfProblem(cfg);
  if (problem) {
    console.warn(`WeCom KF: ${problem}; the callback will not start.`);
    return null;
  }
  const state = newWecomKfState();
  const send = deps.send ?? createWecomKfSender(cfg, deps);
  const off = attachWecomKfForwarding(cfg, state, send);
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
          GET: (req: Request) => handleWecomKfRequest(req, cfg, state, { ...deps, send }),
          POST: (req: Request) => handleWecomKfRequest(req, cfg, state, { ...deps, send }),
        },
      },
      fetch: () => new Response("Not found", { status: 404 }),
    });
  } catch (err) {
    off();
    console.warn(`WeCom KF: cannot start the callback listener: ${safeWecomError(cfg, err)}`);
    return null;
  }
  console.log(
    `WeCom KF: callback on http://${cfg.callbackHost}:${cfg.callbackPort}${cfg.path} for ${cfg.publicHost} ` +
      `(${cfg.open ? "open customer mode" : `${cfg.users.size} allowed user${cfg.users.size === 1 ? "" : "s"}`}, ` +
      `${cfg.chat ? "chat mode" : "paper inbox only"}).`,
  );
  if (!cfg.open && !cfg.users.size && !cfg.pairAccount) {
    console.log("WeCom KF: no users allowlisted yet; message the KF account to discover your external_userid, or set VICBOT_WECOM_OPEN=1.");
  }
  const stopPoll = startOwnerPoll(cfg, state, { ...deps, send });
  started = {
    cfg,
    stop() {
      stopPoll();
      server?.stop(true);
      off();
      started = null;
      console.log("WeCom KF: callback stopped.");
    },
  };
  return started;
}
