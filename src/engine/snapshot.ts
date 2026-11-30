import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeSync, fsyncSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { SNAPSHOT as SNAPSHOT_CONFIG, SNAPSHOT_DIR } from "../config";
import type {
  SnapshotChangePath,
  SnapshotChanges,
  SnapshotFile,
  SnapshotManifest,
  SnapshotRef,
  SnapshotSkipped,
  Task,
} from "../types";

/**
 * A workspace capture is a bounded, content-addressed copy of a task's working folder, taken before
 * it is allowed to edit it. It is deliberately not a git operation: the folder need not be a repo,
 * and a task must not have to commit or stash the person's work to get protection.
 *
 * The capture is not a filesystem snapshot. A file changing while it is read, a new file appearing
 * during the walk, or an unreadable path makes the capture fail. The run is then stopped rather than
 * allowed to proceed without the protection the person asked for. Excluded names (VCS metadata and
 * dependency caches) are outside the capture by design and are reported, never guessed at.
 *
 * Contents never enter the manifest or an API response. Blobs are stored under the daemon's data
 * directory with owner-only permissions; the manifest records paths, kinds, sizes, modes and hashes.
 */

export interface SnapshotLimits {
  maxFiles: number;
  maxBytes: number;
  maxFileBytes: number;
  maxDepth: number;
  maxDirs: number;
  timeoutMs: number;
}

export interface CaptureOptions {
  /** Override for tests; defaults to the daemon's snapshot directory. */
  dir?: string;
  limits?: Partial<SnapshotLimits>;
  now?: number;
  /** Internal: the exact staging directory for this attempt; the worker wrapper owns cleanup. */
  staging?: string;
  /** Internal test hook: called at the start of the first scan, before any path is read. */
  onScanStart?: () => void;
  /** Internal test hook used by the worker to hold a scan at onScanStart. */
  testBarrier?: string;
  /** Internal test hook: make the worker exit before or while it scans. */
  testCrash?: "before" | "during";
  /** Internal test hook: records exit and cleanup order for the wrapper. */
  testTrace?: string[];
  /** Internal test hook: keep the worker alive after its reply until the wrapper terminates it. */
  testHangAfterReply?: boolean;
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotError";
  }
}

const DEFAULT_LIMITS: SnapshotLimits = {
  maxFiles: SNAPSHOT_CONFIG.maxFiles,
  maxBytes: SNAPSHOT_CONFIG.maxBytes,
  maxFileBytes: SNAPSHOT_CONFIG.maxFileBytes,
  maxDepth: SNAPSHOT_CONFIG.maxDepth,
  maxDirs: 10_000,
  timeoutMs: SNAPSHOT_CONFIG.timeoutMs,
};

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/;
const HASH = /^[a-f0-9]{64}$/;

/** Paths in a manifest are relative, POSIX-style, and never escape the captured folder. */
export function safeSnapshotPath(path: string): boolean {
  if (!path || path.length > 4096 || path.includes("\0") || path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
  // On Windows a backslash is a separator even though manifests use "/". Refuse it there so a
  // manifest written on one platform cannot become a traversal on another.
  if (sep === "\\" && path.includes("\\")) return false;
  return path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

export function safeSnapshotId(id: string): boolean {
  return ID.test(id);
}

/**
 * Resolves the real location of a path that may not exist yet. The snapshot store is created lazily,
 * so comparing a raw path with a real cwd on a system where /var is a symlink to /private/var would
 * miss that the store is inside the working folder. Walk up to the nearest existing ancestor and
 * attach the missing tail to its real path.
 */
function realish(path: string): string {
  const abs = resolve(path);
  let current = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length ? join(real, ...tail) : real;
    } catch {}
    const parent = dirname(current);
    if (parent === current) return abs;
    tail.unshift(basename(current));
    current = parent;
  }
}

/** Path comparison folds case on Windows, where the filesystem does. */
const foldPath = (path: string): string => (process.platform === "win32" ? path.toLowerCase() : path);
const samePath = (a: string, b: string): boolean => foldPath(resolve(a)) === foldPath(resolve(b));
/** True when `child` is `parent` or a descendant of it. */
function within(child: string, parent: string): boolean {
  const c = foldPath(resolve(child));
  const p = foldPath(resolve(parent));
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

function excludedName(name: string): boolean {
  const lower = name.toLowerCase();
  return SNAPSHOT_CONFIG.excludedNames.some((n) => n.toLowerCase() === lower);
}

function bytesMessage(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * Refuses folders whose capture would be meaningless or dangerous: a filesystem root, the person's
 * home folder or one of its ancestors, and anything containing VicBot's own snapshot store. The
 * return value is the real path, so later checks and the manifest use the same physical folder.
 */
export function assertSnapshotCwd(cwd: string, snapshotRoot = SNAPSHOT_DIR): string {
  let real: string;
  try {
    real = realpathSync(cwd);
  } catch {
    throw new SnapshotError(`${cwd} does not exist or cannot be resolved`);
  }
  let stat;
  try {
    stat = statSync(real);
  } catch {
    throw new SnapshotError(`${cwd} cannot be inspected`);
  }
  if (!stat.isDirectory()) throw new SnapshotError(`${cwd} is not a directory`);
  if (samePath(real, parse(real).root)) throw new SnapshotError("the filesystem root cannot be captured");
  let home = homedir();
  try {
    home = realpathSync(home);
  } catch {}
  if (within(home, real)) throw new SnapshotError("the home folder (or one of its ancestors) cannot be captured");
  const store = realish(snapshotRoot);
  if (within(store, real) || within(real, store)) {
    throw new SnapshotError("the folder is inside or contains VicBot's private snapshot store; use a project folder instead");
  }
  return real;
}

function sha256(bytes: Buffer): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const n = writeSync(fd, bytes, offset, bytes.length - offset);
    if (n <= 0) throw new Error("short write");
    offset += n;
  }
}

