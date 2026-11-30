import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOME } from "../config";
import { contentHash } from "../hash";
import { isPathToken } from "./registry";
import type { Manifest } from "./types";

/**
 * The person's decisions about harness plugins, kept outside the plugin directory so a plugin cannot
 * approve itself by writing a file next to its manifest.
 *
 * - `approved` maps a user manifest path to the fingerprint the person allowed. The watcher loads a
 *   user plugin only while its fingerprint still matches; a new or edited plugin waits for a card.
 * - `disabled` lists ids that are never loaded, built-ins included, until enabled again.
 */
export interface HarnessState {
  approved: Record<string, string>;
  disabled: string[];
}

const file = () => process.env.VICBOT_HARNESS_STATE ?? join(HOME, "harness-state.json");

export function readHarnessState(): HarnessState {
  try {
    const raw = JSON.parse(readFileSync(file(), "utf8")) as Partial<HarnessState>;
    const approved: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.approved ?? {})) if (typeof v === "string") approved[k] = v;
    const disabled = Array.isArray(raw.disabled) ? raw.disabled.filter((x): x is string => typeof x === "string") : [];
    return { approved, disabled };
  } catch {
    return { approved: {}, disabled: [] };
  }
}

function writeHarnessState(state: HarnessState): void {
  const path = file();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ approved: state.approved, disabled: [...new Set(state.disabled)].sort() }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function isDisabled(id: string, state = readHarnessState()): boolean {
  return state.disabled.includes(id);
}

export function setDisabled(id: string, disabled: boolean): HarnessState {
  const state = readHarnessState();
  const has = state.disabled.includes(id);
  if (has === disabled) return state;
  state.disabled = disabled ? [...state.disabled, id] : state.disabled.filter((x) => x !== id);
  writeHarnessState(state);
  return state;
}

/** Records the fingerprints the person allowed; unchanged entries are not rewritten. */
export function approve(entries: { path: string; fingerprint: string }[]): void {
  if (!entries.length) return;
  const state = readHarnessState();
  let changed = false;
  for (const e of entries) {
    if (state.approved[e.path] === e.fingerprint) continue;
    state.approved[e.path] = e.fingerprint;
    changed = true;
  }
  if (changed) writeHarnessState(state);
}

/**
 * What a plugin is: its manifest text plus the size and mtime of every file its command names.
 * Editing the manifest or the entry script changes it; a PATH binary is outside the plugin and is not
 * part of it.
 */
export function fingerprint(manifestText: string, manifest: Manifest): string {
  const parts = [manifestText];
  if (manifest.entry.kind === "stdio") {
    for (const token of manifest.entry.cmd) {
      if (!isPathToken(token) && !token.startsWith("/")) continue;
      try {
        if (!existsSync(token)) continue;
        const st = statSync(token);
        if (st.isFile()) parts.push(`${token}:${st.size}:${st.mtimeMs}`);
      } catch {}
    }
  }
  return contentHash(parts.join("\n"));
}
