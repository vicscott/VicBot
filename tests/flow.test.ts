import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createTask } from "../src/engine/create";
import { researchContract } from "../src/engine/research";
import { parseRoutingKeywords } from "../src/engine/lexicon";
import { openCard } from "../src/engine/host";
import { bus } from "../src/bus";
import { cancel, answerCard, intake, message, reframe, withdraw } from "../src/engine/tasks";
import { live } from "../src/engine/live";
import { team } from "../src/engine/team";
import { harnesses, loadHarnesses, setHarnesses } from "../src/harness/registry";
import { routes } from "../src/server";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Run, Task } from "../src/types";
import { createWatch, watchTick } from "../src/watch";
import { ensureMemory, facts, longNotes } from "../src/wake/memory";
import { kick } from "../src/wake/kick";
import { idle, startWorker, stopWorker } from "../src/wake/worker";
import { semanticTestProvider, semanticTestService } from "./semantic-stub";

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

test("parallel chat starts separate jobs and groups a related answer only after it finishes", async () => {
  const first = say("compare the two energy scenarios", { parallel: "client", route: "explore", effort: "quick" });
  const inView = { parallel: "client", context: first.id };
  const other = intake("tell me the time #null:triage=reply", inView, me);
  const follow = intake(`explain scenario B #null:triage=dispatch:explore:quick #null:triage-frame=${first.id}`, inView, me);
  expect(new Set([first.id, other.task!.id, follow.task!.id]).size).toBe(3);
  expect(db().threadRow(follow.row!.id)?.taskId).toBe(follow.task!.id);
  expect(db().notes(first.id)).toHaveLength(0);
  await idle(15000);
  expect(get(other.task!.id).meta.mergedInto).toBeUndefined();
  expect(get(follow.task!.id).status).toBe("done");
  expect(get(follow.task!.id).meta.mergedInto).toBe(first.id);
  expect(db().threadRow(follow.row!.id)?.taskId).toBe(first.id);
  expect(db().threadFor([first.id]).filter(row => row.kind === "report")).toHaveLength(2);
  expect(db().runs(first.id)).toHaveLength(1);
});

test("parallel reply merges once, never offers another WeChat user's conversation", async () => {
  const first = say("Explain scenario alpha", { route: "explore", parallel: "kf:alice" });
  const unrelated = say("Another customer", { route: "explore", parallel: "kf:bob" });
  const sent: string[] = [];
  const off = bus.on(m => {
    if (m.type === "thread" && !m.updated && m.row.kind === "report") sent.push(m.row.taskId!);
  });
  try {
    const follow = say(`Clarify alpha #null:triage=reply #null:triage-frame=${first.id}`, { parallel: "kf:alice", context: first.id });
    await idle();
    expect(get(follow.id).meta.mergedInto).toBe(first.id);
    expect(JSON.parse(get(follow.id).meta.triageCandidates!)).not.toContain(unrelated.id);
    expect(sent.filter(id => id === follow.id)).toHaveLength(1);
    expect(sent.filter(id => id === first.id)).toHaveLength(1);
  } finally {
    off();
  }
});

