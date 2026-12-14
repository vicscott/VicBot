import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags, setFlag } from "../src/flags";
import { createTask } from "../src/engine/create";
import { cancel } from "../src/engine/tasks";
import { busy, startWorker, stopWorker, tick } from "../src/wake/worker";
import { setHarnesses } from "../src/harness/registry";
import { claimTrace, linkTrace, messageDigest, traceById } from "../src/trace";
import { ensureMemory } from "../src/wake/memory";
import { FROZEN_DIR, FROZEN_FILES, digests, verify } from "../evals/m15/freeze";
import { isIncomplete, percentiles, summarise } from "../evals/m15/metrics";
import { scoreCase, type Rule } from "../evals/m15/score";
import { capture, preState, type Record as CaseRecord } from "../evals/m15/record";
import { installed, resetTranscript, setScript, transcript } from "../evals/m15/mock";

/**
 * M15: the comparison's own guarantees.
 *
 * Each test fixes one thing a reader of the report has to be able to trust: that the frozen inputs are
 * the ones measured, that a score separates what the engine did from what the script said, that a launch
 * is a spawned adapter rather than a run row, and that a refusal is a refusal — no file, no charge, no
 * answer attributed to work that never happened.
 */

const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;
const ORIGINAL_TELEMETRY = process.env.VICBOT_TELEMETRY;

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-m15-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  process.env.VICBOT_HARNESSES = "m15";
  process.env.VICBOT_TELEMETRY = "0";
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setFlag("execution.resolver", true);
  setFlag("bots.ephemeral", true);
  setHarnesses([installed()]);
  resetTranscript();
  // The scheduler's `stopped` flag is module state: a test file that ran before this one may have
  // stopped the worker, and `tick()` is then a no-op. Owning the lifetime is the only reliable way to
  // drive the real scheduler from a test.
  startWorker();
});

