import { join } from "node:path";
import { PORT } from "./config";
import { connectorDir, ensureConnectorDir, readJson, writeJson } from "./connector-store";

/**
 * The address the internet reaches this daemon on.
 *
 * Two things in VicBot need it: the Feishu event subscription and the OAuth redirects of Feishu and
 * X. All three are called *by the provider*, from somewhere that is not this machine, so a loopback
 * address is not a placeholder that might work — it is a URL that can never be reached. Printing
 * `http://127.0.0.1` into a provider's console therefore wastes the person's time twice: once when the
 * provider rejects it, and again when they guess what to type instead.
 *
 * The default is still loopback, because that is what the daemon binds. What changed is that the
 * address is a setting the person saves from the plugin page, read back by both connectors, rather
 * than something only an environment variable could express.
 */

/**
 * One file shared by every connector, because it describes the machine rather than a plugin. It sits
 * in its own directory so a test — or a second daemon on another port — can point it elsewhere with
 * `VICBOT_CONNECTORS_DIR`, the same way each plugin redirects its own directory.
 */
const file = (): string => join(connectorDir("connectors", "VICBOT_CONNECTORS_DIR"), "public-url.json");

export type Reach = "public" | "private" | "loopback";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "0.0.0.0", "[::1]"]);

/** How far a provider's server can reach this address. Private ranges need a tunnel in front. */
export function urlReach(raw: string): Reach {
  let host = "";
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return "loopback";
  }
  if (LOOPBACK.has(host) || host.endsWith(".localhost") || host.endsWith(".local")) return "loopback";
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return "private";
  }
  return "public";
}

export function savedPublicUrl(): string {
  const value = readJson<{ url?: string }>(file(), {}).url ?? "";
  return /^https?:\/\//i.test(value) ? value.replace(/\/+$/, "") : "";
}

export function loopbackBase(): string {
  return `http://127.0.0.1:${PORT}`;
}

/**
 * The base URL to print in a provider's console: the environment first (an operator's deployment
 * switch), then what the person saved, then loopback so a local developer still sees a valid URL.
 */
export function publicBaseUrl(): string {
  const env = process.env.VICBOT_PUBLIC_URL?.trim();
  if (env && /^https?:\/\//i.test(env)) return env.replace(/\/+$/, "");
  return savedPublicUrl() || loopbackBase();
}

export interface PublicUrlResult {
  url: string;
  reach: Reach;
  /** Set when the environment variable wins, because then saving a value changes nothing. */
  pinnedByEnv: boolean;
}

/**
 * Saves the public address after checking the two things that make it useless: a loopback host, and
 * a path (a callback URL is appended to this, so a path would corrupt it).
 *
 * `https: true` is for X, which refuses a plain-http redirect URI. Saying so here is more useful than
 * letting the person register a callback that X rejects at authorisation time.
 */
export function setPublicUrl(raw: string | null, opts: { https?: boolean } = {}): PublicUrlResult {
  const trimmed = (raw ?? "").trim();
  ensureConnectorDir(connectorDir("connectors", "VICBOT_CONNECTORS_DIR"));
  if (!trimmed) {
    writeJson(file(), { url: "" });
    return { url: publicBaseUrl(), reach: urlReach(publicBaseUrl()), pinnedByEnv: !!process.env.VICBOT_PUBLIC_URL?.trim() };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("a public address looks like https://vicbot.example.com");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("a public address must start with http:// or https://");
  if (parsed.search || parsed.hash) throw new Error("a public address has no query or fragment; only the origin and port");
  if (parsed.pathname !== "/" && parsed.pathname !== "") throw new Error("a public address has no path; VicBot appends /v1/... itself");
  if (opts.https && parsed.protocol !== "https:") throw new Error("X refuses a plain-http callback; use https://, which means a domain or a tunnel in front of this host");
  if (urlReach(parsed.origin) === "loopback") {
    throw new Error("a provider cannot reach 127.0.0.1; use this machine's public address, your VPS, or a tunnel such as Cloudflare Tunnel or Tailscale Funnel");
  }
  writeJson(file(), { url: parsed.origin });
  return { url: parsed.origin, reach: urlReach(parsed.origin), pinnedByEnv: !!process.env.VICBOT_PUBLIC_URL?.trim() };
}

/** What a plugin page shows: the address in use and whether a provider could actually reach it. */
export function publicUrlView(): { publicUrl: string; reach: Reach; pinnedByEnv: boolean } {
  const url = publicBaseUrl();
  return { publicUrl: url, reach: urlReach(url), pinnedByEnv: !!process.env.VICBOT_PUBLIC_URL?.trim() };
}
