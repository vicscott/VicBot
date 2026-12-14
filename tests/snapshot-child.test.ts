import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSnapshotChildJobForTest } from "../src/engine/snapshot-async";
import type { FolderScan } from "../src/engine/snapshot";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace() {
  const base = mkdtempSync(join(tmpdir(), "vicbot-snapshot-child-"));
  roots.push(base);
  const project = join(base, "project");
  const store = join(base, "store");
  mkdirSync(project);
  mkdirSync(store);
  writeFileSync(join(project, "a.txt"), "one");
  return { base, project, store };
}

async function waitForFile(path: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${path}`);
}

test("the child transport aborts after the child exits, then accepts a new job", async () => {
  const { base, project, store } = workspace();
  const barrier = join(base, "abort");
  const controller = new AbortController();
  const pending = runSnapshotChildJobForTest<FolderScan>(
    { kind: "scan", cwd: project, opts: { dir: store, testBarrier: barrier } },
    5_000,
    controller.signal,
  );
  await waitForFile(`${barrier}.started`);
  controller.abort();
  await expect(pending).rejects.toThrow(/stopped/i);

  const scan = await runSnapshotChildJobForTest<FolderScan>({ kind: "scan", cwd: project, opts: { dir: store } }, 5_000);
  expect(scan.files.map((f) => f.path)).toEqual(["a.txt"]);
});

test("a held child job times out and is replaced by a fresh child", async () => {
  const { base, project, store } = workspace();
  const barrier = join(base, "timeout");
  // 250 ms was below the child-start latency *of a full suite*: with 137 test files running in
  // parallel the scan child took 266–284 ms to boot, land in the work and touch the barrier, so the
  // parent killed a job that had not started yet and this test failed two of three full-suite runs
  // here. Run on its own six times at 250 ms it passed every time, which is exactly why the number
  // looked fine: it was measuring the suite, not the timeout. The deadline is the caller's —
  // production passes its own — and a job killed *after* it started is the same question. It stays
  // under the 5 s of the successful job below, so a timeout is still what this test observes.
  const pending = runSnapshotChildJobForTest<FolderScan>(
    { kind: "scan", cwd: project, opts: { dir: store, testBarrier: barrier } },
    3_000,
  );
  await waitForFile(`${barrier}.started`);
  await expect(pending).rejects.toThrow(/did not finish/i);
  // The next child starts immediately, which is only possible if the killed one was observed.
  const scan = await runSnapshotChildJobForTest<FolderScan>({ kind: "scan", cwd: project, opts: { dir: store } }, 5_000);
  expect(scan.files.length).toBe(1);
});
