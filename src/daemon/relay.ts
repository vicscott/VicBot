import { DEFAULT_RELAY_URL, connectionBase, RELAY_PATH } from "../connection";
import { HOST, PORT } from "../config";
import { logEvent } from "../log";
import { spawnTree, terminateTree, type TreeChild } from "./children";

export const RELAY_HEADER = "x-vicbot-relay";

export function relayConfig() {
  const target = process.env.VICBOT_RELAY_SSH?.trim();
  if (!target) return null;
  if (!/^[a-z_][a-z0-9_-]*@[a-z0-9][a-z0-9.-]*$/i.test(target)) throw new Error("VICBOT_RELAY_SSH must be user@host");
  const url = connectionBase(process.env.VICBOT_RELAY_URL ?? DEFAULT_RELAY_URL);
  if (!url.endsWith(RELAY_PATH)) throw new Error("VICBOT_RELAY_URL must be an HTTPS address ending in /relay");
  const port = Number(process.env.VICBOT_RELAY_PORT ?? 17420);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("VICBOT_RELAY_PORT must be between 1024 and 65535");
  return { target, url, port };
}

export function startRelay(config: ReturnType<typeof relayConfig>): { stop(): void } | null {
  if (!config) return null;
  return startReverseTunnel(config.target, config.port, HOST, PORT, "relay");
}

export function startReverseTunnel(target: string, remotePort: number, localHost: string, localPort: number, channel: string): { stop(): void } {
  const host = localHost === "0.0.0.0" ? "127.0.0.1" : localHost === "::" ? "::1" : localHost.replace(/^\[|\]$/g, "");
  const address = host.includes(":") ? `[${host}]` : host;
  const identity = process.env.VICBOT_RELAY_IDENTITY?.trim();
  const args = [
    "ssh", "-NT", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=3", "-o", "ConnectTimeout=10",
    ...(identity ? ["-o", "IdentitiesOnly=yes", "-i", identity] : []),
    "-R", `127.0.0.1:${remotePort}:${address}:${localPort}`, target,
  ];
  let stopped = false;
  let active: TreeChild | undefined;
  let timer: Timer | undefined;
  let delay = 1_000;
  const retry = () => {
    timer = setTimeout(connect, delay);
    delay = Math.min(delay * 2, 60_000);
  };
  const connect = () => {
    if (stopped) return;
    const started = Date.now();
    try {
      active = spawnTree(args, { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
      void active.exited.then((code) => {
        active = undefined;
        if (stopped) return;
        logEvent("warn", "relay.disconnected", { reason: channel, status: String(code) });
        if (Date.now() - started > 60_000) delay = 1_000;
        retry();
      });
    } catch (error) {
      logEvent("warn", "relay.start_failed", { reason: channel, error });
      retry();
    }
  };
  connect();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      if (active) terminateTree(active);
    },
  };
}
