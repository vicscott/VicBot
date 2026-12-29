import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask } from "../src/context/scope";
import { personSaid } from "../src/engine/host";
import { createTask } from "../src/engine/create";
import { associativeRecallLocal, clearAssociativeCache } from "../src/knowledge/associative";
import { alternateHybridRank } from "../src/knowledge/hybrid-ranking";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory, memoryDir } from "../src/wake/memory";
import { seedAssociativeWorld } from "../evals/knowledge-associative/associative-world";
import { writePage } from "../src/wiki";

/**
 * Focused integration for the shared recency-first hybrid. The world is synthetic and every note
 * and page is written under a temporary HOME; no real memory directory is read.
 */

const ORIGINAL = {
  VICBOT_HOME: process.env.VICBOT_HOME,
  VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR,
  VICBOT_HARNESSES: process.env.VICBOT_HARNESSES,
  VICBOT_ASSOCIATIVE_RECALL: process.env.VICBOT_ASSOCIATIVE_RECALL,
};
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-hybrid-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_ASSOCIATIVE_RECALL = "1";
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  clearAssociativeCache();
});

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function writeNote(input: {
  id: string;
  key: string;
  text: string;
  updated: string;
  taskId: string;
}): void {
  const path = join(memoryDir(), "long", "notes", `${input.id}.md`);
  writeFileSync(path, [
    "---",
    `id: ${input.id}`,
    `key: ${input.key}`,
    `title: ${input.key}`,
    `subject: ${input.key}`,
    "project: general",
    "projectLabel: General",
    "visibility: global",
    "area: general",
    "origin: person",
    `sourceRef: ${input.taskId}`,
    "recall: true",
    "corrects:",
    "version: 1",
    `updated: ${input.updated}`,
    `source: ${input.taskId}`,
    "---",
    input.text,
    "",
  ].join("\n"));
}

test("the shared hybrid rank alternates recency first, deduplicates and keeps inputs unchanged", () => {
  const recent = [{ id: "a" }, { id: "b" }, { id: "a" }];
  const semantic = [{ id: "b" }, { id: "a" }, { id: "c" }];
  const beforeRecent = recent.map((item) => item.id);
  const beforeSemantic = semantic.map((item) => item.id);

  expect(alternateHybridRank({ recent, semantic, limit: 10, key: (item) => item.id })).toEqual([
    { id: "a" },
    { id: "b" },
    { id: "c" },
  ]);
  expect(alternateHybridRank({ recent, semantic, limit: 2, key: (item) => item.id })).toEqual([
    { id: "a" },
    { id: "b" },
  ]);
  expect(alternateHybridRank({ recent, semantic, limit: 0, key: (item) => item.id })).toEqual([]);
  expect(recent.map((item) => item.id)).toEqual(beforeRecent);
  expect(semantic.map((item) => item.id)).toEqual(beforeSemantic);
});

test("final recall puts a recent relevant note first, keeps the older relevant note, and injects no unrelated recent note", () => {
  const task = createTask({ title: "Recency probe", goal: "recall the recency probe memory", route: "explore", effort: "quick" });
  const grant = grantForTask(db().task(task.id)!, "full");
  writeNote({
    id: "mn_oldprobe",
    key: "old-probe",
    text: "recencyprobe alpha beta gamma delta",
    updated: "2026-01-01T00:00:00.000Z",
    taskId: task.id,
  });
  writeNote({
    id: "mn_newprobe",
    key: "new-probe",
    text: "recencyprobe alpha beta",
    updated: "2026-02-01T00:00:00.000Z",
    taskId: task.id,
  });
  // Newer than both, and still not a candidate: recency may reorder a relevant set, never widen it.
  writeNote({
    id: "mn_unrelated",
    key: "unrelated-recent",
    text: "zebra unrelated parking note",
    updated: "2026-03-01T00:00:00.000Z",
    taskId: task.id,
  });

  const result = associativeRecallLocal({
    query: "recencyprobe alpha beta",
    grant,
    intent: "current",
    limit: 6,
  });
  expect(result.hits.map((hit) => hit.id)).toEqual(["note:mn_newprobe", "note:mn_oldprobe"]);
  expect(result.hits.some((hit) => hit.id === "note:mn_unrelated")).toBeFalse();
});

test("a bibliographic exact lookup still short-circuits before hybrid ranking", () => {
  const world = seedAssociativeWorld(42);
  const result = associativeRecallLocal({
    query: "10.1038/s41586-024-00001-1 这篇论文的方法是什么？",
    grant: world.grant,
    intent: "current",
    limit: 6,
  });
  expect(result.status).toBe("short-circuit");
  expect(result.plan).toBeNull();
});

test("KAG two-hop evidence survives the final hybrid order", () => {
  const world = seedAssociativeWorld(7);
  const result = associativeRecallLocal({
    query: "这个项目的指标是多少？",
    grant: world.grant,
    contextTaskId: world.mainTaskId,
    intent: "current",
    limit: 6,
  });
  expect(result.graph.status).toBe("complete");
  expect(result.graph.hops).toBe(2);
  expect(result.hits.some((hit) => `${hit.title} ${hit.snippet}`.includes("F1"))).toBeTrue();
});

test("an explicitly requested historical version stays pinned", () => {
  const task = createTask({ title: "Manual probe", goal: "find the protocol manual", route: "explore", effort: "quick" });
  const grant = grantForTask(db().task(task.id)!, "full");
  const said = personSaid("Protocol manual background", task.id);
  const source = { kind: "message" as const, id: String(said.id), version: String(said.id) };
  const v2 = writePage({
    kind: "papers",
    title: "Protocol manual v2",
    body: "## Protocol manual\n\nThe protocol manual describes the stable method.",
    scope: "personal:local",
    sources: [source],
    origin: "task-done",
  });
  const v3 = writePage({
    kind: "papers",
    title: "Protocol manual v3",
    body: "## Protocol manual\n\nThe protocol manual describes the revised method.",
    scope: "personal:local",
    sources: [source],
    origin: "task-done",
  });
  expect(v2.page?.title).toBe("Protocol manual v2");
  expect(v3.page?.title).toBe("Protocol manual v3");

  const result = associativeRecallLocal({
    query: "Protocol manual v2",
    grant,
    intent: "history",
    limit: 6,
  });
  expect(result.hits[0]?.title).toBe("Protocol manual v2");
});
