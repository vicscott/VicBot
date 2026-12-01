import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
setDefaultTimeout(20_000);

test("shutdown waits for killed runs to leave the live map", async () => {
  // Shutdown is process-global: once a daemon stops it never resumes. Run this in its own process
  // so it cannot turn later route tests in this test run into 503s.
  const base = mkdtempSync(join(tmpdir(), "vicbot-lifecycle-"));
  const script = `
    import { join } from "node:path";
    import { pathToFileURL } from "node:url";

    const root = ${JSON.stringify(ROOT)};
    const load = (rel) => import(pathToFileURL(join(root, rel)).href);
    const { shutdown } = await load("src/daemon/lifecycle.ts");
    const { live, registerScan, scansBlocked } = await load("src/engine/live.ts");
    const { Store, useStore } = await load("src/store.ts");

    useStore(new Store(":memory:"));
    let released = false;
    const handle = {
      events: (async function* () {})(),
      sessionId: () => null,
      kill: () => {
        setTimeout(() => live.delete("t1"), 400);
      },
    };
    live.set("t1", handle);

    const started = Date.now();
    let exitedAt = 0;
    let gateDuringService = false;
    let releaseService;
    const held = new Promise((resolve) => {
      releaseService = resolve;
    });
    const shutting = shutdown("test", {
      server: { stop: () => {} },
      lock: { path: ":memory:", release: () => { released = true; } },
      services: [
        async () => {
          gateDuringService = scansBlocked();
          await held;
        },
      ],
      graceMs: 10,
      exit: () => {
        exitedAt = Date.now();
      },
    });

    await Bun.sleep(10);
    if (!gateDuringService || !scansBlocked()) throw new Error("the scan gate was not set before service cleanup");
    if (registerScan("t_late", () => {}) !== null) throw new Error("a scan registered during shutdown");
    releaseService();
    await shutting;

    if (live.size !== 0) throw new Error("the live map still holds a killed run");
    if (!released) throw new Error("the data lock was not released");
    if (exitedAt - started < 350) throw new Error("shutdown did not wait for the killed run to leave the live map");
    console.log("ok");
  `;
  let child: ReturnType<typeof Bun.spawn> | null = null;
  try {
    child = Bun.spawn([process.execPath, "-e", script], {
      cwd: ROOT,
      env: { ...process.env, VICBOT_HOME: join(base, "home") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await Promise.race([child.exited, Bun.sleep(15_000).then(() => null)]);
    if (code === null) {
      child.kill("SIGKILL");
      throw new Error("the shutdown probe did not exit within 15s");
    }
    const [out, err] = await Promise.all([
      new Response(child.stdout as ReadableStream<Uint8Array>).text(),
      new Response(child.stderr as ReadableStream<Uint8Array>).text(),
    ]);
    expect(code).toBe(0);
    expect(err).toBe("");
    expect(out).toContain("ok");
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    rmSync(base, { recursive: true, force: true });
  }
});
