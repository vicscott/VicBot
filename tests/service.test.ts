import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentPlatform,
  defaultServicePath,
  installService,
  platformMismatch,
  redactSecrets,
  serviceCommands,
  serviceConfig,
  statusService,
  uninstallService,
  type ServiceRunner,
} from "../src/service";

const previousAllowed = process.env.VICBOT_ALLOWED_HOSTS;
const roots: string[] = [];
const ROOT = join(import.meta.dir, "..");

afterEach(() => {
  if (previousAllowed === undefined) delete process.env.VICBOT_ALLOWED_HOSTS;
  else process.env.VICBOT_ALLOWED_HOSTS = previousAllowed;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "vicbot-service-"));
  roots.push(root);
  return root;
}

test("the linux unit carries PATH and allowed hosts, and escapes systemd expansion", () => {
  process.env.VICBOT_ALLOWED_HOSTS = "vicbot.example.ts.net:7420";
  const cfg = serviceConfig("linux", {
    command: ["/opt/100%vic/$x/bun", "/srv/vic bot/src/cli.ts", "serve"],
    home: "/home/me/.vicbot",
    outPath: "/home/me/.config/systemd/user/vicbot.service",
  });
  expect(cfg.content).toContain("Environment=\"PATH=");
  expect(cfg.content).toContain("VICBOT_ALLOWED_HOSTS=vicbot.example.ts.net:7420");
  expect(cfg.content).toContain("/opt/100%%vic/$$x/bun");
  expect(cfg.content).toContain('"/srv/vic bot/src/cli.ts"');
});

test("install and uninstall point at the file that was written", () => {
  const cfg = serviceConfig("linux", { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], outPath: "/tmp/custom.service" });
  expect(cfg.path).toBe("/tmp/custom.service");
  expect(cfg.install).toContain('systemctl --user link "/tmp/custom.service"');
  expect(cfg.uninstall).toContain('rm "/tmp/custom.service"');
});

test("the macOS plist includes PATH and the written path", () => {
  const cfg = serviceConfig("macos", {
    command: ["/opt/homebrew/bin/bun", "/srv/vicbot/src/cli.ts", "serve"],
    home: "/tmp/vicbot-home",
    outPath: "/tmp/com.vicbot.agent.plist",
  });
  expect(cfg.content).toContain("<key>PATH</key>");
  expect(cfg.content).toContain("<key>WorkingDirectory</key>");
  expect(cfg.install).toContain('"/tmp/com.vicbot.agent.plist"');
  expect(cfg.uninstall).toContain("bootout");
});

test("the service bakes in the Telegram bridge settings and warns about the token", () => {
  const previousToken = process.env.VICBOT_TELEGRAM_TOKEN;
  const previousChats = process.env.VICBOT_TELEGRAM_CHATS;
  try {
    process.env.VICBOT_TELEGRAM_TOKEN = "123:secret";
    process.env.VICBOT_TELEGRAM_CHATS = "42";
    const cfg = serviceConfig("linux", { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], outPath: "/tmp/vicbot.service" });
    expect(cfg.content).toContain('Environment="VICBOT_TELEGRAM_TOKEN=123:secret"');
    expect(cfg.content).toContain('Environment="VICBOT_TELEGRAM_CHATS=42"');
    expect(cfg.notes.some((n) => n.includes("chmod 600"))).toBe(true);
  } finally {
    if (previousToken === undefined) delete process.env.VICBOT_TELEGRAM_TOKEN;
    else process.env.VICBOT_TELEGRAM_TOKEN = previousToken;
    if (previousChats === undefined) delete process.env.VICBOT_TELEGRAM_CHATS;
    else process.env.VICBOT_TELEGRAM_CHATS = previousChats;
  }
});

