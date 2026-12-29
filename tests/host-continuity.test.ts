import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { continuityRecords, resetContinuityRecords } from "../src/continuity/metrics";
import { boundTopic, clearBinding } from "../src/continuity/binding";
import { bindingKey, decideContinuity, resolveClarification, type ContinuityDecision } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { recallAnswer, whenLabel } from "../src/continuity/recall";
import { personalScope, recentTopics, refreshTopic, topicForRoot } from "../src/recent-topic";
import { grantForContext, grantForTask } from "../src/context/scope";
import { intakeMessage, planMessage } from "../src/engine/intake";
import { message } from "../src/engine/tasks";
import { loadHarnesses } from "../src/harness/registry";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory, remember } from "../src/wake/memory";
import { setFlag } from "../src/flags";
import { semanticTestService } from "./semantic-stub";

const me = { device: "test", scope: "full" as const };
const phone = { device: "phone", scope: "standard" as const };

/**
 * Local noon, N days before today.
 *
 * The previous value was "now minus 26 hours", which is yesterday only while the local clock reads
 * after 02:00. Taken at 01:36 it is the day *before* yesterday, so the same test failed in UTC and
 * passed in Hong Kong — a date dependency, not a behaviour. Noon has no such edge: subtracting a
 * fixed offset from it cannot cross a midnight.
 */
function localNoon(daysAgo: number): number {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(12, 0, 0, 0);
  return d.getTime();
}

const yesterday = localNoon(1);

/**
 * What a semantic decision supplies to continuity.
 *
 * Continuity no longer reads the message to decide what it is. Every test below passes the decision
 * explicitly, so a change in wording can never silently change which branch is exercised.
 */
function intent(over: Partial<Intent> = {}): Intent {
  return { kind: "recall", language: "zh", question: true, anaphoric: false, action: false, ...over };
}

const ASK = intent();
const FOLLOWUP = intent({ kind: "followup", anaphoric: true });
const EXECUTE = intent({ kind: "execute", question: false, anaphoric: true, action: true });

function grantOf(taskId: string | null): ReturnType<typeof grantForContext> {
  return taskId ? grantForTask(db().task(taskId)!) : grantForContext(null, "full");
}

/** Direct, structured continuity decision. Routing/classification is not this module's job. */
function decide(
  text: string,
  options: { context?: string | null; intent?: Intent; onlyRoot?: string; now?: number; scopes?: readonly string[] } = {},
): ContinuityDecision {
  const context = options.context ?? null;
  const decision = decideContinuity({
    text,
    intent: options.intent ?? ASK,
    contextTaskId: context,
    ...(options.onlyRoot ? { onlyRoot: options.onlyRoot } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.scopes ? { scopes: options.scopes } : {}),
    grant: options.onlyRoot ? grantOf(options.onlyRoot) : grantOf(context),
    language: "zh",
  });
  // The caller owns the span; finish it the way the intake does so the record names the branch.
  if (decision.path === "L1") {
    decision.span.setPath("L1");
    decision.span.markAccept();
  } else if (decision.path === "continue") {
    decision.span.setPath("L3");
    decision.span.markAccept();
  } else if (decision.path === "L2") {
    decision.span.setPath("L2");
    decision.span.markAnswer();
    decision.span.markAccept();
  } else if (decision.path === "L0" || decision.path === "clarify") {
    decision.span.setPath("L0");
    decision.span.markAnswer();
  }
  decision.span.finish("ok");
  return decision;
}

function understanding(over: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.95 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "what the record says",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...over,
  };
}

interface Script {
  understanding?: SemanticUnderstanding | ((request: SemanticRequest) => SemanticUnderstanding);
  rank?: (request: SemanticRequest) => unknown;
  answer?: (request: SemanticRequest) => unknown;
}

