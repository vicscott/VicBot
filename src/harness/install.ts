import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { USER_HARNESS_DIR } from "../config";
import { parseManifest } from "./manifest";
import { builtInIds, isPathToken } from "./registry";
import type { Manifest } from "./types";

/**
 * Installs and removes third-party harness plugins in the per-user directory. Nothing here runs
 * plugin code: the manifest is validated, relative command paths are checked, and the tree is
 * copied atomically. Conformance is `vic harness check`, and loading is a daemon reload.
 */

/** A plugin is a small program and its files, not a vendored application tree. */
const MAX_FILES = 1000;
const MAX_BYTES = 100 * 1024 * 1024;
/** A manifest is metadata; refuse to read a file that cannot plausibly be one. */
const MAX_MANIFEST_BYTES = 1024 * 1024;
const SKIP = new Set([".git", ".DS_Store"]);
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

function fail(message: string): never {
  throw new Error(message);
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** True for a path the kernel would resolve through a `..` segment, which resolve() would hide. */
function hasParentSegment(path: string): boolean {
  return path.split(/[\\/]+/).includes("..");
}

/** Resolves symlinks in the longest existing prefix, so `/var` and `/private/var` compare equal. */
function canonical(path: string): string {
  let head = resolve(path);
  const rest: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) break;
    rest.unshift(basename(head));
    head = parent;
  }
  try {
    return join(realpathSync(head), ...rest);
  } catch {
    return join(head, ...rest);
  }
}

/** Keep owner access, drop setuid/setgid/sticky and group/other write. */
function safeMode(mode: number): number {
  return (mode & 0o777) & ~0o022;
}

const CLAIM_PREFIX = ".claim-";

/** The sidecar that marks an in-progress folder publication at `<dir>/<id>`. */
function claimFile(dir: string, id: string): string {
  return join(dir, `${CLAIM_PREFIX}${id}`);
}

/** True only when the claim's recorded owner is dead (or a malformed claim is old). */
function claimIsStale(path: string): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const text = readManifest(path, "the install claim").text.trim();
    const pid = Number.parseInt(text, 10);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (killErr) {
        return (killErr as NodeJS.ErrnoException).code === "ESRCH";
      }
    }
    return Date.now() - stat.mtimeMs > 60 * 60 * 1000;
  } catch {
    return false;
  }
}

/** A crashed publish leaves an empty destination directory plus a dead-owner claim. */
function pendingInstallClaim(dir: string, id: string, destination: string): boolean {
  if (!claimIsStale(claimFile(dir, id))) return false;
  try {
    const stat = lstatSync(destination);
    return !stat.isSymbolicLink() && stat.isDirectory() && readdirSync(destination).length === 0;
  } catch {
    return false;
  }
}

/** lstat-based existence: a dangling symlink still occupies the name. */
function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads a manifest through an opened descriptor with a bounded buffer. The type and size decision
 * belongs to the object actually opened, so swapping the path for a FIFO, symlink or larger file
 * after an lstat cannot block the preview, escape the folder, or exceed the cap.
 */
function readManifest(path: string, label: string): { text: string; hash: string } {
  // Classify before opening: where O_NOFOLLOW/O_NONBLOCK are unavailable (Windows), a blocking
  // open on a FIFO or device would otherwise never reach the post-open checks.
  let pre;
  try {
    pre = lstatSync(path);
  } catch {
    fail(`${label} does not exist`);
  }
  if (pre.isSymbolicLink()) fail(`${label} is a symlink; copy the real file instead`);
  if (!pre.isFile()) fail(`${label} is not a regular file`);
  if (pre.size > MAX_MANIFEST_BYTES) fail(`${label} is larger than ${MAX_MANIFEST_BYTES / 1024} KiB`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") fail(`${label} is a symlink; copy the real file instead`);
    throw err;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) fail(`${label} is not a regular file`);
    if (opened.size > MAX_MANIFEST_BYTES) fail(`${label} is larger than ${MAX_MANIFEST_BYTES / 1024} KiB`);
    // The opened object must still be what the path names. This is the Windows backstop where
    // O_NOFOLLOW is unavailable, and it also rejects a swap to another regular file.
    let named;
    try {
      named = lstatSync(path);
    } catch {
      fail(`${label} changed while it was being read; try again`);
    }
    if (named.isSymbolicLink() || named.dev !== opened.dev || named.ino !== opened.ino) {
      fail(`${label} changed while it was being read; try again`);
    }
    const buffer = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    // A file that grows after fstat is caught by the extra byte.
    if (offset > MAX_MANIFEST_BYTES) fail(`${label} is larger than ${MAX_MANIFEST_BYTES / 1024} KiB`);
    const bytes = buffer.subarray(0, offset);
    return { text: bytes.toString("utf8"), hash: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    closeSync(fd);
  }
}

/** Hashes one regular file through a checked descriptor; used to re-verify the source after a copy. */
function hashRegular(path: string): string {
  const changed = `the plugin folder changed while it was being copied; try again`;
  let pre;
  try {
    pre = lstatSync(path);
  } catch {
    fail(changed);
  }
  if (pre.isSymbolicLink() || !pre.isFile()) fail(changed);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") fail(changed);
    throw err;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) fail(changed);
    let named;
    try {
      named = lstatSync(path);
    } catch {
      fail(changed);
    }
    if (named.isSymbolicLink() || named.dev !== opened.dev || named.ino !== opened.ino) fail(changed);
    const hasher = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let remaining = opened.size;
    while (remaining > 0) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (n === 0) fail(changed);
      hasher.update(buffer.subarray(0, n));
      remaining -= n;
    }
    // A file that grows after fstat must not be hashed as if it were unchanged.
    const extra = Buffer.allocUnsafe(1);
    if (readSync(fd, extra, 0, 1, null) > 0) fail(changed);
    return hasher.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function walk(source: string): { files: number; bytes: number; problem: string | null } {
  let files = 0;
  let bytes = 0;
  const stack = [source];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) return { files, bytes, problem: `contains a symlink (${full}); copy the real files instead` };
      if (stat.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!stat.isFile()) return { files, bytes, problem: `contains a special file (${full})` };
      files += 1;
      bytes += stat.size;
      if (files > MAX_FILES) return { files, bytes, problem: `has more than ${MAX_FILES} files` };
      if (bytes > MAX_BYTES) return { files, bytes, problem: `is larger than ${MAX_BYTES / (1024 * 1024)} MiB` };
    }
  }
  return { files, bytes, problem: null };
}

