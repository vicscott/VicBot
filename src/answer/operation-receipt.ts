/**
 * Durable receipts for operations that actually ran.
 *
 * A conversation follow-up such as “did the last operation work?” is answered from this record, not
 * from a task status, a model preview, the user's text or a request that was only planned. A receipt
 * is written at the execution seam after the transport or the Library reported what it really did:
 *
 * - a source removal records whether the source row is gone, not what the preview said;
 * - an image delivery records the original ordinals the channel accepted and the positions that
 *   stayed unsent, with a closed failure vocabulary only.
 *
 * Every receipt is partitioned by actor, scope, parallel lane, conversation root, project, channel
 * grant digest and memory epoch. A query only sees an exact scope match; finding an older row under
 * a changed grant, epoch, project or lane is a refusal without its details. Nothing here stores a
 * confirmation token, a URL, a message body or a transport exception. Rows expire after a short
 * window so a restart can still answer “the last operation” without becoming a long-term audit log.
 *
 * This module never calls a model, sends a message, starts a task or changes the channel binding.
 */
import { db } from "../store";
import type { Scope } from "../types";

export const OPERATION_RECEIPT_TTL_MS = 30 * 60_000;
export const OPERATION_RECEIPT_MAX_ORDINAL = 40;

const MAX_OPERATION_ID_CHARS = 200;
const MAX_LABEL_CHARS = 120;
const CLEANUP_AFTER_MS = 7 * 24 * 3_600_000;

/** The authorization facts a receipt is partitioned by. Every field is host-owned. */
export interface OperationReceiptScope {
  actorDevice: string;
  actorScope: Scope;
  parallel: string | null;
  rootTaskId: string;
  projectId: string;
  permission: string;
  memoryEpoch: string;
}

/** A captured window is structurally compatible; only these fields are read. */
export interface OperationReceiptWindow extends OperationReceiptScope {
  version?: number;
}

export type OperationMediaFailureReason =
  | "missing"
  | "not-delivered"
  | "unavailable"
  | "invalid-image"
  | "stale"
  | "send-failed";

export interface OperationMediaFailure {
  ordinal: number;
  reason: OperationMediaFailureReason;
}

export type OperationReceiptKind = "remove-source" | "media";

interface OperationReceiptBase {
  version: 1;
  /** Host-generated idempotency identity; never a token, message id or database id. */
  id: string;
  at: number;
  expiresAt: number;
  scope: OperationReceiptScope;
}

export interface RemoveSourceOperationReceipt extends OperationReceiptBase {
  kind: "remove-source";
  /** `removed` is true only when the Library no longer holds the source. */
  status: "removed" | "failed" | "declined";
  /** A bounded, redacted label from the host projection. */
  label: string | null;
}

export interface MediaOperationReceipt extends OperationReceiptBase {
  kind: "media";
  action: "media" | "retry-images";
  status: "delivered" | "partial" | "not-delivered";
  /** Original one-based positions the channel confirmed, ascending. */
  deliveredOrdinals: number[];
  /** Original positions that did not reach the person. Never compacted or renumbered. */
  failed: OperationMediaFailure[];
  label: string | null;
}

export type OperationReceipt = RemoveSourceOperationReceipt | MediaOperationReceipt;

export type OperationReceiptRefusal =
  | "invalid-scope"
  | "authorization-changed"
  | "channel-changed"
  | "project-changed"
  | "grant-changed"
  | "memory-changed"
  | "expired";

export type OperationReceiptLookup =
  | { kind: "none" }
  | { kind: "refused"; reason: OperationReceiptRefusal }
  | { kind: "found"; receipt: OperationReceipt };

export interface RemoveSourceReceiptResult {
  kind: "remove-source";
  status: "removed" | "failed" | "declined";
  /** Host-only identity used to verify success against the live Library. */
  sourceId?: string | null;
  /** Whether this exact source existed before the confirmation ran. */
  sourceExistedBefore?: boolean;
  label?: string | null;
}

export interface MediaReceiptResult {
  kind: "media";
  action: "media" | "retry-images";
  deliveredOrdinals: readonly number[];
  failed?: readonly { ordinal: number; reason: string }[];
  /** Accepted for validation symmetry; the status is derived from the actual positions. */
  status?: "delivered" | "partial" | "not-delivered";
  label?: string | null;
}

export type OperationReceiptResult = RemoveSourceReceiptResult | MediaReceiptResult;

