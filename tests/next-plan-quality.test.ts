import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "../src/engine/tasks";
import type { PersonalQuery } from "../src/answer/personal-query";
import type { SemanticProvider, SemanticProviderCall, SemanticRequest, SemanticUnderstanding } from "../src/semantics/types";

// The planner contract is exercised on a synthetic home and an in-memory store. No real model,
// installed home, memory directory or saved record is touched.
const previousHome = process.env.VICBOT_HOME;
const previousMemory = process.env.VICBOT_MEMORY_DIR;
const home = mkdtempSync(join(tmpdir(), "vicbot-next-plan-quality-home-"));
const memory = mkdtempSync(join(tmpdir(), "vicbot-next-plan-quality-memory-"));
process.env.VICBOT_HOME = home;
process.env.VICBOT_MEMORY_DIR = memory;
process.env.VICBOT_HARNESSES = "null";

const { Store, useStore } = await import("../src/store");
const { seedTemplates } = await import("../src/templates");
const { ensureMemory } = await import("../src/wake/memory");
const { saveSource } = await import("../src/library");
const { intakeMessage } = await import("../src/engine/intake");
const { PiSemanticProvider } = await import("../src/semantics/pi-provider");
const { SemanticService } = await import("../src/semantics/service");
const { setSemanticServiceForTest } = await import("../src/semantics");
const { validateSemanticOutput } = await import("../src/semantics/validate");

const ACTOR: Actor = { device: "app:next-plan-quality", scope: "full" };
const AUTH = { taskId: "t_plan_quality", requestId: null, kinds: ["answer"], scope: "full" as const };
const REQUEST: SemanticRequest = {
  requestId: "req-plan-quality",
  operation: "understand",
  text: "synthetic plan-quality request",
  authorization: AUTH,
};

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
});

afterEach(() => {
  setSemanticServiceForTest(null);
});

/**
 * A provider plan with every field that does not have to be explicit omitted. This is the sparse
 * shape real language planners return when they treat empty arrays and null positions as optional.
 */
function sparseUnderstanding(personalQuery: unknown): Record<string, unknown> {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    relation: "new",
    informationNeed: "which saved record the person means",
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
    personalQuery,
  };
}

function validateQuery(personalQuery: unknown) {
  return validateSemanticOutput(REQUEST, sparseUnderstanding(personalQuery));
}

function acceptedQuery(result: ReturnType<typeof validateQuery>): PersonalQuery {
  expect(result.ok).toBeTrue();
  if (!result.ok) throw new Error(result.detail);
  return (result.value as SemanticUnderstanding).personalQuery!;
}

async function understandPrompt(): Promise<string> {
  const prompts: string[] = [];
  const provider = new PiSemanticProvider(async (call) => {
    prompts.push(call.prompt);
    return { ok: true, text: "{}", reason: null, detail: null, retryable: false, runId: null, model: "test", usage: null };
  });
  await provider.run({ request: REQUEST, signal: new AbortController().signal, timeoutMs: 30_000 });
  return prompts[0] ?? "";
}

describe("a sparse plan keeps its explicit constraints", () => {
  test("omitted neutral fields are filled without widening a multi-concept query", () => {
    const result = validateQuery({
      operation: "list",
      include: [["alpha"], ["beta"]],
      exclude: [["gamma"]],
      activity: "read",
      kind: "review",
    });
    expect(result.ok).toBeTrue();
    if (!result.ok) return;
    const value = result.value as SemanticUnderstanding;
    expect(value.freshness).toBe("none");
    expect(value.entities).toEqual([]);
    expect(value.references).toEqual([]);
    expect(value.capabilityIds).toEqual([]);
    expect(value.needsClarification).toBeFalse();
    expect(value.personalQuery).toEqual({
      operation: "list",
      scope: "all",
      combine: "all",
      include: [["alpha"], ["beta"]],
      exclude: [["gamma"]],
      activity: "read",
      kind: "review",
      ordinal: null,
    });
  });

  test("a wholly sparse personalQuery adds no term, exclusion, activity, kind or position", () => {
    expect(acceptedQuery(validateQuery({ operation: "list" }))).toEqual({
      operation: "list",
      scope: "all",
      combine: "all",
      include: [],
      exclude: [],
      activity: "any",
      kind: "any",
      ordinal: null,
    } satisfies PersonalQuery);
  });

  test("an explicit inclusion still needs its explicit exclusion list", () => {
    const result = validateQuery({ operation: "history", include: [["alpha"]] });
    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.detail).toContain("personalQuery.exclude");
  });

  test("a sparse plan is accepted by the service without a second model repair", async () => {
    let repaired = 0;
    const output = sparseUnderstanding({ operation: "profile", correction: true });
    const provider: SemanticProvider = {
      id: "sparse-plan",
      async run() {
        return { output, model: "sparse" };
      },
      async repair() {
        repaired += 1;
        return { output, model: "sparse" };
      },
    };
    const result = await new SemanticService({ provider, cacheTtlMs: 0 }).understand({
      ...REQUEST,
      requestId: "req-sparse-plan",
    });
    expect(result.ok).toBeTrue();
    expect(repaired).toBe(0);
    if (!result.ok) return;
    expect(result.value.personalQuery).toEqual({
      operation: "profile",
      scope: "all",
      combine: "all",
      include: [],
      exclude: [],
      activity: "any",
      kind: "any",
      ordinal: null,
      correction: true,
    });
  });
});

