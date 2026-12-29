import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOutboundProxy } from "../src/outbound";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-outbound-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("no proxy configured means nothing changes", () => {
  const env: NodeJS.ProcessEnv = {};
  expect(applyOutboundProxy(env, dir)).toBe("");
  expect(env.HTTPS_PROXY).toBeUndefined();
  expect(env.NO_PROXY).toBeUndefined();
});

test("the proxy file is read, and loopback is kept out of it", () => {
  writeFileSync(join(dir, "proxy"), "http://127.0.0.1:7897\n", { mode: 0o600 });
  const env: NodeJS.ProcessEnv = {};
  expect(applyOutboundProxy(env, dir)).toBe("http://127.0.0.1:7897");
  // Bun reads either case, so both are set rather than trusting one spelling.
  expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
  expect(env.https_proxy).toBe("http://127.0.0.1:7897");
  // The Proton Mail Bridge, the WeChat listener and the daemon's own API are all on loopback; a
  // proxy in front of them is a failure mode with no upside.
  expect(env.NO_PROXY).toBe("127.0.0.1,localhost,::1");
});

test("an existing NO_PROXY list is extended, not replaced", () => {
  writeFileSync(join(dir, "proxy"), "http://127.0.0.1:7897");
  const env: NodeJS.ProcessEnv = { NO_PROXY: "example.com, 10.0.0.0/8" };
  applyOutboundProxy(env, dir);
  expect(env.NO_PROXY).toBe("example.com,10.0.0.0/8,127.0.0.1,localhost,::1");
});

test("daemon proxy exclusions preserve existing hosts and survive repeated setup", () => {
  const env: NodeJS.ProcessEnv = {
    HTTPS_PROXY: "http://127.0.0.1:7897",
    no_proxy: "example.com",
    VICBOT_NO_PROXY: " qyapi.weixin.qq.com, example.com, ",
  };
  applyOutboundProxy(env, dir);
  applyOutboundProxy(env, dir);
  expect(env.NO_PROXY).toBe("example.com,qyapi.weixin.qq.com,127.0.0.1,localhost,::1");
  expect(env.no_proxy).toBe(env.NO_PROXY);
  expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
});

test("the environment wins over the file", () => {
  writeFileSync(join(dir, "proxy"), "http://127.0.0.1:7897");
  const env: NodeJS.ProcessEnv = { HTTPS_PROXY: "http://127.0.0.1:1080" };
  expect(applyOutboundProxy(env, dir)).toBe("http://127.0.0.1:1080");
  expect(env.HTTP_PROXY).toBe("http://127.0.0.1:1080");
});

test("a proxy that is not an http address is refused instead of silently applied", () => {
  writeFileSync(join(dir, "proxy"), "socks5://127.0.0.1:7897");
  expect(() => applyOutboundProxy({}, dir)).toThrow(/looks like http:\/\/127\.0\.0\.1:7897/);
});
