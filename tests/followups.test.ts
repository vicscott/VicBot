import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, Store, useStore } from "../src/store";
import { makeTask } from "./workspace-comm-support";
import { prepareFollowup, followupTick, updatePreferences, followupView, egoFallbackAllowed } from "../src/followups";
const hour = 3600000,
  now = new Date(2026, 11, 20, 10).getTime();
const full = { actorDevice: "local", actorScope: "full", project: "study" };
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-reminders-"));
  useStore(new Store(join(home, "store.sqlite")));
});
afterEach(() => {
  db().close();
  rmSync(home, { recursive: true, force: true });
});
function waiting(id: string, meta: Record<string, string> = full) {
  const t = db().putTask(makeTask({ id, status: "waiting_input", meta, createdAt: now - 3 * hour }));
  t.updatedAt = now - 2 * hour;
  db().db.query("UPDATE tasks SET updated_at=?,data=? WHERE id=?").run(t.updatedAt, JSON.stringify(t), id);
  return t;
}
test("follow-up is opt-in, follows host quiet hours, deduplicates over restart and never wakes a worker", () => {
  const task = waiting("remind");
  expect(followupTick(now)).toBe(0);
  updatePreferences({ level: "standard", quietFrom: 22, quietTo: 11 }, "local", now);
  expect(followupTick(now)).toBe(0);
  expect(followupTick(now + hour)).toBe(1);
  db().close();
  useStore(new Store(join(home, "store.sqlite")));
  expect(followupTick(now + 2 * hour)).toBe(0);
  expect(db().threadFor([task.id], 10)).toHaveLength(1);
  expect(db().task(task.id)?.status).toBe("waiting_input");
  expect(db().pendingTasks()).toHaveLength(0);
});
test("daily quota, snooze and project scope apply to reminders and progress", () => {
  waiting("a");
  waiting("b");
  waiting("c", { ...full, project: "elsewhere" });
  updatePreferences({ level: "high", dailyLimit: 1, snoozeUntil: now + hour, project: "study" }, "local", now);
  expect(followupTick(now)).toBe(0);
  expect(followupTick(now + hour)).toBe(1);
  expect(followupTick(now + 2 * hour)).toBe(0);
  expect(db().threadFor(["c"], 10)).toHaveLength(0);
  expect(followupTick(now + 24 * hour)).toBe(1);
});
test("deadlines survive restart, stop after completion and cannot target a foreign channel", () => {
  const task = db().putTask(makeTask({ id: "work", meta: full, updatedAt: now }));
  waiting("other", { ...full, actorDevice: "telegram:3" });
  expect(() => updatePreferences({ level: "high", task: "other", due: now + hour }, "local", now)).toThrow();
  expect(followupView().level).toBe("off");
  updatePreferences({ level: "low", task: task.id, due: now + 3 * hour }, "local", now);
  db().close();
  useStore(new Store(join(home, "store.sqlite")));
  expect(followupTick(now)).toBe(1);
  expect(followupTick(now + hour)).toBe(1);
  db().patchTask(task.id, { status: "done" });
  expect(followupTick(now + 4 * hour)).toBe(0);
  updatePreferences({ task: task.id, due: null }, "local", now);
  expect(followupView().deadlines).toHaveLength(0);
});
test("no product quota or fixed cooldown between separate events", async () => {
  for (let i = 0; i < 25; i++) waiting(`t${i}`);
  updatePreferences({ level: "low" }, "local");
  for (let i = 0; i < 25; i++) expect(followupTick(now + i)).toBe(1);
  expect(followupTick(now + 30)).toBe(0);
  db().putTask(makeTask({ id: "query", meta: full, web: true, status: "done" }));
  updatePreferences(
    { level: "high", researchTask: "query", publicQuery: "open research", project: "study", lookupMinutes: 5 },
    "local",
  );
  let calls = 0;
  const lookup = async () => {
    calls++;
    return { candidates: [] };
  };
  for (let i = 0; i < 3; i++) await prepareFollowup(now + i * 300000, lookup);
  expect(calls).toBe(3);
});
test("background lookup requires explicit scope, reserves one slot across competing ticks, and discards revoked work", async () => {
  const params = { level: "high", project: "study", researchTask: "q", publicQuery: "public title" };
  expect(() => updatePreferences(params, "local", now)).toThrow();
  db().putTask(makeTask({ id: "q", meta: full, web: true, status: "done" }));
  updatePreferences(params, "local", now);
  let calls = 0;
  const lookup = async (query: string) => {
    expect(query).toBe("public title");
    calls++;
    return { candidates: [{ title: "An article", year: 2026, provider: "OpenAlex" }] };
  };
  expect(await Promise.all([prepareFollowup(now, lookup), prepareFollowup(now, lookup)])).toEqual([true, false]);
  expect(followupTick(now)).toBe(1);
  expect(db().threadFor(["q"], 10)[0]?.text).toContain("An article");
  expect(await prepareFollowup(now + 24 * hour, lookup)).toBeFalse();
  expect(
    await prepareFollowup(now + 48 * hour, async (q) => {
      updatePreferences({ level: "off" }, "local");
      return lookup(q);
    }),
  ).toBeFalse();
  expect(await prepareFollowup(now + 72 * hour, lookup)).toBeFalse();
  expect(calls).toBe(3);
});
test("Ego fallback is scoped separately from proactive notifications", () => {
  const t = makeTask({ id: "q", web: true, meta: full });
  expect(egoFallbackAllowed(t)).toBeFalse();
  updatePreferences({ egoFallback: true, project: "study" }, "local");
  expect(egoFallbackAllowed(t)).toBeTrue();
  for (const patch of [
    { actorScope: "standard" },
    { actorDevice: "wechat:a" },
    { project: "other" },
    { workspaceOnly: "1" },
    { readingSnapshot: "s" },
    { watch: "7" },
  ] as Record<string, string>[])
    expect(egoFallbackAllowed({ ...t, meta: { ...full, ...patch } })).toBeFalse();
  expect(followupView().dailyLimit).toBe(0);
  expect(updatePreferences({ dailyLimit: 1000 }, "local").dailyLimit).toBe(1000);
  expect(() => updatePreferences({ dailyLimit: -1 }, "local")).toThrow();
  expect(() => updatePreferences({ quietFrom: 24 }, "local")).toThrow();
});
