import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { grantForTask, narrowGrant, type Grant } from "../src/context/scope";
import { createTask } from "../src/engine/create";
import { settle } from "../src/engine/settle";
import { seedTemplates } from "../src/templates";
import { setFlag } from "../src/flags";
import { childBot } from "../src/bots/child";
import { charge, children, ephemeral, finish, mayWriteWiki, outputs, spawnEphemeral, submit, sweepOrphans } from "../src/bots/ephemeral";
import type { Task } from "../src/types";

const MINUTE = 60_000;
// The suite shares one process: a memory root left pointing at a deleted temp directory makes the next
// file fail for a reason that has nothing to do with what it tests.
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-ephemeral-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
});

function task(over: Partial<Task> & { id: string }): Task {
  return {
    title: over.id,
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
    budget: { toolCalls: 20, minutes: 20, cost: 2 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  } as Task;
}

/** The parent conversation exists in the store, as it would when a task spawns a helper. */
function parent(over: Partial<Task> = {}): Grant {
  const row = task({ id: "tparent01", role: "chat", ...over });
  db().putTask(row);
  return grantForTask(row);
}

type Spec = Parameters<typeof spawnEphemeral>[1];

function spec(over: Partial<Spec> = {}): Spec {
  return {
    parentId: "tparent01",
    objective: "check the statistics",
    allowedRefs: ["conv:tparent01"],
    tools: ["read"],
    role: "temporary",
    budget: { toolCalls: 5, minutes: 5, cost: 0.5 },
    expiresAt: Date.now() + 10 * MINUTE,
    output: { accepts: ["findings", "evidence", "memory"] },
    ...over,
  };
}

test("a child is bounded by its parent, and a wider scope is refused", () => {
  const grant = parent();
  const ok = spawnEphemeral(grant, spec());
  expect(ok.problems).toEqual([]);
  expect(ok.bot!.grant.scopes).toEqual(["conv:tparent01"]);
  // A scope the parent never held is not a request, it is an escalation.
  const wider = spawnEphemeral(grant, spec({ allowedRefs: ["conv:tparent01", "proj:p7"] }));
  expect(wider.bot).toBeNull();
  expect(wider.problems.join(" ")).toContain("scope not held by the parent");
});

test("a child cannot reach another conversation, even when its parent could", () => {
  const grant = parent();
  const child = spawnEphemeral(grant, spec()).bot!;
  const refused = submit(child.instanceId, { kind: "evidence", ref: "conv:tsibling1", body: "a finding from a conversation I was not given" });
  expect(refused.accepted).toBe(false);
  expect(refused.problems.join(" ")).toContain("outside this child's scope");
  expect(outputs(child.instanceId)).toHaveLength(0);
});

test("a budget is spent, never clamped", () => {
  const child = spawnEphemeral(parent(), spec()).bot!;
  expect(charge(child.instanceId, { toolCalls: 4 }).ok).toBe(true);
  const over = charge(child.instanceId, { toolCalls: 2 });
  expect(over.ok).toBe(false);
  expect(over.problem).toContain("budget is spent");
  // The refused charge did not move the counter.
  expect(ephemeral(child.instanceId)!.used.toolCalls).toBe(4);
});

test("an expired child cannot hand back a late result", () => {
  const child = spawnEphemeral(parent(), spec({ expiresAt: Date.now() + 1000 })).bot!;
  const late = submit(child.instanceId, { kind: "findings", ref: "conv:tparent01", body: "found it" }, Date.now() + 5000);
  expect(late.accepted).toBe(false);
  expect(late.bot!.status).toBe("expired");
  expect(late.problems.join(" ")).toContain("late result is not written");
  expect(outputs(child.instanceId)).toHaveLength(0);
});

test("cancelling ends it, and a submission that raced the cancel is refused", () => {
  const child = spawnEphemeral(parent(), spec()).bot!;
  finish(child.instanceId, "cancelled", "the person stopped it");
  const late = submit(child.instanceId, { kind: "findings", ref: "conv:tparent01", body: "almost done" });
  expect(late.accepted).toBe(false);
  expect(late.bot!.status).toBe("cancelled");
  expect(outputs(child.instanceId)).toHaveLength(0);
});

test("a finished child keeps its outputs and its audit row", () => {
  const child = spawnEphemeral(parent(), spec()).bot!;
  expect(submit(child.instanceId, { kind: "findings", ref: "conv:tparent01", body: "a real finding" }).accepted).toBe(true);
  finish(child.instanceId, "done");
  expect(outputs(child.instanceId)).toHaveLength(1);
  expect(children("tparent01")[0]!.status).toBe("done");
  expect(ephemeral(child.instanceId)!.endedAt).not.toBeNull();
});

test("too many children is refused before anything runs", () => {
  const grant = parent();
  for (let i = 0; i < 4; i += 1) {
    expect(spawnEphemeral(grant, spec({ objective: `task ${i + 1}` })).problems).toEqual([]);
  }
  const fifth = spawnEphemeral(grant, spec({ objective: "one more" }));
  expect(fifth.bot).toBeNull();
  expect(fifth.problems.join(" ")).toContain("already running");
});

test("a chain of temporary bots stops at two levels", () => {
  const grant = parent();
  const first = spawnEphemeral(grant, spec()).bot!;
  const second = spawnEphemeral(first.grant, spec({ parentId: first.instanceId, objective: "grandchild" })).bot;
  expect(second).not.toBeNull();
  const third = spawnEphemeral(second!.grant, spec({ parentId: second!.instanceId, objective: "great-grandchild" }));
  expect(third.bot).toBeNull();
  expect(third.problems.join(" ")).toContain("the limit");
});

test("a past deadline and a missing budget are refusals, not quiet repairs", () => {
  const grant = parent();
  expect(spawnEphemeral(grant, spec({ expiresAt: Date.now() - 1 })).problems.join(" ")).toContain("deadline");
  expect(spawnEphemeral(grant, spec({ budget: { toolCalls: 0, minutes: 1, cost: 0 } })).problems.join(" ")).toContain("real budget");
  // A child without a scope at all has nothing it may read, which is a refusal rather than a child.
  const scopeless = spawnEphemeral(narrowGrant(grant, { scopes: [] }), spec({ allowedRefs: [] }));
  expect(scopeless.bot).toBeNull();
  expect(scopeless.problems.length).toBeGreaterThan(0);
});

test("a temporary bot may not write the wiki, whatever it was asked to produce", () => {
  const child = spawnEphemeral(parent(), spec()).bot!;
  expect(mayWriteWiki(child)).toBe(false);
  // A memory candidate is accepted as a candidate, with its source: nothing is written here.
  const memory = submit(child.instanceId, { kind: "memory", ref: "conv:tparent01", body: "candidate: align the sample labels before rerunning" });
  expect(memory.accepted).toBe(true);
  const librarian = spawnEphemeral(parent(), spec({ role: "librarian", objective: "tidy the page" })).bot!;
  expect(mayWriteWiki(librarian)).toBe(true);
  // …and the librarian's child is still a child: it writes through the versioned service, not directly.
  expect(librarian.grant.role).toBe("librarian");
});

test("a crashed parent leaves no child running", () => {
  const child = spawnEphemeral(parent(), spec()).bot!;
  expect(ephemeral(child.instanceId)!.status).toBe("running");
  // With the parent still present, the sweep leaves it alone.
  expect(sweepOrphans()).toBe(0);
  db().db.query("DELETE FROM tasks WHERE id = ?").run("tparent01");
  expect(sweepOrphans()).toBe(1);
  expect(ephemeral(child.instanceId)!.status).toBe("lost");
  // A lost child cannot submit either.
  expect(submit(child.instanceId, { kind: "findings", ref: "conv:tparent01", body: "late" }).accepted).toBe(false);
});

test("the engine registers a child task as a temporary bot, with the task's own id", () => {
  setFlag("bots.ephemeral", true);
  const parent = createTask({ goal: "research the normalization question", route: "explore", effort: "quick" });
  db().patchTask(parent.id, { meta: { ...parent.meta, project: "p9" } });
  const child = createTask({ goal: "check the statistics", route: "explore", effort: "quick", parent: db().task(parent.id)! });
  const bot = childBot(child.id);
  expect(bot).not.toBeNull();
  expect(bot!.parentId).toBe(parent.id);
  expect(bot!.instanceId).toBe(child.id);
  // The child's scopes are the parent's, narrowed: its conversation and the parent's project, and
  // nothing the parent did not hold.
  const parentGrant = grantForTask(db().task(parent.id)!);
  expect(bot!.grant.scopes.every((scope) => parentGrant.scopes.includes(scope))).toBe(true);
  expect(bot!.grant.scopes).toContain(`conv:${parent.id}`);
  // With the flag off the task still runs; it is simply not tracked as a bot.
  setFlag("bots.ephemeral", false);
  const untracked = createTask({ goal: "a second helper", route: "explore", effort: "quick", parent: db().task(parent.id)! });
  expect(childBot(untracked.id)).toBeNull();
});

test("settling a child offers its result to the bot before the instance closes", () => {
  setFlag("bots.ephemeral", true);
  const parent = createTask({ goal: "research the question", route: "explore", effort: "quick" });
  const child = createTask({ goal: "check the statistics", route: "explore", effort: "quick", parent: db().task(parent.id)! });
  settle(child.id, "done", "checked", { result: "The variance is stable across the three batches; no correction needed." });
  const bot = childBot(child.id)!;
  expect(bot.status).toBe("done");
  const recorded = outputs(child.id);
  expect(recorded).toHaveLength(1);
  expect(recorded[0]!.kind).toBe("findings");
  expect(recorded[0]!.body).toContain("variance is stable");
  // A second settle is a no-op rather than a second finding.
  settle(child.id, "done", "checked again", { result: "A different result that must not be recorded." });
  expect(outputs(child.id)).toHaveLength(1);
});

test("a child that fails ends as lost, and records no finding", () => {
  setFlag("bots.ephemeral", true);
  const parent = createTask({ goal: "research the question", route: "explore", effort: "quick" });
  const child = createTask({ goal: "check the statistics", route: "explore", effort: "quick", parent: db().task(parent.id)! });
  settle(child.id, "failed", "the sample was not available", { result: "partial text" });
  const bot = childBot(child.id)!;
  expect(bot.status).toBe("lost");
  expect(bot.problem).toContain("not available");
  expect(outputs(child.id)).toHaveLength(0);
});

test("a child cannot be given knowledge its parent did not have", () => {
  const grant = narrowGrant(parent(), { knowledge: false });
  const child = spawnEphemeral(grant, spec()).bot!;
  expect(child.grant.knowledge).toBe(false);
  expect(mayWriteWiki(child)).toBe(false);
});

test("an output outside the contract is refused with the reason", () => {
  const child = spawnEphemeral(parent(), spec({ output: { accepts: ["findings"], maxChars: 40 } })).bot!;
  const artifact = submit(child.instanceId, { kind: "artifact", ref: "conv:tparent01", body: "x" });
  expect(artifact.accepted).toBe(false);
  expect(artifact.problems.join(" ")).toContain("not in this child's output contract");
  const tooLong = submit(child.instanceId, { kind: "findings", ref: "conv:tparent01", body: "y".repeat(60) });
  expect(tooLong.accepted).toBe(false);
  expect(tooLong.problems.join(" ")).toContain("characters");
  expect(submit(child.instanceId, { kind: "findings", ref: "conv:tparent01", body: "short" }).accepted).toBe(true);
});
