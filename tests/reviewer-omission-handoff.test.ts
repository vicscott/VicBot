import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask, type NewTask } from "../src/engine/create";
import { finish } from "../src/engine/loop";
import { answerCard } from "../src/engine/tasks";
import { projectScope } from "../src/recent-topic";
import { closeDb, db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory, longNotes, remember } from "../src/wake/memory";
import { goalOmissionForTask } from "../src/reviewer/goal-omission";
import {
  buildKnowledgeHandoff,
  knowledgeHandoffForRun,
  knowledgeHandoffText,
  validateKnowledgeHandoff,
} from "../src/reviewer/knowledge-handoff";
import {
  buildOmissionFollowupPlan,
  followupStillAuthorized,
  offerOmissionFollowup,
} from "../src/reviewer/omission-followup";
import { authorise } from "./authorisation";
import type { Contract } from "../src/types";

const ORIGINAL = { VICBOT_HOME: process.env.VICBOT_HOME, VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR };
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-reviewer-handoff-"));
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
});

const contract = (acceptance: Contract["acceptance"], artifacts: string[] = [], constraints: string[] = []): Contract => ({ acceptance, artifacts, constraints });

function complete(taskId: string): void {
  db().transition(taskId, ["queued"], "done", {}, "finished");
}

function alphaTask(over: Partial<NewTask> = {}) {
  return createTask({
    goal: "Review the Alpha findings",
    route: "explore",
    effort: "quick",
    cwd: home,
    meta: { project: "Alpha", projectLabel: "Alpha" },
    ...over,
  });
}

test("a completed project task yields a handoff with ids and versions but never raw note text", () => {
  const task = alphaTask({ contract: contract([], [], []) });
  db().addCheck({
    taskId: task.id,
    runId: null,
    checkId: "report",
    kind: "artifact",
    ok: true,
    detail: "report exists",
    attempt: 1,
    receipt: { path: "report.md", exists: true, sha256: "a".repeat(64), bytes: 42 },
  });
  const secret = "The Alpha cohort included 153 participants.";
  remember(task.id, { key: "alpha-method", subject: "Alpha method", text: secret, scope: "long", visibility: "project", area: "research", origin: "person" });
  complete(task.id);

  const packet = buildKnowledgeHandoff(task.id)!;
  expect(packet.project.scope).toBe(projectScope("Alpha"));
  expect(packet.notes.map((note) => note.key)).toContain("alpha-method");
  expect(packet.artifacts).toContainEqual(expect.objectContaining({ path: "report.md", exists: true, sha256: "a".repeat(64) }));
  expect(packet.checks).toContainEqual(expect.objectContaining({ checkId: "report", ok: true }));
  expect(knowledgeHandoffText(packet)).toContain("alpha-method");
  expect(knowledgeHandoffText(packet)).toContain("report.md");
  expect(knowledgeHandoffText(packet)).not.toContain("153 participants");
  expect(JSON.stringify(packet)).not.toContain("153 participants");
  expect(validateKnowledgeHandoff(packet)).toEqual({ ok: true });
  // A read tool result is not a table body: the note body itself stays out of the handoff.
  expect(longNotes().find((note) => note.key === "alpha-method")?.text).toBe(secret);
});

test("a handoff is refused without an explicit project or after the grant changes", () => {
  const plain = createTask({ goal: "Answer without a project", route: "explore", effort: "quick", cwd: home });
  complete(plain.id);
  expect(buildKnowledgeHandoff(plain.id)).toBeNull();

  const task = alphaTask();
  complete(task.id);
  const packet = buildKnowledgeHandoff(task.id)!;
  db().patchTask(task.id, { meta: { ...db().task(task.id)!.meta, grantRev: "2" } });
  expect(validateKnowledgeHandoff(packet)).toEqual({ ok: false, reason: "the grant changed" });
});

test('Pi to Codex to research worker refreshes only authorized references on a real harness change',()=>{
  const task = alphaTask();
  remember(task.id,{key:'handover',text:'private body',scope:'long',visibility:'project',area:'research',origin:'person'});
  db().transition(task.id,['queued'],'working',{},'research');
  const record = (harness:string,at:number)=>db().putRun({
    id:`fixture-${at}`,taskId:task.id,harness,purpose:'work',status:'ended',startedAt:at,endedAt:at+1,
    sessionId:null,effort:'quick',trust:'read',outcome:'done',initiator:'person',toolCalls:0,
    usage:{input:0,output:0,cacheRead:0,cost:0},templateRole:'explore',templateVersion:1,templateHash:'fixture',
    promptKind:'bundle',verdict:null,verdictSource:null,final:null,
  });
  record('pi',10);
  const first = knowledgeHandoffForRun(task,'codex');
  expect(first).toContain('handover');
  expect(first).not.toContain('private body');
  expect(knowledgeHandoffForRun(task,'pi')).toBe('');
  record('codex',20);
  expect(knowledgeHandoffForRun(task,'pi')).toContain('handover');
  db().patchTask(task.id,{role:'verify'});
  expect(knowledgeHandoffForRun(task,'pi')).toBe('');
});

