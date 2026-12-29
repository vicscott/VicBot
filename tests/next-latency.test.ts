import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rankPersonalHybrid } from "../src/answer/personal-hybrid";
import type { SnapshotItem } from "../src/answer/types";
import { embedBatch, localEmbedding, sameEmbeddingSpace, type EmbeddingProvider } from "../src/semantic";
import { SemanticService } from "../src/semantics/service";
import {
  RequestBudget,
  currentRequestBudget,
  withRequestBudget,
  type RequestBudgetMetrics,
} from "../src/semantics/request-budget";
import {
  SemanticProviderError,
  type SemanticProvider,
  type SemanticProviderCall,
  type SemanticRequest,
  type SemanticUnderstanding,
} from "../src/semantics/types";
import { Store, useStore } from "../src/store";

const AUTH = { taskId: "t_next_latency", requestId: null, kinds: ["answer"], scope: "standard" as const };

let serial = 0;

function understanding(): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "the synthetic question",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
  };
}

function input(extra: Partial<SemanticRequest> = {}): Omit<SemanticRequest, "operation"> {
  serial += 1;
  return {
    requestId: `next-latency-${serial}`,
    text: "Synthetic question about the record.",
    authorization: AUTH,
    ...extra,
  };
}

interface Recorder extends SemanticProvider {
  calls: SemanticRequest[];
}

function recorder(
  run: (call: SemanticProviderCall) => Promise<{ output: unknown; model?: string | null }> | { output: unknown; model?: string | null },
  repair?: (call: SemanticProviderCall, previous: unknown, problem: string) => Promise<{ output: unknown; model?: string | null }> | { output: unknown; model?: string | null },
): Recorder & { repairCalls: number } {
  const made = {
    id: "next-latency-recorder",
    calls: [] as SemanticRequest[],
    repairCalls: 0,
    async run(call: SemanticProviderCall) {
      made.calls.push(call.request);
      return await run(call);
    },
    ...(repair ? {
      async repair(call: SemanticProviderCall, previous: unknown, problem: string) {
        made.repairCalls += 1;
        return await repair(call, previous, problem);
      },
    } : {}),
  };
  return made;
}

function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let value = start;
  return { now: () => value, advance: (ms: number) => { value += ms; } };
}

let itemSerial = 0;

function item(title: string, overrides: Partial<SnapshotItem> = {}): SnapshotItem {
  const key = overrides.key ?? `next-item-${++itemSerial}`;
  return {
    order: ++itemSerial,
    key,
    title,
    aliases: [],
    venue: null,
    year: null,
    identity: { kind: "title", value: title.toLowerCase(), verified: false },
    relevance: "direct",
    state: "current",
    activities: [],
    scope: "personal:next-latency",
    version: "1",
    objectKind: "research",
    ...overrides,
  };
}

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-next-latency-"));
  const memory = join(process.env.VICBOT_HOME, "memory");
  process.env.VICBOT_MEMORY_DIR = memory;
  useStore(new Store(":memory:"));
  serial = 0;
  itemSerial = 0;
});

