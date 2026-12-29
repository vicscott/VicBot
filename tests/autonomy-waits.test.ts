import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmationCard, ensureConfirmation } from "../src/autonomy/approvals";
import { REMIND_AFTER_MS, resetSweepClock, sweep } from "../src/autonomy/reminders";
import { recordInputVersion } from "../src/autonomy/steps";
import { currentVersion, decideVersion } from "../src/autonomy/versions";
import { activeWaits, parkStep, waitOf } from "../src/autonomy/waits";
import { createTask } from "../src/engine/create";
import { createChildren } from "../src/engine/plan";
import { answerCard } from "../src/engine/tasks";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

/**
 * The question a blocked step asks: one card per conflict, released once, stale answers refused, and a
 * rejection that stops the asking without erasing the decision.
 */

const me = { device: "phone", scope: "full" as const };

interface Fixture {
  root: Task;
  analysis: Task;
  draft: Task;
  agenda: Task;
}

function fixture(): Fixture {
  const root = createTask({
    goal: "Prepare the group meeting materials",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd: mkdtempSync(join(tmpdir(), "vicbot-autonomy-waits-")),
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "edited",
  });
  createChildren(root, [
    { key: "analysis", goal: "Build the result table", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    { key: "draft", goal: "Draft the slides", route: "explore", effort: "quick", dependsOn: ["analysis"], artifacts: [] },
    { key: "agenda", goal: "Prepare the agenda", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
  ]);
  const kids = db().children(root.id);
  return {
    root: db().task(root.id)!,
    analysis: kids.find((kid) => kid.planKey === "0:analysis")!,
    draft: kids.find((kid) => kid.planKey === "0:draft")!,
    agenda: kids.find((kid) => kid.planKey === "0:agenda")!,
  };
}

function parked(kind: Fixture, version = 2, now = Date.now()): Task {
  recordInputVersion(kind.root.id, `data v${version}`, `message m${version}`);
  const current = currentVersion(db().task(kind.root.id)!, "input")!;
  const wait = parkStep({
    task: db().task(kind.draft.id)!,
    subject: "input",
    version: current.version,
    reason: "the draft would run on an undecided correction",
    now,
  })!;
  ensureConfirmation({ root: db().task(kind.root.id)!, subject: "input", version: current, reason: wait.reason, waits: [wait], now });
  return db().task(kind.draft.id)!;
}

function hostMessages(rootId: string, pattern: RegExp): number {
  return db()
    .threadFor([rootId], 200)
    .filter((row) => row.author === "host" && pattern.test(row.text)).length;
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  resetSweepClock();
});

test("a parked step leaves the queue, records its reason and version, and holds no inbox event", () => {
  const kind = fixture();
  // A v1 confirmed baseline, then a correction nobody decided on.
  const first = recordInputVersion(kind.root.id, "data v1", "message m0")!;
  decideVersion(kind.root.id, "input", first.version, "confirmed");
  const corrected = recordInputVersion(kind.root.id, "data v2", "message m1")!;

  db().finishInboxFor(kind.draft.id);
  const wait = parkStep({
    task: db().task(kind.draft.id)!,
    subject: "input",
    version: corrected.version,
    reason: "the draft would run on an undecided correction",
  })!;

  const task = db().task(kind.draft.id)!;
  expect(task.status).toBe("waiting_input");
  expect(waitOf(task)).toMatchObject({ subject: "input", version: 2, state: "waiting", rootId: kind.root.id });
  expect(wait.reason).toContain("the draft would run on an undecided correction");
  expect(db().inbox(kind.draft.id).filter((event) => event.status === "pending")).toHaveLength(0);
  expect(activeWaits().map((entry) => entry.wait.id)).toEqual([wait.id]);
  // The other parts are untouched: waiting is local to the step.
  expect(db().task(kind.agenda.id)!.status).not.toBe("waiting_input");
  expect(db().ledgerRows(kind.draft.id, 20).map((row) => row.action)).toContain("autonomy.wait");
});

test("two steps blocked by the same correction share one card instead of asking twice", () => {
  const kind = fixture();
  recordInputVersion(kind.root.id, "data v1", "message m0");
  const corrected = recordInputVersion(kind.root.id, "data v2", "message m1")!;
  const root = db().task(kind.root.id)!;
  const a = parkStep({ task: db().task(kind.draft.id)!, subject: "input", version: corrected.version, reason: "needs a decision" })!;
  const b = parkStep({ task: db().task(kind.agenda.id)!, subject: "input", version: corrected.version, reason: "needs a decision" })!;
  const first = ensureConfirmation({ root, subject: "input", version: corrected, reason: a.reason, waits: [a] })!;
  const second = ensureConfirmation({ root, subject: "input", version: corrected, reason: b.reason, waits: [b] })!;
  expect(second.id).toBe(first.id);
  expect(db().cards({ open: true })).toHaveLength(1);
  const waitIds = (db().card(first.id)!.data?.autonomyWaits ?? "").split(",");
  expect(waitIds).toEqual([a.id, b.id]);

  // A correction to the same subject moves both waits to it, with one card and one sentence.
  const v3 = recordInputVersion(kind.root.id, "data v3", "message m2")!;
  const swept = sweep({ force: true });
  expect(swept.stale).toBe(2);
  expect(db().cards({ open: true })).toHaveLength(1);
  expect(db().card(first.id)!.status).toBe("expired");
  const moved = db().cards({ open: true })[0]!;
  expect(moved.data?.autonomyVersion).toBe(String(v3.version));
  expect((moved.data?.autonomyWaits ?? "").split(",").sort()).toEqual([a.id, b.id].sort());
  expect(waitOf(db().task(kind.draft.id)!)!.version).toBe(v3.version);
  expect(waitOf(db().task(kind.agenda.id)!)!.version).toBe(v3.version);
  expect(hostMessages(kind.root.id, /moved on before you answered/)).toBe(1);
});

test("approving a version releases every step on the card, exactly once", () => {
  const kind = fixture();
  recordInputVersion(kind.root.id, "data v1", "message m0");
  const corrected = recordInputVersion(kind.root.id, "data v2", "message m1")!;
  const root = db().task(kind.root.id)!;
  const a = parkStep({ task: db().task(kind.draft.id)!, subject: "input", version: corrected.version, reason: "needs a decision" })!;
  const b = parkStep({ task: db().task(kind.agenda.id)!, subject: "input", version: corrected.version, reason: "needs a decision" })!;
  const card = ensureConfirmation({ root, subject: "input", version: corrected, reason: a.reason, waits: [a, b] })!;
  db().finishInboxFor(kind.draft.id);
  db().finishInboxFor(kind.agenda.id);

  answerCard(card.id, "approve", null, me);

  expect(db().task(kind.draft.id)!.status).toBe("queued");
  expect(db().task(kind.agenda.id)!.status).toBe("queued");
  expect(waitOf(db().task(kind.draft.id)!)).toMatchObject({ state: "released", decision: "approved", version: 2 });
  expect(decideVersion(kind.root.id, "input", 2, "confirmed")!.decision).toBe("confirmed");

  // The answer cannot be given twice, and the release key cannot fire twice.
  expect(() => answerCard(card.id, "approve", null, me)).toThrow();
  const releases = db().ledgerRows(kind.draft.id, 50).filter((row) => row.action === "autonomy.release");
  expect(releases).toHaveLength(1);
  const starts = db().inbox(kind.draft.id).filter((event) => event.kind === "start");
  expect(starts.length).toBeLessThanOrEqual(1);
});

test("an answer to a question about an older version releases nothing and asks about the current one", () => {
  const kind = fixture();
  recordInputVersion(kind.root.id, "data v1", "message m0");
  const v2 = recordInputVersion(kind.root.id, "data v2", "message m1")!;
  const root = db().task(kind.root.id)!;
  const wait = parkStep({ task: db().task(kind.draft.id)!, subject: "input", version: v2.version, reason: "needs a decision" })!;
  const old = ensureConfirmation({ root, subject: "input", version: v2, reason: wait.reason, waits: [wait] })!;

  // The correction moves on before the person answers: a v3 the card never mentioned.
  const v3 = recordInputVersion(kind.root.id, "data v3", "message m2")!;
  const before = db().inbox(kind.draft.id).filter((event) => event.kind === "start").length;

  answerCard(old.id, "approve", null, me);

  expect(db().task(kind.draft.id)!.status).toBe("waiting_input");
  expect(db().inbox(kind.draft.id).filter((event) => event.kind === "start")).toHaveLength(before);
  expect(db().ledgerRows(kind.root.id, 50).map((row) => row.action)).toContain("autonomy.approval.stale");
  const stale = db().ledgerRows(kind.root.id, 50).find((row) => row.action === "autonomy.approval.stale")!;
  expect(stale.detail).toMatchObject({ version: 2, currentVersion: v3.version });
  // The person is asked about the version that is actually current.
  const current = confirmationCard(kind.root.id, "input", v3.version);
  expect(current).not.toBeNull();
  expect(waitOf(db().task(kind.draft.id)!)!.version).toBe(v3.version);
});

test("rejecting a version continues on the last confirmed one and does not ask about it again", () => {
  const kind = fixture();
  const v1 = recordInputVersion(kind.root.id, "data v1", "message m0")!;
  decideVersion(kind.root.id, "input", v1.version, "confirmed");
  const v2 = recordInputVersion(kind.root.id, "data v2", "message m1")!;
  const root = db().task(kind.root.id)!;
  const wait = parkStep({ task: db().task(kind.draft.id)!, subject: "input", version: v2.version, reason: "needs a decision" })!;
  const card = ensureConfirmation({ root, subject: "input", version: v2, reason: wait.reason, waits: [wait] })!;

  answerCard(card.id, "reject", null, me);

  // The step runs on what the person already accepted, and the record says which version that was.
  expect(db().task(kind.draft.id)!.status).toBe("queued");
  expect(waitOf(db().task(kind.draft.id)!)).toMatchObject({ state: "released", decision: "rejected", version: 1 });
  expect(currentVersion(db().task(kind.root.id)!, "input")!.decision).toBe("rejected");

  // A later sweep neither reopens the question nor reminds about it.
  const later = sweep({ force: true, now: Date.now() + REMIND_AFTER_MS + 60_000 });
  expect(later.cards).toBe(0);
  expect(later.reminders).toBe(0);
  expect(db().cards({ open: true })).toHaveLength(0);
  expect(hostMessages(kind.root.id, /Still waiting/)).toBe(0);
});

test("a reminder is sent once per version, however many passes run", () => {
  const kind = fixture();
  recordInputVersion(kind.root.id, "data v1", "message m0");
  const now = Date.now();
  parked(kind, 2, now);

  const tooEarly = sweep({ force: true, now: now + 60_000 });
  expect(tooEarly.reminders).toBe(0);

  const due = sweep({ force: true, now: now + REMIND_AFTER_MS + 1_000 });
  expect(due.reminders).toBe(1);
  expect(hostMessages(kind.root.id, /Still waiting on you/)).toBe(1);

  const repeated = sweep({ force: true, now: now + REMIND_AFTER_MS + 2_000 });
  expect(repeated.reminders).toBe(0);
  expect(hostMessages(kind.root.id, /Still waiting on you/)).toBe(1);
});
