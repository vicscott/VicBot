import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSnapshotAsync, observeChangesAsync } from "../src/engine/snapshot-async";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const base = mkdtempSync(join(tmpdir(), "vicbot-snapshot-async-"));
  roots.push(base);
  const project = join(base, "project");
  const store = join(base, "store");
  mkdirSync(project);
  mkdirSync(store);
  return { base, project, store, task: { id: "t_async", cwd: project } };
}

async function waitForTrace(trace: string[], value: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (trace.includes(value)) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for trace ${value}`);
}

async function waitForFile(path: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${path}`);
}

test("a capture runs off the event loop, and an abort waits for the worker", async () => {
  const { base, project, store, task } = workspace();
  writeFileSync(join(project, "keep.txt"), "one");
  const barrier = join(base, "barrier");
  const trace: string[] = [];
  const first = captureSnapshotAsync(task, "r_async", { dir: store, testBarrier: barrier, testTrace: trace });
  await waitForFile(`${barrier}.started`);
  let ticked = false;
  setTimeout(() => {
    ticked = true;
  }, 5);
  // The worker is held inside the scan; the main thread is free to run this timer.
  await Bun.sleep(25);
  expect(ticked).toBe(true);
  writeFileSync(`${barrier}.release`, "go");
  const captured = await first;
  expect(trace).toEqual(["reply", "exit"]);
  expect(captured.ref.files).toBe(1);
  expect(readdirSync(join(store, task.id, "r_async"))).toContain("manifest.json");

  const barrier2 = join(base, "barrier2");
  const abort = new AbortController();
  const started = performance.now();
  const second = captureSnapshotAsync(task, "r_cancel", { dir: store, testBarrier: barrier2 }, abort.signal);
  await waitForFile(`${barrier2}.started`);
  abort.abort();
  await expect(second).rejects.toThrow(/stopped/);
  expect(performance.now() - started).toBeLessThan(2_000);
  expect(existsSync(join(store, task.id, "r_cancel"))).toBe(false);
  expect(readdirSync(join(store, ".tmp"))).toEqual([]);
});

test("a worker reports a scan limit and a rescan returns the observed change", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "keep.txt"), "one");
  const captured = await captureSnapshotAsync(task, "r_observe", { dir: store });
  writeFileSync(join(project, "new.txt"), "new");
  const changes = await observeChangesAsync(captured.manifest, { dir: store });
  expect(changes).toMatchObject({ complete: true, added: 1, modified: 0, deleted: 0 });
  expect(changes.paths).toContainEqual({ path: "new.txt", kind: "added" });

  const errorTrace: string[] = [];
  await expect(captureSnapshotAsync(task, "r_limited", { dir: store, limits: { maxFileBytes: 1 }, testTrace: errorTrace })).rejects.toThrow(/per-file limit/);
  // A reported scan error is not an abnormal exit: the worker closes its port and exits, and the
  // wrapper cleans up only after that observed exit.
  expect(errorTrace).toEqual(["reply", "exit", "cleanup"]);
});

test("an unexpected worker exit settles the caller and removes its exact staging", async () => {
  const { base, project, store, task } = workspace();
  writeFileSync(join(project, "keep.txt"), "one");
  const barrier = join(base, "crash-barrier");
  const trace: string[] = [];
  const pending = captureSnapshotAsync(task, "r_crash", { dir: store, testBarrier: barrier, testCrash: "during", testTrace: trace });
  // Attach a handler before waiting: the worker can exit while the test is polling for `.started`,
  // and Bun treats an unobserved rejection as a test failure even if it is observed a moment later.
  const failure = pending.then(
    () => null,
    (err: Error) => err,
  );
  await waitForFile(`${barrier}.started`);
  expect((await failure)?.message).toMatch(/exited unexpectedly/);
  // The worker created staging before the scan; the wrapper removes exactly that directory only
  // after the exit event has settled the promise.
  expect(trace).toEqual(["exit", "cleanup"]);
  expect(readdirSync(join(store, ".tmp"))).toEqual([]);
  expect(existsSync(join(store, task.id, "r_crash"))).toBe(false);
});

test("an abort after a reply can still terminate a worker that hangs during teardown", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "keep.txt"), "one");
  const trace: string[] = [];
  const abort = new AbortController();
  const pending = captureSnapshotAsync(task, "r_hang", {
    dir: store,
    limits: { maxFileBytes: 1 },
    testHangAfterReply: true,
    testTrace: trace,
  }, abort.signal);
  const failure = pending.then(
    () => null,
    (err: Error) => err,
  );
  await waitForTrace(trace, "reply");
  abort.abort();
  expect((await failure)?.message).toMatch(/per-file limit/);
  expect(trace).toEqual(["reply", "exit", "cleanup"]);
});

test("the exit watchdog terminates a worker that hangs after replying", async () => {
  const { project, store, task } = workspace();
  writeFileSync(join(project, "keep.txt"), "one");
  const trace: string[] = [];
  const pending = captureSnapshotAsync(task, "r_watchdog", {
    dir: store,
    limits: { maxFileBytes: 1 },
    testHangAfterReply: true,
    testTrace: trace,
  });
  const failure = pending.then(
    () => null,
    (err: Error) => err,
  );
  let settled = false;
  void pending.then(() => {
    settled = true;
  }, () => {
    settled = true;
  });
  await waitForTrace(trace, "reply");
  await Bun.sleep(100);
  expect(settled).toBe(false);
  expect(trace).toEqual(["reply"]);
  // No abort: the post-reply watchdog requests termination, but cleanup still waits for exit.
  expect((await failure)?.message).toMatch(/per-file limit/);
  expect(trace).toEqual(["reply", "exit", "cleanup"]);
});

test("a rescan starts on the worker and can be stopped", async () => {
  const { base, project, store, task } = workspace();
  writeFileSync(join(project, "keep.txt"), "one");
  const captured = await captureSnapshotAsync(task, "r_rescan_abort", { dir: store });
  writeFileSync(join(project, "new.txt"), "new");
  const barrier = join(base, "rescan-barrier");
  const abort = new AbortController();
  const pending = observeChangesAsync(captured.manifest, { dir: store, testBarrier: barrier }, abort.signal);
  await waitForFile(`${barrier}.started`);
  abort.abort();
  await expect(pending).rejects.toThrow(/stopped/);
});
