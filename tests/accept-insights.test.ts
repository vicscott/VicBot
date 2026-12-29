import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPersonalInsights } from "../src/answer/personal-insights";
import type { PersonalEvidence } from "../src/answer/personal-evidence";
import { rankPersonalHybrid } from "../src/answer/personal-hybrid";
import type { EmbeddingProvider } from "../src/semantic";
import type { ReadingActivity, SnapshotItem } from "../src/answer/types";
import { Store, useStore } from "../src/store";

/**
 * Acceptance tests for the personal discovery view and the hybrid ranking step.
 *
 * Every fixture is synthetic: no store is opened, no model or network provider is called and no
 * record is written. The temporary home and memory directories keep ambient daemon paths away from
 * an accidental dependency; the test never reads a real home, a production record or a service.
 */

const NOW = Date.UTC(2026, 2, 15, 12);
const DAY = 86_400_000;
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-accept-insights-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  // The hybrid hard filter may consult the ordinary matcher; an in-memory database keeps that
  // read local and proves no real store is opened.
  useStore(new Store(":memory:"));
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

function activity(kind: ReadingActivity["kind"], overrides: Partial<ReadingActivity> = {}): ReadingActivity {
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

describe("cross-paper evidence association", () => {
  test("a verified bibliographic identity links records from different snapshot rows", () => {
    const first = evidence({
      id: "source:lib_a",
      text: "A saved source about the same paper.",
      basis: "observed",
      source: "library",
      kind: "record",
      record: "source",
      verification: "external",
      activity: "saved",
      saved: true,
      assertive: false,
      ref: "lib_a",
    });
    const second = evidence({
      id: "source:lib_b",
      text: "The same paper, discussed in a message.",
      source: "library",
      kind: "record",
      record: "source",
      ref: "lib_b",
    });
    const saved = item({
      key: "source:lib_a",
      title: "The paper, saved row",
      order: 0,
      identity: { kind: "doi", value: "https://doi.org/10.5555/SAME", verified: true },
      activities: [activity("saved", { evidenceId: "source:lib_a", sourceId: "lib_a" })],
    });
    const discussed = item({
      key: "source:lib_b",
      title: "The paper, discussed row",
      order: 1,
      identity: { kind: "doi", value: "10.5555/same", verified: true },
      activities: [activity("discussed", { evidenceId: "source:lib_b", sourceId: "lib_b" })],
    });
    const unverified = item({
      key: "source:lib_c",
      title: "An unverified look-alike",
      order: 2,
      identity: { kind: "doi", value: "10.5555/same", verified: false },
    });

    const view = build("connections", {
      evidence: [first, second],
      items: [saved, discussed, unverified],
      limits: { connections: 12 },
    });
    const paper = view.connections.find((connection) => connection.kind === "paper");

    expect(paper).toBeDefined();
    expect(paper?.id).toBe("paper:doi:10.5555/same");
    expect(paper?.factIds).toEqual(expect.arrayContaining(["source:lib_a", "source:lib_b"]));
    expect(paper?.itemKeys).toEqual(expect.arrayContaining(["source:lib_a", "source:lib_b"]));
    // An unverified identifier is not an identity, so the look-alike row is not associated.
    expect(paper?.itemKeys).not.toContain("source:lib_c");
    expect(paper?.sufficient).toBeTrue();
    expect(view.brief.connections.some((connection) => connection.kind === "paper")).toBeTrue();
    expect(view.brief.text).toContain("paper: doi:10.5555/same");
  });

  test("one supporting record is a citation, not an association", () => {
    const note = evidence({ id: "note:one", text: "A note about the saved source.", ref: "source:lib_one" });
    const saved = item({ key: "source:lib_one", title: "A saved source" });

    const view = build("connections", { evidence: [note], items: [saved] });
    expect(view.connections).toHaveLength(1);
    expect(view.connections[0]?.sufficient).toBeFalse();
    expect(view.gaps.map((gap) => gap.kind)).toContain("association-insufficient");
    expect(view.brief.text).toContain("single supporting record");
  });
});

describe("duplicate sources", () => {
  test("the same excerpt and the same item key are counted once, with every id kept", () => {
    const original = evidence({ id: "note:dup", text: "One readable record.", ref: "dup", at: NOW - DAY });
    const repeated = evidence({ id: "note:dup-copy", text: "One readable record.", ref: "dup", at: NOW - DAY });
    const row = item({ key: "source:lib_dup", title: "A saved row" });

    const evidenceView = build("recap", { evidence: [original, repeated] });
    expect(evidenceView.facts).toHaveLength(1);
    expect(evidenceView.facts[0]?.evidenceIds).toEqual(["note:dup", "note:dup-copy"]);
    expect(evidenceView.counts.duplicates).toBe(1);
    expect(evidenceView.gaps.map((gap) => gap.kind)).toContain("duplicate-sources");

    const itemView = build("recap", { items: [row, row], evidence: [original] });
    expect(itemView.counts.items).toBe(1);
    expect(itemView.counts.duplicates).toBe(1);

    // The same two snapshot rows are one candidate, not two suggestions.
    const first = evidence({
      id: "source:lib_dup_a",
      text: "A saved source about the matched sampling paper.",
      basis: "observed",
      source: "library",
      kind: "record",
      record: "source",
      verification: "external",
      activity: "saved",
      saved: true,
      assertive: false,
      ref: "lib_dup_a",
    });
    const second = evidence({
      id: "source:lib_dup_b",
      text: "A second saved source about the matched sampling paper.",
      basis: "observed",
      source: "library",
      kind: "record",
      record: "source",
      verification: "external",
      activity: "saved",
      saved: true,
      assertive: false,
      ref: "lib_dup_b",
    });
    const rowA = item({
      key: "source:lib_dup_a",
      title: "Matched sampling paper, row A",
      order: 0,
      identity: { kind: "doi", value: "10.7777/dup", verified: true },
      activities: [activity("saved", { evidenceId: "source:lib_dup_a", sourceId: "lib_dup_a" })],
    });
    const rowB = item({
      key: "source:lib_dup_b",
      title: "Matched sampling paper, row B",
      order: 1,
      identity: { kind: "doi", value: "10.7777/dup", verified: true },
      activities: [activity("saved", { evidenceId: "source:lib_dup_b", sourceId: "lib_dup_b" })],
    });
    const recommendations = build("recommendations", { evidence: [first, second], items: [rowA, rowB] });
    expect(recommendations.recommendations).toHaveLength(1);
    expect(recommendations.counts.duplicates).toBe(1);
    // A collapsed suggestion is not a repeated input row, so it is not reported as a source gap.
    expect(recommendations.gaps.map((gap) => gap.kind)).not.toContain("duplicate-sources");
  });
});

describe("cross-project isolation", () => {
  test("associations never merge records from different projects", () => {
    const alphaA = evidence({ id: "note:alpha-a", text: "Alpha note one.", ref: "topic:shared", scope: "proj:alpha", at: NOW - 3 * DAY });
    const alphaB = evidence({ id: "note:alpha-b", text: "Alpha note two.", ref: "topic:shared", scope: "proj:alpha", at: NOW - 2 * DAY });
    const betaA = evidence({ id: "note:beta-a", text: "Beta note one.", ref: "topic:shared", scope: "proj:beta", at: NOW - 2 * DAY });
    const betaB = evidence({ id: "note:beta-b", text: "Beta note two.", ref: "topic:shared", scope: "proj:beta", at: NOW - DAY });

    const view = build("connections", {
      evidence: [alphaA, alphaB, betaA, betaB],
      limits: { connections: 12 },
    });
    const subjects = view.connections.filter((connection) => connection.kind === "subject");
    expect(subjects).toHaveLength(2);
    expect(subjects.map((connection) => connection.projects).flat().sort()).toEqual(["alpha", "beta"]);
    for (const connection of subjects) {
      const inAlpha = connection.factIds.some((id) => id.startsWith("note:alpha"));
      const inBeta = connection.factIds.some((id) => id.startsWith("note:beta"));
      expect(inAlpha && inBeta).toBeFalse();
    }
  });

  test("a project record never supports a recommendation in another project", () => {
    const alphaNote = evidence({
      id: "note:alpha-interest",
      text: "Matched sampling in cohort studies is the alpha method.",
      scope: "proj:alpha",
      at: NOW - DAY,
    });
    const betaItem = item({
      key: "source:lib_beta",
      title: "Matched sampling in cohort studies",
      order: 0,
      scope: "proj:beta",
    });
    const alphaItem = item({
      key: "source:lib_alpha",
      title: "Matched sampling in cohort studies",
      order: 1,
      scope: "proj:alpha",
    });

    const crossProject = build("recommendations", { evidence: [alphaNote], items: [betaItem] });
    expect(crossProject.recommendations).toHaveLength(0);
    expect(crossProject.gaps.map((gap) => gap.kind)).toContain("no-recommendation-candidates");

    const sameProject = build("recommendations", { evidence: [alphaNote], items: [alphaItem] });
    expect(sameProject.recommendations.map((recommendation) => recommendation.itemKey)).toEqual(["source:lib_alpha"]);
  });
});

describe("open, resolved and undated questions", () => {
  const question = evidence({
    id: "message:17",
    text: "Should we use stratified sampling?",
    kind: "question",
    source: "conversation",
    record: "message",
    role: "say",
    question: true,
    assertive: false,
    row: 17,
    ref: undefined,
    at: NOW - 3 * DAY,
  });
  const answer = evidence({
    id: "topic:tp:decision:0",
    text: "Decided to use stratified sampling for the follow-up.",
    source: "conversation",
    record: "topic",
    role: "decision",
    at: NOW - DAY,
  });

  test("a caller-established answer keeps the question's own wording and is separate evidence", () => {
    const view = build("open-questions", {
      evidence: [question, answer],
      resolutions: [{ questionId: "message:17", resolvedBy: "topic:tp:decision:0" }],
    });

    expect(view.openQuestions).toHaveLength(0);
    expect(view.counts.unresolved).toBe(0);
    expect(view.counts.resolved).toBe(1);
    expect(view.resolvedQuestions).toHaveLength(1);
    expect(view.resolvedQuestions[0]?.question.id).toBe("message:17");
    expect(view.resolvedQuestions[0]?.resolvedBy.id).toBe("topic:tp:decision:0");
    expect(view.resolvedQuestions[0]?.days).toBe(2);
    // The question keeps its own category and wording; the answer is another record.
    const stored = view.facts.find((fact) => fact.id === "message:17");
    expect(stored?.category).toBe("open-question");
    expect(stored?.text).toBe("Should we use stratified sampling?");
    expect(view.byCategory.decision.map((fact) => fact.id)).toEqual(["topic:tp:decision:0"]);
    expect(view.brief.resolved).toEqual([{
      questionId: "message:17",
      resolvedBy: "topic:tp:decision:0",
      at: NOW - DAY,
      days: 2,
    }]);
    expect(view.brief.text).toContain("Resolved questions");
    expect(view.brief.text).toContain("Should we use stratified sampling?");
    expect(view.brief.evidence.map((entry) => entry.factId)).toEqual(expect.arrayContaining(["message:17", "topic:tp:decision:0"]));
    expect(view.gaps.map((gap) => gap.kind)).toContain("no-open-questions");
  });

  test("a resolution is rejected when the answer is absent or not later", () => {
    const absent = build("open-questions", {
      evidence: [question],
      resolutions: [{ questionId: "message:17", resolvedBy: "note:absent" }],
    });
    expect(absent.openQuestions.map((fact) => fact.id)).toEqual(["message:17"]);
    expect(absent.resolvedQuestions).toHaveLength(0);
    expect(absent.gaps.find((gap) => gap.kind === "resolution-target-missing")?.refs).toEqual(["note:absent"]);

    const earlier = evidence({ id: "note:earlier", text: "A much earlier note.", at: NOW - 10 * DAY });
    const undated = evidence({ id: "note:undated", text: "A note with no date.", at: undefined });
    const notLater = build("open-questions", {
      evidence: [question, earlier, undated],
      resolutions: [
        { questionId: "message:17", resolvedBy: "note:earlier" },
        { questionId: "message:17", resolvedBy: "note:undated" },
      ],
    });
    expect(notLater.openQuestions.map((fact) => fact.id)).toEqual(["message:17"]);
    expect(notLater.resolvedQuestions).toHaveLength(0);
    expect(notLater.gaps.find((gap) => gap.kind === "resolution-not-later")?.refs).toEqual(["note:earlier", "note:undated"]);
  });

  test("a resolution never crosses a project boundary", () => {
    const alphaQuestion = evidence({
      id: "note:alpha-question",
      text: "Should alpha switch batches?",
      kind: "question",
      question: true,
      assertive: false,
      scope: "proj:alpha",
      at: NOW - 3 * DAY,
    });
    const betaAnswer = evidence({
      id: "note:beta-answer",
      text: "Beta decided to switch batches.",
      role: "decision",
      scope: "proj:beta",
      at: NOW - DAY,
    });

    const view = build("open-questions", {
      evidence: [alphaQuestion, betaAnswer],
      resolutions: [{ questionId: "note:alpha-question", resolvedBy: "note:beta-answer" }],
    });
    expect(view.openQuestions.map((fact) => fact.id)).toEqual(["note:alpha-question"]);
    expect(view.resolvedQuestions).toHaveLength(0);
    expect(view.gaps.find((gap) => gap.kind === "resolution-cross-project")?.refs).toEqual(["note:beta-answer"]);
  });

  test("a project's unresolved questions are grouped and named as a knowledge gap", () => {
    const projectQuestion = evidence({
      id: "message:21",
      text: "Should alpha switch to the B-12 batch?",
      kind: "question",
      source: "conversation",
      record: "message",
      role: "say",
      question: true,
      assertive: false,
      row: 21,
      ref: undefined,
      scope: "proj:alpha",
      at: NOW - 2 * DAY,
    });

    const view = build("gaps", { evidence: [projectQuestion] });
    expect(view.projectQuestions).toHaveLength(1);
    expect(view.projectQuestions[0]?.project).toBe("alpha");
    expect(view.projectQuestions[0]?.unresolved.map((fact) => fact.id)).toEqual(["message:21"]);
    const gap = view.gaps.find((entry) => entry.kind === "project-question-unresolved");
    expect(gap?.project).toBe("alpha");
    expect(gap?.factIds).toEqual(["message:21"]);

    // A recommendation view is not crowded with the same open-question warning.
    const recommendations = build("recommendations", { evidence: [projectQuestion] });
    expect(recommendations.gaps.map((entry) => entry.kind)).not.toContain("project-question-unresolved");
  });

  test("a project that only holds inferred records is a knowledge gap about that project", () => {
    const inferred = evidence({
      id: "graph:project-alpha",
      text: "The assistant inferred alpha uses matched sampling.",
      basis: "derived",
      source: "graph",
      kind: "opinion",
      record: "graph",
      author: "model",
      verification: "recorded",
      assertive: true,
      scope: "proj:alpha",
      at: NOW - DAY,
    });

    const view = build("gaps", { evidence: [inferred] });
    const gap = view.gaps.find((entry) => entry.kind === "project-without-explicit");
    expect(gap?.project).toBe("alpha");
    expect(gap?.factIds).toEqual(["graph:project-alpha"]);
    expect(gap?.detail).toContain("does not describe the person's own position");
  });
});

describe("date windows and recorded change", () => {
  test("counts compare the requested window with the equally long earlier one", () => {
    const insideA = evidence({ id: "note:inside-a", text: "Recorded this week.", at: NOW - DAY });
    const insideB = evidence({ id: "note:inside-b", text: "Also recorded this week.", at: NOW - 2 * DAY });
    const previous = evidence({ id: "note:previous", text: "Recorded in the previous window.", at: NOW - 12 * DAY });
    const old = evidence({ id: "note:old", text: "Recorded long before either window.", at: NOW - 40 * DAY });

    const view = build("recap", {
      evidence: [insideA, insideB, previous, old],
      window: { from: NOW - 7 * DAY, to: NOW },
    });
    expect(view.previousWindow.from).toBe(NOW - 14 * DAY);
    expect(view.previousWindow.to).toBe(NOW - 7 * DAY - 1);
    expect(view.changes).toHaveLength(1);
    expect(view.changes[0]?.inside).toBe(2);
    expect(view.changes[0]?.previous).toBe(1);
    expect(view.changes[0]?.factIds).toEqual(["note:inside-a", "note:inside-b"]);
    expect(view.changes[0]?.previousFactIds).toEqual(["note:previous"]);
    expect(view.gaps.map((gap) => gap.kind)).not.toContain("previous-window-empty");
    // The comparison is counts only: the earlier excerpt never enters the recap brief.
    expect(view.brief.changes).toHaveLength(1);
    expect(view.brief.text).toContain("Window comparison");
    expect(view.brief.text).not.toContain("Recorded in the previous window.");
    expect(view.brief.evidence.map((entry) => entry.factId)).not.toContain("note:previous");
  });

  test("an empty earlier window is a gap, not evidence of a change", () => {
    const inside = evidence({ id: "note:inside", text: "Recorded this week.", at: NOW - DAY });
    const view = build("recap", { evidence: [inside], window: { from: NOW - 7 * DAY, to: NOW } });

    expect(view.changes[0]?.previous).toBe(0);
    const gap = view.gaps.find((entry) => entry.kind === "previous-window-empty");
    expect(gap).toBeDefined();
    expect(gap?.detail).toContain("not evidence that the person's view changed");
  });
});

describe("the view stays a pure, deterministic read", () => {
  test("the same inputs produce the same view and nothing is written or mutated", () => {
    const question = evidence({
      id: "message:5",
      text: "Which sampling should the alpha follow-up use?",
      kind: "question",
      source: "conversation",
      record: "message",
      question: true,
      assertive: false,
      row: 5,
      ref: undefined,
      at: NOW - 4 * DAY,
    });
    const answer = evidence({
      id: "topic:t:decision:0",
      text: "Use stratified sampling for the follow-up.",
      source: "conversation",
      record: "topic",
      role: "decision",
      at: NOW - 2 * DAY,
    });
    const resolution = { questionId: "message:5", resolvedBy: "topic:t:decision:0" };
    const before = JSON.stringify({ question, answer, resolution });

    const first = build("open-questions", { evidence: [question, answer], resolutions: [resolution] });
    const second = build("open-questions", { evidence: [question, answer], resolutions: [resolution] });

    expect(JSON.stringify({ question, answer, resolution })).toBe(before);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    const constraints = first.brief.constraints.join("\n");
    expect(constraints).toContain("Write no long-term memory");
    expect(constraints).toContain("A resolved question keeps its own wording");
    expect(constraints).toContain("Window counts compare record counts only");
    expect(constraints).toContain("Records from different projects never support one another");
  });
});

describe("hybrid ranking over one authorized snapshot", () => {
  test("a repeated row is ranked once and a time window reports undated rows separately", async () => {
    const first = item({
      key: "a",
      title: "Alpha saved source",
      order: 0,
      activities: [activity("saved", { evidenceId: "saved:a", sourceId: "a", at: NOW })],
    });
    const repeated = item({
      key: "a",
      title: "Alpha saved source, repeated row",
      order: 1,
      activities: [activity("saved", { evidenceId: "saved:a", sourceId: "a", at: NOW })],
    });
    const undated = item({ key: "u", title: "Alpha without any date", order: 2 });
    const outside = item({
      key: "o",
      title: "Alpha outside the window",
      order: 3,
      activities: [activity("saved", { evidenceId: "saved:o", sourceId: "o", at: NOW - 100 })],
    });

    const result = await rankPersonalHybrid([first, repeated, undated, outside], {}, {
      timeRange: { from: NOW, to: NOW },
      proposals: { behavior: false, time: false },
    });

    expect(result.items.map((entry) => entry.key)).toEqual(["a"]);
    expect(result.ranks).toHaveLength(1);
    expect(result.diagnostics.authorized).toBe(4);
    expect(result.diagnostics.duplicates).toBe(1);
    expect(result.diagnostics.undated).toBe(1);
    expect(result.diagnostics.outsideTimeRange).toBe(1);
    expect(result.diagnostics.eligible).toBe(1);
  });

  test("a caller-supplied encoder keeps its declared id, version and dimensions", async () => {
    class VersionedEncoder implements EmbeddingProvider {
      readonly id = "synthetic-encoder";
      readonly version = "7";
      readonly dimensions = 2;
      async embed(texts: readonly string[], purpose: "query" | "document"): Promise<readonly Float32Array[]> {
        return texts.map((text) => Float32Array.from(purpose === "query" || text.toLowerCase().includes("beta") ? [1, 0] : [0, 1]));
      }
    }

    const first = item({ key: "a", title: "Alpha one", order: 0 });
    const second = item({ key: "b", title: "Beta two", order: 1 });
    const result = await rankPersonalHybrid([first, second], { include: [["alpha", "beta"]] }, {
      provider: new VersionedEncoder(),
      proposals: { behavior: false, time: false },
    });

    expect(result.items.map((entry) => entry.key)).toEqual(["b", "a"]);
    expect(result.diagnostics.vector.provider).toBe("synthetic-encoder");
    expect(result.diagnostics.vector.requestedVersion).toBe("7");
    expect(result.diagnostics.vector.used).toBe("synthetic-encoder");
    expect(result.diagnostics.vector.usedVersion).toBe("7");
    expect(result.diagnostics.vector.fallback).toBe(null);
  });
});
