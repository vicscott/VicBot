import { BROWSER } from "../config";
import { egoAvailable } from "../browser-ego";
import { resolveContentReading, setContentPolicy } from "../content-policy";
import { readXhsPluginPrefs, writeXhsPluginPrefs } from "./xhs-settings";

/**
 * The Xiaohongshu plugin's view.
 *
 * `installed` is the plugin switch. `autoRead` is the effective automatic-reading choice after the
 * unified content policy and the older plugin preference are resolved; `policy` names the layer that
 * decided it, so a change in Settings → General → Content reading is visible here too.
 */
export function xhsPluginView(channelDefault = false) {
  const prefs = readXhsPluginPrefs();
  const installed = prefs.installed !== false;
  const decision = resolveContentReading("xiaohongshu", channelDefault ? { channel: { auto: true, source: "channel" } } : {});
  return {
    installed,
    autoRead: installed && decision.auto,
    browserAvailable: BROWSER.enabled && egoAvailable(),
    policy: {
      override: decision.override,
      legacy: decision.legacy,
      effective: decision.effective,
      source: decision.source,
    },
  };
}

/**
 * Change the plugin switch and/or automatic reading.
 *
 * `autoRead` remains accepted for older clients and writes an explicit Xiaohongshu override. The
 * plugin's own file keeps a copy so an older build still reads the same choice; the unified policy
 * file is authoritative when both exist.
 */
export function setXhsPlugin(patch: { installed?: boolean; autoRead?: boolean }) {
  if (patch.autoRead !== undefined) {
    setContentPolicy({ readers: { xiaohongshu: patch.autoRead ? "auto" : "manual" } });
  }
  if (patch.installed !== undefined || patch.autoRead !== undefined) {
    writeXhsPluginPrefs({
      ...(patch.installed !== undefined ? { installed: patch.installed } : {}),
      ...(patch.autoRead !== undefined ? { autoRead: patch.autoRead } : {}),
    });
  }
  return xhsPluginView();
}
