import { expect, test } from "bun:test";
import type { Check, Task } from "../src/types";
import { deliver, homeOf, type Link } from "../ui/core/deliver";
import { readOldAddress } from "../ui/core/router";
import { worldOf } from "../ui/core/world";
import { edges, layers } from "../ui/features/board/graph";
import { fold, inner, type Activity } from "../ui/features/record/log";
import { verdicts } from "../ui/features/task/rule";
import { scales, tightest } from "../ui/features/task/usage";
import { createOutboxItem, type OutboxItem } from "../ui/outbox";

const http = (status: number) => Object.assign(new Error(`status ${status}`), { status });

/** A server and an outbox that record what reaches them. */
function link(replies: (Error | unknown)[], device = "phone") {
  const posted: Record<string, unknown>[] = [];
  const saved: OutboxItem[] = [];
  const opened: string[] = [];
  let sent = 0;
  const own: Link = {
    device: async () => device,
    post: async <T>(event: Record<string, unknown>) => {
      posted.push(event);
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply as T;
    },
    save: async (next) => (saved.push(next), next),
    opened: (id) => void opened.push(id),
    sent: async () => void sent++,
  };
  return { own, posted, saved, opened, sent: () => sent, last: () => saved.at(-1)! };
}
const first = () => createOutboxItem({ id: "m1", payload: { type: "say", text: "hello", newTalk: true }, target: "New talk", device: "phone" });
const made = { conversation: { id: "c1" } };

test("a pre-commit timeout can be retried with the same ids, without clearing an earlier uncertainty", async () => {
  const timeout = Object.assign(http(503), { code: "intake_timeout" });
  const slow = link([made, timeout]);
  await deliver(first(), slow.own);
  expect(slow.last()).toMatchObject({ state: "pending", error: "intake_timeout", attempted: false });
  const retry = link([made, { row: { id: 12 } }]);
  await deliver(slow.last(), retry.own);
  expect(retry.posted).toEqual(slow.posted);
  expect(retry.sent()).toBe(1);
  const lost = link([made, timeout]);
  await deliver({ ...first(), attempted: true, state: "uncertain" }, lost.own);
  expect(lost.last().state).toBe("uncertain");
});

test("a first message opens one Talk, and a lost reply is retried under the same ids", async () => {
  const lost = link([made, new Error("connection closed")]);
  expect(await deliver(first(), lost.own)).toBeNull();
  expect(lost.last().state).toBe("uncertain");
  expect(lost.sent()).toBe(0);

  const again = link([made, { row: { id: 7 } }]);
  expect((await deliver(lost.last(), again.own))?.row?.id).toBe(7);
  expect(again.sent()).toBe(1);
  expect(again.posted).toEqual(lost.posted);
  expect(again.posted.map((event) => event.id)).toEqual(["m1-t", "m1"]);
  expect(again.posted[1]).toMatchObject({ conversationId: "c1", clientMsgId: "m1", text: "hello" });
  expect(again.posted[1]).not.toHaveProperty("newTalk");
});

test("a message never claims a delivery it cannot prove", async () => {
  const unreadable = link([made, {}]);
  await deliver(first(), unreadable.own);
  expect([unreadable.last().state, unreadable.sent()]).toEqual(["uncertain", 0]);

  const refused = link([made, http(400)]);
  await deliver(first(), refused.own);
  expect(refused.last().state).toBe("rejected");

  // Signed out or busy is not a refusal of the message itself.
  for (const [status, state] of [[401, "pending"], [429, "uncertain"], [503, "uncertain"]] as const) {
    const later = link([made, http(status)]);
    await deliver(first(), later.own);
    expect(later.last().state).toBe(state);
  }

  // The Talk was not opened, so the message itself never left.
  const early = link([new Error("offline")]);
  await deliver(first(), early.own);
  expect([early.last().state, early.opened.length]).toEqual(["pending", 0]);
});

test("another device or another tab stops a delivery before anything is posted", async () => {
  const other = link([], "laptop");
  await deliver(first(), other.own);
  expect([other.last().state, other.posted.length]).toEqual(["blocked", 0]);

  const taken = link([]);
  await deliver(first(), { ...taken.own, save: async () => null });
  expect(taken.posted).toHaveLength(0);
});

test("only a planned goal is a Task; earlier daily chats marked main stay Talks", () => {
  const task = (over: Partial<Task>) => ({ shape: "direct", role: "worker", meta: {}, ...over }) as Task;
  const main = { kind: "main", executionId: "t1" } as const;
  expect(worldOf(main, task({ shape: "orchestrated" }))).toBe("task");
  expect(worldOf(main, task({ meta: { knowledgeMaintenance: "1" } }))).toBe("task");
  expect(worldOf(main, task({ shape: 'single', meta: { deliveryCoverage:'1' } }))).toBe('task');
  expect(worldOf(main, task({}))).toBe("talk");
  expect(worldOf({ kind: "standalone", executionId: null }, undefined)).toBe("talk");
  expect(worldOf({ kind: "standalone", executionId: "t1" }, task({ shape: "orchestrated" }))).toBe("talk");
  expect(worldOf({ kind: "branch", executionId: "t1" }, task({}))).toBeNull();
  expect(worldOf(main, task({ meta: { mergedInto: "t2" } }))).toBeNull();
  expect(worldOf(main, undefined)).toBeNull();
});

