import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordInputVersion, recordStepResult } from "../src/autonomy/steps";
import {
  confirmedVersion,
  currentVersion,
  decideVersion,
  describeSubject,
  readResults,
  staleResults,
  versionLine,
} from "../src/autonomy/versions";
import { createTask } from "../src/engine/create";
import { createChildren } from "../src/engine/plan";
import { message } from "../src/engine/tasks";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

/**
 * The version record a correction depends on: what the input was, what it became, and what the person
 * decided. Everything here is record-keeping; no model, no network, no clock.
 */

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "vicbot-autonomy-versions-"));
}

function plan(): Task {
  return createTask({
    goal: "Prepare the group meeting materials",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd: workspace(),
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "edited",
  });
}

function part(root: Task, key: string, dependsOn: string[] = [], goal = `Work on ${key}`): Task {
  return createTask({
    goal,
    route: "explore",
    effort: "quick",
    parent: root,
    planKey: `0:${key}`,
    dependsOn,
    contract: { acceptance: [], constraints: [], artifacts: [] },
  });
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

test("a first input is confirmed, the same words are not a version, and different words are an unconfirmed correction", () => {
  const root = plan();
  const first = recordInputVersion(root.id, "accuracy 0.82, n=120", "message m1")!;
  expect(first.version).toBe(1);
  expect(first.decision).toBe("confirmed");

  // Recording the same words again is the same version, not a second one.
  const again = recordInputVersion(root.id, "accuracy 0.82, n=120", "message m1 retry")!;
  expect(again.version).toBe(1);
  expect(currentVersion(db().task(root.id)!, "input")!.version).toBe(1);

  const corrected = recordInputVersion(root.id, "accuracy 0.86, n=120", "message m2")!;
  expect(corrected.version).toBe(2);
  expect(corrected.decision).toBe("unconfirmed");
  const current = currentVersion(db().task(root.id)!, "input")!;
  expect(current.version).toBe(2);
  // The earlier confirmation stays in the record: it is what a rejection falls back to.
  expect(confirmedVersion(db().task(root.id)!, "input")!.version).toBe(1);
  expect(current.supersededAt).toBeNull();
});

test("confirming the correction keeps the older confirmation as history instead of rewriting it", () => {
  const root = plan();
  recordInputVersion(root.id, "v1", "message m1");
  recordInputVersion(root.id, "v2", "message m2");
  const decided = decideVersion(root.id, "input", 2, "confirmed")!;
  expect(decided.decision).toBe("confirmed");
  const versions = db().task(root.id)!;
  expect(currentVersion(versions, "input")!.version).toBe(2);
  expect(confirmedVersion(versions, "input")!.version).toBe(2);
  // The first version is still readable, and still says it was confirmed before it was replaced.
  const stored = JSON.parse(versions.meta.autonomyVersions ?? "[]") as { versions: { version: number; decision: string; supersededAt: number | null }[] }[];
  const v1 = stored[0]!.versions[0]!;
  expect(v1.decision).toBe("confirmed");
  expect(v1.supersededAt).not.toBeNull();
  expect(versionLine("input", { ...currentVersion(versions, "input")!, version: 1, supersededAt: 5 })).toContain("superseded");
});

test("a rejected version stays in the record and does not become the current use", () => {
  const root = plan();
  recordInputVersion(root.id, "v1", "message m1");
  recordInputVersion(root.id, "v2", "message m2");
  decideVersion(root.id, "input", 2, "rejected");
  const task = db().task(root.id)!;
  expect(currentVersion(task, "input")!.decision).toBe("rejected");
  // The rejection does not erase the version: it is the answer to that conflict.
  expect(currentVersion(task, "input")!.version).toBe(2);
  expect(confirmedVersion(task, "input")!.version).toBe(1);
  expect(db().ledgerRows(root.id, 50).map((row) => row.action)).toContain("autonomy.version.decide");
});

test("a delivered result is stamped with the input it used, and a newer input makes it stale", () => {
  const root = plan();
  recordInputVersion(root.id, "data v2: accuracy 0.82", "monday message");
  const analysis = part(root, "analysis");
  const agenda = part(root, "agenda");
  const delivered = { ...db().task(analysis.id)!, status: "done" as const, result: "table from data v2" };
  db().putTask(delivered);
  recordStepResult(delivered);
  const agendaDone = { ...db().task(agenda.id)!, status: "done" as const, result: "agenda" };
  db().putTask(agendaDone);
  recordStepResult(agendaDone);

  const stamps = readResults(db().task(root.id)!);
  expect(stamps.map((stamp) => stamp.subject)).toEqual([`${root.id}:analysis`, `${root.id}:agenda`]);
  expect(stamps.every((stamp) => stamp.usedInput?.version === 1)).toBe(true);
  expect(staleResults(db().task(root.id)!)).toHaveLength(0);

  recordInputVersion(root.id, "data v3: accuracy 0.86", "tuesday message");
  const stale = staleResults(db().task(root.id)!);
  expect(stale.map((entry) => entry.subject)).toEqual([`${root.id}:analysis`, `${root.id}:agenda`]);
  expect(stale[0]!.usedInput.version).toBe(1);
  expect(stale[0]!.current.version).toBe(2);
  expect(stale[0]!.current.decision).toBe("unconfirmed");
  expect(stale[0]!.current.source).toBe("tuesday message");
});

test("a repeated terminal write does not re-stamp a result with the newer input", () => {
  const root = plan();
  recordInputVersion(root.id, "data v2", "monday message");
  const analysis = part(root, "analysis");
  const done = { ...db().task(analysis.id)!, status: "done" as const, result: "table" };
  db().putTask(done);
  recordStepResult(done);
  recordInputVersion(root.id, "data v3", "tuesday message");
  recordStepResult(db().task(analysis.id)!);
  const stamps = readResults(db().task(root.id)!);
  expect(stamps).toHaveLength(1);
  expect(stamps[0]!.usedInput!.version).toBe(1);
});

test("new material attached to a message is a new input version, and the same file is not", () => {
  const root = plan();
  recordInputVersion(root.id, "data v1", "message m1");
  createChildren(root, [
    { key: "analysis", goal: "Build the table", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
  ]);
  const analysis = db().children(root.id)[0]!;
  const done = { ...db().task(analysis.id)!, status: "done" as const, result: "table" };
  db().putTask(done);
  recordStepResult(done);

  db().putAttachment({
    id: "f_corrected",
    name: "corrected.csv",
    mime: "text/csv",
    bytes: 120,
    device: "phone",
    sha256: "ab".repeat(32),
    status: "ready",
    text: "accuracy,0.86",
    pages: null,
    textChars: 14,
    textTruncated: false,
    error: null,
    taskId: null,
    rootId: null,
    createdAt: 1,
    updatedAt: 1,
  });
  const ref = {
    id: "f_corrected",
    name: "corrected.csv",
    mime: "text/csv",
    bytes: 120,
    status: "ready" as const,
    pages: null,
    textChars: 14,
    textTruncated: false,
    createdAt: 1,
  };
  message(root.id, "Here is the corrected data", "push", { device: "phone", scope: "full" }, [ref]);
  const corrected = currentVersion(db().task(root.id)!, "input")!;
  expect(corrected.version).toBe(2);
  expect(corrected.decision).toBe("unconfirmed");
  expect(corrected.source).toContain("message n_");

  // The same bytes again is the same version: re-sending a file is not a correction.
  message(root.id, "Same file again", "push", { device: "phone", scope: "full" }, [ref]);
  expect(currentVersion(db().task(root.id)!, "input")!.version).toBe(2);
  expect(staleResults(db().task(root.id)!)).toHaveLength(1);
});

test("the lookup separates a subject that was never produced from one whose step has not delivered yet", () => {
  const root = plan();
  createChildren(root, [
    { key: "analysis", goal: "Build the table", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
  ]);
  const waiting = describeSubject(db().task(root.id)!, `${root.id}:analysis`);
  expect(waiting.state).toBe("unfinished");
  expect(describeSubject(db().task(root.id)!, `${root.id}:missing`).state).toBe("missing");
  recordInputVersion(root.id, "data v2", "message m1");
  expect(describeSubject(db().task(root.id)!, "input").state).toBe("found");
});
