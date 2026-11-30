import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerCard } from "../src/engine/tasks";
import { harness, hotReload, reloadHarnesses, setHarnesses } from "../src/harness/registry";
import { readHarnessState, setDisabled } from "../src/harness/state";
import { refreshHarnesses } from "../src/harness/watch";
import { db, Store, useStore } from "../src/store";

const EXAMPLE = join(import.meta.dir, "..", "examples/harness-echo");
const roots: string[] = [];
const previous = { harnesses: process.env.VICBOT_HARNESSES, state: process.env.VICBOT_HARNESS_STATE };
const full = { device: "d_full", scope: "full" as const };

beforeEach(() => {
  useStore(new Store(":memory:"));
  const root = mkdtempSync(join(tmpdir(), "vicbot-hotplug-"));
  roots.push(root);
  process.env.VICBOT_HARNESS_STATE = join(root, "state.json");
  process.env.VICBOT_HARNESSES = "echo,other";
});

afterEach(() => {
  setHarnesses([]);
  for (const [key, value] of [["VICBOT_HARNESSES", previous.harnesses], ["VICBOT_HARNESS_STATE", previous.state]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function pluginsDir(): string {
  const dir = join(roots.at(-1)!, "plugins");
  cpSync(EXAMPLE, join(dir, "echo"), { recursive: true });
  return dir;
}

function rename(dir: string, name: string): void {
  const file = join(dir, "echo", "harness.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  manifest.name = name;
  writeFileSync(file, JSON.stringify(manifest));
}

const pluginCards = () => db().cards({ open: true }).filter((c) => c.kind === "plugin");

test("a new user plugin waits for one card and loads once allowed", async () => {
  const dir = pluginsDir();
  const first = await refreshHarnesses("watch", null, [dir]);
  expect(first.pending.map((p) => p.id)).toEqual(["echo"]);
  expect(harness("echo")).toBeNull();
  await refreshHarnesses("watch", null, [dir]);
  const cards = pluginCards();
  expect(cards).toHaveLength(1);
  expect(cards[0]!.title).toContain("New plugin");
  expect(() => answerCard(cards[0]!.id, "enable", null, { device: "d_std", scope: "standard" })).toThrow("full-scope");

  answerCard(cards[0]!.id, "enable", null, full);
  const after = await hotReload([dir]);
  expect(after.added).toEqual(["echo"]);
  expect(harness("echo")?.available).toBe(true);
});

test("an edited plugin is unloaded and asks again; an unchanged one is not re-probed", async () => {
  const dir = pluginsDir();
  await reloadHarnesses([dir]);
  const loaded = harness("echo")!;
  const same = await hotReload([dir]);
  expect(same.added).toEqual([]);
  expect(harness("echo")).toBe(loaded);

  rename(dir, "Echo edited");
  const edited = await refreshHarnesses("watch", null, [dir]);
  expect(edited.removed).toEqual(["echo"]);
  expect(pluginCards()[0]!.title).toContain("Plugin changed");
});

test("disable and enable unload and restore an allowed plugin", async () => {
  const dir = pluginsDir();
  await reloadHarnesses([dir]);
  setDisabled("echo", true);
  expect((await hotReload([dir])).removed).toEqual(["echo"]);
  expect(readHarnessState().disabled).toEqual(["echo"]);
  setDisabled("echo", false);
  expect((await hotReload([dir])).added).toEqual(["echo"]);
  expect(pluginCards()).toEqual([]);
});

test("an ignored plugin is not asked about again until it changes", async () => {
  const dir = pluginsDir();
  await refreshHarnesses("watch", null, [dir]);
  answerCard(pluginCards()[0]!.id, "ignore", null, full);
  await refreshHarnesses("watch", null, [dir]);
  expect(pluginCards()).toEqual([]);
  rename(dir, "Echo two");
  await refreshHarnesses("watch", null, [dir]);
  expect(pluginCards()).toHaveLength(1);
});
