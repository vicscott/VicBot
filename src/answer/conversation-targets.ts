/**
 * The host's per-turn conversation-target projection and its cross-time reauthorization.
 *
 * A semantic follow-up may only name a target code this turn's host projection offered. This module
 * builds that projection from the current conversation: the conversation itself and the most recent
 * delivered posts, in row order, including a message where the person sent images directly. It then
 * rechecks the named target after model inference against the same device, parallel lane, project,
 * current task, permission revision, memory epoch and source/message version.
 *
 * Three rules shape the projection.
 *
 * A code is opaque and per-turn. `c1` is the conversation and `p1`, `p2`, ... are delivered posts in
 * newest-first row order. A WeChat lane also offers `h1`: the newest delivered post of the immediately
 * preceding eligible root, so two consecutive forwards are two roots but still one readable history.
 * A number is a slot, not an index into a filtered list: a withdrawn message, a missing source or any
 * other invalid slot leaves its code and slot absent rather than moving a later post into it. A new
 * post delivered after capture does not renumber an existing code either.
 *
 * The cross-root target is read-only. It exists only when the previous root is the same WeChat device,
 * parallel lane, project and grant revision as this turn; it keeps its own real task id, source id and
 * image positions. It is never removable, so a media/diagnosis follow-up cannot borrow the current
 * conversation's confirmation path to delete or write in another task. Repeated host bindings of one
 * saved source are one previous target, and they never become a second code that displaces the
 * previous article. The prior-root scan is a bounded recent-task window, never a library-wide query,
 * and it orders candidates by task creation/forward order rather than by the last completion or edit
 * time.
 *
 * Only host-safe text reaches the model. A target owns a host task id, row id, source id and version
 * fingerprints; `conversationRequestCandidates` receives only code, kind and a bounded host-written
 * label. `conversationTargetCandidates` additionally marks each code as this turn's request target
 * and records its current/previous/delivered role, so a legacy conversation id can never be read as
 * a request target. Source titles are reduced to a single line with URLs and attachment paths
 * removed, no message body is ever copied, and the conversation's own goal/title is not used as a
 * label. Source image numbers are the original 1-based positions, so a blank or failed image leaves
 * a real gap instead of being compacted.
 *
 * The window is an authorization, not a cache. `captureConversationTargets` records when it was
 * authorized; `revalidateConversationTarget` refuses a fresh boundary, a notify device, a missing
 * context, a closed/replaced task, another device or parallel lane, a changed project, a changed
 * grant or memory epoch, an expired window, an unknown code, a withdrawn message and a removed or
 * changed source. It never resolves a refused code against a neighbouring post.
 *
 * Intake wiring (the supervisor owns the calls):
 * 1. Before `understandIncoming`, capture and keep the window server-side:
 *    `const captured = captureConversationTargets(opts, actor);`
 *    `if (captured.kind === "captured") candidates.push(...conversationTargetCandidates(captured.window));`
 * 2. After the model result, call `revalidateConversationTarget(window, code, opts, actor)` before
 *    `resolveConversationRequest`; if it resolves, substitute it with
 *    `withRevalidatedConversationTarget(window, target)` and pass
 *    `conversationRequestTargets(...)` plus `current: window.currentCode`. A refusal executes nothing.
 * 3. Pass the resulting target and its `mediaOrdinals` to the media host. When the media host derives
 *    its access from the window's task, `resolvedConversationTargetWindow(window, target)` scopes the
 *    sub-window to that target's own task without changing its authorization or expiry. A delivered
 *    preview's separate confirmation entry is registered by the supervisor's confirmation registry;
 *    this module deliberately does not create, register or consume one.
 */
import { grantForContext, permissionDigest, roleOfTask } from "../context/scope";
import type { Actor, IntakeOptions } from "../engine/tasks";
import { projectForTask } from "../wake/memory";
import { db } from "../store";
import type { SavedSource, Scope, Task, ThreadRow } from "../types";
import { conversationRequestCandidates, type ConversationRequestTarget } from "./conversation-request";
import type { ConversationRequestTargetKind, SemanticCandidate, SemanticConversationTargets } from "../semantics/types";
import { configuredMemoryEpoch } from "./epoch";
import { historyAccess } from "./access";
import { channelGrant } from "./store";

/** A follow-up code is bound to the turn that offered it, not to a long-lived conversation. */
export const CONVERSATION_TARGET_WINDOW_TTL_MS = 10 * 60_000;

/** One model-facing candidate list is bounded; the host projection is bounded at the same size. */
export const CONVERSATION_TARGET_LIMIT = 20;

/** A bounded recent-task window for the preceding WeChat root; never a library-wide scan. */
export const CONVERSATION_PRIOR_ROOT_SCAN = 80;

/** The code for the preceding root's newest delivered post. It is not a local p-slot. */
const PRIOR_POST_CODE = "h1";

/** Only a WeChat conversation is one person's sequence of sibling roots. */
import { failedWechatRead } from '../wechat-recovery';
const WECHAT_DEVICE = /^(?:wecom-kf|wechat):/;

/** The transcript scan is bounded by rows, never by a re-sorted task list. */
const MAX_THREAD_ROWS = 80;

