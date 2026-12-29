import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPersonalInsights } from "../src/answer/personal-insights";
import type { PersonalEvidence } from "../src/answer/personal-evidence";
import type { ReadingActivity, SnapshotItem } from "../src/answer/types";

/**
 * These fixtures exercise a pure query-time reader. No store is opened, no model is called and no
 * record is written; the temporary home/memory directories only keep ambient daemon paths away from
 * an accidental test dependency.
 */

const NOW = Date.UTC(2026, 0, 20, 12);
const DAY = 86_400_000;
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-personal-insights-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
});

afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
  rmSync(home, { recursive: true, force: true });
});

function evidence(overrides: Partial<PersonalEvidence> = {}): PersonalEvidence {
  return {
    id: "note:n1",
    text: "I prefer matched sampling for this cohort.",
    basis: "explicit",
    source: "note",
    kind: "opinion",
    record: "note",
    author: "user",
    origin: "person",
    role: "note",
    verification: "confirmed",
    question: false,
    assertive: true,
    scope: "personal:local",
    version: "1",
    at: NOW - DAY,
    ref: "n1",
    ...overrides,
  };
}

function activity(
  kind: ReadingActivity["kind"],
  overrides: Partial<ReadingActivity> = {},
): ReadingActivity {
  return {
    kind,
    actor: "user",
    at: NOW - 2 * DAY,
    evidenceId: "source:lib_1",
    sourceId: "lib_1",
    coverage: "metadata",
    ...overrides,
  };
}

function item(overrides: Partial<SnapshotItem> = {}): SnapshotItem {
  const title = overrides.title ?? "Matched sampling in cohort studies";
  return {
    order: 0,
    key: `source:${title}`,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "title", value: title, verified: false },
    relevance: "direct",
    state: "current",
    activities: [],
    scope: "personal:local",
    version: "1",
    objectKind: "library",
    ...overrides,
  };
}

function build(
  mode: Parameters<typeof buildPersonalInsights>[0]["mode"],
  options: Omit<Parameters<typeof buildPersonalInsights>[0], "mode"> = {},
) {
  return buildPersonalInsights({ mode, now: NOW, language: "en", ...options });
}

describe("personal insight status and category", () => {
  test("keeps explicit, observed, derived, uncertain and contradicted apart from record metadata", () => {
    const view = build("recap", {
      evidence: [
        evidence({ id: "note:explicit", text: "I prefer matched sampling.", kind: "profile", role: "note" }),
        evidence({
          id: "source:lib_1",
          text: "A saved source about matched sampling.",
          basis: "observed",
          source: "library",
          kind: "record",
          record: "source",
          author: "user",
          verification: "external",
          activity: "saved",
          saved: true,
          assertive: false,
          at: NOW - 2 * DAY,
          ref: "lib_1",
        }),
        evidence({
          id: "graph:derived",
          text: "The assistant inferred an interest in matched sampling.",
          basis: "derived",
          source: "graph",
          kind: "opinion",
          record: "graph",
          author: "model",
          verification: "recorded",
          assertive: true,
        }),
        evidence({
          id: "graph:uncertain",
          text: "An inferred preference for matched sampling.",
          basis: "derived",
          source: "graph",
          kind: "opinion",
          record: "graph",
          author: "inferred",
          verification: "inferred",
          assertive: true,
        }),
        evidence({
          id: "note:old",
          text: "Matched sampling was preferred.",
          verification: "disputed",
        }),
        evidence({
          id: "message:42",
          text: "Should we use matched sampling?",
          kind: "question",
          record: "message",
          source: "message",
          question: true,
          assertive: false,
          role: "say",
          at: NOW - 3 * DAY,
          row: 42,
          ref: undefined,
        }),
        evidence({
          id: "topic:decision:1",
          text: "Use matched sampling for the next cohort.",
          kind: "opinion",
          source: "conversation",
          record: "topic",
          role: "decision",
          ref: "topic-1",
        }),
        evidence({
          id: "note:project",
          text: "The alpha project uses matched sampling.",
          kind: "record",
          role: "note",
          scope: "proj:alpha",
          ref: "project-note",
        }),
        // A report is assistant output, not a personal fact. It must not appear in the view.
        evidence({
          id: "task:report",
          text: "Report: matched sampling is recommended.",
          basis: "derived",
          source: "task",
          kind: "record",
          record: "task",
          author: "vicbot",
          verification: "reported",
          role: "result",
          assertive: false,
        }),
      ],
    });

    const byId = new Map(view.facts.map((fact) => [fact.id, fact]));
    expect(byId.get("note:explicit")?.status).toBe("explicit");
    expect(byId.get("note:explicit")?.category).toBe("interest");
    expect(byId.get("source:lib_1")?.status).toBe("observed");
    expect(byId.get("source:lib_1")?.category).toBe("interest");
    expect(byId.get("graph:derived")?.status).toBe("derived");
    expect(byId.get("graph:derived")?.category).toBe("opinion");
    expect(byId.get("graph:uncertain")?.status).toBe("uncertain");
    expect(byId.get("graph:uncertain")?.reason).toContain("inferred");
    expect(byId.get("message:42")?.category).toBe("open-question");
    expect(byId.get("topic:decision:1")?.category).toBe("decision");
    expect(byId.get("note:project")?.category).toBe("project");
    expect(byId.get("note:project")?.project).toBe("alpha");
    expect(byId.has("task:report")).toBeFalse();
    expect(view.contradicted.map((fact) => fact.id)).toContain("note:old");
    expect(view.contradicted.find((fact) => fact.id === "note:old")?.status).toBe("contradicted");
    expect(view.counts.status).toEqual({
      explicit: 4,
      observed: 1,
      derived: 1,
      uncertain: 1,
      contradicted: 1,
    });
    expect(view.byCategory["open-question"].map((fact) => fact.id)).toContain("message:42");
    expect(view.byCategory.decision.map((fact) => fact.id)).toContain("topic:decision:1");
    expect(view.byCategory.project.map((fact) => fact.id)).toContain("note:project");
  });

  test("does not decide a question from punctuation", () => {
    const stated = evidence({
      id: "note:question-looking",
      text: "Is matched sampling useful?",
      question: false,
      kind: "opinion",
      assertive: true,
    });
    const asked = evidence({
      id: "message:7",
      text: "Is matched sampling useful?",
      question: true,
      kind: "question",
      assertive: false,
      role: "say",
      row: 7,
      ref: undefined,
    });

    const view = build("open-questions", { evidence: [stated, asked] });

    expect(view.openQuestions.map((fact) => fact.id)).toEqual(["message:7"]);
    expect(view.byCategory.opinion.map((fact) => fact.id)).toEqual(["note:question-looking"]);
    expect(view.facts[0]?.id).toBe("message:7");
  });
});

