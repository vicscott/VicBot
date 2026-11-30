import { beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { report } from "../src/engine/host";
import { db, Store, useStore } from "../src/store";
import { deliverDueWatchReports } from "../src/telegram-delivery";
import type { Sender, TelegramConfig } from "../src/telegram-config";
import { seedTemplates } from "../src/templates";
import type { Task } from "../src/types";
import { ensureMemory } from "../src/wake/memory";
import { createWatch, removeWatch, setWatchDelivery } from "../src/watch";

setDefaultTimeout(10_000);

const cfg: TelegramConfig = { token: "TEST", chats: new Set(["42", "77"]), api: "http://telegram.test", pollSec: 0 };

beforeAll(() => {
  useStore(new Store(":memory:"));
  ensureMemory();
  seedTemplates();
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
});

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t_watch",
    title: "Watch: the policy",
    goal: "Check the policy",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "deep",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "done",
    statusReason: null,
    rootId: "t_watch",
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
    result: "The policy changed in 2026. https://example.org/policy",
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  };
}

function capture(): { sent: { chat: string; text: string }[]; send: Sender } {
  const sent: { chat: string; text: string }[] = [];
  let id = 0;
  const send: Sender = async (chat, text) => {
    sent.push({ chat, text });
    return ++id;
  };
  return { sent, send };
}

async function withTelegram<T>(fn: () => T | Promise<T>): Promise<T> {
  const token = process.env.VICBOT_TELEGRAM_TOKEN;
  const chats = process.env.VICBOT_TELEGRAM_CHATS;
  try {
    process.env.VICBOT_TELEGRAM_TOKEN = "TEST";
    process.env.VICBOT_TELEGRAM_CHATS = "42,77";
    return await fn();
  } finally {
    if (token === undefined) delete process.env.VICBOT_TELEGRAM_TOKEN;
    else process.env.VICBOT_TELEGRAM_TOKEN = token;
    if (chats === undefined) delete process.env.VICBOT_TELEGRAM_CHATS;
    else process.env.VICBOT_TELEGRAM_CHATS = chats;
  }
}

test("a completed watch report is queued once per allowlisted chat and replays do not duplicate it", async () => {
  await withTelegram(async () => {
    const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00", delivery: "telegram" });
    report(task({ meta: { watch: String(w.id) } }));
    report(task({ meta: { watch: String(w.id) } }));
    const queued = db().watchDeliveries(w.id);
    expect(queued.map((r) => r.chatId).sort()).toEqual(["42", "77"]);
    expect(queued.every((r) => r.status === "pending" && r.text.includes("The policy changed"))).toBe(true);

    const { sent, send } = capture();
    expect(await deliverDueWatchReports(cfg, send, Date.now() + 1000)).toBe(2);
    expect(sent.map((s) => s.chat).sort()).toEqual(["42", "77"]);
    expect(sent.every((s) => s.text.includes(`Watch #${w.id}: Check the policy`))).toBe(true);
    expect(db().watchDeliveries(w.id).every((r) => r.status === "sent" && r.sentAt !== null)).toBe(true);

    const again = capture();
    expect(await deliverDueWatchReports(cfg, again.send, Date.now() + 60_000)).toBe(0);
    expect(again.sent).toEqual([]);
  });
});

test("a failed Telegram send backs off, redacts the token, and succeeds on a later tick", async () => {
  await withTelegram(async () => {
    const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00", delivery: "telegram" });
    db().queueWatchDelivery({ watchId: w.id, taskId: "t_retry", chatId: "42", text: "Watch #1\n\nDone: policy changed" });
    const now = Date.now() + 1000;
    let fail = true;
    const send: Sender = async () => {
      if (fail) throw new Error("Telegram /botTEST failed");
      return 1;
    };
    expect(await deliverDueWatchReports(cfg, send, now)).toBe(0);
    const first = db().watchDeliveries(w.id)[0]!;
    expect(first.status).toBe("pending");
    expect(first.attempts).toBe(1);
    expect(first.nextAt).toBeGreaterThan(now);
    expect(first.lastError).toContain("[redacted]");
    expect(first.lastError).not.toContain("TEST");
    expect(await deliverDueWatchReports(cfg, send, now + 1)).toBe(0);
    fail = false;
    expect(await deliverDueWatchReports(cfg, send, first.nextAt)).toBe(1);
    expect(db().watchDeliveries(w.id)[0]!.status).toBe("sent");
  });
});

test("chats outside the allowlist, disabled delivery and deletion never send", async () => {
  await withTelegram(async () => {
    const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00", delivery: "telegram" });
    db().queueWatchDelivery({ watchId: w.id, taskId: "t_bad_chat", chatId: "999", text: "Watch #1\n\nDone" });
    const { sent, send } = capture();
    expect(await deliverDueWatchReports(cfg, send, Date.now() + 1000)).toBe(0);
    expect(sent).toEqual([]);
    expect(db().watchDeliveries(w.id)[0]!.status).toBe("failed");

    db().queueWatchDelivery({ watchId: w.id, taskId: "t_off", chatId: "42", text: "Watch #1\n\nDone" });
    setWatchDelivery(w.id, "none");
    expect(db().watchDeliveries(w.id).filter((r) => r.status === "pending")).toEqual([]);

    db().queueWatchDelivery({ watchId: w.id, taskId: "t_deleted", chatId: "42", text: "Watch #1\n\nDone" });
    removeWatch(w.id);
    expect(db().watchDeliveries(w.id)).toEqual([]);
    expect(await deliverDueWatchReports(cfg, send, Date.now() + 1000)).toBe(0);
  });
});

test("watch reports with no Telegram opt-in are not queued", () => {
  const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00" });
  report(task({ meta: { watch: String(w.id) } }));
  expect(db().watchDeliveries(w.id)).toEqual([]);
});

test("a blocked watch run is delivered with its reason", async () => {
  await withTelegram(async () => {
    const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00", delivery: "telegram" });
    report(task({ status: "blocked", statusReason: "review could not run", meta: { watch: String(w.id) } }));
    const rows = db().watchDeliveries(w.id);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text).toContain("Blocked");
    expect(rows[0]!.text).toContain("review could not run");
  });
});

test("a watch report carries source memory once two completed runs exist", async () => {
  await withTelegram(async () => {
    const w = createWatch({ goal: "Check the policy", cadence: "daily", at: "09:00", delivery: "telegram" });
    db().putTask(task({ id: "t_mem_old", status: "done", result: "Old ([a](https://example.com/a)).", createdAt: 1000, updatedAt: 1000, meta: { watch: String(w.id) } }));
    db().putTask(task({ id: "t_mem_new", status: "done", result: "New ([a](https://example.com/a)). Also ([b](https://example.com/b)).", createdAt: 2000, updatedAt: 2000, meta: { watch: String(w.id) } }));
    report(task({ id: "t_mem_report", status: "blocked", statusReason: "needs a reviewer", meta: { watch: String(w.id) } }));
    const rows = db().watchDeliveries(w.id);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text).toContain("Source memory: 2 distinct cited sources across 2 completed runs; 1 recurring, 1 new in the latest completed run.");
  });
});
