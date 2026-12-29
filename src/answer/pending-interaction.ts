import { readingAction, type ReadingStage } from "../reading-choice";
import type { SemanticIntent, SemanticUnderstanding } from "../semantics/types";
import type { Card } from "../types";

/**
 * Arbitration for a reply to a pending card or reading choice.
 *
 * This is the host seam that stops a channel from swallowing an ordinary follow-up. A channel that
 * treats every text as an answer to an open question card, or routes a bare option label before
 * normal intake, cannot tell a follow-up from an answer. This module decides only whether the
 * message is a reply to a pending interaction and which option/text it carries. It never answers a
 * card, reads storage, calls a model, sends a message or authorizes an operation by itself.
 *
 * Wiring (the supervisor owns the channel changes):
 * - Explicit commands, share/card payloads and menu buttons keep their existing protocol path.
 *   Do not call this seam for a link/card payload. A real button may pass `button`.
 * - Build `cards` from the open cards the channel may answer in this conversation root, and pass
 *   them in the order the channel displays them. Ownership, root binding and stale-request checks
 *   stay with the caller.
 * - Run `understand` for typed text and pass only the validated value. Pass null when no semantic
 *   decision is available: free text then stays a conversation message and never answers a card.
 * - `answer` -> call `answerCard`/`answerReading` with the returned option/text. Those functions
 *   remain the authorization boundary; this module does not bypass their scope checks.
 * - `refused`/`clarify` -> send `reply`; do not answer the card.
 * - `followup`/`none` -> skip `routeReading`/`tryAnswerOpenCard` and route the text through normal
 *   intake. This is the precedence replacement: a pending card no longer owns every free text.
 *
 * The explicit option protocol is an option id, an exact option label, a one-based option number,
 * or a `#taskId option` target. Reading cards keep `readingAction`'s existing labels/aliases. A
 * validated conversationRequest/personalQuery/memory/capability request owns typed text before
 * that protocol; only a real button bypasses it. Any other text is only a card reply when a
 * validated understanding says it is a follow-up aimed at the current question, the understanding
 * carries no conversationRequest/personalQuery/memory/capability work, exactly one interaction is
 * pending, and the card kind accepts text. An approval additionally needs an explicit
 * confirmation/cancellation intent and an `approve` or `cancel`/`reject` protocol option; the
 * first/last option is never guessed.
 */

export type PendingInteractionScope = "full" | "standard" | "notify";

export interface PendingInteractionButton {
  /** The card the channel's control belonged to. */
  cardId: string;
  /** The option id the control carried, never the visible label. */
  optionId: string;
}

export interface PendingInteractionInput {
  /** The typed message. A share/card title is data and must not reach this seam as a reply. */
  text: string;
  /** A real button/menu choice. When present, it is the person's explicit option. */
  button?: PendingInteractionButton | null;
  /** Open cards already filtered by the channel's ownership and conversation root checks. */
  cards: readonly Card[];
  /** The validated `understand` value for `text`, or null when the model did not run. */
  understanding?: SemanticUnderstanding | null;
  /** Reply language for this module's own clarifications/refusals. Defaults to the understanding's. */
  language?: "zh" | "en";
  /** Optional scope hint for callers that want the generic irreversible/read-only pre-check. */
  actor?: { scope: PendingInteractionScope } | null;
}

export type PendingFollowupReason =
  | "explicit-command"
  | "conversation-request"
  | "personal-query"
  | "memory-instruction"
  | "capability-request"
  | "ambiguous-understanding"
  | "not-a-reply";

export type PendingInteractionDecision =
  | { kind: "none" }
  | { kind: "followup"; reason: PendingFollowupReason; cardId: string | null }
  | {
      kind: "answer";
      cardId: string;
      taskId: string;
      /** The protocol option, or null for a text answer to a question card. */
      optionId: string | null;
      /** The text answer, or null for an option choice. */
      text: string | null;
      via: "button" | "option" | "structured-reply";
    }
  | { kind: "clarify"; cardId: string | null; reply: string }
  | {
      kind: "refused";
      cardId: string | null;
      taskId: string | null;
      reason: "login-needs-button" | "no-protocol-option" | "ambiguous-intent" | "read-only" | "irreversible" | "stale-card";
      reply: string;
    };

