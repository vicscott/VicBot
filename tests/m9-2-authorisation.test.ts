import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { finish, wake } from "../src/engine/loop";
import { settle } from "../src/engine/settle";
import { cancel } from "../src/engine/tasks";
import { attemptById, attempts, currentAttempt, markRunning, openAttempt, permitFor, revokeAttempt, submissionProblem } from "../src/engine/attempt";
import { PERSON, allDelegations, delegate, delegatedCaps, delegationProblem, revokeDelegation } from "../src/context/delegation";
import { effectiveGrant } from "../src/engine/attempt";
import { grantForTask } from "../src/context/scope";
import { outputs } from "../src/bots/ephemeral";
import { loadHarnesses } from "../src/harness/registry";
import { resetFlags, setFlag } from "../src/flags";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { InboxEvent, Task } from "../src/types";

/**
 * M9.2: the permission a task never had, and the result an attempt can no longer submit.
 *
 * The third recheck accepted the five identities and failed two boundaries. First, `admissionFor` asked
 * only whether a capability had been *withdrawn*, so a build child of a research parent wrote with an
 * authorisation that never included write — "choosing Build" acting as a permission. Second,
 * `settle`/`finish` checked the attempt *after* they had already written, so a superseded or revoked
 * attempt could still publish a result, a finding and a parent notice.
 *
 * Every case here is one of those rows or the positive counterpart the review asked for: a real
 * delegation, a real verification, a real recovery. Nothing is asserted by weakening a rule.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me = { device: "test", scope: "full" as const };

let home = "";
const loaded = loadHarnesses();

beforeEach(async () => {
  await loaded;
  home = mkdtempSync(join(tmpdir(), "vicbot-m92-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_NULL_DELAY_MS = "60";
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setFlag("execution.resolver", true);
  setFlag("bots.ephemeral", true);
});

afterEach(() => resetFlags());

afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

const start = (taskId: string, kind: InboxEvent["kind"] = "start"): InboxEvent[] => [{ id: 1, taskId, kind, payload: {}, dedupe: `${kind}:${taskId}`, status: "claimed", createdAt: Date.now() }];
const empty = (): { acceptance: []; constraints: []; artifacts: [] } => ({ acceptance: [], constraints: [], artifacts: [] });

/** A conversation started as research, holding no write. */
function researcher(goal = "inspect the summaries"): Task {
  return createTask({ goal, route: "explore", effort: "quick", cwd: home });
}

/** A conversation the person started as build work, which is where write comes from. */
function builder(goal = "build the table"): Task {
  return createTask({ goal, route: "build", effort: "quick", cwd: home });
}

function childOf(parent: Task, route: "build" | "explore" | "operate", goal = "#null:write=out.txt", cwd?: string): Task {
  return createTask({ goal, route, effort: "quick", cwd: cwd ?? parent.cwd, parent: db().task(parent.id)!, contract: empty() });
}

const wrote = (name: string) => existsSync(join(home, name));
const notices = (parentId: string) => db().inbox(parentId).filter((entry) => entry.kind === "child").length;
const findings = (taskId: string) => outputs(taskId).length;

/** A task parked in `working` with one synthetic run id, as a worker's turn leaves it. */
function working(task: Task): { attemptId: string } {
  db().transition(task.id, ["queued", "needs_route"], "working", {}, "independent test");
  const attempt = openAttempt(db().task(task.id)!, Date.now(), "the run that is working");
  markRunning(attempt.attemptId, `run_${attempt.seq}`);
  return { attemptId: attempt.attemptId };
}

// ── P0-1: a capability has to have been granted, not merely not withdrawn ──────────────

test("a build child of a research parent is refused, and nothing is written", async () => {
  const parent = researcher();
  const child = childOf(parent, "build", "#null:write=never.txt");
  // The route says what the work needs. It does not say what the work may do.
  expect(grantForTask(db().task(parent.id)!).caps.write).toBe(false);
  expect(effectiveGrant(db().task(child.id)!).grant.caps.write).toBe(false);
  await wake(child.id, start(child.id));
  const after = db().task(child.id)!;
  expect(after.status).toBe("blocked");
  expect(after.statusReason).toContain("no authorisation to write");
  expect(wrote("never.txt")).toBe(false);
  // A run row is written and immediately ended, so the record says a run was refused rather than
  // hiding it: what must not happen is a harness doing work, and the outcome says so.
  const runs = db().runs(child.id);
  expect(runs.every((entry) => (entry.outcome ?? "").startsWith("refused"))).toBe(true);
  expect(runs.every((entry) => entry.toolCalls === 0 && entry.usage.cost === 0)).toBe(true);
  expect(notices(parent.id)).toBe(1);
  // And the reason is on the record, not only in a status.
  expect(db().events(child.id).some((entry) => entry.event.kind === "permit" && (entry.event as { action?: string }).action === "refused")).toBe(true);
});

