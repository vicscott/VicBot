import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildResumeRecord } from "../src/engine/resume-record";
import { createTask } from "../src/engine/create";
import { wake } from "../src/engine/loop";
import { resetAdmissionState } from "../src/engine/spend";
import { parseManifest } from "../src/harness/manifest";
import { setHarnesses, type Installed } from "../src/harness/registry";
import * as stdio from "../src/harness/stdio";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { settleOrphans } from "../src/wake/worker";
import { ensureMemory } from "../src/wake/memory";

const SAVED = {
  HOME: process.env.HOME,
  VICBOT_HOME: process.env.VICBOT_HOME,
  VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR,
  VICBOT_WORK_DIR: process.env.VICBOT_WORK_DIR,
  VICBOT_WORKSPACE_DIR: process.env.VICBOT_WORKSPACE_DIR,
  VICBOT_HARNESSES: process.env.VICBOT_HARNESSES,
  VICBOT_ISOLATION: process.env.VICBOT_ISOLATION,
};
let dir: string;
let workRoot: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-switch-"));
  // The confined child treats HOME as protected. Keep the task folder outside it so the test
  // observes the executor switch, not a deliberate sandbox denial of writes under HOME.
  workRoot = mkdtempSync(join(tmpdir(), "vicbot-switch-work-"));
  dbPath = join(dir, "test.sqlite");
  process.env.HOME = dir;
  process.env.VICBOT_HOME = join(dir, "app");
  process.env.VICBOT_MEMORY_DIR = join(dir, "memory");
  process.env.VICBOT_WORK_DIR = join(dir, "work");
  process.env.VICBOT_WORKSPACE_DIR = join(dir, "workspace");
  useStore(new Store(dbPath));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  setHarnesses([]);
  resetAdmissionState();
  for (const [key, value] of Object.entries(SAVED) as [keyof typeof SAVED, string | undefined][]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(workRoot, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

/**
 * A real separate OS process speaking the harness JSON-lines protocol. It is a local test stand-in,
 * not Pi, Codex or DeepSeek and not a model provider; the point is to switch the executor identity
 * and restart the host without pretending an in-process adapter is a real process.
 */
function processHarness(id: string, mode: "first" | "second"): Installed {
  const script = join(import.meta.dir, "fixtures", "switch-executor.ts");
  const manifest = parseManifest({
    id,
    name: `${id} (local process test stand-in, no provider)`,
    protocol: "1.0",
    entry: { kind: "stdio", cmd: [process.execPath, script, id, mode] },
    probe: [],
    routes: ["explore", "build", "operate"],
    roles: ["worker", "verify", "chair", "plan"],
    serves: [],
    capabilities: { effort: ["low", "medium", "high"], sandbox: ["read-only", "workspace-write"], system: "preamble", usage: "per-run" },
    cost: "free",
    test: true,
  });
  return { manifest, adapter: stdio.create(manifest), available: true, version: "local-test", problem: null };
}

async function drain(taskId: string): Promise<void> {
  const events = db().claimInbox(taskId);
  if (!events.length) return;
  await wake(taskId, events);
}

test("a restarted host hands the durable record to a different real local process and does not replay the first side effect", async () => {
  setHarnesses([processHarness("proc-a", "first"), processHarness("proc-b", "second")]);
  const cwd = workRoot;
  const task = createTask({
    goal: "Finish the QC report",
    route: "build",
    effort: "quick",
    cwd,
    role: "build",
    designated: "proc-a",
    trust: "workspace",
    ceiling: "workspace",
    contract: { acceptance: [], constraints: ["keep the input unchanged"], artifacts: ["artifact.txt", "second-summary.txt"] },
  });
  db().enqueue(task.id, "start", {}, `start:${task.id}`);
  await drain(task.id);

  expect(db().task(task.id)?.status).toBe("waiting_input");
  expect(db().task(task.id)?.result).toContain("Drafted the first part");
  expect(readFileSync(join(cwd, "side-effects.log"), "utf8")).toBe("first\n");
  expect(readFileSync(join(cwd, "artifact.txt"), "utf8")).toBe("executor-a result\n");
  // The first executor's work is now a durable receipt, not only a question.
  db().addCheck({
    taskId: task.id,
    runId: null,
    checkId: "report-part",
    kind: "file",
    ok: true,
    detail: "artifact.txt is the first completed part",
    attempt: 1,
    receipt: { path: "artifact.txt", exists: true, bytes: 18, sha256: new Bun.CryptoHasher('sha256').update(readFileSync(join(cwd,'artifact.txt'))).digest('hex') },
  });
  const beforeSwitch = buildResumeRecord(db().task(task.id)!);
  expect(beforeSwitch.sources.length).toBeGreaterThan(0);
  expect(beforeSwitch.sources[0]!.state).toBe("used");

  // A real restart: close this handle, reopen the same database and let boot reconcile the store.
  db().close();
  useStore(new Store(dbPath));
  settleOrphans();
  expect(existsSync(join(cwd, "artifact.txt"))).toBe(true);

  // The person chooses a different executor for the continuation.
  db().patchTask(task.id, { status: "queued", designated: "proc-b" });
  db().enqueue(task.id, "recover", {}, `recover:${task.id}:switch`);
  await drain(task.id);

  const report = JSON.parse(readFileSync(join(cwd, "switch-report.json"), "utf8")) as Record<string, unknown>;
  expect(report).toMatchObject({
    executor: "proc-b",
    mode: "second",
    sawRecoveryRecord: true,
    sawCompleted: true,
    sawArtifact: true,
    sawMissing: true,
    sawBudget: true,
    sawAuthorization: true,
    sawNoRepeat: true,
    sawSourceVersion: true,
    artifactAlreadyExisted: true,
  });
  expect(report.promptChars).toBeNumber();
  expect(readFileSync(join(cwd, "second-summary.txt"), "utf8")).toBe("continued from the durable record\n");
  // The first executor's side effect remains exactly one write, and only one second executor ran.
  expect(readFileSync(join(cwd, "side-effects.log"), "utf8")).toBe("first\n");
  expect(readFileSync(join(cwd, "second-runs.log"), "utf8")).toBe("second\n");
  expect(db().task(task.id)?.status).toBe("done");

  // A repeated recovery event on a finished task does not spawn the second process again.
  db().enqueue(task.id, "recover", {}, `recover:${task.id}:repeat`);
  await drain(task.id);
  expect(readFileSync(join(cwd, "second-runs.log"), "utf8")).toBe("second\n");
  expect(readFileSync(join(cwd, "side-effects.log"), "utf8")).toBe("first\n");
}, 30_000);
