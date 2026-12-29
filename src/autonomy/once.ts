/**
 * One deduplicated key for a side effect that must happen once.
 *
 * The marker goes through the store's delivery table, so it survives a restart and a second device.
 * Every reminder, every "the question was replaced" notice, and every boot-time resume claims its key
 * before it acts; claiming is what makes a repeated sweep a no-op rather than a second message.
 */
import { db } from "../store";

export function claimOnce(key: string, detail: Record<string, unknown> = {}, now = Date.now()): boolean {
  const store = db();
  if (store.idempotent(key) !== undefined) return false;
  store.remember(key, { at: now, ...detail });
  return true;
}
