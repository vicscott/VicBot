import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmationCard } from "../src/autonomy/approvals";
import { afterRestart } from "../src/autonomy/recovery";
import { resetSweepClock, sweep } from "../src/autonomy/reminders";
import { recordInputVersion } from "../src/autonomy/steps";
import { currentVersion, decideVersion, staleResults } from "../src/autonomy/versions";
import { activeWaits, waitOf } from "../src/autonomy/waits";
import { createTask } from "../src/engine/create";
import { personSaid } from "../src/engine/host";
import { wake } from "../src/engine/loop";
import { createChildren } from "../src/engine/plan";
import { answerCard } from "../src/engine/tasks";
import { loadHarnesses } from "../src/harness/registry";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import { settleOrphans } from "../src/wake/worker";

/**
 * The personal-assistant scenario from `docs/personal-assistant.md`, on one synthetic workspace.
 *
 * A result table is delivered from data v2 on Monday. The data is corrected to v3 on Tuesday and is not
 * frozen. On Wednesday the plan continues: the independent parts run, the part that would use the table
 * waits for the person, and a v4 before the answer retires the v3 question. Every step runs through the
 * production path (plan coordination, the scheduler's wake, and the card answer path); the only seeded
 * input is the recorded correction itself, which is the record the assistant is supposed to find.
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
    cwd: mkdtempSync(join(tmpdir(), "vicbot-meeting-")),
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "edited",
  });
  createChildren(root, [
    {
      key: "analysis",
      goal: "Build the result table from the corrected dataset. State the dataset version you used.",
      route: "explore",
      effort: "quick",
      dependsOn: [],
      artifacts: [],
    },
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

/** One worker turn, exactly as the scheduler runs it: claim the inbox, then wake the task. */
async function turn(taskId: string): Promise<boolean> {
  const batch = db().claimInbox(taskId);
  if (!batch.length) return false;
  await wake(taskId, batch);
  return true;
}

function hostRows(rootId: string, pattern: RegExp): number {
  return db()
    .threadFor([rootId], 300)
    .filter((row) => row.author === "host" && pattern.test(row.text)).length;
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  resetSweepClock();
});

