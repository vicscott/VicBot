import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { resetFlags, setFlag } from "../src/flags";
import { grantForContext } from "../src/context/scope";
import { decideContinuity } from "../src/continuity/host";
import { deliverContinuityDecision } from "../src/continuity/delivery";
import type { Intent } from "../src/continuity/intent";
import { intakeMessage, planMessage } from "../src/engine/intake";
import { writePage } from "../src/wiki";
import { renderRetrievalAnswer, supportsQuestion } from "../src/continuity/answer";
import type { RetrievalHit } from "../src/knowledge/retrieve";
import { personalScope } from "../src/recent-topic";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";
import type { Task } from "../src/types";

test("distinct conversations with the same study name retain their own citations", () => {
  const entry = (ref: string, snippet: string): RetrievalHit => ({ id: `thread:${ref}`, kind: "message", title: "队列甲主分析",
    snippet, at: 1, state: "verbatim", scope: `conv:study-${ref}`, why: [], score: 1, ref });
  const a = entry("4", "决定：样本量更正为 n=46，伪影样本保留。");
  const b = entry("9", "决定：样本量更正为 n=58，伪影样本排除。");
  const text = renderRetrievalAnswer([b, a], "zh");
  expect(text).toContain("请确认你指的是哪一项");
  expect(text).toContain(`消息 #4)\n   ${a.snippet}`);
  expect(text).toContain(`消息 #9)\n   ${b.snippet}`);
  expect(renderRetrievalAnswer([a], "zh")).not.toContain("请确认");
});

test("a matching quote cannot erase the partial withdrawal of another source", () => {
  const base: RetrievalHit = { id: "note:1", kind: "note", title: "样本量", snippet: "主分析 n=46。", at: 1,
    state: "current", scope: personalScope("local"), why: [], score: 1, ref: "note-1" };
  const answer = renderRetrievalAnswer([base, { ...base, id: "wiki:2", kind: "wiki", ref: "page-2", state: "partial" }], "zh");
  expect(answer).toContain("来源部分撤回");
  expect(answer).toContain("来源：note-1、page-2");
});

test("a sample count cannot be supplied by a year, duration, percentage or unresolved question", () => {
  const supports = (snippet: string) => supportsQuestion({ snippet } as RetrievalHit, { quantity: "sample" } as const);
  for (const text of ["显著性水平为5%", "随访12周", "研究于2024年完成", "样本量待定", "样本量是多少？", "样本量的误差上限为 5%", "n=0.05", "n=46 吗？", "排除了 3 例伪影", "失访 8 人",
    "未纳入 8 人。", "8 人失访。", "排除 n=3 的子组。", "样本量不是 n=41。", "n=46 已作废。", "n=46，尚未确认。", "n=41，已作废。",
    "共 8 人未入组。", "n=1,24", "n=1.5", "n=5%", "not enrolled: n=3",
  ]) {
    expect(supports(text), text).toBe(false);
  }
  for (const text of ["主分析 n=46。", "共纳入46名受试者", "样本量定为 46。", "sample size was 46.", "入组 46 例",
    "样本量为 1,246。", "n=1,246", "共有 46 人。", "排除 3 例后最终纳入 46 人。",
    "主分析共 46 人，其中 8 人失访。", "样本量不是 n=41，而是 n=46。",
  ]) {
    expect(supports(text), text).toBe(true);
  }
});

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-l2-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  resetFlags();
});

afterEach(() => {
  setSemanticServiceForTest(null);
});

const actor = { device: "test", scope: "full" as const };
const QUESTION = "我们之前用的标准化口径是什么";

