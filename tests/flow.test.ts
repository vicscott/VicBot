import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createTask } from "../src/engine/create";
import { openCard } from "../src/engine/host";
import { cancel, answerCard, intake, message, reframe, withdraw } from "../src/engine/tasks";
import { live } from "../src/engine/live";
import { team } from "../src/engine/team";
import { harnesses, loadHarnesses, setHarnesses } from "../src/harness/registry";
import { routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Run, Task } from "../src/types";
import { createWatch, watchTick } from "../src/watch";
import { ensureMemory, facts } from "../src/wake/memory";
import { kick } from "../src/wake/kick";
import { idle, startWorker, stopWorker } from "../src/wake/worker";

const me = { device: "test", scope: "full" as const };

beforeAll(async () => {
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
  startWorker();
});

afterAll(() => stopWorker());

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
});

function say(text: string, opts: Parameters<typeof intake>[1] = {}): Task {
  const r = intake(text, opts, me);
  if (!r.task) throw new Error("no task");
  return r.task;
}

const get = (id: string) => db().task(id)!;

test("a quick task runs once, passes, and the host reports it", async () => {
  const t = say("explain quickly what a monad is");
  expect(t.route).toBe("explore");
  await idle();
  const done = get(t.id);
  expect(done.status).toBe("done");
  expect(done.result).toContain("null harness reply");
  const runs = db().runs(t.id);
  expect(runs.map((r) => r.purpose)).toEqual(["work"]);
  expect(runs[0]!.verdictSource).toBe("tag");
  expect(runs[0]!.templateHash).toMatch(/^[0-9a-f]{12}$/);
  expect(done.cacheRead).toBe(80);
  const thread = db().thread();
  expect(thread.some((r) => r.author === "host" && r.text.startsWith("Done:") && r.pointer === `task:${t.id}`)).toBe(true);
});

test("memory a passing answer asks to keep is stored only after the task is done", async () => {
  const t = say("explain quickly and remember this #null:remember");
  await idle();
  expect(get(t.id).status).toBe("done");
  expect(facts(t.id)).toContain("null-fact: remembered after the gate");
});

test("a citations check sends an uncited answer back and passes the cited rework", async () => {
  const t = createTask({
    goal: "explain #null:cited-rework",
    route: "explore",
    effort: "quick",
    contract: { acceptance: [{ id: "cite", kind: "citations", minCoverage: 0.7 }], constraints: [], artifacts: [] },
  });
  db().enqueue(t.id, "start", { initiator: "person" }, `start:${t.id}`);
  kick();
  await idle(20_000);
  expect(get(t.id).status).toBe("done");
  expect(db().runs(t.id).map((r) => r.purpose)).toEqual(["work", "rework"]);
  expect(db().checks(t.id).filter((c) => c.checkId === "cite").map((c) => c.ok)).toEqual([false, true]);
});

test("a deep-research request runs scope, evidence and critique, then a cited synthesis under check", async () => {
  const t = say("deep research the policy effect #null:cite");
  await idle(20_000);
  const parent = get(t.id);
  expect(parent.meta.research).toBe("1");
  expect(parent.meta.researchPlan).toBe("general");
  expect(parent.shape).toBe("orchestrated");
  expect(parent.status).toBe("done");
  const kids = db().children(t.id);
  expect(kids.map((k) => k.planKey)).toEqual(["0:scope", "0:evidence", "0:critique"]);
  expect(kids.map((k) => k.status)).toEqual(["done", "done", "done"]);
  expect(db().runs(t.id).map((r) => r.purpose)).toEqual(["work", "verify"]);
  expect(parent.result).toContain("The policy took effect");
  expect(db().checks(t.id).map((c) => [c.checkId, c.ok])).toEqual([
    ["citations", true],
    ["review", true],
  ]);
  expect(db().events(t.id).some((e) => e.event.kind === "notice" && e.event.text === "research parts received")).toBe(true);
});

