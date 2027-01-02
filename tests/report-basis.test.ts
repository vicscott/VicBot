import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask } from "../src/engine/create";
import { handoffSheet } from "../src/engine/handoff-sheet";
import { report as hostReport } from "../src/engine/host";
import { buildReportBasis, classifyHostReport, validateReportBasis } from "../src/engine/report-basis";
import { buildWorkSummaryReport, workSummaryMarkdown } from "../src/engine/work-summary";
import { db, Store, useStore } from "../src/store";
import type { Task } from "../src/types";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-report-basis-"));
  process.env.VICBOT_WORK_DIR = join(dir, "work");
  useStore(new Store(":memory:"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.VICBOT_WORK_DIR;
});

function task(over: Partial<Task> = {}): Task {
  const created = createTask({
    goal: "write the paired report and keep the input untouched",
    title: "paired report",
    route: "build",
    effort: "quick",
    cwd: dir,
    contract: {
      acceptance: [{ id: "table", kind: "file", path: "out.csv" }],
      constraints: ["do not edit the input"],
      artifacts: ["out.csv"],
    },
    contractTier: "edited",
    meta: {
      hostBrief: JSON.stringify({
        goal: "write the paired report and keep the input untouched",
        requirements: ["report the paired rows", "keep the source table intact"],
        assumptions: ["the donor column is stable"],
        constraints: ["do not edit the input"],
        questions: [],
        deliverables: ["out.csv"],
        acceptance: ["table"],
      }),
    },
  });
  return over.status || over.result || over.meta ? db().patchTask(created.id, over)! : created;
}

describe("source-bound requirements, assumptions and constraints", () => {
  test("every requirement and assumption is bound to the brief revision and its source", () => {
    writeFileSync(join(dir, "out.csv"), "donor,delta\nD1,20\n");
    const t = task();
    db().addCheck({
      taskId: t.id,
      runId: null,
      checkId: "table",
      kind: "file",
      ok: true,
      detail: "out.csv has the requested rows",
      attempt: 1,
      receipt: { path: "out.csv", exists: true, sha256: "a".repeat(64), bytes: 20 },
    });
    const basis = buildReportBasis(db().task(t.id)!);
    expect(basis.revision).toBe(1);
    expect(basis.sourceDigest).toHaveLength(12);
    expect(basis.requirements.map((item) => item.kind)).toContain("brief");
    expect(basis.requirements.map((item) => item.kind)).toContain("artifact");
    expect(basis.requirements.map((item) => item.kind)).toContain("acceptance");
    expect(basis.requirements.every((item) => item.source.revision === basis.revision)).toBe(true);
    expect(basis.requirements.find((item) => item.kind === "acceptance")?.source.ref).toContain(`contract:${t.id}@v1`);
    expect(basis.assumptions).toMatchObject([{ text: "the donor column is stable", state: "unverified", source: { kind: "brief", revision: 1 } }]);
    expect(basis.constraints.map((item) => item.text)).toEqual(["do not edit the input"]);
    expect(basis.constraints[0]?.source.kind).toBe("contract");
    expect(basis.evidence.some((item) => item.source.kind === "check" && item.strength === "observed")).toBe(true);
    expect(basis.evidence.some((item) => item.source.kind === "file" && item.source.digest?.length === 64)).toBe(true);
  });

  test("a later brief revision is a new basis, not an edit of the earlier one", () => {
    const t = task();
    const first = buildReportBasis(task());
    const current = db().task(t.id)!;
    db().patchTask(t.id, {
      meta: {
        ...current.meta,
        hostBrief: JSON.stringify({
          goal: "write the paired report and keep the input untouched",
          requirements: ["report the paired rows", "also name the excluded donor"],
          assumptions: ["the donor column is stable", "the source table is current"],
          constraints: [],
          questions: [],
          deliverables: ["out.csv"],
          acceptance: ["table"],
        }),
      },
    });
    const second = buildReportBasis(db().task(t.id)!);
    expect(second.revision).toBe(2);
    expect(second.sourceDigest).not.toBe(first.sourceDigest);
    expect(second.assumptions).toHaveLength(2);
    expect(second.requirements.every((item) => item.source.revision === 2)).toBe(true);
  });

  test("validation rejects a forged edit, a mismatched source revision, duplicate ids and unknown fields", () => {
    const basis = buildReportBasis(task());
    expect(validateReportBasis(basis, basis.taskId)?.digest).toBe(basis.digest);
    expect(validateReportBasis({ ...basis, goal: "a different goal" }, basis.taskId)).toBeNull();
    expect(validateReportBasis({ ...basis, forged: true }, basis.taskId)).toBeNull();
    expect(validateReportBasis(basis, "another-task")).toBeNull();
    // A recomputed digest cannot attach a different brief body to a stored revision.
    expect(validateReportBasis({ ...basis, revision: 1, sourceDigest: "f".repeat(12) }, basis.taskId)).toBeNull();
    const requirement = basis.requirements[0]!;
    expect(validateReportBasis({
      ...basis,
      requirements: [{ ...requirement, source: { ...requirement.source, revision: basis.revision + 1 } }],
    }, basis.taskId)).toBeNull();
    expect(validateReportBasis({
      ...basis,
      requirements: [requirement, { ...requirement, text: "another requirement" }],
    }, basis.taskId)).toBeNull();
    expect(validateReportBasis({
      ...basis,
      requirements: [{ ...requirement, source: { ...requirement.source, kind: "result" } }],
    }, basis.taskId)).toBeNull();
  });
});

