import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSnapshotCwd,
  captureSnapshot,
  observeChanges,
  readSnapshot,
  safeSnapshotPath,
  scanFolder,
  snapshotDetail,
  SnapshotError,
} from "../src/engine/snapshot";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const base = mkdtempSync(join(tmpdir(), "vicbot-snapshot-"));
  roots.push(base);
  const project = join(base, "project");
  const store = join(base, "store");
  mkdirSync(project);
  mkdirSync(store);
  return { base, project, store, task: { id: "t_snapshot", cwd: project } };
}

function blobs(store: string): string[] {
  const root = join(store, "blobs");
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) walk(join(dir, ent.name));
      else if (!ent.name.startsWith(".") && !ent.name.endsWith(".tmp")) out.push(ent.name);
    }
  };
  walk(root);
  return out;
}

test.skipIf(process.platform === "win32")("captures regular files, empty directories, modes and symlinks without following them", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  mkdirSync(join(project, "src"));
  mkdirSync(join(project, "empty"));
  writeFileSync(join(project, "src", "b.ts"), "two");
  writeFileSync(join(project, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  chmodSync(join(project, "run.sh"), 0o755);
  writeFileSync(join(project, "a b.txt"), "space");
  writeFileSync(join(project, "é.txt"), "unicode");
  symlinkSync("src/b.ts", join(project, "link.ts"));
  mkdirSync(join(project, ".git"));
  writeFileSync(join(project, ".git", "config"), "secret");
  mkdirSync(join(project, "node_modules"));
  writeFileSync(join(project, "node_modules", "dep.js"), "dep");
  mkdirSync(join(project, ".vicbot"));
  writeFileSync(join(project, ".vicbot", "verdict.json"), "control");

  const captured = captureSnapshot(task, "r_one", { dir: store, now: 1234 });
  expect(captured.ref).toMatchObject({ taskId: "t_snapshot", runId: "r_one", createdAt: 1234, files: 6, dirs: 2, complete: true, changes: null });
  expect(captured.ref.excluded).toBe(3);
  const manifest = readSnapshot("t_snapshot", "r_one", { dir: store });
  expect(manifest.files.map((f) => f.path)).toEqual(["a b.txt", "a.txt", "link.ts", "run.sh", "src/b.ts", "é.txt"]);
  expect(manifest.dirs).toEqual(["empty", "src"]);
  expect(manifest.excluded).toEqual([".git", ".vicbot", "node_modules"]);
  expect(manifest.files.find((f) => f.path === "link.ts")).toMatchObject({ kind: "symlink", target: "src/b.ts", hash: null, mode: 0 });
  expect(manifest.files.find((f) => f.path === "run.sh")!.mode).toBe(0o755);
  expect(manifest.files.find((f) => f.path === "a.txt")!.hash).toMatch(/^[a-f0-9]{64}$/);
  expect(manifest.bytes).toBe(3 + 5 + 7 + 10 + 3);
  expect(blobs(store).length).toBe(5);
  // The symlink is a link, not the bytes of its target; no content crossed the link.
  expect(manifest.files.some((f) => f.path === "link.ts" && f.size === 8)).toBe(true);
  const detail = snapshotDetail("t_snapshot", "r_one", { dir: store });
  expect(JSON.stringify(detail)).not.toContain(manifest.files.find((f) => f.path === "a.txt")!.hash!);
  expect(detail.files.find((f) => f.path === "a.txt")).not.toHaveProperty("hash");
  expect(detail.files.find((f) => f.path === "a.txt")).not.toHaveProperty("mtimeMs");
});

test("content-addressed storage dedupes unchanged files across captures", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "same");
  captureSnapshot(task, "r_one", { dir: store });
  expect(blobs(store)).toHaveLength(1);
  writeFileSync(join(project, "copy.txt"), "same");
  writeFileSync(join(project, "other.txt"), "different");
  captureSnapshot(task, "r_two", { dir: store });
  expect(blobs(store)).toHaveLength(2);
});

