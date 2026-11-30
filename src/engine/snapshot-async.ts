import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { COMPILED, ROOT, SNAPSHOT as SNAPSHOT_CONFIG, SNAPSHOT_DIR } from "../config";
import { killTree, readStreamText, spawnTree } from "../daemon/children";
import type { SnapshotChanges, SnapshotManifest, Task } from "../types";
import {
  checkSnapshotBlobs,
  discardSnapshotStaging,
  scanFolder,
  SnapshotError,
  type BlobCheckOptions,
  type CaptureOptions,
  type CaptureResult,
  type FolderScan,
  type FolderScanOptions,
  type SnapshotBlobCheck,
} from "./snapshot";
import { snapshotResult, type ObserveOptions, type SnapshotJob, type SnapshotResponse } from "./snapshot-job";

export type { ObserveOptions, SnapshotJob, SnapshotRequest, SnapshotResponse } from "./snapshot-job";

/**
 * Snapshot capture and rescans are deliberately synchronous inside the worker: the walk, hashes and
 * atomic publish are easier to keep correct that way. They run in a worker thread so a large folder
 * cannot stop the daemon's HTTP, SSE, timers or other tasks while it is being read.
 *
 * The daemon keeps the cwd lease in the main thread. Cancelling a run or shutting down aborts this
 * wrapper. The wrapper waits for the worker to actually exit before it removes staging or rejects,
 * so the caller's cwd lease is not released while the worker may still be reading or publishing.
 * The loop checks the durable task state before it starts a harness, so a cancelled task cannot run
 * after a capture finishes.
 */

let nextJob = 0;

type Abandon = () => void | Promise<void>;

/**
 * One worker per job keeps abort and timeout ownership simple. A capture is infrequent (once per
 * opted-in run), and an idle or finished worker is not retained.
 *
 * `terminate()` is a Promise with a documented exit meaning in node:worker_threads. We also listen
 * for the `exit` event, so an unexpected exit settles the caller instead of leaving a promise and a
 * cwd lease hanging. Cleanup and the rejection happen only after exit is observed.
 */
function runWorker<T>(request: SnapshotJob, timeoutMs: number, signal?: AbortSignal, onAbandon?: Abandon, trace?: string[]): Promise<T> {
  const id = ++nextJob;
  return new Promise<T>((resolvePromise, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let worker: Worker | null = null;
    let abandoned = false;
    let exitRecorded = false;
    let awaitingReplyExit = false;
    let terminationRequested = false;
    const recordExit = () => {
      if (exitRecorded) return;
      exitRecorded = true;
      trace?.push("exit");
    };
    const clearWait = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      signal?.removeEventListener("abort", onAbort);
    };
    const abandon = async (error: SnapshotError) => {
      if (abandoned) return;
      abandoned = true;
      try {
        await onAbandon?.();
      } catch {}
      reject(error);
    };
    const requestTermination = () => {
      if (!worker || terminationRequested) return;
      terminationRequested = true;
      try {
        const stopping = worker.terminate();
        if (stopping && typeof (stopping as Promise<number>).then === "function") {
          void (stopping as Promise<number>).then(
            () => {},
            (err: Error) => {
              if (!exitRecorded) console.error(`snapshot: worker termination was refused; waiting for exit: ${err.message}`);
            },
          );
        }
      } catch (err) {
        if (!exitRecorded) console.error(`snapshot: could not request worker termination; waiting for exit: ${(err as Error).message}`);
      }
    };
    // A reply means the worker has no more work in the folder. The worker closes its port after
    // replying and exits; every caller waits for that observed exit before it releases the lease.
    // The abort listener and a short exit watchdog stay armed while we wait, so a teardown that
    // hangs after replying can still be asked to terminate. Cleanup still waits for the exit.
    const finishAfterReply = (fn: () => void) => {
      if (settled) return;
      settled = true;
      awaitingReplyExit = true;
      trace?.push("reply");
      if (!worker) {
        clearWait();
        awaitingReplyExit = false;
        fn();
        return;
      }
      worker.once("exit", () => {
        recordExit();
        clearWait();
        awaitingReplyExit = false;
        fn();
      });
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (!awaitingReplyExit) return;
        console.error("snapshot: worker did not exit after replying; requesting termination");
        requestTermination();
      }, 2_000);
    };
    const success = (value: T) => finishAfterReply(() => resolvePromise(value));
    const replyError = (error: SnapshotError) => finishAfterReply(() => void abandon(error));
    const stopAndWait = (error: SnapshotError) => {
      if (settled) return;
      settled = true;
      clearWait();
      if (!worker) {
        void abandon(error);
        return;
      }
      const afterExit = () => {
        recordExit();
        void abandon(error);
      };
      // `exit` is the authoritative signal. The terminate promise resolves at the same point; using
      // both keeps a worker that exits before terminate resolves from hanging the caller.
      worker.once("exit", afterExit);
      terminationRequested = true;
      try {
        const stopping = worker.terminate();
        if (stopping && typeof (stopping as Promise<number>).then === "function") {
          void (stopping as Promise<number>).then(afterExit, (err: Error) => {
            // A rejected termination request is not proof of exit. Keep the caller's lease and
            // staging untouched until the exit event above is observed.
            if (!abandoned) console.error(`snapshot: worker termination was refused; waiting for exit: ${err.message}`);
          });
        }
      } catch (err) {
        // A synchronous terminate failure does not prove the worker exited. Keep the caller
        // unresolved and the cwd lease held until the exit listener confirms it; cleaning up now
        // could race a worker that is still reading or publishing. Shutdown's grace period still
        // bounds the daemon process itself.
        console.error(`snapshot: could not request worker termination; waiting for exit: ${(err as Error).message}`);
      }
    };
    const onAbort = () => {
      if (settled) {
        if (awaitingReplyExit) requestTermination();
        return;
      }
      stopAndWait(new SnapshotError("the snapshot scan was stopped"));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      worker = new Worker(new URL("./snapshot-worker.ts", import.meta.url));
    } catch (err) {
      stopAndWait(new SnapshotError(`the snapshot worker could not start: ${(err as Error).message}`));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      if (!settled) stopAndWait(new SnapshotError(`the snapshot scan did not finish within ${timeoutMs} ms`));
    }, timeoutMs);
    worker.on("message", (response: SnapshotResponse) => {
      if (!response || response.id !== id) return;
      if (!response.ok) {
        replyError(new SnapshotError(response.error));
        return;
      }
      if ("capture" in response) success(response.capture as T);
      else if ("changes" in response) success(response.changes as T);
      else if ("scan" in response) success(response.scan as T);
      else if ("blobs" in response) success(response.blobs as T);
      else replyError(new SnapshotError("the snapshot worker sent an unknown response"));
    });
    worker.on("error", (err: Error) => {
      stopAndWait(new SnapshotError(`the snapshot worker failed: ${err.message || "unknown error"}`));
    });
    worker.on("messageerror", () => {
      stopAndWait(new SnapshotError("the snapshot worker returned an unreadable result"));
    });
    worker.on("exit", (code: number) => {
      recordExit();
      if (settled) return;
      settled = true;
      clearWait();
      void abandon(new SnapshotError(`the snapshot worker exited unexpectedly (code ${code})`));
    });
    try {
      worker.postMessage({ ...request, id });
    } catch (err) {
      stopAndWait(new SnapshotError(`the snapshot worker could not be given the folder: ${(err as Error).message}`));
    }
  });
}

