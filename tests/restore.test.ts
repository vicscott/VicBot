import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSnapshot, readSnapshot, SnapshotError } from "../src/engine/snapshot";
import { previewRestore, RestoreBusyError } from "../src/engine/restore";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const base = mkdtempSync(join(tmpdir(), "vicbot-restore-"));
  roots.push(base);
  const project = join(base, "project");
  const store = join(base, "store");
  mkdirSync(project);
  mkdirSync(store);
  return { base, project, store, task: { id: "t_restore", cwd: project } };
}

function blobPath(store: string, hash: string): string {
  return join(store, "blobs", hash.slice(0, 2), hash);
}

async function waitForFile(path: string): Promise<void> {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${path}`);
}

test("plans writes, deletes, new and removed directories without touching the folder", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "src", "b.txt"), "two");
  mkdirSync(join(project, "empty"));
  captureSnapshot(task, "r_one", { dir: store });

  writeFileSync(join(project, "a.txt"), "ONE!");
  unlinkSync(join(project, "src", "b.txt"));
  writeFileSync(join(project, "new.txt"), "new");
  mkdirSync(join(project, "newdir"));
  writeFileSync(join(project, "newdir", "c.txt"), "c");
  rmSync(join(project, "empty"), { recursive: true });

  const preview = await previewRestore(task, "r_one", { dir: store, now: 42 });
  expect(preview.complete).toBe(true);
  expect(preview.blockers).toEqual([]);
  expect(preview.actions).toEqual({ write: 2, delete: 2, mkdir: 1, rmdir: 1, keep: 0, unchanged: 1 });
  expect(preview.paths).toEqual([
    { path: "a.txt", action: "write", kind: "file" },
    { path: "empty", action: "mkdir", kind: "dir" },
    { path: "new.txt", action: "delete", kind: "file" },
    { path: "newdir", action: "rmdir", kind: "dir" },
    { path: "newdir/c.txt", action: "delete", kind: "file" },
    { path: "src/b.txt", action: "write", kind: "file" },
  ]);
  expect(preview.blobs).toMatchObject({ checked: 2, ok: 2, issueCount: 0 });
  expect(preview.observedAt).toBe(42);
  expect(preview.note).toContain("Nothing in the working folder was changed");

  // The preview is read-only: every edit above is still present.
  expect(readFileSync(join(project, "a.txt"), "utf8")).toBe("ONE!");
  expect(readFileSync(join(project, "new.txt"), "utf8")).toBe("new");
  expect(readFileSync(join(project, "newdir", "c.txt"), "utf8")).toBe("c");
  expect(existsSync(join(project, "src", "b.txt"))).toBe(false);
  expect(existsSync(join(project, "empty"))).toBe(false);
});

test("plans type replacements, mode changes and symlink retargets", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a"), "file");
  mkdirSync(join(project, "b"));
  writeFileSync(join(project, "b", "c"), "c");
  writeFileSync(join(project, "mode.sh"), "#!/bin/sh\n", { mode: 0o644 });
  symlinkSync("a", join(project, "link"));
  captureSnapshot(task, "r_one", { dir: store });

  unlinkSync(join(project, "a"));
  mkdirSync(join(project, "a"));
  writeFileSync(join(project, "a", "inside"), "inside");
  rmSync(join(project, "b"), { recursive: true });
  writeFileSync(join(project, "b"), "now a file");
  chmodSync(join(project, "mode.sh"), 0o755);
  unlinkSync(join(project, "link"));
  symlinkSync("b", join(project, "link"));

  const preview = await previewRestore(task, "r_one", { dir: store });
  expect(preview.complete).toBe(true);
  const at = (path: string) => preview.paths.find((p) => p.path === path);
  expect(at("a")).toEqual({ path: "a", action: "write", kind: "file" });
  expect(at("a/inside")).toEqual({ path: "a/inside", action: "delete", kind: "file" });
  expect(preview.paths.filter((p) => p.path === "a" && p.action === "rmdir")).toHaveLength(1);
  expect(at("b")).toEqual({ path: "b", action: "mkdir", kind: "dir" });
  expect(preview.paths.filter((p) => p.path === "b" && p.action === "delete")).toHaveLength(1);
  expect(at("b/c")).toEqual({ path: "b/c", action: "write", kind: "file" });
  expect(at("mode.sh")).toEqual({ path: "mode.sh", action: "write", kind: "file" });
  expect(at("link")).toEqual({ path: "link", action: "write", kind: "symlink" });
  expect(preview.blobs).toMatchObject({ checked: 3, ok: 3 });
});

test("keeps extra directories that contain excluded content and never touches it", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });

  mkdirSync(join(project, "new"));
  mkdirSync(join(project, "new", "node_modules"));
  writeFileSync(join(project, "new", "node_modules", "dep.js"), "dep");
  writeFileSync(join(project, "new", "visible.txt"), "visible");
  mkdirSync(join(project, ".git"));
  writeFileSync(join(project, ".git", "config"), "secret");

  const preview = await previewRestore(task, "r_one", { dir: store });
  expect(preview.complete).toBe(true);
  expect(preview.paths).toContainEqual({ path: "new", action: "keep", kind: "dir" });
  expect(preview.paths).toContainEqual({ path: "new/visible.txt", action: "delete", kind: "file" });
  expect(preview.paths.some((p) => p.path.includes("node_modules") || p.path.includes(".git"))).toBe(false);
  expect(readFileSync(join(project, "new", "node_modules", "dep.js"), "utf8")).toBe("dep");
  expect(readFileSync(join(project, ".git", "config"), "utf8")).toBe("secret");
});

test("a captured file cannot replace a directory that holds excluded content", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a"), "file");
  captureSnapshot(task, "r_one", { dir: store });

  unlinkSync(join(project, "a"));
  mkdirSync(join(project, "a"));
  mkdirSync(join(project, "a", "node_modules"));
  writeFileSync(join(project, "a", "node_modules", "dep"), "dep");

  const preview = await previewRestore(task, "r_one", { dir: store });
  expect(preview.complete).toBe(false);
  expect(preview.blockers.some((b) => b.kind === "conflict" && b.message.includes("excluded content"))).toBe(true);
  expect(preview.paths).toContainEqual({ path: "a", action: "write", kind: "file" });
});

test("an incomplete capture is reported as a blocker, not a plan", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });
  const file = join(store, task.id, "r_one", "manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.complete = false;
  manifest.reason = "a path changed while it was being captured";
  writeFileSync(file, JSON.stringify(manifest));

  const preview = await previewRestore(task, "r_one", { dir: store });
  expect(preview.complete).toBe(false);
  expect(preview.blockers[0]).toMatchObject({ kind: "capture" });
  expect(preview.blockers[0]!.message).toContain("incomplete");
  expect(preview.actions).toEqual({ write: 0, delete: 0, mkdir: 0, rmdir: 0, keep: 0, unchanged: 0 });
  expect(preview.paths).toEqual([]);
});

test("a moved or missing working folder is refused", async () => {
  const { base, project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });

  const moved = join(base, "moved");
  renameSync(project, moved);
  const missing = await previewRestore(task, "r_one", { dir: store });
  expect(missing.complete).toBe(false);
  expect(missing.blockers[0]).toMatchObject({ kind: "cwd" });

  const elsewhere = await previewRestore({ id: task.id, cwd: moved }, "r_one", { dir: store });
  expect(elsewhere.complete).toBe(false);
  expect(elsewhere.blockers[0]!.message).toContain("moved");
});

test("missing, corrupt and symlinked blobs block a plan that needs them", async () => {
  const { base, project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });
  const manifest = readSnapshot(task.id, "r_one", { dir: store });
  const file = manifest.files.find((f) => f.path === "a.txt")!;
  const blob = blobPath(store, file.hash!);
  writeFileSync(join(project, "a.txt"), "ONE!");

  const original = readFileSync(blob);
  try {
    unlinkSync(blob);
    const missing = await previewRestore(task, "r_one", { dir: store });
    expect(missing.complete).toBe(false);
    expect(missing.blockers.some((b) => b.kind === "blob")).toBe(true);
    expect(missing.blobs.issueCount).toBe(1);
    expect(missing.blobs.issues[0]).toMatchObject({ path: "a.txt", reason: "missing" });

    writeFileSync(blob, Buffer.from("bad"));
    const corrupt = await previewRestore(task, "r_one", { dir: store });
    expect(corrupt.complete).toBe(false);
    expect(corrupt.blobs.issues[0]).toMatchObject({ path: "a.txt", reason: "corrupt" });

    unlinkSync(blob);
    const outside = join(base, "outside");
    writeFileSync(outside, original);
    symlinkSync(outside, blob);
    const linked = await previewRestore(task, "r_one", { dir: store });
    expect(linked.complete).toBe(false);
    expect(linked.blobs.issues[0]).toMatchObject({ path: "a.txt", reason: "unsafe" });
  } finally {
    try {
      unlinkSync(blob);
    } catch {}
    writeFileSync(blob, original);
  }
});

test("a symlinked blob prefix directory is refused", async () => {
  const { base, project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });
  const manifest = readSnapshot(task.id, "r_one", { dir: store });
  const hash = manifest.files[0]!.hash!;
  writeFileSync(join(project, "a.txt"), "ONE!");
  const prefix = join(store, "blobs", hash.slice(0, 2));
  const moved = join(base, "moved-prefix");
  renameSync(prefix, moved);
  symlinkSync(moved, prefix);
  const preview = await previewRestore(task, "r_one", { dir: store });
  expect(preview.complete).toBe(false);
  expect(preview.blockers.some((b) => b.kind === "blob")).toBe(true);
  expect(preview.blobs.issues[0]).toMatchObject({ path: "a.txt", reason: "unsafe" });
});

test("unneeded blobs are not verified and a missing one does not block an unchanged file", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });
  const manifest = readSnapshot(task.id, "r_one", { dir: store });
  unlinkSync(blobPath(store, manifest.files[0]!.hash!));

  const preview = await previewRestore(task, "r_one", { dir: store });
  expect(preview.complete).toBe(true);
  expect(preview.blobs).toMatchObject({ checked: 0, ok: 0, issueCount: 0 });
  expect(preview.actions.unchanged).toBe(1);
});

test("the path list is bounded while the counts cover the whole plan", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });
  for (let i = 0; i < 10; i++) writeFileSync(join(project, `new-${i}.txt`), String(i));

  const preview = await previewRestore(task, "r_one", { dir: store, maxChanges: 3 });
  expect(preview.truncated).toBe(true);
  expect(preview.paths).toHaveLength(3);
  expect(preview.actions.delete).toBe(10);
  expect(preview.complete).toBe(true);
});

test.skipIf(process.platform === "win32")("a special file in the current folder blocks the plan", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });
  const made = Bun.spawnSync(["mkfifo", join(project, "pipe")]);
  if (made.exitCode !== 0) return; // mkfifo is unavailable; the unit scan already covers special files.
  const preview = await previewRestore(task, "r_one", { dir: store });
  expect(preview.complete).toBe(false);
  expect(preview.blockers[0]).toMatchObject({ kind: "special" });
  expect(preview.paths).toEqual([]);
});

test("a current folder beyond the scan bounds is a blocker, not a partial plan", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });
  writeFileSync(join(project, "b.txt"), "two");
  writeFileSync(join(project, "c.txt"), "three");
  const preview = await previewRestore(task, "r_one", { dir: store, limits: { maxFiles: 2 } });
  expect(preview.complete).toBe(false);
  expect(preview.blockers[0]).toMatchObject({ kind: "scan" });
  expect(preview.actions).toEqual({ write: 0, delete: 0, mkdir: 0, rmdir: 0, keep: 0, unchanged: 0 });
});

test("concurrent previews are bounded and a disconnect stops its scan", async () => {
  const { base, project, store, task } = workspace();
  writeFileSync(join(project, "a.txt"), "one");
  captureSnapshot(task, "r_one", { dir: store });

  const firstBarrier = join(base, "first");
  const secondBarrier = join(base, "second");
  const first = previewRestore(task, "r_one", { dir: store, testBarrier: firstBarrier });
  const second = previewRestore(task, "r_one", { dir: store, testBarrier: secondBarrier });
  await waitForFile(`${firstBarrier}.started`);
  await waitForFile(`${secondBarrier}.started`);
  await expect(previewRestore(task, "r_one", { dir: store })).rejects.toBeInstanceOf(RestoreBusyError);
  writeFileSync(`${firstBarrier}.release`, "");
  writeFileSync(`${secondBarrier}.release`, "");
  await Promise.all([first, second]);

  const abortBarrier = join(base, "abort");
  const controller = new AbortController();
  const aborted = previewRestore(task, "r_one", { dir: store, testBarrier: abortBarrier, signal: controller.signal });
  await waitForFile(`${abortBarrier}.started`);
  controller.abort();
  await expect(aborted).rejects.toThrow(/stopped|abort/i);
  writeFileSync(`${abortBarrier}.release`, "");

  // Both slots must be free after the abort. A slot leaked by the rejected preview would make one
  // of these two fail with RestoreBusyError even though nothing is running.
  const one = join(base, "reslot-one");
  const two = join(base, "reslot-two");
  const firstAgain = previewRestore(task, "r_one", { dir: store, testBarrier: one });
  const secondAgain = previewRestore(task, "r_one", { dir: store, testBarrier: two });
  await waitForFile(`${one}.started`);
  await waitForFile(`${two}.started`);
  writeFileSync(`${one}.release`, "");
  writeFileSync(`${two}.release`, "");
  await Promise.all([firstAgain, secondAgain]);
});

test("a missing manifest is an error, not an empty plan", async () => {
  const { store, task } = workspace();
  await expect(previewRestore(task, "r_missing", { dir: store })).rejects.toBeInstanceOf(SnapshotError);
});
