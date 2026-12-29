import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOUNDS } from "../src/config";
import { execute } from "../src/engine/execute";
import { review, wake } from "../src/engine/loop";
import { policyFor } from "../src/engine/policy";
import { admitRun, resetAdmissionState } from "../src/engine/spend";
import { intake } from "../src/engine/tasks";
import { settleOrphans } from "../src/wake/worker";
import { parseManifest } from "../src/harness/manifest";
import type { Installed } from "../src/harness/registry";
import { loadHarnesses } from "../src/harness/registry";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Run, Task, VEvent } from "../src/types";
import { dailyCapState } from "../src/usage";
import { authorise } from "./authorisation";
import { ensureMemory } from "../src/wake/memory";

/**
 * The basis of `costUnconfirmed`: the executor's own observation of the stream.
 *
 * It is not the price (a report at or above the reserve is still unproven), not the absence of text
 * (`final` is null for a run that said nothing and exited cleanly), and not the stop reason (a cost
 * ceiling is a business reason; a stream that never exited is a fact about the money). The cases here
 * pin each of those pairs, including the clean-exit cost stop that must stay `recorded`.
 */

const ORIGINAL_PATH = process.env.PATH;
const ORIGINAL_HARNESSES = process.env.VICBOT_HARNESSES;
const ORIGINAL_PI_DRIVER = process.env.VICBOT_PI_DRIVER;
let root = "";

const fakePi = `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("pi-fake 9.9"); process.exit(0); }
const mode = process.env.M19_PI_MODE ?? "eqbreak";
const cost = Number(process.env.M19_PI_COST ?? "0.5");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
out({ type: "session", id: "s" + Date.now() });
const text = mode === "notext" ? [] : [{ type: "text", text: "答案 <verdict>{\\"decision\\":\\"pass\\",\\"reason\\":\\"fake\\"}</verdict>" }];
if (mode !== "notext") out({ type: "message_end", message: { role: "assistant", content: text, usage: { input: 10, output: 5, cost: { total: cost } } } });
if (mode === "eqbreak" || mode === "partial") out({ type: "message_end", message: { role: "assistant", content: 42 } });
await Bun.sleep(120);
process.exit(0);
`;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vicbot-m19-basis-"));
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
  process.env.VICBOT_DAILY_CAP = "5";
  delete process.env.M19_PI_MODE;
  delete process.env.M19_PI_COST;
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
  resetAdmissionState();
  await loadHarnesses();
});

afterEach(async () => {
  delete process.env.VICBOT_DAILY_CAP;
  delete process.env.M19_PI_MODE;
  delete process.env.M19_PI_COST;
  resetAdmissionState();
  process.env.VICBOT_HARNESSES = ORIGINAL_HARNESSES ?? "null";
  await loadHarnesses();
  process.env.VICBOT_HARNESSES = "pi";
});

function taskFor(id: string, cwd: string, over: Partial<Task> = {}): Task {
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
    role: "explore",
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
    ...over,
  } as Task;
}

async function turn(id: string, mode: string, cost?: string, over: Partial<Task> = {}) {
  const cwd = join(root, `work-${id}`);
  mkdirSync(cwd, { recursive: true });
  db().putTask(taskFor(id, cwd, over));
  process.env.M19_PI_MODE = mode;
  if (cost !== undefined) process.env.M19_PI_COST = cost;
  intake("请写一段说明。", { taskId: id }, { device: "m19-basis", scope: "full" });
  const batch = db().claimInbox(id);
  db().claimJob(id, "m19-basis", 60_000, cwd);
  let failure: string | null = null;
  try {
    await wake(id, batch);
  } catch (err) {
    failure = (err as Error).message;
  }
  db().finishInbox((batch as { id: number }[]).map((event) => event.id));
  return { failure, task: db().task(id)!, runs: db().runs(id) };
}

function money() {
  const cap = dailyCapState();
  return { recorded: cap.recordedUsd, held: cap.heldUsd, reserved: cap.reservedUsd, remaining: cap.remainingUsd, unknown: cap.costUnknownRuns };
}

/** The executor's own break event: the branch that sets `streamBroken` writes it. */
function broke(taskId: string): boolean {
  return db()
    .events(taskId)
    .some((stored) => String((stored.event as { text?: string }).text ?? "").startsWith("harness stream failed"));
}

// ------------------------------------------------------------------------------------------------
// The reserve boundary: equal to it, and above it.
// ------------------------------------------------------------------------------------------------
test("a report equal to the reserve with a broken tail is held, not recorded", async () => {
  const { task, runs } = await turn("t_eq_break", "eqbreak", "0.5");
  const run = runs[0]!;
  expect(broke(task.id)).toBe(true);
  expect(run.costUnconfirmed).toBe(true);
  expect(run.usage.cost).toBeCloseTo(0.5, 6);
  expect(run.reservedCostUsd).toBeCloseTo(0.5, 6);
  expect(money()).toMatchObject({ recorded: 0, held: 0.5, reserved: 0, remaining: 4.5, unknown: 1 });
});

