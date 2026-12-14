import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { settle } from "../src/engine/settle";
import { cancel } from "../src/engine/tasks";
import { childBot, childGate } from "../src/bots/child";
import { finish } from "../src/bots/ephemeral";
import { attempts, currentAttempt, openAttempt, permitFor, revokeAttempt, sweepAttempts } from "../src/engine/attempt";
import { loadHarnesses } from "../src/harness/registry";
import { setFlag, resetFlags } from "../src/flags";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import type { InboxEvent, Task } from "../src/types";

/**
 * M9: the task is the only authority on whether work may run.
 *
 * Every case here is one of the review's five rows or one of the three faults it reported beside them,
 * written as a failing assertion rather than a demo. The conditions are changed *while the run is in
 * flight*, which is the only way the difference between "checked at creation" and "checked at the
 * boundary" is visible: the null harness waits before it writes, exactly as a real one waits between
 * planning and its first tool call.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const me = { device: "test", scope: "full" as const };

let home = "";

const loaded = loadHarnesses();

beforeEach(async () => {
  await loaded;
  home = mkdtempSync(join(tmpdir(), "vicbot-m9-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  process.env.VICBOT_HARNESSES = "null";
  // Long enough that the condition can be changed after the run starts and before it writes.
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

/** A parent/child pair. The build child writes one file, so the effect is real and checkable. */
function pair(goal = "#null:write=out.txt", project = ""): Task {
  // The parent holds write, because a build child needs it and a route does not grant it.
  const parent = createTask({ goal: "check the summaries", route: "build", effort: "quick", cwd: home });
  if (project) db().patchTask(parent.id, { meta: { ...db().task(parent.id)!.meta, project } });
  return createTask({ goal, route: "build", effort: "quick", cwd: home, parent: db().task(parent.id)! });
}

const wrote = (name = "out.txt") => existsSync(join(home, name));

/**
 * Starts the run and hands back the promise for it, once the run has actually reached a run.
 *
 * The promise is boxed because an async function that returned it directly would await it: the test
 * would then change the condition after the work had already finished, which is the one thing these
 * cases must not do.
 */
async function running(child: Task): Promise<{ done: Promise<void> }> {
  const done = wake(child.id, start(child.id));
  for (let i = 0; i < 300 && !db().runs(child.id).length; i += 1) await Bun.sleep(2);
  expect(db().task(child.id)!.status).toBe("working");
  return { done };
}

test("control: an authorised child writes, finishes and leaves one run", async () => {
  const child = pair();
  const { done } = await running(child);
  await done;
  expect(db().task(child.id)!.status).toBe("done");
  expect(db().runs(child.id)).toHaveLength(1);
  expect(wrote()).toBe(true);
  expect(currentAttempt(child.id)!.state).toBe("succeeded");
});

test("a cancelled child stops mid-run and its write is not published", async () => {
  const child = pair();
  const { done } = await running(child);
  cancel(child.id, me);
  await done;
  expect(db().task(child.id)!.status).toBe("cancelled");
  expect(wrote()).toBe(false);
  expect(currentAttempt(child.id)!.state).toBe("revoked");
});

test("a cancelled parent takes the child's permission with it, mid-run", async () => {
  const child = pair();
  const parentId = db().task(child.id)!.parentId!;
  const { done } = await running(child);
  cancel(parentId, me);
  await done;
  expect(db().task(child.id)!.status).toBe("cancelled");
  expect(wrote()).toBe(false);
});

test("removing the parent's project scope mid-run stops the child and refuses the result", async () => {
  const child = pair("#null:write=out.txt", "p-old");
  const parentId = db().task(child.id)!.parentId!;
  expect(childGate(db().task(child.id)!).ok).toBe(true);
  const { done } = await running(child);
  // The withdrawal the review used: the project the child was authorised under is gone.
  db().patchTask(parentId, { meta: { ...db().task(parentId)!.meta, project: "" } });
  expect(childGate(db().task(child.id)!).ok).toBe(false);
  expect(childGate(db().task(child.id)!).reason).toContain("withdrawn");
  await done;
  const after = db().task(child.id)!;
  expect(wrote()).toBe(false);
  expect(after.status).not.toBe("done");
  expect(after.result ?? "").not.toContain("written by null");
  // The spend is still recorded: a stopped run is not a free one.
  expect(db().runs(child.id).length).toBe(1);
});

test("closing the instance mid-run stops the child instead of letting it finish", async () => {
  const child = pair();
  const { done } = await running(child);
  finish(child.id, "cancelled", "closed while running");
  await done;
  expect(wrote()).toBe(false);
  expect(db().task(child.id)!.status).toBe("cancelled");
  expect(childBot(child.id)!.status).toBe("cancelled");
});

