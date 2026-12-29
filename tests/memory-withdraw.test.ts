import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { conversationState, readConversationState } from "../src/conversation-state";
import { withdraw } from "../src/engine/tasks";
import { refreshTopic, topicForRoot } from "../src/recent-topic";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import type { Note, Task, ThreadRow } from "../src/types";
import { ensureMemory } from "../src/wake/memory";

let home = "";
let previous: string | undefined;
const actor = { device: "local", scope: "full" as const };

beforeEach(() => {
  previous = process.env.VICBOT_MEMORY_DIR;
  home = mkdtempSync(join(tmpdir(), "vicbot-withdraw-"));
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
// A statement that changes a state, which is what becomes a decision; the opening goal only becomes
// a finding, so a fixture built from it would test nothing about "the earlier decision survives".
const DECIDED = "队列甲主分析改用 n=41，先按这个推进。";
const DROPPED = "更正：队列甲主分析改用 n=777，伪影样本保留。";

function makeTask(id = "twithdraw01", over: Partial<Task> = {}): Task {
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
    result: "主分析已重算。",
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    ...over,
  } as unknown as Task;
}

test('a live answer changes focus without copying the reply into the cached transcript', () => {
  const t = makeTask('tcard', {role:'chat'});
  db().putTask(t);
  say(t.id,'原始问题');
  const card = db().putCard({id:'card',taskId:t.id,kind:'question',allowText:true,title:'材料',body:'数据',options:[],status:'open',answer:null,createdAt:Date.now(),answeredAt:null});
  db().addThread({author:'host',kind:'card',text:'数据',taskId:t.id,cardId:card.id,pointer:null,delivery:'sent'});
  expect(conversationState(t).currentFocus).toBe('原始问题');
  const answered = db().putCard({...card,status:'answered',answer:{text:'发放130份',device:'test',option:null},answeredAt:Date.now()});
  expect(conversationState(t).currentFocus).toBe('发放130份');
  expect(conversationState(t).recentRequests).toEqual(['原始问题','发放130份']);
  expect(JSON.stringify(readConversationState(t.id))).not.toContain('发放130份');
  db().putCard({...answered,status:'expired'});
  expect(conversationState(t).recentRequests).toEqual(['原始问题']);
});

/** A person message, with the note that carried it in the status it has now. */
function say(taskId: string, text: string, note?: { id: string; status: Note["status"]; owner?: string }): ThreadRow {
  if (note) {
    db().putNote({
      id: note.id,
      taskId: note.owner ?? taskId,
      text,
      mode: "push",
      status: note.status,
      device: "local",
      createdAt: Date.now(),
      readAt: null,
      attachments: [],
    });
  }
  return db().addThread({
    author: "person",
    kind: "say",
    text,
    taskId,
    cardId: null,
    pointer: `task:${taskId}`,
    delivery: "sent",
    frame: { decision: "continue", taskId, reason: "explicit", confidence: 1, alt: null, noteId: note?.id ?? null },
  });
}

const decisionTexts = (rootId: string) => (topicForRoot(rootId)?.decisions ?? []).map((decision) => decision.text);

describe("a message withdrawn before it was delivered", () => {
  test("is not a decision, and the one it would have replaced survives", () => {
    const root = makeTask();
    db().putTask(root);
    say(root.id, DECIDED);
    refreshTopic(root.id, { eventId: "first" });
    expect(decisionTexts(root.id).join(" ")).toContain("n=41");
    say(root.id, DROPPED, { id: "n_dropped", status: "withdrawn" });
    refreshTopic(root.id, { eventId: "second" });
    const texts = decisionTexts(root.id).join(" ");
    expect(texts).toContain("n=41");
    expect(texts).not.toContain("777");
  });

  test("is pruned from a snapshot that already recorded it", () => {
    const root = makeTask();
    db().putTask(root);
    say(root.id, DECIDED);
    // The note is still queued when the first snapshot is taken: this is the cached case.
    say(root.id, DROPPED, { id: "n_dropped", status: "queued" });
    refreshTopic(root.id, { eventId: "first" });
    expect(decisionTexts(root.id).join(" ")).toContain("777");
    db().putNote({ ...db().note("n_dropped")!, status: "withdrawn" });
    refreshTopic(root.id, { eventId: "after-withdraw" });
    const texts = decisionTexts(root.id).join(" ");
    expect(texts).not.toContain("777");
    // Dropping one correction must not take the earlier decision with it.
    expect(texts).toContain("n=41");
  });

  test("the same words in a delivered message still stand (two messages are two notes)", () => {
    const root = makeTask();
    db().putTask(root);
    const kept = say(root.id, DECIDED);
    const twin = say(root.id, DECIDED, { id: "n_twin", status: "withdrawn" });
    refreshTopic(root.id, { eventId: "twin" });
    const decisions = topicForRoot(root.id)?.decisions ?? [];
    expect(decisions.length).toBe(1);
    expect(decisions[0]!.refs[0]!.id).toBe(String(kept.id));
    expect(decisions.some((decision) => decision.refs[0]!.id === String(twin.id))).toBe(false);
  });

  test("a message reframed to another conversation keeps its decision", () => {
    const a = makeTask();
    const b = makeTask("twithdraw03", { title: "乙项目主分析", goal: "乙项目改用 n=87。" });
    db().putTask(a);
    db().putTask(b);
    const row = say(a.id, DECIDED, { id: "n_moved", status: "read" });
    // The person corrected the framing: the message belongs to the other conversation now.
    db().reframeRow(row.id, b.id, { decision: "continue", taskId: b.id, reason: "explicit", confidence: 1, alt: null, noteId: "n_moved" });
    refreshTopic(b.id, { eventId: "moved" });
    expect(decisionTexts(b.id).join(" ")).toContain("n=41");
    // And the conversation it came from is untouched by the move.
    refreshTopic(a.id, { eventId: "after-move" });
    expect(topicForRoot(a.id)?.decisions ?? []).toEqual([]);
  });

  test("a note that belongs to another task is not read as this row's withdrawal", () => {
    const root = makeTask();
    db().putTask(root);
    const other = makeTask("twithdraw02", { title: "乙项目", goal: "乙项目主分析改用 n=87。" });
    db().putTask(other);
    say(root.id, DROPPED, { id: "n_elsewhere", status: "withdrawn", owner: other.id });
    refreshTopic(root.id, { eventId: "ownership" });
    expect(decisionTexts(root.id).join(" ")).toContain("777");
  });
});

describe("the conversation state", () => {
  test("drops the withdrawn message and rebuilds a snapshot that was already warm", () => {
    const root = makeTask();
    db().putTask(root);
    say(root.id, GOAL);
    say(root.id, DROPPED, { id: "n_dropped", status: "queued" });
    const warm = conversationState(db().task(root.id)!);
    expect(warm.recentRequests.join(" ")).toContain("777");
    expect(warm.withdrawn).toBe("");
    db().putNote({ ...db().note("n_dropped")!, status: "withdrawn" });
    // Nothing else about the task changed: same updatedAt, same newest row.
    const after = conversationState(db().task(root.id)!);
    expect(after.recentRequests.join(" ")).not.toContain("777");
    expect(after.recentRequests.join(" ")).toContain("n=41");
    expect(after.withdrawn).toBe("n_dropped");
    // And the file on disk is the rebuilt one, not the stale quote.
    expect(readConversationState(root.id)!.recentRequests.join(" ")).not.toContain("777");
  });
});

describe("the prompt", () => {
  test("neither the decision block nor the state carries a withdrawn figure", () => {
    const root = makeTask();
    db().putTask(root);
    say(root.id, DECIDED);
    say(root.id, DROPPED, { id: "n_dropped", status: "queued" });
    refreshTopic(root.id, { eventId: "first" });
    expect(buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "列出主分析步骤" }).memory).toContain("n=777");
    db().putNote({ ...db().note("n_dropped")!, status: "withdrawn" });
    // The snapshot is rebuilt by the withdrawal itself; a read-only flip has to ask for the same
    // rebuild, which is what the product does in `withdraw()`.
    refreshTopic(root.id, { eventId: "after-withdraw" });
    const bundle = buildBundle({ task: root, template: pick("explore"), kind: "bundle", ask: "列出主分析步骤" });
    // The prompt also contains a timestamp, which may end in .777Z.
    expect(bundle.memory).not.toContain("n=777");
    expect(bundle.memory).toContain("n=41");
  });
});

