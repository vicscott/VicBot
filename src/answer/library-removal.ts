/**
 * Cancel one saved source from a conversation.
 *
 * The semantic layer may say that a person wants to cancel a favourite and may echo one of the
 * host-issued target handles. It never supplies a library id, URL, task id, token, destination or
 * permission. Every authority decision is made here from live rows: the target task, its visible
 * source, the channel-bound grant, the exact source revision, the conversation owner and the memory
 * revision. A preview is a read-only proposal until the host has actually delivered its text as a
 * sent thread row; only then does `activateLibraryRemovalPreview` make its token confirmable.
 *
 * This is deliberately not a generic host action. The only executable operation is `removeSource`
 * for exactly one already-bound source, and a token is deleted before that call so a replay or two
 * simultaneous confirmations cannot remove twice.
 */
import { grantForContext, permissionDigest, type Grant } from "../context/scope";
import { isReadingTaskActive, readingTaskForSource } from "../reading-task";
import { conversationScope, ownerId, personalScope } from "../recent-topic";
import { db } from "../store";
import { removeSource } from "../library";
import type { Actor } from "../engine/tasks";
import type { SavedSource, Task } from "../types";
import { historyAccess } from "./access";
import { configuredMemoryEpoch } from "./epoch";
import { channelGrant } from "./store";

/** How long a delivered cancellation preview can be confirmed. */
export const LIBRARY_REMOVAL_TTL_MS = 10 * 60_000;
/** Bounded registry entries; each session has at most one live preview. */
export const LIBRARY_REMOVAL_PREVIEW_LIMIT = 128;
/** Same shape as the existing explicit `/confirm <code>` contract. */
const REMOVAL_TOKEN = /^[a-f0-9]{32}$/;

export type LibraryRemovalAction = "remove-source" | "confirm" | "decline";

/**
 * The structured part a validated semantic decision may provide. `target` is a host-issued handle
 * from `candidates`, never a database id. `all` and `ordinals` are refused because cancellation is
 * one exact source, not a bulk operation.
 */
export interface LibraryRemovalRequest {
  action: LibraryRemovalAction;
  target?: string | null;
  ordinals?: number[];
  all?: boolean;
}

/**
 * One authorized target the host may offer this turn. The model sees `target` only. `taskId` and
 * `sourceId` are host-side locators; this module still re-reads and re-checks both.
 */
export interface LibraryRemovalCandidate {
  target: string;
  taskId: string;
  /** Optional exact source when the target task owns more than one saved row. */
  sourceId?: string | null;
}

export interface LibraryRemovalOptions {
  /** The conversation the message belongs to; external channels must provide it. */
  context?: string | null;
  parallel?: string;
  /** A host-resolved target task, used only when the request omitted `target`. */
  targetTaskId?: string | null;
  /** The host-built candidate list for this turn. */
  candidates?: readonly LibraryRemovalCandidate[];
  language?: "zh" | "en";
  now?: number;
}

export type LibraryRemovalReason =
  | "invalid-request"
  | "not-allowed"
  | "target-unknown"
  | "target-ambiguous"
  | "target-changed"
  | "source-missing"
  | "source-owner-mismatch"
  | "source-version-changed"
  | "reading-in-progress"
  | "authorization-changed"
  | "memory-changed"
  | "expired"
  | "replayed"
  | "superseded"
  | "not-delivered"
  | "declined"
  | "none"
  | "remove-failed";

/** The source facts a preview names, without exposing the row id to the person. */
export interface LibraryRemovalSourceView {
  taskId: string;
  sourceId: string;
  title: string;
  version: string;
}

/** A displayed, not-yet-executable proposal. `token` is also the explicit confirmation code. */
export interface LibraryRemovalPreview {
  token: string;
  text: string;
  at: number;
  expiresAt: number;
  /** The exact conversation this preview belongs to. */
  context: string;
  target: string;
  source: LibraryRemovalSourceView;
}

export type LibraryRemovalPreparation =
  | { kind: "preview"; preview: LibraryRemovalPreview }
  | { kind: "clarify"; reason: LibraryRemovalReason; text: string }
  | { kind: "denied"; reason: LibraryRemovalReason; text: string };

export interface LibraryRemovalResult {
  /** True only when this call changed the Library. */
  removed: boolean;
  status: "removed" | "declined" | "denied" | "none";
  reason: LibraryRemovalReason | null;
  text: string;
  sourceId?: string;
  context?: string | null;
}

export type RemovalSourceResolution =
  | { ok: true; task: Task; source: SavedSource; version: string }
  | { ok: false; reason: "target-missing" | "target-ambiguous" | "source-missing" | "source-owner-mismatch" };

interface PendingRemoval {
  token: string;
  session: string;
  at: number;
  expires_at: number;
  device: string;
  scope: string;
  parallel: string | null;
  context: string;
  permission: string;
  memory_epoch: string;
  target: string;
  task_id: string;
  source_id: string;
  source_version: string;
  row_id: number;
  row_text: string;
  binding: string;
}

