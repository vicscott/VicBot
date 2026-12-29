import { personalScope } from "../recent-topic";
import { db } from "../store";
import { submit, type Actor } from "../engine/tasks";
import { grantForContext, permissionDigest } from "../context/scope";
import { normalizeDoi } from "../lookup";
import { scanUrls } from "../urls";
import { saveSource } from "../library";
import { sourcePoints } from "../source-points";
import { historyAccess } from "./access";
import { configuredMemoryEpoch } from "./epoch";
import { librarySnapshotItem } from "./library";
import {
  channelGrant,
  completedAction,
  readSnapshot,
  recentPersonalSnapshots,
  rememberAction,
  rememberSnapshot,
  snapshotValidity,
} from "./store";
import type { PersonalQuery } from "./personal-query";
import type { AnswerSnapshot, SnapshotItem } from "./types";
import type { Task } from "../types";

function links(text: string) {
  const out = new Map<string, { url: string; doi?: string; title?: string }>();
  for (const x of scanUrls(text)) {
    if (x.partial) continue;
    try {
      const u = new URL(x.url);
      if (
        u.protocol !== "https:" ||
        u.username ||
        u.password ||
        u.search ||
        u.hash ||
        !/^(?:(?:www\.)?(?:nature\.com|cell\.com|science\.org|biorxiv\.org|medrxiv\.org)|pubmed\.ncbi\.nlm\.nih\.gov|pmc\.ncbi\.nlm\.nih\.gov|arxiv\.org|doi\.org)$/.test(
          u.hostname,
        )
      )
        continue;
      const doi = normalizeDoi(x.url) || undefined;
      out.set(doi || u.href, { url: u.href, doi, title: x.title || undefined });
    } catch {
      continue;
    }
  }
  for (const m of text.matchAll(/\b10\.\d{4,9}\/[-._;()/:A-Z0-9]+/gi)) {
    const doi = normalizeDoi(m[0].replace(/[.,;)]+$/, ""));
    if (doi && !out.has(doi)) out.set(doi, { url: `https://doi.org/${doi}`, doi });
  }
  return [...out.values()];
}

/**
 * Trusted host actions only. A semantic plan or message may propose a preview, but it can never
 * authorize a write or a dispatch by itself; `confirmHostAction` is the explicit confirmation door.
 */
export type HostAction =
  | { kind: "collect"; confirmedRow: number }
  | { kind: "show" | "points"; subject: string }
  | { kind: "select"; snapshot: string; ordinal: number }
  | { kind: "expand"; snapshot: string };

export interface HostActionResult {
  text: string;
  snapshot?: string;
  task?: Task;
  /** Set only when a confirmation entry accepted the token for this context. */
  confirmed?: boolean;
  /** The visible conversation the accepted preview was bound to. */
  context?: string | null;
}

/** The conversation whose visible result a host action belongs to. */
export interface HostActionOptions {
  parallel?: string;
  context?: string | null;
}

function hostAccess(opts: HostActionOptions, actor: Actor) {
  const store = db();
  const context = opts.context ? store.task(opts.context) : null;
  if (opts.context && !context) return null;
  if (actor.scope === "notify") return null;
  const { allowed, external } = historyAccess(context, actor, opts.parallel);
  // The conversation a preview or confirmation belongs to must still be a conversation this
  // channel may read and write; a cancelled or re-bound context is not a weaker permission.
  if (context && (context.status === "cancelled" || !!context.meta.mergedInto || !allowed(context))) return null;
  const grant = channelGrant(grantForContext(context?.id ?? null, actor.scope), actor.device, actor.scope, opts.parallel);
  if (!grant.knowledge || !grant.caps.read || !grant.caps.cite || !grant.caps.retrieve) return null;
  return { store, context, allowed, grant, external };
}

/**
 * Preview and confirmation are local-host operations. A remote chat channel may still call the
 * trusted programmatic `hostAction` with a host-resolved row/snapshot, but it cannot receive a
 * confirmable token or consume one. Notify-only devices are refused in `hostAccess` as well.
 */
function hostPreviewAccess(opts: HostActionOptions, actor: Actor) {
  const access = hostAccess(opts, actor);
  if (!access || actor.scope === "notify" || access.external) return null;
  return access;
}

