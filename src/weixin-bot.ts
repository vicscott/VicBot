import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { bus } from "./bus";
import { statusSummary, taskStatus } from "./engine/host";
import { answerCard, intake, type Actor, type IntakeResult } from "./engine/tasks";
import type { LookupDeps } from "./lookup";
import { db } from "./store";
import type { Card } from "./types";
import { clip, oneLine } from "./urls";
import type { WechatArticle } from "./wechat-article";
import { wechatInbox, type WechatIntakeResult } from "./wechat-intake";
import { articleReportLines } from "./article-report";
import { cleanSocialShareText, clipUtf8 } from "./wecom-kf";
import {
  DEFAULT_WEIXIN_BOT_API,
  DEFAULT_WEIXIN_BOT_CHANNEL,
  clearWeixinBotSession,
  loadWeixinBotSession,
  safeWeixinBotError,
  saveWeixinBotSession,
  validWeixinBotBaseUrl,
  weixinBotConfig,
  weixinBotProblem,
  type WeixinBotConfig,
  type WeixinBotSession,
} from "./weixin-bot-config";

/**
 * WeChat ClawBot / iLink bridge.
 *
 * This is an outbound-only channel: VicBot calls Tencent's iLink API, long-polls for messages, and
 * never exposes a public callback. The QR login is stored under VICBOT_HOME. A message grants only
 * standard scope, exactly like the Telegram and WeCom bridges.
 */

const MAX_WECHAT_BYTES = 3500;
const MAX_CHUNKS = 3;
const DEFAULT_POLL_TIMEOUT_MS = 35_000;
const API_TIMEOUT_MS = 15_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60_000;

export const WEIXIN_BOT_HELP = `VicBot（微信 ClawBot）
直接发消息即可开始或继续对话，也可以转发文章链接或论文链接。
/new <内容> 开启新对话
/status 查看当前任务状态
/paper <链接或内容> 保存论文并生成简报
/paper save <链接> 仅保存到知识库
/read <公众号链接> 读取正文并提取论文
/id 查看你的微信用户 ID
/help 查看帮助

收到需要确认或补充信息的卡片时，直接回复答案或“确认/取消”即可继续。`;

export interface WeixinBotTarget {
  userId: string;
  contextToken: string;
}

export interface WeixinBotState {
  /** Conversation root → sender and reply context for reports/cards. */
  rootTarget: Map<string, WeixinBotTarget>;
  /** Sender → active conversation root. */
  current: Map<string, string>;
  cardSeen: Set<string>;
}

export function newWeixinBotState(): WeixinBotState {
  return { rootTarget: new Map(), current: new Map(), cardSeen: new Set() };
}

export interface WeixinBotMessageItem {
  type?: number;
  text_item?: { text?: string };
  voice_item?: { text?: string };
  image_item?: { url?: string };
  file_item?: { file_name?: string };
  video_item?: Record<string, unknown>;
  ref_msg?: { title?: string; message_item?: WeixinBotMessageItem };
}

export interface WeixinBotMessage {
  seq?: number;
  message_id?: number;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  session_id?: string;
  group_id?: string;
  /** 1 = inbound user, 2 = bot. */
  message_type?: number;
  message_state?: number;
  context_token?: string;
  item_list?: WeixinBotMessageItem[];
}

export interface WeixinBotUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinBotMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

export type WeixinBotSender = (target: WeixinBotTarget, text: string) => Promise<boolean>;
export type WeixinBotUpdates = (args: { cursor: string; signal?: AbortSignal }) => Promise<WeixinBotUpdatesResponse>;

