import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { createTask } from "../src/engine/create";
import {
  auditMemoryAuthority,
  digestContent,
  listDependencies,
  listMemoryRevisions,
  memoryObjectId,
  publishMemoryRevision,
  recordEquivalenceReceipt,
  recordMemoryDependency,
  resolveEffectiveMemory,
  revokeMemoryObject,
  verifyDependencyChain,
  versionRef,
} from "../src/memory";
import { ensureMemory, longNote, remember, setLongNoteBackend } from "../src/wake/memory";
import { controlMemory, correctMemory } from "../src/memory-commit";
import { permanentForget, previewForget } from "../src/governance/forget";
import { bindResultDependencies, sessionReadProblem, verifyResultDependencies } from "../src/governance/read-ledger";
import { writePage, deleteWikiPage, revert as revertWikiPage } from "../src/wiki";
import { publishRevision, revokeRevision } from "../src/workspace/revisions";
import { forgetWorkspaces } from "../src/workspace/forget";

const actor = { device: "local", scope: "full" as const };
let root: string;
let oldMemDir: string | undefined;
let oldWikiDir: string | undefined;
let taskId: string;

beforeEach(() => {
  oldMemDir = process.env.VICBOT_MEMORY_DIR;
  oldWikiDir = process.env.VICBOT_WIKI_DIR;
  root = mkdtempSync(join(tmpdir(), "vic-adr23-25-"));
  process.env.VICBOT_MEMORY_DIR = join(root, "memory");
  process.env.VICBOT_WIKI_DIR = join(root, "wiki");
  useStore(new Store(join(root, "vicbot.db")));
  ensureMemory();
  taskId = createTask({
    goal: "ADR-23~25 verification",
    route: "explore",
    role: "chat",
    effort: "quick",
    cwd: root,
    meta: { actorScope: "full", actorDevice: "local" },
  }).id;
});

