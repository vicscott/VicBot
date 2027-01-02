import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { HOME, LOCK_PATH, LOG_DIR, TIMERS } from "../config";
import { currentHost, currentPort, preferredOpenUrl } from "../network";
import { AlreadyRunning, acquireLock } from "./lock";

const ownerPath = join(HOME, "daemon-owner.json");
const logPath = join(LOG_DIR, "daemon-console.log");
const startTimeout = 30_000;

interface Owner {
  id: string;
  pid: number;
  host: string;
  port: number;
}

function owner(): Owner | null {
  try {
    const value = JSON.parse(readFileSync(ownerPath, "utf8")) as Owner;
    return /^[a-f0-9-]{36}$/.test(value.id) && Number.isSafeInteger(value.pid) ? value : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

function stopPath(id: string): string {
  return join(HOME, `daemon-stop-${id}`);
}

let activeOwner: Owner | null = null;

function writeOwner(instance: Owner): void {
  const temporary = `${ownerPath}.${instance.id}.${Date.now()}`;
  writeFileSync(temporary, JSON.stringify(instance), { mode: 0o600, flag: "wx" });
  try {
    renameSync(temporary, ownerPath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function updateDaemonOwnerBinding(host: string, port: number): void {
  if (!activeOwner) return;
  activeOwner = { ...activeOwner, host, port };
  try {
    writeOwner(activeOwner);
  } catch (error) {
    console.warn("VicBot: could not update daemon owner binding:", (error as Error).message);
  }
}

export function watchDaemonControl(stop: () => void): () => void {
  const previous = owner();
  if (previous) rmSync(stopPath(previous.id), { force: true });
  const instance: Owner = { id: crypto.randomUUID(), pid: process.pid, host: currentHost(), port: currentPort() };
  activeOwner = instance;
  writeOwner(instance);
  const request = stopPath(instance.id);
  const timer = setInterval(() => {
    if (existsSync(request)) stop();
  }, 250);
  timer.unref();
  return () => {
    clearInterval(timer);
    activeOwner = null;
    try {
      rmSync(request, { force: true });
      rmSync(ownerPath, { force: true });
    } catch (error) {
      console.warn("VicBot: could not clean up daemon control files:", (error as Error).message);
    }
  };
}

export function daemonHasLock(): boolean {
  if (!existsSync(LOCK_PATH)) return false;
  try {
    acquireLock().release();
    return false;
  } catch (error) {
    if (error instanceof AlreadyRunning) return true;
    throw error;
  }
}

function localUrl(host = currentHost(), port = currentPort()): string {
  const address = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : host;
  return `http://${address.includes(":") && !address.startsWith("[") ? `[${address}]` : address}:${port}`;
}

export function localDaemonUrl(): string {
  const instance = owner();
  return localUrl(instance?.host, instance?.port);
}

export function localDaemonOpenUrl(): string {
  const instance = owner();
  return preferredOpenUrl(instance?.host ?? currentHost(), instance?.port ?? currentPort());
}

function daemonEnv(): NodeJS.ProcessEnv {
  try {
    const saved = parseEnv(readFileSync(join(HOME, "daemon.env"), "utf8"));
    const defaults = Object.fromEntries(Object.entries(saved).filter(([key]) => key.startsWith("VICBOT_") && key !== "VICBOT_HOME"));
    return { ...defaults, ...process.env };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return process.env;
    throw error;
  }
}

async function healthy(server: Owner | null): Promise<number | null> {
  try {
    const response = await fetch(`${localUrl(server?.host, server?.port)}/healthz`, { signal: AbortSignal.timeout(750), redirect: "error" });
    if (!response.ok) return null;
    const result = await response.json() as { ok?: boolean; pid?: number; version?: string };
    return result.ok && typeof result.version === "string" && Number.isSafeInteger(result.pid) ? result.pid! : null;
  } catch {
    return null;
  }
}

export async function startLocalDaemon(command: string[]): Promise<string> {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  if (!daemonHasLock()) {
    mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
    const output = openSync(logPath, "a", 0o600);
    try {
      child = Bun.spawn(command, { env: daemonEnv(), stdin: "ignore", stdout: output, stderr: output, detached: true, windowsHide: true });
      child.unref();
    } finally {
      closeSync(output);
    }
  }
  const until = Date.now() + startTimeout;
  while (Date.now() < until) {
    const instance = owner();
    const pid = await healthy(instance);
    if (pid && daemonHasLock() && (instance ? pid === instance.pid : !child)) {
      return `VicBot 已${child?.pid === pid ? "启动" : "在运行"}（PID ${pid}） · ${preferredOpenUrl(instance?.host, instance?.port)}`;
    }
    if (child && child.exitCode !== null && !daemonHasLock()) {
      throw new Error(`VicBot 启动失败（退出码 ${child.exitCode}）。日志 ${logPath}`);
    }
    await Bun.sleep(200);
  }
  throw new Error(`等待 VicBot 就绪超时。运行 vicbot status 查看状态，或查看日志 ${logPath}`);
}

export async function stopLocalDaemon(): Promise<string> {
  if (!daemonHasLock()) return "VicBot 已停止。";
  const deadline = Date.now() + TIMERS.shutdownGraceMs + 10_000;
  let instance = owner();
  while (!instance && daemonHasLock() && Date.now() < deadline) {
    await Bun.sleep(100);
    instance = owner();
  }
  if (!daemonHasLock()) return "VicBot 已停止。";
  if (!instance) throw new Error("当前 VicBot 未提供命令行控制。请通过启动它的终端或系统服务停止，然后用 vicbot start 启动新版。");
  const request = stopPath(instance.id);
  writeFileSync(request, "", { mode: 0o600, flag: "a" });
  try {
    while (Date.now() < deadline) {
      if (!daemonHasLock()) return "VicBot 已停止。";
      const current = owner();
      if (current && current.id !== instance.id) throw new Error("原 VicBot 已退出，另一实例正在运行。");
      await Bun.sleep(150);
    }
    throw new Error("VicBot 仍在收尾。请用 vicbot status 查看状态。");
  } finally {
    if (owner()?.id !== instance.id) rmSync(request, { force: true });
  }
}
