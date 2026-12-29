import { writeFileSync } from "node:fs";
import type { HarnessRun } from "../harness/types";

/** The process handles of runs in flight, by task. A parked or ended run holds none. */
export const live = new Map<string, HarnessRun>();

/** Tasks whose current run was stopped on purpose; the loop must not read that run as a failure. */
export const interrupted = new Set<string>();

/**
 * The handles that have already been asked to stop.
 *
 * `kill()` is an adapter's only stop channel and the adapter contract (`harness/types.ts`) does not
 * promise it is idempotent. A cancel, a revocation and the executor's own cleanup can all decide to stop
 * the same run — sometimes within the same tick, sometimes one after the other while the process is still
 * exiting. This set makes them agree on one request per handle. It is keyed by the handle itself, so a
 * newer run for the same task (a different object) gets its own stop and is never affected by the old one.
 */
const stopping = new WeakSet<HarnessRun>();

/** Claims the single stop for one handle. Only the caller that gets `true` may call `kill()`. */
export function claimStop(handle: HarnessRun): boolean {
  if (stopping.has(handle)) return false;
  stopping.add(handle);
  return true;
}

/**
 * Snapshot scans run on worker threads. They are registered here so cancellation and shutdown can
 * abort them even though they have no harness handle, and so a message can still see the task as
 * busy while a capture or rescan is in progress.
 */
const scans = new Map<string, () => void>();
/** Tasks whose scan was stopped by shutdown; their claimed inbox must be left for the next boot. */
const shutdownAborted = new Set<string>();
/** Once shutdown begins, no new snapshot scan may start. */
let shutdownStarted = false;

/**
 * Registers a scan unless shutdown has begun. Registration and the shutdown gate are checked in the
 * same synchronous call, so a caller that gets a function owns an abort; a caller that gets null
 * must not start the scan and must let its task recover.
 */
export function registerScan(taskId: string, abort: () => void): (() => void) | null {
  if (shutdownStarted) return null;
  scans.set(taskId, abort);
  return () => {
    if (scans.get(taskId) === abort) scans.delete(taskId);
  };
}

export function scanActive(taskId: string): boolean {
  return scans.has(taskId);
}

export function killRun(taskId: string): boolean {
  const handle = live.get(taskId);
  const scan = scans.get(taskId);
  if (!handle && !scan) return false;
  interrupted.add(taskId);
  if (handle && claimStop(handle)) handle.kill();
  scan?.();
  return true;
}

/**
 * Stops the process without calling it an interruption.
 *
 * A revocation and a person's cancel both end a run, and they are not the same fact: the first is the
 * end of an authorisation and is reported as such, the second is a decision about the work. Marking a
 * revocation as interrupted would let the cancel branch claim it and lose the reason.
 */
export function stopRun(taskId: string): boolean {
  const handle = live.get(taskId);
  const scan = scans.get(taskId);
  if (!handle && !scan) return false;
  if (handle && claimStop(handle)) handle.kill();
  scan?.();
  return true;
}

/** Forget a deliberately stopped run so the next task lifetime does not inherit its interruption. */
export function clearInterrupted(taskId: string): void {
  interrupted.delete(taskId);
  clearReservedNotes(taskId);
}

/** Daemon shutdown: stop scans first, then the loop can leave its capture without waiting for it. */
export function abortScans(): void {
  shutdownStarted = true;
  const marker = process.env.VICBOT_SNAPSHOT_TEST_SHUTDOWN_GATE;
  if (marker) {
    // Test-only observation point: lets a race test release a held turn after the gate is set but
    // while the daemon is still draining. Production never sets the variable.
    try {
      writeFileSync(marker, String(process.pid));
    } catch {}
  }
  for (const [taskId, abort] of scans) {
    interrupted.add(taskId);
    shutdownAborted.add(taskId);
    try {
      abort();
    } catch {}
  }
}

export function scansBlocked(): boolean {
  return shutdownStarted;
}

/**
 * A new daemon lifetime in this process starts with scans unblocked. Returns false when a scan is
 * still registered: that scan owns its task, so silently clearing the gate would be unsafe.
 */
export function resetScanGate(): boolean {
  if (scans.size) return false;
  shutdownStarted = false;
  return true;
}

/** Mark a task whose turn saw shutdown before its scan was registered. */
export function markShutdownAbort(taskId: string): void {
  shutdownAborted.add(taskId);
}

/** True once for a task whose scan was stopped by shutdown, consumed by the worker's finally. */
export function consumeShutdownAbort(taskId: string): boolean {
  return shutdownAborted.delete(taskId);
}

/**
 * Notes a not-yet-started turn has read from the queue. Cancellation may withdraw exactly these,
 * while a note delivered to an earlier, completed run is history and must keep its status and
 * attachments. The reservation is cleared once the run transitions to working.
 */
const reservedNotes = new Map<string, Set<string>>();

export function reserveNote(taskId: string, noteId: string): void {
  let ids = reservedNotes.get(taskId);
  if (!ids) reservedNotes.set(taskId, (ids = new Set()));
  ids.add(noteId);
}

export function releaseNoteReservation(taskId: string, noteId: string): void {
  const ids = reservedNotes.get(taskId);
  if (!ids) return;
  ids.delete(noteId);
  if (!ids.size) reservedNotes.delete(taskId);
}

export function clearReservedNotes(taskId: string): void {
  reservedNotes.delete(taskId);
}

export function takeReservedNotes(taskId: string): string[] {
  const ids = reservedNotes.get(taskId);
  reservedNotes.delete(taskId);
  return ids ? [...ids] : [];
}
