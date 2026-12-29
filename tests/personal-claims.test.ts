import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groundPersonalClaims, type PersonalClaimCandidate } from "../src/answer/personal-claims";
import { composePersonal, semanticRecall } from "../src/answer/personal-compose";
import type { PersonalEvidence } from "../src/answer/personal-evidence";
import type { PersonalQuery } from "../src/answer/personal-query";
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
import type { Task } from "../src/types";

let home = "";
const ORIGINAL_MEMORY_DIR = process.env.VICBOT_MEMORY_DIR;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vicbot-personal-claims-"));
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
});

afterEach(() => {
  if (ORIGINAL_MEMORY_DIR === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY_DIR;
  setSemanticServiceForTest(null);
  rmSync(home, { recursive: true, force: true });
});

const TITLE_A = "Matched sampling in cohort studies";
const TITLE_B = "Stratified sampling in cohort studies";

function readingActivity(
  kind: ReadingActivity["kind"],
  actor: ReadingActivity["actor"],
  overrides: Partial<ReadingActivity> = {},
): ReadingActivity {
  return {
    kind,
    actor,
    at: 1,
    evidenceId: `evidence:${kind}`,
    coverage: "unknown",
    ...overrides,
  };
}

function workItem(
  title: string,
  activities: ReadingActivity[] = [],
  overrides: Partial<SnapshotItem> = {},
): SnapshotItem {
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
    activities,
    scope: "personal:local",
    version: "1",
    objectKind: "library",
    ...overrides,
  };
}

function workCandidate(
  id: string,
  title: string,
  options: { activities?: ReadingActivity[]; item?: Partial<SnapshotItem>; texts?: PersonalClaimCandidate["texts"] } = {},
): PersonalClaimCandidate {
  const item = workItem(title, options.activities ?? [], options.item);
  return {
    id,
    kind: "work",
    subject: title,
    text: "{}",
    texts: options.texts ?? [{ value: title, use: "record" }],
    item,
  };
}

function recordCandidate(
  id: string,
  text: string,
  overrides: Partial<PersonalEvidence> = {},
): PersonalClaimCandidate {
  const evidence: PersonalEvidence = {
    id,
    text,
    basis: "explicit",
    source: "note",
    author: "user",
    ...overrides,
  };
  return {
    id,
    kind: "record",
    subject: evidence.source,
    text: "{}",
    texts: [{ value: text.slice(0, 850), use: "personal" }],
    evidence,
  };
}

function correctionCandidate(text: string): PersonalClaimCandidate {
  return {
    id: "correction",
    kind: "correction",
    subject: "Correction in this conversation",
    text,
    texts: [{ value: text, use: "personal" }],
  };
}

function ground(reply: string, usedIds: string[], candidates: PersonalClaimCandidate[]) {
  return groundPersonalClaims({ reply, usedIds, candidates });
}

function task(): Task {
  const now = Date.now();
  return {
    id: "t_claims",
    title: "Personal claim test",
    goal: "Test claim grounding",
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
    rootId: "t_claims",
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

function understanding(): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "the personal claim under test",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
  };
}

function plan(overrides: Partial<SemanticPlan> = {}): SemanticPlan {
  return {
    ownerTaskId: "t_claims",
    text: "What do I think about matched sampling?",
    action: "answer",
    targetTaskId: null,
    answerTaskId: null,
    capabilityIds: [],
    language: "en",
    clarification: null,
    reason: "test",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true },
    understanding: understanding(),
    ...overrides,
  };
}

