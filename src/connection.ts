export const RELAY_PATH = "/relay";
export const DEFAULT_RELAY_URL = `https://vicbot.dpdns.org${RELAY_PATH}`;

export function connectionBase(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  const url = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
  const path = url.pathname.replace(/\/+$/, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
    (path && (path !== RELAY_PATH || url.protocol !== "https:"))) throw new Error("Invalid VicBot address.");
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
  url.hash = "";
  return { base: connectionBase(url.href), code };
}