test("an empty folder is a valid capture", () => {
  const { store, task } = workspace();
  const captured = captureSnapshot(task, "r_empty", { dir: store });
  expect(captured.ref).toMatchObject({ files: 0, dirs: 0, bytes: 0, complete: true });
  expect(readSnapshot(task.id, "r_empty", { dir: store }).files).toEqual([]);
});

test("limits fail the capture instead of publishing a partial manifest", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "1234567890");
  writeFileSync(join(project, "b.txt"), "1234567890");
  expect(() => captureSnapshot(task, "r_bytes", { dir: store, limits: { maxBytes: 15 } })).toThrow(SnapshotError);
  expect(() => captureSnapshot(task, "r_file", { dir: store, limits: { maxFileBytes: 5 } })).toThrow(/per-file limit/);
  expect(() => captureSnapshot(task, "r_files", { dir: store, limits: { maxFiles: 1 } })).toThrow(/more than 1 files/);
  mkdirSync(join(project, "a", "b"), { recursive: true });
  expect(() => captureSnapshot(task, "r_depth", { dir: store, limits: { maxDepth: 1 } })).toThrow(/deeper than 1/);
  for (const run of ["r_bytes", "r_file", "r_files", "r_depth"]) expect(existsSync(join(store, task.id, run))).toBe(false);
  expect(readdirSync(join(store, ".tmp"))).toEqual([]);
});

test.skipIf(process.platform === "win32")("an unreadable file fails the capture rather than silently omitting it", () => {
  const { project, store, task } = workspace();
  const path = join(project, "secret.txt");
  writeFileSync(path, "x");
  chmodSync(path, 0o000);
  if (process.getuid?.() === 0) return;
  try {
    expect(() => captureSnapshot(task, "r_unreadable", { dir: store })).toThrow(/cannot open secret\.txt/);
  } finally {
    chmodSync(path, 0o600);
  }
});

test.skipIf(process.platform === "win32")("special files are named and skipped, never opened", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  expect(Bun.spawnSync(["mkfifo", join(project, "pipe")]).exitCode).toBe(0);
  const captured = captureSnapshot(task, "r_fifo", { dir: store });
  expect(captured.ref.skipped).toBe(1);
  expect(captured.manifest.skipped).toEqual([{ path: "pipe", reason: "not a regular file or symlink" }]);
  const changes = observeChanges(captured.manifest);
  expect(changes.complete).toBe(false);
  expect(changes.reason).toContain("not regular files");
  rmSync(join(project, "pipe"));
  const removed = observeChanges(captured.manifest);
  expect(removed.deleted).toBe(1);
  expect(removed.paths).toContainEqual({ path: "pipe", kind: "deleted" });
  expect(removed.complete).toBe(false);
});

test.skipIf(process.platform === "win32")("the change list reports added, deleted, content, mode and symlink-target changes", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "keep.txt"), "same");
  mkdirSync(join(project, "empty-dir"));
  writeFileSync(join(project, "edit.txt"), "before");
  writeFileSync(join(project, "gone.txt"), "bye");
  writeFileSync(join(project, "mode.txt"), "mode");
  chmodSync(join(project, "mode.txt"), 0o644);
  writeFileSync(join(project, "target-a.txt"), "a");
  writeFileSync(join(project, "target-b.txt"), "b");
  symlinkSync("target-a.txt", join(project, "link"));
  const { manifest } = captureSnapshot(task, "r_changes", { dir: store, now: 1 });
  writeFileSync(join(project, "edit.txt"), "after");
  rmSync(join(project, "gone.txt"));
  writeFileSync(join(project, "new.txt"), "new");
  rmdirSync(join(project, "empty-dir"));
  mkdirSync(join(project, "new-dir"));
  chmodSync(join(project, "mode.txt"), 0o600);
  rmSync(join(project, "link"));
  symlinkSync("target-b.txt", join(project, "link"));
  const changes = observeChanges(manifest, { now: 2 });
  expect(changes).toMatchObject({ observedAt: 2, complete: true, reason: null, added: 2, modified: 3, deleted: 2, truncated: false });
  expect(changes.paths).toContainEqual({ path: "edit.txt", kind: "modified", detail: "content" });
  expect(changes.paths).toContainEqual({ path: "empty-dir", kind: "deleted" });
  expect(changes.paths).toContainEqual({ path: "new-dir", kind: "added" });
  expect(changes.paths).toContainEqual({ path: "gone.txt", kind: "deleted" });
  expect(changes.paths).toContainEqual({ path: "new.txt", kind: "added" });
  expect(changes.paths).toContainEqual({ path: "mode.txt", kind: "modified", detail: "mode" });
  expect(changes.paths).toContainEqual({ path: "link", kind: "modified", detail: "target" });
});