test("a quick task runs once, passes, and the host reports it", async () => {
  const t = say("explain quickly what a monad is", { route: "explore", effort: "quick" });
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

test("an accepted worker pass publishes its bounded topic terms to the conversation", async () => {
  const t = say("explain quickly what a monad is #null:keywords=Monad,Functors", { route: "explore", effort: "quick" });
  await idle();
  expect(get(t.id).status).toBe("done");
  expect(parseRoutingKeywords(get(t.id).meta)).toEqual(["monad", "functors"]);
  expect(db().events(t.id).find((row) => row.event.kind === "keywords")).toMatchObject({
    event: { kind: "keywords", terms: ["monad", "functors"], source: "worker" },
  });
});

test("a host planning pass publishes its bounded topic terms to the root conversation", async () => {
  const t = createTask({ goal: "orchestrate this #null:keywords=Chair Topic,Scope", route: "explore", effort: "quick", shape: "orchestrated" });
  // A queued `chair: true` from an older release is a management request: the main Talk is planned by
  // the Host, so the run and its keyword record name the plan role and never a Chair.
  db().enqueue(t.id, "start", { initiator: "person", chair: true }, `start:${t.id}`);
  kick();
  await idle(20_000);
  expect(get(t.id).status).toBe("done");
  expect(db().runs(t.id)[0]!.purpose).toBe("plan");
  expect(db().runs(t.id)[0]!.templateRole).toBe("plan");
  expect(db().runs(t.id).some((run) => run.purpose === "chair")).toBe(false);
  expect(db().events(t.id).some((row) => row.event.kind === "keywords" && row.event.source === "plan" && row.event.terms.includes("chair topic"))).toBe(true);
  expect(parseRoutingKeywords(get(t.id).meta)).toContain("scope");
});

test("memory a passing answer asks to keep is stored only after the task is done", async () => {
  const t = say("explain quickly and remember this #null:remember", { route: "explore", effort: "quick" });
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

test("a deep-research request dispatched by triage runs scope, evidence and critique, then a cited synthesis under check", async () => {
  const t = say("deep research the policy effect #null:triage=dispatch:explore:deep:web:research #null:cite");
  await idle(20_000);
  const parent = get(t.id);
  expect(parent.meta.research).toBe("1");
  expect(parent.meta.researchPlan).toBe("general");
  expect(parent.shape).toBe("orchestrated");
  expect(parent.status).toBe("done");
  const kids = db().children(t.id);
  expect(kids.map((k) => k.planKey)).toEqual(["0:scope", "0:evidence", "0:critique"]);
  expect(kids.map((k) => k.status)).toEqual(["done", "done", "done"]);
  expect(db().runs(t.id).map((r) => [r.templateRole, r.purpose])).toEqual([
    ["triage", "work"],
    ["explore", "work"],
    ["verify", "verify"],
  ]);
  expect(parent.result).toContain("The policy took effect");
  expect(db().checks(t.id).map((c) => [c.checkId, c.ok])).toEqual([
    ["citations", true],
    ["review", true],
  ]);
  expect(db().events(t.id).some((e) => e.event.kind === "notice" && e.event.text === "research parts received")).toBe(true);
});

test("stored sub-questions fan out the general evidence part and still synthesize under check", async () => {
  const t = createTask({
    goal: "deep research the policy effect #null:cite",
    route: "explore",
    effort: "deep",
    shape: "orchestrated",
    web: true,
    contract: researchContract(),
    meta: {
      research: "1",
      researchTurnActive: "1",
      researchPlan: "general",
      researchFanout: JSON.stringify(["What changed in 2026?", "Who is affected?"]),
    },
  });
  db().enqueue(t.id, "start", { initiator: "person" }, `start:${t.id}`);
  kick();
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
  expect(db().runs(t.id).map((r) => [r.templateRole, r.purpose])).toEqual([
    ["explore", "work"],
    ["verify", "verify"],
  ]);
  expect(parent.result).toContain("The policy took effect");
  expect(db().checks(t.id).map((c) => [c.checkId, c.ok])).toEqual([
    ["citations", true],
    ["review", true],
  ]);
});

test("a request list is not parsed by the host and stays a single-evidence general plan", async () => {
  const t = say(
    "deep research the policy effect #null:triage=dispatch:explore:deep:web:research #null:cite:\n1. What changed in 2026?\n2. Who is affected?\n3. When does it apply?\n4. How is it enforced?",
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

test("a stored comparison plan runs the comparison parts and still synthesizes under check", async () => {
  const t = createTask({
    goal: "deep research compare React and Vue for a small team #null:cite",
    route: "explore",
    effort: "deep",
    shape: "orchestrated",
    web: true,
    contract: researchContract(),
    meta: { research: "1", researchTurnActive: "1", researchPlan: "comparison" },
  });
  db().enqueue(t.id, "start", { initiator: "person" }, `start:${t.id}`);
  kick();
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

test("front-desk triage replies directly to light chat with zero tools, no judge and no Done wrapper", async () => {
  const t = say("30字晚安提醒，写给女朋友，语气自然一点");
  expect(t).toMatchObject({ route: "explore", effort: "quick", role: "triage", web: false, trust: "read" });
  expect(t.contract.acceptance).toEqual([]);
  await idle();
  const done = get(t.id);
  expect(done.status).toBe("done");
  expect(done.meta.triageMode).toBe("reply");
  expect(db().runs(t.id).map((r) => r.purpose)).toEqual(["work"]);
  expect(db().runs(t.id)[0]!.templateRole).toBe("triage");
  expect(db().checks(t.id)).toEqual([]);
  expect(db().thread().at(-1)!.text).toBe("null harness reply.");

  for (const text of ["喝不喝咖啡好纠结", "今天带教老师又否定我，感觉压力很大，想找人说说话", "帮我写个跟家属沟通病情的通俗提纲"]) {
    const chat = say(text);
    expect(chat).toMatchObject({ route: "explore", effort: "quick", role: "triage" });
    expect(db().cards({ taskId: chat.id, open: true }).filter((c) => c.kind === "route")).toHaveLength(0);
  }
  await idle();
});

test("a missing verdict gets one follow-up turn, then counts as fail", async () => {
  const t = say("explain #null:silent quickly", { route: "explore", effort: "quick" });
  await idle();
  expect(get(t.id).status).toBe("failed");
  expect(db().runs(t.id).map((r) => r.purpose)).toEqual(["work", "verdict"]);
});

test("a human verdict parks on a card; the answer continues the task", async () => {
  const t = say("explain #null:human quickly", { route: "explore", effort: "quick" });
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
  const t = say("explain #null:rework quickly", { route: "explore", effort: "quick" });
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
  // The main Talk is planned by the Host; only a branch is managed by a Chair.
  expect(discussion.some((s) => s.from === "Host · null" && s.text.startsWith("Plan in 2 parts"))).toBe(true);
  expect(discussion.some((s) => s.from.startsWith("Chair · "))).toBe(false);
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

test("the composer preview names the triage harness by default, and respects @harness or quoted web tasks", async () => {
  const base = harnesses().find((h) => h.manifest.id === "null")!;
  const noweb = { ...base, manifest: { ...base.manifest, id: "noweb", name: "No web", rank: 1, capabilities: { ...base.manifest.capabilities, web: false } } };
  const withweb = { ...base, manifest: { ...base.manifest, id: "withweb", name: "With web", rank: 50, capabilities: { ...base.manifest.capabilities, web: true } } };
  const before = harnesses();
  // The composer receives the semantic plan, so this fixture supplies the trusted structured
  // execution instead of relying on the old router's word-based effort/web inference.
  setSemanticServiceForTest(new SemanticService({ cacheTtlMs: 0, provider: {
    ...semanticTestProvider,
    id: "flow-preview-structured",
    async run(call) {
      const result = await semanticTestProvider.run(call);
      if (call.request.operation !== "understand") return result;
      const output = result.output as Record<string, unknown>;
      const execution = output.execution as Record<string, unknown>;
      return { ...result, output: { ...output, execution: { ...execution, route: "explore", effort: "standard", shape: "single", web: true, research: false, chat: false } } };
    },
  }}));
  setHarnesses([noweb, withweb]);
  try {
    const handler = (routes()["/v1/events"] as unknown as { POST: (req: Request, server: never) => Promise<Response> }).POST;
    const server = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
    const preview = async (payload: Record<string, unknown>) => {
      const res = await handler(
        Object.assign(
          new Request("http://127.0.0.1:7420/v1/events", {
            method: "POST",
            headers: { host: "127.0.0.1:7420", "content-type": "application/json" },
            body: JSON.stringify({ id: crypto.randomUUID(), type: "preview", ...payload }),
          }),
          { params: {} },
        ),
        server,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { route: string; effort: string; web: boolean; triage: boolean; harness: string | null };
    };
    // Natural language previews the semantic plan on the fast harness; the old front-desk triage is
    // not the production decision.
    const plain = await preview({ fresh: true, text: "What is the latest price for the Lite plan?" });
    expect(plain.triage).toBe(false);
    expect(plain.route).toBe("explore");
    expect(plain.effort).toBe("standard");
    expect(plain.harness).toBe("withweb");
    // Explicit @harness bypasses triage and names that harness.
    const designated = await preview({ fresh: true, text: "@withweb check the latest Lite plan price" });
    expect(designated.triage).toBe(false);
    expect(designated.harness).toBe("withweb");
    // Quoting a reply from a web-enabled task inherits web=true and selects the web-capable harness.
    const webTask = createTask({ goal: "check latest policy", route: "explore", effort: "standard", web: true });
    const rep = db().addThread({ author: "host", kind: "report", text: `Done: #${webTask.id}\nPolicy summary`, taskId: webTask.id, cardId: null, pointer: `task:${webTask.id}`, delivery: "sent", quote: null, frame: null });
    const quoted = await preview({ text: "tell me more", quote: { rowId: rep.id } });
    expect(quoted.triage).toBe(false);
    expect(quoted.web).toBe(true);
    expect(quoted.harness).toBe("withweb");
  } finally {
    setHarnesses(before);
    setSemanticServiceForTest(semanticTestService());
  }
});

test("the composer preview offers only explicit title or identifier clues, never a guessed destination", async () => {
  const first = createTask({ goal: "brain imaging cohort metadata access application", route: "explore", effort: "standard" });
  createTask({ goal: "brain imaging cohort metadata", route: "explore", effort: "standard" });
  createTask({ goal: "brain imaging cohort", route: "explore", effort: "standard" });
  const handler = (routes()["/v1/events"] as unknown as { POST: (req: Request, server: never) => Promise<Response> }).POST;
  const server = { requestIP: () => ({ address: "127.0.0.1" }) } as never;
  const res = await handler(
    Object.assign(
      new Request("http://127.0.0.1:7420/v1/events", {
        method: "POST",
        headers: { host: "127.0.0.1:7420", "content-type": "application/json" },
        body: JSON.stringify({ id: crypto.randomUUID(), type: "preview", text: "write a fresh status update" }),
      }),
      { params: {} },
    ),
    server,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { frame: { taskId: string }; related: { id: string; title: string; reason: string; score: number }[] };
  expect(body.frame.taskId).toBe("");
  expect(body.related).toEqual([]);
  const named = await handler(
    Object.assign(
      new Request("http://127.0.0.1:7420/v1/events", {
        method: "POST",
        headers: { host: "127.0.0.1:7420", "content-type": "application/json" },
        body: JSON.stringify({ id: crypto.randomUUID(), type: "preview", text: `${first.title}，请补充申请材料` }),
      }),
      { params: {} },
    ),
    server,
  );
  const namedBody = (await named.json()) as typeof body;
  expect(namedBody.frame.taskId).toBe("");
  expect(namedBody.related.length).toBeLessThanOrEqual(3);
  expect(namedBody.related.map((item) => item.id)).toEqual(expect.arrayContaining([first.id]));
  expect(namedBody.related.every((item) => item.reason === "similar" && item.score === 1)).toBe(true);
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
  const t = say("explain #null:handoff quickly", { route: "explore", effort: "quick" });
  await idle();
  // A build handoff out of a research conversation needs write, and a route does not grant it. The
  // engine asks the person, who is the origin of that permission; the loan is recorded against them.
  expect(get(t.id).status).toBe("waiting_input");
  const card = db().cards({ open: true, taskId: t.id }).find((c) => c.kind === "approval")!;
  expect(card.body).toContain("write");
  answerCard(card.id, "allow", null, me);
  await idle();
  const parent = get(t.id);
  const [child] = db().children(t.id);
  expect(child!.route).toBe("build");
  expect(child!.visited).toEqual(["explore", "build"]);
  expect(child!.trust).toBe("workspace");
  expect(child!.status).toBe("done");
  expect(parent.status).toBe("done");
  expect(parent.result).toBe(child!.result);
  // Two asks and one acceptance: the first handoff had no authorisation to write, so it asked the
  // person; once they allowed it, the same handoff was accepted. The record keeps both.
  expect(db().events(t.id).filter((e) => e.event.kind === "handoff").map((e) => (e.event as { phase: string }).phase)).toEqual(["asked", "asked", "accepted"]);
});

test("a pass with no changed artifact is sent back; writing it passes", async () => {
  const bad = say("fix the bug and write `notes.md` quickly", { route: "build", effort: "quick" });
  const good = say("create `out.txt` quickly #null:write=out.txt", { route: "build", effort: "quick" });
  await idle(20_000);
  expect(get(good.id).contract.artifacts).toEqual(["out.txt"]);
  expect(get(good.id).status).toBe("done");
  const checks = db().checks(bad.id).filter((c) => c.checkId === "artifacts");
  expect(checks.length).toBe(2);
  expect(get(bad.id).escalated).toBe(true);
});

test("the loop guard nudges once, then escalates", async () => {
  const t = say("explain #null:loop quickly", { route: "explore", effort: "quick" });
  await idle(20_000);
  const final = get(t.id);
  expect(final.loopTrips).toBe(2);
  expect(final.escalated).toBe(true);
  expect(final.status).toBe("done");
});

test("a message to a finished task reopens it with a delta turn", async () => {
  const t = say("explain quickly what a monad is", { route: "explore", effort: "quick" });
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
  const t = say("the thing from the meeting", { route: "explore", effort: "quick" });
  expect(t.status).toBe("queued");
  expect(t.route).toBe("explore");
  expect(db().cards({ taskId: t.id, open: true }).filter((c) => c.kind === "route")).toHaveLength(0);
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

test("an uncertain request finishes without a blocking route card", async () => {
  const t = say("the thing from the meeting");
  await idle();
  expect(t.route).toBe("explore");
  expect(db().cards({ taskId: t.id }).filter((c) => c.kind === "route")).toHaveLength(0);
  expect(get(t.id).status).toBe("done");
});

test("cancel stops a running task", async () => {
  process.env.VICBOT_NULL_DELAY_MS = "400";
  const t = say("explain quickly", { route: "explore", effort: "quick" });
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
  const t = say("explain quickly", { route: "explore", effort: "quick" });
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

test("syntax /status needs no task; natural-language greetings, status and acks run through triage without route cards", async () => {
  const before = db().tasks().length;
  expect(intake("/status", {}, me).task).toBeUndefined();
  expect(db().tasks().length).toBe(before);
  expect(db().thread().at(-1)!.author).toBe("host");

  const morning = say("早上好");
  await idle();
  expect(get(morning.id).meta.triageMode).toBe("reply");
  expect(db().thread().at(-1)!.text).toBe("null harness reply.");

  const statusAsk = say("现在进展怎么样？ #null:triage=status");
  await idle();
  expect(get(statusAsk.id).meta.triageMode).toBe("status");
  // Status must exclude the triggering triage task itself instead of falsely reporting "1 task(s) active".
  expect(db().thread().at(-1)!.text).toBe("Nothing is running.");

  const threadBeforeAck = db().thread().length;
  const ack = say("好的，收到了，谢谢 #null:triage=ack");
  await idle();
  expect(get(ack.id).meta.triageMode).toBe("ack");
  // Ack adds only the person's message and stays silent (no delivered host reply).
  expect(db().thread().slice(threadBeforeAck).filter((r) => r.author === "host" && r.delivery !== "suppressed")).toHaveLength(0);
  expect(db().cards({ open: true }).filter((c) => c.kind === "route")).toHaveLength(0);
});

test("harness-driven framing: triage merges follow-ups via frameTarget, keeps acks silent, and rejects unoffered targets", async () => {
  const a = say("explain quickly what a monad is", { route: "explore", effort: "quick" });
  await idle();
  const runsAfterA = db().runs(a.id).length;

  const follow = intake(`and what about functors? #null:triage=dispatch:explore:quick #null:triage-frame=${a.id}`, {}, me);
  await idle(15_000);
  expect(get(follow.task!.id).meta.mergedInto).toBe(a.id);
  expect(get(follow.task!.id).status).toBe("cancelled");
  expect(db().threadRow(follow.row!.id)!.taskId).toBe(a.id);
  expect(db().threadRow(follow.row!.id)!.frame).toMatchObject({ decision: "continue", taskId: a.id, reason: "followup" });
  expect(db().runs(a.id).length).toBe(runsAfterA + 1);

  const b = intake("write a haiku about autumn leaves", {}, me);
  await idle();
  expect(b.task!.id).not.toBe(a.id);
  expect(get(b.task!.id).status).toBe("done");

  // Ack targeting an existing conversation reframes onto it without waking it.
  const runsBeforeAck = db().runs(a.id).length;
  const thanks = intake(`thanks! #null:triage=ack #null:triage-frame=${a.id}`, {}, me);
  await idle();
  expect(db().threadRow(thanks.row!.id)!.frame).toMatchObject({ decision: "ack", taskId: a.id, reason: "ack" });
  expect(db().runs(a.id).length).toBe(runsBeforeAck);

  // Fail-closed security: an unoffered or forged frameTarget is ignored.
  const forged = intake("unrelated #null:triage=dispatch:explore:quick #null:triage-frame=t0000000000", {}, me);
  await idle();
  expect(get(forged.task!.id).status).toBe("done");
  expect(get(forged.task!.id).meta.mergedInto).toBeUndefined();
});

test("a direct triage reply moves the person row and attachment into an older conversation", async () => {
  const original = say("explain quickly the stability comparison", { route: "explore", effort: "quick" });
  await idle();
  const attachment = {
    id: `f${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
    sha256: crypto.randomUUID().replace(/-/g, "").repeat(2).slice(0, 64),
    name: "stability.txt",
    mime: "text/plain",
    bytes: 1,
    device: me.device,
    status: "ready" as const,
    pages: null,
    text: "Four infants entered the stability comparison.",
    textChars: 47,
    textTruncated: false,
    error: null,
    taskId: null,
    rootId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  db().putAttachment(attachment);
  const attached = intake(`继续刚才的稳定性比较 #null:triage=reply #null:triage-frame=${original.id}`, { attachments: [attachment.id] }, me);
  await idle(15_000);
  const row = db().threadRow(attached.row!.id)!;
  expect(row.taskId).toBe(original.id);
  expect(row.attachments).toEqual([expect.objectContaining({ id: attachment.id })]);
  expect(db().attachment(attachment.id)).toMatchObject({ taskId: original.id, rootId: original.id });
  expect(get(attached.task!.id)).toMatchObject({ status: "cancelled", meta: { mergedInto: original.id } });
  expect(db().rootTasks().some((task) => task.id === attached.task!.id && !task.meta.mergedInto)).toBe(false);
  expect(db().runs(original.id)).toHaveLength(1);
});

test("locate cards pin the offered candidates rather than recomputing a pool", async () => {
  const first = say("explain monads", { route: "explore", effort: "quick" });
  const second = say("explain functors", { route: "explore", effort: "quick" });
  const third = say("explain lifetimes", { route: "explore", effort: "quick" });
  const asked = intake("那篇呢？ #null:triage=locate", {}, me);
  await idle();
  expect(get(asked.task!.id)).toMatchObject({ status: "waiting_input", meta: { triageLocating: "1" } });
  const card = db().cards({ open: true }).find((entry) => entry.taskId === asked.task!.id && entry.data?.triageLocate === "1")!;
  expect(card).toBeDefined();
  expect(card.options.filter((option) => option.id.startsWith("use:"))).toHaveLength(3);
  const offered = card.options.filter((option) => option.id.startsWith("use:")).map((option) => option.id.slice(4));
  expect(new Set(offered)).toEqual(new Set([first.id, second.id, third.id]));
  expect(card.body).not.toContain(first.id);
  const pending = JSON.parse(get(asked.task!.id).meta.pendingTriagePlan!) as { candidates: string[] };
  expect(new Set(pending.candidates)).toEqual(new Set(offered));
  answerCard(card.id, `use:${second.id}`, null, me);
  expect(get(asked.task!.id).status).toBe("cancelled");
  expect(get(second.id).status).not.toBe("cancelled");
  expect(db().threadRow(asked.row!.id)!.taskId).toBe(second.id);
});

test("conversations older than 30 days remain eligible for post-send ownership", async () => {
  const old = say("explain the archived stability comparison", { route: "explore", effort: "quick" });
  await idle();
  const stale = Date.now() - 60 * 24 * 60_000;
  db().putTask({ ...get(old.id), createdAt: stale, updatedAt: stale, status: "done" });
  const followed = intake(`继续稳定性比较 #null:triage=dispatch:explore:quick #null:triage-frame=${old.id}`, {}, me);
  await idle(15_000);
  expect(db().threadRow(followed.row!.id)!.taskId).toBe(old.id);
  expect(db().threadRow(followed.row!.id)!.frame?.resume).toMatchObject({ next: expect.stringContaining("继续稳定性比较") });
  expect(get(followed.task!.id)).toMatchObject({ status: "cancelled", meta: { mergedInto: old.id } });
});

test("a new task citing an old paper recalls it without merging into its conversation", async () => {
  const original = say("解释 7 T 婴儿影像论文", { route: "explore", effort: "quick" });
  await idle();
  const next = intake("参考上次那篇 7 T 婴儿影像论文，另做一份成人与婴儿脑成像对比 #null:triage=dispatch:explore:quick", {}, me);
  await idle(15_000);
  expect(next.task!.id).not.toBe(original.id);
  expect(get(next.task!.id).meta.mergedInto).toBeUndefined();
  expect(db().threadRow(next.row!.id)!.taskId).toBe(next.task!.id);
  expect(get(original.id).status).toBe("done");
});

test("triage keeps model candidates staged and never turns a keyword into a person note", async () => {
  const started = intake("请记住我的实验模板是 QW-v2 #null:triage=dispatch:explore:quick:confirm #null:remember", {}, me);
  await idle(15_000);
  expect(get(started.task!.id).status).toBe("waiting_input");
  expect(longNotes().some((note) => note.origin === "person" && note.text.includes("QW-v2"))).toBe(false);
  const staged = JSON.parse(get(started.task!.id).meta.pendingMemory ?? "{}");
  expect(staged.writes).toEqual([expect.objectContaining({ key: "null-fact", text: "remembered after the gate" })]);
  expect(longNotes().some((note) => note.key === "null-fact")).toBe(false);
});

test("a Library action runs before continuation and the saved result reaches the old conversation", async () => {
  const original = say("explain energy storage materials", { route: "explore", effort: "quick" });
  await idle();
  const followed = intake(
    `把这篇存进知识库并继续总结重点 https://example.org/energy-followup #null:triage-save=https://example.org/energy-followup #null:triage=dispatch:explore:quick #null:triage-frame=${original.id}`,
    {},
    me,
  );
  await idle(15_000);
  expect((await import("../src/library")).libraryView().items.some((item) => item.url === "https://example.org/energy-followup")).toBe(true);
  expect(get(followed.task!.id)).toMatchObject({ status: "cancelled", meta: { mergedInto: original.id } });
  expect(db().thread().some((row) => row.taskId === original.id && row.author === "host" && row.text.includes("Saved to the Library"))).toBe(true);
  const notes = db().notes(original.id, "read");
  expect(notes.some((note) => note.text.includes("Host saved to Library"))).toBe(true);
});

test("quotes: a quote is source material, not a destination, and /new starts fresh keeping it", async () => {
  const a = say("explain quickly what a monad is", { route: "explore", effort: "quick" });
  await idle();
  const b = say("write a haiku about autumn leaves", { route: "explore", effort: "quick" });
  await idle();
  expect(b.id).not.toBe(a.id);
  const report = db().thread().find((r) => r.kind === "report" && r.taskId === a.id)!;
  const body = report.text.slice(report.text.indexOf("\n") + 1);
  const part = body.slice(0, Math.min(24, body.length));
  const r = intake("say more about this part", { quote: { rowId: report.id, text: part } }, me);
  expect(r.row!.frame).toMatchObject({ decision: "new", reason: "new" });
  expect(r.row!.taskId).not.toBe(a.id);
  expect(r.row!.quote).toMatchObject({ rowId: report.id, author: "host", taskId: a.id, text: part.trim() });
  expect(r.task!.goal).toContain(`> Quoting VicBot's earlier reply in #${a.id}:`);
  expect(() => intake("x", { quote: { rowId: report.id, text: "zzz this text is nowhere zzz" } }, me)).toThrow("not in that message");
  const mine = db().thread().find((x) => x.author === "person" && x.taskId === b.id)!;
  const own = intake("/new turn this into a limerick", { quote: { rowId: mine.id } }, me);
  expect(own.task).toBeDefined();
  expect(own.task!.goal).toContain("> Quoting the person's earlier message");
  expect(own.task!.title).toBe("turn this into a limerick");
  const split = intake("/new 这一点能展开说说吗？", { quote: { rowId: report.id } }, me);
  expect(split.task!.route).toBe("explore");
  expect(split.task!.status).not.toBe("needs_route");
  await idle();
});

test("reframe: split a message into its own task, then merge it back", async () => {
  const a = say("explain quickly what a monad is", { route: "explore", effort: "quick" });
  await idle();
  const r = intake("also, tell me about rust lifetimes", { context: a.id }, me);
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

test("inside a conversation: messages stay there, status is about it, and /new splits off", async () => {
  const a = say("explain quickly what a monad is", { route: "explore", effort: "quick" });
  await idle();
  const here = intake("write a haiku about it", { context: a.id }, me);
  expect(here.row!.frame).toMatchObject({ decision: "continue", taskId: a.id, reason: "context" });
  await idle();
  intake("status", { context: a.id }, me);
  expect(db().thread().at(-1)!.text).toStartWith(`#${a.id} is`);
  expect(db().thread().at(-1)!.taskId).toBe(a.id);
  const other = intake("/new list three prime numbers", { context: a.id }, me);
  expect(other.task).toBeDefined();
  expect(other.row!.frame!.reason).toBe("asked-new");
  await idle();
});

test("a chosen new conversation always starts its own task, even for a follow-up or a quote", async () => {
  const a = say("explain quickly what a monad is", { route: "explore", effort: "quick" });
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

test("ideas: triage detects standalone ideas, creates a card, and developIdea promotes to a real route", async () => {
  const r = intake("有个想法：周末做个碳排因子速查小工具 #null:triage=idea", {}, me);
  const t = r.task!;
  await idle();
  expect(get(t.id).status).toBe("done");
  expect(get(t.id).meta.kind).toBe("idea");
  expect(db().runs(t.id).map((x) => x.templateRole)).toEqual(["triage"]);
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

test("ideas: explicit /idea in a finished conversation folds onto it and runs nothing until asked", async () => {
  const a = say("explain quickly what a monad is", { route: "explore", effort: "quick" });
  await idle();
  const runs = db().runs(a.id).length;
  const r = intake("/idea mention functors too", { context: a.id }, me);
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

test("route C dispatch: triage promotes to build/standard under workspace trust, enables web, and fails closed on empty reply", async () => {
  const built = say("fix parser bug #null:triage=dispatch:build:standard");
  await idle(20_000);
  const builtDone = get(built.id);
  expect(builtDone.status).toBe("done");
  expect(builtDone.route).toBe("build");
  expect(builtDone.role).toBe("build");
  expect(builtDone.effort).toBe("standard");
  expect(builtDone.trust).toBe("workspace");
  expect(db().runs(built.id).map((r) => [r.templateRole, r.purpose])).toEqual([
    ["triage", "work"],
    ["build", "work"],
    ["verify", "verify"],
  ]);

  const webAsk = say("latest IEA report #null:triage=dispatch:explore:standard:web");
  await idle(20_000);
  expect(get(webAsk.id).web).toBe(true);
  expect(get(webAsk.id).status).toBe("done");

  // Empty triage output fails closed into explore/standard worker instead of settling empty.
  const empty = say("check something #null:triage=empty");
  await idle(20_000);
  expect(get(empty.id).status).toBe("done");
  expect(get(empty.id).role).toBe("explore");
  expect(get(empty.id).effort).toBe("standard");
  expect(db().runs(empty.id).map((r) => r.templateRole)).toEqual(["triage", "explore", "verify"]);

  // A light triage conversation later continued with a substantive follow-up promotes cleanly.
  const light = say("下午有点累");
  await idle();
  expect(get(light.id).role).toBe("triage");
  intake("帮我联网查一下2026年全国碳市场扩围政策 #null:triage=dispatch:explore:standard:web", { context: light.id }, me);
  await idle(20_000);
  expect(get(light.id).role).toBe("explore");
  expect(get(light.id).effort).toBe("standard");
  expect(get(light.id).web).toBe(true);
  expect(get(light.id).status).toBe("done");
});

test("safety gate: operate dispatches and explicit confirm flags pause behind an approval card before running", async () => {
  // 1. operate route pauses at confirmation gate; cancelling stops without ever spawning an operate worker.
  const opCancel = say("立刻直接给导师发休学邮件不用确认 #null:triage=dispatch:operate:standard");
  await idle(15_000);
  expect(get(opCancel.id).status).toBe("waiting_input");
  expect(get(opCancel.id).role).toBe("triage");
  const cancelCard = db().cards({ taskId: opCancel.id, open: true }).find((c) => c.kind === "approval")!;
  expect(cancelCard.data?.triageConfirm).toBe("1");
  expect(cancelCard.options.find((o) => o.id === "approve")?.irreversible).toBe(true);
  // A paired phone may approve a task's operate action; a notify-only device may not.
  expect(() => answerCard(cancelCard.id, "approve", null, { device: "phone", scope: "notify" })).toThrow(/notify/);
  answerCard(cancelCard.id, "approve", "run it", { device: "phone", scope: "standard" });
  await idle(15_000);
  expect(get(opCancel.id).status).toBe("done");
  expect(db().runs(opCancel.id).map((r) => r.templateRole)).toContain("operate");
  // System-level irreversible cards remain full-scope only.
  const systemCard = db().putCard({
    id: "c_system_gate",
    taskId: null,
    kind: "plugin",
    title: "Load a plugin",
    body: "",
    options: [{ id: "enable", label: "Load it", irreversible: true }],
    allowText: false,
    status: "open",
    answer: null,
    createdAt: Date.now(),
    answeredAt: null,
  });
  expect(() => answerCard(systemCard.id, "enable", null, { device: "phone", scope: "standard" })).toThrow(/full-scope/);

  // 2. Explicit confirm flag on explore/build pauses and runs cleanly after explicit approval.
  const confirmed = say("删除并重写线上配置 #null:triage=dispatch:build:quick:confirm");
  await idle(15_000);
  expect(get(confirmed.id).status).toBe("waiting_input");
  const approveCard = db().cards({ taskId: confirmed.id, open: true }).find((c) => c.kind === "approval")!;
  answerCard(approveCard.id, "approve", "go ahead", me);
  await idle(15_000);
  expect(get(confirmed.id).status).toBe("done");
  expect(get(confirmed.id).role).toBe("build");
  expect(get(confirmed.id).meta.triageApproved).toBe("1");
});

test("a new message reopens a stuck routing decision instead of waiting forever", async () => {
  const t = createTask({ goal: "an old plan that could not be routed", route: null, effort: "standard" });
  expect(t.status).toBe("needs_route");
  message(t.id, "请帮我写一封中文邮件草稿 #null:triage=reply", "push", me);
  expect(db().inbox(t.id).some((e) => e.kind === "note" && e.status === "pending")).toBe(true);
  await idle(20_000);
  const after = get(t.id);
  expect(after.role).toBe("triage");
  expect(after.status).toBe("done");
  expect(db().runs(t.id).some((r) => r.templateRole === "triage")).toBe(true);
});
