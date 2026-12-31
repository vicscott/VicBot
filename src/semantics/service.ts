import { createHash } from "node:crypto";
import { redactText } from "../log";
import {
  SemanticProviderError,
  type SemanticAnswer,
  type SemanticClassification,
  type SemanticExtraction,
  type SemanticFailure,
  type SemanticFailureReason,
  type SemanticInput,
  type SemanticMeta,
  type SemanticProvider,
  type SemanticProviderCall,
  type SemanticRanking,
  type SemanticRelevance,
  type SemanticRequest,
  type SemanticResolution,
  type SemanticResult,
  type SemanticServiceOptions,
  type SemanticSimilarity,
  type SemanticSufficiency,
  type SemanticUnderstanding,
} from "./types";
import { currentRequestBudget, MIN_RECOVERY_MS, type RequestBudget } from "./request-budget";
import { validateSemanticOutput, validateSemanticRequest } from "./validate";

const CACHE_LIMIT = 256;
const DEFAULT_TIMEOUT_MS = 90_000;

interface Cached {
  result: SemanticResult<unknown>;
  at: number;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function boundedTimeout(ms: number | undefined, fallback: number): number {
  const value = ms ?? fallback;
  return Math.max(1_000, Math.min(120_000, Math.floor(value)));
}

function detail(value: unknown): string {
  return redactText(value instanceof Error ? value.message : String(value ?? "")).replace(/\s+/g, " ").slice(0, 400);
}

/** Cache keys describe permissions as sets and conversation state by its declared fields. */
function cacheAuthorization(authorization: SemanticRequest["authorization"]): Record<string, unknown> {
  return {
    taskId: authorization.taskId,
    requestId: authorization.requestId,
    kinds: [...authorization.kinds].sort(),
    scope: authorization.scope,
    allowedSourceIds: authorization.allowedSourceIds ? [...authorization.allowedSourceIds].sort() : null,
  };
}

function cacheConversation(conversation: SemanticRequest["conversation"]): Record<string, unknown> | null {
  if (!conversation) return null;
  return {
    taskId: conversation.taskId ?? null,
    relation: conversation.relation ?? null,
    intents: conversation.intents ?? null,
    subject: conversation.subject ?? null,
    views: conversation.views?.map((view) => ({
      view: view.view,
      count: view.count,
      focus: view.focus ?? null,
      subject: view.subject ?? null,
    })) ?? null,
  };
}

/** A retry is only safe for a failure that happened before any output existed. */
function transientProviderFailure(error: SemanticProviderError): boolean {
  return error.retryable && (error.reason === "provider-failed" || error.reason === "provider-unavailable");
}

export class SemanticService {
  private readonly provider: SemanticProvider;
  private readonly providers: Partial<Record<SemanticRequest["operation"], SemanticProvider>>;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, Cached>();
  private readonly inflight = new Map<string, Promise<SemanticResult<unknown>>>();

  constructor(options: SemanticServiceOptions) {
    this.provider = options.provider;
    this.providers = options.providers ?? {};
    this.timeoutMs = boundedTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.cacheTtlMs = Math.max(0, Math.min(60 * 60_000, options.cacheTtlMs ?? 10 * 60_000));
    this.now = options.now ?? Date.now;
  }

  understand(input: SemanticInput): Promise<SemanticResult<SemanticUnderstanding>> {
    return this.run<SemanticUnderstanding>({ ...input, operation: "understand" });
  }

  classify(input: SemanticInput): Promise<SemanticResult<SemanticClassification>> {
    return this.run<SemanticClassification>({ ...input, operation: "classify" });
  }

  resolve(input: SemanticInput): Promise<SemanticResult<SemanticResolution>> {
    return this.run<SemanticResolution>({ ...input, operation: "resolve" });
  }

  similarity(input: SemanticInput): Promise<SemanticResult<SemanticSimilarity>> {
    return this.run<SemanticSimilarity>({ ...input, operation: "similarity" });
  }

  rank(input: SemanticInput): Promise<SemanticResult<SemanticRanking>> {
    return this.run<SemanticRanking>({ ...input, operation: "rank" });
  }

