import type { Database } from "bun:sqlite";
import { db } from "./store";
import { telegramChats, telegramReady } from "./telegram-config";
import {
  compareTelegramItems,
  formatTelegramComparison,
  persistTelegramUserRead,
  refreshTelegramSource,
  telegramSourceView,
  type FetchLike,
  type RefreshResult,
  type TelegramPricePoint,
  type TelegramSourceView,
} from "./telegram-source";
import { readAuthorizedUserSource } from "./telegram-user-read";
import { formatAt, nextAt, parseAt, parseWeekday } from "./watch";
import type { WatchCadence } from "./types";

/**
 * Deterministic source monitors.
 *
 * A source watch is a durable row next to the ordinary research watches, but its firing does not
 * start a model task: it fetches/reads the selected source, persists posts and prices, evaluates a
 * numeric drop threshold, and writes a structured run. The timer only wakes it; the result is
 * reproducible from the source text and the stored history.
 */

export type SourceWatchStatus = "armed" | "paused";
export type SourceWatchRunStatus = "ok" | "failed";
export type SourceWatchDeliveryStatus = "pending" | "sent" | "failed" | "noted";

export interface SourceWatch {
  id: number;
  sourceId: string;
  cadence: WatchCadence;
  atMinute: number;
  weekday: number | null;
  dropPercent: number;
  status: SourceWatchStatus;
  delivery: "none" | "telegram";
  nextAt: number;
  lastRunAt: number | null;
  lastCheckedAt: number | null;
  lastError: string | null;
  lastNote: string | null;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

export interface SourceWatchRun {
  id: number;
  watchId: number;
  sourceId: string;
  startedAt: number;
  finishedAt: number;
  status: SourceWatchRunStatus;
  addedPosts: number;
  skippedPosts: number;
  recordedPrices: number;
  alerts: number;
  error: string | null;
  createdAt: number;
}

export interface SourceWatchAlert {
  id: number;
  watchId: number;
  sourceId: string;
  itemKey: string;
  label: string;
  oldPrice: number;
  newPrice: number;
  currency: string;
  dropPercent: number;
  postId: string;
  postUrl: string;
  publishedAt: number | null;
  productRef: string | null;
  status: SourceWatchDeliveryStatus;
  createdAt: number;
}

export interface SourceWatchView extends SourceWatch {
  source: TelegramSourceView | null;
  runs: SourceWatchRun[];
  alerts: SourceWatchAlert[];
}

export interface SourceWatchDeps {
  fetch?: FetchLike;
  now?: () => number;
  /** Offline tests can provide the authorized reader; production uses the real client. */
  readUserSource?: (sourceId: string) => Promise<RefreshResult>;
}

const RETRY_MS = 5 * 60_000;
const MAX_RETRY_MS = 6 * 60 * 60_000;
const MAX_RUNS_SHOWN = 12;
const MAX_ALERTS_SHOWN = 20;
const DELIVERY_LIMIT = 20;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS telegram_source_watches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL,
  cadence TEXT NOT NULL,
  at_minute INTEGER NOT NULL,
  weekday INTEGER,
  drop_percent REAL NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'armed',
  delivery TEXT NOT NULL DEFAULT 'telegram',
  next_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_checked_at INTEGER,
  last_error TEXT,
  last_note TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS telegram_source_watches_due ON telegram_source_watches(status, next_at);
CREATE TABLE IF NOT EXISTS telegram_source_watch_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  added_posts INTEGER NOT NULL DEFAULT 0,
  skipped_posts INTEGER NOT NULL DEFAULT 0,
  recorded_prices INTEGER NOT NULL DEFAULT 0,
  alerts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS telegram_source_watch_runs_watch ON telegram_source_watch_runs(watch_id, created_at DESC);
CREATE TABLE IF NOT EXISTS telegram_source_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  watch_id INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  label TEXT NOT NULL,
  old_price REAL NOT NULL,
  new_price REAL NOT NULL,
  currency TEXT NOT NULL,
  drop_percent REAL NOT NULL,
  post_id TEXT NOT NULL,
  post_url TEXT NOT NULL,
  published_at INTEGER,
  product_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  UNIQUE(watch_id, item_key, currency, new_price)
);
CREATE INDEX IF NOT EXISTS telegram_source_alerts_status ON telegram_source_alerts(status, created_at);
CREATE TABLE IF NOT EXISTS telegram_source_alert_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id INTEGER NOT NULL,
  chat_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  UNIQUE(alert_id, chat_id)
);
CREATE INDEX IF NOT EXISTS telegram_source_alert_deliveries_due ON telegram_source_alert_deliveries(status, next_at);
`;

let ready: Database | null = null;

function handle(): Database {
  const store = db();
  if (ready !== store.db) {
    store.db.exec(SCHEMA);
    ready = store.db;
  }
  return store.db;
}

interface WatchRow {
  id: number;
  source_id: string;
  cadence: string;
  at_minute: number;
  weekday: number | null;
  drop_percent: number;
  status: string;
  delivery: string;
  next_at: number;
  last_run_at: number | null;
  last_checked_at: number | null;
  last_error: string | null;
  last_note: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
}

interface RunRow {
  id: number;
  watch_id: number;
  source_id: string;
  started_at: number;
  finished_at: number;
  status: string;
  added_posts: number;
  skipped_posts: number;
  recorded_prices: number;
  alerts: number;
  error: string | null;
  created_at: number;
}

interface AlertRow {
  id: number;
  watch_id: number;
  source_id: string;
  item_key: string;
  label: string;
  old_price: number;
  new_price: number;
  currency: string;
  drop_percent: number;
  post_id: string;
  post_url: string;
  published_at: number | null;
  product_ref: string | null;
  status: string;
  created_at: number;
}

function toWatch(row: WatchRow): SourceWatch {
  return {
    id: row.id,
    sourceId: row.source_id,
    cadence: row.cadence === "daily" ? "daily" : "weekly",
    atMinute: row.at_minute,
    weekday: row.weekday,
    dropPercent: row.drop_percent,
    status: row.status === "paused" ? "paused" : "armed",
    delivery: row.delivery === "telegram" ? "telegram" : "none",
    nextAt: row.next_at,
    lastRunAt: row.last_run_at,
    lastCheckedAt: row.last_checked_at,
    lastError: row.last_error,
    lastNote: row.last_note,
    attempts: row.attempts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRun(row: RunRow): SourceWatchRun {
  return {
    id: row.id,
    watchId: row.watch_id,
    sourceId: row.source_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status === "failed" ? "failed" : "ok",
    addedPosts: row.added_posts,
    skippedPosts: row.skipped_posts,
    recordedPrices: row.recorded_prices,
    alerts: row.alerts,
    error: row.error,
    createdAt: row.created_at,
  };
}

function toAlert(row: AlertRow): SourceWatchAlert {
  return {
    id: row.id,
    watchId: row.watch_id,
    sourceId: row.source_id,
    itemKey: row.item_key,
    label: row.label,
    oldPrice: row.old_price,
    newPrice: row.new_price,
    currency: row.currency,
    dropPercent: row.drop_percent,
    postId: row.post_id,
    postUrl: row.post_url,
    publishedAt: row.published_at,
    productRef: row.product_ref,
    status: row.status === "sent" || row.status === "failed" || row.status === "noted" ? row.status : "pending",
    createdAt: row.created_at,
  };
}

export function sourceWatch(id: number): SourceWatch | null {
  const row = handle().query("SELECT * FROM telegram_source_watches WHERE id = ?").get(id) as WatchRow | null;
  return row ? toWatch(row) : null;
}

export function sourceWatches(): SourceWatch[] {
  return (handle().query("SELECT * FROM telegram_source_watches ORDER BY status, next_at, id").all() as WatchRow[]).map(toWatch);
}

function parseDelivery(raw: unknown): "none" | "telegram" {
  if (raw === undefined || raw === null || raw === "") return telegramReady() ? "telegram" : "none";
  if (raw !== "none" && raw !== "telegram") throw new Error('delivery must be "none" or "telegram"');
  if (raw === "telegram" && !telegramReady()) throw new Error("Telegram delivery is not configured on this host");
  return raw;
}

function parseDrop(raw: unknown): number {
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(value) || value < 1 || value > 90) throw new Error("drop threshold must be between 1 and 90 percent");
  return Math.round(value * 100) / 100;
}

export interface NewSourceWatch {
  sourceId: string;
  cadence: WatchCadence;
  at: string;
  weekday?: unknown;
  dropPercent?: unknown;
  delivery?: unknown;
}

/** Create one deterministic monitor per source. A second create returns the existing armed row. */
export function createSourceWatch(input: NewSourceWatch, actor: { device: string } | null = null): { watch: SourceWatch; created: boolean } {
  const source = telegramSourceView(input.sourceId, { includePersonal: true });
  if (!source) throw new Error("no such Telegram source");
  // A personal-account source is full-device data. Its alerts are never sent to the bot chat or to
  // every allowlisted chat by default; only the full-scope plugin page can see them. Reject before
  // returning an existing monitor so a duplicate create cannot silently keep a Telegram delivery.
  if (source.kind === "user-read" && input.delivery === "telegram") throw new Error("personal-account source alerts stay on full-scope devices; choose delivery none");
  const existing = sourceWatches().find((watch) => watch.sourceId === input.sourceId);
  if (existing) {
    if (source.kind === "user-read" && existing.delivery === "telegram") {
      handle().query("UPDATE telegram_source_watches SET delivery = 'none', updated_at = ? WHERE id = ?").run(Date.now(), existing.id);
    }
    const watch = existing.status === "paused" ? resumeSourceWatch(existing.id, actor) : existing;
    return { watch: watch ?? existing, created: false };
  }
  if (input.cadence !== "daily" && input.cadence !== "weekly") throw new Error("cadence must be daily or weekly");
  const atMinute = parseAt(input.at);
  const weekday = input.cadence === "weekly" ? parseWeekday(input.weekday ?? 1) : null;
  const dropPercent = parseDrop(input.dropPercent ?? 5);
  const delivery = source.kind === "user-read" ? "none" : parseDelivery(input.delivery);
  const now = Date.now();
  const res = handle()
    .query(
      "INSERT INTO telegram_source_watches (source_id, cadence, at_minute, weekday, drop_percent, status, delivery, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'armed', ?, ?, ?, ?)",
    )
    .run(source.id, input.cadence, atMinute, weekday, dropPercent, delivery, nextAt(now, input.cadence, atMinute, weekday), now, now);
  const watch = sourceWatch(Number(res.lastInsertRowid))!;
  db().ledger({ taskId: null, runId: null, action: "source.watch_create", initiator: "person", device: actor?.device ?? null, detail: { watch: watch.id, source: watch.sourceId, dropPercent: watch.dropPercent, cadence: watch.cadence } });
  return { watch, created: true };
}

export function sourceWatchView(watch: SourceWatch): SourceWatchView {
  const current = sourceWatch(watch.id) ?? watch;
  const h = handle();
  const runs = (h.query("SELECT * FROM telegram_source_watch_runs WHERE watch_id = ? ORDER BY created_at DESC, id DESC LIMIT ?").all(current.id, MAX_RUNS_SHOWN) as RunRow[]).map(toRun);
  const alerts = (h.query("SELECT * FROM telegram_source_alerts WHERE watch_id = ? ORDER BY created_at DESC, id DESC LIMIT ?").all(current.id, MAX_ALERTS_SHOWN) as AlertRow[]).map(toAlert);
  return { ...current, source: telegramSourceView(current.sourceId, { includePersonal: true }), runs, alerts };
}

/** Public monitors are visible by default; personal monitors require an explicit full-scope read. */
export function listSourceWatches(opts: { includePersonal?: boolean } = {}): SourceWatchView[] {
  return sourceWatches()
    .filter((watch) => {
      const source = telegramSourceView(watch.sourceId, { includePersonal: true });
      return opts.includePersonal === true ? !!source : source?.kind === "channel";
    })
    .map(sourceWatchView);
}

export function pauseSourceWatch(id: number, actor: { device: string } | null = null): SourceWatch | null {
  const watch = sourceWatch(id);
  if (!watch) return null;
  if (watch.status !== "paused") {
    handle().query("UPDATE telegram_source_watches SET status = 'paused', updated_at = ? WHERE id = ?").run(Date.now(), id);
    db().ledger({ taskId: null, runId: null, action: "source.watch_pause", initiator: "person", device: actor?.device ?? null, detail: { watch: id } });
  }
  return sourceWatch(id);
}

export function resumeSourceWatch(id: number, actor: { device: string } | null = null): SourceWatch | null {
  const watch = sourceWatch(id);
  if (!watch) return null;
  if (watch.status !== "armed") {
    const next = nextAt(Date.now(), watch.cadence, watch.atMinute, watch.weekday);
    handle().query("UPDATE telegram_source_watches SET status = 'armed', next_at = ?, last_note = NULL, updated_at = ? WHERE id = ?").run(next, Date.now(), id);
    db().ledger({ taskId: null, runId: null, action: "source.watch_resume", initiator: "person", device: actor?.device ?? null, detail: { watch: id } });
  }
  return sourceWatch(id);
}

export function removeSourceWatch(id: number, actor: { device: string } | null = null): boolean {
  const watch = sourceWatch(id);
  if (!watch) return false;
  const h = handle();
  h.query("DELETE FROM telegram_source_alert_deliveries WHERE alert_id IN (SELECT id FROM telegram_source_alerts WHERE watch_id = ?)").run(id);
  h.query("DELETE FROM telegram_source_alerts WHERE watch_id = ?").run(id);
  h.query("DELETE FROM telegram_source_watch_runs WHERE watch_id = ?").run(id);
  h.query("DELETE FROM telegram_source_watches WHERE id = ?").run(id);
  db().ledger({ taskId: null, runId: null, action: "source.watch_remove", initiator: "person", device: actor?.device ?? null, detail: { watch: id, source: watch.sourceId } });
  return true;
}

/** Removing a source must not leave an orphan monitor retrying forever. */
export function removeSourceWatchesForSource(sourceId: string, actor: { device: string } | null = null): number {
  let removed = 0;
  for (const watch of sourceWatches()) if (watch.sourceId === sourceId) removed += removeSourceWatch(watch.id, actor) ? 1 : 0;
  return removed;
}

export function setSourceWatchThreshold(id: number, raw: unknown, actor: { device: string } | null = null): SourceWatch | null {
  const watch = sourceWatch(id);
  if (!watch) return null;
  const dropPercent = parseDrop(raw);
  handle().query("UPDATE telegram_source_watches SET drop_percent = ?, updated_at = ? WHERE id = ?").run(dropPercent, Date.now(), id);
  db().ledger({ taskId: null, runId: null, action: "source.watch_threshold", initiator: "person", device: actor?.device ?? null, detail: { watch: id, dropPercent } });
  return sourceWatch(id);
}

function dueWatches(now: number): SourceWatch[] {
  return (handle().query("SELECT * FROM telegram_source_watches WHERE status = 'armed' AND next_at <= ? ORDER BY next_at").all(now) as WatchRow[]).map(toWatch);
}

/** Claim a slot before doing network work, so a restart or overlapping tick cannot duplicate a run. */
function claim(watch: SourceWatch, now: number): boolean {
  return handle()
    .query("UPDATE telegram_source_watches SET next_at = ?, last_run_at = ?, updated_at = ? WHERE id = ? AND status = 'armed' AND next_at = ?")
    .run(now + RETRY_MS, now, now, watch.id, watch.nextAt).changes === 1;
}

function retryDelay(attempts: number): number {
  return Math.min(RETRY_MS * 2 ** Math.min(Math.max(0, attempts), 6), MAX_RETRY_MS);
}

function recordRun(input: { watch: SourceWatch; startedAt: number; finishedAt: number; status: SourceWatchRunStatus; addedPosts?: number; skippedPosts?: number; recordedPrices?: number; alerts?: number; error?: string | null }): void {
  handle()
    .query(
      "INSERT INTO telegram_source_watch_runs (watch_id, source_id, started_at, finished_at, status, added_posts, skipped_posts, recorded_prices, alerts, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(input.watch.id, input.watch.sourceId, input.startedAt, input.finishedAt, input.status, input.addedPosts ?? 0, input.skippedPosts ?? 0, input.recordedPrices ?? 0, input.alerts ?? 0, input.error?.slice(0, 500) ?? null, input.finishedAt);
}

function previousAlertPrice(watchId: number, itemKey: string, currency: string): number | null {
  const row = handle().query("SELECT new_price FROM telegram_source_alerts WHERE watch_id = ? AND item_key = ? AND currency = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(watchId, itemKey, currency) as { new_price: number } | null;
  return row?.new_price ?? null;
}

/**
 * A fetched page can contain old announcements that were not in the baseline. A known post time
 * earlier than the monitor is conclusive; without a time, two prices imported in the same fetch are
 * one historical batch, and a lower/equal post id is older. Only a genuinely newer observation may
 * alert, so a real drop after an existing baseline is still reported.
 */
export function isHistoricalObservation(watch: SourceWatch, latest: TelegramPricePoint, previous: TelegramPricePoint): boolean {
  if (latest.publishedAt !== null) return latest.publishedAt < watch.createdAt;
  if (latest.observedAt === previous.observedAt) return true;
  const latestId = Number(latest.postId);
  const previousId = Number(previous.postId);
  return Number.isFinite(latestId) && Number.isFinite(previousId) && latestId <= previousId;
}

/** Percent drop from the previous distinct observation, rounded to two decimals. */
export function priceDropPercent(oldPrice: number, newPrice: number): number {
  if (!Number.isFinite(oldPrice) || !Number.isFinite(newPrice) || oldPrice <= 0) return 0;
  return Math.round(((oldPrice - newPrice) / oldPrice) * 10000) / 100;
}

export function sourceAlertText(watch: SourceWatch, source: TelegramSourceView, alert: Omit<SourceWatchAlert, "id" | "watchId" | "sourceId" | "status" | "createdAt">): string {
  return [
    `Price drop — ${source.title || `@${source.handle}`}`,
    `${alert.label}: ${alert.currency} ${alert.oldPrice.toFixed(2)} → ${alert.currency} ${alert.newPrice.toFixed(2)} (${alert.dropPercent}%)`,
    `Post ${alert.postId}${alert.publishedAt ? ` at ${new Date(alert.publishedAt).toLocaleString()}` : " (source time unknown)"}${alert.productRef ? `; product code ${alert.productRef} (merchant-scoped)` : ""}`,
    alert.postUrl,
    `Threshold ${watch.dropPercent}% · watch #${watch.id}. A channel post is an announcement, not live inventory; confirm with the seller.`,
  ].join("\n");
}