describe("personal corrections and discovery modes", () => {
  test("a later user correction replaces targeted explicit and derived records without persistence", () => {
    const note = evidence({ id: "note:n1", text: "Matched sampling is right for the old cohort." });
    const guess = evidence({
      id: "graph:g1",
      text: "The assistant inferred matched sampling is right.",
      basis: "derived",
      source: "graph",
      kind: "opinion",
      record: "graph",
      author: "model",
      verification: "recorded",
      assertive: true,
      at: NOW - 3 * DAY,
      ref: "g1",
    });
    const first = {
      id: "c1",
      text: "Matched sampling was for the old cohort.",
      category: "opinion" as const,
      at: NOW - DAY,
      supersedes: ["note:n1"] as const,
    };
    const second = {
      id: "c2",
      text: "Use matched sampling for the new cohort.",
      category: "opinion" as const,
      at: NOW,
      supersedes: ["note:n1", "graph:g1"] as const,
    };

    const corrected = build("recap", { evidence: [note, guess], corrections: [first, second] });
    const contradicted = new Map(corrected.contradicted.map((fact) => [fact.id, fact]));
    expect(corrected.facts[0]?.id).toBe("correction:c2");
    expect(corrected.corrections.map((fact) => fact.id)).toEqual(["correction:c2"]);
    expect(corrected.byCategory.opinion.map((fact) => fact.id)).toEqual(["correction:c2"]);
    expect(contradicted.get("note:n1")?.supersededBy).toBe("correction:c2");
    expect(contradicted.get("graph:g1")?.supersededBy).toBe("correction:c2");
    expect(contradicted.get("correction:c1")?.supersededBy).toBe("correction:c2");
    expect(contradicted.get("note:n1")?.status).toBe("contradicted");
    expect(corrected.brief.evidence[0]?.id).toBe("correction:c2");

    // The same records without the correction are still current: nothing was written back.
    const plain = build("recap", { evidence: [note, guess] });
    expect(plain.facts.map((fact) => fact.id)).toContain("note:n1");
    expect(plain.facts.map((fact) => fact.id)).toContain("graph:g1");
    expect(plain.corrections).toHaveLength(0);

    // A target that is not in the authorized view changes nothing and is reported as a gap.
    const missing = build("gaps", {
      evidence: [note],
      corrections: [{ id: "c-missing", text: "A correction for an absent record.", category: "opinion", supersedes: ["note:absent"] }],
    });
    expect(missing.facts.map((fact) => fact.id)).toContain("note:n1");
    expect(missing.gaps.find((gap) => gap.kind === "correction-target-missing")?.refs).toEqual(["note:absent"]);
  });

  test("the timeline uses recorded dates, puts undated records last and includes observed item activity", () => {
    const first = evidence({ id: "note:first", text: "First record.", at: NOW - 3 * DAY });
    const second = evidence({ id: "note:second", text: "Second record.", at: NOW - DAY });
    const undated = evidence({ id: "note:undated", text: "An undated record.", at: undefined });
    const saved = item({
      key: "source:lib_timeline",
      title: "A saved timeline item",
      order: 0,
      activities: [
        activity("saved", {
          at: NOW - DAY,
          evidenceId: "source:lib_timeline",
          sourceId: "lib_timeline",
        }),
      ],
    });

    const view = build("timeline", { evidence: [first, second, undated], items: [saved] });
    const days = view.timeline.map((entry) => entry.day);
    expect(days).toEqual([
      new Date(NOW - 3 * DAY).toISOString().slice(0, 10),
      new Date(NOW - DAY).toISOString().slice(0, 10),
      null,
    ]);
    expect(view.facts.map((fact) => fact.id)).toEqual(["note:first", "note:second", "activity:source:lib_timeline:source:lib_timeline:0", "note:undated"]);
    expect(view.facts.at(-1)?.id).toBe("note:undated");
    expect(view.timeline.at(-1)?.day).toBeNull();
    expect(view.timeline[1]?.facts.map((fact) => fact.id)).toContain("activity:source:lib_timeline:source:lib_timeline:0");
  });

  test("recap is bounded to its window and gaps are not negative facts", () => {
    const inside = evidence({ id: "note:inside", text: "Recorded this week.", at: NOW - 2 * DAY });
    const outside = evidence({ id: "note:outside", text: "Recorded long ago.", at: NOW - 40 * DAY });
    const undated = evidence({ id: "note:undated", text: "No date.", at: undefined });
    const derivedDecision = evidence({
      id: "graph:decision",
      text: "An inferred decision about the cohort.",
      basis: "derived",
      source: "graph",
      kind: "opinion",
      record: "graph",
      author: "model",
      role: "decision",
      verification: "recorded",
      assertive: true,
      at: NOW - 2 * DAY,
    });
    const uncertain = evidence({
      id: "graph:maybe",
      text: "A proposed preference for matched sampling.",
      basis: "derived",
      source: "graph",
      kind: "opinion",
      record: "graph",
      author: "inferred",
      verification: "proposed",
      assertive: true,
      at: NOW - 2 * DAY,
    });

    const view = build("recap", { evidence: [inside, outside, undated, derivedDecision, uncertain], limits: { windowDays: 7 } });
    expect(view.recap.from).toBe(NOW - 7 * DAY);
    expect(view.recap.facts.map((fact) => fact.id)).not.toContain("note:outside");
    expect(view.recap.facts.map((fact) => fact.id)).not.toContain("note:undated");
    expect(view.recap.facts.map((fact) => fact.id)).toEqual(expect.arrayContaining(["note:inside", "graph:decision", "graph:maybe"]));
    expect(view.gaps.map((gap) => gap.kind)).toContain("derived-only");
    expect(view.gaps.map((gap) => gap.kind)).toContain("uncertain");
    expect(view.gaps.map((gap) => gap.kind)).not.toContain("recap-window-empty");

    const narrow = build("recap", { evidence: [inside], limits: { windowDays: 1 } });
    expect(narrow.recap.facts).toHaveLength(0);
    expect(narrow.gaps.map((gap) => gap.kind)).toContain("recap-window-empty");
    expect(narrow.gaps.find((gap) => gap.kind === "recap-window-empty")?.detail).toContain("not evidence");

    const empty = build("gaps");
    expect(empty.facts).toHaveLength(0);
    expect(empty.brief.evidence).toHaveLength(0);
    expect(empty.gaps.map((gap) => gap.kind)).toContain("no-records");
    expect(empty.gaps.find((gap) => gap.kind === "no-records")?.detail).toContain("does not establish");

    const chinese = buildPersonalInsights({ mode: "gaps", now: NOW, language: "zh" });
    expect(chinese.language).toBe("zh");
    expect(chinese.gaps.find((gap) => gap.kind === "no-records")?.detail).toContain("不代表");
    expect(chinese.brief.constraints.some((constraint) => constraint.includes("通知"))).toBeTrue();
  });

  test("connections use shared records, tasks or projects rather than similar wording", () => {
    const linked = evidence({
      id: "source:lib_linked",
      text: "A saved source about sampling.",
      basis: "observed",
      source: "library",
      kind: "record",
      record: "source",
      author: "user",
      verification: "external",
      activity: "saved",
      saved: true,
      assertive: false,
      ref: "lib_linked",
      at: NOW - 2 * DAY,
    });
    const linkedItem = item({
      key: "source:lib_linked",
      title: "A linked saved source",
      activities: [activity("saved", { evidenceId: "source:lib_linked", sourceId: "lib_linked" })],
    });
    const projectA = evidence({ id: "note:project-a", text: "Alpha uses this method.", scope: "proj:alpha", ref: "project-a" });
    const projectB = evidence({ id: "note:project-b", text: "Alpha still uses this method.", scope: "proj:alpha", ref: "project-b" });
    const relatedRefA = evidence({ id: "note:ref-a", text: "A record about a shared subject.", ref: "topic:shared", source: "note" });
    const relatedRefB = evidence({ id: "note:ref-b", text: "Another record about the subject.", ref: "topic:shared", source: "note" });
    const sameWordsA = evidence({ id: "note:words-a", text: "Matched sampling is mentioned.", ref: "unrelated-a" });
    const sameWordsB = evidence({ id: "note:words-b", text: "Matched sampling is mentioned.", ref: "unrelated-b" });

    const view = build("connections", {
      evidence: [linked, projectA, projectB, relatedRefA, relatedRefB, sameWordsA, sameWordsB],
      items: [linkedItem],
      limits: { connections: 12 },
    });
    const kinds = new Set(view.connections.map((connection) => connection.kind));
    expect(kinds.has("item")).toBeTrue();
    expect(kinds.has("project")).toBeTrue();
    expect(kinds.has("subject")).toBeTrue();
    expect(view.connections.some((connection) => connection.itemKeys.includes("source:lib_linked"))).toBeTrue();
    expect(view.connections.some((connection) => connection.id === "project:alpha")).toBeTrue();
    expect(view.connections.some((connection) => connection.id === "subject:topic:shared")).toBeTrue();
    expect(view.connections.some((connection) => connection.factIds.includes("note:words-a") || connection.factIds.includes("note:words-b"))).toBeFalse();
  });
});