test("a task that holds write can lend it, and the loan is recorded with source, target, folder and deadline", async () => {
  const parent = builder();
  const child = childOf(parent, "build", "#null:write=lent.txt");
  const held = allDelegations(child.id);
  expect(held).toHaveLength(1);
  expect(held[0]).toMatchObject({ fromTaskId: parent.id, toTaskId: child.id, caps: ["write"], by: "engine" });
  expect(held[0]!.workspace).toBe(db().task(child.id)!.cwd);
  expect(held[0]!.expiresAt).toBeGreaterThan(held[0]!.issuedAt);
  expect(delegatedCaps(db().task(child.id)!)).toEqual(["write"]);
  await wake(child.id, start(child.id));
  expect(wrote("lent.txt")).toBe(true);
  expect(db().task(child.id)!.status).toBe("done");
  expect(attempts(child.id).at(-1)).toMatchObject({ state: "succeeded" });
});

test("a delegation cannot come from a task that does not hold the capability", () => {
  const parent = researcher();
  const child = childOf(parent, "explore", "read only");
  const refused = delegate({ from: db().task(parent.id)!, to: db().task(child.id)!, caps: ["write"], reason: "trying to launder a permission" });
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.reason).toContain("never creates one");
  expect(allDelegations(child.id)).toHaveLength(0);
  // The person is the origin of the permission, so their loan is accepted and theirs alone.
  const byPerson = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  expect(byPerson.ok).toBe(true);
  expect(allDelegations(child.id).at(-1)).toMatchObject({ fromTaskId: PERSON, by: "person" });
  expect(effectiveGrant(db().task(child.id)!).grant.caps.write).toBe(true);
  // A different task does not gain it.
  const other = researcher("another conversation");
  expect(effectiveGrant(db().task(other.id)!).grant.caps.write).toBe(false);
});

test("a loan is bounded by its folder and its deadline", () => {
  const parent = builder();
  mkdirSync(join(home, "inside"), { recursive: true });
  mkdirSync(join(home, "outside"), { recursive: true });
  const inside = childOf(parent, "build", "inside work", join(home, "inside"));
  const one = delegate({ from: db().task(parent.id)!, to: db().task(inside.id)!, caps: ["write"], workspace: join(home, "inside"), minutes: 5, reason: "named folder" });
  expect(one.ok).toBe(true);
  // A target that works outside the loaned folder is refused at the ask.
  const outside = childOf(parent, "build", "outside work", join(home, "outside"));
  const bad = delegate({ from: db().task(parent.id)!, to: db().task(outside.id)!, caps: ["write"], workspace: join(home, "inside"), minutes: 5 });
  expect(bad.ok).toBe(false);
  if (!bad.ok) expect(bad.reason).toContain("outside the workspace");
  // And an expired loan stops counting, without anything else changing.
  if (one.ok) {
    db().db.query("UPDATE task_delegation SET expires_at = ? WHERE id = ?").run(Date.now() - 1, one.delegation.id);
    expect(delegationProblem({ ...one.delegation, expiresAt: Date.now() - 1 }, db().task(inside.id)!)!).toContain("expired");
    expect(delegatedCaps(db().task(inside.id)!)).not.toContain("write");
  }
});

test("a loan ends when the task that lent it loses the capability", () => {
  const parent = builder();
  const child = childOf(parent, "build", "#null:write=gone.txt");
  expect(delegatedCaps(db().task(child.id)!)).toEqual(["write"]);
  // The parent becomes research work while the child is still running.
  db().patchTask(parent.id, { role: "explore", meta: { ...db().task(parent.id)!.meta, grantRev: "2" } });
  expect(delegatedCaps(db().task(child.id)!)).toEqual([]);
  const problem = submissionProblem(child.id, currentAttempt(child.id)?.attemptId ?? "none");
  expect(problem).not.toBeNull();
});