test("a report equal to the reserve with a clean exit is recorded", async () => {
  const { task, runs } = await turn("t_eq_clean", "eqclean", "0.5");
  const run = runs[0]!;
  expect(broke(task.id)).toBe(false);
  expect(run.costUnconfirmed).toBe(false);
  expect(run.outcome).toBe("pass");
  expect(money()).toMatchObject({ recorded: 0.5, held: 0, reserved: 0, remaining: 4.5, unknown: 0 });
});

test("a report above the reserve that exits cleanly stays recorded with its `cost` stop reason", async () => {
  const { task, runs } = await turn("t_over_clean", "overclean", "0.75");
  const run = runs[0]!;
  expect(broke(task.id)).toBe(false);
  expect(run.outcome).toBe("cost");
  expect(run.costUnconfirmed).toBe(false);
  expect(run.usage.cost).toBeCloseTo(0.75, 6);
  expect(money()).toMatchObject({ recorded: 0.75, held: 0, reserved: 0, remaining: 4.25, unknown: 0 });
});

// ------------------------------------------------------------------------------------------------
// `final` is not the signal: a run that said nothing and exited is not a broken stream.
// ------------------------------------------------------------------------------------------------
test("a run with no text that exited cleanly is not marked as broken", async () => {
  const { task, runs } = await turn("t_notext", "notext", "0");
  expect(runs.length).toBeGreaterThan(0);
  for (const run of runs) {
    expect(run.final).toBeNull();
    expect(run.costUnconfirmed).toBe(false);
  }
  expect(broke(task.id)).toBe(false);
  // Nothing was reported, so the day still holds each admitted ceiling — but for "unknown", not "broken".
  expect(money()).toMatchObject({ recorded: 0, held: 0.5 * runs.length, reserved: 0 });
});

// ------------------------------------------------------------------------------------------------
// The source of the flag is the executor's observation, not the text.
// ------------------------------------------------------------------------------------------------
test("the flag follows the executor's stream observation, not the text it produced", async () => {
  const store = db();
  const manifest = parseManifest({ id: "m19-basis", name: "basis", protocol: "1.3", entry: { kind: "stdio", cmd: ["true"] }, probe: [], routes: ["explore"], roles: ["worker", "verify"] });
  const runOnce = async (id: string, silentEnd: boolean) => {
    const task = { ...taskFor(id, join(root, `work-${id}`)), status: "working" } as Task;
    mkdirSync(task.cwd, { recursive: true });
    store.putTask(task);
    const installed: Installed = {
      manifest,
      adapter: {
        manifest,
        spawn: () => ({
          events: (async function* () {
            yield { kind: "session", id: "s", state: "live" } as VEvent;
            yield { kind: "text", text: "text that IS present" } as VEvent;
            if (!silentEnd) yield { kind: "exit", code: 0 } as VEvent;
          })(),
          sessionId: () => null,
          kill: () => {},
        }),
      },
      available: true,
      version: "fixture",
      problem: null,
    };
    const reserve = { ...BOUNDS.quick };
    const policy = policyFor("quick", "read", reserve);
    const run = {
      id: `r_${id}`,
      taskId: task.id,
      harness: "m19-basis",
      sessionId: null,
      purpose: "work" as const,
      effort: "quick" as const,
      trust: "read" as const,
      status: "running" as const,
      outcome: null,
      initiator: "engine",
      toolCalls: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
      usageReported: false,
      usageEvents: 0,
      usageIssues: [],
      usageCostReported: false,
      reservedCostUsd: reserve.cost,
      harnessStarted: true,
      templateRole: "explore",
      templateVersion: 1,
      templateHash: "x",
      promptKind: "bundle" as const,
      verdict: null,
      verdictSource: null,
      final: null,
      startedAt: Date.now(),
      endedAt: null,
      attemptId: authorise(task),
    };
    const session = store.putSession({ id: `s_${id}`, taskId: task.id, harness: "m19-basis", nativeId: null, cwd: task.cwd, state: "live", lostReason: null, createdAt: Date.now(), usedAt: Date.now() });
    return execute(task, installed, run as Run, { runId: run.id, cwd: task.cwd, system: null, prompt: "go", policy, resume: null, sessionDir: join(root, `sessions-${id}`) }, policy, session);
  };

  const exited = await runOnce("t_exited", false);
  const brokeStream = await runOnce("t_broke", true);
  // Both produced text, so `final` looks the same; only the exit event differs.
  expect(exited.final).toContain("text that IS present");
  expect(brokeStream.final).toContain("text that IS present");
  expect(exited.streamBroken).toBe(false);
  expect(brokeStream.streamBroken).toBe(true);
});

