import { expect, test } from "bun:test";
import { tr } from "../ui/core/dom";
import type { Engine } from "../ui/core/store";

/** The sections belong to a page. What they look for while loading is lent to them, then taken back. */
async function load() {
  const page = globalThis as unknown as Record<string, unknown>;
  const lent = {
    window: { addEventListener() {} },
    document: { querySelector: () => null, addEventListener() {} },
    location: { protocol: "http:" },
    localStorage: { getItem: () => null },
    setInterval: () => 0,
  };
  const own = Object.keys(lent).map((name) => [name, Object.getOwnPropertyDescriptor(page, name)] as const);
  Object.assign(page, lent);
  try {
    const at = "../ui/features/settings";
    const talk = "../ui/features/talk";
    const [profile, memory, engines, reading, watches, alarms, system, devices, feedback] = await Promise.all([
      import(`${at}/profile`) as Promise<typeof import("../ui/features/settings/profile")>,
      import(`${at}/memory`) as Promise<typeof import("../ui/features/settings/memory")>,
      import(`${at}/engines`) as Promise<typeof import("../ui/features/settings/engines")>,
      import(`${at}/reading`) as Promise<typeof import("../ui/features/settings/reading")>,
      import(`${talk}/watches`) as Promise<typeof import("../ui/features/talk/watches")>,
      import(`${talk}/alarms`) as Promise<typeof import("../ui/features/talk/alarms")>,
      import(`${at}/system`) as Promise<typeof import("../ui/features/settings/system")>,
      import(`${at}/devices`) as Promise<typeof import("../ui/features/settings/devices")>,
      import(`${at}/feedback`) as Promise<typeof import("../ui/features/settings/feedback")>,
    ]);
    const picker = await import("../ui/features/settings/model-picker");
    return { ...profile, ...memory, ...engines, ...picker, ...reading, ...watches, ...alarms, ...system, ...devices, ...feedback };
  } finally {
    for (const [name, had] of own) {
      if (had) Object.defineProperty(page, name, had);
      else delete page[name];
    }
  }
}
const ui = await load();

test("only paired devices that have not been revoked appear in settings", () => {
  expect(ui.paired({ lastSeen: 1, revoked: false })).toBe(true);
  expect(ui.paired({ lastSeen: 1, revoked: true })).toBe(false);
  expect(ui.paired({ lastSeen: null, revoked: false })).toBe(false);
});

const engine = (id: string, more: Partial<Engine> = {}): Engine => ({
  id, name: id.toUpperCase(), available: true, version: null, problem: null, health: { state: "ok", problem: null, retryAt: null }, routes: ["explore"], roles: ["worker"], serves: [], capabilities: {}, ...more,
});

test("an engine that can no longer serve stays in the list it was chosen from, and says so", () => {
  const all = [engine("pi"), engine("codex", { available: false }), engine("omp"), engine("dsh", { routes: ["build"] })];
  const fits = (item: Engine) => item.routes.includes("explore");
  const gone = (name: string) => tr(`${name}（暂不可用）`, `${name} (unavailable)`);
  expect(ui.picks(all, ["omp"], "", fits)).toEqual([["", tr("自动", "Automatic")], ["pi", "PI"], ["codex", gone("CODEX")]]);
  // Turned off, meant for other work, and not installed any more.
  for (const [saved, name] of [["omp", "OMP"], ["dsh", "DSH"], ["lost", "lost"]] as const) expect(ui.picks(all, ["omp"], saved, fits).at(-1)).toEqual([saved, gone(name)]);
});

test("model options distinguish same-name variants and providers while retaining exact ids", () => {
  const models = [{ id: "group/a", name: "Chat" }, { id: "group/b", name: "Chat" }];
  expect(ui.catalogOptions({ source: null, problem: null, providers: [
    { id: "one", name: "One", models: [...models, models[0]!] },
    { id: "two", name: "Two", models: [models[0]!] },
  ] })).toEqual([["one/group/a", "one/group/a"], ["one/group/b", "one/group/b"], ["two/group/a", "Chat · two"]]);
  expect(ui.catalogOptions({ source: null, problem: "invalid", providers: [] })).toEqual([]);
});

test("the shared picker distinguishes inherited, unified, overridden and legacy extraction choices", () => {
  const ref = "local/group/luna";
  const view = {
    defaults: { provider: "local", model: "group/luna", ref },
    bots: [{ id: "host", name: "Host", profile: "fast", configured: null, effective: { model: ref, source: "default", inheritedFrom: null } }] as const,
  };
  const current = (bots: Record<string, string>, profiles: Record<string, string>) => ui.commonModel({ ...view, bots: [...view.bots], selection: { bots, profiles } });
  expect(current({}, {})).toBe("");
  expect(current({}, { fast: ref, extraction: ref })).toBe(ref);
  expect(current({ host: ref, librarian: ref }, {})).toBe(ref);
  expect(current({ host: ref, librarian: "p/old" }, {})).toBe("mixed settings");
  expect(current({ host: ref }, { fast: "p/hidden" })).toBe("mixed settings");
  expect(current({}, { extraction: "p/special" })).toBe("mixed settings");
});

