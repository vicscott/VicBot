import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
setDefaultTimeout(45_000);

type Child = ReturnType<typeof Bun.spawn>;

async function exitWithin(child: Child, ms: number): Promise<number | null> {
  return Promise.race([child.exited, Bun.sleep(ms).then(() => null)]);
}

/**
 * Shutdown state is process-global on purpose: a daemon that begins stopping never resumes. Exercising
 * it therefore needs a separate Bun process. This one also checks the two things unit tests cannot:
 * the shutdown signal is already aborted before slow service cleanup, an in-flight preview loses its
 * worker, and the HTTP route refuses a new preview once shutdown has begun.
 */
test("daemon shutdown cancels an in-flight preview and refuses a new one", async () => {
  const base = mkdtempSync(join(tmpdir(), "vicbot-restore-shutdown-"));
  const script = `
    import { existsSync, mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { pathToFileURL } from "node:url";

    const root = ${JSON.stringify(ROOT)};
    const base = process.env.VICBOT_SHUTDOWN_TEST_DIR;
    if (!base) throw new Error("missing test directory");
    process.env.VICBOT_HOME = join(base, "home");
    mkdirSync(process.env.VICBOT_HOME, { recursive: true });
    const load = (rel) => import(pathToFileURL(join(root, rel)).href);

    const { captureSnapshot } = await load("src/engine/snapshot.ts");
    const { previewRestore } = await load("src/engine/restore.ts");
    const { shutdown, shutdownSignal } = await load("src/daemon/lifecycle.ts");
    const { routes } = await load("src/server.ts");

    const project = join(base, "project");
    const store = join(base, "store");
    mkdirSync(project);
    mkdirSync(store);
    writeFileSync(join(project, "a.txt"), "one");
    const task = { id: "t_shutdown", cwd: project };
    captureSnapshot(task, "r_one", { dir: store });

    const barrier = join(base, "preview");
    const client = new AbortController();
    const preview = previewRestore(task, "r_one", {
      dir: store,
      testBarrier: barrier,
      signal: AbortSignal.any([client.signal, shutdownSignal()]),
    });
    const deadline = Date.now() + 5000;
    while (!existsSync(barrier + ".started")) {
      if (Date.now() > deadline) throw new Error("the preview did not start");
      await Bun.sleep(10);
    }

    let signalBeforeServices = false;
    const stopping = shutdown("test", {
      server: { stop() {} },
      lock: { path: ":memory:", release() {} },
      services: [
        async () => {
          signalBeforeServices = shutdownSignal().aborted;
          await Bun.sleep(25);
        },
      ],
      graceMs: 0,
      exit: () => {},
    });

    let stopped = false;
    try {
      await preview;
    } catch {
      stopped = true;
    }
    if (!stopped) throw new Error("the preview resolved after shutdown began");
    if (!signalBeforeServices) throw new Error("the shutdown signal was not aborted before service cleanup");
    await stopping;

    let leakedSlot = false;
    try {
      await previewRestore(task, "r_one", { dir: store, signal: shutdownSignal() });
    } catch (err) {
      const problem = err instanceof Error ? err.message : String(err);
      leakedSlot = /another restore preview/.test(problem);
    }
    if (leakedSlot) throw new Error("the preview concurrency slot leaked after abort");

    const handler = routes()["/v1/tasks/:id/snapshots/:runId/restore"];
    const req = new Request("http://127.0.0.1:7420/v1/tasks/t_shutdown/snapshots/r_one/restore", {
      headers: { host: "127.0.0.1:7420" },
    });
    req.params = { id: "t_shutdown", runId: "r_one" };
    const response = await handler(req, { requestIP: () => ({ address: "127.0.0.1" }) });
    if (response.status !== 503) throw new Error("the restore route answered " + response.status + " during shutdown");
    const body = await response.json();
    if (body.error !== "VicBot is shutting down") throw new Error("unexpected shutdown error body");
    console.log("ok");
  `;
  let child: Child | null = null;
  let passed = false;
  let leaked = false;
  const bounded = (stream: ReadableStream<Uint8Array>) =>
    Promise.race([new Response(stream).text().catch(() => ""), Bun.sleep(20_000).then(() => "")]);
  try {
    child = Bun.spawn([process.execPath, "-e", script], {
      cwd: ROOT,
      env: {
        ...process.env,
        VICBOT_HOST: "127.0.0.1",
        VICBOT_PORT: "7420",
        VICBOT_LOCAL_TRUST: "1",
        VICBOT_SHUTDOWN_TEST_DIR: base,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = bounded(child.stdout as ReadableStream<Uint8Array>);
    const err = bounded(child.stderr as ReadableStream<Uint8Array>);
    const code = await exitWithin(child, 20_000);
    if (code === null) {
      child.kill("SIGKILL");
      const killed = await exitWithin(child, 5000);
      if (killed === null) leaked = true;
      throw new Error(killed === null
        ? `shutdown preview probe did not exit after SIGKILL; temporary tree left at ${base}`
        : `shutdown preview probe timed out after 20s: ${await err || await out || "(no output)"}`);
    }
    if (code !== 0) throw new Error(`shutdown preview probe failed (${code}): ${await err || await out}`);
    expect(await out).toContain("ok");
    expect(await err).toBe("");
    passed = true;
  } finally {
    let problem: string | undefined;
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      const killed = await exitWithin(child, 5000);
      if (killed === null) {
        leaked = true;
        problem = `shutdown preview probe did not exit; temporary tree left at ${base}`;
      }
    }
    if (!leaked) {
      try {
        rmSync(base, { recursive: true, force: true });
      } catch (err) {
        problem = `could not remove ${base}: ${(err as Error).message}`;
      }
    }
    if (problem) {
      // Keep the body's assertion error primary; report cleanup only after a passing body.
      if (passed) throw new Error(problem);
      console.error(problem);
    }
  }
});
