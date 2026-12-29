import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groundPersonalClaims, type PersonalClaimCandidate } from "../src/answer/personal-claims";
import { buildPersonalInsights } from "../src/answer/personal-insights";
import { executePersonalQuery } from "../src/answer/personal-execute";
import type { PersonalEvidence } from "../src/answer/personal-evidence";
import type { PersonalQuery } from "../src/answer/personal-query";
import { setMemoryEpochSource } from "../src/answer/epoch";
import type { ReadingActivity, SnapshotItem } from "../src/answer/types";
import type { Actor } from "../src/engine/tasks";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import type { SemanticPlan } from "../src/semantics/intake";
import type {
  SemanticProvider,
  SemanticProviderCall,
  SemanticRequest,
  SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { SavedSource, Task } from "../src/types";
import { ensureMemory, setInstructions } from "../src/wake/memory";

/**
 * Acceptance feedback for personal recommendations and reread suggestions.
 *
 * The fixtures are synthetic records in an isolated in-memory store. The provider is a local
 * deterministic object; no model, network, production home, user record or message is touched.
 * The tests pin the distinction the answer must keep: a saved note can support a useful
 * recommendation, but a bare save, an unverified sentence or another project's record cannot.
 */

const EPOCH = "feedback-recommend-epoch";
const NOW = Date.UTC(2026, 5, 20, 12);
const DAY = 86_400_000;
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
const ACTOR: Actor = { device: "feedback-recommend-device", scope: "full" };
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-feedback-recommend-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  setMemoryEpochSource(() => EPOCH);
  ensureMemory();
});

afterEach(() => {
  setMemoryEpochSource(null);
  setSemanticServiceForTest(null);
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
  rmSync(home, { recursive: true, force: true });
});

function task(id: string): Task {
  const now = Date.now();
  return {
    id,
    title: "Feedback recommendation",
    goal: "Exercise the recommendation path",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "working",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "pi",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 20, minutes: 10, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    result: null,
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function savedSource(id: string, title: string, overrides: Partial<SavedSource> = {}): SavedSource {
  const now = overrides.createdAt ?? Date.now();
  return {
    id,
    url: `https://example.org/${id}`,
    title,
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: now,
    updatedAt: overrides.updatedAt ?? now,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...overrides,
  };
}

function plan(id: string, text: string, language: "en" | "zh" = "en"): SemanticPlan {
  const understanding: SemanticUnderstanding = {
    language,
    intents: [{ kind: "question", confidence: 1 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: text,
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
  };
  return {
    ownerTaskId: id,
    text,
    action: "answer",
    targetTaskId: null,
    answerTaskId: id,
    capabilityIds: ["knowledge.synthesize"],
    language,
    clarification: null,
    reason: "test",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true },
    understanding,
  };
}

function query(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "recommend",
    scope: "all",
    combine: "any",
    include: [],
    exclude: [],
    activity: "any",
    kind: "any",
    ordinal: null,
    ...overrides,
  };
}

interface ProviderAnswer {
  reply?: string;
  usedIds?: string[];
  format?: "answer" | "gap";
  confident?: boolean;
}

function provider(onAnswer: (request: SemanticRequest) => ProviderAnswer): SemanticProvider & { requests: SemanticRequest[] } {
  const requests: SemanticRequest[] = [];
  return {
    id: "feedback-recommend-provider",
    requests,
    async run(call: SemanticProviderCall) {
      requests.push(call.request);
      if (call.request.operation === "extract") {
        const fields = (call.request.fields ?? []).map((field) => field.name);
        return {
          output: { values: Object.fromEntries(fields.map((name) => [name, []])) },
          model: "feedback-recommend-provider",
        };
      }
      if (call.request.operation === "answer") {
        const answer = onAnswer(call.request);
        return {
          output: {
            format: answer.format ?? "answer",
            reply: answer.reply ?? "",
            usedIds: answer.usedIds ?? [],
            gaps: [],
            confident: answer.confident ?? true,
          },
          model: "feedback-recommend-provider",
        };
      }
      throw new Error(`unexpected operation ${call.request.operation}`);
    },
  };
}

function install(service: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider: service, cacheTtlMs: 0 }));
}

