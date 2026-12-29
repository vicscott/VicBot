import { db } from "./store";
import { safeTelegramError, type Sender, type TelegramConfig } from "./telegram-config";
import { dueSourceAlertDeliveries, markSourceAlertDeliverySent, retrySourceAlertDelivery, sourceAlertTextById } from "./telegram-source-watch";

const MAX_ATTEMPTS = 8;
const BASE_RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;
const DELIVERY_LIMIT = 20;
const TICK_MS = 5000;

/** Exponential, capped retry; a failed chat is retried independently of the others. */
function retryDelay(attempts: number): number {
  return Math.min(BASE_RETRY_MS * 2 ** Math.min(attempts - 1, 6), MAX_RETRY_MS);
}

/**
 * Send price-drop alerts from the source-monitor outbox. Each alert has one row per allowlisted
 * private chat and is retried independently, so a Telegram outage does not lose it and a partial
 * failure cannot silently mark another chat as sent.
 */
export async function deliverDueSourceAlerts(cfg: TelegramConfig, send: Sender, now = Date.now()): Promise<number> {
  let delivered = 0;
  for (const row of dueSourceAlertDeliveries(now, DELIVERY_LIMIT)) {
    if (!/^[1-9]\d*$/.test(row.chatId) || !cfg.chats.has(row.chatId)) {
      retrySourceAlertDelivery(row.id, row.attempts, now, "chat is not an allowlisted private chat", true);
      continue;
    }
    const alert = sourceAlertTextById(row.alertId);
    if (!alert || alert.watch.delivery !== "telegram" || alert.sourceKind !== "channel") {
      const why = !alert ? "alert was deleted" : alert.sourceKind !== "channel" ? "personal-account alerts stay on full-scope devices" : "Telegram delivery is off";
      retrySourceAlertDelivery(row.id, row.attempts, now, why, true);
      continue;
    }
    try {
      await send(row.chatId, alert.text);
      markSourceAlertDeliverySent(row.id, now);
      delivered += 1;
    } catch (err) {
      const attempts = row.attempts + 1;
      const error = safeTelegramError(cfg, err);
      retrySourceAlertDelivery(row.id, attempts, now + retryDelay(attempts), error, attempts >= MAX_ATTEMPTS);
    }
  }
  return delivered;
}

export async function deliverDueWatchReports(cfg: TelegramConfig, send: Sender, now = Date.now()): Promise<number> {
  let delivered = 0;
  for (const row of db().dueWatchDeliveries(now, DELIVERY_LIMIT)) {
    if (!/^[1-9]\d*$/.test(row.chatId) || !cfg.chats.has(row.chatId)) {
      db().retryWatchDelivery(row.id, row.attempts, now, "chat is not an allowlisted private chat", true);
      continue;
    }
    const watch = db().watch(row.watchId);
    if (!watch || watch.delivery !== "telegram") {
      db().retryWatchDelivery(row.id, row.attempts, now, watch ? "Telegram delivery is off" : "watch was deleted", true);
      continue;
    }
    try {
      await send(row.chatId, row.text);
      db().markWatchDeliverySent(row.id, now);
      delivered += 1;
    } catch (err) {
      const attempts = row.attempts + 1;
      const error = safeTelegramError(cfg, err);
      db().retryWatchDelivery(row.id, attempts, now + retryDelay(attempts), error, attempts >= MAX_ATTEMPTS);
    }
  }
  return delivered;
}

/** One worker per bridge; the timer is cleared on shutdown and the tick never overlaps itself. */
export function startWatchDelivery(cfg: TelegramConfig, send: Sender, intervalMs = TICK_MS): () => void {
  let stopped = false;
  let busy = false;
  const tick = async (): Promise<void> => {
    if (stopped || busy) return;
    busy = true;
    try {
      await deliverDueWatchReports(cfg, send);
      await deliverDueSourceAlerts(cfg, send);
    } catch (err) {
      console.warn(`Telegram: watch delivery failed: ${safeTelegramError(cfg, err)}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