test("v2 result → v3 correction → the plan continues → v4 makes the old approval stale", async () => {
  const work = plan();

  // Monday: the dataset reaches v2, and the person freezes it. The delivery below is computed from it.
  recordInputVersion(work.root.id, "data v1: accuracy 0.80, n=120", "monday morning");
  const first = currentVersion(db().task(work.root.id)!, "input")!;
  decideVersion(work.root.id, "input", first.version, "confirmed");
  recordInputVersion(work.root.id, "data v2: accuracy 0.82, n=120", "monday message");
  const monday = currentVersion(db().task(work.root.id)!, "input")!;
  decideVersion(work.root.id, "input", monday.version, "confirmed");
  expect(monday.version).toBe(2);

  // The two independent parts run and deliver. Each result is stamped with the input it used.
  expect(await turn(work.analysis.id)).toBe(true);
  expect(await turn(work.agenda.id)).toBe(true);
  expect(db().task(work.analysis.id)!.status).toBe("done");
  expect(db().task(work.agenda.id)!.status).toBe("done");

  // Tuesday: the data is corrected to v3 and is not frozen. This is the record the assistant must find.
  const tuesday = recordInputVersion(work.root.id, "data v3: accuracy 0.86, n=112 (one site excluded)", "tuesday message");
  expect(tuesday!.version).toBe(monday.version + 1);
  expect(tuesday!.decision).toBe("unconfirmed");

  // The plan coordinates: the draft would run on a result computed from v2, so it waits. The agenda part
  // is already done and nothing else is held.
  expect(await turn(work.root.id)).toBe(true);
  const draft = db().task(work.draft.id)!;
  expect(draft.status).toBe("waiting_input");
  expect(waitOf(draft)).toMatchObject({ subject: "input", version: tuesday!.version, state: "waiting" });
  expect(draft.statusReason).toContain("still based on v2");
  expect(db().task(work.root.id)!.status).toBe("waiting_child");
  expect(db().task(work.root.id)!.statusReason).toBe("waiting for you to decide on the input");
  // Waiting is local: the blocked step holds no queued work, so no worker slot is held for it.
  expect(db().inbox(work.draft.id).filter((event) => event.status === "pending")).toHaveLength(0);
  // One question, naming the version, the source and the decision.
  const card = confirmationCard(work.root.id, "input", tuesday!.version)!;
  expect(card).not.toBeNull();
  expect(card.title).toBe(`Use the input v${tuesday!.version}?`);
  expect(card.body).toContain("tuesday message");
  expect(card.body).toContain("decision unconfirmed");
  expect(db().cards({ open: true })).toHaveLength(1);

  // Wednesday: the person asks to continue. The request is recorded; it does not bypass the question.
  const said = personSaid("继续准备组会", work.root.id);
  expect(said.text).toContain("继续准备组会");
  // A message is not an approval: any turn that the scheduler still has for the plan changes nothing
  // about the question, and the blocked step stays parked.
  await turn(work.root.id);
  expect(db().cards({ open: true })).toHaveLength(1);
  expect(db().task(work.draft.id)!.status).toBe("waiting_input");

  // A v4 lands before the answer. The proactive sweep finds it from the record and retires the v3 question.
  const v4 = recordInputVersion(work.root.id, "data v4: accuracy 0.88, n=115", "wednesday message")!;
  const swept = sweep({ force: true });
  expect(swept.stale).toBe(1);
  expect(db().cards({ open: true })).toHaveLength(1);
  const fresh = confirmationCard(work.root.id, "input", v4.version)!;
  expect(fresh).not.toBeNull();
  expect(fresh.id).not.toBe(card.id);
  expect(waitOf(db().task(work.draft.id)!)!.version).toBe(v4.version);
  expect(hostRows(work.root.id, /moved on before you answered/)).toBe(1);
  // A second pass has nothing new to say.
  expect(sweep({ force: true }).stale).toBe(0);
  expect(hostRows(work.root.id, /moved on before you answered/)).toBe(1);

  // The old approval cannot be used for v4: the retired card refuses, and nothing is released.
  const startsBefore = db().inbox(work.draft.id).filter((event) => event.kind === "start").length;
  expect(() => answerCard(card.id, "approve", null, me)).toThrow(/retired/);
  expect(db().task(work.draft.id)!.status).toBe("waiting_input");
  expect(db().inbox(work.draft.id).filter((event) => event.kind === "start")).toHaveLength(startsBefore);

  // The person answers the question they were actually asked.
  answerCard(fresh.id, "approve", null, me);
  expect(db().task(work.draft.id)!.status).toBe("queued");
  expect(waitOf(db().task(work.draft.id)!)).toMatchObject({ state: "released", decision: "approved", version: v4.version });
  expect(decideVersion(work.root.id, "input", v4.version, "confirmed")!.decision).toBe("confirmed");
  // A second answer, a retry or a restart cannot release it twice.
  expect(() => answerCard(fresh.id, "approve", null, me)).toThrow();
  settleOrphans();
  afterRestart();
  expect(db().ledgerRows(work.draft.id, 60).filter((row) => row.action === "autonomy.release")).toHaveLength(1);

  // The released step runs once, through the ordinary scheduler, and the plan moves on.
  expect(await turn(work.root.id)).toBe(true);
  expect(await turn(work.draft.id)).toBe(true);
  expect(db().task(work.draft.id)!.status).toBe("done");
  expect(db().runs(work.draft.id)).toHaveLength(1);
  // The decision released the step; it did not make the Monday results current. The one message beside
  // the decision says which parts still need a re-run, and from which version.
  const rerun = db().threadFor([work.root.id], 300).filter((row) => row.author === "host" && /Still to re-run/.test(row.text));
  expect(rerun).toHaveLength(1);
  expect(rerun[0]!.text).toContain("part analysis");
  expect(rerun[0]!.text).toContain("computed from v2");

  // What still needs a re-run is readable from the record, not asserted by the runtime: the two Monday
  // parts and the draft written from their table were all computed from v2, while the input is now v4.
  const stale = staleResults(db().task(work.root.id)!);
  expect(stale.map((entry) => entry.subject).sort()).toEqual(
    [`${work.root.id}:agenda`, `${work.root.id}:analysis`, `${work.root.id}:draft`].sort(),
  );
  expect(stale.every((entry) => entry.usedInput.version === monday.version)).toBe(true);
  expect(stale[0]!.current.version).toBe(v4.version);
  expect(activeWaits()).toHaveLength(0);
});

