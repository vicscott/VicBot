import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { currentDecisions, recoverDecisionHistory, refreshTopic, readTopic, topicBrief, type RecentTopic, type TopicQuestionHint } from "../src/recent-topic";
import { recallAnswer } from "../src/continuity/recall";
import { topicLanguage } from "../src/continuity/host";
import type { Task } from "../src/types";

/**
 * What "what did we decide" says after somebody corrects the decision.
 *
 * M16's recollection repeated the figure a person had already corrected away, cited a report that said
 * "null harness reply.", and never recorded the correction as anything. Two causes, both here:
 * findings were appended worker-then-person (so the person's later sentence sat *before* an older
 * report in the list) and a labelled report always won the conclusion slot; and a correction was stored
 * as one more finding, so nothing could say "this replaced that".
 */

const ORIGINAL = { ...process.env };

/** The structured hint a semantic caller supplies; recall may read it once the caller is aligned. */
const recall = (topic: RecentTopic, options: Parameters<typeof recallAnswer>[1] & { hint?: TopicQuestionHint }) =>
  recallAnswer(topic, options);

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-decision-"));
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
  const base: Task = {
    id: "tcohort001",
    title: "队列甲主分析样本量 n=41",
    goal: "队列甲主分析样本量 n=41",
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
  };
  return { ...base, ...over } as Task;
}

function say(taskId: string, text: string, author: "person" | "host" = "person", kind: "say" | "report" = "say") {
  return db().addThread({ author, kind, text, taskId, cardId: null, pointer: "task:" + taskId, delivery: "sent" });
}

test("a report repeating a person's decision cannot become the target of their next correction", () => {
  const t = task({ title: "主分析", goal: "核对样本量" });
  db().putTask(t);
  const original = say(t.id, "决定：样本量改为 n=44。");
  say(t.id, "**结论：**队列甲主分析样本量 n=44，保留伪影。", "host", "report");
  const revised = say(t.id, "更正：主分析样本量改为 n=46，保留伪影。");
  const { topic } = refreshTopic(t.id, { eventId: "repeated-decision" });
  const active = currentDecisions(topic!.decisions);
  expect(active.map(d => d.text)).toEqual([revised.text]);
  expect(active[0]?.supersededRefs?.[0]?.id).toBe(String(original.id));
});

/** One study, one correction: n=41 excluded artefacts, then n=44 with artefacts kept. */
function correctedStudy() {
  const t = task();
  db().putTask(t);
  say(t.id, "队列甲主分析样本量：今天定下 n=41，排除 3 例伪影，下一步核对 2024 随访表。");
  say(t.id, "**结论：**队列甲主分析样本量 n=41，3 例伪影样本排除，主分析为主分析。", "host", "report");
  say(t.id, "影像子集用哪一个？只保留 3T 的那一批吗。");
  const ack = say(t.id, "null harness reply.", "host", "report");
  const correction = say(t.id, "更正：队列甲主分析改用 n=44，保留伪影样本，改做敏感性分析。");
  const { topic } = refreshTopic(t.id, { eventId: "e1" });
  return { task: t, topic: topic!, correction, ack };
}

test("a correction is a decision that names the conclusion it replaced", () => {
  const { topic, correction } = correctedStudy();
  expect(topic.decisions).toHaveLength(1);
  const decision = topic.decisions[0]!;
  expect(decision.text).toContain("n=44");
  expect(decision.refs[0]!.id).toBe(String(correction.id));
  // The replaced value is the last conclusion anybody labelled, not whatever row happened to be newest:
  // quoting an acknowledgement there names nothing.
  expect(decision.supersedes).toContain("n=41");
  expect(decision.supersedes).not.toContain("null harness reply");
  // It is a decision, not one more finding: the same sentence twice would be two sources for one claim.
  expect(topic.findings.some((finding) => finding.text.includes("n=44"))).toBe(false);
});

test("a progress note does not replace the source of the original decision after compression", () => {
  const t = task();
  db().putTask(t);
  const first = say(t.id, "决定：主分析样本量采用 n=41，因为排除伪影样本。");
  say(t.id, "已记录。", "host", "report");
  say(t.id, "补充记录：已核对原始影像。");
  const correction = say(t.id, "更正：主分析样本量改用 n=44，因为复核后保留伪影样本。");
  const { topic } = refreshTopic(t.id, { eventId: "progress" });
  const text = recallAnswer({ ...topic!, findings: [] }, { lang: "zh" });
  expect(text).toContain("原结论（已更正）：决定：主分析样本量采用 n=41，因为排除伪影样本。");
  expect(text).toContain(`依据：消息 #${correction.id}、消息 #${first.id}`);
  expect(topic!.decisions).toHaveLength(1);
});

