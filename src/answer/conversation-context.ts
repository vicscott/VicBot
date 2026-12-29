import { grantForContext } from "../context/scope";
import { talkProjectMeta } from '../context/talk-project';
import { projectScope } from '../recent-topic';
import { db } from "../store";
import type { Actor, IntakeOptions } from "../engine/tasks";
import type { Task } from "../types";
import type { SemanticConversationContext } from "../semantics/types";
import { historyAccess } from "./access";
import { configuredMemoryEpoch } from "./epoch";
import {
  CONVERSATION_LIMITS,
  conversationProjection,
  type ConversationProjection,
  type ConversationStateInput,
  type ProjectionTopic,
} from "./conversation-state";
import { channelGrant } from "./store";

/**
 * The one place a planner and the delivery path derive the answer window of a message.
 *
 * The derivation is the personal-query access rule: an external chat and a notify device never
 * receive the owner's answer state, a context the channel cannot write is not a window, and the
 * grant is the same channel-bound grant the answer snapshots were recorded under. `conversationInput`
 * exists so the two paths cannot disagree about which window a turn belongs to.
 */

/** View bounds accepted by `SemanticConversationContext`; the projection supplies fewer. */
const MAX_CONTEXT_VIEWS = 4;
const MAX_CONTEXT_COUNT = 2_000;
const MAX_CONTEXT_FOCUS = 40;

/** The readable part of a surface name. The digest after it covers the full device and scope. */
const CHANNEL_LABEL_CHARS = 32;

function channelDigest(device: string, scope: string): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify([device, scope])).digest("hex").slice(0, 16);
}

/**
 * A stable partition for the reading surface.
 *
 * The window's own device field is the task's actor device, which is `daemon` for Home; it therefore
 * cannot separate two owner devices reading Home. The actor's device and scope are part of the
 * surface name instead, so one device or a narrower grant never reads another's on-screen answer.
 * The digest binds the full device and scope, so two long device names that share a readable prefix
 * still name different surfaces after the label is bounded for storage.
 */
export function conversationChannel(actor: Actor): string {
  const device = actor.device.replace(/\s+/g, " ").trim() || "host";
  return `${device.slice(0, CHANNEL_LABEL_CHARS)}:${actor.scope}:${channelDigest(device, actor.scope)}`;
}

/** The root task of a conversation; a child task's answer belongs to the same window as its root. */
function conversationRoot(task: Task | null): Task | null {
  if (!task) return null;
  if (task.rootId === task.id) return task;
  return db().task(task.rootId) ?? task;
}

/**
 * The answer window for one explicit conversation, or null when this surface cannot have one.
 *
 * A child task resolves to its root because that is the conversation the person is looking at. The
 * grant still comes from the requested task, never from the root: a child may hold less authority
 * than its parent, and normalizing the conversation must not widen it.
 */
export function conversationInputFor(
  requested: string | null | undefined,
  actor: Actor,
  opts: Pick<IntakeOptions, "parallel" | "conversationId"> = {},
): ConversationStateInput | null {
  if (actor.scope === "notify") return null;
  const here = conversationRoot(requested ? db().task(requested) : null);
  // The first message has no execution yet. Use the persisted selection from
  // talk.create so this turn cannot pick candidates from a general window.
  const meta=!requested && opts.conversationId && actor.scope==='full' ? talkProjectMeta(opts.conversationId,actor) : null;
  const opening=meta?.project && meta.projectId ? {id:meta.projectId,label:meta.project,bound:true as const} : undefined;
  const { allowed, external } = historyAccess(here, actor, opts.parallel, opening);
  if (external) return null;
  // A context this channel may not continue is not a window. A missing pointer is not a window
  // either: a stale task id cannot turn into the Home partition.
  if (requested && !allowed(here)) return null;
  const grant = channelGrant(grantForContext(requested ?? null, actor.scope), actor.device, actor.scope, opts.parallel);
  if(opening)grant.scopes.push(projectScope(opening.label));
  if (!grant.knowledge || !grant.caps.retrieve || !grant.caps.read || !grant.caps.cite) return null;
  return {
    grant,
    // Direct Talk answers can have a durable conversation without an execution.
    // Give those answers a private window, separate from Home and every other Talk.
    ...(opts.conversationId && !here ? { talkWindow: opts.conversationId } : {}),
    contextTaskId: here?.id ?? null,
    channel: conversationChannel(actor),
    parallel: opts.parallel ?? null,
    memoryEpoch: configuredMemoryEpoch(),
    allowTask: allowed,
  };
}

/**
 * The answer window a message belongs to, or null when the same rule as personal execution refuses
 * that surface. An explicit task is always a window; a fresh message cannot continue the context it
 * was looking at, so its old pointer is not one. The delivery path passes the new task id after the
 * fresh turn is promoted, while the understand request suppresses a prior window itself.
 */
