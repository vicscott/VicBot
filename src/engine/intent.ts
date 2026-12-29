import type { SemanticIntent, SemanticUnderstanding } from "../semantics/types";

/**
 * Whether a validated semantic decision shares an idea rather than asking for work. Only the
 * decision's structured intents are read; the message wording is never classified here. A caller
 * without a decision fails closed: no idea-specific branch runs.
 */
export function isIdea(understanding: SemanticUnderstanding | null | undefined): boolean {
  if (!understanding) return false;
  const kinds = new Set(understanding.intents.map((intent) => intent.kind));
  return kinds.has("share") && !kinds.has("request") && !kinds.has("command");
}

/** Intents that ask for work or change an existing decision. An acknowledgement carries none. */
const WORK_INTENTS: ReadonlySet<SemanticIntent> = new Set([
  "question",
  "request",
  "command",
  "share",
  "recall",
  "status",
  "correction",
  "cancellation",
  "ambiguous",
]);

/**
 * Whether a validated decision is a bare acknowledgement. It must name confirmation and no work
 * intent. Smalltalk alone is not an acknowledgement: the same intent also covers greetings, which
 * framing never answers on the decision's behalf.
 */
export function isAcknowledgement(understanding: SemanticUnderstanding | null | undefined): boolean {
  if (!understanding) return false;
  const kinds = new Set(understanding.intents.map((intent) => intent.kind));
  return kinds.has("confirmation") && ![...kinds].some((kind) => WORK_INTENTS.has(kind));
}

/**
 * Whether a validated decision starts its own topic. `new` and `topic-switch` qualify; an
 * acknowledgement never does, and a missing decision is not one.
 */
export function startsNewTopic(understanding: SemanticUnderstanding | null | undefined): boolean {
  if (!understanding || isAcknowledgement(understanding)) return false;
  return understanding.relation === "new" || understanding.relation === "topic-switch";
}

/**
 * Whether a validated decision points back at the open conversation. This is the same relation set
 * the semantic intake uses: follow-up, correction, expansion and citation.
 */
export function continuesConversation(understanding: SemanticUnderstanding | null | undefined): boolean {
  if (!understanding) return false;
  return understanding.relation === "followup" || understanding.relation === "correction" || understanding.relation === "expansion" || understanding.relation === "citation";
}

/** What the quick worker is asked to do with an idea: react to it, not act on it. */
export function ideaGoal(idea: string): string {
  return [
    "The person shared an idea. It is not a request to do the work yet.",
    "Reply briefly, in the person's language, in at most 120 words:",
    "- restate the idea in one sentence,",
    "- its strongest point,",
    "- its biggest risk or open question,",
    "- one question that would help develop it.",
    "Do not research, write files or start the work. File a pass verdict.",
    "",
    "The idea:",
    idea,
  ].join("\n");
}

/** The goal when the person asks to take an idea further on a real route. */
export function developGoal(idea: string, route: "explore" | "build" | "operate"): string {
  const ask = route === "build" ? "Turn this idea into a first working version in the working root." : route === "operate" ? "Put this idea into practice with the tools you have, step by step." : "Develop this idea: what it would take, what exists already, the main options and risks, and a recommended next step.";
  return `${ask}\n\nThe person's idea:\n${idea}`;
}