test("a correction never relabels an unrelated progress note as a superseded conclusion", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "已记录。", "host", "report");
  say(t.id, "补充记录：已核对原始影像。");
  say(t.id, "更正：主分析样本量改用 n=44。");
  const { topic } = refreshTopic(t.id, { eventId: "unrelated" });
  expect(recallAnswer(topic!, { lang: "zh" })).not.toContain("原结论（已更正）");
});

test("interleaved corrections preserve each decision and its original source", () => {
  const t = task();
  db().putTask(t);
  const first = say(t.id, "决定：主分析样本量采用 n=41，因为排除伪影。");
  say(t.id, "已记录。", "host", "report");
  const method = say(t.id, "决定：主分析多重校正采用 BH。");
  const middle = say(t.id, "更正：主分析样本量改为 n=44，保留伪影。");
  const current = say(t.id, "更正：主分析样本量改为 n=46，新增两例。");
  say(t.id, "更正：主分析多重校正改用 Holm。");
  const { topic } = refreshTopic(t.id, { eventId: "chain" });
  const [a,b,c] = topic!.decisions;
  expect(a!.supersedes).toContain("n=41");
  expect(b!.supersedes).toContain("n=44");
  expect(c!.supersedes).toContain("BH");
  expect(c!.supersededRefs?.[0]?.id).toBe(String(method.id));
  const text = recall(topic!, { lang: "zh", question: "主分析样本量最初怎么定的？", hint: { decision: "sample", initial: true } });
  expect(text).toContain("最初决定：决定：主分析样本量采用 n=41，因为排除伪影。");
  expect(text).toContain("已定：更正：主分析样本量改为 n=46");
  expect(text).toContain("原结论（已更正）：更正：主分析样本量改为 n=44");
  expect(text).toContain(`依据：消息 #${current.id}、消息 #${middle.id}、消息 #${first.id}`);
  expect(text).not.toContain("Holm");
  expect(text.split("\n").find(l => l.startsWith("依据："))).toBe(
    `依据：消息 #${current.id}、消息 #${middle.id}、消息 #${first.id}`,
  );
  const brief = topicBrief(topic!).split("\n").find(l => l.startsWith("DECISIONS:"))!;
  expect(brief).not.toContain("n=41");
  expect(brief).toContain("n=46");
  expect(brief).toContain("Holm");
});

test("bounded decision recovery requires the same scope, fresh rows and an unexpired topic", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "决定：主分析样本量定为 n=41。");
  say(t.id, "已记录。", "host", "report");
  say(t.id, "更正：主分析样本量改为 n=44。");
  say(t.id, "更正：主分析样本量改为 n=46。");
  for (let i = 0; i < 6; i++) {
    say(t.id, `图表${i}改用横版。`);
    refreshTopic(t.id, { eventId: `layout-${i}` });
  }
  const topic = refreshTopic(t.id, { eventId: "last" }).topic!;
  const question = "主分析样本量最初怎么定的？";
  const grant = { knowledge: true, scopes: [topic.scopeId] };
  const now = Date.now();
  expect(topic.decisions).toHaveLength(6);
  expect(recoverDecisionHistory(topic, question, undefined, now)).toBe(topic);
  expect(recoverDecisionHistory(topic, question, { ...grant, knowledge: false }, now)).toBe(topic);
  expect(recoverDecisionHistory(topic, question, { ...grant, scopes: [] }, now)).toBe(topic);
  expect(recoverDecisionHistory(topic, question, grant, now + 31 * 86400000)).toBe(topic);
  const restored = recoverDecisionHistory(topic, question, grant, now, { decision: "sample", initial: true });
  const answer = recall(restored, { lang: "zh", question, hint: { decision: "sample", initial: true } });
  expect(answer).toContain("最初决定：决定：主分析样本量定为 n=41");
  expect(answer).toContain("已定：更正：主分析样本量改为 n=46");
  expect(readTopic(topic.topicId)!.decisions).toEqual(topic.decisions);
  say(t.id, "更正：主分析样本量改为 n=52。");
  expect(recoverDecisionHistory(topic, question, grant, now)).toBe(topic);
});

test("a correction of the person's own sentence names what it replaced", () => {
  const t = task();
  db().putTask(t);
  // The initial figure is the person's own sentence with no labelled report above it. "What did we
  // decide" then has to name a statement, and the only copy of that statement is the finding the
  // correction arrived too early to see.
  say(t.id, "队列甲主分析样本量定 n=41，排除 3 例伪影。");
  say(t.id, "null harness reply.", "host", "report");
  const correction = say(t.id, "更正：队列甲主分析样本量改为 n=44，保留伪影做敏感性分析。");
  const { topic } = refreshTopic(t.id, { eventId: "e-person" });
  const decision = topic!.decisions.at(-1)!;
  expect(decision.text).toContain("n=44");
  expect(decision.refs[0]!.id).toBe(String(correction.id));
  expect(decision.supersedes ?? "").toContain("n=41");
});

