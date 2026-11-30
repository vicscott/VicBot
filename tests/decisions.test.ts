import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairCode, redeemPairCode } from "../src/auth";
import { createTask } from "../src/engine/create";
import { addDecision, decideManual, decisionsView, dismissManual, moveDecision, setDecisionImportant } from "../src/engine/decisions";
import { answerCard } from "../src/engine/tasks";
import { team } from "../src/engine/team";
import { routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import type { Card, DecisionRow, DecisionView } from "../src/types";

const me = { device: "test", scope: "full" as const };

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function card(over: Partial<Card> = {}): Card {
  return {
    id: `c_${Math.random().toString(16).slice(2, 12)}`,
    taskId: null,
    kind: "question",
    title: "Pick one",
    body: "Which one?",
    options: [
      { id: "a", label: "Approve" },
      { id: "b", label: "Reject" },
    ],
    allowText: false,
    status: "open",
    answer: null,
    createdAt: Date.now(),
    answeredAt: null,
    ...over,
  };
}

const titles = (v: DecisionView) => v.items.map((i) => i.title);
const byTitle = (v: DecisionView, title: string) => v.items.find((i) => i.title === title)!;
const keyOf = (v: DecisionView, title: string) => byTitle(v, title).key;

test("the queue derives open cards and waiting tasks without duplicating a task that has a card", () => {
  const root = createTask({ goal: "shared decision root", route: "explore", effort: "quick" });
  const child = createTask({ goal: "child task", route: "explore", effort: "quick", parent: root });
  db().patchTask(child.id, { status: "waiting_input", statusReason: "Which cohort?" });
  const asked = card({ taskId: root.id, title: "Approve the plan", body: "Plan is ready." });
  db().putCard(asked);
  db().patchTask(root.id, { status: "waiting_input", statusReason: "Approve the route?" });

  const view = decisionsView();
  const keys = view.items.map((i) => i.key);
  expect(keys).toContain(`card:${asked.id}`);
  expect(keys).toContain(`task:${child.id}`);
  expect(keys).not.toContain(`task:${root.id}`); // the card already represents this task's need
  const item = view.items.find((i) => i.key === `card:${asked.id}`)!;
  expect(item.kind).toBe("card");
  expect(item.ref).toBe(asked.id);
  expect(item.options.map((o) => o.label)).toEqual(["Approve", "Reject"]);
  expect(item.rootId).toBe(root.id);
  expect(item.rootTitle).toBe(root.title);
  expect(item.source).toBe("question");
  const waiting = view.items.find((i) => i.key === `task:${child.id}`)!;
  expect(waiting.title).toBe("Which cohort?");
  expect(waiting.taskId).toBe(child.id);
  expect(waiting.important).toBe(false);
  expect(view.truncated).toBe(false);
});

test("stars promote to the top and moves never cross the star boundary", () => {
  addDecision({ title: "A" }, me);
  addDecision({ title: "B" }, me);
  const added = addDecision({ title: "C" }, me);
  expect(titles(added)).toEqual(["A", "B", "C"]);

  let view = setDecisionImportant(keyOf(added, "C"), true, me);
  expect(titles(view)).toEqual(["C", "A", "B"]);

  // C is important and A is not: moving A up would cross the explicit grouping, so it is a no-op.
  view = moveDecision(keyOf(view, "A"), "up", me);
  expect(titles(view)).toEqual(["C", "A", "B"]);

  view = moveDecision(keyOf(view, "B"), "up", me);
  expect(titles(view)).toEqual(["C", "B", "A"]);

  // B now sits directly below the important item, so another up is the same no-op.
  view = moveDecision(keyOf(view, "B"), "up", me);
  expect(titles(view)).toEqual(["C", "B", "A"]);

  view = setDecisionImportant(keyOf(view, "C"), false, me);
  expect(byTitle(view, "C").important).toBe(false);
  view = moveDecision(keyOf(view, "A"), "up", me);
  expect(titles(view)).toEqual(["C", "A", "B"]);

  // The order is stored, not recomputed from titles or creation time.
  const reopened = decisionsView();
  expect(titles(reopened)).toEqual(["C", "A", "B"]);
});

test("a manual decision can be decided by option or text, and dismissed into Recent", () => {
  const added = addDecision({ title: "Pick a target", detail: "Two cohorts are ready.", options: ["Discovery", "Validation"] }, me);
  const target = byTitle(added, "Pick a target");
  expect(target.kind).toBe("manual");
  expect(target.options.map((o) => o.id)).toEqual(["o1", "o2"]);

  let view = decideManual(target.key, "o2", me);
  expect(view.items.some((i) => i.key === target.key)).toBe(false);
  expect(view.recent[0]!.title).toBe("Pick a target");
  expect(view.recent[0]!.decision).toBe("Validation");

  const other = addDecision({ title: "Drop the old idea" }, me);
  view = dismissManual(keyOf(other, "Drop the old idea"), me);
  expect(view.items.some((i) => i.title === "Drop the old idea")).toBe(false);
  expect(view.recent.some((i) => i.title === "Drop the old idea" && i.decision === null)).toBe(true);

  const text = addDecision({ title: "Write the limitation" }, me);
  view = decideManual(keyOf(text, "Write the limitation"), "Only the first cohort generalizes.", me);
  expect(view.recent[0]!.decision).toBe("Only the first cohort generalizes.");
  expect(() => decideManual(target.key, "again", me)).toThrow("already closed");
});

test("answering a card removes it from the queue; cards cannot be dismissed or decided as manual", () => {
  const asked = card({ title: "Which arm?" });
  db().putCard(asked);
  let view = setDecisionImportant(`card:${asked.id}`, true, me);
  expect(view.items.find((i) => i.key === `card:${asked.id}`)!.important).toBe(true);

  expect(() => dismissManual(`card:${asked.id}`, me)).toThrow("no such manual decision");
  expect(() => decideManual(`card:${asked.id}`, "a", me)).toThrow("no such manual decision");

  db().answerCard(asked.id, { option: "a", text: null, device: "test" });
  view = decisionsView();
  expect(view.items.some((i) => i.key === `card:${asked.id}`)).toBe(false);
});

test("an answer already sent is not shown as another decision", () => {
  const task = createTask({ goal: "answer already sent", route: "explore", effort: "quick" });
  db().patchTask(task.id, { status: "waiting_input", statusReason: "Which cohort?" });
  const asked = card({ taskId: task.id, title: "Which cohort?", allowText: true });
  db().putCard(asked);

  answerCard(asked.id, null, "The 2019 cohort", me);
  expect(decisionsView().items.some((i) => i.key === `task:${task.id}`)).toBe(false);
  expect(team(task.id).board.needs.some((n) => n.key === `task:${task.id}`)).toBe(false);
  expect(team(task.id).board.open).not.toContain("Which cohort?");

  // The task itself is still waiting_input; once its answer is consumed, the queue says so again
  // rather than hiding a genuine wait.
  db().finishInbox(db().inbox(task.id).map((e) => e.id));
  const after = decisionsView().items.find((i) => i.key === `task:${task.id}`);
  expect(after?.title).toBe("Which cohort?");
  expect(team(task.id).board.open).toContain("Which cohort?");
});

test("a claimed answer hides only the status item, never a newer question", () => {
  const task = createTask({ goal: "claimed answer", route: "explore", effort: "quick" });
  db().patchTask(task.id, { status: "waiting_input", statusReason: "Which cohort?" });
  db().enqueue(task.id, "answer", { text: "The 2019 cohort" }, "answer:c1");
  expect(db().claimInbox(task.id).map((e) => e.kind)).toEqual(["answer"]);

  // Claimed is still "sent but not consumed": not a new decision for the person.
  expect(decisionsView().items.some((i) => i.key === `task:${task.id}`)).toBe(false);
  expect(team(task.id).board.needs.some((n) => n.key === `task:${task.id}`)).toBe(false);

  // A genuinely new question on the same task stays visible and answerable.
  const asked = card({ taskId: task.id, title: "And which batch?" });
  db().putCard(asked);
  expect(decisionsView().items.some((i) => i.key === `card:${asked.id}`)).toBe(true);
});

test("the Board's needs queue follows the same stars and order", async () => {
  const root = createTask({ goal: "queue root", route: "explore", effort: "quick" });
  const first = createTask({ goal: "first child", route: "explore", effort: "quick", parent: root });
  const second = createTask({ goal: "second child", route: "explore", effort: "quick", parent: root });
  const third = createTask({ goal: "third child", route: "explore", effort: "quick", parent: root });
  // Untouched needs fall back to when they started waiting; keep those stamps distinct.
  db().patchTask(first.id, { status: "waiting_input", statusReason: "First?" });
  await Bun.sleep(3);
  db().patchTask(second.id, { status: "waiting_approval", statusReason: "Second?" });
  await Bun.sleep(3);
  db().patchTask(third.id, { status: "needs_route", statusReason: "Third?" });

  let needs = team(root.id).board.needs;
  expect(needs.map((n) => n.taskId)).toEqual([first.id, second.id, third.id]);
  expect(needs.every((n) => !n.important)).toBe(true);

  setDecisionImportant(`task:${third.id}`, true, me);
  needs = team(root.id).board.needs;
  expect(needs[0]!.taskId).toBe(third.id);
  expect(needs[0]!.important).toBe(true);
  expect(needs[0]!.key).toBe(`task:${third.id}`);

  moveDecision(`task:${second.id}`, "up", me);
  needs = team(root.id).board.needs;
  expect(needs.map((n) => n.taskId)).toEqual([third.id, second.id, first.id]);
});

test("the queue states its caps instead of implying it shows everything", () => {
  for (let i = 0; i < 201; i++) db().putCard(card({ id: `c_cap${i}`, title: `Card ${i}` }));
  const view = decisionsView();
  expect(view.items.length).toBe(200);
  expect(view.truncated).toBe(true);
});

test("queue rows survive reopening the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-decisions-"));
  const file = join(dir, "vicbot.db");
  try {
    const first = new Store(file);
    useStore(first);
    const added = addDecision({ title: "Remember across restart" }, me);
    const key = keyOf(added, "Remember across restart");
    setDecisionImportant(key, true, me);
    first.close();

    const second = new Store(file);
    useStore(second);
    const item = decisionsView().items.find((i) => i.key === key);
    expect(item?.title).toBe("Remember across restart");
    expect(item?.important).toBe(true);
    second.close();
  } finally {
    useStore(new Store(":memory:"));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Recent keeps older closed decisions even when newer open ones exist", () => {
  const closed = addDecision({ title: "Old closed" }, me);
  decideManual(keyOf(closed, "Old closed"), "done", me);
  for (let i = 0; i < 12; i++) addDecision({ title: `Open ${i}` }, me);
  const view = decisionsView();
  expect(view.items.filter((i) => i.kind === "manual").length).toBe(12);
  expect(view.recent.some((i) => i.title === "Old closed" && i.decision === "done")).toBe(true);
});

