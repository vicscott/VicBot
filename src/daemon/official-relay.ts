import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { HOME } from "../config";
import { DEFAULT_RELAY_URL } from "../connection";
import { currentHost, currentPort } from "../network";
import { RELAY_HEADER } from "./relay";

const file = join(HOME, "official-relay.key");
function localOrigin(): string {
  const bound = currentHost();
  const host = bound === "0.0.0.0" ? "127.0.0.1" : bound === "::" ? "::1" : bound;
  return `http://${host.includes(":") ? `[${host}]` : host}:${currentPort()}`;
}

type Call = { id: string; path: string; method: string; type?: string; authorization: string; name?: string; body: string };

async function forward(socket: WebSocket, call: Call, signal: AbortSignal, origin: string) {
  const { id, method, path, authorization } = call;
  const send = (frame: object) => socket.send(JSON.stringify({ id, ...frame }));
  try {
    const target = new URL(path, origin);
    if (target.origin !== origin || !target.pathname.startsWith("/v1/") || target.pathname === "/v1/devices/login" ||
      target.searchParams.has("token") || !["GET", "POST", "PUT", "DELETE", "PATCH"].includes(method) ||
      (!(target.pathname === "/v1/devices/pair" && method === "POST") && !/^Bearer vb_[a-zA-Z0-9]{40}$/.test(authorization))) throw Error();
    const headers = new Headers({ [RELAY_HEADER]: "1", authorization });
    if (call.type) headers.set("content-type", call.type);
    if (call.name) headers.set("x-vicbot-name", call.name);
    const response = await fetch(target, { method, headers, signal, redirect: "error",
      body: method === "GET" ? undefined : Buffer.from(call.body, "base64") });
    send({ status: response.status, type: response.headers.get("content-type")?.split(";")[0] });
    if (response.body) for await (const block of response.body) {
      for (let i = 0; i < block.length; i += 65536) {
        while (!signal.aborted && socket.bufferedAmount > 4 << 20) await Bun.sleep(20);
        signal.throwIfAborted();
        send({ chunk: Buffer.from(block.subarray(i, i + 65536)).toString("base64") });
      }
    }
    send({ done: true });
  } catch {
    if (!signal.aborted && socket.readyState === 1) send({ error: true });
  }
}

export function tunnel(secret: string, endpoint = DEFAULT_RELAY_URL.replace(/^https:/, "wss:") + "/tunnel", origin?: string) {
  const route = createHash("sha256").update(secret).digest("hex");
  let stopped = false, online = false, delay = 500;
  let socket: WebSocket;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function connect() {
    // Bun supports handshake headers in addition to the DOM constructor overloads.
    const Socket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;
    const ws = socket = new Socket(endpoint, { headers: { Authorization: `Bearer ${secret}` } });
    const calls = new Map<string, AbortController>();
    const deadline = setTimeout(() => ws.close(), 10000);
    ws.onmessage = ({ data }) => {
      try {
        const msg = JSON.parse(String(data));
        if (stopped) return;
        if (!online) {
          if (msg.route !== route) return ws.close();
          clearTimeout(deadline);
          online = true;
          delay = 500;
          return;
        }
        if (msg.cancel) return calls.get(msg.id)?.abort();
        if (calls.size >= 32 || calls.has(msg.id)) return ws.close();
        const controller = new AbortController();
        calls.set(msg.id, controller);
        void forward(ws, msg, controller.signal, origin ?? localOrigin()).finally(() => calls.delete(msg.id));
      } catch { ws.close(); }
    };
    ws.onclose = () => {
      online = false;
      clearTimeout(deadline);
      for (const call of calls.values()) call.abort();
      if (!stopped) retry = setTimeout(connect, delay + Math.random() * 400);
      delay = Math.min(delay * 2, 30000);
    };
  }
  connect();
  return {
    route, get online() { return online; },
    stop() { stopped = true; online = false; clearTimeout(retry); socket.close(); },
  };
}

let client: ReturnType<typeof tunnel> | undefined;
export function stopOfficial() { client?.stop(); client = undefined; }
export function officialStatus() { return { enabled: existsSync(file), online: !!client?.online }; }
export function resumeOfficial() {
  if (client || !existsSync(file)) return;
  const secret = readFileSync(file, "utf8");
  if (/^[a-f0-9]{64}$/.test(secret)) client = tunnel(secret);
}
export async function setOfficial(enabled: boolean) {
  if (!enabled) {
    stopOfficial();
    rmSync(file, { force: true });
  } else {
    if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    resumeOfficial();
    for (let i = 0; client && !client.online && i < 160; i++) await Bun.sleep(50);
  }
  return officialStatus();
}
export function officialRoute() { return client?.online ? client.route : null; }