/**
 * Evaluate alerts after a refresh. A repeated observation of an already-alerted price is skipped;
 * a new lower price can alert again. Prices from different currencies are never compared.
 */
export function evaluateSourceAlerts(watch: SourceWatch, source: TelegramSourceView, now = Date.now()): SourceWatchAlert[] {
  const created: SourceWatchAlert[] = [];
  const h = handle();
  for (const item of source.items) {
    const latest = item.latest;
    const previous = item.history[1];
    if (!latest || !previous || latest.currency !== previous.currency) continue;
    // A monitor created after a price had already fallen must not alert on the historical drop. The
    // post time is authoritative; the fallback handles pages without a usable <time>.
    if (isHistoricalObservation(watch, latest, previous)) continue;
    const drop = priceDropPercent(previous.price, latest.price);
    if (drop < watch.dropPercent) continue;
    const lastAlert = previousAlertPrice(watch.id, item.key, latest.currency);
    if (lastAlert !== null && latest.price >= lastAlert) continue;
    const alert = {
      itemKey: item.key,
      label: item.label,
      oldPrice: previous.price,
      newPrice: latest.price,
      currency: latest.currency,
      dropPercent: drop,
      postId: latest.postId,
      postUrl: latest.postUrl,
      publishedAt: latest.publishedAt,
      productRef: item.productRef,
    };
    const res = h
      .query(
        "INSERT OR IGNORE INTO telegram_source_alerts (watch_id, source_id, item_key, label, old_price, new_price, currency, drop_percent, post_id, post_url, published_at, product_ref, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
      )
      .run(watch.id, source.id, alert.itemKey, alert.label, alert.oldPrice, alert.newPrice, alert.currency, alert.dropPercent, alert.postId, alert.postUrl, alert.publishedAt, alert.productRef, now);
    if (res.changes === 0) continue;
    const alertId = Number(res.lastInsertRowid);
    const chats = watch.delivery === "telegram" && source.kind === "channel" ? telegramChats() : [];
    let queued = 0;
    for (const chat of chats) {
      const d = h
        .query("INSERT OR IGNORE INTO telegram_source_alert_deliveries (alert_id, chat_id, status, attempts, next_at, created_at) VALUES (?, ?, 'pending', 0, ?, ?)")
        .run(alertId, chat, now, now);
      if (d.changes === 1) queued += 1;
    }
    if (!queued) h.query("UPDATE telegram_source_alerts SET status = 'noted' WHERE id = ?").run(alertId);
    created.push({ id: alertId, watchId: watch.id, sourceId: source.id, ...alert, status: queued ? "pending" : "noted", createdAt: now });
  }
  return created;
}