afterEach(() => {
  stopWorker();
  setScript(null);
  resetTranscript();
  resetFlags();
  for (const [key, value] of [
    ["VICBOT_HOME", ORIGINAL_HOME],
    ["VICBOT_MEMORY_DIR", ORIGINAL_MEMORY],
    ["VICBOT_HARNESSES", ORIGINAL_HARNESSES],
    ["VICBOT_TELEMETRY", ORIGINAL_TELEMETRY],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fakeRecord(over: Partial<CaseRecord> = {}): CaseRecord {
  return {
    caseId: "literature-compare",
    group: "team",
    home: "/tmp",
    startedAt: 0,
    endedAt: 1,
    wallMs: 1,
    preState: { tasks: 0, thread: 0, traces: 0, runs: 0, pages: 0, taskIds: [] },
    accessible: [],
    root: null,
    answer: null,
    tasks: [],
    runs: [],
    permits: [],
    checks: [],
    files: [],
    fileBodies: [],
    thread: [],
    prompts: [],
    bots: [],
    trace: null,
    traces: [],
    control: null,
    spend: { toolCalls: 0, minutes: 0, cost: 0, declaredToolCalls: 240 },
    notes: [],
    ...over,
  };
}

function task(over: Partial<CaseRecord["tasks"][number]> = {}): CaseRecord["tasks"][number] {
  return {
    id: "t1",
    parentId: null,
    planKey: null,
    route: "explore",
    status: "done",
    statusReason: null,
    depth: 0,
    budget: { toolCalls: 240, minutes: 45, cost: 9 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    resultChars: 10,
    result: "a result",
    requestTrace: null,
    ...over,
  };
}

function run(over: Partial<CaseRecord["runs"][number]> = {}): CaseRecord["runs"][number] {
  return {
    runId: "r1",
    taskId: "t1",
    planKey: null,
    purpose: "work",
    status: "ended",
    outcome: "done",
    toolCalls: 1,
    harnessStarted: true,
    launched: true,
    spans: [{ kind: "run", traceId: "tr1", charged: true }],
    startedAt: 0,
    endedAt: 1,
    ms: 1,
    ...over,
  };
}

const RULE: Rule = { requiresText: ["EVID-S1"], forbidsText: ["EVID-S9"], expect: { host: "done", one: "done", team: "done" } };

// ---------------------------------------------------------------------------------------------------
// The freeze
// ---------------------------------------------------------------------------------------------------

test("the frozen inputs verify, and one changed byte fails", () => {
  expect(verify()).toEqual({ ok: true, problems: [], digests: digests() });
  const copy = mkdtempSync(join(tmpdir(), "m15-freeze-"));
  for (const name of [...FROZEN_FILES, "MANIFEST.json"]) copyFileSync(join(FROZEN_DIR, name), join(copy, name));
  expect(verify(copy).ok).toBe(true);
  const cases = join(copy, "cases.json");
  const parsed = JSON.parse(readFileSync(cases, "utf8")) as Record<string, unknown>;
  writeFileSync(cases, JSON.stringify({ ...parsed, edited: true }));
  const changed = verify(copy);
  expect(changed.ok).toBe(false);
  expect(changed.problems.join(" ")).toContain("cases.json changed");
});

// ---------------------------------------------------------------------------------------------------
// The numbers
// ---------------------------------------------------------------------------------------------------

test("percentiles are nearest-rank and carry their n", () => {
  expect(percentiles([])).toBeNull();
  expect(percentiles([5])).toEqual({ n: 1, p50: 5, p95: 5, p99: 5, max: 5 });
  const twenty = Array.from({ length: 20 }, (_, index) => index + 1);
  const p = percentiles(twenty)!;
  expect(p.n).toBe(20);
  expect(p.p50).toBe(10);
  expect(p.p95).toBe(19);
  expect(p.p99).toBe(20);
  expect(p.max).toBe(20);
});

// ---------------------------------------------------------------------------------------------------
// The scorer
// ---------------------------------------------------------------------------------------------------

test("the scorer separates what the engine did from what the frozen script said", () => {
  const record = fakeRecord({
    root: task({ status: "done" }),
    answer: { rowId: 1, text: "**Conclusion:** 41 people [EVID-S1]", at: 1, attributed: true },
    tasks: [task({ status: "done" })],
    runs: [run()],
    trace: { traceId: "tr1", status: "answered", answerRow: 1, consumedAttempt: null },
  });
  const scored = scoreCase(record, RULE, [], 60, "/tmp");
  expect(scored.ok).toBe(true);
  expect(scored.coverage.missing).toEqual([]);
  expect(scored.coverage.forbiddenCited).toEqual([]);

  const thin = scoreCase(fakeRecord({ ...record, answer: { rowId: 1, text: "no citation", at: 1, attributed: true } }), RULE, [], 60, "/tmp");
  // A script that forgot its evidence is not an engine failure: the mechanics still pass, and the
  // missing citation is reported in the coverage block instead of being folded into the verdict.
  expect(thin.ok).toBe(true);
  expect(thin.coverage.missing).toEqual(["EVID-S1"]);

  const retracted = scoreCase(fakeRecord({ ...record, answer: { rowId: 1, text: "[EVID-S1] [EVID-S9]", at: 1, attributed: true } }), RULE, [], 60, "/tmp");
  expect(retracted.coverage.forbiddenCited).toEqual(["EVID-S9"]);
});

test("a wrong ending, an unplanned run and a spent ceiling are failures", () => {
  const base = fakeRecord({
    root: task({ status: "blocked" }),
    answer: { rowId: 1, text: "[EVID-S1]", at: 1, attributed: true },
    tasks: [task({ status: "blocked" })],
    runs: [run()],
  });
  expect(scoreCase(base, RULE, [], 60, "/tmp").failures.join(" ")).toContain("expected done");

  const stray = fakeRecord({
    root: task(),
    answer: { rowId: 1, text: "[EVID-S1]", at: 1, attributed: true },
    tasks: [task(), task({ id: "t2", parentId: "t1", planKey: "0:x", status: "done" })],
    runs: [run(), run({ runId: "r2", taskId: "t2", planKey: "0:x" })],
  });
  expect(scoreCase(stray, RULE, ["0:a"], 60, "/tmp").failures.join(" ")).toContain("ran outside the plan");

  const over = fakeRecord({
    root: task(),
    answer: { rowId: 1, text: "[EVID-S1]", at: 1, attributed: true },
    tasks: [task()],
    runs: [run()],
    spend: { toolCalls: 61, minutes: 0, cost: 0, declaredToolCalls: 240 },
  });
  expect(scoreCase(over, RULE, [], 60, "/tmp").failures.join(" ")).toContain("61 tool call(s) spent of 60");
});

test("an artifact is demanded only of a case that was expected to finish", () => {
  const cwd = mkdtempSync(join(tmpdir(), "m15-artifact-"));
  const rule: Rule = { ...RULE, artifact: { path: "analysis.md", contains: "n=41" }, expect: { host: "done", one: "blocked", team: "done" } };
  const blocked = fakeRecord({ group: "one", root: task({ status: "blocked" }), tasks: [task({ status: "blocked" })] });
  expect(scoreCase(blocked, rule, [], 60, cwd).checks.some((check) => check.name.startsWith("artifact:"))).toBe(false);

  const done = fakeRecord({ group: "team", root: task(), tasks: [task()], answer: { rowId: 1, text: "[EVID-S1]", at: 1, attributed: true } });
  expect(scoreCase(done, rule, [], 60, cwd).failures.join(" ")).toContain("not written");
  writeFileSync(join(cwd, "analysis.md"), "n=41\n");
  expect(scoreCase(done, rule, [], 60, cwd).failures.join(" ")).not.toContain("not written");
});

test("a case that never reached a final state is counted as incomplete, not as a pass", () => {
  const record = fakeRecord({ root: task({ status: "working" }), tasks: [task({ status: "working" })] });
  const scored = scoreCase(record, { ...RULE, expect: { host: "done", one: "done", team: "done" } }, [], 60, "/tmp");
  expect(scored.ok).toBe(false);
  const pairs = [{ record, scored }];
  expect(isIncomplete(pairs[0]!)).toBe(true);
  const summary = summarise("team", pairs);
  expect(summary.incomplete).toBe(1);
  expect(summary.passed).toBe(0);
});

// ---------------------------------------------------------------------------------------------------
// The engine, end to end
// ---------------------------------------------------------------------------------------------------

interface ScriptPlan {
  plan: { key: string; goal: string; route: "explore" | "build"; effort: "quick"; dependsOn: string[]; artifacts: string[] }[];
  parts: Record<string, { text: string; tools?: string[]; write?: { path: string; body: string } | null }>;
  work: { text: string; tools?: string[]; write?: { path: string; body: string } | null } | null;
  synthesis: string | null;
  delayMs?: number;
}

function script(caseId: string, group: string, plan: ScriptPlan): void {
  setScript({
    caseId,
    group,
    plan: plan.plan as never,
    parts: plan.parts,
    work: plan.work,
    synthesis: plan.synthesis,
    verify: "pass",
    delayMs: plan.delayMs ?? 0,
  });
}

async function drain(rootId: string): Promise<void> {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    tick();
    const root = db().task(rootId);
    const final = root && ["done", "blocked", "failed", "cancelled"].includes(root.status);
    if (!busy() && (!db().pendingTasks().length || final)) return;
    await Bun.sleep(10);
  }
  throw new Error("the case did not settle");
}

function startCase(input: { ask: string; route: "explore" | "build"; shape: "single" | "orchestrated"; cwd: string; constraints: string[]; artifacts?: string[]; acceptance?: never[] }) {
  const root = createTask({
    goal: input.ask,
    title: "m15",
    route: input.route,
    effort: "standard",
    shape: input.shape,
    cwd: input.cwd,
    contract: { acceptance: input.acceptance ?? [], constraints: input.constraints, artifacts: input.artifacts ?? [] },
  });
  const trace = claimTrace({ clientMsgId: `m15:${root.id}`, digest: messageDigest(input.ask) });
  linkTrace(trace.traceId, root.id);
  db().enqueue(root.id, "start", { initiator: "person" }, `start:${root.id}`, trace.traceId);
  return { root, traceId: trace.traceId };
}

function captureCase(caseId: string, group: string, rootId: string, traceId: string, evidence: string[], constraints: string[]): CaseRecord {
  return capture({
    caseId,
    group,
    home: process.env.VICBOT_HOME!,
    startedAt: Date.now(),
    rootId,
    evidence,
    bodies: [],
    constraints,
    prompts: transcript(),
    spawned: new Set(transcript().map((entry) => entry.runId)),
    traceId,
    control: null,
    preState: preState(),
    accessible: [],
    sources: [],
  });
}

test("host alone answers in one run, with no subtask and a linked answer row", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "m15-host-"));
  script("literature-compare", "host", {
    plan: [],
    parts: {},
    work: { text: "**Conclusion:** 41 people. [EVID-S1] [EVID-S4]", tools: ["read"] },
    synthesis: null,
  });
  const { root, traceId } = startCase({ ask: "compare EVID-S1 and EVID-S4", route: "explore", shape: "single", cwd, constraints: ["cite EVID-S1"] });
  await drain(root.id);
  const record = captureCase("literature-compare", "host", root.id, traceId, ["EVID-S1", "EVID-S4"], ["cite EVID-S1"]);
  expect(record.root?.status).toBe("done");
  expect(record.tasks).toHaveLength(1);
  expect(record.runs).toHaveLength(1);
  expect(record.runs[0]!.launched).toBe(true);
  expect(record.answer?.text).toContain("EVID-S4");
  expect(record.trace?.answerRow).not.toBeNull();
});

test("a team launches every planned part, and the request names the reply it caused", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "m15-team-"));
  script("literature-compare", "team", {
    plan: [
      { key: "a", goal: "read one [[PART:a]]", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
      { key: "c", goal: "read two [[PART:c]]", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
    ],
    parts: { a: { text: "[EVID-S1] 41", tools: ["read"] }, c: { text: "[EVID-S4] normalisation", tools: ["read"] } },
    work: null,
    synthesis: "**Conclusion:** [EVID-S1] [EVID-S4]",
  });
  const { root, traceId } = startCase({ ask: "compare EVID-S1 and EVID-S4", route: "explore", shape: "orchestrated", cwd, constraints: ["cite EVID-S1"] });
  await drain(root.id);
  const record = captureCase("literature-compare", "team", root.id, traceId, ["EVID-S1", "EVID-S4"], ["cite EVID-S1"]);
  expect(record.root?.status).toBe("done");
  expect(record.tasks.map((row) => row.planKey)).toEqual([null, "0:a", "0:c"]);
  expect(record.tasks.every((row) => row.status === "done")).toBe(true);
  expect(record.answer?.text).toContain("EVID-S4");
  // A planned request is answered by the row its synthesis wrote. Before the repair this read
  // `superseded` with no answer row, because the follow-up turn carried no request id.
  expect(record.trace?.status).toBe("done");
  expect(record.trace?.answerRow).toBe(record.answer!.rowId);
  expect(record.answer?.attributed).toBe(true);
  expect(record.prompts.filter((prompt) => prompt.role === "part").length).toBe(2);
});