interface PreparedRemoval {
  device: string;
  scope: string;
  parallel: string | null;
  permission: string;
  memoryEpoch: string;
  binding: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS library_removal_preview (
  token TEXT PRIMARY KEY,
  session TEXT NOT NULL,
  at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  device TEXT NOT NULL,
  scope TEXT NOT NULL,
  parallel TEXT,
  context TEXT NOT NULL,
  permission TEXT NOT NULL,
  memory_epoch TEXT NOT NULL,
  target TEXT NOT NULL,
  task_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_version TEXT NOT NULL,
  row_id INTEGER NOT NULL,
  row_text TEXT NOT NULL,
  binding TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS library_removal_preview_session ON library_removal_preview(session);
`;

let ensured: unknown = null;

function handle() {
  const h = db().db;
  if (ensured !== h) {
    h.exec(SCHEMA);
    ensured = h;
  }
  return h;
}

/** A prepared preview object is usable for activation only in the process that created it. */
const prepared = new WeakMap<LibraryRemovalPreview, PreparedRemoval>();

function digest(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

function normalizedMemoryEpoch(): string {
  const value = configuredMemoryEpoch();
  return value && value.trim() ? value : "0";
}

function oneLine(value: string | null | undefined, limit = 120): string {
  const clean = (value ?? "").replace(/\s+/g, " ").trim();
  return clean.length > limit ? clean.slice(0, limit - 1) + "…" : clean;
}

function titleOf(source: SavedSource, language: "zh" | "en"): string {
  return oneLine(source.title) || (language === "zh" ? "这条资料" : "this source");
}

function sourceVersion(source: SavedSource): string {
  return String(source.updatedAt || source.createdAt);
}

function sourceRoot(source: SavedSource): string | null {
  if (source.rootId) return source.rootId;
  if (!source.taskId) return null;
  const task = db().task(source.taskId);
  return task ? task.rootId || task.id : null;
}

function sourceScope(source: SavedSource): string {
  const root = sourceRoot(source);
  return root ? conversationScope(root) : personalScope(ownerId());
}

/**
 * The source belongs to the same conversation root as the target task. A meta pointer alone is not
 * ownership: a source saved without task provenance (a personal Library row) cannot be reached from
 * a chat, and a source from another conversation cannot be borrowed by editing a task's pointer.
 */
function sourceOwnedByTask(source: SavedSource, task: Task): boolean {
  const sourceTask = source.taskId ? db().task(source.taskId) : null;
  const sourceRootId = source.rootId || sourceTask?.rootId || sourceTask?.id || null;
  const taskRootId = task.rootId || task.id;
  if (!sourceRootId || sourceRootId !== taskRootId) return false;
  if (source.taskId === task.id) return true;
  if (task.meta.articleSourceId === source.id) return true;
  return task.parentId === null && source.rootId === task.id;
}

function mayRemoveSource(source: SavedSource, grant: Grant): boolean {
  // Removal is a host-mediated Library write, not a worker write: the conversation's read grant
  // decides which saved rows it may name, and `historyAccess` has already bound the channel.
  return grant.knowledge === true
    && grant.caps.read === true
    && grant.caps.retrieve === true
    && grant.scopes.includes(sourceScope(source));
}

/**
 * Resolve one source from an explicit target task. A stale `articleSourceId` is a missing source,
 * never a reason to fall back to a different row; a conversation with several owned sources is
 * ambiguous unless the host supplied the exact source it displayed.
 */
export function resolveRemovalSourceForTask(taskId: string, sourceId?: string | null): RemovalSourceResolution {
  const task = db().task(taskId);
  if (!task) return { ok: false, reason: "target-missing" };
  const bound = (task.meta.articleSourceId ?? "").trim() || null;
  if (sourceId) {
    const source = db().savedSource(sourceId);
    if (!source) return { ok: false, reason: "source-missing" };
    // An explicit host candidate may name any source owned by this conversation, not only the
    // one currently bound as its article. The ownership check is the boundary, not the pointer.
    if (!sourceOwnedByTask(source, task)) return { ok: false, reason: "source-owner-mismatch" };
    return { ok: true, task, source, version: sourceVersion(source) };
  }
  if (bound) {
    const source = db().savedSource(bound);
    if (!source) return { ok: false, reason: "source-missing" };
    if (!sourceOwnedByTask(source, task)) return { ok: false, reason: "source-owner-mismatch" };
    return { ok: true, task, source, version: sourceVersion(source) };
  }
  const owned = db().savedSources(2000).filter((source) => sourceOwnedByTask(source, task));
  if (!owned.length) return { ok: false, reason: "source-missing" };
  if (owned.length > 1) return { ok: false, reason: "target-ambiguous" };
  const source = owned[0]!;
  return { ok: true, task, source, version: sourceVersion(source) };
}

function readingInProgress(source: SavedSource): boolean {
  const task = readingTaskForSource(source);
  return !!task && isReadingTaskActive(task.status);
}

interface RemovalAccess {
  grant: Grant;
  allowed: (task: Task | null) => boolean;
  external: boolean;
}

/** The same channel/project/permission gate the existing host-action preview uses. */
function removalAccess(context: Task, parallel: string | undefined, actor: Actor): RemovalAccess | null {
  if (actor.scope === "notify") return null;
  if (context.parentId || context.status === "cancelled" || context.meta.mergedInto) return null;
  const { allowed, external } = historyAccess(context, actor, parallel);
  if (!allowed(context)) return null;
  // A chat's own parallel is its channel binding. When the conversation has one, an omitted
  // parallel must not turn into "any chat on this device".
  if (external && context.meta.parallel && context.meta.parallel !== (parallel ?? "")) return null;
  const grant = channelGrant(grantForContext(context.id, actor.scope), actor.device, actor.scope, parallel);
  if (!grant.knowledge || !grant.caps.read || !grant.caps.retrieve) return null;
  return { grant, allowed, external };
}

function sessionKey(device: string, scope: string, parallel: string | null, context: string): string {
  return digest(["library-removal-session", device, scope, parallel ?? "", context]);
}

function previewBinding(input: {
  token: string;
  context: string;
  target: string;
  taskId: string;
  sourceId: string;
  sourceVersion: string;
  device: string;
  scope: string;
  parallel: string | null;
  permission: string;
}): string {
  return digest([
    "library-removal-preview-v1",
    input.token,
    input.context,
    input.target,
    input.taskId,
    input.sourceId,
    input.sourceVersion,
    input.device,
    input.scope,
    input.parallel ?? "",
    input.permission,
  ]);
}

function deliveredBinding(input: {
  token: string;
  context: string;
  sourceId: string;
  sourceVersion: string;
  permission: string;
  memoryEpoch: string;
  rowId: number;
  rowText: string;
}): string {
  return digest([
    "library-removal-delivered-v1",
    input.token,
    input.context,
    input.sourceId,
    input.sourceVersion,
    input.permission,
    input.memoryEpoch,
    input.rowId,
    input.rowText,
  ]);
}

function previewText(
  token: string,
  source: SavedSource,
  language: "zh" | "en",
): string {
  const title = titleOf(source, language);
  return language === "zh"
    ? `待确认：取消收藏《${title}》（尚未删除）。\n回复 /confirm ${token} 确认，或直接回复“确认取消收藏”。`
    : `Pending confirmation: remove “${title}” from the Library (nothing has been deleted yet).\nReply /confirm ${token} to confirm, or reply “confirm removal”.`;
}

function validationText(reason: LibraryRemovalReason, language: "zh" | "en"): string {
  const zh: Partial<Record<LibraryRemovalReason, string>> = {
    "invalid-request": "一次只能取消一条明确的收藏。",
    "not-allowed": "我无法在这个会话里取消这条收藏。没有删除任何内容。",
    "target-unknown": "我没有找到要取消的那条收藏，请说明具体是哪一条。",
    "target-ambiguous": "有多条收藏符合这个目标，请说明具体是哪一条。",
    "target-changed": "待确认的目标已经变了，请重新查看后再确认。",
    "source-missing": "这条收藏已经不在资料库中。",
    "source-owner-mismatch": "这个目标不属于当前会话的资料。",
    "source-version-changed": "这条收藏在预览后发生了变化，请重新查看后再确认。",
    "reading-in-progress": "这条资料正在阅读中，暂时不能取消收藏。",
    "authorization-changed": "权限已经变化，这次确认不能再执行。",
    "memory-changed": "资料库版本已经变化，这次确认不能再执行。",
    expired: "这次确认已经过期。",
    replayed: "这次确认已经执行过或已经失效。",
    superseded: "这条预览已经被后续消息取代，请重新查看后再确认。",
    "not-delivered": "我没有找到已经送达的那条预览，不能执行删除。",
    declined: "已取消本次操作，资料仍在资料库中。",
    none: "没有待确认的取消收藏操作。",
    "remove-failed": "取消失败，资料库没有完成删除。",
  };
  const en: Partial<Record<LibraryRemovalReason, string>> = {
    "invalid-request": "One explicit saved source can be removed at a time.",
    "not-allowed": "I cannot remove that saved source from this conversation. Nothing was deleted.",
    "target-unknown": "I couldn't find the saved source to remove. Please name the exact one.",
    "target-ambiguous": "More than one saved source matches that target. Please name the exact one.",
    "target-changed": "The target changed. Look at the result again before confirming.",
    "source-missing": "That saved source is no longer in the Library.",
    "source-owner-mismatch": "That target does not belong to the sources in this conversation.",
    "source-version-changed": "The saved source changed after the preview. Look at it again before confirming.",
    "reading-in-progress": "That source is being read right now, so it cannot be removed yet.",
    "authorization-changed": "Permissions changed, so this confirmation cannot run.",
    "memory-changed": "The Library revision changed, so this confirmation cannot run.",
    expired: "This confirmation expired.",
    replayed: "This confirmation already ran or is no longer valid.",
    superseded: "A later message replaced that preview. Look at the result again before confirming.",
    "not-delivered": "I couldn't find the delivered preview, so nothing was deleted.",
    declined: "The operation was cancelled. The source is still in the Library.",
    none: "There is no pending cancellation to confirm.",
    "remove-failed": "The removal did not complete, so the Library was left unchanged.",
  };
  return (language === "zh" ? zh[reason] : en[reason]) ?? (language === "zh" ? "没有执行任何操作。" : "Nothing was executed.");
}

/** Render a refusal/result reason for a host caller without exposing any row or token detail. */
export function removalValidationText(reason: LibraryRemovalReason, language: "zh" | "en"): string {
  return validationText(reason, language);
}

function resultText(reason: LibraryRemovalReason | null, language: "zh" | "en", title?: string): string {
  if (reason === null) {
    return language === "zh"
      ? `已取消收藏《${title ?? "这条资料"}》。`
      : `Removed “${title ?? "the saved source"}” from the Library.`;
  }
  return validationText(reason, language);
}

function outcome(reason: LibraryRemovalReason, language: "zh" | "en"): { kind: "clarify" | "denied"; reason: LibraryRemovalReason; text: string } {
  const clarify = reason === "target-unknown" || reason === "target-ambiguous" || reason === "source-missing";
  return { kind: clarify ? "clarify" : "denied", reason, text: validationText(reason, language) };
}

function invalidConfirmation(language: "zh" | "en", reason: LibraryRemovalReason = "invalid-request"): LibraryRemovalResult {
  return { removed: false, status: "denied", reason, text: validationText(reason, language) };
}

function pendingFrom(row: Record<string, unknown> | null): PendingRemoval | null {
  if (!row) return null;
  return {
    token: String(row.token),
    session: String(row.session),
    at: Number(row.at),
    expires_at: Number(row.expires_at),
    device: String(row.device),
    scope: String(row.scope),
    parallel: row.parallel === null || row.parallel === undefined ? null : String(row.parallel),
    context: String(row.context),
    permission: String(row.permission),
    memory_epoch: String(row.memory_epoch),
    target: String(row.target),
    task_id: String(row.task_id),
    source_id: String(row.source_id),
    source_version: String(row.source_version),
    row_id: Number(row.row_id),
    row_text: String(row.row_text),
    binding: String(row.binding),
  };
}

function pendingBySession(session: string): PendingRemoval | null {
  return pendingFrom(handle().query("SELECT * FROM library_removal_preview WHERE session = ?").get(session) as Record<string, unknown> | null);
}

function pendingByToken(token: string): PendingRemoval | null {
  return pendingFrom(handle().query("SELECT * FROM library_removal_preview WHERE token = ?").get(token) as Record<string, unknown> | null);
}

function deletePending(token: string): boolean {
  return handle().query("DELETE FROM library_removal_preview WHERE token = ?").run(token).changes === 1;
}

function newToken(): string {
  for (;;) {
    const token = crypto.randomUUID().replace(/-/g, "").toLowerCase();
    if (REMOVAL_TOKEN.test(token) && !pendingByToken(token)) return token;
  }
}

function pickCandidate(
  requested: string,
  candidates: readonly LibraryRemovalCandidate[],
): { candidate: LibraryRemovalCandidate } | { reason: "target-unknown" | "target-ambiguous" } {
  const matches = candidates.filter((candidate) => candidate.target.trim().toLowerCase() === requested.toLowerCase());
  if (!matches.length) return { reason: "target-unknown" };
  if (matches.length !== 1) return { reason: "target-ambiguous" };
  return { candidate: matches[0]! };
}

/**
 * Build a read-only preview for one exact source. No task, message, ledger row or source is written
 * here; `activateLibraryRemovalPreview` is the only doorway to a confirmable token.
 */
export function prepareLibraryRemoval(
  request: LibraryRemovalRequest,
  options: LibraryRemovalOptions,
  actor: Actor,
): LibraryRemovalPreparation {
  const language = options.language ?? "zh";
  const at = options.now ?? Date.now();
  if (request.action !== "remove-source") return outcome("invalid-request", language);
  if (request.all === true || (request.ordinals?.length ?? 0) > 0) return outcome("invalid-request", language);
  if (actor.scope === "notify") return outcome("not-allowed", language);

  const requested = (request.target ?? "").trim();
  let targetTask: Task | null = null;
  let candidate: LibraryRemovalCandidate | null = null;

  if (requested && requested.toLowerCase() !== "current") {
    const picked = pickCandidate(requested, options.candidates ?? []);
    if ("reason" in picked) return outcome(picked.reason, language);
    candidate = picked.candidate;
    targetTask = db().task(candidate.taskId);
    if (!targetTask) return outcome("target-unknown", language);
  } else {
    const context = options.context ? db().task(options.context) : null;
    targetTask = context ?? (options.targetTaskId ? db().task(options.targetTaskId) : null);
    if (!targetTask) return outcome("target-unknown", language);
    const matching = (options.candidates ?? []).filter((entry) =>
      entry.taskId === targetTask!.id
      && (!entry.sourceId || entry.sourceId === targetTask!.meta.articleSourceId),
    );
    if (matching.length === 1) candidate = matching[0]!;
    else if (matching.length > 1 && !targetTask.meta.articleSourceId) {
      // Without an explicit source or article binding, the resolver below decides whether the
      // task owns exactly one source; do not select an arbitrary candidate here.
      candidate = null;
    }
  }

  const context = options.context
    ? db().task(options.context)
    : db().task(targetTask.rootId || targetTask.id) ?? targetTask;
  if (!context) return outcome("not-allowed", language);
  const access = removalAccess(context, options.parallel, actor);
  if (!access) return outcome("not-allowed", language);
  // A customer-service chat must continue the conversation it is bound to; Home is not a channel
  // binding and cannot be used to reach an external conversation.
  if (access.external && !options.context) return outcome("not-allowed", language);
  if (!access.allowed(targetTask)) return outcome("not-allowed", language);
  if ((targetTask.rootId || targetTask.id) !== context.id) return outcome("not-allowed", language);

  const resolution = resolveRemovalSourceForTask(targetTask.id, candidate?.sourceId ?? null);
  if (!resolution.ok) {
    if (resolution.reason === "target-ambiguous") return outcome("target-ambiguous", language);
    if (resolution.reason === "source-missing" || resolution.reason === "target-missing") return outcome("source-missing", language);
    return outcome("source-owner-mismatch", language);
  }
  const { source } = resolution;
  if (!mayRemoveSource(source, access.grant)) return outcome("not-allowed", language);
  if (readingInProgress(source)) return outcome("reading-in-progress", language);

  const handleForSource = candidate?.target
    ?? (options.candidates ?? []).find((entry) => entry.taskId === targetTask!.id && (!entry.sourceId || entry.sourceId === source.id))?.target
    ?? "current";
  const token = newToken();
  const version = sourceVersion(source);
  const permission = permissionDigest(access.grant);
  const preview: LibraryRemovalPreview = {
    token,
    text: previewText(token, source, language),
    at,
    expiresAt: at + LIBRARY_REMOVAL_TTL_MS,
    context: context.id,
    target: handleForSource,
    source: {
      taskId: targetTask.id,
      sourceId: source.id,
      title: oneLine(source.title) || (language === "zh" ? "这条资料" : "this source"),
      version,
    },
  };
  prepared.set(preview, {
    device: actor.device,
    scope: actor.scope,
    parallel: options.parallel ?? null,
    permission,
    // The delivery row itself can change the knowledge revision, so the confirmable revision is
    // captured at activation, after the preview really exists in the conversation.
    memoryEpoch: "",
    binding: previewBinding({
      token,
      context: context.id,
      target: handleForSource,
      taskId: targetTask.id,
      sourceId: source.id,
      sourceVersion: version,
      device: actor.device,
      scope: actor.scope,
      parallel: options.parallel ?? null,
      permission,
    }),
  });
  return { kind: "preview", preview };
}

function deliveredRowStillCurrent(entry: PendingRemoval): boolean {
  const row = db().threadRow(entry.row_id);
  if (!row || row.author !== "host" || row.delivery !== "sent") return false;
  if (row.taskId !== entry.context) return false;
  if (row.text !== entry.row_text || !row.text.includes(entry.token)) return false;
  return db().withdrawnBeforeDelivery([row]).size === 0;
}

function superseded(entry: PendingRemoval): boolean {
  const ids = db().conversationTaskIds(entry.context);
  return db().threadFor(ids, 200).some((row) => row.id > entry.row_id && row.delivery === "sent");
}

type StateCheck =
  | { ok: true }
  | { ok: false; reason: LibraryRemovalReason; destroy: boolean };

function currentState(
  entry: PendingRemoval,
  options: LibraryRemovalOptions,
  actor: Actor,
  natural: boolean,
): StateCheck {
  // Actor, channel and conversation are checked before any state cleanup: a foreign device must not
  // be able to destroy the owner's still-valid confirmation by presenting the same code.
  if (entry.device !== actor.device || entry.scope !== actor.scope) return { ok: false, reason: "not-allowed", destroy: false };
  if (entry.parallel !== (options.parallel ?? null)) return { ok: false, reason: "not-allowed", destroy: false };
  if (entry.context !== (options.context ?? null)) return { ok: false, reason: "not-allowed", destroy: false };

  if (entry.expires_at <= (options.now ?? Date.now())) return { ok: false, reason: "expired", destroy: true };

  const context = db().task(entry.context);
  if (!context || context.parentId || context.status === "cancelled" || context.meta.mergedInto) {
    return { ok: false, reason: "not-allowed", destroy: true };
  }
  const access = removalAccess(context, options.parallel, actor);
  if (!access) return { ok: false, reason: "authorization-changed", destroy: true };
  if (permissionDigest(access.grant) !== entry.permission) return { ok: false, reason: "authorization-changed", destroy: true };
  if (normalizedMemoryEpoch() !== entry.memory_epoch) return { ok: false, reason: "memory-changed", destroy: true };

  const targetTask = db().task(entry.task_id);
  if (!targetTask || !access.allowed(targetTask)) return { ok: false, reason: "authorization-changed", destroy: true };
  if ((targetTask.rootId || targetTask.id) !== context.id) return { ok: false, reason: "authorization-changed", destroy: true };

  const source = db().savedSource(entry.source_id);
  if (!source) return { ok: false, reason: "source-missing", destroy: true };
  if (sourceVersion(source) !== entry.source_version) return { ok: false, reason: "source-version-changed", destroy: true };
  if (!sourceOwnedByTask(source, targetTask)) return { ok: false, reason: "source-owner-mismatch", destroy: true };
  if (!mayRemoveSource(source, access.grant)) return { ok: false, reason: "authorization-changed", destroy: true };
  if (readingInProgress(source)) return { ok: false, reason: "reading-in-progress", destroy: true };
  if (!deliveredRowStillCurrent(entry)) return { ok: false, reason: "not-delivered", destroy: true };
  const expectedBinding = deliveredBinding({
    token: entry.token,
    context: entry.context,
    sourceId: entry.source_id,
    sourceVersion: entry.source_version,
    permission: entry.permission,
    memoryEpoch: entry.memory_epoch,
    rowId: entry.row_id,
    rowText: entry.row_text,
  });
  if (expectedBinding !== entry.binding) return { ok: false, reason: "not-delivered", destroy: true };
  // Natural-language confirmation is only valid while its preview is still the newest visible
  // event. The explicit token is stronger and can still be used after an unrelated later message.
  if (natural && superseded(entry)) return { ok: false, reason: "superseded", destroy: false };
  return { ok: true };
}

function consumeAndRemove(
  entry: PendingRemoval,
  options: LibraryRemovalOptions,
  actor: Actor,
  natural: boolean,
  language: "zh" | "en",
): LibraryRemovalResult {
  const state = currentState(entry, options, actor, natural);
  if (!state.ok) {
    // A changed source/permission/memory/reading state is a dead confirmation. A foreign actor or
    // a target mismatch is not: destroying in those cases would let another caller cancel it.
    if (state.destroy) deletePending(entry.token);
    return {
      removed: false,
      status: "denied",
      reason: state.reason,
      text: validationText(state.reason, language),
      sourceId: entry.source_id,
      context: entry.context,
    };
  }
  // The token is the lease. Delete it before `removeSource` so a repeated or simultaneous
  // confirmation sees `changes === 0` and cannot remove a second time.
  if (!deletePending(entry.token)) {
    return {
      removed: false,
      status: "denied",
      reason: "replayed",
      text: validationText("replayed", language),
      sourceId: entry.source_id,
      context: entry.context,
    };
  }
  const source = db().savedSource(entry.source_id);
  const title = source ? titleOf(source, language) : language === "zh" ? "这条资料" : "the saved source";
  let removed = false;
  try {
    removed = removeSource(entry.source_id, actor);
  } catch {
    // `removeSource` deletes the row before it writes its ledger entry. If the ledger write failed,
    // the Library is nevertheless changed, and the person must be told the truth.
    if (!db().savedSource(entry.source_id)) {
      return {
        removed: true,
        status: "removed",
        reason: null,
        text: resultText(null, language, title),
        sourceId: entry.source_id,
        context: entry.context,
      };
    }
    return {
      removed: false,
      status: "denied",
      reason: "remove-failed",
      text: validationText("remove-failed", language),
      sourceId: entry.source_id,
      context: entry.context,
    };
  }
  if (!removed) {
    return {
      removed: false,
      status: "none",
      reason: "source-missing",
      text: validationText("source-missing", language),
      sourceId: entry.source_id,
      context: entry.context,
    };
  }
  return {
    removed: true,
    status: "removed",
    reason: null,
    text: resultText(null, language, title),
    sourceId: entry.source_id,
    context: entry.context,
  };
}

/**
 * Confirm the unique pending preview in this exact session. This is the natural-language path: the
 * model only supplies `action: "confirm"`; the preview, target and source come from the registry.
 */
export function confirmLibraryRemoval(
  request: LibraryRemovalRequest,
  options: LibraryRemovalOptions,
  actor: Actor,
): LibraryRemovalResult {
  const language = options.language ?? "zh";
  if (request.action !== "confirm") return invalidConfirmation(language);
  if (request.all === true || (request.ordinals?.length ?? 0) > 0) return invalidConfirmation(language);
  if (!options.context) return { removed: false, status: "none", reason: "none", text: validationText("none", language), context: null };
  const pending = pendingBySession(sessionKey(actor.device, actor.scope, options.parallel ?? null, options.context));
  if (!pending) return { removed: false, status: "none", reason: "none", text: validationText("none", language), context: options.context };
  const requested = (request.target ?? "").trim();
  if (requested && requested.toLowerCase() !== "current" && requested.toLowerCase() !== pending.target.toLowerCase()) {
    return {
      removed: false,
      status: "denied",
      reason: "target-changed",
      text: validationText("target-changed", language),
      sourceId: pending.source_id,
      context: pending.context,
    };
  }
  return consumeAndRemove(pending, options, actor, true, language);
}

/** The explicit `/confirm <code>` path. It is scoped to the same actor, channel and conversation. */
export function confirmLibraryRemovalByToken(
  token: string,
  options: LibraryRemovalOptions,
  actor: Actor,
): LibraryRemovalResult {
  const language = options.language ?? "zh";
  const clean = typeof token === "string" ? token.trim().toLowerCase() : "";
  if (!REMOVAL_TOKEN.test(clean)) return invalidConfirmation(language, "replayed");
  const pending = pendingByToken(clean);
  if (!pending) return invalidConfirmation(language, "replayed");
  if (pending.device !== actor.device || pending.scope !== actor.scope) return invalidConfirmation(language, "not-allowed");
  if (pending.parallel !== (options.parallel ?? null)) return invalidConfirmation(language, "not-allowed");
  if (pending.context !== (options.context ?? null)) return invalidConfirmation(language, "not-allowed");
  return consumeAndRemove(pending, options, actor, false, language);
}

/** Decline a pending cancellation. It only destroys the proposal; it never writes the Library. */
export function declineLibraryRemoval(
  request: LibraryRemovalRequest,
  options: LibraryRemovalOptions,
  actor: Actor,
): LibraryRemovalResult {
  const language = options.language ?? "zh";
  if (request.action !== "decline") return invalidConfirmation(language);
  if (!options.context) return { removed: false, status: "none", reason: "none", text: validationText("none", language), context: null };
  const pending = pendingBySession(sessionKey(actor.device, actor.scope, options.parallel ?? null, options.context));
  if (!pending) return { removed: false, status: "none", reason: "none", text: validationText("none", language), context: options.context };
  const requested = (request.target ?? "").trim();
  if (requested && requested.toLowerCase() !== "current" && requested.toLowerCase() !== pending.target.toLowerCase()) {
    return {
      removed: false,
      status: "denied",
      reason: "target-changed",
      text: validationText("target-changed", language),
      sourceId: pending.source_id,
      context: pending.context,
    };
  }
  if (!deletePending(pending.token)) {
    return { removed: false, status: "none", reason: "none", text: validationText("none", language), context: pending.context };
  }
  return {
    removed: false,
    status: "declined",
    reason: "declined",
    text: validationText("declined", language),
    sourceId: pending.source_id,
    context: pending.context,
  };
}

/**
 * Make a preview confirmable only after intake actually delivered it. The delivered row must be a
 * sent host row in this exact conversation and must carry the preview token; the row text is copied
 * into the registry so an edited or replaced preview cannot later authorize a deletion.
 */
export function activateLibraryRemovalPreview(
  preview: LibraryRemovalPreview,
  options: LibraryRemovalOptions,
  actor: Actor,
  deliveredRowId: number,
): boolean {
  const state = prepared.get(preview);
  if (!state || !preview || !REMOVAL_TOKEN.test(preview.token)) return false;
  const now = options.now ?? Date.now();
  if (!Number.isFinite(preview.at) || preview.at > now + 60_000) return false;
  if (!Number.isFinite(preview.expiresAt) || preview.expiresAt <= now) return false;
  if (now - preview.at > LIBRARY_REMOVAL_TTL_MS) return false;
  if (preview.context !== (options.context ?? null)) return false;
  if (state.device !== actor.device || state.scope !== actor.scope) return false;
  if (state.parallel !== (options.parallel ?? null)) return false;

  const context = db().task(preview.context);
  if (!context) return false;
  const access = removalAccess(context, options.parallel, actor);
  if (!access) return false;
  if (permissionDigest(access.grant) !== state.permission) return false;
  const expected = previewBinding({
    token: preview.token,
    context: preview.context,
    target: preview.target,
    taskId: preview.source.taskId,
    sourceId: preview.source.sourceId,
    sourceVersion: preview.source.version,
    device: state.device,
    scope: state.scope,
    parallel: state.parallel,
    permission: state.permission,
  });
  if (expected !== state.binding) return false;
  const targetTask = db().task(preview.source.taskId);
  if (!targetTask || !access.allowed(targetTask)) return false;
  if ((targetTask.rootId || targetTask.id) !== context.id) return false;
  const source = db().savedSource(preview.source.sourceId);
  if (!source || sourceVersion(source) !== preview.source.version) return false;
  if (!sourceOwnedByTask(source, targetTask)) return false;
  if (!mayRemoveSource(source, access.grant)) return false;
  if (readingInProgress(source)) return false;

  const row = db().threadRow(deliveredRowId);
  if (!row || row.author !== "host" || row.delivery !== "sent" || row.taskId !== preview.context) return false;
  if (!row.text.includes(preview.token)) return false;
  if (db().withdrawnBeforeDelivery([row]).size) return false;

  // Memory can change while the preview is being delivered (the delivery row itself is indexed).
  // The revision is bound at activation, after the person can see this exact preview, and must
  // still match when the confirmation arrives.
  const memoryEpoch = normalizedMemoryEpoch();
  const binding = deliveredBinding({
    token: preview.token,
    context: preview.context,
    sourceId: preview.source.sourceId,
    sourceVersion: preview.source.version,
    permission: state.permission,
    memoryEpoch,
    rowId: row.id,
    rowText: row.text,
  });

  const session = sessionKey(state.device, state.scope, state.parallel, preview.context);
  state.memoryEpoch = memoryEpoch;
  db().tx(() => {
    handle().query("DELETE FROM library_removal_preview WHERE expires_at <= ?").run(now);
    handle().query("DELETE FROM library_removal_preview WHERE session = ? OR token = ?").run(session, preview.token);
    while ((handle().query("SELECT COUNT(*) AS n FROM library_removal_preview").get() as { n: number }).n >= LIBRARY_REMOVAL_PREVIEW_LIMIT) {
      const oldest = handle().query("SELECT token FROM library_removal_preview ORDER BY at ASC LIMIT 1").get() as { token: string } | null;
      if (!oldest) break;
      handle().query("DELETE FROM library_removal_preview WHERE token = ?").run(oldest.token);
    }
    handle().query(
      `INSERT INTO library_removal_preview
        (token, session, at, expires_at, device, scope, parallel, context, permission, memory_epoch, target,
         task_id, source_id, source_version, row_id, row_text, binding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      preview.token,
      session,
      preview.at,
      preview.expiresAt,
      state.device,
      state.scope,
      state.parallel,
      preview.context,
      state.permission,
      state.memoryEpoch,
      preview.target,
      preview.source.taskId,
      preview.source.sourceId,
      preview.source.version,
      row.id,
      row.text,
      binding,
    );
  });
  // Activation is one-shot. A preview that was declined, superseded or already delivered cannot
  // be revived by calling this function again with the same object.
  prepared.delete(preview);
  return true;
}

