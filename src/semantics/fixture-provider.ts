import { planContent } from "../content-plan";
import { route as decide } from "../router";
import type { SemanticProvider, SemanticProviderCall, SemanticUnderstanding } from "./types";

/**
 * A deterministic provider for tests that run the real daemon in a child process.
 *
 * Unit and channel tests inject `SemanticService` directly. A daemon fixture cannot: it is a fresh
 * process, so the test environment opts in with `VICBOT_SEMANTIC_FIXTURE=1`. The provider copies the
 * neutral router shape by default; an offline runner may supply an explicit structured execution via
 * `VICBOT_SEMANTIC_FIXTURE_EXECUTION`. It never decides anything in production: with the flag absent,
 * `semanticService()` uses `PiSemanticProvider` and a model failure stays a failure.
 */
/** A structured workload scripted by the offline fixture runner; never inferred from text. */
function scriptedExecution(): SemanticUnderstanding["execution"] | null {
  const raw = process.env.VICBOT_SEMANTIC_FIXTURE_EXECUTION?.trim();
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const route = value.route;
    const effort = value.effort;
    const shape = value.shape;
    if (route !== "explore" && route !== "build" && route !== "operate") return null;
    if (effort !== "quick" && effort !== "standard" && effort !== "deep") return null;
    if (shape !== "single" && shape !== "orchestrated") return null;
    return {
      route,
      effort,
      shape,
      web: value.web === true,
      research: value.research === true,
      chat: value.chat === true,
      knowledgeOnly: value.knowledgeOnly === true,
    };
  } catch {
    return null;
  }
}

function understanding(text: string): SemanticUnderstanding {
  const decision = decide(text);
  const scripted = scriptedExecution();
  return {
    language: /[\u3400-\u9fff]/u.test(text) ? "zh" : "en",
    intents: [{ kind: scripted?.chat ? "smalltalk" : "request", confidence: 0.9 }],
    entities: [],
    references: [],
    relation: "new",
    informationNeed: text.trim().slice(0, 500) || "the message",
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: scripted ?? {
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

export class FixtureSemanticProvider implements SemanticProvider {
  readonly id = "fixture";

  async run(call: SemanticProviderCall): Promise<{ output: unknown; model?: string | null }> {
    const request = call.request;
    const candidates = request.candidates ?? [];
    switch (request.operation) {
      case "understand":
        return { output: understanding(request.text), model: "fixture" };
      case "resolve":
        return { output: { id: candidates[0]?.id ?? null, alternatives: candidates.slice(1, 3).map((candidate) => candidate.id), confidence: 0.8 }, model: "fixture" };
      case "rank":
        return { output: { order: candidates.map((candidate) => candidate.id) }, model: "fixture" };
      case "relevance":
        return { output: { items: candidates.map((candidate) => ({ id: candidate.id, relevant: true, reason: null })) }, model: "fixture" };
      case "sufficiency":
        return { output: { sufficient: true, gaps: [], followUps: [] }, model: "fixture" };
      case "classify":
        const classified = localLabels(request.text, request.labels);
        return { output: { label: classified[0] ?? "general", labels: classified.length ? classified : ["general"], confidence: 0.8 }, model: "fixture" };
      case "extract":
        return { output: { values: Object.fromEntries((request.fields ?? []).map((field) => [field.name, field.type === "boolean" ? false : field.type === "number" ? 0 : field.type === "string[]" ? [] : null])) }, model: "fixture" };
      case "answer": {
        const first = candidates[0];
        return { output: first
          ? { format: "answer", reply: first.text?.slice(0, 500) || first.title || "", usedIds: [first.id], gaps: [], confident: true }
          : { format: "gap", reply: "no evidence", usedIds: [], gaps: ["no evidence"], confident: false }, model: "fixture" };
      }
      default:
        return { output: { id: null, alternatives: [], confidence: null }, model: "fixture" };
    }
  }
}
