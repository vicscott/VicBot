import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  calendarForPlan,
  exportConferenceCalendar,
  parseClock,
  scheduleConference,
  walkingMinutes,
} from "../src/professional/conference";

const dirs: string[] = [];

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vicbot-conf-")));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function talks() {
  return [
    { id: "a", title: "Alpha", day: "2026-05-01", start: "08:30", end: "09:00", room: "Room A", building: "Main" },
    { id: "b", title: "Beta", day: "2026-05-01", start: "09:20", end: "09:40", room: "Room B", building: "Main" },
  ];
}

test("a 09:20 talk in another room has a 09:10 departure after a 10-minute walk", () => {
  const plan = scheduleConference({ conference: "TestConf", talks: talks() }, { walking: { defaultMinutes: 10 } }, { now: () => 1_700_000_000_000 });
  expect(plan.ok).toBe(true);
  const beta = plan.selected.find((talk) => talk.id === "b")!;
  expect(beta).toMatchObject({ leaveAt: "09:10", arriveAt: "09:20", walkMinutes: 10, fromRoom: "Room A" });
  expect(beta.attendedFrom).toBe("09:20");
});

test("same-room transfers need no walking time", () => {
  const plan = scheduleConference(
    { talks: [
      { id: "a", title: "A", day: "2026-05-01", start: "08:30", end: "09:00", room: "Room A" },
      { id: "b", title: "B", day: "2026-05-01", start: "09:20", end: "09:40", room: "Room A" },
    ] },
    { walking: { defaultMinutes: 10 } },
  );
  expect(plan.selected.find((talk) => talk.id === "b")).toMatchObject({ walkMinutes: 0, leaveAt: "09:20", arriveAt: "09:20" });
  expect(walkingMinutes({ defaultMinutes: 10 }, "Room A", "Main", "Room A", "Main")).toBe(0);
});

test("preferences select by interest and honor avoid, days and the daily limit", () => {
  const input = {
    talks: [
      { id: "methods", title: "Methods", day: "2026-05-01", start: "09:00", end: "10:00", room: "A", track: "Methods", keywords: ["methods"] },
      { id: "other", title: "Other", day: "2026-05-01", start: "10:10", end: "11:00", room: "A", track: "Other" },
      { id: "avoided", title: "Avoided", day: "2026-05-01", start: "11:10", end: "12:00", room: "A" },
      { id: "next-day", title: "Next day", day: "2026-05-02", start: "09:00", end: "10:00", room: "A" },
    ],
  };
  const plan = scheduleConference(input, {
    interests: ["methods"],
    avoid: ["avoided"],
    days: ["2026-05-01"],
    maxTalksPerDay: 1,
  });
  expect(plan.selected.map((talk) => talk.id)).toEqual(["methods"]);
  expect(plan.skipped.map((talk) => talk.talkId).sort()).toEqual(["avoided", "next-day", "other"]);
  expect(plan.skipped.find((talk) => talk.talkId === "other")!.reason).toContain("daily limit");
  expect(plan.skipped.find((talk) => talk.talkId === "next-day")!.reason).toContain("not attending");
});

test("partial attendance narrows the attended window and is marked in the plan", () => {
  const input = {
    talks: [{ id: "long", title: "Long talk", day: "2026-05-01", start: "09:00", end: "10:00", room: "Room A" }],
  };
  const prefs = {
    walking: { defaultMinutes: 10 },
    availability: [{ day: "2026-05-01", start: "09:30", end: "11:00" }],
    allowPartial: true,
    origin: { room: "Entrance" },
  };
  const plan = scheduleConference(input, prefs);
  expect(plan.selected[0]).toMatchObject({ partial: true, attendedFrom: "09:30", attendedTo: "10:00", leaveAt: "09:20" });
  expect(plan.warnings.join("\n")).toContain("partial attendance");
  const calendar = calendarForPlan(plan);
  expect(calendar).toContain("DTSTART:20260501T093000");
  expect(calendar).toContain("DTEND:20260501T100000");
  expect(calendar).toContain("attendance: 09:30-10:00");

  const strict = scheduleConference(input, { ...prefs, allowPartial: false });
  expect(strict.selected).toHaveLength(0);
  expect(strict.skipped[0]!.reason).toContain("allowPartial");
});