/**
 * A host-only view of a registered removal. The token is a capability for the explicit `/confirm`
 * route; it must never be projected to a model or an external channel. Expired entries are included
 * so a caller can report `expired`; conflict checks must compare `expiresAt` with their own clock.
 */
export interface PendingLibraryRemovalView {
  token: string;
  context: string;
  target: string;
  taskId: string;
  sourceId: string;
  sourceVersion: string;
  rowId: number;
  at: number;
  expiresAt: number;
}

/**
 * List the confirmable removals this exact device, scope and parallel lane owns. It is a read-only
 * host query: it never consumes a token, deletes a source or writes a row.
 */
export function pendingLibraryRemovals(options: LibraryRemovalOptions, actor: Actor): PendingLibraryRemovalView[] {
  if (actor.scope === "notify") return [];
  const parallel = options.parallel ?? null;
  return (handle().query("SELECT * FROM library_removal_preview ORDER BY at ASC").all() as Record<string, unknown>[])
    .map((row) => pendingFrom(row))
    .flatMap((entry) => {
      if (!entry || entry.device !== actor.device || entry.scope !== actor.scope || entry.parallel !== parallel) return [];
      return [{
        token: entry.token,
        context: entry.context,
        target: entry.target,
        taskId: entry.task_id,
        sourceId: entry.source_id,
        sourceVersion: entry.source_version,
        rowId: entry.row_id,
        at: entry.at,
        expiresAt: entry.expires_at,
      }];
    });
}

