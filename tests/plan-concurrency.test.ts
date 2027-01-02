import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { createChildren, PLAN_REUSE_BASIS_META, PLAN_REUSE_SOURCE_META } from "../src/engine/plan";
import { admitRun, resetAdmissionState } from "../src/engine/spend";
import { wake } from "../src/engine/loop";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Contract, PlanItem, Task, VEvent } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import { parallelPlanReader } from "../src/wake/queue";
import { failOnEngineError, idle, startWorker, stopWorker, tick } from "../src/wake/worker";

const EMPTY: Contract = { acceptance: [], constraints: [], artifacts: [] };

function parentTask(cwd: string): Task {
  return createTask({
    goal: "Compare two independent sources and write the combined answer",
    route: "build",
    effort: "standard",
    shape: "orchestrated",
    cwd,
    contract: EMPTY,
    contractTier: "edited",
  });
}

function readerTask(parent: Task): Task {
  return createTask({
    goal: "Read one source and return its finding",
    route: "explore",
    effort: "quick",
    parent,
    planKey: "0:read-a",
    dependsOn: [],
    contract: EMPTY,
  });
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    tick();
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("condition did not settle");
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

afterEach(() => {
  stopWorker();
  setHarnesses([]);
  resetAdmissionState();
});

test("a later plan round reuses only a matching completed read-only result", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-plan-reuse-"));
  const parent = parentTask(dir);
  const part: PlanItem = { key: "read", goal: "Read source A and summarize its findings", route: "explore", effort: "quick", dependsOn: [], artifacts: [] };
  expect(createChildren(parent, [part])).toBeNull();
  const first = db().children(parent.id)[0]!;
  expect(first.meta[PLAN_REUSE_BASIS_META]).toBeTruthy();
  db().patchTask(first.id, { result: "A checked finding from source A." });
  db().transition(first.id, ["queued"], "done", {}, "fixture completion");

  const live = db().task(parent.id)!;
  db().patchTask(parent.id, { renewals: 1 });
  expect(createChildren(db().task(parent.id)!, [part])).toBeNull();
  const reused = db().children(parent.id).find(child => child.planKey === "1:read")!;
  expect(reused.status).toBe("done");
  expect(db().inbox(reused.id).some(event => event.kind === 'start')).toBe(false);
  expect(db().inbox(parent.id).some(event => event.kind === 'child')).toBe(true);
  expect(reused.meta[PLAN_REUSE_BASIS_META]).toMatch(/^[0-9a-f]{64}$/);
  expect(reused.result).toBe("A checked finding from source A.");
  expect(reused.meta[PLAN_REUSE_SOURCE_META]).toBe(first.id);
  expect(reused.meta[PLAN_REUSE_BASIS_META]).toBe(first.meta[PLAN_REUSE_BASIS_META]);
  expect(db().task(live.id)?.renewals).toBe(1);
  rmSync(dir, { recursive: true, force: true });
});

test("revoked web authorization prevents reuse of the earlier result", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-plan-revoked-reuse-"));
  const parent = parentTask(dir);
  const part: PlanItem = { key: "read", goal: "Read source A and summarize its findings", route: "explore", effort: "quick", dependsOn: [], artifacts: [] };
  expect(createChildren(parent, [part])).toBeNull();
  const first = db().children(parent.id)[0]!;
  db().patchTask(first.id, { result: "Earlier local finding." });
  db().transition(first.id, ["queued"], "done", {}, "fixture completion");
  db().patchTask(parent.id, { renewals: 1, web: true });
  expect(createChildren(db().task(parent.id)!, [part])).toBeNull();
  const replacement = db().children(parent.id).find(child => child.planKey === "1:read")!;
  expect(replacement.status).toBe("queued");
  expect(replacement.meta[PLAN_REUSE_SOURCE_META]).toBeUndefined();
  rmSync(dir, { recursive: true, force: true });
});