test("a changed note version invalidates the handoff instead of showing a stale reference", () => {
  const task = alphaTask();
  remember(task.id, { key: "alpha-method", subject: "Alpha method", text: "The Alpha method used matched sampling.", scope: "long", visibility: "project", area: "research", origin: "person" });
  complete(task.id);
  const packet = buildKnowledgeHandoff(task.id)!;
  expect(validateKnowledgeHandoff(packet).ok).toBeTrue();

  const note = longNotes().find((entry) => entry.key === "alpha-method")!;
  remember(task.id, { key: "alpha-method", subject: "Alpha method", text: "The Alpha method was corrected.", scope: "long", visibility: "project", area: "research", origin: "person" });
  expect(longNotes().find((entry) => entry.key === "alpha-method")!.version).toBeGreaterThan(note.version);
  expect(validateKnowledgeHandoff(packet)).toEqual({ ok: false, reason: `note ${note.id} changed` });
});

test("the completion path offers a scoped follow-up and never starts it by itself", async () => {
  const task = createTask({
    goal: "Write report.md for Alpha",
    route: "build",
    effort: "quick",
    cwd: home,
    contract: contract([], ["report.md"]),
  });
  await finish(db().task(task.id)!, null, "The report is described in the answer.", false, authorise(db().task(task.id)!));

  expect(db().task(task.id)?.status).toBe("done");
  const cards = db().cards({ taskId: task.id, open: true }).filter((card) => card.data?.omissionFollowup === "1");
  expect(cards).toHaveLength(1);
  expect(cards[0]!.options.map((option) => option.id)).toEqual(["followup", "dismiss"]);
  // Until the person answers, no follow-up task and no queued work exist.
  expect(db().tasksByKind("omission-followup", 20)).toHaveLength(0);

  const started = answerCard(cards[0]!.id, "followup", null, { device: "test", scope: "full" });
  expect(started.status).toBe("answered");
  const children = db().tasksByKind("omission-followup", 20);
  expect(children).toHaveLength(1);
  const child = children[0]!;
  expect(followupStillAuthorized(child)).toBe(true);
  expect(child.route).toBe("build");
  expect(child.role).toBe("build");
  expect(child.contract.artifacts).toEqual(["report.md"]);
  expect(child.contract.acceptance).toEqual([expect.objectContaining({ kind: "artifact", path: "report.md" })]);
  expect(child.goal).toContain("Do not redo work");
  expect(child.meta.omissionFollowupFor).toBe(task.id);
  expect(child.meta.omissionFollowupDigest).toBe(cards[0]!.data!.digest);
  expect(db().inbox(child.id).filter((event) => event.kind === "start")).toHaveLength(1);

  // A second offer and a repeated answer cannot create another task.
  expect(offerOmissionFollowup(task.id)).toBeNull();
  expect(() => answerCard(cards[0]!.id, "followup", null, { device: "test", scope: "full" })).toThrow(/already answered/);
  expect(db().tasksByKind("omission-followup", 20)).toHaveLength(1);
});

test("a Research omission becomes one Researcher task with only the missing check", () => {
  const task = alphaTask({
    contract: contract([{ id: "citations", kind: "citations", minCoverage: 0.8 }], [], ["Do not change the source data"]),
  });
  complete(task.id);
  const finding = goalOmissionForTask(db().db, task.id);
  expect(finding.status).toBe("omitted");
  expect(finding.items.filter((item) => item.state === "omitted").map((item) => item.id)).toEqual(["citations"]);

  const plan = buildOmissionFollowupPlan(task.id)!;
  expect(plan.route).toBe("explore");
  expect(plan.role).toBe("explore");
  expect(plan.trust).toBe("read");
  expect(plan.contract.acceptance).toEqual([{ id: "citations", kind: "citations", minCoverage: 0.8 }]);
  expect(plan.contract.artifacts).toEqual([]);
  expect(plan.contract.constraints).toEqual(["Do not change the source data"]);

  const card = offerOmissionFollowup(task.id)!;
  const child = answerCard(card.id, "followup", null, { device: "test", scope: "full" });
  expect(child).toBeTruthy();
  const created = db().tasksByKind("omission-followup", 20)[0]!;
  expect(created.route).toBe("explore");
  expect(created.trust).toBe("read");
  expect(created.ceiling).toBe("read");
  expect(created.contract.acceptance.map((check) => check.id)).toEqual(["citations"]);
  expect(created.contract.artifacts).toEqual([]);
});

