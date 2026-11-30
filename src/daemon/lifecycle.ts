import { TIMERS } from "../config";
import { abortScans, interrupted, live } from "../engine/live";
import { closeDb } from "../store";
import { stopTimers } from "../wake/timers";
import { busy, stopWorker } from "../wake/worker";
import { logEvent } from "../log";
import { killChildren, settleChildren } from "./children";
import type { DaemonLock } from "./lock";

export interface LifecycleDeps {
  /** Anything with Bun's stop(); kept structural so tests can pass a stub. */
  server: { stop(force?: boolean): void };
  lock: DaemonLock;
  /** Optional adapters that hold a socket or timer, such as the Telegram long poll. */
  services?: (() => void | Promise<void>)[];
  graceMs?: number;
  exit?: (code: number) => void;
}

let shuttingDown = false;
const shutdownAbort = new AbortController();

/** Aborts when shutdown begins; read-only scans use it so they do not outlive the daemon. */
export function shutdownSignal(): AbortSignal {
  return shutdownAbort.signal;
}

/** True once a stop has begun; the server refuses new mutations from this point. */
export function stopping(): boolean {
  return shuttingDown;
}

/**
 * SIGTERM/SIGINT drain: stop claiming work, give running tasks a bounded grace period, kill whatever
 * is still live (their tasks stay queued and recover on the next boot), close the database, release
 * the directory lock, exit 0. A service manager restarting us therefore never leaves two owners.
 */
export async function shutdown(reason: string, deps: LifecycleDeps): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownAbort.abort();
  const started = Date.now();
  logEvent("info", "daemon.stopping", { reason, count: busy() });
  console.log(`VicBot: ${reason}; draining ${busy()} task(s)`);
  // Stop work and close the scan gate before awaiting outbound services. A slow service stop must
  // not leave a window in which a task can start a new capture or rescan.
  stopTimers();
  stopWorker();
  abortScans();
  // Abort outbound clients next: a long poll should not hold a shutdown open.
  for (const stop of deps.services ?? []) {
    try {
      await stop();
    } catch {}
  }
  // Stop accepting new work; existing requests finish or are closed at the end.
  try {
    deps.server.stop(false);
  } catch {}
  const deadline = Date.now() + (deps.graceMs ?? TIMERS.shutdownGraceMs);
  while (busy() > 0 && Date.now() < deadline) await Bun.sleep(100);
  for (const [taskId, handle] of live) {
    interrupted.add(taskId);
    try {
      handle.kill();
    } catch {}
  }
  // proc.kill escalates to SIGKILL after 3 s. Wait for the harness to actually exit, otherwise the
  // next boot recovers the task and starts a second harness in the same working root as the survivor.
  const killDeadline = Date.now() + 4000;
  while (live.size > 0 && Date.now() < killDeadline) await Bun.sleep(50);
  // Probes are short-lived version checks; kill them outright and wait, so no plugin code outlives us.
  killChildren();
  await settleChildren(1000);
  try {
    deps.server.stop(true);
  } catch {}
  closeDb();
  deps.lock.release();
  logEvent("info", "daemon.stopped", { durationMs: Date.now() - started });
  console.log("VicBot: stopped");
  (deps.exit ?? ((code: number) => process.exit(code)))(0);
}

export function installLifecycle(deps: LifecycleDeps): void {
  process.on("SIGTERM", () => void shutdown("SIGTERM", deps));
  process.on("SIGINT", () => void shutdown("SIGINT", deps));
}