describe("Host report classification and evidence", () => {
  test("missing input, execution failure and blocked verification are distinct", () => {
    expect(classifyHostReport(task({ status: "waiting_input", statusReason: "which cohort should be used?" })).outcome).toBe("missing_input");
    expect(classifyHostReport(task({ status: "blocked", statusReason: "the task's budget is used up" })).outcome).toBe("missing_input");
    expect(classifyHostReport(task({ status: "blocked", statusReason: "no authorisation to write out.csv" })).outcome).toBe("missing_input");
    expect(classifyHostReport(task({ status: "failed", statusReason: "the harness stream ended without an exit (code 1)" })).outcome).toBe("execution_failed");

    const blocked = task({ status: "blocked", statusReason: "declared artifact(s) are missing: out.csv" });
    expect(classifyHostReport(blocked).outcome).toBe("execution_failed");

    const verified = task({ status: "blocked", statusReason: "review could not run", result: "candidate table" });
    db().addCheck({
      taskId: verified.id,
      runId: null,
      checkId: "table",
      kind: "file",
      ok: false,
      detail: "out.csv does not exist",
      attempt: 1,
      receipt: { path: "out.csv", exists: false, sha256: null, bytes: null },
    });
    const result = classifyHostReport(db().task(verified.id)!);
    expect(result.outcome).toBe("verification_blocked");
    expect(result.evidence.some((item) => item.kind === "check")).toBe(true);
  });

  test("a technical wait alone is not a request for input", () => {
    const root = task();
    const contract = { ...root.contract, artifacts: [] };
    for (const statusReason of ["waiting for service", "awaiting capacity", "等待服务恢复", null]) {
      const paused = db().patchTask(root.id, { status: "blocked", statusReason, contract })!;
      expect(classifyHostReport(paused)).toMatchObject({ outcome: "paused", missingInputs: [] });
    }
    expect(handoffSheet(root.id)!.markdown).toContain("已暂停");
    for (const statusReason of ["Requirement extraction unavailable (provider-failed).", "Requirement extraction unavailable (invalid-output).", "timeout", "执行超时", "budget: the run reached its 3 min ceiling"]) {
      const blocked = db().patchTask(root.id, { status: "blocked", statusReason })!;
      expect(classifyHostReport(blocked)).toMatchObject({ outcome: "execution_failed", missingInputs: [] });
    }
    for (const code of ["budget", "authorization", "cancelled"]) {
      const paused = db().patchTask(root.id, { status: "blocked", statusReason: `Requirement extraction unavailable (${code}).` })!;
      expect(classifyHostReport(paused)).toMatchObject({ outcome: "paused", missingInputs: [] });
    }
  });

  test("explicit questions and input states still request a decision", () => {
    const root = task();
    for (const statusReason of ["Which timeout should I use?", "请提供超时参数？", "Missing input: cohort", "缺少输入表格"]) {
      const blocked = db().patchTask(root.id, { status: "blocked", statusReason })!;
      expect(classifyHostReport(blocked)).toMatchObject({ outcome: "missing_input", missingInputs: [statusReason] });
    }
    for (const status of ["waiting_input", "waiting_approval", "needs_route"] as const) {
      const waiting = db().patchTask(root.id, { status, statusReason: "等待选择队列" })!;
      expect(classifyHostReport(waiting)).toMatchObject({ outcome: "missing_input", missingInputs: ["等待选择队列"] });
    }
  });

  test("a failed check with a candidate is verification blocked; a failed run without a candidate is execution failure", () => {
    const t = task({ status: "failed", statusReason: "table check failed", result: "candidate" });
    db().addCheck({
      taskId: t.id,
      runId: null,
      checkId: "table",
      kind: "file",
      ok: false,
      detail: "two rows are missing",
      attempt: 1,
      receipt: { path: "out.csv", exists: false, sha256: null, bytes: null },
    });
    expect(classifyHostReport(db().task(t.id)!).outcome).toBe("verification_blocked");
    expect(classifyHostReport(db().task(t.id)!).evidence.map((item) => item.kind)).toContain("check");
  });
});