/** The host, not the model, decides which visible result an action may use. */
function sourceForItem(store: ReturnType<typeof db>, item: SnapshotItem, allowed: (task: Task | null) => boolean) {
  for (const activity of item.activities) {
    if (!activity.sourceId) continue;
    const source = store.savedSource(activity.sourceId);
    if (!source?.taskId) continue;
    const task = store.task(source.taskId);
    if (task && allowed(task) && task.meta.articleSourceId === activity.sourceId) return { source, task };
  }
  return null;
}

function visibleOrdering(ordering: string): boolean {
  return ordering === "host/show" || ordering === "host/points" || ordering.startsWith("personal/");
}

function visibleSnapshot(
  access: NonNullable<ReturnType<typeof hostAccess>>,
  view: number | undefined,
  previousIds: readonly (string | null)[] | undefined,
): AnswerSnapshot | null {
  const index = (view ?? 1) - 1;
  let snapshot: AnswerSnapshot | null = null;
  if (previousIds) {
    const id = previousIds[index];
    if (!id) return null;
    snapshot = readSnapshot(id);
  } else {
    snapshot = recentPersonalSnapshots(access.grant)[index] ?? null;
  }
  if (!snapshot || !visibleOrdering(snapshot.ordering)) return null;
  return snapshotValidity(snapshot, access.grant, configuredMemoryEpoch(), undefined, access.allowed).valid ? snapshot : null;
}

function recentReportRow(access: NonNullable<ReturnType<typeof hostAccess>>, context: string | null) {
  const task = context ? access.store.task(context) : null;
  if (!task) return null;
  const rows = access.store.threadFor([task.rootId || task.id], 80).filter((row) =>
    row.author === "host" && row.kind === "report" && row.delivery === "sent" && !!row.taskId && access.allowed(access.store.task(row.taskId)));
  return rows.findLast((row) => {
    const batch = links(row.text);
    return batch.length > 0 && batch.length <= 20;
  }) ?? null;
}

/** Execute a host-resolved action. Model-facing code must go through preview/confirm instead. */
export function hostAction(action: HostAction, opts: HostActionOptions, actor: Actor): HostActionResult {
  const access = hostAccess(opts, actor);
  const denied = { text: "选择已失效，请重新选择。" };
  if (!access) return denied;
  const { store, allowed, grant } = access;
  if (action.kind === "collect") {
    const row = store.threadRow(action.confirmedRow);
    if (!row?.taskId || row.author !== "host" || row.kind !== "report" || row.delivery !== "sent" || !allowed(store.task(row.taskId)) || store.withdrawnBeforeDelivery([row]).size) return denied;
    const batch = links(row.text);
    if (!batch.length || batch.length > 20) return denied;
    const key = JSON.stringify([actor.device, opts.parallel, row.id, batch.map(x => x.url).sort()]);
    return store.tx(() => {
      const previous = completedAction(key);
      if (previous) return {text: previous + " 已经处理过。"};
      const ids = new Set(batch.map(item => saveSource({...item, taskId: row.taskId!, originDetail: "历史消息 #" + row.id}, actor).item.id));
      const text = "已收录或复用 " + ids.size + " 条链接。";
      rememberAction(key, text);
      return {text};
    });
  }
  const snapshot = "snapshot" in action ? readSnapshot(action.snapshot) : (() => {
    const term = action.subject.trim().toLowerCase();
    if (!term) return null;
    const items = store.tasks().filter(t => allowed(t) && t.title.toLowerCase().includes(term)).flatMap(t => {
      const s = t.meta.articleSourceId && store.savedSource(t.meta.articleSourceId);
      return s && s.taskId === t.id && s.articleMemory?.status !== "disabled" ? [s] : [];
    }).slice(0, 8).map((source, i) => ({ ...librarySnapshotItem(source, i), scope: personalScope(grant.userId) }));
    if (!items.length) return null;
    return rememberSnapshot({intent:"library-list", ordering:"host/" + action.kind, filter:term, language:"zh", grant, total:items.length, matched:items.length, unit:"source", items, sourceStatus:[]});
  })();
  if (!snapshot || !snapshotValidity(snapshot, grant, undefined, undefined, allowed).valid) return denied;
  if ((action.kind === "select" || action.kind === "expand") && !visibleOrdering(snapshot.ordering)) return denied;
  const items = action.kind === "select" ? [snapshot.items[action.ordinal - 1]] : snapshot.items;
  const refs: string[] = [], lines: string[] = [];
  for (const item of items) {
    const selected = item && sourceForItem(store, item, allowed);
    // An expansion may span a mixed visible list; an item without a bound article task is not a
    // reason to widen or replace the selected set. A single selection is all-or-nothing.
    if (!selected) {
      if (action.kind === "expand") continue;
      return denied;
    }
    refs.push("#" + selected.task.id);
    const points = action.kind === "points" || action.kind === "expand" ? sourcePoints(selected.source, snapshot.filter, 4) : [];
    lines.push([String(lines.length+1) + ". " + item!.title, ...points].join("\n"));
  }
  if (!lines.length) return denied;
  const brief = lines.join("\n"), sources = refs.join("、");
  if (action.kind === "show" || action.kind === "points") return {text: brief + "\n" + sources, snapshot: snapshot.id};
  const key = JSON.stringify([snapshot.id, action]);
  const previous = completedAction(key);
  if (previous) return {text: previous};
  const task = submit("根据已选资料扩展回答", { parallel: opts.parallel, route: "explore" }, actor, { web: false, meta: { continuityBrief: brief, memorySources: sources } });
  const text = "已按选择创建任务 #" + task.id;
  rememberAction(key, text);
  return {text, task};
}