  relevance(input: SemanticInput): Promise<SemanticResult<SemanticRelevance>> {
    return this.run<SemanticRelevance>({ ...input, operation: "relevance" });
  }

  sufficiency(input: SemanticInput): Promise<SemanticResult<SemanticSufficiency>> {
    return this.run<SemanticSufficiency>({ ...input, operation: "sufficiency" });
  }

  extract(input: SemanticInput): Promise<SemanticResult<SemanticExtraction>> {
    return this.run<SemanticExtraction>({ ...input, operation: "extract" });
  }

  answer(input: SemanticInput): Promise<SemanticResult<SemanticAnswer>> {
    return this.run<SemanticAnswer>({ ...input, operation: "answer" });
  }

  private async run<T>(request: SemanticRequest): Promise<SemanticResult<T>> {
    const budget = currentRequestBudget();
    const problem = validateSemanticRequest(request);
    if (problem) {
      budget?.recordFailure("invalid-request");
      return this.failure("invalid-request", problem, false, request.operation, this.provider.id, null, 0);
    }
    const provider = this.providers[request.operation] ?? this.provider;
    const key = digest({
      provider: provider.id,
      request: {
        requestId: request.requestId,
        operation: request.operation,
        text: request.text,
        language: request.language ?? null,
        labels: request.labels ?? null,
        fields: request.fields ?? null,
        maxItems: request.maxItems ?? null,
        timeoutMs: request.timeoutMs ?? null,
        // Conversation state changes how a follow-up is resolved. It is part of the key so a
        // decision made against one set of views or subject can never answer another.
        conversation: cacheConversation(request.conversation),
        conversationTargets: request.conversationTargets ?? null,
        candidates: request.candidates ?? null,
        authorization: cacheAuthorization(request.authorization),
      },
    });
    const cached = this.cached(key);
    if (cached) return { ...cached.result, meta: { ...cached.result.meta, cached: true } } as SemanticResult<T>;
    const running = this.inflight.get(key);
    if (running) return (await running) as SemanticResult<T>;
    const callStarted = budget ? budget.now() : 0;
    budget?.beginCall(request.operation);
    const work = this.invoke(request, provider);
    this.inflight.set(key, work as Promise<SemanticResult<unknown>>);
    try {
      const result = await work;
      if (this.cacheable(result, request, budget)) this.store(key, result as SemanticResult<unknown>);
      return result as SemanticResult<T>;
    } finally {
      if (budget) budget.endCall(budget.now() - callStarted);
      this.inflight.delete(key);
    }
  }

  private cacheable(result: SemanticResult<unknown>, request: SemanticRequest, budget: RequestBudget | null): boolean {
    if (result.ok) return true;
    // A message-local deadline or transport cancellation is not a durable result: caching it
    // would make a later retry with the same request id fail without ever reaching the provider.
    if (budget && (budget.abortReason() !== null || budget.remainingMs() <= 0)) return false;
    if (result.reason === "cancelled" && request.signal?.aborted) return false;
    return true;
  }

