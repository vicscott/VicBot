/**
 * The snapshot job protocol shared by the worker thread and the compiled-executable child process.
 * Both entrypoints run the same synchronous code; only the transport differs. Keeping the protocol
 * here avoids two implementations of capture, rescan, scan and blob verification.
 */
import { existsSync, writeFileSync } from "node:fs";
import type { SnapshotChanges, SnapshotManifest, Task } from "../types";
import {
  captureSnapshot,
  checkSnapshotBlobs,
  observeChanges,
  scanFolder,
  type BlobCheckOptions,
  type CaptureOptions,
  type CaptureResult,
  type FolderScan,
  type FolderScanOptions,
  type SnapshotBlobCheck,
  type SnapshotLimits,
} from "./snapshot";

export interface ObserveOptions {
  /** Override for tests; defaults to the daemon's snapshot directory. */
  dir?: string;
  limits?: Partial<SnapshotLimits>;
  now?: number;
  /** Internal test hook: hold the rescan after it starts and before it reads a path. */
  testBarrier?: string;
  /** Internal test hook: make the worker exit before or while it scans. */
  testCrash?: "before" | "during";
  /** Internal test hook, supplied by the worker when it starts the scan. */
  onScanStart?: () => void;
}

export type SnapshotJob =
  | { kind: "capture"; task: Pick<Task, "id" | "cwd">; runId: string; opts: CaptureOptions }
  | { kind: "observe"; manifest: SnapshotManifest; opts: ObserveOptions }
  | { kind: "scan"; cwd: string; opts: FolderScanOptions }
  | { kind: "verify"; manifest: SnapshotManifest; opts: BlobCheckOptions };

export type SnapshotRequest = SnapshotJob & { id: number };

export type SnapshotResponse =
  | { id: number; ok: true; capture: CaptureResult }
  | { id: number; ok: true; changes: SnapshotChanges }
  | { id: number; ok: true; scan: FolderScan }
  | { id: number; ok: true; blobs: SnapshotBlobCheck }
  | { id: number; ok: false; error: string };

function barrierHold(barrier: string | undefined, crash = false): (() => void) | undefined {
  if (!barrier) return undefined;
  return () => {
    try {
      writeFileSync(`${barrier}.started`, String(process.pid));
    } catch {}
    // A deterministic unexpected exit after the scan has begun (and staging exists).
    if (crash) process.exit(17);
    const end = Date.now() + 30_000;
    while (!existsSync(`${barrier}.release`) && Date.now() < end) Bun.sleepSync(10);
  };
}

/** Runs one job and returns a response. It never throws across a worker/process boundary. */
export function runSnapshotJob(request: SnapshotRequest): SnapshotResponse {
  try {
    if (request.kind === "verify") {
      // A child receives a Set as a JSON array; a worker passes the Set directly.
      const raw = request.opts.hashes as unknown;
      const opts = { ...request.opts, hashes: Array.isArray(raw) ? new Set(raw as string[]) : request.opts.hashes };
      return { id: request.id, ok: true, blobs: checkSnapshotBlobs(request.manifest, opts) };
    }
    if (request.opts.testCrash === "before") process.exit(17);
    const fallback = request.kind === "capture"
      ? process.env.VICBOT_SNAPSHOT_TEST_BARRIER
      : process.env.VICBOT_SNAPSHOT_TEST_BARRIER_OBSERVE ?? process.env.VICBOT_SNAPSHOT_TEST_BARRIER;
    const hold = barrierHold(request.opts.testBarrier ?? fallback, request.opts.testCrash === "during");
    if (request.kind === "capture") {
      return { id: request.id, ok: true, capture: captureSnapshot(request.task, request.runId, { ...request.opts, onScanStart: hold }) };
    }
    if (request.kind === "scan") {
      return { id: request.id, ok: true, scan: scanFolder(request.cwd, { ...request.opts, onScanStart: hold }) };
    }
    return { id: request.id, ok: true, changes: observeChanges(request.manifest, { ...request.opts, onScanStart: hold }) };
  } catch (err) {
    return { id: request.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Reads a response value in the same order the caller expects. */
export function snapshotResult<T>(response: SnapshotResponse): T | null {
  if (!response.ok) return null;
  if ("capture" in response) return response.capture as T;
  if ("changes" in response) return response.changes as T;
  if ("scan" in response) return response.scan as T;
  if ("blobs" in response) return response.blobs as T;
  return null;
}
