import { describe, expect, test } from "bun:test";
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

const AUTH = { taskId: "t_budget", requestId: null, kinds: ["answer"], scope: "standard" as const };

let serial = 0;

function request(operation: SemanticRequest["operation"], extra: Partial<SemanticRequest> = {}): SemanticRequest {
  serial += 1;
  return {
    requestId: `req-budget-${serial}`,
    operation,
    text: "What is the sample size?",
    authorization: AUTH,
    ...extra,
  };
}

function understanding(overrides: Partial<SemanticUnderstanding> = {}): SemanticUnderstanding {
  return {
    language: "en",
    intents: [{ kind: "question", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: "the sample size",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: true },
    ...overrides,
  };
}

/** A valid output for the three operations a message actually chains through. */
function validOutput(request: SemanticRequest): unknown {
  switch (request.operation) {
    case "understand":
      return understanding();
    case "extract":
      return { values: Object.fromEntries((request.fields ?? []).map((field) => [field.name, field.type === "string[]" ? ["sample size"] : null])) };
    case "answer":
      return { format: "answer", reply: "The sample size is 44.", usedIds: [request.candidates![0]!.id], gaps: [], confident: true };
    default:
      return {};
  }
}

interface Recorder extends SemanticProvider {
  calls: SemanticRequest[];
  timeouts: number[];
  repairCalls: number;
}

function recorder(
  run: (call: SemanticProviderCall) => Promise<{ output: unknown; model?: string | null }> | { output: unknown; model?: string | null },
  repair?: (call: SemanticProviderCall, previous: unknown, problem: string) => Promise<{ output: unknown; model?: string | null }> | { output: unknown; model?: string | null },
): Recorder {
  const made: Recorder = {
    id: "budget-recorder",
    calls: [],
    timeouts: [],
    repairCalls: 0,
    async run(call) {
      made.calls.push(call.request);
      made.timeouts.push(call.timeoutMs);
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

/** A clock the test moves itself: no wall-clock sleep makes a deadline assertion flaky. */
function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let value = start;
  return {
    now: () => value,
    advance: (ms: number) => { value += ms; },
  };
}

describe("per-message request budget", () => {
  test("caps understand, extract and answer, then refuses a call with no usable slice", async () => {
    const manual = clock();
    const provider = recorder((call) => {
      manual.advance(1_500);
      return { output: validOutput(call.request), model: "budget-model" };
    });
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const refused = await withRequestBudget({ ms: 4_500, now: manual.now }, async (budget) => {
      expect(currentRequestBudget()).toBe(budget);
      expect((await service.understand(request("understand"))).ok).toBeTrue();
      expect((await service.extract(request("extract", { fields: [{ name: "topic", type: "string[]" }] }))).ok).toBeTrue();
      expect((await service.answer(request("answer", { candidates: [{ id: "e1", text: "n=44" }] }))).ok).toBeTrue();
      const last = await service.understand(request("understand"));
      report = budget.metrics();
      return last;
    });

    expect(refused.ok).toBeFalse();
    if (!refused.ok) expect(refused.reason).toBe("budget");
    expect(provider.calls.map((call) => call.operation)).toEqual(["understand", "extract", "answer"]);
    expect(provider.timeouts).toEqual([4_500, 3_000, 1_500]);
    expect(report).not.toBeNull();
    const metrics = report!;
    expect(metrics.calls).toBe(4);
    expect(metrics.attempts).toBe(3);
    expect(metrics.providerMs).toBe(4_500);
    expect(metrics.remainingMs).toBe(0);
    expect(metrics.failures.budget).toBe(1);
    expect(metrics.operations).toEqual({ understand: 2, extract: 1, answer: 1 });
    expect(metrics.localMs).toBe(metrics.serviceMs - metrics.providerMs - metrics.validationMs - metrics.repairMs);
  });

  test("an already expired budget fails before the provider runs", async () => {
    const manual = clock();
    const provider = recorder(() => ({ output: understanding() }));
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 0, now: manual.now }, async (budget) => {
      const decided = await service.understand(request("understand"));
      report = budget.metrics();
      return decided;
    });

    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.reason).toBe("budget");
    expect(provider.calls).toHaveLength(0);
    expect(report!.expired).toBeTrue();
    expect(report!.calls).toBe(1);
    expect(report!.attempts).toBe(0);
    expect(report!.failures.budget).toBe(1);
  });

  test("a short budget still allows one attempt with the time that remains", async () => {
    const manual = clock();
    const provider = recorder(() => ({ output: understanding() }));
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 400, now: manual.now }, async (budget) => {
      const decided = await service.understand(request("understand"));
      report = budget.metrics();
      return decided;
    });

    expect(result.ok).toBeTrue();
    expect(provider.timeouts).toEqual([400]);
    expect(report!.limitMs).toBe(400);
    expect(report!.remainingMs).toBe(400);
  });

  test("the transport signal aborts an in-flight provider as cancelled, not as a provider failure", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const provider: SemanticProvider & { aborted: boolean } = {
      id: "waiting",
      aborted: false,
      async run(call) {
        started();
        return await new Promise((_, reject) => {
          call.signal.addEventListener("abort", () => {
            provider.aborted = true;
            reject(new Error("provider saw abort"));
          }, { once: true });
        });
      },
    };
    const service = new SemanticService({ provider, cacheTtlMs: 0 });
    const pending = withRequestBudget({ ms: 30_000, signal: controller.signal }, async (budget) => {
      const decided = await service.understand(request("understand"));
      return { decided, report: budget.metrics() };
    });

    await running;
    controller.abort();
    const { decided, report } = await pending;
    expect(decided.ok).toBeFalse();
    if (!decided.ok) expect(decided.reason).toBe("cancelled");
    expect(provider.aborted).toBeTrue();
    expect(report.cancelled).toBeTrue();
    expect(report.failures.cancelled).toBe(1);
  });

  test("budget expiry aborts a repair in flight and is reported as budget", async () => {
    let repairing!: () => void;
    const repairStarted = new Promise<void>((resolve) => { repairing = resolve; });
    const manual = clock();
    const provider = recorder(
      () => ({ output: {} }),
      async (call) => {
        repairing();
        return await new Promise((_, reject) => {
          call.signal.addEventListener("abort", () => reject(new Error("repair abort")), { once: true });
        });
      },
    );
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let expire!: () => void;
    let report: RequestBudgetMetrics | null = null;
    const pending = withRequestBudget({ ms: 20_000, now: manual.now }, async (budget) => {
      expire = () => budget.expire();
      const decided = await service.understand(request("understand"));
      report = budget.metrics();
      return decided;
    });

    await repairStarted;
    expire();
    const result = await pending;
    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.reason).toBe("budget");
    expect(provider.calls).toHaveLength(1);
    expect(provider.repairCalls).toBe(1);
    expect(report!.expired).toBeTrue();
    expect(report!.failures.budget).toBe(1);
  });

  test("a repair is skipped when the remaining budget is below the minimum recovery slice", async () => {
    const manual = clock();
    const provider = recorder(
      () => {
        manual.advance(9_500);
        return { output: {} };
      },
      () => ({ output: understanding() }),
    );
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, async (budget) => {
      const decided = await service.understand(request("understand"));
      report = budget.metrics();
      return decided;
    });

    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.reason).toBe("invalid-output");
    expect(provider.calls).toHaveLength(1);
    expect(provider.repairCalls).toBe(0);
    expect(report!.repairsSkipped).toBe(1);
    expect(report!.failures["invalid-output"]).toBe(1);
  });

  test("a transient provider failure gets one bounded retry inside the budget", async () => {
    const manual = clock();
    let attempt = 0;
    const provider = recorder(() => {
      attempt += 1;
      manual.advance(1_000);
      if (attempt === 1) throw new SemanticProviderError("provider-failed", "model offline", true);
      return { output: understanding(), model: "recovered" };
    });
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, async (budget) => {
      const decided = await service.understand(request("understand"));
      report = budget.metrics();
      return decided;
    });

    expect(result.ok).toBeTrue();
    if (result.ok) expect(result.meta.model).toBe("recovered");
    expect(provider.calls).toHaveLength(2);
    expect(report!.attempts).toBe(2);
    expect(report!.retries).toBe(1);
    expect(report!.providerMs).toBe(2_000);
    expect(report!.failures).toEqual({});
  });

  test("the retry bound holds even while the provider keeps failing transiently", async () => {
    const manual = clock();
    const provider = recorder(() => {
      manual.advance(100);
      throw new SemanticProviderError("provider-failed", "still offline", true);
    });
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, async (budget) => {
      const decided = await service.understand(request("understand"));
      report = budget.metrics();
      return decided;
    });

    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.reason).toBe("provider-failed");
    expect(provider.calls).toHaveLength(2);
    expect(report!.attempts).toBe(2);
    expect(report!.retries).toBe(1);
    expect(report!.retriesSkipped).toBe(0);
  });

  test("maxAttempts=1 disables the transient retry", async () => {
    const manual = clock();
    const provider = recorder(() => {
      throw new SemanticProviderError("provider-failed", "offline", true);
    });
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    const result = await withRequestBudget({ ms: 10_000, now: manual.now, maxAttempts: 1 }, () => service.understand(request("understand")));

    expect(result.ok).toBeFalse();
    expect(provider.calls).toHaveLength(1);
  });

  test("a retry is not started when the budget cannot afford one", async () => {
    const manual = clock();
    const provider = recorder(() => {
      manual.advance(9_500);
      throw new SemanticProviderError("provider-failed", "offline", true);
    });
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, async (budget) => {
      const decided = await service.understand(request("understand"));
      report = budget.metrics();
      return decided;
    });

    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.reason).toBe("provider-failed");
    expect(provider.calls).toHaveLength(1);
    expect(report!.retries).toBe(0);
    expect(report!.retriesSkipped).toBe(1);
  });

  test("without a message budget the single-attempt contract is unchanged", async () => {
    const provider = recorder(() => { throw new SemanticProviderError("provider-failed", "offline", true); });
    const service = new SemanticService({ provider, cacheTtlMs: 0 });
    const result = await service.understand(request("understand"));
    expect(result.ok).toBeFalse();
    expect(provider.calls).toHaveLength(1);
  });

  test("a failed operation provider is never replaced by the base provider", async () => {
    const manual = clock();
    const base = recorder(() => ({ output: understanding(), model: "base" }));
    const failing = recorder(() => { throw new SemanticProviderError("provider-failed", "operation provider offline", true); });
    const service = new SemanticService({
      provider: base,
      providers: { understand: failing },
      now: manual.now,
      cacheTtlMs: 0,
    });
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, () => service.understand(request("understand")));

    expect(result.ok).toBeFalse();
    if (!result.ok) expect(result.reason).toBe("provider-failed");
    expect(failing.calls).toHaveLength(2);
    expect(base.calls).toHaveLength(0);
  });

  test("an invalid output is repaired once, not retried as a transient provider failure", async () => {
    const manual = clock();
    const provider = recorder(
      () => ({ output: {} }),
      () => ({ output: understanding(), model: "repaired" }),
    );
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, async (budget) => {
      const decided = await service.understand(request("understand"));
      report = budget.metrics();
      return decided;
    });

    expect(result.ok).toBeTrue();
    expect(provider.calls).toHaveLength(1);
    expect(provider.repairCalls).toBe(1);
    expect(report!.attempts).toBe(1);
    expect(report!.repairs).toBe(1);
    expect(report!.retries).toBe(0);
  });

  test("metrics keep provider, validation, repair and local timings apart", async () => {
    const manual = clock();
    const provider = recorder(
      () => {
        manual.advance(200);
        return { output: {} };
      },
      () => {
        manual.advance(300);
        return { output: understanding() };
      },
    );
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, async (budget) => {
      const decided = await service.understand(request("understand"));
      report = budget.metrics();
      return decided;
    });

    expect(result.ok).toBeTrue();
    expect(report!.providerMs).toBe(200);
    expect(report!.validationMs).toBe(0);
    expect(report!.repairMs).toBe(300);
    expect(report!.serviceMs).toBe(500);
    expect(report!.localMs).toBe(0);
  });

  test("metrics never carry the message text or a provider error detail", async () => {
    const manual = clock();
    const provider = recorder(() => {
      manual.advance(100);
      throw new SemanticProviderError("provider-failed", "Bearer sk-test-secret-value patient Alice", false);
    });
    const service = new SemanticService({ provider, now: manual.now, cacheTtlMs: 0 });
    let report: RequestBudgetMetrics | null = null;
    const result = await withRequestBudget({ ms: 10_000, now: manual.now }, async (budget) => {
      const decided = await service.understand(request("understand", { text: "Alice asked about sk-test-secret-value" }));
      report = budget.metrics();
      return decided;
    });

    expect(result.ok).toBeFalse();
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("Alice");
    expect(serialized).not.toContain("sk-test-secret-value");
    expect(serialized).not.toContain("patient");
    expect(report!.failures["provider-failed"]).toBe(1);
  });

  test("the budget follows async work and two messages do not share one", async () => {
    const first = withRequestBudget({ ms: 10_000 }, async (budget) => {
      await Promise.resolve();
      expect(currentRequestBudget()).toBe(budget);
      return budget;
    });
    const second = withRequestBudget({ ms: 10_000 }, async (budget) => {
      await Promise.resolve();
      expect(currentRequestBudget()).toBe(budget);
      return budget;
    });

    const [a, b] = await Promise.all([first, second]);
    expect(a).not.toBe(b);
    expect(currentRequestBudget()).toBeNull();
  });

  test("a nested budget restores the outer message budget", async () => {
    const outer = await withRequestBudget({ ms: 10_000 }, async (outerBudget) => {
      await withRequestBudget({ ms: 5_000 }, async (innerBudget) => {
        expect(currentRequestBudget()).toBe(innerBudget);
        expect(innerBudget).not.toBe(outerBudget);
      });
      expect(currentRequestBudget()).toBe(outerBudget);
      return outerBudget;
    });

    expect(outer).toBeInstanceOf(RequestBudget);
    expect(currentRequestBudget()).toBeNull();
  });

  test("budget metrics account for retries, skips and local overhead", () => {
    const manual = clock(500);
    const budget = new RequestBudget({ ms: 5_000, now: manual.now });
    budget.beginCall("understand");
    budget.beginCall("extract");
    budget.beginAttempt();
    budget.noteRetry();
    budget.noteRetrySkipped();
    budget.noteRepair();
    budget.noteRepairSkipped();
    budget.recordPhase("provider", 100);
    budget.recordPhase("validation", 20);
    budget.recordPhase("repair", 30);
    budget.recordFailure("invalid-output");
    budget.endCall(160);
    manual.advance(250);

    expect(budget.metrics()).toEqual({
      limitMs: 5_000,
      elapsedMs: 250,
      remainingMs: 4_750,
      calls: 2,
      attempts: 1,
      retries: 1,
      retriesSkipped: 1,
      repairs: 1,
      repairsSkipped: 1,
      serviceMs: 160,
      providerMs: 100,
      validationMs: 20,
      repairMs: 30,
      localMs: 10,
      expired: false,
      cancelled: false,
      failures: { "invalid-output": 1 },
      operations: { understand: 1, extract: 1 },
    });
    budget.dispose();
  });
});
