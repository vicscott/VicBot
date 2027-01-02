// Run with `bun scripts/check-workspaces.ts`. Only uses disposable loopback hosts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { serveRelay } from "../deploy/tencent/relay/hub";
import { tunnel } from "../src/daemon/official-relay";
import { scopedPath, summaryOf } from "../ui/workspaces";

const root = mkdtempSync(join(tmpdir(), "vicbot-workspaces-"));
const children: ReturnType<typeof Bun.spawn>[] = [];
async function boot(i: number) {
  const port = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const n = port.port;
  port.stop(true);
  const url = `http://127.0.0.1:${n}`;
  const home = join(root, String(i));
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import {routes} from './src/server';
    const app=Bun.serve({hostname:'127.0.0.1', port:${n}, routes:routes(),fetch:()=>new Response('',{status:404})});
    console.log('ready');
  `,
    ],
    {
      env: {
        ...process.env,
        VICBOT_HOME: home,
        VICBOT_MAILBOX_DIR: join(home, "mail"),
        VICBOT_X_DIR: join(home, "x"),
        VICBOT_HOST: "127.0.0.1",
        VICBOT_PORT: String(n),
        VICBOT_LOCAL_TRUST: "1",
        VICBOT_ALLOW_ORIGIN: "http://localhost:18400",
      },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  children.push(child);
  const reader = child.stdout.getReader();
  const item = await reader.read();
  assert.ok(item.value && new TextDecoder().decode(item.value).includes("ready"));
  const post = (path: string, body: unknown) =>
    fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const code = (await (await post("/v1/devices/code", { scope: "full" })).json()) as { code: string };
  const pair = (await (await post("/v1/devices/pair", { code: code.code, name: "Lab" })).json()) as { token: string };
  assert.ok(pair.token?.startsWith("vb_"));
  const headers = { origin: "http://localhost:18400", authorization: `Bearer ${pair.token}` };
  const external = (path: string, init: RequestInit = {}) => fetch(url + path, { ...init, headers: { ...headers, ...init.headers } });
  const summary = (await (await external("/v1/workspace")).json()) as Awaited<ReturnType<typeof summaryOf>>;
  assert.ok(summary.hostId && summary.device !== "local");
  const row = { base: url, credential: pair.token, id: "test", ...summary };
  return { row, post, external };
}
try {
  const [a, b, c] = await Promise.all([boot(1), boot(2), boot(3)]);
  assert.equal(new Set([a, b, c].map((w) => w.row.hostId)).size, 3);
  for (const w of [a, b, c]) {
    const res = await w.external(scopedPath("/v1/meta", w.row));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "http://localhost:18400");
    const path = scopedPath("/v1/events", w.row);
    const data = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "same-id", type: "decision-add", title: w.row.hostId }),
    };
    assert.equal((await w.external(path, data)).status, 200);
    const replay = (await (await w.external(path, data)).json()) as { items: { kind: string; title: string }[] };
    assert.deepEqual(
      replay.items.filter((i) => i.kind === "manual").map((i) => i.title),
      [w.row.hostId],
    );
  }
  assert.equal((await b.external(scopedPath("/v1/events", a.row), { method: "POST", body: "{}" })).status, 409);
  const hub = serveRelay(0);
  const clients = [b, c].map(({ row }) => tunnel(randomBytes(32).toString("hex"), `ws://127.0.0.1:${hub.port}/relay/tunnel`, row.base));
  try {
    for (let i = 0; i < 100 && clients.some((client) => !client.online); i++) await Bun.sleep(25);
    assert.ok(clients.every((client) => client.online));
    const relayRows = [b, c].map(({ row }, i) => ({ ...row, base: `http://127.0.0.1:${hub.port}/relay/h/${clients[i]!.route}` }));
    const summaries = await Promise.all(relayRows.map((row) => summaryOf(row)));
    assert.deepEqual(summaries.map((s) => s.hostId), [b.row.hostId, c.row.hostId]);
    const stale = await fetch(relayRows[0]!.base + scopedPath("/v1/workspace", c.row), {
      headers: { authorization: `Bearer ${b.row.credential}` },
    });
    assert.equal(stale.status, 409);
    console.log("Two tunnels preserve host identity and reject a stale workspace pin");
  } finally {
    clients.forEach((client) => client.stop());
    await hub.stop(true);
  }
  assert.equal((await a.post(`/v1/devices/${a.row.device}/revoke`, {})).status, 200);
  assert.deepEqual(
    await Promise.all([a, b, c].map(async (w) => (await w.external(scopedPath("/v1/workspace", w.row))).status)),
    [401, 200, 200],
  );
  console.log("3 hosts, independent identities, scoped reads, replay, wrong-host refusal and single revocation passed");
} finally {
  for (const child of children) child.kill();
  await Promise.all(children.map((c) => c.exited));
  rmSync(root, { recursive: true, force: true });
}