/** True when the channel must handle the reply through a card rather than normal intake. */
export function pendingInteractionHandled(decision: PendingInteractionDecision): boolean {
  return decision.kind === "answer" || decision.kind === "clarify" || decision.kind === "refused";
}

const READING_STAGES: readonly ReadingStage[] = ["choice", "failed", "upload", "login"];

function isReadingStage(value: string | undefined): value is ReadingStage {
  return !!value && (READING_STAGES as readonly string[]).includes(value);
}

function isReadingCard(card: Card): boolean {
  return isReadingStage(card.data?.readingStage);
}

function reply(input: Pick<PendingInteractionInput, "language" | "understanding">, zh: string, en: string): string {
  const language = input.language ?? (input.understanding && !input.understanding.language.toLowerCase().startsWith("zh") ? "en" : "zh");
  return language === "zh" ? zh : en;
}

function eligible(cards: readonly Card[]): Card[] {
  return cards.filter(card => card.status === "open"
    && !!card.taskId
    && (card.kind === "question" || card.kind === "approval"));
}

function optionMatch(card: Card, answer: string): string | null {
  const value = answer.trim();
  if (!value) return null;
  const exact = card.options.find(option => option.id === value || option.label.trim() === value);
  if (exact) return exact.id;
  if (/^[1-9]$/.test(value)) return card.options[Number(value) - 1]?.id ?? null;
  return null;
}

function readingOptionMatch(card: Card, answer: string): string | null {
  const stage = card.data?.readingStage;
  if (!isReadingStage(stage)) return null;
  const exact = optionMatch(card, answer);
  if (exact) return exact;
  const action = readingAction(
    stage,
    card.options.some(option => option.id === "abstract"),
    answer.trim(),
    card.options.some(option => option.id === "institution"),
    null,
  );
  return action && card.options.some(option => option.id === action) ? action : null;
}

function optionOf(card: Card, answer: string): string | null {
  return isReadingCard(card) ? readingOptionMatch(card, answer) : optionMatch(card, answer);
}

/** Split the reading protocol's `#taskId answer` target without reading the answer as a question. */
function targetOf(text: string): { target: string; answer: string } | null {
  if (!text.startsWith("#")) return null;
  const rest = text.slice(1);
  const gap = rest.search(/\s/);
  if (gap <= 0) return null;
  const target = rest.slice(0, gap).trim();
  const answer = rest.slice(gap).trim();
  return target && answer ? { target, answer } : null;
}

type StructuredReply =
  | { kind: "confirmation" }
  | { kind: "cancellation" }
  | { kind: "text" }
  | { kind: "conflict" };

const CONVERSATION_INTENTS: readonly SemanticIntent[] = [
  "question",
  "status",
  "recall",
  "share",
  "smalltalk",
  "ambiguous",
];

function structuredReply(
  understanding: SemanticUnderstanding | null | undefined,
): { reply: StructuredReply | null; reason: PendingFollowupReason | null } {
  if (!understanding) return { reply: null, reason: "not-a-reply" };
  const hostRequest = hostRequestReason(understanding);
  if (hostRequest) return { reply: null, reason: hostRequest };
  if (understanding.needsClarification
      || understanding.relation === "ambiguous"
      || understanding.intents.some(intent => intent.kind === "ambiguous")) {
    return { reply: null, reason: "ambiguous-understanding" };
  }
  if (understanding.relation !== "followup") return { reply: null, reason: "not-a-reply" };
  const intents = new Set(understanding.intents.map(intent => intent.kind));
  if (CONVERSATION_INTENTS.some(kind => intents.has(kind))) return { reply: null, reason: "not-a-reply" };
  const confirmation = intents.has("confirmation");
  const cancellation = intents.has("cancellation");
  if (confirmation && cancellation) return { reply: { kind: "conflict" }, reason: null };
  if (confirmation) return { reply: { kind: "confirmation" }, reason: null };
  if (cancellation) return { reply: { kind: "cancellation" }, reason: null };
  if (intents.has("request") || intents.has("command") || intents.has("correction")) {
    return { reply: { kind: "text" }, reason: null };
  }
  return { reply: null, reason: "not-a-reply" };
}

