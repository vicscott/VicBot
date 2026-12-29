import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { Actor, IntakeResult } from "../src/engine/tasks";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";

// The real channel/HTTP entries run over synthetic records in a fresh home. No installed memory,
// external service or live model is reachable.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-next-safe-routing-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-next-safe-routing-memory-"));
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
const { hostAction } = await import("../src/answer/host-actions");
const { hostSay } = await import("../src/engine/host");
const { conversationInputFor } = await import("../src/answer/conversation-context");
const { recordAnswerDelivery } = await import("../src/answer/conversation-state");

const ACTOR: Actor = { device: "app:next-safe-routing", scope: "full" };
const PARALLEL = "next-safe-routing";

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

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "request", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "the requested action",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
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

interface ScriptedProvider extends SemanticProvider {
  calls: SemanticRequest[];
}

function scripted(answer: (request: SemanticRequest) => SemanticUnderstanding): ScriptedProvider {
  const calls: SemanticRequest[] = [];
  return {
    id: "next-safe-routing",
    calls,
    async run(call: SemanticProviderCall) {
      calls.push(call.request);
      if (call.request.operation==='classify' && call.request.labels?.includes('save_only')) return {output:{label:'save_only',confidence:1}};
      if (call.request.operation !== "understand") throw new Error(`unexpected semantic operation ${call.request.operation}`);
      return { output: answer(call.request), model: "scripted" };
    },
  };
}

function install(provider: SemanticProvider): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
}

function conversation(title = "Synthetic conversation", extraMeta: Record<string, string> = {}) {
  return createTask({
    title,
    goal: title,
    route: "explore",
    effort: "quick",
    role: "chat",
    meta: { actorDevice: ACTOR.device, ...extraMeta },
  });
}

describe("standalone corrections in a conversation", () => {
  test("a chat correction confirmation answers without steering a note into the conversation", async () => {
    const context = conversation();
    const prior = hostSay("An earlier synthetic answer.", context.id, "report");
    const provider = scripted(() => understanding({
      relation: "correction",
      intents: [{ kind: "correction", confidence: 0.9 }, { kind: "confirmation", confidence: 0.7 }],
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    }));
    install(provider);

    const result = await applyEventWithSemantics({
      type: "say",
      id: "standalone-correction",
      text: "That correction is right.",
      context: context.id,
    }, ACTOR) as IntakeResult;

    expect(result.note).toBeUndefined();
    expect(result.task?.id).toBeTruthy();
    expect(result.task?.id).not.toBe(context.id);
    expect(result.task?.role).toBe("chat");
    expect(db().notes(context.id)).toHaveLength(0);
    expect(db().threadFor([context.id], 50).map((row) => row.id)).toEqual([prior.id]);
    expect(provider.calls.filter((request) => request.operation === "understand")).toHaveLength(1);
  });

  test("an explicit memory instruction survives the standalone chat correction", async () => {
    const context = conversation();
    install(scripted(() => understanding({
      relation: "correction",
      intents: [{ kind: "correction", confidence: 0.9 }, { kind: "confirmation", confidence: 0.7 }],
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
      memory: { text: "Quant-7 is my field", storageRequest:'Remember', scope: "long", area: "general", visibility: "global" },
    })));

    const result = await intakeMessage("That correction is right. Remember Quant-7 is my field.", {
      context: context.id,
      parallel: PARALLEL,
    }, ACTOR);

    expect(result.note).toBeUndefined();
    expect(result.task?.id).toBeTruthy();
    expect(db().notes(context.id)).toHaveLength(0);
    expect(db().events(result.task!.id).some((entry) => entry.event.kind === "memory" && entry.event.action === "commit")).toBeTrue();
  });

  test("a conversation-only note stays in the targeted task even if a model proposes long-term storage", async () => {
    const context = conversation();
    install(scripted(() => understanding({
      relation: "followup",
      execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
      memory: { text: "Quant-7 is my field", scope: "long", area: "general", visibility: "global" },
    })));

    const result = await intakeMessage("Keep this note for the conversation: Quant-7 is my field.", {
      taskId: context.id,
      parallel: PARALLEL,
    }, ACTOR);

    expect(result.note?.taskId).toBe(context.id);
    expect(db().notes(context.id)).toHaveLength(1);
    expect(db().events(context.id).some((entry) => entry.event.kind === "memory" && entry.event.action === "commit")).toBeFalse();
  });
});