describe("personal recommendations and brief", () => {
  test("recommendations need support, do not recommend confirmed reading and stay bounded", () => {
    const linkedSource = evidence({
      id: "source:lib_a",
      text: "A saved source about matched sampling.",
      basis: "observed",
      source: "library",
      kind: "record",
      record: "source",
      author: "user",
      verification: "external",
      activity: "saved",
      saved: true,
      assertive: false,
      ref: "lib_a",
      at: NOW - 2 * DAY,
    });
    const sharedInterest = evidence({
      id: "note:shared-interest",
      text: "I keep returning to matched sampling in cohort studies.",
      at: NOW - DAY,
    });
    const candidate = item({
      key: "source:lib_a",
      title: "Matched sampling in cohort studies",
      order: 0,
      year: 2024,
      identity: { kind: "doi", value: "10.1234/a", verified: true },
    });
    const shared = item({
      key: "source:lib_shared",
      title: "Cohort sampling methods",
      order: 1,
      activities: [],
    });
    const read = item({
      key: "source:lib_read",
      title: "Matched sampling I already read",
      order: 2,
      activities: [activity("confirmed-read", { evidenceId: "message:9", sourceId: "lib_read", row: 9 })],
    });
    const withdrawn = item({
      key: "source:lib_withdrawn",
      title: "Matched sampling withdrawn",
      order: 3,
      state: "withdrawn",
    });
    const previousRecommendation = item({
      key: "rec:old",
      title: "Matched sampling recommended earlier",
      order: 4,
      objectKind: "recommendation",
    });
    const unrelated = item({ key: "source:lib_unrelated", title: "Botany field notes", order: 5 });

    const bounded = build("recommendations", {
      evidence: [linkedSource, sharedInterest],
      items: [candidate, shared, read, withdrawn, previousRecommendation, unrelated],
      limits: { items: 1 },
    });
    expect(bounded.recommendations).toHaveLength(1);
    expect(bounded.recommendations[0]?.itemKey).toBe("source:lib_a");
    expect(bounded.recommendations[0]?.basis).toBe("explicit");
    expect(bounded.recommendations[0]?.reasons.map((reason) => reason.kind)).toContain("linked-record");
    expect(bounded.recommendations[0]?.reasons.map((reason) => reason.kind)).toContain("not-confirmed-read");
    expect(bounded.truncated.items).toBeGreaterThan(0);

    const both = build("recommendations", {
      evidence: [linkedSource, sharedInterest],
      items: [candidate, shared, read, withdrawn, previousRecommendation, unrelated],
    });
    expect(both.recommendations.map((recommendation) => recommendation.itemKey)).toEqual(["source:lib_a", "source:lib_shared"]);
    expect(both.recommendations.find((recommendation) => recommendation.itemKey === "source:lib_shared")?.reasons.map((reason) => reason.kind)).toContain("shared-term");
    expect(both.recommendations.map((recommendation) => recommendation.itemKey)).not.toContain("source:lib_read");
    expect(both.recommendations.map((recommendation) => recommendation.itemKey)).not.toContain("source:lib_withdrawn");
    expect(both.recommendations.map((recommendation) => recommendation.itemKey)).not.toContain("rec:old");
    expect(both.recommendations.map((recommendation) => recommendation.itemKey)).not.toContain("source:lib_unrelated");
    expect(both.brief.items.map((briefItem) => briefItem.key)).toEqual(["source:lib_a", "source:lib_shared"]);
    expect(both.brief.instructions).toContain("no task, message or notification");
  });

  test("the brief carries only bounded selected excerpts and explicit synthesis constraints", () => {
    const evidenceRows = Array.from({ length: 20 }, (_, index) => evidence({
      id: `note:brief-${index}`,
      text: `Record ${index} has a deliberately long body about matched sampling and cohort evidence that must be clipped.`,
      at: NOW - index * 60_000,
      ref: `brief-${index}`,
    }));
    const correction = {
      id: "brief-correction",
      text: "Use the current matched sampling note.",
      category: "opinion" as const,
      at: NOW,
      supersedes: ["note:brief-0"],
    };
    const view = build("timeline", {
      evidence: evidenceRows,
      corrections: [correction],
      limits: { facts: 6, evidence: 3, excerptChars: 80, briefChars: 2400, items: 0 },
    });

    expect(view.facts.length).toBeLessThanOrEqual(6);
    expect(view.facts.map((fact) => fact.id)).toContain("correction:brief-correction");
    expect(view.facts.at(-1)?.id).toBe("correction:brief-correction");
    expect(view.brief.evidence[0]?.id).toBe("correction:brief-correction");
    expect(view.brief.evidence.length).toBeLessThanOrEqual(3);
    expect(view.brief.text).toBe(view.brief.text.trim());
    expect(view.brief.text.length).toBe(view.brief.chars);
    expect(view.brief.chars).toBeLessThanOrEqual(2400);
    expect(view.brief.evidence.every((entry) => entry.text.length <= 81)).toBeTrue();
    expect(view.brief.constraints.some((constraint) => constraint.includes("notification"))).toBeTrue();
    expect(view.brief.instructions).toContain("Place the selected personal records");
    expect(view.truncated.evidence).toBeGreaterThan(0);
    expect(view.gaps.map((gap) => gap.kind)).toContain("truncated");
    const selectedIds = new Set([...view.facts, ...view.corrections].map((fact) => fact.id));
    expect(view.brief.evidence.every((entry) => selectedIds.has(entry.factId))).toBeTrue();
    expect(view.brief.items).toHaveLength(0);
  });

  test("the same inputs produce the same view and are not mutated", () => {
    const evidenceRow = evidence({ id: "note:stable", text: "A stable record.", at: NOW - DAY });
    const itemRow = item({
      key: "source:lib_stable",
      title: "A stable saved source",
      activities: [activity("saved", { evidenceId: "source:lib_stable", sourceId: "lib_stable" })],
    });
    const correction = { id: "stable-correction", text: "A stable correction.", category: "opinion" as const, at: NOW };
    const before = JSON.stringify({ evidenceRow, itemRow, correction });
    const first = build("recap", { evidence: [evidenceRow], items: [itemRow], corrections: [correction] });
    const second = build("recap", { evidence: [evidenceRow], items: [itemRow], corrections: [correction] });
    expect(JSON.stringify({ evidenceRow, itemRow, correction })).toBe(before);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});