/**
 * The on-disk entry (if any) that the copy would skip between the plugin folder and a command
 * target. Compares against the names readdir actually returns, so a case-variant token such as
 * `.GIT/hooks/run.sh` still finds the real `.git` on a case-insensitive filesystem, while a path
 * whose `..` resolves the skip away is allowed.
 */
function skippedSegment(sourcePath: string, target: string): string | null {
  const from = resolve(sourcePath);
  const rel = relative(from, resolve(target));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  let current = from;
  for (const part of rel.split(sep)) {
    let names: string[];
    try {
      names = readdirSync(current);
    } catch {
      return null;
    }
    const actual = names.includes(part) ? part : names.find((name) => name.toLowerCase() === part.toLowerCase());
    if (!actual) return null;
    if (SKIP.has(actual)) return actual;
    current = join(current, actual);
  }
  return null;
}

/** Reads an installed manifest defensively; null means "not a harness this id owns". */
function manifestAt(path: string): Manifest | null {
  try {
    return parseManifest(JSON.parse(readManifest(path, "the manifest").text));
  } catch {
    return null;
  }
}

/** A folder counts as this id's install only when it is a real directory whose own manifest names the id. */
function installedFolder(path: string, id: string): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  } catch {
    return false;
  }
  return manifestAt(join(path, "harness.json"))?.id === id;
}

export interface InstallPlan {
  kind: "folder" | "manifest";
  source: string;
  manifestPath: string;
  /** SHA-256 of the manifest bytes this plan validated; the staged copy must match. */
  manifestHash: string;
  id: string;
  name: string;
  destination: string;
  /** The other install form for this id: `<dir>/<id>.json` for a folder, `<dir>/<id>` for a manifest. */
  otherPath: string;
  files: number;
  bytes: number;
  /** A plugin with this id is already installed at the destination. */
  existing: boolean;
  /** Anything non-empty blocks installation. */
  problems: string[];
  warnings: string[];
}

function emptyPlan(source: string, problems: string[]): InstallPlan {
  return { kind: "folder", source, manifestPath: "", manifestHash: "", id: "", name: "", destination: "", otherPath: "", files: 0, bytes: 0, existing: false, problems, warnings: [] };
}

