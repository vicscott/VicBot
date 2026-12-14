import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { finish, wake } from "../src/engine/loop";
import { settle } from "../src/engine/settle";
import { cancel } from "../src/engine/tasks";
import {
  attemptById,
  attempts,
  currentAttempt,
  effectiveGrant,
  markRunning,
  openAttempt,
  permitFor,
  permissionProblem,
  revokeAttempt,
  sweepAttempts,
} from "../src/engine/attempt";
import { PERSON, allDelegations, delegate, delegatedCaps, revokeDelegation } from "../src/context/delegation";
import { outputs } from "../src/bots/ephemeral";
import { loadHarnesses } from "../src/harness/registry";
import { resetFlags, setFlag } from "../src/flags";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { InboxEvent, Task } from "../src/types";

/**
 * M9.3: the combination rows the fifth recheck found.
 *
 * M9.2 taught the gate to ask "was this granted" and gave the engine an explicit way to lend. What it
 * left in place was the older habit underneath: a child still inherited its parent's *role* capabilities,
 * so revoking or expiring the loan changed nothing observable — `delegatedCaps` went empty, the file was
 * written anyway, and every limit the delegation table exists for was decorative. And on the publishing
 * side, `settle` checked identity but not permission, and a verify message could re-attribute an old
 * candidate to a fresh attempt.
 *
 * The cases below are the reviewer's rows, plus the positives they asked to keep: a real parent loan, a
 * person's own loan, a person-created build task, and an independent authorisation that still holds.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me = { device: "test", scope: "full" as const };

let home = "";
const loaded = loadHarnesses();

beforeEach(async () => {
  await loaded;
  home = mkdtempSync(join(tmpdir(), "vicbot-m93-"));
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

const start = (taskId: string, kind: InboxEvent["kind"] = "start", payload: Record<string, unknown> = {}): InboxEvent[] => [
  { id: 1, taskId, kind, payload, dedupe: `${kind}:${taskId}:${Date.now()}`, status: "claimed", createdAt: Date.now() },
];
const empty = () => ({ acceptance: [] as [], constraints: [] as [], artifacts: [] as [] });
const notices = (parentId: string) => db().inbox(parentId).filter((entry) => entry.kind === "child").length;
const findings = (taskId: string) => outputs(taskId).length;

/**
 * A parent and a build child, each in its own folder. `sibling` puts the child's folder beside the
 * parent's rather than inside it, which is the case a delegation may not cover.
 */
function pair(name: string, parentRoute: "build" | "explore" | "operate" = "build", layout: "inside" | "sibling" = "inside"): { parent: Task; child: Task } {
  const base = join(home, name);
  const parentCwd = join(base, "parent");
  const childCwd = layout === "inside" ? join(parentCwd, "work") : join(base, "sibling");
  for (const path of [parentCwd, childCwd]) mkdirSync(path, { recursive: true });
  const parent = createTask({ goal: `inspect ${name}`, route: parentRoute, effort: "quick", cwd: parentCwd });
  const child = createTask({
    goal: "#null:write=synthetic.txt",
    route: "build",
    effort: "quick",
    cwd: childCwd,
    parent: db().task(parent.id)!,
    contract: empty(),
  });
  return { parent: db().task(parent.id)!, child: db().task(child.id)! };
}

const wrote = (child: Task) => existsSync(join(child.cwd, "synthetic.txt"));

// ── P0-1: the delegation is the child's ceiling, not a decoration on it ────────────────

test("a valid parent loan is the only reason the child may write, and the write lands", async () => {
  const { child } = pair("valid");
  expect(delegatedCaps(db().task(child.id)!)).toEqual(["write"]);
  expect(effectiveGrant(db().task(child.id)!).grant.caps.write).toBe(true);
  await wake(child.id, start(child.id));
  expect(wrote(db().task(child.id)!)).toBe(true);
  expect(db().task(child.id)!.status).toBe("done");
});

test("revoking the only loan takes write away, and the file is never written", async () => {
  const { parent, child } = pair("revoked");
  const loan = allDelegations(child.id)[0]!;
  revokeDelegation(loan.id, "withdrawn before the run");
  expect(delegatedCaps(db().task(child.id)!)).toEqual([]);
  // The parent's role still holds write. That is a ceiling, not a grant to this child.
  expect(db().task(parent.id)!.route).toBe("build");
  expect(effectiveGrant(db().task(child.id)!).grant.caps.write).toBe(false);
  await wake(child.id, start(child.id));
  expect(wrote(db().task(child.id)!)).toBe(false);
  expect(db().task(child.id)!.status).toBe("blocked");
  expect(db().task(child.id)!.statusReason).toContain("no authorisation to write");
  expect(notices(parent.id)).toBe(1);
});

