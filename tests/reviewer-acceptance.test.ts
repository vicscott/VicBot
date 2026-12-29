import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { review } from "../src/activity";
import { emptyResultProblem, recordHostAcceptance } from "../src/engine/acceptance";
import { createTask } from "../src/engine/create";
import { handoffSheet } from "../src/engine/handoff-sheet";
import { settle } from "../src/engine/settle";
import { verify } from "../src/engine/verify";
import { goalOmissionForTask } from "../src/reviewer/goal-omission";
import { registerHandoffArtifacts } from "../src/reviewer/handoff-record";
import { closeDb, db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { handoff, approvedHandoff } from '../src/engine/handoff';
import { answerCard } from '../src/engine/tasks';
import { matches } from '../templates/contracts/fields';
import { reviewerV1 } from '../templates/contracts/reviewer';
import { ensureMemory } from "../src/wake/memory";
import type { Contract, Task } from "../src/types";

const ORIGINAL = { HOME: process.env.HOME, VICBOT_HOME: process.env.VICBOT_HOME, VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR };
let home = "";
let cwd = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-acceptance-"));
  cwd = mkdtempSync(join(tmpdir(), "vicbot-acceptance-work-"));
  process.env.HOME = home;
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

afterEach(() => {
  closeDb();
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

const empty = (): Contract => ({ acceptance: [], constraints: [], artifacts: [] });

function waiting(taskId: string) {
  db().transition(taskId, ["queued"], "waiting_child", {}, "handoff in flight");
}

function completeChild(childId: string, result: string): Task {
  return settle(childId, "done", "child finished", { result })!;
}

function ledger(taskId: string, action: string) {
  return db().ledgerRows(taskId, 200).filter((row) => row.action === action);
}

test('approval dispatches the exact frozen brief once and rejects changed authorization', () => {
  const task = createTask({ goal:'Run QC', route:'explore', effort:'standard', cwd, contract:empty() });
  const brief = { goal:'Run QC', done_when:'files ready', constraints:[], artifacts:['qc.py','paired.csv'], tried:[], open_questions:[] };
  handoff(task,{decision:'handoff',reason:'write files',route:'build',brief});
  const card = db().cards({taskId:task.id,open:true})[0]!;
  const pending = db().task(task.id)!;
  expect(approvedHandoff({...pending, cwd:home},card.data!)).toBeNull();
  expect(approvedHandoff({...pending, goal:'different'},card.data!)).toBeNull();
  expect(approvedHandoff(pending,card.data!)?.brief).toEqual(brief);
  answerCard(card.id,'allow',null,{device:'local',scope:'full'});
  expect(db().children(task.id).map(child=>child.contract.artifacts)).toEqual([brief.artifacts]);
  expect(db().task(task.id)?.status).toBe('waiting_child');
  expect(approvedHandoff(db().task(task.id)!,card.data!)).toBeNull();
});

test('Host guidance is scoped to the conversational and coordinating roles', () => {
  for (const role of ['chat','triage','chair'] as const) expect(pick(role).text).toContain('## Host guidance');
  for (const role of ['verify','build','explore'] as const) expect(pick(role).text).not.toContain('## Host guidance');
});

test("a heading and empty-table result is never accepted as a deliverable", async () => {
  const skeleton = [
    "## 结论",
    "",
    "| 目标 | 结果 | 证据 | 来源 |",
    "|---|---|---|---|",
    "|  |  |  |  |",
    "",
    "## 下一步",
  ].join("\n");
  expect(emptyResultProblem('## 结果\n阴性')).toBeNull();
  expect(emptyResultProblem('## 结果\n| 字段 | 结果 |\n|---|---|\n|  | 未知 |')).toBeNull();
  expect(emptyResultProblem(skeleton)).toContain("template");
  expect(emptyResultProblem("结论：D1 与 D3 的差值分别为 20 和 30，平均 25。")).toBeNull();
  expect(emptyResultProblem("| donor | delta |\n|---|---|\n| D1 | 20 |\n| D3 | 30 |")).toBeNull();

  const task = createTask({ goal: "Deliver the report", route: "build", effort: "quick", cwd, contract: empty() });
  const outcome = await verify({ ...task, result: skeleton }, async () => ({ ok: true, detail: "looks fine" }));
  expect(outcome.outcomes).toHaveLength(1);
  expect(outcome.outcomes[0]).toMatchObject({ ok: false, check: { id: "deliverable" } });

  settle(task.id, "done", "worker says done", { result: skeleton });
  expect(db().task(task.id)?.status).toBe("blocked");
  expect(ledger(task.id, "acceptance.record").at(-1)?.detail).toMatchObject({ authority: "host", decision: "blocked" });
  expect(db().cards({ taskId: task.id, open: true }).some((card) => card.kind === "blocked")).toBe(true);
});

test('a blank draft may reach synthesis but a waiting root cannot publish it without its own evidence', async () => {
  const parent = createTask({goal:'交付空白表格',route:'explore',effort:'quick',cwd,meta:{deliveryCoverage:'1'},
    contract:{...empty(),acceptance:[{id:'review',kind:'judge',rubric:'Check the final form'}]}});
  const draft = createTask({goal:'Draft',route:'explore',effort:'quick',cwd,parent,planKey:'0:draft',contract:empty()});
  const table = '| 样本 | 数值 |\n|---|---|\n| | |';
  waiting(parent.id);
  expect((await verify({...draft,result:table},async()=>{throw Error('no draft judge')})).outcomes).toEqual([]);
  expect(completeChild(draft.id,table).status).toBe('done');
  expect(settle(parent.id,'done','bypass',{result:table})?.status).toBe('blocked');
  expect(ledger(parent.id,'acceptance.record')[0]?.detail.reason).toContain('verification evidence');
});

test("a Reviewer batch records its scope and never changes the task or reads private reasoning", () => {
  const task = createTask({ goal: "Review the block", route: "explore", effort: "quick", cwd, contract: empty() });
  db().event(task.id, null, { kind: "thinking", text: "private reasoning must not enter the record" });
  db().transition(task.id, ["queued"], "done", {}, "finished");
  const before = db().task(task.id);
  const summary = review(db().db, task.id).summary!;

  expect(summary).toMatchObject({ authority: "reviewer", recordOnly: true, changesStatus: false });
  expect(matches(reviewerV1, {...summary, changesStatus:true})).toBe(false);
  expect(matches(reviewerV1, {...summary, tool:'write'})).toBe(false);
  expect(summary.scope).toMatchObject({ taskId: task.id, conversationId: task.id });
  expect(db().task(task.id)?.status).toBe(before!.status);
  expect(db().runs(task.id)).toHaveLength(0);
  expect(db().checks(task.id)).toHaveLength(0);
  expect(JSON.stringify(summary)).not.toContain("private reasoning");
  expect(ledger(task.id, "acceptance.record")).toHaveLength(0);

  recordHostAcceptance(task, "done", null, undefined, "substantive answer");
  expect(ledger(task.id, "acceptance.record").at(-1)?.detail).toMatchObject({ authority: "host", decision: "done" });
  expect(db().task(task.id)?.status).toBe("done");
});

test('a new Talk answer records only the current checks and retains the first rejection',()=>{
  const chat=createTask({goal:'复述本次登记',route:'explore',effort:'quick',role:'chat',cwd,contract:empty()});
  const check={taskId:chat.id,runId:null,checkId:'output-format',kind:'file' as const,ok:false,detail:'extra number',attempt:1};
  db().addCheck(check);
  db().addCheck({...check,attempt:2});
  const earlier=recordHostAcceptance(chat,'blocked','format');
  expect(earlier.checks).toEqual([{id:'output-format',kind:'file',ok:false,runAtParent:true}]);
  const other=createTask({goal:'旁支',route:'explore',effort:'quick',cwd,contract:empty()});
  db().addCheck({...check,taskId:other.id});
  db().addCheck({...check,checkId:'source',ok:true,detail:'bound'});
  const current=db().patchTask(chat.id,{meta:{...chat.meta,turnCheckOffset:'2'}})!;
  const accepted=recordHostAcceptance(current,'done',null,undefined,'登记 90 人');
  expect(accepted.checks).toEqual([{id:'source',kind:'file',ok:true,runAtParent:true}]);
  expect(ledger(chat.id,'acceptance.record').map(row=>row.detail)).toContainEqual({...earlier});
  expect(db().checks(chat.id).map(c=>c.ok)).toEqual([false,false,true]);
  expect(recordHostAcceptance({...other,meta:{...other.meta,turnCheckOffset:'1'}},'blocked','check').checks[0]?.ok).toBeFalse();
});

test("a child's pass is not a parent pass: files are registered and the parent's own check runs", () => {
  writeFileSync(join(cwd, "report.md"), "donor,delta\nD1,20\nD3,30\n");
  const parent = createTask({
    goal: "Integrate the QC report",
    route: "build",
    effort: "standard",
    cwd,
    contract: { acceptance: [{ id: "parent-review", kind: "judge", rubric: "The integrated report matches the goal." }], constraints: [], artifacts: [] },
  });
  const child = createTask({
    goal: "Write report.md",
    route: "build",
    effort: "quick",
    parent,
    cwd,
    contract: { acceptance: [{ id: "child-file", kind: "artifact", path: "report.md" }], constraints: [], artifacts: ["report.md"] },
  });
  db().addCheck({
    taskId: child.id,
    runId: null,
    checkId: "child-judge",
    kind: "judge",
    ok: true,
    detail: "child passed",
    attempt: 1,
    receipt: null,
  });
  const childResult = completeChild(child.id, "The QC report is ready.").result!;
  expect(childResult).toContain("QC report");
  const registration = ledger(parent.id, "handoff.register").at(-1)!.detail as { artifacts: { path: string; sha256: string }[]; rejected: unknown[] };
  expect(registration.artifacts).toMatchObject([{ path: "report.md", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
  expect(registration.rejected).toEqual([]);

  db().addCheck({ taskId:parent.id,runId:null,checkId:'parent-review',kind:'judge',ok:true,detail:'earlier candidate',attempt:1 });
  waiting(parent.id);
  settle(parent.id, "done", `done by #${child.id}`, { result: childResult });
  const queued = db().task(parent.id)!;
  expect(queued.status).toBe("queued");
  expect(queued.statusReason).toContain("verifying the parent goal");
  expect(queued.meta.pendingResult).toBe("The QC report is ready.");
  expect(db().checks(parent.id).map(row=>row.detail)).toEqual(['earlier candidate']);
  expect(queued.contract.artifacts).toContain("report.md");
  expect(db().inbox(parent.id).filter((event) => event.kind === "verify")).toHaveLength(1);
  expect(ledger(parent.id, "acceptance.record").at(-1)?.detail).toMatchObject({ authority: "host", decision: "verify" });

  // The parent's own review and an independent check row are what allow the final decision.
  db().addCheck({ taskId: parent.id, runId: null, checkId: "parent-review", kind: "judge", ok: true, detail: "parent review passed", attempt: 2 });
  db().transition(parent.id, ["queued"], "verifying", {}, "reviewing the parent");
  settle(parent.id, "done", "parent checks passed", { result: childResult });
  expect(db().task(parent.id)?.status).toBe("done");
  const finding = goalOmissionForTask(db().db, parent.id);
  expect(finding.status).toBe("covered");
  expect(finding.items).toEqual([]);
  expect(finding.covered).toBe(2); // the handed-off file and the parent's own check
  const sheet = handoffSheet(parent.id)!;
  expect(sheet.artifacts.find((artifact) => artifact.path === "report.md")?.source).toBe("handoff");
});

test("a parent with no checks can finish on a real file, and the handoff is locatable", () => {
  writeFileSync(join(cwd, "paired.csv"), "donor,delta\nD1,20\n");
  const parent = createTask({ goal: "Deliver paired.csv", route: "build", effort: "quick", cwd, contract: empty() });
  const child = createTask({
    goal: "Produce paired.csv",
    route: "build",
    effort: "quick",
    parent,
    cwd,
    contract: { acceptance: [], constraints: [], artifacts: ["paired.csv"] },
  });
  const childResult = completeChild(child.id, "paired.csv contains D1 and its delta.").result!;
  waiting(parent.id);
  settle(parent.id, "done", `done by #${child.id}`, { result: childResult });
  const done = db().task(parent.id)!;
  expect(done.status).toBe("done");
  expect(done.contract.artifacts).toContain("paired.csv");
  expect(ledger(parent.id, "acceptance.record").at(-1)?.detail).toMatchObject({ authority: "host", decision: "done", handoffArtifacts: ["paired.csv"] });
  expect(handoffSheet(parent.id)?.markdown).toContain("paired.csv");
});

test("a planned parent registers its parts' real files without copying their checks", () => {
  writeFileSync(join(cwd, "part.csv"), "donor,delta\nD1,20\n");
  const parent = createTask({ goal: "Assemble the parts", route: "build", effort: "quick", cwd, contract: empty() });
  const part = createTask({
    goal: "Produce part.csv",
    route: "build",
    effort: "quick",
    parent,
    cwd,
    planKey: "0:part",
    contract: { acceptance: [], constraints: [], artifacts: ["part.csv"] },
  });
  db().addCheck({ taskId: part.id, runId: null, checkId: "part-judge", kind: "judge", ok: true, detail: "part passed", attempt: 1 });
  const partResult = completeChild(part.id, "part.csv has D1 and 20.").result!;
  db().transition(parent.id, ["queued"], "waiting_child", {}, "plan running");
  settle(parent.id, "done", "all parts done", { result: partResult });

  const done = db().task(parent.id)!;
  expect(done.status).toBe("done");
  expect(done.contract.artifacts).toContain("part.csv");
  expect(db().checks(parent.id)).toHaveLength(0);
  expect(handoffSheet(parent.id)?.artifacts.find((artifact) => artifact.path === "part.csv")?.source).toBe("handoff");
  expect(goalOmissionForTask(db().db, parent.id).status).toBe("covered");
});

test("outside, changed and revoked handoffs are refused instead of becoming parent evidence", () => {
  writeFileSync(join(cwd, "..", "outside.txt"), "not part of the workspace");
  writeFileSync(join(cwd, "report.md"), "donor,delta\nD1,20\n");
  const parent = createTask({
    goal: "Integrate report.md",
    route: "build",
    effort: "quick",
    cwd,
    contract: { acceptance: [], constraints: [], artifacts: ["../outside.txt"] },
  });
  const outside = createTask({
    goal: "Write outside.txt",
    route: "build",
    effort: "quick",
    parent,
    cwd,
    contract: { acceptance: [], constraints: [], artifacts: ["../outside.txt"] },
  });
  const outsideRegistration = registerHandoffArtifacts(db().transition(outside.id, ["queued"], "done", { result: "outside" }, "test")!, parent);
  expect(outsideRegistration.record?.artifacts).toEqual([]);
  expect(outsideRegistration.record?.rejected[0]).toMatchObject({ path: "../outside.txt", reason: "outside" });

  waiting(parent.id);
  settle(parent.id, "done", `done by #${outside.id}`, { result: "outside" });
  expect(db().task(parent.id)?.status).toBe("blocked");
  expect(db().task(parent.id)?.statusReason).toContain("outside the working folder");
  expect(ledger(parent.id, "acceptance.record").at(-1)?.detail).toMatchObject({ authority: "host", decision: "blocked" });

  // A file edited after the child's receipt is stale, not the delivered version.
  const staleParent = createTask({
    goal: "Integrate report.md",
    route: "build",
    effort: "quick",
    cwd,
    contract: { acceptance: [], constraints: [], artifacts: ["report.md"] },
  });
  const staleChild = createTask({
    goal: "Write report.md",
    route: "build",
    effort: "quick",
    parent: staleParent,
    cwd,
    contract: { acceptance: [], constraints: [], artifacts: ["report.md"] },
  });
  const staleResult = completeChild(staleChild.id, "report.md is ready.").result!;
  writeFileSync(join(cwd, "report.md"), "donor,delta\nD1,999\n");
  waiting(staleParent.id);
  settle(staleParent.id, "done", `done by #${staleChild.id}`, { result: staleResult });
  expect(db().task(staleParent.id)?.status).toBe("blocked");
  expect(db().task(staleParent.id)?.statusReason).toContain("changed after the child recorded it");

  // A cancelled child has no handoff, even if the file exists.
  const cancelled = createTask({
    goal: "Write report.md again",
    route: "build",
    effort: "quick",
    parent: staleParent,
    cwd,
    contract: { acceptance: [], constraints: [], artifacts: ["report.md"] },
  });
  settle(cancelled.id, "cancelled", "revoked by the person");
  expect(registerHandoffArtifacts(db().task(cancelled.id)!, staleParent).record).toBeNull();
  expect(readFileSync(join(cwd, "report.md"), "utf8")).toContain("999");
});
