import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "../src/harness/manifest";
import { probe } from "../src/harness/registry";

function manifestFor(script: string) {
  return parseManifest({
    id: "slow",
    protocol: "1.0",
    entry: { kind: "stdio", cmd: [process.execPath, script] },
    probe: [],
    routes: ["explore"],
    roles: ["worker"],
  });
}

test("a probe that closes stdout but keeps running is killed, not awaited forever", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-probe-"));
  const marker = join(dir, "alive");
  const script = join(dir, "lingering.ts");
  writeFileSync(
    script,
    `import { closeSync, writeFileSync } from "node:fs";
closeSync(1);
setTimeout(() => writeFileSync(${JSON.stringify(marker)}, "alive"), 1200);
setTimeout(() => {}, 5000);
`,
  );
  const started = Date.now();
  const result = await probe(manifestFor(script), { killMs: 5000, readMs: 2000, exitMs: 200 });
  expect(result.available).toBe(false);
  expect(result.problem).toBe("probe did not exit");
  expect(Date.now() - started).toBeLessThan(2000);
  await Bun.sleep(1500);
  expect(existsSync(marker)).toBe(false);
});

test("a grandchild holding stdout open cannot hang the probe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-probe-stdout-"));
  const script = join(dir, "leaky.ts");
  writeFileSync(
    script,
    `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setTimeout(() => {}, 1200)"], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();
`,
  );
  const started = Date.now();
  const result = await probe(manifestFor(script), { killMs: 5000, readMs: 300, exitMs: 2000 });
  expect(result.available).toBe(false);
  expect(result.problem).toBe("probe did not close its output");
  expect(Date.now() - started).toBeLessThan(2500);
});
