import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { grantForTask } from "../src/context/scope";
import { retrieve } from "../src/knowledge/retrieve";
import { recentTopics, refreshTopic } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory, remember } from "../src/wake/memory";

/**
 * Which project's material a turn may read: the grant still decides the scope, and the derived
 * project only ever *excludes*. Two failures were real: five notes from projects the turn may not
 * read displaced the person's own note from a five-slot search, and the roster compared a marker a
 * named project never writes, so every project's titles looked like they belonged to "general".
 */

let home = "";
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-scope-"));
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

test("a named cohort question recovers only its own authorized, corrected statement", () => {
  const ask = "队列甲主分析的样本量是多少，伪影怎样处理？";
  const project = { project: "随访研究" };
  const reader = makeTask("reader", "回顾入组情况", { meta: project });
  db().putTask(reader);
  function seed(id: string, cohort: string, value: number, meta = project) {
    const title = `${cohort}主分析样本量定为 n=44，伪影样本排除。`;
    db().putTask(makeTask(id, title, { meta }));
    const say = (text: string) => db().addThread({ taskId: id, text, author: "person", kind: "say", delivery: "sent", pointer: null, cardId: null });
    say(title);
    const row = say(`决定：样本量更正为 n=${value}，伪影样本保留。`);
    say("样本量更正为 n=88，伪影样本排除吗？");
    refreshTopic(id, { eventId: id });
    return row;
  }
  const corrected = seed("alpha", "队列甲", 46);
  seed("beta", "队列乙", 57);
  seed("private", "队列甲", 90, { project: "其他研究" });
  const hits = retrieve(ask, "current", grantForTask(reader)).hits;
  expect(hits.map(h => h.ref)).toEqual([String(corrected.id)]);
  expect(hits[0]?.snippet).toBe(corrected.text);
  expect(hits[0]?.title).not.toContain("44");
});

test("a long QC question follows its authorized task to corrections outside the global scan", () => {
  const meta = { project: "随访研究" };
  const qc = makeTask("qc", "队列乙质控样本量定为 n=71，伪影排除。", { meta });
  const reader = makeTask("review", "研究复核", { meta });
  const noise = makeTask("noise", "队列丙主分析", { meta: { project: "其他研究" } });
  for (const t of [qc, reader, noise]) db().putTask(t);
  const say = (t: Task, text: string) => db().addThread({ taskId: t.id, text, author: "person", kind: "say", delivery: "sent", pointer: null, cardId: null });
  const initial = say(qc, qc.title);
  const next = say(qc, "决定：样本量更正为 n=72，伪影排除。");
  const last = say(qc, "决定：样本量更正为 n=73，伪影样本保留。");
  refreshTopic(qc.id, { eventId: qc.id });
  for (let i = 0; i < 90; i++) say(noise, `决定：样本量更正为 n=${100 + i}，伪影排除。`);
  refreshTopic(noise.id, { eventId: noise.id });
  const grant = grantForTask(reader);
  const question = "上次那个队列乙质控的样本量是多少，伪影怎么处理？";
  for (const q of [question, "队列乙质控样本量是多少？"]) {
    const hits = retrieve(q, "current", grant).hits;
    expect(hits.map(h => h.ref)).toEqual([String(last.id)]);
    expect(hits[0]?.snippet).toBe(last.text);
  }
  const history = retrieve(question, "history", grant).hits;
  for (const previous of [initial, next]) {
    expect(history.find(h => h.ref === String(previous.id))?.state).toBe("superseded");
  }
});

