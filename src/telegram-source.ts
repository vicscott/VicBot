import { randomBytes } from "node:crypto";
import type { Database } from "bun:sqlite";
import { db } from "./store";

/**
 * Public Telegram channel sources.
 *
 * A source is a public channel preview (`https://t.me/s/<channel>`): the same page an anonymous
 * browser sees, with no account, session or token. Only `t.me` is fetched, redirects are refused, the
 * body is capped, and a page is parsed into posts, items and price observations. Nothing here reads a
 * private chat, a user account, a `tdata` directory or a session string.
 *
 * A channel post is an announcement, not a live inventory API. `category` says what the post talks
 * about (a stock claim, a promotion, or a notice); `live` is deliberately absent: callers must say the
 * observation is from a public post and show its source time.
 */

export type TelegramSourceKind = "channel" | "user-read";
export type TelegramPostCategory = "stock" | "promotion" | "announcement";

export interface TelegramPostItem {
  key: string;
  label: string;
  price: number;
  currency: string;
  productRef: string | null;
  productUrl: string | null;
}

export interface TelegramPricePoint {
  price: number;
  currency: string;
  postId: string;
  postUrl: string;
  /** The post's own time. null when the page did not publish a parseable datetime. */
  publishedAt: number | null;
  /** When this host fetched the page. */
  observedAt: number;
}

export interface TelegramSourcePost {
  postId: string;
  url: string;
  publishedAt: number | null;
  fetchedAt: number;
  category: TelegramPostCategory;
  text: string;
  items: TelegramPostItem[];
  /** Seller-bot usernames linked from this post; a bot is not proof of identity or stock. */
  bots: string[];
}

/** A seller bot seen in a stored post. The link is the announcement's, not a verified identity. */
export interface TelegramSourceBot {
  username: string;
  postId: string;
  postUrl: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface TelegramSourceItem {
  key: string;
  label: string;
  productRef: string | null;
  productUrl: string | null;
  latest: TelegramPricePoint | null;
  history: TelegramPricePoint[];
}

export interface TelegramSourceView {
  id: string;
  kind: TelegramSourceKind;
  handle: string;
  url: string;
  title: string;
  /** The dialog id for a user-account source; null for a public channel. */
  peerId: string | null;
  createdAt: number;
  lastCheckedAt: number | null;
  lastError: string | null;
  userSelected: boolean;
  consentedAt: number | null;
  postCount: number;
  posts: TelegramSourcePost[];
  items: TelegramSourceItem[];
  bots: TelegramSourceBot[];
}

export interface RefreshResult {
  source: TelegramSourceView;
  addedPosts: number;
  skippedPosts: number;
  recordedPrices: number;
}

export interface ParsedChannel {
  handle: string;
  title: string;
  posts: TelegramSourcePost[];
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PublicFetchDeps {
  /** When a task owns the read, revalidate before dispatch and before persistence. */
  authorize?: () => void;
  fetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

export const TELEGRAM_PUBLIC_ORIGIN = "https://t.me";

/**
 * A network failure often means the daemon's HTTP proxy cannot reach t.me. Say how to repair it
 * without changing anything here: t.me and api.telegram.org are different domains, and an exemption
 * for one does not cover the other.
 */
export function publicReadFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const hint = /proxy|fetch failed|connect|timeout|abort|certificate|enotfound|econn/i.test(message)
    ? " If this daemon uses an outbound proxy, append t.me to the existing VICBOT_NO_PROXY entries while keeping every other entry, then restart the daemon. api.telegram.org is a different domain; exempting it does not exempt t.me."
    : "";
  return `cannot reach the Telegram public preview: ${message}.${hint}`;
}
export const PUBLIC_PAGE_MAX_BYTES = 2 * 1024 * 1024;
const PUBLIC_PAGE_TIMEOUT_MS = 15_000;
const MAX_POSTS_KEPT = 200;
const PRICE_HISTORY_SHOWN = 8;
const POSTS_SHOWN = 8;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS telegram_sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  handle TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  peer_id TEXT,
  created_at INTEGER NOT NULL,
  last_checked_at INTEGER,
  last_error TEXT,
  user_selected INTEGER NOT NULL DEFAULT 0,
  consented_at INTEGER
);
CREATE TABLE IF NOT EXISTS telegram_source_posts (
  source_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  url TEXT NOT NULL,
  published_at INTEGER,
  fetched_at INTEGER NOT NULL,
  category TEXT NOT NULL,
  text TEXT NOT NULL,
  items TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (source_id, post_id)
);
CREATE INDEX IF NOT EXISTS telegram_source_posts_time ON telegram_source_posts(source_id, published_at DESC);
CREATE TABLE IF NOT EXISTS telegram_source_items (
  source_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  label TEXT NOT NULL,
  product_ref TEXT,
  product_url TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, item_key)
);
CREATE TABLE IF NOT EXISTS telegram_source_prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  price REAL NOT NULL,
  currency TEXT NOT NULL,
  post_id TEXT NOT NULL,
  post_url TEXT NOT NULL,
  published_at INTEGER,
  observed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS telegram_source_prices_item ON telegram_source_prices(source_id, item_key, observed_at DESC);
