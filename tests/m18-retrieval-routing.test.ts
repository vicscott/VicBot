import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForContext, grantForTask, narrowGrant } from "../src/context/scope";
import { boundTopic } from "../src/continuity/binding";
import { deliverContinuityDecision } from "../src/continuity/delivery";
import { bindingKey, decideContinuity, type ContinuityDecision } from "../src/continuity/host";
import type { Intent } from "../src/continuity/intent";
import { setRetrievalClock } from "../src/knowledge/retrieve";
import { boundaryCounts, resetBoundaryCounts } from "../src/continuity/metrics";
import { intakeMessage } from "../src/engine/intake";
import { setSemanticServiceForTest } from "../src/semantics";
import { semanticTestService } from "./semantic-stub";
import { currentDecisions, refreshTopic, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory, remember } from "../src/wake/memory";
import type { Task } from "../src/types";

/**
 * Round 15: a search that ran out of time is answered, not dispatched.
 *
 * Round 14 made `RetrieveBudget.ms` real and refused to answer from a sweep that stopped early. That refusal
 * left `path: none`, and `none` means "the router takes it" — so an internal deadline would start a paid turn,
 * or attach the message to whichever topic was bound. Neither is a research decision.
 *
 * The semantic decision now supplies the intent; continuity never re-reads the wording. The cases below pass
 * the structured intent explicitly and deliver the local notice through the structured delivery helper, which
 * is the row a structured request writes once it is wired. Requests for work are untouched.
 */

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-routing-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  process.env.VICBOT_HARNESSES = "null";
  process.env.VICBOT_NULL_DELAY_MS = "0";
  process.env.VICBOT_TELEMETRY = "0";
  process.env.VICBOT_UPDATE_CHECK = "0";
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  setRetrievalClock(null);
  setSemanticServiceForTest(null);
  rmSync(home, { recursive: true, force: true });
});

// A question this conversation can only answer by reading the record: it names no known topic, so it reaches
// retrieval instead of the topic snapshot, and the note that holds the answer is what the sweep would find.
const ASK = "随访复核口诀是怎么定的？";
const WORK = "把队列甲的缺失值统计出来并写成报告。";

/** The structured decision continuity now receives; no test below infers it from wording. */
function recallIntent(over: Partial<Intent> = {}): Intent {
  return { kind: "recall", language: "zh", question: true, anaphoric: false, action: false, ...over };
}

const WORK_INTENT = recallIntent({ kind: "execute", question: false, anaphoric: false, action: true });
const FOLLOW_INTENT = recallIntent({ kind: "followup", anaphoric: true });

/** Direct, structured continuity decision. Routing/classification is not this module's job. */
function decide(
  text: string,
  options: { context?: string | null; intent?: Intent } = {},
): ContinuityDecision {
  const context = options.context ?? null;
  return decideContinuity({
    text,
    intent: options.intent ?? recallIntent(),
    ...(context ? { contextTaskId: context } : {}),
    grant: context ? grantForTask(db().task(context)!) : grantForContext(null, "full"),
    language: "zh",
  });
}

/** The one local state this round adds: a sweep that stopped is answered in place. */
function noticeDecision(text: string, context: string | null): Extract<ContinuityDecision, { path: "notice" }> {
  const decision = decide(text, { context });
  if (decision.path !== "notice") throw new Error(`expected a notice, got ${decision.path}`);
  return decision;
}

function deliver(decision: Extract<ContinuityDecision, { path: "notice" }>, text: string, rootId: string | null) {
  return deliverContinuityDecision({ decision, text, rootId });
}

function task(id = "troute0001", over: Partial<Task> = {}): Task {
  const now = Date.now();
  const made = {
    id, title: "队列甲主分析", goal: "队列甲主分析",
    contract: { acceptance: [], constraints: [], artifacts: [] }, contractTier: "auto", shape: "single",
    route: "explore", effort: "quick", trust: "read", ceiling: "read", mode: "interactive", role: "chat",
    status: "done", statusReason: null, rootId: id, parentId: null, depth: 0, planKey: null, dependsOn: [],
    cwd: "/tmp", harness: null, designated: null, visited: ["explore"], escalated: false, renewals: 0,
    reworks: 0, loopTrips: 0, meta: { project: "prj_route01", projectId: "prj_route01" },
    budget: { toolCalls: 10, minutes: 5, cost: 1 }, used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0, cacheRead: 0, inputTokens: 0, cost: 0, result: "**结论：** 已完成。",
    createdAt: now - 60_000, updatedAt: now - 60_000,
    ...over,
  } as Task;
  db().putTask(made);
  return made;
}

