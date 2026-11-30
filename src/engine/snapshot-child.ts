/**
 * Child-process snapshot entrypoint for compiled executables. It reads one JSON request from stdin,
 * runs the same synchronous job as the worker thread, writes one JSON response and exits. The parent
 * kills the whole tree on abort or timeout and waits for the exit before it releases the cwd lease.
 */
import { readFileSync } from "node:fs";
import { runSnapshotJob, type SnapshotRequest } from "./snapshot-job";

export function runSnapshotChild(): void {
  let request: SnapshotRequest;
  try {
    request = JSON.parse(readFileSync(0, "utf8")) as SnapshotRequest;
  } catch (err) {
    process.stdout.write(JSON.stringify({ id: 0, ok: false, error: `the snapshot worker received an unreadable request: ${(err as Error).message}` }));
    return;
  }
  process.stdout.write(JSON.stringify(runSnapshotJob(request)));
}
