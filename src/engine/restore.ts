import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { SNAPSHOT as SNAPSHOT_CONFIG } from "../config";
import type { Task } from "../types";
import { checkSnapshotBlobsAsync, scanFolderAsync } from "./snapshot-async";
import { readSnapshot, SnapshotError, type FolderScan, type SnapshotLimits } from "./snapshot";

/**
 * A restore preview is a read-only plan, not a restore. It compares the captured tree with the
 * folder as it is now and says which paths would have to be written, deleted, created or left
 * alone. It never opens a file for writing and never removes anything.
 *
 * The preview is deliberately conservative. It refuses to produce a plan when the capture was
 * incomplete or skipped special files, when the working folder moved or vanished, when the current
 * folder contains special files, or when a content blob a write would need is missing, corrupt,
 * oversized or reachable only through a symlink. Those are the safety preconditions an apply path
 * would need; checking them here keeps a future restore from discovering them halfway through.
 */

export type RestoreBlockerKind = "capture" | "cwd" | "scan" | "special" | "conflict" | "blob";

export interface RestoreBlocker {
  kind: RestoreBlockerKind;
  message: string;
}

export type RestoreAction = "write" | "delete" | "mkdir" | "rmdir" | "keep";

export interface RestoreActionPath {
  path: string;
  action: RestoreAction;
  kind: "file" | "symlink" | "dir";
}

export interface RestoreActions {
  write: number;
  delete: number;
  mkdir: number;
  rmdir: number;
  keep: number;
  unchanged: number;
}

export interface RestoreBlobView {
  checked: number;
  ok: number;
  bytes: number;
  issues: { path: string; reason: string }[];
  issueCount: number;
}

export interface RestorePreview {
  taskId: string;
  runId: string;
  capture: {
    cwd: string;
    createdAt: number;
    files: number;
    dirs: number;
    bytes: number;
  };
  observedAt: number;
  complete: boolean;
  blockers: RestoreBlocker[];
  actions: RestoreActions;
  paths: RestoreActionPath[];
  truncated: boolean;
  blobs: RestoreBlobView;
  note: string;
}

export interface RestorePreviewOptions {
  dir?: string;
  limits?: Partial<SnapshotLimits>;
  /** Paths listed in the response; counts always cover the whole plan. */
  maxChanges?: number;
  now?: number;
  signal?: AbortSignal;
  /** Internal test hook: hold the folder scan after it starts and before it reads a path. */
  testBarrier?: string;
  /** Internal test hook: called after the first scan pass. */
  onScanned?: () => void;
}

/** The daemon refuses a preview storm rather than letting one client start unbounded workers. */
export class RestoreBusyError extends SnapshotError {}

let previewsRunning = 0;
const MAX_PREVIEWS = 2;

const fold = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);

function sameCwd(a: string, b: string): boolean {
  return fold(resolve(a)) === fold(resolve(b));
}

function zeroActions(): RestoreActions {
  return { write: 0, delete: 0, mkdir: 0, rmdir: 0, keep: 0, unchanged: 0 };
}

function zeroBlobs(): RestoreBlobView {
  return { checked: 0, ok: 0, bytes: 0, issues: [], issueCount: 0 };
}

/**
 * Builds the read-only plan for restoring a capture. Throws SnapshotError when the run has no
 * readable, well-formed manifest; ordinary obstacles (a moved folder, an incomplete capture, a
 * corrupt blob) are blockers in the returned report instead.
 */
export async function previewRestore(
  task: Pick<Task, "id" | "cwd">,
  runId: string,
  opts: RestorePreviewOptions = {},
): Promise<RestorePreview> {
  if (previewsRunning >= MAX_PREVIEWS) throw new RestoreBusyError("another restore preview is already running; try again");
  previewsRunning++;
  try {
    return await buildPreview(task, runId, opts);
  } finally {
    previewsRunning--;
  }
}