function query(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "opinion",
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

const ACTOR: Actor = { device: "test-device", scope: "full" };

function answerProvider(reply: string, usedIds: string[], onCall?: (request: SemanticRequest) => void): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "claims-test",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      onCall?.(call.request);
      return {
        output: { format: "answer", reply, usedIds, gaps: [], confident: true },
        model: "claims-test",
      };
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

describe("claim-level grounding", () => {
  test("host numbers each claim and reuses one number for the same record", () => {
    const first = `The record "${TITLE_A}" describes matched sampling.`;
    const second = `The record "${TITLE_B}" describes stratified sampling.`;
    const third = `"${TITLE_A}" is named again here.`;
    const result = ground(
      [`[w1:fact] ${first}`, `[w2:fact] ${second}`, `[w1:fact] ${third}`].join("\n"),
      ["w1", "w2"],
      [workCandidate("w1", TITLE_A), workCandidate("w2", TITLE_B)],
    );

    expect(result.complete).toBeTrue();
    expect(result.claims.map((claim) => claim.ordinal)).toEqual([1, 2, 3]);
    expect(result.claims.map((claim) => claim.citations)).toEqual([[1], [2], [1]]);
    expect(result.sources.map((source) => [source.number, source.candidateId])).toEqual([
      [1, "w1"],
      [2, "w2"],
    ]);
    expect(result.text).toContain(`${first} [1]`);
    expect(result.text).toContain(`${second} [2]`);
    expect(result.text).toContain(`${third} [1]`);
    expect(result.claims[0]?.subjectIds).toEqual(["w1"]);
    expect(result.claims[0]?.evidenceIds).toEqual([`source:${TITLE_A}`]);
    expect(result.claims[0]?.basis).toBe("record");
    expect(result.rejected).toEqual([]);
  });

  test("an explicit personal stance requires the person's exact quoted words", () => {
    const source = "I prefer matched sampling for this cohort.";
    const good = ground('[p1:stance] You wrote "I prefer matched sampling".', ["p1"], [recordCandidate("p1", source)]);
    expect(good.complete).toBeTrue();
    expect(good.claims[0]?.quote).toBe("I prefer matched sampling");
    expect(good.claims[0]?.basis).toBe("explicit");

    const paraphrase = ground("[p1:stance] You prefer matched sampling for this cohort.", ["p1"], [recordCandidate("p1", source)]);
    expect(paraphrase.complete).toBeFalse();
    expect(paraphrase.rejected[0]?.reason).toContain("exact quotation");

    const invented = ground('[p1:stance] You wrote "I prefer Bayesian sampling".', ["p1"], [recordCandidate("p1", source)]);
    expect(invented.complete).toBeFalse();
    expect(invented.rejected[0]?.reason).toContain("not in the cited record");

    const chinese = ground("[p1:stance] 你说过“我更喜欢匹配抽样”。", ["p1"], [recordCandidate("p1", "我更喜欢匹配抽样。")]);
    expect(chinese.complete).toBeTrue();
    expect(chinese.claims[0]?.quote).toBe("我更喜欢匹配抽样");
  });

  test("a first-person message is explicit without an assertive marker, while a model conclusion is not", () => {
    const message = recordCandidate("p1", "Use matched sampling for the alpha cohort.", {
      record: "message",
      role: "say",
      assertive: undefined,
    });
    expect(ground('[p1:fact] You said "Use matched sampling for the alpha cohort".', ["p1"], [message]).complete).toBeTrue();

    const derived = recordCandidate("p1", "The assistant concluded matched sampling is needed.", {
      basis: "derived",
      author: "model",
      record: "note",
    });
    const result = ground('[p1:fact] "The assistant concluded matched sampling is needed."', ["p1"], [derived]);
    expect(result.complete).toBeFalse();
    expect(result.rejected[0]?.reason).toContain("explicit record");
  });

  test("a correction needs a verbatim quotation and overrides a plain paraphrase", () => {
    const correction = correctionCandidate("My field is architecture, not medicine.");
    const quoted = ground(
      '[correction:stance] You corrected: "field is architecture, not medicine".',
      ["correction"],
      [correction],
    );
    expect(quoted.complete).toBeTrue();
    expect(quoted.claims[0]?.basis).toBe("explicit");

    const paraphrase = ground('[correction:stance] You said "My field is medicine".', ["correction"], [correction]);
    expect(paraphrase.complete).toBeFalse();

    const legacy = ground("You said your field is architecture.", ["correction"], [correction]);
    expect(legacy.complete).toBeTrue();
    expect(legacy.claims[0]?.quote).toContain("field is architecture");

    const wrong = ground("You said your field is medicine.", ["correction"], [correction]);
    expect(wrong.complete).toBeFalse();
  });
});

describe("activity, role and source relationships", () => {
  test("a save, a bot access and a recommendation never become a reading claim", () => {
    const saved = workCandidate("w1", "Saved only paper", { activities: [readingActivity("saved", "user")] });
    const savedRead = ground('[w1:read] "Saved only paper"', ["w1"], [saved]);
    expect(savedRead.complete).toBeFalse();
    expect(savedRead.rejected[0]?.reason).toContain("confirmed read");

    const botRead = workCandidate("w1", "Bot read paper", { activities: [readingActivity("bot-read", "vicbot")] });
    expect(ground('[w1:read] "Bot read paper"', ["w1"], [botRead]).complete).toBeFalse();

    const recommendation = workCandidate("w1", "Recommended paper", {
      activities: [readingActivity("recommended", "vicbot")],
      item: { relevance: "recommendation" },
    });
    expect(ground('[w1:read] "Recommended paper"', ["w1"], [recommendation]).complete).toBeFalse();
  });

  test("a confirmed read is accepted and keeps its observed basis", () => {
    const read = workCandidate("w1", "Confirmed read paper", {
      activities: [readingActivity("confirmed-read", "user", { coverage: "full", role: "paper" })],
    });
    const result = ground('[w1:read] "Confirmed read paper"', ["w1"], [read]);
    expect(result.complete).toBeTrue();
    expect(result.claims[0]?.relation).toBe("read");
    expect(result.claims[0]?.basis).toBe("observed");
  });

  test("saved evidence can support a save and cannot support another activity", () => {
    const saved = recordCandidate("p1", "Saved source title", { activity: "saved", saved: true, source: "library" });
    expect(ground('[p1:saved] "Saved source title"', ["p1"], [saved]).complete).toBeTrue();
    const wrong = ground('[p1:recommendation] "Saved source title"', ["p1"], [saved]);
    expect(wrong.complete).toBeTrue();
    const discussed = ground('[p1:discussed] "Saved source title"', ["p1"], [saved]);
    expect(discussed.complete).toBeFalse();
  });

  test("a work record cannot establish the person's stance", () => {
    const result = ground(`[w1:stance] "The record says ${TITLE_A}"`, ["w1"], [workCandidate("w1", TITLE_A)]);
    expect(result.complete).toBeFalse();
    expect(result.rejected[0]?.reason).toContain("work record");
  });
});

describe("uncertainty and contradiction", () => {
  test("a disputed record is refused and reported as a contradiction", () => {
    const disputed = recordCandidate("p1", "I prefer matched sampling for this cohort.", { verification: "disputed" });
    const result = ground('[p1:stance] "I prefer matched sampling"', ["p1"], [disputed]);
    expect(result.complete).toBeFalse();
    expect(result.contradictions.join(" ")).toContain("disputed");
  });

  test("an unconfirmed record cannot support a fact, but an inference can support a recommendation", () => {
    const unconfirmed = recordCandidate("p1", "I prefer matched sampling.", { verification: "unconfirmed" });
    const fact = ground('[p1:fact] "I prefer matched sampling"', ["p1"], [unconfirmed]);
    expect(fact.complete).toBeFalse();
    expect(fact.uncertainties.join(" ")).toContain("unconfirmed");

    const inferred = recordCandidate("p1", "The assistant suggested matched sampling.", {
      basis: "derived",
      author: "model",
      verification: "inferred",
    });
    const recommendation = ground('[p1:recommendation] "The assistant suggested matched sampling."', ["p1"], [inferred]);
    expect(recommendation.complete).toBeTrue();
    expect(recommendation.claims[0]?.uncertainty).toContain("inferred");
    expect(recommendation.uncertainties.join(" ")).toContain("inferred");
  });

  test("a partial work is usable with an uncertainty marker; two conflicting identities are not", () => {
    const partial = workCandidate("w1", TITLE_A, { item: { state: "partial" } });
    const one = ground(`[w1:fact] "${TITLE_A}" is recorded.`, ["w1"], [partial]);
    expect(one.complete).toBeTrue();
    expect(one.claims[0]?.uncertainty).toContain("partial-record");

    const left = workCandidate("w1", TITLE_A, {
      item: { year: 2020, identity: { kind: "doi", value: "10.5555/synthetic", verified: true } },
    });
    const right = workCandidate("w2", TITLE_B, {
      item: { year: 2021, identity: { kind: "doi", value: "10.5555/synthetic", verified: true } },
    });
    const conflict = ground(
      `[w1,w2:comparison] "${TITLE_A}" and "${TITLE_B}" are the same paper.`,
      ["w1", "w2"],
      [left, right],
    );
    expect(conflict.complete).toBeFalse();
    expect(conflict.contradictions.join(" ")).toContain("year");
  });
});

describe("adversarial claim shapes", () => {
  test("unknown, unbound and non-offered ids are refused", () => {
    const unknown = ground('[w9:fact] "A title"', ["w9"], [workCandidate("w1", TITLE_A)]);
    expect(unknown.complete).toBeFalse();
    expect(unknown.rejected[0]?.reason).toContain("not offered");

    const extra = ground(`[w1:fact] "${TITLE_A}" is recorded.`, ["w1", "w2"], [
      workCandidate("w1", TITLE_A),
      workCandidate("w2", TITLE_B),
    ]);
    expect(extra.complete).toBeFalse();
    expect(extra.unboundUsedIds).toEqual(["w2"]);

    const notNamed = ground(`[w1:fact] "${TITLE_A}" is recorded.`, ["w2"], [
      workCandidate("w1", TITLE_A),
      workCandidate("w2", TITLE_B),
    ]);
    expect(notNamed.complete).toBeFalse();
    expect(notNamed.rejected.some((entry) => entry.reason.includes("usedIds does not name"))).toBeTrue();
  });

  test("a plain reply with several used ids cannot be bound", () => {
    const result = ground(`${TITLE_A} and ${TITLE_B} are both recorded.`, ["w1", "w2"], [
      workCandidate("w1", TITLE_A),
      workCandidate("w2", TITLE_B),
    ]);
    expect(result.complete).toBeFalse();
    expect(result.rejected[0]?.reason).toContain("plain reply");
  });

  test("malformed relations, extra brackets, links and too many claims are refused", () => {
    const work = workCandidate("w1", TITLE_A);
    expect(ground(`[w1:guess] "${TITLE_A}"`, ["w1"], [work]).complete).toBeFalse();
    const bracket = ground(`[w1:fact] "${TITLE_A}" [1]`, ["w1"], [work]);
    expect(bracket.complete).toBeFalse();
    expect(bracket.claims).toEqual([]);
    const link = ground(`[w1:fact] "${TITLE_A}" https://example.org`, ["w1"], [work]);
    expect(link.complete).toBeFalse();
    const many = Array.from({ length: 17 }, () => `[w1:fact] "${TITLE_A}"`).join("\n");
    expect(ground(many, ["w1"], [work]).complete).toBeFalse();
    const open = ground(`[w1:fact] "${TITLE_A}`, ["w1"], [work]);
    expect(open.complete).toBeFalse();
    expect(open.rejected[0]?.reason).toContain("not closed");
  });

  test("a prefixed claim cannot omit its exact quotation", () => {
    const result = ground(`[w1:fact] ${TITLE_A} is recorded.`, ["w1"], [workCandidate("w1", TITLE_A)]);
    expect(result.complete).toBeFalse();
    expect(result.rejected[0]?.reason).toContain("exact quotation");
  });
});

describe("composePersonal integration", () => {
  test("one answer call returns host-numbered claims and does not call the model twice", async () => {
    db().putTask(task());
    const evidence: PersonalEvidence = {
      id: "note:preference",
      text: "I prefer matched sampling for this cohort.",
      basis: "explicit",
      source: "note",
      author: "user",
      record: "note",
      assertive: true,
      question: false,
      verification: "confirmed",
    };
    const provider = answerProvider('[p1:stance] You said "I prefer matched sampling".', ["p1"]);
    install(provider);

    const composed = await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [], [evidence]);
    expect(composed).not.toBeNull();
    expect(composed!.claims).toHaveLength(1);
    expect(composed!.claims?.[0]?.citations).toEqual([1]);
    expect(composed!.groundedReply).toContain("[1]");
    expect(composed!.reply).toBe('You said "I prefer matched sampling".');
    expect(composed!.reply).not.toContain("[");
    expect(composed!.records).toEqual([evidence]);
    expect(composed!.complete).toBeTrue();
    expect(provider.calls.map((request) => request.operation)).toEqual(["answer"]);
  });

  test("an unsupported or invented claim makes the whole synthesis unavailable", async () => {
    db().putTask(task());
    const evidence: PersonalEvidence = { id: "note:preference", text: "I prefer matched sampling.", basis: "explicit", source: "note", author: "user" };
    const provider = answerProvider("[p1:fact] You prefer Bayesian methods.", ["p1"]);
    install(provider);
    expect(await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [], [evidence])).toBeNull();
    expect(provider.calls).toHaveLength(1);
  });

  test("a saved work cannot be published as a confirmed read", async () => {
    db().putTask(task());
    const saved = workItem("Saved only paper", [readingActivity("saved", "user")]);
    const provider = answerProvider('[w1:read] "Saved only paper"', ["w1"]);
    install(provider);
    expect(await composePersonal(plan(), ACTOR, query({ operation: "recommend" }), [saved], [])).toBeNull();
  });

  test("a confirmed read is accepted through the same path", async () => {
    db().putTask(task());
    const read = workItem("Confirmed read paper", [readingActivity("confirmed-read", "user", { coverage: "full" })]);
    install(answerProvider('[w1:read] "Confirmed read paper"', ["w1"]));
    const composed = await composePersonal(plan(), ACTOR, query({ operation: "recommend" }), [read], []);
    expect(composed).not.toBeNull();
    expect(composed!.claims?.[0]?.relation).toBe("read");
    expect(composed!.works).toEqual([read]);
  });
});

