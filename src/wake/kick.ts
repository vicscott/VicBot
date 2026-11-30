let kicker: () => void = () => {};
let held = 0;
let pending = false;

/** Wakes the worker after an enqueue. The worker installs itself; tests may leave it a no-op. */
export function kick(): void {
  if (held) {
    pending = true;
    return;
  }
  kicker();
}

export function setKicker(fn: () => void): void {
  kicker = fn;
}

/**
 * Holds worker wakeups raised by a synchronous write until it returns. A rolled-back write cancels
 * the pending wakeup, so the worker cannot start a task the store rolled back. The callback must be
 * synchronous. A failure in the installed kicker is reported, not thrown: the write has already
 * committed by then, and the caller must not treat it as rolled back. The helper is not reentrant
 * with error recovery: a caller must not nest it and then swallow a nested failure while continuing.
 */
export function deferWake<T>(work: () => T): T {
  held++;
  let result: T;
  try {
    result = work();
  } catch (err) {
    held--;
    if (!held) pending = false;
    throw err;
  }
  held--;
  if (!held && pending) {
    pending = false;
    try {
      kicker();
    } catch (err) {
      console.error("VicBot: worker wakeup failed:", err instanceof Error ? err.message : err);
    }
  }
  return result;
}
