import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, useStore } from "../src/store";
import { grantDigest, grantForTask, narrowGrant, permissionDigest } from "../src/context/scope";
import { seedTemplates } from "../src/templates";
import { strictResume, sessionGrantKey } from "../src/engine/session";
import { db } from "../src/store";
import type { Installed } from "../src/harness/registry";
import type { Task } from "../src/types";

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-narrow-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
});

// The home a test made is a temporary directory the next file must not inherit: leaving it set pointed
// every later reader at a directory that no longer exists.
afterAll(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t1",
    title: "t",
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
    meta: {},
    budget: { toolCalls: 5, minutes: 5, cost: 1 },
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

test("an explicit refusal is honoured, not merely absent", () => {
  const grant = grantForTask(task());
  expect(grant.caps.read).toBe(true);
  // The second review's counter-example: asking for "not read" used to return "read", because the
  // request's capabilities were ignored and only the role matrix was consulted.
  const narrowed = narrowGrant(grant, { caps: { ...grant.caps, read: false } });
  expect(narrowed.caps.read).toBe(false);
});

test("every capability is an intersection, one by one", () => {
  const grant = grantForTask(task());
  const caps = Object.fromEntries(Object.entries(grant.caps).map(([key, value]) => [key, !value])) as typeof grant.caps;
  const narrowed = narrowGrant(grant, { caps });
  // Nothing the parent had survives a refusal, and nothing the parent lacked appears.
  for (const key of Object.keys(grant.caps) as (keyof typeof grant.caps)[]) expect(narrowed.caps[key]).toBe(false);
  // A capability the role does not have cannot be granted by asking for it.
  const widened = narrowGrant(grant, { role: "temporary", caps: { ...grant.caps, network: true, external: true } });
  expect(widened.caps.network).toBe(false);
  expect(widened.caps.external).toBe(false);
});

test("knowledge is part of what a resume key covers", () => {
  const grant = grantForTask(task());
  expect(grant.knowledge).toBe(true);
  const without = { ...grant, knowledge: false };
  // It changes what this turn can see, so it must change the digest; a key that ignores it resumes a
  // context under permissions that no longer hold.
  expect(permissionDigest(grant)).not.toBe(permissionDigest(without));
  expect(grantDigest(grant)).not.toBe(grantDigest(without));
});

test("a narrowed child cannot widen what its parent held", () => {
  const parent = grantForTask(task());
  const child = narrowGrant(parent, { scopes: ["personal:local", "conv:somewhere-else"], knowledge: true });
  expect(child.scopes).toEqual(["personal:local"]);
  expect(child.knowledge).toBe(true);
  const noKnowledge = narrowGrant(parent, { knowledge: false });
  expect(noKnowledge.knowledge).toBe(false);
});

test("the model the adapter reported is what makes the next session start fresh", () => {
  const t = task({ id: "t1", role: "chat", meta: { model: "claude-sonnet" } });
  db().putTask(t);
  // A session from a run that reported claude-sonnet.
  db().putSession({
    id: "s_1",
    taskId: t.id,
    harness: "pi",
    nativeId: "native-1",
    cwd: t.cwd,
    state: "live",
    lostReason: null,
    createdAt: Date.now(),
    usedAt: Date.now(),
    grantKey: sessionGrantKey(t,grantForTask(t), { harness: "pi", model: "claude-sonnet" }),
    permissionKey: permissionDigest(grantForTask(t)),
  });
  const same = strictResume(t, { manifest: { id: "pi", capabilities: { resume: "cursor" } } } as unknown as Installed, true);
  expect(same.kind).toBe("delta");
  // The adapter reports a different model on the next run: the task's model changes, and the cursor
  // that was assembled for the first model is not resumed.
  db().patchTask(t.id, { meta: { ...t.meta, model: "gpt-5" } });
  const changed = strictResume(db().task(t.id)!, { manifest: { id: "pi", capabilities: { resume: "cursor" } } } as unknown as Installed, true);
  expect(changed.kind).toBe("recovery");
  expect(changed.note).toContain("harness or model");
});
