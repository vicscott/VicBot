import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { settle } from "../src/engine/settle";
import { cancel } from "../src/engine/tasks";
import { childGate } from "../src/bots/child";
import { finish } from "../src/bots/ephemeral";
import {
  admissionFor,
  attemptById,
  attempts,
  currentAttempt,
  mayOpenAttempt,
  openAttempt,
  permitFor,
  revokeAttempt,
  sweepAttempts,
} from "../src/engine/attempt";
import { loadHarnesses } from "../src/harness/registry";
import { resetFlags, setFlag } from "../src/flags";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { InboxEvent, Task } from "../src/types";

/**
 * M9.1: an attempt is an identity, not a lookup.
 *
 * Every case here is one of the third review's rows or one of the cross-checks it asked for: an old
 * run borrowing a newer permission, a permission withdrawn mid-run, a late event renewing itself, a
 * repeated terminal commit, a parent that never hears that its child ended, a flag switched back on,
 * a database reopened under a stale permission. The conditions are changed while work is in flight,
 * because that is the only place the difference between "checked once" and "checked at the boundary"
 * can be seen.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me = { device: "test", scope: "full" as const };

let home = "";
const loaded = loadHarnesses();

beforeEach(async () => {
  await loaded;
  home = mkdtempSync(join(tmpdir(), "vicbot-m91-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_NULL_DELAY_MS = "120";
  useStore(new Store(join(home, "vicbot-v1.db")));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setFlag("execution.resolver", true);
  setFlag("bots.ephemeral", true);
});

afterEach(() => {
  resetFlags();
});

afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

const start = (taskId: string): InboxEvent[] => [{ id: 1, taskId, kind: "start", payload: {}, dedupe: `start:${taskId}`, status: "claimed", createdAt: Date.now() }];

function pair(goal = "#null:write=out.txt", project = ""): Task {
  // A build parent, because a build child needs write and a route does not grant it: the positive
  // cases must run under a task that really holds the capability, as the review requires.
  const parent = createTask({ goal: "check the summaries", route: "build", effort: "quick", cwd: home });
  if (project) db().patchTask(parent.id, { meta: { ...db().task(parent.id)!.meta, project } });
  return createTask({ goal, route: "build", effort: "quick", cwd: home, parent: db().task(parent.id)! });
}

const wrote = (name = "out.txt") => existsSync(join(home, name));

async function running(child: Task): Promise<{ done: Promise<void> }> {
  const done = wake(child.id, start(child.id));
  for (let i = 0; i < 400 && !db().runs(child.id).length; i += 1) await Bun.sleep(2);
  expect(db().task(child.id)!.status).toBe("working");
  return { done };
}

const childNotices = (parentId: string) => db().inbox(parentId).filter((entry) => entry.kind === "child").length;

test("an old run cannot borrow, write with or close the attempt that replaced it", async () => {
  const child = pair();
  const { done } = await running(child);
  const first = currentAttempt(child.id)!;
  // A replacement is authorised while the first execution is still unwinding.
  const second = openAttempt(db().task(child.id)!, Date.now(), "replacement, no run started");
  expect(second.seq).toBe(first.seq + 1);
  // The old execution's own permission is dead, and naming it says so.
  expect(permitFor(db().task(child.id)!, { attemptId: first.attemptId }).ok).toBe(false);
  await done;
  // Nothing was published, nothing was written, and the task was not closed by the old run: the work
  // belongs to the second attempt now.
  expect(wrote()).toBe(false);
  expect(db().task(child.id)!.status).not.toBe("done");
  expect(db().task(child.id)!.status).not.toBe("cancelled");
  expect(attempts(child.id).find((entry) => entry.attemptId === first.attemptId)!.state).toBe("failed");
  expect(attemptById(second.attemptId)!.state).toBe("issued");
  // And the parent heard nothing: an execution that published nothing did not end the child.
  expect(childNotices(db().task(child.id)!.parentId!)).toBe(0);
});

test("a permission withdrawn mid-run stops the write, and a permission the work does not use does not", async () => {
  const child = pair("#null:write=out.txt");
  const parentId = db().task(child.id)!.parentId!;
  // The parent is the one holding write: a build-route authorisation is what the child inherited.
  db().patchTask(parentId, { role: "build" });
  const { done } = await running(child);
  // The parent's role changes: build may write, explore may not. The child was granted write.
  db().patchTask(parentId, { role: "explore", meta: { ...db().task(parentId)!.meta, grantRev: "2" } });
  expect(childGate(db().task(child.id)!).ok).toBe(false);
  expect(childGate(db().task(child.id)!).reason).toMatch(/write/);
  await done;
  expect(wrote()).toBe(false);
  expect(db().task(child.id)!.status).toBe("blocked");
});

test("a grant revision with the same effective permission is not a withdrawal", async () => {
  const child = pair();
  const parentId = db().task(child.id)!.parentId!;
  // Only the version moves: the scopes, capabilities and knowledge are the same as before.
  db().patchTask(parentId, { meta: { ...db().task(parentId)!.meta, grantRev: "7" } });
  expect(admissionFor(db().task(child.id)!).ok).toBe(true);
  expect(childGate(db().task(child.id)!).ok).toBe(true);
});

test("a knowledge withdrawal stops a task that reads knowledge and leaves one that does not alone", () => {
  const parent = createTask({ goal: "organize the notes", route: "explore", effort: "quick", cwd: home });
  db().patchTask(parent.id, { meta: { ...db().task(parent.id)!.meta, kind: "librarian" } });
  const reader = createTask({ goal: "summarize the wiki", route: "explore", effort: "quick", cwd: home, parent: db().task(parent.id)! });
  db().patchTask(reader.id, { meta: { ...db().task(reader.id)!.meta, kind: "librarian" } });
  const attempt = openAttempt(db().task(reader.id)!, Date.now(), "knowledge granted");
  expect(attempt.knowledge).toBe(true);
  // The parent loses the knowledge capability; the child that needs it is refused.
  const meta = { ...db().task(parent.id)!.meta };
  delete meta.kind;
  db().patchTask(parent.id, { role: "build", meta });
  expect(admissionFor(db().task(reader.id)!).ok).toBe(false);
  expect(admissionFor(db().task(reader.id)!).reason).toMatch(/knowledge/);
  // A sibling that never needed it keeps working.
  const coder = createTask({ goal: "compute the table", route: "build", effort: "quick", cwd: home, parent: db().task(parent.id)! });
  openAttempt(db().task(coder.id)!, Date.now(), "write granted");
  expect(admissionFor(db().task(coder.id)!).ok).toBe(true);
});

test("a start event that arrives after the permission was revoked does not renew it", async () => {
  const child = pair();
  // Authorised, then withdrawn while still queued: exactly what a cancel between two ticks looks like.
  openAttempt(db().task(child.id)!, Date.now(), "queued");
  revokeAttempt(child.id, "permission withdrawn before the queued start");
  const before = attempts(child.id).length;
  await wake(child.id, start(child.id));
  expect(attempts(child.id)).toHaveLength(before);
  expect(db().runs(child.id)).toHaveLength(0);
  expect(wrote()).toBe(false);
  expect(db().task(child.id)!.status).toBe("blocked");
  expect(db().task(child.id)!.statusReason).toMatch(/revoked/);
});

test("a repeated terminal commit changes nothing and notifies the parent once", () => {
  const child = pair();
  const parentId = db().task(child.id)!.parentId!;
  const attempt = openAttempt(db().task(child.id)!, Date.now(), "the only run");
  // A result submission names the attempt it belongs to; `executor` says it is a submission rather than
  // a decision about the task.
  settle(child.id, "done", "accepted", { result: "original accepted result" }, { attemptId: attempt.attemptId, actor: "executor" });
  expect(childNotices(parentId)).toBe(1);
  const permits = () => db().events(child.id).filter((entry) => entry.event.kind === "permit");
  settle(child.id, "done", "late duplicate", { result: "obsolete result" }, { attemptId: attempt.attemptId, actor: "executor" });
  expect(db().task(child.id)!.result).toBe("original accepted result");
  expect(db().task(child.id)!.status).toBe("done");
  expect(childNotices(parentId)).toBe(1);
  // The second call is recorded as refused, so the record says why nothing happened.
  const refusals = permits().filter((entry) => (entry.event as { action?: string }).action === "refused");
  expect(refusals.length).toBeGreaterThanOrEqual(1);
  expect(attemptById(attempt.attemptId)!.state).toBe("succeeded");
});

test("closing an instance cancels the task and tells the parent exactly once", () => {
  const child = pair();
  const parentId = db().task(child.id)!.parentId!;
  openAttempt(db().task(child.id)!, Date.now(), "registered");
  finish(child.id, "cancelled", "closed by the person");
  expect(db().task(child.id)!.status).toBe("cancelled");
  expect(childNotices(parentId)).toBe(1);
  // A second close is not a second ending.
  finish(child.id, "cancelled", "closed again");
  expect(childNotices(parentId)).toBe(1);
});

test("a deadline that passes mid-run stops the write and ends the parent's wait", async () => {
  const child = pair();
  const parentId = db().task(child.id)!.parentId!;
  db().transition(parentId, ["queued", "needs_route"], "waiting_child", {}, "handed off");
  const { done } = await running(child);
  db().db.query("UPDATE ephemeral_bot SET expires_at = ? WHERE id = ?").run(Date.now() - 1_000, child.id);
  await done;
  expect(wrote()).toBe(false);
  expect(db().task(child.id)!.status).toBe("cancelled");
  expect(childNotices(parentId)).toBe(1);
  // The parent's wake consumes the notice and stops waiting: a handoff whose child was cancelled ends
  // blocked with the reason, not in waiting_child forever.
  const events = db().inbox(parentId).filter((entry) => entry.kind === "child");
  await wake(parentId, events);
  expect(db().task(parentId)!.status).not.toBe("waiting_child");
  expect(db().task(parentId)!.status).toBe("blocked");
  expect(db().task(parentId)!.statusReason).toMatch(/cancelled/);
});

test("a done task is not reopened by a duplicated start, and its result stands", async () => {
  const child = pair();
  const { done } = await running(child);
  await done;
  expect(db().task(child.id)!.status).toBe("done");
  const result = db().task(child.id)!.result;
  const notices = childNotices(db().task(child.id)!.parentId!);
  await wake(child.id, start(child.id));
  expect(db().task(child.id)!.status).toBe("done");
  expect(db().task(child.id)!.result).toBe(result);
  expect(db().runs(child.id)).toHaveLength(1);
  expect(childNotices(db().task(child.id)!.parentId!)).toBe(notices);
});

test("a reopened database sweeps its permissions, and a late execution cannot act under the new one", async () => {
  const child = pair();
  const file = join(home, "vicbot-v1.db");
  const first = openAttempt(db().task(child.id)!, Date.now(), "before the restart");
  // The process dies here: the permission it issued is still in the table.
  db().db.close();
  useStore(new Store(file));
  const swept = sweepAttempts();
  expect(swept).toBeGreaterThan(0);
  expect(attemptById(first.attemptId)!.state).toBe("expired");
  // A resume opens a new attempt; the old one is dead, and an object carrying it is refused.
  const second = openAttempt(db().task(child.id)!, Date.now(), "after the restart");
  expect(second.seq).toBe(first.seq + 1);
  const stale = { ...db().task(child.id)!, meta: { ...db().task(child.id)!.meta, attemptId: first.attemptId } };
  expect(permitFor(stale).ok).toBe(false);
  expect(permitFor(db().task(child.id)!, { attemptId: second.attemptId }).ok).toBe(true);
  // An old execution that finishes late closes its own attempt and leaves the new one open.
  revokeAttempt(child.id, "the old execution was stopped");
  expect(attemptById(second.attemptId)!.state).toBe("revoked");
  // And it cannot settle the task either: the attempt it names is expired, so the submission is refused
  // before anything is written. Asserting the old "cancelled" here would be asserting the defect.
  const before = db().task(child.id)!.status;
  settle(child.id, "cancelled", "stopped", {}, { attemptId: first.attemptId });
  expect(db().task(child.id)!.status).toBe(before);
  expect(db().events(child.id).some((entry) => entry.event.kind === "permit" && (entry.event as { action?: string }).action === "refused")).toBe(true);
});

test("with the feature off a child is ordinary; the mark it was given lets it run when the feature returns", async () => {
  setFlag("bots.ephemeral", false);
  const legacy = pair();
  expect(db().task(legacy.id)!.meta.ephemeralLegacy).toBe("1");
  setFlag("bots.ephemeral", true);
  expect(childGate(db().task(legacy.id)!).ok).toBe(true);
  // A child that was refused at registration is not a legacy child and stays refused.
  const refused = pair();
  finish(refused.id, "cancelled", "registration was refused");
  setFlag("bots.ephemeral", false);
  setFlag("bots.ephemeral", true);
  expect(childGate(db().task(refused.id)!).ok).toBe(false);
  expect(db().task(refused.id)!.status).toBe("cancelled");
});

test("a cancelled child stops the run it started, and the attempt records the refusal", async () => {
  const child = pair();
  const { done } = await running(child);
  cancel(child.id, me);
  await done;
  expect(wrote()).toBe(false);
  expect(db().task(child.id)!.status).toBe("cancelled");
  expect(attempts(child.id).every((entry) => entry.state === "revoked" || entry.state === "failed")).toBe(true);
});

test("a second process reopening the database expires the permission the first one issued", async () => {
  const child = pair();
  const file = join(home, "vicbot-v1.db");
  const first = openAttempt(db().task(child.id)!, Date.now(), "issued before the crash");
  expect(first.state).toBe("issued");
  // A real second process: the in-process case above cannot show that the sweep is a property of the
  // record rather than of a module-level variable, and the third review asked for exactly that.
  const script = join(home, "sweep.ts");
  await Bun.write(script, [
    'import { Store, useStore } from ' + JSON.stringify(join(import.meta.dir, "..", "src", "store.ts")) + ';',
    'import { attemptById, sweepAttempts } from ' + JSON.stringify(join(import.meta.dir, "..", "src", "engine", "attempt.ts")) + ';',
    'useStore(new Store(process.env.VICBOT_DB!));',
    'const swept = sweepAttempts();',
    "const row = attemptById(process.env.VICBOT_ATTEMPT!)!;",
    'console.log(JSON.stringify({ swept, state: row.state, reason: row.reason }));',
  ].join("\n"));
  db().db.close();
  const proc = Bun.spawn([process.execPath, script], {
    cwd: home,
    env: { ...process.env, VICBOT_DB: file, VICBOT_ATTEMPT: first.attemptId, VICBOT_HOME: home, VICBOT_MEMORY_DIR: join(home, "memory") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(proc.stdout as ReadableStream<Uint8Array>).text();
  const err = await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
  const code = await proc.exited;
  expect(err).toBe("");
  expect(code).toBe(0);
  expect(JSON.parse(out.trim()) as { swept: number; state: string; reason: string }).toMatchObject({
    swept: 1,
    state: "expired",
    reason: "the process that issued this attempt is gone",
  });
  // And the reopened record is the authority: the old attempt cannot be named to run again.
  useStore(new Store(file));
  expect(attemptById(first.attemptId)!.state).toBe("expired");
  expect(permitFor(db().task(child.id)!, { attemptId: first.attemptId }).ok).toBe(false);
  const resumed = openAttempt(db().task(child.id)!, Date.now(), "after the restart");
  expect(resumed.seq).toBe(first.seq + 1);
  expect(permitFor(db().task(child.id)!, { attemptId: resumed.attemptId }).ok).toBe(true);
});

test("an explicit retry after a revocation opens a new attempt, and the old event still does not", async () => {
  const child = pair();
  openAttempt(db().task(child.id)!, Date.now(), "queued");
  revokeAttempt(child.id, "permission withdrawn");
  // The queued start that was already in the inbox is still refused for what it is: a stale event.
  const before = attempts(child.id).length;
  expect(mayOpenAttempt(db().task(child.id)!, ["start"]).ok).toBe(false);
  // A person's retry is the only kind of event that may reopen it, and it is judged as one.
  expect(mayOpenAttempt(db().task(child.id)!, ["retry"]).ok).toBe(true);
  db().transition(child.id, ["queued", "working", "blocked"], "queued", {}, "retry after revocation");
  const reopened = openAttempt(db().task(child.id)!, Date.now(), "a person asked to try again", "retry");
  expect(attempts(child.id)).toHaveLength(before + 1);
  expect(attemptById(reopened.attemptId)!.state).toBe("issued");
  expect(permitFor(db().task(child.id)!, { attemptId: reopened.attemptId }).ok).toBe(true);
});

test("the four children the flag can meet are told apart: ordinary, refused, revoked and new", async () => {
  setFlag("bots.ephemeral", false);
  const ordinary = pair();
  setFlag("bots.ephemeral", true);
  const fresh = pair();
  const revoked = pair();
  const attempt = openAttempt(db().task(revoked.id)!, Date.now(), "about to be revoked");
  revokeAttempt(revoked.id, "the temporary bot was revoked");
  expect(attemptById(attempt.attemptId)!.state).toBe("revoked");
  // Ordinary: created while the feature was off, so it keeps the basis it was created with.
  expect(db().task(ordinary.id)!.meta.ephemeralLegacy).toBe("1");
  expect(childGate(db().task(ordinary.id)!).ok).toBe(true);
  // New: has a live instance, so it runs under its own grant.
  expect(childGate(db().task(fresh.id)!).ok).toBe(true);
  // Revoked: the attempt is dead, so the executor refuses it — and the gate is not what decides that.
  // A flag cannot revive it either, which is the property the whole row is about.
  expect(permitFor(db().task(revoked.id)!, { attemptId: attempt.attemptId }).ok).toBe(false);
  setFlag("bots.ephemeral", false);
  setFlag("bots.ephemeral", true);
  expect(attemptById(attempt.attemptId)!.state).toBe("revoked");
  expect(permitFor(db().task(revoked.id)!, { attemptId: attempt.attemptId }).ok).toBe(false);
  // The ordinary child is unaffected by that cycle: its basis was never an instance.
  expect(childGate(db().task(ordinary.id)!).ok).toBe(true);
});
