import { expect, test } from "bun:test";
import {
  buildCloudAuthUrl,
  capacitorBrowser,
  injectedCloudOrigin,
  normalizeCloudOrigin,
  openCloudAuth,
  rememberCloudOrigin,
  safeReturnUrl,
  savedCloudOrigin,
  workspaceIdentity,
  type InAppBrowser,
} from "../ui/cloud";

const memoryStore = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    values,
  };
};

test("a Cloud address is an HTTPS origin with an optional path prefix", () => {
  expect(normalizeCloudOrigin(" https://cloud.example.com/ ")).toBe("https://cloud.example.com");
  expect(normalizeCloudOrigin("https://cloud.example.com/cloud/")).toBe("https://cloud.example.com/cloud");
  expect(normalizeCloudOrigin("https://cloud.example.com:8443")).toBe("https://cloud.example.com:8443");
  expect(normalizeCloudOrigin("http://cloud.example.com")).toBeNull();
  expect(normalizeCloudOrigin("https://user:pw@cloud.example.com")).toBeNull();
  expect(normalizeCloudOrigin("https://cloud.example.com/login")).toBe("https://cloud.example.com/login");
  expect(normalizeCloudOrigin("https://cloud.example.com/login?next=/x")).toBeNull();
  expect(normalizeCloudOrigin("https://cloud.example.com/#register")).toBeNull();
  expect(normalizeCloudOrigin("javascript:alert(1)")).toBeNull();
  expect(normalizeCloudOrigin("")).toBeNull();
  expect(normalizeCloudOrigin(null)).toBeNull();
});

test("the injected address wins over an older saved address, and user entry is remembered", () => {
  expect(injectedCloudOrigin({ VICBOT_CLOUD_URL: "https://cloud.example.com/" })).toBe("https://cloud.example.com");
  expect(injectedCloudOrigin({ VICBOT_CLOUD_URL: "http://cloud.example.com" })).toBeNull();
  const store = memoryStore();
  expect(rememberCloudOrigin("https://cloud.example.com/cloud/", store)).toBe("https://cloud.example.com/cloud");
  expect(savedCloudOrigin(store)).toBe("https://cloud.example.com/cloud");
  expect(rememberCloudOrigin("not a URL", store)).toBeNull();
  expect(savedCloudOrigin(store)).toBe("https://cloud.example.com/cloud");
});

test("hosted login and registration keep the Cloud page and a sanitised return", () => {
  const login = buildCloudAuthUrl("https://cloud.example.com", "login", {
    returnTo: "http://127.0.0.1:7420/chat?c=t0000000001&token=vb_secret",
  });
  const parsed = new URL(login);
  expect(parsed.origin).toBe("https://cloud.example.com");
  expect(parsed.pathname).toBe("/login");
  expect(parsed.hash).toBe("");
  const returned = parsed.searchParams.get("return") ?? "";
  expect(returned).toContain("http://127.0.0.1:7420/chat?c=t0000000001");
  expect(returned).not.toContain("vb_secret");

  const register = new URL(buildCloudAuthUrl("https://cloud.example.com/cloud", "register", { returnTo: "/home?c=1" }));
  expect(register.pathname).toBe("/cloud/login");
  expect(register.hash).toBe("#register");
  expect(register.searchParams.get("return")).toBe("/home?c=1");

  const switched = new URL(buildCloudAuthUrl("https://cloud.example.com", "login", { returnTo: "http://localhost:7420/", switching: true }));
  expect(switched.searchParams.get("switch")).toBe("1");
});

test("return addresses stay on this client or a loopback page and lose token-shaped fields", () => {
  const trusted = ["https://app.example.com"];
  expect(safeReturnUrl("/home?c=t1", trusted)).toBe("/home?c=t1");
  expect(safeReturnUrl("/home?c=t1&token=vb_secret", trusted)).toBe("/home?c=t1");
  expect(safeReturnUrl("/home#access_token=vb_secret", trusted)).toBe("/home");
  expect(safeReturnUrl("//evil.example/steal", trusted)).toBeNull();
  expect(safeReturnUrl("https://evil.example/steal", trusted)).toBeNull();
  expect(safeReturnUrl("https://app.example.com/home?token=vb_secret", trusted)).toBe("https://app.example.com/home");
  expect(safeReturnUrl("https://app.example.com/home#access_token=vb_secret", trusted)).toBe("https://app.example.com/home");
  expect(safeReturnUrl("javascript:alert(1)", trusted)).toBeNull();
  expect(safeReturnUrl("http://127.0.0.1:7420/chat", [])).toBe("http://127.0.0.1:7420/chat");
  expect(safeReturnUrl("", trusted)).toBeNull();
});

test("Android uses the in-app browser while the desktop keeps its local tab", () => {
  const opened: string[] = [];
  const browser: InAppBrowser = { open: ({ url }) => opened.push(url) };
  expect(openCloudAuth("https://cloud.example.com/login", { native: true, browser })).toBe("in-app");
  expect(opened).toEqual(["https://cloud.example.com/login"]);

  const inApp: string[] = [];
  expect(openCloudAuth("https://cloud.example.com/login", { native: true, navigate: (url) => inApp.push(url) })).toBe("navigate");
  expect(inApp).toEqual(["https://cloud.example.com/login"]);

  const tabs: string[] = [];
  expect(openCloudAuth("https://cloud.example.com/login", { native: false, openWindow: (url) => tabs.push(url) })).toBe("window");
  expect(tabs).toEqual(["https://cloud.example.com/login"]);

  const navigated: string[] = [];
  expect(openCloudAuth("https://cloud.example.com/login", { openWindow: () => false, navigate: (url) => navigated.push(url) })).toBe("navigate");
  expect(navigated).toEqual(["https://cloud.example.com/login"]);
  expect(() => openCloudAuth("http://cloud.example.com/login", {})).toThrow("HTTPS");
});

test("the native browser plugin is found only when it is actually registered", () => {
  const open = () => undefined;
  expect(capacitorBrowser({ Capacitor: { Plugins: { Browser: { open } } } })).not.toBeNull();
  expect(capacitorBrowser({ Capacitor: { Browser: { open } } })).not.toBeNull();
  expect(capacitorBrowser({ Capacitor: {} })).toBeNull();
  expect(capacitorBrowser({})).toBeNull();
});

test("the switcher names the workspace and its host without leaking a token", () => {
  expect(workspaceIdentity("", "http://127.0.0.1:7420", false)).toEqual({ kind: "local", host: "127.0.0.1:7420" });
  expect(workspaceIdentity("https://host.example.com/relay", "http://127.0.0.1:7420", false)).toEqual({ kind: "remote", host: "host.example.com" });
  expect(workspaceIdentity("", "https://cloud.example.com", true)).toEqual({ kind: "cloud", host: "cloud.example.com" });
});
