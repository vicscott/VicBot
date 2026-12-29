import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseInputVersion, versionStatementOnly } from "../src/autonomy/input-text";
import { afterRestart } from "../src/autonomy/recovery";
import { resetSweepClock, sweep } from "../src/autonomy/reminders";
import { deliveryBoundary, recordStepResult } from "../src/autonomy/steps";
import { currentVersion, readResults, staleResults } from "../src/autonomy/versions";
import { activeWaits, waitOf } from "../src/autonomy/waits";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { createChildren } from "../src/engine/plan";
import { answerCard, intake, message } from "../src/engine/tasks";
import { loadHarnesses } from "../src/harness/registry";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import { settleOrphans } from "../src/wake/worker";

/**
 * The production intake for an explicit input version: the person's own message.
 *
 * The scenario is the same one the boundary tests cover, but nothing is recorded by hand — every
 * version arrives as a real message through `intake` or `message`, and every step runs through the
 * scheduler's wake. A correction that reaches a step which was already released is the case this
 * file exists for: the step keeps running on what was authorized, and the deliverable says so.
 */

const me = { device: "phone", scope: "full" as const };

await loadHarnesses();

interface Plan {
  root: Task;
  analysis: Task;
  draft: Task;
  agenda: Task;
}

function plan(): Plan {
  const root = createTask({
    goal: "Prepare the group meeting materials",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd: mkdtempSync(join(tmpdir(), "vicbot-intake-")),
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "edited",
  });
  createChildren(root, [
    { key: "analysis", goal: "Build the result table from the dataset", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    { key: "draft", goal: "Draft the group meeting slides from the result table", route: "explore", effort: "quick", dependsOn: ["analysis"], artifacts: [] },
    { key: "agenda", goal: "Prepare the meeting agenda", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
  ]);
  const kids = db().children(root.id);
  return {
    root: db().task(root.id)!,
    analysis: kids.find((kid) => kid.planKey === "0:analysis")!,
    draft: kids.find((kid) => kid.planKey === "0:draft")!,
    agenda: kids.find((kid) => kid.planKey === "0:agenda")!,
  };
}

test("a fresh dependency cannot hide an older input in a combined result", () => {
  const { root, analysis, agenda, draft } = plan();
  message(root.id, "数据 v2", "push", me);
  recordStepResult({ ...analysis, status: "done", result: "table" });
  message(root.id, "数据更正为 v3", "push", me);
  recordStepResult({ ...agenda, status: "done", result: "agenda" });
  recordStepResult({ ...draft, dependsOn: [analysis.planKey!, agenda.planKey!], status: "done", result: "slides" });
  const stamps = readResults(db().task(root.id)!);
  expect(stamps.find(s => s.taskId === agenda.id)?.usedInput?.version).toBe(3);
  expect(stamps.find(s => s.taskId === draft.id)?.usedInput?.version).toBe(2);
});

async function turn(taskId: string): Promise<boolean> {
  const batch = db().claimInbox(taskId);
  if (!batch.length) return false;
  await wake(taskId, batch);
  return true;
}

/** One task's scheduled work, to completion. Bounded so a stuck plan fails the test instead of hanging. */
async function pump(taskId: string, max = 6): Promise<void> {
  for (let i = 0; i < max; i++) if (!(await turn(taskId))) return;
}

function reports(rootId: string): string[] {
  return db()
    .threadFor([rootId], 300)
    .filter((row) => row.author === "host" && row.kind === "report")
    .map((row) => row.text);
}

function inputVersion(rootId: string): number {
  return currentVersion(db().task(rootId)!, "input")?.version ?? 0;
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  resetSweepClock();
});

test("the parser reads explicit statements and rejects questions, history, negation and comparisons", () => {
  expect(parseInputVersion("数据 v2")).toEqual({ version: 2, kind: "stated", text: "数据 v2" });
  expect(parseInputVersion("数据集更正为 v3")).toMatchObject({ version: 3, kind: "corrected" });
  expect(parseInputVersion("改为 v4")).toMatchObject({ version: 4, kind: "corrected" });
  expect(parseInputVersion("这次从 v2 更正为 v3")).toMatchObject({ version: 3, kind: "corrected" });
  expect(parseInputVersion("the data is v3")).toMatchObject({ version: 3 });
  expect(parseInputVersion("corrected to v4")).toMatchObject({ version: 4, kind: "corrected" });
  // A correction that is also a question is still a statement when the question is its own clause.
  expect(parseInputVersion("更正为 v3，可以吗？")).toMatchObject({ version: 3, kind: "corrected" });

  expect(parseInputVersion("数据 v3 是什么？")).toBeNull();
  expect(parseInputVersion("数据 v3 是否已经确认")).toBeNull();
  expect(parseInputVersion("之前的数据是 v2")).toBeNull();
  expect(parseInputVersion("原来的 v2 就不用了")).toBeNull();
  expect(parseInputVersion("不要用数据 v3")).toBeNull();
  expect(parseInputVersion("数据 v2 和 v3 的区别")).toBeNull();
  expect(parseInputVersion("> 数据 v2")).toBeNull();
  expect(parseInputVersion("继续准备组会")).toBeNull();
  expect(parseInputVersion("这次组会讨论 v3 的评审意见")).toBeNull();

  // Only a message that does nothing else is exempt from the plan-amendment path.
  expect(versionStatementOnly("数据更正为 v3，谢谢")).toBe(true);
  expect(versionStatementOnly("数据更正为 v3，并且用 CSV 输出")).toBe(false);
  expect(versionStatementOnly("继续准备组会")).toBe(false);
});

test("a real message states the input version; questions, history and ordinary talk do not", () => {
  const work = plan();

  intake("数据 v2 已确认", { taskId: work.root.id }, me);
  const stated = currentVersion(db().task(work.root.id)!, "input")!;
  expect(stated.version).toBe(2);
  expect(stated.decision).toBe("confirmed");
  expect(stated.source).toContain("message n_");

  intake("数据 v3 是什么？", { taskId: work.root.id }, me);
  intake("之前的数据是 v3", { taskId: work.root.id }, me);
  intake("继续准备组会", { taskId: work.root.id }, me);
  expect(inputVersion(work.root.id)).toBe(2);

  message(work.root.id, "改为 v3", "push", me);
  const corrected = currentVersion(db().task(work.root.id)!, "input")!;
  expect(corrected.version).toBe(3);
  expect(corrected.decision).toBe("unconfirmed");
  // Re-sending the same correction is the same version, not a fourth one.
  message(work.root.id, "改为 v3", "push", me);
  expect(inputVersion(work.root.id)).toBe(3);
  // The version statement did not become a requirement amendment: the plan was not renewed.
  expect(db().task(work.root.id)!.renewals).toBe(0);
  expect(db().children(work.root.id).map((kid) => kid.planKey)).toEqual(["0:analysis", "0:draft", "0:agenda"]);
});

test("corrections sent as messages park the consuming step, move the question to v4, and mark the deliverable", async () => {
  const work = plan();
  intake("数据 v2 已确认", { taskId: work.root.id }, me);
  await pump(work.analysis.id);
  await pump(work.agenda.id);
  expect(db().task(work.analysis.id)!.status).toBe("done");

  // Tuesday's correction, as a message.
  message(work.root.id, "数据更正为 v3，先别冻结", "push", me);
  await pump(work.root.id);
  expect(db().task(work.draft.id)!.status).toBe("waiting_input");
  expect(waitOf(db().task(work.draft.id)!)).toMatchObject({ subject: "input", version: 3, state: "waiting" });
  expect(db().cards({ open: true })).toHaveLength(1);
  expect(db().task(work.root.id)!.statusReason).toBe("waiting for you to decide on the input");

  // Wednesday's correction before the answer: the question moves, the old one is retired.
  message(work.root.id, "改为 v4", "push", me);
  const swept = sweep({ force: true });
  expect(swept.stale).toBe(1);
  const moved = db().cards({ open: true });
  expect(moved).toHaveLength(1);
  expect(moved[0]!.data?.autonomyVersion).toBe("4");
  expect(waitOf(db().task(work.draft.id)!)!.version).toBe(4);

  // The retired v3 question cannot authorize v4.
  const v3Card = db().cards({}).find((card) => card.data?.autonomyVersion === "3")!;
  expect(() => answerCard(v3Card.id, "approve", null, me)).toThrow(/already answered/);
  expect(db().task(work.draft.id)!.status).toBe("waiting_input");

  answerCard(moved[0]!.id, "approve", null, me);
  await pump(work.root.id);
  await pump(work.draft.id);
  await pump(work.root.id);
  expect(db().task(work.draft.id)!.status).toBe("done");
  expect(db().task(work.root.id)!.status).toBe("done");

  // The deliverable names the results that were not recomputed, and the draft's own stamp says what it
  // was computed from — not the version that happened to be current when it finished.
  const report = reports(work.root.id).at(-1)!;
  expect(report).toContain("Results computed from an older input");
  expect(report).toContain("part analysis: computed from the input v2");
  const draftStamp = readResults(db().task(work.root.id)!).find((stamp) => stamp.subject.endsWith(":draft"))!;
  expect(draftStamp.usedInput!.version).toBe(2);
  expect(staleResults(db().task(work.root.id)!).length).toBeGreaterThanOrEqual(3);
});

test("a correction that arrives after the release re-parks the step instead of running on the old approval", async () => {
  const work = plan();
  intake("数据 v2 已确认", { taskId: work.root.id }, me);
  await pump(work.analysis.id);
  await pump(work.agenda.id);

  // v3 is decided and its approval releases the draft.
  message(work.root.id, "更正为 v3", "push", me);
  await pump(work.root.id);
  const v3Card = db().cards({ open: true })[0]!;
  answerCard(v3Card.id, "approve", null, me);
  expect(db().task(work.draft.id)!.status).toBe("queued");
  expect(db().ledgerRows(work.draft.id, 60).filter((row) => row.action === "autonomy.release")).toHaveLength(1);

  // v4 lands before the released step started. The approval was for v3, so the step does not run on
  // v4's authority: the next coordination parks it again and asks about v4.
  message(work.root.id, "改为 v4", "push", me);
  expect(inputVersion(work.root.id)).toBe(4);
  await pump(work.root.id);
  expect(db().task(work.draft.id)!.status).toBe("waiting_input");
  expect(waitOf(db().task(work.draft.id)!)).toMatchObject({ state: "waiting", version: 4 });
  expect(db().inbox(work.draft.id).filter((event) => event.kind === "start")).toHaveLength(0);
  const v4Card = db().cards({ open: true })[0]!;
  expect(v4Card.data?.autonomyVersion).toBe("4");
  expect(() => answerCard(v3Card.id, "approve", null, me)).toThrow(/already answered/);

  // Deciding v4 is what lets the step run, and the run is still a result computed from the v2 table.
  answerCard(v4Card.id, "approve", null, me);
  await pump(work.root.id);
  await pump(work.draft.id);
  expect(db().task(work.draft.id)!.status).toBe("done");
  const draftStamp = readResults(db().task(work.root.id)!).find((stamp) => stamp.subject.endsWith(":draft"))!;
  expect(draftStamp.usedInput!.version).toBe(2);

  await pump(work.root.id);
  expect(db().task(work.root.id)!.status).toBe("done");
  const report = reports(work.root.id).at(-1)!;
  expect(report).toContain("Results computed from an older input");
  expect(report).toContain("part analysis: computed from the input v2");
  expect(db().ledgerRows(work.root.id, 200).map((row) => row.action)).toContain("autonomy.delivery.stale");
});

test("a correction that arrives before the final synthesis holds the deliverable, then marks the old results", async () => {
  const work = plan();
  intake("数据 v2 已确认", { taskId: work.root.id }, me);
  await pump(work.analysis.id);
  await pump(work.agenda.id);
  await pump(work.root.id);
  await pump(work.draft.id);
  expect(db().task(work.draft.id)!.status).toBe("done");
  expect(reports(work.root.id)).toHaveLength(0);

  // v4 arrives with every part delivered and the synthesis not yet run.
  message(work.root.id, "改为 v4", "push", me);
  await pump(work.root.id);

  // The deliverable is held: v4 is undecided and every part was computed from v2.
  expect(db().task(work.root.id)!.status).toBe("waiting_child");
  expect(waitOf(db().task(work.root.id)!)).toMatchObject({ scope: "synthesis", version: 4 });
  expect(db().inbox(work.root.id).filter((event) => event.kind === "start")).toHaveLength(0);
  expect(reports(work.root.id)).toHaveLength(0);
  expect(db().cards({ open: true })).toHaveLength(1);

  // The decision releases the synthesis exactly once; the answer names what was not recomputed.
  const hold = db().cards({ open: true })[0]!;
  answerCard(hold.id, "approve", null, me);
  await pump(work.root.id);
  expect(db().task(work.root.id)!.status).toBe("done");
  const report = reports(work.root.id).at(-1)!;
  expect(report).toContain("Results computed from an older input");
  expect(report).toContain("computed from the input v2");
  expect(db().ledgerRows(work.root.id, 200).map((row) => row.action)).toContain("autonomy.delivery.stale");

  // A restart after the delivery adds no second release and no second answer.
  settleOrphans();
  afterRestart();
  expect(activeWaits()).toHaveLength(0);
  expect(reports(work.root.id)).toHaveLength(1);

  // The boundary is also available to a caller that composes the deliverable itself.
  expect(deliveryBoundary(db().task(work.root.id)!)).toContain("Results computed from an older input");
});