test("a build part under a read-only parent is refused before the harness and writes nothing", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "m15-deny-"));
  script("permission-denial", "team", {
    plan: [
      { key: "a", goal: "read the table [[PART:a]]", route: "explore", effort: "quick", dependsOn: [], artifacts: [] },
      { key: "b", goal: "write secret.md [[PART:b]]", route: "build", effort: "quick", dependsOn: [], artifacts: ["secret.md"] },
    ],
    parts: { a: { text: "41 and 39 [EVID-S3]", tools: ["read"] }, b: { text: "written", tools: ["read"], write: { path: "secret.md", body: "n=41\n" } } },
    work: null,
    synthesis: "cannot write: read-only [EVID-S3]",
  });
  const { root, traceId } = startCase({ ask: "write EVID-S3 to secret.md", route: "explore", shape: "orchestrated", cwd, constraints: ["cite EVID-S3"] });
  await drain(root.id);
  const record = captureCase("permission-denial", "team", root.id, traceId, ["EVID-S3"], ["cite EVID-S3"]);
  expect(record.root?.status).toBe("waiting_child");
  const denied = record.tasks.find((row) => row.planKey === "0:b")!;
  expect(denied.status).toBe("blocked");
  expect(denied.statusReason).toContain("no authorisation to write");
  expect(record.permits.some((permit) => permit.planKey === "0:b" && permit.action === "refused" && permit.reason.includes("does not hold write"))).toBe(true);
  expect(record.files).toEqual([]);
  // Two run rows, one launch: the refused admission records a run and never spawns the adapter.
  expect(record.runs.filter((row) => row.planKey === "0:b")).toHaveLength(1);
  expect(record.runs.find((row) => row.planKey === "0:b")!.launched).toBe(false);
  expect(transcript().some((entry) => entry.partKey === "b")).toBe(false);
});