export interface WeixinBotDeps {
  now?: () => number;
  fetch?: typeof fetch;
  send?: WeixinBotSender | null;
  updates?: WeixinBotUpdates | null;
  article?: (url: string) => Promise<WechatArticle>;
  lookup?: LookupDeps;
  readArticle?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

export interface WeixinBotLoginOptions {
  api?: string;
  channel?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  loginTimeoutMs?: number;
  pollMs?: number;
  onQR?: (content: string) => void | Promise<void>;
  onStatus?: (status: string) => void;
  onVerifyCode?: (signal: AbortSignal) => Promise<string>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clientHeaders(channel: string): Record<string, string> {
  const [major = 0, minor = 0, patch = 0] = channel.split(".").map(Number);
  return {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": String(((major & 255) << 16) | ((minor & 255) << 8) | (patch & 255)),
  };
}

function headers(channel: string, token?: string): Record<string, string> {
  const uin = randomBytes(4).readUInt32BE(0);
  return {
    "content-type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": Buffer.from(String(uin), "utf8").toString("base64"),
    ...clientHeaders(channel),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function responseError(endpoint: string, data: { ret?: number; errcode?: number; errmsg?: string }): Error | null {
  const code = data.ret !== undefined && data.ret !== 0 ? data.ret : data.errcode;
  if (code === undefined || code === 0) return null;
  return new Error(`${endpoint} ret ${code}: ${data.errmsg ?? "request failed"}`);
}

async function requestJson<T>(
  doFetch: typeof fetch,
  url: string,
  endpoint: string,
  init: RequestInit,
): Promise<T> {
  const res = await doFetch(url, { ...init, redirect: "error" });
  if (!res.ok) throw new Error(`${endpoint} HTTP ${res.status}`);
  const data = (await res.json()) as T & { ret?: number; errcode?: number; errmsg?: string };
  const problem = responseError(endpoint, data);
  if (problem) throw problem;
  return data;
}

async function postJson<T>(
  url: string,
  endpoint: string,
  body: Record<string, unknown>,
  token: string,
  channel: string,
  deps: Pick<WeixinBotDeps, "fetch"> = {},
  signal: AbortSignal = AbortSignal.timeout(API_TIMEOUT_MS),
): Promise<T> {
  return requestJson<T>(deps.fetch ?? fetch, url, endpoint, {
    method: "POST",
    headers: headers(channel, token),
    body: JSON.stringify({ ...body, base_info: { channel_version: channel } }),
    signal,
  });
}

function loginRedirect(host: string): string {
  if (!/^(?:[a-z0-9-]+\.)*weixin\.qq\.com$/i.test(host)) {
    throw new Error("ClawBot login returned an unrecognized QR status host");
  }
  return `https://${host}`;
}

/** QR login. The callback receives the WeChat lite-app URL that must be rendered as a QR code. */
export async function loginWeixinBot(opts: WeixinBotLoginOptions = {}): Promise<WeixinBotSession> {
  const api = (opts.api ?? process.env.VICBOT_WEIXIN_BOT_API?.trim() ?? DEFAULT_WEIXIN_BOT_API).replace(/\/$/, "");
  if (!validWeixinBotBaseUrl(api)) throw new Error("the ClawBot QR API URL must be HTTPS, or HTTP on loopback");
  const channel = opts.channel ?? process.env.VICBOT_WEIXIN_BOT_CHANNEL?.trim() ?? DEFAULT_WEIXIN_BOT_CHANNEL;
  const doFetch = opts.fetch ?? fetch;
  const deadline = AbortSignal.timeout(opts.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
  const loginSignal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  const requestSignal = (ms: number) => AbortSignal.any([loginSignal, AbortSignal.timeout(ms)]);
  const previous = loadWeixinBotSession();
  const qrEndpoint = "ilink/bot/get_bot_qrcode";
  const statusEndpoint = "ilink/bot/get_qrcode_status";
  const pollMs = Math.max(250, Math.min(5000, opts.pollMs ?? 1000));
  try {
    for (let refresh = 0; refresh <= 3; refresh++) {
      const qr = await requestJson<{ qrcode?: string; qrcode_img_content?: string }>(
        doFetch, `${api}/${qrEndpoint}?bot_type=3`, qrEndpoint,
        {
          method: "POST",
          headers: headers(channel),
          body: JSON.stringify({ local_token_list: previous?.baseUrl === api ? [previous.token] : [] }),
          signal: requestSignal(API_TIMEOUT_MS),
        },
      );
      if (!qr.qrcode || !qr.qrcode_img_content) throw new Error("ClawBot login returned no QR code");
      await opts.onQR?.(qr.qrcode_img_content);
      opts.onStatus?.("等待扫码");
      let statusApi = api;
      let verifyCode = "";
      let scanned = false;
      while (!loginSignal.aborted) {
        const params = new URLSearchParams({ qrcode: qr.qrcode });
        if (verifyCode) params.set("verify_code", verifyCode);
        const result = await requestJson<{
          status?: string;
          bot_token?: string;
          baseurl?: string;
          ilink_bot_id?: string;
          ilink_user_id?: string;
          redirect_host?: string;
        }>(doFetch, `${statusApi}/${statusEndpoint}?${params}`, statusEndpoint, {
          headers: clientHeaders(channel),
          signal: requestSignal(DEFAULT_POLL_TIMEOUT_MS),
        }).catch(() => {
          loginSignal.throwIfAborted();
          return null;
        });
        loginSignal.throwIfAborted();
        switch (result?.status) {
          case "confirmed": {
            const token = result.bot_token?.trim();
            const accountId = result.ilink_bot_id?.trim() || null;
            const userId = result.ilink_user_id?.trim() || null;
            if (!token || !accountId) throw new Error("ClawBot login confirmed without account credentials");
            const baseUrl = result.baseurl?.replace(/\/$/, "") || statusApi;
            if (!validWeixinBotBaseUrl(baseUrl)) throw new Error("ClawBot login returned an unsafe message URL");
            const users = new Set(accountId === previous?.accountId && userId === previous?.userId ? previous.users : []);
            if (userId) users.add(userId);
            const session = { token, baseUrl, accountId, userId, users: [...users], savedAt: new Date().toISOString() };
            saveWeixinBotSession(session);
            return session;
          }
          case "scaned_but_redirect":
            if (result.redirect_host) statusApi = loginRedirect(result.redirect_host);
            break;
          case "scaned":
          case "scanned":
            verifyCode = "";
            if (!scanned) opts.onStatus?.("已扫码，请在微信里确认登录");
            scanned = true;
            break;
          case "need_verifycode":
            if (!opts.onVerifyCode) throw new Error("微信需要输入配对码，请在终端运行 `vic clawbot login`");
            if (verifyCode) opts.onStatus?.("请重新输入微信显示的配对码");
            verifyCode = await opts.onVerifyCode(loginSignal);
            continue;
          case "binded_redirect":
            if (previous) return previous;
            throw new Error("微信显示已绑定，但本机没有登录记录。请在微信里解除旧连接后重试");
        }
        if (result?.status === "expired" || result?.status === "verify_code_blocked") {
          opts.onStatus?.(result.status === "expired" ? "二维码已过期，正在刷新" : "配对码验证次数已用完，正在刷新二维码");
          break;
        }
        await sleep(pollMs);
      }
      loginSignal.throwIfAborted();
    }
    throw new Error("ClawBot QR code expired too many times");
  } catch (err) {
    if (opts.signal?.aborted) throw new Error("ClawBot login cancelled");
    if (deadline.aborted) throw new Error("ClawBot login timed out");
    throw new Error(safeWeixinBotError({ session: previous }, err));
  }
}

export function createWeixinBotUpdates(cfg: WeixinBotConfig, deps: WeixinBotDeps = {}): WeixinBotUpdates {
  let timeoutMs = DEFAULT_POLL_TIMEOUT_MS;
  return async ({ cursor, signal }) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const updates = await postJson<WeixinBotUpdatesResponse>(
        `${cfg.baseUrl}/ilink/bot/getupdates`,
        "ilink/bot/getupdates",
        { get_updates_buf: cursor },
        cfg.token,
        cfg.channel,
        deps,
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      );
      if (updates.longpolling_timeout_ms && Number.isFinite(updates.longpolling_timeout_ms)) {
        timeoutMs = Math.min(120_000, Math.max(1000, updates.longpolling_timeout_ms));
      }
      return updates;
    } catch (err) {
      if (timeout.aborted && !signal?.aborted) return {};
      throw err;
    }
  };
}

function clipBytes(text: string, max: number): string {
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > max - 3) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
}

export function splitWeixinBotText(text: string, max = MAX_WECHAT_BYTES): string[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  if (Buffer.byteLength(clean, "utf8") <= max) return [clean];
  const out: string[] = [];
  let rest = clean;
  while (rest && out.length < MAX_CHUNKS) {
    if (Buffer.byteLength(rest, "utf8") <= max || out.length === MAX_CHUNKS - 1) {
      out.push(clipBytes(rest, max));
      break;
    }
    let end = rest.length;
    while (end > 0 && Buffer.byteLength(rest.slice(0, end), "utf8") > max) end -= 1;
    const cut = Math.max(rest.lastIndexOf("\n\n", end), rest.lastIndexOf("\n", end), rest.lastIndexOf(" ", end));
    const at = cut > end * 0.55 ? cut : end;
    out.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  return out.filter(Boolean);
}

export function createWeixinBotSender(cfg: WeixinBotConfig, deps: WeixinBotDeps = {}): WeixinBotSender {
  return async (target, text) => {
    if (!target.contextToken) throw new Error("the inbound message has no context token; cannot reply");
    for (const part of splitWeixinBotText(text)) {
      await postJson(
        `${cfg.baseUrl}/ilink/bot/sendmessage`,
        "ilink/bot/sendmessage",
        {
          msg: {
            from_user_id: "",
            to_user_id: target.userId,
            client_id: `vic-${randomUUID()}`,
            message_type: 2,
            message_state: 2,
            context_token: target.contextToken,
            item_list: [{ type: 1, text_item: { text: part } }],
          },
        },
        cfg.token,
        cfg.channel,
        deps,
        AbortSignal.timeout(15_000),
      );
    }
    return true;
  };
}

function itemText(item: WeixinBotMessageItem): string {
  if (item.type === 1) return item.text_item?.text ?? "";
  if (item.type === 3) return item.voice_item?.text ? `[语音] ${item.voice_item.text}` : "[语音]";
  if (item.type === 2) return "[图片]";
  if (item.type === 4) return `[文件] ${item.file_item?.file_name ?? ""}`.trim();
  if (item.type === 5) return "[视频]";
  return "";
}

export function normalizeWeixinBotMessage(
  msg: WeixinBotMessage,
): { kind: "ok"; text: string; unsupported: boolean } | { kind: "empty" } {
  const parts: string[] = [];
  let unsupported = false;
  for (const item of msg.item_list ?? []) {
    const text = itemText(item);
    if (text) parts.push(text);
    if (item.type && item.type !== 1) unsupported = true;
    const ref = item.ref_msg;
    if (ref) {
      const quoted = [ref.title ?? "", ref.message_item ? itemText(ref.message_item) : ""].filter(Boolean).join(" | ");
      if (quoted) parts.unshift(`[引用: ${quoted}]`);
    }
  }
  const text = cleanSocialShareText(parts.join("\n"));
  return text ? { kind: "ok", text, unsupported } : { kind: "empty" };
}

function accountKey(cfg: WeixinBotConfig): string {
  return createHash("sha256").update(JSON.stringify([cfg.baseUrl, cfg.session?.accountId ?? cfg.token])).digest("hex");
}

const ROOT_KEY = (cfg: WeixinBotConfig, rootId: string) => `weixin_bot:${accountKey(cfg)}:root:${rootId}`;
const MSG_KEY = (cfg: WeixinBotConfig, message: WeixinBotMessage) => {
  const stable = {
    message_id: message.message_id,
    from_user_id: message.from_user_id,
    create_time_ms: message.create_time_ms,
    client_id: message.client_id,
    item_list: message.item_list,
  };
  return `weixin_bot:${accountKey(cfg)}:msg:${createHash("sha256").update(JSON.stringify(stable)).digest("hex")}`;
};

function actorFor(userId: string): Actor {
  return { device: `weixin-bot:${userId}`, scope: "standard" };
}

function bindTarget(state: WeixinBotState, rootId: string, target: WeixinBotTarget): void {
  state.rootTarget.set(rootId, target);
  state.current.set(target.userId, rootId);
}

function targetForRoot(cfg: WeixinBotConfig, state: WeixinBotState, rootId: string): WeixinBotTarget | null {
  const cached = state.rootTarget.get(rootId);
  if (cached) return cached;
  const saved = db().idempotent(ROOT_KEY(cfg, rootId)) as Partial<WeixinBotTarget> | undefined;
  if (!saved?.userId || !saved.contextToken) return null;
  const target = { userId: saved.userId, contextToken: saved.contextToken };
  state.rootTarget.set(rootId, target);
  return target;
}

function rememberTarget(cfg: WeixinBotConfig, rootId: string, target: WeixinBotTarget): void {
  db().remember(ROOT_KEY(cfg, rootId), target);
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
    lines.push("", `相关文献（${r.matches.length}）：`);
    for (const m of r.matches.slice(0, 3)) {
      lines.push(`- ${clip(oneLine(m.item.title || m.item.url), 80)} (${m.why.join("; ")})`);
    }
  }
  if (r.task) lines.push("", `已启动简报任务 #${r.task.id}，完成后会发回这里。`);
  if (r.understandingTask) lines.push("", `已启动文章内容理解任务 #${r.understandingTask.id}，完成后会发回这里。`);
  return lines.join("\n");
}

function freshHostText(after: number): string | null {
  return (
    db()
      .thread(after, 20)
      .filter((r) => r.author === "host" && r.delivery === "sent" && r.kind !== "card")
      .at(-1)?.text ?? null
  );
}

function tryAnswerOpenCard(text: string, target: WeixinBotTarget, state: WeixinBotState): string | null {
  const root = state.current.get(target.userId);
  if (!root) return null;
  const openCards = db()
    .cards({ open: true })
    .filter((c) => {
      if (!c.taskId) return false;
      const task = db().task(c.taskId);
      return task?.status === "waiting_input" && (task.rootId ?? c.taskId) === root && (c.kind === "question" || c.kind === "approval");
    });
  const card = openCards.at(-1);
  if (!card) return null;
  if (card.kind === "approval") {
    const actor = actorFor(target.userId);
    if (APPROVE_RE.test(text)) {
      answerCard(card.id, card.options.find((o) => o.id === "approve")?.id ?? card.options[0]?.id ?? null, null, actor);
      return "已确认，正在继续执行，完成后会把结果发回这里。";
    }
    if (CANCEL_RE.test(text)) {
      answerCard(card.id, card.options.find((o) => o.id === "cancel")?.id ?? card.options.at(-1)?.id ?? null, null, actor);
      return "已取消该操作。";
    }
    return "当前有一个待确认操作，请直接回复「确认」继续执行，或回复「取消」中止。";
  }
  answerCard(card.id, null, text, actorFor(target.userId));
  return "已收到你的回复，正在继续处理。";
}

function isAllowed(cfg: WeixinBotConfig, userId: string): boolean {
  return cfg.open || cfg.users.has(userId);
}

/** One inbound ClawBot message. Exported so routing and allowlist rules can be tested offline. */
export async function handleWeixinBotMessage(
  msg: WeixinBotMessage,
  cfg: WeixinBotConfig,
  state: WeixinBotState,
  deps: WeixinBotDeps = {},
): Promise<string | null> {
  if (msg.message_type !== 1) return null;
  const userId = msg.from_user_id?.trim();
  const contextToken = msg.context_token?.trim();
  if (!userId || !contextToken) return null;
  const target: WeixinBotTarget = { userId, contextToken };
  const send = deps.send ?? createWeixinBotSender(cfg, deps);

  const key = MSG_KEY(cfg, msg);
  if (db().idempotent(key) !== undefined) return null;
  db().remember(key, "1");

  if (msg.group_id) {
    const reply = "VicBot 目前只在私聊中工作；在群里任何成员都可能代表你执行操作。";
    await send(target, reply);
    return reply;
  }

  const normalized = normalizeWeixinBotMessage(msg);
  if (normalized.kind === "empty") {
    const reply = "暂不支持该消息类型；请发送文字或链接。";
    await send(target, reply);
    return reply;
  }
  const rawText = normalized.text.trim();

  if (/^\/id\b/i.test(rawText)) {
    const reply = `你的微信 ClawBot 用户 ID：\n${userId}`;
    await send(target, reply);
    return reply;
  }

  if (!isAllowed(cfg, userId)) {
    const reply = `此微信账号尚未加入 VicBot 白名单。\n你的用户 ID：${userId}\n请运行 \`vic clawbot allow ${userId}\`，或开启 VICBOT_WEIXIN_BOT_OPEN=1。`;
    await send(target, reply);
    return reply;
  }

  if (/^\/help\b/i.test(rawText)) {
    await send(target, WEIXIN_BOT_HELP);
    return WEIXIN_BOT_HELP;
  }
  if (/^\/status\b/i.test(rawText)) {
    const current = state.current.get(userId);
    const task = current ? db().task(current) : null;
    const reply = task ? taskStatus(task) : statusSummary();
    await send(target, reply);
    return reply;
  }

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
    if (readMatch || paperMatch || (!cfg.chat && normalized.unsupported)) {
      const body = (readMatch?.[1] ?? paperMatch?.[2] ?? rawText).trim();
      if (!body) {
        reply = "请在命令后附上论文链接、DOI 或转发的文章内容。";
      } else {
        const saveOnly = Boolean(paperMatch?.[1]);
        const r = await wechatInbox(
          body,
          { brief: !saveOnly, allowCatalog: true, effort: "standard" },
          actorFor(userId),
          {
            article: deps.article,
            lookup: deps.lookup,
            readArticle: !saveOnly && (Boolean(readMatch) || (deps.readArticle ?? cfg.readArticles)),
          },
        );
        if (r.task) {
          const rootId = r.task.rootId ?? r.task.id;
          bindTarget(state, rootId, target);
          rememberTarget(cfg, rootId, target);
        }
        if (r.understandingTask) {
          const rootId = r.understandingTask.rootId ?? r.understandingTask.id;
          bindTarget(state, rootId, target);
          rememberTarget(cfg, rootId, target);
        }
        reply = formatIntake(r);
      }
    } else if (!cfg.chat) {
      const r = await wechatInbox(
        rawText,
        { brief: true, allowCatalog: true, effort: "standard" },
        actorFor(userId),
        { article: deps.article, lookup: deps.lookup, readArticle: deps.readArticle ?? cfg.readArticles },
      );
      if (r.task) {
        const rootId = r.task.rootId ?? r.task.id;
        bindTarget(state, rootId, target);
        rememberTarget(cfg, rootId, target);
      }
      if (r.understandingTask) {
        const rootId = r.understandingTask.rootId ?? r.understandingTask.id;
        bindTarget(state, rootId, target);
        rememberTarget(cfg, rootId, target);
      }
      reply = formatIntake(r);
    } else {
      const fresh = Boolean(newMatch);
      const body = (newMatch ? (newMatch[1] ?? "") : rawText).trim();
      if (!body) {
        reply = "请在 /new 后输入新的问题或任务。";
      } else {
        const before = db().thread(0, 1).at(-1)?.id ?? 0;
        const result: IntakeResult = intake(
          body,
          { context: fresh ? undefined : state.current.get(userId), fresh },
          actorFor(userId),
        );
        const rootId = result.task?.rootId ?? result.note?.taskId ?? result.row?.taskId ?? null;
        if (rootId) {
          bindTarget(state, rootId, target);
          rememberTarget(cfg, rootId, target);
        }
        reply = result.task
          ? `#${result.task.id} ${result.task.title}\n已开始处理，完成后会发回这里。`
          : result.note
            ? "已补充到当前对话，继续处理中。"
            : freshHostText(before) ?? "已收到。";
      }
    }
  } catch (err) {
    reply = clipUtf8(`VicBot: ${(err as Error).message}`);
  }
  if (reply) await send(target, reply);
  return reply;
}

function loadCursor(path: string, account: string): string {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { cursor?: unknown; account?: unknown };
    if (raw.account === account && typeof raw.cursor === "string" && raw.cursor.length <= 1_000_000) return raw.cursor;
  } catch {}
  return "";
}

