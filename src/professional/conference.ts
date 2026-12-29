import { allowOnly, parseArgs, textFlag } from "./args";
import { readTextFile, writeNewTextFile } from "./io";
import type { ProfessionalResult, ProfessionalRunOptions } from "./types";

/**
 * Conference scheduling with explicit preferences.
 *
 * The schedule is a deterministic local computation: talks and preferences come from JSON files,
 * and an iCalendar file is written only when the person names an output path. Walking time is the
 * time needed to move from the previous room; the departure time is the latest safe one, so a
 * 09:20 talk in another room ten minutes away has a 09:10 departure whenever the earlier schedule
 * leaves enough room. Partial attendance is represented by a narrower attendance window and is
 * called out in both the plan and the calendar event.
 */

export interface ConferenceTalk {
  id: string;
  title: string;
  day: string;
  start: string;
  end: string;
  room: string;
  building?: string;
  track?: string;
  speakers?: string[];
  keywords?: string[];
  url?: string;
  priority?: number;
}

export interface WalkingSpec {
  defaultMinutes: number;
  sameRoomMinutes?: number;
  sameBuildingMinutes?: number;
  /** Keys are `from->to`, `from|to` or `to->from`; matching is case-insensitive. */
  minutes?: Record<string, number>;
}

export interface AttendanceWindow {
  day: string;
  start: string;
  end: string;
}

export interface ConferenceOrigin {
  room: string;
  building?: string;
  at?: string;
}

export interface ConferencePreferences {
  interests: string[];
  mustSee: string[];
  avoid: string[];
  avoidTracks: string[];
  days: string[];
  availability: AttendanceWindow[];
  allowPartial: boolean;
  maxTalksPerDay: number;
  minGapMinutes: number;
  walking: WalkingSpec;
  origin?: ConferenceOrigin;
  timezone?: string;
}

export interface ConferenceInput {
  conference: string | null;
  timezone: string | null;
  talks: ConferenceTalk[];
  preferences: ConferencePreferences;
}

export interface ScheduledTalk {
  id: string;
  title: string;
  day: string;
  start: string;
  end: string;
  room: string;
  building: string | null;
  track: string | null;
  speakers: string[];
  url: string | null;
  priority: number;
  attendedFrom: string;
  attendedTo: string;
  partial: boolean;
  fromRoom: string | null;
  walkMinutes: number;
  leaveAt: string;
  arriveAt: string;
}

export interface SkippedTalk {
  talkId: string;
  title: string;
  reason: string;
}

export interface ConferenceConflict {
  kind: "overlap" | "walking";
  talkIds: string[];
  detail: string;
}

export interface ConferencePlan {
  conference: string | null;
  timezone: string | null;
  generatedAt: number;
  ok: boolean;
  days: string[];
  selected: ScheduledTalk[];
  skipped: SkippedTalk[];
  conflicts: ConferenceConflict[];
  warnings: string[];
  counts: {
    talks: number;
    selected: number;
    skipped: number;
    conflicts: number;
    partial: number;
  };
}

interface Minutes {
  day: string;
  from: number;
  to: number;
}

const WHOLE_DAY = 24 * 60;

function record(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`);
  return value as Record<string, unknown>;
}

function stringValue(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${path} must be a non-empty string`);
  return value.trim();
}

function optionalString(value: unknown, path: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  return stringValue(value, path);
}