/** Best-effort directory durability after a rename. Not every platform permits opening a directory. */
function fsyncDir(path: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY);
    fsyncSync(fd);
  } catch {
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

/** Writes a blob with owner-only permissions. Content addressing makes a concurrent write harmless. */
function writeBlob(blobsDir: string, hash: string, bytes: Buffer): void {
  const dir = join(blobsDir, hash.slice(0, 2));
  const freshDir = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Make a newly created prefix directory entry durable before a blob is renamed into it. Existing
  // prefixes were synced when they were created.
  if (freshDir) fsyncDir(blobsDir);
  const path = join(dir, hash);
  try {
    const current = statSync(path);
    if (current.isFile() && current.size === bytes.length) return;
  } catch {}
  const temp = join(dir, `.${hash}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeAll(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    // A full or failing disk must not leave a partial file behind while the card tells the person
    // to free space and retry.
    try {
      rmSync(temp, { force: true });
    } catch {}
    throw err;
  }
  try {
    renameSync(temp, path);
    fsyncDir(dir);
  } catch (err) {
    // Windows cannot replace an existing file with rename. Another writer of the same hash is
    // storing identical bytes, so accept its file rather than failing the capture.
    try {
      const current = statSync(path);
      if (current.isFile() && current.size === bytes.length) {
        rmSync(temp, { force: true });
        return;
      }
    } catch {}
    rmSync(temp, { force: true });
    throw err;
  }
}

function writeFileDurable(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeAll(fd, Buffer.from(text, "utf8"));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  fsyncDir(dirname(path));
}

interface ScanOptions {
  root: string;
  limits: SnapshotLimits;
  deadline: number;
  /** Hash regular files and, when present, hand their bytes to this sink. */
  readContents: boolean;
  sink?: (hash: string, bytes: Buffer) => void;
  snapshotRoot: string;
  /** Internal test hook, called once the scan is entered but before it reads a path. */
  onStart?: () => void;
}

interface ScanResult {
  files: SnapshotFile[];
  dirs: string[];
  skipped: SnapshotSkipped[];
  excluded: string[];
  bytes: number;
}

/**
 * Walks the tree in a stable order. It never follows a symlink and never opens a path that is not a
 * regular file. Every limit is checked before the next entry, so a hostile or accidental huge tree
 * fails quickly rather than consuming the daemon.
 */
function scan(options: ScanOptions): ScanResult {
  options.onStart?.();
  const { root, limits, deadline, readContents, sink, snapshotRoot } = options;
  const files: SnapshotFile[] = [];
  const dirs: string[] = [];
  const skipped: SnapshotSkipped[] = [];
  const excluded: string[] = [];
  let bytes = 0;
  let entries = 0;
  const checkTime = () => {
    if (Date.now() > deadline) throw new SnapshotError(`the folder took longer than ${limits.timeoutMs} ms to scan`);
  };
  const checkEntry = () => {
    entries++;
    if ((entries & 31) === 0) checkTime();
  };

  const checked = (rel: string): void => {
    if (!safeSnapshotPath(rel)) throw new SnapshotError(`a path is too long or not portable (${rel.slice(0, 120)}); narrow the working folder`);
  };
  const visit = (absDir: string, relDir: string, depth: number): void => {
    checkTime();
    if (depth > limits.maxDepth) throw new SnapshotError(`the folder is deeper than ${limits.maxDepth} levels`);
    // Do not let a directory swapped for a symlink after lstat lead the walk outside the captured
    // folder. The root itself was resolved by assertSnapshotCwd.
    let realDir: string;
    try {
      realDir = realpathSync(absDir);
    } catch (err) {
      throw new SnapshotError(`cannot resolve ${relDir || "."}: ${(err as Error).message}`);
    }
    if (!within(realDir, root)) throw new SnapshotError(`${relDir || "."} resolves outside the captured folder`);
    let list;
    try {
      list = readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      throw new SnapshotError(`cannot read ${relDir || "."}: ${(err as Error).message}`);
    }
    try {
      if (!samePath(realpathSync(absDir), realDir)) throw new SnapshotError(`${relDir || "."} changed while it was being captured`);
    } catch (err) {
      if (err instanceof SnapshotError) throw err;
      throw new SnapshotError(`cannot re-resolve ${relDir || "."}: ${(err as Error).message}`);
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of list) {
      checkEntry();
      const abs = join(absDir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (excludedName(ent.name)) {
        checked(rel);
        excluded.push(rel);
        continue;
      }
      // VicBot's own snapshot store may be nested below the working folder when VICBOT_HOME is
      // customised. It is never content the task should capture or diff.
      if (samePath(abs, snapshotRoot)) {
        checked(rel);
        excluded.push(rel);
        continue;
      }
      let st;
      try {
        st = lstatSync(abs);
      } catch (err) {
        throw new SnapshotError(`cannot inspect ${rel}: ${(err as Error).message}`);
      }
      if (st.isSymbolicLink()) {
        checked(rel);
        let parent: string;
        try {
          parent = realpathSync(dirname(abs));
        } catch (err) {
          throw new SnapshotError(`cannot resolve the parent of ${rel}: ${(err as Error).message}`);
        }
        if (!within(parent, root)) throw new SnapshotError(`${rel} resolves outside the captured folder`);
        if (files.length + 1 > limits.maxFiles) throw new SnapshotError(`the folder has more than ${limits.maxFiles} files`);
        let target: string;
        try {
          target = readlinkSync(abs);
          const again = lstatSync(abs);
          if (!again.isSymbolicLink() || again.dev !== st.dev || again.ino !== st.ino) throw new SnapshotError(`${rel} changed while it was being captured`);
        } catch (err) {
          if (err instanceof SnapshotError) throw err;
          throw new SnapshotError(`cannot read the symlink ${rel}: ${(err as Error).message}`);
        }
        files.push({ path: rel, kind: "symlink", hash: null, size: Buffer.byteLength(target), mode: 0, target });
        continue;
      }
      if (st.isDirectory()) {
        checked(rel);
        if (dirs.length + 1 > limits.maxDirs) throw new SnapshotError(`the folder has more than ${limits.maxDirs} directories`);
        dirs.push(rel);
        visit(abs, rel, depth + 1);
        continue;
      }
      if (!st.isFile()) {
        // Sockets, FIFOs and devices are not file content. They are named in the manifest but never
        // opened; the change list reports that the scan did not cover them.
        checked(rel);
        skipped.push({ path: rel, reason: "not a regular file or symlink" });
        continue;
      }
      checked(rel);
      if (files.length + 1 > limits.maxFiles) throw new SnapshotError(`the folder has more than ${limits.maxFiles} files`);
      if (st.size > limits.maxFileBytes) throw new SnapshotError(`${rel} is ${bytesMessage(st.size)}, larger than the ${bytesMessage(limits.maxFileBytes)} per-file limit`);
      if (bytes + st.size > limits.maxBytes) throw new SnapshotError(`the folder is larger than the ${bytesMessage(limits.maxBytes)} capture limit`);
      try {
        // Resolve the parent, not the file: a mode-000 file is still a valid entry and the open
        // below reports the readable error; the parent check still catches a swapped directory.
        if (!within(realpathSync(dirname(abs)), root)) throw new SnapshotError(`${rel} resolves outside the captured folder`);
      } catch (err) {
        if (err instanceof SnapshotError) throw err;
        throw new SnapshotError(`cannot resolve the parent of ${rel}: ${(err as Error).message}`);
      }
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      let fd: number;
      try {
        fd = openSync(abs, flags);
      } catch (err) {
        throw new SnapshotError(`cannot open ${rel}: ${(err as Error).message}`);
      }
      try {
        const before = fstatSync(fd);
        if (!before.isFile() || before.dev !== st.dev || before.ino !== st.ino) {
          throw new SnapshotError(`${rel} was replaced while it was being captured`);
        }
        if (before.size > limits.maxFileBytes) throw new SnapshotError(`${rel} is ${bytesMessage(before.size)}, larger than the ${bytesMessage(limits.maxFileBytes)} per-file limit`);
        const buffer = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < buffer.length) {
          const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        const after = fstatSync(fd);
        if (offset !== buffer.length || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ino !== before.ino) {
          throw new SnapshotError(`${rel} changed while it was being captured`);
        }
        bytes += buffer.length;
        if (bytes > limits.maxBytes) throw new SnapshotError(`the folder is larger than the ${bytesMessage(limits.maxBytes)} capture limit`);
        const hash = readContents ? sha256(buffer) : null;
        if (hash && !HASH.test(hash)) throw new Error("internal hash failure");
        if (hash && sink) sink(hash, buffer);
        files.push({ path: rel, kind: "file", hash, size: buffer.length, mode: before.mode & 0o777, mtimeMs: before.mtimeMs });
      } finally {
        closeSync(fd);
      }
    }
  };
  visit(root, "", 0);
  return { files, dirs, skipped, excluded, bytes };
}

function verifyStable(root: string, manifest: SnapshotManifest, limits: SnapshotLimits, deadline: number, snapshotRoot: string): void {
  // Hash the second pass as well: a same-size rewrite can keep mtime at coarse filesystem
  // resolution, and the manifest must never claim bytes that are no longer there.
  const now = scan({ root, limits, deadline, readContents: true, snapshotRoot });
  const oldFiles = new Map(manifest.files.map((f) => [f.path, f]));
  const newFiles = new Map(now.files.map((f) => [f.path, f]));
  for (const [path, old] of oldFiles) {
    const current = newFiles.get(path);
    if (!current) throw new SnapshotError(`${path} disappeared while the folder was being scanned`);
    if (current.kind !== old.kind) throw new SnapshotError(`${path} changed type while the folder was being scanned`);
    if (current.size !== old.size) throw new SnapshotError(`${path} changed size while the folder was being scanned`);
    if (old.kind === "file") {
      if (current.hash !== old.hash) throw new SnapshotError(`${path} changed content while the folder was being scanned`);
      if ((current.mode & 0o777) !== (old.mode & 0o777)) throw new SnapshotError(`${path} changed permissions while the folder was being scanned`);
      if (old.mtimeMs !== undefined && current.mtimeMs !== old.mtimeMs) throw new SnapshotError(`${path} changed while the folder was being scanned`);
    } else if (current.target !== old.target) {
      throw new SnapshotError(`${path} changed its link target while the folder was being scanned`);
    }
  }
  for (const path of newFiles.keys()) if (!oldFiles.has(path)) throw new SnapshotError(`${path} appeared while the folder was being scanned`);
  const oldDirs = new Set(manifest.dirs);
  const newDirs = new Set(now.dirs);
  for (const path of oldDirs) if (!newDirs.has(path)) throw new SnapshotError(`${path} disappeared while the folder was being scanned`);
  for (const path of newDirs) if (!oldDirs.has(path)) throw new SnapshotError(`${path} appeared while the folder was being scanned`);
  for (const [kind, oldSet, newSet] of [
    ["special", new Set(manifest.skipped.map((s) => s.path)), new Set(now.skipped.map((s) => s.path))],
    ["excluded", new Set(manifest.excluded), new Set(now.excluded)],
  ] as const) {
    for (const path of oldSet) if (!newSet.has(path)) throw new SnapshotError(`${path} (${kind}) disappeared while the folder was being scanned`);
    for (const path of newSet) if (!oldSet.has(path)) throw new SnapshotError(`${path} (${kind}) appeared while the folder was being scanned`);
  }
}

function snapshotDirFor(root: string, taskId: string, runId: string): string {
  if (!safeSnapshotId(taskId)) throw new SnapshotError("invalid task id for a snapshot");
  if (!safeSnapshotId(runId)) throw new SnapshotError("invalid run id for a snapshot");
  return join(root, taskId, runId);
}

export interface CaptureResult {
  ref: SnapshotRef;
  manifest: SnapshotManifest;
}

/**
 * Captures the task's working folder before a run. Nothing is published until every blob and the
 * manifest are durable; a crash leaves only a staging directory, never a manifest pointing at
 * missing content. Throws SnapshotError with a person-readable reason if the capture is incomplete.
 */
export function captureSnapshot(task: Pick<Task, "id" | "cwd">, runId: string, opts: CaptureOptions = {}): CaptureResult {
  const root = resolve(opts.dir ?? SNAPSHOT_DIR);
  const rootReal = realish(root);
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const cwd = assertSnapshotCwd(task.cwd, rootReal);
  const finalDir = snapshotDirFor(root, task.id, runId);
  if (existsSync(finalDir)) throw new SnapshotError("a snapshot for this run already exists");
  const blobsDir = join(root, "blobs");
  const stagingRoot = join(root, ".tmp");
  const staging = opts.staging ? resolve(opts.staging) : join(stagingRoot, `${task.id}-${runId}-${process.pid}-${crypto.randomUUID()}`);
  // The wrapper creates the staging name and needs to remove exactly that directory if it has to
  // stop the worker. Refuse a path that is not directly under this capture store's .tmp.
  if (!samePath(dirname(staging), stagingRoot)) throw new SnapshotError("invalid snapshot staging directory");
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
  fsyncDir(root);
  const deadline = Date.now() + limits.timeoutMs;
  try {
    const scanResult = scan({
      root: cwd,
      limits,
      deadline,
      readContents: true,
      snapshotRoot: rootReal,
      onStart: opts.onScanStart,
      sink: (hash, bytes) => writeBlob(blobsDir, hash, bytes),
    });
    const createdAt = opts.now ?? Date.now();
    const skippedReason = scanResult.skipped.length ? `some paths were not regular files or symlinks and were not compared (${scanResult.skipped.length})` : null;
    const manifest: SnapshotManifest = {
      version: 1,
      id: `${task.id}-${runId}`,
      taskId: task.id,
      runId,
      cwd,
      createdAt,
      complete: skippedReason === null,
      reason: skippedReason,
      files: scanResult.files,
      dirs: scanResult.dirs,
      skipped: scanResult.skipped,
      excluded: scanResult.excluded,
      bytes: scanResult.bytes,
    };
    verifyStable(cwd, manifest, limits, deadline, rootReal);
    const text = JSON.stringify(manifest);
    if (Buffer.byteLength(text) > SNAPSHOT_CONFIG.maxManifestBytes) {
      throw new SnapshotError(`the folder has too many long paths to record in one ${bytesMessage(SNAPSHOT_CONFIG.maxManifestBytes)} manifest`);
    }
    writeFileDurable(join(staging, "manifest.json"), text);
    // The manifest is the commit point. It is renamed into place only after every referenced blob
    // is durable, so a reader can never see a published manifest with missing content.
    mkdirSync(dirname(finalDir), { recursive: true, mode: 0o700 });
    fsyncDir(root);
    fsyncDir(dirname(finalDir));
    fsyncDir(staging);
    renameSync(staging, finalDir);
    fsyncDir(dirname(finalDir));
    return { ref: snapshotRef(manifest), manifest };
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    if (err instanceof SnapshotError) throw err;
    throw new SnapshotError((err as Error).message || "the folder could not be captured");
  }
}

/**
 * Removes one exact staging directory after the worker has exited. The caller creates the name
 * before starting the worker, so there is no prefix search that could touch another attempt. The
 * removal is asynchronous because this runs on the daemon thread after the worker is gone; a large
 * staging tree must not block HTTP or another task.
 */
export async function discardSnapshotStaging(staging: string, opts: { dir?: string } = {}): Promise<void> {
  const root = resolve(opts.dir ?? SNAPSHOT_DIR);
  const stagingRoot = join(root, ".tmp");
  const target = resolve(staging);
  if (!samePath(dirname(target), stagingRoot)) return;
  try {
    await rm(target, { recursive: true, force: true });
  } catch {}
}

/** A read-only scan of the current folder, using the same walk and bounds as a capture. */
export interface FolderScan {
  cwd: string;
  observedAt: number;
  files: SnapshotFile[];
  dirs: string[];
  skipped: SnapshotSkipped[];
  excluded: string[];
  bytes: number;
}

export interface FolderScanOptions {
  dir?: string;
  limits?: Partial<SnapshotLimits>;
  now?: number;
  /** Internal test hook, called once the scan is entered but before it reads a path. */
  onScanStart?: () => void;
  /** Internal test hook used by the worker to hold a scan at onScanStart. */
  testBarrier?: string;
  /** Internal test hook: make the worker exit before or while it scans. */
  testCrash?: "before" | "during";
  /** Internal test hook: called after the first pass and before its stability re-scan. */
  onScanned?: () => void;
}

export function scanFolder(cwd: string, opts: FolderScanOptions = {}): FolderScan {
  const root = resolve(opts.dir ?? SNAPSHOT_DIR);
  const rootReal = realish(root);
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const real = assertSnapshotCwd(cwd, rootReal);
  const deadline = Date.now() + limits.timeoutMs;
  const scanned = scan({
    root: real,
    limits,
    deadline,
    readContents: true,
    snapshotRoot: rootReal,
    onStart: opts.onScanStart,
  });
  opts.onScanned?.();
  // The same two-pass stability rule as a capture: a file that changed while it was read must not
  // become a plan. The pseudo-manifest carries the first pass so verifyStable can compare them.
  verifyStable(
    real,
    {
      version: 1,
      id: "scan",
      taskId: "scan",
      runId: "scan",
      cwd: real,
      createdAt: opts.now ?? Date.now(),
      complete: scanned.skipped.length === 0,
      reason: null,
      files: scanned.files,
      dirs: scanned.dirs,
      skipped: scanned.skipped,
      excluded: scanned.excluded,
      bytes: scanned.bytes,
    },
    limits,
    deadline,
    rootReal,
  );
  return { cwd: real, observedAt: opts.now ?? Date.now(), ...scanned };
}

export interface SnapshotBlobIssue {
  path: string;
  reason: "missing" | "unreadable" | "unsafe" | "corrupt" | "too-large";
}

export interface SnapshotBlobCheck {
  checked: number;
  ok: number;
  bytes: number;
  issues: SnapshotBlobIssue[];
  issueCount: number;
}

export interface BlobCheckOptions {
  dir?: string;
  /** Verify only these hashes. Omit to verify every regular file in the manifest. */
  hashes?: Set<string>;
}

/**
 * Checks that the blobs a capture would need still hold exactly the bytes its manifest promises.
 * A blob path must resolve inside the private store and must not be a symlink. The contents are
 * hashed rather than trusted by size, so a same-size rewrite cannot pass as the captured file.
 */
export function checkSnapshotBlobs(manifest: SnapshotManifest, opts: BlobCheckOptions = {}): SnapshotBlobCheck {
  const root = resolve(opts.dir ?? SNAPSHOT_DIR);
  const rootReal = realish(root);
  const blobsDir = join(root, "blobs");
  const wanted = new Map<string, SnapshotFile>();
  for (const f of manifest.files) {
    if (f.kind !== "file") continue;
    if (opts.hashes && !opts.hashes.has(f.hash!)) continue;
    if (!wanted.has(f.hash!)) wanted.set(f.hash!, f);
  }
  const check: SnapshotBlobCheck = { checked: 0, ok: 0, bytes: 0, issues: [], issueCount: 0 };
  if (!wanted.size) return check;
  const issue = (path: string, reason: SnapshotBlobIssue["reason"]) => {
    check.issueCount++;
    if (check.issues.length < 20) check.issues.push({ path, reason });
  };
  let blobsReal: string;
  try {
    blobsReal = realpathSync(blobsDir);
  } catch {
    for (const f of wanted.values()) issue(f.path, "missing");
    return check;
  }
  if (!within(blobsReal, rootReal)) {
    for (const f of wanted.values()) issue(f.path, "unsafe");
    return check;
  }
  let total = 0;
  for (const [hash, f] of wanted) {
    check.checked++;
    const prefix = join(blobsDir, hash.slice(0, 2));
    const blob = join(prefix, hash);
    // A prefix directory that is itself a symlink could point outside the store; refuse it before
    // the blob path is opened.
    let prefixStat;
    try {
      prefixStat = lstatSync(prefix);
    } catch {
      issue(f.path, "missing");
      continue;
    }
    if (!prefixStat.isDirectory()) {
      issue(f.path, "unsafe");
      continue;
    }
    let st;
    try {
      st = lstatSync(blob);
    } catch {
      issue(f.path, "missing");
      continue;
    }
    if (!st.isFile()) {
      issue(f.path, "unsafe");
      continue;
    }
    if (st.size !== f.size) {
      issue(f.path, "corrupt");
      continue;
    }
    if (st.size > SNAPSHOT_CONFIG.maxBytes || total + st.size > SNAPSHOT_CONFIG.maxBytes) {
      issue(f.path, "too-large");
      continue;
    }
    let real: string;
    try {
      real = realpathSync(blob);
    } catch {
      issue(f.path, "unreadable");
      continue;
    }
    if (!within(real, blobsReal)) {
      issue(f.path, "unsafe");
      continue;
    }
    // Re-check the opened descriptor rather than the path: a swap between lstat and read must not
    // let a symlink or a larger file be hashed as the captured content. O_NOFOLLOW refuses a final
    // symlink; the fstat identity check catches a different regular file.
    let problem: SnapshotBlobIssue["reason"] | null = null;
    let bytes: Buffer | null = null;
    let fd: number;
    try {
      fd = openSync(blob, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch {
      issue(f.path, "unreadable");
      continue;
    }
    try {
      const before = fstatSync(fd);
      if (!before.isFile() || before.dev !== st.dev || before.ino !== st.ino) problem = "corrupt";
      else if (before.size !== f.size) problem = "corrupt";
      else if (before.size > SNAPSHOT_CONFIG.maxBytes || total + before.size > SNAPSHOT_CONFIG.maxBytes) problem = "too-large";
      else {
        const buffer = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < buffer.length) {
          const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        const after = fstatSync(fd);
        if (offset !== buffer.length || after.size !== before.size || after.ino !== before.ino || after.mtimeMs !== before.mtimeMs) problem = "corrupt";
        else if (sha256(buffer) !== hash) problem = "corrupt";
        else bytes = buffer;
      }
    } catch {
      problem = "unreadable";
    } finally {
      closeSync(fd);
    }
    if (problem) {
      issue(f.path, problem);
      continue;
    }
    total += bytes!.length;
    check.bytes = total;
    check.ok++;
  }
  return check;
}

export function snapshotRef(manifest: SnapshotManifest, changes: SnapshotChanges | null = null): SnapshotRef {
  return {
    id: manifest.id,
    taskId: manifest.taskId,
    runId: manifest.runId,
    cwd: manifest.cwd,
    createdAt: manifest.createdAt,
    complete: manifest.complete,
    files: manifest.files.length,
    dirs: manifest.dirs.length,
    bytes: manifest.bytes,
    excluded: manifest.excluded.length,
    skipped: manifest.skipped.length,
    changes,
  };
}

/** Reads a manifest, validating every path and identity it is about to expose. */
export function readSnapshot(taskId: string, runId: string, opts: { dir?: string } = {}): SnapshotManifest {
  const root = resolve(opts.dir ?? SNAPSHOT_DIR);
  const dir = snapshotDirFor(root, taskId, runId);
  const file = join(dir, "manifest.json");
  let stat;
  try {
    stat = statSync(file);
  } catch {
    throw new SnapshotError("the snapshot manifest is missing");
  }
  if (!stat.isFile()) throw new SnapshotError("the snapshot manifest is not a regular file");
  if (stat.size > SNAPSHOT_CONFIG.maxManifestBytes) throw new SnapshotError("the snapshot manifest is too large");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new SnapshotError("the snapshot manifest cannot be read");
  }
  const m = raw as Partial<SnapshotManifest>;
  if (!m || m.version !== 1 || m.taskId !== taskId || m.runId !== runId || m.id !== `${taskId}-${runId}`) throw new SnapshotError("the snapshot manifest does not match this run");
  if (typeof m.cwd !== "string" || !isAbsolute(m.cwd) || m.cwd.includes("\0") || typeof m.createdAt !== "number" || !Number.isFinite(m.createdAt)) throw new SnapshotError("the snapshot manifest is malformed");
  if (typeof m.complete !== "boolean" || typeof m.bytes !== "number" || !Number.isFinite(m.bytes) || m.bytes < 0) throw new SnapshotError("the snapshot manifest is malformed");
  if (m.reason !== null && typeof m.reason !== "string") throw new SnapshotError("the snapshot manifest is malformed");
  if (!Array.isArray(m.files) || !Array.isArray(m.dirs) || !Array.isArray(m.skipped) || !Array.isArray(m.excluded)) throw new SnapshotError("the snapshot manifest is malformed");

  // A path has exactly one kind across files, directories, special paths and excluded folders. A
  // duplicate would make a later write target ambiguous (for example a file `a` and a file `a/b`).
  const kinds = new Map<string, "file" | "symlink" | "dir" | "special" | "excluded">();
  const claim = (path: unknown, kind: "file" | "symlink" | "dir" | "special" | "excluded"): string => {
    if (typeof path !== "string" || !safeSnapshotPath(path)) throw new SnapshotError("the snapshot manifest contains an unsafe path");
    if (kinds.has(path)) throw new SnapshotError("the snapshot manifest contains a duplicate path");
    kinds.set(path, kind);
    return path;
  };
  const sizes = new Map<string, number>();
  let fileBytes = 0;
  for (const f of m.files) {
    if (!f || (f.kind !== "file" && f.kind !== "symlink")) throw new SnapshotError("the snapshot manifest contains an unknown entry kind");
    claim(f.path, f.kind);
    if (typeof f.size !== "number" || !Number.isFinite(f.size) || f.size < 0) throw new SnapshotError("the snapshot manifest contains a bad size");
    if (typeof f.mode !== "number" || !Number.isInteger(f.mode) || f.mode < 0 || f.mode > 0o7777) throw new SnapshotError("the snapshot manifest contains a bad mode");
    if (f.kind === "file") {
      fileBytes += f.size;
      if (!HASH.test(f.hash ?? "")) throw new SnapshotError("the snapshot manifest contains a bad file entry");
      const known = sizes.get(f.hash!);
      if (known !== undefined && known !== f.size) throw new SnapshotError("the snapshot manifest assigns two sizes to one content hash");
      sizes.set(f.hash!, f.size);
    } else if (f.hash !== null || typeof f.target !== "string" || f.size !== Buffer.byteLength(f.target)) {
      throw new SnapshotError("the snapshot manifest contains a bad symlink entry");
    }
  }
  for (const d of m.dirs) claim(d, "dir");
  for (const s of m.skipped) {
    claim(s?.path, "special");
    if (typeof s?.reason !== "string") throw new SnapshotError("the snapshot manifest contains a bad skipped path");
  }
  for (const d of m.excluded) claim(d, "excluded");
  if (fileBytes !== m.bytes) throw new SnapshotError("the snapshot manifest has an inconsistent byte count");

  // Every path below the root must name a captured parent directory. This rejects a manifest that
  // would otherwise let a write follow a missing parent, an excluded folder or a file `a` as if it
  // were the directory for `a/b`.
  const dirs = new Set(m.dirs as string[]);
  const excluded = new Set(m.excluded as string[]);
  for (const path of kinds.keys()) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (!dirs.has(parent)) throw new SnapshotError("the snapshot manifest has a path without its parent directory");
      if (excluded.has(parent)) throw new SnapshotError("the snapshot manifest lists a path inside an excluded directory");
    }
  }
  return m as SnapshotManifest;
}

function changeDetail(old: SnapshotFile, current: SnapshotFile): SnapshotChangePath["detail"] | undefined {
  if (old.kind !== current.kind) return "type";
  if (old.kind === "symlink") return old.target === current.target ? undefined : "target";
  if (old.hash !== current.hash) return "content";
  if ((old.mode & 0o777) !== (current.mode & 0o777)) return "mode";
  return undefined;
}

/**
 * Re-scans the folder and reports additions, removals and changes relative to the manifest. This is
 * evidence, not attribution: the person or another process may have made the same changes. A scan
 * that cannot finish is marked incomplete instead of reporting a partial list as the whole truth.
 */
export function observeChanges(manifest: SnapshotManifest, opts: { limits?: Partial<SnapshotLimits>; now?: number; dir?: string; onScanStart?: () => void } = {}): SnapshotChanges {
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const observedAt = opts.now ?? Date.now();
  // Use the same physical root the capture used, so a store reached through a symlinked prefix is
  // still recognised and never compared as a new directory.
  const snapshotRoot = realish(resolve(opts.dir ?? SNAPSHOT_DIR));
  let current;
  try {
    current = scan({
      root: manifest.cwd,
      limits,
      deadline: Date.now() + limits.timeoutMs,
      readContents: true,
      snapshotRoot,
      onStart: opts.onScanStart,
    });
  } catch (err) {
    return { observedAt, complete: false, reason: (err as Error).message, added: 0, modified: 0, deleted: 0, paths: [], truncated: false };
  }
  type EntryKind = "file" | "symlink" | "dir" | "special";
  const oldFiles = new Map(manifest.files.map((f) => [f.path, f]));
  const newFiles = new Map(current.files.map((f) => [f.path, f]));
  const oldKinds = new Map<string, EntryKind>();
  const newKinds = new Map<string, EntryKind>();
  for (const f of manifest.files) oldKinds.set(f.path, f.kind);
  for (const d of manifest.dirs) oldKinds.set(d, "dir");
  for (const s of manifest.skipped) oldKinds.set(s.path, "special");
  for (const f of current.files) newKinds.set(f.path, f.kind);
  for (const d of current.dirs) newKinds.set(d, "dir");
  for (const s of current.skipped) newKinds.set(s.path, "special");
  const paths: SnapshotChangePath[] = [];
  let added = 0;
  let modified = 0;
  let deleted = 0;
  for (const path of new Set([...oldKinds.keys(), ...newKinds.keys()])) {
    const before = oldKinds.get(path);
    const after = newKinds.get(path);
    if (!before) {
      added++;
      paths.push({ path, kind: "added" });
      continue;
    }
    if (!after) {
      deleted++;
      paths.push({ path, kind: "deleted" });
      continue;
    }
    if (before !== after) {
      // file→directory, directory→symlink and similar replacements are one type change, not an
      // unrelated deletion plus addition at the same path.
      modified++;
      paths.push({ path, kind: "modified", detail: "type" });
      continue;
    }
    if (before === "file" || before === "symlink") {
      const detail = changeDetail(oldFiles.get(path)!, newFiles.get(path)!);
      if (detail) {
        modified++;
        paths.push({ path, kind: "modified", detail });
      }
    }
  }
  paths.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const truncated = paths.length > SNAPSHOT_CONFIG.maxChanges;
  if (truncated) paths.length = SNAPSHOT_CONFIG.maxChanges;
  const specials = manifest.skipped.length + current.skipped.length;
  const reason = specials ? `some paths were not regular files, symlinks or directories at capture or rescan and were not compared (${specials})` : null;
  return {
    observedAt,
    complete: reason === null,
    reason,
    added,
    modified,
    deleted,
    paths,
    truncated,
  };
}

export type SnapshotFileView = Omit<SnapshotFile, "hash" | "mtimeMs">;

export interface SnapshotDetail {
  id: string;
  taskId: string;
  runId: string;
  cwd: string;
  createdAt: number;
  complete: boolean;
  bytes: number;
  files: SnapshotFileView[];
  filesTruncated: boolean;
  dirs: string[];
  dirsTruncated: boolean;
  skipped: SnapshotSkipped[];
  excluded: string[];
  pathsTruncated: boolean;
}

/** A bounded view for the API: hashes and blob locations stay internal. */
export function snapshotDetail(taskId: string, runId: string, opts: { dir?: string } = {}): SnapshotDetail {
  const manifest = readSnapshot(taskId, runId, opts);
  const limit = SNAPSHOT_CONFIG.maxDetailPaths;
  return {
    id: manifest.id,
    taskId: manifest.taskId,
    runId: manifest.runId,
    cwd: manifest.cwd,
    createdAt: manifest.createdAt,
    complete: manifest.complete,
    bytes: manifest.bytes,
    files: manifest.files.slice(0, limit).map((f) => (f.kind === "symlink" ? { path: f.path, kind: f.kind, size: f.size, mode: f.mode, target: f.target } : { path: f.path, kind: f.kind, size: f.size, mode: f.mode })),
    filesTruncated: manifest.files.length > limit,
    dirs: manifest.dirs.slice(0, limit),
    dirsTruncated: manifest.dirs.length > limit,
    skipped: manifest.skipped.slice(0, 100),
    excluded: manifest.excluded.slice(0, 100),
    pathsTruncated: manifest.skipped.length > 100 || manifest.excluded.length > 100,
  };
}
