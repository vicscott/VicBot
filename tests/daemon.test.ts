import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AlreadyRunning, acquireLock } from "../src/daemon/lock";

const ROOT = resolve(import.meta.dir, "..");
const children: ReturnType<typeof Bun.spawn>[] = [];

// These tests spawn real daemons; boot plus a drained stop can exceed Bun's 5 s default.
setDefaultTimeout(30_000);

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
});

function home(): string {
  return mkdtempSync(join(tmpdir(), "vicbot-daemon-"));
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port ?? 0;
  probe.stop(true);
  return port;
}

test("CLI start, status and stop manage one background daemon across invocations", async () => {
  const testHome = home();
  const port = await freePort();
  const env = {
    ...process.env,
    VICBOT_HOME: testHome,
    VICBOT_MEMORY_DIR: join(testHome, "memory"),
    VICBOT_PORT: String(port),
    VICBOT_HOST: "127.0.0.1",
    VICBOT_LOCAL_TRUST: "1",
    VICBOT_RELAY_SSH: "",
    VICBOT_HARNESSES: "null",
  };
  delete (env as NodeJS.ProcessEnv).VICBOT_URL;
  const command = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, join(ROOT, "src/cli.ts"), ...args], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    const [exit, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, error).toBe(0);
    return output;
  };
  try {
    expect(await command("--help")).toContain("vicbot start");
    const results = await Promise.all([command("start"), command("start")]);
    const { pid } = await healthy(port);
    expect(results.every((output) => output.includes(`PID ${pid}`))).toBe(true);
    expect(JSON.parse(await command("status", "--json")).pid).toBe(pid);
    expect(await command("stop")).toContain("已停止");
    expect(JSON.parse(await command("status", "--json")).state).toBe("stopped");
    expect(await command("stop")).toContain("已停止");
  } finally {
    await command("stop");
  }
});

function daemon(dataDir: string, port: number, harness = "null", extraEnv: Record<string, string> = {}): ReturnType<typeof Bun.spawn> {
  const child = Bun.spawn([process.execPath, join(ROOT, "src/cli.ts"), "serve"], {
    cwd: ROOT,
    env: {
      ...process.env,
      VICBOT_HOME: dataDir,
      VICBOT_MEMORY_DIR: join(dataDir, "memory"),
      VICBOT_PORT: String(port),
      VICBOT_HOST: "127.0.0.1",
      VICBOT_LOCAL_TRUST: "1",
      VICBOT_HARNESSES: harness,
      VICBOT_SHUTDOWN_GRACE_MS: "1500",
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  return child;
}

async function healthy(port: number, ms = 20_000): Promise<Record<string, unknown>> {
  const end = Date.now() + ms;
  let last = "no answer";
  while (Date.now() < end) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.ok) return (await res.json()) as Record<string, unknown>;
      last = `status ${res.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await Bun.sleep(100);
  }
  throw new Error(`daemon on ${port} did not become healthy: ${last}`);
}

async function waitExit(child: ReturnType<typeof Bun.spawn>, ms = 15_000): Promise<number | null> {
  const result = await Promise.race([child.exited, Bun.sleep(ms).then(() => "timeout" as const)]);
  if (result === "timeout") throw new Error("daemon did not exit in time");
  return result;
}

async function postEvent(port: number, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: crypto.randomUUID(), ...payload }),
  });
  if (!res.ok) throw new Error(`event failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as Record<string, unknown>;
}

async function tasks(port: number): Promise<{ id: string; status: string }[]> {
  return (await (await fetch(`http://127.0.0.1:${port}/v1/tasks`)).json()) as { id: string; status: string }[];
}

async function taskDetail(port: number, id: string): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/tasks/${id}`);
  if (!res.ok) throw new Error(`task detail failed: ${res.status} ${await res.text()}`);
  return res.json();
}

/** A small real-HTTP client for scope probes; the response body is returned even on 401/403. */
async function apiJson<T = unknown>(port: number, path: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: res.status, body: body as T };
}

async function openStream(port: number, token: string): Promise<{ reader: ReadableStreamDefaultReader<Uint8Array>; abort: () => void }> {
  const control = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/v1/stream`, { headers: { authorization: `Bearer ${token}` }, signal: control.signal });
  if (!res.ok || !res.body) throw new Error(`stream failed: ${res.status} ${await res.text()}`);
  const reader = res.body.getReader();
  const ready = await reader.read();
  const text = ready.value ? new TextDecoder().decode(ready.value) : "";
  if (!text.includes(": ready")) throw new Error(`stream did not start: ${text}`);
  return { reader, abort: () => control.abort() };
}

