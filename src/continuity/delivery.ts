import { requestMentionsProtocol, sanitizeDeliveredText } from "../answer/presentation";
import { personSaid, hostSay } from "../engine/host";
import { topicPointer } from "../recent-topic";
import { db } from "../store";
import type { Frame, ThreadRow } from "../types";
import type { ContinuityDecision } from "./host";

/**
 * Durable delivery for a structured continuity answer.
 *
 * Continuity decides; it does not write. This is the one place a local decision becomes thread
 * rows, so a structured request and the ordinary intake path agree about what a notice, a
 * recollection or a record answer looks like. Dispatch decisions (`L1`, `continue`, `none`) are
 * not local answers: the caller queues or routes them instead.
 */
export type LocalContinuityDecision = Extract<ContinuityDecision, { path: "L0" | "clarify" | "L2" | "notice" }>;

export interface ContinuityDelivery {
  /** The person's message, written where it was typed. */
  row: ThreadRow;
  /** What the person reads. */
  answer: ThreadRow;
}

export interface ContinuityDeliveryInput {
  /** The message as the person sent it. */
  text: string;
  /** The conversation root whose thread receives the rows; null means Home. */
  rootId?: string | null;
  decision: LocalContinuityDecision;
}

/**
 * One answer row, pointed at the topic it came from rather than at the conversation.
 *
 * The pointer is the snapshot's own filter: a row that starts with `topic:` is an answer about the
 * record, not new work the next turn should read as a person's message. Host text goes through the
 * same delivery cleaner as every other answer.
 */
function answerRow(
  text: string,
  taskId: string | null,
  topicId: string,
  author: "person" | "host",
  frame: Frame | null,
): ThreadRow {
  let delivered = text;
  if (author === "host") {
    const task = taskId ? db().task(taskId) : null;
    const latest = taskId
      ? db().threadFor([task?.rootId || taskId], 20).filter((row) => row.author === "person").at(-1)?.text ?? ""
      : "";
    delivered = sanitizeDeliveredText(text, {
      preserveProtocol: requestMentionsProtocol([latest, task?.goal ?? "", task?.title ?? ""].join("\n")),
      preserveCode: true,
      root: task?.cwd ?? null,
    });
  }
  return db().addThread({
    author,
    kind: "say",
    text: delivered,
    taskId,
    cardId: null,
    pointer: topicPointer(topicId),
    delivery: "sent",
    quote: null,
    frame,
    attachments: null,
  });
}

/** The span records the branch the same way the old local-intake delivery did. */
function finish(decision: LocalContinuityDecision): void {
  if (decision.path === "notice") {
    decision.span.fallback(decision.reason);
    decision.span.markAnswer();
    decision.span.markAccept();
    decision.span.finish("ok");
    return;
  }
  if (decision.path === "L2") {
    decision.span.setPath("L2");
    decision.span.markAnswer();
    decision.span.markAccept();
    decision.span.finish("ok");
    return;
  }
  decision.span.setPath("L0");
  decision.span.markAnswer();
  decision.span.finish("ok");
}

export function deliverContinuityDecision(input: ContinuityDeliveryInput): ContinuityDelivery {
  const rootId = input.rootId ?? null;
  const decision = input.decision;
  const newFrame: Frame | null = rootId
    ? { decision: "new", taskId: rootId, reason: "new", confidence: 1, alt: null, noteId: null }
    : null;

  if (decision.path === "notice") {
    const row = personSaid(input.text, rootId, null, newFrame);
    const answer = answerRow(decision.text, rootId, "notice", "host", null);
    finish(decision);
    return { row, answer };
  }

  if (decision.path === "L2") {
    // A record answer is a report: it is delivered text with citations, not the question itself, and
    // it must not be re-read as a recollection on the next turn.
    const row = personSaid(input.text, rootId, null, newFrame);
    const answer = hostSay(decision.text, rootId, "report");
    finish(decision);
    return { row, answer };
  }

  const topicId = decision.path === "L0" ? decision.topic.topicId : "clarify";
  const frame: Frame | null = rootId
    ? { decision: "continue", taskId: rootId, reason: "context", confidence: 1, alt: null, noteId: null }
    : null;
  const row = answerRow(input.text, rootId, topicId, "person", frame);
  const answer = answerRow(decision.text, rootId, topicId, "host", null);
  finish(decision);
  return { row, answer };
}