/** Validates a folder or manifest without touching the user directory. */
export function planHarnessInstall(source: string, opts: { dir?: string } = {}): InstallPlan {
  const dir = opts.dir ?? USER_HARNESS_DIR;
  const sourcePath = resolve(source);
  if (hasParentSegment(dir)) return emptyPlan(sourcePath, ["the harness directory may not contain a '..' segment; pass a plain path"]);
  let stat;
  try {
    stat = lstatSync(sourcePath);
  } catch {
    return emptyPlan(sourcePath, [`${sourcePath} does not exist`]);
  }
  if (stat.isSymbolicLink()) return emptyPlan(sourcePath, ["the source is a symlink; point at the real folder or file"]);
  let kind: InstallPlan["kind"];
  let manifestPath: string;
  if (stat.isDirectory()) {
    kind = "folder";
    manifestPath = join(sourcePath, "harness.json");
    // Require the exact entry name: on a case-insensitive filesystem a lowercase open would
    // otherwise read Harness.json and the copy (keyed by its real name) could not be bound.
    let names: string[];
    try {
      names = readdirSync(sourcePath);
    } catch (err) {
      return emptyPlan(sourcePath, [`could not read the plugin folder: ${(err as Error).message}`]);
    }
    if (!names.includes("harness.json")) return emptyPlan(sourcePath, [`no harness.json in ${sourcePath}`]);
  } else if (stat.isFile() && sourcePath.endsWith(".json")) {
    kind = "manifest";
    manifestPath = sourcePath;
  } else {
    return emptyPlan(sourcePath, ["the source must be a plugin folder or a .json manifest"]);
  }

  const problems: string[] = [];
  const warnings: string[] = [];
  let manifest: Manifest;
  let manifestHash: string;
  try {
    const read = readManifest(manifestPath, kind === "folder" ? "harness.json" : "the manifest");
    manifestHash = read.hash;
    manifest = parseManifest(JSON.parse(read.text));
  } catch (err) {
    return emptyPlan(sourcePath, [(err as Error).message]);
  }
  if (manifest.entry.kind !== "stdio") {
    problems.push("third-party harnesses must use a stdio entry; in-process modules are first-party only");
  }
  if (builtInIds().includes(manifest.id)) problems.push(`"${manifest.id}" is a built-in harness id; choose another id`);
  if (manifest.test) warnings.push("this manifest is marked test-only; it loads only when named in VICBOT_HARNESSES");

  let files = 1;
  let bytes = stat.size;
  if (kind === "folder") {
    let scan;
    try {
      scan = walk(sourcePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return emptyPlan(sourcePath, [code === "ENOENT" ? "the plugin folder changed while it was being read; try again" : `could not read the plugin folder: ${(err as Error).message}`]);
    }
    files = scan.files;
    bytes = scan.bytes;
    if (scan.problem) problems.push(scan.problem);
    for (const token of manifest.entry.cmd) {
      if (isAbsolute(token)) {
        // Absolute PATH binaries are allowed, but one that names a file in the source folder would
        // run from the checkout, not the installed copy, and break when the checkout moves.
        if (inside(canonical(sourcePath), canonical(resolve(token)))) problems.push(`entry command "${token}" points inside the plugin folder; use a relative path so the installed copy is used`);
        continue;
      }
      if (!isPathToken(token)) continue;
      const target = resolve(sourcePath, token);
      if (inside(sourcePath, target)) {
        const skipped = skippedSegment(sourcePath, target);
        if (skipped) {
          problems.push(`entry command "${token}" is inside a path the installer skips (${skipped})`);
          continue;
        }
      }
      if (!inside(sourcePath, target)) problems.push(`entry command "${token}" points outside the plugin folder; make the plugin self-contained`);
      else if (!existsSync(target)) problems.push(`entry command "${token}" is not in the plugin folder`);
    }
    // Staging happens under `dir`; if `dir` is inside the plugin, copyTree would copy its own
    // staging directory into itself until the path length runs out.
    if (inside(canonical(sourcePath), canonical(dir))) {
      problems.push(`the harness directory ${dir} is inside the plugin folder ${sourcePath}; point VICBOT_HOME outside the plugin`);
    }
  } else {
    for (const token of manifest.entry.cmd) {
      if (isPathToken(token)) problems.push(`a single-file manifest cannot carry the relative command "${token}"; install the plugin folder instead`);
    }
  }

  const destination = kind === "folder" ? join(dir, manifest.id) : join(dir, `${manifest.id}.json`);
  const otherPath = kind === "folder" ? join(dir, `${manifest.id}.json`) : join(dir, manifest.id);
  const existing = kind === "folder" ? installedFolder(destination, manifest.id) : manifestAt(destination)?.id === manifest.id;
  // Any entry in the other form blocks the install, including a symlink or unreadable manifest:
  // otherwise add could create both forms and remove would then refuse the pair.
  const otherProblem = otherFormProblem(kind, otherPath, manifest.id);
  if (otherProblem) problems.push(otherProblem);
  if (entryExists(destination) && !existing && !(kind === "folder" && pendingInstallClaim(dir, manifest.id, destination))) {
    problems.push(`${destination} exists but is not an installed harness; move it aside`);
  }
  return {
    kind,
    source: sourcePath,
    manifestPath,
    manifestHash,
    id: manifest.id,
    name: manifest.name,
    destination,
    otherPath,
    files,
    bytes,
    existing,
    problems,
    warnings,
  };
}

/** "installed" is this id's own copy in the other form; "entry" is anyone else's entry with that name. */
function otherFormState(kind: InstallPlan["kind"], otherPath: string, id: string): "absent" | "installed" | "entry" {
  if (kind === "folder") {
    if (manifestAt(otherPath)?.id === id) return "installed";
    return entryExists(otherPath) ? "entry" : "absent";
  }
  if (installedFolder(otherPath, id)) return "installed";
  // Any entry under the folder name blocks the flat form, not only a manifest: a bare directory,
  // file or symlink would otherwise remain beside the flat install with no CLI way to clear it.
  return entryExists(otherPath) ? "entry" : "absent";
}

/** Why the other form blocks this install, with an action the tool can actually perform. */
function otherFormProblem(kind: InstallPlan["kind"], otherPath: string, id: string): string | null {
  const state = otherFormState(kind, otherPath, id);
  if (state === "installed") return `${id} is already installed as ${otherPath}; remove that copy first`;
  if (state === "entry") return `${otherPath} already exists; move it aside before installing ${id}`;
  return null;
}

/** "installed" means the destination is a plugin this id owns; "foreign" must never be replaced. */
function destinationState(destination: string, kind: InstallPlan["kind"], id: string): "absent" | "installed" | "foreign" {
  let stat;
  try {
    stat = lstatSync(destination);
  } catch {
    return "absent";
  }
  // Every source-side check refuses symlinks; the destination entry is no exception.
  if (stat.isSymbolicLink()) return "foreign";
  if (kind === "folder" ? !stat.isDirectory() : !stat.isFile()) return "foreign";
  const ours = kind === "folder" ? installedFolder(destination, id) : manifestAt(destination)?.id === id;
  if (!ours && kind === "folder" && pendingInstallClaim(dirname(destination), id, destination)) return "absent";
  return ours ? "installed" : "foreign";
}

function foreign(destination: string): never {
  fail(`${destination} exists but is not an installed harness; move it aside`);
}

interface CopyBudget {
  files: number;
  bytes: number;
  /** Relative path → SHA-256 of the bytes copied; re-checked against the source before publishing. */
  manifest: Map<string, string>;
}

/**
 * Copies one regular file through descriptors, so a path swapped for a symlink after the lstat
 * cannot redirect the read. O_NOFOLLOW refuses a symlink; O_NONBLOCK keeps a swapped FIFO from
 * blocking, and fstat then rejects it as a special file. Where O_NOFOLLOW is unavailable (Windows),
 * the dev/ino comparison below is the backstop.
 */
function copyRegular(from: string, to: string): { size: number; hash: string } {
  let src: number;
  try {
    src = openSync(from, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") fail(`refusing to copy a symlink: ${from}`);
    throw err;
  }
  try {
    const opened = fstatSync(src);
    if (!opened.isFile()) fail(`refusing to copy a special file: ${from}`);
    let named;
    try {
      named = lstatSync(from);
    } catch {
      fail(`refusing to copy ${from}: it changed while it was being copied`);
    }
    if (named.isSymbolicLink() || named.dev !== opened.dev || named.ino !== opened.ino) {
      fail(`refusing to copy ${from}: it changed while it was being copied`);
    }
    const dst = openSync(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    const hasher = createHash("sha256");
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      // Bound the read to the size the descriptor reported: a file that grows while being copied
      // must fail, not stream without limit past the install cap.
      let remaining = opened.size;
      while (remaining > 0) {
        const n = readSync(src, buffer, 0, Math.min(buffer.length, remaining), null);
        if (n === 0) fail(`refusing to copy ${from}: it changed while it was being copied`);
        hasher.update(buffer.subarray(0, n));
        writeAll(dst, buffer, n, to);
        remaining -= n;
      }
      const extra = Buffer.allocUnsafe(1);
      if (readSync(src, extra, 0, 1, null) > 0) fail(`refusing to copy ${from}: it changed while it was being copied`);
      fchmodSync(dst, safeMode(opened.mode));
    } finally {
      closeSync(dst);
    }
    return { size: opened.size, hash: hasher.digest("hex") };
  } finally {
    closeSync(src);
  }
}

/** write(2) may write fewer bytes than asked; a short write must never be recorded as a full copy. */
function writeAll(fd: number, buffer: Buffer, length: number, to: string): void {
  let offset = 0;
  while (offset < length) {
    const n = writeSync(fd, buffer, offset, length - offset);
    if (n <= 0) fail(`could not write ${to}`);
    offset += n;
  }
}

function copyTree(source: string, dest: string, budget: CopyBudget, rel = ""): void {
  const before = lstatSync(source);
  if (before.isSymbolicLink()) fail(`refusing to copy a symlink: ${source}`);
  if (!before.isDirectory()) fail(`refusing to copy a special file: ${source}`);
  const mode = safeMode(before.mode) | 0o700;
  // The staging parent already exists and is private; a pre-existing entry here is never legitimate.
  mkdirSync(dest, { mode });
  chmodSync(dest, mode);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const from = join(source, entry.name);
    const to = join(dest, entry.name);
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    const stat = lstatSync(from);
    if (stat.isSymbolicLink()) fail(`refusing to copy a symlink: ${from}`);
    if (stat.isDirectory()) copyTree(from, to, budget, path);
    else if (stat.isFile()) {
      if (budget.bytes + stat.size > MAX_BYTES) fail(`the plugin is larger than ${MAX_BYTES / (1024 * 1024)} MiB`);
      budget.files += 1;
      const copied = copyRegular(from, to);
      budget.bytes += copied.size;
      budget.manifest.set(path, copied.hash);
      if (budget.files > MAX_FILES) fail(`the plugin has more than ${MAX_FILES} files`);
      if (budget.bytes > MAX_BYTES) fail(`the plugin is larger than ${MAX_BYTES / (1024 * 1024)} MiB`);
    } else fail(`refusing to copy a special file: ${from}`);
  }
  // A directory swapped for a symlink after the first lstat would redirect readdir; detect a swap
  // that persists across the read. verifySource() re-hashes the tree before publishing.
  let after;
  try {
    after = lstatSync(source);
  } catch {
    fail(`the plugin folder changed while it was being copied; try again`);
  }
  if (after.isSymbolicLink() || !after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) {
    fail(`the plugin folder changed while it was being copied; try again`);
  }
}

/**
 * Re-walks the source after the copy and compares every file hash with the bytes actually staged.
 * This is the practical backstop for the lstat→readdir directory-swap race that a path-based copy
 * cannot close without openat: an escaped read shows up as a file the source no longer has, or a
 * file whose bytes no longer agree.
 */
function verifySource(source: string, copied: Map<string, string>): void {
  const seen = new Set<string>();
  const stack: { dir: string; rel: string }[] = [{ dir: source, rel: "" }];
  while (stack.length) {
    const { dir, rel } = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) fail(`the plugin folder changed while it was being copied; try again`);
      if (stat.isDirectory()) {
        stack.push({ dir: full, rel: path });
        continue;
      }
      if (!stat.isFile() || seen.has(path)) fail(`the plugin folder changed while it was being copied; try again`);
      seen.add(path);
      if (copied.get(path) !== hashRegular(full)) fail(`the plugin folder changed while it was being copied; try again`);
    }
  }
  if (seen.size !== copied.size) fail(`the plugin folder changed while it was being copied; try again`);
}

