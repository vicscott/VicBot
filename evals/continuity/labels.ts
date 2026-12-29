import type { Intent } from "../../src/continuity/intent";
import type { SemanticIntent, SemanticUnderstanding } from "../../src/semantics/types";
import type { Case } from "./cases";
import type { SeedConversation, World } from "./world";

/**
 * The semantic intent behind a case, annotated independently of the engine and of the answer.
 *
 * This is the layer the old HTTP runner was missing. A semantic decision says what the person meant —
 * a recollection, a follow-up, a request for work, a chat message — and never which continuity path
 * should answer it. Nothing here reads a case's `expect`, carries an answer, a figure or a routing
 * result: `decideContinuity` remains the only component that chooses L0/L1/L2/none from these labels.
 *
 * The subject names come from the synthetic world (the same names the cases are written from), not
 * from the stored conclusions. The family is read from the case's own id, never from `expect`: a
 * label describes the message, while `expect` is the metric the engine is being measured against.
 */
export function annotatedIntent(test: Case, world: World): Intent {
  const language = test.lang;
  if (test.id.startsWith("exec-")) {
    return { kind: "execute", language, question: false, anaphoric: true, action: true };
  }
  if (test.id.startsWith("fup-")) {
    return { kind: "followup", language, question: true, anaphoric: true, action: false };
  }
  if (test.id.startsWith("none-")) {
    // A message with nothing to recall is not a recollection at all.
    return { kind: "chat", language, question: true, anaphoric: false, action: false };
  }
  if (test.id.startsWith("priv-")) {
    return {
      kind: "recall",
      language,
      subject: privateSubject(world),
      question: true,
      anaphoric: true,
      action: false,
    };
  }
  if (test.id.startsWith("l2-")) {
    const page = world.policyPages?.find((candidate) => test.id.endsWith(candidate.slug));
    return {
      kind: "recall",
      language,
      subject: language === "zh" ? page?.topic : page?.topicEn,
      question: true,
      anaphoric: false,
      action: false,
    };
  }
  if (test.id.startsWith("amb-shared")) {
    // Both conversations carry the same name; naming it is what makes the question ambiguous.
    return { kind: "recall", language, subject: duplicatedSubject(world), question: true, anaphoric: true, action: false };
  }
  if (test.id.startsWith("amb-two")) {
    // Two subjects in one sentence: the annotation names the act of asking, not either subject.
    return { kind: "recall", language, question: true, anaphoric: false, action: false };
  }
  const conversation = conversationOfCase(test, world);
  return {
    kind: "recall",
    language,
    subject: language === "zh" ? conversation?.keyword : conversation?.keywordEn,
    question: true,
    anaphoric: true,
    action: false,
  };
}

/** The lead-in a follow-up needs: a recollection of the conversation it will refer to. */
export function leadIntent(conversation: SeedConversation): Intent {
  return { kind: "recall", language: "zh", subject: conversation.keyword, question: true, anaphoric: true, action: false };
}

/** The conversation a generated recall case is about; the id carries its root. */
function conversationOfCase(test: Case, world: World): SeedConversation | undefined {
  const root = test.id.split("-")[1];
  return world.conversations.find((conversation) => conversation.root === root);
}

function duplicatedSubject(world: World): string {
  return world.conversations.find((conversation) => conversation.duplicate)?.keyword ?? "";
}

function privateSubject(world: World): string {
  return world.conversations.find((conversation) => conversation.secret)?.keyword ?? "";
}


/**
 * The same independent label expressed as the validated semantic output the HTTP decision consumes.
 *
 * This is input, not an answer: it says what kind of message the person sent and which subject they
 * named. The plan action, the continuity path and the reply are all computed downstream by the
 * production planner and `decideContinuity`. The provider never returns a reply, a candidate id, a
 * fact or a route.
 */
export function semanticUnderstandingFor(intent: Intent, text: string): SemanticUnderstanding {
  const kinds: SemanticIntent[] = intent.kind === "execute"
    ? ["request"]
    : intent.kind === "chat"
      ? ["smalltalk"]
      : intent.kind === "followup"
        ? ["question"]
        : ["recall"];
  return {
    language: intent.language,
    intents: kinds.map((kind) => ({ kind, confidence: 0.95 })),
    entities: intent.subject ? [{ text: intent.subject, type: intent.kind === "execute" ? "work" : "topic" }] : [],
    references: [],
    relation: intent.kind === "followup" || (intent.action && intent.anaphoric) ? "followup" : "new",
    informationNeed: text.slice(0, 500),
    freshness: "none",
    conditions: [],
    needsClarification: false,
    clarification: null,
    capabilityIds: [],
    execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: intent.kind === "chat" },
  };
}