test("a paused engine is not called available, and one turned off here is neither", () => {
  expect([ui.stateOf(true, "ok"), ui.stateOf(true, "blocked"), ui.stateOf(false, "ok"), ui.stateOf(true, "blocked", true)]).toEqual(["ready", "paused", "gone", "off"]);
});

test("a weekly plan counts from Sunday as 0, and a daily one names no day", () => {
  expect(ui.newWatch({ goal: "g", cadence: "weekly", weekday: "0", at: "09:05" })).toStrictEqual({ goal: "g", cadence: "weekly", at: "09:05", delivery: "none", weekday: 0 });
  expect(ui.newWatch({ goal: "g", cadence: "daily", at: "09:05", delivery: "telegram" })).toStrictEqual({ goal: "g", cadence: "daily", at: "09:05", delivery: "telegram" });
  expect(ui.rhythm({ cadence: "weekly", atMinute: 545, weekday: 0 })).toBe(tr("每周日 09:05", "Every Sunday at 09:05"));
  expect(ui.dayOptions().at(-1)).toEqual(["0", tr("周日", "Sunday")]);
});

test("a one-time alarm sends its date, which is filled in the host's time", () => {
  const rest = { title: "t", goal: "g", route: "explore", effort: "quick" };
  expect(ui.newAlarm({ ...rest, cadence: "once", date: "2026-12-28T09:00" })).toStrictEqual({ ...rest, cadence: "once", at: "2026-12-28T09:00" });
  expect(ui.newAlarm({ ...rest, cadence: "weekly", weekday: "1", at: "10:00" })).toStrictEqual({ ...rest, cadence: "weekly", at: "10:00", weekday: 1 });
  const at = Date.UTC(2026, 11, 27, 16, 5);
  expect([ui.wallClock(at, "Asia/Hong_Kong"), ui.wallClock(at, "America/New_York")]).toEqual(["2026-12-28T00:05", "2026-12-27T11:05"]);
});

test("the memory filter wants every word, and a match says why the host chose it", () => {
  expect([ui.holds("", "x"), ui.holds("SCVI harmony", "先比较 Harmony", "和 scVI"), ui.holds("harmony seurat", "Harmony")]).toEqual([true, true, false]);
  expect(ui.reason({ why: "shares terms: harmony, scvi", whole: false })).toBe(tr("匹配词：harmony, scvi", "Matching terms: harmony, scvi"));
  expect(ui.reason({ why: "key or subject names this task", whole: true })).toBe(tr("名称直接对上", "Matches by name"));
});

test("only a numbered row is a message to open", () => {
  expect(["row:12", "row:t032d1214a2", "library:lib_1", "", null].map(ui.messageOf)).toEqual(["12", undefined, undefined, undefined, undefined]);
});

test("a first run has nothing to compare its sources with", () => {
  const seen = { runs: 1, distinct: 3, recurring: 0, currentCount: 3, absentCount: 0, returnedCount: 0, newCount: 3, sources: [], truncated: false, summary: "" };
  expect(ui.sourcesText(seen)).toBe(tr("只跑完过一次，引用了 3 个来源。", "Sources cited in the only finished run: 3."));
  expect(ui.sourcesText({ ...seen, runs: 4, recurring: 2, newCount: 1 })).toBe(tr("最近 4 次一共引用过 3 个来源，2 个反复出现，1 个是最近一次新增。", "3 sources cited in the last 4 finished runs, 2 recurring, 1 new in the latest run."));
});

test("a statistics switch that is on still says when nothing can be sent", () => {
  const on = { enabled: true, blocked: false, configured: true, lastSentAt: null };
  const notes = [ui.telemetryNote({ ...on, blocked: true }), ui.telemetryNote({ ...on, configured: false }), ui.telemetryNote(on), ui.telemetryNote({ ...on, enabled: null })];
  expect(new Set(notes).size).toBe(4);
  expect(notes[1]).toContain(tr("不会发送", "nothing is sent"));
});

test("a section shows only where this device may use all of it", () => {
  const meta = (scope: "full" | "standard", more = {}) => ({ version: "1", you: { device: "local", scope }, capabilities: { watches: true }, plugins: { alarms: true }, ...more });
  const shown = (of: ReturnType<typeof meta>) => [ui.profile, ui.memory, ui.engines, ui.reading, ui.watches, ui.alarms, ui.system, ui.feedback].filter((section) => section.when?.(of) ?? true).map((section) => section.id);
  expect(shown(meta("full"))).toEqual(["profile", "memory", "engines", "reading", "watches", "alarms", "system", "feedback"]);
  expect(shown(meta("standard"))).toEqual(["memory", "engines", "reading", "alarms", "system", "feedback"]);
  expect(shown(meta("full", { capabilities: {}, plugins: {} }))).toEqual(["profile", "memory", "engines", "reading", "system", "feedback"]);
});