/** The request validator allows media positions up to 40; positions are never renumbered. */
const MAX_MEDIA_ORDINAL = 40;

const MAX_TITLE_CHARS = 120;

/** Structural options the projection reads. A full `IntakeOptions` is accepted unchanged. */
export type ConversationTargetOptions = Pick<IntakeOptions, "taskId" | "context" | "fresh" | "parallel">;

/** Why a projection or a later recheck refused to offer or resolve a target. */
export type ConversationTargetFailure =
  | "fresh"
  | "notify"
  | "no-context"
  | "context-missing"
  | "task-replaced"
  | "channel-changed"
  | "project-changed"
  | "grant-changed"
  | "memory-changed"
  | "authorization-expired"
  | "stale-window"
  | "unknown-code"
  | "message-withdrawn"
  | "message-changed"
  | "message-moved"
  | "source-missing"
  | "source-changed"
  | "target-changed";

/**
 * One host target. The identity fields stay on the server; `conversationRequestTargets` and
 * `conversationTargetCandidates` are the only projections meant for request resolution and the model.
 */
export interface CapturedConversationTarget {
  /** The per-turn code offered to the model. It is never a task, row, source or URL. */
  code: string;
  kind: ConversationRequestTargetKind;
  /** The conversation root this target belongs to. Host-only. */
  taskId: string;
  /** A bounded host-written label; never a message body, URL, path or id. */
  title: string;
  sourceId: string | null;
  /** True for a host-delivered post; a person's direct image message is not a preview. */
  delivered: boolean;
  current: boolean;
  previous: boolean;
  /** Original 1-based image positions. Empty means no media was projected for this target. */
  mediaOrdinals: readonly number[];
  removable: boolean;
  /** Host-only provenance. */
  origin: "conversation" | "forwarded-post" | "image-message";
  /** The thread row this target names, or null for the conversation. Host-only. */
  rowId: number | null;
  /** Digest of the source identity that the label and image positions came from. Host-only. */
  sourceVersion: string | null;
  /** Digest of the message attachments that the image positions came from. Host-only. */
  messageVersion: string | null;
  /** Host-only digest for this target's own task, used by a resolved sub-window. */
  permission?: string;
}

/** The authorization window captured before inference. Keep it server-side. */
export interface ConversationTargetWindow {
  version: 1;
  /** When this projection was authorized. */
  at: number;
  expiresAt: number;
  actorDevice: string;
  actorScope: Scope;
  parallel: string | null;
  projectId: string;
  /** The exact task the turn is in; a child task is not widened to its root. */
  taskId: string;
  rootTaskId: string;
  /** Digest of the channel-bound grant at authorization time. */
  permission: string;
  memoryEpoch: string;
  /** Host-only. Failed readings often have no delivered preview to use as a post target. */
  recoveryCandidates?: readonly { taskId: string; permission: string; request: string; sourceId: string; version: string; attempt: string }[];
  readingHistory?: readonly { taskId: string; permission: string; request: string; sourceId: string; version: string }[];
  targets: readonly CapturedConversationTarget[];
  /** The code an omitted request defaults to: newest valid post, otherwise the conversation. */
  currentCode: string;
  /** The previous post: the second valid local post, else the preceding eligible root's post. */
  previousCode: string | null;
  /** Codes of posts the host actually delivered in this projection; newest first. */
  deliveredCodes?: readonly string[];
}

export type ConversationTargetCapture =
  | { kind: "captured"; window: ConversationTargetWindow }
  | { kind: "refused"; reason: ConversationTargetFailure };

export type ConversationTargetRevalidation =
  | { kind: "resolved"; target: CapturedConversationTarget }
  | { kind: "refused"; reason: ConversationTargetFailure };

/**
 * Injectable host seams. Tests can supply a temporary store, a clock or a permission source;
 * production callers omit the argument and use the daemon's own store and grant.
 */
export interface ConversationTargetDeps {
  now?: () => number;
  task?: (id: string) => Task | null;
  threadRow?: (id: number) => ThreadRow | null;
  threadFor?: (taskIds: readonly string[], limit: number) => ThreadRow[];
  /** Bounded recent root candidates, newest first only as a retrieval convenience. */
  priorRoots?: (current: Task, limit: number) => Task[];
  savedSource?: (id: string) => SavedSource | null;
  articleBinding?: (rowId: number) => { taskId: string; sourceId: string } | null;
  withdrawnBeforeDelivery?: (rows: readonly ThreadRow[]) => ReadonlyMap<number, string>;
  access?: (task: Task | null, actor: Actor, parallel: string | null) => boolean;
  project?: (task: Task) => string;
  permission?: (contextTaskId: string, actor: Actor, parallel: string | null) => string | null;
  memoryEpoch?: () => string | null;
}

interface ResolvedDeps {
  now: () => number;
  task: (id: string) => Task | null;
  threadRow: (id: number) => ThreadRow | null;
  threadFor: (taskIds: readonly string[], limit: number) => ThreadRow[];
  priorRoots: (current: Task, limit: number) => Task[];
  savedSource: (id: string) => SavedSource | null;
  articleBinding: (rowId: number) => { taskId: string; sourceId: string } | null;
  withdrawnBeforeDelivery: (rows: readonly ThreadRow[]) => ReadonlyMap<number, string>;
  access: (task: Task | null, actor: Actor, parallel: string | null) => boolean;
  project: (task: Task) => string;
  permission: (contextTaskId: string, actor: Actor, parallel: string | null) => string | null;
  memoryEpoch: () => string | null;
}

