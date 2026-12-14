import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { conversationState, readConversationState, resetConversationState } from "../src/conversation-state";
import { refreshTopic, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory, remember, searchMemory } from "../src/wake/memory";

let home = "";
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-context-"));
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

const GOAL = "队列甲主分析样本量：今天定下 n=41，排除伪影，下一步核对 2024 随访表。";
const CORRECTION = "更正：队列甲主分析改用 n=44，伪影样本保留，改做敏感性分析。";

function makeTask(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: "队列甲主分析",
    goal: GOAL,
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "triage",
    // A topic exists once there is an answer to remember, not merely because somebody typed.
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
    // Deliberately without the figure: the stale snapshot must not carry it by accident.
    result: "**结论：** 主分析已重算。",
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    ...over,
  } as unknown as Task;
}

const say = (taskId: string, text: string) => db().addThread({ author: "person", kind: "say", text, taskId, cardId: null, pointer: "task:" + taskId, delivery: "sent" });

/** Turn one settles 41 and a snapshot is taken; turn two corrects it to 44. */
function seedCorrected() {
  const root = makeTask("troot000001");
  db().putTask(root);
  say(root.id, GOAL);
  refreshTopic(root.id, { eventId: "seed-1" });
  conversationState(db().task(root.id)!);
  const second = say(root.id, CORRECTION);
  refreshTopic(root.id, { eventId: "seed-2" });
  db().patchTask(root.id, { updatedAt: Date.now() });
  return { root: db().task(root.id)!, correctionRow: second.id };
}

function envelopeOf(text: string, source: string): string {
  return new RegExp('source="' + source + '"[\\s\\S]*?<\\/external>').exec(text)?.[0] ?? "";
}
/** Triage memory is assembled into the volatile part; the worker's goes into memory. */
const allText = (bundle: ReturnType<typeof buildBundle>) => bundle.memory + "\n" + bundle.volatile;

describe("the conversation's own decision reaches the prompt", () => {
  test("triage sees the correction, where it came from, inside its own envelope", () => {
    const { root, correctionRow } = seedCorrected();
    expect(pick("triage").role).toBe("triage");
    const bundle = buildBundle({ task: root, template: pick("triage"), kind: "bundle", ask: "把 2024 随访表核对一遍" });
    const block = envelopeOf(allText(bundle), "conversation-decisions");
    expect(block).toContain(CORRECTION);
    expect(block).toContain('id="' + root.id + '"');
    expect(block).toContain("from #" + correctionRow);
    // The request repeats no figure: anything with 44 in it came from memory.
    expect("把 2024 随访表核对一遍").not.toContain("44");
  });

  test("the worker stage sees it too, and the stale snapshot is rebuilt rather than read", () => {
    const { root } = seedCorrected();
    const stale = readConversationState(root.id);
    expect(stale).not.toBeNull();
    expect(JSON.stringify(stale)).not.toContain("44");
    const before = JSON.stringify(readConversationState(root.id));
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "列出主分析步骤" });
    expect(envelopeOf(bundle.memory, "conversation-decisions")).toContain(CORRECTION);
    expect(envelopeOf(bundle.memory, "conversation-state")).toContain("n=44");
    const refreshed = readConversationState(root.id)!;
    expect(refreshed.recentRequests.join(" ")).toContain("n=44");
    expect(JSON.stringify(refreshed)).not.toBe(before);
  });

  test("a different topic's decision is never presented as this conversation's", () => {
    const { root } = seedCorrected();
    const other = makeTask("troot000002", { title: "乙项目主分析", goal: "乙项目主分析改用 n=87，按批次分层。" });
    db().putTask(other);
    say(other.id, other.goal);
    refreshTopic(other.id, { eventId: "seed-other" });
    expect(topicForRoot(other.id)!.decisions.length).toBeGreaterThan(0);
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "列出主分析步骤" });
    const own = envelopeOf(bundle.memory, "conversation-decisions");
    expect(own).toContain("n=44");
    expect(own).not.toContain("87");
  });

  test("the block is bounded and keeps the newest decisions", () => {
    const { root } = seedCorrected();
    for (let i = 0; i < 4; i++) say(root.id, "第 " + (i + 5) + " 次更正：改用 n=" + (50 + i) + "，" + "样本量调整理由说明".repeat(20) + "。");
    refreshTopic(root.id, { eventId: "seed-many" });
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "继续" });
    const block = envelopeOf(bundle.memory, "conversation-decisions");
    expect(block.length).toBeGreaterThan(100);
    expect(block.length).toBeLessThanOrEqual(1100);
    expect(block.split("\n").filter((line) => line.startsWith("- [")).length).toBeLessThanOrEqual(3);
  });

  test("a role without the knowledge grant gets no memory, and the skip is counted", () => {
    const { root } = seedCorrected();
    const coder = { ...root, role: "build" as const };
    const bundle = buildBundle({ task: coder, template: pick("explore"), kind: "bundle", ask: "改一下这个函数" });
    expect(bundle.memory).toBe("");
    expect(bundle.volatile).not.toContain("conversation-decisions");
    const events = db().events(coder.id, 0).map((row) => row.event as unknown as Record<string, unknown>);
    const skip = events.find((event) => event.kind === "memory" && event.action === "search.skip");
    expect(skip?.reason).toBe("no-knowledge");
  });

  test("a suppressed row is dropped by a rebuild, but a decision already recorded is not withdrawn", () => {
    const { root, correctionRow } = seedCorrected();
    db().db.query("UPDATE thread SET delivery = 'suppressed' WHERE id = ?").run(correctionRow);
    refreshTopic(root.id, { eventId: "after-suppress" });
    const decisions = topicForRoot(root.id)!.decisions;
    // Observed, not desired: the snapshot carries a decision forward. Suppressing the row after the
    // snapshot exists does not take the decision back, so the block keeps showing it.
    expect(decisions.length).toBeGreaterThan(0);
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "继续" });
    expect(envelopeOf(bundle.memory, "conversation-decisions")).toContain("n=44");
  });

  test("a reset snapshot is rebuilt on the next prompt, so clearing the file alone does not hide the conversation", () => {
    const { root } = seedCorrected();
    resetConversationState(root);
    expect(readConversationState(root.id)!.recentRequests).toEqual([]);
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "继续" });
    // Documented, not desired: a reset leaves no mark, so the rebuild fills the snapshot again.
    expect(readConversationState(root.id)!.recentRequests.length).toBeGreaterThan(0);
    expect(envelopeOf(bundle.memory, "conversation-state")).toContain("n=44");
  });
});

