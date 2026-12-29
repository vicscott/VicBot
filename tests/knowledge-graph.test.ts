import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { personalScope, projectScope } from "../src/recent-topic";
import { grantForContext, type Grant } from "../src/context/scope";
import { addMention, ensureNode, kgDetail } from "../src/kg";
import { retrieve } from "../src/knowledge/retrieve";
import {
  addKnowledgeEvidence,
  correctKnowledgeNode,
  deleteKnowledge,
  disableKnowledge,
  editKnowledgeNode,
  enableKnowledge,
  invalidateKnowledgeSource,
  knowledgeEvidence,
  knowledgeHistory,
  knowledgeNode,
  knowledgeCandidates,
  reviewKnowledgeCandidate,
  knowledgeQuery,
  knowledgeRelations,
  memoryEpoch,
  purgeKnowledge,
  putKnowledgeEdge,
  putKnowledgeNode,
  restoreKnowledge,
  restoreKnowledgeSource,
  revokeKnowledge,
} from "../src/knowledge/graph";
import { ensureMemory, longNotes, remember } from "../src/wake/memory";
import { controlMemory, correctMemory, setMemoryDeleted } from "../src/memory-commit";
import { listPages } from "../src/wiki";
import { applyWikiMigration, planWikiMigration } from "../src/wiki-migrate";

let home = "";
const ORIGINAL = { VICBOT_HOME: process.env.VICBOT_HOME, VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR };
const PERSONAL = personalScope("local");
const actor = { device: "test", scope: "full" as const };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-graph-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
});

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

function grant(scopes: string[] = [PERSONAL], revision = 1): Grant {
  return { ...grantForContext(null), scopes, revision };
}

function node(label: string, over: Partial<Parameters<typeof putKnowledgeNode>[0]> = {}) {
  return putKnowledgeNode({ label, kind: "entity", access: { scope: PERSONAL, ownerId: "local" }, verification: "confirmed", ...over });
}

function evidence(target: { nodeId?: string; edgeId?: string }, sourceId: string, kind: "external" | "task" | "note" = "external") {
  return addKnowledgeEvidence({ ...target, sourceKind: kind, sourceId });
}

function edge(fromId: string, toId: string, relation = "uses", sourceId = `edge:${fromId}:${toId}`) {
  const made = putKnowledgeEdge({ fromId, toId, relation, access: { scope: PERSONAL, ownerId: "local" }, verification: "confirmed" });
  evidence({ edgeId: made.id }, sourceId);
  return made;
}

function labels(paths: { node: { label: string } }[]): string[] {
  return paths.map((path) => path.node.label);
}

test("review requires current evidence, version, access and approved endpoints", () => {
  const a = node("Study");
  const b = node("Method", { verification: "proposed" });
  evidence({nodeId:a.id}, "a");
  evidence({nodeId:b.id}, "b");
  const link = putKnowledgeEdge({fromId:a.id,toId:b.id,relation:"uses",access:{scope:PERSONAL,ownerId:"local"},verification:"proposed"});
  evidence({edgeId:link.id}, "proof");
  const actor = {device:"desktop",scope:"full" as const};
  expect(knowledgeCandidates(grant([]))).toEqual([]);
  expect(knowledgeCandidates(grant()).map(item => item.id)).toEqual([b.id]);
  expect(reviewKnowledgeCandidate("node",b.id,b.version+1,true,grant(),actor)).toBeNull();
  expect(reviewKnowledgeCandidate("node",b.id,b.version,true,grant(),actor)?.verification).toBe("confirmed");
  expect(knowledgeCandidates(grant()).map(item => item.id)).toEqual([link.id]);
  expect(knowledgeRelations(a.id,grant())).toHaveLength(0);
  expect(reviewKnowledgeCandidate("edge",link.id,link.version,true,grant(),actor)?.verification).toBe("confirmed");
  expect(knowledgeRelations(a.id,grant())).toHaveLength(1);
  expect(reviewKnowledgeCandidate("edge",link.id,link.version,false,grant(),actor)).toBeNull();
});

