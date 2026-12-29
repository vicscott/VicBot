import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config";

/**
 * Egress through a local proxy, when one is configured.
 *
 * Bun could not complete a verified TLS handshake on its own connections while a transparent (TUN)
 * proxy was running: every host failed with "unknown certificate verification error", while the same
 * requests through the proxy's HTTP listener succeeded every time. Bun honours
 * `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`, so the fix is to say where the proxy is.
 *
 * The environment wins. Otherwise `~/.vicbot/proxy` holds one line, such as
 * `http://127.0.0.1:7897` — a file rather than only an environment variable, because a daemon started
 * by a service manager never sees a shell profile, and that is exactly how this went unnoticed.
 */
export function applyOutboundProxy(env: NodeJS.ProcessEnv = process.env, home = HOME): string {
  const fromEnv = (env.HTTPS_PROXY ?? env.https_proxy ?? "").trim();
  let saved = "";
  if (!fromEnv) {
    const file = join(home, "proxy");
    try {
      saved = existsSync(file) ? (readFileSync(file, "utf8").split("\n")[0] ?? "").trim() : "";
    } catch {
      saved = "";
    }
  }
  const proxy = fromEnv || saved;
  if (!proxy) return "";
  if (!/^https?:\/\/[^\s/?@]+$/i.test(proxy)) {
    throw new Error(`a proxy address looks like http://127.0.0.1:7897 (got "${proxy}")`);
  }
  env.HTTPS_PROXY = proxy;
  env.HTTP_PROXY = proxy;
  env.https_proxy = proxy;
  env.http_proxy = proxy;
  // Loopback stays direct. The Proton Mail Bridge, the WeChat callback listener and the daemon's own
  // API are all on 127.0.0.1; a proxy in front of them is a failure mode with no upside.
  const list = (env.NO_PROXY ?? env.no_proxy ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  // daemon.env only imports VICBOT_ keys. Preserve the shell’s exclusions across repeated calls.
  const extra = (env.VICBOT_NO_PROXY ?? "").split(",").map(host => host.trim()).filter(Boolean);
  for (const host of [...extra, "127.0.0.1", "localhost", "::1"]) if (!list.includes(host)) list.push(host);
  env.NO_PROXY = list.join(",");
  env.no_proxy = env.NO_PROXY;
  return proxy;
}
