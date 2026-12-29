import { planContent } from "../src/content-plan";
import { route as decide } from "../src/router";
import { SemanticService } from "../src/semantics/service";
import type { SemanticProvider, SemanticProviderCall, SemanticUnderstanding } from "../src/semantics/types";

/**
 * A deterministic provider for the existing channel and entry tests.
 *
 * These tests exercise transport, dedupe, cards, files and reports, not model quality. The stub gives
 * them the same route/effort/chat shape the old local router produced so that they remain a
 * regression suite for everything around the semantic decision. It is not a production fallback and
 * is never installed by the daemon: tests that assert semantic behaviour install their own scripted
 * provider with `setSemanticServiceForTest`.
 */
function understanding(text: string): SemanticUnderstanding {
  const decision = decide(text);
  const zh = /[\u3400-\u9fff]/u.test(text);
  return {
    language: zh ? "zh" : "en",
    intents: [{ kind: decision.chat ? "smalltalk" : "request", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: text.trim().slice(0, 500) || "the message",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: {
      route: decision.route ?? "explore",
      effort: decision.effort,
      shape: decision.shape === "orchestrated" ? "orchestrated" : "single",
      web: decision.web,
      research: decision.research,
      chat: decision.chat,
    },
  };
}


function localLabels(text: string, labels: string[] | undefined): string[] {
  try {
    const record = {
      metadata: { title: text, description: null },
      paper: null,
      content: { excerpt: text },
      evidence: [],
    } as unknown as Parameters<typeof planContent>[0];
    const plan = planContent(record);
    return [plan.primary, ...plan.tags].filter((label) => !labels || labels.includes(label));
  } catch {
    return labels?.slice(0, 1) ?? ["general"];
  }
}

export const semanticTestProvider: SemanticProvider = {
  id: "test-stub",
  async run(call: SemanticProviderCall): Promise<{ output: unknown; model?: string | null }> {
    const request = call.request;
    const candidates = request.candidates ?? [];
    switch (request.operation) {
      case "understand":
        return { output: understanding(request.text), model: "test-stub" };
      case "resolve":
        return { output: { id: candidates[0]?.id ?? null, alternatives: candidates.slice(1, 3).map((candidate) => candidate.id), confidence: 0.8 }, model: "test-stub" };
      case "rank":
        return { output: { order: candidates.map((candidate) => candidate.id) }, model: "test-stub" };
      case "relevance":
        return { output: { items: candidates.map((candidate) => ({ id: candidate.id, relevant: true, reason: null })) }, model: "test-stub" };
      case "sufficiency":
        return { output: { sufficient: true, gaps: [], followUps: [] }, model: "test-stub" };
      case "classify":
        const classified = localLabels(request.text, request.labels);
        return { output: { label: classified[0] ?? "general", labels: classified.length ? classified : ["general"], confidence: 0.8 }, model: "test-stub" };
      case "extract":
        return { output: { values: Object.fromEntries((request.fields ?? []).map((field) => [field.name, field.type === "boolean" ? false : field.type === "number" ? 0 : field.type === "string[]" ? [] : null])) }, model: "test-stub" };
      case "answer": {
        const first = candidates[0];
        return { output: first
          ? { format: "answer", reply: first.text?.slice(0, 500) || first.title || "", usedIds: [first.id], gaps: [], confident: true }
          : { format: "gap", reply: "no evidence", usedIds: [], gaps: ["no evidence"], confident: false }, model: "test-stub" };
      }
      default:
        return { output: { id: null, alternatives: [], confidence: null }, model: "test-stub" };
    }
  },
};

export function semanticTestService(): SemanticService {
  return new SemanticService({ provider: semanticTestProvider, cacheTtlMs: 0 });
}
