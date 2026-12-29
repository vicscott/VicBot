import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { createTask } from "../src/engine/create";
import { personSaid, hostSay } from "../src/engine/host";
import { grantForTask } from "../src/context/scope";
import { personalScope, projectScope } from "../src/recent-topic";
import { ensureMemory, longNotes, remember } from "../src/wake/memory";
import { removeSource, saveSource, updateSource } from "../src/library";
import { correctMemory } from "../src/memory-commit";
import {
  addKnowledgeAlias,
  addKnowledgeEvidence,
  disableKnowledge,
  knowledgeEvidence,
  knowledgeMerges,
  knowledgeNode,
  knowledgeQuery,
  knowledgeRelations,
  memoryEpoch,
  mergeKnowledgeNodes,
  putKnowledgeEdge,
  putKnowledgeNode,
  resolveKnowledgeNode,
  splitKnowledgeNode,
} from "../src/knowledge/graph";
import { backfillKnowledgeGraph, extractKnowledge, forgetKnowledgeSource, indexKnowledgeMessage, indexKnowledgeSource, knowledgeSourceState } from "../src/knowledge/extract";

let home = "";
const ORIGINAL = { VICBOT_HOME: process.env.VICBOT_HOME, VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-kag-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function task(title = "电力系统研究", project?: string) {
  return createTask({ title, goal: title, route: "explore", effort: "standard", ...(project ? { meta: { project } } : {}) });
}

function grant(t: ReturnType<typeof task>) {
  return grantForTask(db().task(t.id)!);
}

function labels(paths: { node: { label: string } }[]): string[] {
  return paths.map((path) => path.node.label);
}

test("explicit Chinese and English relations become evidence-bound edges; co-occurrence, negation, questions and guesses do not", () => {
  expect(extractKnowledge("本研究使用 PyPSA 构建电力系统模型。", { sourceKind: "message", sourceId: "1", sourceTitle: "电力系统研究", origin: "source" }).relations)
    .toEqual([{ subject: "电力系统研究", relation: "uses", object: "PyPSA", quote: "本研究使用 PyPSA 构建电力系统模型。", offset: 0 }]);
  expect(extractKnowledge("We use PyPSA to model the grid.", { sourceKind: "message", sourceId: "1", sourceTitle: "Grid study", origin: "source" }).relations[0]?.relation).toBe("uses");
  for (const text of [
    "该方案不使用 GPU。",
    "PyPSA 使用什么求解器？",
    "This may use GPU acceleration.",
    "PyPSA and GPU appear together in one sentence.",
    "The result might support the claim.",
  ]) {
    const found = extractKnowledge(text, { sourceKind: "message", sourceId: "1", sourceTitle: "Grid study", origin: "source" });
    expect(found.relations).toEqual([]);
  }

  const t = task();
  const row = personSaid("本项目使用 PyPSA 构建电力系统模型。\n该方案不使用 GPU。\nPyPSA 使用什么求解器？", t.id);
  expect(indexKnowledgeMessage(row.id, { force: true }).edges).toBe(1);
  const g = grant(t);
  const query = knowledgeQuery({ query: "PyPSA", grant: g, includeStarts: true });
  expect(labels(query.starts)).toContain("PyPSA");
  const relation = knowledgeRelations(query.starts.find((path) => path.node.label === "PyPSA")!.node.id, g)
    .find((entry) => entry.edge.relation === "uses");
  expect(relation?.node.label).toBe("电力系统研究");
  const evidence = knowledgeEvidence("edge", relation!.edge.id, g);
  expect(evidence).toHaveLength(1);
  expect(evidence[0]!.locator.quote).toContain("PyPSA");
  expect(knowledgeQuery({ query: "GPU", grant: g }).paths).toEqual([]);

  const chain = personSaid("Alpha 使用 Beta。Beta 支持 Gamma。", t.id);
  expect(indexKnowledgeMessage(chain.id, { force: true }).edges).toBe(2);
  const hops = knowledgeQuery({ query: "Alpha", grant: g, includeStarts: true, hops: 2 });
  const gamma = hops.paths.find((path) => path.node.label === "Gamma");
  expect(gamma?.hops).toBe(2);
  expect(gamma?.relations.map((step) => step.relation)).toEqual(["uses", "supports"]);
});

test("Claims and Events keep attribution, role, qualifiers, time, version and confirmation apart", () => {
  const t = task();
  const user = personSaid("我们决定采用 10x Genomics 平台做单细胞测序。\n我读过这篇论文。\n更正：样本量由 120 改为 153。", t.id);
  indexKnowledgeMessage(user.id);
  const g = grant(t);
  const result = knowledgeQuery({ query: "10x Genomics", grant: g, includeStarts: true });
  const decision = result.starts.find((path) => path.node.kind === "claim")?.node;
  expect(decision?.statement).toMatchObject({ role: "decision", attribution: "user", predicate: "decided" });
  expect(decision?.verification).toBe("confirmed");
  expect(decision?.version).toBe(1);
  expect(decision?.statement?.occurredAt).toBeNumber();

  const activity = knowledgeQuery({ query: "读过", grant: g, includeStarts: true }).starts.find((path) => path.node.kind === "event")?.node;
  expect(activity?.statement).toMatchObject({ role: "activity", attribution: "user" });
  expect(activity?.validFrom).toBe(activity?.statement?.occurredAt ?? null);

  const correction = knowledgeQuery({ query: "样本量", grant: g, includeStarts: true }).starts.find((path) => path.node.statement?.role === "correction")?.node;
  expect(correction?.statement?.qualifiers).toEqual({ from: "120", to: "153" });

  const material = personSaid("Our results show that PyPSA supports grid modelling.", t.id);
  expect(indexKnowledgeMessage(material.id, { origin: "source", force: true }).claims).toBeGreaterThan(0);
  const viewpoint = knowledgeQuery({ query: "PyPSA", grant: g, includeStarts: true }).starts
    .map((path) => path.node).find((node) => node.kind === "claim" && node.statement?.role === "source_viewpoint");
  expect(viewpoint?.statement).toMatchObject({ role: "source_viewpoint", attribution: "source" });
  expect(viewpoint?.verification).toBe("confirmed");

  // A host summary is a proposed statement, not a user decision.
  const host = hostSay("我们决定采用 GPU 集群。", t.id, "report");
  expect(indexKnowledgeMessage(host.id, { force: true }).indexed).toBe(true);
  expect(knowledgeQuery({ query: "GPU 集群", grant: g, includeStarts: true }).starts
    .some((path) => path.node.kind === "claim" && path.node.verification === "confirmed")).toBeFalse();
});

test("production ingestion is idempotent and incremental, does not invalidate its own task, and stops recall after delete or a project move", () => {
  const t = task();
  const before = memoryEpoch();
  const row = personSaid("本项目使用 UniqueTool 构建模型。", t.id);
  expect(memoryEpoch()).toBe(before);
  const version = knowledgeQuery({ query: "UniqueTool", grant: grant(t), includeStarts: true }).starts.find((path) => path.node.label === "UniqueTool")?.node.version;
  const again = indexKnowledgeMessage(row.id);
  expect(again.reason).toBe("unchanged");
  expect(db().db.query("SELECT COUNT(*) AS n FROM kag_ingest WHERE source_kind='message' AND source_id=?").get(String(row.id))).toEqual({ n: 1 });
  const beforeDisable = knowledgeQuery({ query: "UniqueTool", grant: grant(t), includeStarts: true }).starts.find((path) => path.node.label === "UniqueTool")!.node;
  expect(knowledgeQuery({ query: "UniqueTool", grant: grant(t), includeStarts: true }).starts.find((path) => path.node.label === "UniqueTool")?.node.version).toBe(version);
  disableKnowledge("node", beforeDisable.id);
  indexKnowledgeMessage(row.id, { force: true });
  expect((db().db.query("SELECT status FROM kag_node WHERE id = ?").get(beforeDisable.id) as { status: string }).status).toBe("disabled");

  const first = backfillKnowledgeGraph({ limit: 20 });
  const second = backfillKnowledgeGraph({ limit: 20 });
  expect(first.indexed + first.skipped).toBeGreaterThan(0);
  expect(second.nodes).toBe(0);
  expect(second.edges).toBe(0);

  const note = remember(t.id, { key: "kag-note", subject: "实验记录", text: "实验使用 UniqueTool 测量。", scope: "long", visibility: "project", origin: "person" });
  expect(note).toBeTruthy();
  const noteId = longNotes().find((entry) => entry.key === "kag-note")!.id;
  expect(knowledgeQuery({ query: "UniqueTool", grant: grant(t), includeStarts: true }).paths.some((path) => path.relations.some((step) => step.relation === "uses"))).toBe(true);
  expect(knowledgeSourceState("note", noteId)?.status).toBe("indexed");

  // Moving the source conversation to another project makes the old project scope unable to read it.
  const p1 = task("项目一", "p1");
  const p1row = personSaid("项目一使用 SecretTool 建模。", p1.id);
  const p1grant = grant(p1);
  expect(knowledgeQuery({ query: "SecretTool", grant: p1grant, includeStarts: true }).starts.some((path) => path.node.label === "SecretTool")).toBeTrue();
  db().patchTask(p1.id, { meta: { ...db().task(p1.id)!.meta, project: "p2" } });
  const movedTask = db().task(p1.id)!;
  expect(knowledgeQuery({ query: "SecretTool", grant: grantForTask(movedTask), includeStarts: true }).starts.some((path) => path.node.label === "SecretTool")).toBeFalse();

  expect(indexKnowledgeMessage(p1row.id).indexed).toBe(false);
  const forgotten = indexKnowledgeSource({ sourceKind: "message", sourceId: String(row.id), text: "本项目使用 UniqueTool 构建模型。", scope: "conv:" + t.id, origin: "user", sourceVersion: String(row.id) });
  expect(forgotten.indexed).toBe(false);
});

test("exact aliases merge reversibly across one project, while cross-project or similar-title objects stay apart", () => {
  const p1 = projectScope("p1");
  const p2 = projectScope("p2");
  const t = task("项目一", "p1");
  const g = grant(t);
  const a = putKnowledgeNode({ label: "Orion Matrix", kind: "entity", access: { scope: p1, ownerId: "local" }, verification: "confirmed" });
  const b = putKnowledgeNode({ label: "OrionMatrix", kind: "entity", access: { scope: p1, ownerId: "local" }, verification: "confirmed" });
  const c = putKnowledgeNode({ label: "Orion Matrix Two", kind: "entity", access: { scope: p1, ownerId: "local" }, verification: "confirmed" });
  const other = putKnowledgeNode({ label: "Orion Matrix", kind: "entity", access: { scope: p2, ownerId: "local" }, verification: "confirmed" });
  for (const node of [a, b, c, other]) addKnowledgeEvidence({ nodeId: node.id, sourceKind: "task", sourceId: t.id });
  const ab = putKnowledgeEdge({ fromId: a.id, toId: b.id, relation: "uses", access: { scope: p1, ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ edgeId: ab.id, sourceKind: "task", sourceId: t.id });

  expect(resolveKnowledgeNode("OrionMatrix", p1)?.id).toBe(b.id);
  expect(() => mergeKnowledgeNodes({ sourceId: b.id, targetId: other.id, confirm: true })).toThrow();
  expect(() => mergeKnowledgeNodes({ sourceId: b.id, targetId: a.id, confirm: false as true })).toThrow();

  const merged = mergeKnowledgeNodes({ sourceId: b.id, targetId: a.id, confirm: true, reason: "same verified entity" });
  expect(knowledgeNode(b.id, g, { history: true })?.status).toBe("superseded");
  expect(resolveKnowledgeNode("OrionMatrix", p1)?.id).toBe(a.id);
  expect(knowledgeRelations(a.id, g).some((entry) => entry.node.label === "Orion Matrix Two")).toBeFalse();
  expect(knowledgeQuery({ query: "Orion", grant: g, includeStarts: true }).starts.map((path) => path.node.id)).not.toContain(other.id);
  expect(c.id).not.toBe(a.id);

  const split = splitKnowledgeNode(merged.id);
  expect(split.status).toBe("split");
  expect(knowledgeNode(b.id, g)?.status).toBe("active");
  expect(resolveKnowledgeNode("OrionMatrix", p1)?.id).toBe(b.id);
  expect(knowledgeMerges(b.id).map((entry) => entry.status)).toContain("split");
  expect(knowledgeEvidence("node", b.id, g).length).toBeGreaterThan(0);
});


test("a saved paper's evidence is indexed, an edited version drops the old relation, and removal stops recall", () => {
  const url = "https://example.org/kag-paper";
  const source = saveSource({
    url,
    title: "Grid modelling with Orion",
    note: "We use PyPSA to model the grid.",
    articleEvidence: [{ id: "e1", section: "Methods", text: "We use PyPSA to model the grid.", sourceUrl: url }],
  }).item;
  const g = { ...grantForTask(task()), scopes: [personalScope("local")] };
  expect(knowledgeQuery({ query: "PyPSA", grant: g, includeStarts: true }).starts.some((path) => path.node.label === "PyPSA")).toBeTrue();

  updateSource(source.id, { note: "We use OpenDSS to model the grid.", articleEvidence: [] });
  expect(knowledgeQuery({ query: "PyPSA", grant: g, includeStarts: true }).starts.some((path) => path.node.label === "PyPSA")).toBeFalse();
  expect(knowledgeQuery({ query: "OpenDSS", grant: g, includeStarts: true }).starts.some((path) => path.node.label === "OpenDSS")).toBeTrue();

  removeSource(source.id);
  expect(knowledgeQuery({ query: "OpenDSS", grant: g, includeStarts: true }).starts.some((path) => path.node.label === "OpenDSS")).toBeFalse();
});

test("editing a note invalidates its old claim before publishing the new version", () => {
  const t = task();
  const path = remember(t.id, { key: "kag-edit", subject: "实验方案", text: "方案使用 OldTool 处理样本。", scope: "long", visibility: "global", origin: "person" });
  expect(path).toBeTruthy();
  const note = longNotes().find((entry) => entry.key === "kag-edit")!;
  const g = grant(t);
  expect(knowledgeQuery({ query: "OldTool", grant: g, includeStarts: true }).starts.some((entry) => entry.node.label === "OldTool")).toBeTrue();
  correctMemory(note.id, "方案使用 NewTool 处理样本。", { device: "test", scope: "full" });
  expect(knowledgeQuery({ query: "OldTool", grant: g, includeStarts: true }).starts.some((entry) => entry.node.label === "OldTool")).toBeFalse();
  expect(knowledgeQuery({ query: "NewTool", grant: g, includeStarts: true }).starts.some((entry) => entry.node.label === "NewTool")).toBeTrue();
});


test("a merge collision keeps both sources' evidence and split restores the original edge", () => {
  const p1 = projectScope("p1");
  const t = task("项目一", "p1");
  const g = grant(t);
  const a = putKnowledgeNode({ label: "Entity A", access: { scope: p1, ownerId: "local" }, verification: "confirmed" });
  const b = putKnowledgeNode({ label: "Entity B", access: { scope: p1, ownerId: "local" }, verification: "confirmed" });
  const c = putKnowledgeNode({ label: "Target C", access: { scope: p1, ownerId: "local" }, verification: "confirmed" });
  for (const node of [a, b, c]) addKnowledgeEvidence({ nodeId: node.id, sourceKind: "task", sourceId: t.id });
  const aToC = putKnowledgeEdge({ fromId: a.id, toId: c.id, relation: "uses", access: { scope: p1, ownerId: "local" }, verification: "confirmed" });
  const bToC = putKnowledgeEdge({ fromId: b.id, toId: c.id, relation: "uses", access: { scope: p1, ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ edgeId: aToC.id, sourceKind: "task", sourceId: t.id });
  addKnowledgeEvidence({ edgeId: bToC.id, sourceKind: "task", sourceId: t.id });

  const merged = mergeKnowledgeNodes({ sourceId: a.id, targetId: b.id, confirm: true });
  expect(knowledgeRelations(b.id, g).filter((entry) => entry.node.label === "Target C")).toHaveLength(1);
  expect(knowledgeEvidence("edge", bToC.id, g).map((row) => row.edgeId)).toEqual([bToC.id, bToC.id]);
  expect(knowledgeEvidence("edge", aToC.id, g)).toEqual([]);

  splitKnowledgeNode(merged.id);
  expect(knowledgeNode(a.id, g)?.status).toBe("active");
  expect(knowledgeRelations(a.id, g).some((entry) => entry.node.label === "Target C")).toBeTrue();
  expect(knowledgeEvidence("edge", aToC.id, g)).toHaveLength(1);
  expect(knowledgeEvidence("edge", bToC.id, g)).toHaveLength(1);
});

test("extraction attaches to a declared alias instead of creating a second entity", () => {
  const t = task();
  const scope = `conv:${t.rootId || t.id}`;
  const target = putKnowledgeNode({ label: "PyPSA", access: { scope, ownerId: "local" }, verification: "confirmed" });
  addKnowledgeAlias(target.id, { alias: "PyPSA-2" });
  const row = personSaid("本项目使用 PyPSA-2 建模。", t.id);
  indexKnowledgeMessage(row.id, { force: true });
  expect(resolveKnowledgeNode("PyPSA-2", scope)?.id).toBe(target.id);
  const nodes = db().db.query("SELECT label FROM kag_node WHERE scope = ? AND label LIKE 'PyPSA%'").all(scope) as { label: string }[];
  expect(nodes.map((node) => node.label)).toEqual(["PyPSA"]);
});