describe("decision reuse and failure recovery", () => {
  test("a successful decision is reused only for the same conversation, timeout and authorization", async () => {
    const calls: SemanticRequest[] = [];
    const provider: SemanticProvider = {
      id: "cache-space",
      async run(call) {
        calls.push(call.request);
        return { output: understanding() };
      },
    };
    const service = new SemanticService({ provider, cacheTtlMs: 60_000 });
    const base = input();

    expect((await service.understand(base)).ok).toBeTrue();
    const second = await service.understand(base);
    expect(second.ok).toBeTrue();
    if (second.ok) expect(second.meta.cached).toBeTrue();
    expect(calls).toHaveLength(1);

    await service.understand(input({
      ...base,
      conversation: { taskId: "t_next_latency", views: [{ view: 1, count: 2 }] },
    }));
    await service.understand({ ...base, timeoutMs: 2_000 });
    await service.understand({ ...base, authorization: { ...AUTH, allowedSourceIds: ["lib_1"] } });

    expect(calls).toHaveLength(4);
    const constrained = await service.understand({ ...base, conversationTargets: { codes: [] } });
    expect(constrained.ok).toBeTrue();
    expect(calls).toHaveLength(5);
  });

  test("a budget-expired or transport-cancelled decision is not cached and recovers later", async () => {
    let calls = 0;
    const provider: SemanticProvider = {
      id: "recoverable",
      async run() {
        calls += 1;
        return { output: understanding() };
      },
    };
    const service = new SemanticService({ provider });
    const manual = clock();
    const base = input();

    const expired = await withRequestBudget({ ms: 0, now: manual.now }, () => service.understand(base));
    expect(expired.ok).toBeFalse();
    if (!expired.ok) expect(expired.reason).toBe("budget");
    expect(calls).toBe(0);

    const recovered = await withRequestBudget({ ms: 5_000, now: manual.now }, () => service.understand(base));
    expect(recovered.ok).toBeTrue();
    expect(calls).toBe(1);

    const controller = new AbortController();
    controller.abort();
    const cancelled = await service.understand({ ...base, requestId: `${base.requestId}-cancelled`, signal: controller.signal });
    expect(cancelled.ok).toBeFalse();
    if (!cancelled.ok) expect(cancelled.reason).toBe("cancelled");
    expect(calls).toBe(1);

    const afterCancel = await service.understand({ ...base, requestId: `${base.requestId}-cancelled` });
    expect(afterCancel.ok).toBeTrue();
    expect(calls).toBe(2);
  });

  test("concurrent identical deliveries share one provider call and one repair", async () => {
    let providerCalls = 0;
    let repairs = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const provider: SemanticProvider = {
      id: "single-flight",
      async run() {
        providerCalls += 1;
        await gate;
        return { output: {} };
      },
      async repair() {
        repairs += 1;
        return { output: understanding() };
      },
    };
    const service = new SemanticService({ provider, cacheTtlMs: 0 });
    const one = input();
    const first = service.understand(one);
    const second = service.understand(one);
    release();
    const settled = await Promise.all([first, second]);

    expect(settled.every((result) => result.ok)).toBeTrue();
    expect(providerCalls).toBe(1);
    expect(repairs).toBe(1);
  });

  test("an invalid output gets one repair and never an extra provider attempt", async () => {
    const manual = clock();
    const provider = recorder(
      () => ({ output: {} }),
      () => {
        manual.advance(100);
        return { output: understanding() };
      },
    );
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, async (budget) => {
      const answered = await service.understand(input());
      report = budget.metrics();
      return answered;
    });

    expect(result.ok).toBeTrue();
    expect(provider.calls).toHaveLength(1);
    expect(provider.repairCalls).toBe(1);
    expect(report!.attempts).toBe(1);
    expect(report!.retries).toBe(0);
    expect(report!.repairs).toBe(1);
  });

  test("a retry needs a real recovery slice and the whole call keeps one deadline", async () => {
    const manual = clock();
    const provider = recorder(() => {
      manual.advance(9_200);
      throw new SemanticProviderError("provider-failed", "synthetic offline", true);
    });
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, async (budget) => {
      const answered = await service.understand(input());
      report = budget.metrics();
      return answered;
    });

    expect(result.ok).toBeFalse();
    expect(provider.calls).toHaveLength(1);
    expect(report!.attempts).toBe(1);
    expect(report!.retriesSkipped).toBe(1);
    expect(report!.remainingMs).toBe(800);
  });

  test("one message's cancellation does not cancel another message's work", async () => {
    const controller = new AbortController();
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    const provider: SemanticProvider = {
      id: "isolated-cancellation",
      async run(call) {
        if (!call.request.text.includes("first")) return { output: understanding() };
        firstStarted();
        return await new Promise((_, reject) => {
          call.signal.addEventListener("abort", () => reject(new Error("synthetic abort")), { once: true });
        });
      },
    };
    const service = new SemanticService({ provider, cacheTtlMs: 0 });
    const first = withRequestBudget({ ms: 30_000, signal: controller.signal }, () =>
      service.understand(input({ text: "first synthetic message" })));
    const second = withRequestBudget({ ms: 30_000 }, () =>
      service.understand(input({ text: "second synthetic message" })));

    await started;
    controller.abort();
    const [cancelled, completed] = await Promise.all([first, second]);

    expect(cancelled.ok).toBeFalse();
    if (!cancelled.ok) expect(cancelled.reason).toBe("cancelled");
    expect(completed.ok).toBeTrue();
  });
});