test("a scan that cannot finish is reported incomplete, not as an empty change list", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  const { manifest } = captureSnapshot(task, "r_big", { dir: store });
  writeFileSync(join(project, "huge.txt"), "x".repeat(40));
  const changes = observeChanges(manifest, { limits: { maxFileBytes: 10 } });
  expect(changes.complete).toBe(false);
  expect(changes.reason).toContain("per-file limit");
  expect(changes.added + changes.modified + changes.deleted).toBe(0);
  expect(changes.paths).toEqual([]);
});

test("a capped change list keeps true counts and says it is truncated", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "seed.txt"), "x");
  const { manifest } = captureSnapshot(task, "r_many", { dir: store });
  for (let i = 0; i < 201; i++) writeFileSync(join(project, `new-${String(i).padStart(3, "0")}.txt`), String(i));
  const changes = observeChanges(manifest);
  expect(changes.added).toBe(201);
  expect(changes.truncated).toBe(true);
  expect(changes.paths).toHaveLength(200);
});

test("unsafe paths, wrong identities and missing manifests are refused", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_safe", { dir: store });
  const path = join(store, task.id, "r_safe", "manifest.json");
  const good = JSON.parse(readFileSync(path, "utf8"));
  const bad = structuredClone(good);
  bad.files[0].path = "../escape.txt";
  writeFileSync(path, JSON.stringify(bad));
  expect(() => readSnapshot(task.id, "r_safe", { dir: store })).toThrow(/unsafe path/);
  writeFileSync(path, JSON.stringify({ ...good, runId: "r_other" }));
  expect(() => readSnapshot(task.id, "r_safe", { dir: store })).toThrow(/does not match/);
  writeFileSync(path, JSON.stringify({ ...good, id: "some-other-run" }));
  expect(() => readSnapshot(task.id, "r_safe", { dir: store })).toThrow(/does not match/);
  writeFileSync(path, JSON.stringify({ ...good, complete: "yes" }));
  expect(() => readSnapshot(task.id, "r_safe", { dir: store })).toThrow(/malformed/);
  writeFileSync(path, JSON.stringify({ ...good, files: [{ ...good.files[0], path: 7 }] }));
  expect(() => readSnapshot(task.id, "r_safe", { dir: store })).toThrow(/unsafe path/);
  rmSync(path);
  expect(() => readSnapshot(task.id, "r_safe", { dir: store })).toThrow(/missing/);
  expect(() => readSnapshot("../x", "r_safe", { dir: store })).toThrow(/invalid task id/);
});

