import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmationCard, ensureConfirmation } from "../src/autonomy/approvals";
import { afterRestart } from "../src/autonomy/recovery";
import { resetSweepClock } from "../src/autonomy/reminders";
import { recordInputVersion } from "../src/autonomy/steps";
import { currentVersion, decideVersion } from "../src/autonomy/versions";
import { parkStep, waitOf } from "../src/autonomy/waits";
import { createTask } from "../src/engine/create";
import { createChildren } from "../src/engine/plan";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import { settleOrphans } from "../src/wake/worker";

/**
 * A restart must not become a second ask. The record survives the process; the boot pass reuses the
 * question it finds, moves it only when the result actually changed, and finishes a release that the
 * crash interrupted — each at most once.
 */

interface Fixture {
  root: Task;
  draft: Task;
}

function fixture(): Fixture {
  const root = createTask({
    goal: "Prepare the group meeting materials",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd: mkdtempSync(join(tmpdir(), "vicbot-autonomy-restart-")),
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "edited",
  });
  createChildren(root, [
    { key: "analysis", goal: "Build the result table", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    { key: "draft", goal: "Draft the slides", route: "explore", effort: "quick", dependsOn: ["analysis"], artifacts: [] },
  ]);
  const kids = db().children(root.id);
  return { root: db().task(root.id)!, draft: kids.find((kid) => kid.planKey === "0:draft")! };
}

function correspondingHostRows(taskId: string, pattern: RegExp): number {
  return db()
    .threadFor([taskId], 200)
    .filter((row) => row.author === "host" && pattern.test(row.text)).length;
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  resetSweepClock();
});

test("a boot with an unchanged question reuses it and resumes the step once, then stays silent", () => {
  const kind = fixture();
  recordInputVersion(kind.root.id, "data v1", "message m0");
  const v2 = recordInputVersion(kind.root.id, "data v2", "message m1")!;
  const root = db().task(kind.root.id)!;
  const wait = parkStep({ task: db().task(kind.draft.id)!, subject: "input", version: v2.version, reason: "needs a decision" })!;
  const card = ensureConfirmation({ root, subject: "input", version: v2, reason: wait.reason, waits: [wait] })!;

  const boot = afterRestart();
  expect(boot.resumed).toBe(1);
  expect(boot.cards).toBe(0);
  expect(waitOf(db().task(kind.draft.id)!)!.resumeCount).toBe(1);
  // The existing card is the question; the boot did not draw a second one and did not release anything.
  expect(db().cards({ open: true }).map((entry) => entry.id)).toEqual([card.id]);
  expect(db().task(kind.draft.id)!.status).toBe("waiting_input");
  expect(correspondingHostRows(kind.root.id, /After a restart/)).toBe(0);

  const second = afterRestart();
  expect(second.resumed).toBe(0);
  expect(db().cards({ open: true })).toHaveLength(1);
  expect(db().task(kind.draft.id)!.status).toBe("waiting_input");
});

test("a confirmation recorded before the crash is released exactly once at the next boot", () => {
  const kind = fixture();
  recordInputVersion(kind.root.id, "data v1", "message m0");
  const v2 = recordInputVersion(kind.root.id, "data v2", "message m1")!;
  const root = db().task(kind.root.id)!;
  const wait = parkStep({ task: db().task(kind.draft.id)!, subject: "input", version: v2.version, reason: "needs a decision" })!;
  ensureConfirmation({ root, subject: "input", version: v2, reason: wait.reason, waits: [wait] });
  // The answer was decided and written; the release never ran.
  decideVersion(kind.root.id, "input", v2.version, "confirmed");
  db().finishInboxFor(kind.draft.id);

  const boot = afterRestart();
  expect(boot.released).toBe(1);
  expect(db().task(kind.draft.id)!.status).toBe("queued");
  expect(waitOf(db().task(kind.draft.id)!)).toMatchObject({ state: "released", decision: "approved", version: 2 });
  const releases = db().ledgerRows(kind.draft.id, 50).filter((row) => row.action === "autonomy.release");
  expect(releases).toHaveLength(1);

  // A second boot must not release it again.
  expect(afterRestart().released).toBe(0);
  expect(db().ledgerRows(kind.draft.id, 50).filter((row) => row.action === "autonomy.release")).toHaveLength(1);
});

test("a correction that landed before the restart moves the question once and says so once", () => {
  const kind = fixture();
  recordInputVersion(kind.root.id, "data v1", "message m0");
  const v2 = recordInputVersion(kind.root.id, "data v2", "message m1")!;
  const wait = parkStep({ task: db().task(kind.draft.id)!, subject: "input", version: v2.version, reason: "needs a decision" })!;
  ensureConfirmation({ root: db().task(kind.root.id)!, subject: "input", version: v2, reason: wait.reason, waits: [wait] });
  const v3 = recordInputVersion(kind.root.id, "data v3", "message m2")!;

  const boot = afterRestart();
  expect(boot.stale).toBe(1);
  expect(boot.cards).toBe(1);
  expect(waitOf(db().task(kind.draft.id)!)!.version).toBe(v3.version);
  expect(confirmationCard(kind.root.id, "input", v2.version)).toBeNull();
  expect(confirmationCard(kind.root.id, "input", v3.version)).not.toBeNull();
  expect(correspondingHostRows(kind.root.id, /moved on to/)).toBe(1);

  const second = afterRestart();
  expect(second.stale).toBe(0);
  expect(correspondingHostRows(kind.root.id, /moved on to/)).toBe(1);

  // A third correction is new information, so the boot is allowed to act on it once.
  const v4 = recordInputVersion(kind.root.id, "data v4", "message m3")!;
  expect(currentVersion(db().task(kind.root.id)!, "input")!.version).toBe(v4.version);
  expect(afterRestart().stale).toBe(1);
  expect(afterRestart().stale).toBe(0);
});

test("the production boot path runs the recovery: settleOrphans restores a waiting step", () => {
  const kind = fixture();
  recordInputVersion(kind.root.id, "data v1", "message m0");
  const v2 = recordInputVersion(kind.root.id, "data v2", "message m1")!;
  const wait = parkStep({ task: db().task(kind.draft.id)!, subject: "input", version: v2.version, reason: "needs a decision" })!;
  ensureConfirmation({ root: db().task(kind.root.id)!, subject: "input", version: v2, reason: wait.reason, waits: [wait] });

  settleOrphans();

  expect(waitOf(db().task(kind.draft.id)!)!.resumeCount).toBe(1);
  expect(db().cards({ open: true })).toHaveLength(1);
  settleOrphans();
  expect(waitOf(db().task(kind.draft.id)!)!.resumeCount).toBe(1);
});