/** Serializes a job for the child process, turning the verify hash set into a JSON array. */
function childRequest(request: SnapshotJob, id: number): string {
  const copy: Record<string, unknown> = { ...request, id };
  if (request.kind === "verify") {
    const hashes = request.opts.hashes;
    copy.opts = { ...request.opts, hashes: hashes ? [...hashes] : undefined };
  }
  return JSON.stringify(copy);
}

/** Internal test hook: exercise the child transport from a source checkout. */
export function runSnapshotChildJobForTest<T>(request: SnapshotJob, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return runChildJob<T>(request, timeoutMs, signal);
}

/**
 * A compiled executable cannot load a worker whose sibling modules are not embedded. It runs the
 * same synchronous job in its own child process instead. The wrapper waits for the child to exit
 * before it releases the cwd lease, exactly like the worker path; an abort or timeout kills the
 * whole tree rather than leaving a reader behind.
 */
function runChildJob<T>(request: SnapshotJob, timeoutMs: number, signal?: AbortSignal, onAbandon?: Abandon, trace?: string[]): Promise<T> {
  const id = ++nextJob;
  return new Promise<T>((resolvePromise, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let proc: ReturnType<typeof spawnTree> | null = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      signal?.removeEventListener("abort", onAbort);
    };
    const rejectNow = async (message: string) => {
      try {
        await onAbandon?.();
      } catch {}
      reject(new SnapshotError(message));
    };
    const abandon = async (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      await rejectNow(message);
    };
    const stopAndWait = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      const child = proc;
      if (!child || child.exitCode !== null) {
        void rejectNow(message);
        return;
      }
      try {
        killTree(child, "SIGKILL");
      } catch {}
      void child.exited.then(
        () => void rejectNow(message),
        () => void rejectNow(message),
      );
    };
    const onAbort = () => stopAndWait("the snapshot scan was stopped");
    if (signal?.aborted) {
      onAbort();
      return;
    }
    try {
      const command = COMPILED
        ? [process.execPath, "__snapshot-worker"]
        : [process.execPath, join(ROOT, "src", "cli.ts"), "__snapshot-worker"];
      proc = spawnTree(command, {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
      });
    } catch (err) {
      void abandon(`the snapshot worker could not start: ${(err as Error).message}`);
      return;
    }
    const child = proc;
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => stopAndWait(`the snapshot scan did not finish within ${timeoutMs} ms`), timeoutMs);
    const stdout = readStreamText(child.stdout as ReadableStream<Uint8Array>, timeoutMs + 1000, 64 * 1024 * 1024);
    const stderr = readStreamText(child.stderr as ReadableStream<Uint8Array>, timeoutMs + 1000, 64 * 1024);
    try {
      const input = child.stdin as { write(data: string): unknown; end(): unknown };
      input.write(childRequest(request, id));
      input.end();
    } catch (err) {
      stopAndWait(`the snapshot worker could not be given the folder: ${(err as Error).message}`);
      return;
    }
    void (async () => {
      const [out, err, code] = await Promise.all([stdout, stderr, child.exited]);
      if (settled) return;
      trace?.push("exit");
      if (out.timedOut || out.truncated) {
        await abandon(out.truncated ? "the snapshot worker returned too much data" : `the snapshot scan did not finish within ${timeoutMs} ms`);
        return;
      }
      let response: SnapshotResponse;
      try {
        response = JSON.parse(out.text.trim()) as SnapshotResponse;
      } catch {
        const detail = err.text.trim().slice(0, 300);
        await abandon(`the snapshot worker exited (code ${code}) without a readable answer${detail ? `: ${detail}` : ""}`);
        return;
      }
      if (!response || response.id !== id) {
        await abandon("the snapshot worker sent an unknown response");
        return;
      }
      trace?.push("reply");
      if (!response.ok) {
        await abandon(response.error);
        return;
      }
      const value = snapshotResult<T>(response);
      if (value === null) {
        await abandon("the snapshot worker sent an unknown response");
        return;
      }
      settled = true;
      cleanup();
      resolvePromise(value);
    })().catch((err) => {
      if (!settled) void abandon((err as Error).message);
    });
  });
}

