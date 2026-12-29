/**
 * Deterministic text and calendar helpers shared by continuity readers.
 *
 * Intent classification is not done here. A caller that wants to know what a message is asking for
 * supplies a validated `Intent` from the semantic service; this module only contains operations that
 * do not decide meaning, such as term extraction and the local calendar boundary.
 */

import type { SemanticUnderstanding } from "../semantics/types";

/** What a message was judged to be asking for. The value is supplied by the caller, never inferred here. */
export type ContinuityKind = "recall" | "followup" | "execute" | "status" | "chat";

export interface Intent {
  kind: ContinuityKind;
  quantity?: string;
  period?: "initial" | "history" | "current";
  subject?: string;
  external?: boolean;
  language: "zh" | "en";
  /** The message asks a question about the record. */
  question: boolean;
  /** The message refers back ("then", "that", "接着"), so a bound topic may be the target. */
  anaphoric: boolean;
  /** The message asks for work to be done, whatever else it says. */
  action: boolean;
}

/** Local calendar midnight, so "yesterday" means the person's yesterday and not UTC's. */
export function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Terms a topic can be matched on: Latin words of 3+ letters, and Han character pairs. */
export function matchTerms(text: string): Set<string> {
  const terms = new Set<string>();
  for (const word of text.toLowerCase().matchAll(/[a-z][a-z0-9+#]{2,}/g)) terms.add(word[0]);
  for (const run of text.matchAll(/[\u3400-\u9fff]{2,}/g)) {
    const chars = [...run[0]];
    for (let i = 0; i + 2 <= chars.length; i += 1) terms.add(chars.slice(i, i + 2).join(""));
  }
  return terms;
}

/**
 * The continuity intent carried by a validated semantic decision.
 *
 * The semantic service already decides what the message is (its intents, relation, entities and
 * references); continuity must not read the words again. This adapter is the missing wiring between
 * the two: it only restates those validated fields as the structured `Intent` continuity takes.
 * It chooses no path and adds no subject the service did not name.
 */
export function intentFromUnderstanding(understanding: SemanticUnderstanding): Intent {
  const kinds = understanding.intents.map((item) => item.kind);
  const action = kinds.includes("request") || kinds.includes("command");
  const refersBack = ["followup", "correction", "expansion", "citation"].includes(understanding.relation);
  const subject = understanding.entities.find((entity) => ["topic", "work", "dataset", "tool"].includes(entity.type))?.text;
  const kind: ContinuityKind = action
    ? "execute"
    : refersBack
      ? "followup"
      : kinds.includes("status")
        ? "status"
        : kinds.includes("smalltalk")
          ? "chat"
          : "recall";
  return {
    kind,
    ...(subject ? { subject } : {}),
    language: understanding.language.toLowerCase().startsWith("zh") ? "zh" : "en",
    question: kinds.includes("question") || kinds.includes("recall") || refersBack,
    // A recollection may name its subject outright ("the dataset work"); only a reference or a
    // relation that points back makes the message depend on the previous turn's topic.
    anaphoric: refersBack || understanding.references.length > 0,
    action,
  };
}
