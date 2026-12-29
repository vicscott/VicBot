import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const children: ReturnType<typeof Bun.spawn>[] = [];
setDefaultTimeout(30_000);

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
});

function home(): string {
  return mkdtempSync(join(tmpdir(), "vicbot-reading-handoff-http-"));
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port ?? 0;
  probe.stop(true);
  return port;
}

function daemon(dataDir: string, port: number, env: Record<string, string> = {}): ReturnType<typeof Bun.spawn> {
  const child = Bun.spawn([process.execPath, "--preload", join(ROOT, "tests/fixtures/ordinal.ts"), join(ROOT, "src/cli.ts"), "serve"], {
    cwd: ROOT,
    env: {
      ...process.env,
      VICBOT_HOME: dataDir,
      VICBOT_MEMORY_DIR: join(dataDir, "memory"),
      VICBOT_PORT: String(port),
      VICBOT_HOST: "127.0.0.1",
      VICBOT_HARNESSES: "null",
      VICBOT_SEMANTIC_FIXTURE: "1",
      VICBOT_SHUTDOWN_GRACE_MS: "1500",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  return child;
}

async function healthy(port: number, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  let last = "no answer";
  while (Date.now() < end) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (response.ok) return;
      last = `status ${response.status}`;
    } catch (error) {
      last = (error as Error).message;
    }
    await Bun.sleep(100);
  }
  throw new Error(`daemon did not become healthy: ${last}`);
}

async function waitExit(child: ReturnType<typeof Bun.spawn>, ms = 15_000): Promise<number | null> {
  const result = await Promise.race([child.exited, Bun.sleep(ms).then(() => "timeout" as const)]);
  if (result === "timeout") throw new Error("daemon did not exit in time");
  return result;
}

async function api<T = unknown>(
  port: number,
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: response.status, body: body as T };
}

async function mint(port: number, name: string): Promise<{ token: string; id: string }> {
  const code = await api<{ code: string }>(port, "/v1/devices/code", { body: { scope: "full" } });
  expect(code.status).toBe(200);
  const paired = await api<{ token: string; device: { id: string } }>(port, "/v1/devices/pair", { body: { code: code.body.code, name } });
  expect(paired.status).toBe(200);
  return { token: paired.body.token, id: paired.body.device.id };
}

test("a real HTTP daemon keeps an unhanded reading private, then continues the same task across credentials and restarts", async () => {
  const dir = home();
  const port = await freePort();
  const stop = async (child: ReturnType<typeof daemon>) => {
    child.kill("SIGTERM");
    expect(await waitExit(child)).toBe(0);
  };

  let child = daemon(dir, port, { VICBOT_LOCAL_TRUST: "1" });
  await healthy(port);
  const phone = (await mint(port, "phone")).token;
  const desktopPaired = await mint(port, "desktop");
  const desktop = desktopPaired.token;
  const desktopId = desktopPaired.id;
  expect(phone).not.toBe(desktop);
  await stop(child);

  // From here the host is not an implicit full device: every assertion is a real bearer token.
  child = daemon(dir, port, { VICBOT_LOCAL_TRUST: "0" });
  await healthy(port);
  const talk = await api<{ conversation: { id: string } }>(port, "/v1/events", {
    token: phone,
    body: { type: "talk.create", id: crypto.randomUUID() },
  });
  expect(talk.status).toBe(200);
  const conversationId = talk.body.conversation.id;
  const ids: string[] = [];
  for (const name of ["blue", "green", "orange"]) {
    const shared = await api<{ taskId: string }>(port, "/v1/events", {
      token: phone,
      body: { type: "say", id: crypto.randomUUID(), conversationId, share: true, read: true, text: `https://mp.weixin.qq.com/s/${name}` },
    });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    ids.push(shared.body.taskId);
  }
  expect(new Set(ids).size).toBe(3);
  await stop(child);

  child = daemon(dir, port, { VICBOT_LOCAL_TRUST: "0", ORDINAL_TARGET: ids[1]! });
  await healthy(port);

  // Isolation before authorization: the desktop sees the conversation, but cannot continue the reading.
  const before = await api<{ error: string }>(port, "/v1/events", {
    token: desktop,
    body: { type: "say", id: crypto.randomUUID(), conversationId, text: "第二篇讲了什么" },
  });
  expect(before.status).toBe(403);
  expect(before.body.error).toContain("another device or channel");

  // A full-scope desktop cannot mint its own handoff for the phone's reading.
  const foreignOffer = await api<{ error: string }>(port, "/v1/readings/handoff", {
    token: desktop,
    body: { taskId: ids[1]! },
  });
  expect(foreignOffer.status).toBe(403);
  expect(foreignOffer.body.error).toContain("owns this reading");

  const offer = await api<{ code: string; handoff: { id: string; taskId: string; state: string } }>(port, "/v1/readings/handoff", {
    token: phone,
    body: { taskId: ids[1]! },
  });
  expect(offer.status, JSON.stringify(offer.body)).toBe(200);
  expect(offer.body.code).toHaveLength(8);
  expect(offer.body.handoff).toMatchObject({ taskId: ids[1], state: "offered" });
  await stop(child);

  // The one-time code survives the restart but is still inert until the other device redeems it.
  child = daemon(dir, port, { VICBOT_LOCAL_TRUST: "0", ORDINAL_TARGET: ids[1]! });
  await healthy(port);
  expect((await api(port, "/v1/events", {
    token: desktop,
    body: { type: "say", id: crypto.randomUUID(), conversationId, text: "第二篇讲了什么" },
  })).status).toBe(403);
  expect((await api(port, "/v1/readings/handoff/redeem", { token: desktop, body: { code: "ZZZZZZZZ" } })).status).toBe(400);
  expect((await api(port, "/v1/readings/handoff/redeem", { token: phone, body: { code: offer.body.code } })).status).toBe(409);

  const redeemed = await api<{
    handoff: { id: string; targetDevice: string; state: string };
    task: { id: string; goal: string };
    source: { id: string; title: string | null; url: string };
    conversation: { id: string };
    decisions: { goal: string; constraints: string[] };
  }>(port, "/v1/readings/handoff/redeem", { token: desktop, body: { code: offer.body.code } });
  expect(redeemed.status, JSON.stringify(redeemed.body)).toBe(200);
  expect(redeemed.body.handoff).toMatchObject({ targetDevice: desktopId, state: "redeemed" });
  expect(redeemed.body.task.id).toBe(ids[1]!);
  expect(redeemed.body.conversation.id).toBe(conversationId);
  expect(redeemed.body.source).toMatchObject({ id: expect.any(String), title: null, url: "https://mp.weixin.qq.com/s/green" });
  expect(redeemed.body.decisions.goal).toBe(redeemed.body.task.goal);

  const continued = await api<{ row: { taskId: string; conversationId: string } }>(port, "/v1/events", {
    token: desktop,
    body: { type: "say", id: crypto.randomUUID(), conversationId, text: "第二篇讲了什么", clientMsgId: "fixture-handoff" },
  });
  expect(continued.status, JSON.stringify(continued.body)).toBe(200);
  expect(continued.body.row).toMatchObject({ conversationId, taskId: ids[1]! });
  await stop(child);

  // The redeemed grant is durable; the same desktop continues after another restart.
  child = daemon(dir, port, { VICBOT_LOCAL_TRUST: "0", ORDINAL_TARGET: ids[1]! });
  await healthy(port);
  const afterRestart = await api<{ row: { taskId: string } }>(port, "/v1/events", {
    token: desktop,
    body: { type: "say", id: crypto.randomUUID(), conversationId, text: "第二篇讲了什么", clientMsgId: "fixture-handoff-2" },
  });
  expect(afterRestart.status, JSON.stringify(afterRestart.body)).toBe(200);
  expect(afterRestart.body.row.taskId).toBe(ids[1]!);

  // Revocation from the original device closes the route without changing the owner's own access.
  const revoked = await api(port, `/v1/readings/handoff/${offer.body.handoff.id}/revoke`, { token: phone, body: {} });
  expect(revoked.status).toBe(200);
  const denied = await api<{ error: string }>(port, "/v1/events", {
    token: desktop,
    body: { type: "say", id: crypto.randomUUID(), conversationId, text: "第二篇讲了什么" },
  });
  expect(denied.status).toBe(403);
  const ownerStillWorks = await api<{ row: { taskId: string } }>(port, "/v1/events", {
    token: phone,
    body: { type: "say", id: crypto.randomUUID(), conversationId, text: "第二篇讲了什么", clientMsgId: "fixture-owner" },
  });
  expect(ownerStillWorks.status, JSON.stringify(ownerStillWorks.body)).toBe(200);
  expect(ownerStillWorks.body.row.taskId).toBe(ids[1]!);
  await stop(child);
});

