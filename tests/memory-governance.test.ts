import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTICLE_DIR, SESSION_DIR } from "../src/config";
import { buildBundle } from "../src/context/bundle";
import { grantForContext } from "../src/context/scope";
import { runningMemoryCurrent, strictResume } from "../src/engine/session";
import { bundleReads, captureToolRead, recordSessionReads, sessionReadState, withSessionReadCapture } from "../src/governance/read-ledger";
import { rebuildDerivedKnowledge } from "../src/governance/rebuild";
import { workspaceForRun } from '../src/workspace';
import { permanentForget, previewForget } from "../src/governance/forget";
import { ensureNode } from "../src/kg";
import { addKnowledgeEvidence, knowledgeNode, memoryEpoch, putKnowledgeNode } from "../src/knowledge/graph";
import { retrieve } from "../src/knowledge/retrieve";
import { saveSource } from "../src/library";
import { storeArticleContent } from "../src/article-store";
import { personalScope } from "../src/recent-topic";
import { Store, db, newId, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory, longNotes, memoryDir, remember } from "../src/wake/memory";
import { drainWikiQueue, enqueueWikiJob, listPages, readPage, readablePages, writePage } from "../src/wiki";
import type { Installed } from "../src/harness/registry";
import type { Task } from "../src/types";

let home = "";
const ORIGINAL = { VICBOT_HOME: process.env.VICBOT_HOME, VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR };

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-governance-"));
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

function task(over: Partial<Task> & { id: string }): Task {
  const now = Date.now();
  return {
    title: over.id,
    goal: "goal",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "working",
    statusReason: null,
    rootId: over.id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 5, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  } as Task;
}

const cursorHarness = { manifest: { id: "pi", capabilities: { resume: "cursor" } } } as unknown as Installed;

function note(key: string, text: string, origin: "person" | "model" = "person", taskId = "t1", visibility: "project" | "global" = "project") {
  remember(taskId, { key, subject: key, text, scope: "long", visibility, area: "research", origin });
  return longNotes().find((item) => item.key === key)!;
}

function liveSession(t: Task, reads: ReturnType<typeof bundleReads>) {
  const plan = strictResume(t, cursorHarness, true);
  const session = db().putSession({ ...plan.session, nativeId: "native-1", state: "live" });
  recordSessionReads(session, reads);
  return session;
}

test('a resumed run records just the references it was given, including repeated references and tools',async()=>{
  const t=task({id:'t_reads'});
  db().putTask(t);
  const old={kind:'message' as const,id:'4',version:'3'};
  const fresh={kind:'topic' as const,id:'tp_local',version:'8'};
  const tool={kind:'note' as const,id:'n_selected',version:'2'};
  const session=liveSession(t,[old]);
  const run={sessionId:session.id,readRefs:[] as ReturnType<typeof bundleReads>};
  recordSessionReads(session,[fresh],run);
  await withSessionReadCapture(session,async()=>{captureToolRead(tool);captureToolRead(tool);},run);
  const next={sessionId:session.id,readRefs:[] as ReturnType<typeof bundleReads>};
  recordSessionReads(session,[old,fresh],next);
  expect(next.readRefs).toEqual([old,fresh]);
  expect(run.readRefs).toEqual([fresh,tool]);
  expect(session.reads).toEqual([old,fresh,tool]);
  expect(()=>recordSessionReads(session,[fresh],{sessionId:'other'})).toThrow();
});

test('same-version changes to a file note invalidate the persisted read, without storing the note body',()=>{
  const t=task({id:'t1'});db().putTask(t);
  const own=note('own-key','The sample was 44.');
  const session=liveSession(t,[{kind:'note',id:own.id,version:String(own.version)}]);
  const saved=db().session(t.id,'pi')!;
  expect(saved.reads?.[0]?.noteDigest).toHaveLength(64);
  expect(JSON.stringify(saved.reads)).not.toContain('sample');
  expect(runningMemoryCurrent(t,session)).toBeTrue();
  const path=join(memoryDir(),'long','notes',`${own.id}.md`);
  writeFileSync(path,require('node:fs').readFileSync(path,'utf8').replace('sample was 44','sample was 55'));
  expect(runningMemoryCurrent(t,saved)).toBeFalse();
});