function saveCursor(path: string, cursor: string, account: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ cursor, account }), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    console.warn(`ClawBot: cannot save the update cursor: ${(err as Error).message}`);
  }
}

/** Pulls one long-poll batch and processes it in order. Returns the number of handled messages. */
export async function pollWeixinBotOnce(
  cfg: WeixinBotConfig,
  state: WeixinBotState,
  deps: WeixinBotDeps = {},
  signal?: AbortSignal,
): Promise<number> {
  const updates = deps.updates ?? createWeixinBotUpdates(cfg, deps);
  const account = accountKey(cfg);
  const cursor = loadCursor(cfg.cursorPath, account);
  const response = await updates({ cursor, signal });
  let handled = 0;
  for (const msg of response.msgs ?? []) {
    if (signal?.aborted) return handled;
    try {
      const reply = await handleWeixinBotMessage(msg, cfg, state, deps);
      if (reply !== null) handled += 1;
    } catch (err) {
      console.warn(`ClawBot message: ${safeWeixinBotError(cfg, err)}`);
    }
  }
  if (!signal?.aborted && typeof response.get_updates_buf === "string" && response.get_updates_buf !== cursor) {
    saveCursor(cfg.cursorPath, response.get_updates_buf, account);
  }
  return handled;
}

function formatCardPrompt(card: Card): string {
  if (card.kind === "approval") {
    return `【需要确认】${card.title}\n\n${card.body}\n\n请直接回复「确认」继续，或回复「取消」中止。`;
  }
  if (card.kind === "question") {
    return `【需要你的回复】\n${card.body}\n\n直接在此回复你的答案即可继续。`;
  }
  return `【任务暂停】${card.title}\n${card.body}`;
}

