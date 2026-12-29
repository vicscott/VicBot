import type { Effort, Route, Shape } from "./types";

export interface Decision {
  route: Route | null;
  effort: Effort;
  shape: Shape;
  designated: string | null;
  confidence: number;
  reason: string;
  /** True only for a bounded request that can be answered directly in one quick chat turn. */
  chat: boolean;
  /** The answer depends on current facts outside the machine; a conservative routing hint. */
  web: boolean;
  /** The input with a leading @harness removed. */
  text: string;
  /** Explicit deep-research plan flag; a conservative routing hint for front-desk triage. */
  research: boolean;
  /** True when natural-language routing should be decided by the front-desk triage harness. */
  triage: boolean;
}

export type WorkloadLevel = "light" | "bounded" | "complex";

/**
 * A local, deterministic estimate of how much work a message represents. It is not a route
 * classifier: it only bounds the effort and shape a triage decision may choose, and identifies
 * messages small enough to answer without a second triage-to-worker hop.
 */
export interface WorkloadEstimate {
  level: WorkloadLevel;
  /** The smallest effort this request should receive. */
  effort: Effort;
  /** The largest effort this request should receive unless the person explicitly asked for it. */
  cap: Effort;
  shape: Exclude<Shape, "designated">;
  research: boolean;
  web: boolean;
  orchestrate: boolean;
  /** Self-contained and bounded enough for a direct quick chat reply. */
  direct: boolean;
  signals: string[];
}

const DESIGNATE = /^\s*@([a-z0-9][a-z0-9-]{0,31})\b\s*/i;

function hasText(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * A neutral work envelope. The semantic plan or a validated triage decision supplies effort,
 * shape, web and research; without one, a message gets the smallest bounded envelope and triage
 * decides. No word, language or punctuation pattern is read as a workload signal here.
 */
export function estimateWorkload(_raw: string, mode?: "direct"): WorkloadEstimate {
  return {
    level: "light",
    effort: "quick",
    cap: "deep",
    shape: "single",
    research: false,
    web: false,
    orchestrate: false,
    direct: mode === "direct",
    signals: [mode === "direct" ? "explicit direct mode" : "neutral fallback"],
  };
}

/**
 * Intake parser.
 *
 * Explicit syntax is authoritative: a leading `@harness` is never re-routed, and upstream pins for
 * route and effort bypass this parser. Natural language is not classified. A caller that wants a
 * one-turn direct reply asks for it explicitly; everything else is handed to front-desk triage or a
 * semantic plan under host-enforced trust boundaries.
 */
export function route(raw: string, mode?: "direct"): Decision {
  const at = DESIGNATE.exec(raw);
  const designated = at ? at[1]!.toLowerCase() : null;
  const input = at ? raw.slice(at[0].length) : raw;
  const trimmed = input.trim();
  if (!trimmed || !hasText(trimmed)) {
    return {
      route: null,
      effort: "quick",
      shape: designated ? "designated" : "single",
      designated,
      confidence: 0,
      reason: "not a task: empty or punctuation only",
      chat: false,
      web: false,
      text: input,
      research: false,
      triage: false,
    };
  }
  if (designated) {
    return {
      route: "explore",
      effort: "quick",
      shape: "designated",
      designated,
      confidence: 1,
      reason: `designated @${designated}; explicit harness syntax`,
      chat: false,
      web: false,
      text: input,
      research: false,
      triage: false,
    };
  }
  if (mode === "direct") {
    return {
      route: "explore",
      effort: "quick",
      shape: "single",
      designated: null,
      confidence: 0.85,
      reason: "bounded request: caller asked for one direct quick reply",
      chat: true,
      web: false,
      text: input,
      research: false,
      triage: false,
    };
  }
  return {
    route: "explore",
    effort: "quick",
    shape: "single",
    designated: null,
    confidence: 1,
    reason: "triage by harness; neutral workload fallback",
    chat: false,
    web: false,
    text: input,
    research: false,
    triage: true,
  };
}
