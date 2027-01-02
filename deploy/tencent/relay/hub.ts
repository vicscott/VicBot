// Caddy terminates TLS. This process only listens on loopback and never persists traffic.
import type { ServerWebSocket } from "bun";
import { createHash } from "node:crypto";

type Pending = {
  head(status: number, type: string): void;
  chunk(bytes: Uint8Array): void;
  finish(error?: number): void;
};
type Session = { route: string; requests: Map<string, Pending> };
type Peer = ServerWebSocket<Session>;
const origins = new Set(["https://vicbot.dpdns.org", "capacitor://localhost", "ionic://localhost", "http://localhost", "https://localhost"]);

export function serveRelay(port = 17421) {
  const peers = new Map<string, Peer>();
  let active = 0;
  return Bun.serve<Session>({
    hostname: "127.0.0.1", port, idleTimeout: 120, maxRequestBodySize: 16 << 20,
    async fetch(req, server) {
      const { pathname, search } = new URL(req.url);
      const origin = req.headers.get("origin");
      const trustedLocal = origin && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(origin);
      if (origin && !trustedLocal && !origins.has(origin)) return new Response(null, { status: 403 });
      if (pathname === "/relay/tunnel") {
        const secret = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get("authorization") ?? "")?.[1];
        if (!secret || origin || peers.size >= 4096) return new Response(null, { status: 403 });
        const route = createHash("sha256").update(secret).digest("hex");
        if (server.upgrade(req, { data: { route, requests: new Map() } })) return;
        return new Response(null, { status: 400 });
      }
      const match = /^\/relay\/h\/([a-f0-9]{64})(\/v1\/.*)$/.exec(pathname);
      if (!match) return new Response(null, { status: 404 });
      const headers = new Headers({
        "cache-control": "no-store", "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox", "vary": "Origin",
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, x-vicbot-name",
      });
      if (origin) headers.set("access-control-allow-origin", origin);
      const fail = (status: number) => new Response(null, { status, headers });
      if (req.method === "OPTIONS") return fail(204);
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return fail(405);
      const peer = peers.get(match[1]!);
      if (!peer) return fail(503);
      const path = match[2]! + search;
      const authorization = req.headers.get("authorization") ?? "";
      if (!(path === "/v1/devices/pair" && req.method === "POST") && !/^Bearer vb_[a-zA-Z0-9]{40}$/.test(authorization)) return fail(401);
      const body = Buffer.from(await req.arrayBuffer()).toString("base64");
      const requests = peer.data.requests;
      if (active >= 512 || requests.size >= 32 || peer.getBufferedAmount() > 4 << 20) return fail(429);
      if (peer.readyState !== 1 || req.signal.aborted) return fail(503);
      const id = crypto.randomUUID();
      return new Promise<Response>((resolve) => {
        let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
        const timer = setTimeout(() => abort(), 90_000);
        const abort = () => {
          if (requests.has(id)) peer.send(JSON.stringify({ id, cancel: true }));
          finish(504);
        };
        function finish(error?: number) {
          if (!requests.delete(id)) return;
          active--;
          clearTimeout(timer);
          req.signal.removeEventListener("abort", abort);
          if (!controller) resolve(fail(error ?? 502));
          else if (error) controller.error(new Error("Relay disconnected"));
          else controller.close();
        }
        active++;
        requests.set(id, {
          finish,
          head(status, type) {
            if (controller || !Number.isInteger(status) || status < 200 || status > 599 || (status >= 300 && status < 400)) return finish(502);
            if (status === 204 || status === 205) { resolve(fail(status)); return finish(); }
            headers.set("content-type", /^(application\/json|text\/event-stream|image\/(png|jpeg|webp)|application\/pdf)$/.test(type) ? type : "application/octet-stream");
            resolve(new Response(new ReadableStream({
              start(c) { controller = c; }, cancel: abort,
            }), { status, headers }));
          },
          chunk(bytes) {
            if (!controller || (controller.desiredSize ?? 0) < -128) return abort();
            timer.refresh();
            controller.enqueue(bytes);
          },
        });
        req.signal.addEventListener("abort", abort, { once: true });
        if (!peer.send(JSON.stringify({ id, path, method: req.method, authorization, name: req.headers.get("x-vicbot-name"), type: req.headers.get("content-type"), body }))) finish(502);
      });
    },
    websocket: {
      maxPayloadLength: 1 << 20, backpressureLimit: 32 << 20, closeOnBackpressureLimit: true,
      open(peer) {
        peers.get(peer.data.route)?.close();
        peers.set(peer.data.route, peer);
        peer.send(JSON.stringify({ route: peer.data.route }));
      },
      message(peer, frame) {
        try {
          const msg = JSON.parse(frame.toString());
          const pending = peer.data.requests.get(msg.id);
          if (!pending) return;
          if (msg.error) pending.finish(502);
          else if (msg.done) pending.finish();
          else if (typeof msg.chunk === "string") pending.chunk(Buffer.from(msg.chunk, "base64"));
          else pending.head(msg.status, msg.type);
        } catch { peer.close(1002); }
      },
      close(peer) {
        if (peers.get(peer.data.route) === peer) peers.delete(peer.data.route);
        for (const pending of peer.data.requests.values()) pending.finish(503);
      },
    },
  });
}
if (import.meta.main) serveRelay();
