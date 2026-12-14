import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { refreshTopic } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

/**
 * Which conversations a turn's short-term block may describe.
 *
 * The grant decides the scope, and a personal scope covers every conversation the person owns. The
 * project decides the subject: a turn working on 白杨 must not be handed 青梧's brief just because the
 * person owns both. Deriving the project is used here only to exclude — never to allow.
 */

let home = "";
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-shortterm-"));
  process.env.VICBOT_MEMORY_DIR = home;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previous;
  rmSync(home, { recursive: true, force: true });
});

function makeTask(id: string, title: string, over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    title,
    goal: title,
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
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: null,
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
    result: "**结论：** 已完成。",
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
    ...over,
  } as Task;
}

/** A conversation with one answer, so a topic exists to be briefed. */
function conversation(id: string, title: string, said: string): Task {
  const task = makeTask(id, title);
  db().putTask(task);
  db().addThread({ author: "person", kind: "say", text: said, taskId: id, cardId: null, pointer: `task:${id}`, delivery: "sent" });
  db().addThread({ author: "host", kind: "report", text: `**结论：**${said}`, taskId: id, cardId: null, pointer: `task:${id}`, delivery: "sent" });
  refreshTopic(id, { eventId: "topic:" + id });
  return task;
}

const brief = (task: Task): string =>
  buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "接着做", latestRequest: "接着做", maxChars: 400_000 }).memory;

const topicsIn = (text: string): string[] => [...text.matchAll(/TOPIC: ([^\n]+)/g)].map((match) => match[1]!);

describe("recent subjects", () => {
  test("another conversation in the same named project is briefed", () => {
    conversation("tq1", "青梧项目：主分析样本量定为 n=120。", "青梧项目主分析样本量 n=120。");
    const root = conversation("tq2", "青梧项目：复核质控口径。", "青梧项目复核质控口径。");
    expect(topicsIn(brief(root))).toContain("青梧项目：主分析样本量定为 n=120。");
  });

  test("a conversation in another named project is not", () => {
    conversation("tb1", "白杨项目：主分析样本量定为 n=90。", "白杨项目主分析样本量 n=90。");
    const root = conversation("tq3", "青梧项目：复核质控口径。", "青梧项目复核质控口径。");
    expect(topicsIn(brief(root))).not.toContain("白杨项目：主分析样本量定为 n=90。");
  });

  test("the exclusion works in both directions", () => {
    conversation("tb2", "白杨项目：主分析样本量定为 n=91。", "白杨项目主分析样本量 n=91。");
    const root = conversation("tb3", "白杨项目：复核质控口径。", "白杨项目复核质控口径。");
    const text = brief(root);
    expect(text).toContain("白杨项目：主分析样本量定为 n=91。");
    expect(text).not.toContain("青梧项目：主分析样本量定为 n=120。");
  });

  test("an ordinary personal conversation still sees the person's other conversations", () => {
    conversation("tp1", "整理一下家里的报销单", "整理一下家里的报销单。");
    const root = conversation("tp2", "看一下这个排序函数", "看一下这个排序函数。");
    expect(topicsIn(brief(root))).toContain("整理一下家里的报销单");
  });

  test("a named project does not brief a personal conversation, or the reverse", () => {
    conversation("tp3", "整理一下家里的报销单", "整理一下家里的报销单。");
    const named = conversation("tq4", "青梧项目：复核质控口径。", "青梧项目复核质控口径。");
    expect(topicsIn(brief(named))).not.toContain("整理一下家里的报销单");
    const personal = conversation("tp4", "看一下这个排序函数", "看一下这个排序函数。");
    expect(topicsIn(brief(personal))).not.toContain("青梧项目：主分析样本量定为 n=120。");
  });

  test("a topic whose source conversation is gone is not briefed", () => {
    conversation("tgone", "青梧项目：旧的一次复核。", "青梧项目旧的一次复核。");
    db().db.exec("DELETE FROM tasks WHERE id = 'tgone'");
    const root = conversation("tq5", "青梧项目：复核质控口径。", "青梧项目复核质控口径。");
    expect(topicsIn(brief(root))).not.toContain("青梧项目：旧的一次复核。");
  });

  test("the turn's own conversation is always briefed", () => {
    const root = conversation("tq6", "青梧项目：复核质控口径。", "青梧项目复核质控口径。");
    expect(topicsIn(brief(root))).toContain("青梧项目：复核质控口径。");
  });
});