export interface RecordOperationReceiptInput {
  /** Stable host identity for one execution; concurrent duplicates share it. */
  operationId: string;
  scope: OperationReceiptScope;
  result: OperationReceiptResult;
  at?: number;
  ttlMs?: number;
}

const MEDIA_FAILURE_REASONS: ReadonlySet<string> = new Set<OperationMediaFailureReason>([
  "missing",
  "not-delivered",
  "unavailable",
  "invalid-image",
  "stale",
  "send-failed",
]);

let ensured: unknown = null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS operation_receipt (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  actor_device TEXT NOT NULL,
  actor_scope TEXT NOT NULL,
  parallel TEXT,
  root_task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  permission TEXT NOT NULL,
  memory_epoch TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS operation_receipt_scope_time
  ON operation_receipt (root_task_id, actor_device, at DESC);
CREATE INDEX IF NOT EXISTS operation_receipt_recent
  ON operation_receipt (at DESC);
CREATE TRIGGER IF NOT EXISTS activity_operation AFTER INSERT ON operation_receipt BEGIN
  INSERT OR IGNORE INTO conversation_activity(conversation_id,task_id,ts,source,ref,type,bot,phase)
    SELECT conversation_id,new.root_task_id,new.at,'operation',new.id,'receipt.'||new.kind,'operator',new.status
    FROM conversation_execution WHERE task_id=new.root_task_id;
END;
CREATE TRIGGER IF NOT EXISTS activity_operation_expire AFTER DELETE ON operation_receipt BEGIN
  DELETE FROM conversation_activity WHERE source='operation' AND ref=old.id;
END;
`;

function handle() {
  const connection = db().db;
  if (ensured !== connection) {
    connection.exec(SCHEMA);
    ensured = connection;
  }
  return connection;
}

function scopeOf(value: unknown): Scope | null {
  return value === "full" || value === "standard" || value === "notify" ? value : null;
}

function laneOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const lane = value.trim();
  return lane ? lane : null;
}

function textOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text ? text : null;
}

/**
 * Read only the authorization fields from a captured window. A half-written or caller-forged window
 * is not a usable scope; it is refused rather than treated as Home or as a wider grant.
 */
export function operationReceiptScope(
  window: OperationReceiptWindow | null | undefined,
): OperationReceiptScope | null {
  if (!window || typeof window !== "object") return null;
  const actorDevice = textOf(window.actorDevice);
  const actorScope = scopeOf(window.actorScope);
  const rootTaskId = textOf(window.rootTaskId);
  const projectId = textOf(window.projectId);
  const permission = textOf(window.permission);
  const memoryEpoch = textOf(window.memoryEpoch);
  if (!actorDevice || !actorScope || !rootTaskId || !projectId || !permission || !memoryEpoch) return null;
  return {
    actorDevice,
    actorScope,
    parallel: laneOf(window.parallel),
    rootTaskId,
    projectId,
    permission,
    memoryEpoch,
  };
}

/** Exact scope equality, including the normalized lane and every authorization digest. */
export function sameOperationReceiptScope(
  left: OperationReceiptScope | null | undefined,
  right: OperationReceiptScope | null | undefined,
): boolean {
  return !!left && !!right
    && left.actorDevice === right.actorDevice
    && left.actorScope === right.actorScope
    && left.parallel === right.parallel
    && left.rootTaskId === right.rootTaskId
    && left.projectId === right.projectId
    && left.permission === right.permission
    && left.memoryEpoch === right.memoryEpoch;
}

/** A label is display text only: no URL, credential-shaped assignment or control characters. */
export function safeOperationReceiptLabel(value: string | null | undefined): string | null {
  const clean = (value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/(?:https?:\/\/|www\.|file:\/\/|data:)\S+/giu, " ")
    .replace(/\b(?:access[_-]?token|refresh[_-]?token|token|secret|signature)\s*[=:]\s*\S+/giu, " ")
    .replace(/\bconfirm\s+[A-Za-z0-9_-]{8,}\b/giu, " ")
    .replace(/(?:^|\s)(?:[A-Za-z]:\\\S*|~?\/\S*)/gu, " ")
    .replace(/\b[a-f0-9]{32}\b/giu, " ")
    .replace(/\b[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\b/giu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return clean ? clean.slice(0, MAX_LABEL_CHARS) : null;
}

function cleanOperationId(value: string): string | null {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id || id.length > MAX_OPERATION_ID_CHARS) return null;
  return id;
}

function ordinalOf(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= OPERATION_RECEIPT_MAX_ORDINAL
    ? value
    : null;
}

function uniqueOrdinals(values: readonly unknown[] | undefined): number[] {
  const out: number[] = [];
  for (const value of values ?? []) {
    const ordinal = ordinalOf(value);
    if (ordinal !== null && !out.includes(ordinal)) out.push(ordinal);
  }
  return out.sort((left, right) => left - right);
}

function uniqueFailures(values: readonly { ordinal: number; reason: string }[] | undefined): OperationMediaFailure[] {
  const out: OperationMediaFailure[] = [];
  for (const value of values ?? []) {
    const ordinal = ordinalOf(value?.ordinal);
    const reason = value?.reason;
    if (ordinal === null || typeof reason !== "string" || !MEDIA_FAILURE_REASONS.has(reason)) continue;
    if (out.some((entry) => entry.ordinal === ordinal)) continue;
    out.push({ ordinal, reason: reason as OperationMediaFailureReason });
  }
  return out.sort((left, right) => left.ordinal - right.ordinal);
}

function removalStatus(result: RemoveSourceReceiptResult): RemoveSourceOperationReceipt["status"] {
  const current = result.sourceId ? db().savedSource(result.sourceId) : null;
  if (result.status === "declined") {
    // A declined confirmation normally leaves the source in place. If the same source is gone,
    // another real execution removed it; the live Library wins over the caller's label.
    return result.sourceExistedBefore === true && !current ? "removed" : "declined";
  }
  if (result.sourceExistedBefore === true) {
    // The live Library is the authority: a reported failure that actually deleted the row is a
    // success, and a reported success whose row is still present is not.
    return current ? (result.status === "removed" ? "failed" : result.status) : "removed";
  }
  if (result.sourceExistedBefore === false && result.status === "removed") return "failed";
  return result.status;
}

function mediaStatus(delivered: readonly number[], failed: readonly OperationMediaFailure[]):
  MediaOperationReceipt["status"] {
  if (!delivered.length) return "not-delivered";
  return failed.length ? "partial" : "delivered";
}

function rowScope(row: Record<string, unknown>): OperationReceiptScope | null {
  return operationReceiptScope({
    actorDevice: String(row.actor_device ?? ""),
    actorScope: row.actor_scope as Scope,
    parallel: row.parallel === null || row.parallel === undefined ? null : String(row.parallel),
    rootTaskId: String(row.root_task_id ?? ""),
    projectId: String(row.project_id ?? ""),
    permission: String(row.permission ?? ""),
    memoryEpoch: String(row.memory_epoch ?? ""),
  });
}

function safePayload<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function receiptFromRow(row: Record<string, unknown>): OperationReceipt | null {
  const scope = rowScope(row);
  const payload = typeof row.payload === "string" ? safePayload<Record<string, unknown>>(row.payload) : null;
  if (!scope || !payload) return null;
  const at = Number(row.at);
  const expiresAt = Number(row.expires_at);
  if (!Number.isFinite(at) || !Number.isFinite(expiresAt)) return null;
  const base = { version: 1 as const, id: String(row.id), at, expiresAt, scope };
  if (row.kind === "remove-source") {
    const status = payload.status;
    if (status !== "removed" && status !== "failed" && status !== "declined") return null;
    return {
      ...base,
      kind: "remove-source",
      status,
      label: safeOperationReceiptLabel(typeof payload.label === "string" ? payload.label : null),
    };
  }
  if (row.kind === "media") {
    const action = payload.action;
    const status = payload.status;
    if (action !== "media" && action !== "retry-images") return null;
    if (status !== "delivered" && status !== "partial" && status !== "not-delivered") return null;
    const deliveredOrdinals = uniqueOrdinals(Array.isArray(payload.deliveredOrdinals) ? payload.deliveredOrdinals : []);
    const failed = uniqueFailures(Array.isArray(payload.failed)
      ? payload.failed as { ordinal: number; reason: string }[]
      : []);
    if (mediaStatus(deliveredOrdinals, failed) !== status) return null;
    return {
      ...base,
      kind: "media",
      action,
      status,
      deliveredOrdinals,
      failed,
      label: safeOperationReceiptLabel(typeof payload.label === "string" ? payload.label : null),
    };
  }
  return null;
}

function insertReceipt(receipt: OperationReceipt): OperationReceipt | null {
  const payload = receipt.kind === "remove-source"
    ? { version: 1, status: receipt.status, label: receipt.label }
    : {
        version: 1,
        action: receipt.action,
        status: receipt.status,
        deliveredOrdinals: receipt.deliveredOrdinals,
        failed: receipt.failed,
        label: receipt.label,
      };
  handle()
    .query(
      `INSERT OR IGNORE INTO operation_receipt
        (id, at, expires_at, actor_device, actor_scope, parallel, root_task_id, project_id,
         permission, memory_epoch, kind, status, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      receipt.id,
      receipt.at,
      receipt.expiresAt,
      receipt.scope.actorDevice,
      receipt.scope.actorScope,
      receipt.scope.parallel,
      receipt.scope.rootTaskId,
      receipt.scope.projectId,
      receipt.scope.permission,
      receipt.scope.memoryEpoch,
      receipt.kind,
      receipt.status,
      JSON.stringify(payload),
    );
  const row = handle().query("SELECT * FROM operation_receipt WHERE id = ?").get(receipt.id) as Record<string, unknown> | null;
  const stored = row ? receiptFromRow(row) : null;
  if (stored) {
    // An operation id belongs to the scope that first recorded it. A different caller reusing the
    // id must not receive another scope's receipt.
    return sameOperationReceiptScope(stored.scope, receipt.scope) ? stored : null;
  }
  return receipt;
}

