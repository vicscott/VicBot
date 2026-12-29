import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { review, wake } from "../src/engine/loop";
import { schedulePlanAmendmentReplan } from "../src/engine/plan-amendment";
import { createChildren } from "../src/engine/plan";
import { settle } from "../src/engine/settle";
import { intake, message } from "../src/engine/tasks";
import { readVerdict } from "../src/engine/verdict";
import { loadHarnesses } from "../src/harness/registry";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { PlanItem, Run, Task } from "../src/types";
import { authorise } from "./authorisation";
import { ensureMemory } from "../src/wake/memory";

/**
 * What a cut-off run leaves behind for the *next* turn.
 *
 * Round 8 stopped the interrupted run from being delivered. This file asks the next question: the run
 * row still says `final: <fragment>`, and two readers use it — `lastWorkRun(...).final` (the "last
 * result" of the next prompt) and `plan-amendment`'s `priorActionReceipts` ("run result: …"). Both are
 * reachable: a person retrying a failed task, and a plan whose later part re-reads earlier parts.
 *
 * Real turns come from `wake()` with the real `pi` adapter and a local fake `pi` binary, the same shape
 * round 8 used; the fake prints a fragment and then a line the adapter cannot map, so the stream ends
 * without an exit. The receipt case is driven through the exported `schedulePlanAmendmentReplan`, which
 * is the public path that renders those receipts. The last two cases are re-checks of round 8 (triage
 * and verify) and one read-only probe of the verdict file window.
 */

const ORIGINAL_PATH = process.env.PATH;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;
const ORIGINAL_PI_DRIVER = process.env.VICBOT_PI_DRIVER;
let root = "";
const me = { device: "m19-reuse", scope: "full" as const };

const fakePi = `#!/usr/bin/env bun
const { mkdirSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("pi-fake 9.9"); process.exit(0); }
if (process.env.M19_PI_DUMP) { writeFileSync(process.env.M19_PI_DUMP, args.join("\\n")); }
const mode = process.env.M19_PI_CASE ?? "tag";
const tag = mode === "tag" || mode === "verdictfile" || mode === "clean" ? ' <verdict>{"decision":"pass","reason":"fake tag"}</verdict>' : "";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "session", id: "s" + Date.now() });
if (process.env.M19_PI_TOOL === "1") {
  out({ type: "tool_execution_start", toolCallId: "t1", toolName: "browser.click", args: { selector: "#submit" } });
  out({ type: "tool_execution_end", toolCallId: "t1", toolName: "browser.click", isError: false });
}
out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: (mode === "clean" ? "完整答案CLEAN" : "半截答案FRAGMENT") + tag }], usage: { input: 10, output: 5, cost: { total: 0.1 } } } });
if (mode === "verdictfile") {
  mkdirSync(process.cwd() + "/.vicbot", { recursive: true });
  writeFileSync(process.cwd() + "/.vicbot/verdict.json", JSON.stringify({ decision: "pass", reason: "fake file" }));
}
if (mode !== "clean" && mode !== "plain") {
  // pi-shaped but unmappable: the adapter's parser throws and the stream ends without an exit.
  out({ type: "message_end", message: { role: "assistant", content: 42 } });
}
await Bun.sleep(120);
process.exit(0);
`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vicbot-m19-reuse-"));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pi"), fakePi);
  chmodSync(join(bin, "pi"), 0o755);
  process.env.PATH = `${bin}:${ORIGINAL_PATH ?? ""}`;
  process.env.VICBOT_HARNESSES = "pi";
  process.env.VICBOT_PI_DRIVER = "cli";
});

afterAll(() => {
  if (ORIGINAL_PATH === undefined) delete process.env.PATH;
  else process.env.PATH = ORIGINAL_PATH;
  if (ORIGINAL_HARNESSES === undefined) delete process.env.VICBOT_HARNESSES;
  else process.env.VICBOT_HARNESSES = ORIGINAL_HARNESSES;
  if (ORIGINAL_PI_DRIVER === undefined) delete process.env.VICBOT_PI_DRIVER;
  else process.env.VICBOT_PI_DRIVER = ORIGINAL_PI_DRIVER;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  delete process.env.VICBOT_DAILY_CAP;
  delete process.env.M19_PI_DUMP;
  delete process.env.M19_PI_TOOL;
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  await loadHarnesses();
});

afterEach(async () => {
  delete process.env.M19_PI_CASE;
  delete process.env.M19_PI_DUMP;
  delete process.env.M19_PI_TOOL;
  process.env.VICBOT_HARNESSES = ORIGINAL_HARNESSES ?? "null";
  await loadHarnesses();
  process.env.VICBOT_HARNESSES = "pi";
});

function taskFor(id: string, role: Task["role"], cwd: string): Task {
  const now = Date.now();
  return {
    id,
    rootId: id,
    title: id,
    goal: "写一段说明",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role,
    status: "done",
    statusReason: null,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd,
    harness: null,
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 15, minutes: 3, cost: 0.5 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now,
    updatedAt: now,
  } as Task;
}

