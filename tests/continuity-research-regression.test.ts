import { beforeEach, expect, test } from "bun:test";
import { grantForContext } from "../src/context/scope";
import { deliverContinuityDecision } from "../src/continuity/delivery";
import { decideContinuity } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { refreshTopic } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

/**
 * Research continuity across days, conversations, corrections, history and gaps.
 *
 * Every case here goes through the product's own decision (`decideContinuity`) and, when the answer is
 * local, its own delivery. The message's meaning is a structured `Intent` supplied by the caller — the
 * same contract the labeled continuity replay uses — never a routing expectation and never an answer.
 */

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});
function localDaysAgo(days: number, hour = 12): number {
  const at = new Date();
  at.setDate(at.getDate() - days);
  at.setHours(hour, 0, 0, 0);
  return at.getTime();
}

function conversation(id: string, title: string): Task {
  const at = localDaysAgo(12);
  const task = {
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
    cwd: "/tmp/vicbot-continuity-regression",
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
    result: null,
    createdAt: at,
    updatedAt: at,
  } as Task;
  db().putTask(task);
  return task;
}

function row(taskId: string, author: "person" | "host", text: string, at: number, kind: "say" | "report"): number {
  const added = db().addThread({ author, kind, text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" });
  db().db.query("UPDATE thread SET ts = ? WHERE id = ?").run(at, added.id);
  return Number(added.id);
}

function done(task: Task, at: number, result: string): void {
  db().patchTask(task.id, { status: "done", result, createdAt: at, updatedAt: at });
}

/** A structured question; the path is chosen by continuity, not by this helper. */
function ask(
  text: string,
  over: Partial<Intent> = {},
  context: string | null = null,
): { path: string; text: string; brief: string | null } {
  const intent: Intent = { kind: "recall", language: "zh", question: true, anaphoric: false, action: false, ...over };
  const decision = decideContinuity({ text, intent, contextTaskId: context, grant: grantForContext(context, "full"), language: "zh" });
  if (decision.path === "L0" || decision.path === "L2" || decision.path === "clarify" || decision.path === "notice") {
    const delivered = deliverContinuityDecision({ text, decision });
    return { path: decision.path, text: delivered.answer.text, brief: null };
  }
  if (decision.path === "L1") {
    decision.span.setPath("L1");
    decision.span.markAccept();
    decision.span.finish("ok");
    return { path: decision.path, text: "", brief: decision.brief };
  }
  decision.span.finish("ok");
  return { path: decision.path, text: "", brief: null };
}

test('an inaccessible reading cannot be continued from a prior Home binding or its transcript', () => {
  const task = conversation('treading-restricted', '星舟校准记录');
  const at = localDaysAgo(1);
  const answer = '星舟校准记录最终采用 4763 颗恒星。';
  row(task.id, 'person', '星舟校准记录最终怎么决定的？', at, 'say');
  row(task.id, 'host', answer, at, 'report');
  done(task, at, answer);
  refreshTopic(task.id, {eventId:'reading-restricted'});
  const input = {text:'星舟校准记录最终怎么决定的？', intent:{kind:'recall',language:'zh',subject:'星舟校准记录',question:true,anaphoric:false,action:false} as Intent, grant:grantForContext(null,'full')};
  const first = decideContinuity({...input,canResume:()=>true}, 'full');
  expect(first.path).toBe('L0');
  first.span.finish('ok');
  const denied = decideContinuity({...input,canResume: id => id !== task.id}, 'full');
  expect(denied.path).toBe('none');
  denied.span.finish('ok');
});

test("multi-day progress across two conversations answers from the newer result and keeps going", () => {
  const main = conversation("tmd-progress-main", "队列甲主分析");
  const first = localDaysAgo(9);
  row(main.id, "person", "队列甲主分析样本量定为 n=44，伪影样本保留。", first, "say");
  row(main.id, "host", "**结论：** 队列甲主分析样本量定为 n=44，伪影样本保留。", first, "report");
  done(main, first, "**结论：** 队列甲主分析样本量定为 n=44，伪影样本保留。");

  const run = conversation("tmd-progress-run", "队列甲交叉验证");
  const latest = localDaysAgo(2);
  row(run.id, "person", "队列甲交叉验证完成，n=48 与主分析一致，剩下一次外部复核。", latest, "say");
  row(run.id, "host", "**结论：** 队列甲交叉验证完成，n=48 与主分析一致，剩下一次外部复核。", latest, "report");
  done(run, latest, "**结论：** 队列甲交叉验证完成，n=48 与主分析一致，剩下一次外部复核。");

  refreshTopic(main.id, { eventId: "progress-main" });
  refreshTopic(run.id, { eventId: "progress-run" });

  const progress = ask("交叉验证现在进展到哪一步了？", { subject: "交叉验证" });
  expect(progress.path).toBe("L0");
  expect(progress.text).toContain("外部复核");
  expect(progress.text).not.toContain("n=44");

  // The follow-up in the next breath continues the same, newer conversation, not the older one.
  const followup = ask("为什么会这样？", { kind: "followup", anaphoric: true });
  expect(followup.path).toBe("L1");
  expect(followup.brief ?? "").toContain("外部复核");
});

test("a correction is the current value after the snapshot was taken, and a rebuild keeps it", () => {
  const task = conversation("tmd-correction", "队列乙主分析");
  const first = localDaysAgo(6);
  row(task.id, "person", "队列乙主分析样本量定为 n=17，伪影样本保留。", first, "say");
  done(task, first, "**结论：** 队列乙主分析样本量定为 n=17，伪影样本保留。");
  refreshTopic(task.id, { eventId: "correction-before" });

  // The correction arrives after the snapshot was read: the reader has to notice the moved record,
  // rebuild, and answer with the value now in force.
  const correction = localDaysAgo(2);
  row(task.id, "person", "决定：样本量更正为 n=29，伪影样本保留。", correction, "say");
  done(task, correction, "**结论：** 样本量更正为 n=29，伪影样本保留。");

  const current = ask("现在队列乙主分析的样本量是多少？", { subject: "队列乙", quantity: "sample", period: "current" });
  expect(current.path).toBe("L0");
  expect(current.text).toContain("n=29");
  // The superseded value may be named as history, but only as superseded — never as the current figure.
  if (current.text.includes("n=17")) {
    expect(current.text).toMatch(/取代|更正|supersed/);
    expect(current.text.indexOf("n=29")).toBeLessThan(current.text.indexOf("n=17"));
  }

  // Read again from a fresh decision: the rebuilt snapshot still carries the correction, not the old value.
  const again = ask("队列乙主分析的最新样本量呢？", { subject: "队列乙", quantity: "sample", period: "current" });
  expect(again.path).toBe("L0");
  expect(again.text).toContain("n=29");
});

test("a history question reads the superseded values, not only the current one", () => {
  const task = conversation("tmd-history", "队列丙主分析");
  const opening = localDaysAgo(8);
  row(task.id, "person", "队列丙主分析样本量定为 n=44，伪影样本保留。", opening, "say");
  row(task.id, "person", "决定：样本量更正为 n=46，伪影样本保留。", localDaysAgo(5), "say");
  row(task.id, "person", "决定：样本量更正为 n=48，伪影样本保留。", localDaysAgo(2), "say");
  done(task, localDaysAgo(2), "**结论：** 样本量更正为 n=48，伪影样本保留。");
  refreshTopic(task.id, { eventId: "history" });

  const history = ask("队列丙主分析最初的样本量是多少？", { subject: "队列丙", quantity: "sample", period: "initial" });
  expect(["L0", "L2"]).toContain(history.path);
  expect(history.text).toContain("n=44");
  expect(history.text).toContain("n=48");

  const current = ask("队列丙主分析现在的样本量是多少？", { subject: "队列丙", quantity: "sample", period: "current" });
  expect(current.path).toBe("L0");
  expect(current.text).toContain("n=48");
  expect(current.text).not.toContain("n=44");
});

test("a missing subject is a gap, never another conversation's fact", () => {
  const task = conversation("tmd-gap", "队列甲主分析");
  const at = localDaysAgo(3);
  row(task.id, "person", "队列甲主分析样本量定为 n=44，伪影样本保留。", at, "say");
  done(task, at, "**结论：** 队列甲主分析样本量定为 n=44，伪影样本保留。");
  refreshTopic(task.id, { eventId: "gap" });

  const gap = ask("队列丁主分析的样本量是多少？", { subject: "队列丁", quantity: "sample" });
  // No topic answers this: either continuity refuses locally or the record states a gap. What it must
  // never do is answer with the figure from a different queue.
  expect(["none", "notice"]).toContain(gap.path);
  expect(gap.text).not.toContain("n=44");
  expect(gap.text).not.toContain("队列甲");
});