describe("integration with the summary and handoff APIs", () => {
  test("the summary carries the basis, outcome and validated plugin receipts", () => {
    writeFileSync(join(dir, "out.csv"), "donor,delta\nD1,20\n");
    const t = task({ status: "blocked", statusReason: "review could not run", result: "candidate table" });
    db().addCheck({
      taskId: t.id,
      runId: null,
      checkId: "table",
      kind: "file",
      ok: false,
      detail: "the candidate has one row, expected two",
      attempt: 1,
      receipt: { path: "out.csv", exists: true, sha256: "b".repeat(64), bytes: 20 },
    });
    const receipt = {
      status: "partial" as const,
      artifacts: ["out.csv"],
      evidence: ["one row was written"],
      checks: [{ id: "table", ok: false, detail: "one row is missing" }],
      missingInputs: [],
      warnings: ["the second donor was skipped"],
    };
    const forged = { ...receipt, status: "success" as const };
    const { summary, report } = buildWorkSummaryReport(db().task(t.id)!, { pluginResults: [receipt, forged] });
    expect(report.basis.revision).toBe(1);
    expect(report.outcome.outcome).toBe("verification_blocked");
    expect(report.pluginResults).toHaveLength(1);
    expect(report.pluginResults[0]?.status).toBe("partial");
    expect(report.rejectedPluginResults).toBe(1);
    expect(summary.unresolved.some((item) => item.ref === "report:verification_blocked")).toBe(true);
    const text = workSummaryMarkdown(summary, report);
    expect(text).toContain("报告分类");
    expect(text).toContain("verification_blocked");
    expect(text).toContain("插件回执");
    expect(text).toContain("1 receipt(s) were rejected");
  });

  test("a handoff sheet reports the same classification and source-bound basis", () => {
    writeFileSync(join(dir, "out.csv"), "donor,delta\nD1,20\n");
    const t = task({ status: "blocked", statusReason: "review could not run", result: "candidate table" });
    const sheet = handoffSheet(t.id)!;
    expect(sheet.report.outcome.outcome).toBe("verification_blocked");
    expect(sheet.report.basis.requirements.length).toBeGreaterThan(0);
    expect(sheet.markdown).toContain("报告分类");
    expect(sheet.markdown).toContain("要求与说明版本");
    expect(sheet.markdown).toContain("证据与出处");
  });

  test("the real Host report says why the task stopped", () => {
    const failed = task({ status: "failed", statusReason: "the harness stream ended without an exit (code 1)" });
    hostReport(db().task(failed.id)!);
    const failedRow = db().threadFor([failed.id], 10).at(-1)!;
    expect(failedRow.text).toContain("Failed:");
    expect(failedRow.text).toContain("Execution failed");

    const blocked = task({ status: "blocked", statusReason: "review could not run" });
    hostReport(db().task(blocked.id)!);
    const blockedRow = db().threadFor([blocked.id], 10).at(-1)!;
    expect(blockedRow.text).toContain("Verification blocked");

    const input = task({ status: "blocked", statusReason: "which cohort should be used?" });
    hostReport(db().task(input.id)!);
    const inputRow = db().threadFor([input.id], 10).at(-1)!;
    expect(inputRow.text).toContain("Missing input");
    expect(inputRow.text).toContain("which cohort should be used?");

    const chinese = task({ status: "blocked", statusReason: "应使用哪个队列？", meta: { semanticLanguage: "zh" } });
    hostReport(chinese);
    expect(db().threadFor([chinese.id], 10).at(-1)!.text).toContain("缺少输入: 应使用哪个队列？");
  });
});
