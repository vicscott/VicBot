import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArticleUnderstanding } from "../src/types";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { Actor, IntakeResult } from "../src/engine/tasks";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";

// This file runs the real entry points on a synthetic home, an in-memory store and a scripted
// provider. No external service, model or saved install is touched.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-next-profile-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-next-profile-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;
process.env.VICBOT_HARNESSES = "null";

const { Store, db, useStore } = await import("../src/store");
const { seedTemplates } = await import("../src/templates");
const { ensureMemory } = await import("../src/wake/memory");
const { createTask } = await import("../src/engine/create");
const { saveSource } = await import("../src/library");
const { intakeMessage } = await import("../src/engine/intake");
const { applyEventWithSemantics } = await import("../src/server");
const { SemanticService } = await import("../src/semantics/service");
const { setSemanticServiceForTest } = await import("../src/semantics");
const { semanticTestService } = await import("./semantic-stub");

const ACTOR: Actor = { device: "app:next-profile", scope: "full" };
const OTHER: Actor = { device: "app:next-profile-other", scope: "full" };

afterAll(() => {
  if (previousHome === undefined) delete process.env.VICBOT_HOME;
  else process.env.VICBOT_HOME = previousHome;
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
  rmSync(home, { recursive: true, force: true });
  rmSync(memory, { recursive: true, force: true });
});

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  setSemanticServiceForTest(null);
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
});

function query(overrides: Partial<PersonalQuery> = {}): PersonalQuery {
  return {
    operation: "list",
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

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "what the person asked",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    ...overrides,
  };
}

type Script = (request: SemanticRequest) => SemanticUnderstanding;

interface ScriptedProvider extends SemanticProvider {
  requests: SemanticRequest[];
}

function scripted(
  script: Script,
  answer?: (request: SemanticRequest) => { reply: string; usedIds: string[] } | null,
): ScriptedProvider {
  const requests: SemanticRequest[] = [];
  return {
    id: "next-profile",
    requests,
    async run(call: SemanticProviderCall) {
      const request = call.request;
      requests.push(request);
      if (request.operation === "understand") return { output: script(request), model: "next-profile" };
      if (request.operation === "extract") {
        const pool = (request.candidates ?? []).filter((candidate) => candidate.kind === "work");
        return { output: { values: { matching: pool.map((candidate) => candidate.id) } }, model: "next-profile" };
      }
      if (request.operation === "answer") {
        const prepared = answer?.(request);
        if (prepared) {
          return { output: { format: "answer", reply: prepared.reply, usedIds: prepared.usedIds, gaps: [], confident: true }, model: "next-profile" };
        }
        const first = request.candidates?.[0];
        return {
          output: {
            format: first ? "answer" : "gap",
            reply: first ? first.title ?? first.text?.slice(0, 200) ?? "answer" : "no evidence",
            usedIds: first ? [first.id] : [],
            gaps: first ? [] : ["no evidence"],
            confident: false,
          },
          model: "next-profile",
        };
      }
      throw new Error(`unexpected operation ${request.operation}`);
    },
  };
}

function install(provider: ScriptedProvider): ScriptedProvider {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
  return provider;
}

function syntheticUnderstanding(kind: string, url: string): ArticleUnderstanding {
  return {
    status: "complete",
    contentPrimary: kind as NonNullable<ArticleUnderstanding["contentPrimary"]>,
    contentTags: [],
    summary: "Synthetic summary.",
    summaryEvidenceIds: ["e1"],
    entities: [],
    researchQuestion: null,
    researchQuestionEvidenceIds: [],
    conclusions: [],
    methods: [],
    data: [],
    findings: [],
    limitations: [],
    wechatCommentary: [],
    vicbotCommentary: [],
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
    authorEvidenceIds: [],
    language: "en",
    briefText: null,
    briefGeneratedAt: null,
    keywords: [],
    evidenceIds: ["e1"],
    gaps: [],
    generatedAt: Date.now(),
  };
}