/** Puts an archived target back without replacing an entry that appeared at its original name. */
function restoreMoved(archived: string, original: string): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(archived);
  } catch {
    return false;
  }
  try {
    if (stat.isFile()) {
      linkSync(archived, original);
      unlinkSync(archived);
      return true;
    }
    if (!stat.isDirectory()) return false;
    if (process.platform === "win32") {
      if (entryExists(original)) return false;
      renameSync(archived, original);
      return true;
    }
    mkdirSync(original, { mode: 0o700 });
    let claim: Stats;
    try {
      claim = lstatSync(original);
    } catch {
      return false;
    }
    try {
      renameSync(archived, original);
      return true;
    } catch (err) {
      try {
        const now = lstatSync(original);
        if (now.dev === claim.dev && now.ino === claim.ino) rmdirSync(original);
      } catch {
        // Preserve the original failure.
      }
      throw err;
    }
  } catch {
    return false;
  }
}

/**
 * Publishes a staged plugin where nothing existed. A flat manifest is hard-linked into place, which
 * fails instead of overwriting if the name appeared; a folder re-checks and renames (Windows cannot
 * atomically replace a directory, so the check is immediately before the rename).
 */
function publishNew(plan: InstallPlan, temp: string): void {
  if (plan.kind === "manifest") {
    let staged: Stats;
    try {
      staged = lstatSync(temp);
    } catch {
      fail("the staged manifest disappeared before it could be published; nothing was installed");
    }
    try {
      linkSync(temp, plan.destination);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") fail(`${plan.destination} appeared while installing; nothing was installed; try again`);
      // A placeholder fallback would have to check the name and then rename over it; a foreign
      // entry appearing in that gap would be silently replaced. Refuse instead: an atomic install
      // needs hard links.
      fail(`${plan.destination} could not be published atomically (${(err as Error).message}); the harness directory must support hard links; nothing was installed`);
    }
    // A link that returns is not proof the name exists: verify the destination names the staged
    // inode before deleting the staging copy (and, on a force replace, the previous copy).
    let published: Stats;
    try {
      published = lstatSync(plan.destination);
    } catch {
      fail(`${plan.destination} did not appear after linking; nothing was installed`);
    }
    if (published.isSymbolicLink() || !published.isFile() || published.dev !== staged.dev || published.ino !== staged.ino) {
      fail(`${plan.destination} changed while it was being published; nothing was installed; try again`);
    }
    unlinkSync(temp);
    return;
  }
  if (process.platform === "win32") {
    // Windows cannot atomically replace a directory; keep the check immediately before the rename.
    if (entryExists(plan.destination)) fail(`${plan.destination} appeared while installing; nothing was installed; try again`);
    try {
      renameSync(temp, plan.destination);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR" || code === "EEXIST" || code === "ENOTEMPTY" || code === "EISDIR") {
        fail(`${plan.destination} appeared while installing; nothing was installed; try again`);
      }
      throw err;
    }
    return;
  }
  // POSIX: record a sidecar claim, then claim the name with an exclusive mkdir and rename over our
  // own empty directory. A writer that creates an empty directory in the check→rename gap can no
  // longer have it replaced, and a crash between the mkdir and the rename leaves a recoverable
  // state instead of a directory that both add and remove refuse.
  const claimPath = claimFile(dirname(plan.destination), plan.id);
  if (entryExists(claimPath)) {
    let recoverable = false;
    if (claimIsStale(claimPath)) {
      try {
        const stat = lstatSync(plan.destination);
        if (!stat.isSymbolicLink() && stat.isDirectory() && readdirSync(plan.destination).length === 0) {
          rmdirSync(plan.destination);
          recoverable = true;
        } else if (installedFolder(plan.destination, plan.id)) {
          // The claimed publish completed; only the sidecar was left behind.
          recoverable = true;
        }
      } catch (err) {
        // A stale claim with no destination has nothing left to preserve: the previous owner died
        // before creating the directory (or a force replace moved the old copy aside first).
        if ((err as NodeJS.ErrnoException).code === "ENOENT") recoverable = true;
      }
    }
    if (!recoverable) fail(`a previous install of ${plan.id} may still be running; inspect ${claimPath} and ${plan.destination}`);
    try {
      unlinkSync(claimPath);
    } catch {
      // The exclusive create below reports a live claim if it cannot be cleared.
    }
  }
  let claimFd: number;
  try {
    claimFd = openSync(claimPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") fail(`${plan.destination} has an install claim from another process; try again`);
    throw err;
  }
  try {
    writeSync(claimFd, `${process.pid}\n`);
  } finally {
    closeSync(claimFd);
  }
  try {
    let claim: Stats | null = null;
    try {
      mkdirSync(plan.destination, { mode: 0o700 });
      claim = lstatSync(plan.destination);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOTEMPTY") {
        fail(`${plan.destination} appeared while installing; nothing was installed; try again`);
      }
      throw err;
    }
    try {
      renameSync(temp, plan.destination);
    } catch (err) {
      try {
        const now = lstatSync(plan.destination);
        if (claim && now.dev === claim.dev && now.ino === claim.ino) rmdirSync(plan.destination);
      } catch {
        // Preserve the original error.
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR" || code === "EEXIST" || code === "ENOTEMPTY" || code === "EISDIR") {
        fail(`${plan.destination} appeared while installing; nothing was installed; try again`);
      }
      throw err;
    }
  } finally {
    try {
      unlinkSync(claimPath);
    } catch {
      // A leftover claim whose owner is dead is recovered by the next publish.
    }
  }
}

