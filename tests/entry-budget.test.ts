import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversationChannel, conversationContext, conversationInput, conversationInputFor } from "../src/answer/conversation-context";
import { conversationProjection, conversationWindow, recordAnswerDelivery } from "../src/answer/conversation-state";
import { rememberSnapshot } from "../src/answer/store";
import type { AnswerSnapshot, SnapshotItem } from "../src/answer/types";
import { createTask } from "../src/engine/create";
import { saveSource } from "../src/library";
import { personSaid } from "../src/engine/host";
import { intakeMessage, planMessage } from "../src/engine/intake";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import { validateSemanticRequest } from "../src/semantics/validate";
import {
  SemanticProviderError,
  type SemanticProvider,
  type SemanticProviderCall,
  type SemanticRequest,
  type SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import { ensureMemory } from "../src/wake/memory";
import type { Actor } from "../src/engine/tasks";
import { semanticTestService } from "./semantic-stub";

/**
 * The real message entry, not a service unit: the entry owns the deadline, cancellation and the
 * conversation window it hands to `understand`, while the service is injected so no live model runs.
 */

const ACTOR: Actor = { device: "entry-device", scope: "full" };

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-entry-budget-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
  setSemanticServiceForTest(null);
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
  rmSync(home, { force: true, recursive: true });
});

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.95 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "what the person asked",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let value = start;
  return { now: () => value, advance: (ms) => { value += ms; } };
}

function install(provider: SemanticProvider, now?: () => number): void {
  setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0, ...(now ? { now } : {}) }));
}

function liveTasks() {
  return db().tasks().filter((task) => task.status !== "cancelled");
}

function contextTask() {
  const task = createTask({ goal: "A conversation on screen", route: "explore", effort: "quick", meta: { actorDevice: ACTOR.device } });
  ensureMemory();
  return task;
}

function snapshotItem(index: number, title: string): SnapshotItem {
  return {
    order: index,
    key: `doi:10.5555/entry-${index}`,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "doi", value: `10.5555/entry-${index}`, verified: true },
    relevance: "direct",
    state: "current",
    activities: [],
    scope: "",
    version: "1",
    objectKind: "research",
  };
}

function remember(titles: string[], input: NonNullable<ReturnType<typeof conversationInput>>, options: { now?: number; ttlMs?: number } = {}): AnswerSnapshot {
  return rememberSnapshot({
    intent: "library-list",
    language: "en",
    filter: "",
    ordering: "saved",
    grant: input.grant,
    memoryEpoch: input.memoryEpoch,
    total: titles.length,
    matched: titles.length,
    unit: "item",
    items: titles.map((title, index) => snapshotItem(index, title)),
    sourceStatus: [],
    ...options,
  });
}