function seedSource(title: string, kind: string): void {
  const url = `https://example.org/synthetic/${title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  saveSource({
    title,
    note: `${title} synthetic note.`,
    url,
    origin: "manual",
    articleEvidence: [{ id: "e1", section: "summary", text: `${title} synthetic evidence.`, sourceUrl: url }],
    articleUnderstanding: syntheticUnderstanding(kind, url),
  });
}

function liveTasks() {
  return db().tasks().filter((task) => task.status !== "cancelled" && task.meta.kind !== "semantic-intake");
}

/** A done conversation the model could name when it confuses a record question with a task. */
function doneConversation(title: string) {
  const task = createTask({
    title,
    goal: title,
    route: "explore",
    effort: "quick",
    role: "chat",
    meta: { actorDevice: ACTOR.device },
  });
  db().patchTask(task.id, { status: "done", result: `${title} finished.` });
  return task;
}

function conversationCandidate(request: SemanticRequest, title: string) {
  return (request.candidates ?? []).find((candidate) => candidate.kind === "conversation" && candidate.title?.includes(title));
}

describe("a validated record question keeps its read-only answer", () => {
  test("a saved-record detail is not replaced by a status capability the model also named", async () => {
    const title = "Synthetic field log";
    seedSource(title, "general");
    const provenance = doneConversation(`Synthetic provenance for ${title}`);
    const provider = install(scripted((request) => {
      const conversation = conversationCandidate(request, provenance.title);
      return understanding({
        intents: [{ kind: "request", confidence: 0.9 }],
        personalQuery: query({ operation: "detail", include: [[title]] }),
        capabilityIds: ["task.status"],
        references: conversation ? [{ text: "that conversation", targetId: conversation.id }] : [],
        informationNeed: "what the saved record says",
      });
    }));

    const result = await applyEventWithSemantics(
      { type: "say", id: "detail-not-status", clientMsgId: "detail-not-status", text: `Tell me about ${title}.` },
      ACTOR,
    ) as IntakeResult;

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain(title);
    expect(result.answer?.text).not.toContain("is done");
    expect(result.answer?.text).not.toContain("/confirm");
    expect(liveTasks()).toHaveLength(1);
    expect(provider.requests.some((request) => request.operation === "answer")).toBeFalse();
  });

  test("an explicit status question still runs the status capability", async () => {
    const conversation = doneConversation("Synthetic status conversation");
    const provider = install(scripted((request) => {
      const offered = conversationCandidate(request, conversation.title);
      return understanding({
        intents: [{ kind: "status", confidence: 0.9 }],
        capabilityIds: ["task.status"],
        references: offered ? [{ text: "that conversation", targetId: offered.id }] : [],
        informationNeed: "whether that conversation finished",
      });
    }));

    const result = await intakeMessage("Is that conversation done?", { parallel: "client", context: conversation.id }, ACTOR);

    expect(provider.requests[0]?.operation).toBe("understand");
    expect(result.answer?.text).toContain(`#${conversation.id}`);
    expect(result.answer?.text).toContain("is done");
    expect(result.task).toBeUndefined();
  });

  test("a reference to a capability id is refused instead of becoming a destination", async () => {
    const provider = install(scripted((request) => {
      const capability = (request.candidates ?? []).find((candidate) => candidate.kind === "capability");
      return understanding({
        relation: "followup",
        references: capability ? [{ text: "that", targetId: capability.id }] : [],
      });
    }));

    await expect(intakeMessage("Continue that", { parallel: "client" }, ACTOR)).rejects.toMatchObject({ reason: "invalid-output" });
    expect(provider.requests[0]?.candidates?.some((candidate) => candidate.kind === "capability")).toBeTrue();
    expect(liveTasks()).toHaveLength(0);
  });
});

describe("a conversation correction stays a conversation", () => {
  test("a profile correction is answered in place without a task or a long-term write", async () => {
    seedSource("Untouched synthetic source", "general");
    const provider = install(scripted(() => understanding({
      relation: "correction",
      intents: [{ kind: "correction", confidence: 0.9 }, { kind: "confirmation", confidence: 0.6 }],
      personalQuery: query({ operation: "profile", correction: true }),
      informationNeed: "the person corrects their own field",
    })));

    const result = await applyEventWithSemantics(
      { type: "say", id: "profile-correction", clientMsgId: "profile-correction", text: "Correction: my synthetic field is Quant-7, not the older one." },
      ACTOR,
    ) as IntakeResult;

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("long-term memory");
    expect(provider.requests).toHaveLength(1);
    expect(liveTasks()).toHaveLength(0);
    expect(db().savedSources()).toHaveLength(1);
    expect(db().memoryCandidates()).toHaveLength(0);
  });

  test("a correction with nothing validated to correct asks which record instead of starting work", async () => {
    install(scripted(() => understanding({
      relation: "new",
      intents: [{ kind: "correction", confidence: 0.9 }],
      personalQuery: null,
      informationNeed: "correct an earlier answer",
    })));

    const result = await intakeMessage("Correction: that is not what I meant.", { parallel: "client" }, ACTOR);

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain("Which record");
    expect(liveTasks()).toHaveLength(0);
  });

  test("the correction reaches the same conversation and never another device or conversation", async () => {
    install(scripted(() => understanding({
      relation: "correction",
      intents: [{ kind: "correction", confidence: 0.9 }],
      personalQuery: query({ operation: "profile", correction: true }),
      informationNeed: "the person corrects their own field",
    })));
    const correction = await intakeMessage("Correction: my synthetic field is Quant-7.", { parallel: "client" }, ACTOR);
    expect(correction.task).toBeUndefined();

    const followup = install(scripted(
      () => understanding({
        personalQuery: query({ operation: "profile" }),
        relation: "new",
        informationNeed: "what is known about the person",
      }),
      (request) => {
        const correctionCandidate = (request.candidates ?? []).find((candidate) => candidate.kind === "explicit");
        return correctionCandidate
          ? { reply: `[${correctionCandidate.id}:stance] The person corrected the record.`, usedIds: [correctionCandidate.id] }
          : null;
      },
    ));
    const context = createTask({
      title: "Synthetic project conversation",
      goal: "Synthetic project conversation",
      route: "explore",
      effort: "quick",
      role: "chat",
      meta: { actorDevice: ACTOR.device },
    });
    const before = followup.requests.length;
    await intakeMessage("What is my field?", { parallel: "client" }, ACTOR);
    const sameChannelAnswer = followup.requests.slice(before).find((request) => request.operation === "answer");
    expect(sameChannelAnswer?.candidates?.some((candidate) => candidate.kind === "explicit")).toBeTrue();

    const beforeOther = followup.requests.length;
    await intakeMessage("What is my field?", { parallel: "client" }, OTHER);
    expect(followup.requests.slice(beforeOther).some((request) => request.operation === "answer")).toBeFalse();

    const beforeConversation = followup.requests.length;
    await intakeMessage("What is my field?", { parallel: "client", context: context.id }, ACTOR);
    expect(followup.requests.slice(beforeConversation).some((request) => request.operation === "answer")).toBeFalse();
    expect(db().memoryCandidates()).toHaveLength(0);
    expect(db().savedSources()).toHaveLength(0);
  });
});