test("external and knowledge are held to the same rule", () => {
  const research = researcher();
  const operator = childOf(research, "operate", "reach the endpoint");
  expect(effectiveGrant(db().task(operator.id)!).grant.caps.external).toBe(false);
  // A build parent holds write but not external either: route is not a permission here either.
  const build = builder();
  const operator2 = childOf(build, "operate", "reach the endpoint");
  expect(effectiveGrant(db().task(operator2.id)!).grant.caps.external).toBe(false);
  // Knowledge: a librarian child of a coder parent reads nothing organized, and knows it.
  db().patchTask(build.id, { role: "build" });
  const coderParent = db().task(build.id)!;
  const librarian = createTask({ goal: "organize the notes", route: "explore", effort: "quick", cwd: home, parent: coderParent, meta: { kind: "librarian" }, contract: empty() });
  expect(effectiveGrant(db().task(librarian.id)!).grant.knowledge).toBe(false);
});

test("a build task the person started is authorised by their own choice, with no loan", () => {
  const own = builder("make the report");
  expect(grantForTask(db().task(own.id)!).caps.write).toBe(true);
  expect(allDelegations(own.id)).toHaveLength(0);
  const attempt = openAttempt(db().task(own.id)!, Date.now(), "the person asked for build work");
  expect(attempt.caps.write).toBe(true);
  expect(permitFor(db().task(own.id)!, { attemptId: attempt.attemptId }).ok).toBe(true);
});

// ── P0-2: the identity, checked before anything is written ─────────────────────────────

test("a late settle naming the old attempt changes nothing and publishes nothing", () => {
  const parent = builder();
  const child = childOf(parent, "build", "#null:write=late.txt");
  const first = working(child);
  const second = openAttempt(db().task(child.id)!, Date.now(), "a replacement, no run started");
  const before = db().task(child.id)!.status;
  settle(child.id, "done", "delayed", { result: "late research result for the previous attempt" }, { attemptId: first.attemptId, actor: "executor" });
  const after = db().task(child.id)!;
  expect(after.status).toBe(before);
  expect(after.result).toBeNull();
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(0);
  // The replacement is untouched: only its own execution may close it.
  expect(attemptById(second.attemptId)!.state).toBe("issued");
  expect(db().events(child.id).some((entry) => entry.event.kind === "permit" && (entry.event as { reason?: string }).reason?.includes("superseded"))).toBe(true);
});

test("an executor submission with no attempt is refused, and it does not close the newest attempt", () => {
  const child = childOf(builder(), "build", "no id");
  const { attemptId } = working(child);
  settle(child.id, "done", "from nowhere", { result: "no attempt names this" }, { actor: "executor" });
  expect(db().task(child.id)!.status).toBe("working");
  expect(db().task(child.id)!.result).toBeNull();
  expect(attemptById(attemptId)!.state).toBe("running");
});

test("finish with the old attempt cannot complete the attempt that replaced it", async () => {
  const parent = builder();
  const child = childOf(parent, "build", "#null:write=old.txt");
  const first = working(child);
  const second = openAttempt(db().task(child.id)!, Date.now(), "replacement before finish");
  await finish(db().task(child.id)!, null, "late finish result from the old attempt", false, first.attemptId);
  expect(db().task(child.id)!.status).not.toBe("done");
  expect(db().task(child.id)!.result).toBeNull();
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(0);
  expect(attemptById(second.attemptId)!.state).toBe("issued");
});

test("a replacement opened during verification is not published as its result", async () => {
  const parent = builder();
  const child = childOf(parent, "build", "#null:write=mid.txt");
  const first = working(child);
  const work = finish(db().task(child.id)!, null, "late result that arrived during verification", false, first.attemptId);
  expect(db().task(child.id)!.status).toBe("verifying");
  const second = openAttempt(db().task(child.id)!, Date.now(), "replacement during verification");
  await work;
  const after = db().task(child.id)!;
  expect(after.status).not.toBe("done");
  expect(after.result).toBeNull();
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(0);
  expect(attemptById(second.attemptId)!.state).toBe("issued");
  // The candidate is gone from the record too: it was never this task's answer.
  expect(after.meta.pendingResult).toBeUndefined();
});

