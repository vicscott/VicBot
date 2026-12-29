import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask } from "../src/context/scope";
import {
  groundPersonalClaims,
  selectGroundedPersonalClaims,
  type PersonalClaimCandidate,
} from "../src/answer/personal-claims";
import { composePersonal } from "../src/answer/personal-compose";
import { collectPersonalEvidence, type PersonalEvidence } from "../src/answer/personal-evidence";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { ReadingActivity, SnapshotItem } from "../src/answer/types";
import { librarySnapshotItem } from "../src/answer/library";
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
import {
  ensureMemory,
  remember,
  runPendingMemoryEffects,
  setInstructions,
} from "../src/wake/memory";

/**
 * Acceptance tests for the claims group.
 *
 * Only synthetic records and a deterministic answer provider are used. The fixtures exercise the
 * contract the personal answer path relies on: one host-assigned numbering, per-record provenance,
 * the person's words kept apart from a paper's or an assistant's, and a partial answer that drops
 * an unverified claim instead of publishing it.
 */

let home = "";
let seq = 0;
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vicbot-claims-accept-${(seq += 1)}-`));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
});

afterEach(() => {
  setSemanticServiceForTest(null);
  if (ORIGINAL_HOME === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = ORIGINAL_HOME;
  if (ORIGINAL_MEMORY === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = ORIGINAL_MEMORY;
  rmSync(home, { recursive: true, force: true });
});

const TITLE_A = "Matched sampling in cohort studies";
const TITLE_B = "Stratified sampling in cohort studies";
const ACTOR: Actor = { device: "claims-accept-device", scope: "full" };

function task(id = "t_claims_accept"): Task {
  const now = Date.now();
  return {
    id,
    title: "Claims acceptance",
    goal: "Exercise personal claims",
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

function understanding(): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "the claim under test",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
  };
}

function plan(id = "t_claims_accept"): SemanticPlan {
  return {
    ownerTaskId: id,
    text: "What is my view on matched sampling?",
    action: "answer",
    targetTaskId: null,
    answerTaskId: id,
    capabilityIds: [],
    language: "en",
    clarification: null,
    reason: "test",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false, knowledgeOnly: true },
    understanding: understanding(),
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

function readingActivity(
  kind: ReadingActivity["kind"],
  actor: ReadingActivity["actor"],
  overrides: Partial<ReadingActivity> = {},
): ReadingActivity {
  return { kind, actor, at: 1, evidenceId: `evidence:${kind}`, coverage: "unknown", ...overrides };
}

function workCandidate(
  id: string,
  title: string,
  options: { texts?: PersonalClaimCandidate["texts"]; activities?: ReadingActivity[] } = {},
): PersonalClaimCandidate {
  const item: SnapshotItem = {
    order: 0,
    key: `source:${title}`,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "title", value: title, verified: false },
    relevance: "direct",
    state: "current",
    activities: options.activities ?? [],
    scope: "personal:local",
    version: "1",
    objectKind: "library",
  };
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

function answerProvider(
  reply: (request: SemanticRequest) => string,
  usedIds: (request: SemanticRequest) => string[],
  onCall?: (request: SemanticRequest) => void,
): SemanticProvider & { calls: SemanticRequest[] } {
  const calls: SemanticRequest[] = [];
  return {
    id: "claims-accept",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      onCall?.(call.request);
      return {
        output: { format: "answer", reply: reply(call.request), usedIds: usedIds(call.request), gaps: [], confident: true },
        model: "claims-accept",
      };
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

function candidateId(request: SemanticRequest, needle: string): string {
  const candidate = (request.candidates ?? []).find((entry) => (entry.text ?? "").includes(needle));
  if (!candidate) throw new Error(`no candidate contains ${needle}`);
  return candidate.id;
}

function source(id: string, overrides: Partial<SavedSource> = {}): SavedSource {
  const row: SavedSource = {
    id,
    url: `https://example.org/${id}`,
    title: TITLE_A,
    note: "",
    tags: [],
    origin: "manual",
    originDetail: null,
    taskId: null,
    rootId: null,
    createdAt: 100,
    updatedAt: 100,
    status: "unchecked",
    checkedAt: null,
    httpStatus: null,
    contentType: null,
    bytes: null,
    checkError: null,
    ...overrides,
  };
  db().putSavedSource(row);
  return row;
}

