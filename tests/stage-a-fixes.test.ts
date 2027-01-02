import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createPairCode, redeemPairCode } from "../src/auth";
import { pairLink } from "../src/connection";
import { createTask } from "../src/engine/create";
import {
  clearActiveBinding,
  detectLanInterfaces,
  hostDisplayName,
  preferredOpenUrl,
  primaryLanIp,
  resolveConfiguredBind,
  updateNetworkSettings,
} from "../src/network";
import { deletePiProvider, piProvidersView, upsertPiProvider } from "../src/bots/pi-providers";
import { installedSdk } from "../src/pi-native-tool";
import { applyEvent, sayOptions } from "../src/server";
import { db, Store, useStore } from "../src/store";
import { workspaceSummary } from "../src/workspace-summary";

const ROOT = resolve(import.meta.dir, "..");
let dir = "";
const prevHome = process.env.VICBOT_HOME;
const prevHost = process.env.VICBOT_HOST;
const prevPort = process.env.VICBOT_PORT;
const prevPiAgentDir = process.env.VICBOT_PI_AGENT_DIR;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-stage-a-"));
  process.env.VICBOT_HOME = dir;
  process.env.VICBOT_PI_AGENT_DIR = join(dir, "pi", "agent");
  clearActiveBinding();
  useStore(new Store(":memory:"));
});

afterEach(() => {
  clearActiveBinding();
  rmSync(dir, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = prevHome;
  if (prevHost === undefined) delete process.env.VICBOT_HOST;
  else process.env.VICBOT_HOST = prevHost;
  if (prevPort === undefined) delete process.env.VICBOT_PORT;
  else process.env.VICBOT_PORT = prevPort;
  if (prevPiAgentDir === undefined) delete process.env.VICBOT_PI_AGENT_DIR;
  else process.env.VICBOT_PI_AGENT_DIR = prevPiAgentDir;
});

describe("dynamic IP detection and network configuration", () => {
  test("prioritizes real LAN IPv4 over virtual and tailscale adapters, and defaults to auto bind", () => {
    const fakeInterfaces = {
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      utun4: [{ address: "100.88.12.5", family: "IPv4", internal: false }],
      docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false }],
      en0: [{ address: "192.168.1.42", family: "IPv4", internal: false }],
      awdl0: [{ address: "169.254.10.2", family: "IPv4", internal: false }],
    } as unknown as ReturnType<typeof import("node:os").networkInterfaces>;

    const detected = detectLanInterfaces(fakeInterfaces);
    expect(detected.map((d) => d.address)).toEqual(["192.168.1.42", "172.17.0.1", "100.88.12.5"]);
    expect(primaryLanIp(fakeInterfaces)).toBe("192.168.1.42");
    expect(preferredOpenUrl("0.0.0.0", 7420, fakeInterfaces)).toBe("http://192.168.1.42:7420");
    expect(preferredOpenUrl("0.0.0.0", 7420, {})).toBe("http://127.0.0.1:7420");

    delete process.env.VICBOT_HOST;
    delete process.env.VICBOT_PORT;
    expect(resolveConfiguredBind()).toEqual({ host: "0.0.0.0", port: 7420, mode: "auto" });
  });

  test("persists hostName, bind mode, custom host and port, and rejects remote bind changes", () => {
    delete process.env.VICBOT_HOST;
    delete process.env.VICBOT_PORT;
    expect(() => updateNetworkSettings({ mode: "loopback" }, false)).toThrow(/host computer/i);

    const renamed = updateNetworkSettings({ hostName: "Lab Mac Studio" }, false);
    expect(renamed.rebindRequired).toBe(false);
    expect(hostDisplayName()).toBe("Lab Mac Studio");

    const custom = updateNetworkSettings({ mode: "custom", host: "192.168.1.42", port: 8420 }, true);
    expect(custom.rebindRequired).toBe(true);
    expect(custom.nextHost).toBe("192.168.1.42");
    expect(custom.nextPort).toBe(8420);
    expect(resolveConfiguredBind()).toEqual({ host: "192.168.1.42", port: 8420, mode: "custom" });
  });

  test("pairLink accepts both LAN direct QR links and Official Relay QR links", () => {
    expect(pairLink("http://192.168.1.42:7420/#pair=ABCD2345")).toEqual({
      base: "http://192.168.1.42:7420",
      code: "ABCD2345",
    });
    const route = "b".repeat(64);
    expect(pairLink(`https://vicbot.dpdns.org/relay/#pair=WXYZ6789&host=${route}`)).toEqual({
      base: `https://vicbot.dpdns.org/relay/h/${route}`,
      code: "WXYZ6789",
    });
    expect(() => pairLink("https://example.org/other/#pair=ABCD2345")).toThrow();
  });
});

