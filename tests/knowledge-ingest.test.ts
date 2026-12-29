import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { createTask } from "../src/engine/create";
import { removeSource, saveSource, updateSource } from "../src/library";
import { deferMemoryEffects, ensureMemory, longNotes, projectIdForLabel, remember, runPendingMemoryEffects } from "../src/wake/memory";
import { controlMemory } from "../src/memory-commit";
import { writePage } from "../src/wiki";
import { grantForTask } from "../src/context/scope";
import { ownerId, personalScope, projectScope } from "../src/recent-topic";
import { ingestKnowledgeGraph } from "../src/knowledge/ingest";
import { knowledgeEvidence, knowledgeQuery } from "../src/knowledge/graph";
import { retrieve } from "../src/knowledge/retrieve";
import { setFlag } from "../src/flags";

let home = "";
const ORIGINAL = { VICBOT_HOME: process.env.VICBOT_HOME, VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR };
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-ingest-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  setFlag("knowledge.graph", true);
});
afterEach(() => {
  setFlag("knowledge.graph", null);
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function task(title: string, project?: string) {
  return createTask({ title, goal: title, route: "explore", effort: "quick", ...(project ? { meta: { project } } : {}) });
}

test("the production seam derives page, task, source and note relations with readable wiki evidence", () => {
  const t = task("7T 强度校正参数");
  const source = saveSource({ url: "https://example.invalid/polytune", title: "PolyTune 2.0 参考实现", note: "", taskId: t.id }).item;
  expect(remember(t.id, {
    key: "polytune", subject: "PolyTune 归一化", text: "归一化说明", scope: "long",
    visibility: "global", origin: "person", sourceRef: `library:${source.id}`,
  })).toBeTruthy();
  runPendingMemoryEffects();
  const note = longNotes().find((entry) => entry.key === "polytune")!;
  const page = writePage({
    kind: "topics", title: "强度校正与跨场强", scope: personalScope(ownerId()), body: "正文",
    sources: [{ kind: "task", id: t.id, version: "1" }], origin: "task-done",
  }).page!;
  const first = ingestKnowledgeGraph();
  expect(first.nodes).toBeGreaterThanOrEqual(4);
  expect(first.edges).toBeGreaterThanOrEqual(3);
  const counts = db().db.query("SELECT (SELECT COUNT(*) FROM kag_node) AS n, (SELECT COUNT(*) FROM kag_edge) AS e, (SELECT COUNT(*) FROM kag_evidence) AS v").get() as { n: number; e: number; v: number };
  expect(ingestKnowledgeGraph()).toEqual(first);
  expect(db().db.query("SELECT (SELECT COUNT(*) FROM kag_node) AS n, (SELECT COUNT(*) FROM kag_edge) AS e, (SELECT COUNT(*) FROM kag_evidence) AS v").get()).toEqual(counts);

  const grant = grantForTask(db().task(t.id)!);
  const result = knowledgeQuery({ query: "强度校正与跨场强", grant, includeStarts: true });
  const pageNode = result.starts.find((path) => path.node.label === "强度校正与跨场强")!.node;
  expect(knowledgeEvidence("node", pageNode.id, grant).some((row) => row.sourceKind === "wiki" && row.sourceId === page.id.replace(/^wiki:/, ""))).toBeTrue();
  expect(result.paths.some((path) => path.node.label === "PolyTune 2.0 参考实现")).toBeTrue();

  const hits = retrieve("强度校正 依据 出处", "topic", grant, { limit: 8 }).hits;
  const reached = hits.find((hit) => hit.title === "PolyTune 2.0 参考实现");
  expect(reached).toBeTruthy();
  expect(reached!.graphHops).toBeLessThanOrEqual(2);

  // The note's own subject is an entity, and its library source is a recorded-from edge.
  expect(knowledgeQuery({ query: "PolyTune 归一化", grant, includeStarts: true }).starts.some((path) => path.node.label === "PolyTune 归一化")).toBeTrue();
  expect(note.id).toBeTruthy();
});

test("withdrawal retires a note and nothing derived from it survives a second ingest", () => {
  const t = task("Alpha 数据集预处理复核");
  expect(remember(t.id, {
    key: "withdraw", subject: "Alpha 数据集预处理", text: "记录", scope: "long",
    visibility: "global", origin: "person",
  })).toBeTruthy();
  runPendingMemoryEffects();
  const note = longNotes().find((entry) => entry.key === "withdraw")!;
  ingestKnowledgeGraph();
  const grant = grantForTask(db().task(t.id)!);
  expect(knowledgeQuery({ query: "Alpha 数据集预处理", grant, includeStarts: true }).starts.some((path) => path.node.label === "Alpha 数据集预处理")).toBeTrue();
  controlMemory(note.id, { recall: false }, { device: "test", scope: "full" });
  ingestKnowledgeGraph();
  expect(knowledgeQuery({ query: "Alpha 数据集预处理", grant, includeStarts: true }).starts.some((path) => path.node.label === "Alpha 数据集预处理")).toBeFalse();
});

test("identically titled pages stay in their own project while the graph reaches their own source", () => {
  const p1 = projectIdForLabel("imaging").id;
  const p2 = projectIdForLabel("labeling").id;
  const t1 = task("项目预处理落地", p1);
  const t2 = task("项目标注落地", p2);
  const s1 = saveSource({ url: "https://example.invalid/p1", title: "项目 7T 采集手册", note: "", taskId: t1.id }).item;
  const s2 = saveSource({ url: "https://example.invalid/p2", title: "项目 3T 采集手册", note: "", taskId: t2.id }).item;
  const page1 = writePage({
    kind: "topics", title: "预处理规范", scope: projectScope(p1), project: p1, body: "项目一",
    sources: [{ kind: "source", id: s1.id, version: "1" }], origin: "task-done",
  }).page!;
  const page2 = writePage({
    kind: "topics", title: "预处理规范", scope: projectScope(p2), project: p2, body: "项目二",
    sources: [{ kind: "source", id: s2.id, version: "1" }], origin: "task-done",
  }).page!;
  expect(page1.id).not.toBe(page2.id);
  ingestKnowledgeGraph();
  const g1 = grantForTask(db().task(t1.id)!);
  const g2 = grantForTask(db().task(t2.id)!);
  const one = knowledgeQuery({ query: "预处理规范", grant: g1, includeStarts: true });
  const two = knowledgeQuery({ query: "预处理规范", grant: g2, includeStarts: true });
  const pageStarts = (paths: { node: { label: string; scope: string } }[]) => paths.filter((path) => path.node.label === "预处理规范").map((path) => path.node.scope);
  expect(pageStarts(one.starts)).toEqual([projectScope(p1)]);
  expect(pageStarts(two.starts)).toEqual([projectScope(p2)]);
  expect(one.paths.some((path) => path.node.label === "项目 7T 采集手册")).toBeTrue();
  expect(one.paths.some((path) => path.node.label === "项目 3T 采集手册")).toBeFalse();
  expect(two.paths.some((path) => path.node.label === "项目 3T 采集手册")).toBeTrue();
  expect(two.paths.some((path) => path.node.label === "项目 7T 采集手册")).toBeFalse();
  const text = JSON.stringify(one);
  expect(text).not.toContain("项目 3T 采集手册");
  expect(text).not.toContain("项目二");
});


test("removing a cited source makes its page partial and the next ingest retires the page title", () => {
  const t = task("Alpha 数据集预处理复核");
  const source = saveSource({ url: "https://example.invalid/page-source", title: "PolyTune 2.0 参考实现", note: "", taskId: t.id }).item;
  writePage({
    kind: "topics", title: "Alpha 数据集预处理", scope: personalScope(ownerId()), body: "正文",
    sources: [{ kind: "source", id: source.id, version: "1" }], origin: "task-done",
  });
  ingestKnowledgeGraph();
  const grant = grantForTask(db().task(t.id)!);
  expect(knowledgeQuery({ query: "Alpha 数据集预处理", grant, includeStarts: true }).starts.some((path) => path.node.label === "Alpha 数据集预处理")).toBeTrue();
  removeSource(source.id);
  const partial = db().db.query("SELECT partial FROM wiki_page WHERE title = 'Alpha 数据集预处理'").get() as { partial: number };
  expect(partial.partial).toBe(1);
  ingestKnowledgeGraph();
  expect(knowledgeQuery({ query: "Alpha 数据集预处理", grant, includeStarts: true }).starts.some((path) => path.node.label === "Alpha 数据集预处理")).toBeFalse();
});


test("a new page version replaces its old evidence instead of leaving the page unsupported", () => {
  const t = task("Alpha 数据集预处理复核");
  const source = saveSource({ url: "https://example.invalid/versioned-page", title: "PolyTune 2.0 参考实现", note: "", taskId: t.id }).item;
  writePage({
    kind: "topics", title: "Alpha 数据集预处理", scope: personalScope(ownerId()), body: "v1",
    sources: [{ kind: "source", id: source.id, version: "1" }], origin: "task-done",
  });
  ingestKnowledgeGraph();
  const grant = grantForTask(db().task(t.id)!);
  expect(knowledgeQuery({ query: "Alpha 数据集预处理", grant, includeStarts: true }).starts.some((path) => path.node.label === "Alpha 数据集预处理")).toBeTrue();
  writePage({
    kind: "topics", title: "Alpha 数据集预处理", scope: personalScope(ownerId()), body: "v2",
    sources: [{ kind: "source", id: source.id, version: "1" }], origin: "task-done",
  });
  ingestKnowledgeGraph();
  expect(knowledgeQuery({ query: "Alpha 数据集预处理", grant, includeStarts: true }).starts.some((path) => path.node.label === "Alpha 数据集预处理")).toBeTrue();
  expect(knowledgeQuery({ query: "Alpha 数据集预处理", grant, includeStarts: true }).paths.some((path) => path.node.label === "PolyTune 2.0 参考实现")).toBeTrue();
});


test("a targeted source update rebuilds its dependants without a full material scan", () => {
  const t = task("Alpha 数据集预处理复核");
  const source = saveSource({ url: "https://example.invalid/targeted", title: "旧版采集手册", note: "", taskId: t.id }).item;
  writePage({
    kind: "topics", title: "预处理流程", scope: personalScope(ownerId()), body: "正文",
    sources: [{ kind: "source", id: source.id, version: "1" }], origin: "task-done",
  });
  ingestKnowledgeGraph();
  const grant = grantForTask(db().task(t.id)!);
  expect(knowledgeQuery({ query: "预处理流程", grant, includeStarts: true }).paths.some((path) => path.node.label === "旧版采集手册")).toBeTrue();

  const store = db();
  const original = store.savedSources.bind(store);
  let fullScans = 0;
  store.savedSources = ((limit?: number) => { fullScans += 1; return original(limit); }) as typeof store.savedSources;
  try {
    updateSource(source.id, { title: "新版采集手册" });
  } finally {
    store.savedSources = original;
  }
  expect(fullScans).toBe(0);
  expect(knowledgeQuery({ query: "预处理流程", grant, includeStarts: true }).paths.some((path) => path.node.label === "新版采集手册")).toBeTrue();
  expect(knowledgeQuery({ query: "预处理流程", grant, includeStarts: true }).paths.some((path) => path.node.label === "旧版采集手册")).toBeFalse();
});


test("a note queued inside a deferred memory effect is ingested after its file materializes", () => {
  const t = task("Alpha 数据集预处理复核");
  deferMemoryEffects(() => {
    expect(remember(t.id, {
      key: "deferred-note", subject: "延迟笔记", text: "内容", scope: "long",
      visibility: "global", origin: "person",
    })).toBeTruthy();
  });
  const note = longNotes().find((entry) => entry.key === "deferred-note");
  expect(note).toBeTruthy();
  const grant = grantForTask(db().task(t.id)!);
  expect(knowledgeQuery({ query: "延迟笔记", grant, includeStarts: true }).starts.some((path) => path.node.label === "延迟笔记")).toBeTrue();
  expect((db().db.query("SELECT COUNT(*) AS n FROM kag_ingest_dirty WHERE id = ?").get(note!.id) as { n: number }).n).toBe(0);
});