/** Keep reading until the server closes the body; false means it was still open at the deadline. */
async function closedWithin(reader: ReadableStreamDefaultReader<Uint8Array>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const ended = (async () => {
    try {
      while (!(await reader.read()).done) {}
      return true;
    } catch {
      return false;
    }
  })();
  const result = await Promise.race([ended, deadline]);
  clearTimeout(timer);
  return result;
}

async function waitTaskStatus(port: number, id: string, statuses: string[], ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const task = (await tasks(port)).find((t) => t.id === id);
    if (task && statuses.includes(task.status)) return;
    await Bun.sleep(100);
  }
  throw new Error(`task ${id} did not reach ${statuses.join("/")}`);
}

async function waitFile(path: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (existsSync(path)) return;
    await Bun.sleep(50);
  }
  throw new Error(`${path} was not written`);
}

interface QueueView {
  items: { key: string; kind: string; title: string; important: boolean; decision: string | null }[];
  recent: { title: string; decision: string | null }[];
  truncated: boolean;
}

async function queue(port: number): Promise<QueueView> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/decisions`);
  if (!res.ok) throw new Error(`queue failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as QueueView;
}

function processState(pid: number): string | null {
  if (process.platform === "win32") return null;
  const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat="]);
  if (result.exitCode !== 0) return null;
  const text = result.stdout.toString().trim();
  return text ? text.split("\n")[0]!.trim() : null;
}

async function waitDead(pid: number, ms = 6000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const state = processState(pid);
    if (state === null || state.startsWith("Z")) return true;
    await Bun.sleep(100);
  }
  return false;
}

test("the data-directory lock is exclusive and reusable", () => {
  const path = join(home(), "daemon.lock.db");
  const first = acquireLock(path);
  expect(() => acquireLock(path)).toThrow(AlreadyRunning);
  first.release();
  const second = acquireLock(path);
  second.release();
});

test("a corrupt lock file surfaces the real fault, not 'already running'", () => {
  const path = join(home(), "daemon.lock.db");
  writeFileSync(path, "this is not a sqlite database");
  let error: unknown;
  try {
    acquireLock(path).release();
  } catch (err) {
    error = err;
  }
  expect(error).toBeDefined();
  expect(error).not.toBeInstanceOf(AlreadyRunning);
});

test("simultaneous starts leave exactly one owner", async () => {
  for (let round = 0; round < 3; round += 1) {
    const dataDir = home();
    const ports = [await freePort(), await freePort()];
    const procs = ports.map((port) => daemon(dataDir, port));
    const settle = async (port: number, child: ReturnType<typeof Bun.spawn>): Promise<string> => {
      const end = Date.now() + 10_000;
      while (Date.now() < end) {
        if (child.exitCode !== null) return child.exitCode === 2 ? "exit2" : `exit${child.exitCode}`;
        try {
          const res = await fetch(`http://127.0.0.1:${port}/healthz`);
          if (res.ok) return "up";
        } catch {}
        await Bun.sleep(100);
      }
      return "timeout";
    };
    const results = await Promise.all(ports.map((port, i) => settle(port, procs[i]!)));
    expect(results.sort()).toEqual(["exit2", "up"]);
    for (const proc of procs) if (proc.exitCode === null) proc.kill("SIGTERM");
    await Promise.all(procs.map((proc) => waitExit(proc, 10_000).catch(() => null)));
  }
});