test("a stale project snapshot cannot authorize a moved conversation", () => {
  const original = { project: "原项目" };
  const source = makeTask("moving", "队列甲主分析样本量定为 n=99，伪影样本排除。", { meta: original });
  const reader = makeTask("reviewer", "项目复核", { meta: original });
  db().putTask(source);
  db().putTask(reader);
  const row = db().addThread({ taskId: source.id, text: source.title, author: "person", kind: "say", delivery: "sent", pointer: null, cardId: null });
  refreshTopic(source.id, { eventId: "before-move" });
  const grant = grantForTask(reader);
  const question = "队列甲主分析的样本量是多少，伪影怎样处理？";
  const visible = (g: typeof grant, intent: "current" | "history" = "current") =>
    retrieve(question, intent, g).hits.some(hit => hit.ref === String(row.id));
  expect(visible(grant)).toBe(true);
  db().patchTask(source.id, { meta: { project: "新项目" } });
  expect(visible(grant)).toBe(false);
  expect(visible(grant, "history")).toBe(false);
  expect(recentTopics({ scopes: grant.scopes }).some(t => t.rootId === source.id)).toBe(false);
  expect(visible(grantForTask(db().task(source.id)!))).toBe(true);
  db().patchTask(source.id, { meta: {} });
  expect(visible(grant)).toBe(false);
});

function makeTask(id: string, title: string, over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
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
    harness: null,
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
    result: "**结论：** 已完成。",
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
    ...over,
  } as Task;
}

const QUESTION = "队列甲主分析的样本量是多少？";
const allText = (bundle: ReturnType<typeof buildBundle>) => bundle.memory + "\n" + bundle.volatile;

describe("a turn's own note survives five notes it may not read", () => {
  test("the person's global note is returned, and no other project's note is", () => {
    const root = makeTask("tscope0001", "整理一下这周的数据。");
    db().putTask(root);
    // Five notes from named projects, each titled with the very words the question uses.
    for (const [i, label] of ["白杨", "松林", "赤枫", "碧潭", "墨石"].entries()) {
      const other = makeTask("tscope10" + String(i).padStart(2, "0"), "队列甲主分析");
      db().putTask(other);
      remember(other.id, { key: "person-" + i, text: label + "项目主分析的样本量 n=" + (87 + i), scope: "long", visibility: "project", origin: "person" });
    }
    remember(root.id, { key: "person-pref", text: "以后队列甲的样本量统一按 n=44 执行。", scope: "long", visibility: "global", origin: "person" });

    const grant = grantForTask(root);
    expect(grant.scopes).toContain("personal:local");
    expect(grant.scopes.some((scope) => scope.startsWith("proj:"))).toBe(false);

    const run = retrieve(QUESTION, "current", grant);
    const notes = run.hits.filter((hit) => hit.kind === "note");
    expect(notes.length).toBe(1);
    expect(notes[0]!.title).toBe("person-pref");
    expect(notes[0]!.snippet).toContain("n=44");
    expect(notes[0]!.scope).toBe("personal:local");
  });
});

describe("the recent-conversation roster", () => {
  test("another named project's conversation is not listed, and its own is", () => {
    const mine = makeTask("tscope0002", "青梧项目：复核质控口径。");
    const other = makeTask("tscope0003", "白杨项目：主分析样本量定为 n=87。");
    db().putTask(mine);
    db().putTask(other);
    refreshTopic(mine.id, { eventId: "t:" + mine.id });
    refreshTopic(other.id, { eventId: "t:" + other.id });

    const text = allText(buildBundle({ task: mine, template: pick("explore"), kind: "bundle", ask: "接着做" }));
    expect(text).not.toContain("白杨项目：主分析样本量定为 n=87");
    expect(text).toContain("青梧项目：复核质控口径");
  });

  test("a general conversation does not list a named project's work", () => {
    const general = makeTask("tscope0004", "整理一下这周的数据。");
    const named = makeTask("tscope0005", "青梧项目：主分析样本量定为 n=41，排除 3 例伪影。");
    db().putTask(general);
    db().putTask(named);
    refreshTopic(general.id, { eventId: "t:" + general.id });
    refreshTopic(named.id, { eventId: "t:" + named.id });

    const text = allText(buildBundle({ task: general, template: pick("explore"), kind: "bundle", ask: "接着做" }));
    expect(text).not.toContain("n=41");
  });
});
