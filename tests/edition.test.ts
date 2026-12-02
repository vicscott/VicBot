import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/config";
import type { Task } from "../src/types";
import {
  collectProjects,
  getEdition,
  isWorkTask,
  normalizeDirPath,
  projectLabel,
  taskMatchesEdition,
} from "../ui/edition";

const mockTask = (id: string, cwd: string, customCwd: boolean, updatedAt = 1000, status: Task["status"] = "done"): Task =>
  ({
    id,
    title: `Task ${id}`,
    goal: "goal",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "workspace",
    mode: "interactive",
    role: "explore",
    status,
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd,
    harness: null,
    designated: null,
    web: false,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: customCwd ? { customCwd: "1" } : {},
    budget: { toolCalls: 15, minutes: 3, cost: 0.5 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: updatedAt,
    updatedAt,
  }) as Task;

test("default edition is daily and index.html exposes Daily/Work switcher and project bar", () => {
  expect(getEdition()).toBe("daily");
  const html = readFileSync(join(ROOT, "ui", "index.html"), "utf8");
  expect(html).toContain('id="edition-seg"');
  expect(html).toContain('data-edition="daily"');
  expect(html).toContain('data-edition="work"');
  expect(html).toContain('id="work-projects"');
  expect(html).toContain('id="work-bar"');
  expect(html).toContain('id="work-shared-mem"');
});

test("path normalization, labels, and Daily vs Work filtering separate everyday chat from project folders", () => {
  expect(normalizeDirPath("  ~/Desktop/BrainDev///  ")).toBe("~/Desktop/BrainDev");
  expect(normalizeDirPath("/")).toBe("/");
  expect(projectLabel("/Users/vic/Desktop/BrainDev/")).toBe("BrainDev");

  const dailyTask = mockTask("t0000000001", "/Users/vic/.vicbot/work/t0000000001", false, 3000);
  const projA = mockTask("t0000000002", "/Users/vic/Desktop/BrainDev", true, 5000, "working");
  const projB = mockTask("t0000000003", "/Users/vic/Desktop/Genomics", true, 2000, "done");

  expect(isWorkTask(dailyTask)).toBe(false);
  expect(isWorkTask(projA)).toBe(true);

  expect(taskMatchesEdition(dailyTask, "daily", "")).toBe(true);
  expect(taskMatchesEdition(projA, "daily", "")).toBe(false);
  expect(taskMatchesEdition(dailyTask, "work", "")).toBe(false);
  expect(taskMatchesEdition(projA, "work", "")).toBe(true);
  expect(taskMatchesEdition(projA, "work", "/Users/vic/Desktop/BrainDev/")).toBe(true);
  expect(taskMatchesEdition(projB, "work", "/Users/vic/Desktop/BrainDev")).toBe(false);

  const projects = collectProjects([dailyTask, projA, projB], ["/Users/vic/Desktop/NewProj/"]);
  expect(projects.map((p) => p.label)).toEqual(["BrainDev", "Genomics", "NewProj"]);
  expect(projects[0]!.activeCount).toBe(1);
  expect(projects[0]!.taskCount).toBe(1);
  expect(projects[2]!.saved).toBe(true);
  expect(projects[2]!.taskCount).toBe(0);
});