/** Forward final reports and cards to the WeChat conversation that started the task. */
export function attachWeixinBotForwarding(
  cfg: WeixinBotConfig,
  state: WeixinBotState,
  send: WeixinBotSender,
): () => void {
  return bus.on((m) => {
    if (m.type === "thread" && m.row.author === "host" && m.row.delivery === "sent" && m.row.kind === "report" && m.row.taskId) {
      const root = db().task(m.row.taskId)?.rootId ?? m.row.taskId;
      const target = targetForRoot(cfg, state, root);
      if (target && isAllowed(cfg, target.userId)) void send(target, m.row.text).catch((err) => console.warn(`ClawBot: ${safeWeixinBotError(cfg, err)}`));
      return;
    }
    if (m.type === "card" && m.card.status === "open" && m.card.taskId && m.card.kind !== "blocked") {
      if (state.cardSeen.has(m.card.id)) return;
      const root = db().task(m.card.taskId)?.rootId ?? m.card.taskId;
      const target = targetForRoot(cfg, state, root);
      if (!target || !isAllowed(cfg, target.userId)) return;
      state.cardSeen.add(m.card.id);
      if (state.cardSeen.size > 500) state.cardSeen.clear();
      void send(target, formatCardPrompt(m.card)).catch((err) => console.warn(`ClawBot card: ${safeWeixinBotError(cfg, err)}`));
    }
  });
}

