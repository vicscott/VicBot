import { parentPort } from "node:worker_threads";
import { runSnapshotJob, type SnapshotRequest } from "./snapshot-job";

/**
 * Worker entry point for snapshot scans. It has no database or daemon state: the main thread sends
 * a self-contained request and receives the capture result, change list, folder scan or blob check.
 *
 * The compiled executable uses a child process instead, because a `bun build --compile` binary does
 * not embed a worker's relative imports; both entrypoints call the same `runSnapshotJob`.
 */
parentPort?.on("message", (request: SnapshotRequest) => {
  const response = runSnapshotJob(request);
  parentPort?.postMessage(response);
  // One request per worker. Closing the port lets the worker exit normally after reporting a
  // limit or an ordinary scan error; the main thread then confirms that exit. A test can keep
  // the port open to exercise the post-reply exit watchdog.
  if (request.kind === "capture" && request.opts.testHangAfterReply) return;
  parentPort?.close();
});
