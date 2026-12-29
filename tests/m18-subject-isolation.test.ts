import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask } from "../src/context/scope";
import { retrieve } from "../src/knowledge/retrieve";
import { currentDecisions, refreshTopic, sampleSubject } from "../src/recent-topic";
import { sampleChange } from "../src/sample-correction";
import { db, Store, useStore } from "../src/store";
import type { Task } from "../src/types";

/**
 * M18.5 round 5: one conversation, several analyses.
 *
 * Round 4 resolved the correction relation by message identity inside a task, and that was one step
 * short: the identity was "the newest earlier statement of the sample size **in this conversation**".
 * Two cohorts in one conversation then shared a chain, so
 *
 *   - 队列乙's opening statement claimed to correct 队列甲's (two plain statements became a chain), and
 *   - one unnamed "样本量更正为 n=46" retired **both** of them.
 *
 * The rule now: a correction replaces the analysis it names; a correction that names none replaces
 * something only when a single analysis is a candidate. With two candidates the sentence does not say
 * which one it means, so it replaces neither — ambiguity is kept rather than resolved by recency.
 */

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-subject-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function conversation(id: string): Task {
  const now = Date.now();
  const task = {
    id,
    title: "一个会话",
    goal: "g",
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
    cwd: "/tmp/vicbot-subject",
    harness: null,
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    // A project of its own: a projectless conversation holds `personal:local`, which would let one
    // scenario's grant read the rows of the conversations built for the other scenarios.
    meta: { project: id, projectId: id },
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: "**结论：** 已完成。",
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  } as Task;
  db().putTask(task);
  return task;
}

