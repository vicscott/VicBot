import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionsOfTopic, digestFor, observe } from "../src/consistency";
import { decideContinuity } from "../src/continuity/host";
import { recallAnswer } from "../src/continuity/recall";
import type { Intent } from "../src/continuity/intent";
import { grantForTask } from "../src/context/scope";
import { planMessage } from "../src/engine/intake";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";
import { semanticTestService } from "./semantic-stub";
import { currentDecisions, refreshTopic, topicForRoot, type RecentTopic } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";

/**
 * The five repairs of M18 round 2, each with the failure it removes.
 *
 * One file, because they are one complaint: who owns the word "conclusion". A run's arithmetic was
 * allowed to outrank what the person decided, a question the person asked was listed as evidence, a
 * correct history was called a contradiction, a question about a decision was queued as work, and a
 * binding answered a subject change with whatever it was holding.
 *
 * Nothing here changes a grant, a flag default or a route. Every fixture is built through the
 * product's own writers.
 */

const me = { device: "test", scope: "full" as const };

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-repair-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
});

// The round's own temporary directories go when the round does.
afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
  rmSync(home, { recursive: true, force: true });
});

function makeTask(id: string, title: string, over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id, title, goal: title,
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto", shape: "single", route: "explore", effort: "quick", trust: "read", ceiling: "read",
    mode: "interactive", role: "explore", status: "done", statusReason: null, rootId: id, parentId: null,
    depth: 0, planKey: null, dependsOn: [], cwd: "/tmp", harness: null, designated: null, visited: ["explore"],
    escalated: false, renewals: 0, reworks: 0, loopTrips: 0, meta: {}, budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 }, tokens: 0, cacheRead: 0, inputTokens: 0, cost: 0,
    result: "**结论：** 已完成。", createdAt: now - 60_000, updatedAt: now - 60_000,
    ...over,
  } as Task;
}