/** A scripted semantic provider: it decides the structure, the host still owns every write. */
function scripted(script: Script = {}): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "continuity-test",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      switch (call.request.operation) {
        case "understand":
          return {
            output: typeof script.understanding === "function"
              ? script.understanding(call.request)
              : script.understanding ?? understanding(),
            model: "test",
          };
        case "rank":
          return {
            output: script.rank
              ? script.rank(call.request)
              : { order: (call.request.candidates ?? []).map((candidate) => candidate.id) },
            model: "test",
          };
        case "answer":
          if (script.answer) return { output: script.answer(call.request), model: "test" };
          {
            const first = (call.request.candidates ?? [])[0];
            const body = (first?.text ?? "").split("\n").slice(1).join("\n") || first?.title || "记录中的结论";
            return {
              output: { format: "answer", reply: body, usedIds: first ? [first.id] : [], gaps: [], confident: true },
              model: "test",
            };
          }
        default:
          throw new Error(`unexpected operation ${call.request.operation}`);
      }
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

beforeAll(async () => {
  await loadHarnesses();
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetContinuityRecords();
  setSemanticServiceForTest(null);
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
});

afterAll(() => {});

/** A conversation that finished yesterday about two normalization schemes and an unrerun sample. */
function seedYesterday(): { root: string; personRow: number; reportRow: number } {
  const store = db();
  const t = {
    id: "tcont000001",
    title: "标准化流程复核",
    goal: "把 A/B 两套标准化流程对齐，并重跑样本 C",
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
    rootId: "tcont000001",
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
    result: "**结论：** A 与 B 的标准化口径不同，C 还没有重跑。",
    createdAt: yesterday,
    updatedAt: yesterday,
  } as unknown as Task;
  store.putTask(t);
  const person = store.addThread({ author: "person", kind: "say", text: "A 用 mean-centering，B 用 z-score；C 的样本标签还没对齐，先不要重跑。", taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });
  const report = store.addThread({ author: "host", kind: "report", text: "Done: 标准化流程复核\n**结论：** A 与 B 的标准化口径不同，C 还没有重跑。", taskId: t.id, cardId: null, pointer: `task:${t.id}`, delivery: "sent" });
  store.db.query("UPDATE thread SET ts = ? WHERE id IN (?, ?)").run(yesterday, person.id, report.id);
  refreshTopic(t.id, { eventId: "seed" });
  return { root: t.id, personRow: person.id, reportRow: report.id };
}

function rowsWith(text: string) {
  return db().thread().filter((row) => row.text.includes(text));
}

/**
 * A second conversation with the same subject and a different conclusion, in another folder.
 *
 * This is the shape the M16 review found in the browser: two projects running the same analysis, each
 * with its own figure. Nothing here is written by hand into a snapshot — the topics are rebuilt from
 * their own rows, exactly as the product does at runtime.
 */
function seedSibling(root: string, id: string, dir: string, personText: string, conclusion: string): string {
  const base = db().task(root)!;
  // Touched an hour later than the conversation the person is standing in. Recency is how a same-titled
  // twin wins a wide candidate pool, and the wide pool is exactly what this test forbids.
  const when = yesterday + 60 * 60_000;
  db().putTask({ ...base, id, rootId: id, cwd: dir, result: conclusion, createdAt: when, updatedAt: when } as Task);
  const person = db().addThread({ author: "person", kind: "say", text: personText, taskId: id, cardId: null, pointer: `task:${id}`, delivery: "sent" });
  const report = db().addThread({ author: "host", kind: "report", text: conclusion, taskId: id, cardId: null, pointer: `task:${id}`, delivery: "sent" });
  db().db.query("UPDATE thread SET ts = ? WHERE id IN (?, ?)").run(when, person.id, report.id);
  refreshTopic(id, { eventId: "sibling" });
  return id;
}

/**
 * The original language prompts, kept as a corpus with the structured decision each one is expected
 * to produce.
 *
 * These were local intent-classifier cases. The classifier is gone: a live semantic run must now return the
 * structure, and this corpus is what that run is checked against. The unit tests below do not match
 * words — they verify that the host follows the supplied structure (a question is answered from the
 * record, a request is dispatched) and never re-reads the sentence to overturn it.
 */
