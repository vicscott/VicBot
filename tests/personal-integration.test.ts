import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForContext } from "../src/context/scope";
import { conversationInputFor } from "../src/answer/conversation-context";
import { executePersonalQuery, personalContext } from "../src/answer/personal-execute";
import { setMemoryEpochSource } from "../src/answer/epoch";
import {
  readConversationState,
  recordTemporaryAnswerPreference,
  type ConversationStateInput,
} from "../src/answer/conversation-state";
import { channelGrant } from "../src/answer/store";
import { bindCorrection, correctionKey } from "../src/answer/personal-correction";
import type { PersonalQuery } from "../src/answer/personal-query";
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
 * The production personal execution path, end to end over one isolated store.
 *
 * These tests do not exercise the semantic planner or any network path. They supply the exact
 * `PersonalQuery` a validated plan would carry, a deterministic `answer`/`extract` provider, and
 * then read the delivered body, the frozen snapshot and the conversation window that the same call
 * wrote. The negative cases matter as much as the positive ones: a clue cannot admit an excluded
 * source, an ordinal cannot cross devices, and a source edited during inference cannot be delivered.
 */

const EPOCH = "integration-epoch-1";
const ORIGINAL_HOME = process.env.VICBOT_HOME;
const ORIGINAL_MEMORY = process.env.VICBOT_MEMORY_DIR;
let home = "";
let seq = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), `vicbot-personal-integration-${(seq += 1)}-`));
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