test("must-see talks are kept and overlapping or unreachable transfers become conflicts", () => {
  const overlap = scheduleConference(
    { talks: [
      { id: "a", title: "A", day: "2026-05-01", start: "09:00", end: "10:00", room: "A" },
      { id: "b", title: "B", day: "2026-05-01", start: "09:30", end: "10:30", room: "B" },
    ] },
    { mustSee: ["a", "b"] },
  );
  expect(overlap.ok).toBe(false);
  expect(overlap.selected.map((talk) => talk.id)).toEqual(["a", "b"]);
  expect(overlap.conflicts.some((conflict) => conflict.kind === "overlap")).toBe(true);

  const walking = scheduleConference(
    { talks: [
      { id: "a", title: "A", day: "2026-05-01", start: "08:30", end: "09:00", room: "A" },
      { id: "b", title: "B", day: "2026-05-01", start: "09:05", end: "09:25", room: "B" },
    ] },
    { mustSee: ["a", "b"], walking: { defaultMinutes: 10 } },
  );
  expect(walking.ok).toBe(false);
  expect(walking.conflicts.some((conflict) => conflict.kind === "walking")).toBe(true);
  expect(walking.selected.find((talk) => talk.id === "b")!.arriveAt).toBe("09:10");
});

test("an optional talk that cannot be reached is skipped with the reason", () => {
  const plan = scheduleConference(
    { talks: [
      { id: "a", title: "A", day: "2026-05-01", start: "08:30", end: "09:00", room: "A" },
      { id: "b", title: "B", day: "2026-05-01", start: "09:05", end: "09:25", room: "B" },
    ] },
    { walking: { defaultMinutes: 10 } },
  );
  expect(plan.selected.map((talk) => talk.id)).toEqual(["a"]);
  expect(plan.skipped.find((talk) => talk.talkId === "b")!.reason).toContain("walking");
});

test("calendar export renders a valid local-time event and never overwrites a file", () => {
  const plan = scheduleConference({ conference: "TestConf", timezone: "Asia/Shanghai", talks: talks() }, { walking: { defaultMinutes: 10 } }, { now: () => Date.parse("2026-04-01T00:00:00Z") });
  const calendar = calendarForPlan(plan);
  expect(calendar).toContain("BEGIN:VCALENDAR");
  expect(calendar).toContain("DTSTART:20260501T092000");
  expect(calendar).toContain("DTEND:20260501T094000");
  expect(calendar).toContain("LOCATION:Room B\\, Main");
  expect(calendar).toContain("DESCRIPTION:");
  expect(calendar).toContain("Leave: 09:10");
  expect(calendar).toContain("\r\n");
  expect(calendar.endsWith("\r\n")).toBe(true);

  const dir = tempDir();
  const path = join(dir, "conference.ics");
  const written = exportConferenceCalendar(plan, path);
  expect(written.events).toBe(2);
  expect(existsSync(path)).toBe(true);
  expect(readFileSync(path, "utf8")).toBe(calendar);
  expect(() => exportConferenceCalendar(plan, path)).toThrow("refusing to overwrite");
});

test("schedule input rejects duplicate ids and impossible windows", () => {
  expect(() => scheduleConference({ talks: [
    { id: "x", title: "X", day: "2026-05-01", start: "09:00", end: "10:00", room: "A" },
    { id: "x", title: "X2", day: "2026-05-01", start: "11:00", end: "12:00", room: "A" },
  ] })).toThrow("duplicate talk id");
  expect(() => scheduleConference({ talks: [{ id: "x", title: "X", day: "2026-05-01", start: "10:00", end: "09:00", room: "A" }] })).toThrow("after");
  expect(() => scheduleConference({ talks: [{ id: "x", title: "X", day: "2026-02-30", start: "09:00", end: "10:00", room: "A" }] })).toThrow("not a real date");
  expect(() => parseClock("25:00")).toThrow("not a real time");
});