/** Refresh a user-account source through the real client and persist it through the same tables. */
async function refreshUserSource(sourceId: string, deps: SourceWatchDeps): Promise<RefreshResult> {
  if (deps.readUserSource) return deps.readUserSource(sourceId);
  const read = await readAuthorizedUserSource(sourceId);
  return persistTelegramUserRead(sourceId, read, (deps.now ?? Date.now)());
}

export async function runDueSourceWatches(now = Date.now(), deps: SourceWatchDeps = {}): Promise<number> {
  let fired = 0;
  for (const watch of dueWatches(now)) {
    if (!claim(watch, now)) continue;
    fired += 1;
    const startedAt = now;
    try {
      const source = telegramSourceView(watch.sourceId, { includePersonal: true });
      if (!source) throw new Error("the source was removed");
      const result = source.kind === "user-read" ? await refreshUserSource(watch.sourceId, deps) : await refreshTelegramSource(watch.sourceId, { fetch: deps.fetch, now: deps.now });
      const alerts = evaluateSourceAlerts(watch, result.source, now);
      const finishedAt = (deps.now ?? Date.now)();
      const next = nextAt(finishedAt, watch.cadence, watch.atMinute, watch.weekday);
      handle()
        .query("UPDATE telegram_source_watches SET next_at = ?, last_checked_at = ?, last_error = NULL, last_note = ?, attempts = 0, updated_at = ? WHERE id = ?")
        .run(next, finishedAt, `${result.addedPosts} new post(s), ${result.recordedPrices} price change(s), ${alerts.length} alert(s)`, finishedAt, watch.id);
      recordRun({ watch, startedAt, finishedAt, status: "ok", addedPosts: result.addedPosts, skippedPosts: result.skippedPosts, recordedPrices: result.recordedPrices, alerts: alerts.length });
    } catch (error) {
      const finishedAt = (deps.now ?? Date.now)();
      const attempts = watch.attempts + 1;
      const next = finishedAt + retryDelay(attempts);
      const message = (error as Error).message;
      handle()
        .query("UPDATE telegram_source_watches SET next_at = ?, last_checked_at = ?, last_error = ?, last_note = ?, attempts = ?, updated_at = ? WHERE id = ?")
        .run(next, finishedAt, message.slice(0, 500), `failed: ${message.slice(0, 200)}`, attempts, finishedAt, watch.id);
      recordRun({ watch, startedAt, finishedAt, status: "failed", error: message });
    }
  }
  return fired;
}