test("the Researcher child receives the authorized handoff and drops it when the grant changes", () => {
  const task = alphaTask({ contract: contract([{ id: "citations", kind: "citations", minCoverage: 0.8 }]) });
  remember(task.id, { key: "alpha-method", subject: "Alpha method", text: "The Alpha method used matched sampling.", scope: "long", visibility: "project", area: "research", origin: "person" });
  complete(task.id);
  const card = offerOmissionFollowup(task.id)!;
  answerCard(card.id, "followup", null, { device: "test", scope: "full" });
  const child = db().tasksByKind("omission-followup", 20)[0]!;
  expect(child.meta.knowledgeHandoff).toBeTruthy();
  expect(followupStillAuthorized(child)).toBe(true);
  expect(knowledgeHandoffForRun(child)).toContain("alpha-method");
  expect(knowledgeHandoffForRun(child)).not.toContain("matched sampling across");

  db().patchTask(task.id, { meta: { ...db().task(task.id)!.meta, grantRev: "2" } });
  expect(knowledgeHandoffForRun(db().task(child.id)!)).toBe("");
  expect(followupStillAuthorized(child)).toBe(false);
  expect(db().events(child.id).some((entry) => entry.event.kind === "notice" && entry.event.text.includes("Knowledge handoff was not used"))).toBeTrue();
});

test("a stale or dismissed offer cannot start work, and a changed finding is not silently reused", () => {
  const task = alphaTask({ contract: contract([{ id: "citations", kind: "citations", minCoverage: 0.8 }]) });
  complete(task.id);
  const card = offerOmissionFollowup(task.id)!;

  // A newer brief supersedes the finding the card displayed. Answering retires the card and starts nothing.
  db().patchTask(task.id, { contract: contract([{ id: "retrieval", kind: "retrieval", minCoverage: 0.8 }]) });
  expect(() => answerCard(card.id, "followup", null, { device: "test", scope: "full" })).toThrow(/card is retired/);
  expect(db().card(card.id)?.status).toBe("expired");
  expect(db().tasksByKind("omission-followup", 20)).toHaveLength(0);

  // A completion finding superseded by a newer brief is not re-judged or offered against the new brief.
  expect(offerOmissionFollowup(task.id)).toBeNull();
  expect(db().tasksByKind("omission-followup", 20)).toHaveLength(0);

  // An explicit dismissal is durable for the same unchanged finding.
  const dismissed = alphaTask({ contract: contract([{ id: "retrieval", kind: "retrieval", minCoverage: 0.8 }]) });
  complete(dismissed.id);
  const next = offerOmissionFollowup(dismissed.id)!;
  answerCard(next.id, "dismiss", null, { device: "test", scope: "full" });
  expect(offerOmissionFollowup(dismissed.id)).toBeNull();
  expect(db().tasksByKind("omission-followup", 20)).toHaveLength(0);
});

test("constraints and missing build capability are not offered as follow-up execution", () => {
  const constrained = alphaTask({ contract: contract([], [], ["Do not change the source data"]) });
  complete(constrained.id);
  expect(buildOmissionFollowupPlan(constrained.id)).toBeNull();
  expect(offerOmissionFollowup(constrained.id)).toBeNull();

  // A research task cannot gain write by asking for an omitted file.
  const artifact = alphaTask({ contract: contract([], ["report.md"]) });
  complete(artifact.id);
  expect(buildOmissionFollowupPlan(artifact.id)).toBeNull();
  expect(offerOmissionFollowup(artifact.id)).toBeNull();
});

test("a grant change retires the omission offer before it can start work", () => {
  const task = alphaTask({ contract: contract([{ id: "citations", kind: "citations", minCoverage: 0.8 }]) });
  complete(task.id);
  const card = offerOmissionFollowup(task.id)!;
  db().patchTask(task.id, { meta: { ...db().task(task.id)!.meta, grantRev: "2" } });
  expect(() => answerCard(card.id, "followup", null, { device: "test", scope: "full" })).toThrow(/card is retired/);
  expect(db().card(card.id)?.status).toBe("expired");
  expect(db().tasksByKind("omission-followup", 20)).toHaveLength(0);
});

test("a standard device cannot start a command or network follow-up", () => {
  const task = alphaTask({ contract: contract([{ id: "support", kind: "support", minSupport: 0.6 }]) });
  complete(task.id);
  const card = offerOmissionFollowup(task.id)!;
  expect(() => answerCard(card.id, "followup", null, { device: "phone", scope: "standard" })).toThrow(/full-scope device/);
  expect(db().card(card.id)?.status).toBe("open");
  expect(db().tasksByKind("omission-followup", 20)).toHaveLength(0);
});

test("a notify device cannot turn a confirmed omission into work", () => {
  const task = alphaTask({ contract: contract([{ id: "citations", kind: "citations", minCoverage: 0.8 }]) });
  complete(task.id);
  const card = offerOmissionFollowup(task.id)!;
  expect(() => answerCard(card.id, "followup", null, { device: "phone", scope: "notify" })).toThrow(/notify device/);
  expect(db().card(card.id)?.status).toBe("open");
  expect(db().tasksByKind("omission-followup", 20)).toHaveLength(0);
});