test("the service bakes in WeChat callback settings and warns about their credentials", () => {
  const keys = ["VICBOT_WECHAT_TOKEN", "VICBOT_WECHAT_AES_KEY", "VICBOT_WECHAT_PUBLIC_HOST", "VICBOT_WECHAT_OPENIDS"] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const token = ["wx", "service", "test"].join("-");
  try {
    process.env.VICBOT_WECHAT_TOKEN = token;
    process.env.VICBOT_WECHAT_AES_KEY = ["aes", "service", "test"].join("-");
    process.env.VICBOT_WECHAT_PUBLIC_HOST = "vic.example.com";
    process.env.VICBOT_WECHAT_OPENIDS = "openid-1";
    const cfg = serviceConfig("linux", { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], outPath: "/tmp/vicbot.service" });
    expect(cfg.content).toContain(`Environment="VICBOT_WECHAT_TOKEN=${token}"`);
    expect(cfg.content).toContain('Environment="VICBOT_WECHAT_OPENIDS=openid-1"');
    expect(cfg.notes.some((n) => n.includes("WeChat callback credentials"))).toBe(true);
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the service preserves speech and Outlook configuration", () => {
  const keys = [
    "VICBOT_ASR_URL",
    "VICBOT_ASR_API_KEY",
    "VICBOT_ASR_MODEL",
    "VICBOT_ASR_LANGUAGE",
    "VICBOT_OUTLOOK_CLIENT_ID",
    "VICBOT_OUTLOOK_TENANT",
    "VICBOT_OUTLOOK_TOKEN_FILE",
  ] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const asrKey = ["asr", "service", "key"].join("-");
  try {
    process.env.VICBOT_ASR_URL = "http://127.0.0.1:8080/v1/audio/transcriptions";
    process.env.VICBOT_ASR_API_KEY = asrKey;
    process.env.VICBOT_ASR_MODEL = "whisper-1";
    process.env.VICBOT_ASR_LANGUAGE = "zh";
    process.env.VICBOT_OUTLOOK_CLIENT_ID = "00000000-0000-0000-0000-000000000000";
    process.env.VICBOT_OUTLOOK_TENANT = "contoso.example";
    process.env.VICBOT_OUTLOOK_TOKEN_FILE = "/tmp/outlook.json";
    const cfg = serviceConfig("linux", { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], outPath: "/tmp/vicbot.service" });
    expect(cfg.content).toContain('Environment="VICBOT_ASR_URL=http://127.0.0.1:8080/v1/audio/transcriptions"');
    expect(cfg.content).toContain(`Environment="VICBOT_ASR_API_KEY=${asrKey}"`);
    expect(cfg.content).toContain('Environment="VICBOT_OUTLOOK_CLIENT_ID=00000000-0000-0000-0000-000000000000"');
    expect(cfg.notes.some((n) => n.includes("speech-provider API key"))).toBe(true);
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("the windows task carries the environment and a log file", () => {
  const cfg = serviceConfig("windows", {
    command: ["/tmp/bun.exe", "/tmp/vicbot/src/cli.ts", "serve"],
    home: "/tmp/vicbot-home",
    host: "127.0.0.1",
    port: 9000,
    outPath: "/tmp/vicbot-task.xml",
  });
  expect(cfg.content).toContain("VICBOT_HOME=/tmp/vicbot-home");
  expect(cfg.content).toContain("VICBOT_PORT=9000");
  expect(cfg.content).toContain("vicbot.log");
  expect(cfg.install).toContain('"/tmp/vicbot-task.xml"');
});

test("each platform's install commands are ordered and use argv, not a shell", () => {
  const linux = serviceConfig("linux", { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], outPath: "/tmp/custom.service" });
  expect(serviceCommands("linux", linux, "install").map((c) => c.argv)).toEqual([
    ["systemctl", "--user", "link", "--force", "/tmp/custom.service"],
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "--now", "custom"],
  ]);
  expect(serviceCommands("linux", linux, "uninstall")[0]!.optional).toBe(true);
  expect(serviceCommands("linux", linux, "status")[0]!.argv).toEqual(["systemctl", "--user", "is-active", "custom"]);

  const defaultLinux = serviceConfig("linux", { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"] });
  expect(defaultLinux.path).toBe(defaultServicePath("linux"));
  expect(serviceCommands("linux", defaultLinux, "install").map((c) => c.argv[0])).toEqual(["systemctl", "systemctl"]);

  const mac = serviceConfig("macos", { command: ["/opt/homebrew/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], outPath: "/tmp/com.vicbot.agent.plist" });
  const macInstall = serviceCommands("macos", mac, "install");
  expect(macInstall.map((c) => c.argv[1])).toEqual(["bootout", "bootstrap"]);
  expect(macInstall[0]!.optional).toBe(true);
  expect(serviceCommands("macos", mac, "uninstall")[0]!.optional).toBe(true);

  const win = serviceConfig("windows", { command: ["/tmp/bun.exe", "/tmp/vicbot/src/cli.ts", "serve"], outPath: "/tmp/vicbot-task.xml" });
  const winInstall = serviceCommands("windows", win, "install");
  expect(winInstall.map((c) => c.argv[1])).toEqual(["/End", "/Create", "/Run"]);
  expect(winInstall[0]!.optional).toBe(true);
  expect(serviceCommands("windows", win, "status")[0]!.argv).toContain("/Query");
});

test("install writes a private definition and registers it through the injected runner", async () => {
  const root = tempRoot();
  const home = join(root, "data");
  const out = join(root, "vicbot.service");
  const calls: string[][] = [];
  const runner: ServiceRunner = async (argv) => {
    calls.push(argv);
    return { code: 0, stdout: "", stderr: "" };
  };
  const result = await installService("linux", {
    command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"],
    home,
    outPath: out,
  }, runner);
  expect(result.ok).toBe(true);
  expect(existsSync(out)).toBe(true);
  expect(statSync(out).mode & 0o777).toBe(0o600);
  expect(readFileSync(out, "utf8")).toContain("VICBOT_HOME=" + home);
  expect(calls).toEqual([
    ["systemctl", "--user", "link", "--force", out],
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "--now", "vicbot"],
  ]);
});

test("a required manager failure stops the sequence, leaves the definition and redacts secrets", async () => {
  const root = tempRoot();
  const out = join(root, "vicbot.service");
  const previousToken = process.env.VICBOT_TELEGRAM_TOKEN;
  const token = ["service", "secret", "value"].join("-");
  try {
    process.env.VICBOT_TELEGRAM_TOKEN = token;
    const result = await installService("linux", {
      command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"],
      home: join(root, "data"),
      outPath: out,
    }, async (argv) => argv.includes("daemon-reload")
      ? { code: 1, stdout: "", stderr: `failed with ${token}` }
      : { code: 0, stdout: "", stderr: "" });
    expect(result.ok).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.results[1]!.stderr).toBe("failed with [redacted]");
    expect(existsSync(out)).toBe(true);
  } finally {
    if (previousToken === undefined) delete process.env.VICBOT_TELEGRAM_TOKEN;
    else process.env.VICBOT_TELEGRAM_TOKEN = previousToken;
  }
  expect(redactSecrets("no secret here")).toBe("no secret here");
});

test("install and uninstall are idempotent and never remove the data directory", async () => {
  const root = tempRoot();
  const home = join(root, "data");
  const out = join(root, "vicbot.service");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "keep.txt"), "keep");
  const calls: string[][] = [];
  const runner: ServiceRunner = async (argv) => {
    calls.push(argv);
    return { code: 0, stdout: "", stderr: "" };
  };
  const opts = { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], home, outPath: out };
  await installService("linux", opts, runner);
  await installService("linux", opts, runner);
  expect(existsSync(out)).toBe(true);
  expect(calls.filter((argv) => argv.includes("daemon-reload"))).toHaveLength(2);

  const first = await uninstallService("linux", opts, runner);
  expect(first.removed).toBe(true);
  expect(existsSync(out)).toBe(false);
  const second = await uninstallService("linux", opts, runner);
  expect(second.removed).toBe(false);
  expect(readFileSync(join(home, "keep.txt"), "utf8")).toBe("keep");
});

