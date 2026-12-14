import { beforeAll, beforeEach, expect, test } from "bun:test";
import {
  conversationScope,
  ensureTopicSchema,
  forgetRoot,
  newTopicId,
  personalScope,
  pinTopic,
  projectScope,
  readTopic,
  rebuildTopics,
  recentTopics,
  recordDecision,
  refreshTopic,
  retentionOf,
  topicBrief,
  topicForRoot,
  topicMeta,
  topicQueryPlan,
  topicRefs,
  topicSchemaColumns,
  verifyTopic,
  writeTopic,
  type RecentTopic,
} from "../src/recent-topic";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";

beforeAll(() => {
  useStore(new Store(":memory:"));
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureTopicSchema();
});

let seq = 0;
function task(over: Partial<Task> = {}): Task {
  seq += 1;
  const id = over.id ?? `t${String(seq).padStart(10, "0")}`;
  const base: Task = {
    id,
    title: `标准化流程复核 ${id}`,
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
    result: "**结论：** A 与 B 的标准化口径不同，C 还没有重跑。",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  return { ...base, ...over } as Task;
}

function say(taskId: string, text: string, author: "person" | "host" = "person", kind: "say" | "report" = "say") {
  return db().addThread({ author, kind, text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" });
}

test("a snapshot keeps the sentence and the message it came from", () => {
  const t = task();
  db().putTask(t);
  const said = say(t.id, "A 用 mean-centering，B 用 z-score，先把口径统一再重跑 C。");
  const report = say(t.id, "Done: " + t.title + "\n**结论：** A 与 B 的标准化口径不同，C 还没有重跑。", "host", "report");

  const { topic } = refreshTopic(t.id, { eventId: "e1" });
  expect(topic).not.toBeNull();
  expect(topic!.rootId).toBe(t.id);
  // No project, so it belongs to the person: that is what makes it findable from Home and a phone.
  expect(topic!.scopeId).toBe(personalScope("local"));
  // The person's own sentence is kept as a person finding; the answer's conclusion as a worker one.
  const origins = topic!.findings.map((f) => f.origin);
  expect(origins).toContain("person");
  expect(origins).toContain("worker");
  const person = topic!.findings.find((f) => f.origin === "person")!;
  expect(person.refs[0]).toEqual({ kind: "message", id: String(said.id), version: String(said.id) });
  const worker = topic!.findings.find((f) => f.origin === "worker")!;
  expect(worker.refs[0]!.id).toBe(String(report.id));
  expect(topic!.completed.join(" ")).toContain("已完成");
  // Every reference is also in the join table, so a citation can be resolved without parsing JSON.
  expect(topicRefs(topic!.topicId).some((ref) => ref.id === String(said.id))).toBe(true);
});

test("the same event applied twice changes nothing", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "先把口径对齐。");
  const first = refreshTopic(t.id, { eventId: "same" });
  const again = refreshTopic(t.id, { eventId: "same" });
  expect(first.unchanged).toBe(false);
  expect(again.unchanged).toBe(true);
  expect(again.topic!.revision).toBe(first.topic!.revision);
});

test("a snapshot that is behind the record is caught before it is spoken", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "先看 A 和 B 的口径。");
  const { topic } = refreshTopic(t.id, { eventId: "e1" });
  expect(verifyTopic(topic!).verified).toBe(true);
  say(t.id, "另外 C 的样本标签也对不上。");
  const checked = verifyTopic(topic!);
  expect(checked.verified).toBe(false);
  expect(checked.reason).toContain("new messages");
  // A conversation that no longer exists cannot be spoken about at all.
  db().db.query("DELETE FROM tasks WHERE id = ?").run(t.id);
  expect(verifyTopic(topic!).reason).toContain("gone");
});

test("a decision replaces an earlier one and says what it replaced", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "先用 z-score。");
  const { topic } = refreshTopic(t.id, { eventId: "e1" });
  recordDecision(topic!.topicId, { text: "改用 mean-centering", refs: [{ kind: "message", id: "1", version: "1" }], supersedes: "先用 z-score" });
  const after = readTopic(topic!.topicId)!;
  expect(after.decisions.at(-1)!.supersedes).toBe("先用 z-score");
  expect(after.revision).toBe(topic!.revision + 1);
  // The old decision is still in the record: a superseded decision is history, not an error.
  expect(after.decisions).toHaveLength(1);
});

test("retention shortens the reading instead of deleting it", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "先看口径。");
  const { topic } = refreshTopic(t.id, { eventId: "e1", scopeId: conversationScope(t.id) });
  const hour = 3_600_000;
  const old = { ...topic!, lastActiveAt: Date.now() - 26 * hour };
  writeTopic(old);
  expect(retentionOf(old)).toBe("compressed");
  const compressed = recentTopics({ scopes: [conversationScope(t.id)], limit: 5 })[0]!;
  expect(compressed.findings.length).toBeLessThanOrEqual(2);
  expect(compressed.lastAnswer).toBeUndefined();
  expect(readTopic(topic!.topicId)!.findings.length).toBe(topic!.findings.length);

  const expired = { ...topic!, lastActiveAt: Date.now() - 40 * 24 * hour };
  writeTopic(expired);
  expect(retentionOf(expired)).toBe("expired");
  // Out of default matching, unless it is pinned or unfinished.
  expect(recentTopics({ scopes: [conversationScope(t.id)] })).toHaveLength(0);
  expect(recentTopics({ scopes: [conversationScope(t.id)], includeOld: true })).toHaveLength(1);
  pinTopic(topic!.topicId, true);
  expect(recentTopics({ scopes: [conversationScope(t.id)] })).toHaveLength(1);
});