test("a second daemon exits 2 and leaves the owner untouched", async () => {
  const dataDir = home();
  const port = await freePort();
  const first = daemon(dataDir, port);
  const health = await healthy(port);
  expect(health.ok).toBe(true);
  expect(typeof health.version).toBe("string");

  // Production mode by default: no Bun dev-server script or asset URLs.
  const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  expect(page).not.toContain("data-bun-dev-server-script");
  expect(page).not.toContain("/_bun/");

  const second = daemon(dataDir, await freePort());
  expect(await waitExit(second)).toBe(2);
  expect(await new Response(second.stderr as ReadableStream<Uint8Array>).text()).toContain("already owns");

  const again = (await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()) as { ok: boolean };
  expect(again.ok).toBe(true);

  first.kill("SIGTERM");
  expect(await waitExit(first)).toBe(0);
});

test("SIGTERM drains, keeps the task, and a restart reuses the data directory", async () => {
  const dataDir = home();
  const port = await freePort();
  const first = daemon(dataDir, port);
  await healthy(port);

  const created = (await postEvent(port, { type: "say", text: "explain quickly what a monad is", fresh: true })) as { task?: { id: string } };
  const id = created.task?.id;
  expect(id).toBeTruthy();
  await waitTaskStatus(port, id!, ["done"], 20_000);
  const beforeRestart = await taskDetail(port, id!);

  first.kill("SIGTERM");
  expect(await waitExit(first)).toBe(0);
  expect(existsSync(join(dataDir, "vicbot-v1.db"))).toBe(true);

  const logPath = join(dataDir, "logs", "vicbot.jsonl");
  expect(existsSync(logPath)).toBe(true);
  const events = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { event: string }).event);
  expect(events).toContain("daemon.starting");
  expect(events).toContain("daemon.started");
  expect(events).toContain("daemon.stopping");
  expect(events).toContain("daemon.stopped");

  const restarted = daemon(dataDir, port);
  await healthy(port);
  expect((await tasks(port)).some((t) => t.id === id)).toBe(true);
  expect(await taskDetail(port, id!)).toEqual(beforeRestart);
  restarted.kill("SIGTERM");
  expect(await waitExit(restarted)).toBe(0);
});

test("the decision queue is exposed, mutable through events, and survives a restart", async () => {
  const dataDir = home();
  const port = await freePort();
  const first = daemon(dataDir, port);
  await healthy(port);
  const caps = ((await (await fetch(`http://127.0.0.1:${port}/v1/meta`)).json()) as { capabilities: Record<string, boolean | object> }).capabilities;
  expect(caps.decisions).toBe(true);
  for (const key of ["usage", "library", "market", "watches", "sources", "citations"]) expect(caps[key]).toBe(true);

  const added = (await postEvent(port, { type: "decision-add", title: "Pick a cohort", detail: "Two are ready.", options: ["Discovery", "Validation"] })) as unknown as QueueView;
  const item = added.items.find((i) => i.kind === "manual");
  expect(item?.title).toBe("Pick a cohort");
  expect(added.items.length).toBe(1);

  const starred = (await postEvent(port, { type: "decision-important", key: item!.key, important: true })) as unknown as QueueView;
  expect(starred.items.find((i) => i.key === item!.key)?.important).toBe(true);

  const decided = (await postEvent(port, { type: "decision-decide", key: item!.key, decision: "o2" })) as unknown as QueueView;
  expect(decided.items.some((i) => i.key === item!.key)).toBe(false);
  expect(decided.recent[0]?.decision).toBe("Validation");

  await postEvent(port, { type: "decision-add", title: "Persist across restart" });

  first.kill("SIGTERM");
  expect(await waitExit(first)).toBe(0);

  const restarted = daemon(dataDir, port);
  await healthy(port);
  const after = await queue(port);
  expect(after.items.some((i) => i.title === "Persist across restart")).toBe(true);
  expect(after.recent.some((i) => i.title === "Pick a cohort" && i.decision === "Validation")).toBe(true);
  expect(after.truncated).toBe(false);

  restarted.kill("SIGTERM");
  expect(await waitExit(restarted)).toBe(0);
});