describe("topic, material type and relation positions stay structured", () => {
  test("a material-type filter selects the review without a topic term and writes nothing", async () => {
    seedSource("Alpha synthetic review", "review");
    seedSource("Beta synthetic tutorial", "tutorial");
    seedSource("Gamma synthetic record", "general");
    const provider = install(scripted(() => understanding({
      personalQuery: query({ operation: "list", kind: "review", format: "titles" }),
      informationNeed: "the saved reviews only",
    })));

    const result = await intakeMessage("Show the reviews only.", { parallel: "client" }, ACTOR);

    expect(result.answer?.text).toContain("Alpha synthetic review");
    expect(result.answer?.text).not.toContain("Beta synthetic tutorial");
    expect(result.answer?.text).not.toContain("Gamma synthetic record");
    expect(result.answer?.text).not.toContain("Sources");
    expect(provider.requests.filter((request) => request.operation === "understand")).toHaveLength(1);
    expect(liveTasks()).toHaveLength(0);
    expect(db().memoryCandidates()).toHaveLength(0);
  });

  test("validated relation positions select two records from the previous view", async () => {
    seedSource("Alpha synthetic record", "general");
    seedSource("Beta synthetic record", "general");
    seedSource("Gamma synthetic record", "general");
    let turn = 0;
    const provider = install(scripted(() => {
      turn += 1;
      return understanding({
        personalQuery: turn === 1
          ? query({ operation: "list", format: "titles" })
          : query({ operation: "compare", scope: "previous", relationRefs: [{ from: 1, to: 3 }] }),
        intents: [{ kind: "question", confidence: 0.9 }],
        informationNeed: turn === 1 ? "the saved records" : "how the first and third records relate",
      });
    }, (request) => {
      const ids = (request.candidates ?? []).map((candidate) => candidate.id);
      return ids.length >= 2 ? { reply: `[${ids[0]}:comparison,${ids[1]}:comparison] The two synthetic records differ.`, usedIds: ids.slice(0, 2) } : null;
    }));

    const first = await intakeMessage("List my records as titles.", { parallel: "client" }, ACTOR);
    expect(first.answer?.text).toContain("Alpha synthetic record");
    const answerRequests = () => provider.requests.filter((request) => request.operation === "answer").length;
    const answersBefore = answerRequests();

    const second = await intakeMessage("Compare the first and third records.", { parallel: "client" }, ACTOR);

    expect(second.task).toBeUndefined();
    expect(second.answer?.text ?? "").not.toContain("Beta synthetic record");
    const comparison = provider.requests.filter((request) => request.operation === "answer").at(-1);
    expect(answerRequests()).toBeGreaterThan(answersBefore);
    const titles = (comparison?.candidates ?? []).map((candidate) => candidate.title ?? "");
    expect(titles).toContain("Alpha synthetic record");
    expect(titles).toContain("Gamma synthetic record");
    expect(titles).not.toContain("Beta synthetic record");
    expect(liveTasks()).toHaveLength(0);
  });
});
