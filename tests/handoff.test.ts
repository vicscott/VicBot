import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handoffSheet } from "../src/engine/handoff-sheet";
import { db, Store, useStore } from "../src/store";
import type { Task } from "../src/types";

beforeEach(() => {
  useStore(new Store(":memory:"));
});

function task(id: string, over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    title: "交付样本 QC",
    goal: "生成 QC 报告并保留输入",
    contract: { acceptance: [], constraints: ["不要改输入"], artifacts: ["out.md"] },
    contractTier: "edited",
    shape: "orchestrated",
    route: "build",
    effort: "standard",
    trust: "workspace",
    ceiling: "workspace",
    mode: "interactive",
    role: "build",
    status: "waiting_child",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["build"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 30, minutes: 20, cost: 2 },
    used: { toolCalls: 2, minutes: 1, cost: 0.01 },
    result: "QC 已完成",
    tokens: 100,
    cacheRead: 0,
    inputTokens: 100,
    cost: 0.01,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

test("a handoff sheet records decisions, checks, artifact hashes and unfinished work", () => {
  const cwd = mkdtempSync(join(tmpdir(), "vicbot-handoff-"));
  writeFileSync(join(cwd, "out.md"), "qc report\n");
  const root = task("t_root", { cwd });
  db().putTask(root);
  db().putTask(task("t_child", { parentId: root.id, rootId: root.id, planKey: "0:qc", title: "QC 分支", status: "queued", cwd }));
  db().ledger({
    taskId: root.id,
    runId: null,
    action: "plan.amend",
    initiator: "person",
    device: "test",
    detail: { text: "把阈值改为 0.01" },
  });
  db().addCheck({
    taskId: root.id,
    runId: null,
    checkId: "qc",
    kind: "file",
    ok: true,
    detail: "out.md ok",
    attempt: 1,
    receipt: { path: "out.md", exists: true, sha256: "a".repeat(64), bytes: 10 },
  });

  const sheet = handoffSheet(root.id)!;
  expect(sheet.status).toBe("waiting_child");
  expect(sheet.decisions.some((d) => d.action === "plan.amend" && d.detail.includes("0.01"))).toBe(true);
  expect(sheet.checks).toMatchObject([{ id: "qc", ok: true, sha256: "a".repeat(64) }]);
  expect(sheet.artifacts.find((a) => a.path === "out.md")).toMatchObject({ exists: true, source: "contract" });
  expect(sheet.artifacts.find((a) => a.path === "out.md")?.sha256).toHaveLength(64);
  expect(sheet.remaining).toMatchObject([{ id: "t_child", key: "0:qc", status: "queued" }]);
  expect(sheet.next).toContain("1 个计划分支");
  expect(sheet.markdown).toContain("# 交接单");
  expect(sheet.markdown).toContain("把阈值改为 0.01");
  expect(sheet.markdown).toContain("sha256");
  expect(handoffSheet("missing")).toBeNull();
});
