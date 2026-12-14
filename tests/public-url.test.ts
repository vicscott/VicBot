import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicBaseUrl, publicUrlView, savedPublicUrl, setPublicUrl, urlReach } from "../src/public-url";
import { xCallbackUrl, xView } from "../src/x";
import { feishuView } from "../src/feishu";
import { PORT } from "../src/config";

const previousPublic = process.env.VICBOT_PUBLIC_URL;
const previousConnectors = process.env.VICBOT_CONNECTORS_DIR;
const previousXDir = process.env.VICBOT_X_DIR;
const previousFeishuDir = process.env.VICBOT_FEISHU_DIR;
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-public-"));
  process.env.VICBOT_CONNECTORS_DIR = dir;
  process.env.VICBOT_X_DIR = join(dir, "x");
  process.env.VICBOT_FEISHU_DIR = join(dir, "feishu");
  delete process.env.VICBOT_PUBLIC_URL;
});

afterEach(() => {
  if (previousConnectors === undefined) delete process.env.VICBOT_CONNECTORS_DIR;
  else process.env.VICBOT_CONNECTORS_DIR = previousConnectors;
  if (previousPublic === undefined) delete process.env.VICBOT_PUBLIC_URL;
  else process.env.VICBOT_PUBLIC_URL = previousPublic;
  if (previousXDir === undefined) delete process.env.VICBOT_X_DIR;
  else process.env.VICBOT_X_DIR = previousXDir;
  if (previousFeishuDir === undefined) delete process.env.VICBOT_FEISHU_DIR;
  else process.env.VICBOT_FEISHU_DIR = previousFeishuDir;
  rmSync(dir, { recursive: true, force: true });
});

test("the default address is loopback on this daemon's own port, and it says so", () => {
  const view = publicUrlView();
  expect(view.publicUrl).toBe(`http://127.0.0.1:${PORT}`);
  expect(view.reach).toBe("loopback");
  expect(view.pinnedByEnv).toBe(false);
});

test("a loopback address cannot be saved, because a provider cannot dial it", () => {
  expect(() => setPublicUrl("http://127.0.0.1:7420")).toThrow(/cannot reach 127\.0\.0\.1/);
  expect(() => setPublicUrl("http://localhost:9000")).toThrow(/cannot reach/);
  expect(savedPublicUrl()).toBe("");
});

test("a path, a query or a bad scheme is refused instead of corrupting the callback", () => {
  expect(() => setPublicUrl("https://vicbot.example.com/v1")).toThrow(/no path/);
  expect(() => setPublicUrl("https://vicbot.example.com/?a=1")).toThrow(/no query/);
  expect(() => setPublicUrl("ftp://vicbot.example.com")).toThrow(/http/);
  expect(() => setPublicUrl("vicbot.example.com")).toThrow(/looks like/);
});

test("the first save creates its directory, so a fresh host does not answer 400", () => {
  // The directory does not exist on a host that never saved anything; writing into it must create
  // it rather than fail with ENOENT, which the page could only report as a generic error.
  process.env.VICBOT_CONNECTORS_DIR = join(dir, "never", "created");
  expect(publicUrlView().reach).toBe("loopback");
  expect(setPublicUrl("https://fresh.example.com").url).toBe("https://fresh.example.com");
  expect(publicBaseUrl()).toBe("https://fresh.example.com");
  expect(existsSync(join(dir, "never", "created", "public-url.json"))).toBe(true);
});

test("a saved public address is what the callbacks are built from", () => {
  const saved = setPublicUrl("https://vicbot.example.com");
  expect(saved).toMatchObject({ url: "https://vicbot.example.com", reach: "public" });
  expect(publicBaseUrl()).toBe("https://vicbot.example.com");
  expect(xCallbackUrl()).toBe("https://vicbot.example.com/v1/x/oauth/callback");
  expect(xView()).toMatchObject({ publicUrl: "https://vicbot.example.com", reach: "public" });
  expect(feishuView().webhookUrl).toBe("https://vicbot.example.com/v1/feishu/event");
});

test("X insists on https, because X refuses a plain-http redirect URI", () => {
  expect(() => setPublicUrl("http://203.0.113.9:17420", { https: true })).toThrow(/https/);
  // Feishu accepts http, so the same address is fine there.
  expect(setPublicUrl("http://203.0.113.9:17420").url).toBe("http://203.0.113.9:17420");
});

test("a private address is allowed but reported as unreachable from the internet", () => {
  const saved = setPublicUrl("http://192.168.1.20:7420");
  expect(saved.reach).toBe("private");
  expect(urlReach("http://10.0.0.5")).toBe("private");
  expect(urlReach("http://172.20.1.2")).toBe("private");
  expect(urlReach("http://172.32.1.2")).toBe("public");
  expect(urlReach("https://vicbot.dpdns.org")).toBe("public");
});

test("the environment wins, and the view says the page cannot change it", () => {
  process.env.VICBOT_PUBLIC_URL = "https://env.example.com";
  setPublicUrl("https://saved.example.com");
  expect(publicBaseUrl()).toBe("https://env.example.com");
  expect(publicUrlView().pinnedByEnv).toBe(true);
});
