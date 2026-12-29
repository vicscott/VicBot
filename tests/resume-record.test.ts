import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { delegate, revokeDelegation } from "../src/context/delegation";
import { createTask } from "../src/engine/create";
import { buildResumeRecord, resumeRecordForRun } from "../src/engine/resume-record";
import { publishRevision } from "../src/workspace/revisions";
import { workspaceForRun } from "../src/workspace";
import { Store, db, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";

const SAVED = {
  HOME: process.env.HOME,
  VICBOT_HOME: process.env.VICBOT_HOME,
  VICBOT_MEMORY_DIR: process.env.VICBOT_MEMORY_DIR,
  VICBOT_WORK_DIR: process.env.VICBOT_WORK_DIR,
  VICBOT_WORKSPACE_DIR: process.env.VICBOT_WORKSPACE_DIR,
};
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-resume-record-"));
  process.env.HOME = dir;
  process.env.VICBOT_HOME = join(dir, "app");
  process.env.VICBOT_MEMORY_DIR = join(dir, "memory");
  process.env.VICBOT_WORK_DIR = join(dir, "work");
  process.env.VICBOT_WORKSPACE_DIR = join(dir, "workspace");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED) as [keyof typeof SAVED, string | undefined][]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

function task(over: Partial<Parameters<typeof createTask>[0]> = {}) {
  const cwd = mkdtempSync(join(dir, "task-"));
  return createTask({
    goal: "Write the QC report",
    route: "explore",
    effort: "quick",
    cwd,
    contract: {
      acceptance: [{ id: "report", kind: "file", path: "out.md" }],
      constraints: ["keep the input unchanged"],
      artifacts: ["out.md"],
    },
    ...over,
  });
}

test("a recovery record names completed receipts, missing work, source versions, budget and the current grant", () => {
  const t = task();
  writeFileSync(join(t.cwd, "out.md"), "qc report\n");
  db().addCheck({
    taskId: t.id,
    runId: null,
    checkId: "report",
    kind: "file",
    ok: true,
    detail: "out.md exists with 10 bytes",
    attempt: 1,
    receipt: { path: "out.md", exists: true, bytes: 10, sha256: new Bun.CryptoHasher('sha256').update('qc report\n').digest('hex') },
  });
  db().patchTask(t.id, { used: { toolCalls: 4, minutes: 3, cost: 0.25 } });
  const view = workspaceForRun(db().task(t.id)!, "r_previous");
  expect(view.problem).toBeUndefined();

  const record = buildResumeRecord(db().task(t.id)!);
  expect(record.state).toBe("ok");
  expect(record.completed.checks).toMatchObject([{ id: "report", result: "passed" }]);
  expect(record.completed.artifacts).toMatchObject([{ path: "out.md", exists: true }]);
  expect(record.sources.length).toBeGreaterThan(0);
  expect(record.sources.every((source) => source.state === "used")).toBe(true);
  expect(record.missing.artifacts).toEqual([]);
  expect(record.budget.toolCalls).toMatchObject({ used: 4, total: t.budget.toolCalls });
  expect(record.budget.toolCalls.left).toBe(t.budget.toolCalls - 4);
  expect(record.authorization.caps).toContain("read");
  expect(record.authorization.digest).toHaveLength(16);

  const text = resumeRecordForRun(db().task(t.id)!).text;
  expect(text).toContain("## Recovery record");
  expect(text).toContain("Check report passed");
  expect(text).toContain("`out.md` exists");
  expect(text).toContain("task:goal@v1");
  expect(text).toContain("Do not repeat a completed side effect");
  expect(text).toContain("This record grants no new scope or capability");
  expect(resumeRecordForRun(t,true).text).not.toContain('out.md exists with 10 bytes');
  writeFileSync(join(t.cwd,'out.md'),'changed!');
  const changed = buildResumeRecord(t);
  expect(changed.state).toBe('invalidated');
  expect(changed.completed.checks).toEqual([]);
  expect(changed.missing.acceptance.join(' ')).toContain('report');
});

test("a source version superseded after the earlier run is marked invalidated, not current", () => {
  const t = task();
  workspaceForRun(t, "r_previous");
  const before = buildResumeRecord(db().task(t.id)!);
  expect(before.sources.some((source) => source.ref === "goal")).toBe(true);
  publishRevision({ rootId: t.rootId, domain: "task", ref: "goal", body: "a newer goal body" });

  const record = buildResumeRecord(db().task(t.id)!);
  expect(record.state).toBe("invalidated");
  expect(record.invalidation.join(" ")).toContain("reread the current version");
  const text = resumeRecordForRun(db().task(t.id)!).text;
  expect(text).toContain("### Invalidated material");
  expect(text).toContain("is stale");
  expect(text).toContain("Do not use the older version as if it were current");
});

test("a revoked delegation is absent from the record the next executor receives", () => {
  const t = task();
  const loan = delegate({ from: "person", to: t, caps: ["write"], workspace: t.cwd, by: "person" });
  expect(loan.ok).toBe(true);
  const before = buildResumeRecord(db().task(t.id)!);
  expect(before.authorization.loans).toContain("lent write");
  if (loan.ok) revokeDelegation(loan.delegation.id, "the person withdrew the loan");
  const after = buildResumeRecord(db().task(t.id)!);
  expect(after.authorization.loans).not.toContain("lent write");
  expect(after.authorization.caps).not.toContain("write");
});

test("only a recovery bundle carries the record", () => {
  const t = task();
  writeFileSync(join(t.cwd, "out.md"), "qc report\n");
  const template = pick("explore");
  const render = (kind: "bundle" | "recovery") => buildBundle({
    task: db().task(t.id)!,
    template,
    kind,
    ask: "continue",
  });
  const fresh = render("bundle");
  expect([fresh.stable, fresh.memory, fresh.task, fresh.volatile, fresh.ask].join("\n")).not.toContain("Recovery record");
  const recovery = render("recovery");
  expect([recovery.stable, recovery.memory, recovery.task, recovery.volatile, recovery.ask].join("\n")).toContain("recovery-record");
  expect([recovery.stable, recovery.memory, recovery.task, recovery.volatile, recovery.ask].join("\n")).toContain("`out.md` exists");
});

test("a resumed delta after a boot recovery carries the record, while an ordinary delta does not", () => {
  const t = task();
  writeFileSync(join(t.cwd, "out.md"), "qc report\n");
  const template = pick("explore");
  const prompt = (extra: { name: string; text: string; source?: string }[]) => {
    const bundle = buildBundle({ task: db().task(t.id)!, template, kind: "delta", ask: "continue", extra });
    return [bundle.stable, bundle.memory, bundle.task, bundle.volatile, bundle.ask].join("\n");
  };
  expect(prompt([{ name: "recover", text: "## Restart\nVicBot restarted while this task was running.", source: "engine" }])).toContain("recovery-record");
  expect(prompt([])).not.toContain("recovery-record");
});
