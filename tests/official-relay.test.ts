import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { serveRelay } from "../deploy/tencent/relay/hub";
import { tunnel } from "../src/daemon/official-relay";
import { DEFAULT_RELAY_URL, connectionBase, relayPairLink } from "../src/connection";
import { pairingOffer } from "../src/pairing";

test("official QR keeps the route and code in the fragment and validates the domain", async () => {
  const route = "a".repeat(64);
  const offer = await pairingOffer(null, { code: "ABCD2345", expiresAt: Date.now() + 5000 }, route);
  expect(offer.qrDataUrl).toStartWith("data:image/png;base64,");
  const link = offer.pairUrl!;
  expect(new URL(link).pathname).toBe("/relay/");
  expect(relayPairLink(link)).toEqual({ base: connectionBase(`${DEFAULT_RELAY_URL}/h/${route}`), code: "ABCD2345" });
  expect(() => relayPairLink(link.replace("vicbot.dpdns.org", "example.org"))).toThrow();
  expect(() => relayPairLink(link.slice(0, -1))).toThrow();
  expect(() => connectionBase(`${DEFAULT_RELAY_URL}/h/short/relay`)).toThrow();
});

test("independent outbound hosts, stream, header boundary, reconnect and offline", async () => {
  let hub = serveRelay(0);
  const port = hub.port!;
  const endpoint = `ws://127.0.0.1:${port}/relay/tunnel`;
  const headers = { authorization: `Bearer vb_${"x".repeat(40)}`, cookie: "private=1" };
  const hosts = ["A", "B"].map(name => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (req.headers.get("x-vicbot-relay") !== "1" || req.headers.has("cookie")) return new Response(null, { status: 403 });
    if (req.url.endsWith("/stream")) return new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode("data: hello\n\n"));
    } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json({ name }, { headers: { "set-cookie": "secret=1" } });
  } }));
  const clients = hosts.map(host => tunnel(randomBytes(32).toString("hex"), endpoint, host.url.origin));
  const bases = clients.map(client => `http://127.0.0.1:${port}/relay/h/${client.route}/v1`);
  async function ready() {
    for (let i = 0; i < 100 && clients.some(c => !c.online); i++) await Bun.sleep(25);
    expect(clients.every(c => c.online)).toBe(true);
  }
  try {
    await ready();
    for (const [i, base] of bases.entries()) {
      const res = await fetch(`${base}/meta`, { headers });
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(await res.json()).toEqual({ name: i ? "B" : "A" });
      expect((await fetch(`${base}/meta`)).status).toBe(401);
      expect((await fetch(`${base}/meta`, { headers: { origin: "https://example.org" } })).status).toBe(403);
    }
    const stream = await fetch(`${bases[0]}/stream`, { headers, signal: AbortSignal.timeout(2000) });
    const reader = stream.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: hello\n\n");
    await reader.cancel();
    await hub.stop(true);
    hub = serveRelay(port);
    await Bun.sleep(100);
    await ready();
    expect((await fetch(`${bases[0]}/meta`, { headers })).status).toBe(200);
    clients[0]!.stop();
    await Bun.sleep(100);
    expect((await fetch(`${bases[0]}/meta`, { headers })).status).toBe(503);
    expect((await fetch(`${bases[1]}/meta`, { headers })).status).toBe(200);
  } finally {
    clients.forEach(c => c.stop());
    hosts.forEach(h => void h.stop(true));
    void hub.stop(true);
  }
}, 10000);