/** Worker threads in development; a child process in a compiled executable. */
function runSnapshot<T>(request: SnapshotJob, timeoutMs: number, signal?: AbortSignal, onAbandon?: Abandon, trace?: string[]): Promise<T> {
  return COMPILED ? runChildJob<T>(request, timeoutMs, signal, onAbandon, trace) : runWorker<T>(request, timeoutMs, signal, onAbandon, trace);
}

/**
 * Captures a task's folder on a worker thread. The caller holds the cwd lease; `signal` is aborted
 * by run cancellation and daemon shutdown. The promise rejects only after the worker has exited, so
 * cleanup and lease release cannot race a worker that is still writing.
 */
export function captureSnapshotAsync(task: Pick<Task, "id" | "cwd">, runId: string, opts: CaptureOptions = {}, signal?: AbortSignal): Promise<CaptureResult> {
  const root = resolve(opts.dir ?? SNAPSHOT_DIR);
  const staging = join(root, ".tmp", `${task.id}-${runId}-${process.pid}-${crypto.randomUUID()}`);
  const workerOpts: CaptureOptions = { ...opts, staging };
  // The worker enforces the same deadline internally; this is a backstop for a stuck worker or a
  // filesystem call that cannot be interrupted. The extra margin lets the worker report its own
  // more specific limit error first.
  const timeoutMs = (opts.limits?.timeoutMs ?? SNAPSHOT_CONFIG.timeoutMs) + 2_500;
  return runSnapshot<CaptureResult>(
    { kind: "capture", task: { id: task.id, cwd: task.cwd }, runId, opts: workerOpts },
    timeoutMs,
    signal,
    async () => {
      opts.testTrace?.push("cleanup");
      await discardSnapshotStaging(staging, opts.dir ? { dir: opts.dir } : {});
    },
    opts.testTrace,
  );
}

/** Rescans the captured folder on a worker thread and returns the observed difference. */
export function observeChangesAsync(manifest: SnapshotManifest, opts: ObserveOptions = {}, signal?: AbortSignal): Promise<SnapshotChanges> {
  const timeoutMs = (opts.limits?.timeoutMs ?? SNAPSHOT_CONFIG.timeoutMs) + 2_500;
  return runSnapshot<SnapshotChanges>({ kind: "observe", manifest, opts }, timeoutMs, signal);
}

/** Reads and hashes the current folder on a worker thread. It never writes. */
export function scanFolderAsync(cwd: string, opts: FolderScanOptions = {}, signal?: AbortSignal): Promise<FolderScan> {
  const timeoutMs = (opts.limits?.timeoutMs ?? SNAPSHOT_CONFIG.timeoutMs) + 2_500;
  return runSnapshot<FolderScan>({ kind: "scan", cwd, opts }, timeoutMs, signal);
}

/** Verifies capture blobs on a worker thread so a large check cannot block HTTP or SSE. */
export function checkSnapshotBlobsAsync(manifest: SnapshotManifest, opts: BlobCheckOptions = {}, signal?: AbortSignal): Promise<SnapshotBlobCheck> {
  const timeoutMs = (SNAPSHOT_CONFIG.timeoutMs + 2_500) * 2;
  return runSnapshot<SnapshotBlobCheck>({ kind: "verify", manifest, opts }, timeoutMs, signal);
}