test("explicit sub-questions fan out the general evidence part and still synthesize under check", async () => {
  const t = say("deep research the policy effect #null:cite:\n1. What changed in 2026?\n2. Who is affected?");
  await idle(20_000);
  const parent = get(t.id);
  expect(parent.meta.research).toBe("1");
  expect(parent.meta.researchPlan).toBe("general");
  expect(JSON.parse(parent.meta.researchFanout!)).toEqual(["What changed in 2026?", "Who is affected?"]);
  expect(parent.shape).toBe("orchestrated");
  expect(parent.status).toBe("done");
  const kids = db().children(t.id);
  expect(kids.map((k) => k.planKey)).toEqual(["0:scope", "0:evidence-1", "0:evidence-2", "0:critique"]);
  expect(kids.map((k) => k.status)).toEqual(["done", "done", "done", "done"]);
  expect(
    db().events(t.id).some(
      (e) =>
        e.event.kind === "notice" &&
        e.event.text.includes("Research plan (general evidence synthesis): scope, evidence-1, evidence-2, critique"),
    ),
  ).toBe(true);
  expect(db().runs(t.id).map((r) => r.purpose)).toEqual(["work", "verify"]);
  expect(parent.result).toContain("The policy took effect");
  expect(db().checks(t.id).map((c) => [c.checkId, c.ok])).toEqual([
    ["citations", true],
    ["review", true],
  ]);
});

test("four numbered sub-questions fall back to the ordinary general plan", async () => {
  const t = say(
    "deep research the policy effect #null:cite:\n1. What changed in 2026?\n2. Who is affected?\n3. When does it apply?\n4. How is it enforced?",
  );
  await idle(20_000);
  const parent = get(t.id);
  expect(parent.meta.researchPlan).toBe("general");
  expect(parent.meta.researchFanout).toBeUndefined();
  expect(parent.status).toBe("done");
  expect(db().children(t.id).map((k) => k.planKey)).toEqual(["0:scope", "0:evidence", "0:critique"]);
  expect(db().checks(t.id).map((c) => [c.checkId, c.ok])).toEqual([
    ["citations", true],
    ["review", true],
  ]);
});

test("a comparison research request runs the comparison plan and still synthesizes under check", async () => {
  const t = say("deep research compare React and Vue for a small team #null:cite");
  await idle(20_000);
  const parent = get(t.id);
  expect(parent.meta.researchPlan).toBe("comparison");
  expect(parent.status).toBe("done");
  const kids = db().children(t.id);
  expect(kids.map((k) => k.planKey)).toEqual(["0:criteria", "0:options", "0:counter"]);
  expect(kids.map((k) => k.status)).toEqual(["done", "done", "done"]);
  expect(
    db().events(t.id).some(
      (e) => e.event.kind === "notice" && e.event.text.includes("Research plan (source comparison): criteria, options, counter"),
    ),
  ).toBe(true);
  expect(db().checks(t.id).map((c) => [c.checkId, c.ok])).toEqual([
    ["citations", true],
    ["review", true],
  ]);
});

test("a due watch starts its own cited, reviewed conversation", async () => {
  const w = createWatch({ goal: "check the policy effect #null:cite", cadence: "daily", at: "09:00" });
  db().patchWatch(w.id, { nextAt: Date.now() - 1000 });
  expect(watchTick()).toBe(1);
  await idle(20_000);
  const fired = db().watch(w.id)!;
  const task = db().task(fired.lastTaskId!)!;
  expect(task.status).toBe("done");
  expect(task.meta.watch).toBe(String(w.id));
  expect(task.parentId).toBeNull();
  expect(task.result).toContain("The policy took effect");
  expect(db().checks(task.id).map((c) => [c.checkId, c.ok])).toEqual([
    ["citations", true],
    ["review", true],
  ]);
  expect(fired.nextAt).toBeGreaterThan(Date.now() - 60_000);
});

test("standard effort adds an independent review before done", async () => {
  const t = say("research and compare the options for a message queue in a standard way", { effort: "standard" });
  await idle();
  expect(get(t.id).status).toBe("done");
  expect(db().runs(t.id).map((r) => r.purpose)).toEqual(["work", "verify"]);
  expect(db().checks(t.id).map((c) => [c.checkId, c.ok])).toEqual([["review", true]]);
});