test("a rejection answers the conflict once: the step continues on the confirmed version and is not asked again", async () => {
  const work = plan();
  recordInputVersion(work.root.id, "data v2", "monday message");
  const monday = currentVersion(db().task(work.root.id)!, "input")!;
  decideVersion(work.root.id, "input", monday.version, "confirmed");
  await turn(work.analysis.id);
  const correction = recordInputVersion(work.root.id, "data v3", "tuesday message")!;
  await turn(work.root.id);

  const card = confirmationCard(work.root.id, "input", correction.version)!;
  expect(card).not.toBeNull();
  answerCard(card.id, "reject", null, me);

  // The work continues on the version the person already confirmed, and the refusal is in the record.
  expect(db().task(work.draft.id)!.status).toBe("queued");
  expect(waitOf(db().task(work.draft.id)!)).toMatchObject({ decision: "rejected", version: monday.version });
  expect(currentVersion(db().task(work.root.id)!, "input")!.decision).toBe("rejected");
  const swept = sweep({ force: true, now: Date.now() + 24 * 60 * 60_000 });
  expect(swept.cards).toBe(0);
  expect(swept.reminders).toBe(0);
  expect(db().cards({ open: true })).toHaveLength(0);
});

test("the parent's own synthesis is held by the same decision instead of writing on a stale result", async () => {
  const root = createTask({
    goal: "Prepare the group meeting materials",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd: mkdtempSync(join(tmpdir(), "vicbot-meeting-synthesis-")),
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "edited",
  });
  createChildren(root, [
    { key: "analysis", goal: "Build the result table", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
  ]);
  const analysis = db().children(root.id).find((kid) => kid.planKey === "0:analysis")!;

  recordInputVersion(root.id, "data v1", "monday morning");
  decideVersion(root.id, "input", currentVersion(db().task(root.id)!, "input")!.version, "confirmed");
  recordInputVersion(root.id, "data v2", "monday message");
  const monday = currentVersion(db().task(root.id)!, "input")!;
  decideVersion(root.id, "input", monday.version, "confirmed");

  await turn(analysis.id);
  expect(db().task(analysis.id)!.status).toBe("done");

  const correction = recordInputVersion(root.id, "data v3", "tuesday message")!;
  await turn(root.id);

  // Every part is done, and the plan does not synthesize on an undecided version.
  const held = db().task(root.id)!;
  expect(held.status).toBe("waiting_child");
  expect(held.statusReason).toContain("still based on v2");
  expect(waitOf(held)).toMatchObject({ scope: "synthesis", state: "waiting", version: correction.version });
  expect(db().inbox(root.id).filter((event) => event.kind === "start")).toHaveLength(0);
  const card = confirmationCard(root.id, "input", correction.version)!;
  expect(card).not.toBeNull();
  // The card is on the plan parent, which is still `waiting_child`: answering it must work anyway.
  expect(card.taskId).toBe(root.id);

  answerCard(card.id, "approve", null, me);
  await turn(root.id);
  const finish = db().task(root.id)!;
  expect(finish.status).toBe("queued");
  const starts = db().inbox(root.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  expect(starts[0]!.payload.synthesis).toBe(true);

  // A restart does not synthesize a second time.
  settleOrphans();
  afterRestart();
  expect(db().inbox(root.id).filter((event) => event.kind === "start")).toHaveLength(1);
});