describe("host numbering and partial delivery", () => {
  test("a multi-source claim gets one host number per record, in first-use order", () => {
    const result = groundPersonalClaims({
      reply: [
        `[w2:fact] "${TITLE_B}" is recorded.`,
        `[w1:fact] "${TITLE_A}" is recorded.`,
        `[w1,w2:comparison] "${TITLE_A}" and "${TITLE_B}" describe different samples.`,
        `[w2:fact] "${TITLE_B}" is named again.`,
      ].join("\n"),
      usedIds: ["w1", "w2"],
      candidates: [workCandidate("w1", TITLE_A), workCandidate("w2", TITLE_B)],
    });

    expect(result.complete).toBeTrue();
    expect(result.sources.map((entry) => [entry.number, entry.candidateId])).toEqual([[1, "w2"], [2, "w1"]]);
    expect(result.claims.map((claim) => claim.citations)).toEqual([[1], [2], [2, 1], [1]]);
    expect(result.text).toContain(`different samples. [2] [1]`);
    expect(result.claims[2]?.subjectIds).toEqual(["w1", "w2"]);
    expect(result.claims[2]?.evidenceIds).toHaveLength(2);
  });

  test("dropping a claim after inference renumbers the surviving claims", () => {
    const grounded = groundPersonalClaims({
      reply: [
        `[w1:fact] "${TITLE_A}" is recorded.`,
        `[w2:fact] "${TITLE_B}" is recorded.`,
        `[w1:fact] "${TITLE_A}" is named again.`,
      ].join("\n"),
      usedIds: ["w1", "w2"],
      candidates: [workCandidate("w1", TITLE_A), workCandidate("w2", TITLE_B)],
    });
    const selected = selectGroundedPersonalClaims(
      grounded.claims,
      grounded.sources,
      (claim) => claim.text.includes(TITLE_B) || claim.text.includes("named again"),
    );

    expect(selected.claims.map((claim) => [claim.id, claim.ordinal, claim.citations])).toEqual([
      ["c1", 1, [1]],
      ["c2", 2, [2]],
    ]);
    expect(selected.sources.map((entry) => [entry.number, entry.candidateId])).toEqual([[1, "w2"], [2, "w1"]]);
    expect(selected.text).toContain(`"${TITLE_B}" is recorded. [1]`);
    expect(selected.text).toContain(`"${TITLE_A}" is named again. [2]`);
    expect(selected.dropped.map((claim) => claim.text)).toEqual([`"${TITLE_A}" is recorded.`]);
  });

  test("a provider answer keeps the supported claim and omits the invented one", async () => {
    db().putTask(task());
    setInstructions("I prefer matched sampling for this cohort.");
    const evidence = await collectPersonalEvidence({
      grant: grantForTask(task()),
      allowTask: () => true,
      text: "matched sampling",
      terms: ["matched", "sampling"],
      limit: 12,
    });
    const person = evidence.find((entry) => entry.record === "profile");
    expect(person).toBeDefined();
    const provider = answerProvider(
      () => [
        `[p1:stance] You wrote "I prefer matched sampling".`,
        `[p1:stance] You wrote "I prefer Bayesian sampling".`,
      ].join("\n"),
      (request) => [candidateId(request, "I prefer matched sampling")],
    );
    install(provider);

    const composed = await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [], evidence);
    expect(composed).not.toBeNull();
    expect(composed!.claims).toHaveLength(1);
    expect(composed!.claims?.[0]?.text).toContain("I prefer matched sampling");
    expect(composed!.reply).not.toContain("Bayesian");
    expect(composed!.groundedReply).toBe(`You wrote "I prefer matched sampling". [1]`);
    expect(composed!.complete).toBeFalse();
    expect(composed!.rejectedClaims?.map((entry) => entry.reason).join(" ")).toContain("not in the cited record");
    expect(provider.calls.map((request) => request.operation)).toEqual(["answer"]);
  });
});