function seedCaseTask(id: string, title: string, rows: string[]): string {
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
    result: rows[0] ?? "",
    createdAt: yesterday,
    updatedAt: yesterday,
  } as unknown as Task;
  db().putTask(task);
  for (const text of rows) {
    db().addThread({ author: "person", kind: "say", text, taskId: task.id, cardId: null, pointer: `task:${task.id}`, delivery: "sent" });
  }
  db().db.query("UPDATE thread SET ts = ? WHERE task_id = ?").run(yesterday, task.id);
  refreshTopic(task.id, { eventId: `case:${id}` });
  return task.id;
}

test("a named cohort question is answered from the record, while an assignment is still work", async () => {
  const jia = seedCaseTask("tcase000001", "队列甲主分析", ["队列甲主分析的样本量是 n=44，伪影样本保留。"]);
  const yi = seedCaseTask("tcase000002", "队列乙主分析", ["队列乙主分析样本量是 n=70，伪影样本排除。"]);
  const work = seedCaseTask("tcase000003", "新的分析安排", ["这一轮按新方案执行。"]);
  const cases: { text: string; context: string; decision: SemanticUnderstanding; expect: "answer" | "task" }[] = [
    { text: "队列甲主分析的样本量是多少，伪影怎样处理？", context: jia, decision: understanding(), expect: "answer" },
    { text: "队列乙主分析样本量是多少？", context: yi, decision: understanding(), expect: "answer" },
    {
      text: "队列乙主分析样本量应该是多少？",
      context: work,
      decision: understanding({ intents: [{ kind: "request", confidence: 0.9 }], execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false } }),
      expect: "task",
    },
    {
      text: "队列甲主分析的样本量是多少？请重新跑分析。",
      context: jia,
      decision: understanding({ intents: [{ kind: "request", confidence: 0.9 }], execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false } }),
      expect: "task",
    },
  ];
  for (const entry of cases) {
    const provider = scripted({ understanding: entry.decision });
    install(provider);
    const plan = await planMessage(entry.text, { context: entry.context }, me);
    expect(plan.action, entry.text).toBe(entry.expect);
    if (entry.expect === "answer") {
      expect(plan.answerReply ?? "", entry.text).toContain("n=");
      expect(provider.calls.some((call) => call.operation === "answer"), entry.text).toBeTrue();
    } else {
      expect(plan.answerReply, entry.text).toBeUndefined();
      expect(provider.calls.some((call) => call.operation === "answer"), entry.text).toBeFalse();
    }
  }
});

test("an initial-choice or convention question is answered, a report request is work, and a paper question is not our record", async () => {
  const initial = seedCaseTask("tcase000011", "青梧项目主分析", ["青梧项目主分析最初样本量定为 n=44，因为统计效能。"]);
  const wording = seedCaseTask("tcase000012", "样本量方案", ["决定：样本量最初定为 n=44，伪影样本保留。"]);
  const method = seedCaseTask("tcase000013", "校正方法", ["决定：起初采用的校正方法为 Holm。"]);
  const convention = seedCaseTask("tcase000014", "科研分析口径", ["我做科研分析时的显著性口径是 0.05。"]);
  const work = seedCaseTask("tcase000015", "报告安排", ["这一轮按新方案执行。"]);
  const answerCases = [
    { text: "青梧项目主分析样本量最初定的是多少，为什么？", context: initial },
    { text: "样本量最初是怎么定的？", context: wording },
    { text: "起初采用的是哪种校正方法？", context: method },
    { text: "我做科研分析时的显著性口径是什么？", context: convention },
  ];
  for (const entry of answerCases) {
    install(scripted());
    const plan = await planMessage(entry.text, { context: entry.context }, me);
    expect(plan.action, entry.text).toBe("answer");
    expect(plan.answerReply?.length ?? 0, entry.text).toBeGreaterThan(0);
  }
  const workCases = [
    "样本量最初定的是多少？请重新跑分析。",
    "样本量最初定的是多少？请生成报告。",
    "研究最初应该选多少人？",
    "请生成报告，说明我的显著性水平是多少？",
  ];
  for (const text of workCases) {
    install(scripted({
      understanding: understanding({
        intents: [{ kind: "request", confidence: 0.9 }],
        execution: { route: "explore", effort: "standard", shape: "single", web: false, research: false, chat: false },
      }),
    }));
    const plan = await planMessage(text, { context: work }, me);
    expect(plan.action, text).toBe("task");
    expect(plan.answerReply, text).toBeUndefined();
  }
  // A question attributed to a paper is not a question about what this record decided. The semantic
  // decision says it cannot be answered without knowing which paper; the host must ask, not quote the
  // record's own significance convention as if it were the paper's.
  install(scripted({
    understanding: understanding({ needsClarification: true, clarification: "你指的是哪一篇论文？" }),
  }));
  const paper = await planMessage("我的论文中报告的显著性水平是多少？", { context: convention }, me);
  expect(paper.action).toBe("clarify");
  expect(paper.answerReply ?? paper.clarification ?? "").not.toContain("0.05");
});