test("the manual-item cap is stated instead of silently dropping items", () => {
  const now = Date.now();
  const rows: DecisionRow[] = Array.from({ length: 501 }, (_, i) => ({
    key: `manual:cap${i}`,
    kind: "manual" as const,
    ref: null,
    status: "open" as const,
    priority: 0,
    position: i + 1,
    data: { title: `Manual ${i}` },
    createdAt: now,
    updatedAt: now,
  }));
  db().putDecisionRows(rows);
  const view = decisionsView();
  expect(view.items.length).toBe(500);
  expect(view.truncated).toBe(true);
});

test("merged tasks and taskless keeper cards are handled honestly", () => {
  const merged = createTask({ goal: "merged away", route: "explore", effort: "quick" });
  db().patchTask(merged.id, { status: "waiting_input", statusReason: "Should not show", meta: { mergedInto: "t_other" } });
  const keeper = card({ taskId: null, kind: "contradiction", title: "Sources disagree" });
  db().putCard(keeper);
  const view = decisionsView();
  expect(view.items.some((i) => i.key === `task:${merged.id}`)).toBe(false);
  const item = view.items.find((i) => i.key === `card:${keeper.id}`)!;
  expect(item.taskId).toBeNull();
  expect(item.rootId).toBeNull();
  expect(item.rootTitle).toBeNull();
  expect(item.source).toBe("contradiction");
});

