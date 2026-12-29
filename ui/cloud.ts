/**
 * The first screen everyone sees before they have chosen a workspace, and the switcher they use
 * afterwards.
 *
 * The account form itself belongs to the hosted Cloud site: this module only validates a Cloud
 * address, opens the hosted login or `#register` page in the browser that platform provides, and
 * hands back a sanitised return address. A native Android shell opens the page in its in-app browser;
 * a desktop browser gets a new tab so the local workspace behind it is not lost.
 */

export const CLOUD_URL_KEY = "vicbot.cloudUrl";

export type CloudAction = "login" | "register";
export type CloudOpenMethod = "in-app" | "window" | "navigate";
export type WorkspaceKind = "cloud" | "local" | "remote";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface InAppBrowser {
  open(options: { url: string; presentationStyle?: string }): unknown;
}

export interface OpenCloudDeps {
  native?: boolean;
  browser?: InAppBrowser | null;
  openWindow?: (url: string) => unknown;
  navigate?: (url: string) => void;
}

export interface WorkspaceIdentity {
  kind: WorkspaceKind;
  /** The host shown under the label; empty only when no origin can be read. */
  host: string;
}

function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function read(store: StorageLike | null, key: string): string {
  try {
    return store?.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function savedCloudOrigin(store: StorageLike | null = browserStorage()): string | null {
  return normalizeCloudOrigin(read(store, CLOUD_URL_KEY));
}

export function rememberCloudOrigin(raw: unknown, store: StorageLike | null = browserStorage()): string | null {
  const origin = normalizeCloudOrigin(raw);
  if (!origin) return null;
  try {
    store?.setItem(CLOUD_URL_KEY, origin);
  } catch {}
  return origin;
}

/** Reads the address a packaged client may have injected before the app bundle runs. */
export function injectedCloudOrigin(scope: unknown = globalThis): string | null {
  return normalizeCloudOrigin((scope as { VICBOT_CLOUD_URL?: unknown })?.VICBOT_CLOUD_URL);
}

/**
 * A Cloud address is an HTTPS origin with an optional path prefix. Credentials, queries and
 * fragments are rejected rather than silently dropped: a pasted login URL is a configuration
 * mistake, not an address to guess at.
 */
export function normalizeCloudOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || /[\u0000-\u0020\u007f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const path = url.pathname.replace(/\/+$/, "");
  if (path && (path.includes("//") || path.split("/").some((part) => part === "." || part === ".."))) return null;
  return `${url.origin}${path}`;
}

const SECRET_QUERY = /^(?:token|access_token|refresh_token|id_token|auth|authorization|code|session|pair|password|secret)$/i;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

function trustedOrigins(currentOrigin?: string): string[] {
  const origins = new Set<string>();
  if (currentOrigin && currentOrigin !== "null") origins.add(currentOrigin);
  const locationOrigin = (globalThis as { location?: { origin?: string } }).location?.origin;
  if (locationOrigin && locationOrigin !== "null") origins.add(locationOrigin);
  return [...origins];
}

/**
 * Only a page on this client or a loopback development page may be named as the place Cloud sends
 * the person back to. Token-shaped query parameters are removed so a login URL can be shared in a
 * screenshot or chat without carrying a credential with it.
 */
function cleanReturnUrl(url: URL, absolute: boolean): string {
  for (const key of [...url.searchParams.keys()]) {
    if (SECRET_QUERY.test(key)) url.searchParams.delete(key);
  }
  const fragment = url.hash.replace(/^#/, "");
  if (SECRET_QUERY.test(fragment.split("=")[0] ?? "")) url.hash = "";
  return absolute ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
}

export function safeReturnUrl(raw: string | null | undefined, origins: readonly string[] = trustedOrigins()): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || /[\u0000-\u001f\u007f\\]/.test(value)) return null;
  if (value.startsWith("/") && !value.startsWith("//") && !/%2f|%5c/i.test(value)) {
    try {
      return cleanReturnUrl(new URL(value, "http://vicbot.invalid"), false);
    } catch {
      return null;
    }
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  if (!origins.includes(url.origin) && !isLoopbackHost(url.hostname)) return null;
  return cleanReturnUrl(url, true);
}

/**
 * Builds the hosted sign-in address. Cloud serves one login page and uses the `#register` fragment
 * for account creation, so both actions keep the same safe return path and both can be opened from
 * the first screen or from the switcher.
 */
export function buildCloudAuthUrl(
  base: string,
  action: CloudAction,
  options: { returnTo?: string | null; switching?: boolean } = {},
): string {
  const origin = normalizeCloudOrigin(base);
  if (!origin) throw new Error("A valid HTTPS VicBot Cloud address is required.");
  const url = new URL(origin);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/login`;
  if (action === "register") url.hash = "register";
  const back = safeReturnUrl(options.returnTo);
  if (back) url.searchParams.set("return", back);
  if (options.switching) url.searchParams.set("switch", "1");
  return url.toString();
}

/** The Browser plugin Capacitor ships with native shells, when it has been registered. */
export function capacitorBrowser(scope: unknown = globalThis): InAppBrowser | null {
  const cap = (scope as { Capacitor?: { Plugins?: { Browser?: InAppBrowser }; Browser?: InAppBrowser } })?.Capacitor;
  const browser = cap?.Plugins?.Browser ?? cap?.Browser;
  return browser && typeof browser.open === "function" ? browser : null;
}

function defaultOpenWindow(url: string): boolean {
  const doc = (globalThis as { document?: Document }).document;
  if (doc?.body) {
    const anchor = doc.createElement("a");
    anchor.href = url;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.style.display = "none";
    doc.body.append(anchor);
    anchor.click();
    anchor.remove();
    return true;
  }
  const opened = (globalThis as { open?: (url: string, target: string, features: string) => unknown }).open?.(
    url,
    "_blank",
    "noopener,noreferrer",
  );
  return opened !== null && opened !== undefined;
}

/**
 * Opens the hosted page in the platform's own browser surface. A native shell uses the in-app
 * browser when it is available; the desktop opens a tab; a shell without either lets the WebView
 * navigate, so the platform back gesture still returns to this page.
 */
export function openCloudAuth(url: string, deps: OpenCloudDeps = {}): CloudOpenMethod {
  if (!/^https:\/\//i.test(url)) throw new Error("Cloud sign-in must use HTTPS.");
  if (deps.native) {
    try {
      if (deps.browser?.open) {
        const opened = deps.browser.open({ url, presentationStyle: "popover" });
        if (opened && typeof (opened as Promise<unknown>).catch === "function") {
          void (opened as Promise<unknown>).catch(() => undefined);
        }
        return "in-app";
      }
    } catch {
      // Fall through to the tab or the WebView rather than trapping the person on a blank screen.
    }
    // Without the Browser plugin, navigating this WebView is the in-app path: the platform back
    // gesture returns to the local workspace instead of handing the person to an external browser.
    const nativeNavigate = deps.navigate ?? ((href: string) => (globalThis as { location?: { assign(href: string): void } }).location?.assign(href));
    if (nativeNavigate) {
      nativeNavigate(url);
      return "navigate";
    }
  }
  try {
    const opened = (deps.openWindow ?? defaultOpenWindow)(url);
    if (opened !== false) return "window";
  } catch {}
  const navigate = deps.navigate ?? ((href: string) => (globalThis as { location?: { assign(href: string): void } }).location?.assign(href));
  if (navigate) {
    navigate(url);
    return "navigate";
  }
  throw new Error("This device cannot open a browser.");
}

export function workspaceIdentity(base: string, origin: string, hosted = false): WorkspaceIdentity {
  if (hosted) {
    try {
      return { kind: "cloud", host: new URL(origin).host };
    } catch {
      return { kind: "cloud", host: "" };
    }
  }
  if (base) {
    try {
      return { kind: "remote", host: new URL(base).host };
    } catch {
      return { kind: "remote", host: base };
    }
  }
  try {
    return { kind: "local", host: new URL(origin).host };
  } catch {
    return { kind: "local", host: origin };
  }
}