/** The plan fields the host uses to bind a structured action to a visible result. */
export interface HostActionContext {
  answerTaskId: string | null;
  targetTaskId?: string | null;
  /** Captured before inference; null slots stay invalid instead of shifting to another list. */
  previousPersonalViews?: readonly (string | null)[];
  language: "zh" | "en";
}

/** A read-only proposal. Nothing has been written or started until `confirmHostAction`. */
export interface HostActionPreview {
  action: HostAction;
  text: string;
  /** When the host resolved and displayed this preview. */
  at: number;
  /** The single-use token the person must present to confirm this exact preview. */
  token: string;
  expiresAt: number;
  /** The visible conversation the action is bound to; never selected by the model. */
  context: string | null;
}

/** Confirmation tokens are single-use, server-held and expire with the visible preview. */
export const HOST_ACTION_CONFIRM_TTL_MS = 30 * 60_000;
/** The registry is bounded so a person opening many previews cannot grow it without limit. */
export const HOST_ACTION_PREVIEW_LIMIT = 128;

interface PendingHostAction {
  action: HostAction;
  context: string | null;
  at: number;
  expiresAt: number;
  token: string;
  device: string;
  scope: string;
  parallel: string | null;
  permission: string;
  memoryEpoch: string;
  binding: string;
}

const pendingHostActions = new Map<string, PendingHostAction>();
const previewSourceStates = new WeakMap<HostActionPreview, string>();
const HOST_ACTION_TOKEN = /^[a-f0-9]{32}$/;