async function runTurn(id: string, say: string) {
  const store = db();
  const batch = store.claimInbox(id);
  store.claimJob(id, "m19-reuse", 60_000, store.task(id)!.cwd);
  let failure: string | null = null;
  try {
    await wake(id, batch);
  } catch (err) {
    failure = (err as Error).message;
  }
  store.finishInbox((batch as { id: number }[]).map((event) => event.id));
  return { failure, task: store.task(id)!, runs: store.runs(id) };
}

async function turn(id: string, role: Task["role"], say: string, mode: string) {
  const cwd = join(root, `work-${id}`);
  mkdirSync(cwd, { recursive: true });
  db().putTask(taskFor(id, role, cwd));
  process.env.M19_PI_CASE = mode;
  intake(say, { taskId: id }, me);
  return runTurn(id, say);
}

/** A second message on the same task: the retry path a person would take after a failure. */
async function retry(id: string, say: string, mode: string) {
  process.env.M19_PI_CASE = mode;
  intake(say, { taskId: id }, me);
  return runTurn(id, say);
}

// ------------------------------------------------------------------------------------------------
// The next turn must not read the fragment as the last result.
// ------------------------------------------------------------------------------------------------
test("a later continue turn is given the failure, never the fragment", async () => {
  const first = await turn("t_reuse", "explore", "请写一段说明。", "tag");
  expect(first.task.status).toBe("failed");
  expect(first.runs[0]!.outcome).toBe("stream-broken");

  // The worker may only write inside its own workspace, and a read-only run may only write its
  // verdict directory there; the prompt dump goes to the same place the harness files its verdict.
  const dump = join(root, "work-t_reuse", ".vicbot", "second-prompt.txt");
  process.env.M19_PI_DUMP = dump;
  // The task rests as `failed`; a retry puts it back in the queue (the state a resume leaves), which is
  // what makes a later turn read `lastWorkRun(...).final` at all.
  // A `continue` turn is the state in which the prompt carries the previous answer ("## Last answer"),
  // and the loop itself enqueues one after a block or a rework. This is the reachable shape.
  expect(db().transition("t_reuse", ["failed"], "queued", {}, "retry after the stream failed")).toBeTruthy();
  db().enqueue("t_reuse", "continue", { nudge: "retry after the stream failed" });
  process.env.M19_PI_CASE = "clean";
  const second = await runTurn("t_reuse", "再试一次");
  expect(second.failure).toBeNull();
  expect(second.task.status).toBe("done");
  const prompt = existsSync(dump) ? readFileSync(dump, "utf8") : "";
  expect(prompt.length).toBeGreaterThan(0);
  // A failed task's `task.result` is the failure notice, and `lastResult` prefers it: the fragment is
  // shadowed on this path today (measured, not assumed). The fragment must still not appear — the
  // write side below is what guarantees it for the shapes where `task.result` is empty (a synthesis
  // that broke and hands the task to review without settling it).
  expect(prompt).toContain("stream ended without an exit");
  expect(prompt).not.toContain("FRAGMENT");
});

// ------------------------------------------------------------------------------------------------
// The write side: no reusable final, but the cost, the receipts and the diagnostic survive.
// ------------------------------------------------------------------------------------------------
test("a broken run keeps its cost, its tool actions and a diagnostic, and stores no reusable final", async () => {
  process.env.M19_PI_TOOL = "1";
  const { task, runs } = await turn("t_final", "explore", "请写一段说明。", "tag");
  const run = runs[0]!;
  expect(run.outcome).toBe("stream-broken");
  expect(run.final).toBeNull();
  // What the run actually did is kept: a completed tool call, the reported dollars, the counters.
  expect(run.toolCalls).toBe(1);
  expect(run.usage.cost).toBeCloseTo(0.1, 6);
  expect(task.used.cost).toBeCloseTo(0.1, 6);
  expect(db().events(task.id).filter((stored) => stored.event.kind === "tool")).toHaveLength(2);
  // The task ledger identifies the interrupted run without copying unfinished research text.
  const diagnostic = db().ledgerRows(task.id, 40).find((row) => row.action === "run.stream-failed");
  expect(diagnostic).toBeTruthy();
  expect(diagnostic!.runId).toBe(run.id);
  expect(Object.keys(diagnostic!.detail)).toEqual(["chars"]);
  expect(JSON.stringify(diagnostic)).not.toContain("FRAGMENT");
  expect(Number(diagnostic!.detail.chars)).toBeGreaterThan(0);
});

test("a clean run still stores its final, so the next turn can reuse it", async () => {
  const first = await turn("t_clean", "explore", "请写一段说明。", "clean");
  expect(first.task.status).toBe("done");
  expect(first.runs[0]!.final).toContain("CLEAN");

  const dump = join(root, "work-t_clean", ".vicbot", "clean-second-prompt.txt");
  process.env.M19_PI_DUMP = dump;
  await retry("t_clean", "接着上面的，再补充一句。", "clean");
  const prompt = existsSync(dump) ? readFileSync(dump, "utf8") : "";
  expect(prompt).toContain("CLEAN");
});