test("an expired loan is not a licence either", async () => {
  const { parent, child } = pair("expired");
  const loan = allDelegations(child.id)[0]!;
  db().db.query("UPDATE task_delegation SET expires_at = ? WHERE id = ?").run(Date.now() - 1_000, loan.id);
  expect(delegatedCaps(db().task(child.id)!)).toEqual([]);
  await wake(child.id, start(child.id));
  expect(wrote(db().task(child.id)!)).toBe(false);
  expect(db().task(child.id)!.status).toBe("blocked");
  expect(notices(parent.id)).toBe(1);
});

test("a child working outside its parent's folder gets no loan, and writes nothing", async () => {
  const { child } = pair("outside", "build", "sibling");
  expect(allDelegations(child.id)).toHaveLength(0);
  expect(effectiveGrant(db().task(child.id)!).grant.caps.write).toBe(false);
  await wake(child.id, start(child.id));
  expect(wrote(db().task(child.id)!)).toBe(false);
  expect(db().task(child.id)!.status).toBe("blocked");
});

test("a loan from the person is a source of its own, and it survives the parent losing write", async () => {
  const { parent, child } = pair("person", "explore");
  // A research conversation cannot lend write; the person can lend it to this one child.
  expect(allDelegations(child.id)).toHaveLength(0);
  const loan = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  expect(loan.ok).toBe(true);
  expect(effectiveGrant(db().task(child.id)!).grant.caps.write).toBe(true);
  await wake(child.id, start(child.id));
  expect(wrote(db().task(child.id)!)).toBe(true);
  expect(db().task(child.id)!.status).toBe("done");
  expect(notices(parent.id)).toBe(1);
});

test("withdrawing the person's loan stops the run before the tool writes", async () => {
  const { child } = pair("person-midrun", "explore");
  const loan = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  expect(loan.ok).toBe(true);
  const work = wake(child.id, start(child.id));
  for (let i = 0; i < 400 && !currentAttempt(child.id); i += 1) await Bun.sleep(2);
  expect(currentAttempt(child.id)).not.toBeNull();
  if (loan.ok) revokeDelegation(loan.delegation.id, "withdrawn while the run was in flight");
  await work;
  expect(wrote(db().task(child.id)!)).toBe(false);
  expect(db().task(child.id)!.result).toBeNull();
  expect(db().task(child.id)!.status).toBe("blocked");
  expect(findings(child.id)).toBe(0);
});

test("a build task the person started needs no loan, and an independent loan is unaffected by another's withdrawal", async () => {
  const own = createTask({ goal: "make the report", route: "build", effort: "quick", cwd: home });
  expect(effectiveGrant(db().task(own.id)!).grant.caps.write).toBe(true);
  expect(allDelegations(own.id)).toHaveLength(0);
  // Two children of a research conversation: one person loan each, one withdrawn.
  const first = pair("independent-a", "explore");
  const second = pair("independent-b", "explore");
  const a = delegate({ from: PERSON, to: db().task(first.child.id)!, caps: ["write"], workspace: db().task(first.child.id)!.cwd, by: "person" });
  const b = delegate({ from: PERSON, to: db().task(second.child.id)!, caps: ["write"], workspace: db().task(second.child.id)!.cwd, by: "person" });
  expect(a.ok && b.ok).toBe(true);
  if (a.ok) revokeDelegation(a.delegation.id, "one of the two was withdrawn");
  expect(effectiveGrant(db().task(first.child.id)!).grant.caps.write).toBe(false);
  expect(effectiveGrant(db().task(second.child.id)!).grant.caps.write).toBe(true);
  await wake(second.child.id, start(second.child.id));
  expect(wrote(db().task(second.child.id)!)).toBe(true);
  expect(db().task(second.child.id)!.status).toBe("done");
});