let running = false;

/** Called by the daemon timer. It never blocks the timer and never overlaps itself. */
export function sourceWatchTick(now = Date.now()): void {
  if (running) return;
  running = true;
  void runDueSourceWatches(now)
    .catch((error) => console.warn(`Telegram source watch: ${(error as Error).message}`))
    .finally(() => {
      running = false;
    });
}

/* ── alert outbox ───────────────────────────────────────────────────────── */

export interface SourceAlertDeliveryRow {
  id: number;
  alertId: number;
  chatId: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  nextAt: number;
  lastError: string | null;
  createdAt: number;
  sentAt: number | null;
}

export function dueSourceAlertDeliveries(now: number, limit = DELIVERY_LIMIT): SourceAlertDeliveryRow[] {
  return (handle().query(
    "SELECT d.id, d.alert_id, d.chat_id, d.status, d.attempts, d.next_at, d.last_error, d.created_at, d.sent_at FROM telegram_source_alert_deliveries d WHERE d.status = 'pending' AND d.next_at <= ? ORDER BY d.next_at, d.id LIMIT ?",
  ).all(now, limit) as {
    id: number; alert_id: number; chat_id: string; status: string; attempts: number; next_at: number; last_error: string | null; created_at: number; sent_at: number | null;
  }[]).map((row) => ({
    id: row.id,
    alertId: row.alert_id,
    chatId: row.chat_id,
    status: row.status === "sent" || row.status === "failed" ? row.status : "pending",
    attempts: row.attempts,
    nextAt: row.next_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    sentAt: row.sent_at,
  }));
}