CREATE TABLE IF NOT EXISTS telegram_source_bots (
  source_id TEXT NOT NULL,
  bot TEXT NOT NULL,
  post_id TEXT NOT NULL,
  post_url TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, bot)
);
`;

let ready: Database | null = null;

/** The schema is additive and created on first use, so an existing database needs no migration step. */
function handle(): Database {
  const store = db();
  if (ready !== store.db) {
    store.db.exec(SCHEMA);
    const cols = new Set((store.db.query("PRAGMA table_info(telegram_sources)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("peer_id")) store.db.exec("ALTER TABLE telegram_sources ADD COLUMN peer_id TEXT");
    ready = store.db;
  }
  return store.db;
}

interface SourceRow {
  id: string;
  kind: string;
  handle: string;
  url: string;
  title: string;
  peer_id: string | null;
  created_at: number;
  last_checked_at: number | null;
  last_error: string | null;
  user_selected: number;
  consented_at: number | null;
}

interface PostRow {
  post_id: string;
  url: string;
  published_at: number | null;
  fetched_at: number;
  category: string;
  text: string;
  items: string;
}

interface ItemRow {
  item_key: string;
  label: string;
  product_ref: string | null;
  product_url: string | null;
}

interface PriceRow {
  price: number;
  currency: string;
  post_id: string;
  post_url: string;
  published_at: number | null;
  observed_at: number;
}

function sourceRow(id: string): SourceRow | null {
  return (handle().query("SELECT * FROM telegram_sources WHERE id = ?").get(id) as SourceRow | null) ?? null;
}

/** One canonical spelling for a channel: `@name`, `name` and a t.me link all name the same source. */
export function canonicalTelegramChannel(raw: string): { handle: string; url: string } {
  let value = raw.trim();
  value = value.replace(/^https?:\/\/t\.me\//i, "").replace(/^t\.me\//i, "").replace(/^@/, "");
  value = value.split(/[?#]/)[0]!.replace(/^s\//i, "").replace(/\/+$/, "");
  if (!/^[A-Za-z0-9_]{3,64}$/.test(value)) {
    throw new Error("a Telegram channel is a public @name or a https://t.me/name link");
  }
  // Channel usernames cannot begin with a digit; rejecting that also keeps a numeric chat id from
  // being mistaken for a public channel.
  if (/^\d/.test(value)) throw new Error("use a public @channel name, not a numeric chat id");
  return { handle: value, url: `${TELEGRAM_PUBLIC_ORIGIN}/${value}` };
}

/**
 * The channel link the person adds. A user-account source is stored only with explicit consent and
 * is never fetched by the public reader.
 */
export function addTelegramSource(raw: string, opts: { now?: number } = {}): { source: TelegramSourceView; created: boolean } {
  const canonical = canonicalTelegramChannel(raw);
  const now = opts.now ?? Date.now();
  const existing = handle().query("SELECT * FROM telegram_sources WHERE url = ?").get(canonical.url) as SourceRow | null;
  if (existing) {
    if (existing.kind !== "channel") throw new Error("this channel is already stored as a user-account source");
    return { source: telegramSourceView(existing.id)!, created: false };
  }
  const id = `tg_${randomBytes(6).toString("hex")}`;
  handle()
    .query(
      "INSERT INTO telegram_sources (id, kind, handle, url, title, created_at, last_checked_at, last_error, user_selected, consented_at) VALUES (?, 'channel', ?, ?, '', ?, NULL, NULL, 0, NULL)",
    )
    .run(id, canonical.handle, canonical.url, now);
  return { source: telegramSourceView(id)!, created: true };
}


export function removeTelegramSource(id: string): boolean {
  const exists = handle().query("SELECT id FROM telegram_sources WHERE id = ?").get(id);
  if (!exists) return false;
  const h = handle();
  h.query("DELETE FROM telegram_source_prices WHERE source_id = ?").run(id);
  h.query("DELETE FROM telegram_source_items WHERE source_id = ?").run(id);
  h.query("DELETE FROM telegram_source_posts WHERE source_id = ?").run(id);
  h.query("DELETE FROM telegram_source_bots WHERE source_id = ?").run(id);
  h.query("DELETE FROM telegram_sources WHERE id = ?").run(id);
  return true;
}

/** Public sources are visible by default; personal-account sources require an explicit full-scope read. */
export function listTelegramSources(opts: { includePersonal?: boolean } = {}): TelegramSourceView[] {
  const rows = handle().query("SELECT * FROM telegram_sources ORDER BY created_at DESC").all() as SourceRow[];
  return rows
    .filter((row) => opts.includePersonal === true || row.kind === "channel")
    .map((row) => telegramSourceView(row.id, opts))
    .filter((s): s is TelegramSourceView => !!s);
}

export function telegramSourceView(id: string, opts: { includePersonal?: boolean } = {}): TelegramSourceView | null {
  const row = sourceRow(id);
  if (!row) return null;
  if (opts.includePersonal !== true && row.kind !== "channel") return null;
  const h = handle();
  const postCount = Number((h.query("SELECT COUNT(*) AS n FROM telegram_source_posts WHERE source_id = ?").get(id) as { n: number }).n);
  const postRows = h
    .query("SELECT post_id, url, published_at, fetched_at, category, text, items FROM telegram_source_posts WHERE source_id = ? ORDER BY published_at DESC, post_id DESC LIMIT ?")
    .all(id, POSTS_SHOWN) as PostRow[];
  const botRows = h
    .query("SELECT bot, post_id, post_url, first_seen_at, last_seen_at FROM telegram_source_bots WHERE source_id = ? ORDER BY last_seen_at DESC, bot ASC")
    .all(id) as { bot: string; post_id: string; post_url: string; first_seen_at: number; last_seen_at: number }[];
  const posts: TelegramSourcePost[] = postRows.map((p) => ({
    postId: p.post_id,
    url: p.url,
    publishedAt: p.published_at,
    fetchedAt: p.fetched_at,
    category: categoryOf(p.category),
    text: p.text,
    items: parseStoredItems(p.items),
    bots: botRows.filter((bot) => bot.post_id === p.post_id).map((bot) => bot.bot),
  }));
  const bots: TelegramSourceBot[] = botRows.map((bot) => ({
    username: bot.bot,
    postId: bot.post_id,
    postUrl: bot.post_url,
    firstSeenAt: bot.first_seen_at,
    lastSeenAt: bot.last_seen_at,
  }));
  const itemRows = h
    .query("SELECT item_key, label, product_ref, product_url FROM telegram_source_items WHERE source_id = ? ORDER BY last_seen_at DESC, item_key ASC LIMIT 20")
    .all(id) as ItemRow[];
  const items: TelegramSourceItem[] = itemRows.map((item) => {
    const prices = h
      .query("SELECT price, currency, post_id, post_url, published_at, observed_at FROM telegram_source_prices WHERE source_id = ? AND item_key = ? ORDER BY observed_at DESC, id DESC LIMIT ?")
      .all(id, item.item_key, PRICE_HISTORY_SHOWN) as PriceRow[];
    const history: TelegramPricePoint[] = prices.map((p) => ({
      price: p.price,
      currency: p.currency,
      postId: p.post_id,
      postUrl: p.post_url,
      publishedAt: p.published_at,
      observedAt: p.observed_at,
    }));
    return {
      key: item.item_key,
      label: item.label,
      productRef: item.product_ref,
      productUrl: item.product_url,
      latest: history[0] ?? null,
      history,
    };
  });
  return {
    id: row.id,
    kind: row.kind === "user-read" ? "user-read" : "channel",
    handle: row.handle,
    url: row.url,
    title: row.title,
    peerId: row.peer_id,
    createdAt: row.created_at,
    lastCheckedAt: row.last_checked_at,
    lastError: row.last_error,
    userSelected: row.user_selected === 1,
    consentedAt: row.consented_at,
    postCount,
    posts,
    items,
    bots,
  };
}

export function telegramSourceByHandle(channel: string): TelegramSourceView | null {
  const canonical = canonicalTelegramChannel(channel);
  const row = handle().query("SELECT id FROM telegram_sources WHERE url = ?").get(canonical.url) as { id: string } | null;
  return row ? telegramSourceView(row.id) : null;
}

/** The same bot spelling people use (`@Name`, `name`, a t.me link) means one seller account. */
export function normalizeTelegramBot(raw: string): string | null {
  const value = raw
    .trim()
    .replace(/^https?:\/\/t\.me\//i, "")
    .replace(/^t\.me\//i, "")
    .replace(/^@/, "")
    .split(/[?#/]/)[0]!
    .toLowerCase();
  return /^[a-z][a-z0-9_]{3,31}$/.test(value) ? value : null;
}

/** Sources whose stored announcements linked to this seller bot. Never a claim that the bot is genuine. */
export function telegramSourcesForBot(raw: string, opts: { includePersonal?: boolean } = {}): TelegramSourceView[] {
  const bot = normalizeTelegramBot(raw);
  if (!bot) return [];
  return listTelegramSources(opts).filter((source) => source.bots.some((entry) => entry.username === bot));
}

/**
 * Fetch and parse the anonymous public preview. The target host is fixed, redirects are refused,
 * and a body larger than the cap is abandoned before it is buffered.
 */
export async function fetchTelegramPublicChannel(handle: string, deps: PublicFetchDeps = {}): Promise<ParsedChannel> {
  const canonical = canonicalTelegramChannel(handle);
  // Deliberately the global fetch: the daemon calls applyOutboundProxy() before starting the
  // bridge, so Bun applies HTTPS_PROXY/HTTP_PROXY/NO_PROXY to this public read as well.
  const doFetch = deps.fetch ?? (fetch as FetchLike);
  const now = deps.now ?? Date.now;
  const url = `${TELEGRAM_PUBLIC_ORIGIN}/s/${canonical.handle}`;
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "GET",
      headers: { accept: "text/html", "user-agent": "VicBot/1.5" },
      redirect: "manual",
      signal: AbortSignal.timeout(deps.timeoutMs ?? PUBLIC_PAGE_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(publicReadFailure(error));
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new Error("Telegram redirected the public channel page; refusing to follow it");
  }
  if (!res.ok) {
    await res.body?.cancel();
    if ([407, 502, 503, 504].includes(res.status)) throw new Error(publicReadFailure(new Error(`proxy/page gateway returned HTTP ${res.status}`)));
    throw new Error(`Telegram public channel page failed (HTTP ${res.status})`);
  }
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("text/html") && !contentType.startsWith("application/xhtml+xml")) {
    await res.body?.cancel();
    throw new Error("Telegram returned a non-HTML public channel page");
  }
  const html = new TextDecoder().decode(await readCapped(res, PUBLIC_PAGE_MAX_BYTES));
  const parsed = parseTelegramPublicPage(html, canonical.handle);
  return { ...parsed, posts: parsed.posts.map((p) => ({ ...p, fetchedAt: now() })) };
}

async function readCapped(res: Response, cap: number): Promise<Uint8Array> {
  if (!res.body) throw new Error("Telegram returned an empty channel page");
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) {
    await res.body.cancel();
    throw new Error("the public channel page is larger than the allowed 2 MiB");
  }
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
        throw new Error("the public channel page is larger than the allowed 2 MiB");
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

/** Parse the preview HTML. Exported so fixtures pin the shape without a live Telegram request. */
export function parseTelegramPublicPage(html: string, fallbackHandle = ""): ParsedChannel {
  const title = channelTitle(html) || fallbackHandle;
  const starts: { index: number; id: string }[] = [];
  const re = /data-post="([^"]+)"/g;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    if (m.index !== undefined) starts.push({ index: m.index, id: m[1]! });
  }
  const posts: TelegramSourcePost[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!;
    const end = starts[i + 1]?.index ?? html.length;
    const block = html.slice(start.index, end);
    const dataPost = /data-post="([^"]+)"/.exec(block)?.[1] ?? start.id;
    const match = /^([^/]+)\/(\d+)$/.exec(dataPost.replace(/[?#].*$/, ""));
    if (!match) continue;
    const [, channelHandle, postId] = match;
    if (!channelHandle || !postId) continue;
    if (fallbackHandle && channelHandle.toLowerCase() !== fallbackHandle.toLowerCase()) continue;
    const rawText = divInner(block, "tgme_widget_message_text");
    if (rawText === null) continue;
    const text = htmlToText(rawText);
    if (!text) continue;
    const publishedAt = postTime(block);
    const items = extractPostItems(text, productRefIn(block));
    posts.push({
      postId: postId!,
      url: `${TELEGRAM_PUBLIC_ORIGIN}/${channelHandle}/${postId}`,
      publishedAt,
      fetchedAt: Date.now(),
      category: classifyTelegramPost(text),
      text,
      items,
      bots: botHandlesIn(block, channelHandle),
    });
  }
  posts.sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0) || Number(b.postId) - Number(a.postId));
  return { handle: fallbackHandle, title, posts };
}

const TELEGRAM_RESERVED_PATHS = new Set([
  "s", "c", "k", "a", "addstickers", "addtheme", "contact", "invoice", "joinchat", "login", "proxy", "setlanguage", "share", "socks", "telegram", "boost", "giftcode",
]);

/**
 * Seller-bot usernames a post links to.
 *
 * A channel announcement commonly carries `https://t.me/<bot>?start=<item>` or names a `@…_bot`. Only
 * those two shapes are links to a bot: a plain channel mention is not evidence of a seller account.
 * The channel itself and Telegram's reserved paths are excluded, so a channel's own t.me link never
 * becomes a "bot".
 */
