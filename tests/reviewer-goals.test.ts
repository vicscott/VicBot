import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { review } from "../src/activity";
import { conversationPage } from "../src/conversations";
import { createTask } from "../src/engine/create";
import { closeDb, db, Store, useStore } from "../src/store";
import type { Contract, Task } from "../src/types";

let path: string;
beforeEach(() => {
  path = join(mkdtempSync(join(tmpdir(), "goals-")), "db");
  useStore(new Store(path));
});
afterEach(() => {
  closeDb();
  rmSync(dirname(path), {recursive: true, force: true});
});

const contract = (paths: string[]): Contract => ({
  acceptance: paths.map((path) => ({ id: path.replace(/\W/g, "-"), kind: "artifact" as const, path })),
  constraints: [],
  artifacts: paths,
});

function complete(task: Task) {
  db().transition(task.id, ["queued"], "done", {}, "finished");
  return task;
}

function recorded(path: string) {
  return { path, exists: true, sha256: "a".repeat(64), bytes: 12 };
}

test("a completed task with no receipts reports the omitted goal requirements", () => {
  const task = complete(createTask({ goal: "write report.md", route: "build", effort: "standard", contract: contract(["report.md"]) }));
  const result = review(db().db, task.id);
  const goal = result.summary?.goalReview;

  expect(goal?.status).toBe("omitted");
  expect(goal?.goal).toBe("write report.md");
  expect(goal?.revision).toBe(1);
  expect(goal?.omitted).toBe(2); // the deliverable and its acceptance check
  expect(goal?.items.map((item) => item.text)).toEqual(["report.md", "report-md · report.md"]);
  expect(goal?.items.map((item) => item.action)).toEqual(["produce", "run-check"]);
  expect(goal?.items.every((item) => item.evidence.some((entry) => entry.source === "events"))).toBe(true);
  expect(goal?.items.every((item) => item.evidence.some((entry) => entry.source === "task_brief_versions"))).toBe(true);
  expect(result.summary?.taskId).toBe(task.id);
  expect(result.summary?.text).toContain("report.md");
  expect(result.summary?.text).toContain("请补齐");
  // The goal check is deterministic: no reviewer run, no model bill.
  expect(db().db.query("SELECT count(*) n FROM runs").get()).toEqual({ n: 0 });
  expect(result.summary?.evidence.some((entry) => entry.source === "task_brief_versions")).toBe(true);
  expect(conversationPage(new URLSearchParams({ id: task.id, view: "reviews" })).reviews?.[0]?.summary).toEqual(result.summary);
});

test("recorded artifact and check receipts cover the same requirements", () => {
  const task = createTask({ goal: "write report.md", route: "build", effort: "standard", contract: contract(["report.md"]) });
  db().addCheck({
    taskId: task.id,
    runId: null,
    checkId: "report-md",
    kind: "artifact",
    ok: true,
    detail: "report.md exists",
    attempt: 1,
    receipt: { ...recorded("report.md"), exists: true },
  });
  db().event(task.id, null, { kind: "artifacts", artifacts: [recorded("report.md")] });
  complete(task);
  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal).toMatchObject({ status: "covered", covered: 2, omitted: 0, unverified: 0 });
  expect(goal?.items).toEqual([]);
  expect(goal?.text).toContain("不自动通过");
});

test("evidence recorded after completion cannot retroactively cover a finding", () => {
  const task = complete(createTask({ goal: "write report.md", route: "build", effort: "standard", contract: contract(["report.md"]) }));
  // This is a late receipt: it is real, but it did not exist when the task claimed completion.
  db().event(task.id, null, { kind: "artifacts", artifacts: [recorded("report.md")] });
  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal?.status).toBe("omitted");
  expect(goal?.omitted).toBe(2);
});

test("completion uses the brief revision in force, not the latest revision overall", () => {
  const task = createTask({ goal: "write first.md", route: "build", effort: "standard", contract: contract(["first.md"]) });
  const current = db().task(task.id)!;
  db().putTask({ ...current, contract: contract(["second.md"]) });
  db().event(task.id, null, { kind: "artifacts", artifacts: [recorded("first.md")] });
  complete(db().task(task.id)!);

  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal?.revision).toBe(2);
  expect(goal?.latestRevision).toBe(2);
  expect(goal?.superseded).toBe(false);
  expect(goal?.items.map((item) => item.id)).toContain("second.md");
  expect(goal?.items.map((item) => item.id)).not.toContain("first.md");
});