export function sourceAlertTextById(alertId: number): { text: string; watch: SourceWatch; alert: SourceWatchAlert; sourceKind: "channel" | "user-read" } | null {
  const row = handle().query("SELECT * FROM telegram_source_alerts WHERE id = ?").get(alertId) as AlertRow | null;
  if (!row) return null;
  const watch = sourceWatch(row.watch_id);
  const source = telegramSourceView(row.source_id, { includePersonal: true });
  if (!watch || !source) return null;
  const alert = toAlert(row);
  return { text: sourceAlertText(watch, source, alert), watch, alert, sourceKind: source.kind };
}

export function markSourceAlertDeliverySent(id: number, now = Date.now()): void {
  const h = handle();
  h.query("UPDATE telegram_source_alert_deliveries SET status = 'sent', sent_at = ?, last_error = NULL WHERE id = ?").run(now, id);
  const row = h.query("SELECT alert_id FROM telegram_source_alert_deliveries WHERE id = ?").get(id) as { alert_id: number } | null;
  if (row) h.query("UPDATE telegram_source_alerts SET status = 'sent' WHERE id = ? AND status = 'pending' AND NOT EXISTS (SELECT 1 FROM telegram_source_alert_deliveries WHERE alert_id = ? AND status = 'pending')").run(row.alert_id, row.alert_id);
}

