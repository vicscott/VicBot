import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOME } from "../config";
import { contentHash } from "../hash";
import type { Effort, Route } from "../types";
import { isPathToken } from "./registry";
import type { Manifest, ServeRole } from "./types";

/**
 * The person's decisions about harness plugins, kept outside the plugin directory so a plugin cannot
 * approve itself by writing a file next to its manifest.
 *
 * - `approved` maps a user manifest path to the fingerprint the person allowed. The watcher loads a
 *   user plugin only while its fingerprint still matches; a new or edited plugin waits for a card.
 * - `disabled` lists ids that are never loaded, built-ins included, until enabled again.
 * - `preferred` maps a worker route/effort slot (`explore/quick`) to the engine the person chose.
 *   Missing slots use the manifest order. Every selection still has to be available and eligible.
 */
export interface HarnessState {
  approved: Record<string, string>;
  disabled: string[];
  preferred: Record<string, string>;
  /** Person-selected role engines, independent of route/effort worker preferences. */
  rolePreferred: Record<string, string>;
}

export interface HarnessSettings {
  disabled: string[];
  preferred: Record<string, string>;
  rolePreferred: Record<string, string>;
}

export class HarnessStateError extends Error {}

const file = () => process.env.VICBOT_HARNESS_STATE ?? join(HOME, "harness-state.json");
const HARNESS_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const PREFERENCE_SLOT = /^(?:explore|build|operate)\/(?:quick|standard|deep)$/;
const ROLE_SLOT = /^(?:worker|chair|verify|tune|plan)$/;

export function validHarnessId(id: string): boolean {
  return HARNESS_ID.test(id);
}

export function preferenceKey(route: Route, effort: Effort): string {
  return `${route}/${effort}`;
}

function emptyState(): HarnessState {
  return { approved: {}, disabled: [], preferred: {}, rolePreferred: {} };
}

export function readHarnessState(): HarnessState {
  let raw: string;
  try {
    raw = readFileSync(file(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
    throw new HarnessStateError("harness state could not be read");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HarnessStateError("harness state is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HarnessStateError("harness state is not an object");
  const rawState = parsed as Record<string, unknown>;
  const rawApproved = rawState.approved ?? {};
  if (!rawApproved || typeof rawApproved !== "object" || Array.isArray(rawApproved)) {
    throw new HarnessStateError("harness state approvals are not an object");
  }
  const approved: Record<string, string> = {};
  for (const [path, fingerprint] of Object.entries(rawApproved)) {
    if (typeof fingerprint !== "string") throw new HarnessStateError("harness state has a non-text approval");
    approved[path] = fingerprint;
  }
  const rawDisabled = rawState.disabled ?? [];
  if (!Array.isArray(rawDisabled) || rawDisabled.some((id) => typeof id !== "string")) {
    throw new HarnessStateError("harness state disabled ids are not a string list");
  }
  const disabled = [...new Set<string>(rawDisabled)].sort();
  const rawPreferred = rawState.preferred ?? {};
  if (!rawPreferred || typeof rawPreferred !== "object" || Array.isArray(rawPreferred)) {
    throw new HarnessStateError("harness state preferences are not an object");
  }
  const preferred: Record<string, string> = {};
  for (const [slot, id] of Object.entries(rawPreferred)) {
    if (!PREFERENCE_SLOT.test(slot) || typeof id !== "string" || !validHarnessId(id)) {
      throw new HarnessStateError("harness state has an invalid preference");
    }
    preferred[slot] = id;
  }
  const rawRolePreferred = rawState.rolePreferred ?? {};
  if (!rawRolePreferred || typeof rawRolePreferred !== "object" || Array.isArray(rawRolePreferred)) {
    throw new HarnessStateError("harness state role preferences are not an object");
  }
  const rolePreferred: Record<string, string> = {};
  for (const [role, id] of Object.entries(rawRolePreferred)) {
    if (!ROLE_SLOT.test(role) || typeof id !== "string" || !validHarnessId(id)) {
      throw new HarnessStateError("harness state has an invalid role preference");
    }
    rolePreferred[role] = id;
  }
  return { approved, disabled, preferred, rolePreferred };
}

function writeHarnessState(state: HarnessState): void {
  const path = file();
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const preferred = Object.fromEntries(Object.entries(state.preferred).sort(([a], [b]) => a.localeCompare(b)));
  const rolePreferred = Object.fromEntries(Object.entries(state.rolePreferred ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify({ approved: state.approved, disabled: [...new Set(state.disabled)].sort(), preferred, rolePreferred }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw new HarnessStateError("harness state could not be written");
  }
}

export function isDisabled(id: string, state = readHarnessState()): boolean {
  return state.disabled.includes(id);
}

export function harnessSettings(state = readHarnessState()): HarnessSettings {
  return { disabled: [...state.disabled], preferred: { ...state.preferred }, rolePreferred: { ...(state.rolePreferred ?? {}) } };
}

export function setDisabled(id: string, disabled: boolean): HarnessState {
  const state = readHarnessState();
  const has = state.disabled.includes(id);
  if (has === disabled) return state;
  state.disabled = disabled ? [...state.disabled, id] : state.disabled.filter((x) => x !== id);
  writeHarnessState(state);
  return state;
}

export function setHarnessPreference(route: Route, effort: Effort, id: string | null): HarnessState {
  const state = readHarnessState();
  const key = preferenceKey(route, effort);
  if (id === null) {
    if (!(key in state.preferred)) return state;
    delete state.preferred[key];
  } else {
    if (!validHarnessId(id)) throw new HarnessStateError("invalid harness id");
    if (state.preferred[key] === id) return state;
    state.preferred[key] = id;
  }
  writeHarnessState(state);
  return state;
}

export function setHarnessRolePreference(role: ServeRole, id: string | null): HarnessState {
  const state = readHarnessState();
  const rolePreferred = { ...(state.rolePreferred ?? {}) };
  if (id === null) {
    if (!(role in rolePreferred)) return state;
    delete rolePreferred[role];
  } else {
    if (!validHarnessId(id)) throw new HarnessStateError("invalid harness id");
    if (rolePreferred[role] === id) return state;
    rolePreferred[role] = id;
  }
  const next = { ...state, rolePreferred };
  writeHarnessState(next);
  return next;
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
