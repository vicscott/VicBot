import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { digestFor, observe, recordObservation } from "../src/consistency";
import { linkDeliveredAnswer } from "../src/delivery-check";
import { wikiMaintenanceTick, wikiMaintenanceConflicts } from '../src/wiki-maintenance-scheduler';
import { resetFlags, setFlag } from "../src/flags";
import { listProposals, pendingProposalDetail, reviewProposal } from "../src/knowledge/proposals";
import { knowledgeQuery, knowledgeEvidence } from '../src/knowledge/graph';
import { grantForTask } from '../src/context/scope';
import { readablePages, drainWikiQueue, listPages, readPage, wikiDir, writePage } from "../src/wiki";
import { queueWikiFromReport } from "../src/wiki-triggers";
import { runWikiMaintenance } from "../src/wiki-maintenance";
import { checkWikiPage, checkWikiSource } from "../src/wiki-sources";
import type { Task } from "../src/types";

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-wiki-maintenance-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  setFlag("wiki.write", true);
});

afterEach(() => {
  resetFlags();
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

const BASE_RESULT =
  "A 用 mean-centering，B 用 z-score：两者的标准化口径不同，因此同一批数据的两份结论不能直接比较。" +
  "先对齐口径，再在同一批次里重跑。C 的样本标签还没有对齐，所以 C 没有重跑。";

function task(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "t1",
    title: "标准化口径复核",
    goal: "g",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "done",
    statusReason: null,
    rootId: "t1",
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
    meta: { project: "Alpha", projectLabel: "Alpha" },
    budget: { toolCalls: 5, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: BASE_RESULT,
    createdAt: now,
    updatedAt: now,
    ...over,
  } as Task;
}

/** `Store.putTask` stamps the current time; these tests need a readable, exact source version. */
function putTaskAt(taskValue: Task, at: number): Task {
  const stored = db().putTask(taskValue);
  stored.updatedAt = at;
  db().db.query("UPDATE tasks SET updated_at = ?, data = ? WHERE id = ?").run(at, JSON.stringify(stored), stored.id);
  return stored;
}

function setTaskAt(id: string, at: number): Task {
  const taskValue = db().task(id)!;
  taskValue.updatedAt = at;
  db().db.query("UPDATE tasks SET updated_at = ?, data = ? WHERE id = ?").run(at, JSON.stringify(taskValue), id);
  return taskValue;
}

function maintenanceTask(over: Partial<Task> = {}): Task {
  return task({
    id: "t_maintenance",
    rootId: "t_maintenance",
    role: "build",
    status: "working",
    meta: { knowledgeMaintenance: "1", actorScope: "full", project: "Alpha", projectLabel: "Alpha" },
    ...over,
  });
}

function alphaPage(sourceId: string, version: string, body = "The Alpha protocol uses matched sampling; this page was written from an accepted outcome.") {
  return writePage({
    kind: "topics",
    title: "Alpha protocol",
    body,
    scope: "proj:Alpha",
    project: "Alpha",
    sources: [{ id: sourceId, kind: "task", version }],
    origin: "task-done",
    now: 1_000,
  });
}

test("a moved source is reported deterministically, filed once for review, and never published by the pass", () => {
  const source = putTaskAt(task({ id: "t_source", title: "Alpha protocol" }), 1_000);
  const written = alphaPage(source.id, "1000");
  db().putTask(maintenanceTask());
  const slug = written.page!.slug;

  const before = checkWikiPage(readPage("topics", slug)!);
  expect(before.status).toBe("current");
  expect(before.sources[0]).toMatchObject({ state: "current", citedVersion: "1000", currentVersion: "1000" });

  setTaskAt(source.id, 2_000);
  const changed = checkWikiPage(readPage("topics", slug)!);
  expect(changed.status).toBe("stale");
  expect(changed.sources[0]).toMatchObject({ state: "stale", citedVersion: "1000", currentVersion: "2000" });

  const first = runWikiMaintenance({ taskId: "t_maintenance", now: 3_000 });
  expect(first.ok).toBe(true);
  expect(first.scanned).toBe(1);
  expect(first.stale).toBe(1);
  expect(first.proposed).toBe(1);
  expect(first.published).toBe(0);
  expect(readPage("topics", slug)!.version).toBe(1);

  const pending = listProposals({ status: "pending" });
  expect(pending).toHaveLength(1);
  expect(pending[0]!.maintenance).toMatchObject({ reason: "source-advanced", pageId: "wiki:topics:alpha-alpha-protocol" });
  const detail = pendingProposalDetail(pending[0]!.id)!;
  expect(detail.maintenance?.reason).toBe("source-advanced");
  expect(detail.expectedVersion).toBe(1);
  expect(detail.text).toContain("matched sampling");
  expect(detail.maintenance?.sources[0]).toMatchObject({ citedVersion: "1000", currentVersion: "2000", state: "stale" });

  const second = runWikiMaintenance({ taskId: "t_maintenance", now: 4_000 });
  expect(second.proposed).toBe(0);
  expect(second.duplicates).toBe(1);
  expect(listProposals({ status: "pending" })).toHaveLength(1);

  // The only path that writes the page is the person's review, and it applies the refreshed version.
  reviewProposal(pending[0]!.id, "accept", { device: "test", scope: "full" });
  const after = readPage("topics", slug)!;
  expect(after.version).toBe(2);
  expect(after.sources[0]!.version).toBe("2000");
});

test("a pending suggestion is refreshed when the source moves again, and a truly stale version is refused", () => {
  const source = putTaskAt(task({ id: "t_source", title: "Alpha protocol" }), 1_000);
  const written = alphaPage(source.id, "1000");
  db().putTask(maintenanceTask());

  setTaskAt(source.id, 2_000);
  const first = runWikiMaintenance({ taskId: "t_maintenance", now: 3_000 });
  expect(first.proposed).toBe(1);
  const proposalId = listProposals({ status: "pending" })[0]!.id;

  setTaskAt(source.id, 3_000);
  const refreshed = runWikiMaintenance({ taskId: "t_maintenance", now: 4_000 });
  expect(refreshed.refreshed).toBe(1);
  expect(refreshed.proposed).toBe(0);
  expect(listProposals({ status: "pending" })).toHaveLength(1);
  const currentId = listProposals({status:'pending'})[0]!.id;
  expect(currentId).not.toBe(proposalId);
  expect(() => reviewProposal(proposalId,'accept',{device:'test',scope:'full'})).toThrow();
  expect(pendingProposalDetail(currentId)!.maintenance?.sources[0]).toMatchObject({ currentVersion: "3000" });
  // A repeated scan of the same refreshed state is a duplicate, not another refresh.
  const settled = runWikiMaintenance({ taskId: "t_maintenance", now: 4_500 });
  expect(settled.refreshed).toBe(0);
  expect(settled.duplicates).toBe(1);

  // The source moves once more after the proposal was filed. The version check refuses rather than
  // writing a page that claims to have read the newest record.
  setTaskAt(source.id, 4_000);
  expect(() => reviewProposal(currentId, "accept", { device: "test", scope: "full" })).toThrow(/source this proposal cites changed/);
  expect(readPage("topics", written.page!.slug)!.version).toBe(1);

  const again = runWikiMaintenance({ taskId: "t_maintenance", now: 5_000 });
  expect(again.refreshed).toBe(1);
  reviewProposal(listProposals({status:'pending'})[0]!.id, "accept", { device: "test", scope: "full" });
  const after = readPage("topics", written.page!.slug)!;
  expect(after.version).toBe(2);
  expect(after.sources[0]!.version).toBe("4000");
});

test('background maintenance rotates beyond the first window and stops after task revocation',()=>{
  const previous = process.env.VICBOT_WIKI_AUTO_MAINTENANCE;
  try {
    delete process.env.VICBOT_WIKI_AUTO_MAINTENANCE;
    db().putTask(maintenanceTask());
    const source = putTaskAt(task({id:'t_source',title:'Alpha protocol'}),1000);
    for(let n=0;n<21;n++) expect(writePage({kind:'topics',title:`Alpha ${String(n).padStart(2,'0')}`,body:'Confirmed project record.',
      project:'Alpha',scope:'proj:Alpha',origin:'person',sources:[{kind:'task',id:n===0?'missing':source.id,version:n===20?'900':'1000'}]}).page).toBeTruthy();
    expect(wikiMaintenanceTick()).toBeNull();
    process.env.VICBOT_WIKI_AUTO_MAINTENANCE='1';
    expect(wikiMaintenanceTick()).toMatchObject({scanned:20,remaining:1,conflicts:1});
    expect(wikiMaintenanceConflicts()).toHaveLength(1);
    expect(wikiMaintenanceTick()).toMatchObject({scanned:1,proposed:1,published:0});
    const id = listProposals({status:'pending'})[0]!.id;
    db().putTask(maintenanceTask({status:'cancelled'}));
    expect(wikiMaintenanceTick()).toBeNull();
    expect(wikiMaintenanceConflicts()).toEqual([]);
    expect(()=>reviewProposal(id,'accept',{device:'test',scope:'full'})).toThrow(/authorized/);
  } finally {
    if (previous === undefined) delete process.env.VICBOT_WIKI_AUTO_MAINTENANCE;
    else process.env.VICBOT_WIKI_AUTO_MAINTENANCE=previous;
  }
});

test("a same-version hand edit is still a conflict at review", () => {
  const source = putTaskAt(task({ id: "t_source", title: "Alpha protocol" }), 1_000);
  const written = alphaPage(source.id, "1000");
  db().putTask(maintenanceTask());
  setTaskAt(source.id, 2_000);
  runWikiMaintenance({ taskId: "t_maintenance" });
  const proposalId = listProposals({ status: "pending" })[0]!.id;

  // A text editor that leaves the front matter's version alone must not be mistaken for the version
  // the proposal was built from.
  const path = join(wikiDir(), "topics", written.page!.slug + ".md");
  writeFileSync(path, readFileSync(path, "utf8").replace("matched sampling", "matched sampling, edited by hand"));
  expect(() => reviewProposal(proposalId, "accept", { device: "test", scope: "full" })).toThrow(/text changed/);
  expect(readPage("topics", written.page!.slug)!.body).toContain("edited by hand");
});

test("a missing source is a conflict, not a stale page that maintenance can repair", () => {
  const written = alphaPage("t_gone", "1");
  db().putTask(maintenanceTask());

  const check = checkWikiPage(readPage("topics", written.page!.slug)!);
  expect(check.status).toBe("conflict");
  expect(check.conflicts.join("\n")).toContain("no longer exists");
  expect(checkWikiSource({ kind: "task", id: "t_gone", version: "1" }).state).toBe("missing");

  const report = runWikiMaintenance({ taskId: "t_maintenance" });
  expect(report.ok).toBe(true);
  expect(report.conflicts).toBe(1);
  expect(report.proposed).toBe(0);
  expect(report.pages[0]!.reasons.join("\n")).toContain("no longer exists");
  expect(listProposals({ status: "pending" })).toHaveLength(0);
});

test("maintenance obeys the knowledge grant, page scope and wiki.write", () => {
  const alphaSource = putTaskAt(task({ id: "t_alpha_source", title: "Alpha protocol" }), 1_000);
  const betaSource = putTaskAt(task({ id: "t_beta_source", title: "Beta protocol", meta: { project: "Beta", projectLabel: "Beta" } }), 1_000);
  alphaPage(alphaSource.id, "1000");
  writePage({
    kind: "topics",
    title: "Beta protocol",
    body: "The Beta protocol is outside this maintenance task's grant.",
    scope: "proj:Beta",
    project: "Beta",
    sources: [{ id: betaSource.id, kind: "task", version: "1000" }],
    origin: "task-done",
  });
  setTaskAt(alphaSource.id, 2_000);
  db().putTask(maintenanceTask());
  db().putTask(task({ id: "t_plain_coder", rootId: "t_plain_coder", role: "build", status: "working", meta: { project: "Alpha" } }));

  expect(runWikiMaintenance({ taskId: "t_missing" }).ok).toBe(false);
  const notKnowledge = runWikiMaintenance({ taskId: "t_plain_coder" });
  expect(notKnowledge.ok).toBe(false);
  expect(notKnowledge.reason).toContain("organized knowledge");

  const report = runWikiMaintenance({ taskId: "t_maintenance" });
  expect(report.ok).toBe(true);
  expect(report.outOfScope).toBe(1);
  expect(report.scanned).toBe(1);
  expect(report.proposed).toBe(1);
  expect(listProposals({ status: "pending" })).toHaveLength(1);

  setFlag("wiki.write", false);
  const off = runWikiMaintenance({ taskId: "t_maintenance" });
  expect(off.ok).toBe(false);
  expect(off.reason).toContain("wiki.write");
  expect(off.proposed).toBe(0);
});

/** A done task with a delivered report and the consistency check the trigger path requires. */
function checkedReport(over: Partial<Task> = {}): { report: Task; answer: string; threadId: number } {
  const report = task(over);
  const answer = "主分析样本量 n=44。" + report.result!;
  report.result = answer;
  db().putTask(report);
  const digest = digestFor({
    ask: "主分析样本量是多少？",
    decisions: [{ subject: "主分析样本量", state: "current", value: "44" }],
    pages: [],
  });
  recordObservation({ taskId: report.id, runId: "r1", traceId: null, digest, observation: observe(answer, digest), answer });
  const row = db().addThread({ author: "host", kind: "report", text: answer, taskId: report.id, cardId: null, pointer: null, delivery: "sent" });
  linkDeliveredAnswer({ threadId: row.id, taskId: report.id, answer });
  return { report, answer, threadId: row.id };
}

function deliverSecondReport(taskValue: Task, answer: string, runId: string, value: string): number {
  const digest = digestFor({
    ask: "主分析样本量是多少？",
    decisions: [{ subject: "主分析样本量", state: "current", value }],
    pages: [],
  });
  recordObservation({ taskId: taskValue.id, runId, traceId: null, digest, observation: observe(answer, digest), answer });
  const row = db().addThread({ author: "host", kind: "report", text: answer, taskId: taskValue.id, cardId: null, pointer: null, delivery: "sent" });
  linkDeliveredAnswer({ threadId: row.id, taskId: taskValue.id, answer });
  return row.id;
}

test('a checked first delivery becomes one reviewable project draft and an unchecked replacement retires it', () => {
  const {report, threadId} = checkedReport({meta:{project:'Alpha',actorScope:'full'}});
  const owner = db().putTask(maintenanceTask());
  const pass = () => runWikiMaintenance({taskId:owner.id});
  expect(pass()).toMatchObject({proposed:1,published:0});
  expect(pass().duplicates).toBe(1);
  const [draft] = listProposals({status:'pending'});
  expect(pendingProposalDetail(draft!.id)?.maintenance).toMatchObject({pageVersion:0,reportThreadId:threadId});
  expect(listPages()).toHaveLength(0);
  reviewProposal(draft!.id,'accept',{scope:'full',device:'test'});
  const grant = grantForTask(owner);
  expect(readablePages(grant)[0]?.body).toContain('n=44');
  const nodes = knowledgeQuery({query:report.title, grant, includeStarts:true}).starts;
  const wikiEvidence = () => nodes.flatMap(p => knowledgeEvidence('node',p.node.id,grant)).filter(e => e.sourceKind === 'wiki');
  expect(wikiEvidence().length).toBeGreaterThan(0);
  db().addThread({author:'host',kind:'report',text:'unchecked revision',taskId:report.id,cardId:null,pointer:null,delivery:'sent'});
  expect(readablePages(grant)).toHaveLength(0);
  expect(readablePages(grant,true)[0]?.superseded).toBe(true);
  expect(wikiEvidence()).toEqual([]);
  expect(pass().proposed).toBe(0);
});

test('a newer report invalidates a pending approval even before a task version changes', () => {
  const {report} = checkedReport({meta:{project:'Alpha',actorScope:'full'}});
  const owner = db().putTask(maintenanceTask());
  expect(runWikiMaintenance({taskId:owner.id}).proposed).toBe(1);
  const [draft] = listProposals({status:'pending'});
  db().addThread({author:'host',kind:'report',text:'replacement',taskId:report.id,cardId:null,pointer:null,delivery:'sent'});
  expect(() => reviewProposal(draft!.id,'accept',{scope:'full',device:'test'})).toThrow('report changed');
  expect(listPages()).toHaveLength(0);
});

test('report scan progresses past restricted tasks and excludes other projects', () => {
  checkedReport({meta:{project:'Alpha',actorScope:'full'}});
  checkedReport({id:'b',rootId:'b',meta:{project:'Alpha',actorScope:'notify'}});
  checkedReport({id:'c',rootId:'c',meta:{project:'Beta',actorScope:'full'}});
  const owner = db().putTask(maintenanceTask());
  const first = runWikiMaintenance({taskId:owner.id,limit:1});
  expect(first.proposed).toBe(0);
  expect(first.nextBeforeReport).toBeGreaterThan(0);
  expect(runWikiMaintenance({taskId:owner.id,limit:1,beforeReport:first.nextBeforeReport}).proposed).toBe(1);
  expect(listProposals().map(p=>p.project)).toEqual(['Alpha']);
});

test("a newer delivered report becomes a reviewable page update drawn from the actual trigger checks", () => {
  const at = 1_700_000_000_000;
  const first = checkedReport({ id: "t_report", title: "Alpha protocol", updatedAt: at });
  expect(queueWikiFromReport(first.report, first.answer, at).enqueued).not.toBeNull();
  expect(drainWikiQueue().applied).toBe(1);
  const page = listPages()[0]!;
  db().putTask(maintenanceTask());

  const secondAnswer = "主分析样本量 n=46。" + BASE_RESULT;
  const updated = setTaskAt(first.report.id, first.report.updatedAt + 1_000);
  updated.result = secondAnswer;
  db().db.query("UPDATE tasks SET data = ? WHERE id = ?").run(JSON.stringify(updated), updated.id);
  const secondThread = deliverSecondReport(updated, secondAnswer, "r2", "46");

  const report = runWikiMaintenance({ taskId: "t_maintenance", now: at + 2_000 });
  expect(report.ok).toBe(true);
  expect(report.stale).toBe(1);
  expect(report.proposed).toBe(1);
  expect(readPage("topics", page.slug)!.body).toContain("n=44");

  const pending = listProposals({ status: "pending" });
  expect(pending).toHaveLength(1);
  expect(pending[0]!.maintenance).toMatchObject({ reason: "report-advanced", pageId: "wiki:topics:alpha-alpha-protocol" });
  const detail = pendingProposalDetail(pending[0]!.id)!;
  expect(detail.maintenance?.reason).toBe("report-advanced");
  expect(detail.maintenance?.reportThreadId).toBe(secondThread);
  expect(detail.text).toContain("n=46");

  reviewProposal(pending[0]!.id, "accept", { device: "test", scope: "full" });
  const after = readPage("topics", page.slug)!;
  expect(after.version).toBe(page.version + 1);
  expect(after.body).toContain("n=46");
});

test("a newer report that contradicts the record is a conflict, not an update suggestion", () => {
  const at = 1_700_000_000_000;
  const first = checkedReport({ id: "t_report_conflict", title: "Alpha protocol", updatedAt: at });
  expect(queueWikiFromReport(first.report, first.answer, at).enqueued).not.toBeNull();
  expect(drainWikiQueue().applied).toBe(1);
  db().putTask(maintenanceTask());

  const conflicting = "主分析样本量 n=50。" + BASE_RESULT;
  const updated = setTaskAt(first.report.id, first.report.updatedAt + 1_000);
  updated.result = conflicting;
  db().db.query("UPDATE tasks SET data = ? WHERE id = ?").run(JSON.stringify(updated), updated.id);
  deliverSecondReport(updated, conflicting, "r2", "46");

  const report = runWikiMaintenance({ taskId: "t_maintenance", now: at + 2_000 });
  expect(report.ok).toBe(true);
  expect(report.conflicts).toBe(1);
  expect(report.proposed).toBe(0);
  expect(report.pages[0]!.reasons.join("\n")).toContain("conflicts with the record");
  expect(listProposals({ status: "pending" })).toHaveLength(0);
  expect(listPages()[0]!.body).toContain("n=44");
});