test("the default WeChat plugin can be removed and reinstalled across daemon restarts", async () => {
  const testHome = home();
  const port = await freePort();
  const callbackPort = await freePort();
  const env = {
    VICBOT_RELAY_SSH: "",
    VICBOT_TELEGRAM_TOKEN: "",
    VICBOT_WECHAT_TOKEN: "local-test-token",
    VICBOT_WECHAT_AES_KEY: "",
    VICBOT_WECHAT_APP_ID: "",
    VICBOT_WECHAT_APP_SECRET: "",
    VICBOT_WECHAT_PUBLIC_HOST: `127.0.0.1:${callbackPort}`,
    VICBOT_WECHAT_CALLBACK_HOST: "127.0.0.1",
    VICBOT_WECHAT_CALLBACK_PORT: String(callbackPort),
    VICBOT_WECHAT_PATH: "/wechat",
    VICBOT_WECHAT_REQUIRE_SAFE: "0",
    VICBOT_WECOM_TOKEN: "",
    VICBOT_WEIXIN_BOT_TOKEN: "",
  };
  const path = "/v1/market/wechat-connection";
  const callback = `http://127.0.0.1:${callbackPort}/wechat`;
  const first = daemon(testHome, port, "null", env);
  await healthy(port);
  expect((await apiJson(port, path)).body).toMatchObject({ installed: true, officialAccount: true });
  expect((await fetch(callback)).status).toBe(400);
  expect((await apiJson(port, path, { method: "PUT", body: { installed: false } })).body).toMatchObject({ installed: false, officialAccount: true });
  await expect(fetch(callback)).rejects.toThrow();
  first.kill("SIGTERM");
  expect(await waitExit(first)).toBe(0);

  const restarted = daemon(testHome, port, "null", env);
  await healthy(port);
  expect((await apiJson(port, path)).body).toMatchObject({ installed: false, officialAccount: true });
  await expect(fetch(callback)).rejects.toThrow();
  expect((await apiJson(port, path, { method: "PUT", body: { installed: true } })).body).toMatchObject({ installed: true, officialAccount: true });
  expect((await fetch(callback)).status).toBe(400);
  restarted.kill("SIGTERM");
  expect(await waitExit(restarted)).toBe(0);
});