test("install and uninstall refuse unrelated files and paths inside the data directory", async () => {
  const root = tempRoot();
  const home = join(root, "data");
  mkdirSync(home, { recursive: true });
  const unrelated = join(root, "notes.txt");
  writeFileSync(unrelated, "personal notes");
  let calls = 0;
  const runner: ServiceRunner = async () => {
    calls++;
    return { code: 0, stdout: "", stderr: "" };
  };
  const opts = { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], home, outPath: unrelated };
  await expect(installService("linux", opts, runner)).rejects.toThrow(/does not look like a VicBot service definition/);
  await expect(uninstallService("linux", opts, runner)).rejects.toThrow(/does not look like a VicBot service definition/);
  expect(readFileSync(unrelated, "utf8")).toBe("personal notes");
  expect(calls).toBe(0);

  const inside = join(home, "inside.service");
  writeFileSync(inside, serviceConfig("linux", { ...opts, outPath: inside }).content);
  await expect(uninstallService("linux", { ...opts, outPath: inside }, runner)).rejects.toThrow(/inside the VicBot data directory/);
  expect(existsSync(inside)).toBe(true);
  expect(calls).toBe(0);
});

test("status reports running, stopped, installed and unknown without writing", async () => {
  const root = tempRoot();
  const home = join(root, "data");
  const out = join(root, "vicbot.service");
  const opts = { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], home, outPath: out };
  const previousToken = process.env.VICBOT_TELEGRAM_TOKEN;
  const token = ["status", "secret", "value"].join("-");
  let active;
  try {
    process.env.VICBOT_TELEGRAM_TOKEN = token;
    active = await statusService("linux", opts, async () => ({ code: 0, stdout: "active\n", stderr: "" }));
    // Status must not hand the generated definition (and its environment) back to a caller that
    // might log it, even though serviceConfig has to build that content to compute the path.
    expect(JSON.stringify(active)).not.toContain(token);
    expect("config" in active).toBe(false);
  } finally {
    if (previousToken === undefined) delete process.env.VICBOT_TELEGRAM_TOKEN;
    else process.env.VICBOT_TELEGRAM_TOKEN = previousToken;
  }
  expect(active!.state).toBe("running");
  expect(active!.path).toBe(out);
  expect(existsSync(out)).toBe(false);

  writeFileSync(out, "generated");
  const inactive = await statusService("linux", opts, async () => ({ code: 3, stdout: "inactive\n", stderr: "" }));
  expect(inactive.state).toBe("stopped");
  const installed = await statusService("linux", opts, async () => ({ code: 3, stdout: "", stderr: "" }));
  expect(installed.state).toBe("installed");
  expect(installed.managerMissing).toBe(false);

  const noManager = await statusService("linux", opts, async () => ({ code: 127, stdout: "", stderr: "Executable not found" }));
  expect(noManager.state).toBe("unknown");
  expect(noManager.managerMissing).toBe(true);

  const missing = await statusService("linux", { ...opts, outPath: join(root, "absent.service") }, async () => ({ code: 4, stdout: "", stderr: "" }));
  expect(missing.state).toBe("unknown");
  expect(missing.managerMissing).toBe(false);
});