test("the route reads on notify, writes through events for standard and full, and is idempotent", async () => {
  const r = routes() as unknown as Record<string, { GET?: (req: Request, server: never) => Promise<Response>; POST?: (req: Request, server: never) => Promise<Response> }>;
  const local = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;
  const req = (path: string, method = "GET", body?: unknown, token?: string) =>
    Object.assign(
      new Request(`http://127.0.0.1:7420${path}`, {
        method,
        headers: { host: "127.0.0.1:7420", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { params: {} },
    );
  const notify = redeemPairCode(createPairCode("notify").code, "phone").token;
  const standard = redeemPairCode(createPairCode("standard").code, "laptop").token;
  const getQueue = r["/v1/decisions"] as unknown as (req: Request, server: never) => Promise<Response>;

  expect((await getQueue(req("/v1/decisions", "GET", undefined, notify), remote)).status).toBe(200);

  const first = await r["/v1/events"]!.POST!(req("/v1/events", "POST", { id: "fixed", type: "decision-add", title: "Local decision" }, undefined), local);
  expect(first.status).toBe(200);
  const replay = await r["/v1/events"]!.POST!(req("/v1/events", "POST", { id: "fixed", type: "decision-add", title: "Different title" }, undefined), local);
  expect(replay.status).toBe(200);
  const replayView = (await replay.json()) as DecisionView;
  expect(replayView.items.filter((i) => i.kind === "manual").map((i) => i.title)).toEqual(["Local decision"]);

  expect((await r["/v1/events"]!.POST!(req("/v1/events", "POST", { type: "decision-add", title: "Notify write" }, notify), remote)).status).toBe(403);
  const standardAdd = await r["/v1/events"]!.POST!(req("/v1/events", "POST", { type: "decision-add", title: "Standard decision" }, standard), remote);
  expect(standardAdd.status).toBe(200);
  expect(((await standardAdd.json()) as DecisionView).items.some((i) => i.title === "Standard decision")).toBe(true);

  const question = card({ kind: "question", taskId: null, title: "Notify may answer this" });
  db().putCard(question);
  const answered = await r["/v1/events"]!.POST!(req("/v1/events", "POST", { type: "answer", cardId: question.id, option: "a" }, notify), remote);
  expect(answered.status).toBe(200);
  const routeCard = card({ kind: "route", taskId: null, title: "Notify may not route" });
  db().putCard(routeCard);
  expect((await r["/v1/events"]!.POST!(req("/v1/events", "POST", { type: "answer", cardId: routeCard.id, option: "a" }, notify), remote)).status).toBe(400);

  const notifyView = (await (await getQueue(req("/v1/decisions", "GET", undefined, notify), remote)).json()) as DecisionView;
  expect(notifyView.items.some((i) => i.title === "Standard decision")).toBe(true);
});
