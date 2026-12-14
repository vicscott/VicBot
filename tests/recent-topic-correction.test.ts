import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { refreshTopic, statesChange } from "../src/recent-topic";
import { recallAnswer } from "../src/continuity/recall";
import type { Task } from "../src/types";

/**
 * When a sentence is a change of state, and what it is allowed to replace.
 *
 * `statesChange` matched a verb, and every verb it matched turned the row into the current decision.
 * That is right for "更正：改用 n=44" and wrong for the same words in a question ("更正为 n=44 吗？"), in
 * a deferral ("暂时不要改用 n=44"), and in a report of somebody else's change ("张三说应该改用 n=44").
 * A recollection that reads any of those as the state will tell the person they decided something they
 * did not.
 *
 * Measured, not asserted from taste: every case here is one a person actually types.
 */

const ORIGINAL = { ...process.env };

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-correction-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
});

afterEach(() => {
  for (const key of ["VICBOT_HOME", "VICBOT_MEMORY_DIR"]) {
    if (ORIGINAL[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL[key];
  }
});

function task(over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id: "tcohort001",
    title: "队列甲主分析样本量",
    goal: "队列甲主分析样本量",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "workspace",
    mode: "interactive",
    role: "explore",
    status: "done",
    statusReason: null,
    rootId: "tcohort001",
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
    result: null,
    ...over,
  } as Task;
}

function say(taskId: string, text: string, author: "person" | "host" = "person", kind: "say" | "report" = "say") {
  return db().addThread({ author, kind, text, taskId, cardId: null, pointer: "task:" + taskId, delivery: "sent" });
}

/** A study with one established figure, then whatever the case under test adds. */
function study(lines: { text: string; author?: "person" | "host"; kind?: "say" | "report" }[], id = "tcohort001") {
  db().putTask(task({ id, rootId: id, title: "队列甲主分析样本量", goal: "队列甲主分析样本量" }));
  say(id, "队列甲主分析样本量：今天定下 n=41，排除 3 例伪影。");
  say(id, "**结论：**队列甲主分析样本量 n=41，3 例伪影样本排除，主分析为主分析。", "host", "report");
  for (const line of lines) say(id, line.text, line.author ?? "person", line.kind ?? "say");
  return refreshTopic(id, { eventId: "e" }).topic!;
}

const stateLines = (text: string) => text.split("\n").filter((line) => /^(?:结论|已定|下一步|未完成|变更|原结论)[:：]/.test(line)).join(" / ");

test("the same verb in a question is not a decision", () => {
  const topic = study([{ text: "更正为 n=44 吗？" }]);
  expect(stateLines(recallAnswer(topic, { lang: "zh" }))).not.toContain("n=44");
  expect(topic.decisions ?? []).toHaveLength(0);
});

test("a deferral is not a change", () => {
  const topic = study([{ text: "暂时不要改用 n=44，等标签对齐再说。" }]);
  expect(stateLines(recallAnswer(topic, { lang: "zh" }))).not.toContain("n=44");
  expect(topic.decisions ?? []).toHaveLength(0);
});

test("somebody else's change is not the person's decision", () => {
  const topic = study([{ text: "张三说应该改用 n=44，我们先不动。" }]);
  expect(stateLines(recallAnswer(topic, { lang: "zh" }))).not.toContain("n=44");
  expect(topic.decisions ?? []).toHaveLength(0);
});

test("a short correction is still a correction", () => {
  const topic = study([{ text: "改用 n=44" }]);
  const decision = (topic.decisions ?? []).at(-1);
  expect(decision).toBeDefined();
  expect(decision!.text).toContain("44");
});

test("two corrections in a row: the newest is current and names the one before it", () => {
  const topic = study([{ text: "更正：改用 n=44，保留伪影样本。" }, { text: "再更正：改用 n=38，只保留 3T。" }]);
  const decision = (topic.decisions ?? []).at(-1)!;
  expect(decision.text).toContain("n=38");
  expect(decision.supersedes).toContain("n=44");
  const lines = stateLines(recallAnswer(topic, { lang: "zh" }));
  expect(lines).toContain("n=38");
  expect(lines).not.toContain("已定：更正：改用 n=44");
});

test("a correction of one item does not replace another item's conclusion", () => {
  // Two subjects in one conversation: the sample size, and the correction model.
  const topic = study([
    { text: "**结论：**校正方法用 BH。", author: "host", kind: "report" },
    { text: "更正：样本量改用 n=44。" },
  ]);
  const decision = (topic.decisions ?? []).at(-1)!;
  // What it replaced is the earlier sample-size statement, not the correction model of another item.
  expect(decision.supersedes ?? "").not.toContain("BH");
});

test("an unlabelled agreement after a correction does not become a new state", () => {
  const topic = study([{ text: "更正：改用 n=44，保留伪影样本。" }, { text: "n=44 那版就行。" }]);
  expect(stateLines(recallAnswer(topic, { lang: "zh" }))).toContain("n=44");
  expect((topic.decisions ?? []).at(-1)!.text).toContain("n=44");
});

test("statesChange says what it means: a change, not a mention", () => {
  // The three shapes above, at the predicate level, so a later change to the regex is measured.
  expect(statesChange("更正：改用 n=44")).toBe(true);
  expect(statesChange("更正为 n=44 吗？")).toBe(false);
  expect(statesChange("暂时不要改用 n=44")).toBe(false);
  expect(statesChange("张三说应该改用 n=44")).toBe(false);
});