function stringArray(value: unknown, path: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${path} must be an array of strings`);
  return value.map((entry, index) => stringValue(entry, `${path}[${index}]`));
}

function nonNegativeInteger(value: unknown, path: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error(`${path} must be a non-negative integer`);
  return value;
}

export function parseDay(value: string, path = "day"): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error(`${path} must be YYYY-MM-DD`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new Error(`${path} is not a real date: ${value}`);
  return value;
}

export function parseClock(value: string, path = "time"): number {
  const iso = /T(\d{1,2}):(\d{2})(?::\d{2})?/.exec(value);
  const plain = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value);
  const match = plain ?? iso;
  if (!match) throw new Error(`${path} must be HH:MM (24-hour) or an ISO date-time`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new Error(`${path} is not a real time: ${value}`);
  return hour * 60 + minute;
}

export function formatClock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function parseTalk(value: unknown, index: number): ConferenceTalk {
  const path = `talks[${index}]`;
  const raw = record(value, path);
  const id = stringValue(raw.id, `${path}.id`);
  const title = stringValue(raw.title, `${path}.title`);
  const startRaw = stringValue(raw.start, `${path}.start`);
  const endRaw = stringValue(raw.end, `${path}.end`);
  const dayFromStart = /^(\d{4}-\d{2}-\d{2})T/.exec(startRaw)?.[1] ?? null;
  const dayFromEnd = /^(\d{4}-\d{2}-\d{2})T/.exec(endRaw)?.[1] ?? null;
  if (dayFromStart && dayFromEnd && dayFromStart !== dayFromEnd) throw new Error(`${path} starts and ends on different days`);
  const day = parseDay(optionalString(raw.day, `${path}.day`) ?? dayFromStart ?? "", `${path}.day`);
  const startMinute = parseClock(startRaw, `${path}.start`);
  const endMinute = parseClock(endRaw, `${path}.end`);
  if (endMinute <= startMinute) throw new Error(`${path}.end must be after ${path}.start on the same day`);
  const priority = nonNegativeInteger(raw.priority, `${path}.priority`, 0);
  if (priority > 10) throw new Error(`${path}.priority must be 0..10`);
  return {
    id,
    title,
    day,
    start: formatClock(startMinute),
    end: formatClock(endMinute),
    room: stringValue(raw.room, `${path}.room`),
    building: optionalString(raw.building, `${path}.building`) ?? undefined,
    track: optionalString(raw.track, `${path}.track`) ?? undefined,
    speakers: stringArray(raw.speakers, `${path}.speakers`),
    keywords: stringArray(raw.keywords, `${path}.keywords`),
    url: optionalString(raw.url, `${path}.url`) ?? undefined,
    priority,
  };
}

function parseWalking(value: unknown, path: string): WalkingSpec {
  if (value === undefined || value === null) return { defaultMinutes: 0 };
  const raw = record(value, path);
  const minutesRaw = raw.minutes;
  const minutes: Record<string, number> = {};
  if (minutesRaw !== undefined && minutesRaw !== null) {
    if (typeof minutesRaw !== "object" || Array.isArray(minutesRaw)) throw new Error(`${path}.minutes must be an object of room pairs to minutes`);
    for (const [key, entry] of Object.entries(minutesRaw as Record<string, unknown>)) {
      if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0) throw new Error(`${path}.minutes["${key}"] must be a non-negative integer`);
      minutes[key.toLowerCase().replace(/\s*\|\s*/g, "->").replace(/\s*->\s*/g, "->")] = entry;
    }
  }
  return {
    defaultMinutes: nonNegativeInteger(raw.defaultMinutes, `${path}.defaultMinutes`, 0),
    sameRoomMinutes: raw.sameRoomMinutes === undefined ? undefined : nonNegativeInteger(raw.sameRoomMinutes, `${path}.sameRoomMinutes`, 0),
    sameBuildingMinutes: raw.sameBuildingMinutes === undefined ? undefined : nonNegativeInteger(raw.sameBuildingMinutes, `${path}.sameBuildingMinutes`, 0),
    minutes,
  };
}

function parseAvailability(value: unknown, path: string): AttendanceWindow[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  return value.map((entry, index) => {
    const raw = record(entry, `${path}[${index}]`);
    const day = parseDay(stringValue(raw.day, `${path}[${index}].day`), `${path}[${index}].day`);
    const start = parseClock(stringValue(raw.start, `${path}[${index}].start`), `${path}[${index}].start`);
    const end = parseClock(stringValue(raw.end, `${path}[${index}].end`), `${path}[${index}].end`);
    if (end <= start) throw new Error(`${path}[${index}].end must be after start`);
    return { day, start: formatClock(start), end: formatClock(end) };
  });
}

function parseOrigin(value: unknown, path: string): ConferenceOrigin | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = record(value, path);
  return {
    room: stringValue(raw.room, `${path}.room`),
    building: optionalString(raw.building, `${path}.building`) ?? undefined,
    at: raw.at === undefined ? undefined : formatClock(parseClock(stringValue(raw.at, `${path}.at`), `${path}.at`)),
  };
}

export function parseConferencePreferences(value: unknown = {}): ConferencePreferences {
  if (value === undefined || value === null) value = {};
  const raw = record(value, "preferences");
  const max = raw.maxTalksPerDay;
  return {
    interests: stringArray(raw.interests, "preferences.interests"),
    mustSee: stringArray(raw.mustSee, "preferences.mustSee"),
    avoid: stringArray(raw.avoid, "preferences.avoid"),
    avoidTracks: stringArray(raw.avoidTracks, "preferences.avoidTracks"),
    days: stringArray(raw.days, "preferences.days").map((day, index) => parseDay(day, `preferences.days[${index}]`)),
    availability: parseAvailability(raw.availability, "preferences.availability"),
    allowPartial: raw.allowPartial === true,
    maxTalksPerDay: max === undefined || max === null ? Number.POSITIVE_INFINITY : nonNegativeInteger(max, "preferences.maxTalksPerDay", 0) || Number.POSITIVE_INFINITY,
    minGapMinutes: nonNegativeInteger(raw.minGapMinutes, "preferences.minGapMinutes", 0),
    walking: parseWalking(raw.walking, "preferences.walking"),
    origin: parseOrigin(raw.origin, "preferences.origin"),
    timezone: optionalString(raw.timezone, "preferences.timezone") ?? undefined,
  };
}

export function parseConferenceInput(value: unknown, explicitPreferences?: unknown): ConferenceInput {
  const root = Array.isArray(value) ? ({ talks: value } as Record<string, unknown>) : record(value, "schedule");
  const rawTalks = root.talks;
  if (!Array.isArray(rawTalks) || !rawTalks.length) throw new Error("talks must be a non-empty array");
  const talks = rawTalks.map(parseTalk);
  const ids = new Set<string>();
  for (const talk of talks) {
    if (ids.has(talk.id)) throw new Error(`duplicate talk id: ${talk.id}`);
    ids.add(talk.id);
  }
  const embedded = root.preferences === undefined ? {} : root.preferences;
  const merged = explicitPreferences === undefined
    ? embedded
    : { ...(record(embedded, "preferences")), ...(record(explicitPreferences, "preferences")) };
  return {
    conference: optionalString(root.conference, "conference"),
    timezone: optionalString(root.timezone, "timezone"),
    talks,
    preferences: parseConferencePreferences(merged),
  };
}

function normalizeRoom(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function walkKey(from: string, to: string): string {
  return `${normalizeRoom(from)}->${normalizeRoom(to)}`;
}

/** Minutes to walk between two rooms; same room wins over a configured matrix. */
export function walkingMinutes(spec: WalkingSpec, from: string | null, fromBuilding: string | null, to: string, toBuilding: string | null): number {
  if (!from) return 0;
  if (normalizeRoom(from) === normalizeRoom(to)) return spec.sameRoomMinutes ?? 0;
  const explicit = spec.minutes?.[walkKey(from, to)] ?? spec.minutes?.[walkKey(to, from)];
  if (explicit !== undefined) return explicit;
  if (fromBuilding && toBuilding && normalizeRoom(fromBuilding) === normalizeRoom(toBuilding) && spec.sameBuildingMinutes !== undefined) return spec.sameBuildingMinutes;
  return spec.defaultMinutes;
}

interface Candidate {
  talk: ConferenceTalk;
  from: number;
  to: number;
  partial: boolean;
  score: number;
}

function overlaps(left: { from: number; to: number }, right: { from: number; to: number }): boolean {
  return left.from < right.to && right.from < left.to;
}

function availabilityFor(day: string, preferences: ConferencePreferences): Minutes[] {
  const windows = preferences.availability.filter((window) => window.day === day);
  if (windows.length) {
    return windows.map((window) => ({ day, from: parseClock(window.start), to: parseClock(window.end) }));
  }
  // If the person supplied any availability windows, a day with none means they are not attending.
  return preferences.availability.length ? [] : [{ day, from: 0, to: WHOLE_DAY }];
}

function scoreTalk(talk: ConferenceTalk, preferences: ConferencePreferences): number {
  let score = (talk.priority ?? 0) * 1_000;
  const haystack = [talk.title, talk.track ?? "", ...(talk.keywords ?? []), ...(talk.speakers ?? [])].join(" ").toLowerCase();
  for (const interest of preferences.interests) {
    if (interest && haystack.includes(interest.toLowerCase())) score += 100;
  }
  return score;
}

function conflictText(left: Candidate, right: Candidate): string {
  return `${left.talk.id} (${left.talk.start}-${left.talk.end}) overlaps ${right.talk.id} (${right.talk.start}-${right.talk.end})`;
}

function canPlace(candidate: Candidate, selected: Candidate[], preferences: ConferencePreferences): { ok: true } | { ok: false; reason: string } {
  const sameDay = selected.filter((entry) => entry.talk.day === candidate.talk.day).sort((left, right) => left.from - right.from);
  const previous = [...sameDay].reverse().find((entry) => entry.to <= candidate.from) ?? null;
  const next = sameDay.find((entry) => entry.from >= candidate.to) ?? null;
  for (const entry of sameDay) {
    if (overlaps(entry, candidate)) return { ok: false, reason: `overlaps selected ${entry.talk.id} (${entry.talk.start}-${entry.talk.end})` };
  }
  if (previous) {
    const walk = walkingMinutes(preferences.walking, previous.talk.room, previous.talk.building ?? null, candidate.talk.room, candidate.talk.building ?? null);
    const available = candidate.from - previous.to;
    const required = walk + preferences.minGapMinutes;
    if (available < required) return { ok: false, reason: `only ${available} min after ${previous.talk.id}; needs ${required} min (${walk} walking + ${preferences.minGapMinutes} buffer)` };
  }
  if (next) {
    const walk = walkingMinutes(preferences.walking, candidate.talk.room, candidate.talk.building ?? null, next.talk.room, next.talk.building ?? null);
    const available = next.from - candidate.to;
    const required = walk + preferences.minGapMinutes;
    if (available < required) return { ok: false, reason: `only ${available} min before ${next.talk.id}; needs ${required} min (${walk} walking + ${preferences.minGapMinutes} buffer)` };
  }
  return { ok: true };
}

function toScheduled(talk: ConferenceTalk, from: number, to: number, partial: boolean, previous: ScheduledTalk | null, preferences: ConferencePreferences): ScheduledTalk {
  const fromRoom = previous?.room ?? preferences.origin?.room ?? null;
  const fromBuilding = previous?.building ?? preferences.origin?.building ?? null;
  const walk = walkingMinutes(preferences.walking, fromRoom, fromBuilding, talk.room, talk.building ?? null);
  const earliest = previous
    ? parseClock(previous.attendedTo) + preferences.minGapMinutes
    : preferences.origin?.at
      ? parseClock(preferences.origin.at)
      : 0;
  const target = from - walk;
  const leave = Math.max(target, earliest);
  return {
    id: talk.id,
    title: talk.title,
    day: talk.day,
    start: talk.start,
    end: talk.end,
    room: talk.room,
    building: talk.building ?? null,
    track: talk.track ?? null,
    speakers: talk.speakers ?? [],
    url: talk.url ?? null,
    priority: talk.priority ?? 0,
    attendedFrom: formatClock(from),
    attendedTo: formatClock(to),
    partial,
    fromRoom,
    walkMinutes: walk,
    leaveAt: formatClock(leave),
    arriveAt: formatClock(leave + walk),
  };
}

/** Build a plan from a parsed input and its preferences. No files are touched. */
export function scheduleConference(input: unknown, preferences?: unknown, options: { now?: () => number } = {}): ConferencePlan {
  const parsed = parseConferenceInput(input, preferences);
  const prefs = parsed.preferences;
  const mustSee = new Set(prefs.mustSee);
  const avoid = new Set(prefs.avoid);
  const days = new Set(prefs.days);
  const skipped: SkippedTalk[] = [];
  const candidates: Candidate[] = [];
  const warnings: string[] = [];
  for (const talk of parsed.talks) {
    if (avoid.has(talk.id)) {
      skipped.push({ talkId: talk.id, title: talk.title, reason: "listed in preferences.avoid" });
      continue;
    }
    if (days.size && !days.has(talk.day)) {
      skipped.push({ talkId: talk.id, title: talk.title, reason: `not attending on ${talk.day}` });
      continue;
    }
    if (talk.track && prefs.avoidTracks.some((track) => normalizeRoom(track) === normalizeRoom(talk.track!))) {
      skipped.push({ talkId: talk.id, title: talk.title, reason: `track ${talk.track} is in preferences.avoidTracks` });
      continue;
    }
    const start = parseClock(talk.start);
    const end = parseClock(talk.end);
    const windows = availabilityFor(talk.day, prefs);
    const pieces = windows
      .map((window) => ({ from: Math.max(start, window.from), to: Math.min(end, window.to) }))
      .filter((piece) => piece.from < piece.to)
      .sort((left, right) => (right.to - right.from) - (left.to - left.from));
    if (!pieces.length) {
      skipped.push({ talkId: talk.id, title: talk.title, reason: "outside the person's availability" });
      continue;
    }
    const best = pieces[0]!;
    const partial = best.from > start || best.to < end;
    if (partial && !prefs.allowPartial) {
      skipped.push({ talkId: talk.id, title: talk.title, reason: "only partial attendance fits; enable preferences.allowPartial to include it" });
      continue;
    }
    candidates.push({ talk, from: best.from, to: best.to, partial, score: scoreTalk(talk, prefs) });
  }

  // Must-see talks are placed first, chronologically. They may exceed the daily cap or conflict;
  // that is reported rather than hidden by dropping the one explicit preference the person set.
  const selectedCandidates: Candidate[] = [];
  const must = candidates.filter((candidate) => mustSee.has(candidate.talk.id)).sort((left, right) => left.talk.day.localeCompare(right.talk.day) || left.from - right.from);
  const optional = candidates.filter((candidate) => !mustSee.has(candidate.talk.id)).sort((left, right) => right.score - left.score || left.talk.day.localeCompare(right.talk.day) || left.from - right.from);
  for (const candidate of must) {
    const sameDay = selectedCandidates.filter((entry) => entry.talk.day === candidate.talk.day);
    if (Number.isFinite(prefs.maxTalksPerDay) && sameDay.length >= prefs.maxTalksPerDay) warnings.push(`must-see ${candidate.talk.id} exceeds the daily limit of ${prefs.maxTalksPerDay}`);
    selectedCandidates.push(candidate);
  }
  for (const candidate of optional) {
    const sameDay = selectedCandidates.filter((entry) => entry.talk.day === candidate.talk.day);
    if (sameDay.length >= prefs.maxTalksPerDay) {
      skipped.push({ talkId: candidate.talk.id, title: candidate.talk.title, reason: `daily limit of ${prefs.maxTalksPerDay} talk(s) reached` });
      continue;
    }
    const placement = canPlace(candidate, selectedCandidates, prefs);
    if (placement.ok) selectedCandidates.push(candidate);
    else {
      // Find the longest remaining window between earlier selections, including both transfers.
      let best: Candidate | undefined;
      if (prefs.allowPartial) {
        sameDay.sort((a,b) => a.from-b.from);
        const transfer = (a: ConferenceTalk, b: ConferenceTalk) => walkingMinutes(prefs.walking, a.room, a.building ?? null, b.room, b.building ?? null) + prefs.minGapMinutes;
        let from = candidate.from;
        for (let i=0; i<=sameDay.length && from<candidate.to; i++) {
          const next=sameDay[i];
          const to=next ? Math.min(candidate.to, next.from-transfer(candidate.talk,next.talk)) : candidate.to;
          if (to>from && (!best || to-from>best.to-best.from)) best={...candidate,from,to,partial:true};
          if (next) from=Math.max(from,next.to+transfer(next.talk,candidate.talk));
        }
      }
      if (best && canPlace(best, selectedCandidates, prefs).ok) selectedCandidates.push(best);
      else skipped.push({ talkId: candidate.talk.id, title: candidate.talk.title, reason: placement.reason });
    }
  }

  selectedCandidates.sort((left, right) => left.talk.day.localeCompare(right.talk.day) || left.from - right.from || left.talk.title.localeCompare(right.talk.title));
  const selected: ScheduledTalk[] = [];
  const conflicts: ConferenceConflict[] = [];
  let previous: ScheduledTalk | null = null;
  for (const candidate of selectedCandidates) {
    if (previous && previous.day !== candidate.talk.day) previous = null;
    const scheduled = toScheduled(candidate.talk, candidate.from, candidate.to, candidate.partial, previous, prefs);
    if (previous) {
      if (parseClock(previous.attendedTo) > parseClock(scheduled.attendedFrom)) {
        conflicts.push({ kind: "overlap", talkIds: [previous.id, scheduled.id], detail: `${previous.id} ends at ${previous.attendedTo}, after ${scheduled.id} starts at ${scheduled.attendedFrom}` });
      } else {
        const walk = walkingMinutes(prefs.walking, previous.room, previous.building, scheduled.room, scheduled.building);
        const available = parseClock(scheduled.attendedFrom) - parseClock(previous.attendedTo);
        const required = walk + prefs.minGapMinutes;
        if (available < required) {
          conflicts.push({ kind: "walking", talkIds: [previous.id, scheduled.id], detail: `${previous.id} ends at ${previous.attendedTo}; ${scheduled.id} starts at ${scheduled.attendedFrom}, only ${available} min for a ${walk}-minute walk + ${prefs.minGapMinutes}-minute buffer` });
        }
      }
    }
    if (parseClock(scheduled.arriveAt) > parseClock(scheduled.attendedFrom)) {
      const already = conflicts.some((conflict) => conflict.talkIds.includes(scheduled.id));
      if (!already) conflicts.push({ kind: "walking", talkIds: [scheduled.id], detail: `arrival at ${scheduled.arriveAt} is after the ${scheduled.attendedFrom} start of ${scheduled.id}` });
    }
    if (scheduled.partial) warnings.push(`${scheduled.id} is partial attendance: ${scheduled.attendedFrom}-${scheduled.attendedTo} of ${scheduled.start}-${scheduled.end}`);
    selected.push(scheduled);
    previous = scheduled;
  }
  const planDays = [...new Set(selected.map((talk) => talk.day))].sort();
  const partial = selected.filter((talk) => talk.partial).length;
  return {
    conference: parsed.conference,
    timezone: parsed.timezone ?? prefs.timezone ?? null,
    generatedAt: (options.now ?? Date.now)(),
    ok: conflicts.length === 0,
    days: planDays,
    selected,
    skipped,
    conflicts,
    warnings,
    counts: { talks: parsed.talks.length, selected: selected.length, skipped: skipped.length, conflicts: conflicts.length, partial },
  };
}

export function planText(plan: ConferencePlan): string {
  const lines = [
    `${plan.conference ?? "Conference"} plan: ${plan.counts.selected} selected, ${plan.counts.skipped} skipped, ${plan.counts.conflicts} conflict(s)${plan.counts.partial ? `, ${plan.counts.partial} partial` : ""}`,
    `timezone: ${plan.timezone ?? "floating local time"}`,
  ];
  for (const day of plan.days) {
    lines.push("", day);
    for (const talk of plan.selected.filter((entry) => entry.day === day)) {
      lines.push(`  ${talk.attendedFrom}-${talk.attendedTo}  ${talk.title}  [${talk.room}${talk.building ? `, ${talk.building}` : ""}]${talk.partial ? " (partial)" : ""}`);
      lines.push(`    leave ${talk.leaveAt}, ${talk.walkMinutes} min walk${talk.fromRoom ? ` from ${talk.fromRoom}` : ""}, arrive ${talk.arriveAt}${talk.track ? ` · ${talk.track}` : ""}`);
    }
  }
  if (plan.skipped.length) {
    lines.push("", "Skipped:");
    for (const skipped of plan.skipped) lines.push(`- ${skipped.talkId}: ${skipped.reason}`);
  }
  if (plan.conflicts.length) {
    lines.push("", "Conflicts:");
    for (const conflict of plan.conflicts) lines.push(`- ${conflict.kind}: ${conflict.detail}`);
  }
  if (plan.warnings.length) {
    lines.push("", "Warnings:");
    for (const warning of plan.warnings) lines.push(`- ${warning}`);
  }
  return lines.join("\n");
}

function planFromJson(value: unknown): ConferencePlan {
  const raw = record(value, "plan");
  const selectedRaw = raw.selected;
  if (!Array.isArray(selectedRaw)) throw new Error("plan.selected must be an array");
  const selected: ScheduledTalk[] = selectedRaw.map((entry, index) => {
    const talk = record(entry, `plan.selected[${index}]`);
    const day = parseDay(stringValue(talk.day, `plan.selected[${index}].day`), `plan.selected[${index}].day`);
    const attendedFrom = formatClock(parseClock(stringValue(talk.attendedFrom, `plan.selected[${index}].attendedFrom`), `plan.selected[${index}].attendedFrom`));
    const attendedTo = formatClock(parseClock(stringValue(talk.attendedTo, `plan.selected[${index}].attendedTo`), `plan.selected[${index}].attendedTo`));
    if (attendedTo <= attendedFrom) throw new Error(`plan.selected[${index}] has a non-positive attendance window`);
    return {
      id: stringValue(talk.id, `plan.selected[${index}].id`),
      title: stringValue(talk.title, `plan.selected[${index}].title`),
      day,
      start: formatClock(parseClock(stringValue(talk.start, `plan.selected[${index}].start`), `plan.selected[${index}].start`)),
      end: formatClock(parseClock(stringValue(talk.end, `plan.selected[${index}].end`), `plan.selected[${index}].end`)),
      room: stringValue(talk.room, `plan.selected[${index}].room`),
      building: optionalString(talk.building, `plan.selected[${index}].building`),
      track: optionalString(talk.track, `plan.selected[${index}].track`),
      speakers: stringArray(talk.speakers, `plan.selected[${index}].speakers`),
      url: optionalString(talk.url, `plan.selected[${index}].url`),
      priority: nonNegativeInteger(talk.priority, `plan.selected[${index}].priority`, 0),
      attendedFrom,
      attendedTo,
      partial: talk.partial === true,
      fromRoom: optionalString(talk.fromRoom, `plan.selected[${index}].fromRoom`),
      walkMinutes: nonNegativeInteger(talk.walkMinutes, `plan.selected[${index}].walkMinutes`, 0),
      leaveAt: formatClock(parseClock(stringValue(talk.leaveAt, `plan.selected[${index}].leaveAt`), `plan.selected[${index}].leaveAt`)),
      arriveAt: formatClock(parseClock(stringValue(talk.arriveAt, `plan.selected[${index}].arriveAt`), `plan.selected[${index}].arriveAt`)),
    };
  });
  const warnings = stringArray(raw.warnings, "plan.warnings");
  const planDays = [...new Set(selected.map((talk) => talk.day))].sort();
  const generatedAt = typeof raw.generatedAt === "number" && Number.isFinite(raw.generatedAt) ? raw.generatedAt : Date.now();
  return {
    conference: optionalString(raw.conference, "plan.conference"),
    timezone: optionalString(raw.timezone, "plan.timezone"),
    generatedAt,
    ok: raw.ok !== false,
    days: planDays,
    selected,
    skipped: [],
    conflicts: [],
    warnings,
    counts: { talks: selected.length, selected: selected.length, skipped: 0, conflicts: 0, partial: selected.filter((talk) => talk.partial).length },
  };
}

function icsUri(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F-\u009F\s]+/g, "");
}

function icsEscape(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

function icsFold(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const out: string[] = [];
  let current = "";
  let bytes = 0;
  for (const character of line) {
    const size = encoder.encode(character).length;
    if (bytes + size > (out.length ? 74 : 75)) {
      out.push(current);
      current = "";
      bytes = 0;
    }
    current += character;
    bytes += size;
  }
  if (current) out.push(current);
  return out.join("\r\n ");
}

function stamp(epochMs: number): string {
  const date = new Date(epochMs);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

function icsLocal(day: string, clock: string): string {
  return `${day.replace(/-/g, "")}T${clock.replace(":", "")}00`;
}

/** An RFC 5545 calendar in floating local time; no VTIMEZONE is invented. */
export function calendarForPlan(plan: ConferencePlan): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//VicBot//Professional plugins//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsEscape(plan.conference ?? "Conference schedule")}`,
  ];
  if (plan.timezone) lines.push(`X-WR-TIMEZONE:${icsEscape(plan.timezone)}`);
  const stampText = stamp(plan.generatedAt);
  for (const talk of plan.selected) {
    const description = [
      talk.track ? `Track: ${talk.track}` : null,
      talk.speakers.length ? `Speakers: ${talk.speakers.join(", ")}` : null,
      `Leave: ${talk.leaveAt} (${talk.walkMinutes} min walk${talk.fromRoom ? ` from ${talk.fromRoom}` : ""}); arrive ${talk.arriveAt}.`,
      talk.partial ? `Partial attendance: ${talk.attendedFrom}-${talk.attendedTo} of ${talk.start}-${talk.end}.` : null,
      talk.url ? `URL: ${talk.url}` : null,
    ].filter((entry): entry is string => !!entry).join("\n");
    lines.push(
      "BEGIN:VEVENT",
      `UID:${icsEscape(talk.id.replace(/[\r\n]/g, ""))}@vicbot`,
      `DTSTAMP:${stampText}`,
      `DTSTART:${icsLocal(talk.day, talk.attendedFrom)}`,
      `DTEND:${icsLocal(talk.day, talk.attendedTo)}`,
      `SUMMARY:${icsEscape(talk.title)}`,
      `LOCATION:${icsEscape([talk.room, talk.building].filter((entry): entry is string => !!entry).join(", "))}`,
      `DESCRIPTION:${icsEscape(description)}`,
      ...(talk.url ? [`URL:${icsUri(talk.url)}`] : []),
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(icsFold).join("\r\n")}\r\n`;
}

export interface CalendarExport {
  path: string;
  bytes: number;
  events: number;
}

export function exportConferenceCalendar(plan: ConferencePlan, path: string): CalendarExport {
  if (!path || path === "-") throw new Error("a calendar path is required; use --out <file.ics>");
  const calendar = calendarForPlan(plan);
  writeNewTextFile(path, calendar);
  return { path, bytes: Buffer.byteLength(calendar, "utf8"), events: plan.selected.length };
}

function jsonText(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

export async function runConferenceAction(actionId: string, args: string[], options: ProfessionalRunOptions = {}): Promise<ProfessionalResult> {
  if (actionId === "schedule") {
    const parsed = parseArgs(args);
    allowOnly(parsed, ["preferences", "out"]);
    if (parsed.rest.length !== 1) throw new Error("usage: vic pro conference schedule <schedule.json> [--preferences prefs.json] [--out plan.json]");
    const input = jsonText(readTextFile(parsed.rest[0]!), `schedule file ${parsed.rest[0]}`);
    const preferencesPath = textFlag(parsed, "preferences");
    const preferences = preferencesPath ? jsonText(readTextFile(preferencesPath), `preferences file ${preferencesPath}`) : undefined;
    const plan = scheduleConference(input, preferences, { now: options.now });
    const out = textFlag(parsed, "out");
    let artifacts: string[] = [];
    let text = planText(plan);
    if (out === "-") {
      text = `${JSON.stringify(plan, null, 2)}\n`;
    } else if (out) {
      writeNewTextFile(out, `${JSON.stringify(plan, null, 2)}\n`);
      artifacts = [out];
      text += `\n\nPlan written to ${out}`;
    }
    return {
      plugin: "conference",
      action: actionId,
      ok: plan.ok,
      text,
      data: plan,
      artifacts,
      warnings: plan.warnings,
      checks: [
        { id: "conflicts", ok: plan.conflicts.length === 0, detail: plan.conflicts.length ? plan.conflicts.map((conflict) => conflict.detail).join("; ") : "no overlaps or unreachable transfers" },
        { id: "walking", ok: !plan.conflicts.some((conflict) => conflict.kind === "walking"), detail: plan.selected.map((talk) => `${talk.id}: leave ${talk.leaveAt} for ${talk.attendedFrom}`).join("; ") || "no selected talks" },
        { id: "attendance", ok: true, detail: `${plan.counts.partial} partial attendance window(s) of ${plan.counts.selected} selected` },
      ],
    };
  }
  if (actionId === "export") {
    const parsed = parseArgs(args);
    allowOnly(parsed, ["out"]);
    if (parsed.rest.length !== 1) throw new Error("usage: vic pro conference export <plan.json> --out <calendar.ics>");
    const out = parsed.values.get("out");
    if (!out) throw new Error("--out <calendar.ics> is required");
    const plan = planFromJson(jsonText(readTextFile(parsed.rest[0]!), `plan file ${parsed.rest[0]}`));
    if (out === "-") {
      return {
        plugin: "conference",
        action: actionId,
        ok: true,
        text: calendarForPlan(plan),
        data: { events: plan.selected.length },
        artifacts: [],
        warnings: plan.warnings,
        checks: [{ id: "calendar", ok: true, detail: `${plan.selected.length} event(s) rendered to stdout` }],
      };
    }
    const written = exportConferenceCalendar(plan, out);
    return {
      plugin: "conference",
      action: actionId,
      ok: true,
      text: `Wrote ${written.events} event(s) to ${written.path} (${written.bytes} bytes).`,
      data: written,
      artifacts: [written.path],
      warnings: plan.warnings,
      checks: [{ id: "calendar", ok: true, detail: `${written.events} event(s), no overwrite` }],
    };
  }
  throw new Error(`conference has no action "${actionId}"`);
}