describe("multi-workspace naming and cross-device reading continuation", () => {
  test("workspaceSummary returns machine/custom hostName instead of requiring relay domain labels", () => {
    updateNetworkSettings({ hostName: "My Research Workstation" }, false);
    const paired = redeemPairCode(createPairCode("standard").code, "iPhone");
    const summary = workspaceSummary({ device: paired.device.id, scope: "standard" });
    expect(summary.hostName).toBe("My Research Workstation");
    expect(summary.device).toBe(paired.device.id);
  });

  test("paired mobile device can continue host-owned and legacy readings; local host can continue mobile readings", () => {
    const phone = redeemPairCode(createPairCode("standard").code, "Phone");
    const tablet = redeemPairCode(createPairCode("standard").code, "Tablet");
    const localActor = { device: "local", scope: "full" as const };
    const phoneActor = { device: phone.device.id, scope: "standard" as const };
    const tabletActor = { device: tablet.device.id, scope: "standard" as const };

    const makeReadingConversation = (owner: string | undefined, channel = "app") => {
      const task = createTask({
        goal: "Read paper",
        route: "explore",
        effort: "quick",
        meta: {
          articleReading: "1",
          ...(owner ? { readingOwner: owner, readingConversationId: owner } : {}),
          ...(channel ? { readingChannel: channel } : {}),
        },
      });
      const existing = db().db.query("SELECT id FROM conversations WHERE execution_id=?").get(task.id) as { id: string } | null;
      if (existing) return existing.id;
      const created = applyEvent({ type: "talk.create", id: crypto.randomUUID() }, localActor) as { conversation: { id: string } };
      db().db.query("UPDATE conversations SET execution_id=? WHERE id=?").run(task.id, created.conversation.id);
      return created.conversation.id;
    };

    // 1. Reading started on PC ('local') -> Phone continues without 403
    const pcConv = makeReadingConversation("local");
    expect(() => sayOptions({ type: "say", id: "m1", conversationId: pcConv, text: "总结一下结论" }, phoneActor)).not.toThrow();

    // 2. Legacy reading without owner -> Phone continues without 403
    const legacyConv = makeReadingConversation(undefined);
    expect(() => sayOptions({ type: "say", id: "m2", conversationId: legacyConv, text: "第三节讲了什么" }, phoneActor)).not.toThrow();

    // 3. Reading started on Phone -> PC ('local') continues without 403
    const phoneConv = makeReadingConversation(phone.device.id);
    expect(() => sayOptions({ type: "say", id: "m3", conversationId: phoneConv, text: "补充表格" }, localActor)).not.toThrow();

    // 4. Reading started on Phone -> Different non-local paired device still requires handoff
    expect(() => sayOptions({ type: "say", id: "m4", conversationId: phoneConv, text: "越权访问" }, tabletActor)).toThrow(
      /reading belongs to another device or channel/,
    );

    // 5. External channel reading -> App device stays isolated
    const wechatConv = makeReadingConversation("wechat:user1", "wechat");
    expect(() => sayOptions({ type: "say", id: "m5", conversationId: wechatConv, text: "跨渠道" }, phoneActor)).toThrow(
      /reading belongs to another device or channel/,
    );
  });
});

describe("embedded Pi SDK provider setup and zero-external-CLI support", () => {
  test("saves provider config + masked auth.json and resolves through real bundled Pi ModelRuntime", async () => {
    const view = upsertPiProvider({
      id: "deepseek",
      name: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1/",
      api: "openai-completions",
      apiKey: "sk-test-secret-1234567890",
      models: ["deepseek-chat", "deepseek-reasoner"],
      setDefault: true,
    });

    expect(view.defaultProvider).toBe("deepseek");
    expect(view.defaultModel).toBe("deepseek-chat");
    expect(view.providers).toHaveLength(1);
    expect(view.providers[0]).toMatchObject({
      id: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      hasKey: true,
      keyPreview: "sk-t…7890",
      authType: "api_key",
    });
    // Raw API key must never appear in the view returned to clients
    expect(JSON.stringify(view)).not.toContain("sk-test-secret-1234567890");

    const agentDir = join(dir, "pi", "agent");
    const authPath = join(agentDir, "auth.json");
    const modelsPath = join(agentDir, "models.json");
    expect(existsSync(authPath)).toBe(true);
    expect(existsSync(modelsPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(authPath).mode & 0o077).toBe(0);
    }

    // Verify the actual bundled Pi SDK ModelRuntime loads our generated models.json & auth.json cleanly
    const runtime = await ModelRuntime.create({
      authPath,
      modelsStorePath: join(dir, "models-store.json"),
      modelsPath,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    expect(runtime.getError()).toBeUndefined();
    const resolved = runtime.getModel("deepseek", "deepseek-chat");
    expect(resolved?.provider).toBe("deepseek");
    expect(resolved?.id).toBe("deepseek-chat");

    const afterDelete = deletePiProvider("deepseek");
    expect(afterDelete.providers).toHaveLength(0);
    expect(afterDelete.defaultProvider).toBeNull();
    expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({});
  });

  test("installedSdk resolves bundled Pi SDK even without external pi binary on PATH", () => {
    const prevPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const sdk = installedSdk();
      expect(sdk).not.toBeNull();
    } finally {
      process.env.PATH = prevPath;
    }
  });

  test("bin/vicbot.mjs wrapper runs CLI help cleanly under node", () => {
    const proc = Bun.spawnSync(["node", join(ROOT, "bin", "vicbot.mjs"), "help"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toContain("vicbot");
  });
});
