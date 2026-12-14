import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pluginGatedPages, SETTINGS_PAGES } from "../ui/plugins";

const ui = (file: string) => readFileSync(join(import.meta.dir, "..", "ui", file), "utf8");
const html = ui("index.html");
const market = ui("market.ts");
const settings = ui("settings.ts");
const connectors = ui("connectors.ts");

describe("a plugin's page follows its installation", () => {
  test("a default plugin owns a Settings page; any other plugin lives in the market", () => {
    // Default plugins: their capability ships with VicBot, so they earn a first-level page.
    expect(SETTINGS_PAGES.wechat).toEqual({ page: "wechat", gate: "plugin" });
    expect(SETTINGS_PAGES.mail).toEqual({ page: "mail", gate: "plugin" });
    // The library page is core: the import plugin adds a section, it does not own the page.
    expect(SETTINGS_PAGES.libraryImport).toEqual({ page: "library", gate: "core" });
    // Alarms is not a default plugin, so it must not reach the Settings navigation at all.
    expect(SETTINGS_PAGES.alarms).toEqual({ page: null, gate: "plugin" });
  });

  test("only plugin-owned pages are gated by the install state", () => {
    expect(pluginGatedPages()).toEqual([["wechat", "wechat"], ["mail", "mail"]]);
  });

  test("every nav entry has a page, and every plugin page is inside Settings", () => {
    const panels = [...html.matchAll(/data-settings="([a-z]+)"\s+aria-controls="([^"]+)"/g)];
    expect(panels.map((m) => m[1])).toEqual(["general", "engines", "memory", "wechat", "mail", "library", "market"]);
    for (const [, name, id] of panels) {
      expect(id).toBe('settings-' + name);
      expect(html).toContain('id="' + id + '"');
    }
  });

  test("the market is a Settings page, and its plugin pages are one level inside it", () => {
    expect(html).toContain('id="settings-market"');
    expect(html).toContain('id="market-list-view"');
    expect(html).toContain('id="market-sub"');
    expect(html).toContain('id="market-sub-back"');
    // The alarms page is the only plugin page the market owns, and it is not a dialog of its own.
    const sub = html.slice(html.indexOf('id="market-sub"'));
    expect(sub).toContain('id="market-page-alarms"');
    expect(html).not.toContain('<dialog id="alarms"');
    expect(html).not.toContain('<dialog id="market"');
    expect(html).not.toContain('<dialog id="library"');
  });

  test("every market action pushes the install state, so entries cannot wait for a poll", () => {
    for (const id of ["wechat", "alarms", "mail", "libraryImport"]) {
      expect(market).toContain('setPluginInstalled("' + id + '"');
    }
    // The connection pages render from their own module, so they report through the market's callback.
    expect(market).toContain("onInstalled: (id, installed) => setPluginInstalled(id, installed)");
    for (const id of ["telegram", "feishu", "x"]) {
      expect(connectors).toContain(`onInstalled("${id}", view.installed)`);
    }
  });

  test("a plugin page asks the snapshot before it opens", () => {
    expect(market).toContain("pluginOn(page.plugin)");
    expect(market).toContain("onPluginsChange(");
    // A page whose plugin was removed closes instead of lingering.
    expect(market).toContain("showList()");
  });

  test("a plugin is installed in exactly one place", () => {
    // A page that only exists while installed cannot offer to install itself.
    expect(html).not.toContain('id="mail-install"');
    expect(settings).not.toContain("mail-install");
    // One market card each: WeChat, alarms, mail, library import, Telegram, Feishu, X.
    expect(html.match(/-plugin-action/g)).toHaveLength(7);
  });

  test("the connection plugins are pages inside the market, not Settings tabs", () => {
    for (const id of ["telegram", "feishu", "x"]) {
      expect(SETTINGS_PAGES[id as keyof typeof SETTINGS_PAGES]).toEqual({ page: null, gate: "plugin" });
      expect(html).toContain(`id="${id}-plugin"`);
      expect(html).toContain(`id="market-page-${id}"`);
    }
    // Only default plugins earn a first-level Settings page.
    expect(pluginGatedPages()).toEqual([["wechat", "wechat"], ["mail", "mail"]]);
  });
});
