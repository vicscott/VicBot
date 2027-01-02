import { PORT } from "./config";
import { localDaemonUrl } from './daemon/control';
import { localAddress } from './local-address';

function defaultUrl(): string {
  const local = new URL(localDaemonUrl());
  // Keep explicit port selection and never follow a stale lease to a different machine.
  if ((!process.env.VICBOT_PORT || Number(local.port || 80) === PORT) && daemonIsLocal(local.href)) return local.origin;
  return `http://127.0.0.1:${PORT}`;
}

/** VICBOT_URL may omit the scheme; normalize it once and reject nonsense with a clear message. */
export function base(): string {
  const raw = process.env.VICBOT_URL ?? defaultUrl();
  const withScheme = raw.includes("://") ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`VICBOT_URL (${raw}) is not a valid URL; set it to an http(s) address or unset it`);
  }
  url.search = "";
  url.hash = "";
  return url.href.replace(/\/+$/, "");
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * True only when the daemon is on this machine. A remote daemon cannot see the client's working
 * directory, so a local path must never be sent to it as a default.
 */
export function daemonIsLocal(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
    return LOOPBACK.has(host) || !!localAddress(host.replace(/^\[|\]$/g, ''));
  } catch {
    return false;
  }
}