describe("provenance and role separation", () => {
  test("a historical question supports only a question claim", () => {
    const question = recordCandidate("p1", "Should we use matched sampling for this cohort?", {
      record: "topic",
      role: "mention",
      question: true,
      verification: "recorded",
    });

    const asked = groundPersonalClaims({
      reply: '[p1:question] You asked "Should we use matched sampling".',
      usedIds: ["p1"],
      candidates: [question],
    });
    expect(asked.complete).toBeTrue();
    expect(asked.claims[0]?.basis).toBe("explicit");
    expect(asked.claims[0]?.personalBasis).toBeTrue();

    const fact = groundPersonalClaims({
      reply: '[p1:fact] "Should we use matched sampling" was your decision.',
      usedIds: ["p1"],
      candidates: [question],
    });
    expect(fact.complete).toBeFalse();
    expect(fact.rejected.map((entry) => entry.reason).join(" ")).toContain("question");

    const recommendation = groundPersonalClaims({
      reply: '[p1:recommendation] "Should we use matched sampling" is recommended.',
      usedIds: ["p1"],
      candidates: [question],
    });
    expect(recommendation.complete).toBeFalse();
    expect(recommendation.rejected.map((entry) => entry.reason).join(" ")).toContain("question");
  });

  test("a historical question is usable as a question, never as the person's opinion", async () => {
    db().putTask(task());
    const question: PersonalEvidence = {
      id: "topic:t:question:0",
      text: "Should we use matched sampling for this cohort?",
      basis: "explicit",
      source: "conversation",
      kind: "question",
      record: "topic",
      author: "user",
      role: "mention",
      question: true,
      verification: "recorded",
    };
    install(answerProvider(
      () => '[p1:question] You asked "Should we use matched sampling".',
      (request) => [candidateId(request, "Should we use matched sampling")],
    ));
    expect(await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [], [question])).toBeNull();

    install(answerProvider(
      () => '[p1:question] You asked "Should we use matched sampling".',
      (request) => [candidateId(request, "Should we use matched sampling")],
    ));
    const listed = await composePersonal(plan(), ACTOR, query({ operation: "list", discovery: "open-questions" }), [], [question]);
    expect(listed).not.toBeNull();
    expect(listed!.claims?.[0]?.relation).toBe("question");
    expect(listed!.claims?.[0]?.personalBasis).toBeTrue();
  });

  test("a save needs the person's own act; an assistant save is not a personal save", () => {
    const userSave = recordCandidate("p1", "Saved source title", {
      activity: "saved",
      saved: true,
      source: "library",
      author: "user",
    });
    expect(groundPersonalClaims({
      reply: '[p1:saved] "Saved source title" is in your library.',
      usedIds: ["p1"],
      candidates: [userSave],
    }).complete).toBeTrue();

    const botSave = recordCandidate("p1", "Saved source title", {
      activity: "saved",
      saved: true,
      source: "library",
      author: "vicbot",
      basis: "derived",
    });
    const result = groundPersonalClaims({
      reply: '[p1:saved] "Saved source title" is in your library.',
      usedIds: ["p1"],
      candidates: [botSave],
    });
    expect(result.complete).toBeFalse();
    expect(result.rejected.map((entry) => entry.reason).join(" ")).toContain("does not contain the saved activity");
  });

  test("the person's note is explicit while the work's own description is only a record", () => {
    const candidate = workCandidate("w1", TITLE_A, {
      texts: [
        { value: TITLE_A, use: "record" },
        { value: "I prefer matched sampling for this cohort.", use: "personal" },
      ],
    });
    const note = groundPersonalClaims({
      reply: '[w1:fact] You noted "I prefer matched sampling".',
      usedIds: ["w1"],
      candidates: [candidate],
    });
    expect(note.complete).toBeTrue();
    expect(note.claims[0]?.basis).toBe("explicit");
    expect(note.claims[0]?.personalBasis).toBeTrue();
    expect(note.claims[0]?.textUses.w1).toEqual(["personal"]);

    const description = groundPersonalClaims({
      reply: `[w1:fact] "${TITLE_A}" is recorded.`,
      usedIds: ["w1"],
      candidates: [candidate],
    });
    expect(description.complete).toBeTrue();
    expect(description.claims[0]?.basis).toBe("record");
    expect(description.claims[0]?.personalBasis).toBeFalse();
  });

  test("an assistant's recommendation is a derived suggestion, never the person's opinion", async () => {
    db().putTask(task());
    const assistant: PersonalEvidence = {
      id: "recommendation:7:0",
      text: "Matched sampling in cohort studies",
      basis: "derived",
      source: "recommendation",
      kind: "recommendation",
      record: "recommendation",
      author: "vicbot",
      verification: "reported",
      activity: "recommended",
      question: false,
      assertive: false,
    };
    install(answerProvider(
      () => '[p1:recommendation] "Matched sampling in cohort studies" was suggested earlier.',
      (request) => [candidateId(request, "Matched sampling in cohort studies")],
    ));
    expect(await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [], [assistant])).toBeNull();

    install(answerProvider(
      () => '[p1:recommendation] "Matched sampling in cohort studies" was suggested earlier.',
      (request) => [candidateId(request, "Matched sampling in cohort studies")],
    ));
    const listed = await composePersonal(plan(), ACTOR, query({ operation: "list" }), [], [assistant]);
    expect(listed).not.toBeNull();
    expect(listed!.claims?.[0]?.basis).toBe("derived");
    expect(listed!.claims?.[0]?.personalBasis).toBeFalse();
    expect(listed!.claims?.[0]?.uncertainty).toContain("inferred");
  });

  test("a shared post's words are the record's, while the person's appended note is personal", async () => {
    db().putTask(task());
    const shared = source("lib_shared", {
      title: "A shared post",
      tags: ["x"],
      originDetail: "Shared X post by @ada",
      note: [
        "Ada (@ada) on X — https://x.example/1",
        "Matched sampling is the only defensible design.",
        "Note from the person: I prefer matched sampling for this cohort.",
      ].join("\n\n"),
    });
    const item = librarySnapshotItem(shared, 0);
    let described: Record<string, unknown> = {};
    install(answerProvider(
      (request) => {
        described = JSON.parse(request.candidates?.[0]?.text ?? "{}") as Record<string, unknown>;
        return '[w1:fact] You noted "I prefer matched sampling".';
      },
      () => ["w1"],
    ));
    const composed = await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [item], []);
    expect(described.note).toBe("I prefer matched sampling for this cohort.");
    expect(described.sourceText).toContain("Matched sampling is the only defensible design.");
    expect(composed).not.toBeNull();
    expect(composed!.claims?.[0]?.basis).toBe("explicit");
    expect(composed!.claims?.[0]?.personalBasis).toBeTrue();
    expect(composed!.claims?.[0]?.textUses.w1).toEqual(["personal"]);

    const postOnly = source("lib_post_only", {
      title: "A shared post",
      tags: ["x"],
      note: "Ada (@ada) on X — https://x.example/2\n\nMatched sampling is the only defensible design.",
    });
    install(answerProvider(
      () => '[w1:fact] You noted "Matched sampling is the only defensible design".',
      () => ["w1"],
    ));
    expect(await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [librarySnapshotItem(postOnly, 0)], [])).toBeNull();
  });

  test("an opinion about a work must quote the person's note, not only the title", async () => {
    db().putTask(task());
    const saved = source("lib_note", { note: "I prefer matched sampling for this cohort." });
    const item = librarySnapshotItem(saved, 0);
    install(answerProvider(
      () => `[w1:fact] "${TITLE_A}" is in your library.`,
      () => ["w1"],
    ));
    expect(await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [item], [])).toBeNull();

    install(answerProvider(
      () => '[w1:fact] You noted "I prefer matched sampling".',
      () => ["w1"],
    ));
    const composed = await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [item], []);
    expect(composed).not.toBeNull();
    expect(composed!.claims?.[0]?.basis).toBe("explicit");
    expect(composed!.claims?.[0]?.personalBasis).toBeTrue();
  });
});

