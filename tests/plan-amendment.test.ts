import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "../src/config";
import { createTask } from "../src/engine/create";
import { openCard } from "../src/engine/host";
import { wake } from "../src/engine/loop";
import { planAmendmentHeld, planAmendments, schedulePlanAmendmentReplan } from "../src/engine/plan-amendment";
import { coordinate, createChildren } from "../src/engine/plan";
import { settle } from "../src/engine/settle";
import { answerCard, cancel, editContract, message, withdraw } from "../src/engine/tasks";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { PlanItem, Run, Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

const me = { device: "test", scope: "full" as const };

const parts: PlanItem[] = [
  { key: "collect", goal: "Collect the inputs.", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
  { key: "write", goal: "Write the integrated answer.", route: "explore", effort: "quick", dependsOn: ["collect"], artifacts: [] },
];

beforeEach(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

function planParent(meta: Record<string, string> = {}): Task {
  return createTask({
    goal: "Produce one integrated answer",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd: mkdtempSync(join(tmpdir(), "vicbot-plan-amendment-")),
    contract: { acceptance: [], constraints: ["Keep the existing requirements."], artifacts: [] },
    contractTier: "edited",
    meta,
  });
}

function installedPlan(meta: Record<string, string> = {}): { parent: Task; kids: Task[] } {
  const parent = planParent(meta);
  expect(createChildren(parent, parts)).toBeNull();
  return { parent, kids: db().children(parent.id) };
}

function donePlan(meta: Record<string, string> = {}): { parent: Task; kids: Task[] } {
  const plan = installedPlan(meta);
  for (const kid of plan.kids) settle(kid.id, "done", "part complete", { result: `${kid.planKey} result` });
  return { parent: db().task(plan.parent.id)!, kids: db().children(plan.parent.id) };
}

function blockedCard(taskId: string, data: Record<string, string>): ReturnType<typeof openCard> {
  return openCard({
    taskId,
    kind: "blocked",
    title: "Retry",
    body: "Choose Try again.",
    options: [
      { id: "retry", label: "Try again" },
      { id: "close", label: "Close it" },
    ],
    allowText: true,
    data,
  });
}

test("a message while waiting on plan children is a durable amendment and keeps the normal note queued", () => {
  const { parent } = installedPlan();
  const note = message(parent.id, "Use CSV rather than Markdown.", "push", me);

  const waiting = db().task(parent.id)!;
  expect(waiting.status).toBe("waiting_child");
  expect(note.status).toBe("queued");
  expect(planAmendments(waiting)).toMatchObject([
    {
      noteId: note.id,
      kind: "message",
      text: "Use CSV rather than Markdown.",
      state: "pending",
      renewal: 0,
    },
  ]);
  expect(db().inbox(parent.id).filter((event) => event.kind === "note")).toHaveLength(0);

  withdraw(note.id, me);
  expect(planAmendments(db().task(parent.id)!)[0]!.state).toBe("cancelled");
  expect(planAmendmentHeld(db().task(parent.id)!)).toBe(false);
});

test("an amendment waits for active work, then cancels a queued external part at the boundary", () => {
  const parent = planParent();
  expect(createChildren(parent, [parts[0]!, { ...parts[1]!, route: "operate" }])).toBeNull();
  const kids = db().children(parent.id);
  expect(db().claimJob(kids[0]!.id, "test", 60_000, parent.cwd)).toBe(true);
  expect(
    db().patchTask(parent.id, {
      trust: "workspace",
      ceiling: "workspace",
      result: "Partial result from the first round.",
      meta: { ...parent.meta, triageApproved: "1", synthesized: "1" },
    }),
  ).not.toBeNull();
  message(parent.id, "Deliver a CSV as well.", "push", me);
  message(parent.id, "Do not change the source files.", "push", me);

  const early = schedulePlanAmendmentReplan(db().task(parent.id)!);
  expect(early.action).toBe("waiting");
  expect(db().task(parent.id)!.status).toBe("waiting_child");
  expect(db().task(parent.id)!.renewals).toBe(0);

  settle(kids[0]!.id, "done", "first part", { result: "Collected." });
  db().releaseJob(kids[0]!.id);

  coordinate(db().task(parent.id)!);
  const updated = db().task(parent.id)!;
  expect(db().task(kids[1]!.id)?.status).toBe("cancelled");
  expect(db().inbox(kids[1]!.id)).toHaveLength(0);
  expect(updated.status).toBe("queued");
  expect(updated.statusReason).toContain("person amendment");
  expect(updated.renewals).toBe(1);
  expect(updated.trust).toBe("workspace");
  expect(updated.ceiling).toBe("workspace");
  expect(updated.meta.triageApproved).toBe("1");
  expect(updated.meta.synthesized).toBeUndefined();
  expect(updated.contract.constraints).toContain("Keep the existing requirements.");
  expect(updated.contract.constraints.join("\n")).toContain("Deliver a CSV as well.");
  expect(updated.result).toBe("Partial result from the first round.");
  expect(planAmendments(updated).every((item) => item.state === "scheduled")).toBe(true);

  const starts = db().inbox(parent.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  expect(starts[0]!.dedupe).toBe(`amendment:${parent.id}:1`);
  expect(starts[0]!.payload).toMatchObject({ plan: true, initiator: "person" });
  expect(starts[0]!.payload.chair).toBeUndefined();
  expect(String(starts[0]!.payload.evidence)).toContain("Deliver a CSV as well.");
  expect(String(starts[0]!.payload.evidence)).toContain("Do not change the source files.");
  expect(String(starts[0]!.payload.evidence)).toContain("cannot grant trust");
  expect(String(starts[0]!.payload.evidence)).toContain("Existing parent result (preserved)");
  expect(String(starts[0]!.payload.evidence)).toContain("Partial result from the first round.");

  expect(schedulePlanAmendmentReplan(updated).action).toBe("none");
});

test('a paused branch and late old-round completion cannot close the revised goal',async()=>{
  const {applyEvent}=await import('../src/server');
  const {parent,kids}=installedPlan();
  const stale=db().task(parent.id)!;
  applyEvent({type:'branch.pause',id:'pause-old',conversationId:kids[1]!.id,expectedRevision:1},me);
  expect(db().claimJob(kids[0]!.id,'active',60000,parent.cwd)).toBe(true);
  message(parent.id,'Include the revised appendix','push',me);
  coordinate(stale);
  expect(db().task(parent.id)?.renewals).toBe(0);
  settle(kids[0]!.id,'done','late',{result:'old round result'});
  db().releaseJob(kids[0]!.id);
  coordinate(stale);
  const revised=db().task(parent.id)!;
  expect(revised.renewals).toBe(1);
  expect(db().task(kids[1]!.id)?.status).toBe('cancelled');
  expect(createChildren(revised,parts)).toBeNull();
  coordinate(stale);
  expect(db().task(parent.id)).toMatchObject({status:'waiting_child',renewals:1});
  expect(db().task(parent.id)?.contract.constraints).toEqual(['Keep the existing requirements.',`[Plan amendment ${planAmendments(revised)[0]!.id}] Include the revised appendix`]);
  expect(db().children(parent.id).filter(t=>!kids.some(k=>k.id===t.id))).toHaveLength(2);
});

test("a failure renewal folds amendments into its one existing renewal", () => {
  const { parent, kids } = installedPlan();
  message(parent.id, "Use the approved schema.", "push", me);
  settle(kids[0]!.id, "failed", "schema mismatch");

  coordinate(db().task(parent.id)!);
  const updated = db().task(parent.id)!;
  const starts = db().inbox(parent.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  const evidence = String(starts[0]!.payload.evidence);
  expect(evidence).toContain("schema mismatch");
  expect(evidence).toContain("Use the approved schema.");
  expect(updated.renewals).toBe(1);
  expect(updated.status).toBe("queued");
  expect(planAmendments(updated)[0]!.state).toBe("scheduled");
  expect(updated.contract.constraints.join("\n")).toContain("Use the approved schema.");
});

test("the lifetime renewal cap blocks instead of dropping a pending amendment", () => {
  const draft = planParent();
  db().patchTask(draft.id, { renewals: LIMITS.renewals });
  const parent = db().task(draft.id)!;
  expect(createChildren(parent, parts)).toBeNull();
  const kids = db().children(parent.id);
  for (const kid of kids) settle(kid.id, "done", "part complete", { result: "done" });
  message(parent.id, "Add the audit appendix.", "push", me);

  const result = schedulePlanAmendmentReplan(db().task(parent.id)!);
  const blocked = db().task(parent.id)!;
  expect(result.action).toBe("blocked");
  expect(blocked.status).toBe("blocked");
  expect(blocked.renewals).toBe(LIMITS.renewals);
  expect(planAmendments(blocked)[0]!.state).toBe("pending");
  expect(db().inbox(parent.id).filter((event) => event.kind === "start")).toHaveLength(0);
  expect(db().cards({ taskId: parent.id, open: true }).some((card) => card.kind === "blocked")).toBe(true);
});

test("an explicit contract edit on a waiting plan is applied once and deferred to its boundary", () => {
  const { parent, kids } = installedPlan();
  const before = db().task(parent.id)!;
  const contract = {
    acceptance: [{ id: "format", kind: "file" as const, path: "result.csv", contains: "id,value" }],
    constraints: ["Keep the existing requirements.", "UTF-8 only."],
    artifacts: ["result.csv"],
  };

  const edited = editContract(parent.id, contract, me);
  expect(edited.contract).toEqual(contract);
  expect(edited.status).toBe("waiting_child");
  expect(edited.trust).toBe(before.trust);
  expect(edited.ceiling).toBe(before.ceiling);
  expect(planAmendments(edited)).toMatchObject([
    { kind: "contract-edit", state: "pending", text: expect.stringContaining("Explicit contract edit") },
  ]);

  for (const kid of kids) settle(kid.id, "done", "part complete", { result: "done" });
  const scheduled = schedulePlanAmendmentReplan(db().task(parent.id)!);
  expect(scheduled.action).toBe("scheduled");
  const updated = db().task(parent.id)!;
  expect(updated.renewals).toBe(1);
  expect(updated.contract).toEqual(contract);
  expect(planAmendments(updated)[0]!.state).toBe("scheduled");
});

test("cancelling a plan closes its amendments and their pending notes", () => {
  const { parent } = installedPlan();
  const note = message(parent.id, "Use a different source.", "push", me);
  cancel(parent.id, me);

  expect(db().task(parent.id)!.status).toBe("cancelled");
  expect(db().note(note.id)!.status).toBe("withdrawn");
  expect(planAmendments(db().task(parent.id)!)[0]!.state).toBe("cancelled");
  expect(db().inbox(parent.id).filter((event) => event.kind === "start")).toHaveLength(0);
});

test("discussion-round messages are held for the next boundary without waking or interrupting the chair", () => {
  const parent = planParent({ discussionRoundReview: "1" });
  const participant = createTask({
    goal: "Argue the security position.",
    route: "explore",
    effort: "quick",
    parent,
    planKey: "discussion:0:1:security",
  });
  db().transition(participant.id, "any", "working");
  const note = message(parent.id, "Add a privacy constraint before synthesis.", "interrupt", me);

  expect(note.status).toBe("queued");
  expect(db().inbox(parent.id).filter((event) => event.kind === "note")).toHaveLength(0);
  expect(planAmendments(db().task(parent.id)!)[0]!.state).toBe("pending");
  expect(schedulePlanAmendmentReplan(db().task(parent.id)!).action).toBe("waiting");

  settle(participant.id, "done", "argument complete", { result: "Privacy is an unresolved objection." });
  const scheduled = schedulePlanAmendmentReplan(db().task(parent.id)!);
  expect(scheduled.action).toBe("scheduled");
  const updated = db().task(parent.id)!;
  expect(updated.status).toBe("queued");
  expect(updated.renewals).toBe(1);
  expect(db().notes(updated.id, "queued").map((item) => item.text)).toEqual(["Add a privacy constraint before synthesis."]);
  const starts = db().inbox(updated.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  expect(String(starts[0]!.payload.evidence)).toContain("discussion round reached its boundary");
  expect(String(starts[0]!.payload.evidence)).toContain("Privacy is an unresolved objection.");
});

test("amendment replan evidence preserves the partial result and prior external action receipts", () => {
  const parent = planParent();
  const actionParts: PlanItem[] = [
    { key: "submit", goal: "Submit the already-approved form.", route: "operate", effort: "quick", dependsOn: [], artifacts: [] },
  ];
  expect(createChildren(parent, actionParts)).toBeNull();
  const action = db().children(parent.id)[0]!;
  settle(action.id, "done", "form submitted", { result: "Submitted the form." });
  const run: Run = {
    id: "r_receipt",
    taskId: action.id,
    harness: "browser-worker",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "workspace",
    status: "ended",
    outcome: "pass",
    initiator: "person",
    toolCalls: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cost: 0 },
    templateRole: "operate",
    templateVersion: 1,
    templateHash: "receipt",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: "Submitted the form and saw the confirmation page.",
    startedAt: Date.now(),
    endedAt: Date.now(),
  };
  db().putRun(run);
  db().event(action.id, run.id, { kind: "tool", id: "b1", name: "browser.click", phase: "end", input: "button.submit", ok: true });
  db().event(action.id, run.id, { kind: "source", url: "https://example.org/confirmed", title: "Confirmed" });
  db().patchTask(parent.id, { result: "Partial package prepared; only the confirmation page was observed." });
  message(parent.id, "Add a timestamp to the package.", "push", me);

  const scheduled = schedulePlanAmendmentReplan(db().task(parent.id)!);
  expect(scheduled.action).toBe("scheduled");
  const evidence = String(db().inbox(parent.id).find((event) => event.kind === "start")!.payload.evidence);
  expect(evidence).toContain("Partial package prepared");
  expect(evidence).toContain("## Prior action receipts");
  expect(evidence).toContain("browser.click");
  expect(evidence).not.toContain("https://example.org/confirmed");
  expect(evidence).toContain("Do not repeat them blindly");
});

test("strict-review retry verifies the existing parent result without text", () => {
  const task = createTask({ goal: "Review the finished result", route: "explore", effort: "quick" });
  settle(task.id, "blocked", "review unavailable", { result: "The existing synthesis." });
  const card = blockedCard(task.id, { retryPlanReview: "1" });

  answerCard(card.id, "retry", null, me);

  expect(db().task(task.id)!.status).toBe("queued");
  const verify = db().inbox(task.id).filter((event) => event.kind === "verify");
  expect(verify).toHaveLength(1);
  expect(verify[0]!.dedupe).toBe(`plan-review-retry:${card.id}`);
  expect(db().inbox(task.id).filter((event) => event.kind === "start")).toHaveLength(0);
  expect(db().notes(task.id)).toHaveLength(0);
});

test("a queued synthesis is superseded by the amended brief before it can start", async () => {
  const { parent } = donePlan();
  coordinate(parent);
  expect(db().task(parent.id)?.status).toBe("queued");
  message(parent.id, "Use the revised question.", "fold", me);
  await wake(parent.id, db().claimInbox(parent.id));
  expect(db().runs(parent.id)).toHaveLength(0);
  const [replan] = db().inbox(parent.id).filter((event) => event.status === "pending" && event.kind === "start");
  expect(replan?.payload).toMatchObject({ plan: true, evidence: expect.stringContaining("Use the revised question.") });
  expect(replan?.payload.chair).toBeUndefined();
});

test("strict-review retry with text amends a completed plan instead of reviewing stale output", () => {
  const { parent } = donePlan();
  settle(parent.id, "blocked", "strict review unavailable", { result: "Old integrated answer." });
  const card = blockedCard(parent.id, { retryPlanReview: "1" });

  answerCard(card.id, "retry", "Return CSV instead.", me);

  const updated = db().task(parent.id)!;
  expect(updated.status).toBe("queued");
  expect(updated.renewals).toBe(1);
  expect(updated.result).toBe("Old integrated answer.");
  expect(planAmendments(updated).at(-1)).toMatchObject({ kind: "message", state: "scheduled", text: "Return CSV instead." });
  expect(db().inbox(parent.id).filter((event) => event.kind === "verify")).toHaveLength(0);
  const starts = db().inbox(parent.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  expect(starts[0]!.payload.plan).toBe(true);
  expect(starts[0]!.payload.chair).toBeUndefined();
  expect(db().notes(parent.id, "queued").map((note) => note.text)).toEqual(["Return CSV instead."]);
});

test("a corrected plan retry queues a management turn and preserves optional text as a note", () => {
  const task = createTask({ goal: "Plan the work", route: "explore", effort: "standard", shape: "orchestrated" });
  settle(task.id, "blocked", "the chair plan was invalid");
  const noText = blockedCard(task.id, { retryChair: "1" });

  answerCard(noText.id, "retry", null, me);

  expect(db().task(task.id)!.status).toBe("queued");
  let starts = db().inbox(task.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(1);
  expect(starts[0]!.payload).toMatchObject({ plan: true, initiator: "person" });
  expect(starts[0]!.payload.chair).toBeUndefined();
  expect(db().notes(task.id)).toHaveLength(0);

  settle(task.id, "blocked", "the chair plan was invalid again");
  const withText = blockedCard(task.id, { retryChair: "1" });
  answerCard(withText.id, "retry", "Keep it to two parts.", me);

  expect(db().notes(task.id, "queued").map((note) => note.text)).toEqual(["Keep it to two parts."]);
  expect(db().inbox(task.id).filter((event) => event.kind === "note")).toHaveLength(0);
  starts = db().inbox(task.id).filter((event) => event.kind === "start");
  expect(starts).toHaveLength(2);
  expect(starts[1]!.payload).toMatchObject({ plan: true, initiator: "person" });
  expect(starts[1]!.payload.chair).toBeUndefined();
});
