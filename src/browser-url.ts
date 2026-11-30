import { lookup as dnsLookup } from "node:dns/promises";
import { BROWSER } from "./config";
import { localHostname, privateAddress } from "./retrieval";

/** A refusal or failure the browser surface can explain to a person or a harness. */
export class BrowserError extends Error {}

const isIpHost = (host: string): boolean => host.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);

function hostAllowlisted(host: string): boolean {
  return BROWSER.allowedHosts.some((allowed) => allowed === host || (allowed.startsWith(".") && host.endsWith(allowed)));
}

function hostBlockReason(host: string): string | null {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return "the URL has no host";
  if (BROWSER.allowPrivate || hostAllowlisted(h)) return null;
  if (localHostname(h)) return `${h} is a local name`;
  if (isIpHost(h) && privateAddress(h)) return `${h} is a private address`;
  return null;
}

/**
 * Resolve before navigating so a hostname pointing into the LAN is refused. This is the same guard
 * as the evidence fetcher; the gap between resolution and the browser's own lookup is documented.
 */
export async function assertBrowserUrl(
  raw: string,
  lookup: (host: string) => Promise<{ address: string }[]> = (host) => dnsLookup(host, { all: true, verbatim: true }),
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BrowserError("that is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BrowserError("the browser opens only http and https URLs");
  if (url.username || url.password) throw new BrowserError("URLs with embedded credentials are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const reason = hostBlockReason(host);
  if (reason) throw new BrowserError(`blocked: ${reason}`);
  if (BROWSER.allowPrivate || hostAllowlisted(host) || isIpHost(host)) return url;
  let addresses: { address: string }[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new BrowserError(`could not resolve ${host}`);
  }
  if (!addresses.length) throw new BrowserError(`could not resolve ${host}`);
  for (const { address } of addresses) if (privateAddress(address)) throw new BrowserError(`blocked: ${host} resolves to a private address`);
  return url;
}

/** A cheap host-only check for subresources. Non-http schemes are left to the page. */
export function browserRequestBlocked(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return true;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return true;
  return hostBlockReason(url.hostname.replace(/^\[|\]$/g, "")) !== null;
}

/**
 * The subresource decision: the cheap host check plus the same DNS resolution as a navigation, so
 * a public name pointing into the LAN is not fetched as an image, font or script. Non-http schemes
 * that the page may use (data:, blob:) are left alone. The driver caches the answer per host.
 */
export async function browserRequestAllowed(
  raw: string,
  lookup?: (host: string) => Promise<{ address: string }[]>,
): Promise<boolean> {
  if (browserRequestBlocked(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "data:" || url.protocol === "blob:" || url.protocol === "about:") return true;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  try {
    await assertBrowserUrl(raw, lookup);
    return true;
  } catch {
    return false;
  }
}