/** Route a deterministic `/confirm <code>` without making the caller guess which registry owns it. */
export function isLibraryRemovalToken(token: string): boolean {
  const clean = typeof token === "string" ? token.trim().toLowerCase() : "";
  return REMOVAL_TOKEN.test(clean) && pendingByToken(clean) !== null;
}

/**
 * Destroy a preview that was not delivered, or a pending confirmation the host has decided to
 * invalidate. This is the failure hook for a transport error after `prepare` and before/after
 * activation; it never touches the saved source, a task, a message or long-term memory.
 */
export function destroyLibraryRemovalPreview(previewOrToken: LibraryRemovalPreview | string): boolean {
  let destroyed = false;
  if (typeof previewOrToken !== "string" && previewOrToken) {
    destroyed = prepared.delete(previewOrToken);
  }
  const token = typeof previewOrToken === "string" ? previewOrToken.trim().toLowerCase() : previewOrToken?.token?.trim().toLowerCase() ?? "";
  if (!REMOVAL_TOKEN.test(token)) return destroyed;
  return deletePending(token) || destroyed;
}

/** A small dispatcher for the intake seam; preparation never executes, confirmation does. */
export type LibraryRemovalOutcome =
  | LibraryRemovalPreparation
  | { kind: "result"; result: LibraryRemovalResult };

export function handleLibraryRemovalRequest(
  request: LibraryRemovalRequest,
  options: LibraryRemovalOptions,
  actor: Actor,
): LibraryRemovalOutcome {
  if (request.action === "remove-source") return prepareLibraryRemoval(request, options, actor);
  if (request.action === "confirm") return { kind: "result", result: confirmLibraryRemoval(request, options, actor) };
  if (request.action === "decline") return { kind: "result", result: declineLibraryRemoval(request, options, actor) };
  return outcome("invalid-request", options.language ?? "zh");
}