test("a changed plan goal cannot reuse an earlier read-only result", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-plan-no-reuse-"));
  const parent = parentTask(dir);
  const part: PlanItem = { key: "read", goal: "Read source A and summarize its findings", route: "explore", effort: "quick", dependsOn: [], artifacts: [] };
  expect(createChildren(parent, [part])).toBeNull();
  const first = db().children(parent.id)[0]!;
  db().patchTask(first.id, { result: "Old source finding." });
  db().transition(first.id, ["queued"], "done", {}, "fixture completion");
  db().patchTask(parent.id, { renewals: 1 });
  expect(createChildren(db().task(parent.id)!, [{ ...part, goal: "Read source B and summarize its findings" }])).toBeNull();
  const replacement = db().children(parent.id).find(child => child.planKey === "1:read")!;
  expect(replacement.status).toBe("queued");
  expect(replacement.result).toBeNull();
  expect(replacement.meta[PLAN_REUSE_SOURCE_META]).toBeUndefined();
  rmSync(dir, { recursive: true, force: true });
});

 test("parallelPlanReader admits only independent, direct, read-only plan explore parts", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-plan-reader-"));
  const parent = parentTask(dir);
  const reader = readerTask(parent);
  expect(parallelPlanReader(reader)).toBe(true);

  expect(parallelPlanReader({ ...reader, parentId: null })).toBe(false);
  expect(parallelPlanReader({ ...reader, planKey: null })).toBe(false);
  expect(parallelPlanReader({ ...reader, dependsOn: ["0:read-b"] })).toBe(false);
  expect(parallelPlanReader({ ...reader, route: "build" })).toBe(false);
  expect(parallelPlanReader({ ...reader, role: "chat" })).toBe(false);
  expect(parallelPlanReader({ ...reader, trust: "workspace" })).toBe(false);
  expect(parallelPlanReader({ ...reader, snapshot: true })).toBe(false);
  expect(parallelPlanReader({ ...reader, meta: { ...reader.meta, browser: "1" } })).toBe(false);
  expect(parallelPlanReader({ ...reader, contract: { ...EMPTY, artifacts: ["answer.md"] } })).toBe(false);
  expect(
    parallelPlanReader({
      ...reader,
      contract: { ...EMPTY, acceptance: [{ id: "run", kind: "cmd", cmd: "printf x >> answer.txt" }] },
    }),
  ).toBe(false);
  expect(
    parallelPlanReader({
      ...reader,
      contract: { ...EMPTY, acceptance: [{ id: "test", kind: "test", cmd: "bun test" }] },
    }),
  ).toBe(false);
  expect(
    parallelPlanReader({
      ...reader,
      contract: { ...EMPTY, acceptance: [{ id: "review", kind: "judge", rubric: "The finding cites a source." }] },
    }),
  ).toBe(true);

  rmSync(dir, { recursive: true, force: true });
});