test("manifests with duplicate, parentless or inconsistent paths are refused", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "src", "b.txt"), "two");
  captureSnapshot(task, "r_shape", { dir: store });
  const path = join(store, task.id, "r_shape", "manifest.json");
  const good = JSON.parse(readFileSync(path, "utf8"));
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value));

  write({ ...good, dirs: [...good.dirs, good.files[0].path] });
  expect(() => readSnapshot(task.id, "r_shape", { dir: store })).toThrow(/duplicate path/);

  const missingParent = structuredClone(good);
  missingParent.files[0].path = "missing/child.txt";
  write(missingParent);
  expect(() => readSnapshot(task.id, "r_shape", { dir: store })).toThrow(/parent directory/);

  const ancestor = structuredClone(good);
  ancestor.files.push({ ...ancestor.files[0], path: `${ancestor.files[0].path}/child` });
  ancestor.bytes += ancestor.files[0].size;
  write(ancestor);
  expect(() => readSnapshot(task.id, "r_shape", { dir: store })).toThrow(/parent directory/);

  const hashSizes = structuredClone(good);
  hashSizes.files.push({ ...hashSizes.files[0], path: "copy.txt", size: hashSizes.files[0].size + 1 });
  write(hashSizes);
  expect(() => readSnapshot(task.id, "r_shape", { dir: store })).toThrow(/two sizes/);

  write({ ...good, bytes: good.bytes + 1 });
  expect(() => readSnapshot(task.id, "r_shape", { dir: store })).toThrow(/byte count/);

  write({ ...good, cwd: "relative/project" });
  expect(() => readSnapshot(task.id, "r_shape", { dir: store })).toThrow(/malformed/);
});

test("safe paths reject traversal, absolute paths and null bytes", () => {
  for (const path of ["a.txt", "dir/a.txt", "a b/é.txt", ".env"]) expect(safeSnapshotPath(path)).toBe(true);
  for (const path of ["", ".", "..", "../x", "a/../b", "/etc/passwd", "C:/x", "a\0b", "a//b"]) expect(safeSnapshotPath(path)).toBe(false);
});

test("a read-only folder scan detects a change between its two passes", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  expect(() =>
    scanFolder(task.cwd, {
      dir: store,
      onScanned: () => writeFileSync(join(project, "a.txt"), "two"),
    }),
  ).toThrow(/changed content/);
});

test("the home folder, filesystem root and folders containing the snapshot store are refused", () => {
  const { base, project, store, task } = workspace();
  expect(() => assertSnapshotCwd(homedir(), store)).toThrow(/home folder/);
  expect(() => assertSnapshotCwd("/", store)).toThrow(/filesystem root/);
  expect(() => assertSnapshotCwd(base, store)).toThrow(/snapshot store/);
  expect(() => assertSnapshotCwd(store, store)).toThrow(/snapshot store/);
  mkdirSync(join(store, "blobs"));
  expect(() => assertSnapshotCwd(join(store, "blobs"), store)).toThrow(/snapshot store/);
  expect(assertSnapshotCwd(task.cwd, store)).toContain("project");
  expect(project).toContain("project");
});

test("a capture cannot silently replace an existing snapshot for the same run", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_same", { dir: store });
  writeFileSync(join(project, "a.txt"), "two");
  expect(() => captureSnapshot(task, "r_same", { dir: store })).toThrow(/already exists/);
  expect(readSnapshot(task.id, "r_same", { dir: store }).files[0]!.hash).not.toBeNull();
});

test.skipIf(process.platform === "win32")("a path that changes type is one modification, not an unrelated add and delete", () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "thing"), "file");
  mkdirSync(join(project, "old-dir"));
  const { manifest } = captureSnapshot(task, "r_types", { dir: store });
  rmSync(join(project, "thing"));
  mkdirSync(join(project, "thing"));
  rmdirSync(join(project, "old-dir"));
  writeFileSync(join(project, "old-dir"), "now a file");
  const changes = observeChanges(manifest);
  expect(changes).toMatchObject({ added: 0, modified: 2, deleted: 0, complete: true });
  expect(changes.paths).toContainEqual({ path: "thing", kind: "modified", detail: "type" });
  expect(changes.paths).toContainEqual({ path: "old-dir", kind: "modified", detail: "type" });
});