export function conversationInput(opts: IntakeOptions, actor: Actor): ConversationStateInput | null {
  if (opts.fresh && opts.context && !opts.taskId) return null;
  const requested = opts.taskId ?? (!opts.fresh ? opts.context ?? null : null);
  return conversationInputFor(requested, actor, opts);
}

function contextCount(value: number | null, fallback: number): number {
  if (value === null || !Number.isFinite(value)) return Math.max(0, Math.min(MAX_CONTEXT_COUNT, fallback));
  return Math.max(0, Math.min(MAX_CONTEXT_COUNT, Math.floor(value)));
}

function contextFocus(projection: ConversationProjection, topic: ProjectionTopic, count: number): number | null {
  const focused = projection.focus &&
    !projection.focus.unavailable &&
    projection.focus.snapshotId === topic.snapshotId &&
    projection.focus.kind === topic.kind
    ? projection.focus.position
    : null;
  const position = focused ?? (topic.positions.length === 1 ? topic.positions[0]! : null);
  if (position === null || !Number.isInteger(position)) return null;
  if (position < 1 || position > Math.min(count, MAX_CONTEXT_FOCUS)) return null;
  return position;
}

/** True when the delivered body showed every position the view could show. */
function wholeView(topic: ProjectionTopic): boolean {
  if (topic.total === null) return false;
  const shown = Math.min(topic.total, CONVERSATION_LIMITS.positionsPerTopic);
  return topic.positions.length >= shown && topic.positions.every((position, index) => position === index + 1);
}

/**
 * The host-written label for one view. It stays structured: an answer kind, a focused position and
 * a comparison's positions. It never quotes a title or a message, and a valid list keeps its plain
 * intent label so an older caller sees the same value it always did. A detail is labelled with its
 * position and the size of the list it belongs to, and a list that shares its snapshot with an
 * opened detail is marked as the list, so a planner can name the list slot instead of the detail.
 */
function viewSubject(projection: ConversationProjection, topic: ProjectionTopic, focus: number | null): string {
  if (topic.unavailable) return `${topic.intent} unavailable (${topic.unavailable})`.slice(0, 200);
  const compared = projection.comparison && !projection.comparison.unavailable && projection.comparison.snapshotId === topic.snapshotId
    ? projection.comparison.positions
    : [];
  const parts: string[] = [topic.intent];
  const kind: string[] = topic.kind !== topic.intent ? [topic.kind] : [];
  if (compared.length >= 2) {
    parts.push(...kind, `comparison ${compared.map((position) => `#${position}`).join(",")}`);
  } else if (topic.kind === "source-lookup") {
    const identity = focus !== null ? topic.items.find((item) => item.position === focus)?.identity : undefined;
    const position = focus !== null
      ? [`#${focus}${topic.total !== null ? ` of ${topic.total}` : ""}`]
      : [];
    parts.push(...kind, ...position, ...(identity ? [identity] : []));
  } else {
    const opened = projection.topics.some((entry) =>
      entry.snapshotId === topic.snapshotId && entry.kind === "source-lookup" && !entry.unavailable,
    );
    if (opened) parts.push(...kind, "list");
    if (topic.positions.length && !wholeView(topic)) {
      parts.push(`shows ${topic.positions.map((position) => `#${position}`).join(",")}`);
    }
  }
  return parts.join(" ").slice(0, 200);
}

/**
 * The bounded structured form of the window for `understand`.
 *
 * Views keep the projection's newest-first order, so a model naming `view: 2` names the same answer
 * the delivery path recorded. A view contributes its count, a single focused position and a
 * host-written subject (answer kind, shown positions, comparison positions, or the focused verified
 * identifier); it never contributes a title, snippet, message or transcript. An unavailable view
 * keeps its slot with a zero count rather than renumbering the views around it.
 */
export function conversationContext(
  input: ConversationStateInput,
  projection: ConversationProjection = conversationProjection(input),
): SemanticConversationContext | undefined {
  const views: NonNullable<SemanticConversationContext["views"]> = [];
  const lost: string[] = [];
  for (const [index, topic] of projection.topics.slice(0, MAX_CONTEXT_VIEWS).entries()) {
    if (topic.unavailable) {
      lost.push(`view ${index + 1} unavailable (${topic.unavailable})`);
      views.push({ view: index + 1, count: 0, focus: null });
      continue;
    }
    const count = contextCount(topic.total, topic.positions.length);
    const focus = contextFocus(projection, topic, count);
    views.push({
      view: index + 1,
      count,
      focus,
      subject: viewSubject(projection, topic, focus),
    });
  }
  if (!views.length) return undefined;
  return {
    ...(input.contextTaskId ? { taskId: input.contextTaskId } : {}),
    // A zero-count slot preserves the view numbering; this label says why it cannot be used.
    ...(lost.length ? { subject: lost.join("; ") } : {}),
    views,
  };
}
