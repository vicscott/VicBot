import type { Effort, Route, Shape } from "./types";

export interface Decision {
  route: Route | null;
  effort: Effort;
  shape: Shape;
  designated: string | null;
  confidence: number;
  reason: string;
  /** Legacy compatibility flag; semantic chat vs work judgment now belongs to front-desk triage. */
  chat: boolean;
  /** The answer depends on current facts outside the machine; decided by triage unless pinned. */
  web: boolean;
  /** The input with a leading @harness removed. */
  text: string;
  /** Explicit deep-research plan flag; decided by triage unless pinned. */
  research: boolean;
  /** True when natural-language routing should be decided by the front-desk triage harness. */
  triage: boolean;
}

const DESIGNATE = /^\s*@([a-z0-9][a-z0-9-]{0,31})\b\s*/i;

/**
 * Syntax-only intake parser.
 *
 * There are deliberately no natural-language keyword dictionaries here: matching words across
 * domains and languages only covers a slice of users and breaks on phrasing shifts. Only explicit
 * syntax (`@harness` designation and empty/punctuation-only checks) is parsed locally; everything
 * else is handed to the front-desk triage harness, which either replies directly or dispatches
 * structured work under host-enforced trust boundaries.
 */
export function route(raw: string): Decision {
  const at = DESIGNATE.exec(raw);
  const designated = at ? at[1]!.toLowerCase() : null;
  const input = at ? raw.slice(at[0].length) : raw;
  const trimmed = input.trim();
  if (!trimmed || !/[\p{L}\p{N}]/u.test(trimmed)) {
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
      effort: "standard",
      shape: "designated",
      designated,
      confidence: 1,
      reason: `designated @${designated}`,
      chat: false,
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
    reason: "triage by harness",
    chat: false,
    web: false,
    text: input,
    research: false,
    triage: true,
  };
}