/** The structured decision continuity now receives; no test below infers it from wording. */
function recordIntent(over: Partial<Intent> = {}): Intent {
  return { kind: "recall", language: "zh", question: true, anaphoric: false, action: false, ...over };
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

/** A semantic fixture: the structure is deterministic, the host still owns retrieval and every write. */
function scripted(over: Partial<SemanticUnderstanding> = {}): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "l2-test",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      if (call.request.operation === "understand") return { output: understanding(over), model: "test" };
      if (call.request.operation === "rank") {
        return { output: { order: (call.request.candidates ?? []).map((candidate) => candidate.id) }, model: "test" };
      }
      if (call.request.operation === "answer") {
        const first = (call.request.candidates ?? [])[0];
        const body = (first?.text ?? "").split("\n").slice(1).join("\n") || first?.title || "";
        return { output: { format: "answer", reply: body, usedIds: first ? [first.id] : [], gaps: [], confident: true }, model: "test" };
      }
      throw new Error(`unexpected operation ${call.request.operation}`);
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

/** The simple read of the record, without a semantic answer in between. */
function recordRead() {
  return decideContinuity({ text: QUESTION, intent: recordIntent(), grant: grantForContext(null, "full"), language: "zh" });
}

/** A page the person can legitimately read, in the scope their own conversation holds. */
function seedPage(title: string, body: string) {
  return writePage({
    kind: "topics",
    title,
    body,
    scope: personalScope("local"),
    sources: [{ id: "t-source", kind: "task", version: "1" }],
    origin: "task-done",
  });
}

test("a knowledge question with no recent round is answered from the record, with its identifiers", async () => {
  seedPage("标准化口径", "A 用 mean-centering，B 用 z-score，两者的标准化口径不同，因此两份结论不能直接比较。");
  const provider = scripted();
  install(provider);
  const result = await intakeMessage(QUESTION, {}, actor);
  const answer = result.answer;
  expect(answer).toBeDefined();
  expect(answer!.text).toContain("标准化口径");
  // A citation, not a paraphrase: the reader can open the page from the answer.
  expect(answer!.text).toContain("来源:");
  expect(answer!.text).toContain("topics/");
  expect(answer!.text).toContain("[1]");
  // No task was started for it: this is an answer, not work.
  expect(result.task).toBeUndefined();
  // The answer came from the semantic answer step over the ranked, authorized evidence.
  expect(provider.calls.some((call) => call.operation === "answer")).toBeTrue();
});

test("a locally delivered record answer keeps its citations and starts no task", () => {
  seedPage("标准化口径", "A 用 mean-centering，B 用 z-score，两者的标准化口径不同，因此两份结论不能直接比较。");
  const decision = recordRead();
  if (decision.path !== "L2") throw new Error(`expected an L2 answer, got ${decision.path}`);
  const before = (db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
  const { row, answer } = deliverContinuityDecision({ decision, text: QUESTION, rootId: null });
  // A record answer is delivered as a report, with the page the reader can open.
  expect(answer.kind).toBe("report");
  expect(answer.text).toContain("来源：topics/");
  expect(answer.text).toContain("整理结论");
  expect(row.text).toBe(QUESTION);
  // Delivery answers in place; it does not queue work.
  expect((db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(before);
});

test("with continuity.retrieval off, the same question goes to the router instead", () => {
  seedPage("标准化口径", "A 用 mean-centering，B 用 z-score，两者的标准化口径不同，因此两份结论不能直接比较。");
  const before = recordRead();
  expect(before.path).toBe("L2");
  expect(before.path === "L2" ? before.text : "").toContain("来源：topics/");
  setFlag("continuity.retrieval", false);
  try {
    const result = recordRead();
    expect(result.path).toBe("none");
  } finally {
    setFlag("continuity.retrieval", null);
  }
});

test("with retrieval.unified off, the unified entry point is not used", () => {
  seedPage("标准化口径", "A 用 mean-centering，B 用 z-score，两者的标准化口径不同，因此两份结论不能直接比较。");
  const before = recordRead();
  expect(before.path).toBe("L2");
  setFlag("retrieval.unified", false);
  try {
    const result = recordRead();
    expect(result.path).toBe("none");
  } finally {
    setFlag("retrieval.unified", null);
  }
});

test("an L2 answer is not a guess: an empty record produces no answer at all", async () => {
  const provider = scripted();
  install(provider);
  const result = await intakeMessage(QUESTION, {}, actor);
  expect(result.answer).toBeUndefined();
  expect(result.task).toBeDefined();
  // No evidence reached the answer step, so nothing could be guessed from it.
  expect(provider.calls.some((call) => call.operation === "answer")).toBeFalse();
});

/** A build conversation declares the coder role; its grant has no knowledge and no personal scope. */
function coderTask(): Task {
  const now = Date.now();
  const made = {
    id: "tcoder00001", title: "按标准化口径重构", goal: "按标准化口径重构",
    contract: { acceptance: [], constraints: [], artifacts: [] }, contractTier: "auto", shape: "single",
    route: "build", effort: "standard", trust: "workspace", ceiling: "workspace", mode: "interactive", role: "build",
    status: "working", statusReason: null, rootId: "tcoder00001", parentId: null, depth: 0, planKey: null,
    dependsOn: [], cwd: "/tmp", harness: null, designated: null, visited: ["build"], escalated: false,
    renewals: 0, reworks: 0, loopTrips: 0, meta: { project: "prj_build01", projectId: "prj_build01" },
    budget: { toolCalls: 10, minutes: 5, cost: 1 }, used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0, cacheRead: 0, inputTokens: 0, cost: 0, result: "",
    createdAt: now - 60_000, updatedAt: now - 60_000,
  } as Task;
  db().putTask(made);
  return made;
}

test("a coder's turn cannot read the person's pages, so it gets no L2 answer from them", async () => {
  seedPage("标准化口径", "A 用 mean-centering，B 用 z-score，两者的标准化口径不同，因此两份结论不能直接比较。");
  const coder = coderTask();
  const before = db().thread(0, 200).length;
  const provider = scripted();
  install(provider);
  // A build conversation declares the coder role; its grant has no knowledge, so retrieval refuses.
  const plan = await planMessage(QUESTION, { context: coder.id }, actor);
  expect(plan.action).not.toBe("answer");
  expect(plan.answerReply).toBeUndefined();
  expect(plan.answerEvidence).toBeUndefined();
  // The page was never read, so the answer step was never offered it.
  expect(provider.calls.some((call) => call.operation === "answer")).toBeFalse();
  expect(db().thread(0, 200).length).toBe(before);
});