// ------------------------------------------------------------------------------------------------
// Verify, and a restart comparison.
// ------------------------------------------------------------------------------------------------
test("a verify that exits cleanly is recorded; a broken one is held", async () => {
  const runVerify = async (taskId: string, mode: string, cost: string) => {
    const task = { ...taskFor(taskId, join(root, `work-${taskId}`)), status: "verifying" } as Task;
    mkdirSync(task.cwd, { recursive: true });
    db().putTask(task);
    const attempt = authorise(task);
    process.env.M19_PI_MODE = mode;
    process.env.M19_PI_COST = cost;
    const outcome = await review(db().task(task.id)!, { id: "review", kind: "judge", rubric: "check it" }, "the answer", attempt);
    return { outcome, run: db().runs(task.id).find((row) => row.purpose === "verify")! };
  };

  const clean = await runVerify("t_verify_clean", "eqclean", "0.1");
  expect(clean.outcome.ok).toBe(true);
  expect(clean.run.costUnconfirmed).toBe(false);
  expect(clean.run.usage.cost).toBeCloseTo(0.1, 6);
  expect(money().recorded).toBeCloseTo(0.1, 6);

  const broken = await runVerify("t_verify_broken", "eqbreak", "0.1");
  expect(broken.outcome.ok).toBe(false);
  expect(broken.outcome.blocked).toBe(true);
  expect(broken.run.costUnconfirmed).toBe(true);
  expect(broken.run.usage.cost).toBeCloseTo(0.1, 6);
  // The clean review's 0.1 stays recorded; the broken one is held at its own ceiling.
  const cap = money();
  expect(cap.recorded).toBeCloseTo(0.1, 6);
  expect(cap.held).toBeCloseTo(broken.run.reservedCostUsd ?? 0, 6);
});

test("a restart keeps the hold of a broken run and the recording of a clean one", async () => {
  const dir = mkdtempSync(join(root, "db-restart-"));
  const store = new Store(join(dir, "vicbot.db"));
  useStore(store);
  seedTemplates();
  resetAdmissionState();
  const mk = (id: string, mode: string, cost: string) => {
    const cwd = join(root, `work-${id}`);
    mkdirSync(cwd, { recursive: true });
    store.putTask(taskFor(id, cwd));
    process.env.M19_PI_MODE = mode;
    process.env.M19_PI_COST = cost;
    intake("请写一段说明。", { taskId: id }, { device: "m19-basis", scope: "full" });
    return { cwd };
  };
  const runOne = async (id: string, mode: string, cost: string) => {
    const { cwd } = mk(id, mode, cost);
    const batch = store.claimInbox(id);
    store.claimJob(id, "m19-basis", 60_000, cwd);
    await wake(id, batch);
    store.finishInbox((batch as { id: number }[]).map((event) => event.id));
  };
  await runOne("t_broken", "eqbreak", "0.2");
  await runOne("t_clean", "eqclean", "0.1");
  const usedBroken = store.task("t_broken")!.used;
  const usedClean = store.task("t_clean")!.used;
  expect(store.runs("t_broken")[0]!.costUnconfirmed).toBe(true);
  expect(store.runs("t_clean")[0]!.costUnconfirmed).toBe(false);
  store.close();

  resetAdmissionState();
  const reopened = new Store(join(dir, "vicbot.db"));
  useStore(reopened);
  settleOrphans();
  expect(reopened.task("t_broken")!.used).toEqual(usedBroken);
  expect(reopened.task("t_clean")!.used).toEqual(usedClean);
  const cap = dailyCapState();
  expect(cap.recordedUsd).toBeCloseTo(0.1, 6);
  expect(cap.heldUsd).toBeCloseTo(0.5, 6);
  expect(cap.reservedUsd).toBe(0);
  expect(cap.costUnknownRuns).toBe(1);
});

test("a held run at the reserve's exact size leaves the day's remaining unchanged either way", async () => {
  // Same total, different bucket: max(0.5, 0.5) = 0.5 whether held or recorded. The flag decides only how
  // the day describes it, and the amount is not "extra" spending.
  await turn("t_same", "eqbreak", "0.5");
  const cap = money();
  expect(cap.held + cap.recorded).toBeCloseTo(0.5, 6);
  expect(cap.held).toBeCloseTo(0.5, 6);
  const second = taskFor("t_same_next", join(root, "work-same-next"));
  db().putTask(second);
  const admission = admitRun(second, "quick", { owner: second.id });
  expect(admission.reserve?.cost).toBeCloseTo(0.5, 6);
  admission.release();
});