test("a missing verdict gets one follow-up turn, then counts as fail", async () => {
  const t = say("explain #null:silent quickly");
  await idle();
  expect(get(t.id).status).toBe("failed");
  expect(db().runs(t.id).map((r) => r.purpose)).toEqual(["work", "verdict"]);
});

test("a human verdict parks on a card; the answer continues the task", async () => {
  const t = say("explain #null:human quickly");
  await idle();
  expect(get(t.id).status).toBe("waiting_input");
  const card = db().cards({ taskId: t.id, open: true })[0]!;
  expect(card.kind).toBe("question");
  answerCard(card.id, null, "A", me);
  expect(() => answerCard(card.id, null, "B", me)).toThrow();
  await idle();
  expect(get(t.id).status).toBe("done");
  expect(db().runs(t.id).map((r) => r.purpose)).toEqual(["work", "continue"]);
});

test("rework goes back once with the five-field block", async () => {
  const t = say("explain #null:rework quickly");
  await idle();
  expect(get(t.id).status).toBe("done");
  expect(get(t.id).reworks).toBe(1);
  expect(db().runs(t.id).map((r) => r.purpose)).toEqual(["work", "rework"]);
});

test("a check that fails twice escalates to a chair and a plan", async () => {
  const t = say("research #null:review-fail options", { effort: "standard" });
  await idle(20_000);
  const final = get(t.id);
  expect(final.escalated).toBe(true);
  expect(final.shape).toBe("orchestrated");
  const kids = db().children(t.id);
  expect(kids.map((k) => k.planKey)).toEqual(["0:a", "0:b"]);
  expect(kids.every((k) => k.status === "done")).toBe(true);
  expect(final.status).toBe("blocked");
  expect(db().cards({ taskId: t.id, open: true }).some((c) => c.kind === "blocked")).toBe(true);
});

test("team: the discussion shows who said what to whom, and the board shares parts, checks and open items", async () => {
  const t = say("research #null:review-fail options", { effort: "standard" });
  await idle(20_000);
  const { discussion, board } = team(db().children(t.id)[0]!.id);
  const lines = discussion.map((s) => `${s.from} → ${s.to}: ${s.text}`);
  expect(lines[0]).toStartWith("You → VicBot: research #null:review-fail options");
  expect(lines[1]).toStartWith("VicBot → Explore bot · null: Assigned: explore · standard");
  expect(discussion.some((s) => s.from === "Reviewer · null" && s.tone === "bad")).toBe(true);
  expect(discussion.some((s) => s.from === "Chair · null" && s.text.startsWith("Plan in 2 parts"))).toBe(true);
  expect(discussion.some((s) => s.from === "Part a · null" && s.text.startsWith("Done."))).toBe(true);
  expect(discussion.some((s) => s.from === "VicBot" && s.to === "You" && s.tone === "ask")).toBe(true);
  expect(discussion.map((s) => s.ts)).toEqual([...discussion.map((s) => s.ts)].sort((a, b) => a - b));
  expect(board.parts.map((p) => [p.key, p.status])).toEqual([["a", "done"], ["b", "done"]]);
  expect(board.doneWhen[0]).toStartWith("A reviewer agrees");
  expect(board.checks.some((c) => c.id === "review" && !c.ok)).toBe(true);
  // A pending card is one need. It must not also be relabelled as a research open question.
  const pending = board.needs.find((n) => n.source === "card" && n.taskId === t.id)!;
  expect(pending).toBeDefined();
  expect(board.open).not.toContain(pending.title);
  expect(board.findings.length).toBe(2);
  expect(board.bots).toContain("Reviewer · null");
  expect(board.truncated).toBe(false);
  expect(board.roster.map((r) => [r.key, r.role, r.status, r.activity])).toEqual([
    ["root", "conversation", "blocked", "idle"],
    ["a", "part", "done", "idle"],
    ["b", "part", "done", "idle"],
  ]);
  const part = board.roster.find((r) => r.key === "a")!;
  expect(part.name).toBe("Part a · null");
  expect(part.conclusion).toContain("null harness reply");
  expect(part.lastStep).toBeTruthy();
  expect(part.lastAt).toBeGreaterThan(0);
  expect(board.roster.find((r) => r.key === "root")!.openCards).toBeGreaterThan(0);
});