test("paired devices keep their scope across a restart and full scope can revoke them", async () => {
  const dataDir = home();
  const port = await freePort();
  const first = daemon(dataDir, port);
  await healthy(port);

  const mint = async (scope: "notify" | "standard" | "full") => {
    const code = await apiJson<{ code: string; expiresAt: number }>(port, "/v1/devices/code", { body: { scope } });
    expect(code.status).toBe(200);
    expect(code.body.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(code.body.expiresAt).toBeGreaterThan(Date.now());
    const paired = await apiJson<{ device: { id: string; name: string; scope: string }; token: string }>(port, "/v1/devices/pair", { body: { code: code.body.code, name: `${scope} device` } });
    expect(paired.status).toBe(200);
    expect(paired.body.device).toMatchObject({ name: `${scope} device`, scope });
    expect(paired.body.token).toStartWith("vb_");
    return { code: code.body.code, ...paired.body };
  };
  const notify = await mint("notify");
  const standard = await mint("standard");
  const full = await mint("full");

  // The code is one-time, including after a successful redemption.
  const replay = await apiJson<{ error: string }>(port, "/v1/devices/pair", { body: { code: notify.code, name: "replay" } });
  expect(replay.status).toBe(400);
  expect(replay.body.error).toContain("wrong, used or expired");

  const local = await apiJson<{ you: { device: string; scope: string } }>(port, "/v1/meta");
  expect(local.status).toBe(200);
  expect(local.body.you).toEqual({ device: "local", scope: "full" });

  first.kill("SIGTERM");
  expect(await waitExit(first)).toBe(0);

  // Loopback must stop being an implicit full device before token scopes can be observed.
  const restarted = daemon(dataDir, port, "null", { VICBOT_LOCAL_TRUST: "0" });
  await healthy(port);

  const anonymous = await apiJson<{ error: string }>(port, "/v1/tasks");
  expect(anonymous.status).toBe(401);
  expect(anonymous.body.error).toContain("pair this device first");
  expect((await apiJson(port, "/v1/tasks", { token: "vb_not_a_real_token" })).status).toBe(401);

  for (const paired of [notify, standard, full]) {
    const meta = await apiJson<{ you: { device: string; scope: string } }>(port, "/v1/meta", { token: paired.token });
    expect(meta.status).toBe(200);
    expect(meta.body.you).toEqual({ device: paired.device.id, scope: paired.device.scope });
  }

  // Notify reads, including through the EventSource-style query token, but cannot write.
  expect((await apiJson(port, "/v1/tasks", { token: notify.token })).status).toBe(200);
  expect((await apiJson(port, "/v1/decisions", { token: notify.token })).status).toBe(200);
  expect((await apiJson(port, `/v1/tasks?token=${encodeURIComponent(notify.token)}`)).status).toBe(200);
  const notifyWrite = await apiJson<{ error: string }>(port, "/v1/events", { token: notify.token, body: { type: "decision-add", title: "Notify must not write" } });
  expect(notifyWrite.status).toBe(403);
  expect(notifyWrite.body.error).toContain("notify device");
  expect((await apiJson(port, "/v1/devices", { token: notify.token })).status).toBe(403);
  expect((await apiJson(port, "/v1/devices/code", { token: notify.token, body: { scope: "notify" } })).status).toBe(403);

  // Standard writes ordinary state but cannot administer devices or plugins.
  expect((await apiJson(port, "/v1/events", { token: standard.token, body: { type: "decision-add", title: "Standard scope write" } })).status).toBe(200);
  const queue = await apiJson<{ items: { title: string }[] }>(port, "/v1/decisions", { token: notify.token });
  expect(queue.body.items.some((item) => item.title === "Standard scope write")).toBe(true);
  expect((await apiJson(port, "/v1/devices", { token: standard.token })).status).toBe(403);
  expect((await apiJson(port, "/v1/devices/code", { token: standard.token, body: { scope: "notify" } })).status).toBe(403);
  expect((await apiJson(port, "/v1/harness/reload", { token: standard.token, body: {} })).status).toBe(403);
  expect((await apiJson(port, "/v1/market/wechat-connection", { token: standard.token })).status).toBe(200);
  expect((await apiJson(port, "/v1/market/wechat-connection", { method: "PUT", token: standard.token, body: { installed: false } })).status).toBe(403);

  // Full sees the device records, can mint a code and reload plugins, and can revoke.
  const devices = await apiJson<{ id: string; scope: string; revoked: boolean }[]>(port, "/v1/devices", { token: full.token });
  expect(devices.status).toBe(200);
  expect(devices.body.map((device) => device.scope).sort()).toEqual(["full", "notify", "standard"]);
  expect((await apiJson(port, "/v1/devices/code", { token: full.token, body: { scope: "notify" } })).status).toBe(200);
  expect((await apiJson(port, "/v1/harness/reload", { token: full.token, body: {} })).status).toBe(200);

  const standardStream = await openStream(port, standard.token);
  try {
    expect((await apiJson(port, `/v1/devices/${standard.device.id}/revoke`, { token: full.token, body: {} })).status).toBe(200);
    // Revocation invalidates the token and closes streams that token already opened.
    expect(await closedWithin(standardStream.reader, 3000)).toBe(true);
    expect((await apiJson(port, "/v1/meta", { token: standard.token })).status).toBe(401);
    expect((await apiJson(port, "/v1/meta", { token: notify.token })).status).toBe(200);
    expect((await apiJson(port, "/v1/meta", { token: full.token })).status).toBe(200);
  } finally {
    standardStream.abort();
  }

  restarted.kill("SIGTERM");
  expect(await waitExit(restarted)).toBe(0);
});

test("long-term memory is readable over the API and its derived index rebuilds after a restart", async () => {
  const dataDir = home();
  const port = await freePort();
  const first = daemon(dataDir, port);
  await healthy(port);

  const notesDir = join(dataDir, "memory", "long", "notes");
  mkdirSync(notesDir, { recursive: true });
  writeFileSync(
    join(notesDir, "rag-note.md"),
    `---\nkey: rag-note\nsubject: passage-set\nupdated: 2026-11-28T10:00:00.000Z\nsource: t_api\n---\nRetrieval augmentation stores evidence chunks and recalls them by content terms.\n`,
  );

  const view = (await (await fetch(`http://127.0.0.1:${port}/v1/memory`)).json()) as {
    notes: { key: string; chunks: number }[];
    index: { status: string; notes: number; chunks: number; backend: string };
    truncated: boolean;
    catalog: string;
  };
  expect(view.index).toMatchObject({ backend: "sqlite-fts5", status: "fresh", notes: 1, chunks: 1 });
  expect(view.notes[0]).toMatchObject({ key: "rag-note", chunks: 1 });
  expect(view.truncated).toBe(false);
  expect(view.catalog).toContain("rag-note");

  const search = (await (await fetch(`http://127.0.0.1:${port}/v1/memory/search?q=${encodeURIComponent("retrieval evidence")}`)).json()) as {
    hits: { key: string; whole: boolean; why: string; excerpt: string }[];
    index: { status: string };
  };
  expect(search.index.status).toBe("fresh");
  expect(search.hits[0]).toMatchObject({ key: "rag-note", whole: false });
  expect(search.hits[0]!.why).toContain("shares terms:");
  expect(search.hits[0]!.excerpt).toContain("Retrieval augmentation");

  expect((await fetch(`http://127.0.0.1:${port}/v1/memory/search?q=`)).status).toBe(400);

  first.kill("SIGTERM");
  expect(await waitExit(first)).toBe(0);
  const restarted = daemon(dataDir, port);
  await healthy(port);
  const again = (await (await fetch(`http://127.0.0.1:${port}/v1/memory/search?q=retrieval`)).json()) as { hits: { key: string }[] };
  expect(again.hits.some((h) => h.key === "rag-note")).toBe(true);
  restarted.kill("SIGTERM");
  expect(await waitExit(restarted)).toBe(0);
});

test("SIGKILL leaves no stale lock", async () => {
  const dataDir = home();
  const port = await freePort();
  const first = daemon(dataDir, port);
  await healthy(port);
  first.kill("SIGKILL");
  await waitExit(first).catch(() => null);

  const restarted = daemon(dataDir, port);
  await healthy(port);
  restarted.kill("SIGTERM");
  expect(await waitExit(restarted)).toBe(0);
});

test("SIGKILL during work recovers the task and records the orphaned run", async () => {
  const dataDir = home();
  const port = await freePort();
  // Hold the null worker open long enough to kill the daemon while it is actually running.
  const first = daemon(dataDir, port, "null", { VICBOT_NULL_DELAY_MS: "10000" });
  await healthy(port);
  const created = (await postEvent(port, { type: "say", text: "Crash recovery probe: explain briefly what a functor is.", fresh: true })) as { task?: { id: string } };
  const id = created.task?.id;
  expect(id).toBeTruthy();
  await waitTaskStatus(port, id!, ["working"], 10_000);

  first.kill("SIGKILL");
  await waitExit(first).catch(() => null);

  const restarted = daemon(dataDir, port);
  await healthy(port);
  await waitTaskStatus(port, id!, ["done"], 20_000);
  const detail = (await taskDetail(port, id!)) as {
    task: { status: string; result: string | null };
    runs: { status: string; outcome: string | null; purpose: string; usageReported?: boolean }[];
    events: { event: { kind: string; from?: string; to?: string; reason?: string } }[];
  };
  expect(detail.task.status).toBe("done");
  expect(detail.task.result).toBeString();
  expect(detail.runs.map((run) => run.outcome)).toEqual(["orphaned", "pass"]);
  expect(detail.runs.map((run) => run.status)).toEqual(["ended", "ended"]);
  expect(detail.runs.map((run) => run.purpose)).toEqual(["work", "continue"]);
  expect(detail.runs[0]!.usageReported).toBe(false);
  expect(detail.runs[1]!.usageReported).toBe(true);
  expect(
    detail.events.some(
      (event) =>
        event.event.kind === "status" &&
        event.event.from === "working" &&
        event.event.to === "queued" &&
        event.event.reason === "recovering after a restart",
    ),
  ).toBe(true);

  const logs = readFileSync(join(dataDir, "logs", "vicbot.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { event: string; details?: { recovered?: number } });
  const started = logs.filter((row) => row.event === "daemon.started").at(-1);
  expect(started?.details?.recovered).toBe(1);

  restarted.kill("SIGTERM");
  expect(await waitExit(restarted)).toBe(0);
});

test("a third-party stdio plugin completes a task", async () => {
  const dataDir = home();
  const port = await freePort();
  const child = daemon(dataDir, port, "echo", { VICBOT_HARNESS_DIR: join(ROOT, "examples/harness-echo") });
  await healthy(port);
  const created = (await postEvent(port, { type: "say", text: "Echo plugin: explain briefly how the plugin path works.", fresh: true })) as { task?: { id: string } };
  const id = created.task?.id;
  expect(id).toBeTruthy();
  await waitTaskStatus(port, id!, ["done"], 20_000);
  const detail = (await taskDetail(port, id!)) as {
    task: { harness: string; result: string | null };
    runs: { harness: string; status: string; outcome: string | null; purpose: string }[];
  };
  expect(detail.task.harness).toBe("echo");
  expect(detail.task.result).toContain("Echo:");
  expect(detail.runs).toHaveLength(1);
  expect(detail.runs[0]).toMatchObject({ harness: "echo", status: "ended", outcome: "pass", purpose: "work" });
  child.kill("SIGTERM");
  expect(await waitExit(child)).toBe(0);
});

test("SIGTERM during a hanging probe exits 0 and kills the probe and its descendants", async () => {
  const dataDir = home();
  const dir = join(dataDir, "harness", "slow");
  mkdirSync(dir, { recursive: true });
  const pidFile = join(dir, "pids");
  const code = `const fs = require("node:fs"); const g = Bun.spawn([process.execPath, "-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n" + g.pid + "\\n"); process.on("SIGTERM", () => {}); setTimeout(() => {}, 30000)`;
  writeFileSync(
    join(dir, "harness.json"),
    JSON.stringify({ id: "slow", name: "slow", protocol: "1.0", entry: { kind: "stdio", cmd: [process.execPath, "-e", code] }, probe: [], routes: ["explore"], roles: ["worker"], test: true }),
  );

  const port = await freePort();
  const child = daemon(dataDir, port, "slow");
  await waitFile(pidFile, 15_000);
  const [pid, grandchild] = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);

  const started = Date.now();
  child.kill("SIGTERM");
  expect(await waitExit(child, 10_000)).toBe(0);
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(await waitDead(pid!)).toBe(true);
  expect(await waitDead(grandchild!)).toBe(true);
});

test("SIGTERM drains a harness that ignores SIGTERM", async () => {
  const dataDir = home();
  const dir = join(dataDir, "harness", "stubborn");
  mkdirSync(dir, { recursive: true });
  const pidFile = join(dir, "pid");
  writeFileSync(
    join(dir, "harness.json"),
    JSON.stringify({
      id: "stubborn",
      name: "stubborn",
      protocol: "1.0",
      entry: { kind: "stdio", cmd: [process.execPath, "run", "./main.ts"] },
      probe: ["--version"],
      capabilities: { system: "preamble", web: false },
      routes: ["explore", "build", "operate"],
      serves: [{}],
      roles: ["worker"],
      rank: 1,
      cost: "free",
      test: true,
    }),
  );
  writeFileSync(
    join(dir, "main.ts"),
    `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("stubborn 1.0.0"); process.exit(0); }
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
for await (const line of createInterface({ input: process.stdin, terminal: false })) {
  let m: Record<string, unknown>;
  try { m = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
  if (m.t === "hello") console.log(JSON.stringify({ t: "ready", session: "stubborn-1" }));
}
`,
  );

  const port = await freePort();
  const child = daemon(dataDir, port, "stubborn");
  await healthy(port);
  const created = (await postEvent(port, { type: "say", text: "do something long", fresh: true, route: "explore", effort: "quick" })) as { task?: { id: string } };
  expect(created.task?.id).toBeTruthy();
  await waitFile(pidFile, 20_000);
  const pid = Number(readFileSync(pidFile, "utf8"));

  child.kill("SIGTERM");
  expect(await waitExit(child, 20_000)).toBe(0);
  expect(await waitDead(pid)).toBe(true);
});
