import { beforeEach, expect, test } from "bun:test";
import { buildBundle } from "../src/context/bundle";
import { allows, grantDigest, grantForContext, grantForTask, narrowGrant, roleMatrix, roleOfTask } from "../src/context/scope";
import { refreshTopic } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

function task(over: Partial<Task> & { id: string; title: string; goal: string }): Task {
  const now = Date.now();
  return {
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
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

test("the six resident roles are a matrix, not a naming convention", () => {
  const roles = new Map(roleMatrix().map((row) => [row.role, row]));
  expect(roles.get("host")!.caps.write).toBe(true);
  expect(roles.get("host")!.knowledge).toBe(true);
  expect(roles.get("researcher")!.caps.retrieve).toBe(true);
  expect(roles.get("researcher")!.caps.external).toBe(false);
  expect(roles.get("coder")!.knowledge).toBe(false);
  expect(roles.get("coder")!.caps.write).toBe(true);
  expect(roles.get("operator")!.caps.external).toBe(true);
  expect(roles.get("operator")!.knowledge).toBe(false);
  expect(roles.get("librarian")!.knowledge).toBe(true);
  expect(roles.get("reviewer")!.caps.write).toBe(false);
  expect(roles.get("reviewer")!.caps.handoff).toBe(false);
  expect(roles.get("temporary")!.knowledge).toBe(false);
});

test("a task's role, scopes and knowledge are decided once", () => {
  const host = grantForTask(task({ id: "t1", title: "chat", goal: "hi", role: "chat", meta: { project: "p1" } }));
  expect(host.role).toBe("host");
  expect(host.scopes).toContain("conv:t1");
  expect(host.scopes).toContain("proj:p1");
  expect(host.scopes).toContain("personal:local");

  const coder = grantForTask(task({ id: "t2", title: "build", goal: "fix", role: "build" }));
  expect(roleOfTask(task({ id: "t3", title: "x", goal: "y", role: "build" }))).toBe("coder");
  expect(coder.knowledge).toBe(false);
  expect(allows(coder, { capability: "retrieve" })).toBe(false);
  // Write is not the same as knowledge: the coder may change its folder and still read no notes.
  expect(allows(coder, { capability: "write" })).toBe(true);
  expect(allows(coder, { knowledge: true })).toBe(false);

  const reviewer = grantForTask(task({ id: "t4", title: "review", goal: "check", role: "verify" }));
  expect(reviewer.caps.write).toBe(false);
  expect(reviewer.caps.handoff).toBe(false);

  const temporary = grantForTask(task({ id: "t5", title: "child", goal: "part", parentId: "t1" }));
  expect(temporary.role).toBe("temporary");
  expect(temporary.parentTaskId).toBe("t1");
});

test("an unknown scope is refused, and a known one is refused without the capability", () => {
  const grant = grantForTask(task({ id: "t1", title: "chat", goal: "hi", role: "chat" }));
  expect(allows(grant, { scope: "conv:t1" })).toBe(true);
  expect(allows(grant, { scope: "conv:t999" })).toBe(false);
  expect(allows(grant, { scope: "proj:p9" })).toBe(false);
  expect(allows(grant, { scope: "personal:local" })).toBe(true);
  // A personal scope with a different owner is a different person's memory.
  expect(allows(grant, { scope: "personal:someone-else" })).toBe(false);
  expect(allows(grant, { capability: "external" })).toBe(false);
});

test("a child's grant is a subset, never a superset", () => {
  const parent = grantForTask(task({ id: "t1", title: "chat", goal: "hi", role: "chat", meta: { project: "p1" } }));
  const child = narrowGrant(parent, { scopes: ["conv:t1", "conv:t2", "proj:p9"], caps: { ...parent.caps, external: true }, knowledge: true });
  // The sibling conversation and the foreign project are dropped; a temporary bot gains no capability.
  expect(child.scopes).toEqual(["conv:t1"]);
  expect(child.caps.external).toBe(false);
  expect(child.caps.write).toBe(false);
  expect(child.knowledge).toBe(true);
  const noKnow = narrowGrant(parent, { knowledge: false });
  expect(noKnow.knowledge).toBe(false);
});

test("the digest changes when the grant does, which is what stops a cursor being reused", () => {
  const a = grantForTask(task({ id: "t1", title: "chat", goal: "hi", role: "chat" }));
  const b = grantForTask(task({ id: "t1", title: "chat", goal: "hi", role: "chat", meta: { grantRev: "2" } }));
  expect(grantDigest(a)).not.toBe(grantDigest(b));
  expect(grantDigest(a)).toBe(grantDigest(grantForTask(task({ id: "t1", title: "chat", goal: "hi", role: "chat" }))));
});

test("a coder's prompt carries its task and not the person's knowledge", () => {
  const build = task({ id: "t2", title: "fix the parser", goal: "fix parser bug", role: "build" });
  db().putTask(build);
  db().putTask(task({ id: "t3", title: "OTHER_PROJECT_CANARY", goal: "private", meta: { project: "private" } }));
  const bundle = buildBundle({ task: build, template: pick("build"), kind: "bundle", ask: build.goal });
  expect(bundle.memory).toBe("");
  expect(bundle.volatile).not.toContain("OTHER_PROJECT_CANARY");
});

test("a host's prompt sees recent subjects inside its scope, and a private one from outside it", () => {
  const chat = task({ id: "t1", title: "标准化流程复核", goal: "对齐口径", role: "chat", status: "done", result: "**结论：** A 与 B 的口径不同。" });
  db().putTask(chat);
  db().addThread({ author: "host", kind: "report", text: chat.result!, taskId: chat.id, cardId: null, pointer: null, delivery: "sent" });
  refreshTopic(chat.id, { eventId: "s1" });
  const bundle = buildBundle({ task: chat, template: pick("explore"), kind: "bundle", ask: chat.goal });
  expect(bundle.memory).toContain("Recent subjects");
  expect(bundle.memory).toContain("标准化流程复核");

  // A subject stored in another conversation's scope is not in this grant, so it cannot appear.
  const other = task({ id: "t9", title: "别人的私人备忘", goal: "私事", role: "chat", status: "done", result: "**结论：** SECRET-T2 只在别处。" });
  db().putTask(other);
  db().addThread({ author: "host", kind: "report", text: other.result!, taskId: other.id, cardId: null, pointer: null, delivery: "sent" });
  refreshTopic(other.id, { eventId: "s9", scopeId: "conv:t9" });
  const again = buildBundle({ task: chat, template: pick("explore"), kind: "bundle", ask: chat.goal });
  expect(again.memory).not.toContain("SECRET-T2");
  expect(again.volatile).not.toContain("SECRET-T2");
});

test("a notify-only device gets no personal scope at Home", () => {
  const home = grantForContext(null, "notify");
  expect(home.scopes).toEqual([]);
  const standard = grantForContext(null, "standard");
  expect(standard.scopes).toEqual(["personal:local"]);
  expect(allows(standard, { scope: "personal:local" })).toBe(true);
});
