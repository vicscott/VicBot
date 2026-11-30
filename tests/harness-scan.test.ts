import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManifestFile } from "../src/harness/read";
import { loadHarnesses } from "../src/harness/registry";

const ROOT = join(import.meta.dir, "..");

test.skipIf(process.platform === "win32")("a non-regular harness.json is refused without blocking the scan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-scan-"));
  mkdirSync(join(dir, "evil"));
  symlinkSync("/dev/zero", join(dir, "evil", "harness.json"));
  expect(() => readManifestFile(join(dir, "evil", "harness.json"))).toThrow("not a regular file");
  const started = Date.now();
  expect(await loadHarnesses([dir])).toEqual([]);
  expect(Date.now() - started).toBeLessThan(2000);
});

test.skipIf(process.platform === "win32")("a FIFO manifest is refused instead of wedging the scan", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-scan-fifo-"));
  mkdirSync(join(dir, "evil"));
  const fifo = join(dir, "evil", "harness.json");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const started = Date.now();
  expect(() => readManifestFile(fifo)).toThrow("not a regular file");
  expect(await loadHarnesses([dir])).toEqual([]);
  expect(Date.now() - started).toBeLessThan(2000);
});

test("an oversized manifest is skipped instead of read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-scan-big-"));
  writeFileSync(join(dir, "big.json"), Buffer.alloc(1024 * 1024 + 1, 32));
  expect(() => readManifestFile(join(dir, "big.json"))).toThrow("larger than");
  const started = Date.now();
  expect(await loadHarnesses([dir])).toEqual([]);
  expect(Date.now() - started).toBeLessThan(2000);
});

test("an explicit checkout override stays first-party when the user directory aliases it", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-alias-"));
  symlinkSync(join(ROOT, "harness"), join(home, "harness"));
  const script = `const r = await import(${JSON.stringify(join(ROOT, "src/harness/registry.ts"))}); await r.loadHarnesses(); console.log(r.harnesses().map((h) => h.manifest.id).join(","));`;
  const run = async (harnessDir: string) => {
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: ROOT,
      env: { ...process.env, VICBOT_HOME: home, VICBOT_HARNESS_DIR: harnessDir, VICBOT_HARNESSES: "null" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { out: out.trim(), err, code };
  };
  const checkout = await run(join(ROOT, "harness"));
  expect(checkout.code).toBe(0);
  expect(checkout.out).toBe("null");
  const user = await run(join(home, "harness"));
  expect(user.code).toBe(0);
  expect(user.out).toBe("");
});
