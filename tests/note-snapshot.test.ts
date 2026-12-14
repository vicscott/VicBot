import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory, longNotes, memoryCatalogWith, noteReads, searchMemory, withNoteSnapshot } from "../src/wake/memory";

let home = "";
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-snap-"));
  process.env.VICBOT_MEMORY_DIR = home;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previous;
  rmSync(home, { recursive: true, force: true });
});

function note(id: string, key: string, text: string, over: Record<string, string> = {}): void {
  const dir = join(home, "long", "notes");
  mkdirSync(dir, { recursive: true });
  const fields: Record<string, string> = {
    id,
    key,
    title: key,
    subject: key,
    project: "general",
    projectLabel: "general",
    visibility: "global",
    area: "research",
    origin: "external",
    sourceRef: "fixture",
    recall: "true",
    corrects: "",
    version: "1",
    updated: "2026-01-05T00:00:00.000Z",
    source: "fixture",
    ...over,
  };
  writeFileSync(join(dir, id + ".md"), ["---", ...Object.entries(fields).map(([k, v]) => k + ": " + v), "---", text, ""].join("\n"));
}

function makeTask(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: "批次校正",
    goal: "按 批次校正协议 把分析步骤排一下。",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "working",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    ...over,
  } as unknown as Task;
}

const count = () => ({ passes: noteReads.passes, files: noteReads.files });
const delta = (before: { passes: number; files: number }) => ({ passes: noteReads.passes - before.passes, files: noteReads.files - before.files });

describe("one raw read per assembly", () => {
  test("catalogue and recall share the read, and each still filters for itself", () => {
    for (let i = 0; i < 12; i++) note("mn_s" + String(i).padStart(2, "0"), i === 0 ? "批次校正协议" : "笔记" + i, i === 0 ? "批次校正协议：2024 年三次批次用 RUV-III。" : "笔记" + i + "：无关内容。");
    const root = makeTask("tsnap000001");
    db().putTask(root);

    const separate = count();
    const catalogPlain = memoryCatalogWith(1800, undefined, ["research", "general"]);
    const hitsPlain = searchMemory("批次校正协议", { limit: 3 });
    const separateCost = delta(separate);

    const shared = count();
    const { catalog, hits } = withNoteSnapshot(() => ({
      catalog: memoryCatalogWith(1800, undefined, ["research", "general"]),
      hits: searchMemory("批次校正协议", { limit: 3 }),
    }));
    const sharedCost = delta(shared);

    // Same answers…
    expect(catalog.text).toBe(catalogPlain.text);
    expect(catalog.notes.map((n) => n.id)).toEqual(catalogPlain.notes.map((n) => n.id));
    expect(hits.map((h) => h.note.id)).toEqual(hitsPlain.map((h) => h.note.id));
    expect(hits.map((h) => h.excerpt)).toEqual(hitsPlain.map((h) => h.excerpt));
    // …for half the reads.
    expect(separateCost.passes).toBe(2);
    expect(sharedCost.passes).toBe(1);
    expect(separateCost.files).toBe(24);
    expect(sharedCost.files).toBe(12);
  });

  test("a full prompt assembly reads the store once, and a coder still reads none", () => {
    for (let i = 0; i < 8; i++) note("mn_p" + i, i === 0 ? "批次校正协议" : "笔记" + i, "内容 " + i);
    const worker = makeTask("tsnap000002");
    db().putTask(worker);
    const before = count();
    buildBundle({ task: worker, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "按 批次校正协议 排步骤", origin: { trace: "tr_s", attempt: "ta_1" } });
    expect(delta(before)).toEqual({ passes: 1, files: 8 });

    const coder = makeTask("tsnap000003", { role: "build" });
    db().putTask(coder);
    const cold = count();
    buildBundle({ task: coder, template: pick("explore"), kind: "bundle", ask: "改函数", latestRequest: "改函数", origin: { trace: "tr_c", attempt: "ta_c" } });
    expect(delta(cold)).toEqual({ passes: 0, files: 0 });
  });

  test("the triage stage also reads once", () => {
    for (let i = 0; i < 5; i++) note("mn_t" + i, i === 0 ? "批次校正协议" : "笔记" + i, "内容 " + i);
    const tri = makeTask("tsnap000004", { role: "triage" });
    db().putTask(tri);
    const before = count();
    buildBundle({ task: tri, template: pick("triage"), kind: "bundle", ask: "judge", latestRequest: "按 批次校正协议 排步骤", origin: { trace: "tr_t", attempt: "ta_t" } });
    expect(delta(before)).toEqual({ passes: 1, files: 5 });
  });

  test("it is not a cache: the next assembly sees a note written in between", () => {
    note("mn_a", "批次校正协议", "第一版");
    const root = makeTask("tsnap000005");
    db().putTask(root);
    buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "按 批次校正协议 排步骤", origin: { trace: "tr_n", attempt: "ta_1" } });
    note("mn_b", "随访表口径", "第二份");
    const before = count();
    const second = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "judge", latestRequest: "随访表口径 怎么定", origin: { trace: "tr_n", attempt: "ta_2" } });
    // Re-read, not reused: one parse, and the new note is visible.
    expect(delta(before).passes).toBe(1);
    expect(second.memory).toContain("随访表口径");
  });

  test("the snapshot never outlives its scope", () => {
    note("mn_x", "批次校正协议", "内容");
    const inside = count();
    withNoteSnapshot(() => longNotes());
    expect(delta(inside).passes).toBe(1);
    const after = count();
    longNotes();
    expect(delta(after).passes).toBe(1);
  });
});