/** A structured host request owns the message before any card text can claim it. */
function hostRequestReason(understanding: SemanticUnderstanding | null | undefined): PendingFollowupReason | null {
  if (!understanding) return null;
  if (understanding.conversationRequest) return "conversation-request";
  if (understanding.personalQuery) return "personal-query";
  if (understanding.memory) return "memory-instruction";
  if (understanding.capabilityIds.length) return "capability-request";
  return null;
}

function protocolOption(card: Card, ids: readonly string[]): string | null {
  for (const id of ids) {
    const found = card.options.find(option => option.id === id);
    if (found) return found.id;
  }
  return null;
}

function permission(card: Card, optionId: string | null, input: PendingInteractionInput): PendingInteractionDecision | null {
  const actor = input.actor;
  if (!actor) return null;
  const option = optionId ? card.options.find(entry => entry.id === optionId) : null;
  if (actor.scope === "notify" && isReadingCard(card)) {
    return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "read-only",
      reply: reply(input, "只读设备不能更改阅读任务。", "A read-only device cannot change a reading task.") };
  }
  if (actor.scope === "notify" && option?.irreversible) {
    return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "irreversible",
      reply: reply(input, "只读设备不能执行不可撤销的选项。", "A read-only device cannot choose an irreversible option.") };
  }
  if (option?.irreversible && actor.scope !== "full" && !(actor.scope === "standard" && card.kind === "approval")) {
    return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "irreversible",
      reply: reply(input, "这个不可撤销选项需要完整权限的设备。", "That irreversible option needs a full-scope device.") };
  }
  return null;
}

function answer(card: Card, optionId: string | null, text: string | null, via: "button" | "option" | "structured-reply"): PendingInteractionDecision {
  return { kind: "answer", cardId: card.id, taskId: card.taskId!, optionId, text, via };
}

/**
 * Decide whether one inbound text or button belongs to a pending card/reading choice.
 *
 * The function is deterministic and side-effect free. It receives only the channel's filtered
 * cards and the already-validated semantic decision; it cannot read another conversation, a saved
 * source or a model result. When it cannot prove the message is an explicit reply, it returns
 * `followup` so the channel routes the text normally instead of answering a card.
 */