test("scopes are decided before ranking, so an invisible topic is not a candidate", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "这件事先不对外说。");
  const { topic } = refreshTopic(t.id, { eventId: "e1", scopeId: personalScope("me") });
  expect(topic!.scopeId).toBe(personalScope("me"));
  expect(recentTopics({ scopes: [conversationScope(t.id)] })).toHaveLength(0);
  expect(recentTopics({ scopes: [personalScope("me")] })).toHaveLength(1);
  // A project reader sees project topics, not personal ones.
  const project = writeTopic({ ...topic!, topicId: "tp_proj", scopeId: projectScope("p1") });
  expect(project.scopeId).toBe(projectScope("p1"));
  expect(recentTopics({ scopes: [projectScope("p1")], limit: 5 }).map((x) => x.topicId)).toEqual(["tp_proj"]);
  expect(recentTopics({ scopes: [], limit: 5 })).toHaveLength(0);
});

test("the read is one indexed query, and its size is the limit rather than the history", () => {
  const scopes: string[] = [];
  for (let i = 0; i < 400; i += 1) {
    const id = `tp_bulk${i}`;
    const scope = i % 2 === 0 ? conversationScope(id) : projectScope(`p${i}`);
    scopes.push(scope);
    writeTopic({
      ...blankTopic(id),
      scopeId: scope,
      title: `测试主题 ${i}`,
      lastActiveAt: Date.now() - i * 1000,
    } as RecentTopic);
  }
  const plan = topicQueryPlan({ scopes: [projectScope("p2"), conversationScope("tp_bulk0")], limit: 5 }).join(" ");
  expect(plan).toContain("recent_topic_scope");
  const got = recentTopics({ scopes, limit: 5 });
  expect(got).toHaveLength(5);
  // Newest first, and no work proportional to the 400 rows.
  expect(got[0]!.lastActiveAt).toBeGreaterThan(got[4]!.lastActiveAt);
});

test("backfill runs in bounded batches and can be resumed", () => {
  for (let i = 0; i < 12; i += 1) {
    const t = task({ id: `t${String(900 + i).padStart(9, "0")}` });
    db().putTask(t);
    say(t.id, `第 ${i} 个会话，先看口径。`);
  }
  const first = rebuildTopics(5);
  expect(first.built).toBe(5);
  expect(first.done).toBe(false);
  expect(topicMeta("backfill.cursor")).toBe(first.cursor!);
  const second = rebuildTopics(5);
  expect(second.cursor! > first.cursor!).toBe(true);
  const third = rebuildTopics(5);
  expect(third.done).toBe(true);
});

test("a deleted snapshot is rebuilt from the record, not from memory", () => {
  const t = task();
  db().putTask(t);
  say(t.id, "先对齐口径，再用同一套标签重跑样本 C。");
  const { topic } = refreshTopic(t.id, { eventId: "e1" });
  expect(forgetRoot(t.id)).toBe(true);
  expect(topicForRoot(t.id)).toBeNull();
  const rebuilt = rebuildTopics(10).built;
  expect(rebuilt).toBeGreaterThanOrEqual(1);
  const back = topicForRoot(t.id)!;
  expect(back.topicId).toBe(topic!.topicId);
  expect(back.findings.length).toBeGreaterThan(0);
});

test("a later reading of an old conversation does not make it look like new work", () => {
  const t = task({ updatedAt: Date.now() - 3 * 86_400_000 });
  db().putTask(t);
  db().addThread({ author: "person", kind: "say", text: "三天前那次分析先停一下。", taskId: t.id, cardId: null, pointer: null, delivery: "sent" });
  const before = Date.now();
  const { topic } = refreshTopic(t.id, { eventId: "e1", now: before + 86_400_000 });
  // The activity clock is the record's own newest row, not the clock of whoever tidied it up.
  expect(topic!.lastActiveAt).toBeLessThanOrEqual(before);
  expect(topic!.lastActiveAt).toBeLessThan(before + 86_400_000);
  expect(topic!.asOf).toBe(before + 86_400_000);
  expect(topicBrief(topic!, before + 86_400_000)).toContain("1d ago");
});

function blankTopic(id: string): RecentTopic {
  return {
    topicId: id,
    rootId: id,
    projectId: "",
    scopeId: conversationScope(id),
    owner: "",
    title: id,
    aliases: [],
    objective: "",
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
    sourceWatermark: "0:0",
    schemaVersion: 1,
  };
}

test("the schema is additive: an existing store gains the tables and nothing else", () => {
  const cols = topicSchemaColumns();
  expect(cols).toContain("scope_id");
  expect(cols).toContain("source_watermark");
  const tables = db().db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'recent_topic%'").all() as { name: string }[];
  expect(tables.map((t) => t.name).sort()).toEqual(["recent_topic", "recent_topic_event", "recent_topic_meta", "recent_topic_ref"]);
  expect(newTopicId()).toStartWith("tp_");
});