/**
 * Persist one already-executed result. The operation id is the idempotency key: a duplicate delivery
 * or a concurrent confirmation with the same host operation cannot add a second row, and the first
 * real result stays authoritative. A caller that only has a preview, user text or an unexecuted
 * request has no result to pass here.
 */
export function recordOperationReceipt(input: RecordOperationReceiptInput): OperationReceipt | null {
  const id = cleanOperationId(input.operationId);
  const scope = operationReceiptScope(input.scope);
  if (!id || !scope || scope.actorScope === "notify") return null;
  const at = typeof input.at === "number" && Number.isFinite(input.at) ? input.at : Date.now();
  const ttl = typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) && input.ttlMs > 0
    ? Math.min(Math.floor(input.ttlMs), 7 * 24 * 3_600_000)
    : OPERATION_RECEIPT_TTL_MS;
  const expiresAt = at + ttl;
  const result = input.result as OperationReceiptResult | null | undefined;
  if (!result || typeof result !== "object" || (result.kind !== "remove-source" && result.kind !== "media")) return null;
  let receipt: OperationReceipt;
  if (result.kind === "remove-source") {
    if (result.status !== "removed" && result.status !== "failed" && result.status !== "declined") return null;
    receipt = {
      version: 1,
      id,
      at,
      expiresAt,
      scope,
      kind: "remove-source",
      status: removalStatus(result),
      label: safeOperationReceiptLabel(result.label),
    };
  } else {
    if (result.action !== "media" && result.action !== "retry-images") return null;
    const deliveredOrdinals = uniqueOrdinals(result.deliveredOrdinals);
    const failed = uniqueFailures(result.failed);
    receipt = {
      version: 1,
      id,
      at,
      expiresAt,
      scope,
      kind: "media",
      action: result.action,
      status: mediaStatus(deliveredOrdinals, failed),
      deliveredOrdinals,
      failed,
      label: safeOperationReceiptLabel(result.label),
    };
  }
  handle().query("DELETE FROM operation_receipt WHERE expires_at < ?").run(at - CLEANUP_AFTER_MS);
  return insertReceipt(receipt);
}