afterEach(() => {
  db().close();
  if (oldMemDir === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = oldMemDir;
  if (oldWikiDir === undefined) delete process.env.VICBOT_WIKI_DIR;
  else process.env.VICBOT_WIKI_DIR = oldWikiDir;
  rmSync(root, { recursive: true, force: true });
});

test("ADR-25 canonical A->B->C/D/E: invalidates B and C transitively while keeping D and E reusable with receipts", () => {
  const scope = "talk-7";
  const a1 = publishMemoryRevision({
    id: "survey-A",
    kind: "note",
    retention: "long",
    scope,
    digest: digestContent(JSON.stringify({ sent: 220, received: 136, invalid: 9 })),
    operation: "op:a1",
  });
  expect(a1.ok).toBe(true);
  if (!a1.ok) return;

  // Idempotent replay with same operation + digest succeeds without bumping version; different digest conflicts.
  const replay = publishMemoryRevision({
    id: "survey-A",
    kind: "note",
    retention: "long",
    scope,
    digest: a1.digest,
    operation: "op:a1",
  });
  expect(replay).toMatchObject({ ok: true, version: 1, replayed: true });
  const conflict = publishMemoryRevision({
    id: "survey-A",
    kind: "note",
    retention: "long",
    scope,
    digest: digestContent("different"),
    operation: "op:a1",
  });
  expect(conflict).toMatchObject({ ok: false, reason: "conflict" });

  // Publish B@1, C@1, D@1, E@1
  const b1 = publishMemoryRevision({ id: "valid-B", kind: "summary", retention: "short", scope, digest: digestContent("127") });
  const c1 = publishMemoryRevision({ id: "ratio-C", kind: "summary", retention: "short", scope, digest: digestContent("57.7%") });
  const d1 = publishMemoryRevision({ id: "rate-D", kind: "summary", retention: "short", scope, digest: digestContent("61.8%") });
  const e1 = publishMemoryRevision({ id: "scale-E", kind: "summary", retention: "short", scope, digest: digestContent("220") });
  if (!b1.ok || !c1.ok || !d1.ok || !e1.ok) throw new Error("setup failed");

  recordMemoryDependency({ resultRef: b1.ref, relation: "derived_from", sourceRef: a1.ref, scope, selector: { fields: ["received", "invalid"] } });
  recordMemoryDependency({ resultRef: c1.ref, relation: "derived_from", sourceRef: b1.ref, scope });
  recordMemoryDependency({ resultRef: c1.ref, relation: "derived_from", sourceRef: a1.ref, scope, selector: { fields: ["sent"] } });
  recordMemoryDependency({ resultRef: d1.ref, relation: "derived_from", sourceRef: a1.ref, scope, selector: { fields: ["sent", "received"] } });
  recordMemoryDependency({ resultRef: e1.ref, relation: "derived_from", sourceRef: a1.ref, scope, selector: { fields: ["sent"] } });

  // Before update, all four downstream results verify cleanly.
  for (const ref of [b1.ref, c1.ref, d1.ref, e1.ref]) {
    expect(verifyDependencyChain(ref).ok).toBe(true);
  }

  // Update A@1 -> A@2 changing ONLY `invalid` (9 -> 7).
  const a2 = publishMemoryRevision({
    id: "survey-A",
    kind: "note",
    retention: "long",
    scope,
    expectedVersion: 1,
    digest: digestContent(JSON.stringify({ sent: 220, received: 136, invalid: 7 })),
    changedFields: ["invalid"],
  });
  expect(a2.ok).toBe(true);
  if (!a2.ok) return;

  // B and C must be synchronously invalidated immediately (even though B has not been rebuilt yet).
  expect(a2.invalidated).toContain(b1.ref);
  expect(a2.invalidated).toContain(c1.ref);
  expect(a2.invalidated).not.toContain(d1.ref);
  expect(a2.invalidated).not.toContain(e1.ref);

  expect(verifyDependencyChain(b1.ref)).toMatchObject({ ok: false, status: "stale" });
  expect(verifyDependencyChain(c1.ref)).toMatchObject({ ok: false, status: "stale" });

  // D and E remain valid/reusable and produce equivalence receipts referencing original A@1.
  const dCheck = verifyDependencyChain(d1.ref);
  expect(dCheck.ok).toBe(true);
  expect(dCheck.equivalenceCandidates).toHaveLength(1);
  expect(dCheck.equivalenceCandidates[0]).toMatchObject({
    resultRef: d1.ref,
    sourceId: a1.memoryId,
    originalVersion: 1,
    verifiedAgainstVersion: 2,
  });
  recordEquivalenceReceipt(dCheck.equivalenceCandidates[0]!);
  expect(listDependencies(d1.ref)[0]?.verifiedAt).toBe(dCheck.equivalenceCandidates[0]!.verifiedAt);
  expect(verifyDependencyChain(e1.ref).ok).toBe(true);
});

test("ADR-25 conservative fallback: missing selector or collection change invalidates downstream", () => {
  const scope = "talk-8";
  const a1 = publishMemoryRevision({ id: "table-1", kind: "attachment", retention: "short", scope, digest: digestContent("v1") });
  const whole = publishMemoryRevision({ id: "whole-report", kind: "artifact", retention: "short", scope, digest: digestContent("r1") });
  const agg = publishMemoryRevision({ id: "agg-count", kind: "summary", retention: "short", scope, digest: digestContent("n=10") });
  if (!a1.ok || !whole.ok || !agg.ok) throw new Error("setup failed");

  recordMemoryDependency({ resultRef: whole.ref, relation: "derived_from", sourceRef: a1.ref, scope, selector: null });
  recordMemoryDependency({
    resultRef: agg.ref,
    relation: "derived_from",
    sourceRef: a1.ref,
    scope,
    selector: { fields: ["sent"], queryCollection: true },
  });

  // Even a narrow field update invalidates a whole-object read (no selector) and collection query on collectionChanged.
  const a2 = publishMemoryRevision({
    id: "table-1",
    kind: "attachment",
    retention: "short",
    scope,
    expectedVersion: 1,
    digest: digestContent("v2"),
    changedFields: ["invalid"],
    collectionChanged: true,
  });
  expect(a2.ok).toBe(true);
  expect(verifyDependencyChain(whole.ref)).toMatchObject({ ok: false, status: "stale" });
  expect(verifyDependencyChain(agg.ref)).toMatchObject({ ok: false, status: "stale" });
});

test("ADR-25 pinned vs current, revocation/forget override, cycle detection and verification budget", () => {
  const scope = "project:p1";
  const src1 = publishMemoryRevision({ id: "cohort", kind: "note", retention: "long", scope, digest: digestContent("v1") });
  const pinnedReport = publishMemoryRevision({ id: "rep-pinned", kind: "artifact", retention: "long", scope, digest: digestContent("rep1") });
  if (!src1.ok || !pinnedReport.ok) throw new Error("setup failed");

  recordMemoryDependency({ resultRef: pinnedReport.ref, relation: "cites", sourceRef: src1.ref, scope, mode: "pinned" });

  // Updating source keeps pinned historical report valid, but flags `historical: true` & `supersededSources`.
  const src2 = publishMemoryRevision({ id: "cohort", kind: "note", retention: "long", scope, expectedVersion: 1, digest: digestContent("v2") });
  expect(src2.ok).toBe(true);
  const pinnedCheck = verifyDependencyChain(pinnedReport.ref);
  expect(pinnedCheck.ok).toBe(true);
  expect(pinnedCheck.historical).toBe(true);
  expect(pinnedCheck.supersededSources).toEqual([{ sourceRef: src1.ref, currentVersion: 2 }]);

  // Revocation/permanent forget MUST block even pinned historical dependencies.
  revokeMemoryObject(src1.memoryId, { status: "forgotten", reason: "user requested permanent forget" });
  expect(verifyDependencyChain(pinnedReport.ref)).toMatchObject({ ok: false, status: "blocked" });

  // Cycle detection & verification budget ceiling.
  const x = publishMemoryRevision({ id: "node-x", kind: "summary", retention: "short", scope, digest: digestContent("x") });
  const y = publishMemoryRevision({ id: "node-y", kind: "summary", retention: "short", scope, digest: digestContent("y") });
  if (!x.ok || !y.ok) throw new Error("setup failed");
  recordMemoryDependency({ resultRef: x.ref, relation: "derived_from", sourceRef: y.ref, scope });
  recordMemoryDependency({ resultRef: y.ref, relation: "derived_from", sourceRef: x.ref, scope });
  expect(verifyDependencyChain(x.ref)).toMatchObject({ ok: false, status: "cycle" });
  expect(verifyDependencyChain(x.ref, { maxNodes: 1 })).toMatchObject({ ok: false, status: "budget-exceeded" });
});

test("ADR-24 temporary scope overlay expiry and bitemporal resolution ('当时知道什么' vs '事实有效区间')", () => {
  const day1 = 1_700_000_000_000;
  const day2 = day1 + 86_400_000;
  const day5 = day1 + 4 * 86_400_000;

  // Base global revision recorded on Day 1 for Day 1 fact window.
  const v1 = publishMemoryRevision({
    id: "metric-m1",
    kind: "note",
    retention: "long",
    scope: "global",
    digest: digestContent("100"),
    recordedAt: day1,
    validFrom: day1,
    validTo: day2 - 1,
  });
  expect(v1.ok).toBe(true);

  // Temporary conversation overlay expiring at day1 + 1000.
  const overlay = publishMemoryRevision({
    id: "metric-m1",
    kind: "note",
    retention: "short",
    scope: "conversation:c1",
    digest: digestContent("trial-999"),
    recordedAt: day1 + 100,
    expiresAt: day1 + 1000,
  });
  expect(overlay.ok).toBe(true);

  const activeOverlay = resolveEffectiveMemory(memoryObjectId("note", "metric-m1"), {
    scopeChain: ["conversation:c1", "global"],
    now: day1 + 500,
  });
  expect(activeOverlay?.scope).toBe("conversation:c1");
  expect(activeOverlay?.revision.digest).toBe(digestContent("trial-999"));

  // Once expired, resolution automatically falls back to the parent global head.
  const afterExpiry = resolveEffectiveMemory(memoryObjectId("note", "metric-m1"), {
    scopeChain: ["conversation:c1", "global"],
    now: day1 + 2000,
  });
  expect(afterExpiry?.scope).toBe("global");
  expect(afterExpiry?.expiredOverlaySkipped).toBe(true);
  expect(afterExpiry?.revision.version).toBe(1);

  // Day 5 correction to Day 1's actual value.
  const v3 = publishMemoryRevision({
    id: "metric-m1",
    kind: "note",
    retention: "long",
    scope: "global",
    digest: digestContent("120-corrected"),
    recordedAt: day5,
    validFrom: day1,
    validTo: day2 - 1,
  });
  expect(v3.ok).toBe(true);

  // What was known on Day 2 about Day 1 -> v1 (100)
  const knownOnDay2 = resolveEffectiveMemory(memoryObjectId("note", "metric-m1"), {
    scopeChain: ["global"],
    asOfRecordedAt: day2,
    asOfValidAt: day1,
  });
  expect(knownOnDay2?.revision.digest).toBe(digestContent("100"));

  // What is known today about Day 1 -> v3 (120-corrected)
  const knownToday = resolveEffectiveMemory(memoryObjectId("note", "metric-m1"), {
    scopeChain: ["global"],
    asOfValidAt: day1,
  });
  expect(knownToday?.revision.digest).toBe(digestContent("120-corrected"));
});

test("live subsystem integration: long notes (files & sqlite), wiki, workspace, read-ledger & permanent forget", () => {
  // 1. Long note in legacy files mode still populates unified memory graph & invalidates dependents.
  remember(taskId, { key: "alpha", text: "count is 136", scope: "long", origin: "person", visibility: "global", sourceRef: "row:1" });
  const n1 = longNote("alpha")!;
  expect(listMemoryRevisions(memoryObjectId("note", n1.id))).toHaveLength(1);

  const reportRef = versionRef(memoryObjectId("artifact", "summary-1"), 1);
  // Passing a metadata noteDigest from SessionRead must still bind the authoritative content digest cleanly.
  const bound = bindResultDependencies(reportRef, "global", [
    { kind: "note", id: n1.id, version: String(n1.version), noteDigest: "legacy-metadata-array-hash" },
  ]);
  expect(bound).toBe(1);
  expect(verifyResultDependencies(reportRef).ok).toBe(true);

  // Cutover to SQLite authority and verify audit report.
  setLongNoteBackend("sqlite");
  const audit = auditMemoryAuthority();
  expect(audit.longNoteBackend).toBe("sqlite");
  expect(audit.legacyNotesInSync).toBe(true);
  expect(audit.objects).toBeGreaterThanOrEqual(1);

  // Correcting the note synchronously invalidates the dependent report.
  correctMemory(n1.id, "count is 141", actor);
  expect(verifyResultDependencies(reportRef)).toMatchObject({ ok: false, status: "stale" });

  // Wiki page citing the note automatically creates a `cites` edge that becomes stale on note update/recall-off.
  const wikiWrite = writePage({
    kind: "topics",
    title: "Alpha Metric",
    body: "Alpha count is 141.",
    scope: "global",
    sources: [{ kind: "note", id: n1.id, version: "2" }],
    origin: "person",
  });
  expect(wikiWrite.problem).toBeNull();
  const wikiRef = versionRef(memoryObjectId("wiki", wikiWrite.page!.id), wikiWrite.page!.version);
  expect(verifyDependencyChain(wikiRef).ok).toBe(true);

  controlMemory(n1.id, { recall: false }, actor);
  expect(verifyDependencyChain(wikiRef)).toMatchObject({ ok: false, status: "blocked" });
  expect(sessionReadProblem({ kind: "note", id: n1.id, version: "2" })).toBeTruthy();

  // Workspace revision publish & revoke propagate to unified memory graph.
  const ws1 = publishRevision({ rootId: taskId, domain: "work", ref: "draft.csv", body: "a,b\n1,2\n" });
  const wsDep = versionRef(memoryObjectId("artifact", "chart-1"), 1);
  recordMemoryDependency({
    resultRef: wsDep,
    relation: "derived_from",
    sourceRef: versionRef(memoryObjectId("workspace", `${taskId}:work:draft.csv`), ws1.version),
    scope: `workspace:${taskId}`,
  });
  expect(verifyDependencyChain(wsDep).ok).toBe(true);
  revokeRevision({ rootId: taskId, domain: "work", ref: "draft.csv", reason: "withdrawn" });
  expect(verifyDependencyChain(wsDep)).toMatchObject({ ok: false, status: "blocked" });

  // Permanent forget blocks even pinned Wiki/note dependents.
  const pinnedRef = versionRef(memoryObjectId("artifact", "historical-snapshot"), 1);
  recordMemoryDependency({
    resultRef: pinnedRef,
    relation: "cites",
    sourceRef: versionRef(memoryObjectId("note", n1.id), 2),
    scope: "global",
    mode: "pinned",
  });
  const target = { kind: "note" as const, id: n1.id };
  permanentForget({ target, confirm: true, digest: previewForget(target).digest }, actor);
  expect(verifyDependencyChain(pinnedRef)).toMatchObject({ ok: false, status: "blocked" });
  deleteWikiPage(wikiWrite.page!.id);
});

test("fail-closed unverifiable ledger, scope-move invalidation, recall=false retention, wiki revert & workspace forget", () => {
  // 1. Unregistered source in memory_object must fail closed as `unverifiable`.
  const ghostDep = versionRef(memoryObjectId("artifact", "ghost-report"), 1);
  recordMemoryDependency({
    resultRef: ghostDep,
    relation: "derived_from",
    sourceRef: versionRef(memoryObjectId("source", "never-registered"), 1),
    scope: "global",
  });
  expect(verifyDependencyChain(ghostDep)).toMatchObject({ ok: false, status: "unverifiable" });

  // 2. Scope move (global -> project) drops old scope head and invalidates dependents; editing a recall=false note stays withdrawn.
  remember(taskId, { key: "scoped-note", text: "v1 body", scope: "long", origin: "person", visibility: "global", sourceRef: "row:2" });
  const sn = longNote("scoped-note")!;
  const scopedDep = versionRef(memoryObjectId("artifact", "scoped-out"), 1);
  bindResultDependencies(scopedDep, "global", [{ kind: "note", id: sn.id, version: String(sn.version) }]);
  expect(verifyDependencyChain(scopedDep).ok).toBe(true);

  controlMemory(sn.id, { visibility: "project" }, actor);
  expect(verifyDependencyChain(scopedDep)).toMatchObject({ ok: false, status: "stale" });

  controlMemory(sn.id, { recall: false }, actor);
  correctMemory(sn.id, "v3 edited while recall is off", actor);
  expect(resolveEffectiveMemory(memoryObjectId("note", sn.id), { scopeChain: ["global", `project:${longNote("scoped-note")!.project}`] })).toBeNull();

  // 3. Wiki revert syncs the new revision into memory_revision.
  const w1 = writePage({ kind: "topics", title: "Revert Topic", body: "body v1", scope: "global", sources: [{ kind: "person", id: "local", version: "" }], origin: "person" });
  expect(w1.problem).toBeNull();
  const w2 = writePage({ kind: "topics", title: "Revert Topic", body: "body v2", scope: "global", sources: [{ kind: "person", id: "local", version: "" }], origin: "person" });
  expect(w2.problem).toBeNull();
  const reverted = revertWikiPage(w1.page!.id, 1);
  expect(reverted?.version).toBe(3);
  expect(listMemoryRevisions(memoryObjectId("wiki", w1.page!.id)).map((r) => r.version)).toEqual([1, 2, 3]);

  // 4. forgetWorkspaces synchronously blocks even pinned workspace dependencies.
  const ws = publishRevision({ rootId: taskId, domain: "work", ref: "erase.csv", body: "x\n1\n" });
  const pinnedWsDep = versionRef(memoryObjectId("artifact", "ws-pinned"), 1);
  recordMemoryDependency({
    resultRef: pinnedWsDep,
    relation: "cites",
    sourceRef: versionRef(memoryObjectId("workspace", `${taskId}:work:erase.csv`), ws.version),
    scope: `workspace:${taskId}`,
    mode: "pinned",
  });
  expect(verifyDependencyChain(pinnedWsDep).ok).toBe(true);
  forgetWorkspaces([taskId]);
  expect(verifyDependencyChain(pinnedWsDep)).toMatchObject({ ok: false, status: "blocked" });

  // 5. Non-expiring scoped overlay with inheritsScope must preserve parent scope head.
  const baseObj = publishMemoryRevision({ id: "shared-rule", kind: "note", retention: "long", scope: "global", digest: digestContent("global-v1") });
  expect(baseObj.ok).toBe(true);
  const childOverlay = publishMemoryRevision({
    id: "shared-rule",
    kind: "note",
    retention: "long",
    scope: "project:p2",
    inheritsScope: "global",
    digest: digestContent("p2-override"),
  });
  expect(childOverlay.ok).toBe(true);
  expect(resolveEffectiveMemory(memoryObjectId("note", "shared-rule"), { scopeChain: ["global"] })?.revision.digest).toBe(digestContent("global-v1"));
  expect(resolveEffectiveMemory(memoryObjectId("note", "shared-rule"), { scopeChain: ["project:p2", "global"] })?.revision.digest).toBe(digestContent("p2-override"));
});
