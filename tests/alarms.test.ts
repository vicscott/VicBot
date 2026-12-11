import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alarmPluginView, alarmTick, createAlarm, listAlarms, nextAlarmAt, pauseAlarm, removeAlarm, resumeAlarm, setAlarmsInstalled } from "../src/alarms";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";

let dir = "";
const previous = process.env.VICBOT_ALARMS_DIR;
const actor = { device: "test" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-alarms-"));
  process.env.VICBOT_ALARMS_DIR = dir;
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
});

afterEach(() => {
  if (previous === undefined) delete process.env.VICBOT_ALARMS_DIR;
  else process.env.VICBOT_ALARMS_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

test("the plugin is opt-in and uninstall pauses rather than deletes schedules", () => {
  expect(alarmPluginView().installed).toBe(false);
  expect(() => createAlarm({ title: "Weekly papers", goal: "Summarize papers", cadence: "weekly", at: "10:00" }, actor)).toThrow(/not installed/);
  setAlarmsInstalled(true);
  const alarm = createAlarm({ title: "Weekly papers", goal: "Summarize papers", cadence: "weekly", at: "10:00", weekday: 1 }, actor);
  expect(alarm.status).toBe("armed");
  setAlarmsInstalled(false);
  expect(listAlarms()).toEqual([]);
  setAlarmsInstalled(true);
  expect(db().alarm(alarm.id)?.status).toBe("paused");
  expect(resumeAlarm(alarm.id, actor).status).toBe("armed");
});

test("one-time, daily and weekly schedules compute the next local occurrence", () => {
  const now = new Date(2026, 11, 9, 8, 0, 0, 0).getTime(); // Wednesday
  expect(nextAlarmAt(now, "daily", 10 * 60, null)).toBe(new Date(2026, 11, 9, 10, 0, 0, 0).getTime());
  expect(nextAlarmAt(now, "weekly", 10 * 60, 1)).toBe(new Date(2026, 11, 14, 10, 0, 0, 0).getTime());
  const once = new Date(2026, 11, 10, 9, 30, 0, 0).getTime();
  expect(nextAlarmAt(now, "once", 0, null, once)).toBe(once);
});

test("a due alarm creates one task and a one-time alarm becomes done", () => {
  setAlarmsInstalled(true);
  const at = new Date(Date.now() + 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const local = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const alarm = createAlarm({ title: "Send the summary", goal: "Write a short summary.", cadence: "once", at: local, route: "explore", effort: "quick" }, actor);
  const due = alarm.nextAt + 1;
  expect(alarmTick(due)).toBe(1);
  expect(alarmTick(due)).toBe(0);
  const stored = db().alarm(alarm.id)!;
  expect(stored.status).toBe("done");
  expect(stored.lastTaskId).toBeTruthy();
  expect(db().task(stored.lastTaskId!)?.meta.alarm).toBe(String(alarm.id));
});

test("pause, resume and delete keep the schedule durable", () => {
  setAlarmsInstalled(true);
  const alarm = createAlarm({ title: "Daily check", goal: "Check the queue.", cadence: "daily", at: "09:00" }, actor);
  pauseAlarm(alarm.id, actor);
  expect(db().alarm(alarm.id)?.status).toBe("paused");
  resumeAlarm(alarm.id, actor);
  expect(db().alarm(alarm.id)?.status).toBe("armed");
  removeAlarm(alarm.id, actor);
  expect(db().alarm(alarm.id)).toBeNull();
});
