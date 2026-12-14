import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { message } from "../src/engine/tasks";
import { allDelegations, delegate, delegatedCaps, PERSON, revokeDelegation } from "../src/context/delegation";
import { attemptById, currentAttempt, effectiveGrant, markRunning, openAttempt, revokeAttempt, sweepAttempts } from "../src/engine/attempt";
import { outputs } from "../src/bots/ephemeral";
import { loadHarnesses } from "../src/harness/registry";
import { resetFlags, setFlag } from "../src/flags";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * M9.4: one batch, one authority — and two loans from two sources.
 *
 * The sixth recheck found the last two places where a shortcut outlived its reason. `wake` asked "did any
 * event in this batch come from the person" instead of "did *this verification* come from the person", so
 * a note about table fonts authorised a revoked attempt's candidate; and `delegate` deduplicated on
 * target, folder and capability without the source, so the parent's loan and the person's loan were one
 * row that either withdrawal killed.
 *
 * The batches below go through the real queue (`enqueue` → `claimInbox` → `wake`), because the defect was
 * in how a batch is read, not in a function called directly.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me = { device: "test", scope: "full" as const };

let home = "";
const loaded = loadHarnesses();

beforeEach(async () => {
  await loaded;
  home = mkdtempSync(join(tmpdir(), "vicbot-m94-"));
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

const empty = () => ({ acceptance: [] as [], constraints: [] as [], artifacts: [] as [] });
const notices = (parentId: string) => db().inbox(parentId).filter((entry) => entry.kind === "child").length;
const findings = (taskId: string) => outputs(taskId).length;

function pair(name: string, parentRoute: "build" | "explore" = "build"): { parent: Task; child: Task } {
  const base = join(home, name);
  const parentCwd = join(base, "parent");
  const childCwd = join(parentCwd, "work");
  for (const path of [parentCwd, childCwd]) mkdirSync(path, { recursive: true });
  const parent = createTask({ goal: `inspect ${name}`, route: parentRoute, effort: "quick", cwd: parentCwd });
  const child = createTask({ goal: "#null:write=synthetic.txt", route: "build", effort: "quick", cwd: childCwd, parent: db().task(parent.id)!, contract: empty() });
  return { parent: db().task(parent.id)!, child: db().task(child.id)! };
}

/** Stages a candidate produced by an attempt, then withdraws that attempt. */
function staleCandidate(child: Task, text = "candidate from a previous task attempt"): { attemptId: string } {
  const attempt = openAttempt(db().task(child.id)!, Date.now(), "the attempt that produced the candidate");
  markRunning(attempt.attemptId, `synthetic_${attempt.attemptId}`);
  db().patchTask(child.id, {
    meta: { ...db().task(child.id)!.meta, pendingResult: text, pendingAttempt: attempt.attemptId, pendingSince: String(Date.now()) },
  });
  revokeAttempt(child.id, "the attempt was withdrawn before the check");
  db().transition(child.id, ["working"], "queued", {}, "the verification is still pending");
  return { attemptId: attempt.attemptId };
}

const drain = async (taskId: string): Promise<string[]> => {
  const batch = db().claimInbox(taskId);
  await wake(taskId, batch);
  return batch.map((event) => `${event.kind}-${String(event.payload.initiator ?? "engine")}`);
};

// ── P0: the batch's unrelated events cannot authorise a stale verification ─────────────

test("an engine verification alone is refused, the candidate is dropped, and the parent hears once", async () => {
  const { parent, child } = pair("plain");
  const { attemptId } = staleCandidate(child);
  db().enqueue(child.id, "verify", {});
  const batch = await drain(child.id);
  expect(batch).toEqual(["verify-engine"]);
  const after = db().task(child.id)!;
  expect(after.status).toBe("blocked");
  expect(after.result).toBeNull();
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(1);
  // The candidate is not published, and it is still attributed to the attempt that produced it: a person
  // may ask for that exact check later, and that is the one path allowed to publish it.
  expect(after.meta.pendingResult).toBe("candidate from a previous task attempt");
  expect(after.meta.pendingAttempt).toBe(attemptId);
  expect(db().events(child.id).some((entry) => entry.event.kind === "permit" && (entry.event as { reason?: string }).reason?.includes("revoked"))).toBe(true);
  expect(attemptById(attemptId)!.state).toBe("revoked");
});

test("a person's unrelated note in the same batch does not authorise the check, and is still handled", async () => {
  const { parent, child } = pair("note");
  const { attemptId } = staleCandidate(child);
  db().enqueue(child.id, "verify", {});
  message(child.id, "Please use a larger font for the next table.", "push", me);
  const batch = await drain(child.id);
  expect(batch).toEqual(["verify-engine", "note-person"]);
  const after = db().task(child.id)!;
  // The old candidate is not this task's answer — and the person's message was not swallowed by the
  // stale verification: it was carried into a turn of its own, which is what produced the notice.
  expect(after.result).not.toBe("candidate from a previous task attempt");
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(1);
  expect(attemptById(attemptId)!.state).toBe("revoked");
  expect(db().notes(child.id, "queued")).toHaveLength(0);
});

test("the order inside the batch does not matter: the note first is the same answer", async () => {
  const { parent, child } = pair("note-first");
  staleCandidate(child);
  message(child.id, "Please use a larger font for the next table.", "push", me);
  db().enqueue(child.id, "verify", {});
  const batch = await drain(child.id);
  expect(batch).toEqual(["note-person", "verify-engine"]);
  const after = db().task(child.id)!;
  expect(after.result).not.toBe("candidate from a previous task attempt");
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(1);
});

test("a person's start in the same batch does not authorise the check either", async () => {
  const { parent, child } = pair("start");
  staleCandidate(child);
  db().enqueue(child.id, "verify", {});
  db().enqueue(child.id, "start", { initiator: "person" });
  await drain(child.id);
  const after = db().task(child.id)!;
  expect(after.result).toBeNull();
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(1);
  expect(after.status).toBe("blocked");
  // A start after a revocation is what the person's own next turn looks like; it cannot renew a
  // permission by arriving, which is the M9.1 rule this stage does not weaken.
  expect(after.statusReason ?? "").toContain("revoked");
});

test("an explicit person verification is the one thing that may reopen the check, and it publishes once", async () => {
  const { parent, child } = pair("explicit");
  const { attemptId } = staleCandidate(child);
  db().enqueue(child.id, "verify", { initiator: "person" });
  const batch = await drain(child.id);
  expect(batch).toEqual(["verify-person"]);
  const after = db().task(child.id)!;
  expect(after.status).toBe("done");
  expect(after.result).toBe("candidate from a previous task attempt");
  expect(findings(child.id)).toBe(1);
  expect(notices(parent.id)).toBe(1);
  expect(attemptById(attemptId)!.state).toBe("revoked");
  expect(after.meta.pendingResult).toBeUndefined();
});

test("a restart still publishes the candidate that its swept attempt produced", async () => {
  const { parent, child } = pair("restart");
  const attempt = openAttempt(db().task(child.id)!, Date.now(), "the attempt that produced the candidate");
  markRunning(attempt.attemptId, `synthetic_${attempt.attemptId}`);
  db().patchTask(child.id, {
    meta: { ...db().task(child.id)!.meta, pendingResult: "candidate from before the restart", pendingAttempt: attempt.attemptId, pendingSince: String(Date.now()) },
  });
  expect(sweepAttempts()).toBeGreaterThan(0);
  db().transition(child.id, ["working"], "queued", {}, "recovering after a restart");
  db().enqueue(child.id, "verify", {});
  await drain(child.id);
  const after = db().task(child.id)!;
  expect(after.status).toBe("done");
  expect(after.result).toBe("candidate from before the restart");
  expect(findings(child.id)).toBe(1);
  expect(notices(parent.id)).toBe(1);
});

test("an answer in the batch is not a verification, and cannot authorise one", async () => {
  const { parent, child } = pair("answer");
  staleCandidate(child);
  db().enqueue(child.id, "verify", {});
  db().enqueue(child.id, "answer", { ask: "which table?", text: "the second one", initiator: "person" });
  const batch = await drain(child.id);
  expect(batch).toEqual(["verify-engine", "answer-person"]);
  const after = db().task(child.id)!;
  expect(after.result).not.toBe("candidate from a previous task attempt");
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(1);
});

// ── P1: two sources are two loans, each revocable on its own ──────────────────────────

const loans = (taskId: string) => allDelegations(taskId);

test("a parent's loan and the person's loan are two records, and each one alone is enough to write", async () => {
  const { child } = pair("two-sources");
  const parentLoan = loans(child.id)[0]!;
  const personLoan = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  expect(personLoan.ok).toBe(true);
  if (!personLoan.ok) return;
  expect(personLoan.delegation.id).not.toBe(parentLoan.id);
  expect(loans(child.id)).toHaveLength(2);
  expect(loans(child.id).map((entry) => entry.fromTaskId).sort()).toEqual([PERSON, db().task(child.id)!.parentId!].sort());

  // Withdrawing the parent's leaves the person's, so the work still runs and the file is written.
  revokeDelegation(parentLoan.id, "the parent's loan was withdrawn");
  expect(delegatedCaps(db().task(child.id)!)).toEqual(["write"]);
  expect(effectiveGrant(db().task(child.id)!).grant.caps.write).toBe(true);
  db().enqueue(child.id, "start", {});
  await drain(child.id);
  expect(existsSync(join(db().task(child.id)!.cwd, "synthetic.txt"))).toBe(true);
  expect(db().task(child.id)!.status).toBe("done");
});

test("withdrawing only the person's loan leaves the parent's, and the file is written", async () => {
  const { child } = pair("two-sources-person");
  const parentLoan = loans(child.id)[0]!;
  const personLoan = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  expect(personLoan.ok).toBe(true);
  if (!personLoan.ok) return;
  revokeDelegation(personLoan.delegation.id, "the person's loan was withdrawn");
  expect(delegatedCaps(db().task(child.id)!)).toEqual(["write"]);
  expect(loans(child.id).filter((entry) => entry.revokedAt === null)).toHaveLength(1);
  expect(loans(child.id).find((entry) => entry.revokedAt === null)!.id).toBe(parentLoan.id);
  db().enqueue(child.id, "start", {});
  await drain(child.id);
  expect(existsSync(join(db().task(child.id)!.cwd, "synthetic.txt"))).toBe(true);
  expect(db().task(child.id)!.status).toBe("done");
});

test("withdrawing both loans leaves nothing, and the run is refused before the tool writes", async () => {
  const { parent, child } = pair("two-sources-both");
  const parentLoan = loans(child.id)[0]!;
  const personLoan = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  expect(personLoan.ok).toBe(true);
  if (!personLoan.ok) return;
  revokeDelegation(parentLoan.id, "the parent's loan was withdrawn");
  revokeDelegation(personLoan.delegation.id, "the person's loan was withdrawn");
  expect(delegatedCaps(db().task(child.id)!)).toEqual([]);
  db().enqueue(child.id, "start", {});
  await drain(child.id);
  expect(existsSync(join(db().task(child.id)!.cwd, "synthetic.txt"))).toBe(false);
  expect(db().task(child.id)!.status).toBe("blocked");
  expect(notices(parent.id)).toBe(1);
});

test("asking again for the same loan from the same source is idempotent", async () => {
  const { child } = pair("idempotent");
  const first = loans(child.id)[0]!;
  const again = delegate({ from: db().task(db().task(child.id)!.parentId!)!, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd });
  expect(again.ok).toBe(true);
  if (!again.ok) return;
  expect(again.delegation.id).toBe(first.id);
  expect(loans(child.id)).toHaveLength(1);
  // The person's identical loan is a different record, and repeating it is idempotent in its own right.
  const person = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  const personAgain = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  expect(person.ok && personAgain.ok).toBe(true);
  if (!person.ok || !personAgain.ok) return;
  expect(personAgain.delegation.id).toBe(person.delegation.id);
  expect(loans(child.id)).toHaveLength(2);
});