export function botHandlesIn(html: string, channelHandle = ""): string[] {
  const found = new Set<string>();
  const own = channelHandle.replace(/^@/, "").toLowerCase();
  const add = (raw: string): void => {
    const value = raw.replace(/^@/, "").trim().toLowerCase();
    if (!value || value === own || TELEGRAM_RESERVED_PATHS.has(value)) return;
    if (!/^[a-z][a-z0-9_]{3,31}$/.test(value)) return;
    found.add(value);
  };
  for (const match of html.matchAll(/(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]{3,64})(\?[^\s"'<>]*)?/gi)) {
    const handle = match[1]!;
    const query = match[2] ?? "";
    if (/[?&]start=/i.test(query) || /_bot$/i.test(handle)) add(handle);
  }
  for (const match of html.matchAll(/@([A-Za-z][A-Za-z0-9_]{3,31})/g)) {
    if (/_bot$/i.test(match[1]!)) add(match[1]!);
  }
  return [...found];
}

function channelTitle(html: string): string {
  const meta = /<meta[^>]+(?:property|name)="og:title"[^>]+content="([^"]*)"/i.exec(html) ?? /<meta[^>]+content="([^"]*)"[^>]+(?:property|name)="og:title"/i.exec(html);
  if (meta?.[1]) return htmlToText(meta[1]).trim();
  const header = divInner(html, "tgme_channel_info_header_title");
  return header ? htmlToText(header).trim() : "";
}

/** The first `div` whose class contains `className`, returned with a balanced-tag scan. */
function divInner(html: string, className: string): string | null {
  const open = new RegExp(`<div\\b[^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*>`, "i").exec(html);
  if (!open || open.index === undefined) return null;
  let depth = 1;
  let at = open.index + open[0].length;
  const tag = /<\/?div\b[^>]*>/gi;
  tag.lastIndex = at;
  for (let t = tag.exec(html); t; t = tag.exec(html)) {
    depth += /^<\/div/i.test(t[0]) ? -1 : 1;
    if (depth === 0) return html.slice(at, t.index);
  }
  return html.slice(at);
}

function postTime(block: string): number | null {
  const m = /<time[^>]+datetime="([^"]+)"/i.exec(block);
  if (!m?.[1]) return null;
  const parsed = Date.parse(m[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Message text only: links are not followed, images are not read, and markup becomes plain text. */
export function htmlToText(raw: string): string {
  const withBreaks = raw.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(?:p|div|li|blockquote)\s*>/gi, "\n");
  const stripped = withBreaks.replace(/<[^>]*>/g, "");
  return decodeEntities(stripped)
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => codePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => codePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function codePoint(value: number): string {
  return Number.isFinite(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : "";
}

/** A stock claim wins over a promotion, because "restocked" is the part a buyer needs to verify. */
export function classifyTelegramPost(text: string): TelegramPostCategory {
  if (/(?:\brestock(?:ed|ing)?\b|\bback in stock\b|\bin stock\b|补货|有货|现货|库存|到货)/i.test(text)) return "stock";
  if (/(?:\bsale\b|\bdiscount\b|\bpromo(?:tion)?\b|\bdeal\b|\bcoupon\b|上新|促销|优惠|折扣|活动|特价)/i.test(text)) return "promotion";
  return "announcement";
}

function categoryOf(raw: string): TelegramPostCategory {
  return raw === "stock" || raw === "promotion" ? raw : "announcement";
}

const PRICE_PATTERN = "(USDT|US\\$|USD|CNY|RMB|EUR|GBP|\\$|¥|€|£)\\s*(\\d{1,7}(?:[.,]\\d{1,2})?)(?!\\d)|(\\d{1,7}(?:[.,]\\d{1,2})?)\\s*(USDT|USD|CNY|RMB|EUR|GBP|U)(?![\\w])";

function currencyOf(raw: string): string {
  const value = raw.toUpperCase();
  if (value === "$" || value === "US$" || value === "USD") return "USD";
  if (value === "¥" || value === "CNY" || value === "RMB") return "CNY";
  if (value === "€" || value === "EUR") return "EUR";
  if (value === "£" || value === "GBP") return "GBP";
  return "USDT";
}

function amount(raw: string): number {
  return Number(raw.replace(",", "."));
}

/** Prices need a currency marker; a bare number is far more often a date, count or post id. */
function priceHits(line: string): { index: number; end: number; price: number; currency: string }[] {
  const re = new RegExp(PRICE_PATTERN, "gi");
  const hits: { index: number; end: number; price: number; currency: string }[] = [];
  for (let m = re.exec(line); m; m = re.exec(line)) {
    const currency = m[1] ?? m[4];
    const number = m[2] ?? m[3];
    if (!currency || !number) continue;
    const price = amount(number);
    if (!Number.isFinite(price) || price <= 0) continue;
    hits.push({ index: m.index, end: m.index + m[0].length, price, currency: currencyOf(currency) });
  }
  return hits;
}

function cleanLabel(raw: string): string {
  const stripLeading = (value: string): string => value.replace(/^[^\p{L}\p{N}]+/u, "");
  let value = stripLeading(raw);
  // A channel often prefixes an item with the post's own label (“Flash Sale:”, “Restocked!”,
  // “限时促销：”). That prefix describes the post, not the product, so it must not create an item.
  const postPrefix =
    /^(?:flash\s+sale|限时|今日|最新|补货|到货|现货|有货|促销|优惠|折扣|活动|特价|上新|通知|公告|restock(?:ed|ing)?|sale|promo(?:tion)?|deal|new|price|售价|价格|现价|促销价)\s*[:：\-–—]?\s*/iu;
  for (let i = 0; i < 6; i += 1) {
    const stripped = stripLeading(value).replace(postPrefix, "").trim();
    if (stripped === value) break;
    value = stripped;
  }
  return value
    .replace(/[\u200B-\u200F\u2060-\u206F\uFEFF]/g, "")
    .replace(/\b(?:flash\s+sale|price|only|now)\b/gi, " ")
    .replace(/(?:售价|价格|现价|仅需|只要)/g, " ")
    .replace(/[|:：\-–—=,，]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

export function itemKeyOf(label: string): string {
  return label
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u2060-\u206F\uFEFF]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[|:：\-–—=,，]+$/, "")
    .trim();
}

/** `?start=item_386` names a product in the seller bot; a full t.me link is kept as a URL. */
export function productRefIn(text: string): { ref: string; url: string | null } | null {
  const full = /(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]{3,64})\?start=([A-Za-z0-9_-]{1,64})/i.exec(text);
  if (full) return { ref: full[2]!, url: `https://t.me/${full[1]}?start=${full[2]}` };
  const short = /(?:^|[\s(])start=([A-Za-z0-9_-]{1,64})/i.exec(text);
  return short ? { ref: short[1]!, url: null } : null;
}

/** Items and prices are a best-effort reading of a post; an unlabelled number is not an item. */
export function extractPostItems(text: string, defaultProductRef: { ref: string; url: string | null } | null = null): TelegramPostItem[] {
  const items: TelegramPostItem[] = [];
  const seen = new Set<string>();
  const postRef = defaultProductRef ?? productRefIn(text);
  const lines = text
    .split(/\n|[;；]/)
    .map((line) => line.trim())
    .filter(Boolean);
  let context = "";
  for (const line of lines) {
    const hits = priceHits(line);
    if (!hits.length) {
      const candidate = cleanLabel(line);
      if (candidate.length >= 2 && candidate.length <= 80) context = candidate;
      continue;
    }
    const first = hits[0]!;
    const prefix = cleanLabel(line.slice(0, first.index));
    // A real Telegram post usually puts the product on one line and “Price: 1.34 USD” on the next,
    // so the price line's own prefix is often empty. The nearest preceding product line is the label.
    const label = prefix.length >= 2 ? prefix : context;
    if (label.length < 2) continue;
    const key = itemKeyOf(label);
    if (!key) continue;
    const ref = productRefIn(line) ?? postRef;
    for (const hit of hits) {
      const dedupe = `${key}\u0000${hit.price}\u0000${hit.currency}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      items.push({
        key,
        label,
        price: hit.price,
        currency: hit.currency,
        productRef: ref?.ref ?? null,
        productUrl: ref?.url ?? null,
      });
    }
    context = label;
  }
  return items;
}

function parseStoredItems(raw: string): TelegramPostItem[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is TelegramPostItem => {
      if (!item || typeof item !== "object") return false;
      const value = item as Partial<TelegramPostItem>;
      return typeof value.key === "string" && typeof value.label === "string" && typeof value.price === "number" && typeof value.currency === "string";
    });
  } catch {
    return [];
  }
}

/**
 * Fetch a public source and persist only posts this host has not stored. The first refresh is the
 * baseline; later refreshes add new posts, while repeat publishes of the same post are skipped.
 */
export async function refreshTelegramSource(id: string, deps: PublicFetchDeps = {}): Promise<RefreshResult> {
  const row = sourceRow(id);
  if (!row) throw new Error("no such Telegram source");
  if (row.kind === "user-read") {
    throw new Error("this source is read through your own Telegram account and cannot be fetched by the public reader");
  }
  const now = deps.now ?? Date.now;
  deps.authorize?.();
  try {
    const parsed = await fetchTelegramPublicChannel(row.handle, deps);
    deps.authorize?.();
    return persistTelegramPosts(row.id, parsed, now());
  } catch (error) {
    deps.authorize?.();
    handle().query("UPDATE telegram_sources SET last_checked_at = ?, last_error = ? WHERE id = ?").run(now(), (error as Error).message, id);
    throw error;
  }
}

/** Persist parsed posts from either public preview or an authorised user read. */
export function persistTelegramPosts(id: string, parsed: ParsedChannel, now: number): RefreshResult {
  const h = handle();
  let addedPosts = 0;
  let skippedPosts = 0;
  let recordedPrices = 0;
  h.transaction(() => {
    if (parsed.title) h.query("UPDATE telegram_sources SET title = ? WHERE id = ?").run(parsed.title, id);
    h.query("UPDATE telegram_sources SET last_checked_at = ?, last_error = NULL WHERE id = ?").run(now, id);
    const insertPost = h.query(
      "INSERT OR IGNORE INTO telegram_source_posts (source_id, post_id, url, published_at, fetched_at, category, text, items) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const upsertBot = h.query(
      `INSERT INTO telegram_source_bots (source_id, bot, post_id, post_url, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, bot) DO UPDATE SET post_id = excluded.post_id, post_url = excluded.post_url, last_seen_at = excluded.last_seen_at`,
    );
    const upsertItem = h.query(
      `INSERT INTO telegram_source_items (source_id, item_key, label, product_ref, product_url, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, item_key) DO UPDATE SET label = excluded.label, product_ref = COALESCE(excluded.product_ref, telegram_source_items.product_ref), product_url = COALESCE(excluded.product_url, telegram_source_items.product_url), last_seen_at = excluded.last_seen_at`,
    );
    const latestPrice = h.query(
      "SELECT price, currency FROM telegram_source_prices WHERE source_id = ? AND item_key = ? ORDER BY observed_at DESC, id DESC LIMIT 1",
    );
    const insertPrice = h.query(
      "INSERT INTO telegram_source_prices (source_id, item_key, price, currency, post_id, post_url, published_at, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const post of [...parsed.posts].sort((a, b) => (a.publishedAt ?? 0) - (b.publishedAt ?? 0) || Number(a.postId) - Number(b.postId))) {
      const inserted = insertPost.run(id, post.postId, post.url, post.publishedAt, now, post.category, post.text, JSON.stringify(post.items));
      // Bot links are recorded even for an already-stored post: a database written before this
      // table existed gains the association on the next read without inventing a new observation.
      for (const bot of post.bots) upsertBot.run(id, bot, post.postId, post.url, now, now);
      if (inserted.changes === 0) {
        skippedPosts += 1;
        continue;
      }
      addedPosts += 1;
      for (const item of post.items) {
        upsertItem.run(id, item.key, item.label, item.productRef, item.productUrl, now, now);
        const previous = latestPrice.get(id, item.key) as { price: number; currency: string } | null;
        if (previous && previous.price === item.price && previous.currency === item.currency) continue;
        insertPrice.run(id, item.key, item.price, item.currency, post.postId, post.url, post.publishedAt, now);
        recordedPrices += 1;
      }
    }
    // The preview keeps a long history; retaining a bounded tail is enough for "what changed" and
    // keeps an unattended source from growing without limit.
    h.query(
      "DELETE FROM telegram_source_posts WHERE source_id = ? AND post_id NOT IN (SELECT post_id FROM telegram_source_posts WHERE source_id = ? ORDER BY published_at DESC, post_id DESC LIMIT ?)",
    ).run(id, id, MAX_POSTS_KEPT);
  })();
  return { source: telegramSourceView(id, { includePersonal: true })!, addedPosts, skippedPosts, recordedPrices };
}

export interface TelegramUserSourceRecord {
  id: string;
  handle: string;
  url: string;
  peerId: string | null;
  userSelected: boolean;
  consentedAt: number | null;
}

/** A source that may be read through the person's own account must have been selected and consented. */
export function userSourceRecord(id: string): TelegramUserSourceRecord | null {
  const row = sourceRow(id);
  if (!row || row.kind !== "user-read" || row.user_selected !== 1 || !row.consented_at) return null;
  return { id: row.id, handle: row.handle, url: row.url, peerId: row.peer_id, userSelected: true, consentedAt: row.consented_at };
}

/** Whether a stored row names the user-account path, regardless of consent. */
export function isTelegramUserSource(id: string): boolean {
  return sourceRow(id)?.kind === "user-read";
}

export function describeTelegramSource(source: TelegramSourceView): string {
  const title = source.title || `@${source.handle}`;
  const when = source.lastCheckedAt ? new Date(source.lastCheckedAt).toLocaleString() : "never";
  return `[${source.id}] ${title} (@${source.handle}) — ${source.postCount} post(s), checked ${when}${source.lastError ? `, error: ${source.lastError}` : ""}`;
}

export function formatTelegramSourceDetail(source: TelegramSourceView): string {
  const lines = [
    `${source.title || `@${source.handle}`} (@${source.handle})`,
    source.url,
    `Posts: ${source.postCount}; last checked: ${source.lastCheckedAt ? new Date(source.lastCheckedAt).toLocaleString() : "never"}`,
  ];
  if (source.bots.length) {
    lines.push(`Seller bot links in announcements: ${source.bots.map((bot) => `@${bot.username} (post ${bot.postId})`).join(", ")}`);
  }
  if (source.lastError) lines.push(`Last error: ${source.lastError}`);
  lines.push("", "Source time is the channel post's own time. A public channel post is an announcement, not live inventory.");
  for (const item of source.items.slice(0, 8)) {
    const latest = item.latest;
    lines.push(
      latest
        ? `- ${item.label}: ${latest.currency} ${latest.price.toFixed(2)} — post ${latest.postId}${latest.publishedAt ? ` at ${new Date(latest.publishedAt).toLocaleString()}` : " (time unknown)"}${item.productRef ? `, ${item.productRef}` : ""}`
        : `- ${item.label}: no price`,
    );
    if (item.history.length > 1) {
      lines.push(`  history: ${item.history.slice(0, 5).reverse().map((p) => `${p.currency} ${p.price.toFixed(2)}`).join(" → ")}`);
    }
  }
  for (const post of source.posts.slice(0, 3)) {
    const text = post.text.replace(/\s+/g, " ").slice(0, 180);
    lines.push("", `[${post.category}] ${post.url}${post.publishedAt ? ` — ${new Date(post.publishedAt).toLocaleString()}` : ""}`, text);
  }
  return lines.join("\n");
}

/* ── user-account selections ─────────────────────────────────────────────── */

/**
 * Store a dialog the person explicitly selected from their own account. Only the id, title and
 * username are kept; the session lives in the account connector, not here, and access hashes are
 * deliberately not stored.
 */
export function addTelegramUserDialog(input: { peerId: string; title: string; username?: string | null; now?: number }): { source: TelegramSourceView; created: boolean } {
  const peerId = input.peerId.trim();
  if (!/^-?\d{1,20}$/.test(peerId)) throw new Error("a Telegram dialog id is numeric");
  const title = input.title.trim().slice(0, 200) || `dialog ${peerId}`;
  const username = input.username?.replace(/^@/, "").trim() || "";
  const now = input.now ?? Date.now();
  const url = `tg://user/${peerId}`;
  const h = handle();
  const existing = h.query("SELECT * FROM telegram_sources WHERE url = ? OR peer_id = ?").get(url, peerId) as SourceRow | null;
  if (existing) {
    if (existing.kind !== "user-read") throw new Error("this dialog is already stored as a public channel source");
    h.query("UPDATE telegram_sources SET title = ?, handle = ?, peer_id = ?, user_selected = 1, consented_at = COALESCE(consented_at, ?) WHERE id = ?").run(title, username || title, peerId, now, existing.id);
    return { source: telegramSourceView(existing.id, { includePersonal: true })!, created: false };
  }
  const id = `tg_${randomBytes(6).toString("hex")}`;
  h.query(
    "INSERT INTO telegram_sources (id, kind, handle, url, title, peer_id, created_at, last_checked_at, last_error, user_selected, consented_at) VALUES (?, 'user-read', ?, ?, ?, ?, ?, NULL, NULL, 1, ?)",
  ).run(id, username || title, url, title, peerId, now, now);
  return { source: telegramSourceView(id, { includePersonal: true })!, created: true };
}

/**
 * Disconnecting the account removes the selected dialogs and any monitor/alert rows attached to them.
 * The source-monitor tables may not exist yet on an older database, so this cleanup is guarded.
 */
export function removeTelegramUserSources(): number {
  const ids = (handle().query("SELECT id FROM telegram_sources WHERE kind = 'user-read'").all() as { id: string }[]).map((row) => row.id);
  if (!ids.length) return 0;
  const placeholders = ids.map(() => "?").join(",");
  const h = db().db;
  const exists = (name: string): boolean => !!h.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (exists("telegram_source_watches")) {
    if (exists("telegram_source_alert_deliveries")) {
      h.query(`DELETE FROM telegram_source_alert_deliveries WHERE alert_id IN (SELECT id FROM telegram_source_alerts WHERE watch_id IN (SELECT id FROM telegram_source_watches WHERE source_id IN (${placeholders})))`).run(...ids);
    }
    if (exists("telegram_source_alerts")) h.query(`DELETE FROM telegram_source_alerts WHERE watch_id IN (SELECT id FROM telegram_source_watches WHERE source_id IN (${placeholders}))`).run(...ids);
    if (exists("telegram_source_watch_runs")) h.query(`DELETE FROM telegram_source_watch_runs WHERE source_id IN (${placeholders})`).run(...ids);
    h.query(`DELETE FROM telegram_source_watches WHERE source_id IN (${placeholders})`).run(...ids);
  }
  for (const id of ids) removeTelegramSource(id);
  return ids.length;
}

/* ── cross-source comparison ────────────────────────────────────────────── */

export interface TelegramOffer {
  sourceId: string;
  sourceTitle: string;
  handle: string;
  peerId: string | null;
  label: string;
  price: number;
  currency: string;
  postId: string;
  postUrl: string;
  publishedAt: number | null;
  observedAt: number;
  productRef: string | null;
  productUrl: string | null;
}

export interface TelegramComparisonGroup {
  key: string;
  label: string;
  currency: string;
  /** Distinct merchants, never merged by a product code. */
  offers: TelegramOffer[];
  /** The normalised label plus currency is the only equality rule. */
  comparisonBasis: "normalised-label+currency";
  productRefsDiffer: boolean;
}

export interface TelegramComparison {
  query: string;
  groups: TelegramComparisonGroup[];
  /** Keys present in more than one currency; they are not converted or merged. */
  mixedCurrencyKeys: string[];
  notes: string[];
}

/**
 * Compare latest observations across sources by normalised item label and currency.
 *
 * A merchant product code such as `item_386` is scoped to the bot that issued it: the same code at
 * another merchant does not prove the same product, and different codes at the same merchant do not
 * prove different products. Codes are shown, never used as the equality key. Currencies are never
 * converted.
 */
export function compareTelegramItems(query = "", opts: { minSources?: number; includePersonal?: boolean } = {}): TelegramComparison {
  const needle = query.trim().toLowerCase();
  const groups = new Map<string, TelegramComparisonGroup>();
  const currenciesByKey = new Map<string, Set<string>>();
  for (const source of listTelegramSources({ includePersonal: opts.includePersonal })) {
    for (const item of source.items) {
      if (!item.latest) continue;
      if (needle && !item.key.includes(needle) && !item.label.toLowerCase().includes(needle)) continue;
      const latest = item.latest;
      const groupKey = `${item.key}\u0000${latest.currency}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = { key: item.key, label: item.label, currency: latest.currency, offers: [], comparisonBasis: "normalised-label+currency", productRefsDiffer: false };
        groups.set(groupKey, group);
      }
      group.offers.push({
        sourceId: source.id,
        sourceTitle: source.title || `@${source.handle}`,
        handle: source.handle,
        peerId: source.peerId,
        label: item.label,
        price: latest.price,
        currency: latest.currency,
        postId: latest.postId,
        postUrl: latest.postUrl,
        publishedAt: latest.publishedAt,
        observedAt: latest.observedAt,
        productRef: item.productRef,
        productUrl: item.productUrl,
      });
      const currencies = currenciesByKey.get(item.key) ?? new Set<string>();
      currencies.add(latest.currency);
      currenciesByKey.set(item.key, currencies);
    }
  }
  const minSources = Math.max(1, opts.minSources ?? 2);
  const result: TelegramComparisonGroup[] = [];
  for (const group of groups.values()) {
    const merchants = new Set(group.offers.map((offer) => offer.sourceId));
    if (merchants.size < minSources) continue;
    group.offers.sort((a, b) => a.price - b.price || a.sourceTitle.localeCompare(b.sourceTitle) || a.postId.localeCompare(b.postId));
    const refs = new Set(group.offers.map((offer) => offer.productRef).filter((ref): ref is string => !!ref));
    group.productRefsDiffer = refs.size > 1;
    result.push(group);
  }
  result.sort((a, b) => a.key.localeCompare(b.key) || a.currency.localeCompare(b.currency));
  const mixedCurrencyKeys = [...currenciesByKey.entries()].filter(([, currencies]) => currencies.size > 1).map(([key]) => key).sort();
  return {
    query: query.trim(),
    groups: result,
    mixedCurrencyKeys,
    notes: [
      "Comparison keys are the normalised item label plus currency; a product code is merchant-scoped and never proves equivalence.",
      "Specifications are only as precise as the channel text; a matching label is a candidate, not a guarantee of the same product.",
      "Currencies are shown separately and never converted.",
    ],
  };
}

/** A compact, deterministic comparison message for chat and UI copy. */
export function formatTelegramComparison(result: TelegramComparison): string {
  if (!result.groups.length) return result.query ? `No cross-source match for "${result.query}".` : "No item appears in more than one source yet.";
  const lines: string[] = [];
  for (const group of result.groups.slice(0, 10)) {
    lines.push(`${group.label} (${group.currency})`);
    for (const offer of group.offers) {
      lines.push(`- ${offer.sourceTitle}: ${offer.currency} ${offer.price.toFixed(2)} — post ${offer.postId}${offer.publishedAt ? ` at ${new Date(offer.publishedAt).toLocaleString()}` : ""}${offer.productRef ? `; code ${offer.productRef}` : ""}`);
    }
    if (group.productRefsDiffer) lines.push("  codes differ by merchant; they are shown, not used to prove equivalence.");
  }
  if (result.mixedCurrencyKeys.length) lines.push(`Mixed currencies not merged: ${result.mixedCurrencyKeys.join(", ")}.`);
  lines.push("", result.notes[1]!);
  return lines.join("\n");
}

/** Persist one authorised account read through the same post/item/price tables as a public source. */
export function persistTelegramUserRead(
  sourceId: string,
  read: { title: string; posts: { postId: string; text: string; publishedAt: number | null }[] },
  now = Date.now(),
): RefreshResult {
  const source = telegramSourceView(sourceId, { includePersonal: true });
  if (!source) throw new Error("no such Telegram source");
  if (source.kind !== "user-read") throw new Error("this source is not a user-account source");
  const base = source.peerId ? `tg://user/${source.peerId}` : source.url;
  const parsed: ParsedChannel = {
    handle: source.handle,
    title: read.title || source.title,
    posts: read.posts.map((post) => ({
      postId: post.postId,
      url: source.peerId && source.handle && !source.handle.startsWith("@") && source.handle !== source.title && !/^\d+$/.test(source.handle)
        ? `${TELEGRAM_PUBLIC_ORIGIN}/${source.handle}/${post.postId}`
        : `${base}/${post.postId}`,
      publishedAt: post.publishedAt,
      fetchedAt: now,
      category: classifyTelegramPost(post.text),
      text: post.text,
      items: extractPostItems(post.text),
      bots: botHandlesIn(post.text, source.handle),
    })),
  };
  return persistTelegramPosts(sourceId, parsed, now);
}
