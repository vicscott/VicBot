import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir, hostname, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";

export type NetworkMode = "auto" | "loopback" | "custom";

export interface NetworkConfig {
  mode: NetworkMode;
  host?: string;
  port?: number;
  hostName?: string;
}

export interface DetectedInterface {
  address: string;
  name: string;
  kind: "lan" | "tailscale" | "other";
}

export interface NetworkSettingsView {
  mode: NetworkMode;
  host: string;
  port: number;
  activeHost: string;
  activePort: number;
  openUrl: string;
  hostName: string;
  defaultHostName: string;
  envHostLocked: boolean;
  envPortLocked: boolean;
  lanIps: DetectedInterface[];
  addresses: string[];
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "0:0:0:0:0:0:0:1"]);

function homeDir(): string {
  return process.env.VICBOT_HOME ?? join(homedir(), ".vicbot");
}

function networkFile(): string {
  return join(homeDir(), "network.json");
}

function isPrivateLanV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 192 && b === 168) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function isTailscaleV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4) return false;
  const [a, b] = parts as [number, number, number, number];
  return a === 100 && b >= 64 && b <= 127;
}

function isBenchmarkOrProxyTunV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4) return false;
  const [a, b] = parts as [number, number, number, number];
  // RFC 2544 benchmark range (198.18.0.0/15), commonly used by local proxy TUN adapters (Clash/Mihomo/Surge).
  return a === 198 && (b === 18 || b === 19);
}

function isVirtualInterfaceName(name: string): boolean {
  return /^(?:docker|br-|veth|virbr|vmnet|vboxnet|utun|awdl|llw|anpi|bridge|lo)/i.test(name);
}

/**
 * Dynamically detects usable non-loopback IPv4 addresses on this machine,
 * prioritizing real LAN interfaces (Wi-Fi / Ethernet) before virtual or overlay interfaces.
 */
export function detectLanInterfaces(
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): DetectedInterface[] {
  const seen = new Map<string, DetectedInterface>();
  for (const [name, rows] of Object.entries(interfaces)) {
    for (const row of rows ?? []) {
      if (row.family !== "IPv4" || row.internal) continue;
      const address = row.address?.trim();
      if (!address || LOOPBACK.has(address) || address.startsWith("127.") || address.startsWith("169.254.") || isBenchmarkOrProxyTunV4(address)) continue;
      if (seen.has(address)) continue;
      const kind: DetectedInterface["kind"] = isPrivateLanV4(address)
        ? "lan"
        : isTailscaleV4(address)
          ? "tailscale"
          : "other";
      seen.set(address, { address, name, kind });
    }
  }
  const rank = (item: DetectedInterface): number => {
    const kindScore = item.kind === "lan" ? 0 : item.kind === "tailscale" ? 1 : 2;
    const virtualPenalty = isVirtualInterfaceName(item.name) && item.kind !== "tailscale" ? 10 : 0;
    const lanBias = item.address.startsWith("192.168.") ? 0 : item.address.startsWith("10.") ? 1 : 2;
    return kindScore * 100 + virtualPenalty + lanBias;
  };
  return [...seen.values()].sort((a, b) => rank(a) - rank(b) || a.address.localeCompare(b.address));
}

export function primaryLanIp(interfaces?: ReturnType<typeof networkInterfaces>): string | null {
  const list = detectLanInterfaces(interfaces);
  return list.find((item) => item.kind === "lan")?.address ?? list[0]?.address ?? null;
}

export function defaultHostName(): string {
  const raw = hostname().trim().replace(/\.local$/i, "");
  return raw.slice(0, 64) || "VicBot";
}