export interface InstallResult {
  id: string;
  destination: string;
  replaced: boolean;
  files: number;
  bytes: number;
  warnings: string[];
}

/**
 * Copies the plugin into place through an exclusively created staging directory, so a failed copy
 * never leaves a half-written folder, a killed copy cannot shadow the installed plugin, and a
 * planted symlink or directory cannot capture the copy. `--force` moves the previous copy into the
 * staging directory and restores it if the swap fails.
 */
export interface InstallOptions {
  dir?: string;
  force?: boolean;
  /** @internal test seam, called after the destination check and before the move */
  __beforeReplace?: () => void;
  /** @internal test seam, called after the backup move and before the staged copy is published */
  __beforePublish?: () => void;
}

/**
 * Serializes installs and removals in one harness directory. The lock is a dot-prefixed file, so
 * the scanner ignores it. A lock left by a dead process is reclaimed; a live one fails the second
 * operation instead of letting two publications race.
 */
function withHarnessLock<T>(dir: string, fn: () => T): T {
  const path = join(dir, ".lock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = `${process.pid}:${randomUUID()}`;
    let fd: number;
    try {
      fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let inspected: Stats | null = null;
      let pid = Number.NaN;
      let stale = false;
      let staleText = "";
      try {
        inspected = lstatSync(path);
      } catch (readErr) {
        // A vanished lock is safe to retry; any other stat failure may hide a live owner, so fail
        // closed instead of treating it as stale.
        if ((readErr as NodeJS.ErrnoException).code === "ENOENT") continue;
        fail(`another harness install or removal may be in progress in ${dir}, but its lock could not be inspected; try again`);
      }
      if (!inspected || inspected.isSymbolicLink() || !inspected.isFile()) {
        fail(`${path} exists but is not a lock file; move it aside`);
      }
      try {
        // The bounded, type-checked reader refuses a FIFO, device, symlink or oversized file before
        // it can block; a failed read may hide a live owner, so it fails closed.
        staleText = readManifest(path, "the lock").text.trim();
        pid = Number.parseInt(staleText, 10);
      } catch (readErr) {
        fail(`another harness install or removal may be in progress in ${dir}, but its lock could not be inspected; try again`);
      }
      if (inspected) {
        if (Number.isInteger(pid) && pid > 0) {
          // A live owner is never stale, however long it runs.
          try {
            process.kill(pid, 0);
          } catch (killErr) {
            stale = (killErr as NodeJS.ErrnoException).code === "ESRCH";
          }
        } else {
          // An owner that has not written its pid yet is young, not stale. Only an old malformed
          // lock is reclaimed.
          stale = Date.now() - inspected.mtimeMs > 60 * 60 * 1000;
        }
      }
      if (!stale || !inspected) fail(`another harness install or removal is in progress in ${dir}; try again`);
      // Reclaim by renaming the lock to a private name first. rename(2) is atomic, so only one
      // waiter can take it; the moved object is then compared with the one inspected. An unlink
      // after a separate lstat could delete a fresh lock created by another reclaimer.
      const reclaim = `${path}.reclaim-${randomUUID()}`;
      try {
        renameSync(path, reclaim);
      } catch {
        // Another waiter took it, or it vanished; the next attempt sees the current state.
        continue;
      }
      let moved: Stats | null = null;
      let movedText = "";
      try {
        moved = lstatSync(reclaim);
        movedText = readManifest(reclaim, "the lock").text.trim();
      } catch {
        moved = null;
      }
      const same = moved && moved.dev === inspected.dev && moved.ino === inspected.ino && movedText === staleText;
      if (same) {
        try {
          unlinkSync(reclaim);
        } catch {
          // A leftover .lock.reclaim-* is dot-prefixed and ignored; never fail the retry on cleanup.
        }
        continue;
      }
      // We moved a lock that is not the stale one we inspected. Put it back without replacing any
      // newer owner; link(2) fails instead of overwriting, unlike rename(2).
      if (entryExists(path)) {
        fail(`another harness install or removal is in progress in ${dir}; inspect ${reclaim} if a lock was displaced`);
      }
      try {
        linkSync(reclaim, path);
        unlinkSync(reclaim);
      } catch {
        fail(`another harness install or removal is in progress in ${dir}; inspect ${reclaim} if a lock was displaced`);
      }
      fail(`another harness install or removal is in progress in ${dir}; try again`);
    }
    const created = fstatSync(fd);
    try {
      writeSync(fd, `${token}\n`);
    } finally {
      closeSync(fd);
    }
    try {
      return fn();
    } finally {
      // Release only our own lock: if another process replaced it, removing the path would open
      // the directory to a third concurrent operation while the new owner is still running.
      try {
        const now = lstatSync(path);
        if (now.dev === created.dev && now.ino === created.ino && readManifest(path, "the lock").text.trim() === token) unlinkSync(path);
      } catch {
        // Leave a lock we do not own; a dead owner's lock is reclaimed by the next operation.
      }
    }
  }
  fail(`could not lock ${dir}; another harness install or removal is in progress`);
}

