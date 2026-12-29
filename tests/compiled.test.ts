import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VERSION } from "../src/config";
import { pdfFixture } from "./fixtures/pdf";

const ROOT = resolve(import.meta.dir, "..");
setDefaultTimeout(180_000);

type Child = ReturnType<typeof Bun.spawn>;

/** Every subprocess this smoke test starts, so a failed kill cannot be hidden by cleanup. */
const liveChildren = new Set<Child>();

function spawnTracked(command: string[], options: Parameters<typeof Bun.spawn>[1]): Child {
  const child = Bun.spawn(command, options);
  liveChildren.add(child);
  void child.exited.then(
    () => liveChildren.delete(child),
    () => liveChildren.delete(child),
  );
  return child;
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port ?? 0;
  probe.stop(true);
  return port;
}

async function boundedText(stream: ReadableStream<Uint8Array>, ms = 2000): Promise<string> {
  const read = new Response(stream).text().catch(() => "");
  return Promise.race([read, Bun.sleep(ms).then(() => "")]);
}

/** Waits for the process itself, not just its pipes, with a bounded fallback. */
async function exitWithin(child: Child, ms: number): Promise<number | null> {
  return Promise.race([child.exited, Bun.sleep(ms).then(() => null)]);
}

/** Kills on a deadline and confirms the exit before the caller removes its temporary tree. */
async function stop(child: Child | null, logs?: Promise<string>): Promise<{ logs: string; exited: boolean }> {
  if (!child) return { logs: logs ? await logs : "", exited: true };
  if (child.exitCode === null) {
    child.kill("SIGTERM");
    await exitWithin(child, 5000);
  }
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await exitWithin(child, 2000);
  }
  return { logs: logs ? await logs : "", exited: child.exitCode !== null };
}