export function decidePendingInteraction(input: PendingInteractionInput): PendingInteractionDecision {
  const cards = eligible(input.cards);
  if (!cards.length) return { kind: "none" };

  if (input.button) {
    const card = cards.find(entry => entry.id === input.button!.cardId);
    if (!card) {
      return { kind: "refused", cardId: null, taskId: null, reason: "stale-card",
        reply: reply(input, "这张卡片已不在待确认状态，未执行任何操作。", "That card is no longer pending; nothing was executed.") };
    }
    const option = card.options.find(entry => entry.id === input.button!.optionId);
    if (!option) {
      return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "no-protocol-option",
        reply: reply(input, "这个选项不属于当前卡片，未执行任何操作。", "That option does not belong to the current card; nothing was executed.") };
    }
    const denied = permission(card, option.id, input);
    if (denied) return denied;
    return answer(card, option.id, null, "button");
  }

  const text = input.text.trim();
  if (!text) return { kind: "followup", reason: "not-a-reply", cardId: null };
  // A slash command keeps its explicit protocol path; it is never a card answer.
  if (text.startsWith("/")) return { kind: "followup", reason: "explicit-command", cardId: null };

  // A validated structured host request (a delivered-post follow-up, personal query, memory or
  // capability) owns the message. Only a real button bypasses it; text never preempts it.
  const hostRequest = hostRequestReason(input.understanding);
  if (hostRequest) return { kind: "followup", reason: hostRequest, cardId: cards.length === 1 ? cards[0]!.id : null };

  const target = targetOf(text);
  if (target) {
    const matching = cards.filter(card => card.taskId === target.target);
    if (matching.length > 1) {
      return { kind: "clarify", cardId: null,
        reply: reply(input, `任务 #${target.target} 有多个待确认操作，请使用卡片按钮指明一项。`, `Task #${target.target} has more than one pending interaction; use a card control to choose one.`) };
    }
    const card = matching[0];
    if (!card) return { kind: "followup", reason: "not-a-reply", cardId: null };
    const optionId = optionOf(card, target.answer);
    if (!optionId) return { kind: "followup", reason: "not-a-reply", cardId: card.id };
    if (isReadingStage(card.data?.readingStage) && card.data!.readingStage === "login") {
      return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "login-needs-button",
        reply: reply(input, "请在已配对的客户端卡片中确认或取消机构登录。", "Confirm or cancel the institutional login from the paired client's card.") };
    }
    const denied = permission(card, optionId, input);
    if (denied) return denied;
    return answer(card, optionId, null, "option");
  }

  if (cards.length > 1) {
    const structured = structuredReply(input.understanding);
    if (structured.reply || cards.some(card => optionOf(card, text) !== null)) {
      return { kind: "clarify", cardId: null,
        reply: reply(input, "当前有多项待确认操作，请使用卡片按钮或带上任务号（例如 #任务号 2）指明一项。", "More than one interaction is pending; use a card control or include the task id (for example #task 2) to name one.") };
    }
    return { kind: "followup", reason: structured.reason ?? "not-a-reply", cardId: null };
  }

  const card = cards[0]!;
  const optionId = optionOf(card, text);
  if (optionId) {
    if (isReadingStage(card.data?.readingStage) && card.data!.readingStage === "login") {
      return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "login-needs-button",
        reply: reply(input, "请在已配对的客户端卡片中确认或取消机构登录。", "Confirm or cancel the institutional login from the paired client's card.") };
    }
    const denied = permission(card, optionId, input);
    if (denied) return denied;
    return answer(card, optionId, null, "option");
  }

  const structured = structuredReply(input.understanding);
  if (!structured.reply) return { kind: "followup", reason: structured.reason ?? "not-a-reply", cardId: card.id };

  if (isReadingCard(card)) {
    if (card.data!.readingStage === "login" && structured.reply.kind !== "text") {
      return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "login-needs-button",
        reply: reply(input, "请在已配对的客户端卡片中确认或取消机构登录。", "Confirm or cancel the institutional login from the paired client's card.") };
    }
    // A reading card has no free-text field: an unrelated request/question stays a conversation message.
    return { kind: "followup", reason: "not-a-reply", cardId: card.id };
  }

  if (card.kind === "approval") {
    if (structured.reply.kind === "text") return { kind: "followup", reason: "not-a-reply", cardId: card.id };
    if (structured.reply.kind === "conflict") {
      return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "ambiguous-intent",
        reply: reply(input, "这句话既像确认又像取消，未执行任何操作。", "That message both confirms and cancels; nothing was executed.") };
    }
    const ids = structured.reply.kind === "confirmation" ? ["approve"] : ["cancel", "reject"];
    const optionId = protocolOption(card, ids);
    if (!optionId) {
      return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "no-protocol-option",
        reply: reply(input, "当前待确认卡片没有可执行的确认选项，未执行任何操作。", "The pending approval has no executable confirmation option; nothing was executed.") };
    }
    const denied = permission(card, optionId, input);
    if (denied) return denied;
    return answer(card, optionId, null, "structured-reply");
  }

  if (!card.allowText) return { kind: "followup", reason: "not-a-reply", cardId: card.id };
  if (structured.reply.kind === "conflict") {
    return { kind: "refused", cardId: card.id, taskId: card.taskId, reason: "ambiguous-intent",
      reply: reply(input, "这句话既像确认又像取消，未执行任何操作。", "That message both confirms and cancels; nothing was executed.") };
  }
  return answer(card, null, text, "structured-reply");
}