export function installHarness(source: string, opts: InstallOptions = {}): InstallResult {
  const dir = opts.dir ?? USER_HARNESS_DIR;
  // Preview before creating anything: a plan that is already invalid (a harness directory inside
  // the plugin, a bad id, an oversized tree) must not leave a lock directory behind.
  const preview = planHarnessInstall(source, { dir });
  if (preview.problems.length) fail(preview.problems.join("; "));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return withHarnessLock(dir, () => installLocked(source, opts, dir));
}

function installLocked(source: string, opts: InstallOptions, dir: string): InstallResult {
  const plan = planHarnessInstall(source, { dir });
  if (plan.problems.length) fail(plan.problems.join("; "));
  const before = destinationState(plan.destination, plan.kind, plan.id);
  if (before === "foreign") foreign(plan.destination);
  if (before === "installed" && !opts.force) fail(`${plan.id} is already installed at ${plan.destination}; pass --force to replace it`);
  const other = otherFormProblem(plan.kind, plan.otherPath, plan.id);
  if (other) fail(other);
  const staging = mkdtempSync(join(dir, ".install-"));
  const temp = join(staging, plan.kind === "folder" ? "plugin" : `${plan.id}.json`);
  const backup = join(staging, "previous");
  let keepStaging = false;
  // Restore through the same exclusive publication path as an install. A check-then-rename could
  // replace a foreign entry that appeared after the check; this returns false and keeps staging
  // when the name is not free or the restore itself fails.
  const restorePrevious = (): boolean => {
    if (entryExists(plan.destination)) {
      keepStaging = true;
      return false;
    }
    try {
      publishNew(plan, backup);
      return true;
    } catch {
      keepStaging = true;
      return false;
    }
  };
  try {
    try {
      if (plan.kind === "folder") {
        const copied = new Map<string, string>();
        copyTree(plan.source, temp, { files: 0, bytes: 0, manifest: copied });
        verifySource(plan.source, copied);
        if (copied.get("harness.json") !== plan.manifestHash) fail("the manifest changed between validation and copy; try again");
      } else {
        const copied = copyRegular(plan.manifestPath, temp);
        if (copied.hash !== plan.manifestHash) fail("the manifest changed between validation and copy; try again");
      }
    } catch (err) {
      // A source that vanishes mid-copy is a change, not an internal failure.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") fail("the plugin folder changed while it was being copied; try again");
      throw err;
    }
    // Re-check immediately before the swap: the destination may have appeared, vanished or changed.
    const current = destinationState(plan.destination, plan.kind, plan.id);
    if (current === "foreign") foreign(plan.destination);
    if (current === "installed" && !opts.force) fail(`${plan.id} is already installed at ${plan.destination}; pass --force to replace it`);
    const other = otherFormProblem(plan.kind, plan.otherPath, plan.id);
    if (other) fail(other);
    if (current === "installed") {
      opts.__beforeReplace?.();
      const appeared = otherFormProblem(plan.kind, plan.otherPath, plan.id);
      if (appeared) fail(appeared);
      let checked: Stats | null = null;
      try {
        checked = lstatSync(plan.destination);
      } catch {
        // It vanished after the check; publish exclusively. If anything reappears, publishNew refuses it.
      }
      if (checked) {
        // Never delete an object that was not the one checked. The moved object must match the
        // pre-rename lstat, and it is revalidated as this id's copy after the rename, so a foreign
        // object swapped in between the destination check and the move is restored, never deleted.
        renameSync(plan.destination, backup);
        let moved;
        try {
          moved = lstatSync(backup);
        } catch {
          // The stat failed, not necessarily the file. Restore the moved object before deciding;
          // never let the staging cleanup below delete the only remaining copy.
          const restored = restorePrevious();
          fail(restored ? `${plan.destination} disappeared while it was being replaced; nothing was installed` : `${plan.destination} could not be verified while it was being replaced; the previous copy is preserved at ${backup}`);
        }
        if (moved.dev !== checked.dev || moved.ino !== checked.ino || moved.isDirectory() !== checked.isDirectory()) {
          const restored = restorePrevious();
          fail(restored ? `${plan.destination} changed while it was being replaced; nothing was installed` : `${plan.destination} changed while it was being replaced; the moved object is preserved at ${backup}`);
        }
        const verified = plan.kind === "folder" ? installedFolder(backup, plan.id) : manifestAt(backup)?.id === plan.id;
        if (!verified) {
          const restored = restorePrevious();
          fail(restored ? `${plan.destination} changed while it was being replaced; nothing was installed` : `${plan.destination} changed while it was being replaced; the moved object is preserved at ${backup}`);
        }
        // The backup move left the name free. A concurrent installer is excluded by the lock, but
        // another writer may still create the other form; re-check and restore before publishing.
        const conflict = otherFormProblem(plan.kind, plan.otherPath, plan.id);
        if (conflict) {
          const restored = restorePrevious();
          fail(restored ? `${conflict}; nothing was installed` : `${conflict}; the previous copy is preserved at ${backup}`);
        }
        try {
          opts.__beforePublish?.();
        } catch (err) {
          // A throw at the seam must restore the copy the backup move displaced.
          if (!restorePrevious()) throw new Error(`${(err as Error).message}; the previous copy is preserved at ${backup}`);
          throw err;
        }
        const late = otherFormProblem(plan.kind, plan.otherPath, plan.id);
        if (late) {
          const restored = restorePrevious();
          fail(restored ? `${late}; nothing was installed` : `${late}; the previous copy is preserved at ${backup}`);
        }
        try {
          // Publish exclusively: a flat manifest is hard-linked into place and a folder claims the
          // name with mkdir, so a foreign entry that appears during the swap fails the install
          // instead of being silently replaced by rename(2).
          publishNew(plan, temp);
        } catch (err) {
          // Keep the displaced copy either way: if the name is free again it is restored, and if a
          // foreign entry is still there the staging directory is kept so the copy is not lost.
          if (!restorePrevious()) throw new Error(`${(err as Error).message}; the previous copy is preserved at ${backup}`);
          throw err;
        }
      } else {
        publishNew(plan, temp);
      }
    } else {
      publishNew(plan, temp);
    }
  } finally {
    if (!keepStaging) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        // A leftover .install-* is ignored by the scanner; never fail an install over cleanup.
      }
    }
  }
  return { id: plan.id, destination: plan.destination, replaced: plan.existing, files: plan.files, bytes: plan.bytes, warnings: plan.warnings };
}