/** Record the Library's actual state after one confirmation; `removed` is never taken from text. */
export function recordRemoveSourceOutcome(input: {
  operationId: string;
  scope: OperationReceiptScope;
  sourceId: string;
  sourceExistedBefore: boolean;
  status?: "removed" | "failed" | "declined";
  label?: string | null;
  at?: number;
  ttlMs?: number;
}): OperationReceipt | null {
  return recordOperationReceipt({
    operationId: input.operationId,
    scope: input.scope,
    at: input.at,
    ttlMs: input.ttlMs,
    result: {
      kind: "remove-source",
      sourceId: input.sourceId,
      sourceExistedBefore: input.sourceExistedBefore,
      status: input.status ?? (input.sourceExistedBefore ? "removed" : "failed"),
      label: input.label ?? null,
    },
  });
}

/** Record exactly the positions a media transport confirmed and those it left unsent. */
export function recordMediaOutcome(input: {
  operationId: string;
  scope: OperationReceiptScope;
  action: "media" | "retry-images";
  deliveredOrdinals: readonly number[];
  failed?: readonly { ordinal: number; reason: string }[];
  label?: string | null;
  at?: number;
  ttlMs?: number;
}): OperationReceipt | null {
  return recordOperationReceipt({
    operationId: input.operationId,
    scope: input.scope,
    at: input.at,
    ttlMs: input.ttlMs,
    result: {
      kind: "media",
      action: input.action,
      deliveredOrdinals: input.deliveredOrdinals,
      failed: input.failed,
      label: input.label ?? null,
    },
  });
}