test("a revocation during verification publishes nothing and ends the task exactly once", async () => {
  const parent = builder();
  const child = childOf(parent, "build", "#null:write=revoked.txt");
  const first = working(child);
  const work = finish(db().task(child.id)!, null, "late result for a revoked attempt", false, first.attemptId);
  revokeAttempt(child.id, "withdrawn during verification");
  await work;
  const after = db().task(child.id)!;
  expect(after.status).toBe("blocked");
  expect(after.result).toBeNull();
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(1);
  expect(attemptById(first.attemptId)!.state).toBe("revoked");
});

test("a revoked attempt cannot be resumed by an old verify event, and its candidate never becomes the result", async () => {
  const parent = builder();
  const child = childOf(parent, "build", "#null:write=queued.txt");
  const first = working(child);
  // A candidate the previous turn had produced, and the person's later attempt to resume verification.
  db().patchTask(child.id, { result: "late copy of the pending research result" });
  revokeAttempt(child.id, "withdrawn before the resume");
  await wake(child.id, start(child.id, "verify"));
  const after = db().task(child.id)!;
  expect(after.status).toBe("blocked");
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(1);
  expect(attemptById(first.attemptId)!.state).toBe("revoked");
  // The text above was the review's own injected copy; the point is that no check row, finding or
  // accepted result was produced from it.
  expect(db().checks(child.id)).toHaveLength(0);
});

test("the ordinary path still accepts a result exactly once", async () => {
  const parent = builder();
  const child = childOf(parent, "build", "#null:write=accepted.txt");
  const first = working(child);
  await finish(db().task(child.id)!, null, "the accepted summary of the work", false, first.attemptId);
  const after = db().task(child.id)!;
  expect(after.status).toBe("done");
  expect(after.result).toBe("the accepted summary of the work");
  expect(findings(child.id)).toBe(1);
  expect(notices(parent.id)).toBe(1);
  expect(attemptById(first.attemptId)!.state).toBe("succeeded");
  expect(after.meta.pendingResult).toBeUndefined();
  // A second submission from the same execution changes nothing at all.
  settle(child.id, "done", "again", { result: "obsolete" }, { attemptId: first.attemptId, actor: "executor" });
  expect(db().task(child.id)!.result).toBe("the accepted summary of the work");
  expect(findings(child.id)).toBe(1);
  expect(notices(parent.id)).toBe(1);
});

test("a person's cancellation needs no attempt and still ends the task once", () => {
  const parent = builder();
  const child = childOf(parent, "build", "cancel me");
  working(child);
  cancel(child.id, me);
  expect(db().task(child.id)!.status).toBe("cancelled");
  expect(notices(parent.id)).toBe(1);
  expect(attempts(child.id).every((entry) => entry.state === "revoked" || entry.state === "failed")).toBe(true);
});

test("a legal block notifies the parent exactly once, and a repeat is not a second ending", () => {
  const parent = builder();
  const child = childOf(parent, "build", "block me");
  settle(child.id, "blocked", "the reviewer is not installed");
  expect(notices(parent.id)).toBe(1);
  settle(child.id, "blocked", "the reviewer is still not installed");
  expect(notices(parent.id)).toBe(1);
  expect(db().task(child.id)!.status).toBe("blocked");
});

test("after a restart, verification resumes under a new attempt and publishes exactly once", async () => {
  const parent = builder();
  const child = childOf(parent, "build", "#null:write=resume.txt");
  const first = working(child);
  // The candidate was written by the turn that died, with the attempt that produced it.
  db().patchTask(child.id, {
    result: null,
    meta: { ...db().task(child.id)!.meta, pendingResult: "the candidate the dead turn produced", pendingAttempt: first.attemptId, pendingSince: String(Date.now()) },
  });
  // The process is gone: boot expires what it issued, and the person's verify event asks again.
  const { sweepAttempts } = await import("../src/engine/attempt");
  expect(sweepAttempts()).toBeGreaterThan(0);
  expect(attemptById(first.attemptId)!.state).toBe("expired");
  db().transition(child.id, ["working"], "queued", {}, "recovering after a restart");
  await wake(child.id, start(child.id, "verify"));
  const after = db().task(child.id)!;
  expect(after.status).toBe("done");
  expect(after.result).toBe("the candidate the dead turn produced");
  expect(findings(child.id)).toBe(1);
  expect(notices(parent.id)).toBe(1);
  // Newest first: the attempt that published is the one the verify event opened.
  expect(attempts(child.id)[0]!.state).toBe("succeeded");
  expect(after.meta.pendingResult).toBeUndefined();
});