function resolveDeps(deps: ConversationTargetDeps = {}): ResolvedDeps {
  return {
    now: deps.now ?? (() => Date.now()),
    task: deps.task ?? ((id) => db().task(id)),
    threadRow: deps.threadRow ?? ((id) => db().threadRow(id)),
    threadFor: deps.threadFor ?? ((ids, limit) => db().threadFor([...ids], limit)),
    priorRoots: deps.priorRoots ?? ((_current, limit) => db().tasks(limit)),
    savedSource: deps.savedSource ?? ((id) => db().savedSource(id)),
    articleBinding: deps.articleBinding ?? ((rowId) => db().articleBinding(rowId)),
    withdrawnBeforeDelivery: deps.withdrawnBeforeDelivery ?? ((rows) => db().withdrawnBeforeDelivery(rows)),
    access: deps.access ?? ((task, actor, parallel) => !!task && historyAccess(task, actor, parallel ?? undefined).allowed(task)),
    project: deps.project ?? ((task) => projectForTask(task).id),
    permission: deps.permission ?? ((contextTaskId, actor, parallel) => {
      if (actor.scope === "notify") return null;
      const grant = channelGrant(grantForContext(contextTaskId, actor.scope), actor.device, actor.scope, parallel);
      if (!grant.knowledge || !grant.caps.read || !grant.caps.retrieve || !grant.caps.cite) return null;
      return permissionDigest(grant);
    }),
    memoryEpoch: deps.memoryEpoch ?? (() => configuredMemoryEpoch() ?? "0"),
  };
}

