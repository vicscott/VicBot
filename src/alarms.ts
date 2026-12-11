import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config";
import { createTask, titleOf } from "./engine/create";
import { db } from "./store";
import { EFFORTS, FINAL, ROUTES, type Alarm, type AlarmCadence, type Effort, type Route } from "./types";
import { kick } from "./wake/kick";

/**
 * Optional Alarms plugin.
 *
 * An alarm is a durable local-time schedule that creates a fresh task when it fires. It deliberately
 * does not reuse a conversation: a scheduled literature review should not inherit an old turn's
 * assumptions. The database claims a slot before spawning, so restarting the daemon cannot fire the
 * same occurrence twice.
 */

const dir = (): string => process.env.VICBOT_ALARMS_DIR?.trim() || join(HOME, "alarms");
const installedPath = (): string => join(dir(), "installed");

export function alarmsInstalled(): boolean {
  return existsSync(installedPath());
}

export function setAlarmsInstalled(installed: boolean): void {
  if (installed) {
    mkdirSync(dir(), { recursive: true, mode: 0o700 });
    writeFileSync(installedPath(), "", { mode: 0o600 });
    return;
  }
  rmSync(installedPath(), { force: true });
  // Uninstall is a pause, not a deletion: schedules survive a reinstall but cannot fire while the
  // plugin is absent.
  for (const alarm of db().alarms()) if (alarm.status === "armed") db().patchAlarm(alarm.id, { status: "paused" });
}

export function alarmPluginView(): { installed: boolean; count: number; armed: number } {
  const alarms = alarmsInstalled() ? db().alarms() : [];
  return { installed: alarmsInstalled(), count: alarms.length, armed: alarms.filter((a) => a.status === "armed").length };
}

function requireInstalled(): void {
  if (!alarmsInstalled()) throw new Error("the Alarms plugin is not installed");
}

export function parseClock(raw: string): number {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw.trim());
  if (!match) throw new Error("time must be HH:MM in 24-hour local time");
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatClock(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function weekday(raw: unknown): number {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 6) return raw;
  if (typeof raw === "string" && /^[0-6]$/.test(raw)) return Number(raw);
  throw new Error("weekday must be 0..6 (Sunday is 0)");
}

export function nextAlarmAt(now: number, cadence: AlarmCadence, atMinute: number, day: number | null, onceAt?: number): number {
  if (cadence === "once") {
    if (!onceAt || !Number.isFinite(onceAt)) throw new Error("a one-time alarm needs an exact date and time");
    return onceAt;
  }
  const base = new Date(now);
  const candidate = new Date(base.getFullYear(), base.getMonth(), base.getDate(), Math.floor(atMinute / 60), atMinute % 60, 0, 0);
  if (cadence === "daily") {
    if (candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 1);
    return candidate.getTime();
  }
  const target = day ?? 1;
  candidate.setDate(candidate.getDate() + ((target - base.getDay() + 7) % 7));
  if (candidate.getTime() <= now) candidate.setDate(candidate.getDate() + 7);
  return candidate.getTime();
}

export interface NewAlarm {
  title: string;
  goal: string;
  cadence: AlarmCadence;
  at: string;
  weekday?: unknown;
  route?: Route;
  effort?: Effort;
}

export function createAlarm(input: NewAlarm, actor: { device: string } | null = null): Alarm {
  requireInstalled();
  const title = input.title.replace(/\s+/g, " ").trim();
  const goal = input.goal.replace(/\s+/g, " ").trim();
  if (!title || title.length > 160) throw new Error("title must be 1..160 characters");
  if (!goal || goal.length > 4000) throw new Error("goal must be 1..4000 characters");
  if (!["once", "daily", "weekly"].includes(input.cadence)) throw new Error("cadence must be once, daily or weekly");
  const route = input.route ?? "explore";
  const effort = input.effort ?? "standard";
  if (!(ROUTES as readonly string[]).includes(route)) throw new Error("unknown route");
  if (!(EFFORTS as readonly string[]).includes(effort)) throw new Error("unknown effort");
  const now = Date.now();
  let atMinute = 0;
  let onceAt: number | undefined;
  let day: number | null = null;
  if (input.cadence === "once") {
    onceAt = new Date(input.at).getTime();
    if (!Number.isFinite(onceAt)) throw new Error("a one-time alarm needs an exact date and time");
    if (onceAt <= now) throw new Error("a one-time alarm must be in the future");
    const date = new Date(onceAt);
    atMinute = date.getHours() * 60 + date.getMinutes();
  } else {
    atMinute = parseClock(input.at);
    day = input.cadence === "weekly" ? weekday(input.weekday ?? 1) : null;
  }
  const alarm = db().addAlarm({ title, goal, cadence: input.cadence, atMinute, weekday: day, status: "armed", route, effort, nextAt: nextAlarmAt(now, input.cadence, atMinute, day, onceAt) });
  db().ledger({ taskId: null, runId: null, action: "alarm.create", initiator: "person", device: actor?.device ?? null, detail: { alarm: alarm.id, cadence: alarm.cadence, nextAt: alarm.nextAt } });
  return alarm;
}