test("a reader waits in the inbox while a sibling holds the remaining allowance", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-held-reader-"));
  const parent = parentTask(dir);
  const reader = readerTask(parent);
  const held = admitRun(parent, "standard", { requested: parent.budget, owner: "sibling" });
  try {
    expect(held.reserve).toBeTruthy();
    db().enqueue(reader.id, "start", {}, "reader-held");
    startWorker();
    tick();
    expect(db().pendingTasks()).toContain(reader.id);
    expect(db().task(reader.id)?.status).toBe("queued");
    expect(db().cards({ open: true })).toHaveLength(0);
  } finally {
    stopWorker();
    held.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reader leases share only with readers of the same parent and never with a writer", () => {
  const store = db();
  const cwd = "/tmp/vicbot-shared-plan-reader";

  expect(store.claimJob("read-a", "worker", 60_000, cwd, { readerParentId: "parent-1" })).toBe(true);
  expect(store.hasReaderLease("read-a")).toBe(true);
  expect(store.claimJob("read-b", "worker", 60_000, cwd, { readerParentId: "parent-1" })).toBe(true);
  expect(store.hasReaderLease("read-b")).toBe(true);
  expect(store.claimJob("read-c", "worker", 60_000, cwd, { readerParentId: "parent-2" })).toBe(false);
  expect(store.claimJob("write-a", "worker", 60_000, cwd)).toBe(false);
  expect(store.hasReaderLease("write-a")).toBe(false);
  store.db.query("UPDATE jobs SET lease_until = ? WHERE task_id = ?").run(Date.now() - 1, "read-b");
  expect(store.hasReaderLease("read-b")).toBe(false);

  store.releaseJob("read-a");
  store.releaseJob("read-b");
  expect(store.hasReaderLease("read-a")).toBe(false);
  expect(store.claimJob("write-a", "worker", 60_000, cwd)).toBe(true);
  expect(store.hasReaderLease("write-a")).toBe(false);
  expect(store.claimJob("read-c", "worker", 60_000, cwd, { readerParentId: "parent-2" })).toBe(false);
  expect(store.claimJob("write-b", "worker", 60_000, cwd)).toBe(false);

  store.releaseJob("write-a");
  expect(store.claimJob("read-c", "worker", 60_000, cwd, { readerParentId: "parent-2" })).toBe(true);
});

test("a reader lease stays pinned after mutable Task fields change", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-plan-reader-pin-"));
  const parent = parentTask(dir);
  const reader = readerTask(parent);
  const store = db();
  expect(store.claimJob(reader.id, "worker", 60_000, reader.cwd, { readerParentId: reader.parentId })).toBe(true);

  store.patchTask(reader.id, {
    route: "build",
    trust: "workspace",
    snapshot: true,
    meta: { ...reader.meta, browser: "1" },
    contract: { ...EMPTY, acceptance: [{ id: "run", kind: "cmd", cmd: "printf x >> answer.txt" }] },
  });
  expect(parallelPlanReader(store.task(reader.id)!)).toBe(false);
  expect(store.hasReaderLease(reader.id)).toBe(true);

  rmSync(dir, { recursive: true, force: true });
});