function seeded(): Task {
  const made = task();
  const say = (text: string) =>
    db().addThread({ author: "person", kind: "say", text, taskId: made.id, cardId: null, pointer: `task:${made.id}`, delivery: "sent" });
  say("队列甲主分析样本量定为 n=44，伪影样本保留。");
  refreshTopic(made.id, { eventId: "r1" });
  say("决定：样本量更正为 n=46，伪影样本保留。");
  refreshTopic(made.id, { eventId: "r2" });
  remember(made.id, { key: "随访复核口诀", subject: "随访复核口诀", text: "随访复核口诀：先对齐样本标签，再看伪影样本是否保留。", scope: "long", visibility: "global", origin: "person" });
  return db().task(made.id)!;
}

/** Every clock read jumps a second: the sweep is exhausted at its very first source. */
const starved = () => {
  let value = 0;
  setRetrievalClock(() => (value += 1000));
};
const comfortable = () => setRetrievalClock(() => 1);

const taskCount = () => (db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
const threads = () => db().thread();

test("预算耗尽：纯回忆变成一条本地提示，不派工、不额外检索", () => {
  const made = seeded();
  const before = taskCount();
  starved();
  const decision = noticeDecision(ASK, made.id);
  setRetrievalClock(null);
  const { answer } = deliver(decision, ASK, made.id);
  // Answered in place…
  expect(answer).toBeDefined();
  // …and nothing was queued.
  expect(taskCount()).toBe(before);
  const text = answer.text;
  expect(text).toContain("这次检索没读完");
  expect(text).toContain("我不会说「记录里没有」");
  // No half answer: no figure from the record and no decided line.
  expect(text).not.toContain("已定");
  expect(text).not.toContain("n=46");
  expect(text).not.toContain("n=44");
});

test("计量：一次提示只花一次检索，且一个模型回合都不起", () => {
  const made = seeded();
  resetBoundaryCounts();
  starved();
  const decision = noticeDecision(ASK, made.id);
  setRetrievalClock(null);
  const counted = boundaryCounts();
  // Exactly the one sweep the question asked for: the notice neither re-searches nor fans out into sources.
  expect(counted.retrieval).toBe(1);
  // And nothing reached a model: the answer is the local notice, not a turn.
  expect(counted.model).toBe(0);
  deliver(decision, ASK, made.id);
  // Delivery is a write, not another read and not a model call.
  expect(boundaryCounts().retrieval).toBe(1);
  expect(boundaryCounts().model).toBe(0);
  resetBoundaryCounts();
});

test("计量对照：请求干活时不起检索", () => {
  const made = seeded();
  resetBoundaryCounts();
  starved();
  const decision = decide(WORK, { context: made.id, intent: WORK_INTENT });
  setRetrievalClock(null);
  const counted = boundaryCounts();
  // Work is not a recollection: the continuity host does not read the record for it.
  expect(decision.path).toBe("none");
  if (decision.path === "none") expect(decision.reason).toBe("a request for work");
  expect(counted.retrieval).toBe(0);
  resetBoundaryCounts();
});

test("提示是本地写的一行 say，带 topic: 指针：不进报告、不进快照、不进实质消息", () => {
  const made = seeded();
  starved();
  const decision = noticeDecision(ASK, made.id);
  setRetrievalClock(null);
  const { answer } = deliver(decision, ASK, made.id);
  expect(answer.kind).toBe("say");
  expect(answer.author).toBe("host");
  expect(answer.pointer ?? "").toStartWith("topic:");
  // Not a report: the wiki trigger and the snapshot's worker findings both key on kind === "report".
  expect(threads().filter((row) => row.kind === "report" && row.text.includes("检索没读完"))).toEqual([]);
  // Not counted as a substantive message for the snapshot.
  const topic = topicForRoot(made.id)!;
  expect(topic.findings.some((finding) => finding.text.includes("检索没读完"))).toBe(false);
  expect(currentDecisions(topic.decisions).map((decision) => decision.text)).toEqual(["决定：样本量更正为 n=46，伪影样本保留。"]);
});

test("提示可重试：再问一次会重新检索，而不是缓存复用", () => {
  const made = seeded();
  resetBoundaryCounts();
  starved();
  const firstDecision = noticeDecision(ASK, made.id);
  setRetrievalClock(null);
  const first = deliver(firstDecision, ASK, made.id);
  starved();
  const secondDecision = noticeDecision(ASK, made.id);
  setRetrievalClock(null);
  const second = deliver(secondDecision, ASK, made.id);
  // Two distinct rows: the notice is not a cached answer being replayed.
  expect(second.answer.id).not.toBe(first.answer.id);
  // Two sweeps: asking again really searches again instead of reusing the first stop.
  expect(boundaryCounts().retrieval).toBe(2);
  resetBoundaryCounts();
});

test("对照：完整检索、真实零命中，仍然是派工（原有行为不变）", async () => {
  const made = seeded();
  comfortable();
  const question = "完全不存在的词 zebra 出现在哪份材料里？";
  const decision = decide(question, { context: made.id });
  setRetrievalClock(null);
  // Not answered locally…
  expect(decision.path).toBe("none");
  // …the router still takes it, exactly as before.
  if (decision.path === "none") expect(decision.reason).not.toContain("sweep stopped");
  // The production entry point runs the same route decision: work is queued, not answered in place.
  setSemanticServiceForTest(semanticTestService());
  const routed = await intakeMessage(question, { context: made.id }, { device: "test", scope: "full" });
  setRetrievalClock(null);
  expect(routed.answer).toBeUndefined();
  expect(routed.task ?? routed.note).toBeDefined();
});

test("对照：授权被拒时仍是派工，且不是未完成", () => {
  const made = seeded();
  const base = grantForTask(made);
  const narrow = narrowGrant(base, { scopes: [], knowledge: false, caps: { ...base.caps, read: false, retrieve: false } });
  starved();
  const decision = decideContinuity({
    text: ASK,
    intent: recallIntent(),
    contextTaskId: made.id,
    grant: narrow,
    language: "zh",
  });
  setRetrievalClock(null);
  // A grant that holds nothing is a refusal, and a refusal was never a notice.
  expect(decision.path).toBe("none");
  if (decision.path === "none") expect(decision.reason ?? "").not.toContain("sweep stopped");
});

test("执行请求不受影响：同样是预算耗尽，仍然去执行", () => {
  const made = seeded();
  starved();
  // The same starved clock that turns a recollection into a notice…
  const ask = decide(ASK, { context: made.id });
  expect(ask.path).toBe("notice");
  // …leaves a request for work to the execution path.
  const work = decide(WORK, { context: made.id, intent: WORK_INTENT });
  setRetrievalClock(null);
  expect(work.path).not.toBe("notice");
  expect(work.path).not.toBe("L2");
  const said = work.path === "notice" || work.path === "L0" || work.path === "L2" ? work.text : work.path === "none" ? work.reason : "";
  expect(said).not.toContain("检索没读完");
});

test("明确要求继续研究也不变成提示", () => {
  const made = seeded();
  starved();
  const answer = decide("继续查一下随访复核口诀到底是怎么定的", {
    context: made.id,
    intent: recallIntent({ external: true }),
  });
  setRetrievalClock(null);
  expect(answer.path).not.toBe("notice");
  const said = answer.path === "notice" || answer.path === "L0" || answer.path === "L2" ? answer.text : answer.path === "none" ? answer.reason : "";
  expect(said).not.toContain("这次检索没读完");
});

test("提示不会绑定主题：随后的追问仍从记录回答，而不是接到提示上", () => {
  const made = seeded();
  starved();
  const decision = noticeDecision(ASK, made.id);
  setRetrievalClock(null);
  deliver(decision, ASK, made.id);
  // The notice is not a topic: nothing is bound to it.
  expect(boundTopic(bindingKey(made.id))).toBeNull();
  comfortable();
  // The conversation's own record is intact, so the follow-up is answered from it.
  const follow = decide("那伪影呢？", { context: made.id, intent: FOLLOW_INTENT });
  setRetrievalClock(null);
  expect(follow.path).not.toBe("notice");
  if (follow.path === "L2") expect(follow.text).toContain("n=46");
  if (follow.path === "none") expect(follow.reason).not.toContain("sweep stopped");
});

test("Home 提问（没有会话）同样给提示，不建任务", () => {
  seeded();
  const before = taskCount();
  starved();
  const decision = noticeDecision(ASK, null);
  setRetrievalClock(null);
  const { answer } = deliver(decision, ASK, null);
  expect(answer).toBeDefined();
  expect(taskCount()).toBe(before);
  expect(answer.taskId).toBeNull();
});

test("授权范围没被提示放宽：提示行与请求会话同属一处", () => {
  const made = seeded();
  starved();
  const decision = noticeDecision(ASK, made.id);
  setRetrievalClock(null);
  const { answer, row } = deliver(decision, ASK, made.id);
  expect(answer.taskId).toBe(made.id);
  expect(row.taskId).toBe(made.id);
  expect(answer.pointer ?? "").toStartWith("topic:");
});