async function command(bin: string, args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number; out: string; err: string }> {
  const child = spawnTracked([bin, ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const out = boundedText(child.stdout as ReadableStream<Uint8Array>, 20_000);
  const err = boundedText(child.stderr as ReadableStream<Uint8Array>, 20_000);
  const code = await exitWithin(child, 30_000);
  if (code === null) {
    child.kill("SIGKILL");
    const killed = await exitWithin(child, 5000);
    if (killed === null) throw new Error(`command did not exit after SIGKILL: ${bin} ${args.join(" ")}`);
    throw new Error(`command timed out after 30s: ${bin} ${args.join(" ")}`);
  }
  return { code, out: await out, err: await err };
}

async function waitHealthy(port: number, child: Child, logs: Promise<string>): Promise<void> {
  const end = Date.now() + 20_000;
  let last = "no answer";
  while (Date.now() < end) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await Bun.sleep(100);
  }
  throw new Error(`compiled daemon did not become healthy (${last})\n${await Promise.race([logs, Bun.sleep(1000).then(() => "(no logs)")])}`);
}

/**
 * A packaging smoke test: build one executable, run it from a fresh directory outside the checkout
 * (the checkout remains on disk), and exercise the bundled web shell, templates, harness manifests,
 * packs, snapshot child, restore preview and internal helpers. Browser coverage is the helper's
 * usage output; no real browser session is launched. macOS/Bun only; Linux and Windows builds are
 * not exercised here.
 */
test("a compiled binary boots and runs its bundled surfaces outside the checkout", async () => {
  const base = mkdtempSync(join(tmpdir(), "vicbot-compiled-"));
  let daemon: Child | null = null;
  let daemonLogs: Promise<string> | undefined;
  let passed = false;
  try {
    const bin = join(base, "vic");
    const home = join(base, "home");
    const emptyBin = join(base, "empty-bin");
    const work = join(base, "work");
    mkdirSync(home);
    mkdirSync(emptyBin);
    mkdirSync(work);
    writeFileSync(join(work, "note.txt"), "one\n");

    const build = spawnTracked([process.execPath, "build", "--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "src/cli.ts", "--outfile", bin], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const buildOut = boundedText(build.stdout as ReadableStream<Uint8Array>, 60_000);
    const buildErr = boundedText(build.stderr as ReadableStream<Uint8Array>, 60_000);
    const buildCode = await exitWithin(build, 90_000);
    if (buildCode === null) {
      build.kill("SIGKILL");
      const killed = await exitWithin(build, 5000);
      if (killed === null) throw new Error(`compile did not exit after SIGKILL (${bin})`);
      throw new Error(`compile timed out after 90s: ${await buildErr || await buildOut || "(no output)"}`);
    }
    if (buildCode !== 0) throw new Error(`compile failed (${buildCode}): ${await buildErr || await buildOut}`);
    expect(existsSync(bin)).toBe(true);

    const port = await freePort();
    daemon = spawnTracked([bin, "serve"], {
      cwd: base,
      env: {
        ...process.env,
        VICBOT_HOME: home,
        VICBOT_PORT: String(port),
        VICBOT_HOST: "127.0.0.1",
        VICBOT_LOCAL_TRUST: "1",
        VICBOT_HARNESSES: "pi,codex,null,deepseek",
        // The image must ship Pi even though this smoke test has no model credentials. The CLI
        // driver's probe then reports Pi unavailable without PATH, so selection reaches the null
        // fixture. The SDK worker itself is covered by tests/pi-runtime.test.ts.
        VICBOT_PI_DRIVER: "cli",
        PATH: emptyBin,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    daemonLogs = Promise.all([boundedText(daemon.stdout as ReadableStream<Uint8Array>, 30_000), boundedText(daemon.stderr as ReadableStream<Uint8Array>, 30_000)]).then(([a, b]) => a + b);
    await waitHealthy(port, daemon, daemonLogs);

    const baseUrl = `http://127.0.0.1:${port}`;
    const health = (await (await fetch(`${baseUrl}/healthz`)).json()) as { ok?: boolean; version?: string };
    expect(health).toMatchObject({ ok: true, version: VERSION });

    const html = await (await fetch(`${baseUrl}/`)).text();
    const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((m) => m[1]!);
    expect(assets.length).toBeGreaterThan(0);
    for (const asset of assets) {
      const res = await fetch(`${baseUrl}${asset}`);
      expect(res.status).toBe(200);
      expect((await res.text()).length).toBeGreaterThan(0);
    }
    const manifest = await fetch(`${baseUrl}/manifest.webmanifest`);
    expect(manifest.status).toBe(200);
    expect(await manifest.text()).toContain("\"start_url\"");
    const icon = await fetch(`${baseUrl}/icons/icon-192.png`);
    expect(icon.status).toBe(200);
    expect(Buffer.from(await icon.arrayBuffer()).subarray(0, 8).toString("binary")).toBe("\x89PNG\r\n\x1a\n");

    const meta = (await (await fetch(`${baseUrl}/v1/meta`)).json()) as { harness?: { id: string; available: boolean }[] };
    const ids = (meta.harness ?? []).map((h) => h.id).sort();
    // Codex and DSH are optional stdio plugins now; the compiled image ships Pi and the null fixture.
    expect(ids).toEqual(["null", "pi"]);
    expect(meta.harness?.find((h) => h.id === "null")?.available).toBe(true);

    const templates = (await (await fetch(`${baseUrl}/v1/templates`)).json()) as { role: string }[];
    expect(templates.map((t) => t.role).sort()).toEqual(["build", "chair", "chat", "explore", "operate", "plan", "triage", "tune", "verify"]);

    const market = (await (await fetch(`${baseUrl}/v1/market`)).json()) as { packs?: { pack: { id: string } }[] };
    expect((market.packs ?? []).map((p) => p.pack.id).sort()).toEqual(["biostatistics", "brain-mri", "genomics-variants", "scrna-seq", "spatial-omics"]);

    const env = { VICBOT_URL: baseUrl };
    const doctor = await command(bin, ["doctor", "--json"], env, base);
    expect(doctor.code).toBe(0);
    const report = JSON.parse(doctor.out) as { summary?: { healthy?: boolean }; checks?: { id: string }[] };
    expect(report.summary?.healthy).toBe(true);
    expect((report.checks ?? []).map((c) => c.id)).toContain("daemon");

    const run = await command(bin, ["run", "Summarize note.txt in the working directory.", "--cwd", work, "--snapshot", "--wait"], env, base);
    expect(run.code).toBe(0);
    expect(run.out).not.toContain("blocked");
    const taskId = /t[0-9a-f]{10}/.exec(run.out)?.[0];
    expect(taskId).toBeString();

    const detail = (await (await fetch(`${baseUrl}/v1/tasks/${taskId}`)).json()) as {
      runs?: { id: string; snapshot?: { runId: string; changes?: unknown } | null; snapshotError?: string | null }[];
    };
    const captured = detail.runs?.find((r) => r.snapshot);
    expect(captured?.snapshotError ?? null).toBeNull();
    expect(captured?.snapshot?.runId).toBe(captured?.id);
    expect(existsSync(join(work, "note.txt"))).toBe(true);

    const preview = await command(bin, ["restore", taskId!, "--run", captured!.id, "--preview", "--json"], env, base);
    expect(preview.code).toBe(0);
    const plan = JSON.parse(preview.out) as { complete: boolean; actions: { unchanged: number }; note: string };
    expect(plan.complete).toBe(true);
    expect(plan.actions.unchanged).toBe(1);
    expect(plan.note).toContain("Nothing in the working folder was changed");

    const fixture = join(base, "fixture.pdf");
    writeFileSync(fixture, pdfFixture("Compiled PDF fixture", 1));
    const pdf = await command(bin, ["__extract-pdf", fixture, "300", "400000"], env, base);
    expect(pdf.code).toBe(0);
    expect(JSON.parse(pdf.out)).toMatchObject({ ok: true, pages: 1 });
    expect(JSON.parse(pdf.out).text).toContain("Compiled PDF fixture");

    const browser = await command(bin, ["__browser-cli", "help"], env, base);
    expect(browser.code).toBe(0);
    expect(browser.out).toContain("usage: browser-cli");
    passed = true;
  } finally {
    const stopped = await stop(daemon, daemonLogs);
    const problems: string[] = [];
    // A build or CLI child may have failed to confirm its exit after SIGKILL. Track all children,
    // not just the daemon, and keep the tree if any of them could still be writing to it.
    const survivors = [...liveChildren].filter((child) => child.exitCode === null);
    for (const child of survivors) {
      child.kill("SIGKILL");
      await exitWithin(child, 2000);
    }
    if ([...liveChildren].some((child) => child.exitCode === null)) {
      problems.push(`a child process did not exit; temporary tree left at ${base}`);
    } else {
      try {
        rmSync(base, { recursive: true, force: true });
      } catch (err) {
        problems.push(`could not remove ${base}: ${(err as Error).message}`);
      }
    }
    if (daemon && daemon.exitCode !== null && daemon.exitCode !== 0 && !stopped.logs.includes("VicBot: stopped")) {
      problems.push(`compiled daemon exited ${daemon.exitCode}: ${stopped.logs}`);
    }
    if (problems.length) {
      // A cleanup failure is only the primary failure when the body itself passed; otherwise the
      // original assertion error stays visible and the cleanup problem is reported beside it.
      if (passed) throw new Error(problems.join("\n"));
      console.error(problems.join("\n"));
    }
  }
});
