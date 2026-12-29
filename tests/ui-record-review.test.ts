import { describe, expect, test } from "bun:test";
import type { GoalOmissionReview, GoalRequirement } from "../src/reviewer/goal-omission";
import { checkKind, goalGroups, splitReviews, type ReviewBatch } from "../ui/features/record/review";

const requirement = (id: string, state: GoalRequirement["state"], action: GoalRequirement["action"]): GoalRequirement => ({
  kind: "constraint",
  id,
  text: id,
  state,
  action,
  evidence: [],
});

function goal(over: Partial<GoalOmissionReview> = {}): GoalOmissionReview {
  return {
    version: 1,
    status: "covered",
    goal: "write report.md",
    revision: 2,
    latestRevision: 2,
    superseded: false,
    final: { seq: 10, source: "events", ref: "1", status: "done", ts: 1 },
    requirements: 0,
    covered: 0,
    omitted: 0,
    unverified: 0,
    revoked: 0,
    items: [],
    truncated: false,
    text: "",
    ...over,
  };
}

function batch(
  lastSeq: number,
  options: { final?: boolean; summary?: boolean; goal?: Partial<GoalOmissionReview>; counts?: Record<string, number> } = {},
): ReviewBatch {
  return {
    firstSeq: lastSeq - 4,
    lastSeq,
    counts: options.counts ?? { "host.status": 2 },
    summary: options.summary === false
      ? null
      : {
          observations: 2,
          failures: 0,
          unconfirmedInInterval: 0,
          lastStatus: "done",
          ...(options.final ? { goalReview: goal(options.goal) } : {}),
        },
  };
}

describe("which reviewer batch is the final check", () => {
  test('a newer brief retires the old check without modifying its audit record or borrowing a child verdict', () => {
    const parent = batch(11, { final: true });
    parent.summary!.taskId = 'parent';
    const child = batch(20, { final: true });
    child.summary!.taskId = 'child';
    const edit = { type: 'brief', taskId: 'parent', seq: 12, phase: '3' };
    expect(splitReviews([parent, child], [{ ...edit, taskId: 'child' }], 'parent').final).toBe(parent);
    expect(splitReviews([parent, child], [edit], 'parent')).toEqual({ final: null, history: [parent, child] });
    expect(parent.summary?.goalReview?.superseded).toBeFalse();
    expect(splitReviews([batch(12, {final:true, goal:{superseded:true}})]).final).toBeNull();
  });
  test("the newest completion is the one final check, not every later batch", () => {
    const split = splitReviews([
      batch(4, { summary: false }),
      batch(10, { final: true }),
      batch(20),
      batch(30, { final: true }),
      batch(32),
    ]);
    expect(split.final?.lastSeq).toBe(30);
    expect(split.history.map((entry) => entry.lastSeq)).toEqual([4, 10, 20, 32]);
  });

  test("a legacy batch with no summary is history, never a final check", () => {
    const split = splitReviews([batch(8, { summary: false }), batch(12)]);
    expect(split.final).toBeNull();
    expect(split.history.map((entry) => entry.lastSeq)).toEqual([8, 12]);
  });

  test("no review records leave both the final check and the history empty", () => {
    expect(splitReviews([])).toEqual({ final: null, history: [] });
  });
});

describe("final-check groups keep three meanings apart", () => {
  test("omitted requirements are executable to-dos and unverified ones stay read-only", () => {
    const groups = goalGroups(goal({
      status: "omitted",
      covered: 2,
      omitted: 2,
      unverified: 2,
      items: [
        requirement("report.md", "omitted", "produce"),
        requirement("report-md", "omitted", "run-check"),
        requirement("add a chart", "unverified", "confirm"),
        requirement("review the source", "unverified", "wait-for-person"),
      ],
    }));
    expect(groups.todo.map((entry) => entry.id)).toEqual(["report.md", "report-md"]);
    expect(groups.verify.map((entry) => entry.id)).toEqual(["add a chart", "review the source"]);
    expect(groups.covered).toBe(2);
  });

  test("done, omissions, confirmation, an unknown check and an empty contract stay distinct", () => {
    expect(checkKind(goal({ status: "covered" }))).toBe("done");
    expect(checkKind(goal({ status: "omitted" }))).toBe("omitted");
    expect(checkKind(goal({ status: "unverified" }))).toBe("unverified");
    expect(checkKind(goal({ status: "unavailable" }))).toBe("unknown");
    expect(checkKind(goal({ status: "empty" }))).toBe("none");
  });
});