test("a later revision marks a completed finding superseded without rewriting it", () => {
  const task = complete(createTask({ goal: "write first.md", route: "build", effort: "standard", contract: contract(["first.md"]) }));
  const current = db().task(task.id)!;
  db().putTask({ ...current, contract: contract(["second.md"]) });

  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal?.revision).toBe(1);
  expect(goal?.latestRevision).toBe(2);
  expect(goal?.superseded).toBe(true);
  expect(goal?.items.map((item) => item.id)).toContain("first.md");
  expect(goal?.items.map((item) => item.id)).not.toContain("second.md");
  expect(goal?.text).toContain("随后更新到 v2");
});

test("cancelled amendments are revoked and never become omissions", () => {
  const task = createTask({ goal: "keep the contract small", route: "explore", effort: "quick", contract: { acceptance: [], constraints: [], artifacts: [] } });
  const current = db().task(task.id)!;
  const amendment = (id: string, text: string, state: string) => ({
    id,
    noteId: `note-${id}`,
    kind: "message",
    text,
    createdAt: Date.now(),
    device: "phone",
    renewal: 0,
    state,
  });
  db().putTask({
    ...current,
    meta: {
      ...current.meta,
      planAmendments: JSON.stringify([amendment("a1", "add the appendix", "pending"), amendment("a2", "remove the appendix", "cancelled")]),
    },
  });
  complete(db().task(task.id)!);

  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal?.revision).toBe(2);
  expect(goal?.revoked).toBe(1);
  expect(goal?.items.map((item) => item.text)).toEqual(["add the appendix"]);
  expect(goal?.items.map((item) => item.text)).not.toContain("remove the appendix");
  expect(goal?.status).toBe("unverified");
  expect(goal?.text).toContain("请由你确认或要求 Host 补充检查");
});

test("an unfinished task is open and is never shown as approved or omitted", () => {
  const task = createTask({ goal: "write report.md", route: "build", effort: "standard", contract: contract(["report.md"]) });
  db().event(task.id, null, { kind: "notice", text: "still working" });
  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal?.status).toBe("open");
  expect(goal?.omitted).toBe(0);
  expect(goal?.items).toEqual([]);
});

test("a missing brief version is unavailable, not an automatic pass", () => {
  const task = complete(createTask({ goal: "write report.md", route: "build", effort: "standard", contract: contract(["report.md"]) }));
  db().db.query("DELETE FROM task_brief_versions WHERE task_id=?").run(task.id);
  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal).toMatchObject({ status: "unavailable", revision: null, omitted: 0, covered: 0 });
  expect(goal?.text).toContain("不等于通过");
});

test("a contract with no deterministic requirement is empty, never an automatic pass", () => {
  const task = complete(createTask({ goal: "answer briefly", route: "explore", effort: "quick", contract: { acceptance: [], constraints: [], artifacts: [] } }));
  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal?.status).toBe("empty");
  expect(goal?.covered).toBe(0);
  expect(goal?.omitted).toBe(0);
  expect(goal?.text).toContain("没有可核对");
});

test("constraints stay unverified even when a judge check passed", () => {
  const task = createTask({
    goal: "write report.md",
    route: "build",
    effort: "standard",
    contract: {
      acceptance: [{ id: "review", kind: "judge", rubric: "does what the goal asks" }],
      constraints: ["do not change the source data"],
      artifacts: [],
    },
  });
  db().addCheck({ taskId: task.id, runId: null, checkId: "review", kind: "judge", ok: true, detail: "looks right", attempt: 1 });
  complete(task);
  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal?.status).toBe("unverified");
  expect(goal?.items).toEqual([
    expect.objectContaining({ kind: "constraint", text: "do not change the source data", state: "unverified", action: "confirm" }),
  ]);
});

test("the readable brief names requirements the executable contract did not encode", () => {
  const task = createTask({
    goal: "write report.md",
    route: "build",
    effort: "standard",
    contract: contract(["report.md"]),
    meta: {
      hostBrief: JSON.stringify({
        goal: "write report.md and add a chart",
        requirements: ["add a chart"],
        assumptions: [],
        constraints: [],
        questions: [],
        deliverables: [],
        acceptance: [],
      }),
    },
  });
  db().addCheck({ taskId: task.id, runId: null, checkId: "report-md", kind: "artifact", ok: true, detail: "exists", attempt: 1, receipt: recorded("report.md") });
  db().event(task.id, null, { kind: "artifacts", artifacts: [recorded("report.md")] });
  complete(task);

  const goal = review(db().db, task.id).summary?.goalReview;
  expect(goal?.goal).toBe("write report.md and add a chart");
  expect(goal?.covered).toBe(2);
  expect(goal?.status).toBe("unverified");
  expect(goal?.items).toEqual([
    expect.objectContaining({ kind: "brief", text: "add a chart", state: "unverified", action: "confirm" }),
  ]);
  expect(goal?.text).toContain("add a chart");
});