test("a legacy jobs table migrates without letting old rows become shared readers", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-legacy-jobs-"));
  const path = join(dir, "legacy.db");
  const raw = new Database(path, { create: true, strict: true });
  raw.exec("CREATE TABLE jobs (task_id TEXT PRIMARY KEY, worker TEXT NOT NULL, lease_until INTEGER NOT NULL, cwd TEXT NOT NULL)");
  raw.query("INSERT INTO jobs (task_id, worker, lease_until, cwd) VALUES (?, ?, ?, ?)").run("old", "worker", Date.now() + 60_000, "/tmp/legacy-cwd");
  raw.close();

  const store = new Store(path);
  try {
    const columns = new Set((store.db.query("PRAGMA table_info(jobs)").all() as Record<string, unknown>[]).map((column) => column.name as string));
    expect(columns.has("mode")).toBe(true);
    expect(columns.has("reader_parent_id")).toBe(true);
    expect(store.hasReaderLease("old")).toBe(false);
    expect(store.claimJob("new-reader", "worker", 60_000, "/tmp/legacy-cwd", { readerParentId: "parent" })).toBe(false);
    store.clearJobs();
    expect(store.claimJob("new-reader", "worker", 60_000, "/tmp/legacy-cwd", { readerParentId: "parent" })).toBe(true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the worker runs sibling read-only parts together and waits for both before a writer", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vicbot-plan-parallel-"));
  const parent = parentTask(cwd);
  const parts: PlanItem[] = [
    { key: "read-a", goal: "Read source A", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    { key: "read-b", goal: "Read source B", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    { key: "write", goal: "Write final.md from both findings", route: "build", effort: "quick", dependsOn: [], artifacts: ["final.md"] },
  ];
  expect(createChildren(parent, parts)).toBeNull();
  const children = db().children(parent.id);
  const readers = children.filter((task) => task.route === "explore");
  const writer = children.find((task) => task.route === "build")!;

  let releaseReaders!: () => void;
  const readerGate = new Promise<void>((resolve) => {
    releaseReaders = resolve;
  });
  let releaseWriter!: () => void;
  const writerGate = new Promise<void>((resolve) => {
    releaseWriter = resolve;
  });
  let readerStarts = 0;
  let writerStarts = 0;
  const manifest = parseManifest({
    id: "parallel-test",
    name: "parallel test",
    protocol: "1.0",
    entry: { kind: "stdio", cmd: ["true"] },
    probe: [],
    routes: ["explore", "build", "operate"],
    roles: ["worker", "verify", "chair"],
    serves: [],
  });
  const installed: Installed = {
    manifest,
    adapter: {
      manifest,
      spawn: (spec) => {
        const full = `${spec.prompt}\n${spec.system ?? ""}`;
        const childPart = full.includes("This is one part of a larger task");
        const reader = childPart && spec.policy.tools === "read";
        const write = childPart && spec.policy.tools !== "read";
        if (reader) readerStarts += 1;
        if (write) writerStarts += 1;
        const events = async function* (): AsyncGenerator<VEvent> {
          yield { kind: "session", id: `session-${spec.runId}`, state: "live" };
          if (reader) await readerGate;
          if (write) {
            await writerGate;
            writeFileSync(join(spec.cwd, "final.md"), "FINAL DELIVERABLE\n");
          }
          yield { kind: "text", text: "Part output recorded.\n<verdict>{\"decision\":\"pass\",\"reason\":\"part complete\"}</verdict>" };
          yield { kind: "usage", input: 10, output: 5, cacheRead: 0, cost: 0, costReported: true };
          yield { kind: "exit", code: 0 };
        };
        return { events: events(), sessionId: () => null, kill: () => {} };
      },
    },
    available: true,
    version: "t",
    problem: null,
  };
  setHarnesses([installed]);
  startWorker();

  try {
    await until(() => readerStarts === 2);
    expect(readers).toHaveLength(2);
    expect(writerStarts).toBe(0);
    expect(db().activeJobs().sort()).toEqual(readers.map((task) => task.id).sort());
    for (const reader of readers) expect(db().hasReaderLease(reader.id)).toBe(true);
    expect(db().hasReaderLease(writer.id)).toBe(false);
    for (const reader of readers) expect(db().task(reader.id)!.status).toBe("working");
    releaseReaders();
    await until(() => writerStarts === 1);
    expect(db().task(writer.id)!.status).toBe("working");
  } finally {
    releaseReaders();
    releaseWriter();
  }

  await idle(15_000);
  for (const task of children) expect(db().task(task.id)!.status).toBe("done");
  for (const task of children) expect(db().hasReaderLease(task.id)).toBe(false);
  expect(db().activeJobs()).toEqual([]);
  rmSync(cwd, { recursive: true, force: true });
});

test("an engine exception settles the part and wakes its waiting plan parent", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vicbot-plan-engine-error-"));
  const parent = parentTask(cwd);
  expect(
    createChildren(parent, [
      { key: "read", goal: "Read the source", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    ]),
  ).toBeNull();
  const child = db().children(parent.id)[0]!;
  db().transition(child.id, ["queued"], "working");

  failOnEngineError(child.id, new Error("boom"));
  expect(db().task(child.id)).toMatchObject({ status: "failed", statusReason: "engine error: boom" });
  const childEvents = db().inbox(parent.id).filter((event) => event.kind === "child");
  expect(childEvents).toHaveLength(1);
  expect(childEvents[0]!.payload).toMatchObject({ childId: child.id, status: "failed" });

  await wake(parent.id, db().claimInbox(parent.id));
  expect(db().task(parent.id)).toMatchObject({ status: "queued" });
  expect(db().task(parent.id)!.statusReason).toContain("re-planning");
  rmSync(cwd, { recursive: true, force: true });
});