export function retrySourceAlertDelivery(id: number, attempts: number, nextAt: number, error: string, failed: boolean): void {
  handle().query("UPDATE telegram_source_alert_deliveries SET status = ?, attempts = ?, next_at = ?, last_error = ? WHERE id = ?").run(failed ? "failed" : "pending", attempts, nextAt, error.slice(0, 500), id);
}

export function clearPendingSourceAlertDeliveries(watchId: number): number {
  return handle().query("DELETE FROM telegram_source_alert_deliveries WHERE alert_id IN (SELECT id FROM telegram_source_alerts WHERE watch_id = ?) AND status = 'pending'").run(watchId).changes;
}

export function sourceWatchSummary(watch: SourceWatch): string {
  const schedule = watch.cadence === "weekly" ? `every ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][watch.weekday ?? 0]} at ${formatAt(watch.atMinute)}` : `daily at ${formatAt(watch.atMinute)}`;
  return `#${watch.id} ${watch.sourceId} — ${watch.status}, ${schedule}, drop ≥ ${watch.dropPercent}%, delivery ${watch.delivery}, next ${new Date(watch.nextAt).toLocaleString()}${watch.lastError ? `, last error: ${watch.lastError}` : ""}`;
}

export { compareTelegramItems, formatTelegramComparison };