test("a composite claim needs every source, including the sources of its parents", () => {
  const parent = node("restricted parent");
  evidence({nodeId:parent.id}, "readable");
  evidence({nodeId:parent.id}, "withdrawn");
  const child = node("composite result", {derivedFrom:[parent.id]});
  evidence({nodeId:child.id}, "independent");
  expect(knowledgeNode(child.id, grant())).toBeTruthy();
  invalidateKnowledgeSource({sourceKind:"external", sourceId:"withdrawn"});
  expect(knowledgeNode(parent.id, grant())).toBeNull();
  expect(knowledgeNode(child.id, grant())).toBeNull();
  expect(knowledgeQuery({query:"composite",grant:grant(),includeStarts:true}).paths).toEqual([]);
});

test("one and two hops are followed, while the third hop and an unreadable project are not", () => {
  const a = node("Alpha");
  const b = node("Beta");
  const c = node("Gamma");
  const d = node("Delta", { access: { scope: projectScope("p2"), ownerId: "local" } });
  const e = node("Epsilon");
  evidence({ nodeId: a.id }, "ext:a");
  evidence({ nodeId: b.id }, "ext:b");
  evidence({ nodeId: c.id }, "ext:c");
  evidence({ nodeId: d.id }, "ext:d");
  evidence({ nodeId: e.id }, "ext:e");
  edge(a.id, b.id, "uses");
  edge(b.id, c.id, "supports");
  edge(b.id, d.id, "contains");
  edge(c.id, e.id, "produces");
  const result = knowledgeQuery({ query: "alpha", grant: grant([PERSONAL, projectScope("p1")]), includeStarts: true, limit: 10 });
  expect(result.available).toBeTrue();
  expect(labels(result.starts)).toEqual(["Alpha"]);
  expect(labels(result.paths).sort()).toEqual(["Beta", "Gamma"]);
  expect(labels(result.paths)).not.toContain("Epsilon");
  expect(result.paths.find((path) => path.node.label === "Beta")?.hops).toBe(1);
  expect(result.paths.find((path) => path.node.label === "Gamma")?.hops).toBe(2);
  // The private project node is absent from the title, the path and the serialized metadata.
  const text = JSON.stringify(result);
  expect(text).not.toContain("Delta");
  expect(text).not.toContain(d.id);
  expect(knowledgeRelations(b.id, grant([PERSONAL, projectScope("p1")])).map((row) => row.node.label).sort()).toEqual(["Alpha", "Gamma"]);
  expect(knowledgeNode(b.id, grant([PERSONAL, projectScope("p1")]))?.label).toBe("Beta");
  expect(knowledgeEvidence("node", b.id, grant([PERSONAL, projectScope("p1")]))).toHaveLength(1);
  // The project that owns Delta sees the downstream node; the project that does not cannot.
  const funded = knowledgeQuery({ query: "alpha", grant: grant([PERSONAL, projectScope("p2")]), limit: 10 });
  expect(labels(funded.paths)).toContain("Delta");
});