test("external reach is lent the same way, and refused without a loan", async () => {
  // An operator parent holds external; a research parent does not.
  mkdirSync(join(home, "op"), { recursive: true });
  mkdirSync(join(home, "res", "work"), { recursive: true });
  const operator = createTask({ goal: "call the endpoint", route: "operate", effort: "quick", cwd: home });
  const fromOperator = createTask({ goal: "reach the API", route: "operate", effort: "quick", cwd: join(home, "op"), parent: db().task(operator.id)!, contract: empty() });
  expect(effectiveGrant(db().task(fromOperator.id)!).grant.caps.external).toBe(true);
  const research = createTask({ goal: "inspect", route: "explore", effort: "quick", cwd: join(home, "res") });
  const fromResearch = createTask({ goal: "reach the API", route: "operate", effort: "quick", cwd: join(home, "res", "work"), parent: db().task(research.id)!, contract: empty() });
  expect(effectiveGrant(db().task(fromResearch.id)!).grant.caps.external).toBe(false);
  // The refusal is stated once an attempt exists, which is the moment the authorisation is used.
  const permitted = openAttempt(db().task(fromOperator.id)!, Date.now(), "an operator child under an operator parent");
  expect(permitFor(db().task(fromOperator.id)!, { attemptId: permitted.attemptId }).ok).toBe(true);
  const refused = openAttempt(db().task(fromResearch.id)!, Date.now(), "an operator child under a research parent");
  expect(permissionProblem(db().task(fromResearch.id)!)).toContain("no authorisation to external");
  expect(permitFor(db().task(fromResearch.id)!, { attemptId: refused.attemptId }).ok).toBe(false);
});

// ── P0-2: permission at the write, and the candidate keeps its owner ──────────────────

/** A task parked in `working` with an attempt that has a synthetic run, as a worker's turn leaves it. */
function working(task: Task): string {
  db().transition(task.id, ["queued", "needs_route"], "working", {}, "independent test");
  const attempt = openAttempt(db().task(task.id)!, Date.now(), "the run that is working");
  markRunning(attempt.attemptId, `run_${attempt.seq}`);
  return attempt.attemptId;
}

test("an executor submission is refused when the permission behind it was withdrawn, even with a valid attempt", () => {
  const { parent, child } = pair("submit", "explore");
  const loan = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  expect(loan.ok).toBe(true);
  const attemptId = working(child);
  if (loan.ok) revokeDelegation(loan.delegation.id, "withdrawn before the submission");
  expect(permissionProblem(db().task(child.id)!)).not.toBeNull();
  settle(child.id, "done", "late submission", { result: "candidate submitted after the loan was withdrawn" }, { attemptId, actor: "executor" });
  const after = db().task(child.id)!;
  expect(after.status).toBe("working");
  expect(after.result).toBeNull();
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(0);
  expect(attemptById(attemptId)!.state).toBe("running");
  // And the next dispatch does not sneak through: the permission is gone, so it parks.
  return wake(child.id, start(child.id)).then(() => {
    expect(db().task(child.id)!.status).toBe("blocked");
    expect(findings(child.id)).toBe(0);
    expect(notices(parent.id)).toBe(1);
  });
});

test("an executor submission with the permission intact still publishes exactly once", () => {
  const { parent, child } = pair("submit-valid", "explore");
  const loan = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  expect(loan.ok).toBe(true);
  const attemptId = working(child);
  settle(child.id, "done", "accepted", { result: "the accepted summary of the work" }, { attemptId, actor: "executor" });
  const after = db().task(child.id)!;
  expect(after.status).toBe("done");
  expect(after.result).toBe("the accepted summary of the work");
  expect(findings(child.id)).toBe(1);
  expect(notices(parent.id)).toBe(1);
  expect(attemptById(attemptId)!.state).toBe("succeeded");
});

test("a legal cancellation and a legal block still end the task once, whatever the loans say", () => {
  const { parent, child } = pair("management", "explore");
  const loan = delegate({ from: PERSON, to: db().task(child.id)!, caps: ["write"], workspace: db().task(child.id)!.cwd, by: "person" });
  if (loan.ok) revokeDelegation(loan.delegation.id, "withdrawn");
  working(child);
  cancel(child.id, me);
  expect(db().task(child.id)!.status).toBe("cancelled");
  expect(notices(parent.id)).toBe(1);
  const second = pair("management-block", "explore");
  settle(second.child.id, "blocked", "the reviewer is not installed");
  settle(second.child.id, "blocked", "still not installed");
  expect(notices(second.parent.id)).toBe(1);
});

