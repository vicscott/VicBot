import type { BusMessage } from "./types";

type Listener = (message: BusMessage) => void;
const listeners = new Set<Listener>();
let queued: BusMessage[] | null = null;

function deliver(message: BusMessage): void {
  for (const listener of listeners) listener(message);
}

/**
 * Releases messages after a committed write. A listener failure is reported and isolated: the rows
 * are already durable, so it must not turn the caller's success into an error or keep the other
 * listeners from receiving the message.
 */
function flush(pending: BusMessage[]): void {
  for (const message of pending) {
    for (const listener of listeners) {
      try {
        listener(message);
      } catch (err) {
        console.error("VicBot: bus listener failed:", err instanceof Error ? err.message : err);
      }
    }
  }
}

export const bus = {
  emit(message: BusMessage): void {
    if (queued) queued.push(message);
    else deliver(message);
  },
  /** Returns the unsubscribe function. */
  on(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/**
 * Buffers bus emissions from a synchronous write and releases them only when it returns. If the
 * write throws — a failed transaction, for example — the buffered messages are dropped, so a
 * connected client is never shown a row the store no longer has. The callback must be synchronous.
 * The helper is not reentrant with error recovery: it is used once, around one database write, and
 * a caller must not nest it and then swallow a nested failure while continuing.
 */
export function deferBus<T>(work: () => T): T {
  if (queued) return work();
  const pending: BusMessage[] = [];
  queued = pending;
  try {
    const result = work();
    queued = null;
    flush(pending);
    return result;
  } catch (err) {
    queued = null;
    throw err;
  }
}
