import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const START_TIMEOUT_MS = 25_000;
const HEALTH_TIMEOUT_MS = 1_200;

function homeDir() {
  return process.env.VICBOT_HOME || join(homedir(), ".vicbot");
}

function readOwnerFile() {
  try {
    const raw = readFileSync(join(homeDir(), "daemon-owner.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.host === "string" && Number.isInteger(parsed.port)) {
      return parsed;
    }
  } catch {
    // Owner file does not exist yet or daemon is stopped.
  }
  return null;
}

function readNetworkPort() {
  const envPort = Number(process.env.VICBOT_PORT);
  if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) return envPort;
  try {
    const parsed = JSON.parse(readFileSync(join(homeDir(), "network.json"), "utf8"));
    const port = Number(parsed?.port);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  } catch {}
  return 7420;
}

/**
 * Resolves how to invoke the bundled or workspace VicBot Core executable.
 */
export function resolveCoreCommand({ appRoot, resourcesPath, isPackaged }) {
  const binName = process.platform === "win32" ? "vic.exe" : "vic";
  const candidates = [];
  if (process.env.VICBOT_CORE_BIN) candidates.push(process.env.VICBOT_CORE_BIN);
  if (isPackaged && resourcesPath) {
    candidates.push(join(resourcesPath, "bin", binName));
  }
  candidates.push(join(appRoot, "resources", "bin", binName));
  candidates.push(resolve(appRoot, "..", "dist", process.platform === "win32" ? "vicbot.exe" : "vicbot"));

  for (const bin of candidates) {
    if (bin && existsSync(bin)) {
      return { cmd: bin, prefixArgs: [], kind: "binary" };
    }
  }

  const cliTs = resolve(appRoot, "..", "src", "cli.ts");
  if (existsSync(cliTs)) {
    const bunBin = process.env.VICBOT_BUN_BIN || "bun";
    return { cmd: bunBin, prefixArgs: [cliTs], kind: "source", cwd: resolve(appRoot, "..") };
  }

  throw new Error("Could not find the bundled VicBot Core executable.");
}

async function probeHealth(origin) {
  try {
    const res = await fetch(`${origin}/healthz`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.ok && typeof data.version === "string") return data;
  } catch {}
  return null;
}

function loopbackOriginFor(port) {
  return `http://127.0.0.1:${port}`;
}

export class CoreManager {
  constructor(options) {
    this.options = options;
    this.child = null;
    this.ownedByDesktop = false;
    this.status = {
      state: "stopped",
      url: loopbackOriginFor(readNetworkPort()),
      loopbackUrl: loopbackOriginFor(readNetworkPort()),
      version: null,
      pid: null,
      error: null,
    };
  }

  resolveOpenUrl(command) {
    try {
      const result = spawnSync(command.cmd, [...command.prefixArgs, "url"], {
        cwd: command.cwd,
        env: process.env,
        encoding: "utf8",
        timeout: 4_000,
        windowsHide: true,
      });
      const line = (result.stdout || "").trim().split(/\r?\n/)[0]?.trim() || "";
      if (/^https?:\/\//i.test(line)) return line;
    } catch {}
    const owner = readOwnerFile();
    const port = owner?.port || readNetworkPort();
    return loopbackOriginFor(port);
  }

  async checkRunning() {
    const owner = readOwnerFile();
    const port = owner?.port || readNetworkPort();
    const host = owner?.host && owner.host !== "0.0.0.0" && owner.host !== "::" ? owner.host : "127.0.0.1";
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const probeOrigin = `http://${formattedHost}:${port}`;
    const health = await probeHealth(probeOrigin);
    if (!health) return null;
    const command = resolveCoreCommand(this.options);
    const openUrl = this.resolveOpenUrl(command);
    this.status = {
      state: "running",
      url: openUrl,
      loopbackUrl: probeOrigin,
      version: health.version,
      pid: health.pid ?? owner?.pid ?? null,
      error: null,
    };
    return this.status;
  }

  async ensureStarted() {
    const already = await this.checkRunning();
    if (already) return already;

    const command = resolveCoreCommand(this.options);
    this.status = { ...this.status, state: "starting", error: null };

    const child = spawn(command.cmd, [...command.prefixArgs, "serve"], {
      cwd: command.cwd,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.ownedByDesktop = true;

    let stderrTail = "";
    child.stderr?.on("data", (chunk) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2000);
    });
    child.on("exit", (code) => {
      if (this.child === child) {
        this.child = null;
        if (this.status.state !== "stopping") {
          this.status = {
            ...this.status,
            state: "error",
            error: stderrTail.trim() || `VicBot Core exited (${code ?? "unknown"})`,
          };
        }
      }
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(stderrTail.trim() || `VicBot Core exited with code ${child.exitCode}`);
      }
      const running = await this.checkRunning();
      if (running) return running;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("Timed out waiting for VicBot Core to become ready.");
  }

  async stopIfOwned() {
    if (!this.ownedByDesktop && !this.child) return;
    this.status = { ...this.status, state: "stopping" };
    if (this.child && this.child.exitCode === null) {
      const target = this.child;
      try {
        target.kill("SIGTERM");
      } catch {}
      await Promise.race([
        new Promise((resolveExit) => target.once("exit", resolveExit)),
        new Promise((resolveTimeout) => setTimeout(resolveTimeout, 4_000)),
      ]);
      if (target.exitCode === null) {
        try {
          target.kill("SIGKILL");
        } catch {}
      }
    }
    this.child = null;
    this.ownedByDesktop = false;
    this.status = { ...this.status, state: "stopped", pid: null };
  }

  async stopAny() {
    try {
      const command = resolveCoreCommand(this.options);
      spawnSync(command.cmd, [...command.prefixArgs, "stop"], {
        cwd: command.cwd,
        env: process.env,
        timeout: 10_000,
        windowsHide: true,
      });
    } catch {}
    await this.stopIfOwned();
  }

  async restart() {
    await this.stopAny();
    return this.ensureStarted();
  }

  getStatus() {
    return { ...this.status };
  }
}