function candidateDetails(request: SemanticRequest): Array<Record<string, unknown>> {
  return (request.candidates ?? []).flatMap((candidate) => {
    try {
      return [{ ...(JSON.parse(candidate.text ?? "{}") as Record<string, unknown>), id: candidate.id }];
    } catch {
      return [];
    }
  });
}

function candidateWithTitle(request: SemanticRequest, title: string): Record<string, unknown> | undefined {
  return candidateDetails(request).find((candidate) =>
    typeof candidate.title === "string" && candidate.title.includes(title));
}

function evidence(overrides: Partial<PersonalEvidence> = {}): PersonalEvidence {
  return {
    id: "note:feedback",
    text: "I use matched sampling for cohort studies.",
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
    ref: "feedback",
    ...overrides,
  };
}

function activity(kind: ReadingActivity["kind"], overrides: Partial<ReadingActivity> = {}): ReadingActivity {
  return {
    kind,
    actor: "user",
    at: NOW - DAY,
    evidenceId: "source:lib_feedback",
    sourceId: "lib_feedback",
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

function workClaimCandidate(
  id: string,
  title: string,
  texts: PersonalClaimCandidate["texts"],
): PersonalClaimCandidate {
  return { id, kind: "work", subject: title, text: "{}", texts, item: item({ title }) };
}

describe("note-backed stance stays grounded and description is not a stance", () => {
  const title = "Matched sampling in cohort studies";
  const note = "A worked example of matched sampling.";

  test("a saved work's own note can support the person's exact stance", () => {
    const candidate = workClaimCandidate("w1", title, [
      { value: title, use: "record" },
      { value: note, use: "personal" },
    ]);
    const result = groundPersonalClaims({
      reply: `[w1:stance] You wrote "${note}"`,
      usedIds: ["w1"],
      candidates: [candidate],
    });

    expect(result.complete).toBeTrue();
    expect(result.claims[0]?.relation).toBe("stance");
    expect(result.claims[0]?.basis).toBe("explicit");
    expect(result.claims[0]?.personalBasis).toBeTrue();
    expect(result.claims[0]?.textUses.w1).toEqual(["personal"]);
    expect(result.sources).toHaveLength(1);
  });

  test("the work's title or activity cannot stand in for the person's own words", () => {
    const candidate = workClaimCandidate("w1", title, [
      { value: title, use: "record" },
      { value: "Read the abstract for the method.", use: "activity" },
    ]);
    const result = groundPersonalClaims({
      reply: `[w1:stance] "Matched sampling in cohort studies" is what you think.`,
      usedIds: ["w1"],
      candidates: [candidate],
    });

    expect(result.complete).toBeFalse();
    expect(result.claims).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain("work record");
  });

  test("a derived record still cannot support a stance", () => {
    const derived: PersonalClaimCandidate = {
      id: "p1",
      kind: "record",
      subject: "model note",
      text: "{}",
      texts: [{ value: "I prefer matched sampling.", use: "personal" }],
      evidence: evidence({ id: "note:derived", text: "I prefer matched sampling.", basis: "derived", author: "model" }),
    };
    const result = groundPersonalClaims({
      reply: '[p1:stance] You wrote "I prefer matched sampling."',
      usedIds: ["p1"],
      candidates: [derived],
    });

    expect(result.complete).toBeFalse();
    expect(result.rejected[0]?.reason).toContain("explicit first-person");
  });

  test("a literal bracket inside the person's own note is not a host citation token", () => {
    const bracketed = "[RCT] A worked example of matched sampling.";
    const candidate = workClaimCandidate("w1", title, [
      { value: title, use: "record" },
      { value: bracketed, use: "personal" },
    ]);
    const accepted = groundPersonalClaims({
      reply: `[w1:stance] You wrote "${bracketed}"`,
      usedIds: ["w1"],
      candidates: [candidate],
    });
    expect(accepted.complete).toBeTrue();
    expect(accepted.claims[0]?.text).toContain("[RCT]");

    const numbered = groundPersonalClaims({
      reply: `[w1:stance] You wrote "${bracketed}" [1]`,
      usedIds: ["w1"],
      candidates: [candidate],
    });
    expect(numbered.complete).toBeFalse();
    expect(numbered.claims).toHaveLength(0);
  });
});

describe("recommendations over the production path", () => {
  test("an unspecified-topic recommendation uses the saved note and its real source", async () => {
    const id = "t-feedback-recommend";
    db().putTask(task(id));
    setInstructions("I work on matched sampling for cohort studies.");
    db().putSavedSource(savedSource("lib_matched", "Matched sampling in cohort studies", {
      note: "A worked example of matched sampling.",
      doi: "10.5555/matched",
    }));
    db().putSavedSource(savedSource("lib_sleep", "Sleep and memory consolidation", {
      note: "A review of sleep studies.",
    }));
    db().putSavedSource(savedSource("lib_disabled", "Matched sampling disabled source", {
      note: "This source must not be offered.",
      articleMemory: { status: "disabled", key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error: null },
    }));
    const service = provider((request) => {
      const found = candidateWithTitle(request, "Matched sampling in cohort studies");
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:recommendation] “Matched sampling in cohort studies” fits the saved note “A worked example of matched sampling.”`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(id, "Recommend something I should read next."),
      query(),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("Matched sampling in cohort studies");
    expect(result.answerReply).toContain("A worked example of matched sampling.");
    expect(result.answerReply).toContain("[1]");
    expect(result.answerReply).toContain("https://example.org/lib_matched");
    expect(result.answerReply).not.toContain("Matched sampling disabled source");

    const answerRequest = service.requests.find((request) => request.operation === "answer");
    expect(answerRequest).toBeDefined();
    expect(candidateWithTitle(answerRequest!, "Matched sampling disabled source")).toBeUndefined();
    expect(service.requests.filter((request) => request.operation === "answer")).toHaveLength(1);
  });

  test("an ungrounded model claim falls back to a note-grounded recommendation, not a refusal", async () => {
    const id = "t-feedback-fallback";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_matched", "Matched sampling in cohort studies", {
      note: "A worked example of matched sampling.",
      doi: "10.5555/matched",
    }));
    db().putSavedSource(savedSource("lib_sleep", "Sleep and memory consolidation", {
      note: "A review of sleep studies.",
    }));
    const service = provider((request) => {
      const found = candidateWithTitle(request, "Matched sampling in cohort studies");
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:recommendation] “This is the best paper ever written.”`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(id, "Recommend something I should read next."),
      query(),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("I’d start with “Matched sampling in cohort studies”");
    expect(result.answerReply).toContain("A worked example of matched sampling.");
    expect(result.answerReply).toContain("https://example.org/lib_matched");
    expect(result.answerReply).not.toContain("best paper ever");
    expect(result.answerReply).not.toContain("you prefer");
  });

  test("a bare save without notes or recorded evidence is refused rather than invented", async () => {
    const id = "t-feedback-bare";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_bare", "A saved source without a note"));
    install(provider(() => ({ format: "gap" })));

    const result = await executePersonalQuery(
      plan(id, "Recommend something I should read next."),
      query(),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toBe("I couldn’t verify enough evidence to recommend a specific item.");
  });

  test("a note with a literal bracket can still be quoted by a grounded claim", async () => {
    const id = "t-feedback-bracket-claim";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_bracket_claim", "Matched sampling in cohort studies", {
      note: "[RCT] A worked example of matched sampling.",
      doi: "10.5555/bracket-claim",
    }));
    const service = provider((request) => {
      const found = candidateWithTitle(request, "Matched sampling in cohort studies");
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:recommendation] “Matched sampling in cohort studies” fits the note “[RCT] A worked example of matched sampling.”`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(id, "Recommend something I should read next."),
      query(),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("fits the note “[RCT] A worked example of matched sampling.”");
    expect(result.answerReply).toContain("[1]");
  });

  test("a Chinese note produces a Chinese recommendation with the saved source", async () => {
    const id = "t-feedback-zh";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_zh", "匹配合成样本研究", {
      note: "匹配合成样本的案例分析，值得对照原文。",
      doi: "10.5555/zh",
    }));
    install(provider(() => ({ format: "gap" })));

    const result = await executePersonalQuery(
      plan(id, "推荐一些我可以读的资料。", "zh"),
      query(),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("建议先看《匹配合成样本研究》");
    expect(result.answerReply).toContain("匹配合成样本的案例分析");
    expect(result.answerReply).toContain("https://example.org/lib_zh");
  });

  test("a bracket in a saved note cannot break the delivered fallback", async () => {
    const id = "t-feedback-bracket";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_bracket", "Matched sampling in cohort studies", {
      note: "[2] A worked example of matched sampling.",
      doi: "10.5555/bracket",
    }));
    const service = provider((request) => {
      const found = candidateWithTitle(request, "Matched sampling in cohort studies");
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:recommendation] “This sentence is not in any saved record.”`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(id, "Recommend something I should read next."),
      query(),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("A worked example of matched sampling.");
    expect(result.answerReply).not.toContain("[2]");
    expect(result.answerReply).not.toContain("did not pass the delivery check");
  });

  test("a crossed project record cannot become a recommendation for another project", () => {
    const alphaNote = evidence({
      id: "note:alpha-method",
      text: "Matched sampling in cohort studies is the alpha method.",
      scope: "proj:alpha",
      ref: "alpha-method",
    });
    const betaItem = item({ key: "source:lib_beta", title: "Matched sampling in cohort studies", scope: "proj:beta", order: 0 });
    const personalItem = item({ key: "source:lib_personal", title: "Matched sampling in cohort studies", scope: "personal:local", order: 1 });
    const alphaItem = item({ key: "source:lib_alpha", title: "Matched sampling in cohort studies", scope: "proj:alpha", order: 2 });

    const view = buildPersonalInsights({
      mode: "recommendations",
      language: "en",
      now: NOW,
      evidence: [alphaNote],
      items: [betaItem, personalItem, alphaItem],
    });

    expect(view.recommendations.map((entry) => entry.itemKey)).toEqual(["source:lib_alpha"]);
    expect(view.gaps.map((gap) => gap.kind)).not.toContain("no-recommendation-candidates");
  });
});

describe("reread suggestions", () => {
  test("notes make a reread suggestion useful and cite each saved source", async () => {
    const id = "t-feedback-reread";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_matched", "Matched sampling in cohort studies", {
      note: "A worked example of matched sampling.",
    }));
    db().putSavedSource(savedSource("lib_sleep", "Sleep and memory consolidation", {
      note: "A review of sleep studies.",
    }));
    install(provider(() => ({ format: "gap" })));

    const result = await executePersonalQuery(
      plan(id, "What should I reread?"),
      query({ operation: "reread" }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("saved records you could revisit");
    expect(result.answerReply).toContain("Matched sampling in cohort studies");
    expect(result.answerReply).toContain("A worked example of matched sampling.");
    expect(result.answerReply).toContain("Sleep and memory consolidation");
    expect(result.answerReply).toContain("https://example.org/lib_matched");
    expect(result.answerReply).toContain("[1]");
    expect(result.answerReply).toContain("[2]");
  });

  test("a library with only bare saves gets an explicit reread gap", async () => {
    const id = "t-feedback-reread-bare";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_bare", "A saved source without a note"));
    install(provider(() => ({ format: "gap" })));

    const result = await executePersonalQuery(
      plan(id, "What should I reread?"),
      query({ operation: "reread" }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toBe("I found too little saved evidence to recommend a second look.");
  });
});

describe("partial claims and discovery inputs", () => {
  test("an omitted claim is disclosed while the verified recommendation stays", async () => {
    const id = "t-feedback-partial";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_matched", "Matched sampling in cohort studies", {
      note: "A worked example of matched sampling.",
      doi: "10.5555/matched",
    }));
    const service = provider((request) => {
      const found = candidateWithTitle(request, "Matched sampling in cohort studies");
      expect(found).toBeDefined();
      return {
        reply: [
          `[${found!.id}:recommendation] “Matched sampling in cohort studies” fits the note “A worked example of matched sampling.”`,
          `[${found!.id}:fact] “This sentence is not in any saved record.”`,
        ].join("\n"),
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(id, "Recommend something I should read next."),
      query(),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("Matched sampling in cohort studies");
    expect(result.answerReply).toContain("Some proposed claims were left out because they could not be verified word-for-word against the cited records.");
    expect(result.answerReply).not.toContain("This sentence is not in any saved record.");
  });

  test("a recap compares the requested window with the previous window over all dated records", async () => {
    const id = "t-feedback-window";
    db().putTask(task(id));
    const now = Date.now();
    const insideAt = now - DAY;
    const previousAt = now - 10 * DAY;
    db().putSavedSource(savedSource("lib_inside", "Matched sampling inside window", {
      note: "Matched sampling note inside the window.",
      createdAt: insideAt,
      updatedAt: insideAt,
    }));
    db().putSavedSource(savedSource("lib_previous", "Matched sampling previous window", {
      note: "Matched sampling note in the previous window.",
      createdAt: previousAt,
      updatedAt: previousAt,
    }));
    const service = provider((request) => {
      const found = candidateWithTitle(request, "Matched sampling inside window");
      expect(found).toBeDefined();
      return {
        reply: `[${found!.id}:fact] “Matched sampling inside window” is in the record.`,
        usedIds: [String(found!.id)],
      };
    });
    install(service);

    const result = await executePersonalQuery(
      plan(id, "Recap matched sampling this week."),
      query({
        operation: "list",
        discovery: "recap",
        include: [["matched sampling"]],
        dateWindow: {
          from: new Date(now - 6 * DAY).toISOString().slice(0, 10),
          to: new Date(now).toISOString().slice(0, 10),
        },
      }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    const answerRequest = service.requests.find((request) => request.operation === "answer");
    expect(answerRequest).toBeDefined();
    expect(answerRequest!.text).toContain("Window comparison (counts, not a change of view)");
    expect(answerRequest!.text).toContain("inside 1, previous 1");
    expect(answerRequest!.text).not.toContain("previous-window-empty");
    expect(candidateWithTitle(answerRequest!, "Matched sampling previous window")).toBeUndefined();
    expect(result.answerReply).toContain("Matched sampling inside window");
    expect(result.answerReply).not.toContain("Matched sampling previous window");
  });

  test("a window comparison counts previous records beyond the current fact budget", () => {
    const insideA = evidence({ id: "note:inside-a", text: "Inside record one.", at: NOW - DAY });
    const insideB = evidence({ id: "note:inside-b", text: "Inside record two.", at: NOW - 2 * DAY });
    const previous = evidence({ id: "note:previous", text: "Previous record.", at: NOW - 10 * DAY });
    const view = buildPersonalInsights({
      mode: "recap",
      language: "en",
      now: NOW,
      evidence: [insideA, insideB, previous],
      window: { from: NOW - 7 * DAY, to: NOW },
      limits: { facts: 2 },
    });

    expect(view.facts.map((fact) => fact.id)).toEqual(["note:inside-a", "note:inside-b"]);
    expect(view.changes).toHaveLength(1);
    expect(view.changes[0]?.inside).toBe(2);
    expect(view.changes[0]?.previous).toBe(1);
    expect(view.changes[0]?.previousFactIds).toEqual(["note:previous"]);
    expect(view.gaps.map((gap) => gap.kind)).not.toContain("previous-window-empty");
  });

  test("caller-established resolutions close an open question; without one it stays open", () => {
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
      id: "note:decision",
      text: "We decided to use stratified sampling for the follow-up.",
      at: NOW - DAY,
      ref: "decision",
    });
    const unresolved = buildPersonalInsights({ mode: "open-questions", language: "en", now: NOW, evidence: [question, answer] });
    expect(unresolved.openQuestions.map((fact) => fact.id)).toEqual(["message:17"]);

    const resolved = buildPersonalInsights({
      mode: "open-questions",
      language: "en",
      now: NOW,
      evidence: [question, answer],
      resolutions: [{ questionId: "message:17", resolvedBy: "note:decision" }],
    });
    expect(resolved.openQuestions).toHaveLength(0);
    expect(resolved.resolvedQuestions).toHaveLength(1);
    expect(resolved.resolvedQuestions[0]?.question.id).toBe("message:17");
    expect(resolved.resolvedQuestions[0]?.resolvedBy.id).toBe("note:decision");
    expect(resolved.brief.text).toContain("Resolved questions (question → answering record)");
  });
});

// A saved source with a confirmed reading is not offered as a next read.
describe("confirmed reading is not a next-read candidate", () => {
  test("a confirmed-read item stays out of the recommendation list", () => {
    const candidate = item({
      key: "source:lib_read",
      title: "Matched sampling I already read",
      activities: [activity("confirmed-read", { evidenceId: "message:9", sourceId: "lib_read", row: 9 })],
    });
    const view = buildPersonalInsights({
      mode: "recommendations",
      language: "en",
      now: NOW,
      items: [candidate],
    });
    expect(view.recommendations).toHaveLength(0);
    expect(view.gaps.map((gap) => gap.kind)).toContain("no-recommendation-candidates");
  });
});