function hostActionDigest(value: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * The exact visible data a preview showed. A source edit, a different batch, a removed row or a
 * changed snapshot makes this value different, so the confirmation cannot act on different data
 * than the person saw.
 */
function hostActionSourceState(
  store: ReturnType<typeof db>,
  action: HostAction,
  access?: NonNullable<ReturnType<typeof hostAccess>>,
): string | null {
  if (action.kind === "collect") {
    const row = store.threadRow(action.confirmedRow);
    if (!row || row.author !== "host" || row.kind !== "report" || row.delivery !== "sent" || !row.taskId) return null;
    const batch = links(row.text);
    if (!batch.length || batch.length > 20) return null;
    if (access && (!access.allowed(store.task(row.taskId)) || store.withdrawnBeforeDelivery([row]).size)) return null;
    return hostActionDigest({
      version: 1,
      kind: "collect",
      row: [row.id, row.ts, row.taskId, row.text, row.delivery],
      batch: batch.map((item) => item.url).sort(),
    });
  }
  if (action.kind !== "select" && action.kind !== "expand") return null;
  const snapshot = readSnapshot(action.snapshot);
  if (!snapshot) return null;
  if (access && !snapshotValidity(snapshot, access.grant, configuredMemoryEpoch(), Date.now(), access.allowed).valid) return null;
  return hostActionDigest({
    version: 1,
    kind: "snapshot",
    id: snapshot.id,
    at: snapshot.at,
    expiresAt: snapshot.expiresAt,
    ordering: snapshot.ordering,
    filter: snapshot.filter,
    memoryEpoch: snapshot.memoryEpoch,
    total: snapshot.total,
    matched: snapshot.matched,
    scopes: snapshot.scopes,
    items: snapshot.items,
  });
}

/** The trusted action plus the exact visible data it names. A changed position is a changed binding. */
function hostActionBinding(action: HostAction, sourceState: string): string {
  return hostActionDigest({ version: 1, action, sourceState });
}

function newHostActionToken(): string {
  for (;;) {
    const token = crypto.randomUUID().replace(/-/g, "");
    if (!pendingHostActions.has(token)) return token;
  }
}

function pruneHostActions(now: number): void {
  for (const [token, entry] of pendingHostActions) if (entry.expiresAt <= now) pendingHostActions.delete(token);
}

/**
 * Turn a validated personalQuery hostAction into a read-only preview of what the host would do.
 *
 * The model supplies only the operation and, for selection, a position. Every row, snapshot and
 * task is chosen here from candidates the actor may already read. This function performs no write,
 * starts no task, creates no snapshot and registers no token, so it is safe in planMessage and in
 * the preview endpoint. `registerHostActionPreview` is called only after the preview was actually
 * delivered by intake.
 */
export function previewHostAction(
  query: PersonalQuery,
  plan: HostActionContext,
  opts: HostActionOptions,
  actor: Actor,
): HostActionPreview | null {
  const requested = query.hostAction;
  if (!requested) return null;
  const context = opts.context ?? plan.answerTaskId ?? plan.targetTaskId ?? null;
  const access = hostPreviewAccess({ parallel: opts.parallel, context }, actor);
  if (!access) return null;
  const { store, allowed } = access;
  const zh = plan.language === "zh";
  const finish = (action: HostAction, text: string): HostActionPreview | null => {
    const sourceState = hostActionSourceState(store, action, access);
    if (!sourceState) return null;
    const at = Date.now();
    const token = newHostActionToken();
    const next = zh ? `回复 /confirm ${token} 确认。` : `Reply /confirm ${token} to confirm.`;
    const preview: HostActionPreview = {
      action,
      text: `${text}\n${next}`,
      at,
      token,
      expiresAt: at + HOST_ACTION_CONFIRM_TTL_MS,
      context,
    };
    previewSourceStates.set(preview, hostActionBinding(action, sourceState));
    return preview;
  };

  if (requested.kind === "collect") {
    const row = recentReportRow(access, context);
    if (!row) return null;
    const batch = links(row.text);
    if (!batch.length || batch.length > 20) return null;
    const detail = batch.map((item, index) => `${index + 1}. ${item.title ? item.title + " — " : ""}${item.url}`).join("\n");
    return finish({ kind: "collect", confirmedRow: row.id }, zh
      ? `待确认：将从上一份报告收录 ${batch.length} 条链接（尚未写入）。\n${detail}\n确认后才会写入资料库。`
      : `Pending confirmation: ${batch.length} links from the previous report (nothing has been written yet).\n${detail}\nNothing is saved until you confirm.`);
  }

  const snapshot = visibleSnapshot(access, query.view, plan.previousPersonalViews);
  if (!snapshot) return null;

  if (requested.kind === "select") {
    const item = snapshot.items[requested.ordinal - 1];
    const selected = item && sourceForItem(store, item, allowed);
    if (!item || !selected) return null;
    const points = sourcePoints(selected.source, snapshot.filter, 4);
    const detail = [item.title, ...points.map((point) => "- " + point)].join("\n");
    return finish({ kind: "select", snapshot: snapshot.id, ordinal: requested.ordinal }, zh
      ? `待确认：将根据第 ${requested.ordinal} 条《${item.title}》创建扩展回答（尚未创建）。\n${detail}\n确认后才会开始。`
      : `Pending confirmation: an expanded answer from item ${requested.ordinal}, “${item.title}” (nothing has been started).\n${detail}\nNothing starts until you confirm.`);
  }

  const selected = snapshot.items.flatMap((item) => {
    const source = sourceForItem(store, item, allowed);
    return source ? [{ item, source }] : [];
  });
  if (!selected.length) return null;
  const detail = selected.flatMap(({ item, source }) => [item.title, ...sourcePoints(source.source, snapshot.filter, 4).map((point) => "- " + point)]).join("\n");
  return finish({ kind: "expand", snapshot: snapshot.id }, zh
    ? `待确认：将根据这份结果的要点创建扩展回答（尚未创建）。\n${detail}\n确认后才会开始。`
    : `Pending confirmation: an expanded answer from this result's points (nothing has been started).\n${detail}\nNothing starts until you confirm.`);
}

/**
 * Register one preview after intake actually delivered it. Registration copies the trusted action
 * and binds it to the actor, channel, conversation, permission revision, memory epoch and the exact
 * visible data the preview showed. A preview that was only planned is never confirmable.
 */
export function registerHostActionPreview(
  preview: HostActionPreview,
  opts: HostActionOptions,
  actor: Actor,
): boolean {
  if (!preview || actor.scope === "notify" || !HOST_ACTION_TOKEN.test(preview.token)) return false;
  const now = Date.now();
  if (!Number.isFinite(preview.at) || preview.at > now + 60_000 || now - preview.at > HOST_ACTION_CONFIRM_TTL_MS) return false;
  if (!Number.isFinite(preview.expiresAt) || preview.expiresAt <= now) return false;
  if (preview.context !== (opts.context ?? null)) return false;
  const access = hostPreviewAccess({ parallel: opts.parallel, context: preview.context }, actor);
  if (!access) return false;
  const storedBinding = previewSourceStates.get(preview);
  const sourceState = hostActionSourceState(access.store, preview.action, access);
  if (!storedBinding || !sourceState || hostActionBinding(preview.action, sourceState) !== storedBinding) return false;
  pruneHostActions(now);
  if (pendingHostActions.has(preview.token)) return false;
  while (pendingHostActions.size >= HOST_ACTION_PREVIEW_LIMIT) {
    const oldest = pendingHostActions.keys().next().value as string | undefined;
    if (!oldest) break;
    pendingHostActions.delete(oldest);
  }
  pendingHostActions.set(preview.token, {
    action: { ...preview.action },
    context: preview.context,
    at: preview.at,
    expiresAt: Math.min(preview.expiresAt, preview.at + HOST_ACTION_CONFIRM_TTL_MS),
    token: preview.token,
    device: actor.device,
    scope: actor.scope,
    parallel: opts.parallel ?? null,
    permission: permissionDigest(access.grant),
    memoryEpoch: configuredMemoryEpoch() ?? "0",
    binding: storedBinding,
  });
  return true;
}

/**
 * Execute exactly the preview the person confirmed. The only accepted input is the opaque token;
 * the action, row, snapshot and destination come from the registry. A changed actor, channel,
 * conversation, permission, memory epoch, visible data or time window is refused. A token is
 * removed before the executor runs, so a repeated or concurrent confirmation cannot write or
 * dispatch twice.
 */
export function confirmHostAction(token: string, opts: HostActionOptions, actor: Actor): HostActionResult {
  const denied = { text: "确认信息已失效，请重新查看后再确认。", confirmed: false };
  if (typeof token !== "string") return denied;
  const clean = token.trim().toLowerCase();
  if (!HOST_ACTION_TOKEN.test(clean)) return denied;
  const now = Date.now();
  pruneHostActions(now);
  const entry = pendingHostActions.get(clean);
  if (!entry || entry.expiresAt <= now) return denied;
  if (entry.at > now + 60_000 || now - entry.at > HOST_ACTION_CONFIRM_TTL_MS) {
    pendingHostActions.delete(clean);
    return denied;
  }
  if (entry.device !== actor.device || entry.scope !== actor.scope) return denied;
  if (entry.parallel !== (opts.parallel ?? null)) return denied;
  if (entry.context !== (opts.context ?? null)) return denied;
  const access = hostPreviewAccess({ parallel: opts.parallel, context: entry.context }, actor);
  if (!access) return denied;
  if (permissionDigest(access.grant) !== entry.permission) return denied;
  if ((configuredMemoryEpoch() ?? "0") !== entry.memoryEpoch) return denied;
  const sourceState = hostActionSourceState(access.store, entry.action, access);
  if (!sourceState || hostActionBinding(entry.action, sourceState) !== entry.binding) return denied;
  // The token is the lease. Remove it before the executor so an exception, re-entry or a
  // simultaneous delivery cannot dispatch the same visible action a second time.
  pendingHostActions.delete(clean);
  const result = hostAction(entry.action, { parallel: opts.parallel, context: entry.context }, actor);
  return { ...result, confirmed: true, context: entry.context };
}