test("uninstall retains a definition when the manager cannot confirm the service is gone", async () => {
  const root = tempRoot();
  const home = join(root, "data");
  const out = join(root, "vicbot.service");
  const opts = { command: ["/usr/bin/bun", "/srv/vicbot/src/cli.ts", "serve"], home, outPath: out };
  await installService("linux", opts, async () => ({ code: 0, stdout: "", stderr: "" }));

  const ambiguous = await uninstallService("linux", opts, async () => ({ code: 1, stdout: "", stderr: "permission denied" }));
  expect(ambiguous.ok).toBe(false);
  expect(ambiguous.retained).toBe(true);
  expect(ambiguous.removed).toBe(false);
  expect(existsSync(out)).toBe(true);

  const missingManager = await uninstallService("linux", opts, async () => ({ code: 127, stdout: "", stderr: "Executable not found" }));
  expect(missingManager.ok).toBe(false);
  expect(missingManager.retained).toBe(true);
  expect(existsSync(out)).toBe(true);

  const absent = await uninstallService("linux", opts, async () => ({ code: 5, stdout: "", stderr: "Unit vicbot.service not loaded." }));
  expect(absent.ok).toBe(true);
  expect(absent.retained).toBe(false);
  expect(absent.removed).toBe(true);
  expect(existsSync(out)).toBe(false);
});

test("a foreign platform is refused unless explicitly overridden", () => {
  const other = currentPlatform() === "linux" ? "macos" : "linux";
  expect(platformMismatch(other)).toContain("--force-platform");
  expect(platformMismatch(other, true)).toBeNull();
  expect(platformMismatch(currentPlatform())).toBeNull();
});

test("install without --yes prints the plan and creates nothing", async () => {
  const root = tempRoot();
  const out = join(root, "vicbot.service");
  const proc = Bun.spawn([process.execPath, "src/cli.ts", "service", "install", "--platform", currentPlatform(), "--out", out], {
    cwd: ROOT,
    env: { ...process.env, VICBOT_HOME: join(root, "data") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code).toBe(1);
  expect(stdout).toContain("install plan");
  expect(stdout).toContain("definition:");
  expect(stdout).toContain("data:");
  expect(stdout).toContain("Nothing was installed");
  expect(stderr).toBe("");
  expect(existsSync(out)).toBe(false);
});

test("the CLI refuses a foreign platform before running any manager", async () => {
  const other = currentPlatform() === "linux" ? "macos" : "linux";
  const proc = Bun.spawn([process.execPath, "src/cli.ts", "service", "status", "--platform", other], {
    cwd: ROOT,
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("--force-platform");
});