function mismatchReason(row: OperationReceiptScope, scope: OperationReceiptScope): OperationReceiptRefusal | null {
  if (row.actorScope !== scope.actorScope) return "authorization-changed";
  if (row.parallel !== scope.parallel) return "channel-changed";
  if (row.projectId !== scope.projectId) return "project-changed";
  if (row.permission !== scope.permission) return "grant-changed";
  if (row.memoryEpoch !== scope.memoryEpoch) return "memory-changed";
  return null;
}

/**
 * The newest unexpired receipt for this exact scope. Rows from another actor/root are invisible. A
 * same-actor row under a changed lane, project, grant or epoch proves only that the scope changed;
 * its operation details are not returned.
 */
export function latestOperationReceipt(
  scope: OperationReceiptScope,
  options: { now?: number; kind?: OperationReceiptKind } = {},
): OperationReceiptLookup {
  const current = operationReceiptScope(scope);
  if (!current || current.actorScope === "notify") return { kind: "refused", reason: "invalid-scope" };
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const kind = options.kind;
  const rows = handle()
    .query(
      `SELECT * FROM operation_receipt
       WHERE root_task_id = ? AND actor_device = ?
       ${kind ? "AND kind = ?" : ""}
       ORDER BY at DESC, rowid DESC LIMIT 12`,
    )
    .all(...(kind ? [current.rootTaskId, current.actorDevice, kind] : [current.rootTaskId, current.actorDevice])) as Record<string, unknown>[];
  if (!rows.length) return { kind: "none" };

  const parsed: OperationReceipt[] = [];
  let mismatch: OperationReceiptRefusal | null = null;
  for (const row of rows) {
    const receipt = receiptFromRow(row);
    if (!receipt) continue;
    parsed.push(receipt);
    if (sameOperationReceiptScope(receipt.scope, current)) {
      if (receipt.expiresAt <= now) return { kind: "refused", reason: "expired" };
      return { kind: "found", receipt };
    }
    mismatch ??= mismatchReason(receipt.scope, current);
  }
  if (mismatch) return { kind: "refused", reason: mismatch };
  return { kind: "none" };
}

function ordinalList(values: readonly number[], language: "zh" | "en"): string {
  return values.length ? values.join(language === "zh" ? "、" : ", ") : (language === "zh" ? "无" : "none");
}

function failureReasonText(reason: OperationMediaFailureReason, language: "zh" | "en"): string {
  const zh: Record<OperationMediaFailureReason, string> = {
    missing: "缺失",
    "not-delivered": "不在实际已发送集合",
    unavailable: "不可读取",
    "invalid-image": "图片无效",
    stale: "目标或原件已变化",
    "send-failed": "发送失败",
  };
  const en: Record<OperationMediaFailureReason, string> = {
    missing: "missing",
    "not-delivered": "not in the delivered set",
    unavailable: "unavailable",
    "invalid-image": "invalid image",
    stale: "target or original changed",
    "send-failed": "send failed",
  };
  return language === "zh" ? zh[reason] : en[reason];
}

function failedPositions(failed: readonly OperationMediaFailure[], language: "zh" | "en"): string {
  return failed
    .map((entry) => language === "zh"
      ? `第 ${entry.ordinal} 张（${failureReasonText(entry.reason, language)}）`
      : `image ${entry.ordinal} (${failureReasonText(entry.reason, language)})`)
    .join(language === "zh" ? "；" : "; ");
}

function labelSuffix(label: string | null, language: "zh" | "en"): string {
  if (!label) return "";
  return language === "zh" ? `（《${label}》）` : ` (“${label}”)`;
}

