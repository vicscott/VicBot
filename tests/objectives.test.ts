import { beforeEach, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import {
  changeObjective,
  objectiveHistory,
  objectives,
  objectiveContext,
  objectiveProblem,
  dispatchObjectives,
} from "../src/objectives";
import { pumpObjectives } from "../src/wake/objectives";
import { timerTick } from "../src/wake/timers";
import { deferInterrupted, resumeInterrupted } from "../src/engine/long-run";
import { openAttempt, markRunning, endAttemptById, revokeAttempt } from "../src/engine/attempt";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
let dir = "";
function open() {
  useStore(new Store(join(dir, "study.sqlite")));
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vic-objectives-"));
  open();
  seedTemplates();
  ensureMemory();
});
afterEach(() => {
  db().close();
  rmSync(dir, { recursive: true, force: true });
});
const root = { key: "report", goal: "Compare both entrances", criteria: ["Include uncertainty"] };
const east = { key: "east", parent: "report", goal: "Check east", criteria: ["Count people"] };
const west = { ...east, key: "west", goal: "Check west" };
const create = (stages: object[] = [root]) => changeObjective({ op: "create", project: "Parks", stages });
const latest = () => objectives()[0]!;
const task = (index = 0) => db().task(latest().stages[index]!.task!)!;
test("reject malformed graphs and authority in the stage definition", () => {
  for (const stages of [
    [],
    [root, root],
    [east],
    [root, { ...east, parent: "bad" }],
    [root, { ...east, parent: "west" }, { ...west, parent: "east" }],
    [{ ...root, criteria: [] }],
    [{ ...root, web: true }],
  ])
    expect(() => create(stages)).toThrow();
  expect(objectives()).toHaveLength(0);
});
test("scheduled work survives reopen, pauses stop dispatch and a question never stalls an independent branch", () => {
  const now = Date.now(),
    p = create([root, east, { ...west, after: now + 5000 }]);
  expect(p.next).toEqual(["east"]);
  expect(pumpObjectives(now)).toBe(1);
  const t = task(1);
  expect(t).toMatchObject({ web: false, mode: "unattended", trust: "read", role: "explore" });
  expect(objectiveContext(t)?.text).toContain(root.goal);
  expect(objectiveContext(t)?.text).not.toContain(west.goal);
  db().patchTask(t.id, { status: "waiting_input" });
  expect(pumpObjectives(now)).toBe(0);
  expect(() => changeObjective({ op: "pause", id: p.id, revision: p.revision })).toThrow();
  const paused = changeObjective({ op: "pause", id: p.id, revision: latest().revision });
  db().close();
  open();
  expect(pumpObjectives(now + 5000)).toBe(0);
  changeObjective({ op: "resume", id: p.id, revision: paused.revision });
  expect(pumpObjectives(now + 5000)).toBe(1);
  expect(latest().stages.map((s) => s.state)).toEqual(["waiting", "question", "running"]);
  db().close();
  open();
  expect(pumpObjectives(now + 9000)).toBe(0);
  expect(task(1).id).toBe(t.id);
  expect(objectiveHistory(p.id)).toHaveLength(5);
});
test("done without matching proof cannot close a parent, revisions preserve sibling work and old records", () => {
  const p = create([root, east, west]);
  pumpObjectives();
  pumpObjectives();
  const a = task(1),
    b = task(2);
  expect(() => changeObjective({ op: "revise", id: p.id, revision: latest().revision, key: "east", goal: "Corrected" })).toThrow();
  db().patchTask(a.id, { status: "done", result: "claimed success" });
  expect(latest().stages[1]?.state).toBe("stale");
  expect(pumpObjectives()).toBe(0);
  const next = changeObjective({ op: "revise", id: p.id, revision: latest().revision, key: "east", goal: "Corrected" });
  expect(next.stages[1]?.version).toBe(2);
  expect(task(2).id).toBe(b.id);
  expect(objectiveProblem(a)).toBeTruthy();
  expect(pumpObjectives()).toBe(1);
  expect(task(1).goal).toBe("Corrected");
  expect(latest().complete).toBe(false);
  expect(objectiveHistory(p.id).some((e) => e.snapshot.stages[1]?.goal === east.goal)).toBe(true);
});
test("atomic dispatch rollback leaves no bound task", () => {
  const p = create([root, east, west]);
  expect(
    dispatchObjectives(() => {
      throw Error("stopped");
    }),
  ).toBe(0);
  expect(latest().stages[1]).toMatchObject({ state: "blocked", reason: "dispatch" });
  expect(pumpObjectives()).toBe(1);
  expect(task(2).goal).toBe(west.goal);
  expect(pumpObjectives()).toBe(0);
  changeObjective({ op: "retry", key: "east", id: p.id, revision: latest().revision });
  expect(pumpObjectives()).toBe(1);
  expect(task(1).goal).toBe(east.goal);
});
function interrupted() {
  create();
  pumpObjectives();
  const t = task();
  const id = openAttempt(t).attemptId;
  markRunning(id, null);
  const current = db().patchTask(t.id, { status: "working" })!;
  expect(deferInterrupted(current, "r1")).toBe(true);
  return {
    id,
    t,
    timer: db()
      .timers()
      .find((t) => t.payload.job === "objective-recovery")!,
  };
}
test("an interrupted run wakes once after reopen and cannot accumulate retries", () => {
  const { id, t, timer } = interrupted();
  endAttemptById(id, "failed", "stream");
  db().close();
  open();
  expect(timerTick(timer.dueAt - 1)).toBe(0);
  expect(timerTick(timer.dueAt)).toBe(1);
  expect(resumeInterrupted(timer, timer.dueAt)).toBe(false);
  expect(task().status).toBe("queued");
  expect(
    db()
      .inbox(t.id)
      .filter((e) => e.payload.interruption),
  ).toHaveLength(1);
  expect(deferInterrupted(db().patchTask(t.id, { status: "working" })!, "r2")).toBe(false);
});
for (const reason of ["revoked", "scope", "cancelled"])
  test(`a timer cannot resume work after ${reason}`, () => {
    const { t, timer } = interrupted();
    if (reason === "revoked") revokeAttempt(t.id, "stop");
    else db().patchTask(t.id, reason === "scope" ? { web: true } : { status: "cancelled" });
    expect(timerTick(timer.dueAt)).toBe(0);
    expect(task().status).toBe(reason === "cancelled" ? "cancelled" : "blocked");
    expect(
      db()
        .inbox(t.id)
        .some((e) => e.payload.interruption),
    ).toBe(false);
  });