export interface RemovalPlan {
  id: string;
  /** Installed folder and/or flat manifest that this id owns. */
  targets: string[];
  /** Entries with this name that this id does not own; removal leaves them untouched. */
  left: string[];
  /** Where removed copies are archived; never deleted. */
  archiveRoot: string;
}

/** Refuses built-ins and path-like ids; a folder only counts when its own manifest claims the id. */
export function planHarnessRemove(id: string, opts: { dir?: string } = {}): RemovalPlan {
  if (!ID.test(id)) fail(`"${id}" is not a valid harness id`);
  if (builtInIds().includes(id)) fail(`${id} is a built-in harness; it cannot be removed`);
  const dir = opts.dir ?? USER_HARNESS_DIR;
  const folder = join(dir, id);
  const flat = join(dir, `${id}.json`);
  const targets: string[] = [];
  const left: string[] = [];
  let folderProblem: string | null = null;
  let folderStat: Stats | null = null;
  try {
    folderStat = lstatSync(folder);
  } catch {
    folderStat = null;
  }
  if (folderStat?.isSymbolicLink()) {
    // Archiving a symlink would move only the link and leave the real plugin installed.
    left.push(folder);
  } else if (folderStat) {
    let manifestStat: Stats | null = null;
    let manifestError: NodeJS.ErrnoException | null = null;
    try {
      manifestStat = lstatSync(join(folder, "harness.json"));
    } catch (err) {
      manifestError = err as NodeJS.ErrnoException;
    }
    if (manifestStat) {
      // A corrupt folder stays archivable; a valid manifest naming another id means this is not ours.
      const parsed = manifestAt(join(folder, "harness.json"));
      if (parsed && parsed.id !== id) {
        folderProblem = `${folder} holds harness "${parsed.id}", not ${id}; move it aside`;
        left.push(folder);
      } else {
        targets.push(folder);
      }
    } else if (manifestError?.code === "EACCES" || manifestError?.code === "EPERM") {
      // An unsearchable folder gives no evidence of ownership; archiving it could move a foreign
      // directory that merely shares the id. Tell the user how to make it inspectable instead.
      folderProblem = `${folder} cannot be inspected; restore owner access (chmod u+rwx) or move it aside`;
      left.push(folder);
    } else {
      // A stray folder is not ours and is not evidence of an installation; leave it be.
      left.push(folder);
    }
  }
  let flatProblem: string | null = null;
  if (entryExists(flat)) {
    // A flat entry is only this harness when its manifest says so; otherwise it is someone's file.
    if (manifestAt(flat)?.id === id) targets.push(flat);
    else {
      flatProblem = `${flat} exists but is not a ${id} harness manifest; move it aside`;
      left.push(flat);
    }
  }
  if (!targets.length) {
    if (flatProblem) fail(flatProblem);
    if (folderProblem) fail(folderProblem);
    fail(`no user-installed harness "${id}" in ${dir}`);
  }
  return { id, targets, left, archiveRoot: join(dir, ".removed") };
}

