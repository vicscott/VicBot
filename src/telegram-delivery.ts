import { db } from "./store";
import { safeTelegramError, type Sender, type TelegramConfig } from "./telegram-config";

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
 * Send due watch reports from the durable outbox. A report queued while Telegram was down is picked
 * up when the bridge starts again. The outbox row is unique per (task, chat), so an event replay
 * cannot enqueue the same report twice; a crash between Telegram accepting a message and the row
 * being marked sent can still duplicate that one message (at-least-once delivery).
 */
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