describe("confirmed-read extraction stays unchanged", () => {
  test("only an exact read quote marks a message as confirmed reading", async () => {
    const t = task();
    db().putTask(t);
    const row = db().addThread({
      author: "person", kind: "say", text: "I finished reading the synthetic paper.",
      taskId: t.id, cardId: null, pointer: null, delivery: "sent",
    });
    const historyItem = workItem("Synthetic paper", [
      readingActivity("saved", "user", { row: row.id, quote: row.text, evidenceId: `message:${row.id}` }),
    ], { key: `message:${row.id}`, objectKind: "message" });
    const pool = [workItem("Synthetic paper")];

    const extraction = (read: string[], quotes: string[], saved: string[] = []): SemanticProvider => ({
      id: "extract-test",
      async run(call: SemanticProviderCall) {
        expect(call.request.operation).toBe("extract");
        return { output: { values: { matching: [], read, readQuotes: quotes, saved, forwarded: [] } }, model: "extract-test" };
      },
    });

    install(extraction(["m0"], [row.text]));
    const exact = await semanticRecall(plan(), ACTOR, query({ operation: "history", activity: "read" }), pool, [historyItem]);
    expect(exact.activities.get(row.id)).toBe("confirmed-read");

    install(extraction(["m0"], ["I might read it later."]));
    const wrong = await semanticRecall(plan(), ACTOR, query({ operation: "history", activity: "read" }), pool, [historyItem]);
    expect(wrong.activities.get(row.id)).toBeUndefined();

    install(extraction(["m0"], [row.text], ["m0"]));
    const conflict = await semanticRecall(plan(), ACTOR, query({ operation: "history", activity: "read" }), pool, [historyItem]);
    expect(conflict.activities.get(row.id)).toBeUndefined();
  });
});
