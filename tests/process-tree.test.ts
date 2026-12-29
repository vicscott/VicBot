import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killChildren, killTree, settleChildren, spawnTree, terminateTree } from "../src/daemon/children";

const roots: string[] = [];

afterEach(async () => {
  killChildren();
  await settleChildren(1000);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-tree-"));
  roots.push(dir);
  return dir;
}

async function waitFile(path: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function processState(pid: number): string | null {
  // kill(pid, 0) also succeeds for a zombie. `ps` distinguishes a process that is still executing
  // from one that is only waiting to be reaped. POSIX tests only; Windows skips these.
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat="]);
  if (result.exitCode !== 0) return null;
  const text = result.stdout.toString().trim();
  return text ? text.split("\n")[0]!.trim() : null;
}

async function waitDead(pid: number): Promise<boolean> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const state = processState(pid);
    if (state === null || state.startsWith("Z")) return true;
    await Bun.sleep(20);
  }
  return false;
}

function script(dir: string, name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, body);
  return file;
}

function childPrelude(ignoreSigterm = true, readyFile?: string, termFile?: string): string {
  const marker = termFile ? `Bun.write(${JSON.stringify(termFile)}, "term");` : "";
  const behavior = ignoreSigterm ? `process.on('SIGTERM',()=>{ ${marker} });` : "";
  const ready = readyFile ? `Bun.write(${JSON.stringify(readyFile)}, "ready");` : "";
  const grandchild = `${behavior} ${ready} setInterval(()=>{},1000)`;
  return `
import { writeFileSync } from "node:fs";
const grandchild = Bun.spawn([process.execPath, "-e", ${JSON.stringify(grandchild)}], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
`;
}

test.skipIf(process.platform === "win32")("a direct SIGTERM is graceful and its descendants still die", async () => {
  const dir = root();
  const pidFile = join(dir, "pids");
  const termFile = join(dir, "term");
  const file = script(dir, "graceful.ts", `${childPrelude(false)}
process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(termFile)}, "term"); process.exit(0); });
writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + grandchild.pid + "\\n");
setInterval(() => {}, 1000);
`);
  const child = spawnTree([process.execPath, file], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await waitFile(pidFile);
  const [pid, grandchildPid] = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  expect(pid).toBe(child.pid);
  killTree(child, "SIGTERM");
  const code = await Promise.race([child.exited, Bun.sleep(5000).then(() => "timeout" as const)]);
  expect(code).not.toBe("timeout");
  expect(existsSync(termFile)).toBe(true);
  // Both processes receive the group signal. The grandchild uses the default SIGTERM behavior,
  // so it must be gone even though the direct child exits first.
  expect(await waitDead(grandchildPid!)).toBe(true);
});

test.skipIf(process.platform === "win32")("a tree that ignores SIGTERM is escalated to SIGKILL", async () => {
  const dir = root();
  const pidFile = join(dir, "pids");
  const readyFile = join(dir, "ready");
  const file = script(dir, "stubborn.ts", `${childPrelude(true, readyFile)}
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + grandchild.pid + "\\n");
setInterval(() => {}, 1000);
`);
  const child = spawnTree([process.execPath, file], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await Promise.all([waitFile(pidFile), waitFile(readyFile)]);
  const [pid, grandchildPid] = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  const started = Date.now();
  terminateTree(child, 100);
  const code = await Promise.race([child.exited, Bun.sleep(5000).then(() => "timeout" as const)]);
  expect(code).not.toBe("timeout");
  expect(Date.now() - started).toBeLessThan(5000);
  expect(await waitDead(pid!)).toBe(true);
  expect(await waitDead(grandchildPid!)).toBe(true);
});

test.skipIf(process.platform === "win32")("a grace timer does not signal the group after the direct child exits", async () => {
  const dir = root();
  const pidFile = join(dir, "pids");
  const readyFile = join(dir, "ready");
  const termFile = join(dir, "term");
  const file = script(dir, "grace-exit.ts", `${childPrelude(true, readyFile)}
process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(termFile)}, "term"); process.exit(0); });
writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + grandchild.pid + "\\n");
setInterval(() => {}, 1000);
`);
  const child = spawnTree([process.execPath, file], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await Promise.all([waitFile(pidFile), waitFile(readyFile)]);
  const [pid, grandchildPid] = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  try {
    terminateTree(child, 100);
    await child.exited;
    await Bun.sleep(300);
    // The grandchild ignores SIGTERM. Escalation must not fire after the leader exits, because the
    // group id may be reused; the test cleans it up with the grandchild's own pid instead.
    expect(existsSync(termFile)).toBe(true);
    const grandchildState = processState(grandchildPid!);
    expect(grandchildState).not.toBeNull();
    expect(grandchildState!.startsWith("Z")).toBe(false);
  } finally {
    try {
      process.kill(grandchildPid!, "SIGKILL");
    } catch {}
    await waitDead(grandchildPid!);
  }
  expect(await waitDead(pid!)).toBe(true);
  expect(await waitDead(grandchildPid!)).toBe(true);
});

test.skipIf(process.platform === "win32")("cancellation after the direct child exits does not signal its old group", async () => {
  const dir = root();
  const pidFile = join(dir, "pids");
  const readyFile = join(dir, "ready");
  const termFile = join(dir, "term");
  const file = script(dir, "already-exited.ts", `${childPrelude(true, readyFile, termFile)}
while (!(await Bun.file(${JSON.stringify(readyFile)}).exists())) await Bun.sleep(5);
writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + grandchild.pid + "\\n");
process.exit(0);
`);
  const child = spawnTree([process.execPath, file], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await waitFile(pidFile);
  // Creation can be observed before writeFileSync has published both PIDs.
  await child.exited;
  const [pid, grandchildPid] = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  try {
    expect(pid).toBe(child.pid);
    expect(child.exitCode).not.toBeNull();
    killTree(child, "SIGKILL");
    terminateTree(child, 10);
    await Bun.sleep(200);
    // The grandchild ignores SIGTERM and is still executing. If either call had signaled the old
    // group after its leader exited, the SIGKILL check or the SIGTERM marker would fail.
    expect(existsSync(termFile)).toBe(false);
    const state = processState(grandchildPid!);
    expect(state).not.toBeNull();
    expect(state!.startsWith("Z")).toBe(false);
  } finally {
    try {
      process.kill(grandchildPid!, "SIGKILL");
    } catch {}
    await waitDead(grandchildPid!);
  }
  expect(await waitDead(grandchildPid!)).toBe(true);
});

test.skipIf(process.platform === "win32")("shutdown kills a tracked tree, not only its direct child", async () => {
  const dir = root();
  const pidFile = join(dir, "pids");
  const readyFile = join(dir, "ready");
  const file = script(dir, "shutdown.ts", `${childPrelude(true, readyFile)}
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + grandchild.pid + "\\n");
setInterval(() => {}, 1000);
`);
  const child = spawnTree([process.execPath, file], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await Promise.all([waitFile(pidFile), waitFile(readyFile)]);
  const [pid, grandchildPid] = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
  killChildren();
  await settleChildren(3000);
  expect(await waitDead(pid!)).toBe(true);
  expect(await waitDead(grandchildPid!)).toBe(true);
});