export interface RemoveResult extends RemovalPlan {
  archiveTo: string;
  removed: string[];
}

export interface RemoveOptions {
  dir?: string;
  archiveRoot?: string;
  /** @internal test seam, called before each target is moved into the archive */
  __beforeMove?: (target: string) => void;
}

/** Moves the installed copy into the archive directory. Removal is never a delete. */
export function removeHarness(id: string, opts: RemoveOptions = {}): RemoveResult {
  const dir = opts.dir ?? USER_HARNESS_DIR;
  // Preview first: a refusal must not create the harness directory or a lock.
  planHarnessRemove(id, { dir });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return withHarnessLock(dir, () => removeLocked(id, opts, dir));
}

function removeLocked(id: string, opts: RemoveOptions, dir: string): RemoveResult {
  const plan = planHarnessRemove(id, { dir });
  // The plan is a preview, not a reservation. Capture each target's identity under the lock, then
  // re-check both the inode and the manifest immediately before the move: a swapped-in folder that
  // happens to contain a matching manifest is still not the object the plan accepted.
  const planned = new Map<string, Stats>();
  for (const target of plan.targets) {
    try {
      planned.set(target, lstatSync(target));
    } catch {
      // A target that vanished cannot be verified; the move loop refuses it.
    }
  }
  const stillOurs = (target: string): boolean => {
    const want = planned.get(target);
    if (!want) return false;
    let stat: Stats;
    try {
      stat = lstatSync(target);
    } catch {
      return false;
    }
    if (stat.isSymbolicLink() || stat.dev !== want.dev || stat.ino !== want.ino) return false;
    if (stat.isDirectory()) {
      let manifestStat: Stats | null = null;
      try {
        manifestStat = lstatSync(join(target, "harness.json"));
      } catch {
        return false;
      }
      if (!manifestStat) return false;
      const parsed = manifestAt(join(target, "harness.json"));
      return parsed === null || parsed.id === id;
    }
    return stat.isFile() && manifestAt(target)?.id === id;
  };
  const root = resolve(opts.archiveRoot ?? plan.archiveRoot);
  const dirCanonical = canonical(dir);
  const rootCanonical = canonical(root);
  // Never archive into something being removed, and never let the archive root be a plugin folder
  // or a symlink: a later --force replacement of that plugin would delete the archive.
  for (const target of plan.targets) {
    if (inside(canonical(target), rootCanonical)) {
      fail(`the archive directory ${root} is inside ${target}, which is being removed; choose another archive directory`);
    }
  }
  if (rootCanonical === dirCanonical) {
    fail(`the archive directory ${root} is the harness directory itself; choose another archive directory`);
  }
  if (inside(dirCanonical, rootCanonical)) {
    const rel = relative(dirCanonical, rootCanonical);
    if (rel.includes(sep) || !basename(rootCanonical).startsWith(".")) {
      fail(`the archive directory ${root} must be a dot-prefixed direct child of ${dir}; choose another archive directory`);
    }
  }
  if (entryExists(root)) {
    const stat = lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`${root} exists but is not a plain directory; move it aside`);
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const prepared = lstatSync(root);
  if (prepared.isSymbolicLink() || !prepared.isDirectory() || canonical(root) !== rootCanonical) {
    fail(`${root} changed while it was being prepared; nothing was removed`);
  }
  const stamp = Date.now();
  // Claim the archive with an exclusive mkdir: two concurrent removals must not share a directory,
  // because a failed removal's rollback would then delete the other one's archived copy.
  let archiveTo = join(root, `${stamp}-${id}`);
  for (let n = 1; ; n += 1) {
    try {
      mkdirSync(archiveTo, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      archiveTo = join(root, `${stamp}-${id}-${n}`);
    }
  }
  const claimed = lstatSync(archiveTo);
  if (claimed.isSymbolicLink() || !claimed.isDirectory() || canonical(archiveTo) !== join(rootCanonical, basename(archiveTo))) {
    try {
      rmdirSync(archiveTo);
    } catch {
      // Only an empty directory of ours is removable here; anything else is left for inspection.
    }
    fail(`${archiveTo} changed while it was being claimed; nothing was removed`);
  }
  const moved: { from: string; to: string }[] = [];
  try {
    for (const target of plan.targets) {
      opts.__beforeMove?.(target);
      if (!stillOurs(target)) throw new Error(`${target} changed while it was being removed; nothing was removed`);
      const to = join(archiveTo, basename(target));
      try {
        renameSync(target, to);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // Some filesystems refuse to rename a directory that denies its owner access. This is an
        // unreadable plugin this id owns (stillOurs accepted it), so restore owner access on the
        // copy being archived rather than stranding it.
        if (code !== "EACCES" && code !== "EPERM") throw err;
        chmodSync(target, 0o700);
        renameSync(target, to);
      }
      moved.push({ from: target, to });
    }
  } catch (err) {
    // Put back whatever already moved; a half-removed plugin is worse than a clear failure.
    let stranded = false;
    for (const m of moved.reverse()) {
      // Restore without replacing anything that appeared at the original name while this removal
      // was running; that entry is not ours to delete.
      if (!restoreMoved(m.to, m.from)) stranded = true;
    }
    // Only remove the archive directory when every moved target is back. Otherwise it is the
    // only remaining copy and must be preserved.
    if (!stranded) {
      try {
        rmSync(archiveTo, { recursive: true, force: true });
      } catch {
        stranded = true;
      }
    }
    if (stranded) throw new Error(`${(err as Error).message}; some files remain archived at ${archiveTo}`);
    throw err;
  }
  return { ...plan, archiveRoot: root, archiveTo, removed: moved.map((m) => m.from) };
}
