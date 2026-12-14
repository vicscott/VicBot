/**
 * Which optional plugins the person has installed on this daemon.
 *
 * The plugin market is the only surface that lists a plugin before installation. Every other entry
 * point asks this snapshot first, so an uninstalled plugin has no button, tab or panel anywhere else.
 * The daemon is the authority (`GET /v1/meta` → `plugins`); this module only mirrors it.
 */

export type PluginId = "wechat" | "alarms" | "mail" | "libraryImport" | "telegram" | "feishu" | "x";

/**
 * What a plugin may add to the Settings navigation.
 *
 * Settings owns one plugin-facing page of its own — the market — plus one page per **default**
 * plugin, meaning a plugin whose capability ships with VicBot: WeChat, mail and library. Any other
 * plugin is listed and managed only inside the market, so \`page: null\` is the rule for those.
 *
 * \`gate\` says what makes a page reachable:
 *  - \`"plugin"\` — the plugin must be installed (WeChat, mail).
 *  - \`"core"\` — the page exists without the plugin; the plugin only adds a section inside it. The
 *    library page is core (\`caps.library\`), and the library-import plugin fills its bulk-import
 *    section, so uninstalling that plugin must not remove the library page.
 */
export const SETTINGS_PAGES: Record<PluginId, { page: string | null; gate: "plugin" | "core" }> = {
  wechat: { page: "wechat", gate: "plugin" },
  mail: { page: "mail", gate: "plugin" },
  libraryImport: { page: "library", gate: "core" },
  // Not default plugins: each is installed and configured only inside the market.
  alarms: { page: null, gate: "plugin" },
  telegram: { page: null, gate: "plugin" },
  feishu: { page: null, gate: "plugin" },
  x: { page: null, gate: "plugin" },
};

/** The Settings pages a plugin's own installation state controls. */
export function pluginGatedPages(): [PluginId, string][] {
  return (Object.entries(SETTINGS_PAGES) as [PluginId, { page: string | null; gate: string }][])
    .filter(([, spec]) => spec.page !== null && spec.gate === "plugin")
    .map(([id, spec]) => [id, spec.page!]);
}

export type PluginStates = Record<PluginId, boolean>;

const absent: PluginStates = { wechat: false, alarms: false, mail: false, libraryImport: false, telegram: false, feishu: false, x: false };
let states: PluginStates = { ...absent };
const listeners = new Set<() => void>();

function apply(next: PluginStates): void {
  const changed = (Object.keys(next) as PluginId[]).some((id) => next[id] !== states[id]);
  states = next;
  if (changed) for (const listener of listeners) listener();
}

/** Adopts the daemon's full plugin snapshot; a missing key means "not installed". */
export function setPluginStates(next: Partial<PluginStates> | null | undefined): void {
  apply({ ...absent, ...(next ?? {}) });
}

/** Applies one market action without waiting for the next `/v1/meta` poll. */
export function setPluginInstalled(id: PluginId, installed: boolean): void {
  apply({ ...states, [id]: installed });
}

export function pluginOn(id: PluginId): boolean {
  return states[id];
}

/** Lets a dialog react when a plugin is installed or removed while it is open. */
export function onPluginsChange(listener: () => void): void {
  listeners.add(listener);
}