test("active execution revalidates actual reads and authority when another Talk changes memory", () => {
  const t = task({ id: "t1" });
  db().putTask(t);
  const own = note("own-key", "The sample was 44.");
  const session = liveSession(t, [{ kind: "note", id: own.id, version: String(own.version) }]);
  putKnowledgeNode({ label: "other conversation", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed" });
  expect(memoryEpoch()).toBeGreaterThan(session.memoryEpoch!);
  expect(runningMemoryCurrent(t, { ...session, readsTracked: false })).toBe(false);
  expect(runningMemoryCurrent(t, { ...session, permissionKey: "revoked" })).toBe(false);
  expect(runningMemoryCurrent({ ...t, meta: { ...t.meta, memoryBriefEpoch: String(session.memoryEpoch) } }, { ...session })).toBe(false);
  expect(runningMemoryCurrent(t, session)).toBe(true);
  note("own-key", "The sample was 53.");
  expect(runningMemoryCurrent(t, session)).toBe(false);
});

test("a session resumes when an unrelated memory changed, and names the note when its own read changed", () => {
  const t = task({ id: "t1" });
  db().putTask(t);
  const first = note("own-key", "The sample was 44.");
  const session = liveSession(t, [{ kind: "note", id: first.id, version: String(first.version) }]);
  expect(sessionReadState(session).valid).toBe(true);

  // An unrelated graph edit bumps the global revision. This session read no graph object and did not
  // read that note, so it is not the affected session.
  putKnowledgeNode({ label: "unrelated", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed" });
  expect(memoryEpoch()).toBeGreaterThan(session.memoryEpoch ?? 1);
  const resumed = strictResume(db().task("t1")!, cursorHarness, true);
  expect(resumed.kind).toBe("delta");
  expect(resumed.resume).toBe("native-1");
  expect(resumed.session.memoryEpoch).toBe(memoryEpoch());

  // Correcting the note it did read is precise: the refusal names the note and both versions.
  note("own-key", "The sample was 53.");
  const changed = strictResume(db().task("t1")!, cursorHarness, true);
  expect(changed.kind).toBe("recovery");
  expect(changed.note).toContain(first.id);
  expect(changed.note).toContain("v1 → v2");
  expect(db().session("t1", "pi")!.state).toBe("live");
});

test("a session with no recorded reads is invalidated conservatively by the global revision", () => {
  const t = task({ id: "t1" });
  db().putTask(t);
  const session = liveSession(t, []);
  expect(session.readsTracked).toBe(true);
  putKnowledgeNode({ label: "anything", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed" });
  // The new ledger is authoritative even when it is empty: no memory was read, so nothing it read changed.
  expect(strictResume(db().task("t1")!, cursorHarness, true).kind).toBe("delta");

  // A row written before the ledger existed has no trustworthy read set and keeps the old rule.
  const legacy = db().putSession({ id: "s_legacy", taskId: "t1", harness: "pi", nativeId: "native-old", cwd: "/tmp", state: "live", lostReason: null, createdAt: Date.now(), usedAt: Date.now(), grantKey: db().session("t1", "pi")!.grantKey, permissionKey: db().session("t1", "pi")!.permissionKey, memoryEpoch: 1 });
  expect(legacy.readsTracked).toBeUndefined();
  const plan = strictResume(db().task("t1")!, cursorHarness, true);
  expect(plan.kind).toBe("recovery");
  expect(plan.note).toContain("memory revision");
});

test('ordinary Talk does not acquire a dependency on unrelated catalogue entries', () => {
  const t = task({id:'t1',role:'chat',goal:'Explain Mercury precession'});
  db().putTask(t);
  note('unrelated-donors','Six donors in the cohort.');
  const bundle = buildBundle({task:t,template:pick('chat'),kind:'bundle',ask:t.goal,latestRequest:t.goal});
  expect(bundle.obtained.catalogNotes).toEqual([]);
  expect(bundle.obtained.notes).toEqual([]);
  const session = liveSession(t,bundleReads(bundle));
  note('unrelated-donors','Eight donors in the cohort.');
  expect(runningMemoryCurrent(t,session)).toBe(true);
});

test('workspace-only tasks and triage never receive personal catalogue or recall bodies', () => {
  const t = task({id:'t1',role:'explore',goal:'catalog-key',meta:{workspaceOnly:'1'}});
  db().putTask(t);
  note('catalog-key','PRIVATE-NOTE-CANARY');
  for (const role of ['explore','triage','chair','build'] as const) {
    const bundle = buildBundle({task:t,template:pick(role),kind:'bundle',ask:t.goal,latestRequest:t.goal});
    expect(bundle.obtained.catalogNotes).toEqual([]);
    expect(bundle.obtained.notes).toEqual([]);
    expect(JSON.stringify(bundle)).not.toContain('PRIVATE-NOTE-CANARY');
  }
});

test("the bundle records the note and catalogue it actually carried", () => {
  const t = task({ id: "t1" });
  db().putTask(t);
  const first = note("catalog-key", "The catalogue line.");
  const listed = note("listed-key", "A line that is listed but not recalled.");
  const bundle = buildBundle({ task: db().task("t1")!, template: pick("explore"), kind: "bundle", ask: "catalog-key", latestRequest: "catalog-key" });
  const reads = bundleReads(bundle);
  expect(reads.some((read) => read.kind === "note" && read.id === first.id && read.version === String(first.version))).toBe(true);
  expect(reads.some((read) => read.kind === "note" && read.id === listed.id && read.version === String(listed.version))).toBe(true);

  const plan = strictResume(db().task("t1")!, cursorHarness, true);
  const session = db().putSession({ ...plan.session, nativeId: "native-1", state: "live" });
  recordSessionReads(session, reads);
  expect(sessionReadState(db().session("t1", "pi")!).valid).toBe(true);

  // Correcting a note whose catalogue line this session read is precise, and names that note.
  note("listed-key", "The listed line changed.");
  const state = sessionReadState(db().session("t1", "pi")!);
  expect(state.valid).toBe(false);
  expect(state.reason).toContain(listed.id);
});

test('the 501st read prevents resuming a summary with incomplete provenance',()=>{
  const t=task({id:'overflow'});db().putTask(t);
  const n=note('origin','Single verified note', 'person',t.id);
  const s=liveSession(t,Array.from({length:501},(_,page)=>({kind:'note',id:n.id,version:String(n.version),page:page+1})));
  expect(s.reads?.[0]?.page).toBe(1);
  expect(s.reads?.[500]?.id).toBe('incomplete-read-log');
  expect(sessionReadState(s).valid).toBeFalse();
  expect(strictResume(t,cursorHarness,true).resume).toBeNull();
});

test('a graph cycle or missing parent invalidates a retrieved concept even without a version bump',()=>{
  const t=task({id:'cycle'});db().putTask(t);
  const n=note('origin','Verifiable note','person',t.id);
  const node=putKnowledgeNode({label:'Cycle check',access:{scope:personalScope('local'),ownerId:'local'},verification:'confirmed'});
  addKnowledgeEvidence({nodeId:node.id,sourceKind:'note',sourceId:n.id,sourceVersion:String(n.version)});
  const s=liveSession(t,[{kind:'concept',id:node.id,version:String(node.version)}]);
  expect(sessionReadState(s).valid).toBeTrue();
  for(const parent of ['missing-id',node.id]) {
    db().db.query('UPDATE kag_node SET derived_from=? WHERE id=?').run(JSON.stringify([parent]),node.id);
    expect(sessionReadState(s).valid).toBeFalse();
  }
});

test('library and compacted sessions recheck a nested Wiki source independently of unrelated notes',()=>{
  const t=task({id:'nested'});db().putTask(t);
  const n=note('origin','Initial finding','person',t.id,'global');
  const parent=writePage({kind:'topics',title:'Initial finding',body:'A verified finding. '.repeat(5),scope:personalScope('local'),sources:[{kind:'note',id:n.id,version:String(n.version)}],origin:'task-done'}).page!;
  const child=writePage({kind:'topics',title:'Derived finding',body:'A second verified finding. '.repeat(5),scope:parent.scope,sources:[{kind:'wiki',id:parent.id,version:String(parent.version)}],origin:'task-done'}).page!;
  const visible=()=>readablePages(grantForContext(null)).some(p=>p.id===child.id);
  const s=liveSession(t,[{kind:'wiki',id:child.id,version:String(child.version)}]);
  note('another','Other evidence','person',t.id,'global');
  expect(visible()).toBeTrue();expect(sessionReadState(s).valid).toBeTrue();
  note('origin','Updated finding','person',t.id,'global');
  expect(visible()).toBeFalse();expect(sessionReadState(s).valid).toBeFalse();
});

test("session resume blocks a derived KAG node when a nested source changes", () => {
  const t = task({ id: "t_kag_chain" });
  db().putTask(t);
  const source = note("kag-source", "Original evidence.");
  const base = putKnowledgeNode({ label: "base evidence", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ nodeId: base.id, sourceKind: "note", sourceId: source.id, sourceVersion: String(source.version) });
  const derived = putKnowledgeNode({ label: "derived conclusion", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed", derivedFrom: [base.id] });
  const session = liveSession(t, [{ kind: "knowledge-node", id: derived.id, version: String(derived.version) }]);
  expect(sessionReadState(session).valid).toBe(true);
  note("kag-source", "Corrected evidence.");
  const state = sessionReadState(session);
  expect(state.valid).toBe(false);
  expect(state.reason).toContain("knowledge");
});

test("session resume checks current Wiki sources even when the page version did not move", () => {
  const t = task({ id: "t_wiki_chain" });
  db().putTask(t);
  const source = note("wiki-source", "Original page evidence.");
  const page = writePage({ kind: "topics", title: "Source backed", body: "A sourced synthesis. ".repeat(4), scope: personalScope("local"), sources: [{ kind: "note", id: source.id, version: String(source.version) }], origin: "task-done" }).page!;
  const session = liveSession(t, [{ kind: "wiki", id: page.id, version: String(page.version) }]);
  expect(sessionReadState(session).valid).toBe(true);
  note("wiki-source", "Revised source evidence.");
  const state = sessionReadState(session);
  expect(state.valid).toBe(false);
  expect(state.reason).toContain("wiki page");
});

test("direct knowledge-query reads are captured while a session runs", async () => {
  const t = task({ id: "t1" });
  db().putTask(t);
  const first = note("query-key", "A distinctive query-only fact.", "person", "t1", "global");
  const plan = strictResume(t, cursorHarness, true);
  const session = db().putSession({ ...plan.session, nativeId: "native-1", state: "live" });
  const grant = grantForContext("t1");
  const hits = await withSessionReadCapture(session, async () => retrieve("query-key", "topic", grant, { limit: 5 }));
  expect(hits.hits.some((hit) => hit.kind === "note" && hit.ref === first.id)).toBe(true);
  expect(db().session("t1", "pi")!.reads?.some((read) => read.kind === "note" && read.id === first.id)).toBe(true);
});

test("permanent forget removes the note, its derived graph and wiki copy, its sessions and its tombstone stops regeneration", () => {
  const t = task({ id: "t1", meta: { memorySources: "the old words", memoryBriefEpoch: "1" } });
  db().putTask(t);
  const first = note("forget-key", "The permanently forgotten sentence.");
  const node = putKnowledgeNode({ label: "Forget target", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ nodeId: node.id, sourceKind: "note", sourceId: first.id });
  const page = writePage({ kind: "topics", title: "Forget target", body: "The permanently forgotten sentence. ".repeat(4), scope: personalScope("local"), sources: [{ kind: "note", id: first.id, version: String(first.version) }], origin: "task-done" });
  expect(page.page).not.toBeNull();
  const session = liveSession(t, [{ kind: "note", id: first.id, version: String(first.version) }]);
  const nativeDir = join(SESSION_DIR, "pi", "t1");
  mkdirSync(nativeDir, { recursive: true });
  writeFileSync(join(nativeDir, "native.jsonl"), "secret transcript");
  // Answer snapshots are a presentation cache; a minimal table is enough to prove they are dropped.
  db().db.exec("CREATE TABLE answer_snapshot (id TEXT PRIMARY KEY); CREATE TABLE answer_selection (key TEXT PRIMARY KEY); INSERT INTO answer_snapshot VALUES ('a'); INSERT INTO answer_selection VALUES ('b');");
  const notePath = join(memoryDir(), "long", "notes", `${first.id}.md`);

  const plan = previewForget({ kind: "note", id: first.id });
  expect(plan.notes.map((item) => item.id)).toEqual([first.id]);
  const indexed = db().db.query("SELECT DISTINCT node_id FROM kag_evidence WHERE source_kind = 'note' AND source_id = ? AND node_id IS NOT NULL").all(first.id) as {node_id: string}[];
  expect(indexed.length).toBeGreaterThanOrEqual(2);
  expect(indexed.some(entry => entry.node_id === node.id)).toBe(true);
  expect(plan.knowledge.filter(item => item.object === "node").map(item => item.id).sort()).toEqual(indexed.map(entry => entry.node_id).sort());
  expect(plan.wiki.map((item) => item.id)).toEqual([page.page!.id]);
  expect(plan.sessions.map((item) => item.id)).toEqual([session.id]);
  expect(plan.external.join(" ")).toContain("model provider");
  // A preview names the scope without touching it.
  expect(existsSync(notePath)).toBe(true);
  expect(longNotes()).toHaveLength(1);
  expect(knowledgeNode(node.id, grantForContext(null))).not.toBeNull();
  expect(listPages()).toHaveLength(1);
  expect(db().session("t1", "pi")!.state).toBe("live");

  expect(() => permanentForget({ target: { kind: "note", id: first.id }, digest: "wrong", confirm: true }, { device: "test", scope: "full" })).toThrow("scope changed");
  const report = permanentForget({ target: { kind: "note", id: first.id }, digest: plan.digest, confirm: true }, { device: "test", scope: "full" });
  expect(report.removed.notes).toBe(1);
  expect(report.removed.knowledge).toBe(plan.knowledge.length);
  for (const entry of indexed) expect(db().db.query("SELECT 1 FROM kag_node WHERE id = ?").get(entry.node_id)).toBeNull();
  expect(report.removed.wiki).toBe(1);
  expect(report.removed.sessions).toBe(1);
  expect(report.caches.answerSnapshots).toBe(1);
  expect(report.caches.answerSelections).toBe(1);
  expect(report.errors).toEqual([]);

  expect(existsSync(notePath)).toBe(false);
  expect(longNotes()).toHaveLength(0);
  expect(knowledgeNode(node.id, grantForContext(null))).toBeNull();
  expect(listPages()).toHaveLength(0);
  expect(db().session("t1", "pi")!.state).toBe("lost");
  expect(db().session("t1", "pi")!.nativeId).toBeNull();
  expect(existsSync(nativeDir)).toBe(false);
  expect(db().db.query("SELECT COUNT(*) AS n FROM answer_snapshot").get()).toEqual({ n: 0 });
  expect(db().task("t1")!.meta.memorySources).toBeUndefined();
  expect(rebuildDerivedKnowledge().notes).toBe(0);

  // Automatic regeneration is refused; the person may deliberately remember it again.
  expect(remember("t1", { key: "forget-key", subject: "forget-key", text: "The permanently forgotten sentence.", scope: "long", visibility: "project", area: "research", origin: "model" })).toBe("");
  expect(longNotes()).toHaveLength(0);
  remember("t1", { key: "forget-key", subject: "forget-key", text: "The permanently forgotten sentence.", scope: "long", visibility: "project", area: "research", origin: "person" });
  expect(longNotes()).toHaveLength(1);
  const generated = writePage({ kind: "topics", title: "Old source", body: "A generated page about the forgotten object. ".repeat(4), scope: personalScope("local"), sources: [{ kind: "note", id: first.id, version: "1" }], origin: "task-done" });
  expect(generated.page).toBeNull();
  expect(generated.problem).toContain("permanently forgotten");
});

test("permanent forget of a saved source removes the local article copy, graph support and wiki page", () => {
  const t = task({ id: "t1" });
  db().putTask(t);
  const saved = saveSource({ url: "https://example.org/forgotten-paper", title: "A forgotten paper", note: "local note", origin: "manual" });
  const content = storeArticleContent(saved.item.id, "full article text", "<p>full article text</p>", saved.item.url);
  const articlePath = join(ARTICLE_DIR, saved.item.id);
  expect(existsSync(articlePath)).toBe(true);
  const node = putKnowledgeNode({ label: "A forgotten paper", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ nodeId: node.id, sourceKind: "source", sourceId: saved.item.id });
  writePage({ kind: "papers", title: "A forgotten paper", body: "A summary supported by the saved paper. ".repeat(4), scope: personalScope("local"), sources: [{ kind: "source", id: saved.item.id, version: String(saved.item.updatedAt) }], origin: "task-done" });
  const session = liveSession(t, [{ kind: "source", id: saved.item.id, version: String(saved.item.updatedAt) }]);

  const plan = previewForget({ kind: "source", id: saved.item.id });
  const report = permanentForget({ target: { kind: "source", id: saved.item.id }, digest: plan.digest, confirm: true }, { device: "test", scope: "full" });
  expect(report.errors).toEqual([]);
  expect(db().savedSource(saved.item.id)).toBeNull();
  expect(existsSync(join(home, "articles", saved.item.id))).toBe(false);
  expect(knowledgeNode(node.id, grantForContext(null))).toBeNull();
  expect(listPages()).toHaveLength(0);
  expect(db().session("t1", "pi")!.state).toBe("lost");
  expect(session.id).toBe(plan.sessions[0]!.id);
});

test("permanent forget of a conversation removes its rows, source notes, short memory and native session", () => {
  const t = task({ id: "t9", status: "done", meta: { memorySources: "old source" } });
  db().putTask(t);
  const row = db().addThread({ author: "person", kind: "say", text: "remember the conversation secret", taskId: "t9", cardId: null, pointer: null, delivery: "sent" });
  const first = note("conversation-key", "The conversation secret.", "person", "t9");
  const node = putKnowledgeNode({ label: "Conversation secret", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed" });
  addKnowledgeEvidence({ nodeId: node.id, sourceKind: "note", sourceId: first.id });
  mkdirSync(join(memoryDir(), "short", "t9"), { recursive: true });
  writeFileSync(join(memoryDir(), "short", "t9", "facts.md"), "secret fact\n");
  expect(workspaceForRun(t,'run-forgotten').problem).toBeUndefined();
  const plan = previewForget({ kind: "conversation", id: "t9" });
  expect(plan.notes.map((item) => item.id)).toEqual([first.id]);
  const report = permanentForget({ target: { kind: "conversation", id: "t9" }, digest: plan.digest, confirm: true }, { device: "test", scope: "full" });
  expect(report.errors).toEqual([]);
  expect(db().task("t9")).toBeNull();
  expect(db().db.query('SELECT * FROM workspace_revision WHERE root_id=?').all('t9')).toHaveLength(0);
  expect(db().db.query('SELECT * FROM workspace_object').all()).toHaveLength(0);
  expect(db().threadRow(row.id)).toBeNull();
  expect(longNotes()).toHaveLength(0);
  expect(knowledgeNode(node.id, grantForContext(null))).toBeNull();
  expect(existsSync(join(memoryDir(), "short", "t9"))).toBe(false);
  expect(rebuildDerivedKnowledge().notes).toBe(0);
});

test("a rebuild leaves a hand-edited page alone, and a generated write still stops at the edit", () => {
  const first = note("edited-key", "A note that supports a page.");
  const manual = writePage({ kind: "topics", title: "Hand-written page", body: "The person's own conclusion. ".repeat(4), scope: personalScope("local"), sources: [{ kind: "note", id: first.id, version: String(first.version) }], origin: "person" });
  expect(manual.page!.edited).toBe(true);
  const before = readPage("topics", manual.page!.slug)!.body;
  rebuildDerivedKnowledge();
  expect(readPage("topics", manual.page!.slug)!.body).toBe(before);
  const generated = writePage({ kind: "topics", title: "Hand-written page", body: "A generated replacement. ".repeat(4), scope: personalScope("local"), sources: [{ kind: "note", id: first.id, version: String(first.version) }], origin: "task-done" });
  expect(generated.page).toBeNull();
  expect(generated.problem).toContain("edited by hand");
});

test("a queued wiki job from an older memory revision is skipped instead of overwriting newer memory", () => {
  enqueueWikiJob({ pageId: "wiki:topics:late", reason: "remember", payload: JSON.stringify({ kind: "topics", title: "Late page", body: "A late generated page body. ".repeat(4), sources: [{ id: "t1", kind: "task", version: "1" }], scope: "personal:local" }) });
  putKnowledgeNode({ label: "a later correction", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed" });
  const report = drainWikiQueue();
  expect(report.applied).toBe(0);
  expect(report.skipped).toBe(1);
  expect(listPages()).toHaveLength(0);
});

test("a permanently forgotten concept is not re-created by the legacy extractor", () => {
  const node = putKnowledgeNode({ label: "Retired term", access: { scope: personalScope("local"), ownerId: "local" }, verification: "confirmed" });
  const plan = previewForget({ kind: "knowledge-node", id: node.id });
  permanentForget({ target: { kind: "knowledge-node", id: node.id }, digest: plan.digest, confirm: true }, { device: "test", scope: "full" });
  expect(ensureNode("Retired term")).toBeNull();
  expect(ensureNode("Retired term")).toBeNull();
});