/** The short, deterministic answer to “what happened to the last operation?”. */
export function operationReceiptReply(lookup: OperationReceiptLookup, language: string): string {
  const zh = !String(language ?? "").toLowerCase().startsWith("en");
  if (lookup.kind === "none") {
    return zh ? "最近没有可查询的操作结果。" : "There is no recent operation result to report.";
  }
  if (lookup.kind === "refused") {
    switch (lookup.reason) {
      case "expired":
        return zh ? "最近一次操作的记录已经过期，不能确认结果。" : "The last operation record has expired, so its result cannot be confirmed.";
      case "memory-changed":
        return zh ? "资料库版本已经变化，不能查询最近一次操作的结果。" : "The Library revision changed, so the last operation result cannot be queried.";
      case "project-changed":
        return zh ? "当前会话的项目已经变化，不能查询最近一次操作的结果。" : "The conversation's project changed, so the last operation result cannot be queried.";
      case "channel-changed":
        return zh ? "当前会话或通道已经变化，不能查询最近一次操作的结果。" : "The conversation or channel changed, so the last operation result cannot be queried.";
      case "authorization-changed":
      case "grant-changed":
      case "invalid-scope":
        return zh ? "权限已经变化，不能查询最近一次操作的结果。" : "Permissions changed, so the last operation result cannot be queried.";
    }
  }
  const receipt = lookup.receipt;
  if (receipt.kind === "remove-source") {
    if (receipt.status === "removed") {
      return zh
        ? `最近一次操作：取消收藏成功${labelSuffix(receipt.label, "zh")}。`
        : `Last operation: the saved source was removed${labelSuffix(receipt.label, "en")}.`;
    }
    if (receipt.status === "declined") {
      return zh
        ? "最近一次操作：取消收藏已取消，没有删除资料。"
        : "Last operation: the cancellation was declined; nothing was removed.";
    }
    return zh
      ? `最近一次操作：取消收藏没有成功${labelSuffix(receipt.label, "zh")}，资料仍在资料库中。`
      : `Last operation: the saved source was not removed${labelSuffix(receipt.label, "en")}; it is still in the Library.`;
  }
  const action = receipt.action === "retry-images"
    ? (zh ? "图片重试" : "image retry")
    : (zh ? "图片发送" : "image delivery");
  if (receipt.status === "delivered") {
    return zh
      ? `最近一次操作：${action}成功，已发送第 ${ordinalList(receipt.deliveredOrdinals, "zh")} 张。`
      : `Last operation: ${action} succeeded; image${receipt.deliveredOrdinals.length === 1 ? "" : "s"} ${ordinalList(receipt.deliveredOrdinals, "en")} were sent.`;
  }
  if (receipt.status === "partial") {
    return zh
      ? `最近一次操作：${action}部分成功，已发送第 ${ordinalList(receipt.deliveredOrdinals, "zh")} 张；${failedPositions(receipt.failed, "zh")}未发送，序号保持不变。`
      : `Last operation: ${action} partly succeeded; image${receipt.deliveredOrdinals.length === 1 ? "" : "s"} ${ordinalList(receipt.deliveredOrdinals, "en")} were sent; ${failedPositions(receipt.failed, "en")} was not sent, and positions were not renumbered.`;
  }
  if (!receipt.failed.length) {
    return zh
      ? `最近一次操作：${action}没有成功，没有图片发送成功。`
      : `Last operation: ${action} did not succeed; no image was sent.`;
  }
  return zh
    ? `最近一次操作：${action}没有成功，没有图片发送成功；${failedPositions(receipt.failed, "zh")}未发送，序号保持不变。`
    : `Last operation: ${action} did not succeed; no image was sent; ${failedPositions(receipt.failed, "en")} was not sent, and positions were not renumbered.`;
}

/** Test and controlled-reset seam. Production never clears receipts during a conversation. */
export function clearOperationReceipts(scope?: OperationReceiptScope): void {
  const connection = handle();
  const current = scope ? operationReceiptScope(scope) : null;
  if (!current) {
    connection.query("DELETE FROM operation_receipt").run();
    return;
  }
  connection
    .query(
      `DELETE FROM operation_receipt
       WHERE actor_device = ? AND actor_scope = ? AND COALESCE(parallel, '') = COALESCE(?, '')
         AND root_task_id = ? AND project_id = ? AND permission = ? AND memory_epoch = ?`,
    )
    .run(
      current.actorDevice,
      current.actorScope,
      current.parallel,
      current.rootTaskId,
      current.projectId,
      current.permission,
      current.memoryEpoch,
    );
}
