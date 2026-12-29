import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestFor, observe, recordObservation } from "../src/consistency";
import { linkDeliveredAnswer } from "../src/delivery-check";
import { recallAnswer } from "../src/continuity/recall";
import { refreshTopic, topicBrief, topicForRoot, type RecentTopic } from "../src/recent-topic";
import { refreshTopic as _refresh } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task, ThreadRow } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

let home = "";
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-followup-"));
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

const ANSWER_41 = "**结论：**队列甲主分析改用 的样本量是 n=41。";

function makeTask(id = "tfollow01", over: Partial<Task> = {}): Task {
  return {
    id,
    title: "队列甲主分析",
    goal: "队列甲主分析：定下样本量，排除伪影，下一步核对 2024 随访表。",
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
    visited: [],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { runs: 10, minutes: 30 },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    result: null,
    ...over,
  } as Task;
}

const say = (taskId: string, text: string): ThreadRow =>
  db().addThread({ author: "person", kind: "say", text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" });

const report = (taskId: string, text: string): ThreadRow =>
  db().addThread({ author: "host", kind: "report", text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" });

/** The check's own row, for an answer the task then delivered. */
function observed(taskId: string, answer: string, current: string, superseded: string): void {
  const digest = digestFor({
    ask: "现在采用的主分析样本量是多少？",
    decisions: [
      { subject: "队列甲主分析改用 n= ，先按这个推进。", state: "superseded", value: superseded },
      { subject: "更正：队列甲主分析改用 n= ，伪影样本保留。", state: "current", value: current },
    ],
    pages: [],
  });
  recordObservation({ taskId, runId: "r_check", traceId: null, digest, observation: observe(answer, digest), answer });
}

const findingFor = (rootId: string, needle: RegExp) => (topicForRoot(rootId)?.findings ?? []).find((finding) => needle.test(finding.text));

describe("a delivered report the check found to contradict the decision", () => {
  test("is marked unconfirmed, with the figure in force, and keeps its own words", () => {
    const root = makeTask();
    db().putTask(root);
    say(root.id, "队列甲主分析改用 n=41，先按这个推进。");
    say(root.id, "更正：队列甲主分析改用 n=44，伪影样本保留。");
    db().putTask({ ...root, result: ANSWER_41 });
    const delivered = report(root.id, `Done: #${root.id} 队列甲主分析改用 n=41\n${ANSWER_41}`);
    observed(root.id, ANSWER_41, "44", "41");
    // The ending writes this: this row delivered this answer.
    linkDeliveredAnswer({ threadId: delivered.id, taskId: root.id, answer: ANSWER_41 });
    refreshTopic(root.id, { eventId: "first" });

    const finding = findingFor(root.id, /n=41/);
    expect(finding).toBeTruthy();
    expect(finding!.text).toBe("队列甲主分析改用 的样本量是 n=41。");
    expect(finding!.unconfirmed).toMatchObject({ current: "44", stated: "41", runId: "r_check" });
    expect(finding!.refs[0]!.id).toBe(String(delivered.id));
    // The mark reaches the short-term brief without rewriting the sentence.
    expect(topicBrief(topicForRoot(root.id)!)).toContain("（未确认：本报告 41，已定 44）");
  });

  test("is not marked when the delivered text is not the text the check saw", () => {
    const root = makeTask();
    db().putTask(root);
    say(root.id, "队列甲主分析改用 n=41，先按这个推进。");
    say(root.id, "更正：队列甲主分析改用 n=44，伪影样本保留。");
    // The task delivered a different answer than the one that was observed.
    db().putTask({ ...root, result: "**结论：**队列甲主分析改用 的样本量是 n=41（补一句）。" });
    const row = report(root.id, "Done: #x\n**结论：**队列甲主分析改用 的样本量是 n=41（补一句）。");
    observed(root.id, ANSWER_41, "44", "41");
    // The delivery names the text that was shown, which is not the text the check compared.
    linkDeliveredAnswer({ threadId: row.id, taskId: root.id, answer: "**结论：**队列甲主分析改用 的样本量是 n=41（补一句）。" });
    refreshTopic(root.id, { eventId: "edited" });
    expect(findingFor(root.id, /n=41/)?.unconfirmed).toBeUndefined();
  });

  test("is not marked when another task's run produced the observation", () => {
    const root = makeTask();
    const other = makeTask("tfollow02", { title: "乙项目" });
    db().putTask(root);
    db().putTask(other);
    say(root.id, "队列甲主分析改用 n=41，先按这个推进。");
    say(root.id, "更正：队列甲主分析改用 n=44，伪影样本保留。");
    db().putTask({ ...root, result: ANSWER_41 });
    const row = report(root.id, `Done: #x\n${ANSWER_41}`);
    observed(other.id, ANSWER_41, "44", "41");
    linkDeliveredAnswer({ threadId: row.id, taskId: root.id, answer: ANSWER_41 });
    refreshTopic(root.id, { eventId: "other-task" });
    expect(findingFor(root.id, /n=41/)?.unconfirmed).toBeUndefined();
  });

  test("is not marked once the person decides again after the report", () => {
    const root = makeTask();
    db().putTask(root);
    say(root.id, "队列甲主分析改用 n=41，先按这个推进。");
    say(root.id, "更正：队列甲主分析改用 n=44，伪影样本保留。");
    db().putTask({ ...root, result: ANSWER_41 });
    const row = report(root.id, `Done: #x\n${ANSWER_41}`);
    observed(root.id, ANSWER_41, "44", "41");
    linkDeliveredAnswer({ threadId: row.id, taskId: root.id, answer: ANSWER_41 });
    // The person settles the matter themselves, after the report.
    say(root.id, "按复核结果再定：队列甲主分析改用 n=60，前面两个数都作废。");
    refreshTopic(root.id, { eventId: "later-decision" });
    const decisions = topicForRoot(root.id)?.decisions ?? [];
    expect(decisions.at(-1)!.text).toContain("n=60");
    expect(findingFor(root.id, /n=41/)?.unconfirmed).toBeUndefined();
  });

  test("a report that only cites the paper is not a conflict at all", () => {
    const answer = "**结论：**论文第 4 页报告 n=31，我们的方案仍按 n=44 执行。";
    const digest = digestFor({
      ask: "现在采用的主分析样本量是多少？",
      decisions: [{ subject: "队列甲主分析改用 n= ，伪影样本保留。", state: "current", value: "44" }],
      pages: [],
    });
    // The paper's figure is not ours, and ours is stated: a comparison, not a contradiction.
    expect(observe(answer, digest).verdict).toBe("consistent");
    const root = makeTask();
    db().putTask(root);
    say(root.id, "更正：队列甲主分析改用 n=44，伪影样本保留。");
    db().putTask({ ...root, result: answer });
    const row = report(root.id, `Done: #x\n${answer}`);
    recordObservation({ taskId: root.id, runId: "r_paper", traceId: null, digest, observation: observe(answer, digest), answer });
    linkDeliveredAnswer({ threadId: row.id, taskId: root.id, answer });
    refreshTopic(root.id, { eventId: "paper" });
    expect(findingFor(root.id, /n=31/)?.unconfirmed).toBeUndefined();
  });

  test("a report that agrees with the decision is not marked", () => {
    const answer = "**结论：**队列甲主分析样本量 n=44，伪影样本排除。";
    const root = makeTask();
    db().putTask(root);
    say(root.id, "更正：队列甲主分析改用 n=44，伪影样本保留。");
    db().putTask({ ...root, result: answer });
    const row = report(root.id, `Done: #x\n${answer}`);
    observed(root.id, answer, "44", "41");
    linkDeliveredAnswer({ threadId: row.id, taskId: root.id, answer });
    refreshTopic(root.id, { eventId: "agrees" });
    expect(findingFor(root.id, /n=44/)?.unconfirmed).toBeUndefined();
  });
});

describe("what a recollection says when the record holds an unconfirmed report", () => {
  const topic = (over: Partial<RecentTopic> = {}): RecentTopic => ({
    topicId: "tp_t1",
    rootId: "t1",
    projectId: "",
    scopeId: "s",
    owner: "o",
    title: "队列甲主分析改用 n=41，先按这个推进。",
    aliases: [],
    objective: "队列甲主分析",
    constraints: [],
    findings: [],
    decisions: [],
    completed: [],
    pending: [],
    artifacts: [],
    status: "done",
    lastActiveAt: Date.now(),
    asOf: Date.now(),
    pinned: false,
    revision: 1,
    sourceWatermark: "",
    schemaVersion: 1,
    ...over,
  });
  const decisions = [
    { text: "队列甲主分析改用 n=41，先按这个推进。", refs: [{ kind: "message" as const, id: "1", version: "1" }] },
    { text: "更正：队列甲主分析改用 n=44，伪影样本保留。", refs: [{ kind: "message" as const, id: "3", version: "3" }], supersedes: "队列甲主分析改用 n=41，先按这个推进。" },
  ];

  test("the report is not the conclusion, and is named as unconfirmed", () => {
    const text = recallAnswer(
      topic({
        decisions,
        findings: [
          {
            text: "队列甲主分析改用 的样本量是 n=41。",
            refs: [{ kind: "message", id: "7", version: "7" }],
            origin: "worker",
            basis: "conclusion",
            unconfirmed: { current: "44", stated: "41", runId: "r_check" },
          },
        ],
      }),
      { lang: "zh" },
    );
    expect(text).not.toMatch(/结论：[^\n]*n=41/);
    expect(text).toContain("已定：更正：队列甲主分析改用 n=44");
    expect(text).toContain("报告（未确认，与已定不符）：队列甲主分析改用 的样本量是 n=41。");
    expect(text).toContain("本报告写 n=41，已定为 n=44");
  });

  test("the same report without the mark is still not the conclusion", () => {
    const text = recallAnswer(
      topic({
        decisions,
        findings: [{ text: "队列甲主分析改用 的样本量是 n=41。", refs: [{ kind: "message", id: "7", version: "7" }], origin: "worker", basis: "conclusion" }],
      }),
      { lang: "zh" },
    );
    // This assertion used to read `toContain("结论：…n=41")` and said out loud that it recorded a defect
    // rather than a wish: the mark was the only thing keeping a contradicting report out of the conclusion
    // slot. The defect is repaired at the ordering, not at the mark — a decision is the state whether or not
    // some run was ever checked — so the same fixture now has to show the decision first and the report as
    // a disagreement.
    expect(text).not.toMatch(/结论：[^\n]*n=41/);
    expect(text).toContain("已定：更正：队列甲主分析改用 n=44");
    expect(text).toContain("报告（与已定不一致）：队列甲主分析改用 的样本量是 n=41。");
  });

  test("a person's question is never quoted as the conclusion", () => {
    const text = recallAnswer(
      topic({
        decisions,
        findings: [
          {
            text: "再确认一次：现在采用的主分析样本量是多少？ #null:analysis=corrupt-decision",
            refs: [{ kind: "message", id: "5", version: "5" }],
            origin: "person",
            basis: "person",
          },
        ],
      }),
      { lang: "zh" },
    );
    expect(text).not.toContain("结论：");
    expect(text).toContain("已定：");
  });
});