interface Running {
  key: string;
  config: WeixinBotConfig;
  state: WeixinBotState;
  stop(): void;
}

let started: { stop(): void } | null = null;

function cfgKey(cfg: WeixinBotConfig): string {
  return JSON.stringify([accountKey(cfg), cfg.channel, createHash("sha256").update(cfg.token).digest("hex")]);
}

/**
 * Start the outbound bridge. The manager watches for a QR session file, so `vic clawbot login`
 * takes effect without restarting the daemon. No session means no network activity.
 */
export function startWeixinBot(deps: WeixinBotDeps = {}): { stop(): void } | null {
  if (started) return started;
  let inner: Running | null = null;
  let stopped = false;
  let lastProblem = "";
  const tick = (): void => {
    if (stopped) return;
    const cfg = weixinBotConfig();
    const problem = weixinBotProblem(cfg);
    if (!cfg || problem) {
      inner?.stop();
      inner = null;
      if (problem && problem !== lastProblem) console.warn(`ClawBot: ${problem}; the bridge will wait.`);
      lastProblem = problem ?? "";
      return;
    }
    lastProblem = "";
    const key = cfgKey(cfg);
    if (inner?.key === key) {
      Object.assign(inner.config, cfg);
      return;
    }
    const state = inner && accountKey(inner.config) === accountKey(cfg) ? inner.state : newWeixinBotState();
    inner?.stop();
    const ctl = new AbortController();
    const sender = deps.send ?? createWeixinBotSender(cfg, deps);
    const send: WeixinBotSender = (target, text) => ctl.signal.aborted ? Promise.resolve(false) : sender(target, text);
    const updates = deps.updates ?? createWeixinBotUpdates(cfg, deps);
    const off = attachWeixinBotForwarding(cfg, state, send);
    let running = true;
    const stop = () => {
      if (!running) return;
      running = false;
      ctl.abort();
      off();
      if (inner?.key === key) inner = null;
      console.log("ClawBot: bridge stopped.");
    };
    inner = { key, config: cfg, state, stop };
    console.log(`ClawBot: polling for ${cfg.open ? "all senders" : `${cfg.users.size} allowed sender${cfg.users.size === 1 ? "" : "s"}`}.`);
    void (async () => {
      while (running) {
        try {
          await pollWeixinBotOnce(cfg, state, { ...deps, send, updates }, ctl.signal);
        } catch (err) {
          if (!running || ctl.signal.aborted) break;
          console.warn(`ClawBot: poll failed: ${safeWeixinBotError(cfg, err)}`);
          await (deps.sleep ?? sleep)(3000);
        }
      }
    })();
  };
  tick();
  const timer = setInterval(tick, 2000);
  started = {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      inner?.stop();
      inner = null;
      started = null;
    },
  };
  return started;
}

export function logoutWeixinBot(): void {
  clearWeixinBotSession();
}
