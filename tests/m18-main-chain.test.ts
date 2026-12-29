import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask } from "../src/context/scope";
import { digestFor, decisionsOfTopic, observe } from "../src/consistency";
import { decideContinuity } from "../src/continuity/host";
import { supportsQuestion } from "../src/continuity/answer";
import type { Intent } from "../src/continuity/intent";
import { planMessage } from "../src/engine/intake";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";
import { semanticTestService } from "./semantic-stub";
import { retrieve } from "../src/knowledge/retrieve";
import { currentDecisions, refreshTopic, sampleObjects, sampleSubject, topicForRoot, verifyTopic } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory, longNotes, remember } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * The research-continuity main chain: project scope → the decision in force → the evidence behind it, carried
 * from recollection into execution and back after a restart.
 *
 * Each case below failed before this round, in the way described in its comment. They are written against the
 * product's own readers (`retrieve`, `decideContinuity`, `refreshTopic`, `verifyTopic`, `remember`) rather than
 * against internal helpers, because the chain is what has to hold — a layer that agrees with itself and not
 * with the answer next to it is how a person ends up with two figures for one decision.
 */

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-main-chain-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
  rmSync(home, { recursive: true, force: true });
});

function conversation(id: string, project: string, title = `${project} 的会话`): Task {
  const now = Date.now();
  const task = {
    id,
    title,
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
    cwd: "/tmp/vicbot-main-chain",
    harness: null,
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: { project },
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

/** One delivered message. */
const said = (taskId: string, text: string) =>
  Number(db().addThread({ author: "person", kind: "say", text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" }).id);

/** A message that is still queued: written, not yet read by a turn, so it can still be withdrawn. */
function saidQueued(taskId: string, text: string): { row: number; note: string } {
  const note = `n_${taskId}_${Math.random().toString(36).slice(2, 8)}`;
  db().putNote({
    id: note,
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
      frame: { decision: "new", taskId, reason: "new", confidence: 1, alt: null, noteId: note } as never,
    }).id,
  );
  return { row, note };
}

/** Read as the reader *now* is: a task object captured before a project change would still hold the old grant. */
const hitIds = (task: Task, query: string, intent: "current" | "history" = "current") =>
  retrieve(query, intent, grantForTask(db().task(task.id) ?? task), { limit: 8 })
    .hits.map((hit) => ({ kind: hit.kind, ref: hit.ref, state: hit.state, scope: hit.scope }));

/** The structured decision continuity now receives; no test below infers it from wording. */
function recallIntent(over: Partial<Intent> = {}): Intent {
  return { kind: "recall", language: "zh", question: true, anaphoric: false, action: false, ...over };
}

const ASK = recallIntent({ quantity: "sample" });

const ask = (task: Task, text: string, intent: Intent = ASK, now?: number) =>
  decideContinuity({ text, intent, contextTaskId: task.id, grant: grantForTask(task), language: "zh", ...(now ? { now } : {}) });

const me = { device: "test", scope: "full" as const };

function understanding(over: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "zh",
    intents: [{ kind: "question", confidence: 0.95 }],
    entities: [{ text: "样本量", type: "topic" }],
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
    id: "main-chain-test",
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


/* ---------------------------------------------------------------- 项目范围：长期笔记 */

test("项目会话的长期笔记能被召回，另一个项目读不到（项目名是笔记的归属）", () => {
  const task = conversation("tmc-note-1", "随访研究甲");
  const other = conversation("tmc-note-2", "随访研究乙");
  expect(remember(task.id, {
    key: "队列甲主分析样本量",
    subject: "队列甲主分析样本量",
    text: "队列甲主分析的样本量为 n=48，伪影样本保留。",
    scope: "long",
    visibility: "project",
    origin: "person",
  })).not.toBe("");

  const note = longNotes().find((entry) => entry.key === "队列甲主分析样本量")!;
  // The note stores a project id; the grant carries the project's name. Only one of the two spellings used to
  // be accepted, so every note written inside a project conversation was invisible to retrieval.
  expect(note.project.startsWith("prj_")).toBe(true);
  const own = hitIds(task, "队列甲主分析的样本量是多少？");
  expect(own.some((hit) => hit.kind === "note")).toBe(true);
  expect(own.find((hit) => hit.kind === "note")!.scope).toBe("proj:随访研究甲");
  expect(hitIds(other, "队列甲主分析的样本量是多少？").some((hit) => hit.kind === "note")).toBe(false);
});

/* ---------------------------------------------------------------- 有效决定：撤回、更正口吻 */

test("一条更正被撤回之后，快照不再把它当作当前值，重建后回到上一个决定", () => {
  const task = conversation("tmc-withdraw", "随访研究甲");
  said(task.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
  said(task.id, "决定：样本量更正为 n=46，伪影样本保留。");
  const pending = saidQueued(task.id, "决定：样本量更正为 n=52，伪影样本排除。");
  const first = refreshTopic(task.id, { eventId: "tmc-w-1" }).topic!;
  expect(currentDecisions(first.decisions).map((decision) => decision.text)).toEqual(["决定：样本量更正为 n=52，伪影样本排除。"]);

  // The person withdraws it after the reading was taken. Withdrawing a note moves neither the newest row id
  // nor the task, so the watermark alone still said "verified" and the retracted figure stayed decided.
  expect(db().moveNote(pending.note, "queued", "withdrawn")).not.toBeNull();
  const stale = verifyTopic(topicForRoot(task.id)!);
  expect(stale.verified).toBe(false);

  const rebuilt = refreshTopic(task.id, { eventId: "tmc-w-2" }).topic!;
  expect(currentDecisions(rebuilt.decisions).map((decision) => decision.text)).toEqual(["决定：样本量更正为 n=46，伪影样本保留。"]);
});

test("「撤回刚才那句更正」不是一项新的分析，决定链保持唯一当前值", () => {
  const task = conversation("tmc-revoke", "随访研究甲");
  said(task.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
  said(task.id, "决定：样本量更正为 n=48，伪影样本保留。");
  said(task.id, "撤回刚才那句更正，样本量仍是 n=44。");
  const topic = refreshTopic(task.id, { eventId: "tmc-r-1" }).topic!;

  // A sentence that revokes a correction names no analysis. Reading "撤回刚才那句" as one invented a second
  // analysis, which then took the newest decision away from the real one and made every later answer ask
  // "which of these two analyses did you mean?".
  expect(sampleSubject("撤回刚才那句更正，样本量仍是 n=44。")).toBeNull();
  expect(sampleSubject("刚才那句不算，样本量仍是 n=44。")).toBeNull();
  expect(sampleSubject("更正回 n=44。")).toBeNull();
  expect(sampleObjects(topic)).toEqual(["队列甲主分析"]);
  expect(currentDecisions(topic.decisions)).toHaveLength(1);
  expect(currentDecisions(topic.decisions)[0]!.text).toContain("n=44");
});

/* ---------------------------------------------------------------- 证据：历史通道 */

test("问最初的值时，被替代的更正以 superseded 取回；问现在时不取", () => {
  const task = conversation("tmc-history", "随访研究甲");
  const opening = said(task.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
  const middle = said(task.id, "决定：样本量更正为 n=46，伪影样本保留。");
  const latest = said(task.id, "决定：样本量更正为 n=48，伪影样本保留。");
  refreshTopic(task.id, { eventId: "tmc-h-1" });

  const history = retrieve("队列甲主分析的样本量最初定的是多少？", "history", grantForTask(task), { limit: 8 }).hits;
  const state = (id: number) => history.find((hit) => hit.kind === "message" && hit.ref === String(id))?.state;
  expect(state(opening)).toBe("superseded");
  expect(state(middle)).toBe("superseded");
  expect(state(latest)).toBe("verbatim");
  const current = retrieve("队列甲主分析的样本量最初定的是多少？", "current", grantForTask(task), { limit: 8 }).hits;
  expect(current.some((hit) => hit.ref === String(middle))).toBe(false);
});

test("历史问法接受被替代的记录作为来源，现在问法不接受", () => {
  const hit = {
    id: "thread:4",
    kind: "message" as const,
    title: "队列甲主分析",
    snippet: "决定：样本量更正为 n=46，伪影样本保留。",
    at: 1,
    state: "superseded" as const,
    scope: "conv:t",
    why: ["样本量"],
    score: 2,
    ref: "4",
    evidence: { layer: "memory" as const, record: "message" as const, origin: "person" as const },
  };
  expect(supportsQuestion(hit, { quantity: "sample", history: true })).toBe(true);
  expect(supportsQuestion(hit, { quantity: "sample", history: false })).toBe(false);
});

test("结构化问题从记录回答，结构化请求仍派工，论文问题转澄清", async () => {
  const task = conversation("tmc-current", "随访研究甲", "队列甲主分析");
  said(task.id, "决定：样本量更正为 n=48，伪影样本保留。");
  refreshTopic(task.id, { eventId: "tmc-current-1" });
  install(scripted());
  const current = await planMessage("现在队列甲主分析的样本量是多少？", { context: task.id }, me);
  expect(current.action).toBe("answer");
  expect(current.answerReply ?? "").toContain("n=48");
  const count = await planMessage("队列甲主分析的例数是多少？", { context: task.id }, me);
  expect(count.action).toBe("answer");
  // A request for work still wins: the question half must not swallow an explicit instruction.
  install(scripted({
    intents: [{ kind: "request", confidence: 0.95 }],
    execution: { route: "explore", effort: "standard", shape: "single", web: false, research: false, chat: false },
  }));
  const work = await planMessage("样本量最初定的是多少？请生成报告。", { context: task.id }, me);
  expect(work.action).toBe("task");
  expect(work.answerReply).toBeUndefined();
  // A question about the paper is not answered from this record; without the paper the decision asks.
  install(scripted({ needsClarification: true, clarification: "哪篇论文？" }));
  const paper = await planMessage("我的论文中报告的显著性水平是多少？", { context: task.id }, me);
  expect(paper.action).toBe("clarify");
  expect(paper.answerReply ?? paper.clarification ?? "").not.toContain("n=48");
});

/* ---------------------------------------------------------------- 历史比较 */

test("把「上一版 / 相比 / 最终」写进一句话不被判成冲突，否定仍然判", () => {
  const topic = topicForRoot("unused") ?? null;
  expect(topic).toBeNull();
  const facts = decisionsOfTopic(
    {
      decisions: [
        { text: "决定：样本量更正为 n=46，伪影样本保留。", supersedes: "队列甲主分析样本量定为 n=44，伪影样本保留。" },
        { text: "决定：样本量更正为 n=48，伪影样本保留。", supersedes: "决定：样本量更正为 n=46，伪影样本保留。" },
      ],
    },
    ["决定：样本量更正为 n=46，伪影样本保留。", "决定：样本量更正为 n=48，伪影样本保留。"]
      .map((decision) => decision.slice(0, 40))
      .join("\n"),
  );
  const digest = digestFor({
    ask: "队列甲主分析的样本量是多少？",
    decisions: facts,
    pages: [],
    notes: [],
    provided: { decisions: facts.map((fact) => fact.value), notes: [], pages: [], memory: "absent" },
  });
  const verdict = (answer: string) => observe(answer, digest).verdict;
  expect(verdict("结论：与上一版 n=46 相比，本次 n=48 的统计效能更高。")).toBe("consistent");
  expect(verdict("结论：上一版是 n=46，最终按 n=48 执行。")).toBe("consistent");
  expect(verdict("结论：样本量最初为 n=44，后更正为 n=46，现为 n=48。")).toBe("consistent");
  expect(verdict("结论：样本量仍为 n=46，不是 n=48。")).toBe("conflict");
});

/* ---------------------------------------------------------------- 同名跨项目与权限撤回 */

test("两个项目里的同名研究互不可见：候选、检索、回答都不串项目", () => {
  const jia = conversation("tmc-jia", "随访研究甲", "队列甲主分析");
  const yi = conversation("tmc-yi", "随访研究乙", "队列甲主分析");
  said(jia.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
  said(jia.id, "决定：样本量更正为 n=48，伪影样本保留。");
  said(yi.id, "队列甲主分析样本量定为 n=70，伪影样本排除。");
  said(yi.id, "决定：样本量更正为 n=72，伪影样本排除。");
  refreshTopic(jia.id, { eventId: "tmc-x-1" });
  refreshTopic(yi.id, { eventId: "tmc-x-2" });

  // A third conversation in each project, so the question is answered from the project and not from a binding.
  const readerJia = conversation("tmc-reader-jia", "随访研究甲", "项目甲里的另一个会话");
  const readerYi = conversation("tmc-reader-yi", "随访研究乙", "项目乙里的另一个会话");
  const answerJia = ask(readerJia, "队列甲主分析的样本量是多少？") as { path: string; text?: string };
  const answerYi = ask(readerYi, "队列甲主分析的样本量是多少？") as { path: string; text?: string };
  expect(answerJia.path).toBe("L0");
  expect(answerYi.path).toBe("L0");
  expect(answerJia.text).toContain("n=48");
  expect(answerJia.text).not.toContain("n=72");
  expect(answerYi.text).toContain("n=72");
  expect(answerYi.text).not.toContain("n=48");

  const hitsJia = hitIds(readerJia, "队列甲主分析的样本量是多少？");
  const hitsYi = hitIds(readerYi, "队列甲主分析的样本量是多少？");
  expect(hitsJia.every((hit) => hit.scope === "conv:tmc-jia" || hit.scope === "proj:随访研究甲")).toBe(true);
  expect(hitsYi.every((hit) => hit.scope === "conv:tmc-yi" || hit.scope === "proj:随访研究乙")).toBe(true);
});

test("项目被改走之后，原项目的快照与记录都不再可读（权限撤回负例）", () => {
  const task = conversation("tmc-grant", "随访研究甲", "队列甲主分析");
  said(task.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
  said(task.id, "决定：样本量更正为 n=48，伪影样本保留。");
  refreshTopic(task.id, { eventId: "tmc-g-1" });
  expect(topicForRoot(task.id)!.scopeId).toBe("proj:随访研究甲");

  const other = conversation("tmc-grant-other", "随访研究甲", "队列乙主分析");
  said(other.id, "队列乙主分析样本量定为 n=90，伪影样本排除。");
  refreshTopic(other.id, { eventId: "tmc-g-2" });

  db().patchTask(task.id, { meta: { ...db().task(task.id)!.meta, project: "随访研究乙" } });
  const grant = grantForTask(db().task(task.id)!);
  expect(grant.scopes).not.toContain("proj:随访研究甲");

  // The snapshot belonged to the project the conversation has left, so the decision block that the execution
  // prompt is built from must no longer read it, and the other conversation's rows stay unreadable.
  const snapshot = db().db.query("SELECT scope_id FROM recent_topic WHERE root_id = ?").get(task.id) as { scope_id: string };
  expect(grant.scopes).not.toContain(snapshot.scope_id);
  const hits = hitIds(task, "队列乙主分析的样本量是多少？");
  expect(hits.some((hit) => hit.scope === "conv:tmc-grant-other")).toBe(false);
  expect(hits.some((hit) => hit.scope === "proj:随访研究甲")).toBe(false);
});

/* ---------------------------------------------------------------- 证据到执行 */

test("执行提示里的决定块带的是当前值，被替代的值只作为「取代」出现", async () => {
  const { buildBundle } = await import("../src/context/bundle");
  const { pick } = await import("../src/templates");
  const root = conversation("tmc-prompt", "随访研究甲", "队列甲主分析");
  said(root.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
  const middle = said(root.id, "决定：样本量更正为 n=46，伪影样本保留。");
  const latest = said(root.id, "决定：样本量更正为 n=48，伪影样本保留。");
  refreshTopic(root.id, { eventId: "tmc-p-1" });
  // A worker turn inside the conversation: it reads the conversation's decisions, not the whole record.
  const now = Date.now();
  db().putTask({
    ...root,
    id: "tmc-prompt-worker",
    title: "接着做",
    goal: "接着做",
    parentId: null,
    rootId: root.id,
    depth: 0,
  } as Task);
  const worker = db().task("tmc-prompt-worker")!;
  const built = buildBundle({ task: worker, template: pick("explore"), kind: "bundle", ask: "接着做" });
  const text = `${built.stable}\n${built.task}\n${built.memory}\n${built.volatile}`;
  // What the executing turn is told: the decision in force, with the row it came from.
  expect(text).toContain("n=48");
  expect(text).toContain(`from #${latest}`);
  // The replaced figure appears only as what the current decision replaced, never as a decided line of its own.
  const decidedLines = text.split("\n").filter((line) => /^\s*-\s*\[\d+\]/u.test(line));
  expect(decidedLines.length).toBeGreaterThan(0);
  expect(decidedLines.every((line) => !/^\s*-\s*\[\d+\]\s*\S*样本量更正为 n=46/u.test(line))).toBe(true);
  expect(middle).toBeGreaterThan(0);
});