test("a pending question is one need, one discussion entry, and not an open question", () => {
  const t = createTask({ goal: "ask the person", route: "explore", effort: "quick" });
  const ask = "Which cohort should I use?";
  openCard({ taskId: t.id, kind: "question", title: `#${t.id} needs your answer`, body: ask, options: [], allowText: true });
  db().patchTask(t.id, { status: "waiting_input", statusReason: ask });
  const { discussion, board } = team(t.id);
  const need = board.needs.find((n) => n.key.startsWith("card:"))!;
  expect(need.title).toBe(ask);
  expect(need.detail).toBe("");
  expect(board.open).toEqual([]);
  expect(discussion.filter((s) => s.tone === "ask" && s.text === ask)).toHaveLength(1);
});

test("the composer preview names the harness the run will use, including the web preference", async () => {
  const base = harnesses().find((h) => h.manifest.id === "null")!;
  const noweb = { ...base, manifest: { ...base.manifest, id: "noweb", name: "No web", rank: 1, capabilities: { ...base.manifest.capabilities, web: false } } };
  const withweb = { ...base, manifest: { ...base.manifest, id: "withweb", name: "With web", rank: 50, capabilities: { ...base.manifest.capabilities, web: true } } };
  const before = harnesses();
  setHarnesses([noweb, withweb]);
  try {
    const handler = (routes()["/v1/events"] as unknown as { POST: (req: Request, server: never) => Promise<Response> }).POST;
    const server = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
    const preview = async (text: string) => {
      const res = await handler(
        Object.assign(
          new Request("http://127.0.0.1:7420/v1/events", {
            method: "POST",
            headers: { host: "127.0.0.1:7420", "content-type": "application/json" },
            body: JSON.stringify({ id: crypto.randomUUID(), type: "preview", fresh: true, text }),
          }),
          { params: {} },
        ),
        server,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { route: string; effort: string; web: boolean; harness: string | null };
    };
    // "latest"/"price" needs current facts, so the web-capable harness must win despite its rank.
    const fresh = await preview("What is the latest price for the Lite plan?");
    expect(fresh.web).toBe(true);
    expect(fresh.route).toBe("explore");
    expect(fresh.effort).toBe("standard");
    expect(fresh.harness).toBe("withweb");
    // Without a web need the lower rank wins, matching what a run would select.
    const plain = await preview("explain what a monad is");
    expect(plain.web).toBe(false);
    expect(plain.harness).toBe("noweb");
  } finally {
    setHarnesses(before);
  }
});

test("the roster separates a queued run from a running one", async () => {
  const t = say("explain quickly");
  await idle();
  const run = db().runs(t.id)[0]!;
  db().putRun({ ...run, status: "queued", endedAt: null });
  const row = team(t.id).board.roster.find((r) => r.taskId === t.id)!;
  expect(row.activity).toBe("queued");
  expect(row.purpose).toBe("work");
  expect(row.status).toBe("done");
});

test("the Board counts a run in flight before the run is charged", () => {
  const t = createTask({ goal: "live budget", route: "explore", effort: "quick" });
  const running = {
    id: "r_live",
    taskId: t.id,
    harness: "null",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "read",
    status: "running",
    outcome: null,
    initiator: "engine",
    toolCalls: 4,
    usage: { input: 100, output: 50, cacheRead: 10, cost: 0.25 },
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "abc123abc123",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: null,
    startedAt: Date.now(),
    endedAt: null,
  } satisfies Run;
  db().putRun(running);
  const used = team(t.id).board.budget.used;
  expect(used.toolCalls).toBe(4);
  expect(used.cost).toBeCloseTo(0.25, 4);
  // Once the run is marked ended its counters are the run record's job, not a live delta.
  db().putRun({ ...running, status: "ended", endedAt: Date.now() });
  expect(team(t.id).board.budget.used.toolCalls).toBe(0);
});

test("the needs queue includes a child waiting on you, and clears when it moves on", () => {
  const root = createTask({ goal: "needs root", route: "explore", effort: "quick" });
  const child = createTask({ goal: "needs child", route: "explore", effort: "quick", parent: root });
  db().patchTask(child.id, { status: "waiting_input", statusReason: "Which cohort?" });
  const needs = team(root.id).board.needs;
  expect(needs).toContainEqual(expect.objectContaining({ taskId: child.id, source: "status", label: "waiting_input", title: "Which cohort?" }));
  db().patchTask(child.id, { status: "done", statusReason: null });
  expect(team(root.id).board.needs).toEqual([]);
});

test("the board marks a 60-task scan cap without dropping a whole batch", () => {
  const exact = createTask({ goal: "scan exact root", route: "explore", effort: "quick" });
  for (let i = 0; i < 59; i++) createTask({ goal: `scan exact ${i}`, route: "explore", effort: "quick", parent: exact });
  const atCap = team(exact.id).board;
  expect(atCap.truncated).toBe(false);
  expect(atCap.roster.length).toBe(60);

  const over = createTask({ goal: "scan over root", route: "explore", effort: "quick" });
  const kids: Task[] = [];
  for (let i = 0; i < 60; i++) kids.push(createTask({ goal: `scan over ${i}`, route: "explore", effort: "quick", parent: over }));
  const cut = team(over.id).board;
  expect(cut.truncated).toBe(true);
  expect(cut.roster.length).toBe(60);
  expect(cut.roster.some((r) => r.taskId === kids.at(-1)!.id)).toBe(false);
  expect(cut.roster.some((r) => r.taskId === kids[0]!.id)).toBe(true);

  const deep = createTask({ goal: "scan deep root", route: "explore", effort: "quick" });
  const first = createTask({ goal: "scan deep child", route: "explore", effort: "quick", parent: deep });
  for (let i = 0; i < 58; i++) createTask({ goal: `scan deep ${i}`, route: "explore", effort: "quick", parent: deep });
  const grand = createTask({ goal: "scan deep grandchild", route: "explore", effort: "quick", parent: first });
  const deepBoard = team(deep.id).board;
  expect(deepBoard.truncated).toBe(true);
  expect(deepBoard.roster.length).toBe(60);
  expect(deepBoard.roster.some((r) => r.taskId === grand.id)).toBe(false);
});

test("a handoff creates a child on the new route and the parent follows it", async () => {
  const t = say("explain #null:handoff quickly");
  await idle();
  const parent = get(t.id);
  const [child] = db().children(t.id);
  expect(child!.route).toBe("build");
  expect(child!.visited).toEqual(["explore", "build"]);
  expect(child!.trust).toBe("workspace");
  expect(child!.status).toBe("done");
  expect(parent.status).toBe("done");
  expect(parent.result).toBe(child!.result);
  expect(db().events(t.id).filter((e) => e.event.kind === "handoff").map((e) => (e.event as { phase: string }).phase)).toEqual(["asked", "accepted"]);
});

test("a pass with no changed artifact is sent back; writing it passes", async () => {
  const bad = say("fix the bug and write `notes.md` quickly", { route: "build" });
  const good = say("create `out.txt` quickly #null:write=out.txt", { route: "build" });
  await idle(20_000);
  expect(get(good.id).contract.artifacts).toEqual(["out.txt"]);
  expect(get(good.id).status).toBe("done");
  const checks = db().checks(bad.id).filter((c) => c.checkId === "artifacts");
  expect(checks.length).toBe(2);
  expect(get(bad.id).escalated).toBe(true);
});

test("the loop guard nudges once, then escalates", async () => {
  const t = say("explain #null:loop quickly");
  await idle(20_000);
  const final = get(t.id);
  expect(final.loopTrips).toBe(2);
  expect(final.escalated).toBe(true);
  expect(final.status).toBe("done");
});

test("a message to a finished task reopens it with a delta turn", async () => {
  const t = say("explain quickly what a monad is");
  await idle();
  const r = intake("and a functor?", { taskId: t.id }, me);
  expect(r.note?.status).toBe("queued");
  await idle();
  expect(get(t.id).status).toBe("done");
  expect(db().note(r.note!.id)!.status).toBe("read");
  expect(db().runs(t.id).map((x) => x.purpose)).toEqual(["work", "continue"]);
  expect(db().runs(t.id)[1]!.promptKind).toBe("recovery");
});

test("notes can be withdrawn until delivered; status questions never create tasks", () => {
  const t = say("the thing from the meeting");
  expect(t.status).toBe("needs_route");
  const note = message(t.id, "also this", "push", me);
  expect(withdraw(note.id, me).status).toBe("withdrawn");
  expect(() => withdraw(note.id, me)).toThrow();
  // It never reached the bot, so the reconstructed discussion must not show it as delivered.
  expect(team(t.id).discussion.some((s) => s.text.includes("also this"))).toBe(false);
  const before = db().tasks().length;
  const r = intake("status", {}, me);
  expect(r.task).toBeUndefined();
  expect(db().tasks().length).toBe(before);
  expect(db().thread().at(-1)!.text).toContain("task(s) active");
});

test("an unsure route waits on a card, and the answer starts it", async () => {
  const t = say("the thing from the meeting");
  const card = db().cards({ taskId: t.id, open: true })[0]!;
  expect(card.kind).toBe("route");
  answerCard(card.id, "explore", null, me);
  await idle();
  expect(get(t.id).status).toBe("done");
});

test("cancel stops a running task", async () => {
  process.env.VICBOT_NULL_DELAY_MS = "400";
  const t = say("explain quickly");
  for (let i = 0; i < 50 && !live.has(t.id); i++) await Bun.sleep(10);
  expect(live.has(t.id)).toBe(true);
  const running = team(t.id).board.roster.find((r) => r.taskId === t.id)!;
  expect(running.activity).toBe("running");
  expect(running.purpose).toBe("work");
  expect(running.lastStep).toBeTruthy();
  cancel(t.id, me);
  await idle();
  process.env.VICBOT_NULL_DELAY_MS = "5";
  expect(get(t.id).status).toBe("cancelled");
  expect(db().runs(t.id)[0]!.outcome).toBe("cancelled");
});

test("a spent budget blocks with a card, and extending continues", async () => {
  const t = say("explain quickly");
  db().patchTask(t.id, { budget: { toolCalls: 0, minutes: 0, cost: 0 } });
  await idle();
  expect(get(t.id).status).toBe("blocked");
  const card = db().cards({ taskId: t.id, open: true }).find((c) => c.kind === "budget")!;
  answerCard(card.id, "extend", null, me);
  await idle();
  expect(get(t.id).status).toBe("done");
});

test("the inbox dedupes by key", () => {
  const t = say("the thing from the meeting");
  expect(db().enqueue(t.id, "timer", {}, "k1")).not.toBeNull();
  expect(db().enqueue(t.id, "timer", {}, "k1")).toBeNull();
});

test("greetings, sign-offs and status questions are answered without a task or a route card", () => {
  const before = db().tasks().length;
  const morning = intake("早上好", {}, me);
  expect(morning.task).toBeUndefined();
  expect(db().thread().at(-1)!.text).toBe("早上好！有事直接说。");
  for (const text of ["进度？", "现在进展怎么样？", "现在还有什么在跑？", "what's running now?"]) {
    expect(intake(text, {}, me).task).toBeUndefined();
    expect(db().thread().at(-1)!.author).toBe("host");
  }
  for (const text of ["haha nice", "Thanks for today, that was useful."]) {
    const r = intake(text, {}, me);
    expect(r.task).toBeUndefined();
    expect(r.note).toBeUndefined();
  }
  expect(db().tasks().length).toBe(before);
  expect(db().cards({ open: true }).filter((c) => c.kind === "route").length).toBe(0);
  expect(intake("thanks, now also check the logs", {}, me).task).toBeDefined();
});

test("framing: a follow-up continues the last conversation, a new topic starts one, the same topic finds its way back", async () => {
  const a = say("explain quickly what a monad is");
  await idle();
  const follow = intake("and what about functors?", {}, me);
  expect(follow.task).toBeUndefined();
  expect(follow.note!.taskId).toBe(a.id);
  expect(follow.row!.taskId).toBe(a.id);
  expect(follow.row!.frame).toMatchObject({ decision: "continue", taskId: a.id, reason: "followup" });
  await idle();
  const b = intake("write a haiku about autumn leaves", {}, me);
  expect(b.task).toBeDefined();
  expect(b.row!.taskId).toBe(b.task!.id);
  expect(b.row!.frame!.decision).toBe("new");
  await idle();
  const back = intake("explain the monad idea once more with an example", {}, me);
  expect(back.row!.frame).toMatchObject({ decision: "continue", taskId: a.id, reason: "similar" });
  await idle();
  const runs = db().runs(a.id).length;
  const thanks = intake("thanks!", {}, me);
  expect(thanks.row!.frame!.decision).toBe("ack");
  expect(thanks.note).toBeUndefined();
  await idle();
  expect(db().runs(a.id).length).toBe(runs);
});

test("quotes: quoting a reply continues its conversation and the worker sees the quoted text", async () => {
  const a = say("explain quickly what a monad is");
  await idle();
  const b = say("write a haiku about autumn leaves");
  await idle();
  expect(b.id).not.toBe(a.id);
  const report = db().thread().find((r) => r.kind === "report" && r.taskId === a.id)!;
  const body = report.text.slice(report.text.indexOf("\n") + 1);
  const part = body.slice(0, Math.min(24, body.length));
  const r = intake("say more about this part", { quote: { rowId: report.id, text: part } }, me);
  expect(r.row!.frame).toMatchObject({ decision: "continue", taskId: a.id, reason: "quote" });
  expect(r.row!.quote).toMatchObject({ rowId: report.id, author: "host", taskId: a.id, text: part.trim() });
  expect(db().note(r.note!.id)!.text).toContain(`> Quoting VicBot's earlier reply in #${a.id}:`);
  expect(() => intake("x", { quote: { rowId: report.id, text: "zzz this text is nowhere zzz" } }, me)).toThrow("not in that message");
  const mine = db().thread().find((x) => x.author === "person" && x.taskId === b.id)!;
  const own = intake("new task: turn this into a limerick", { quote: { rowId: mine.id } }, me);
  expect(own.task).toBeDefined();
  expect(own.task!.goal).toContain("> Quoting the person's earlier message");
  expect(own.task!.title).toBe("new task: turn this into a limerick");
  const split = intake("new task: 这一点能展开说说吗？", { quote: { rowId: report.id } }, me);
  expect(split.task!.route).toBe("explore");
  expect(split.task!.status).not.toBe("needs_route");
  await idle();
});

test("reframe: split a message into its own task, then merge it back", async () => {
  const a = say("explain quickly what a monad is");
  await idle();
  const r = intake("also, tell me about rust lifetimes", {}, me);
  expect(r.row!.taskId).toBe(a.id);
  const split = reframe(r.row!.id, "new", me);
  expect(split.task).toBeDefined();
  expect(db().threadRow(r.row!.id)!.taskId).toBe(split.task!.id);
  expect(db().threadRow(r.row!.id)!.frame!.reason).toBe("split");
  expect(["withdrawn", "read"]).toContain(db().note(r.note!.id)!.status);
  await idle();
  const merged = reframe(r.row!.id, a.id, me);
  expect(merged.note!.taskId).toBe(a.id);
  expect(get(split.task!.id).meta.mergedInto).toBe(a.id);
  expect(() => reframe(r.row!.id, a.id, me)).toThrow("already there");
  await idle();
});

test("inside a conversation: messages stay there, status is about it, and an explicit new task splits off", async () => {
  const a = say("explain quickly what a monad is");
  await idle();
  const here = intake("write a haiku about it", { context: a.id }, me);
  expect(here.row!.frame).toMatchObject({ decision: "continue", taskId: a.id, reason: "context" });
  await idle();
  intake("status", { context: a.id }, me);
  expect(db().thread().at(-1)!.text).toStartWith(`#${a.id} is`);
  expect(db().thread().at(-1)!.taskId).toBe(a.id);
  const other = intake("new task: list three prime numbers", { context: a.id }, me);
  expect(other.task).toBeDefined();
  expect(other.row!.frame!.reason).toBe("asked-new");
  await idle();
});

test("a chosen new conversation always starts its own task, even for a follow-up or a quote", async () => {
  const a = say("explain quickly what a monad is");
  await idle();
  const r = intake("and what about functors?", { fresh: true }, me);
  expect(r.task).toBeDefined();
  expect(r.task!.id).not.toBe(a.id);
  expect(r.row!.frame).toMatchObject({ decision: "new", taskId: r.task!.id, reason: "chosen" });
  await idle();
  const report = db().thread().find((x) => x.kind === "report" && x.taskId === a.id)!;
  const q = intake("turn this into a poem", { fresh: true, quote: { rowId: report.id } }, me);
  expect(q.task).toBeDefined();
  expect(q.task!.goal).toContain("> Quoting VicBot's earlier reply");
  const s = intake("status", { fresh: true, context: a.id }, me);
  expect(s.task).toBeUndefined();
  expect(db().thread().at(-1)!.taskId).toBeNull();
  await idle();
});

test("ideas: a standalone idea gets a quick reaction and a card; taking it further moves the same conversation to a real route", async () => {
  const r = intake("I think VicBot could keep a weekly digest of my ideas", {}, me);
  const t = r.task!;
  expect(t.meta.kind).toBe("idea");
  expect([t.route, t.effort]).toEqual(["explore", "quick"]);
  expect(r.row!.taskId).toBe(t.id);
  await idle();
  expect(get(t.id).status).toBe("done");
  expect(db().runs(t.id).map((x) => x.purpose)).toEqual(["work"]);
  expect(db().thread().some((x) => x.kind === "report" && x.text.startsWith(`Idea: #${t.id}`))).toBe(true);
  const card = db().cards({ open: true }).find((c) => c.taskId === t.id && c.kind === "idea")!;
  expect(card.options.map((o) => o.id)).toEqual(["explore", "build", "keep"]);
  answerCard(card.id, "explore", null, me);
  await idle();
  const dev = get(t.id);
  expect(dev.status).toBe("done");
  expect([dev.route, dev.effort, dev.meta.kind]).toEqual(["explore", "standard", "idea-developed"]);
  expect(dev.goal).toContain("Develop this idea");
  expect(db().runs(t.id).map((x) => x.purpose)).toEqual(["work", "work", "verify"]);
});

test("ideas: an idea for a finished conversation is kept for its next turn and runs nothing until asked", async () => {
  const a = say("explain quickly what a monad is");
  await idle();
  const runs = db().runs(a.id).length;
  const r = intake("I think it would be nice to mention functors too", { context: a.id }, me);
  expect(r.task).toBeUndefined();
  expect(db().note(r.note!.id)!.mode).toBe("fold");
  await idle();
  expect(db().runs(a.id).length).toBe(runs);
  const card = db().cards({ open: true }).find((c) => c.taskId === a.id && c.kind === "idea")!;
  answerCard(card.id, "work", null, me);
  await idle();
  expect(db().runs(a.id).length).toBeGreaterThan(runs);
  expect(db().note(r.note!.id)!.status).toBe("read");
  const task = intake("can you write a haiku about it?", { context: a.id }, me);
  expect(task.note!.mode).toBe("push");
  await idle();
});