// ------------------------------------------------------------------------------------------------
// The plan receipt must keep the actions and drop the fragment (old rows included).
// ------------------------------------------------------------------------------------------------
function planParent(): Task {
  return createTask({
    goal: "Produce one integrated answer",
    route: "explore",
    effort: "standard",
    shape: "orchestrated",
    cwd: mkdtempSync(join(root, "plan-")),
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "edited",
    meta: {},
  });
}

test("an interrupted run's receipt keeps its completed actions and drops its fragment", () => {
  const parent = planParent();
  const parts: PlanItem[] = [{ key: "submit", goal: "Submit the form.", route: "operate", effort: "quick", dependsOn: [], artifacts: [] }];
  expect(createChildren(parent, parts)).toBeNull();
  const action = db().children(parent.id)[0]!;
  settle(action.id, "failed", "the harness stream ended without an exit");
  const run: Run = {
    id: "r_receipt_broken",
    taskId: action.id,
    harness: "pi",
    sessionId: null,
    purpose: "work",
    effort: "quick",
    trust: "workspace",
    status: "ended",
    outcome: "stream-broken",
    initiator: "person",
    toolCalls: 1,
    usage: { input: 10, output: 5, cacheRead: 0, cost: 0.1 },
    templateRole: "explore",
    templateVersion: 1,
    templateHash: "receipt",
    promptKind: "bundle",
    verdict: null,
    verdictSource: null,
    final: "半截答案 <verdict>{\"decision\":\"pass\"}</verdict>",
    startedAt: Date.now(),
    endedAt: Date.now(),
  };
  db().putRun(run);
  db().event(action.id, run.id, { kind: "tool", id: "b1", name: "browser.click", phase: "end", input: "button.submit", ok: true });
  db().event(action.id, run.id, { kind: "source", url: "https://example.org/confirmed", title: "Confirmed" });
  message(parent.id, "Add a timestamp to the package.", "push", me);

  expect(schedulePlanAmendmentReplan(db().task(parent.id)!).action).toBe("scheduled");
  const evidence = String(db().inbox(parent.id).find((event) => event.kind === "start")!.payload.evidence);
  expect(evidence).toContain("## Prior action receipts");
  expect(evidence).toContain("browser.click");
  expect(evidence).toContain("source observations: 1");
  expect(evidence).not.toContain("半截答案");
});

// ------------------------------------------------------------------------------------------------
// Re-checks: a leftover verdict file is not reused by the next turn; triage and verify refuse a break.
// ------------------------------------------------------------------------------------------------
test("a verdict file left by a broken run is cleared before the next turn", async () => {
  const first = await turn("t_stale", "explore", "写报告并给出结论。", "verdictfile");
  expect(first.task.status).toBe("failed");
  const cwd = db().task("t_stale")!.cwd;
  expect(existsSync(join(cwd, ".vicbot", "verdict.json"))).toBe(true);

  const second = await retry("t_stale", "继续。", "plain");
  const run = second.runs.at(-1)!;
  expect(run.verdictSource).not.toBe("file");
});

test("readVerdict trusts any file written after the run started (a shared folder is not distinguished)", () => {
  // Read-only probe of the window the loop clears and reads in: the file is trusted by time alone.
  const cwd = mkdtempSync(join(root, "shared-"));
  const since = Date.now();
  mkdirSync(join(cwd, ".vicbot"), { recursive: true });
  writeFileSync(join(cwd, ".vicbot", "verdict.json"), JSON.stringify({ decision: "pass", reason: "written by someone else" }));
  const read = readVerdict(cwd, since, null);
  expect(read.source).toBe("file");
  expect(read.verdict?.decision).toBe("pass");
});

test("a triage stream break neither dispatches nor passes", async () => {
  const { task, runs } = await turn("t_triage", "triage", "帮我看看这个", "tag");
  expect(task.status).toBe("failed");
  expect(runs.map((run) => run.outcome)).toEqual(["stream-broken"]);
  // No dispatch: the turn created no task and no plan part.
  const total = db().db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number };
  expect(total.n).toBe(1);
  expect(db().children(task.id)).toHaveLength(0);
});

test("a verify stream break is blocked, not passed", async () => {
  const task = taskFor("t_verify", "explore", join(root, "work-verify"));
  db().putTask({ ...task, status: "verifying" });
  const attempt = authorise(task);
  process.env.M19_PI_CASE = "tag";
  const outcome = await review(db().task(task.id)!, { id: "review", kind: "judge", rubric: "check it" }, "the answer", attempt);
  expect(outcome.ok).toBe(false);
  expect(outcome.blocked).toBe(true);
  expect(outcome.detail).toContain("stream ended without an exit");
});