function validPort(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function validHost(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const host = value.trim().replace(/^\[|\]$/g, "");
  if (!host || host.length > 253 || /[\s/?#@\\]/.test(host)) return null;
  if (host === "localhost" || isIP(host)) return host;
  if (/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host)) return host;
  return null;
}

export function readNetworkConfig(): NetworkConfig {
  try {
    const parsed = JSON.parse(readFileSync(networkFile(), "utf8")) as Record<string, unknown>;
    const mode: NetworkMode =
      parsed.mode === "loopback" || parsed.mode === "custom" || parsed.mode === "auto"
        ? parsed.mode
        : "auto";
    const host = validHost(parsed.host) ?? undefined;
    const port = validPort(parsed.port) ?? undefined;
    const hostName = typeof parsed.hostName === "string" && parsed.hostName.trim()
      ? parsed.hostName.trim().slice(0, 64)
      : undefined;
    return { mode, ...(host ? { host } : {}), ...(port ? { port } : {}), ...(hostName ? { hostName } : {}) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || err instanceof SyntaxError) {
      return { mode: "auto" };
    }
    return { mode: "auto" };
  }
}

export function writeNetworkConfig(next: NetworkConfig): NetworkConfig {
  const file = networkFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const clean: NetworkConfig = {
    mode: next.mode,
    ...(next.mode === "custom" && next.host ? { host: next.host } : {}),
    ...(next.port && next.port !== 7420 ? { port: next.port } : {}),
    ...(next.hostName?.trim() ? { hostName: next.hostName.trim().slice(0, 64) } : {}),
  };
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  return clean;
}

export function hostDisplayName(): string {
  return readNetworkConfig().hostName || defaultHostName();
}

export function resolveConfiguredBind(): { host: string; port: number; mode: NetworkMode } {
  const saved = readNetworkConfig();
  const envHost = process.env.VICBOT_HOST?.trim();
  const envPort = validPort(process.env.VICBOT_PORT);
  const port = envPort ?? saved.port ?? 7420;
  if (envHost) {
    const mode: NetworkMode =
      envHost === "127.0.0.1" || envHost === "::1" || envHost === "localhost"
        ? "loopback"
        : envHost === "0.0.0.0" || envHost === "::"
          ? "auto"
          : "custom";
    return { host: envHost, port, mode };
  }
  if (saved.mode === "loopback") return { host: "127.0.0.1", port, mode: "loopback" };
  if (saved.mode === "custom" && saved.host) return { host: saved.host, port, mode: "custom" };
  // Default "auto": listen on all interfaces (0.0.0.0) so both the dynamically detected
  // machine LAN IP and loopback work seamlessly across network changes and multi-device pairing.
  return { host: "0.0.0.0", port, mode: "auto" };
}

let activeBinding: { host: string; port: number } | null = null;

export function setActiveBinding(host: string, port: number): void {
  activeBinding = { host, port };
}

export function clearActiveBinding(): void {
  activeBinding = null;
}

export function currentHost(): string {
  return activeBinding?.host ?? resolveConfiguredBind().host;
}

export function currentPort(): number {
  return activeBinding?.port ?? resolveConfiguredBind().port;
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/**
 * The primary URL to display or open on this machine.
 * In "auto" / wildcard bind mode, opens the dynamically detected machine LAN IP
 * (falling back to 127.0.0.1 only when no LAN IP is available).
 */
export function preferredOpenUrl(
  host = currentHost(),
  port = currentPort(),
  interfaces?: ReturnType<typeof networkInterfaces>,
): string {
  if (host === "0.0.0.0" || host === "::") {
    const lan = primaryLanIp(interfaces);
    return `http://${lan ?? "127.0.0.1"}:${port}`;
  }
  return `http://${formatHostForUrl(host)}:${port}`;
}

export function accessibleUrls(
  host = currentHost(),
  port = currentPort(),
  interfaces?: ReturnType<typeof networkInterfaces>,
): string[] {
  const urls: string[] = [];
  if (host === "0.0.0.0" || host === "::") {
    for (const iface of detectLanInterfaces(interfaces)) {
      urls.push(`http://${iface.address}:${port}`);
    }
    urls.push(`http://127.0.0.1:${port}`);
  } else {
    urls.push(`http://${formatHostForUrl(host)}:${port}`);
  }
  return [...new Set(urls)];
}

export function networkSettingsView(interfaces?: ReturnType<typeof networkInterfaces>): NetworkSettingsView {
  const saved = readNetworkConfig();
  const resolved = resolveConfiguredBind();
  const activeHost = currentHost();
  const activePort = currentPort();
  const lanIps = detectLanInterfaces(interfaces);
  return {
    mode: resolved.mode,
    host: saved.mode === "custom" && saved.host ? saved.host : activeHost,
    port: resolved.port,
    activeHost,
    activePort,
    openUrl: preferredOpenUrl(activeHost, activePort, interfaces),
    hostName: saved.hostName || defaultHostName(),
    defaultHostName: defaultHostName(),
    envHostLocked: !!process.env.VICBOT_HOST?.trim(),
    envPortLocked: validPort(process.env.VICBOT_PORT) !== null,
    lanIps,
    addresses: accessibleUrls(activeHost, activePort, interfaces),
  };
}

export interface NetworkUpdateInput {
  mode?: unknown;
  host?: unknown;
  port?: unknown;
  hostName?: unknown;
}

export function updateNetworkSettings(
  input: NetworkUpdateInput,
  allowBindChange: boolean,
): { view: NetworkSettingsView; rebindRequired: boolean; nextHost: string; nextPort: number } {
  const current = readNetworkConfig();
  const prevHost = currentHost();
  const prevPort = currentPort();
  const next: NetworkConfig = { ...current };

  if (input.hostName !== undefined) {
    if (typeof input.hostName !== "string") throw new Error("hostName must be a string");
    const clean = input.hostName.trim().slice(0, 64);
    if (clean) next.hostName = clean;
    else delete next.hostName;
  }

  const wantsBindChange = input.mode !== undefined || input.host !== undefined || input.port !== undefined;
  if (wantsBindChange) {
    if (!allowBindChange) throw new Error("Change network bind address on the host computer.");
    if (input.mode !== undefined) {
      if (input.mode !== "auto" && input.mode !== "loopback" && input.mode !== "custom") {
        throw new Error("mode must be auto, loopback, or custom");
      }
      next.mode = input.mode;
    }
    if (next.mode === "custom") {
      const candidate = input.host !== undefined ? validHost(input.host) : validHost(current.host);
      if (!candidate) throw new Error("Enter a valid IP address or hostname.");
      next.host = candidate;
    } else {
      delete next.host;
    }
    if (input.port !== undefined) {
      const port = validPort(input.port);
      if (!port) throw new Error("Port must be an integer between 1 and 65535.");
      next.port = port;
    }
  }

  writeNetworkConfig(next);
  const resolved = resolveConfiguredBind();
  const rebindRequired = wantsBindChange && (resolved.host !== prevHost || resolved.port !== prevPort);
  return {
    view: networkSettingsView(),
    rebindRequired,
    nextHost: resolved.host,
    nextPort: resolved.port,
  };
}