describe("post-inference revalidation", () => {
  test("a note edited while the model writes invalidates only its claim and renumbers the rest", async () => {
    const t = task();
    db().putTask(t);
    setInstructions("I prefer matched sampling for this cohort.");
    remember(t.id, {
      key: "sampling-preference",
      subject: "Sampling preference",
      text: "I prefer stratified sampling for this cohort.",
      scope: "long",
      visibility: "global",
      area: "research",
      origin: "person",
    });
    runPendingMemoryEffects();
    const evidence = await collectPersonalEvidence({
      grant: grantForTask(t),
      allowTask: () => true,
      text: "sampling cohort",
      terms: ["sampling", "cohort"],
      limit: 12,
    });
    expect(evidence.length).toBeGreaterThanOrEqual(2);
    let noteId = "";
    let profileId = "";
    const provider = answerProvider(
      (request) => {
        noteId = candidateId(request, "I prefer stratified sampling");
        profileId = candidateId(request, "I prefer matched sampling");
        // The model is still running when the note changes. The answer quotes the version it was
        // shown; the host must not publish that claim after it is stale.
        remember(t.id, {
          key: "sampling-preference",
          subject: "Sampling preference",
          text: "I now prefer matched sampling for this cohort.",
          scope: "long",
          visibility: "global",
          area: "research",
          origin: "person",
        });
        runPendingMemoryEffects();
        return [
          `[${noteId}:fact] You wrote "I prefer stratified sampling".`,
          `[${profileId}:stance] You wrote "I prefer matched sampling".`,
        ].join("\n");
      },
      (request) => [
        candidateId(request, "I prefer stratified sampling"),
        candidateId(request, "I prefer matched sampling"),
      ],
    );
    install(provider);

    const composed = await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), [], evidence);
    expect(composed).not.toBeNull();
    expect(composed!.claims).toHaveLength(1);
    expect(composed!.claims?.[0]?.subjectIds).toEqual([profileId]);
    expect(composed!.reply).not.toContain("stratified");
    expect(composed!.groundedReply).toBe(`You wrote "I prefer matched sampling". [1]`);
    expect(composed!.complete).toBeFalse();
    expect(composed!.rejectedClaims?.map((entry) => entry.reason).join(" ")).toContain("changed after the answer");
  });

  test("a saved work edited during the answer leaves no deliverable composition", async () => {
    const t = task();
    db().putTask(t);
    setInstructions("I prefer matched sampling for this cohort.");
    source("lib_changed", { title: TITLE_A, note: "A worked example." });
    install(answerProvider(
      () => `[w1:fact] "${TITLE_A}" is recorded.`,
      () => ["w1"],
      () => {
        const current = db().savedSource("lib_changed")!;
        db().putSavedSource({ ...current, note: "Edited during inference.", updatedAt: Date.now() + 10_000 });
      },
    ));

    const items = db().savedSources(10).map((entry, index) => librarySnapshotItem(entry, index));
    const composed = await composePersonal(plan(), ACTOR, query({ operation: "opinion" }), items, []);
    expect(composed).not.toBeNull();
    expect(composed!.claims).toEqual([]);
    expect(composed!.groundedReply).toBe("");
    expect(composed!.complete).toBeFalse();
    expect(composed!.rejectedClaims?.map((entry) => entry.reason).join(" ")).toContain("changed after the answer");
  });

  test("evidence collection reopens accepted records after an async retriever", async () => {
    const t = task();
    db().putTask(t);
    const saved = source("lib_async", { note: "Matched sampling note." });
    const grant = grantForTask(t);
    const retrievers = [
      { id: "first", retrieve: () => [{ id: "source:lib_async" }] },
      {
        id: "second",
        async retrieve() {
          const current = db().savedSource(saved.id)!;
          db().putSavedSource({ ...current, note: "Changed while another retriever ran.", updatedAt: Date.now() + 10_000 });
          return [];
        },
      },
    ];

    const evidence = await collectPersonalEvidence(
      { grant, allowTask: () => true, text: "matched sampling", terms: ["matched", "sampling"], limit: 10 },
      { retrievers },
    );
    expect(evidence).toEqual([]);
    expect(await collectPersonalEvidence(
      { grant, allowTask: () => true, text: "matched sampling", terms: ["matched", "sampling"], limit: 10 },
      { retrievers: [retrievers[0]!] },
    )).toHaveLength(1);
  });
});
