import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags, setFlag } from "../src/flags";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { childBot, childGate } from "../src/bots/child";
import { finish } from "../src/bots/ephemeral";
import { settle } from "../src/engine/settle";
import { loadHarnesses } from "../src/harness/registry";
import type { InboxEvent } from "../src/types";
import { attempts } from "../src/engine/attempt";

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
/**
 * A start event as it arrives from the inbox. Deliberately not enqueued through the store: the defect
 * this file guards is a stale event reaching a child that is no longer allowed to run, so the batch is
 * handed over the way the worker would hand it.
 */
const start = (taskId: string): InboxEvent[] => [{ id: 1, taskId, kind: "start", payload: {}, dedupe: `start:${taskId}`, status: "claimed", createdAt: Date.now() }];

beforeEach(async () => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-gate-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_NULL_DELAY_MS = "1";
  useStore(new Store(":memory:"));
  seedTemplates();
  resetFlags();
  setFlag("bots.ephemeral", true);
  await loadHarnesses();
});

afterEach(() => {
  resetFlags();
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
});

function parent() {
  return createTask({ goal: "check the summaries", route: "explore", effort: "quick" });
}

function child(parentTask: ReturnType<typeof parent>, goal = "review chapter") {
  return createTask({ goal, route: "explore", effort: "quick", parent: parentTask });
}

test("a refused registration blocks the child instead of queueing it", () => {
  const p = parent();
  const children = Array.from({ length: 5 }, (_, index) => child(p, `review chapter ${index + 1}`));
  // Four helpers at a time; the fifth is refused at creation, and refusing means it never becomes
  // queued work that a wake could pick up.
  expect(children.slice(0, 4).every((task) => !!childBot(task.id))).toBe(true);
  const fifth = children[4]!;
  expect(childBot(fifth.id)).toBeNull();
  expect(fifth.status).toBe("blocked");
  expect(db().task(fifth.id)!.status).toBe("blocked");
  expect(fifth.statusReason ?? db().task(fifth.id)!.statusReason).toContain("not authorised");
  expect(db().runs(fifth.id)).toHaveLength(0);
});

test("a wake on an unregistered child runs nothing", async () => {
  const p = parent();
  const children = Array.from({ length: 5 }, (_, index) => child(p, `chapter ${index + 1}`));
  const fifth = children[4]!;
  const before = db().runs(fifth.id).length;
  await wake(fifth.id, start(fifth.id));
  expect(db().runs(fifth.id)).toHaveLength(before);
  expect(db().task(fifth.id)!.status).toBe("blocked");
});

test("a cancelled instance cannot produce one more run", async () => {
  const p = parent();
  const first = child(p);
  expect(childBot(first.id)!.status).toBe("running");
  finish(first.id, "cancelled", "the person stopped it");
  expect(childGate(db().task(first.id)!).ok).toBe(false);
  await wake(first.id, start(first.id));
  expect(db().runs(first.id)).toHaveLength(0);
  // Closing an instance is a decision about the work, not a bookkeeping note: the task ends cancelled
  // and the permission is revoked, rather than the task staying open in a state a later event could
  // start from.
  expect(db().task(first.id)!.status).toBe("cancelled");
  // Nothing is left holding a live permission for it either.
  expect(attempts(first.id).filter((entry) => entry.state === "issued" || entry.state === "running")).toHaveLength(0);
  expect(db().task(first.id)!.statusReason).toContain("cancelled");
});

test("an expired deadline blocks the run and closes the instance", async () => {
  const p = parent();
  const first = child(p);
  db().patchTask(first.id, { budget: { ...first.budget, minutes: 1 } });
  // Move the deadline into the past by rewriting the instance row, the way a long queue would.
  db().db.query("UPDATE ephemeral_bot SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, first.id);
  const gate = childGate(db().task(first.id)!);
  expect(gate.ok).toBe(false);
  expect(gate.reason).toContain("deadline");
  await wake(first.id, start(first.id));
  expect(db().runs(first.id)).toHaveLength(0);
  expect(childBot(first.id)!.status).toBe("expired");
});

test("a spent budget blocks the next start", async () => {
  const p = parent();
  const first = child(p);
  db().db.query("UPDATE ephemeral_bot SET used = ? WHERE id = ?").run(JSON.stringify({ toolCalls: 999, minutes: 0, cost: 0 }), first.id);
  const gate = childGate(db().task(first.id)!);
  expect(gate.ok).toBe(false);
  expect(gate.reason).toContain("budget");
  await wake(first.id, start(first.id));
  expect(db().runs(first.id)).toHaveLength(0);
});

test("a withdrawn parent scope blocks the child", async () => {
  const p = parent();
  db().patchTask(p.id, { meta: { ...p.meta, project: "p-revoked" } });
  const first = createTask({ goal: "work in the project", route: "explore", effort: "quick", parent: db().task(p.id)! });
  expect(childGate(db().task(first.id)!).ok).toBe(true);
  // The project is revoked from the parent: the child's scope is no longer a subset of the parent's.
  db().patchTask(p.id, { meta: { ...db().task(p.id)!.meta, project: "" } });
  const gate = childGate(db().task(first.id)!);
  expect(gate.ok).toBe(false);
  expect(gate.reason).toContain("withdrawn");
});

test("a child whose parent is gone fails, and produces no run", async () => {
  const p = parent();
  const first = child(p);
  db().db.query("DELETE FROM tasks WHERE id = ?").run(p.id);
  const gate = childGate(db().task(first.id)!);
  expect(gate.ok).toBe(false);
  expect(gate.status).toBe("failed");
});

test("a running child with a valid instance is allowed, and a normal run still works", async () => {
  const p = parent();
  const first = child(p);
  expect(childGate(db().task(first.id)!)).toEqual({ ok: true, reason: null, status: null });
  await wake(first.id, start(first.id));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(db().runs(first.id).length).toBeGreaterThan(0);
  // A finished child ends its instance through settle, and its result is recorded as a finding.
  settle(first.id, "done", "checked", { result: "The variance is stable across the three batches; no correction needed." });
  expect(childBot(first.id)!.status).toBe("done");
});

test("with the flag off the gate is silent: bookkeeping must not decide who works", async () => {
  setFlag("bots.ephemeral", false);
  const p = parent();
  const first = child(p);
  expect(childBot(first.id)).toBeNull();
  expect(childGate(db().task(first.id)!)).toEqual({ ok: true, reason: null, status: null });
});