  private async invoke(request: SemanticRequest, provider: SemanticProvider): Promise<SemanticResult<unknown>> {
    const started = this.now();
    const budget = currentRequestBudget();
    const clock = (): number => budget ? budget.now() : this.now();

    if (budget) {
      const abort = budget.abortReason();
      if (abort === "cancelled") {
        budget.recordFailure("cancelled");
        return this.failure("cancelled", "the message was cancelled", false, request.operation, provider.id, null, this.now() - started);
      }
      if (abort === "budget" || budget.remainingMs() <= 0) {
        budget.recordFailure("budget");
        return this.failure("budget", "the message time budget is exhausted", true, request.operation, provider.id, null, this.now() - started);
      }
    }

    // One operation timeout covers every attempt and the repair; the message budget can shorten it.
    const requestTimeoutMs = boundedTimeout(request.timeoutMs, this.timeoutMs);
    const remainingMs = budget ? budget.remainingMs() : Number.POSITIVE_INFINITY;
    const limitedByBudget = budget !== null && remainingMs < requestTimeoutMs;
    const timeoutMs = Math.max(1, Math.min(requestTimeoutMs, Math.floor(remainingMs)));
    const controller = new AbortController();
    let abortCause: "timeout" | "budget" | "cancelled" | null = null;
    const timer = setTimeout(() => {
      abortCause ??= limitedByBudget || budget?.abortReason() === "budget" ? "budget" : "timeout";
      if (abortCause === "budget") budget?.expire();
      controller.abort();
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    const onRequestAbort = (): void => {
      abortCause ??= "cancelled";
      controller.abort();
    };
    const onBudgetAbort = (): void => {
      abortCause ??= budget?.abortReason() === "budget" ? "budget" : "cancelled";
      controller.abort();
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onRequestAbort);
      budget?.signal.removeEventListener("abort", onBudgetAbort);
    };
    const abortFailure = (model: string | null): SemanticFailure => {
      const reason: SemanticFailureReason = abortCause
        ?? (budget?.abortReason() === "budget" ? "budget" : "cancelled");
      budget?.recordFailure(reason);
      const message = reason === "budget"
        ? `the message time budget of ${budget?.limitMs ?? timeoutMs} ms was exhausted`
        : reason === "cancelled"
          ? "the semantic call was cancelled"
          : `the semantic call exceeded ${timeoutMs} ms`;
      return this.failure(reason, message, true, request.operation, provider.id, model, this.now() - started);
    };

    try {
      if (request.signal?.aborted) {
        budget?.recordFailure("cancelled");
        return this.failure("cancelled", "the caller cancelled before the provider ran", false, request.operation, provider.id, null, this.now() - started);
      }
      if (budget?.signal.aborted) {
        const reason = budget.abortReason() ?? "cancelled";
        budget.recordFailure(reason);
        return this.failure(reason, reason === "budget" ? "the message time budget was exhausted" : "the message was cancelled", true, request.operation, provider.id, null, this.now() - started);
      }
      request.signal?.addEventListener("abort", onRequestAbort, { once: true });
      budget?.signal.addEventListener("abort", onBudgetAbort, { once: true });
      // An abort that lands between the pre-check and listener registration would otherwise be
      // missed by an AbortSignal that does not replay its event. Observe the state once more.
      if (request.signal?.aborted) onRequestAbort();
      if (budget?.signal.aborted) onBudgetAbort();
      if (controller.signal.aborted) return abortFailure(null);

      const aborted = new Promise<never>((_, reject) => {
        const rejectNow = () => {
          reject(new Error(abortCause === "budget" ? "semantic-budget" : abortCause === "timeout" ? "semantic-timeout" : "semantic-cancelled"));
        };
        if (controller.signal.aborted) rejectNow();
        else controller.signal.addEventListener("abort", rejectNow, { once: true });
      });

      const call: SemanticProviderCall = { request, signal: controller.signal, timeoutMs };
      let answer!: { output: unknown; model?: string | null; runId?: string | null };
      let attempt = 0;
      // Every semantic operation is a read: the service never writes, so a retry before any output
      // cannot duplicate a write. It is still bounded by attempts and by the message deadline.
      while (true) {
        attempt += 1;
        budget?.beginAttempt();
        const providerStarted = clock();
        try {
          answer = await Promise.race([provider.run(call), aborted]);
          budget?.recordPhase("provider", clock() - providerStarted);
          break;
        } catch (err) {
          budget?.recordPhase("provider", clock() - providerStarted);
          if (controller.signal.aborted) return abortFailure(null);
          if (err instanceof SemanticProviderError) {
            if (transientProviderFailure(err) && budget) {
              // A fresh intake can resume its read after a timeout under the same
              // message budget. Do not reset its provider-attempt allowance.
              const used = request.operation === 'understand' ? budget.metrics().attempts : attempt;
              if (used < budget.maxAttempts && budget.remainingMs() >= MIN_RECOVERY_MS) {
                budget.noteRetry();
                continue;
              }
              if (budget.remainingMs() < MIN_RECOVERY_MS) budget.noteRetrySkipped();
            }
            budget?.recordFailure(err.reason);
            return this.failure(err.reason, detail(err), err.retryable, request.operation, provider.id, null, this.now() - started);
          }
          budget?.recordFailure("provider-failed");
          return this.failure("provider-failed", detail(err), true, request.operation, provider.id, null, this.now() - started);
        }
      }

      if (!answer || typeof answer !== "object") {
        budget?.recordFailure("provider-failed");
        return this.failure("provider-failed", "the provider returned no answer object", true, request.operation, provider.id, null, this.now() - started);
      }

      const validationStarted = clock();
      let output = validateSemanticOutput(request, answer.output);
      budget?.recordPhase("validation", clock() - validationStarted);
      let model = answer.model ?? null;
      let runId = answer.runId ?? null;
      // One bounded structural repair: the provider sees the rejected object and the validator's
      // rule, then the same validator decides again. This is not a fallback and cannot loosen a check.
      if (!output.ok && provider.repair) {
        if (controller.signal.aborted) return abortFailure(model);
        if (budget && budget.remainingMs() < MIN_RECOVERY_MS) {
          budget.noteRepairSkipped();
        } else {
          budget?.noteRepair();
          const repairStarted = clock();
          try {
            const repaired = await Promise.race([provider.repair(call, answer.output, output.detail), aborted]);
            const secondValidationStarted = clock();
            const second = validateSemanticOutput(request, repaired.output);
            budget?.recordPhase("validation", clock() - secondValidationStarted);
            if (second.ok) {
              output = second;
              model = repaired.model ?? model;
              runId = repaired.runId ?? runId;
            }
          } catch (err) {
            if (controller.signal.aborted) return abortFailure(model);
            if (err instanceof SemanticProviderError) {
              budget?.recordFailure(err.reason);
              return this.failure(err.reason, detail(err), err.retryable, request.operation, provider.id, model, this.now() - started);
            }
            // A repair failure does not replace the original validation failure with a guess.
          } finally {
            budget?.recordPhase("repair", clock() - repairStarted);
          }
        }
      }
      if (!output.ok) {
        const reason: SemanticFailureReason = output.unknownId ? "unknown-id" : "invalid-output";
        budget?.recordFailure(reason);
        return this.failure(reason, output.detail, false, request.operation, provider.id, model, this.now() - started);
      }
      return {
        ok: true,
        value: output.value,
        meta: this.meta(provider.id, model, false, this.now() - started, runId),
      };
    } catch (err) {
      if (err instanceof SemanticProviderError) {
        budget?.recordFailure(err.reason);
        return this.failure(err.reason, detail(err), err.retryable, request.operation, provider.id, null, this.now() - started);
      }
      if (controller.signal.aborted) return abortFailure(null);
      budget?.recordFailure("provider-failed");
      return this.failure("provider-failed", detail(err), true, request.operation, provider.id, null, this.now() - started);
    } finally {
      cleanup();
    }
  }

  private meta(provider: string, model: string | null, cached: boolean, elapsedMs: number, runId?: string | null): SemanticMeta {
    return { provider, model, ...(runId ? { runId } : {}), cached, elapsedMs: Math.max(0, Math.round(elapsedMs)) };
  }

  private failure(
    reason: SemanticFailureReason,
    message: string,
    retryable: boolean,
    _operation: SemanticRequest["operation"],
    provider: string,
    model: string | null,
    elapsedMs: number,
  ): SemanticFailure {
    return { ok: false, reason, detail: detail(message), retryable, meta: this.meta(provider, model, false, elapsedMs) };
  }

  private cached(key: string): Cached | null {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (this.now() - hit.at > this.cacheTtlMs) {
      this.cache.delete(key);
      return null;
    }
    return hit;
  }

  private store(key: string, result: SemanticResult<unknown>): void {
    if (this.cacheTtlMs <= 0) return;
    this.cache.set(key, { result, at: this.now() });
    while (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}