describe("the message entry budget", () => {
  test("understand, rank and answer spend one shared deadline and the ledger gets safe metrics", async () => {
    const context = contextTask();
    personSaid("队列甲主分析样本量定为 44", context.id);
    const manual = clock(1_000);
    const timeouts: number[] = [];
    const calls: SemanticRequest[] = [];
    const provider: SemanticProvider = {
      id: "entry-budget",
      async run(call: SemanticProviderCall) {
        calls.push(call.request);
        timeouts.push(call.timeoutMs);
        switch (call.request.operation) {
          case "understand":
            manual.advance(2_000);
            return { output: understanding({ entities: [{ text: "样本量", type: "topic" }] }), model: "entry-model" };
          case "rank":
            manual.advance(1_000);
            return { output: { order: (call.request.candidates ?? []).map((candidate) => candidate.id) } };
          case "answer":
            return {
              output: {
                format: "answer",
                reply: "The sample size is 44.",
                usedIds: [(call.request.candidates ?? [])[0]?.id ?? "e1"],
                gaps: [],
                confident: true,
              },
            };
          default:
            throw new Error(`unexpected operation ${call.request.operation}`);
        }
      },
    };
    install(provider, manual.now);

    const result = await intakeMessage("What is the sample size?", {
      context: context.id,
      budgetMs: 10_000,
      budgetNow: manual.now,
    }, ACTOR);

    expect(result.answer?.text).toContain("44");
    expect(calls.map((call) => call.operation)).toEqual(["understand", "rank", "answer"]);
    expect(timeouts).toEqual([10_000, 8_000, 7_000]);

    const decision = db().ledgerRows(context.id, 20).find((row) => row.action === "semantic.decide");
    const budget = decision?.detail.budget as Record<string, unknown>;
    expect(budget.limitMs).toBe(10_000);
    expect(budget.calls).toBe(3);
    expect(budget.attempts).toBe(3);
    expect(budget.operations).toEqual({ understand: 1, rank: 1, answer: 1 });
    const serialized = JSON.stringify(budget);
    expect(serialized).not.toContain("sample size");
    expect(serialized).not.toContain("队列甲");
    expect(serialized).not.toContain("entry-model");
  });

  test("an expired deadline makes no provider call or task write, and the same client id can retry", async () => {
    const context = contextTask();
    const calls: SemanticRequest[] = [];
    const provider: SemanticProvider = {
      id: "expired-entry",
      async run(call) {
        calls.push(call.request);
        return { output: understanding({ intents: [{ kind: "request", confidence: 0.9 }], execution: { ...understanding().execution, chat: false } }), model: "retry-model" };
      },
    };
    setSemanticServiceForTest(new SemanticService({ provider }));

    await expect(intakeMessage("Start a new task for me", {
      context: context.id,
      clientMsgId: "entry-expired-id",
      budgetMs: 0,
    }, ACTOR)).rejects.toMatchObject({ reason: "budget", retryable: true });

    expect(calls).toHaveLength(0);
    const failed = db().ledgerRows(context.id, 20).find((row) => row.action === "semantic.fail");
    expect(failed?.detail.reason).toBe("budget");
    const failedBudget = failed?.detail.budget as Record<string, unknown>;
    expect(failedBudget.expired).toBe(true);
    expect(failedBudget.attempts).toBe(0);
    expect(JSON.stringify(failedBudget)).not.toContain("Start a new task");

    const retried = await intakeMessage("Start a new task for me", {
      context: context.id,
      clientMsgId: "entry-expired-id",
      budgetMs: 10_000,
    }, ACTOR);

    expect(retried.task?.id).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(liveTasks().filter((task) => task.id !== context.id)).toHaveLength(1);
    expect(db().ledgerRows(context.id, 20).filter((row) => row.action === "semantic.decide")).toHaveLength(1);
  });

  test("a failure in the record answer phase is not replayed from the cache on retry", async () => {
    const context = contextTask();
    personSaid("队列甲主分析样本量定为 44", context.id);
    const manual = clock(1_000);
    const calls: SemanticRequest[] = [];
    let expireDuringRank = true;
    const provider: SemanticProvider = {
      id: "record-retry-entry",
      async run(call) {
        calls.push(call.request);
        switch (call.request.operation) {
          case "understand":
            return { output: understanding({ entities: [{ text: "样本量", type: "topic" }] }) };
          case "rank":
            if (expireDuringRank) manual.advance(10_000);
            return { output: { order: (call.request.candidates ?? []).map((candidate) => candidate.id) } };
          case "answer":
            return {
              output: {
                format: "answer",
                reply: "The sample size is 44.",
                usedIds: [(call.request.candidates ?? [])[0]?.id ?? "e1"],
                gaps: [],
                confident: true,
              },
            };
          default:
            throw new Error(`unexpected operation ${call.request.operation}`);
        }
      },
    };
    setSemanticServiceForTest(new SemanticService({ provider, now: manual.now }));

    const options = { context: context.id, clientMsgId: "entry-record-retry", budgetMs: 10_000, budgetNow: manual.now };
    await expect(intakeMessage("What is the sample size?", options, ACTOR)).rejects.toMatchObject({ reason: "budget" });
    expect(calls.map((call) => call.operation)).toEqual(["understand", "rank"]);
    expect(liveTasks().map((task) => task.id)).toEqual([context.id]);

    expireDuringRank = false;
    const retried = await intakeMessage("What is the sample size?", options, ACTOR);

    expect(retried.answer?.text).toContain("44");
    expect(calls.map((call) => call.operation)).toEqual(["understand", "rank", "understand", "rank", "answer"]);
    expect(liveTasks().map((task) => task.id)).toEqual([context.id]);
  });

  test("the HTTP plan entry obeys the same deadline and writes no task itself", async () => {
    const context = contextTask();
    const calls: SemanticRequest[] = [];
    install({
      id: "plan-entry",
      async run(call) {
        calls.push(call.request);
        return { output: understanding() };
      },
    });

    await expect(planMessage("Plan this for me", { context: context.id, budgetMs: 0 }, ACTOR))
      .rejects.toMatchObject({ reason: "budget" });

    expect(calls).toHaveLength(0);
    expect(liveTasks().map((task) => task.id)).toEqual([context.id]);
    expect(db().threadFor([context.id])).toHaveLength(0);
  });

  test("a transport cancellation stops an in-flight decision without a task or message", async () => {
    const context = contextTask();
    const controller = new AbortController();
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const provider: SemanticProvider = {
      id: "cancelled-entry",
      async run(call) {
        started();
        return await new Promise((_, reject) => {
          call.signal.addEventListener("abort", () => reject(new Error("provider saw cancel")), { once: true });
        });
      },
    };
    install(provider);

    const pending = intakeMessage("A message the person stopped", {
      context: context.id,
      budgetMs: 30_000,
      signal: controller.signal,
    }, ACTOR);

    await running;
    controller.abort();
    const error = await pending.then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as { reason?: string }).reason).toBe("cancelled");
    expect((error as { retryable?: boolean }).retryable).toBe(true);
    expect(liveTasks().map((task) => task.id)).toEqual([context.id]);
    const failed = db().ledgerRows(context.id, 20).find((row) => row.action === "semantic.fail");
    expect(failed?.detail.reason).toBe("cancelled");
    expect((failed?.detail.budget as Record<string, unknown>).cancelled).toBe(true);
  });

  test("a transient provider failure is retried once inside the entry budget and starts one task", async () => {
    let attempts = 0;
    const calls: SemanticRequest[] = [];
    const provider: SemanticProvider = {
      id: "retry-entry",
      async run(call) {
        calls.push(call.request);
        attempts += 1;
        if (attempts === 1) throw new SemanticProviderError("provider-failed", "model offline", true);
        return {
          output: understanding({
            intents: [{ kind: "request", confidence: 0.9 }],
            execution: { ...understanding().execution, chat: false },
          }),
          model: "recovered-model",
        };
      },
    };
    install(provider);

    const result = await intakeMessage("Implement a bounded importer", { budgetMs: 10_000 }, ACTOR);

    expect(result.task?.id).toBeTruthy();
    expect(calls).toHaveLength(2);
    expect(liveTasks()).toHaveLength(1);
    expect(db().threadFor([result.task!.id]).filter((row) => row.kind !== "status")).toHaveLength(1);
    const decision = db().ledgerRows(result.task!.id, 20).find((row) => row.action === "semantic.decide");
    const budget = decision?.detail.budget as Record<string, unknown>;
    expect(budget.attempts).toBe(2);
    expect(budget.retries).toBe(1);
    expect(budget.failures).toEqual({});
  });

  test("a completed delivery replays without a second decision or a second budget", async () => {
    const calls: SemanticRequest[] = [];
    const provider: SemanticProvider = {
      id: "replay-entry",
      async run(call) {
        calls.push(call.request);
        return {
          output: understanding({
            intents: [{ kind: "request", confidence: 0.9 }],
            execution: { ...understanding().execution, chat: false },
          }),
        };
      },
    };
    install(provider);

    const first = await intakeMessage("A message with a stable delivery id", { clientMsgId: "entry-replay-id" }, ACTOR);
    const second = await intakeMessage("A message with a stable delivery id", { clientMsgId: "entry-replay-id" }, ACTOR);

    expect(first.task?.id).toBeTruthy();
    expect(second.replayed).toBeTrue();
    expect(second.task?.id).toBe(first.task?.id);
    expect(calls).toHaveLength(1);
    expect(liveTasks()).toHaveLength(1);
    expect(db().ledgerRows(first.task!.id, 20).filter((row) => row.action === "semantic.decide")).toHaveLength(1);
  });
});