test("a repeated start does not change a finished task", async () => {
  const child = pair();
  const { done } = await running(child);
  await done;
  expect(db().task(child.id)!.status).toBe("done");
  const before = db().runs(child.id).length;
  await wake(child.id, start(child.id));
  expect(db().task(child.id)!.status).toBe("done");
  expect(db().runs(child.id)).toHaveLength(before);
  expect(db().task(child.id)!.result ?? "").not.toBe("");
});

test("an instance closed while the feature was on stays closed when the feature is turned off", async () => {
  const child = pair();
  const { done } = await running(child);
  finish(child.id, "cancelled", "the person closed it");
  await done;
  setFlag("bots.ephemeral", false);
  expect(childGate(db().task(child.id)!).ok).toBe(false);
  await wake(child.id, start(child.id));
  expect(db().runs(child.id)).toHaveLength(1);
  expect(db().task(child.id)!.status).toBe("cancelled");
});

test("with the feature off a new child is an ordinary sub-task, not a blocked one", () => {
  setFlag("bots.ephemeral", false);
  const child = pair();
  expect(childBot(child.id)).toBeNull();
  expect(childGate(db().task(child.id)!).ok).toBe(true);
  expect(db().task(child.id)!.status).toBe("queued");
});

test("a deadline that passes before the start is refused, and the instance is expired", async () => {
  const child = pair();
  const bot = childBot(child.id)!;
  db().db.query("UPDATE ephemeral_bot SET expires_at = ? WHERE id = ?").run(Date.now() - 1_000, child.id);
  expect(bot.expiresAt).toBeGreaterThan(0);
  const gate = childGate(db().task(child.id)!);
  expect(gate.ok).toBe(false);
  expect(gate.reason).toContain("deadline");
  await wake(child.id, start(child.id));
  expect(db().runs(child.id)).toHaveLength(0);
  expect(wrote()).toBe(false);
});

test("a spent budget refuses the start, and no run is created to spend more", async () => {
  const child = pair();
  db().patchTask(child.id, { used: { toolCalls: 99, minutes: 0, cost: 0 } });
  const gate = childGate(db().task(child.id)!);
  expect(gate.ok).toBe(false);
  expect(gate.reason).toContain("budget");
  await wake(child.id, start(child.id));
  expect(db().runs(child.id)).toHaveLength(0);
});

test("a restart expires the old attempt: the resume opens a new one and the old permission is dead", async () => {
  const child = pair();
  // An attempt that was issued and never finished, as a killed process leaves it.
  const first = openAttempt(db().task(child.id)!, Date.now(), "before the restart");
  expect(first.state).toBe("issued");
  expect(sweepAttempts()).toBeGreaterThan(0);
  expect(attempts(child.id).find((entry) => entry.attemptId === first.attemptId)!.state).toBe("expired");
  // A late event carrying the old permission cannot start anything.
  const stale = { ...db().task(child.id)!, meta: { ...db().task(child.id)!.meta, attemptId: first.attemptId } };
  expect(permitFor(stale, { attemptId: first.attemptId }).ok).toBe(false);
  // Naming nothing is not a bypass either: the attempt is expired, so the task may not run.
  expect(permitFor(stale).ok).toBe(false);
  // A resume opens a new attempt, and that one is allowed — but only when it is the attempt named.
  const second = openAttempt(db().task(child.id)!, Date.now(), "after the restart");
  expect(second.seq).toBeGreaterThan(first.seq);
  expect(permitFor(db().task(child.id)!, { attemptId: second.attemptId }).ok).toBe(true);
  // Not naming one is not a shortcut past the check.
  expect(permitFor(db().task(child.id)!).ok).toBe(false);
});

test("a result that arrives after a revocation is not written back", async () => {
  const child = pair();
  const { done } = await running(child);
  revokeAttempt(child.id, "the review withdrew the scope");
  await done;
  const after = db().task(child.id)!;
  expect(after.result ?? "").not.toContain("written by null");
  expect(currentAttempt(child.id)!.state).toBe("revoked");
  expect(wrote()).toBe(false);
});

test("a finished task is not rewritten by a late settle", () => {
  const parent = createTask({ goal: "check the summaries", route: "explore", effort: "quick", cwd: home });
  settle(parent.id, "done", "finished", { result: "the summaries match" });
  const before = db().task(parent.id)!;
  const after = settle(parent.id, "blocked", "a late event said so");
  expect(after!.status).toBe("done");
  expect(after!.result).toBe(before.result);
  expect(db().task(parent.id)!.statusReason).toBe(before.statusReason);
});