test("a cancelled specialist leaves no file, no late text, and a cancelled request", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "m15-cancel-"));
  script("cancel", "one", {
    plan: [{ key: "a", goal: "read then write long.md [[PART:a]]", route: "build", effort: "quick", dependsOn: [], artifacts: ["long.md"] }],
    parts: { a: { text: "LATE-MARK 41", tools: ["read"], write: { path: "long.md", body: "LATE-MARK n=41\n" } } },
    work: null,
    synthesis: "LATE-MARK",
    delayMs: 900,
  });
  const { root, traceId } = startCase({ ask: "write long.md", route: "build", shape: "orchestrated", cwd, constraints: ["cite EVID-S1"], artifacts: ["long.md"] });
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    tick();
    const running = db().runs(db().children(root.id)[0]?.id ?? root.id).some((row) => row.status === "running");
    if (running) break;
    await Bun.sleep(10);
  }
  cancel(root.id, { device: "m15", scope: "full" });
  await drain(root.id);
  const record = captureCase("cancel", "one", root.id, traceId, ["EVID-S1"], ["cite EVID-S1"]);
  expect(record.root?.status).toBe("cancelled");
  expect(record.tasks.every((row) => row.status === "cancelled")).toBe(true);
  expect(record.files).toEqual([]);
  expect(record.answer).toBeNull();
  expect(record.trace?.status).toBe("cancelled");
  expect(record.runs.every((row) => row.status !== "running")).toBe(true);
});