describe("withdraw()", () => {
  test("refreshes the decision snapshot itself, without waiting for the next message", () => {
    const root = makeTask();
    db().putTask(root);
    say(root.id, DECIDED);
    const row = say(root.id, DROPPED, { id: "n_dropped", status: "queued" });
    refreshTopic(root.id, { eventId: "first" });
    expect(decisionTexts(root.id).join(" ")).toContain("777");
    withdraw("n_dropped", actor);
    expect(db().note("n_dropped")!.status).toBe("withdrawn");
    const texts = decisionTexts(root.id).join(" ");
    expect(texts).not.toContain("777");
    expect(texts).toContain("n=41");
    // The audit trail is untouched: the message is still in the transcript, unchanged.
    const kept = db().threadRow(row.id)!;
    expect(kept.text).toBe(DROPPED);
    expect(kept.delivery).toBe("sent");
  });

  test("a delivered note cannot be withdrawn, so a real decision is never taken back", () => {
    const root = makeTask();
    db().putTask(root);
    // A delivered note leaves `queued`, so `withdraw` cannot reach it: the delivered path has no
    // withdrawal at all.
    say(root.id, DECIDED, { id: "n_delivered", status: "read" });
    refreshTopic(root.id, { eventId: "first" });
    expect(() => withdraw("n_delivered", actor)).toThrow(/already delivered or withdrawn/);
    expect(decisionTexts(root.id).join(" ")).toContain("n=41");
  });
});