test("a handoff code issued against an old source version is refused over HTTP after restart", async () => {
  const dir = home();
  const port = await freePort();
  const stop = async (child: ReturnType<typeof daemon>) => {
    child.kill("SIGTERM");
    expect(await waitExit(child)).toBe(0);
  };
  let child = daemon(dir, port, { VICBOT_LOCAL_TRUST: "1" });
  await healthy(port);
  const phone = (await mint(port, "phone")).token;
  const desktop = (await mint(port, "desktop")).token;
  await stop(child);

  child = daemon(dir, port, { VICBOT_LOCAL_TRUST: "0" });
  await healthy(port);
  const talk = await api<{ conversation: { id: string } }>(port, "/v1/events", { token: phone, body: { type: "talk.create", id: crypto.randomUUID() } });
  const conversationId = talk.body.conversation.id;
  const shared = await api<{ taskId: string }>(port, "/v1/events", {
    token: phone,
    body: { type: "say", id: crypto.randomUUID(), conversationId, share: true, read: true, text: "https://mp.weixin.qq.com/s/versioned" },
  });
  expect(shared.status).toBe(200);
  const offer = await api<{ code: string }>(port, "/v1/readings/handoff", { token: phone, body: { taskId: shared.body.taskId } });
  expect(offer.status).toBe(200);
  await stop(child);

  // Simulate another save of the same source while the host is down, as a real second import would.
  const sql = new Database(join(dir, "vicbot-v1.db"));
  try {
    const row = sql.query("SELECT id, data FROM library LIMIT 1").get() as { id: string; data: string };
    const item = JSON.parse(row.data) as { updatedAt: number };
    item.updatedAt += 1_000;
    sql.query("UPDATE library SET data=? WHERE id=?").run(JSON.stringify(item), row.id);
  } finally {
    sql.close();
  }

  child = daemon(dir, port, { VICBOT_LOCAL_TRUST: "0" });
  await healthy(port);
  const refused = await api<{ error: string }>(port, "/v1/readings/handoff/redeem", { token: desktop, body: { code: offer.body.code } });
  expect(refused.status).toBe(409);
  expect(refused.body.error).toContain("source changed");
  const stillPrivate = await api<{ error: string }>(port, "/v1/events", {
    token: desktop,
    body: { type: "say", id: crypto.randomUUID(), conversationId, text: "这篇讲了什么" },
  });
  expect(stillPrivate.status).toBe(403);
  await stop(child);
  rmSync(dir, { recursive: true, force: true });
});