test("the board puts a part below everything it waits for and survives broken plans", () => {
  const part = (key: string, ...dependsOn: string[]) => ({ key, dependsOn });
  const keys = (rows: { key: string }[][]) => rows.map((row) => row.map((item) => item.key));
  const plan = layers([part("a"), part("b", "a"), part("c", "a", "b"), part("d")]);
  expect(keys(plan)).toEqual([["a", "d"], ["b"], ["c"]]);
  expect(edges(plan)).toEqual([
    { from: null, to: "a", skips: false },
    { from: null, to: "d", skips: false },
    { from: "a", to: "b", skips: false },
    { from: "a", to: "c", skips: true },
    { from: "b", to: "c", skips: false },
    { from: "d", to: null, skips: true },
    { from: "c", to: null, skips: false },
  ]);
  // A cycle or a name outside the board still draws every part once.
  for (const broken of [[part("a", "b"), part("b", "a")], [part("a", "gone")], [part("a", "a")]])
    expect(keys(layers(broken)).flat().sort()).toEqual(broken.map((item) => item.key));
});

test("the record folds a burst into one line but never a failure", () => {
  let seq = 0;
  const act = (type: string, over: Partial<Activity> = {}): Activity => ({ seq: ++seq, conversationId: "c1", taskId: "t1", ts: 1000 * seq, type, bot: "coder", phase: null, ok: null, ...over });
  const tool = (ok: number) => [act("tool", { phase: "start" }), act("tool", { phase: "end", ok })];
  expect(fold([...tool(1), ...tool(1), ...tool(0), ...tool(1)]).map((line) => [line.count, line.bad])).toEqual([[3, false], [1, true], [1, false]]);
  // Another bot, another part or a long silence starts a new line.
  expect(fold([act("tool"), act("tool", { bot: "researcher" }), act("tool", { bot: "researcher", conversationId: "c2" }), act("tool", { bot: "researcher", conversationId: "c2", ts: 9e9 })])).toHaveLength(4);
  // A type this page has no words for is kept, one press away.
  expect([act("tool"), act("brand.new"), act("usage"), act("status")].map(inner)).toEqual([false, true, true, false]);
});

test("a part is judged by its own rules only, and an unreported price is not a free one", () => {
  const acceptance = [{ id: "c1", kind: "file", path: "a.csv" }, { id: "c2", kind: "cmd", cmd: "true" }, { id: "c3", kind: "judge", rubric: "ok" }] as Check[];
  const result = (taskId: string, id: string, ok: boolean) => ({ taskId, id, ok, detail: "", attempt: 1 });
  // An engine check that failed on an earlier attempt stays on record, and another part may use the same ids.
  const results = [result("t1", "deliverable", false), result("t1", "c1", true), result("t2", "c3", true), result("t1", "c2", false)];
  expect(verdicts({ childTaskId: "t1", acceptance }, results).map((entry) => entry.ok)).toEqual([true, false, null]);
  expect(verdicts({ childTaskId: "t1", acceptance: [] }, results)).toEqual([]);

  const list = scales({ toolCalls: 23, minutes: 38, cost: 0 }, { toolCalls: 240, minutes: 45, cost: 9 });
  expect(list.map((scale) => scale.share)).toEqual([38 / 45, 23 / 240, null]);
  expect(list[2]!.text).toStartWith("—");
  expect(tightest(list)).toBe(list[0]!);
  // Over the limit, or with no limit at all, the scale still has two ends.
  expect(scales({ toolCalls: 9, minutes: 60, cost: 1 }, { toolCalls: 0, minutes: 45, cost: 9 }).map((scale) => scale.share)).toEqual([1, 0, 1 / 9]);
});

test("a message saved by the earlier page is still shown where it belongs", () => {
  const home = (payload: object, opened?: string) => homeOf({ payload: { type: "say", text: "x", ...payload } } as OutboxItem, opened, (task) => `talk-of-${task}`);
  expect(home({ conversationId: "c1", taskId: "t1" })).toBe("c1");
  // The earlier page named a Task, or the talk its words came from, instead of a conversation.
  expect(home({ taskId: "t1" })).toBe("talk-of-t1");
  expect(home({ context: "t2" })).toBe("talk-of-t2");
  expect(home({}, "c2")).toBe("c2");
  // Nothing names a place, so the front page of Talk keeps it in sight.
  expect(home({ fresh: true })).toBeNull();
});

test("addresses from the earlier page still open, and a pairing code never stays in one", () => {
  expect(readOldAddress("", "#pair=%20ab2c3d4e%20")).toEqual({ pairCode: "AB2C3D4E", to: "#/talk" });
  expect(readOldAddress("?c=t0123456789", "")).toEqual({ pairCode: "", to: "#/open/t0123456789" });
  expect(readOldAddress("?task=t0123456789", "").to).toBe("#/open/t0123456789");
  expect(readOldAddress("", "#t0123456789").to).toBe("#/open/t0123456789");
  expect(readOldAddress("?new=1", "").to).toBe("#/talk");
  expect(readOldAddress("", "#/task/t0123456789/board").to).toBeNull();
});