describe("one row per recall call", () => {
  function searchEvents(taskId: string) {
    return db()
      .events(taskId, 0)
      .map((row) => row.event as unknown as Record<string, unknown>)
      .filter((event) => event.kind === "memory" && (event.action === "search" || event.action === "search.skip"));
  }

  test("two notes taken by one call are one call with two hits", () => {
    const { root } = seedCorrected();
    remember(root.id, { key: "RUV-流程", text: "批次校正用 RUV-III", scope: "long", visibility: "global" });
    remember(root.id, { key: "随访表-版本", text: "2024 随访表是 v3", scope: "long", visibility: "global" });
    expect(searchMemory("RUV-流程 随访表-版本", { limit: 3 }).length).toBe(2);
    const bundle = buildBundle({ task: { ...root, title: "RUV-流程 随访表-版本" }, template: pick("explore"), kind: "bundle", ask: "RUV-流程 随访表-版本" });
    const searches = searchEvents(root.id).filter((event) => event.action === "search");
    expect(searches.length).toBe(1);
    expect(searches[0]!.hits).toBe(2);
    expect((searches[0]!.notes as string[]).length).toBe(2);
    const recalls = db().events(root.id, 0).map((row) => row.event as unknown as Record<string, unknown>).filter((event) => event.action === "recall");
    expect(recalls.length).toBe(2);
    expect(bundle.memory).toContain("Long-term notes that match this task");
  });

  test("a real call with no hits is a row with zero hits, not silence", () => {
    const { root } = seedCorrected();
    buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "把这段英文摘要改写成中文" });
    const searches = searchEvents(root.id);
    expect(searches.length).toBe(1);
    expect(searches[0]!.action).toBe("search");
    expect(searches[0]!.hits).toBe(0);
  });

  test("triage with no notes records a skip, which is not a zero-hit call", () => {
    const { root } = seedCorrected();
    buildBundle({ task: root, template: pick("triage"), kind: "bundle", ask: "把计划排出来" });
    const events = searchEvents(root.id);
    expect(events.length).toBe(1);
    expect(events[0]!.action).toBe("search.skip");
    expect(events[0]!.reason).toBe("no-long-notes");
  });

  test("the call row carries the request and attempt it served, and leaves them out when unknown", () => {
    const { root } = seedCorrected();
    buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "列出主分析步骤", origin: { trace: "tr_request_1", attempt: "at_1" } });
    buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "列出主分析步骤" });
    const rows = searchEvents(root.id).filter((event) => event.action === "search") as Record<string, unknown>[];
    expect(rows.length).toBe(2);
    expect(rows[0]!.trace).toBe("tr_request_1");
    expect(rows[0]!.attempt).toBe("at_1");
    expect(rows[0]!.scope).toBe("long-term-notes");
    // A caller that does not know the identity leaves the field absent rather than guessing.
    expect("trace" in rows[1]!).toBe(false);
    expect("attempt" in rows[1]!).toBe(false);
  });

  test("a skipped call is counted with its reason and the same identity", () => {
    const { root } = seedCorrected();
    const coder = { ...root, role: "build" as const };
    buildBundle({ task: coder, template: pick("explore"), kind: "bundle", ask: "改这个函数", origin: { trace: "tr_skip", attempt: "at_skip" } });
    const skip = searchEvents(coder.id).find((event) => event.action === "search.skip")!;
    expect(skip.reason).toBe("no-knowledge");
    expect(skip.scope).toBe("long-term-notes");
    expect(skip.trace).toBe("tr_skip");
  });

  test("the stored row holds no query text and no note body", () => {
    const { root } = seedCorrected();
    const secret = "SENTINELQUERYTEXT";
    buildBundle({ task: { ...root, title: secret }, template: pick("explore"), kind: "bundle", ask: secret });
    const raw = JSON.stringify(db().events(root.id, 0).map((row) => row.event));
    expect(raw).not.toContain(secret);
    expect(raw).toContain("queryChars");
    expect(raw).toContain("queryHash");
  });
});
