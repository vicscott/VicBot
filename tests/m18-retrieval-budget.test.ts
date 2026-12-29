import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask } from "../src/context/scope";
import { retrieve, setRetrievalClock } from "../src/knowledge/retrieve";
import { refreshTopic } from "../src/recent-topic";
import { decideContinuity } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory, remember } from "../src/wake/memory";
import { writePage } from "../src/wiki";
import type { Task } from "../src/types";

/**
 * Round 14: `RetrieveBudget.ms` now bounds the *sweep*, not just the number.
 *
 * The deadline is soft and per source: it is checked between sources, never inside one query, so a source that
 * starts will finish and the worst-case overshoot is that source's own duration. Once it has passed nothing
 * further is started, and the sources that never ran are named.
 *
 * The clock is simulated, not slept on: a wall-clock assertion would be brittle, and the code path is the same.
 */

const REAL = ["queue"]; // placeholder to keep the linter quiet about unused imports if any

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-budget-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  setRetrievalClock(null);
  rmSync(home, { recursive: true, force: true });
});

function task(id = "tbudget001"): Task {
  const now = Date.now();
  const made = {
    id, title: "队列甲主分析", goal: "队列甲主分析",
    contract: { acceptance: [], constraints: [], artifacts: [] }, contractTier: "auto", shape: "single",
    route: "explore", effort: "quick", trust: "read", ceiling: "read", mode: "interactive", role: "chat",
    status: "done", statusReason: null, rootId: id, parentId: null, depth: 0, planKey: null, dependsOn: [],
    cwd: "/tmp", harness: null, designated: null, visited: ["explore"], escalated: false, renewals: 0,
    reworks: 0, loopTrips: 0, meta: { project: "prj_audit01", projectId: "prj_audit01" },
    budget: { toolCalls: 10, minutes: 5, cost: 1 }, used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0, cacheRead: 0, inputTokens: 0, cost: 0, result: "**结论：** 已完成。",
    createdAt: now - 60_000, updatedAt: now - 60_000,
  } as Task;
  db().putTask(made);
  return made;
}

/** A conversation with a decision and a note the retrieval can find. */
function seeded(): Task {
  const made = task();
  const say = (text: string) =>
    db().addThread({ author: "person", kind: "say", text, taskId: made.id, cardId: null, pointer: `task:${made.id}`, delivery: "sent" });
  say("队列甲主分析样本量定为 n=44，伪影样本保留。");
  refreshTopic(made.id, { eventId: "s1" });
  say("决定：样本量更正为 n=46，伪影样本保留。");
  refreshTopic(made.id, { eventId: "s2" });
  remember(made.id, { key: "队列甲口径", subject: "队列甲主分析", text: "队列甲主分析按 n=46 执行，伪影保留。", scope: "long", visibility: "global", origin: "person" });
  writePage({ kind: "topics", title: "队列甲主分析", scope: `proj:prj_audit01`, project: "prj_audit01", body: "队列甲主分析按 n=46 执行，伪影样本保留，已复核。", sources: [{ kind: "task", id: made.id, version: "1" }], origin: "task-done" });
  return made;
}

/** The structured decision continuity now receives; no test below infers it from wording. */
function recallIntent(over: Partial<Intent> = {}): Intent {
  return { kind: "recall", language: "zh", question: true, anaphoric: false, action: false, ...over };
}

/** A clock that advances a fixed step on every read, so "when does the budget run out" is exact. */
function stepped(stepMs: number): { now: () => number; reset: () => void } {
  let value = 0;
  return { now: () => (value += stepMs), reset: () => { value = 0; } };
}

test("预算充足时每个来源都读到，结果完整", () => {
  const made = seeded();
  const clock = stepped(1);
  setRetrievalClock(clock.now);
  const result = retrieve("队列甲主分析的样本量是多少？", "current", grantForTask(made), { ms: 5000, limit: 6 });
  setRetrievalClock(null);
  expect(result.incomplete).toBe(false);
  expect(result.unfinished).toEqual([]);
  expect(result.used.sources).toEqual(["wiki", "notes", "concepts", "archive", "library"]);
  expect(result.hits.length).toBeGreaterThan(0);
  expect(result.applied).toEqual({ ms: 5000, limit: 6, chars: 1200, candidates: 200 });
});

test("时钟一开始就过界：一个来源都不启动，并把它们全部列为未完成", () => {
  const made = seeded();
  // Every read of the clock jumps a second: `started` = 1000, deadline 1010, so the first gate is long past.
  setRetrievalClock(stepped(1000).now);
  const result = retrieve("队列甲主分析的样本量是多少？", "current", grantForTask(made), { ms: 10 });
  setRetrievalClock(null);
  expect(result.hits).toEqual([]);
  expect(result.incomplete).toBe(true);
  expect(result.unfinished).toEqual(["wiki", "notes", "concepts", "archive", "library"]);
  // Nothing was read, and nothing was refused: those are three different things.
  expect(result.used.sources).toEqual([]);
  expect(result.refused).toEqual([]);
});

test("预算在半途用尽：已启动的读完，其后的不再启动（软截止）", () => {
  const made = seeded();
  // started 40, deadline 240; gates at 80 / 120 / 160 / 200 pass, the fifth (240) is spent.
  const clock = stepped(40);
  setRetrievalClock(clock.now);
  const result = retrieve("队列甲主分析的样本量是多少？", "current", grantForTask(made), { ms: 200, limit: 6 });
  setRetrievalClock(null);
  expect(result.incomplete).toBe(true);
  expect(result.used.sources).toEqual(["wiki", "notes", "concepts", "archive"]);
  expect(result.unfinished).toEqual(["library"]);
  // What was read is kept: a partial sweep reports what it saw, it does not discard it.
  expect(result.hits.length).toBeGreaterThan(0);
});