describe("replaceable vector batches and encoding space", () => {
  test("embedBatch sends each query and document once and tags the encoder space", async () => {
    const calls: { purpose: "query" | "document"; texts: readonly string[] }[] = [];
    const provider: EmbeddingProvider = {
      id: "synthetic-space",
      version: "v7",
      dimensions: 2,
      async embed(texts, purpose) {
        calls.push({ purpose, texts });
        return texts.map(() => Float32Array.from([1, 0]));
      },
    };

    const batch = await embedBatch(provider, {
      queries: ["first query", "second query"],
      documents: ["first document", "second document", "third document"],
    });

    expect(calls).toEqual([
      { purpose: "query", texts: ["first query", "second query"] },
      { purpose: "document", texts: ["first document", "second document", "third document"] },
    ]);
    expect(batch.queries).toHaveLength(2);
    expect(batch.documents).toHaveLength(3);
    expect(batch.space).toEqual({ id: "synthetic-space", version: "v7", dimensions: 2 });
    expect(sameEmbeddingSpace(batch.space, { id: "synthetic-space", version: "v8", dimensions: 2 })).toBeFalse();
  });

  test("an aborted batch is rejected before any provider call", async () => {
    let calls = 0;
    const provider: EmbeddingProvider = {
      id: "abort-space",
      version: "v1",
      dimensions: 2,
      async embed(texts) {
        calls += 1;
        return texts.map(() => Float32Array.from([1, 0]));
      },
    };
    const controller = new AbortController();
    controller.abort();

    await expect(embedBatch(provider, {
      queries: ["query"],
      documents: ["document"],
      signal: controller.signal,
    })).rejects.toThrow();
    expect(calls).toBe(0);
  });

  test("the hybrid query uses one query batch and one document batch and reports their version", async () => {
    const first = item("Alpha one", { key: "a" });
    const second = item("Alpha two", { key: "b" });
    const third = item("Alpha three", { key: "c" });
    const calls: { purpose: "query" | "document"; texts: readonly string[] }[] = [];
    const provider: EmbeddingProvider = {
      id: "batch-space",
      version: "v3",
      dimensions: 2,
      async embed(texts, purpose) {
        calls.push({ purpose, texts });
        return texts.map((text) => Float32Array.from(purpose === "query" || text.includes("two") ? [1, 0] : [0, 1]));
      },
    };

    const result = await rankPersonalHybrid([first, second, third], { clues: [["alpha"]] }, {
      provider,
      proposals: { behavior: false, time: false },
    });

    expect(calls.map((call) => call.purpose)).toEqual(["query", "document"]);
    expect(calls[0]!.texts).toHaveLength(1);
    expect(calls[1]!.texts).toHaveLength(3);
    expect(result.items.map((entry) => entry.key)).toEqual(["b", "a", "c"]);
    expect(result.diagnostics.vector.requestedVersion).toBe("v3");
    expect(result.diagnostics.vector.usedVersion).toBe("v3");
    expect(result.diagnostics.vector.fallback).toBeNull();
  });

  test("the default encoder is the local hashed space and makes no replacement call", async () => {
    const first = item("Alpha one", { key: "a" });
    const second = item("Alpha two", { key: "b" });
    const result = await rankPersonalHybrid([first, second], { clues: [["alpha"]] }, {
      proposals: { behavior: false, time: false },
    });

    expect(result.diagnostics.vector.used).toBe("hashed-terms-v1");
    expect(result.diagnostics.vector.usedVersion).toBe(localEmbedding.version ?? null);
    expect(result.diagnostics.vector.fallback).toBeNull();
  });

  test("a bad batch count, dimension or value falls back to local vectors", async () => {
    const first = item("Alpha one", { key: "a" });
    const second = item("Alpha two", { key: "b" });
    const third = item("Alpha three", { key: "c" });
    const query = { clues: [["alpha"]] };
    const options = { proposals: { behavior: false, time: false } as const };
    const local = await rankPersonalHybrid([first, second, third], query, options);

    const cases: { provider: EmbeddingProvider; expected: string }[] = [
      {
        provider: {
          id: "wrong-count",
          dimensions: 2,
          async embed(texts, purpose) {
            return (purpose === "query" ? texts : texts.slice(0, 1)).map(() => Float32Array.from([1, 0]));
          },
        },
        expected: "wrong number of vectors",
      },
      {
        provider: {
          id: "wrong-dimensions",
          dimensions: 2,
          async embed(texts) {
            return texts.map(() => Float32Array.from([1, 0, 0]));
          },
        },
        expected: "wrong dimensions",
      },
      {
        provider: {
          id: "non-finite",
          dimensions: 2,
          async embed(texts) {
            return texts.map(() => Float32Array.from([Number.NaN, 0]));
          },
        },
        expected: "non-finite",
      },
    ];

    for (const { provider, expected } of cases) {
      const degraded = await rankPersonalHybrid([first, second, third], query, { ...options, provider });
      expect(degraded.items.map((entry) => entry.key)).toEqual(local.items.map((entry) => entry.key));
      expect(degraded.diagnostics.vector.used).toBe("hashed-terms-v1");
      expect(degraded.diagnostics.vector.fallback).toContain(expected);
    }
  });

  test("a version change or withdrawal during embedding cannot be ranked back into the result", async () => {
    const changed = item("Alpha changed", { key: "a" });
    const withdrawn = item("Alpha withdrawn", { key: "b" });
    const kept = item("Alpha kept", { key: "c" });
    const provider: EmbeddingProvider = {
      id: "mutating-space",
      version: "v1",
      dimensions: 2,
      async embed(texts, purpose) {
        if (purpose === "document") {
          changed.version = "2";
          withdrawn.state = "withdrawn";
        }
        return texts.map((text) => Float32Array.from(text.includes("changed") ? [1, 0] : [0.5, 0]));
      },
    };

    const result = await rankPersonalHybrid([changed, withdrawn, kept], { clues: [["alpha"]] }, {
      provider,
      proposals: { behavior: false, time: false },
    });

    expect(result.items.map((entry) => entry.key)).toEqual(["c"]);
    expect(result.diagnostics.invalidated).toBe(2);
    expect(result.diagnostics.eligible).toBe(1);
    expect(result.diagnostics.withdrawn).toBe(0);
  });

  test("a proposal that changes a row version while awaiting is discarded", async () => {
    const first = item("Alpha one", { key: "a" });
    const second = item("Alpha two", { key: "b" });
    const result = await rankPersonalHybrid([first, second], { clues: [["alpha"]] }, {
      proposals: {
        graph: async () => {
          first.version = "2";
          return [{ key: first.key }];
        },
        behavior: false,
        time: false,
      },
    });

    expect(result.items.map((entry) => entry.key)).toEqual(["b"]);
    expect(result.diagnostics.invalidated).toBe(1);
    expect(result.diagnostics.proposals.graph.accepted).toBe(1);
  });

  test("cancellation during embedding rejects instead of falling back to local vectors", async () => {
    const first = item("Alpha one", { key: "a" });
    const second = item("Alpha two", { key: "b" });
    const controller = new AbortController();
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    let documentCalls = 0;
    const provider: EmbeddingProvider = {
      id: "abortable-space",
      version: "v1",
      dimensions: 2,
      async embed(texts, purpose, signal) {
        if (purpose === "document") {
          documentCalls += 1;
          return texts.map(() => Float32Array.from([1, 0]));
        }
        started();
        return await new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("synthetic abort")), { once: true });
        });
      },
    };

    const pending = rankPersonalHybrid([first, second], { clues: [["alpha"]] }, {
      provider,
      signal: controller.signal,
      proposals: { behavior: false, time: false },
    });
    await entered;
    controller.abort();

    await expect(pending).rejects.toThrow();
    expect(documentCalls).toBe(0);
  });
});

describe("budget isolation", () => {
  test("a nested budget restores the outer one and both expose the same clock seam", async () => {
    const manual = clock(5_000);
    const outer = await withRequestBudget({ ms: 9_000, now: manual.now }, async (outerBudget) => {
      expect(currentRequestBudget()).toBe(outerBudget);
      await withRequestBudget({ ms: 3_000, now: manual.now }, async (innerBudget) => {
        expect(innerBudget).not.toBe(outerBudget);
        expect(innerBudget.remainingMs()).toBe(3_000);
        manual.advance(1_000);
        expect(innerBudget.remainingMs()).toBe(2_000);
        expect(outerBudget.remainingMs()).toBe(8_000);
      });
      expect(currentRequestBudget()).toBe(outerBudget);
      return outerBudget;
    });

    expect(outer).toBeInstanceOf(RequestBudget);
    expect(currentRequestBudget()).toBeNull();
  });
});