test("Telegram connection status uses live polling, even with a matching history", async () => {
  const { recordTelegramPoll, setTelegramInstalled } = await import("../src/telegram-plugin");
  const question = "现在还连接着tg的bot吗";
  seedYesterday();
  const env = { ...process.env };
  install(scripted({
    understanding: understanding({
      intents: [{ kind: "status", confidence: 0.98 }],
      freshness: "live",
      informationNeed: "whether the Telegram bridge is connected now",
      capabilityIds: ["telegram.status"],
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    }),
  }));
  try {
    process.env.VICBOT_TELEGRAM_TOKEN = "123456789:AAbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    process.env.VICBOT_TELEGRAM_CHATS = "12345";
    setTelegramInstalled(true);
    recordTelegramPoll("ok");
    const result = await intakeMessage(question, { parallel: "client" }, me);
    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("最近一次消息轮询成功");
    recordTelegramPoll("failed");
    expect((await intakeMessage(question, { parallel: "client" }, me)).answer?.text).toContain("轮询失败");
  } finally {
    recordTelegramPoll("stopped");
    process.env = env;
  }
});

test("yesterday's conclusion is answered from the record: no model, no triage, no worker, no search", () => {
  const { root } = seedYesterday();
  const tasksBefore = (db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
  const runsBefore = (db().db.query("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c;

  const decision = decide("昨天那个标准化的问题怎么样了？", { context: root });
  expect(decision.path).toBe("L0");
  const answer = decision.path === "L0" ? decision.text : "";
  // The conclusion, the unfinished step and the sources, in the words of the record.
  expect(answer).toContain("A 与 B 的标准化口径不同");
  expect(answer).toContain("C 还没有重跑");
  expect(answer).toContain("昨天");
  expect(answer).toContain("依据");

  // Nothing external ran. This is the whole point of L0.
  expect((db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(tasksBefore);
  expect((db().db.query("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c).toBe(runsBefore);
  const last = continuityRecords().at(-1)!;
  expect(last.path).toBe("L0");
  expect(last.calls).toEqual({ model: 0, triage: 0, worker: 0, retrieval: 0 });
  expect(last.candidates).toBeGreaterThan(0);
  expect(last.readMs).not.toBeNull();
  expect(last.answerMs).not.toBeNull();
  expect(last.scopeHits.length).toBeGreaterThan(0);
});

test("a snapshot that another device moved past is re-read before it is spoken", () => {
  const { root } = seedYesterday();
  // On another device the run happened after the snapshot was taken.
  const after = Date.now() - 60_000;
  db().patchTask(root, { updatedAt: after, result: "**结论：** C 已重跑，弃风率 4%；A/B 口径已统一。" });
  db().addThread({ author: "host", kind: "report", text: "**结论：** C 已重跑，弃风率 4%；A/B 口径已统一。", taskId: root, cardId: null, pointer: `task:${root}`, delivery: "sent" });

  const decision = decide("昨天那个标准化的事怎么样了？", { context: root });
  expect(decision.path).toBe("L0");
  const answer = decision.path === "L0" ? decision.text : "";
  expect(answer).toContain("C 已重跑");
  expect(answer).toContain("4%");
  expect(answer).not.toContain("C 还没有重跑");
  expect(continuityRecords().at(-1)!.fallbackReason).toMatch(/new messages|changed/);
});

test("a follow-up asks one lightweight turn, and that turn reads the brief and nothing else", () => {
  const { root } = seedYesterday();
  decide("昨天那个标准化的问题怎么样了？", { context: root });
  const follow = decide("为什么标准化会造成差别？", { context: root, intent: FOLLOWUP });
  expect(follow.path).toBe("L1");
  const brief = follow.path === "L1" ? follow.brief : "";
  const task = {
    ...db().task(root)!,
    id: "tcont000002",
    title: "为什么标准化会造成差别？",
    goal: "为什么标准化会造成差别？",
    status: "queued" as const,
    meta: { continuityPath: "L1", continuityBrief: brief },
  };
  const bundle = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "为什么标准化会造成差别？" });
  // The brief is present, and the long-term catalogue is not: the level exists to bound the read.
  expect(brief).toContain("TOPIC: 标准化流程复核");
  expect(bundle.memory).toContain("标准化流程复核");
  expect(bundle.memory).not.toContain("memory-catalog");
  expect(bundle.memory).not.toContain("Long-term notes that match this task");
  expect(continuityRecords().at(-1)!.path).toBe("L1");
  // Queued is not run. The turn is counted at the boundary where a harness actually starts, so at
  // decision time the honest number is zero.
  expect(continuityRecords().at(-1)!.calls).toEqual({ model: 0, triage: 0, worker: 0, retrieval: 0 });
  expect((db().db.query("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c).toBe(0);
  // The same structured follow-up, said as a bare reference to the topic just read.
  const anaphoric = decide("接着上次那个话题", { context: root, intent: FOLLOWUP });
  expect(["L0", "L1"]).toContain(anaphoric.path);
});

test("an execution request that refers back is dispatched as work in that conversation, not answered", async () => {
  const { root } = seedYesterday();
  const provider = scripted({
    understanding: understanding({
      intents: [{ kind: "request", confidence: 0.95 }],
      relation: "followup",
      references: [{ text: "那个会话", targetId: root }],
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    }),
  });
  install(provider);
  const plan = await planMessage("好，重跑 C", { context: root }, me);
  expect(plan.action).toBe("followup");
  expect(plan.targetTaskId).toBe(root);
  const result = await intakeMessage("好，重跑 C", { context: root }, me);
  // Work on an existing conversation is a note for its next turn, not a new task and never a summary.
  expect(result.note).toBeDefined();
  expect(result.note!.taskId).toBe(root);
  expect(result.answer).toBeUndefined();
  expect(db().notes(root).length).toBeGreaterThan(0);
  // The semantic decision selected the conversation; the message is still not a second task.
  expect(db().tasks().filter((task) => task.status !== "cancelled" && task.parentId === null && task.id !== root)).toHaveLength(0);
  expect((db().db.query("SELECT COUNT(*) AS c FROM runs").get() as { c: number }).c).toBe(0);
});

test("two plausible topics are a question, and the answer opens exactly the one chosen", () => {
  const { root: first } = seedYesterday();
  const second = { ...db().task(first)!, id: "tcont000002", rootId: "tcont000002", title: "标准化流程复核（第二组）", updatedAt: yesterday - 1000 };
  db().putTask(second);
  const row = db().addThread({ author: "person", kind: "say", text: "第二组的标准化也先对齐口径，样本 C 还没有重跑。", taskId: second.id, cardId: null, pointer: null, delivery: "sent" });
  const reply = db().addThread({ author: "host", kind: "report", text: "**结论：** 第二组同样先对齐口径，C 还没有重跑。", taskId: second.id, cardId: null, pointer: null, delivery: "sent" });
  db().db.query("UPDATE thread SET ts = ? WHERE id IN (?, ?)").run(yesterday - 1000, row.id, reply.id);
  refreshTopic(second.id, { eventId: "seed2" });

  const asked = decide("昨天那个标准化的事怎么样了？");
  expect(asked.path).toBe("clarify");
  const text = asked.path === "clarify" ? asked.text : "";
  expect(text).toContain("哪一件");
  expect(text).toContain("1.");
  expect(text).toContain("2.");
  // Choosing by a word from the title, which is how a person answers without counting.
  const chosen = resolveClarification({ topicId: "tp_tcont000002" }, null, "full");
  expect(chosen?.topic.rootId).toBe("tcont000002");
  // And the number the list printed chooses the topic printed beside it. A live binding would
  // (correctly) continue the topic just chosen, so the second question starts from a fresh one.
  clearBinding(bindingKey(null));
  decide("昨天那个标准化的事怎么样了？");
  const byNumber = resolveClarification({ ordinal: 1 }, null, "full");
  expect(byNumber?.topic.rootId).toBe("tcont000001");
});

test("a message that matches nothing falls through to the existing router", async () => {
  seedYesterday();
  const decision = decide("把这个月的报销单据整理成一张表", { intent: intent({ kind: "chat", question: false }) });
  expect(decision.path).toBe("none");
  // With a structured "work" decision the same message becomes a task; the host never guesses it back
  // into a recollection because the record happens to share a word.
  install(scripted({
    understanding: understanding({
      intents: [{ kind: "request", confidence: 0.9 }],
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    }),
  }));
  const result = await intakeMessage("把这个月的报销单据整理成一张表", {}, me);
  expect(result.answer).toBeUndefined();
  expect(result.task).toBeDefined();
});

test("a fresh conversation does not inherit the binding", async () => {
  const { root } = seedYesterday();
  decide("昨天那个标准化的问题怎么样了？", { context: root });
  expect(boundTopic(bindingKey(null))?.topicId ?? boundTopic(bindingKey(root))?.topicId).toBe(`tp_${root}`);
  install(scripted({
    understanding: understanding({
      intents: [{ kind: "request", confidence: 0.9 }],
      relation: "followup",
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    }),
  }));
  const result = await intakeMessage("为什么标准化会造成差别？", { fresh: true, context: root }, me);
  expect(result.task).toBeDefined();
  expect(result.task!.id).not.toBe(root);
  expect(result.note).toBeUndefined();
});

test("a status question is answered from the store and never becomes a recollection or a run", async () => {
  const { root } = seedYesterday();
  const tasksBefore = (db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
  const decision = decide("现在跑完了吗？", { context: root, intent: intent({ kind: "status" }) });
  expect(decision.path).toBe("none");

  install(scripted({
    understanding: understanding({
      intents: [{ kind: "status", confidence: 0.98 }],
      freshness: "live",
      capabilityIds: ["system.status"],
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    }),
  }));
  const result = await intakeMessage("现在跑完了吗？", { context: root }, me);
  expect(result.task).toBeUndefined();
  expect(result.answer?.text.length ?? 0).toBeGreaterThan(0);
  expect((db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(tasksBefore);
  const host = rowsWith("标准化").filter((row) => row.author === "host");
  expect(host.length).toBeGreaterThan(0);
});

test("turning continuity retrieval off bypasses the record answer, not the message", () => {
  const task = db().task("tcont000001") ?? ({
    id: "tcont000001", title: "科研分析口径复核", goal: "科研分析口径复核",
    contract: { acceptance: [], constraints: [], artifacts: [] }, contractTier: "auto", shape: "single",
    route: "explore", effort: "quick", trust: "read", ceiling: "read", mode: "interactive", role: "explore",
    status: "done", statusReason: null, rootId: "tcont000001", parentId: null, depth: 0, planKey: null,
    dependsOn: [], cwd: "/tmp", harness: null, designated: null, visited: ["explore"], escalated: false,
    renewals: 0, reworks: 0, loopTrips: 0, meta: {}, budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 }, tokens: 0, cacheRead: 0, inputTokens: 0, cost: 0,
    result: "", createdAt: Date.now(), updatedAt: Date.now(),
  } as unknown as Task);
  db().putTask(task);
  remember(task.id, {
    key: "科研分析显著性口径",
    subject: "科研分析显著性口径",
    text: "我做科研分析时的显著性口径是 0.05。",
    scope: "long",
    visibility: "project",
    origin: "person",
  });
  const before = decide("科研分析显著性口径是怎么定的？", { intent: intent({ period: "initial" }), scopes: grantOf(task.id).scopes });
  expect(before.path).toBe("L2");
  setFlag("continuity.retrieval", false);
  try {
    const after = decide("科研分析显著性口径是怎么定的？", { intent: intent({ period: "initial" }), scopes: grantOf(task.id).scopes });
    expect(after.path).toBe("none");
  } finally {
    setFlag("continuity.retrieval", null);
  }
});

test("explicitly targeted recall stays in the destination without dispatching a note", () => {
  const { root } = seedYesterday();
  const decision = decide("昨天那个标准化的问题怎么样了？", { onlyRoot: root });
  expect(decision.path).toBe("L0");
  expect(decision.path === "L0" ? decision.text : "").toContain("C 还没有重跑");
  expect(db().thread().filter((row) => row.text.includes("昨天那个标准化的问题怎么样了？"))).toHaveLength(0);
});

test("repeating a question after another client adds a result uses the new evidence", () => {
  const { root } = seedYesterday();
  const q = "昨天那个标准化的问题怎么样了？";
  const old = decide(q, { context: root });
  expect(old.path === "L0" ? old.text : "").toContain("还没有重跑");
  const text = "C 已重跑，准确率 86%。";
  db().patchTask(root, { result: text, updatedAt: Date.now() });
  db().addThread({ author: "host", kind: "report", taskId: root, text, delivery: "sent", pointer: null, cardId: null });
  const latest = decide(q, { context: root });
  const latestText = latest.path === "L0" ? latest.text : "";
  expect(latestText).toContain("86%");
  // The first read after another device wrote had to rebuild the snapshot; that rebuild is recorded.
  expect(continuityRecords().at(-1)?.fallbackReason).toBeTruthy();
  // Asking again after the record settled reads the same current evidence and does not cache the
  // pre-correction answer.
  const again = decide(q, { context: root });
  expect(again.path === "L0" ? again.text : "").toContain("86%");
  expect(continuityRecords().at(-1)?.fallbackReason).toBeNull();
});

test("the same request under one client id is one answer; the same words from another device are another", async () => {
  const { root } = seedYesterday();
  const q = "昨天那个标准化的问题怎么样了？";
  install(scripted());
  const first = await intakeMessage(q, { context: root, clientMsgId: "client-message-1" }, me);
  // The question and the answer were written where the person asked them.
  expect(first.row!.taskId).toBe(root);
  expect(first.answer!.taskId).toBe(root);
  const retry = await intakeMessage(q, { context: root, clientMsgId: "client-message-1" }, me);
  expect(retry.replayed).toBeTrue();
  expect(retry.answer!.id).toBe(first.answer!.id);
  expect(rowsWith(q).filter((row) => row.author === "person")).toHaveLength(1);
  // A separate delivery from another device is a separate question, not a replay of this one.
  const other = await intakeMessage(q, { context: root }, phone);
  expect(other.answer!.id).not.toBe(first.answer!.id);
  expect(rowsWith(q).filter((row) => row.author === "person")).toHaveLength(2);
});

test("the binding survives a restart, because it is stored with the record", () => {
  const dir = mkdtempSync(join(tmpdir(), "vicbot-continuity-"));
  const path = join(dir, "vicbot-v1.db");
  const previous = process.env.VICBOT_HOME;
  process.env.VICBOT_HOME = dir;
  try {
    useStore(new Store(path));
    seedTemplates();
    ensureMemory();
    seedYesterday();
    const answer = decide("昨天那个标准化的问题怎么样了？");
    expect(answer.path).toBe("L0");
    expect(answer.path === "L0" ? answer.text : "").toContain("C 还没有重跑");
    useStore(new Store(path));
    const bound = boundTopic(bindingKey(null));
    expect(bound).not.toBeNull();
    expect(bound!.topicId).toBe("tp_tcont000001");
    const follow = decide("为什么标准化会造成差别？", { intent: FOLLOWUP });
    expect(follow.path).toBe("L1");
    expect(follow.path === "L1" ? follow.brief : "").toContain("标准化流程复核");
  } finally {
    if (previous === undefined) delete process.env.VICBOT_HOME;
    else process.env.VICBOT_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a conclusion reached at 23:50 is still yesterday's when it is read at 00:10", () => {
  // The boundary the calendar has and a fixed offset does not: same twelve hours apart, different
  // local days. A label that used elapsed time would call this "10 minutes ago" and lose the date the
  // person is asking about.
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const today = midnight.getTime();
  const lateYesterday = today - 10 * 60_000; // 23:50 the previous local day
  const justAfterMidnight = today + 10 * 60_000; // 00:10 today
  expect(whenLabel(lateYesterday, justAfterMidnight, "zh")).toContain("昨天");
  expect(whenLabel(lateYesterday, justAfterMidnight, "en")).toContain("yesterday");
  // The same instant read five minutes earlier is still that evening, and the label says so: what the
  // label describes is the day of the thing being recalled, not the hour it is being read.
  expect(whenLabel(lateYesterday, lateYesterday + 5 * 60_000, "zh")).toContain("今天");

  const { root } = seedYesterday();
  db().patchTask(root, { updatedAt: lateYesterday });
  db().db.query("UPDATE thread SET ts = ? WHERE task_id = ?").run(lateYesterday, root);
  refreshTopic(root, { eventId: "midnight" });
  const topic = recentTopics({ scopes: [personalScope("local")], now: justAfterMidnight, limit: 20 }).find((entry) => entry.rootId === root)!;
  const answered = recallAnswer(topic, { now: justAfterMidnight, lang: "zh", verified: true, intent: ASK });
  expect(answered).toContain("昨天");
  expect(answered).toContain("A 与 B 的标准化口径不同");
});

test("a question asked inside one conversation is answered from that conversation, not its twin", () => {
  const { root } = seedYesterday();
  // The same subject in another folder, with a figure that must never appear in the first.
  seedSibling(root, "tcont000002", "/tmp/other-folder", "A 用 mean-centering，样本量 n=87，标记 BETA77。", "**结论：** 样本量 n=87，标记 BETA77。");

  const inside = decide("上次那个标准化的事怎么样了？", { context: root, intent: intent({ quantity: "sample" }) });
  expect(inside.path).toBe("L0");
  const answer = inside.path === "L0" ? inside.text : "";
  // Answered, not deflected: before the narrowing the personal candidate pool offered both
  // conversations and a subject-less follow-up became "which one?" while this conversation was open.
  expect(answer).toContain("A 与 B 的标准化口径不同");
  expect(answer).not.toContain("BETA77");
  expect(answer).not.toContain("n=87");

  // From Home there is no conversation to be inside of, so the wide pool is used — and with two
  // same-titled twins a subject-less follow-up resolves by recency. That is a guess, so the answer has
  // to name the conversation it came from: the person can then see it is not the one they meant. Asking
  // "which one?" needs two *different* names in the message, which a shared title cannot provide
  // (reported as a limitation, not fixed here).
  const fromHome = decide("上次那个标准化的事怎么样了？", { intent: intent({ quantity: "sample" }) });
  const text = fromHome.path === "L0" ? fromHome.text : fromHome.path === "clarify" ? fromHome.text : "";
  const asked = fromHome.path === "clarify";
  expect(asked || text.includes("#tcont000002") || text.includes(`#${root}`)).toBe(true);
});

test("a queued note is part of what \"not done\" means", () => {
  const { root } = seedYesterday();
  message(root, "等 C 的标签对齐后再重跑", "push", me);
  refreshTopic(root, { eventId: "note-1" });
  const topic = topicForRoot(root)!;
  // The pending note is durable topic state, and the recollection says it in the person's words.
  expect(topic.pending).toContain("等 C 的标签对齐后再重跑");
  const answer = recallAnswer(topic, { lang: "zh", intent: ASK });
  expect(answer).toContain("未完成");
  expect(answer).toContain("等 C 的标签对齐后再重跑");
});