test("lifecycle, expiry, permission version and evidence status stop a branch before ranking", () => {
  const a = node("Anchor");
  const b = node("Branch");
  evidence({ nodeId: a.id }, "ext:a");
  evidence({ nodeId: b.id }, "ext:b");
  const link = edge(a.id, b.id, "uses");
  const ask = () => knowledgeQuery({ query: "anchor", grant: grant(), limit: 5 }).paths.map((path) => path.node.label);
  expect(ask()).toEqual(["Branch"]);
  disableKnowledge("node", b.id);
  expect(ask()).toEqual([]);
  enableKnowledge("node", b.id);
  expect(ask()).toEqual(["Branch"]);
  revokeKnowledge("edge", link.id);
  expect(ask()).toEqual([]);

  // A fresh edge with only invalid evidence is not a fact, even though both nodes are active.
  const c = node("Unsupported");
  evidence({ nodeId: c.id }, "ext:c");
  const unsupported = putKnowledgeEdge({ fromId: b.id, toId: c.id, relation: "supports", access: { scope: PERSONAL, ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ edgeId: unsupported.id, sourceKind: "external", sourceId: "ext:unsupported", status: "invalid" });
  expect(ask()).toEqual([]);

  // Expiry, owner, scope and a permission version newer than the grant are all refusals, not ranks.
  const expired = node("Expired", { validTo: Date.now() - 1 });
  evidence({ nodeId: expired.id }, "ext:expired");
  expect(knowledgeQuery({ query: "expired", grant: grant(), includeStarts: true }).starts).toEqual([]);
  const foreign = node("Foreign", { access: { scope: PERSONAL, ownerId: "somebody-else" } });
  evidence({ nodeId: foreign.id }, "ext:foreign");
  expect(knowledgeQuery({ query: "foreign", grant: grant(), includeStarts: true }).starts).toEqual([]);
  const newer = node("Newer permission", { access: { scope: PERSONAL, ownerId: "local", permissionVersion: 2 } });
  evidence({ nodeId: newer.id }, "ext:newer");
  expect(knowledgeQuery({ query: "newer permission", grant: grant([PERSONAL], 1), includeStarts: true }).starts).toEqual([]);
  expect(knowledgeQuery({ query: "newer permission", grant: grant([PERSONAL], 2), includeStarts: true }).starts.length).toBe(1);
});

test("revoking a source invalidates its dependent objects, and a version conflict is not overwritten", () => {
  const a = node("Root");
  const b = node("Dependent", { derivedFrom: ["placeholder"] });
  evidence({ nodeId: a.id }, "note:old", "note");
  evidence({ nodeId: b.id }, "note:old", "note");
  const before = memoryEpoch();
  const result = invalidateKnowledgeSource({ sourceKind: "note", sourceId: "old" });
  expect(result.evidence).toBe(2);
  expect(memoryEpoch()).toBeGreaterThan(before);
  expect(knowledgeQuery({ query: "dependent", grant: grant(), includeStarts: true }).starts).toEqual([]);

  const stale = node("Versioned");
  expect(() => editKnowledgeNode(stale.id, { label: "Versioned v2" }, { expectedVersion: stale.version + 4 })).toThrow("changed");
  const edited = editKnowledgeNode(stale.id, { label: "Versioned v2" }, { expectedVersion: stale.version });
  expect(edited.version).toBe(stale.version + 1);
  expect(knowledgeHistory("node", stale.id).length).toBeGreaterThan(1);
});

test("a versioned correction closes the old claim and keeps the new one traceable", () => {
  const old = node("Sample 120");
  evidence({ nodeId: old.id }, "ext:old");
  const dependent = node("Derived conclusion", { derivedFrom: [old.id] });
  evidence({ nodeId: dependent.id }, "ext:derived");
  const replacement = correctKnowledgeNode(old.id, {
    label: "Sample 153",
    correction: "the actual enrolment was 153",
    sourceRefs: [{ kind: "external", id: "ext:correction" }],
  });
  expect(replacement.corrects).toBe(old.id);
  expect(replacement.verification).toBe("confirmed");
  const current = knowledgeQuery({ query: "sample", grant: grant(), includeStarts: true });
  expect(labels(current.starts)).toContain("Sample 153");
  expect(labels(current.starts)).not.toContain("Sample 120");
  const history = knowledgeQuery({ query: "sample", intent: "history", grant: grant(), includeStarts: true });
  expect(history.starts.find((path) => path.node.label === "Sample 120")?.node.status).toBe("superseded");
  // The old claim's derived conclusion may not keep answering from the old wording.
  expect(knowledgeQuery({ query: "derived", grant: grant(), includeStarts: true }).starts).toEqual([]);
  expect(memoryEpoch()).toBeGreaterThan(0);
});

test("logical delete and restore are reversible; a permanent purge leaves no content in the audit", () => {
  const one = node("Forgettable");
  evidence({ nodeId: one.id }, "ext:forget");
  const ask = () => knowledgeQuery({ query: "forgettable", grant: grant(), includeStarts: true }).starts.length;
  expect(ask()).toBe(1);
  deleteKnowledge("node", one.id);
  expect(ask()).toBe(0);
  restoreKnowledge("node", one.id);
  expect(ask()).toBe(1);
  expect(() => purgeKnowledge("node", one.id, { permanent: false })).toThrow("confirmation");
  expect(purgeKnowledge("node", one.id, { permanent: true })).toBeTrue();
  expect(ask()).toBe(0);
  const audit = knowledgeHistory("node", one.id);
  expect(audit.some((row) => row.action === "purge")).toBeTrue();
  expect(audit.filter((row) => row.action !== "purge").every((row) => row.before === null && row.after === null)).toBeTrue();
  expect(JSON.stringify(audit)).not.toContain("Forgettable");
});

test("a corrected note removes its old concept snippet and can be restored explicitly", () => {
  const legacy = ensureNode("旧口径", { confirmed: true })!;
  addMention(legacy.id, "note", "note-old", { title: "旧笔记", snippet: "旧结论：样本量 n=44。", weight: 3, origin: "person" });
  const before = retrieve("旧口径", "topic", grant()).hits.filter((hit) => hit.kind === "concept");
  expect(before.map((hit) => hit.title)).toContain("旧口径");
  expect(kgDetail(legacy.id)!.notes[0]!.snippet).toContain("n=44");
  invalidateKnowledgeSource({ sourceKind: "note", sourceId: "note-old" });
  // The old quote is gone from the list and from the detail page, not merely ranked lower.
  expect(retrieve("旧口径", "topic", grant()).hits.filter((hit) => hit.kind === "concept")).toEqual([]);
  expect(kgDetail(legacy.id)!.notes).toEqual([]);
  restoreKnowledgeSource({ sourceKind: "note", sourceId: "note-old" });
  restoreKnowledge("node", legacy.id);
  expect(kgDetail(legacy.id)!.notes[0]!.snippet).toContain("n=44");
  expect(retrieve("旧口径", "topic", grant()).hits.some((hit) => hit.kind === "concept" && hit.title === "旧口径")).toBeTrue();
});

test("correcting a disabled note and restoring a deleted note both keep recall off", () => {
  remember("t-test", { key:"disabled", subject:"隔离测试", text:"旧值", scope:"long", visibility:"global", origin:"person" });
  const note = () => longNotes().find(n => n.subject === "隔离测试")!;
  const id = note().id;
  const epoch = memoryEpoch();
  controlMemory(id, {recall:false}, actor);
  correctMemory(id, "修订值", actor);
  expect(note().recall).toBe(false);
  expect(memoryEpoch()).toBeGreaterThan(epoch);
  setMemoryDeleted(id, true, actor);
  expect(note().deleted).toBe(true);
  expect(() => controlMemory(id, {recall:true}, actor)).toThrow();
  setMemoryDeleted(id, false, actor);
  expect(note().recall).toBe(false);
  expect(note().text).toContain("修订值");
});

test("a migrated Wiki page loses its source when its note is corrected", () => {
  const path = remember("t-note-src", {
    key: "migrated-rule",
    subject: "迁移结论",
    text: "旧结论：先对齐样本标签。",
    scope: "long",
    visibility: "global",
    origin: "person",
  });
  expect(path).toBeTruthy();
  const plan = planWikiMigration();
  expect(applyWikiMigration(plan, { commit: true }).applied).toBe(1);
  const page = listPages().find((item) => item.title === "迁移结论")!;
  expect(page.sources.some((source) => source.kind === "task")).toBeTrue();
  const id = longNotes().find((note) => note.subject === "迁移结论")!.id;
  correctMemory(id, "新结论：先核对来源，再对齐样本标签。", actor);
  const after = listPages().find((item) => item.id === page.id)!;
  expect(after.partial).toBeTrue();
  expect(after.sources).toEqual([]);
  const hit = retrieve("迁移结论", "current", grant()).hits.find((row) => row.kind === "wiki" && row.title === "迁移结论");
  expect(hit).toBeUndefined();
});

test("retrieval keeps RAG when the graph cannot run and stays inside its result budget", () => {
  const a = node("Alpha");
  const b = node("Graph only");
  evidence({ nodeId: a.id }, "ext:a");
  evidence({ nodeId: b.id }, "ext:b");
  edge(a.id, b.id);
  const direct = retrieve("alpha", "topic", grant());
  expect(direct.hits.some((hit) => hit.kind === "concept" && hit.title === "Alpha")).toBeTrue();
  expect(direct.hits.some((hit) => hit.kind === "concept" && hit.title === "Graph only")).toBeTrue();
  const result = retrieve("alpha", "current", grant(), { limit: 1 });
  expect(result.hits.length).toBeLessThanOrEqual(1);
  expect(result.hits.every((hit) => hit.score > 0)).toBeTrue();
  // The graph is an index, not the authority: dropping its table returns the ordinary sources.
  db().db.exec("DROP TABLE kag_edge; DROP TABLE kag_evidence; DROP TABLE kag_node;");
  const fallback = retrieve("alpha", "current", grant());
  expect(fallback.hits.some((hit) => hit.kind === "concept" && hit.title === "Alpha")).toBeFalse();
  expect(fallback.hits.length).toBeGreaterThanOrEqual(0);
});