describe("read-only and previous-view plans stay structured", () => {
  test("a detail plan drops a contradictory select action instead of offering work", () => {
    const detail = acceptedQuery(validateQuery({
      operation: "detail",
      scope: "previous",
      ordinal: 2,
      exclude: [],
      hostAction: { kind: "select", ordinal: 2 },
    }));
    expect(detail.operation).toBe("detail");
    expect(detail.ordinal).toBe(2);
    expect(detail.hostAction).toBeUndefined();

    // The discarded action must not force a new-subject detail onto a previous view.
    const newSubject = acceptedQuery(validateQuery({
      operation: "detail",
      include: [["alpha"]],
      exclude: [],
      hostAction: { kind: "select", ordinal: 1 },
    }));
    expect(newSubject.scope).toBe("all");
    expect(newSubject.hostAction).toBeUndefined();

    const listed = acceptedQuery(validateQuery({
      operation: "list",
      scope: "previous",
      exclude: [],
      hostAction: { kind: "select", ordinal: 1 },
    }));
    expect(listed.hostAction).toEqual({ kind: "select", ordinal: 1 });
  });

  test("a correction keeps the explicit older view and its position for the host to revalidate", () => {
    const corrected = acceptedQuery(validateQuery({
      operation: "detail",
      scope: "previous",
      view: 2,
      ordinal: 1,
      correction: true,
      exclude: [],
    }));
    expect(corrected.view).toBe(2);
    expect(corrected.ordinal).toBe(1);
    expect(corrected.correction).toBeTrue();
  });

  test("a read-only detail with a stray select answers the saved record, not a confirmation", async () => {
    const title = "Synthetic plan quality record";
    saveSource({ title, note: `${title} synthetic note.`, url: "https://example.org/next-plan-quality", origin: "manual" });
    const requests: SemanticRequest[] = [];
    let repairs = 0;
    const provider: SemanticProvider = {
      id: "next-plan-quality",
      async run(call: SemanticProviderCall) {
        requests.push(call.request);
        if (call.request.operation === "understand") {
          return {
            output: {
              language: "en",
              intents: [{ kind: "request", confidence: 0.9 }],
              relation: "new",
              informationNeed: `what the saved record ${title} says`,
              execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
              personalQuery: {
                operation: "detail",
                scope: "all",
                include: [[title]],
                exclude: [],
                hostAction: { kind: "select", ordinal: 1 },
              },
            },
            model: "scripted",
          };
        }
        if (call.request.operation === "extract") return { output: { values: { matching: [] } }, model: "scripted" };
        if (call.request.operation === "answer") {
          const first = call.request.candidates?.[0];
          return {
            output: first
              ? { format: "answer", reply: first.title ?? "answer", usedIds: [first.id], gaps: [], confident: true }
              : { format: "gap", reply: "no evidence", usedIds: [], gaps: ["no evidence"], confident: false },
            model: "scripted",
          };
        }
        throw new Error(`unexpected operation ${call.request.operation}`);
      },
      async repair(_call, previous) {
        repairs += 1;
        return { output: previous, model: "scripted" };
      },
    };
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));

    const result = await intakeMessage(`Tell me about ${title}.`, { parallel: "next-plan-quality" }, ACTOR);

    expect(result.task).toBeUndefined();
    expect(result.answer?.text).toContain(title);
    expect(result.answer?.text).not.toContain("/confirm");
    expect(result.answer?.text).not.toContain("Pending confirmation");
    expect(result.answer?.text).not.toContain("Nothing starts until you confirm");
    expect(requests.filter((request) => request.operation === "understand")).toHaveLength(1);
    expect(repairs).toBe(0);
  });
});

describe("the planner prompt states the semantic separations", () => {
  test("it requires a stable plan shape and neutral defaults for sparse fields", async () => {
    const prompt = await understandPrompt();
    expect(prompt).toContain("Every non-null personalQuery emits operation, scope, combine, include, exclude, activity, kind and ordinal");
    expect(prompt).toContain("A sparse plan is not a wider request");
    expect(prompt).toContain("combine=any for a union of subjects or distinct works to compare");
    expect(prompt).toContain("combine=all only when each individual result must satisfy every included concept");
    expect(prompt).toContain("a correction of the person's own profile does not by itself make the query scope=previous");
    expect(prompt).toContain("Never invent a term, exclusion, filter or position");
  });

  test("a self-described correction, a status question and a read-only detail stay distinct", async () => {
    const prompt = await understandPrompt();
    expect(prompt).toContain("profile with correction=true even when no saved record is named");
    expect(prompt).toContain("A status capability reports the state of a task, connection or workspace, never personal interests");
    expect(prompt).toContain("read-only detail query with no hostAction");
    expect(prompt).toContain("correction=true never moves a position into a different older list");
    expect(prompt).toContain("choose the view whose subject or kind matches");
    expect(prompt).not.toContain("Example:");
  });
});