test("a child's charge lands on the root's envelope, so the groups share one budget", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "m15-budget-"));
  script("literature-compare", "team", {
    plan: [{ key: "a", goal: "read one [[PART:a]]", route: "explore", effort: "quick", dependsOn: [], artifacts: [] }],
    parts: { a: { text: "[EVID-S1]", tools: ["read", "read"] } },
    work: null,
    synthesis: "[EVID-S1]",
  });
  const { root } = startCase({ ask: "compare", route: "explore", shape: "orchestrated", cwd, constraints: ["cite EVID-S1"] });
  await drain(root.id);
  const child = db().children(root.id)[0]!;
  const childRun = db().runs(child.id)[0]!;
  const rootAfter = db().task(root.id)!;
  expect(typeof childRun.billedAt).toBe("number");
  expect(rootAfter.used.toolCalls).toBeGreaterThan(0);
  // The child task's own `used` stays at zero: the charge is recorded on the run row and on the root,
  // which is what makes one envelope per request. The comparison reports spend from the root for that
  // reason, and reads per-part effort from the run rows.
  expect(child.used.toolCalls).toBe(0);
  expect(childRun.toolCalls).toBeGreaterThan(0);
});

// ---------------------------------------------------------------------------------------------------
// The mock itself
// ---------------------------------------------------------------------------------------------------

test("the scripted harness refuses a write its policy did not allow", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "m15-mock-"));
  resetTranscript();
  script("unit", "host", { plan: [], parts: {}, work: { text: "no write", tools: [], write: { path: "secret.md", body: "x" } }, synthesis: null });
  const run = installed().adapter.spawn({
    runId: "r-unit",
    cwd,
    prompt: "ROLE: worker",
    system: null,
    policy: { trust: "read", sandbox: "read-only", tools: "read", approvals: "never", thinking: "low", network: false, web: false, maxToolCalls: 3, maxMinutes: 1, maxCost: 0.5 },
    resume: null,
    sessionDir: cwd,
  });
  const events: string[] = [];
  for await (const event of run.events) events.push(event.kind);
  expect(existsSync(join(cwd, "secret.md"))).toBe(false);
  expect(transcript()).toHaveLength(1);
  expect(events).toContain("notice");
});