const said = (taskId: string, text: string) =>
  Number(db().addThread({ author: "person", kind: "say", text: text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" }).id);

/** A message whose note was withdrawn before it ever reached a turn: written, never delivered. */
function saidThenWithdrawn(taskId: string, text: string): number {
  const noteId = `n_${taskId}_${Math.random().toString(36).slice(2, 8)}`;
  db().putNote({
    id: noteId,
    taskId,
    text,
    mode: "push",
    status: "queued",
    device: "test",
    createdAt: Date.now(),
    readAt: null,
    attachments: null,
    quote: null,
    frame: null,
    traceId: null,
  } as never);
  const row = Number(
    db().addThread({
      author: "person",
      kind: "say",
      text,
      taskId,
      cardId: null,
      pointer: `task:${taskId}`,
      delivery: "sent",
      frame: { decision: "new", taskId, reason: "new", confidence: 1, alt: null, noteId } as never,
    }).id,
  );
  db().moveNote(noteId, "queued", "withdrawn");
  return row;
}

/** Rows of one conversation, as the history channel reports them. */
function historyOf(task: Task, query = "样本量") {
  return retrieve(query, "history", grantForTask(task)).hits
    .filter((entry) => entry.kind === "message")
    .map((entry) => ({
      id: Number(entry.ref),
      state: entry.state,
      corrects: (entry.links ?? []).filter((link) => link.relation === "corrects").map((link) => Number(link.targetId.replace("thread:", ""))),
    }))
    .sort((left, right) => left.id - right.id);
}

const supersededIds = (task: Task) => historyOf(task).filter((row) => row.state === "superseded").map((row) => row.id);

/* ------------------------------------------------------------------ 对象隔离 */

test("同一会话里两个队列各自陈述，互不构成更正关系", () => {
  const task = conversation("tsi1001");
  const jia = said(task.id, "队列甲主分析样本量定为 n=44。");
  const yi = said(task.id, "队列乙主分析样本量定为 n=88。");
  refreshTopic(task.id, { eventId: "tsi-1" });

  const history = historyOf(task);
  // Two opening statements are two statements. Neither is a correction of the other, however close
  // they sit: both are "定为", and a statement is not a change.
  expect(history.find((row) => row.id === jia)?.corrects).toEqual([]);
  expect(history.find((row) => row.id === yi)?.corrects).toEqual([]);
  expect(supersededIds(task)).toEqual([]);
});

test("没有明确指向的更正，在两个对象之间不猜、也不批量废止", () => {
  const task = conversation("tsi1002");
  const jia = said(task.id, "队列甲主分析样本量定为 n=44。");
  const yi = said(task.id, "队列乙主分析样本量定为 n=88。");
  const correction = said(task.id, "决定：样本量更正为 n=46。");
  const { topic } = refreshTopic(task.id, { eventId: "tsi-2" });

  // Retrieval: nothing is retired, because nothing was named.
  expect(supersededIds(task)).toEqual([]);
  const history = historyOf(task);
  expect(history.find((row) => row.id === correction)?.corrects).toEqual([]);
  expect(history.find((row) => row.id === jia)?.state).toBe("verbatim");
  expect(history.find((row) => row.id === yi)?.state).toBe("verbatim");

  // Snapshot: same answer, and stronger since round 6 — a correction that does not say which analysis it
  // belongs to is not the state of either one, so it is not a decision at all. It stays in the record as
  // something the person said, and every decided line stays empty.
  expect(topic!.decisions).toEqual([]);
  expect(currentDecisions(topic!.decisions)).toEqual([]);
  expect(topic!.findings.some((finding) => finding.text === "决定：样本量更正为 n=46。" && finding.basis === "mention")).toBe(true);
});

test("明确指向一个对象时，只有那个对象被替代", () => {
  const task = conversation("tsi1003");
  const jia = said(task.id, "队列甲主分析样本量定为 n=44。");
  const yi = said(task.id, "队列乙主分析样本量定为 n=88。");
  const correction = said(task.id, "决定：队列乙主分析样本量更正为 n=90。");
  const { topic } = refreshTopic(task.id, { eventId: "tsi-3" });

  const history = historyOf(task);
  expect(history.find((row) => row.id === correction)?.corrects).toEqual([yi]);
  expect(history.find((row) => row.id === yi)?.state).toBe("superseded");
  // 队列甲 is untouched: a correction of 乙 says nothing about 甲.
  expect(history.find((row) => row.id === jia)?.state).toBe("verbatim");
  expect(supersededIds(task)).toEqual([yi]);

  expect(topic!.decisions[0]!.supersedes).toBe("队列乙主分析样本量定为 n=88。");
  expect(topic!.decisions[0]!.supersededRefs?.map((ref) => Number(ref.id))).toEqual([yi]);
});

test("同一队列的不同分析也各自成链", () => {
  const task = conversation("tsi1004");
  const main = said(task.id, "队列乙主分析样本量定为 n=88。");
  const qc = said(task.id, "队列乙质控样本量定为 n=71。");
  const explicit = said(task.id, "决定：队列乙质控样本量更正为 n=73。");
  refreshTopic(task.id, { eventId: "tsi-4" });

  const history = historyOf(task);
  // 主分析 and 质控 are two analyses of one cohort, not one subject spelled two ways.
  expect(sampleSubject("队列乙主分析样本量定为 n=88。")).not.toBe(sampleSubject("队列乙质控样本量定为 n=71。"));
  expect(history.find((row) => row.id === explicit)?.corrects).toEqual([qc]);
  expect(history.find((row) => row.id === qc)?.state).toBe("superseded");
  expect(history.find((row) => row.id === main)?.state).toBe("verbatim");
});

test("三个对象并存时，无指向的更正一个也不废止", () => {
  const task = conversation("tsi1005");
  const ids = [
    said(task.id, "队列甲主分析样本量定为 n=44。"),
    said(task.id, "队列乙主分析样本量定为 n=88。"),
    said(task.id, "队列丙主分析样本量定为 n=12。"),
  ];
  const correction = said(task.id, "决定：样本量更正为 n=46。");
  refreshTopic(task.id, { eventId: "tsi-5" });
  expect(supersededIds(task)).toEqual([]);
  expect(historyOf(task).find((row) => row.id === correction)?.corrects).toEqual([]);
  for (const id of ids) expect(historyOf(task).find((row) => row.id === id)?.state).toBe("verbatim");
});

/* ------------------------------------------------------------------ 不猜最近一条 */

test("无指向的更正不会挑最近的那一条，即使它就挨在旁边", () => {
  const task = conversation("tsi1006");
  const jia = said(task.id, "队列甲主分析样本量定为 n=44。");
  const yi = said(task.id, "队列乙主分析样本量定为 n=88。");
  // The correction immediately follows 乙 — the tempting guess — and still replaces neither.
  const correction = said(task.id, "决定：样本量更正为 n=88。");
  refreshTopic(task.id, { eventId: "tsi-6" });
  expect(historyOf(task).find((row) => row.id === correction)?.corrects).toEqual([]);
  expect(historyOf(task).find((row) => row.id === yi)?.state).toBe("verbatim");
  expect(historyOf(task).find((row) => row.id === jia)?.state).toBe("verbatim");
  // The same figure as one of the candidates is not a disambiguator either.
  void jia;
});

test("只有一个对象时，无指向的更正仍然接得上", () => {
  const task = conversation("tsi1007");
  const opening = said(task.id, "队列甲主分析样本量定为 n=44，伪影样本保留，按 2024 随访表复核。");
  const correction = said(task.id, "决定：样本量更正为 n=46，伪影样本保留。");
  const { topic } = refreshTopic(task.id, { eventId: "tsi-7" });

  expect(historyOf(task).find((row) => row.id === correction)?.corrects).toEqual([opening]);
  expect(supersededIds(task)).toEqual([opening]);
  expect(topic!.decisions[0]!.supersededRefs?.map((ref) => Number(ref.id))).toEqual([opening]);
});

/* ------------------------------------------------------------------ 只由明确更正建边 */

test("两条普通陈述之间不建边，只有明确更正才建边", () => {
  const task = conversation("tsi1008");
  const first = said(task.id, "队列甲主分析样本量定为 n=44。");
  const second = said(task.id, "队列甲主分析样本量定为 n=46。");
  refreshTopic(task.id, { eventId: "tsi-8" });
  // Both are statements of a figure; neither says it changes anything, so neither is a correction.
  expect(historyOf(task).find((row) => row.id === second)?.corrects).toEqual([]);
  expect(supersededIds(task)).toEqual([]);
  void first;
});

test("提问与撤回都不进入链条", () => {
  const task = conversation("tsi1009");
  const opening = said(task.id, "队列甲主分析样本量定为 n=44。");
  const question = said(task.id, "样本量要不要改成 n=52？");
  const withdrawn = saidThenWithdrawn(task.id, "决定：样本量更正为 n=50。");
  refreshTopic(task.id, { eventId: "tsi-9" });

  const history = historyOf(task);
  // A question proposes; it is not a state and not a correction.
  expect(history.find((row) => row.id === question)?.corrects).toEqual([]);
  expect(history.find((row) => row.id === question)?.state).toBe("verbatim");
  // The withdrawn correction never reached a turn, so it is not in the result at all — and therefore
  // cannot replace the opening statement, nor be the thing a later correction replaced.
  expect(history.some((row) => row.id === withdrawn)).toBe(false);
  expect(history.find((row) => row.id === opening)?.state).toBe("verbatim");
  expect(supersededIds(task)).toEqual([]);
});

/* ------------------------------------------------------------------ 同一对象内的链 */

test("44 → 46 → 44 仍然是一条链，每条只有一条关系，且指向紧邻的那条", () => {
  const task = conversation("tsi1010");
  const first = said(task.id, "决定：样本量更正为 n=44。");
  const middle = said(task.id, "决定：样本量更正为 n=46。");
  const back = said(task.id, "决定：样本量更正回 n=44。");
  const { topic } = refreshTopic(task.id, { eventId: "tsi-10" });

  const history = historyOf(task);
  expect(history.find((row) => row.id === middle)?.corrects).toEqual([first]);
  expect(history.find((row) => row.id === back)?.corrects).toEqual([middle]);
  expect(supersededIds(task)).toEqual([first, middle]);
  expect(history.find((row) => row.id === back)?.state).toBe("verbatim");
  expect(currentDecisions(topic!.decisions).map((decision) => decision.refs[0]?.id)).toEqual([String(back)]);
});

test("同一对象的多条陈述里，更正指向最近的那条同对象陈述", () => {
  const task = conversation("tsi1011");
  const a = said(task.id, "队列甲主分析样本量定为 n=40。");
  const b = said(task.id, "队列甲主分析样本量更正为 n=44。");
  const c = said(task.id, "决定：队列甲主分析样本量更正为 n=46。");
  refreshTopic(task.id, { eventId: "tsi-11" });
  const history = historyOf(task);
  // Not the oldest same-object statement, and not the newest row overall: the one just before it.
  expect(history.find((row) => row.id === c)?.corrects).toEqual([b]);
  expect(history.find((row) => row.id === b)?.corrects).toEqual([a]);
  expect(supersededIds(task)).toEqual([a, b]);
});

/* ------------------------------------------------------------------ 两层一致 */

test("快照与检索对同一批行给出同一组被替代的行", () => {
  const scenarios: { id: string; texts: string[] }[] = [
    { id: "tsi1201", texts: ["队列甲主分析样本量定为 n=44。", "决定：样本量更正为 n=46。"] },
    { id: "tsi1202", texts: ["队列甲主分析样本量定为 n=44。", "队列乙主分析样本量定为 n=88。", "决定：样本量更正为 n=46。"] },
    { id: "tsi1203", texts: ["队列甲主分析样本量定为 n=44。", "队列乙主分析样本量定为 n=88。", "决定：队列乙主分析样本量更正为 n=90。"] },
    { id: "tsi1204", texts: ["队列乙主分析样本量定为 n=88。", "队列乙质控样本量定为 n=71。", "决定：样本量更正为 n=73。"] },
    { id: "tsi1205", texts: ["决定：样本量更正为 n=44。", "决定：样本量更正为 n=46。", "决定：样本量更正回 n=44。"] },
  ];
  for (const scenario of scenarios) {
    const task = conversation(scenario.id);
    scenario.texts.forEach((text) => said(task.id, text));
    const { topic } = refreshTopic(task.id, { eventId: scenario.id });
    const fromSnapshot = (topic!.decisions ?? [])
      .flatMap((decision) => decision.supersededRefs ?? [])
      .map((ref) => Number(ref.id))
      .sort((left, right) => left - right);
    expect(supersededIds(task), scenario.id).toEqual(fromSnapshot);
  }
});

/* ------------------------------------------------------------------ 识别器本身 */

test("sampleSubject 只在句子真的点名了分析时给出对象", () => {
  const named: [string, string][] = [
    ["队列甲主分析样本量定为 n=44。", "队列甲主分析"],
    ["队列乙质控样本量定为 n=71，伪影样本排除。", "队列乙质控"],
    ["队列甲主分析样本量 n=99，伪影样本排除。", "队列甲主分析"],
    ["决定：队列乙主分析样本量更正为 n=90。", "队列乙主分析"],
    ["主分析样本量定为 n=40。", "主分析"],
  ];
  for (const [text, subject] of named) expect(sampleSubject(text), text).toBe(subject);
  for (const text of [
    "决定：样本量更正为 n=46，伪影样本保留。",
    "决定：样本量更正回 n=44。",
    "样本量要不要改成 n=52？",
    "决定：主分析多重校正采用 BH。",
  ]) {
    expect(sampleSubject(text), text).toBeNull();
  }
});

test("点名分析的更正被承认为变更，引用里的数字不被承认为变更", () => {
  expect(sampleChange("决定：队列乙主分析样本量更正为 n=90。")).toBe("90");
  expect(sampleChange("队列乙质控样本量更正为 n=73。")).toBe("73");
  // The same sentence shape taken from a document is not our change.
  expect(sampleChange("论文第 3 页样本量更正为 n=31。")).toBeNull();
  expect(sampleChange("原文里样本量更正为 n=31。")).toBeNull();
  // A proposal, a question and a deferral keep their old answers.
  expect(sampleChange("张三建议队列甲样本量更正为 n=60。")).toBeNull();
  expect(sampleChange("队列甲主分析样本量要不要更正为 n=52？")).toBeNull();
  expect(sampleChange("暂时不要改成 n=70。")).toBeNull();
});