describe("the entry's conversation projection", () => {
  test("understand receives bounded view metadata, never titles, and the window is partitioned", async () => {
    const context = contextTask();
    const input = conversationInput({ context: context.id }, ACTOR);
    expect(input).not.toBeNull();

    const older = remember(["Older title one", "Older title two"], input!);
    recordAnswerDelivery(input!, { snapshotId: older.id, kind: "library", language: "en" });
    const newer = remember(["Newer title"], input!);
    recordAnswerDelivery(input!, { snapshotId: newer.id, kind: "library", language: "en" });

    let captured: SemanticRequest | null = null;
    const provider: SemanticProvider = {
      id: "context-entry",
      async run(call) {
        if (call.request.operation !== "understand") throw new Error(`unexpected operation ${call.request.operation}`);
        captured = call.request;
        const current = call.request.candidates?.find((candidate) => candidate.title?.startsWith("current conversation: "));
        return {
          output: understanding({
            relation: "followup",
            references: [{ text: "the newer answer", targetId: current?.id ?? context.id }],
            informationNeed: "expand the answer the person is looking at",
          }),
        };
      },
    };
    install(provider);

    await intakeMessage("The newer one", { context: context.id, budgetMs: 10_000 }, ACTOR);

    expect(captured).not.toBeNull();
    expect(validateSemanticRequest(captured!)).toBeNull();
    expect(captured!.conversation).toEqual({
      taskId: context.id,
      views: [
        { view: 1, count: 1, focus: 1, subject: "library-list" },
        { view: 2, count: 2, focus: null, subject: "library-list" },
      ],
    });
    const serialized = JSON.stringify(captured!.conversation);
    expect(serialized).not.toContain("Older title");
    expect(serialized).not.toContain("Newer title");

    expect(conversationContext(input!)).toEqual(captured!.conversation);
    expect(conversationProjection(input!).topics).toHaveLength(2);

    const other = conversationInput({ context: context.id }, { device: "another-device", scope: "full" });
    expect(other).not.toBeNull();
    expect(conversationWindow(other!).key).not.toBe(conversationWindow(input!).key);
    expect(conversationProjection(other!).topics).toEqual([]);
    expect(conversationInput({ context: context.id, fresh: true }, ACTOR)).toBeNull();
    expect(conversationInput({ taskId: context.id, fresh: true }, ACTOR)).not.toBeNull();
    expect(conversationInput({ context: context.id }, { device: "telegram:customer", scope: "standard" })).toBeNull();
    expect(conversationInput({ context: context.id }, { device: ACTOR.device, scope: "notify" })).toBeNull();
  });

  test("a fresh conversation suppresses the prior window even when its pointer is still present", async () => {
    const context = contextTask();
    const input = conversationInput({ context: context.id }, ACTOR)!;
    const answer = remember(["A previous answer"], input);
    recordAnswerDelivery(input, { snapshotId: answer.id, kind: "library", language: "en" });

    let captured: SemanticRequest | null = null;
    install({
      id: "fresh-entry",
      async run(call) {
        captured = call.request;
        return {
          output: understanding({
            intents: [{ kind: "request", confidence: 0.9 }],
            execution: { ...understanding().execution, chat: false },
          }),
        };
      },
    });

    await intakeMessage("Start something new", { context: context.id, fresh: true, budgetMs: 10_000 }, ACTOR);

    expect(captured).not.toBeNull();
    expect(captured!.conversation).toBeUndefined();
  });

  test("the projection keeps its newest-first slots and stays inside the understand bounds", () => {
    const context = contextTask();
    const input = conversationInput({ context: context.id }, ACTOR)!;
    const snapshots = Array.from({ length: 6 }, (_, index) => {
      const snapshot = remember([`Title ${index} A`, `Title ${index} B`], input);
      recordAnswerDelivery(input, { snapshotId: snapshot.id, kind: "library", language: "en" });
      return snapshot;
    });

    const projection = conversationProjection(input);
    expect(projection.topics).toHaveLength(3);
    expect(projection.topics.map((topic) => topic.snapshotId)).toEqual(snapshots.slice(-3).reverse().map((snapshot) => snapshot.id));
    const projected = conversationContext(input)!;
    expect(projected.views).toHaveLength(3);
    expect(projected.views!.map((view) => view.view)).toEqual([1, 2, 3]);
    expect(projected.views!.every((view) => view.count === 2)).toBeTrue();
  });

  test("the first Home answer becomes the next understand window without exposing its records", async () => {
    const title = "Synthetic sleep consolidation record";
    const note = "Synthetic private note about sleep.";
    saveSource({ title, note, url: "https://example.org/sleep-record", doi: "10.5555/sleep-record", origin: "manual" });

    const requests: SemanticRequest[] = [];
    let understands = 0;
    const provider: SemanticProvider = {
      id: "entry-personal-window",
      async run(call) {
        requests.push(call.request);
        if (call.request.operation !== "understand") throw new Error(`unexpected operation ${call.request.operation}`);
        understands += 1;
        if (understands === 1) {
          return {
            output: understanding({
              language: "en",
              capabilityIds: ["knowledge.library.list"],
              personalQuery: {
                operation: "list", scope: "all", combine: "any", include: [], exclude: [],
                activity: "any", kind: "any", ordinal: null, format: "titles",
              },
            }),
            model: "entry-model",
          };
        }
        return {
          output: understanding({
            language: "en",
            relation: "followup",
            capabilityIds: ["knowledge.source"],
            personalQuery: {
              operation: "detail", scope: "previous", view: 1, ordinal: 1, combine: "any",
              include: [], exclude: [], activity: "any", kind: "any",
            },
          }),
          model: "entry-model",
        };
      },
    };
    install(provider);

    const first = await intakeMessage("What have I saved?", {}, ACTOR);
    expect(first.answer?.text).toContain(title);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.conversation).toBeUndefined();
    expect(requests[0]!.candidates?.some((candidate) => candidate.id === "personal-view")).toBeFalse();

    const second = await intakeMessage("What does the first one say?", {}, ACTOR);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.conversation).toEqual({
      views: [{ view: 1, count: 1, focus: 1, subject: "library-list" }],
    });
    const hint = requests[1]!.candidates?.find((candidate) => candidate.id === "personal-view");
    expect(hint).toBeDefined();
    expect(hint!.text).not.toContain(title);
    expect(hint!.text).not.toContain(note);
    expect(second.answer?.text).toContain(title);

    const otherBefore = requests.length;
    const other = await intakeMessage("What does the first one say?", {}, { device: "entry-other", scope: "full" });
    expect(requests).toHaveLength(otherBefore + 1);
    expect(requests[otherBefore]!.conversation).toBeUndefined();
    expect(requests[otherBefore]!.candidates?.some((candidate) => candidate.id === "personal-view")).toBeFalse();
    expect(other.answer?.text).toContain("unavailable");
    expect(other.answer?.text).not.toContain(title);

    const parallel = contextTask();
    const parallelBefore = requests.length;
    const parallelAnswer = await intakeMessage("What does the first one say?", { context: parallel.id, parallel: "client" }, ACTOR);
    expect(requests).toHaveLength(parallelBefore + 1);
    expect(requests[parallelBefore]!.conversation).toBeUndefined();
    expect(requests[parallelBefore]!.candidates?.some((candidate) => candidate.id === "personal-view")).toBeFalse();
    expect(parallelAnswer.answer?.text).toContain("unavailable");
    expect(parallelAnswer.answer?.text).not.toContain(title);

    const freshBefore = requests.length;
    const fresh = await intakeMessage("What does the first one say?", { fresh: true }, ACTOR);
    expect(requests).toHaveLength(freshBefore + 1);
    expect(requests[freshBefore]!.conversation).toBeUndefined();
    expect(requests[freshBefore]!.candidates?.some((candidate) => candidate.id === "personal-view")).toBeFalse();
    expect(fresh.answer?.text).toContain("unavailable");
    expect(fresh.answer?.text).not.toContain(title);
  });

  test("the surface partition hashes the full device and keeps Home separate", () => {
    const context = contextTask();
    const prefix = `shared-device-${"x".repeat(140)}`;
    const first = conversationInput({ context: context.id }, { device: `${prefix}-a`, scope: "full" });
    const second = conversationInput({ context: context.id }, { device: `${prefix}-b`, scope: "full" });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(conversationWindow(first!).key).not.toBe(conversationWindow(second!).key);
    expect(conversationChannel({ device: `${prefix}-a`, scope: "full" }).length).toBeLessThanOrEqual(60);

    const fullScope = conversationInputFor(context.id, ACTOR, {});
    const standardScope = conversationInputFor(context.id, { ...ACTOR, scope: "standard" }, {});
    expect(fullScope).not.toBeNull();
    expect(standardScope).not.toBeNull();
    expect(conversationWindow(fullScope!).key).not.toBe(conversationWindow(standardScope!).key);
    expect(conversationWindow(conversationInputFor(null, ACTOR, {})!).key)
      .not.toBe(conversationWindow(fullScope!).key);
  });

  test("expired and unavailable views keep their slots in the planner projection", () => {
    const context = contextTask();
    const base = conversationInput({ context: context.id }, ACTOR)!;
    const now = Date.now();
    const older = remember(["Older visible"], base);
    recordAnswerDelivery({ ...base, now }, { snapshotId: older.id, kind: "library", language: "en" });
    const newer = remember(["Newer expires"], base, { now, ttlMs: 1_000 });
    recordAnswerDelivery({ ...base, now }, { snapshotId: newer.id, kind: "library", language: "en" });

    const later = { ...base, now: now + 2_000 };
    expect(conversationProjection(later).topics[0]?.unavailable).toBe("expired");
    const projected = conversationContext(later)!;
    expect(projected.views).toEqual([
      { view: 1, count: 0, focus: null },
      { view: 2, count: 1, focus: 1, subject: "library-list" },
    ]);
    expect(JSON.stringify(projected)).not.toContain("Newer expires");
    expect(JSON.stringify(projected)).not.toContain("Older visible");
  });
});
