import { join } from "node:path";
import { connectorDir, ensureConnectorDir, readJson, writeJson } from "../connector-store";

/**
 * The Xiaohongshu plugin's own settings file.
 *
 * `installed` is the plugin's installation marker; `autoRead` is the preference older versions
 * wrote before content reading had one policy. It is kept readable as a legacy override, because a
 * person who already chose automatic reading must not silently lose that choice.
 */
export interface XhsPluginPrefs {
  installed?: boolean;
  autoRead?: boolean;
}

const dir = (): string => connectorDir("xiaohongshu", "VICBOT_XHS_DIR");
const path = (): string => join(dir(), "settings.json");

export function readXhsPluginPrefs(): XhsPluginPrefs {
  const raw = readJson<Record<string, unknown>>(path(), {});
  return {
    ...(typeof raw.installed === "boolean" ? { installed: raw.installed } : {}),
    ...(typeof raw.autoRead === "boolean" ? { autoRead: raw.autoRead } : {}),
  };
}

export function writeXhsPluginPrefs(patch: { installed?: boolean; autoRead?: boolean }): void {
  const current = readXhsPluginPrefs();
  ensureConnectorDir(dir());
  writeJson(path(), {
    ...(patch.installed !== undefined ? { installed: patch.installed } : current.installed !== undefined ? { installed: current.installed } : {}),
    ...(patch.autoRead !== undefined ? { autoRead: patch.autoRead } : current.autoRead !== undefined ? { autoRead: current.autoRead } : {}),
  });
}
