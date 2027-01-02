export const RELAY_PATH = "/relay";
export const DEFAULT_RELAY_URL = `https://vicbot.dpdns.org${RELAY_PATH}`;

export function isRelayBase(base: string): boolean {
  if (!base) return false;
  const url = new URL(base);
  return url.pathname === RELAY_PATH || (url.origin === new URL(DEFAULT_RELAY_URL).origin && /^\/relay\/h\/[a-f0-9]{64}$/.test(url.pathname));
}

export function connectionBase(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  const url = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
  const path = url.pathname.replace(/\/+$/, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
    (path && (!isRelayBase(url.origin + path) || url.protocol !== "https:"))) throw new Error("Invalid VicBot address.");
  return `${url.origin}${path}`;
}

export function directAddress(host: string, port: string, secure: boolean): string {
  const value = host.trim();
  const address = value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
  const number = Number(port);
  if (!address || /[/?#@\\\s]/.test(address) || !/^\d+$/.test(port) || number < 1 || number > 65535) {
    throw new Error("Enter a host address and a port from 1 to 65535.");
  }
  return connectionBase(`${secure ? "https" : "http"}://${address}:${number}`);
}

export function relayPairLink(raw: string): { base: string; code: string } {
  const url = new URL(raw.trim());
  const code = new URLSearchParams(url.hash.slice(1)).get("pair")?.trim().toUpperCase() ?? "";
  if (!/^[A-Z2-9]{8}$/.test(code) || url.pathname.replace(/\/+$/, "") !== RELAY_PATH) {
    throw new Error("A VicBot Relay pairing link is required.");
  }
  const route = new URLSearchParams(url.hash.slice(1)).get("host");
  url.hash = "";
  const base = connectionBase(url.href);
  if (route !== null && (base !== DEFAULT_RELAY_URL || !/^[a-f0-9]{64}$/.test(route))) throw new Error("Invalid Relay host.");
  return { base: route ? `${base}/h/${route}` : base, code };
}

/** Parses both Official/custom Relay pairing QR links and direct LAN/HTTPS pairing QR links. */
export function pairLink(raw: string): { base: string; code: string } {
  const text = raw.trim();
  const url = new URL(text);
  const path = url.pathname.replace(/\/+$/, "");
  if (path === RELAY_PATH) return relayPairLink(text);
  const params = new URLSearchParams(url.hash.slice(1));
  const code = params.get("pair")?.trim().toUpperCase() ?? "";
  if (!/^[A-Z2-9]{8}$/.test(code) || path !== "" || params.has("host")) {
    throw new Error("A valid VicBot pairing link is required.");
  }
  url.hash = "";
  return { base: connectionBase(url.href), code };
}