describe("detail selections without a host preview", () => {
  function seedLibrary(): string[] {
    const titles = ["Alpha synthetic record"];
    for (const title of titles) saveSource({ title, note: "A synthetic note.", url: `https://example.org/${encodeURIComponent(title)}`, origin: "manual" });
    return titles;
  }

  async function listThenDetail(intent: "request" | "command") {
    const titles = seedLibrary();
    let call = 0;
    install(scripted(() => {
      call += 1;
      if (call === 1) {
        return understanding({
          relation: "new",
          personalQuery: query({ operation: "list", format: "titles" }),
          informationNeed: "the saved records",
        });
      }
      return understanding({
        relation: "followup",
        intents: [{ kind: intent, confidence: 0.9 }],
        personalQuery: query({
          operation: "detail",
          scope: "previous",
          ordinal: 1,
          hostAction: { kind: "select", ordinal: 1 },
        }),
        informationNeed: "the first displayed record",
      });
    }));

    const listed = await intakeMessage("List my saved records as titles.", { parallel: PARALLEL }, ACTOR);
    expect(listed.answer?.text).toContain(titles[0]!);
    const detail = await intakeMessage("Open the first record.", { parallel: PARALLEL }, ACTOR);

    expect(detail.note).toBeUndefined();
    expect(detail.task).toBeUndefined();
    expect(detail.answer?.text).toContain(titles[0]!);
    expect(detail.answer?.text).not.toContain("Pending confirmation");
    expect(detail.answer?.text).not.toContain("couldn't find an authorized visible result");
  }

  test("a request for the same read-only position falls back to its detail", async () => {
    await listThenDetail("request");
  });

  test("a command for the same read-only position falls back to its detail", async () => {
    await listThenDetail("command");
  });

  test("an available host preview is still delivered as a confirmation", async () => {
    const title = "Synthetic cell atlas";
    const task = createTask({
      title,
      goal: title,
      route: "explore",
      effort: "quick",
      meta: { parallel: PARALLEL, actorDevice: ACTOR.device },
    });
    const url = `https://example.org/next-safe/${task.id}`;
    const source = saveSource({
      url,
      title,
      taskId: task.id,
      articleEvidence: [{ id: "e1", sourceUrl: url, section: "body", text: "The synthetic atlas reports a controlled comparison." }],
    }).item;
    db().patchTask(task.id, { meta: { ...task.meta, articleSourceId: source.id } });

    const shown = hostAction({ kind: "show", subject: title }, { parallel: PARALLEL, context: task.id }, ACTOR);
    expect(shown.snapshot).toBeTruthy();
    const input = conversationInputFor(task.id, ACTOR, { parallel: PARALLEL });
    expect(input).not.toBeNull();
    recordAnswerDelivery(input!, { snapshotId: shown.snapshot!, kind: "library", language: "en", positions: [1] });

    install(scripted(() => understanding({
      relation: "followup",
      personalQuery: query({
        operation: "detail",
        scope: "previous",
        ordinal: 1,
        hostAction: { kind: "select", ordinal: 1 },
      }),
      informationNeed: "the first displayed record",
    })));
    const tasksBefore = db().tasks().length;
    const detail = await intakeMessage("Open the first record.", { parallel: PARALLEL, context: task.id }, ACTOR);

    expect(detail.note).toBeUndefined();
    expect(detail.task).toBeUndefined();
    expect(detail.answer?.text).toContain("Pending confirmation");
    expect(detail.answer?.text).toContain("/confirm ");
    expect(db().tasks()).toHaveLength(tasksBefore);
    expect(db().notes(task.id)).toHaveLength(0);
  });
});
