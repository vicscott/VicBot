import { mkdirSync, watch, type FSWatcher } from "node:fs";
import { USER_HARNESS_DIR } from "../config";
import { hostSay, openCard } from "../engine/host";
import { logEvent } from "../log";
import { db } from "../store";
import type { Card } from "../types";
import { harnessDirs, hotReload, type HotReload, type PendingPlugin } from "./registry";
import { approve } from "./state";

/**
 * Hot-plug for user plugins. A change under ~/.vicbot/harness triggers a debounced reload that keeps
 * unchanged plugins, drops deleted, edited or disabled ones, and asks the person, with a card, before
 * loading a new or edited plugin. Running tasks keep the adapter they captured.
 */
let watcher: FSWatcher | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

const DEBOUNCE_MS = Number(process.env.VICBOT_HARNESS_DEBOUNCE_MS ?? 1500);

export function startHarnessWatch(dir = USER_HARNESS_DIR): void {
  if (watcher) return;
  try {
    mkdirSync(dir, { recursive: true });
    watcher = watch(dir, { recursive: true }, () => schedule());
    watcher.on("error", (err) => logEvent("warn", "harness.watch_error", { error: err.message }));
  } catch (err) {
    logEvent("warn", "harness.watch_error", { reason: "unavailable", error: (err as Error).message });
  }
}

export function stopHarnessWatch(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  watcher?.close();
  watcher = null;
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void refreshHarnesses("watch").catch((err) => logEvent("warn", "harness.watch_error", { reason: "reload", error: (err as Error).message }));
  }, DEBOUNCE_MS);
}

/** Hot-reloads, records what changed and opens a card for each plugin waiting for the person. */
export async function refreshHarnesses(initiator: "watch" | "person", device: string | null = null, dirs = harnessDirs()): Promise<HotReload> {
  const result = await hotReload(dirs);
  const store = db();
  if (result.added.length || result.removed.length) {
    store.ledger({ taskId: null, runId: null, action: "harness.hot_reload", initiator, device, detail: { added: result.added, removed: result.removed } });
    logEvent("info", "harness.hot_reload", { count: result.added.length + result.removed.length });
  }
  for (const p of result.pending) askToLoad(p);
  return result;
}

function pluginCards(path: string): Card[] {
  return db().cards().filter((c) => c.kind === "plugin" && c.data?.path === path);
}

/** One card per plugin form: an answered or open card for the same fingerprint is not repeated. */
function askToLoad(p: PendingPlugin): void {
  const cards = pluginCards(p.path);
  if (cards.some((c) => c.data?.fingerprint === p.fingerprint && c.status !== "expired")) return;
  const store = db();
  for (const c of cards) if (c.status === "open") store.putCard({ ...c, status: "expired" });
  openCard({
    taskId: null,
    kind: "plugin",
    title: `${p.changed ? "Plugin changed" : "New plugin"}: ${p.name} (${p.id})`,
    body: `${p.changed ? "This plugin was edited since you allowed it, so it is unloaded until you allow it again." : "A new harness plugin appeared in the plugin folder."}\n\nCommand: ${p.command}\nManifest: ${p.path}\n\nLoading it runs this command with your credentials.`,
    options: [
      { id: "enable", label: "Load it", irreversible: true },
      { id: "ignore", label: "Ignore" },
    ],
    allowText: false,
    data: { id: p.id, path: p.path, fingerprint: p.fingerprint },
  });
}

/** The card handler: "enable" allows the exact form the card showed, then reloads in the background. */
export function answerPluginCard(card: Card, option: string | null, device: string): void {
  const path = card.data?.path;
  const print = card.data?.fingerprint;
  const id = card.data?.id ?? "plugin";
  if (!path || !print) return;
  if (option !== "enable") {
    hostSay(`Left ${id} unloaded. Edit it or run \`vic harness reload\` to be asked again.`, null, "status");
    return;
  }
  approve([{ path, fingerprint: print }]);
  void refreshHarnesses("person", device).then(
    (r) => {
      const loaded = r.harnesses.find((h) => h.manifest.id === id);
      if (!loaded) hostSay(`${id} changed again before it loaded; you will get a new card.`, null, "status");
      else hostSay(`Loaded ${id}${loaded.available ? "" : `, but its probe failed: ${loaded.problem ?? "unavailable"}`}.`, null, "status");
    },
    (err) => hostSay(`Could not load ${id}: ${(err as Error).message}`, null, "status"),
  );
}