async function buildPreview(
  task: Pick<Task, "id" | "cwd">,
  runId: string,
  opts: RestorePreviewOptions,
): Promise<RestorePreview> {
  const manifest = readSnapshot(task.id, runId, opts.dir ? { dir: opts.dir } : {});
  const blockers: RestoreBlocker[] = [];
  const block = (kind: RestoreBlockerKind, message: string) => blockers.push({ kind, message });
  const capture = {
    cwd: manifest.cwd,
    createdAt: manifest.createdAt,
    files: manifest.files.length,
    dirs: manifest.dirs.length,
    bytes: manifest.bytes,
  };
  const note = "Read-only preview. Nothing in the working folder was changed. Applying a restore is not implemented yet.";
  const report = (
    observedAt: number,
    actions: RestoreActions,
    paths: RestoreActionPath[],
    truncated: boolean,
    blobs: RestoreBlobView,
  ): RestorePreview => ({
    taskId: task.id,
    runId,
    capture,
    observedAt,
    complete: blockers.length === 0,
    blockers,
    actions,
    paths,
    truncated,
    blobs,
    note,
  });

  if (!manifest.complete || manifest.skipped.length) {
    block("capture", `the capture was incomplete${manifest.reason ? `: ${manifest.reason}` : ""}; it cannot be used as a whole-folder restore point`);
    return report(opts.now ?? Date.now(), zeroActions(), [], false, zeroBlobs());
  }

  let realCwd: string;
  try {
    realCwd = realpathSync(task.cwd);
  } catch {
    block("cwd", `the working folder ${task.cwd} does not exist or cannot be resolved`);
    return report(Date.now(), zeroActions(), [], false, zeroBlobs());
  }
  if (!sameCwd(realCwd, manifest.cwd)) {
    block("cwd", `the task now works in ${realCwd}, but the capture was taken in ${manifest.cwd}; the folder moved`);
    return report(Date.now(), zeroActions(), [], false, zeroBlobs());
  }

  let current: FolderScan;
  try {
    current = await scanFolderAsync(
      realCwd,
      {
        ...(opts.dir ? { dir: opts.dir } : {}),
        ...(opts.limits ? { limits: opts.limits } : {}),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
        ...(opts.testBarrier ? { testBarrier: opts.testBarrier } : {}),
        ...(opts.onScanned ? { onScanned: opts.onScanned } : {}),
      },
      opts.signal,
    );
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    block("scan", `the current folder could not be scanned: ${err instanceof Error ? err.message : String(err)}`);
    return report(opts.now ?? Date.now(), zeroActions(), [], false, zeroBlobs());
  }

  if (current.skipped.length) {
    block("special", `the current folder contains ${current.skipped.length} special path(s) (socket, FIFO or device); they cannot be compared or restored safely`);
    return report(current.observedAt, zeroActions(), [], false, zeroBlobs());
  }

  const manifestFiles = new Map(manifest.files.map((f) => [f.path, f]));
  const manifestDirs = new Set(manifest.dirs);
  const currentFiles = new Map(current.files.map((f) => [f.path, f]));
  const currentDirs = new Set(current.dirs);
  const actions: RestoreActionPath[] = [];
  const needed = new Set<string>();
  let unchanged = 0;

  for (const file of manifest.files) {
    const now = currentFiles.get(file.path);
    const same = now && now.kind === file.kind
      ? file.kind === "symlink"
        ? now.target === file.target
        : now.hash === file.hash && (now.mode & 0o777) === (file.mode & 0o777)
      : false;
    if (same) {
      unchanged++;
      continue;
    }
    actions.push({ path: file.path, action: "write", kind: file.kind });
    if (file.kind === "file") needed.add(file.hash!);
  }

  for (const dir of manifest.dirs) {
    if (currentDirs.has(dir)) {
      unchanged++;
      continue;
    }
    actions.push({ path: dir, action: "mkdir", kind: "dir" });
  }

  for (const file of current.files) {
    if (manifestFiles.has(file.path)) continue;
    actions.push({ path: file.path, action: "delete", kind: file.kind });
  }

  // Extra directories are removable only when nothing excluded lives below them. Excluded folders
  // were never captured, so the preview never proposes deleting or restoring inside one.
  const kept = new Set<string>();
  for (const dir of current.dirs) {
    if (manifestDirs.has(dir)) continue;
    if (current.excluded.some((e) => e === dir || e.startsWith(`${dir}/`))) kept.add(dir);
  }
  for (const dir of [...kept]) {
    const parts = dir.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (!manifestDirs.has(parent)) kept.add(parent);
    }
  }
  for (const dir of current.dirs) {
    if (manifestDirs.has(dir)) continue;
    actions.push({ path: dir, action: kept.has(dir) ? "keep" : "rmdir", kind: "dir" });
  }

  // A captured file cannot replace a directory that holds excluded content: removing that
  // directory would mean touching folders the capture deliberately does not cover.
  for (const file of manifest.files) {
    if (!currentDirs.has(file.path)) continue;
    if (current.excluded.some((e) => e.startsWith(`${file.path}/`))) {
      block("conflict", `${file.path} was a file at capture time but is now a directory containing excluded content; move that content aside first`);
    }
  }

  const counts = zeroActions();
  for (const action of actions) counts[action.action]++;
  counts.unchanged = unchanged;

  let blobs = zeroBlobs();
  if (needed.size && blockers.length === 0) {
    try {
      const check = await checkSnapshotBlobsAsync(
        manifest,
        { ...(opts.dir ? { dir: opts.dir } : {}), hashes: needed },
        opts.signal,
      );
      blobs = { checked: check.checked, ok: check.ok, bytes: check.bytes, issues: check.issues, issueCount: check.issueCount };
      if (check.issueCount) {
        const first = check.issues[0];
        block(
          "blob",
          `${check.issueCount} content blob(s) needed for this restore are missing or unusable${first ? ` (${first.path}: ${first.reason})` : ""}`,
        );
      }
    } catch (err) {
      // A worker timeout or crash is a blocker in the report, not a failed preview: the person
      // still needs to see the plan and understand why its bytes could not be checked. A client
      // that went away is different; stop instead of doing more work for a dead request.
      if (opts.signal?.aborted) throw err;
      block("blob", `the capture's content could not be verified: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const limit = Math.max(1, opts.maxChanges ?? SNAPSHOT_CONFIG.maxChanges);
  actions.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const truncated = actions.length > limit;
  if (truncated) actions.length = limit;
  return report(current.observedAt, counts, actions, truncated, blobs);
}
