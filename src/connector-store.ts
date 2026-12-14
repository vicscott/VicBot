import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config";

/**
 * File-backed storage for a connector plugin.
 *
 * The three connection plugins — Telegram, Feishu, X — each need the same three things: a directory
 * only its owner can enter, a place for a token that is never returned by the API, and an
 * installation marker that is written when the person opts in rather than assumed. This module owns
 * those three so a plugin file only describes its own protocol.
 *
 * Secrets are sealed with AES-256-GCM under a per-plugin key file. The key sits beside the data it
 * protects, which is the honest limit of this design: it keeps a token out of a backup, a log line,
 * a sync folder or an API response, and it does not defend against someone who can already read the
 * person's home directory. Nothing here is ever echoed back to a device.
 */

export interface SecretBox {
  seal(plain: string): string;
  open(value: string): string;
}

/** A connector's directory: `$VICBOT_HOME/<name>`, or the override its tests point elsewhere. */
export function connectorDir(name: string, envKey?: string): string {
  const override = envKey ? process.env[envKey]?.trim() : "";
  return override || join(HOME, name);
}

export function ensureConnectorDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** AES-256-GCM with a key file created on first use and never written outside this directory. */
export function secretBox(dir: string): SecretBox {
  const keyPath = join(dir, "key");
  function key(): Buffer {
    ensureConnectorDir(dir);
    if (!existsSync(keyPath)) writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
    const value = readFileSync(keyPath);
    if (value.length !== 32) throw new Error(`${keyPath} is not a 32-byte key; remove it and reconnect`);
    return value;
  }
  return {
    seal(plain: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key(), iv);
      const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
    },
    open(value: string): string {
      const [version, iv, tag, data] = value.split(":");
      if (version !== "v1" || !iv || !tag || !data) throw new Error("a stored credential is unreadable; reconnect the account");
      const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
    },
  };
}

/** Reads a JSON file, treating a missing or unreadable one as "nothing stored yet". */
export function readJson<T>(path: string, fallback: T): T {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return (raw ?? fallback) as T;
  } catch {
    return fallback;
  }
}

/** Writes owner-only JSON through a temporary file, so a crash cannot leave a half-written secret. */
export function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Installation is an explicit act, so it is an explicit marker.
 *
 * `legacyAdopted` covers the one-time case of a connector that used to be configured from the
 * environment: an install that was already working there stays working, and the marker is then
 * written so removing the plugin has something to remove.
 */
export function connectorInstalled(dir: string, legacyAdopted = false): boolean {
  const marker = join(dir, "installed");
  const removed = join(dir, "uninstalled");
  if (existsSync(marker)) return true;
  if (existsSync(removed)) return false;
  if (!legacyAdopted) return false;
  try {
    ensureConnectorDir(dir);
    writeFileSync(marker, "", { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function setConnectorInstalled(dir: string, installed: boolean): void {
  ensureConnectorDir(dir);
  const marker = join(dir, "installed");
  const removed = join(dir, "uninstalled");
  if (installed) {
    rmSync(removed, { force: true });
    writeFileSync(marker, "", { mode: 0o600 });
    return;
  }
  rmSync(marker, { force: true });
  writeFileSync(removed, "", { mode: 0o600 });
}
