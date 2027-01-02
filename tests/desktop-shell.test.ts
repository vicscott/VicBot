import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CoreManager, resolveCoreCommand } from "../desktop/src/core-manager.mjs";

const ROOT = resolve(import.meta.dir, "..");
const DESKTOP_ROOT = join(ROOT, "desktop");
const dirs: string[] = [];
const managers: CoreManager[] = [];

afterEach(async () => {
  for (const m of managers.splice(0)) {
    await m.stopIfOwned();
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

test("resolveCoreCommand finds source CLI or compiled binary in workspace", () => {
  const cmd = resolveCoreCommand({ appRoot: DESKTOP_ROOT, resourcesPath: "", isPackaged: false });
  expect(cmd.cmd).toBeTruthy();
  expect(["binary", "source"]).toContain(cmd.kind);
});

test("CoreManager starts an isolated VicBot Core daemon, detects its open URL, and stops cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-desktop-core-"));
  dirs.push(dir);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port!;
  probe.stop(true);

  const prevHome = process.env.VICBOT_HOME;
  const prevPort = process.env.VICBOT_PORT;
  const prevHost = process.env.VICBOT_HOST;
  const prevHarnesses = process.env.VICBOT_HARNESSES;
  process.env.VICBOT_HOME = dir;
  process.env.VICBOT_PORT = String(port);
  delete process.env.VICBOT_HOST;
  process.env.VICBOT_HARNESSES = "null";

  try {
    const manager = new CoreManager({ appRoot: DESKTOP_ROOT, resourcesPath: "", isPackaged: false });
    managers.push(manager);
    const status = await manager.ensureStarted();
    expect(status.state).toBe("running");
    expect(status.pid).toBeGreaterThan(0);
    expect(status.url).toMatch(new RegExp(`^http://.+:${port}$`));
    const res = await fetch(`${status.url}/healthz`);
    expect(res.ok).toBe(true);
    await manager.stopIfOwned();
    expect(manager.getStatus().state).toBe("stopped");
  } finally {
    if (prevHome === undefined) delete process.env.VICBOT_HOME;
    else process.env.VICBOT_HOME = prevHome;
    if (prevPort === undefined) delete process.env.VICBOT_PORT;
    else process.env.VICBOT_PORT = prevPort;
    if (prevHost === undefined) delete process.env.VICBOT_HOST;
    else process.env.VICBOT_HOST = prevHost;
    if (prevHarnesses === undefined) delete process.env.VICBOT_HARNESSES;
    else process.env.VICBOT_HARNESSES = prevHarnesses;
  }
}, 25000);