function say(taskId: string, text: string, author: "person" | "host" = "person", kind: "say" | "report" = "say") {
  return db().addThread({ author, kind, text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" });
}

/** One topic with a decision and an optional report row, read back through the product's own snapshot. */
function seed(parts: { decision: string; supersedes?: string; reports?: { text: string; basis?: "conclusion" | "line" }[] }): RecentTopic {
  const task = makeTask("tdecrepair1", "队列甲主分析");
  db().putTask(task);
  say(task.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
  refreshTopic(task.id, { eventId: "r1" });
  if (parts.supersedes) say(task.id, parts.supersedes);
  const row = say(task.id, parts.decision);
  refreshTopic(task.id, { eventId: "r2" });
  for (const report of parts.reports ?? []) say(task.id, report.text, "host", "report");
  refreshTopic(task.id, { eventId: "r3" });
  void row;
  return topicForRoot(task.id)!;
}

/** The structured decision continuity now receives; no test below infers it from wording. */
function recallIntent(over: Partial<Intent> = {}): Intent {
  return { kind: "recall", language: "zh", question: true, anaphoric: false, action: false, ...over };
}

const FOLLOWUP = recallIntent({ kind: "followup", anaphoric: true });
const EXECUTE = recallIntent({ kind: "execute", question: false, anaphoric: true, action: true });

/** Two conversations in one place: a cohort's sample size, and the follow-up table's missing values. */
function twoSubjects() {
  const cohort = makeTask("tbind0001", "队列甲主分析样本量定为 n=44，伪影样本保留，按 2024 随访表复核。");
  db().putTask(cohort);
  say(cohort.id, "决定：样本量更正为 n=48，伪影样本保留。");
  refreshTopic(cohort.id, { eventId: "b1" });
  const table = makeTask("tbind0002", "随访表的缺失值统计口径");
  db().putTask(table);
  say(table.id, "决定：随访表缺失值统计口径定为：连续变量用中位数补，分类变量用众数补。");
  refreshTopic(table.id, { eventId: "b2" });
  return { cohort, table };
}

/** Structured continuity decision: the only input that says what the message is. */
function ask(taskId: string, text: string, intent: Intent = recallIntent({ quantity: "sample" })) {
  return decideContinuity({ text, intent, contextTaskId: taskId, grant: grantForTask(db().task(taskId)!), language: "zh" });
}

function understanding(over: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.95 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "what the record decided",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...over,
  };
}

function scripted(over: Partial<SemanticUnderstanding> = {}): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "repair-test",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      if (call.request.operation === "understand") return { output: understanding(over), model: "test" };
      if (call.request.operation === "rank") return { output: { order: (call.request.candidates ?? []).map((candidate) => candidate.id) }, model: "test" };
      if (call.request.operation === "answer") {
        const first = (call.request.candidates ?? [])[0];
        const body = (first?.text ?? "").split("\n").slice(1).join("\n") || first?.title || "记录中的决定";
        return { output: { format: "answer", reply: body, usedIds: first ? [first.id] : [], gaps: [], confident: true }, model: "test" };
      }
      throw new Error(`unexpected operation ${call.request.operation}`);
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

/* ------------------------------------------------------------------ C1b + P2 */

describe("the decision owns the conclusion slot", () => {
  test("a report that contradicts the decision is named as a disagreement, never promoted above it", () => {
    const topic = seed({
      decision: "决定：样本量更正为 n=48，伪影样本保留。",
      supersedes: "决定：样本量更正为 n=46，伪影样本保留。",
      reports: [{ text: "**结论：** 当前主分析样本量是 n=44。" }],
    });
    const text = recallAnswer(topic, { lang: "zh", intent: recallIntent({ quantity: "sample", subject: "队列甲主分析" }) });
    const lines = text.split("\n");
    const decided = lines.findIndex((line) => line.startsWith("已定："));
    const reported = lines.findIndex((line) => line.startsWith("报告（与已定不一致）："));
    // Order is the claim: the state comes first, the contradictory run after it.
    expect(decided).toBeGreaterThanOrEqual(0);
    expect(reported).toBeGreaterThan(decided);
    expect(text).not.toContain("结论：");
    expect(lines[decided]).toContain("n=48");
    expect(lines[reported]).toContain("n=44");
    expect(lines[reported]).toContain("本报告写 n=44，已定为 n=48");
    // The decision is still the only thing called decided: a report cannot add a second state.
    expect(lines.filter((line) => line.startsWith("已定："))).toHaveLength(1);
  });

  test("a report that restates the decision adds no line and cannot displace it", () => {
    const topic = seed({
      decision: "决定：样本量更正为 n=48，伪影样本保留。",
      reports: [{ text: "**结论：** 主分析样本量为 n=48，伪影样本保留。" }],
    });
    const text = recallAnswer(topic, { lang: "zh", intent: recallIntent({ quantity: "sample", subject: "队列甲主分析" }) });
    expect(text).toContain("已定：决定：样本量更正为 n=48");
    expect(text).not.toContain("报告（与已定不一致）");
    expect(text).not.toContain("结论：");
  });

  test("with no decision at all the report is still the conclusion, as before", () => {
    const task = makeTask("tdecrepair2", "队列乙质控");
    db().putTask(task);
    say(task.id, "队列乙质控这一轮先看口径。");
    say(task.id, "**结论：** 队列乙质控按批次分层。", "host", "report");
    refreshTopic(task.id, { eventId: "n1" });
    const text = recallAnswer(topicForRoot(task.id)!, { lang: "zh", intent: recallIntent() });
    expect(text).toContain("结论：队列乙质控按批次分层。");
  });
});

describe("the evidence list is what the answer rests on", () => {
  test("a question, a model's suggestion and a contradicting report are not sources", () => {
    const task = makeTask("tdecrepair3", "队列甲主分析");
    db().putTask(task);
    say(task.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
    refreshTopic(task.id, { eventId: "e1" });
    const decision = say(task.id, "决定：样本量更正为 n=48，伪影样本保留。");
    const question = say(task.id, "样本量要不要改成 n=52？");
    const suggestion = say(task.id, "**结论：** 建议把主分析样本量改为 n=60，统计效能更高。", "host", "report");
    const wrong = say(task.id, "**结论：** 当前主分析样本量是 n=44。", "host", "report");
    refreshTopic(task.id, { eventId: "e2" });

    // No question word at all, so `decisionSubject` is undefined: this is the branch that used to sweep
    // every finding into 依据.
    const text = recallAnswer(topicForRoot(task.id)!, { lang: "zh", intent: recallIntent() });
    const sources = text.split("\n").find((line) => line.startsWith("依据：")) ?? "";
    expect(sources).toContain(`#${decision.id}`);
    for (const row of [question, suggestion, wrong]) expect(sources).not.toContain(`#${row.id}`);
  });

  test("an acknowledgement that says nothing about the figure stays citable", () => {
    const task = makeTask("tdecrepair4", "队列甲主分析");
    db().putTask(task);
    say(task.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
    refreshTopic(task.id, { eventId: "a1" });
    say(task.id, "决定：样本量更正为 n=48，伪影样本保留。");
    const ack = say(task.id, "null harness reply.", "host", "report");
    refreshTopic(task.id, { eventId: "a2" });
    const text = recallAnswer(topicForRoot(task.id)!, { lang: "zh", intent: recallIntent() });
    const sources = text.split("\n").find((line) => line.startsWith("依据：")) ?? "";
    expect(sources).toContain(`#${ack.id}`);
    // Citable, and still not the conclusion.
    expect(text).not.toContain("结论：null harness reply.");
  });
});

/* ------------------------------------------------------------------ D1 + D3 */

describe("a history is not a contradiction", () => {
  const chain = [
    { text: "决定：队列甲主分析样本量定为 n=44，伪影样本保留。", supersedes: "" },
    { text: "决定：样本量更正为 n=46，伪影样本保留。", supersedes: "决定：队列甲主分析样本量定为 n=44，伪影样本保留。" },
    { text: "决定：样本量更正为 n=48，伪影样本保留。", supersedes: "决定：样本量更正为 n=46，伪影样本保留。" },
  ];
  const prompt = chain.map((entry) => entry.text).join("\n");

  test("the whole chain is handed to the check, oldest value included", () => {
    const facts = decisionsOfTopic({ decisions: chain }, prompt);
    expect(facts.filter((fact) => fact.state === "current").map((fact) => fact.value)).toEqual(["48"]);
    expect(facts.filter((fact) => fact.state === "superseded").map((fact) => fact.value).sort()).toEqual(["44", "46"]);
  });

  test("naming all three in one sentence is consistent, not a conflict", () => {
    const digest = digestFor({ ask: "最初定的是多少", decisions: decisionsOfTopic({ decisions: chain }, prompt), pages: [], notes: [] });
    expect(observe("结论：主分析先前定为 n=44，后更正为 n=46，现为 n=48。", digest).verdict).toBe("consistent");
    expect(observe("结论：最初是 n=44，现在按 n=48 执行。", digest).verdict).toBe("consistent");
    expect(observe("结论：主分析样本量为 n=48（此前为 n=46）。", digest).verdict).toBe("consistent");
  });

  test("the old figure asserted on its own is still a conflict", () => {
    const digest = digestFor({ ask: "现在是多少", decisions: decisionsOfTopic({ decisions: chain }, prompt), pages: [], notes: [] });
    expect(observe("结论：主分析样本量为 n=46，伪影样本保留。", digest).verdict).toBe("conflict");
    expect(observe("结论：主分析样本量用 44 就行。", digest).verdict).toBe("conflict");
  });

  test("a year beside a figure does not turn a claim into a history", () => {
    const digest = digestFor({ ask: "现在是多少", decisions: decisionsOfTopic({ decisions: chain }, prompt), pages: [], notes: [] });
    // 2024 is not one of this turn's figures, so the sentence is read as a claim about 44.
    expect(observe("结论：现在样本量是 n=44，按 2024 随访表复核。", digest).verdict).toBe("conflict");
  });

  test("a replaced decision is not called current", () => {
    const facts = decisionsOfTopic({ decisions: chain }, prompt);
    expect(facts.some((fact) => fact.state === "current" && fact.value !== "48")).toBe(false);
    expect(currentDecisions(chain.map((entry, index) => ({
      text: entry.text,
      refs: [{ kind: "message" as const, id: String(index + 1), version: String(index + 1) }],
      ...(entry.supersedes ? { supersedes: entry.supersedes, supersededRefs: [{ kind: "message" as const, id: String(index), version: String(index) }] } : {}),
    }))).map((entry) => entry.text)).toEqual([chain[2]!.text]);
  });
});

/* ------------------------------------------------------------------ A5 */

describe("a change of subject cannot borrow the binding", () => {
  test("sharing a word with the opening request is not sharing the subject", () => {
    const { cohort } = twoSubjects();
    const bound = ask(cohort.id, "队列甲主分析的样本量是多少，伪影怎么处理？");
    expect(bound.path).toBe("L0");
    // 随访表 lives in the cohort's opening request and objective — nowhere in what was decided.
    const changed = ask(cohort.id, "上次那个随访表的缺失值统计出来了吗，结果怎么样？");
    expect(changed.path).not.toBe("L0");
    expect(changed.path === "L0" ? changed.text : "").not.toContain("n=48");
    // The record knows the other subject, so the question is answered from it rather than refused.
    if (changed.path === "L2") expect(changed.text).toContain("中位数");
    // A follow-up that names something the topic did decide is still a follow-up.
    const follow = ask(cohort.id, "那伪影呢？", FOLLOWUP);
    expect(["L0", "L1"]).toContain(follow.path);
    if (follow.path === "L1") expect(follow.brief).toContain("伪影");
  });

  test("a decision-less topic keeps its own name but cannot answer a subject it never worked on", () => {
    const task = makeTask("tbind0003", "数据集更换复盘");
    db().putTask(task);
    say(task.id, "数据集更换复盘这一轮先看口径。");
    refreshTopic(task.id, { eventId: "b3" });
    const own = ask(task.id, "数据集更换复盘现在怎么样了？");
    expect(own.path).toBe("L0");
    // No decision is a yardstick for a new subject: the caller must not answer it from this topic.
    const unrelated = ask(task.id, "上次那个随访表的缺失值统计出来了吗？");
    expect(unrelated.path).not.toBe("L0");
    expect(unrelated.path === "L0" ? unrelated.text : "").not.toContain("数据集更换复盘");
    // An explicit "continue this plan" is work on the bound conversation, not a new subject.
    const run = ask(task.id, "照这个方案重跑一遍", EXECUTE);
    expect(run.path).toBe("continue");
  });
});

describe("the binding cannot answer a question it was never about", () => {
  test("a question about the follow-up table is not answered with the cohort's figure", () => {
    const { cohort } = twoSubjects();
    // Bind the cohort by asking about it — this is what set the trap.
    expect(ask(cohort.id, "队列甲主分析的样本量是多少，伪影怎么处理？").path).toBe("L0");
    const changed = ask(cohort.id, "上次那个随访表的缺失值统计出来了吗，结果怎么样？");
    // 随访表 lives in the cohort's opening request, so a naive subject test calls this the same topic.
    expect(changed.path).not.toBe("L0");
    expect(changed.path === "L0" ? changed.text : "").not.toContain("n=48");
    // The words the old subject also uses cannot be the evidence: a hit that only says 随访表 proves
    // nothing, so the record supplies only what actually mentions the missing-value rule.
    if (changed.path === "L2") expect(changed.text).toContain("中位数");
  });

  test("a genuine change of subject the record knows is still answered from the record", () => {
    const { cohort } = twoSubjects();
    ask(cohort.id, "队列甲主分析的样本量是多少，伪影怎么处理？");
    const changed = ask(cohort.id, "随访表的缺失值用哪种方法补？");
    expect(changed.path).toBe("L2");
    expect(changed.path === "L2" ? changed.text : "").toContain("中位数");
    expect(changed.path === "L2" ? changed.text : "").not.toContain("n=48");
  });

  test("a follow-up that names something the topic decided stays a recollection", () => {
    const { cohort } = twoSubjects();
    ask(cohort.id, "队列甲主分析的样本量是多少，伪影怎么处理？");
    // Both stay on this topic. Whether that is a full recollection (L0) or the short brief (L1) is the
    // existing split between "recall" and "a question about it", and neither is a change of subject.
    for (const text of ["那伪影呢？", "样本量现在是多少？"]) {
      const answer = ask(cohort.id, text, FOLLOWUP);
      expect(["L0", "L1"], text).toContain(answer.path);
    }
    const follow = ask(cohort.id, "那伪影呢？", FOLLOWUP);
    if (follow.path === "L1") expect(follow.brief ?? "").toContain("伪影");
  });
});

/* ------------------------------------------------------------------ C3 */

/** One row of evidence for one prompt: enough to answer, not enough to make its terms common. */
function seedPromptEvidence(id: string, text: string): string {
  const task = makeTask(id, "证据", { result: text });
  db().putTask(task);
  say(id, text);
  refreshTopic(id, { eventId: `prompt:${id}` });
  return id;
}

const WORK = understanding({
  intents: [{ kind: "request", confidence: 0.9 }],
  execution: { route: "explore", effort: "standard", shape: "single", web: false, research: false, chat: false },
});

async function decidePlan(text: string, context: string, decision: SemanticUnderstanding) {
  install(scripted(decision));
  return planMessage(text, { context }, me);
}

describe("a question about a decision is a question, not a job", () => {
  test("asking why a decision changed is answered from the record, in every wording", async () => {
    const prompts = [
      "为什么把样本量从 46 改成 48？",
      "样本量为什么从 46 改成了 48？",
      "当时为什么把样本量改成 48？",
      "样本量改成 48 的理由是什么？",
      "为什么要改样本量？",
    ];
    for (const [index, text] of prompts.entries()) {
      const root = seedPromptEvidence(`twhy${index}00000`, "决定：样本量更正为 n=48，伪影样本保留。");
      const plan = await decidePlan(text, root, understanding({ entities: [{ text: "样本量", type: "topic" }] }));
      expect(plan.action, text).toBe("answer");
      expect(plan.answerReply?.length ?? 0, text).toBeGreaterThan(0);
    }
    const method = seedPromptEvidence("twhy900000", "决定：校正方法改为 Holm。");
    const plan = await decidePlan("校正方法为什么改成 Holm？", method, understanding({ entities: [{ text: "校正方法", type: "topic" }] }));
    expect(plan.action).toBe("answer");
  });

  test("asking what a decision started at is answered from the record, noun or no noun", async () => {
    const prompts = [
      "队列甲主分析最初的样本量定的是多少？",
      "队列甲主分析一开始定的样本量是多少？",
      "原先定的样本量是多少？",
      "样本量最初是怎么定的？",
    ];
    for (const [index, text] of prompts.entries()) {
      const root = seedPromptEvidence(`tinitial${index}000`, "决定：样本量最初定为 n=44，伪影样本保留。");
      const plan = await decidePlan(text, root, understanding({ entities: [{ text: "样本量", type: "topic" }] }));
      expect(plan.action, text).toBe("answer");
      expect(plan.answerReply?.length ?? 0, text).toBeGreaterThan(0);
    }
    const method = seedPromptEvidence("tinitial9000", "决定：起初采用的校正方法为 Holm。");
    const plan = await decidePlan("起初采用的是哪种校正方法？", method, understanding({ entities: [{ text: "校正方法", type: "topic" }] }));
    expect(plan.action).toBe("answer");
  });

  test("a request for work stays a request, however close the words", async () => {
    const root = seedPromptEvidence("twork000001", "决定：样本量最初定为 n=44，伪影样本保留。");
    for (const text of [
      "样本量最初定的是多少？请重新跑分析。",
      "样本量最初定的是多少？请生成报告。",
      "队列甲主分析的样本量是多少？请重新跑分析。",
      "照这个方案重跑一遍",
      "一开始就生成报告",
      "发布准备好的版本",
    ]) {
      const plan = await decidePlan(text, root, WORK);
      expect(plan.action, text).toBe("task");
      expect(plan.answerReply, text).toBeUndefined();
    }
  });

  test("design advice and an unrelated why are not answered from the record", async () => {
    const root = seedPromptEvidence("tadvice0001", "决定：样本量最初定为 n=44，伪影样本保留。");
    for (const text of [
      "研究最初应该选多少人？",
      "为什么这个脚本报错了？",
      "我的显著性水平应该是多少？",
      "队列乙主分析样本量应该是多少？",
    ]) {
      const plan = await decidePlan(text, root, WORK);
      expect(plan.action, text).toBe("task");
      expect(plan.answerReply, text).toBeUndefined();
    }
  });

  test("the temporal word 一开始 carries no action by itself", async () => {
    // The word is the same in a question and a request; only the structured decision differs.
    const root = seedPromptEvidence("ttemporal01", "决定：样本量最初定为 n=44，伪影样本保留。");
    const question = await decidePlan("一开始定的样本量是多少？", root, understanding());
    expect(question.action).toBe("answer");
    const request = await decidePlan("一开始就生成报告", root, WORK);
    expect(request.action).toBe("task");
  });

  test("a personal convention question is answered, and asking for a report is not", async () => {
    const root = seedPromptEvidence("tconvention1", "我做科研分析时的显著性口径是 0.05。");
    const convention = await decidePlan("我做科研分析时的显著性口径是什么？", root, understanding());
    expect(convention.action).toBe("answer");
    const report = await decidePlan("请生成报告，说明我的显著性水平是多少？", root, WORK);
    expect(report.action).toBe("task");
    expect(report.answerReply).toBeUndefined();
  });
});