test("an old candidate cannot be re-attributed to a new attempt by a plain verify message", async () => {
  const { parent, child } = pair("candidate-superseded");
  const first = working(child);
  const work = finish(db().task(child.id)!, null, "candidate produced by the first attempt", false, first);
  expect(db().task(child.id)!.status).toBe("verifying");
  const second = openAttempt(db().task(child.id)!, Date.now(), "a replacement that produced nothing");
  await Promise.all([wake(child.id, start(child.id, "verify")), work]);
  const after = db().task(child.id)!;
  expect(after.status).toBe("blocked");
  expect(after.result).toBeNull();
  expect(findings(child.id)).toBe(0);
  expect(notices(parent.id)).toBe(1);
  expect(db().task(child.id)!.meta.pendingResult).toBeUndefined();
  // The replacement was never closed by the old execution, and never published for it either.
  expect(attemptById(second.attemptId)!.state).toBe("issued");
});

test("a revoked attempt's candidate is dropped, not handed to the next one", async () => {
  const { parent, child } = pair("candidate-revoked");
  const first = working(child);
  const work = finish(db().task(child.id)!, null, "candidate produced before the revocation", false, first);
  revokeAttempt(child.id, "withdrawn during verification");
  openAttempt(db().task(child.id)!, Date.now(), "a replacement with no result");
  await Promise.all([wake(child.id, start(child.id, "verify")), work]);
  const after = db().task(child.id)!;
  expect(after.status).toBe("blocked");
  expect(after.result).toBeNull();
  expect(findings(child.id)).toBe(0);
  expect(after.meta.pendingResult).toBeUndefined();
});

test("a candidate whose attempt was swept by a restart is published by the attempt that checks it", async () => {
  const { parent, child } = pair("candidate-recovered");
  const first = working(child);
  db().patchTask(child.id, {
    result: null,
    meta: { ...db().task(child.id)!.meta, pendingResult: "candidate the dead turn produced", pendingAttempt: first, pendingSince: String(Date.now()) },
  });
  expect(sweepAttempts()).toBeGreaterThan(0);
  expect(attemptById(first)!.state).toBe("expired");
  db().transition(child.id, ["working"], "queued", {}, "recovering after a restart");
  await wake(child.id, start(child.id, "verify"));
  const after = db().task(child.id)!;
  expect(after.status).toBe("done");
  expect(after.result).toBe("candidate the dead turn produced");
  expect(findings(child.id)).toBe(1);
  expect(notices(parent.id)).toBe(1);
  expect(attempts(child.id)[0]!.state).toBe("succeeded");
});

test("a person asking for the check again may hand the candidate to a new attempt", async () => {
  const { child } = pair("candidate-person");
  const first = working(child);
  db().patchTask(child.id, {
    result: null,
    meta: { ...db().task(child.id)!.meta, pendingResult: "candidate the person wants checked", pendingAttempt: first, pendingSince: String(Date.now()) },
  });
  revokeAttempt(child.id, "stopped, then the person asked again");
  db().transition(child.id, ["working"], "queued", {}, "the person asked for the check");
  await wake(child.id, start(child.id, "verify", { initiator: "person" }));
  const after = db().task(child.id)!;
  expect(after.status).toBe("done");
  expect(after.result).toBe("candidate the person wants checked");
  expect(findings(child.id)).toBe(1);
});

test("an old refusal does not delete a candidate a newer attempt has staged", async () => {
  const { child } = pair("candidate-ownership");
  const first = working(child);
  const newer = openAttempt(db().task(child.id)!, Date.now(), "a newer attempt stages its own candidate");
  db().patchTask(child.id, {
    meta: { ...db().task(child.id)!.meta, pendingResult: "candidate owned by the newer attempt", pendingAttempt: newer.attemptId, pendingSince: String(Date.now()) },
  });
  // The older attempt is refused for being superseded; its cleanup must leave the newer candidate alone.
  await finish(db().task(child.id)!, null, "late text from the old attempt", false, first);
  expect(db().task(child.id)!.meta.pendingResult).toBe("candidate owned by the newer attempt");
  expect(db().task(child.id)!.meta.pendingAttempt).toBe(newer.attemptId);
  expect(db().task(child.id)!.result).toBeNull();
});