export function listAlarms(): Alarm[] {
  if (!alarmsInstalled()) return [];
  return db().alarms();
}

export function pauseAlarm(id: number, actor: { device: string } | null = null): Alarm {
  requireInstalled();
  const alarm = db().alarm(id);
  if (!alarm) throw new Error("no such alarm");
  if (alarm.status !== "paused") db().ledger({ taskId: null, runId: null, action: "alarm.pause", initiator: "person", device: actor?.device ?? null, detail: { alarm: id } });
  return db().patchAlarm(id, { status: "paused" })!;
}

export function resumeAlarm(id: number, actor: { device: string } | null = null): Alarm {
  requireInstalled();
  const alarm = db().alarm(id);
  if (!alarm) throw new Error("no such alarm");
  if (alarm.cadence === "once" && alarm.nextAt <= Date.now()) throw new Error("this one-time alarm has already passed; create a new one");
  const nextAt = alarm.cadence === "once" ? alarm.nextAt : nextAlarmAt(Date.now(), alarm.cadence, alarm.atMinute, alarm.weekday);
  db().ledger({ taskId: null, runId: null, action: "alarm.resume", initiator: "person", device: actor?.device ?? null, detail: { alarm: id, nextAt } });
  return db().patchAlarm(id, { status: "armed", nextAt, lastNote: null })!;
}

export function removeAlarm(id: number, actor: { device: string } | null = null): void {
  requireInstalled();
  const alarm = db().alarm(id);
  if (!alarm) throw new Error("no such alarm");
  db().deleteAlarm(id);
  db().ledger({ taskId: null, runId: null, action: "alarm.remove", initiator: "person", device: actor?.device ?? null, detail: { alarm: id, title: alarm.title } });
}

function activeAlarmRun(id: number) {
  return db().tasks(1000).find((task) => task.meta.alarm === String(id) && !FINAL.includes(task.status));
}

function spawn(alarm: Alarm): void {
  const goal = `Scheduled alarm #${alarm.id}: ${alarm.title}\n\n${alarm.goal}`;
  const task = createTask({ goal, title: alarm.title, route: alarm.route, effort: alarm.effort, web: true, meta: { alarm: String(alarm.id), alarmSlot: String(alarm.nextAt) } });
  db().event(task.id, null, { kind: "user", text: goal, via: `alarm:${alarm.id}` });
  db().event(task.id, null, { kind: "notice", text: `Alarm #${alarm.id} fired at ${new Date().toLocaleString()}.` });
  db().enqueue(task.id, "start", { initiator: "alarm" }, `start:${task.id}`);
  db().patchAlarm(alarm.id, { lastTaskId: task.id, lastNote: null });
}

/** Claims and fires due alarms. Returns how many slots were claimed. */
export function alarmTick(now = Date.now()): number {
  if (!alarmsInstalled()) return 0;
  let fired = 0;
  for (const alarm of db().dueAlarms(now)) {
    const done = alarm.cadence === "once";
    const next = done ? alarm.nextAt : nextAlarmAt(now, alarm.cadence, alarm.atMinute, alarm.weekday);
    if (!db().claimAlarm(alarm.id, alarm.nextAt, next, now, done)) continue;
    fired += 1;
    const active = activeAlarmRun(alarm.id);
    if (active) {
      db().patchAlarm(alarm.id, { lastNote: `skipped: #${active.id} is still ${active.status}` });
      continue;
    }
    try {
      spawn(alarm);
    } catch (error) {
      const message = (error as Error).message;
      db().patchAlarm(alarm.id, { lastNote: `failed to start: ${message.slice(0, 300)}` });
      console.error(`alarm ${alarm.id}:`, error);
    }
  }
  if (fired) kick();
  return fired;
}

export function describeAlarm(alarm: Alarm): string {
  const time = formatClock(alarm.atMinute);
  if (alarm.cadence === "once") return `${new Date(alarm.nextAt).toLocaleString()} · once`;
  if (alarm.cadence === "daily") return `Every day at ${time}`;
  return `Every ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][alarm.weekday ?? 1]} at ${time}`;
}
