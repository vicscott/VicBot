import { networkInterfaces } from "node:os";
import { EXTRA_HOSTS } from "./config";
import { DEFAULT_RELAY_URL } from "./connection";
import { relayConfig } from "./daemon/relay";
import { currentHost, currentPort, detectLanInterfaces } from "./network";
import type { PairingAddress, PairingOffer } from "./types";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "0:0:0:0:0:0:0:1"]);

function isLoopbackHost(host: string): boolean {
  let clean = host.trim().toLowerCase();
  try {
    clean = new URL(clean.includes("://") ? clean : `http://${clean}`).hostname;
  } catch {}
  clean = clean.replace(/^\[|\]$/g, "");
  return LOOPBACK.has(clean) || clean.startsWith("127.");
}

function originOf(raw: string): { url: string; secure: boolean } | null {
  const value = raw.trim();
  if (!value) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { url: url.origin, secure: url.protocol === "https:" };
  } catch {
    return null;
  }
}

function lanIPv4(interfaces: ReturnType<typeof networkInterfaces>): string[] {
  const out: string[] = [];
  for (const rows of Object.values(interfaces)) {
    for (const row of rows ?? []) {
      if (row.family !== "IPv4" || row.internal) continue;
      if (!row.address || LOOPBACK.has(row.address)) continue;
      out.push(row.address);
    }
  }
  return [...new Set(out)];
}

export interface PairingAddressOptions {
  requestUrl?: string | null;
  host?: string;
  port?: number;
  extraHosts?: string[];
  publicUrl?: string | null;
  relayUrl?: string | null;
  interfaces?: ReturnType<typeof networkInterfaces>;
}

/**
 * Build the addresses a phone might use. This is deliberately conservative: a daemon bound to
 * loopback does not produce a LAN QR target, because the phone could never reach it; the UI gets a
 * warning instead. A proxy/Tailscale URL is configured explicitly through VICBOT_PUBLIC_URL or an
 * allowed host, never guessed from the Host header of a loopback request.
 */
export function pairingAddresses(opts: PairingAddressOptions = {}): { addresses: PairingAddress[]; warning: string | null } {
  const host = opts.host ?? currentHost();
  const port = opts.port ?? currentPort();
  const extra = opts.extraHosts ?? EXTRA_HOSTS;
  const publicUrl = opts.publicUrl ?? process.env.VICBOT_PUBLIC_URL ?? "";
  const interfaces = opts.interfaces ?? networkInterfaces();
  const candidates = new Map<string, PairingAddress>();
  const add = (raw: string, label: string, kind: PairingAddress["kind"], note: string | null = null) => {
    const parsed = originOf(raw);
    if (!parsed) return;
    if (kind === "relay") parsed.url = raw;
    const existing = candidates.get(parsed.url);
    if (existing) return;
    candidates.set(parsed.url, {
      url: parsed.url,
      label,
      kind,
      reachable: !isLoopbackHost(new URL(parsed.url).hostname),
      secure: parsed.secure,
      note,
    });
  };

  add(opts.relayUrl ?? relayConfig()?.url ?? "", "Relay", "relay");
  add(publicUrl, "公网 / 代理地址", "public", "使用 VICBOT_PUBLIC_URL 配置的 HTTPS 地址");
  for (const entry of extra) add(entry, "允许的主机", "allowed", "来自 VICBOT_ALLOWED_HOSTS");
  const bound = host.trim();
  const wildcard = bound === "0.0.0.0" || bound === "::";
  if (!wildcard && !isLoopbackHost(bound)) {
    add(`http://${bound.includes(":") && !bound.startsWith("[") ? `[${bound}]` : bound}:${port}`, "主机地址", "host");
  }
  if (wildcard) {
    const detected = detectLanInterfaces(interfaces);
    for (const item of detected) {
      add(`http://${item.address}:${port}`, item.kind === "tailscale" ? "Tailscale" : "局域网", "lan", item.name);
    }
  }
  if (opts.requestUrl) {
    try {
      const origin = new URL(opts.requestUrl).origin;
      add(origin, "当前访问地址", "current");
    } catch {}
  }

  const addresses = [...candidates.values()].sort((a, b) => {
    const score = (x: PairingAddress) => (x.reachable ? 4 : 0) + (x.secure ? 2 : 0) + (x.kind === "relay" ? 3 : x.kind === "public" ? 2 : x.kind === "allowed" ? 1 : 0);
    return score(b) - score(a) || (a.reachable === b.reachable ? 0 : a.reachable ? -1 : 1) || a.url.localeCompare(b.url);
  });
  const loopbackOnly = (wildcard === false && isLoopbackHost(bound) && !addresses.some((a) => a.reachable)) || (!addresses.some((a) => a.reachable) && !opts.requestUrl);
  const warning = loopbackOnly
    ? "主机当前只监听本机地址，手机无法直接连接。请在「设置 → 设备与连接」切换为自动识别本机 IP，或启用官方中继。"
    : !addresses.some((a) => a.reachable && a.secure) && addresses.some((a) => a.reachable)
      ? "这是 HTTP 地址，手机 App 和局域网浏览器均可直接连接；跨网络访问建议启用官方中继或 HTTPS。"
      : null;
  return { addresses, warning };
}

/** Wrap a one-time code with the phone link and a QR. The code lives in the URL fragment, never in a request. */
export async function pairingOffer(
  req: { url: string; headers: { get(name: string): string | null } } | null,
  code: { code: string; expiresAt: number },
  route: string | null = null,
): Promise<PairingOffer> {
  const requestUrl = req ? new URL(req.url).origin : null;
  const { addresses, warning } = pairingAddresses({ requestUrl, relayUrl: route ? DEFAULT_RELAY_URL : undefined });
  const best = addresses.find((a) => a.reachable) ?? null;
  const pairUrl = best ? `${best.url}/#pair=${encodeURIComponent(code.code)}${route ? `&host=${route}` : ""}` : null;
  let qrDataUrl: string | null = null;
  if (pairUrl) {
    try {
      const QRCode = (await import("qrcode")).default;
      qrDataUrl = await QRCode.toDataURL(pairUrl, { width: 360, margin: 4, errorCorrectionLevel: "M" });
    } catch {
      qrDataUrl = null;
    }
  }
  return { ...code, addresses, pairUrl, qrDataUrl, warning: qrDataUrl ? warning : warning ?? (pairUrl ? "二维码生成失败，请复制配对链接。" : null) };
}
