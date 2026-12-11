import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { settle } from "../src/engine/settle";
import { terminate } from "../src/engine/tasks";
import { db, newId, Store, useStore } from "../src/store";
import { ensureMemory } from "../src/wake/memory";

const me = { device: "test", scope: "full" as const };
let previousMemory: string | undefined;
let memoryDir = "";

beforeEach(() => {
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  memoryDir = mkdtempSync(join(tmpdir(), "vicbot-terminate-"));
  process.env.VICBOT_MEMORY_DIR = memoryDir;
  useStore(new Store(":memory:"));
  ensureMemory();
});

afterEach(() => {
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(memoryDir, { recursive: true, force: true });
});

function task(goal = "read this article and summarize it"): ReturnType<typeof createTask> {
  return createTask({ goal, route: "explore", effort: "quick" });
}

function queuedNote(taskId: string, text = "继续"): string {
  const id = newId("n_");
  db().putNote({ id, taskId, text, mode: "push", status: "queued", device: "test", createdAt: Date.now(), readAt: null, attachments: [] });
  return id;
}

test("a blocked task does not re-queue the note it never consumed", () => {
  const t = task();
  queuedNote(t.id);
  settle(t.id, "blocked", "net::ERR_CONNECTION_CLOSED");
  expect(db().task(t.id)!.status).toBe("blocked");
  // The loop that flooded the conversation: settle found the still-queued note and enqueued a
  // fresh note event, so the next run retried the same failing step forever.
  expect(db().inbox(t.id).filter((e) => e.kind === "note")).toHaveLength(0);
});

test("a done task still delivers a note that arrived while it was finishing", () => {
  const t = task();
  queuedNote(t.id);
  settle(t.id, "done", "checks passed", { result: "A summary." });
  expect(db().task(t.id)!.status).toBe("done");
  expect(db().inbox(t.id).filter((e) => e.kind === "note")).toHaveLength(1);
});

test("terminate clears every event, note, timer and lease that could restart the task", () => {
  const t = task();
  const noteId = queuedNote(t.id);
  expect(db().enqueue(t.id, "note", { noteId, initiator: "person" })).not.toBeNull();
  expect(db().claimJob(t.id, "w-test", 60_000, "/tmp")).toBe(true);
  db().addTimer({ taskId: t.id, kind: "followup", dueAt: Date.now() + 60_000, everyMinutes: null, payload: {} });
  settle(t.id, "blocked", "browser failed");

  const stopped = terminate(t.id, me);

  expect(stopped.status).toBe("cancelled");
  expect(stopped.statusReason).toContain("terminated");
  expect(db().notes(t.id).map((n) => n.status)).toEqual(["withdrawn"]);
  expect(db().inbox(t.id).every((e) => e.status === "done")).toBe(true);
  expect(db().inbox(t.id).filter((e) => e.status === "pending" || e.status === "claimed")).toHaveLength(0);
  expect(db().activeJobs()).toEqual([]);
  expect(db().timers().filter((timer) => timer.taskId === t.id).every((timer) => timer.status === "cancelled")).toBe(true);
});

test("terminate is idempotent and works on an already cancelled task", () => {
  const t = task();
  queuedNote(t.id);
  terminate(t.id, me);
  const again = terminate(t.id, me);
  expect(again.status).toBe("cancelled");
  expect(db().notes(t.id).every((n) => n.status === "withdrawn")).toBe(true);
});