test("findings follow the record, not the order they were collected in", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "先看 A 和 B 的口径。");
  say(t.id, "**结论：**A 与 B 口径不同。", "host", "report");
  const later = say(t.id, "再看 C：样本标签对不上。");
  const { topic } = refreshTopic(t.id, { eventId: "e1" });
  const person = topic!.findings.filter((finding) => finding.origin === "person");
  expect(person.at(-1)!.refs[0]!.id).toBe(String(later.id));
  // Every finding is in row order, whichever side of the conversation produced it.
  const order = topic!.findings.map((finding) => Number(finding.refs[0]!.id));
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

test("the same conclusion said twice is one finding, cited once", () => {
  const t = task();
  db().putTask(t);
  const first = say(t.id, "**结论：**C 还没有重跑。", "host", "report");
  say(t.id, "**结论：**C 还没有重跑。", "host", "report");
  const { topic } = refreshTopic(t.id, { eventId: "e1" });
  expect(topic!.findings).toHaveLength(1);
  expect(topic!.findings[0]!.refs[0]!.id).toBe(String(first.id));
});

test("a recollection after a correction states the correction and marks the old figure", () => {
  const { topic } = correctedStudy();
  const text = recallAnswer(topic, { lang: "zh" });
  const lines = text.split("\n");
  const decided = lines.find((line) => line.startsWith("已定："))!;
  expect(decided).toContain("n=44");
  expect(decided).toContain("取代");
  // No line presents the corrected-away figure as the state, apart from the heading (the conversation's
  // first request) and the "replaces" clause.
  const state = lines.filter((line) => /^(?:结论|已定|下一步|未完成|变更)[:：]/.test(line));
  expect(state.join(" ")).not.toContain("结论：队列甲主分析样本量 n=41");
  const old = lines.find((line) => line.startsWith("原结论"))!;
  expect(old).toContain("n=41");
  expect(old).toContain("已更正");
});

test("the recollection cites the correction first", () => {
  const { topic, correction } = correctedStudy();
  const text = recallAnswer(topic, { lang: "zh" });
  const sources = text.split("\n").find((line) => line.startsWith("依据："))!;
  expect(sources.startsWith("依据：消息 #" + correction.id)).toBe(true);
});

test("without a correction the newest conclusion is the answer, as before", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "先看口径。");
  say(t.id, "**结论：**C 还没有重跑。", "host", "report");
  const newer = say(t.id, "C 已重跑，准确率 86%。", "host", "report");
  const { topic } = refreshTopic(t.id, { eventId: "e1" });
  const text = recallAnswer(topic!, { lang: "zh" });
  expect(text).toContain("86%");
  expect(topic!.findings.at(-1)!.refs[0]!.id).toBe(String(newer.id));
});

test("an acknowledgement is cited but never promoted over a decision", () => {
  const { topic, ack } = correctedStudy();
  const text = recallAnswer(topic, { lang: "zh" });
  expect(text).not.toContain("结论：null harness reply.");
  expect(text).not.toContain("已定：null harness reply.");
  // It stays citable: it is the report the correction produced, and a reader may want to open it.
  const sources = text.split("\n").find((line) => line.startsWith("依据：")) ?? "";
  expect(sources).toContain("#" + ack.id);
});

test("a person's question is never quoted back as the earlier conclusion", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "**结论：**n=41。", "host", "report");
  say(t.id, "那现在主分析用的是哪一版样本量？");
  say(t.id, "更正：改用 n=44。");
  const { topic } = refreshTopic(t.id, { eventId: "e1" });
  const text = recallAnswer(topic!, { lang: "zh" });
  const old = text.split("\n").find((line) => line.startsWith("原结论")) ?? "";
  expect(old).toContain("n=41");
  expect(old).not.toContain("哪一版样本量");
});

test("a recollection answers in the language of the work, not of a one-character reply", () => {
  const { topic } = correctedStudy();
  expect(topicLanguage(topic, "en")).toBe("zh");
  expect(topicLanguage(topic, "zh")).toBe("zh");
  // An English conversation keeps English even when the reply is a number.
  const english = { ...topic, title: "cohort alpha sample size n=44", decisions: [] } as RecentTopic;
  expect(topicLanguage(english, "en")).toBe("en");
});

test("the brief carries the decision and says what it replaced", () => {
  const { topic } = correctedStudy();
  const brief = topicBrief(topic);
  expect(brief).toContain("DECISIONS:");
  expect(brief).toContain("n=44");
  expect(brief).toContain("replaces");
});

test("a second refresh does not duplicate the decision", () => {
  const { task: t, correction } = correctedStudy();
  const again = refreshTopic(t.id, { eventId: "e2" }).topic!;
  expect(again.decisions).toHaveLength(1);
  expect(again.decisions[0]!.refs[0]!.id).toBe(String(correction.id));
  const stored = readTopic(again.topicId)!;
  expect(stored.decisions).toHaveLength(1);
});