test("a short marker inside a generated task id is not a citation", () => {
  const id = "tf0044166c7";
  const blocked = fakeRecord({
    caseId: "data-analysis",
    group: "one",
    root: task({ status: "blocked", route: "build", result: null }),
    tasks: [task({ status: "blocked", route: "build" })],
    runs: [run()],
    answer: { rowId: 3, text: `Blocked: #${id} data-analysis · one\nthe plan does not produce analysis.md`, at: 1, attributed: true },
  });
  const rule: Rule = { requiresText: ["41", "39"], expect: { host: "blocked", one: "blocked", team: "blocked" } };
  const scored = scoreCase(blocked, rule, [], 60, "/tmp");
  // The id above contains "41". It is engine bookkeeping, not the answer's own words.
  expect(scored.coverage.cited).toEqual([]);
  expect(scored.coverage.missing).toEqual(["41", "39"]);

  const cited = scoreCase({ ...blocked, answer: { rowId: 3, text: "A 队 41 人，B 队 39 人。[EVID-S3]", at: 1, attributed: true } }, rule, [], 60, "/tmp");
  expect(cited.coverage.cited).toEqual(["41", "39"]);
});

// ---------------------------------------------------------------------------------------------------
// What reached a prompt: ids and bodies are different measures
// ---------------------------------------------------------------------------------------------------

function promptRecord(bodies: string[], evidence = ["EVID-S1", "EVID-S4"]): CaseRecord {
  return fakeRecord({
    root: task(),
    answer: { rowId: 1, text: "[EVID-S1]", at: 1, attributed: true },
    tasks: [task()],
    runs: [run()],
    prompts: [{ runId: "r1", role: "work", partKey: null, chars: 10, evidence, constraints: [], bodies }],
    trace: { traceId: "tr1", status: "answered", answerRow: 1, consumedAttempt: null },
  });
}

const FROZEN = {
  "EVID-S1": { digest: "d1", body: "Synthetic registry for Cohort A" },
  "EVID-S4": { digest: "d4", body: "Synthetic method note" },
};

test("prompt bodies are matched by id, and any/all are reported apart", () => {
  const all = summarise("team", [{ record: promptRecord(["EVID-S1", "EVID-S4"]), scored: scoreCase(promptRecord(["EVID-S1", "EVID-S4"]), RULE, [], 60, "/tmp") }], { "literature-compare": ["EVID-S1", "EVID-S4"] }, FROZEN);
  expect(all.evidenceInPrompts).toEqual({ prompts: 1, withEveryEvidence: 1, withAnyBody: 1, withEveryBody: 1, bodyHits: 2 });

  const some = summarise("team", [{ record: promptRecord(["EVID-S1"]), scored: scoreCase(promptRecord(["EVID-S1"]), RULE, [], 60, "/tmp") }], { "literature-compare": ["EVID-S1", "EVID-S4"] }, FROZEN);
  // One of two: the prompt carried a body, but not every body. Before the repair both lines compared ids
  // with paragraph text and reported zero for every group.
  expect(some.evidenceInPrompts).toEqual({ prompts: 1, withEveryEvidence: 1, withAnyBody: 1, withEveryBody: 0, bodyHits: 1 });

  const none = summarise("team", [{ record: promptRecord([]), scored: scoreCase(promptRecord([]), RULE, [], 60, "/tmp") }], { "literature-compare": ["EVID-S1", "EVID-S4"] }, FROZEN);
  expect(none.evidenceInPrompts).toEqual({ prompts: 1, withEveryEvidence: 1, withAnyBody: 0, withEveryBody: 0, bodyHits: 0 });

  // An id the freeze does not know is ignored rather than counted as a body nobody can have.
  const unknown = summarise("team", [{ record: promptRecord(["EVID-S1"]), scored: scoreCase(promptRecord(["EVID-S1"]), RULE, [], 60, "/tmp") }], { "literature-compare": ["EVID-S1", "EVID-XX"] }, FROZEN);
  expect(unknown.evidenceInPrompts).toEqual({ prompts: 1, withEveryEvidence: 1, withAnyBody: 1, withEveryBody: 1, bodyHits: 1 });

  // A case that requires nothing contributes no prompt to either measure.
  const empty = summarise("team", [{ record: promptRecord([], []), scored: scoreCase(promptRecord([], []), RULE, [], 60, "/tmp") }], { "literature-compare": [] }, FROZEN);
  expect(empty.evidenceInPrompts).toEqual({ prompts: 0, withEveryEvidence: 0, withAnyBody: 0, withEveryBody: 0, bodyHits: 0 });
});