function hash(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * A label the model may see. A source title is host-written text, but it can still contain a URL,
 * a signed link or an attachment path; those are removed rather than copied into a prompt.
 */
function safeTitle(value: string | null | undefined, fallback: string): string {
  const clean = (value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/(?:https?:\/\/|www\.|file:\/\/|data:)\S+/giu, " ")
    .replace(/(?:^|\s)(?:[A-Za-z]:\\\S*|~?\/\S+)/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return (clean || fallback).slice(0, MAX_TITLE_CHARS);
}

/** A prior-root label is distinct from an identical current source in the same candidate list. */
function priorTitle(title: string): string {
  return safeTitle(`previous · ${title}`, "previous delivered post");
}

/** 1-based positions in the source's own image list; a blank entry leaves a real gap. */
function sourceImageOrdinals(source: SavedSource): number[] {
  const images = source.articleMetadata?.images;
  if (!Array.isArray(images)) return [];
  const out: number[] = [];
  for (const [index, image] of images.entries()) {
    const ordinal = index + 1;
    if (ordinal > MAX_MEDIA_ORDINAL) break;
    if (typeof image !== "string" || !image.trim()) continue;
    out.push(ordinal);
  }
  return out;
}

/**
 * 1-based positions among the message's images, not among all attachments. A non-image file does
 * not shift the pictures the person counts; an image whose reference is missing leaves a real gap.
 */
function messageImageOrdinals(row: ThreadRow): number[] {
  const out: number[] = [];
  let position = 0;
  for (const ref of row.attachments ?? []) {
    if (!ref || typeof ref.mime !== "string" || !ref.mime.toLowerCase().startsWith("image/")) continue;
    position += 1;
    if (position > MAX_MEDIA_ORDINAL) break;
    if (typeof ref.id !== "string" || !ref.id) continue;
    out.push(position);
  }
  return out;
}

/** Stable identity of the source facts the label and positions came from; not an edit timestamp. */
function sourceVersion(source: SavedSource): string {
  return hash({
    version: 1,
    id: source.id,
    title: source.title ?? null,
    articleTitle: source.articleMetadata?.title ?? null,
    url: source.url,
    articleUrl: source.articleUrl ?? null,
    cover: source.articleMetadata?.coverImage ?? null,
    images: source.articleMetadata?.images ?? null,
  });
}

/** Stable identity of the message attachments. Message text and filenames are deliberately absent. */
function messageVersion(row: ThreadRow): string {
  return hash({
    version: 1,
    id: row.id,
    taskId: row.taskId,
    author: row.author,
    delivery: row.delivery,
    // Processing status is not image identity: a later vision note must not invalidate the
    // positions the person already saw. The bytes, MIME and ids are.
    attachments: (row.attachments ?? [])
      .filter((ref) => typeof ref.mime === "string" && ref.mime.toLowerCase().startsWith("image/"))
      .map((ref) => ({ id: ref.id, mime: ref.mime, bytes: ref.bytes })),
  });
}

interface PostSlot {
  /** The slot position in the unfiltered post sequence. It survives an invalid neighbour. */
  index: number;
  target: CapturedConversationTarget | null;
}

function rowIdOrder(a: ThreadRow, b: ThreadRow): number {
  return b.id - a.id;
}

/**
 * All post-like rows, newest first by transcript row id. A host row with an article binding is a
 * forwarded post; a person row carrying image attachments is a direct image message. Other rows do
 * not consume a post slot. Sorting is by row id only: `updatedAt` is an edit time and must never
 * reorder history.
 */
function postRows(root: Task, deps: ResolvedDeps): ThreadRow[] {
  return deps.threadFor([root.id], MAX_THREAD_ROWS)
    .filter((row) => {
      if (row.delivery !== "sent") return false;
      if (row.author === "person") return messageImageOrdinals(row).length > 0;
      if (row.author === "host") return deps.articleBinding(row.id) !== null;
      return false;
    })
    .sort(rowIdOrder);
}

/**
 * Build every post slot, including invalid ones, so codes and current/previous flags never slide.
 * A slot whose source is missing, whose message was withdrawn or whose binding points elsewhere keeps
 * its position and contributes no target.
 */
function postSlots(root: Task, deps: ResolvedDeps): PostSlot[] {
  const rows = postRows(root, deps);
  const withdrawn = deps.withdrawnBeforeDelivery(rows);
  return rows.map((row, index) => {
    const code = `p${index + 1}`;
    if (withdrawn.has(row.id)) return { index, target: null };
    if (row.author === "person") {
      const ordinals = messageImageOrdinals(row);
      if (!ordinals.length) return { index, target: null };
      return {
        index,
        target: {
          code,
          kind: "post",
          taskId: root.id,
          title: safeTitle(null, "image message"),
          sourceId: null,
          delivered: false,
          current: false,
          previous: false,
          mediaOrdinals: ordinals,
          removable: false,
          origin: "image-message",
          rowId: row.id,
          sourceVersion: null,
          messageVersion: messageVersion(row),
        },
      };
    }
    const binding = deps.articleBinding(row.id);
    if (!binding || binding.taskId !== root.id) return { index, target: null };
    const source = deps.savedSource(binding.sourceId);
    if (!source) return { index, target: null };
    return {
      index,
      target: {
        code,
        kind: "post",
        taskId: root.id,
        title: safeTitle(source.title ?? source.articleMetadata?.title, "delivered post"),
        sourceId: source.id,
        delivered: true,
        current: false,
        previous: false,
        mediaOrdinals: sourceImageOrdinals(source),
        removable: true,
        origin: "forwarded-post",
        rowId: row.id,
        sourceVersion: sourceVersion(source),
        messageVersion: null,
      },
    };
  });
}

function conversationTarget(rootId: string, current: boolean): CapturedConversationTarget {
  return {
    code: "c1",
    kind: "conversation",
    taskId: rootId,
    title: "current conversation",
    sourceId: null,
    delivered: false,
    current,
    previous: false,
    mediaOrdinals: [],
    removable: false,
    origin: "conversation",
    rowId: null,
    sourceVersion: null,
    messageVersion: null,
  };
}

/** The code an omitted target uses: the newest valid post, else the conversation. */
function currentCode(slots: readonly PostSlot[], conversation: CapturedConversationTarget): string {
  const first = slots[0]?.target;
  return first?.code ?? conversation.code;
}

/**
 * The previous post is the second-newest valid local post. When the local conversation has no second
 * valid post, the preceding eligible WeChat root's post is the previous article. An invalid local
 * newest slot never promotes another local post into its place.
 */
function previousCode(slots: readonly PostSlot[], prior: CapturedConversationTarget | null): string | null {
  const first = slots[0]?.target;
  const second = slots[1]?.target;
  if (first && second) return second.code;
  return prior?.code ?? null;
}

function targetFlags(slots: readonly PostSlot[]): CapturedConversationTarget[] {
  const current = slots[0]?.target;
  const previous = slots[1]?.target;
  return slots.flatMap((slot) => {
    const target = slot.target;
    if (!target) return [];
    return [{
      ...target,
      current: target === current && slot.index === 0,
      previous: target === previous && slot.index === 1 && !!current,
    }];
  });
}

/**
 * An external channel is bound to the exact device and parallel lane that created the conversation.
 * The history rule also permits legacy rows without a device; a target projection must not use that
 * older tolerance to widen a WeChat conversation to another lane.
 */
function channelBound(task: Task, actor: Actor, parallel: string | null): boolean {
  if (!historyAccess(task, actor, parallel ?? undefined).external) return true;
  const lane = (parallel ?? "").trim();
  return !!lane && task.meta.actorDevice === actor.device && task.meta.parallel === lane;
}

interface ContextResolution {
  ok: true;
  task: Task;
  root: Task;
  projectId: string;
  permission: string;
  epoch: string;
}

/** A root conversation that can own a target; drafts and children never do. */
function isConversationRoot(task: Task | null): task is Task {
  return !!task && task.parentId === null && task.rootId === task.id &&
    task.status !== "cancelled" && !task.meta.mergedInto &&
    task.meta.kind !== "semantic-intake" && task.meta.kind !== "semantic-preview";
}

/**
 * The earliest transcript row still in the bounded window. It is only a tie-breaker for tasks created
 * in the same millisecond: original forward order, not the completion time stored in `updatedAt`.
 */
function rootAnchor(taskId: string, deps: ResolvedDeps): number {
  const rows = deps.threadFor([taskId], MAX_THREAD_ROWS);
  return rows.length ? rows[0]!.id : Number.MAX_SAFE_INTEGER;
}

/**
 * The immediately preceding root in the same WeChat device, lane, project and grant revision. The
 * candidate window is bounded; selection is by creation/forward order and never by completion time.
 */
function priorRoots(
  root: Task,
  context: ContextResolution,
  actor: Actor,
  parallel: string,
  deps: ResolvedDeps,
): Task[] {
  if (!parallel || !WECHAT_DEVICE.test(actor.device)) return [];
  const anchors = new Map<string, number>();
  const anchor = (task: Task): number => {
    const known = anchors.get(task.id);
    if (known !== undefined) return known;
    const value = rootAnchor(task.id, deps);
    anchors.set(task.id, value);
    return value;
  };
  let currentAnchor: number | null = null;
  const currentOrder = (): number => currentAnchor ??= anchor(root);
  const candidates = deps.priorRoots(root, CONVERSATION_PRIOR_ROOT_SCAN)
    .filter((candidate) => candidate.id !== root.id)
    .filter((candidate) => isConversationRoot(candidate))
    .filter((candidate) => candidate.meta.actorDevice === actor.device)
    .filter((candidate) => (candidate.meta.parallel ?? "").trim() === parallel)
    .filter((candidate) => candidate.meta.actorScope === actor.scope)
    .filter((candidate) => deps.project(candidate) === context.projectId)
    .filter((candidate) => deps.access(candidate, actor, parallel))
    // A chat can resume its own channel's failed reading. The post/media projection
    // below still requires role equality and cannot inherit this exception.
    .filter(candidate => roleOfTask(candidate) === roleOfTask(root) ||
      (roleOfTask(root) === 'host' && roleOfTask(candidate) === 'researcher' && failedWechatRead(candidate)))
    .filter((candidate) => (candidate.meta.grantRev ?? "1") === (root.meta.grantRev ?? "1"))
    .filter((candidate) => {
      if (candidate.createdAt < root.createdAt) return true;
      if (candidate.createdAt > root.createdAt) return false;
      return anchor(candidate) < currentOrder();
    })
    .sort((a, b) => b.createdAt - a.createdAt || anchor(b) - anchor(a));
  return candidates;
}

/**
 * The preceding root contributes one post, `h1`. Repeated host rows for the same saved source are one
 * target, not several codes; the newest slot is selected. An invalid newest slot stays a gap: it never
 * promotes an older post from that root. The current root's matching source does not erase the
 * previous task's own identity: h1 still points at the previous task, so a media/diagnosis follow-up
 * cannot be re-pointed at the current duplicate.
 */
function priorPostTarget(
  previousRoot: Task | undefined,
  slots: readonly PostSlot[],
  context: ContextResolution,
  actor: Actor,
  opts: ConversationTargetOptions,
  deps: ResolvedDeps,
): CapturedConversationTarget | null {
  const parallel = (opts.parallel ?? "").trim();
  if (!parallel || !WECHAT_DEVICE.test(actor.device)) return null;
  if (!previousRoot) return null;
  // The newest slot is the only previous post. Older duplicate hostSay rows for the same source never
  // become h2/h3, and an invalid newest slot stays a gap instead of promoting one of them.
  const selected = postSlots(previousRoot, deps)[0]?.target ?? null;
  if (!selected) return null;
  return {
    ...selected,
    code: PRIOR_POST_CODE,
    title: priorTitle(selected.title),
    current: false,
    previous: !(slots[0]?.target && slots[1]?.target),
    // A previous root is readable for media and diagnosis only. Its source and row never become
    // removable through this turn's restricted confirmation path.
    removable: false,
    permission: deps.permission(previousRoot.id, actor, parallel) ?? context.permission,
  };
}

function resolveContext(
  opts: ConversationTargetOptions,
  actor: Actor,
  deps: ResolvedDeps,
): ContextResolution | { ok: false; reason: ConversationTargetFailure } {
  if (actor.scope === "notify") return { ok: false, reason: "notify" };
  if (opts.fresh) return { ok: false, reason: "fresh" };
  const requested = opts.taskId ?? opts.context ?? null;
  if (!requested) return { ok: false, reason: "no-context" };
  const task = deps.task(requested);
  if (!task) return { ok: false, reason: "context-missing" };
  if (task.status === "cancelled" || task.meta.mergedInto) return { ok: false, reason: "task-replaced" };
  // A plan branch must never offer the parent's images or removal targets.
  const root = task.parentId && task.planKey ? task : task.rootId && task.rootId !== task.id ? deps.task(task.rootId) : task;
  if (!root) return { ok: false, reason: "task-replaced" };
  if (root.status === "cancelled" || root.meta.mergedInto) return { ok: false, reason: "task-replaced" };
  // A channel this actor cannot read is not a target projection, even when the same device once saw
  // the conversation. The external-channel and project rules are the existing history rule.
  if (!channelBound(root, actor, opts.parallel ?? null) || !deps.access(root, actor, opts.parallel ?? null)) {
    return { ok: false, reason: "channel-changed" };
  }
  const projectId = deps.project(root);
  const permission = deps.permission(task.id, actor, opts.parallel ?? null);
  if (!permission) return { ok: false, reason: "grant-changed" };
  const epoch = deps.memoryEpoch() ?? "0";
  return {
    ok: true,
    task,
    root,
    projectId,
    permission,
    epoch,
  };
}

/**
 * Capture the current conversation's targets before model inference.
 *
 * `fresh`, a notify device and a missing or unreadable context are refusals rather than empty
 * projections: an empty list would invite a fallback to an older conversation. The result carries
 * the authorization time, exact task/root, device, parallel lane, project, permission digest, memory
 * epoch and the opaque codes. It contains no message body, URL, attachment path or database id in
 * any model-facing field.
 */
export function captureConversationTargets(
  opts: ConversationTargetOptions,
  actor: Actor,
  deps: ConversationTargetDeps = {},
): ConversationTargetCapture {
  const host = resolveDeps(deps);
  const context = resolveContext(opts, actor, host);
  if (!context.ok) return { kind: "refused", reason: context.reason };
  const now = host.now();
  const slots = postSlots(context.root, host);
  const conversation = { ...conversationTarget(context.root.id, !slots[0]?.target), permission: context.permission };
  const localTargets = targetFlags(slots).map((target) => ({ ...target, permission: context.permission }));
  const parallel = (opts.parallel ?? '').trim();
  const history = priorRoots(context.root, context, actor, parallel, host);
  const prior = priorPostTarget(history.find(item => roleOfTask(item) === roleOfTask(context.root)), slots, context, actor, opts, host);
  const readingAccess = historyAccess(context.root, actor, parallel);
  const readings = [context.root, ...history].flatMap(task => {
    if (task.id !== context.root.id && !readingAccess.allowed(task)) return [];
    if (task.meta.articleReading !== '1' || !task.meta.articleSourceId || !task.meta.articleRequestId) return [];
    const source = host.savedSource(task.meta.articleSourceId);
    const permission = host.permission(task.id, actor, parallel);
    return source && permission ? [{ taskId: task.id, permission, request: task.meta.articleRequestId, sourceId: source.id, version: sourceVersion(source),
      attempt: task.meta.readingAttempts ?? '', failed: failedWechatRead(task) }] : [];
  });
  const readingHistory = readings.filter(item => item.taskId !== context.root.id);
  const recoveryCandidates = readings.filter(item => item.failed);
  // Reserve the cross-root h1 slot: local posts fill the remaining budget newest-first, so h1 is
  // never truncated by a long local history. Slots keep their original codes; dropping an older
  // local target never renumbers a newer one.
  const localBudget = Math.max(0, CONVERSATION_TARGET_LIMIT - 1 - (prior ? 1 : 0));
  const targets = [conversation, ...localTargets.slice(0, localBudget), ...(prior ? [prior] : [])];
  const offeredPrior = prior && targets.includes(prior) ? prior : null;
  return {
    kind: "captured",
    window: {
      version: 1,
      at: now,
      expiresAt: now + CONVERSATION_TARGET_WINDOW_TTL_MS,
      actorDevice: actor.device,
      actorScope: actor.scope,
      parallel: opts.parallel ?? null,
      projectId: context.projectId,
      taskId: context.task.id,
      rootTaskId: context.root.id,
      permission: context.permission,
      memoryEpoch: context.epoch,
      recoveryCandidates,
      readingHistory,
      targets,
      currentCode: currentCode(slots, conversation),
      previousCode: previousCode(slots, offeredPrior),
      deliveredCodes: targets.filter((target) => target.delivered).map((target) => target.code),
    },
  };
}

/** Convenience for a caller that only needs the window; the detailed form reports the reason. */
export function captureConversationTargetWindow(
  opts: ConversationTargetOptions,
  actor: Actor,
  deps: ConversationTargetDeps = {},
): ConversationTargetWindow | null {
  const captured = captureConversationTargets(opts, actor, deps);
  return captured.kind === "captured" ? captured.window : null;
}

/** Host-side targets for `resolveConversationRequest`; never pass these straight to a model. */
export function conversationRequestTargets(window: ConversationTargetWindow): ConversationRequestTarget[] {
  return window.targets.map((target) => ({
    code: target.code,
    kind: target.kind,
    taskId: target.taskId,
    title: target.title,
    sourceId: target.sourceId,
    delivered: target.delivered,
    current: target.current,
    mediaOrdinals: target.mediaOrdinals,
    // A target from another root is readable, never removable: the confirmation entry must not
    // borrow this conversation's path to delete or write in a prior task. The h1 code is always
    // read-only even if a forged sub-window puts it under the previous root.
    removable: target.taskId === window.rootTaskId && target.code !== PRIOR_POST_CODE ? target.removable : false,
  }));
}

/** The only target shape a model may see: code, kind, a bounded safe label and its role flags. */
export function conversationTargetCandidates(window: ConversationTargetWindow): SemanticCandidate[] {
  const contract = conversationTargetContract(window);
  return conversationRequestCandidates(conversationRequestTargets(window)).map((candidate) => ({
    ...candidate,
    requestTarget: true,
    current: candidate.id === contract.current,
    previous: candidate.id === contract.previous,
    delivered: (contract.delivered ?? []).includes(candidate.id),
  }));
}

/**
 * The semantic contract of this turn's projection: current, previous and the actually delivered
 * set. The codes are opaque and per-turn; an empty target list means no request target is
 * authorized. The last operation is a receipt subject, not a target code, and is resolved by the
 * host's receipt store only after `subject: "last-operation"` is validated.
 */
export function conversationTargetContract(window: ConversationTargetWindow): SemanticConversationTargets {
  const codes = window.targets.map((target) => target.code);
  return {
    codes,
    current: codes.includes(window.currentCode) ? window.currentCode : null,
    previous: window.previousCode && codes.includes(window.previousCode) ? window.previousCode : null,
    delivered: window.targets.filter((target) => target.delivered).map((target) => target.code),
  };
}

export function conversationTargetByCode(window: ConversationTargetWindow, code: string | null | undefined): CapturedConversationTarget | null {
  if (typeof code !== "string" || !code) return null;
  return window.targets.find((target) => target.code === code) ?? null;
}

/**
 * A window with one code's target replaced by its revalidated form. Other codes, their positions and
 * the current/previous codes are untouched: a changed target must not silently move another post.
 */
export function withRevalidatedConversationTarget(
  window: ConversationTargetWindow,
  target: CapturedConversationTarget,
): ConversationTargetWindow {
  return { ...window, targets: window.targets.map((entry) => entry.code === target.code ? target : entry) };
}

/**
 * A host-only sub-window scoped to one target's own task. A media or diagnosis host that derives its
 * access from `window.taskId` can use this after revalidation without widening the projection; the
 * actor, lane, project permission, memory epoch and expiry are unchanged. It is not a removal grant:
 * a target from another root still reports `removable: false`, and a local target keeps its exact
 * turn task rather than being widened to the root.
 */
export function resolvedConversationTargetWindow(
  window: ConversationTargetWindow,
  target: CapturedConversationTarget,
): ConversationTargetWindow {
  const taskId = target.taskId === window.rootTaskId ? window.taskId : target.taskId;
  const readOnly = target.taskId !== window.rootTaskId || target.code === PRIOR_POST_CODE;
  const scoped = readOnly ? { ...target, removable: false } : target;
  return {
    ...window,
    taskId,
    rootTaskId: target.taskId,
    permission: target.permission ?? window.permission,
    targets: [scoped],
    currentCode: scoped.code,
    previousCode: null,
    deliveredCodes: scoped.delivered ? [scoped.code] : [],
  };
}

function revalidatedFlags(target: CapturedConversationTarget, slots: readonly PostSlot[]): Pick<CapturedConversationTarget, "current" | "previous"> {
  const current = slots[0]?.target;
  if (target.origin === "conversation") {
    return { current: !current, previous: false };
  }
  if (target.code === PRIOR_POST_CODE) {
    // A prior root's post is never this turn's current post. It is the previous article while this
    // conversation has no valid local pair p1+p2; a later local post makes that p2 the previous one.
    return { current: false, previous: !(slots[0]?.target && slots[1]?.target) };
  }
  const previous = slots[1]?.target;
  const same = (candidate: CapturedConversationTarget | null | undefined): boolean =>
    !!candidate && candidate.origin === target.origin && candidate.rowId === target.rowId;
  // A code is a fixed slot. Only p1 may become current and only p1/p2 may be previous, so deleting
  // the newest row cannot promote an older p2/p3 into its place. A genuinely new post inserted at
  // the top moves the old p1 to second, which is exactly the previous-post meaning.
  return {
    current: target.code === "p1" && same(current),
    previous: !!current && (target.code === "p1" || target.code === "p2") && same(previous),
  };
}

/**
 * Recheck one code after inference. Every check is against the live store and the same authorization
 * facts; a missing or changed object is a refusal with a specific reason, never a fallback to the
 * next post. The returned target is rebuilt from the verified current source/message, so its label and
 * original image positions describe what the media host will read, not a stale copy.
 */
export function revalidateConversationTarget(
  window: ConversationTargetWindow,
  code: string,
  opts: ConversationTargetOptions,
  actor: Actor,
  deps: ConversationTargetDeps = {},
): ConversationTargetRevalidation {
  if (!window || window.version !== 1 || !Array.isArray(window.targets)) return { kind: "refused", reason: "stale-window" };
  if (actor.scope === "notify") return { kind: "refused", reason: "notify" };
  if (opts.fresh) return { kind: "refused", reason: "fresh" };
  const requested = opts.taskId ?? opts.context ?? null;
  if (!requested) return { kind: "refused", reason: "no-context" };
  if (actor.device !== window.actorDevice
      || actor.scope !== window.actorScope
      || (opts.parallel ?? null) !== window.parallel) {
    return { kind: "refused", reason: "channel-changed" };
  }
  const host = resolveDeps(deps);
  const now = host.now();
  if (!Number.isFinite(window.at) || !Number.isFinite(now) || now < window.at || now - window.at > CONVERSATION_TARGET_WINDOW_TTL_MS) {
    return { kind: "refused", reason: "authorization-expired" };
  }
  if (requested !== window.taskId && requested !== window.rootTaskId) {
    return { kind: "refused", reason: "task-replaced" };
  }
  const task = host.task(window.taskId);
  if (!task || task.status === "cancelled" || task.meta.mergedInto) return { kind: "refused", reason: "task-replaced" };
  const root = task.rootId && task.rootId !== task.id ? host.task(task.rootId) : task;
  if (!root || root.id !== window.rootTaskId || root.status === "cancelled" || root.meta.mergedInto) {
    return { kind: "refused", reason: "task-replaced" };
  }
  if (host.project(root) !== window.projectId) return { kind: "refused", reason: "project-changed" };
  if (!channelBound(root, actor, opts.parallel ?? null) || !host.access(root, actor, opts.parallel ?? null)) {
    return { kind: "refused", reason: "channel-changed" };
  }
  const permission = host.permission(task.id, actor, opts.parallel ?? null);
  if (!permission || permission !== window.permission) return { kind: "refused", reason: "grant-changed" };
  if ((host.memoryEpoch() ?? "0") !== window.memoryEpoch) return { kind: "refused", reason: "memory-changed" };

  const stored = conversationTargetByCode(window, code);
  if (!stored) return { kind: "refused", reason: "unknown-code" };
  const crossRoot = stored.taskId !== window.rootTaskId;
  if (crossRoot) {
    const prior = host.task(stored.taskId);
    if (!prior || !isConversationRoot(prior)) return { kind: "refused", reason: "task-replaced" };
    if (prior.meta.actorDevice !== actor.device || prior.meta.actorScope !== actor.scope) {
      return { kind: "refused", reason: "channel-changed" };
    }
    if (host.project(prior) !== window.projectId) return { kind: "refused", reason: "project-changed" };
    if (!channelBound(prior, actor, opts.parallel ?? null) || !host.access(prior, actor, opts.parallel ?? null)) {
      return { kind: "refused", reason: "channel-changed" };
    }
    // A grant digest names its own conversation scope, so two sibling roots cannot have equal digests.
    // What must be equal is the authority behind them: role, revision, project and channel facts.
    if (roleOfTask(prior) !== roleOfTask(root)
        || (prior.meta.grantRev ?? "1") !== (root.meta.grantRev ?? "1")) {
      return { kind: "refused", reason: "grant-changed" };
    }
    const priorPermission = host.permission(prior.id, actor, opts.parallel ?? null);
    if (!priorPermission || (stored.permission !== undefined && stored.permission !== priorPermission)) {
      return { kind: "refused", reason: "grant-changed" };
    }
  }
  const slots = postSlots(root, host);
  if (stored.origin === "conversation") {
    if (crossRoot) return { kind: "refused", reason: "target-changed" };
    const flags = revalidatedFlags(stored, slots);
    return { kind: "resolved", target: { ...stored, ...flags } };
  }

  const row = stored.rowId === null ? null : host.threadRow(stored.rowId);
  if (!row || row.delivery !== "sent") return { kind: "refused", reason: "target-changed" };
  if (row.taskId !== stored.taskId) return { kind: "refused", reason: "message-moved" };
  if (row.author !== (stored.origin === "forwarded-post" ? "host" : "person")) {
    return { kind: "refused", reason: "target-changed" };
  }
  if (host.withdrawnBeforeDelivery([row]).has(row.id)) return { kind: "refused", reason: "message-withdrawn" };

  if (stored.sourceId) {
    const binding = host.articleBinding(row.id);
    if (!binding || binding.sourceId !== stored.sourceId || binding.taskId !== stored.taskId) {
      return { kind: "refused", reason: "target-changed" };
    }
    const source = host.savedSource(stored.sourceId);
    if (!source) return { kind: "refused", reason: "source-missing" };
    if (sourceVersion(source) !== stored.sourceVersion) return { kind: "refused", reason: "source-changed" };
    const ordinals = sourceImageOrdinals(source);
    return {
      kind: "resolved",
      target: {
        ...stored,
        title: stored.code === PRIOR_POST_CODE
          ? priorTitle(safeTitle(source.title ?? source.articleMetadata?.title, "delivered post"))
          : safeTitle(source.title ?? source.articleMetadata?.title, "delivered post"),
        mediaOrdinals: ordinals,
        // Revalidation never turns a prior-root target into a writable one, even if a caller forged
        // a window or a stale target claimed it was removable. A target captured from this root keeps
        // the read/write state it was offered with.
        removable: (crossRoot || stored.code === PRIOR_POST_CODE) ? false : stored.removable,
        ...revalidatedFlags(stored, slots),
      },
    };
  }

  if (messageVersion(row) !== stored.messageVersion) return { kind: "refused", reason: "message-changed" };
  const ordinals = messageImageOrdinals(row);
  if (!ordinals.length) return { kind: "refused", reason: "message-changed" };
  return {
    kind: "resolved",
    target: {
      ...stored,
      mediaOrdinals: ordinals,
      removable: (crossRoot || stored.code === PRIOR_POST_CODE) ? false : stored.removable,
      ...revalidatedFlags(stored, slots),
    },
  };
}