function task(id = "t-personal"): Task {
  const now = Date.now();
  return {
    id,
    title: "Personal integration",
    goal: "Exercise the personal answer path",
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

function childTask(parent: Task, id: string): Task {
  return { ...task(id), title: "Child conversation", rootId: parent.id, parentId: parent.id, depth: 1 };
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

function understanding(): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 1 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "the personal question under test",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
  };
}

function plan(id: string, text: string, overrides: Partial<SemanticPlan> = {}): SemanticPlan {
  return {
    ownerTaskId: id,
    text,
    action: "answer",
    targetTaskId: null,
    answerTaskId: id,
    capabilityIds: ["knowledge.library.list"],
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

const ACTOR = { device: "integration-device", scope: "full" as const };

function stateInput(id: string | null): ConversationStateInput {
  const input = conversationInputFor(id, ACTOR, {});
  if (!input) throw new Error("expected an authorized conversation window");
  return input;
}

function provider(onAnswer: (request: SemanticRequest) => { reply: string; usedIds: string[] }, onExtract?: (request: SemanticRequest) => Record<string, unknown>): SemanticProvider & { requests: SemanticRequest[] } {
  const requests: SemanticRequest[] = [];
  return {
    id: "personal-integration",
    requests,
    async run(call: SemanticProviderCall) {
      requests.push(call.request);
      if (call.request.operation === "extract") {
        const fields = (call.request.fields ?? []).map((field) => field.name);
        return {
          output: { values: onExtract?.(call.request) ?? Object.fromEntries(fields.map((name) => [name, []]) as [string, unknown][]) },
          model: "personal-integration",
        };
      }
      if (call.request.operation === "answer") {
        const answer = onAnswer(call.request);
        return { output: { format: "answer", reply: answer.reply, usedIds: answer.usedIds, gaps: [], confident: true }, model: "personal-integration" };
      }
      throw new Error(`unexpected operation ${call.request.operation}`);
    },
  };
}

function install(service: SemanticProvider & { requests: SemanticRequest[] }): void {
  setSemanticServiceForTest(new SemanticService({ provider: service, cacheTtlMs: 0 }));
}

function sourceItemTitles(request: SemanticRequest): string[] {
  return (request.candidates ?? []).flatMap((candidate) => {
    try {
      const parsed = JSON.parse(candidate.text ?? "{}") as { title?: unknown };
      return typeof parsed.title === "string" ? [parsed.title] : [];
    } catch {
      return [];
    }
  });
}

describe("hybrid clues, hard filters and the date window", () => {
  test("a soft clue reorders matching sources but cannot admit an excluded or undated record", async () => {
    const id = "t-hybrid";
    db().putTask(task(id));
    const today = new Date().toISOString().slice(0, 10);
    const old = Date.now() - 90 * 86_400_000;
    db().putSavedSource(savedSource("lib_sleep", "Sleep and memory consolidation", { note: "General sleep note." }));
    db().putSavedSource(savedSource("lib_insomnia", "Sleep and insomnia", { note: "Insomnia treatment is discussed." }));
    db().putSavedSource(savedSource("lib_excluded", "Sleep and metabolism", { note: "Insomnia is mentioned but metabolism dominates." }));
    db().putSavedSource(savedSource("lib_old", "Sleep archive", {
      note: "Insomnia notes from an old save.",
      createdAt: old,
      updatedAt: old,
    }));
    install(provider(
      () => ({ reply: "", usedIds: [] }),
      (request) => ({ matching: (request.candidates ?? []).map((candidate) => candidate.id) }),
    ));

    const result = await executePersonalQuery(
      plan(id, "Which sleep sources mention insomnia?"),
      query({
        operation: "list",
        include: [["sleep"]],
        exclude: [["metabolism"]],
        clues: [["insomnia"]],
        dateWindow: { from: today, to: today },
        format: "titles",
      }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("Sleep and insomnia");
    expect(result.answerReply).toContain("Sleep and memory consolidation");
    expect(result.answerReply!.indexOf("Sleep and insomnia")).toBeLessThan(result.answerReply!.indexOf("Sleep and memory consolidation"));
    expect(result.answerReply).not.toContain("Sleep and metabolism");
    expect(result.answerReply).not.toContain("Sleep archive");
  });

  test("history ranks a cited depression study above related genetics and preserves the full commentary URL", async () => {
    const id = "t-subject";
    db().putTask(task(id));
    const url = "https://mp.weixin.qq.com/s?__biz=abc&mid=123456789&idx=1&sn=" + "a".repeat(100);
    db().putSavedSource(savedSource("lib_study", "青春期抑郁的遗传地图", { url, articleUrl: url,
      articleEvidence: [{ id: "lead", section: "body", sourceUrl: url,
        text: "参考文献：Example, A. et al. (2026). A genome study of adolescent-onset depression. Example Genetics. 10.1234/testing" }] }));
    db().putSavedSource(savedSource("lib_other", "Studies of psychiatric risk", { doi: "10.1234/example" }));
    install(provider(() => { throw Error("unexpected synthesis"); }));
    const result = await executePersonalQuery(plan(id, "Have I read any psychiatry papers?"),
      query({ operation: "history", activity: "read", kind: "paper", include: [["psychiatry"]] }), { taskId: id }, ACTOR);
    const body = result.answerReply ?? "";
    expect(body).toContain("[1] Example, A.");
    expect(body).toContain("[2] Studies of psychiatric risk");
    expect(body).toContain(`[WeChat commentary](${url})`);
    expect(body).toContain("can't confirm");
    expect(body).not.toContain("WeChat article:");
    expect(body).not.toContain("commentary · commentary");
  });

  test("a requested paper kind is enforced before semantic recall can offer a candidate", async () => {
    const id = "t-kind";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_url", "Sleep and memory", { note: "A saved web page." }));
    const service = provider(() => ({ reply: "", usedIds: [] }));
    install(service);

    const result = await executePersonalQuery(
      plan(id, "Which papers about sleep do I have?"),
      query({ operation: "list", include: [["sleep"]], kind: "paper" }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).not.toContain("Sleep and memory");
    for (const request of service.requests) {
      expect(sourceItemTitles(request)).not.toContain("Sleep and memory");
    }
  });
});

describe("grounded synthesis ordering and record-only sources", () => {
  test("mixed claims render claim order, record and work labels, and no second numbering", async () => {
    const id = "t-mixed";
    db().putTask(task(id));
    setInstructions("I prefer matched sampling for this cohort.");
    db().putSavedSource(savedSource("lib_matched", "Matched sampling in cohort studies", {
      note: "A worked example of matched sampling.",
      doi: "10.5555/matched",
    }));
    const service = provider(() => ({
      reply: [
        '[p1:stance] You wrote "I prefer matched sampling".',
        '[w1:recommendation] "Matched sampling in cohort studies" is a concrete example.',
      ].join("\n"),
      usedIds: ["p1", "w1"],
    }));
    install(service);

    const result = await executePersonalQuery(
      plan(id, "What is my view on matched sampling?"),
      query({ operation: "opinion" }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    const reply = result.answerReply!;
    expect(reply).toContain('You wrote "I prefer matched sampling". [1]');
    expect(reply).toContain('"Matched sampling in cohort studies" is a concrete example. [2]');
    expect(reply).not.toContain("Supporting records");
    expect(reply).not.toContain("(1)");
    const sourceBlock = reply.slice(reply.indexOf("Sources"));
    expect(sourceBlock).toContain("[1] record · profile");
    expect(sourceBlock).toContain("[2] “Matched sampling in cohort studies”");
    expect(sourceBlock.indexOf("[1]")).toBeLessThan(sourceBlock.indexOf("[2]"));
    const answerRequest = service.requests.find((request) => request.operation === "answer");
    expect(answerRequest).toBeDefined();
    expect(sourceItemTitles(answerRequest!)).toContain("Matched sampling in cohort studies");
  });

  test("a live correction is a grounded source and overrides a plain paraphrase", async () => {
    const id = "t-correction";
    db().putTask(task(id));
    setInstructions("I prefer matched sampling for this cohort.");
    const correction = "My field is architecture, not medicine.";
    const row = db().addThread({
      author: "person", kind: "say", text: correction, taskId: id,
      cardId: null, pointer: null, delivery: "sent",
    });
    const key = correctionKey(channelGrant(grantForContext(id, "full"), ACTOR.device, ACTOR.scope), ACTOR, { taskId: id }, id, EPOCH);
    bindCorrection(key, row);
    install(provider(() => ({
      reply: '[correction:stance] You corrected: "architecture, not medicine".',
      usedIds: ["correction"],
    })));

    const result = await executePersonalQuery(
      plan(id, "What is my field?"),
      query({ operation: "profile" }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain('You corrected: "architecture, not medicine". [1]');
    expect(result.answerReply).toContain("[1] Correction in this conversation");
  });

  test("a record-only claim has a real source and passes delivery verification", async () => {
    const id = "t-record-only";
    db().putTask(task(id));
    setInstructions("I prefer matched sampling for this cohort.");
    db().putSavedSource(savedSource("lib_unused", "A different saved work", { note: "Unrelated." }));
    install(provider(() => ({
      reply: '[p1:stance] You wrote "I prefer matched sampling".',
      usedIds: ["p1"],
    })));

    const result = await executePersonalQuery(
      plan(id, "What is my view on matched sampling?"),
      query({ operation: "opinion", include: [["matched sampling"]] }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain('You wrote "I prefer matched sampling". [1]');
    expect(result.answerReply).toContain("Sources");
    expect(result.answerReply).toContain("[1] record · profile");
    expect(result.answerReply).not.toContain("《A different saved work》");
  });
});

describe("discovery, relations and conversation state", () => {
  test("a discovery query passes the bounded insight brief into the one synthesis call", async () => {
    const id = "t-recap";
    db().putTask(task(id));
    setInstructions("I prefer matched sampling for this cohort.");
    db().putSavedSource(savedSource("lib_recap", "Matched sampling in cohort studies", {
      note: "A worked example of matched sampling.",
      doi: "10.5555/recap",
    }));
    const service = provider(() => ({
      reply: '[w1:fact] "Matched sampling in cohort studies" is in the record.',
      usedIds: ["w1"],
    }));
    install(service);

    const result = await executePersonalQuery(
      plan(id, "Recap what I recorded about matched sampling."),
      query({ operation: "list", include: [["matched sampling"]], discovery: "recap" }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    const answerRequest = service.requests.find((request) => request.operation === "answer");
    expect(answerRequest).toBeDefined();
    expect(answerRequest!.text).toContain("Host discovery brief");
    expect(answerRequest!.text).toContain("Personal discovery view");
    expect(answerRequest!.text).toContain("Mode: recap");
    expect(result.answerReply).toContain("“Matched sampling in cohort studies”");
  });

  test("relationRefs selects only the referenced positions of the previous view", async () => {
    const id = "t-relation";
    db().putTask(task(id));
    const now = Date.now();
    db().putSavedSource(savedSource("lib_first", "First sleep record", { doi: "10.5555/first", createdAt: now }));
    db().putSavedSource(savedSource("lib_middle", "Middle sleep record", { doi: "10.5555/middle", createdAt: now - 1_000 }));
    db().putSavedSource(savedSource("lib_last", "Last sleep record", { doi: "10.5555/last", createdAt: now - 2_000 }));
    install(provider(() => ({ reply: "", usedIds: [] })));

    await executePersonalQuery(
      plan(id, "List my sleep records."),
      query({ operation: "list", include: [["sleep"]] }),
      { taskId: id },
      ACTOR,
    );
    const context = personalContext({ taskId: id }, ACTOR);
    expect(context).not.toBeNull();

    const service = provider(() => ({
      reply: [
        '[w1:comparison] "First sleep record" and "Last sleep record" share the sleep subject.',
        '[w2:comparison] "Last sleep record" is the later record.',
      ].join("\n"),
      usedIds: ["w1", "w2"],
    }));
    install(service);
    const result = await executePersonalQuery(
      plan(id, "Compare the first and last sleep records.", { previousPersonalViews: context!.ids }),
      query({ operation: "compare", scope: "previous", view: 1, relationRefs: [{ from: 1, to: 3 }] }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("First sleep record");
    expect(result.answerReply).toContain("Last sleep record");
    expect(result.answerReply).not.toContain("Middle sleep record");
    const answerRequest = service.requests.find((request) => request.operation === "answer");
    const titles = sourceItemTitles(answerRequest!);
    expect(titles).toContain("First sleep record");
    expect(titles).toContain("Last sleep record");
    expect(titles).not.toContain("Middle sleep record");
  });

  test("Home has one window while a child task opens neither its own nor its root's history", async () => {
    const root = task("t-window-root");
    db().putTask(root);
    const child = childTask(root, "t-window-child");
    db().putTask(child);
    db().putSavedSource(savedSource("lib_root_window", "A root conversation record", {
      doi: "10.5555/root-window", note: "Private root note.",
    }));
    db().putSavedSource(savedSource("lib_home_window", "A home record", {
      doi: "10.5555/home-window", note: "Private home note.",
    }));
    install(provider(() => ({ reply: "", usedIds: [] })));

    const rootResult = await executePersonalQuery(
      plan(root.id, "List my root conversation record."),
      query({ operation: "list", include: [["root"]] }),
      { taskId: root.id },
      ACTOR,
    );
    const rootSnapshot = rootResult.answerEvidence?.[0];
    expect(rootSnapshot).toBeTruthy();
    expect(readConversationState(stateInput(root.id)).state.topics[0]?.snapshotId).toBe(rootSnapshot);

    const childResult = await executePersonalQuery(
      plan(child.id, "List my root conversation record."),
      query({ operation: "list", include: [["root"]] }),
      { taskId: child.id },
      ACTOR,
    );
    expect(childResult.answerReply).toBeUndefined();
    expect(conversationInputFor(child.id, ACTOR, {})).toBeNull();
    expect(personalContext({ taskId: child.id }, ACTOR)).toBeNull();
    expect(readConversationState(stateInput(root.id)).state.topics[0]?.snapshotId).toBe(rootSnapshot);

    const homeResult = await executePersonalQuery(
      plan(root.id, "List my home record.", { answerTaskId: null }),
      query({ operation: "list", include: [["home"]] }),
      {},
      ACTOR,
    );
    expect(homeResult.action).toBe("answer");
    const homeSnapshot = homeResult.answerEvidence?.[0];
    expect(homeSnapshot).toBeTruthy();
    expect(readConversationState(stateInput(null)).state.topics[0]?.snapshotId).toBe(homeSnapshot);
    expect(personalContext({}, ACTOR)?.ids[0]).toBe(homeSnapshot);
    expect(readConversationState(stateInput(root.id)).state.topics[0]?.snapshotId).toBe(rootSnapshot);
  });

  test("an unavailable newest view keeps its null slot for the planner", async () => {
    const id = "t-window-unavailable";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_window_alpha", "Alpha visible record", { doi: "10.5555/window-alpha" }));
    db().putSavedSource(savedSource("lib_window_beta", "Beta edited record", { doi: "10.5555/window-beta" }));
    install(provider(() => ({ reply: "", usedIds: [] })));

    const first = await executePersonalQuery(
      plan(id, "List the alpha record."),
      query({ operation: "list", include: [["alpha"]] }),
      { taskId: id },
      ACTOR,
    );
    await executePersonalQuery(
      plan(id, "List the beta record."),
      query({ operation: "list", include: [["beta"]] }),
      { taskId: id },
      ACTOR,
    );
    const beta = db().savedSource("lib_window_beta")!;
    db().putSavedSource({ ...beta, note: "Edited after delivery.", updatedAt: Date.now() + 10_000 });

    const firstSnapshot = first.answerEvidence?.[0];
    expect(firstSnapshot).toBeTruthy();
    const context = personalContext({ taskId: id }, ACTOR);
    expect(context).not.toBeNull();
    expect(context!.ids).toEqual([null, firstSnapshot!]);
    const hint = JSON.parse(context!.hint.text!) as { views: unknown[] };
    expect(hint.views[0]).toBeNull();
    expect(hint.views[1]).toMatchObject({ view: 2, count: 1 });
    expect(context!.hint.text!).not.toContain("Alpha visible record");
    expect(context!.hint.text!).not.toContain("Beta edited record");
  });

  test("focus, an older view and a temporary language preference survive only while the snapshot is valid", async () => {
    const id = "t-conversation";
    db().putTask(task(id));
    const now = Date.now();
    db().putSavedSource(savedSource("lib_alpha", "Alpha sleep record", { doi: "10.5555/alpha", createdAt: now - 2_000 }));
    db().putSavedSource(savedSource("lib_beta", "Beta sleep record", { doi: "10.5555/beta", createdAt: now }));
    install(provider(() => ({ reply: "", usedIds: [] })));

    const first = await executePersonalQuery(
      plan(id, "List my sleep records."),
      query({ operation: "list", include: [["sleep"]] }),
      { taskId: id },
      ACTOR,
    );
    expect(first.action).toBe("answer");

    const opened = await executePersonalQuery(
      plan(id, "Open the first one.", { previousPersonalViews: personalContext({ taskId: id }, ACTOR)!.ids }),
      query({ operation: "detail", scope: "previous", view: 1, ordinal: 1 }),
      { taskId: id },
      ACTOR,
    );
    expect(opened.action).toBe("answer");
    expect(opened.answerReply).toContain("Beta sleep record");
    expect(readConversationState(stateInput(id)).state.focus).toMatchObject({ position: 1 });

    const focused = await executePersonalQuery(
      plan(id, "Tell me about it.", { previousPersonalViews: personalContext({ taskId: id }, ACTOR)!.ids }),
      query({ operation: "detail", scope: "previous", view: 1, ordinal: null }),
      { taskId: id },
      ACTOR,
    );
    expect(focused.action).toBe("answer");
    expect(focused.answerReply).toContain("Beta sleep record");

    // A second answer makes the first list an older topic; view=2 still addresses it.
    await executePersonalQuery(
      plan(id, "List my sleep records again."),
      query({ operation: "list", include: [["sleep"]] }),
      { taskId: id },
      ACTOR,
    );
    const older = await executePersonalQuery(
      plan(id, "Open the second result in the older list.", { previousPersonalViews: personalContext({ taskId: id }, ACTOR)!.ids }),
      query({ operation: "detail", scope: "previous", view: 2, ordinal: 2 }),
      { taskId: id },
      ACTOR,
    );
    expect(older.action).toBe("answer");
    expect(older.answerReply).toContain("Alpha sleep record");

    recordTemporaryAnswerPreference(stateInput(id), { value: { kind: "language", value: "en" } });
    const preferred = await executePersonalQuery(
      plan(id, "列出我的资料。", { language: "zh" }),
      query({ operation: "list" }),
      { taskId: id },
      ACTOR,
    );
    expect(preferred.action).toBe("answer");
    expect(preferred.answerReply).toContain("Your Library");
    expect(preferred.answerReply).not.toContain("资料库");
    expect(readConversationState(stateInput(id)).state.preference).toBeNull();
  });

  test("an unavailable previous view is a safe refusal, not a fallback to a newer list", async () => {
    const id = "t-unavailable";
    db().putTask(task(id));
    install(provider(() => ({ reply: "", usedIds: [] })));

    const result = await executePersonalQuery(
      plan(id, "Open the first one.", { previousPersonalViews: [null] }),
      query({ operation: "detail", scope: "previous", view: 1, ordinal: 1 }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("unavailable");
    expect(result.answerReply).not.toContain("Alpha");
  });
});

describe("revalidation after inference", () => {
  test("a failed revalidation adds no conversation topic after an earlier answer", async () => {
    const id = "t-no-topic";
    db().putTask(task(id));
    db().putSavedSource(savedSource("lib_stable", "Matched sampling in cohort studies", {
      note: "A worked example.", doi: "10.5555/stable",
    }));
    install(provider(() => ({ reply: "", usedIds: [] })));
    await executePersonalQuery(
      plan(id, "List my matched sampling records."),
      query({ operation: "list", include: [["matched sampling"]] }),
      { taskId: id },
      ACTOR,
    );
    const before = readConversationState(stateInput(id));
    expect(before.state.topics).toHaveLength(1);
    const firstSnapshot = before.state.topics[0]!.snapshotId;

    install(provider(() => {
      const current = db().savedSource("lib_stable");
      if (current) db().putSavedSource({ ...current, note: "Edited.", updatedAt: Date.now() + 10_000 });
      return { reply: '[w1:fact] "Matched sampling in cohort studies" is recorded.', usedIds: ["w1"] };
    }));
    const failed = await executePersonalQuery(
      plan(id, "What is my matched sampling record?"),
      query({ operation: "opinion", include: [["matched sampling"]] }),
      { taskId: id },
      ACTOR,
    );
    expect(failed.answerReply).toContain("unavailable");
    const after = readConversationState(stateInput(id));
    expect(after.state.topics).toHaveLength(1);
    expect(after.state.topics[0]!.snapshotId).toBe(firstSnapshot);
  });

  test("a source edited while the model wrote the answer is not delivered", async () => {
    const id = "t-version";
    db().putTask(task(id));
    setInstructions("I prefer matched sampling for this cohort.");
    db().putSavedSource(savedSource("lib_changed", "Matched sampling in cohort studies", {
      note: "A worked example.",
      doi: "10.5555/changed",
    }));
    install(provider(() => {
      const current = db().savedSource("lib_changed");
      if (current) db().putSavedSource({ ...current, note: "Edited during inference.", updatedAt: Date.now() + 10_000 });
      return { reply: '[w1:fact] "Matched sampling in cohort studies" is in the record.', usedIds: ["w1"] };
    }));

    const result = await executePersonalQuery(
      plan(id, "Summarize my matched sampling record."),
      query({ operation: "opinion" }),
      { taskId: id },
      ACTOR,
    );

    expect(result.action).toBe("answer");
    expect(result.answerReply).toContain("unavailable");
    expect(result.answerReply).not.toContain("is in the record");
  });
});
