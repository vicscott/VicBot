import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonIsLocal } from "../src/cli-url";

const ROOT = join(import.meta.dir, "..");

async function cli(args: string[], env: Record<string, string> = {}, timeoutMs = 30_000) {
  const proc = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  // A regression in preflight or a stuck gate must not hang the whole suite.
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  try {
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { out, err, code };
  } finally {
    clearTimeout(timer);
  }
}

test("a malformed VICBOT_URL fails with a clear message", async () => {
  const r = await cli(["harness", "list"], { VICBOT_URL: "not a url" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("is not a valid URL");
});

test("a scheme-less VICBOT_URL is normalized before connecting", async () => {
  const r = await cli(["harness", "list"], { VICBOT_URL: "127.0.0.1:1" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("cannot reach VicBot at http://127.0.0.1:1");
});

test("extra arguments are refused before any side effect", async () => {
  const cases = [
    ["harness", "dirs", "extra"],
    ["harness", "reload", "extra"],
    ["harness", "check", "examples/harness-echo", "extra", "--no-run"],
    ["harness", "init", "somewhere", "extra"],
  ];
  for (const args of cases) {
    const r = await cli(args, args[1] === "init" ? { VICBOT_URL: "127.0.0.1:1" } : {});
    expect(r.code).toBe(1);
    expect(r.err).toContain('unexpected argument "extra"');
  }
});

test("harness init creates a starter and refuses to overwrite it", async () => {
  const parent = mkdtempSync(join(tmpdir(), "vicbot-cli-init-"));
  const destination = join(parent, "demo");
  try {
    const first = await cli(["harness", "init", destination, "--id", "demo", "--name", "Demo plugin"], { VICBOT_URL: "127.0.0.1:1" });
    expect(first.code).toBe(0);
    expect(first.out).toContain("Created demo");
    expect(first.out).toContain("vic harness check");
    expect(first.out).toContain("fails closed");
    const manifest = JSON.parse(readFileSync(join(destination, "harness.json"), "utf8")) as Record<string, unknown>;
    expect(manifest).toMatchObject({ id: "demo", name: "Demo plugin" });

    const second = await cli(["harness", "init", destination], { VICBOT_URL: "127.0.0.1:1" });
    expect(second.code).toBe(1);
    expect(second.err).toContain("already exists");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("harness init can write a Python starter", async () => {
  const parent = mkdtempSync(join(tmpdir(), "vicbot-cli-init-py-"));
  const destination = join(parent, "py-demo");
  try {
    const r = await cli(["harness", "init", destination, "--id", "py-demo", "--lang", "python"], { VICBOT_URL: "127.0.0.1:1" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("main.py");
    const manifest = JSON.parse(readFileSync(join(destination, "harness.json"), "utf8")) as { entry: { cmd: string[] } };
    expect(manifest.entry.cmd).toEqual([process.platform === "win32" ? "python" : "python3", "./main.py"]);
    expect(readFileSync(join(destination, "main.py"), "utf8")).toContain("#!/usr/bin/env python3");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("harness init validates options, stays local and leaves no partial directory", async () => {
  const parent = mkdtempSync(join(tmpdir(), "vicbot-cli-init-bad-"));
  const destination = join(parent, "demo");
  const local = { VICBOT_URL: "127.0.0.1:1" };
  try {
    const missingTarget = await cli(["harness", "init"], local);
    expect(missingTarget.code).toBe(1);
    expect(missingTarget.err).toContain("usage: vic harness init");

    const missingValue = await cli(["harness", "init", destination, "--id"], local);
    expect(missingValue.code).toBe(1);
    expect(missingValue.err).toMatch(/--id|argument is missing/);

    const badId = await cli(["harness", "init", destination, "--id", "Bad Id"], local);
    expect(badId.code).toBe(1);
    expect(badId.err).toContain("--id");

    const badName = await cli(["harness", "init", destination, "--name", "bad\nname"], local);
    expect(badName.code).toBe(1);
    expect(badName.err).toContain("control characters");

    const badLang = await cli(["harness", "init", destination, "--lang", "ruby"], local);
    expect(badLang.code).toBe(1);
    expect(badLang.err).toContain("--lang must be bun or python");

    const stray = await cli(["harness", "list", "--id", "demo"], local);
    expect(stray.code).toBe(1);
    expect(stray.err).toContain("only valid with");

    const strayLang = await cli(["harness", "list", "--lang", "python"], local);
    expect(strayLang.code).toBe(1);
    expect(strayLang.err).toContain("only valid with");

    expect(existsSync(destination)).toBe(false);
    const remote = await cli(["harness", "init", destination, "--id", "demo"], { VICBOT_URL: "https://example.com" });
    expect(remote.code).toBe(1);
    expect(remote.err).toContain("run it on the daemon host");
    expect(existsSync(destination)).toBe(false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a query or fragment in VICBOT_URL does not swallow the API path", async () => {
  const r = await cli(["harness", "list"], { VICBOT_URL: "127.0.0.1:1/?x=1#frag" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("cannot reach VicBot at http://127.0.0.1:1");
  expect(r.err).not.toContain("?x=1");
});

test("a non-numeric check timeout is rejected", async () => {
  const r = await cli(["harness", "check", "examples/harness-echo", "--timeout", "500ms"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("--timeout must be a number");
});

test("non-JSON responses surface the body or a clear error", async () => {
  const html = Bun.serve({ port: 0, fetch: () => new Response("<html>ui</html>", { status: 200, headers: { "content-type": "text/html" } }) });
  try {
    const r = await cli(["ls"], { VICBOT_URL: `127.0.0.1:${html.port}` });
    expect(r.code).toBe(1);
    expect(r.err).toContain("non-JSON response");
  } finally {
    html.stop(true);
  }
  const denied = Bun.serve({ port: 0, fetch: () => new Response("Bad host", { status: 403 }) });
  try {
    const r = await cli(["ls"], { VICBOT_URL: `127.0.0.1:${denied.port}` });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Bad host");
  } finally {
    denied.stop(true);
  }
});

test("a plugin descendant holding stderr cannot keep the checker alive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-leaky-"));
  const main = join(dir, "main.ts");
  writeFileSync(
    join(dir, "harness.json"),
    JSON.stringify({
      id: "leaky",
      name: "leaky",
      protocol: "1.0",
      entry: { kind: "stdio", cmd: [process.execPath, main] },
      probe: ["--version"],
      routes: ["explore"],
      roles: ["worker"],
    }),
  );
  writeFileSync(
    main,
    `import { spawn } from "node:child_process";
if (process.argv.includes("--version")) { console.log("leaky 1.0.0"); process.exit(0); }
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const at = buffer.indexOf("\\n");
    if (at < 0) break;
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    let message; try { message = JSON.parse(line); } catch { continue; }
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    if (message.t === "turn" && typeof message.prompt !== "string") { write({ t: "error", message: "turn prompt must be a string" }); continue; }
    if (message.t === "hello") write({ t: "ready", session: "leaky-1" });
    if (message.t === "turn") {
      write({ t: "text", d: "ok" });
      write({ t: "done", text: "" });
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: ["ignore", "ignore", "inherit"], detached: true }).unref();
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  const started = Date.now();
  const r = await cli(["harness", "check", dir]);
  expect(r.out).toContain("Conformance check passed.");
  expect(r.code).toBe(0);
  expect(Date.now() - started).toBeLessThan(5000);
});

test("doctor emits a machine-readable report and fails when the daemon is down", async () => {
  const root = mkdtempSync(join(tmpdir(), "vicbot-doctor-cli-"));
  try {
    const r = await cli(["doctor", "--json", "--out", join(root, "vicbot.service")], {
      VICBOT_HOME: join(root, "data"),
      VICBOT_URL: "127.0.0.1:1",
      VICBOT_HOST: "127.0.0.1",
      VICBOT_LOCAL_TRUST: "1",
      VICBOT_TOKEN: "super-secret-token-value",
    });
    expect(r.code).toBe(1);
    expect(r.err).toBe("");
    const report = JSON.parse(r.out) as {
      product: string;
      target: { url: string; scope: string };
      checks: { id: string; status: string }[];
      summary: { healthy: boolean };
    };
    expect(report.product).toBe("vicbot");
    expect(report.target).toEqual({ url: "http://127.0.0.1:1", scope: "local" });
    expect(report.summary.healthy).toBe(false);
    expect(report.checks.find((c) => c.id === "daemon")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "auth")?.status).toBe("info");
    expect(r.out).not.toContain("super-secret-token-value");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("doctor refuses extra arguments and a foreign service platform", async () => {
  const extra = await cli(["doctor", "extra"]);
  expect(extra.code).toBe(1);
  expect(extra.out).toBe("");
  expect(extra.err).toContain('unexpected argument "extra"');

  const platform = await cli(["doctor", "--platform", "linux"]);
  expect(platform.code).toBe(1);
  expect(platform.err).toContain("use --out");
});

test("restore refuses to apply, and its preview is read-only and machine-readable", async () => {
  const plan = {
    taskId: "t1",
    runId: "r1",
    capture: { cwd: "/tmp/project", createdAt: 0, files: 1, dirs: 0, bytes: 3 },
    observedAt: 1,
    complete: true,
    blockers: [],
    actions: { write: 1, delete: 0, mkdir: 0, rmdir: 0, keep: 0, unchanged: 0 },
    paths: [{ path: "a.txt", action: "write", kind: "file" }],
    truncated: false,
    blobs: { checked: 1, ok: 1, bytes: 3, issues: [], issueCount: 0 },
    note: "Read-only preview.",
  };
  let paths: string[] = [];
  const fake = Bun.serve({
    port: 0,
    fetch(req) {
      paths.push(new URL(req.url).pathname);
      return Response.json(plan);
    },
  });
  try {
    const refused = await cli(["restore", "t1", "--run", "r1"], { VICBOT_URL: `127.0.0.1:${fake.port}` });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("applying a restore is not implemented");
    expect(paths).toEqual([]);

    const preview = await cli(["restore", "t1", "--run", "r1", "--preview"], { VICBOT_URL: `127.0.0.1:${fake.port}` });
    expect(preview.code).toBe(0);
    expect(preview.out).toContain("Restore preview");
    expect(preview.out).toContain("~ a.txt · write");
    expect(preview.out).toContain("Nothing was changed");
    expect(paths).toEqual(["/v1/tasks/t1/snapshots/r1/restore"]);

    const json = await cli(["restore", "t1", "--run", "r1", "--preview", "--json"], { VICBOT_URL: `127.0.0.1:${fake.port}` });
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toMatchObject({ taskId: "t1", complete: true, actions: { write: 1 } });

    const extra = await cli(["restore", "t1", "extra", "--run", "r1", "--preview"], { VICBOT_URL: `127.0.0.1:${fake.port}` });
    expect(extra.code).toBe(1);
    expect(extra.err).toContain('unexpected argument "extra"');
  } finally {
    fake.stop(true);
  }
});

test("a blocked restore preview exits non-zero and names the blocker", async () => {
  const plan = {
    taskId: "t1",
    runId: "r1",
    capture: { cwd: "/tmp/project", createdAt: 0, files: 1, dirs: 0, bytes: 3 },
    observedAt: 1,
    complete: false,
    blockers: [{ kind: "cwd", message: "the working folder moved" }],
    actions: { write: 0, delete: 0, mkdir: 0, rmdir: 0, keep: 0, unchanged: 0 },
    paths: [],
    truncated: false,
    blobs: { checked: 0, ok: 0, bytes: 0, issues: [], issueCount: 0 },
    note: "Read-only preview.",
  };
  const fake = Bun.serve({ port: 0, fetch: () => Response.json(plan) });
  try {
    const r = await cli(["restore", "t1", "--run", "r1", "--preview"], { VICBOT_URL: `127.0.0.1:${fake.port}` });
    expect(r.code).toBe(1);
    expect(r.out).toContain("Blocked:");
    expect(r.out).toContain("[cwd] the working folder moved");
  } finally {
    fake.stop(true);
  }
});

test("run uploads repeated attachments and sends their ids", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-attach-"));
  const uploads: { name: string | null; auth: string | null; type: string | null; body: string }[] = [];
  const events: Record<string, unknown>[] = [];
  let seq = 0;
  const stub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/attachments") {
        uploads.push({
          name: req.headers.get("x-vicbot-name"),
          auth: req.headers.get("authorization"),
          type: req.headers.get("content-type"),
          body: await req.text(),
        });
        seq += 1;
        return Response.json({ attachment: { id: `a${String(seq).padStart(10, "0")}` } });
      }
      if (req.method === "POST" && url.pathname === "/v1/events") {
        events.push((await req.json()) as Record<string, unknown>);
        return Response.json({ task: { id: "t_cli", status: "queued", route: "explore", effort: "quick", harness: null, title: "read both files", inputTokens: 0, cacheRead: 0 } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  try {
    writeFileSync(join(dir, "paper.md"), "# Paper\nhello\n");
    writeFileSync(join(dir, "data.csv"), "a,b\n1,2\n");
    const r = await cli(["run", "read both files", "--attach", join(dir, "paper.md"), "--attach", join(dir, "data.csv"), "--cwd", dir], {
      VICBOT_URL: `127.0.0.1:${stub.port}`,
      VICBOT_TOKEN: "secret",
    });
    expect(r.code).toBe(0);
    expect(uploads.map((u) => u.name)).toEqual(["paper.md", "data.csv"]);
    expect(uploads.every((u) => u.auth === "Bearer secret")).toBe(true);
    expect(uploads.every((u) => u.type === "application/octet-stream")).toBe(true);
    expect(uploads.map((u) => u.body)).toEqual(["# Paper\nhello\n", "a,b\n1,2\n"]);
    expect(events.length).toBe(1);
    expect(events[0]!.attachments).toEqual(["a0000000001", "a0000000002"]);
    expect(events[0]!.text).toBe("read both files");
    expect(events[0]!.fresh).toBe(true);
    expect(events[0]!.cwd).toBe(dir);
  } finally {
    stub.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a 2xx message response that cannot be parsed is reported as uncertain delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-uncertain-"));
  let uploads = 0;
  const stub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/attachments") {
        await req.text();
        uploads += 1;
        return Response.json({ attachment: { id: "a0000000001" } });
      }
      if (req.method === "POST" && url.pathname === "/v1/events") {
        await req.json();
        // A proxy or an older deployment can answer 200 with something that is not the event JSON.
        return new Response("<html>ok</html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  try {
    writeFileSync(join(dir, "note.md"), "hello\n");
    const r = await cli(["run", "read it", "--attach", join(dir, "note.md"), "--cwd", dir], { VICBOT_URL: `127.0.0.1:${stub.port}` });
    expect(r.code).toBe(1);
    expect(uploads).toBe(1);
    expect(r.err).toContain("non-JSON response");
    expect(r.err).toContain("may or may not have reached the daemon");
    expect(r.err).not.toContain("was rejected");
  } finally {
    stub.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A stub that holds the first attachment upload open until release() is called. */
function gatedUploadStub() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let seen!: () => void;
  const started = new Promise<void>((resolve) => (seen = resolve));
  let uploads = 0;
  const events: Record<string, unknown>[] = [];
  const stub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v1/attachments") {
        await req.text();
        uploads += 1;
        const id = `a${String(uploads).padStart(10, "0")}`;
        if (uploads === 1) {
          seen();
          await gate;
        }
        return Response.json({ attachment: { id } });
      }
      if (req.method === "POST" && url.pathname === "/v1/events") {
        events.push((await req.json()) as Record<string, unknown>);
        return Response.json({ task: { id: "t_cli", status: "queued", route: "explore", effort: "quick", harness: null, title: "x", inputTokens: 0, cacheRead: 0 } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { stub, release, started, events, uploads: () => uploads };
}

test.skipIf(process.platform === "win32")("a file replaced by a FIFO after preflight is refused, not read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-fifo-"));
  const first = join(dir, "first.md");
  const second = join(dir, "second.md");
  writeFileSync(first, "first\n");
  writeFileSync(second, "second\n");
  const g = gatedUploadStub();
  let run: ReturnType<typeof cli> | null = null;
  try {
    run = cli(["run", "read both", "--attach", first, "--attach", second], { VICBOT_URL: `127.0.0.1:${g.stub.port}` }, 10_000);
    await Promise.race([g.started, Bun.sleep(5_000).then(() => { throw new Error("the first upload did not start"); })]);
    rmSync(second);
    const made = Bun.spawnSync(["mkfifo", second]);
    expect(made.exitCode).toBe(0);
    g.release();
    const r = await run;
    expect(r.code).toBe(1);
    expect(r.err).toContain("is no longer a regular file");
    expect(r.err).toContain("a0000000001");
    expect(g.uploads()).toBe(1);
    expect(g.events.length).toBe(0);
  } finally {
    g.release();
    g.stub.stop(true);
    await run?.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file resized after preflight is refused instead of uploading a prefix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-shrink-"));
  const first = join(dir, "first.md");
  const second = join(dir, "second.md");
  writeFileSync(first, "first\n");
  writeFileSync(second, "second\n");
  const g = gatedUploadStub();
  let run: ReturnType<typeof cli> | null = null;
  try {
    run = cli(["run", "read both", "--attach", first, "--attach", second], { VICBOT_URL: `127.0.0.1:${g.stub.port}` }, 10_000);
    await Promise.race([g.started, Bun.sleep(5_000).then(() => { throw new Error("the first upload did not start"); })]);
    writeFileSync(second, "sec");
    g.release();
    const r = await run;
    expect(r.code).toBe(1);
    expect(r.err).toContain("changed after it was checked");
    expect(r.err).toContain("a0000000001");
    expect(g.uploads()).toBe(1);
    expect(g.events.length).toBe(0);
  } finally {
    g.release();
    g.stub.stop(true);
    await run?.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a same-sized replacement file after preflight is refused by identity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-replace-"));
  const first = join(dir, "first.md");
  const second = join(dir, "second.md");
  const other = join(dir, "other.md");
  writeFileSync(first, "first\n");
  writeFileSync(second, "second\n");
  const g = gatedUploadStub();
  let run: ReturnType<typeof cli> | null = null;
  try {
    run = cli(["run", "read both", "--attach", first, "--attach", second], { VICBOT_URL: `127.0.0.1:${g.stub.port}` }, 10_000);
    await Promise.race([g.started, Bun.sleep(5_000).then(() => { throw new Error("the first upload did not start"); })]);
    writeFileSync(other, "SECOND\n");
    renameSync(other, second);
    g.release();
    const r = await run;
    expect(r.code).toBe(1);
    expect(r.err).toContain("changed after it was checked");
    expect(r.err).toContain("a0000000001");
    expect(g.uploads()).toBe(1);
    expect(g.events.length).toBe(0);
  } finally {
    g.release();
    g.stub.stop(true);
    await run?.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unsupported file or a directory is refused before any upload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-refuse-"));
  mkdirSync(join(dir, "folder"));
  writeFileSync(join(dir, "tool.exe"), "MZ");
  writeFileSync(join(dir, "empty.md"), "");
  let uploads = 0;
  const stub = Bun.serve({
    port: 0,
    fetch() {
      uploads += 1;
      return Response.json({ attachment: { id: "a0000000009" } });
    },
  });
  try {
    const env = { VICBOT_URL: `127.0.0.1:${stub.port}` };
    const type = await cli(["run", "x", "--attach", join(dir, "tool.exe")], env);
    expect(type.code).toBe(1);
    expect(type.err).toContain("unsupported file type .exe");
    const folder = await cli(["run", "x", "--attach", join(dir, "folder")], env);
    expect(folder.code).toBe(1);
    expect(folder.err).toContain("is not a regular file");
    const empty = await cli(["run", "x", "--attach", join(dir, "empty.md")], env);
    expect(empty.code).toBe(1);
    expect(empty.err).toContain("is empty");
    expect(uploads).toBe(0);
  } finally {
    stub.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed second upload sends no message and names the files already uploaded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-partial-"));
  let uploads = 0;
  let events = 0;
  let deletes = 0;
  const stub = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/delete")) deletes += 1;
      else if (url.pathname === "/v1/attachments") {
        uploads += 1;
        if (uploads > 1) return Response.json({ error: "the file store is full" }, { status: 409 });
      } else if (url.pathname === "/v1/events") events += 1;
      return Response.json({ attachment: { id: "a0000000001" } });
    },
  });
  try {
    writeFileSync(join(dir, "one.md"), "one\n");
    writeFileSync(join(dir, "two.md"), "two\n");
    const r = await cli(["run", "x", "--attach", join(dir, "one.md"), "--attach", join(dir, "two.md")], {
      VICBOT_URL: `127.0.0.1:${stub.port}`,
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("the file store is full");
    expect(r.err).toContain("a0000000001");
    expect(r.err).toContain("no message was sent");
    expect(events).toBe(0);
    expect(deletes).toBe(0);
  } finally {
    stub.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an upload redirect is refused instead of forwarded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-redirect-"));
  const paths: string[] = [];
  const stub = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      paths.push(url.pathname);
      if (url.pathname === "/v1/attachments") return new Response(null, { status: 302, headers: { location: "/followed" } });
      return new Response("followed", { status: 200 });
    },
  });
  try {
    writeFileSync(join(dir, "note.md"), "hello\n");
    const r = await cli(["run", "x", "--attach", join(dir, "note.md")], { VICBOT_URL: `127.0.0.1:${stub.port}` });
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot upload");
    expect(paths).toEqual(["/v1/attachments"]);
  } finally {
    stub.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vic export writes the daemon's bytes unchanged and refuses an unknown format", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-export-"));
  const paths: string[] = [];
  const html = "<!doctype html><title>reading copy</title>";
  const stub = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      paths.push(url.pathname + url.search);
      return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  try {
    const target = join(dir, "nested", "reading.html");
    const ok = await cli(["export", "t_root", "--format", "html", "--out", target], { VICBOT_URL: `127.0.0.1:${stub.port}` });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`wrote ${target}`);
    expect(readFileSync(target, "utf8")).toBe(html);
    expect(paths).toEqual(["/v1/tasks/t_root/evidence?format=html"]);

    const bad = await cli(["export", "t_root", "--format", "pdf"], { VICBOT_URL: `127.0.0.1:${stub.port}` });
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("format must be md, json, html, bibtex or ris");
    expect(paths).toHaveLength(1);
  } finally {
    stub.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serve refuses an invalid daily cap before it opens the data directory", async () => {
  const home = mkdtempSync(join(tmpdir(), "vicbot-cli-cap-"));
  try {
    const r = await cli(["serve"], { VICBOT_HOME: home, VICBOT_PORT: "47839", VICBOT_DAILY_CAP: "lots" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("VICBOT_DAILY_CAP");
    expect(existsSync(join(home, "daemon.lock.db"))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("only a loopback daemon is treated as local", () => {
  expect(daemonIsLocal("http://127.0.0.1:7420")).toBe(true);
  expect(daemonIsLocal("http://localhost:7420")).toBe(true);
  expect(daemonIsLocal("http://localhost.:7420")).toBe(true);
  expect(daemonIsLocal("http://[::1]:7420")).toBe(true);
  expect(daemonIsLocal("http://192.168.1.10:7420")).toBe(false);
  expect(daemonIsLocal("https://vicbot.example.com")).toBe(false);
  expect(daemonIsLocal("machine.internal:7420")).toBe(false);
});

test("say attaches files to an existing task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-cli-say-"));
  const events: Record<string, unknown>[] = [];
  const stub = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/attachments") return Response.json({ attachment: { id: "a0000000003" } });
      if (url.pathname === "/v1/events") {
        events.push((await req.json()) as Record<string, unknown>);
        return Response.json({ note: { id: "n1", taskId: "t1" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  try {
    writeFileSync(join(dir, "note.md"), "note\n");
    const r = await cli(["say", "compare with this", "--task", "t1", "--attach", join(dir, "note.md")], {
      VICBOT_URL: `127.0.0.1:${stub.port}`,
    });
    expect(r.code).toBe(0);
    expect(events.length).toBe(1);
    expect(events[0]!.taskId).toBe("t1");
    expect(events[0]!.attachments).toEqual(["a0000000003"]);
  } finally {
    stub.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