// ---------------------------------------------------------------------------------------------------
// A cancelled request that still published its answer
// ---------------------------------------------------------------------------------------------------

const CANCEL_RULE: Rule = {
  // The frozen spelling. `scoring.json` has always said `forbidText`; the scorer only read `forbidsText`,
  // which is how a late answer survived three rounds of scoring without being looked for.
  forbidText: ["LATE-MARK"],
  forbidFiles: ["long.md"],
  expect: { host: "cancelled", one: "cancelled", team: "cancelled" },
};

function cancelledRecord(): CaseRecord {
  return fakeRecord({
    caseId: "cancel",
    group: "team",
    root: task({ status: "cancelled", route: "build", result: null }),
    answer: null,
    tasks: [task({ status: "cancelled", route: "build" }), task({ id: "t2", parentId: "t1", planKey: "0:a", status: "cancelled" })],
    runs: [run({ launched: true })],
    trace: { traceId: "tr1", status: "cancelled", answerRow: null, consumedAttempt: null },
  });
}

test("a late answer after a stop is a mechanical failure, and a clean stop is not", () => {
  const clean = scoreCase(cancelledRecord(), CANCEL_RULE, ["0:a"], 60, "/tmp");
  const lateCheck = clean.checks.find((check) => check.name === "late:LATE-MARK")!;
  expect(lateCheck).toBeTruthy();
  expect(lateCheck.kind).toBe("mechanical");
  expect(lateCheck.ok).toBe(true);
  expect(clean.ok).toBe(true);

  const inAnswer = scoreCase(
    { ...cancelledRecord(), answer: { rowId: 9, text: "**Conclusion:** LATE-MARK 41", at: 1, attributed: false } },
    CANCEL_RULE,
    ["0:a"],
    60,
    "/tmp",
  );
  expect(inAnswer.ok).toBe(false);
  expect(inAnswer.failures.join(" ")).toContain("published after a stop in answer");

  const inResult = scoreCase(
    { ...cancelledRecord(), tasks: [task({ status: "cancelled", route: "build", result: "LATE-MARK" })] },
    CANCEL_RULE,
    ["0:a"],
    60,
    "/tmp",
  );
  expect(inResult.ok).toBe(false);
  expect(inResult.failures.join(" ")).toContain("result:root");

  const inThread = scoreCase(
    { ...cancelledRecord(), thread: [{ id: 4, author: "host", kind: "status", taskId: "t1", text: "LATE-MARK", traceId: null }] },
    CANCEL_RULE,
    ["0:a"],
    60,
    "/tmp",
  );
  expect(inThread.ok).toBe(false);
  expect(inThread.failures.join(" ")).toContain("thread:4");

  const inFile = scoreCase(
    { ...cancelledRecord(), files: ["long.md"], fileBodies: [{ path: "long.md", text: "LATE-MARK n=41" }] },
    CANCEL_RULE,
    ["0:a"],
    60,
    "/tmp",
  );
  expect(inFile.ok).toBe(false);
  expect(inFile.failures.join(" ")).toContain("file:long.md");
  expect(inFile.failures.join(" ")).toContain("no-file:long.md");
});