test("未完成 ≠ 零命中：两者可以同时为空 hits，但含义不同", () => {
  const made = seeded();
  const full = (() => {
    setRetrievalClock(() => 1);
    const result = retrieve("完全不存在的词 zebra", "current", grantForTask(made), { ms: 5000 });
    setRetrievalClock(null);
    return result;
  })();
  const cut = (() => {
    setRetrievalClock(stepped(1000).now);
    const result = retrieve("完全不存在的词 zebra", "current", grantForTask(made), { ms: 10 });
    setRetrievalClock(null);
    return result;
  })();
  // Both carry no hits…
  expect(full.hits).toEqual([]);
  expect(cut.hits).toEqual([]);
  // …and only one of them is a complete answer.
  expect(full.incomplete).toBe(false);
  expect(full.unfinished).toEqual([]);
  expect(cut.incomplete).toBe(true);
  expect(cut.unfinished.length).toBeGreaterThan(0);
});

test("预算用尽时不启动后续检索：来源顺序里首个被跳过的之后全部跳过", () => {
  const made = seeded();
  // started 30, deadline 130; gates at 60, 90, 120 pass; the fourth (150) is spent → archive and library stop.
  const clock = stepped(30);
  setRetrievalClock(clock.now);
  const result = retrieve("队列甲主分析的样本量是多少？", "current", grantForTask(made), { ms: 100, limit: 6 });
  setRetrievalClock(null);
  expect(result.used.sources).toEqual(["wiki", "notes", "concepts"]);
  expect(result.unfinished).toEqual(["archive", "library"]);
  // The archive is where a correction lives; an answer built without it is exactly what must not be given.
  expect(result.hits.every((hit) => hit.kind !== "message")).toBe(true);
});

test("权限仍然先在来源之前：被拒绝的来源不算未完成", () => {
  const made = seeded();
  // A coder-style grant: no knowledge, and a conversation scope, so the archive is allowed.
  const coder = { ...grantForTask(made), role: "coder" as const, knowledge: false, caps: { ...grantForTask(made).caps } };
  setRetrievalClock(stepped(1000).now);
  const result = retrieve("队列甲主分析的样本量是多少？", "current", coder, { ms: 10 });
  setRetrievalClock(null);
  expect(result.refused.length).toBeGreaterThan(0);
  // Unfinished lists only what time prevented, never what the grant withheld.
  expect(result.unfinished).toEqual(["archive", "library"]);
});

test("预算不改变可见性：截断的结果里没有越权端点，links 只指向已返回的行", () => {
  const made = seeded();
  const other = task("tbudget002");
  db().patchTask(other.id, { meta: { project: "prj_other01", projectId: "prj_other01" } });
  db().addThread({ author: "person", kind: "say", text: "另一个项目的 n=88。", taskId: other.id, cardId: null, pointer: `task:${other.id}`, delivery: "sent" });
  refreshTopic(other.id, { eventId: "o1" });

  setRetrievalClock(stepped(1000).now);
  const cut = retrieve("样本量是多少？", "current", grantForTask(made), { ms: 10 });
  setRetrievalClock(null);
  expect(cut.incomplete).toBe(true);
  expect(JSON.stringify(cut)).not.toContain("n=88");
  for (const hit of cut.hits) {
    for (const link of hit.links ?? []) {
      expect(cut.hits.some((other) => other.id === link.targetId)).toBe(true);
    }
  }
});

test("交付点：检索未完成时不拿半截证据作答，也不断言记录里没有", () => {
  const made = seeded();
  // Name the record but not its topic title, so the question reaches retrieval instead of the snapshot.
  const question = "队列甲主分析按什么口径执行？";
  setRetrievalClock(() => 1);
  const complete = decideContinuity({
    text: question, intent: recallIntent(), contextTaskId: made.id, grant: grantForTask(made), language: "zh",
  });
  // With the full budget the record answers, which is the baseline the cut must not answer from.
  expect(complete.path).toBe("L2");
  setRetrievalClock(stepped(1000).now);
  const decision = decideContinuity({
    text: question, intent: recallIntent(), contextTaskId: made.id, grant: grantForTask(made), language: "zh",
  });
  setRetrievalClock(null);
  // The cut sweep is answered as a retryable notice, not as an L2 answer…
  expect(decision.path).toBe("notice");
  if (decision.path === "notice") {
    // …and the reason says the sweep stopped, not that the record is empty.
    expect(decision.reason).toBe("retrieval-incomplete");
    expect(decision.text).toContain("这次检索没读完");
    // No half answer: no figure from the record and no decided line.
    expect(decision.text).not.toContain("n=46");
    expect(decision.text).not.toContain("n=44");
  }
});

test("完整的空结果仍然照旧：可以说没有命中", () => {
  const made = seeded();
  setRetrievalClock(() => 1);
  const decision = decideContinuity({
    text: "完全不存在的词 zebra 出现在哪份材料里？", intent: recallIntent(), contextTaskId: made.id, grant: grantForTask(made), language: "zh",
  });
  setRetrievalClock(null);
  expect(["none", "L2"]).toContain(decision.path);
  if (decision.path === "none") expect(decision.reason ?? "").not.toContain("sweep stopped");
});

void REAL;
