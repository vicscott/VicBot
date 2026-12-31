import { createHash } from "node:crypto";
import { db } from "../store";

/**
 * Unified Memory Core & Version Dependency Graph (ADR-23 ~ ADR-25).
 *
 * Implements the four canonical logical records backed by SQLite transactions:
 *   1. `memory_object`     — stable object identity, retention policy (`short` | `long`), scope & lifecycle
 *   2. `memory_revision`   — immutable versioned snapshots with content digest, transaction time (`recorded_at`),
 *                            optional fact validity window (`valid_from`..`valid_to`) and structured change metadata
 *   3. `memory_head`       — single authoritative effective version pointer per scope (with optional temporary expiry)
 *   4. `memory_dependency` — typed version dependency graph (`supersedes`, `derived_from`, `cites`, `inherits`)
 *                            with `current`/`pinned` semantics, optional fine-grained selectors and synchronous
 *                            transitive invalidation
 */

export type MemoryObjectKind =
  | "note"
  | "message"
  | "attachment"
  | "source"
  | "wiki"
  | "workspace"
  | "artifact"
  | "summary";

export type MemoryRetention = "short" | "long";
export type MemoryObjectStatus = "active" | "withdrawn" | "forgotten";
export type MemoryRevisionStatus = "published" | "superseded" | "revoked" | "forgotten";
export type MemoryRelation = "supersedes" | "derived_from" | "cites" | "inherits";
export type DependencyMode = "current" | "pinned";
export type DependencyStatus = "valid" | "stale" | "blocked";

export interface MemorySelector {
  /** Named structured fields/columns read from a table or JSON record. */
  fields?: readonly string[];
  /** Physical 1-based page numbers for PDF/document reads. */
  pages?: readonly number[];
  /** Section/heading identifiers for Markdown/Wiki reads. */
  sections?: readonly string[];
  /** Inclusive line range [start, end] for line-addressed reads. */
  lines?: readonly [number, number];
  /** True when the read represents an aggregate/filter over a collection (member add/remove invalidates it). */
  queryCollection?: boolean;
  /** Optional algorithm or parser version bound to the selector interpretation. */
  algorithmVersion?: string;
}

export interface MemoryObjectRecord {
  id: string;
  kind: MemoryObjectKind;
  retention: MemoryRetention;
  scope: string;
  project: string;
  mediaType: string;
  status: MemoryObjectStatus;
  createdAt: number;
  updatedAt: number;
}

export interface MemoryRevisionRecord {
  memoryId: string;
  version: number;
  scope: string;
  digest: string;
  eventId: string | null;
  operation: string | null;
  locator: string | null;
  recordedAt: number;
  validFrom: number | null;
  validTo: number | null;
  supersedesVersion: number | null;
  changedFields: string[] | null;
  status: MemoryRevisionStatus;
  meta: Record<string, unknown>;
}

export interface MemoryHeadRecord {
  scope: string;
  memoryId: string;
  version: number;
  digest: string;
  inheritsScope: string | null;
  expiresAt: number | null;
  updatedAt: number;
}

export interface MemoryDependencyRecord {
  id: number;
  resultRef: string;
  relation: MemoryRelation;
  sourceRef: string;
  sourceId: string;
  sourceVersion: number;
  scope: string;
  mode: DependencyMode;
  selector: MemorySelector | null;
  sourceDigest: string | null;
  status: DependencyStatus;
  statusReason: string | null;
  verifiedAt: number | null;
  createdAt: number;
}

export function memoryObjectId(kind: MemoryObjectKind, bareId: string): string {
  const clean = bareId.trim();
  if (!clean) throw new Error("memory object id must be non-empty");
  return clean.startsWith(`${kind}:`) ? clean : `${kind}:${clean}`;
}

export function versionRef(memoryId: string, version: number): string {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error(`invalid memory version: ${version}`);
  return `${memoryId}@v${version}`;
}

export function parseVersionRef(ref: string): { memoryId: string; version: number } | null {
  const match = /^(.+)@v(\d+)$/u.exec(ref.trim());
  if (!match) return null;
  const version = Number(match[2]);
  if (!Number.isSafeInteger(version) || version < 1) return null;
  return { memoryId: match[1]!, version };
}

function inTx<T>(fn: () => T): T {
  const sql = db().db;
  return sql.inTransaction ? fn() : sql.transaction(fn).immediate();
}

export function digestContent(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface ObjectRow {
  id: string;
  kind: MemoryObjectKind;
  retention: MemoryRetention;
  scope: string;
  project: string;
  media_type: string;
  status: MemoryObjectStatus;
  created_at: number;
  updated_at: number;
}

interface RevisionRow {
  memory_id: string;
  version: number;
  scope: string;
  digest: string;
  event_id: string | null;
  operation: string | null;
  locator: string | null;
  recorded_at: number;
  valid_from: number | null;
  valid_to: number | null;
  supersedes_version: number | null;
  changed_fields: string | null;
  status: MemoryRevisionStatus;
  meta_json: string;
}

interface HeadRow {
  scope: string;
  memory_id: string;
  version: number;
  digest: string;
  inherits_scope: string | null;
  expires_at: number | null;
  updated_at: number;
}

interface DependencyRow {
  id: number;
  result_ref: string;
  relation: MemoryRelation;
  source_ref: string;
  source_id: string;
  source_version: number;
  scope: string;
  mode: DependencyMode;
  selector_json: string | null;
  source_digest: string | null;
  status: DependencyStatus;
  status_reason: string | null;
  verified_at: number | null;
  created_at: number;
}

function toObject(row: ObjectRow): MemoryObjectRecord {
  return {
    id: row.id,
    kind: row.kind,
    retention: row.retention,
    scope: row.scope,
    project: row.project,
    mediaType: row.media_type,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRevision(row: RevisionRow): MemoryRevisionRecord {
  return {
    memoryId: row.memory_id,
    version: row.version,
    scope: row.scope,
    digest: row.digest,
    eventId: row.event_id,
    operation: row.operation,
    locator: row.locator,
    recordedAt: row.recorded_at,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    supersedesVersion: row.supersedes_version,
    changedFields: parseJson<string[] | null>(row.changed_fields, null),
    status: row.status,
    meta: parseJson<Record<string, unknown>>(row.meta_json, {}),
  };
}

function toHead(row: HeadRow): MemoryHeadRecord {
  return {
    scope: row.scope,
    memoryId: row.memory_id,
    version: row.version,
    digest: row.digest,
    inheritsScope: row.inherits_scope,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

function toDependency(row: DependencyRow): MemoryDependencyRecord {
  return {
    id: row.id,
    resultRef: row.result_ref,
    relation: row.relation,
    sourceRef: row.source_ref,
    sourceId: row.source_id,
    sourceVersion: row.source_version,
    scope: row.scope,
    mode: row.mode,
    selector: parseJson<MemorySelector | null>(row.selector_json, null),
    sourceDigest: row.source_digest,
    status: row.status,
    statusReason: row.status_reason,
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
  };
}

export interface PublishMemoryRevisionInput {
  id: string;
  kind: MemoryObjectKind;
  retention: MemoryRetention;
  scope: string;
  project?: string;
  mediaType?: string;
  /** Explicit version when syncing an existing versioned store; omit to auto-increment. */
  version?: number;
  /** Optimistic concurrency guard: must match the current head version in `scope` when supplied. */
  expectedVersion?: number | null;
  digest: string;
  eventId?: string | null;
  operation?: string | null;
  locator?: string | null;
  recordedAt?: number;
  validFrom?: number | null;
  validTo?: number | null;
  inheritsScope?: string | null;
  /** Expiry timestamp for temporary local overlays (ADR-24). */
  expiresAt?: number | null;
  /**
   * Concrete structured fields changed relative to the superseded revision.
   * Leave undefined/null for unstructured prose, whole-file edits or row reorders so invalidation
   * stays conservative.
   */
  changedFields?: readonly string[] | null;
  /** True when collection membership (added/removed rows or reordered elements) changed. */
  collectionChanged?: boolean;
  meta?: Record<string, unknown>;
}

export type PublishMemoryOutcome =
  | {
      ok: true;
      memoryId: string;
      version: number;
      ref: string;
      digest: string;
      replayed: boolean;
      invalidated: string[];
    }
  | { ok: false; reason: "forgotten" | "conflict"; detail: string };

/**
 * Publishes one immutable revision in a single SQLite transaction, advances the scope's
 * authoritative `memory_head`, and synchronously invalidates affected downstream dependencies.
 */
export function publishMemoryRevision(input: PublishMemoryRevisionInput): PublishMemoryOutcome {
  const sql = db().db;
  const now = input.recordedAt ?? Date.now();
  const memoryId = memoryObjectId(input.kind, input.id);
  const project = input.project ?? "";
  const mediaType = input.mediaType ?? "text/markdown";

  return inTx((): PublishMemoryOutcome => {
    const existingObj = sql.query("SELECT * FROM memory_object WHERE id = ?").get(memoryId) as ObjectRow | null;
    if (existingObj?.status === "forgotten") {
      return { ok: false, reason: "forgotten", detail: `${memoryId} was permanently forgotten` };
    }

    if (input.operation) {
      const prior = sql
        .query("SELECT memory_id, version, digest FROM memory_revision WHERE operation = ?")
        .get(input.operation) as { memory_id: string; version: number; digest: string } | null;
      if (prior) {
        if (prior.memory_id === memoryId && prior.digest === input.digest) {
          return {
            ok: true,
            memoryId,
            version: prior.version,
            ref: versionRef(memoryId, prior.version),
            digest: prior.digest,
            replayed: true,
            invalidated: [],
          };
        }
        return { ok: false, reason: "conflict", detail: `operation ${input.operation} already committed different content` };
      }
    }

    const headRow = sql
      .query("SELECT * FROM memory_head WHERE scope = ? AND memory_id = ?")
      .get(input.scope, memoryId) as HeadRow | null;
    const latestRev = sql
      .query("SELECT MAX(version) AS max_ver FROM memory_revision WHERE memory_id = ?")
      .get(memoryId) as { max_ver: number | null } | null;
    const currentScopeVer = headRow?.version ?? null;
    if (input.expectedVersion !== undefined && currentScopeVer !== input.expectedVersion) {
      return {
        ok: false,
        reason: "conflict",
        detail: `expected ${memoryId}@v${input.expectedVersion ?? 0} in ${input.scope}, found v${currentScopeVer ?? 0}`,
      };
    }

    const nextVersion = input.version ?? Math.max(currentScopeVer ?? 0, latestRev?.max_ver ?? 0) + 1;

    // Idempotent sync when mirroring an already-recorded exact version with identical digest.
    const sameVer = sql
      .query("SELECT * FROM memory_revision WHERE memory_id = ? AND version = ?")
      .get(memoryId, nextVersion) as RevisionRow | null;
    if (sameVer) {
      if (sameVer.digest === input.digest && sameVer.status === "published") {
        sql
          .query(
            `INSERT INTO memory_head(scope, memory_id, version, digest, inherits_scope, expires_at, updated_at)
             VALUES(?,?,?,?,?,?,?)
             ON CONFLICT(scope, memory_id) DO UPDATE SET
               version=excluded.version, digest=excluded.digest, inherits_scope=excluded.inherits_scope,
               expires_at=excluded.expires_at, updated_at=excluded.updated_at`,
          )
          .run(input.scope, memoryId, nextVersion, input.digest, input.inheritsScope ?? null, input.expiresAt ?? null, now);
        return {
          ok: true,
          memoryId,
          version: nextVersion,
          ref: versionRef(memoryId, nextVersion),
          digest: input.digest,
          replayed: true,
          invalidated: [],
        };
      }
      // Same version with a different digest (e.g., an external hand edit on a legacy file mirror)
      // must invalidate dependents immediately rather than silently passing as unchanged.
      sql
        .query("UPDATE memory_revision SET digest = ?, recorded_at = ?, changed_fields = NULL WHERE memory_id = ? AND version = ?")
        .run(input.digest, now, memoryId, nextVersion);
      sql
        .query("UPDATE memory_head SET digest = ?, updated_at = ? WHERE scope = ? AND memory_id = ?")
        .run(input.digest, now, input.scope, memoryId);
      const invalidated = invalidateDependentsInTx(memoryId, {
        newVersion: nextVersion,
        newDigest: input.digest,
        changedFields: null,
        collectionChanged: true,
        reason: `${memoryId}@v${nextVersion} content digest changed`,
      });
      return {
        ok: true,
        memoryId,
        version: nextVersion,
        ref: versionRef(memoryId, nextVersion),
        digest: input.digest,
        replayed: false,
        invalidated,
      };
    }

    if (!existingObj) {
      sql
        .query(
          `INSERT INTO memory_object(id, kind, retention, scope, project, media_type, status, created_at, updated_at)
           VALUES(?,?,?,?,?,?,'active',?,?)`,
        )
        .run(memoryId, input.kind, input.retention, input.scope, project, mediaType, now, now);
    } else {
      const permanentScopeMove = existingObj.scope !== input.scope && input.expiresAt == null && !input.inheritsScope;
      if (permanentScopeMove) {
        sql.query("DELETE FROM memory_head WHERE scope = ? AND memory_id = ?").run(existingObj.scope, memoryId);
      }
      sql
        .query(
          "UPDATE memory_object SET retention = ?, scope = ?, project = ?, media_type = ?, status = 'active', updated_at = ? WHERE id = ?",
        )
        .run(
          input.retention,
          permanentScopeMove ? input.scope : existingObj.scope,
          project || existingObj.project,
          mediaType,
          now,
          memoryId,
        );
    }

    const permanentScopeMove = !!existingObj && existingObj.scope !== input.scope && input.expiresAt == null && !input.inheritsScope;
    const priorVersion = currentScopeVer ?? (permanentScopeMove ? (latestRev?.max_ver ?? null) : null);
    const supersedesVersion = priorVersion !== null && priorVersion !== nextVersion ? priorVersion : null;
    if (supersedesVersion !== null) {
      sql
        .query("UPDATE memory_revision SET status = 'superseded' WHERE memory_id = ? AND version = ? AND status = 'published'")
        .run(memoryId, supersedesVersion);
    }

    const changedJson =
      input.changedFields && input.changedFields.length > 0 && !input.collectionChanged
        ? JSON.stringify([...new Set(input.changedFields)])
        : null;

    sql
      .query(
        `INSERT INTO memory_revision(
           memory_id, version, scope, digest, event_id, operation, locator,
           recorded_at, valid_from, valid_to, supersedes_version, changed_fields, status, meta_json
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'published',?)`,
      )
      .run(
        memoryId,
        nextVersion,
        input.scope,
        input.digest,
        input.eventId ?? null,
        input.operation ?? null,
        input.locator ?? null,
        now,
        input.validFrom ?? null,
        input.validTo ?? null,
        supersedesVersion,
        changedJson,
        JSON.stringify(input.meta ?? {}),
      );

    sql
      .query(
        `INSERT INTO memory_head(scope, memory_id, version, digest, inherits_scope, expires_at, updated_at)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(scope, memory_id) DO UPDATE SET
           version=excluded.version, digest=excluded.digest, inherits_scope=excluded.inherits_scope,
           expires_at=excluded.expires_at, updated_at=excluded.updated_at`,
      )
      .run(input.scope, memoryId, nextVersion, input.digest, input.inheritsScope ?? null, input.expiresAt ?? null, now);

    const ref = versionRef(memoryId, nextVersion);
    if (supersedesVersion !== null) {
      const prevRef = versionRef(memoryId, supersedesVersion);
      sql
        .query(
          `INSERT OR IGNORE INTO memory_dependency(
             result_ref, relation, source_ref, source_id, source_version, scope, mode,
             selector_json, source_digest, status, status_reason, verified_at, created_at
           ) VALUES(?, 'supersedes', ?, ?, ?, ?, 'pinned', NULL, ?, 'valid', NULL, ?, ?)`,
        )
        .run(ref, prevRef, memoryId, supersedesVersion, input.scope, headRow?.digest ?? null, now, now);
    }

    const invalidated =
      supersedesVersion !== null
        ? invalidateDependentsInTx(memoryId, {
            newVersion: nextVersion,
            newDigest: input.digest,
            changedFields: input.changedFields ?? null,
            collectionChanged: !!input.collectionChanged,
            reason: `${memoryId} updated (v${supersedesVersion} → v${nextVersion})`,
          })
        : [];

    return { ok: true, memoryId, version: nextVersion, ref, digest: input.digest, replayed: false, invalidated };
  });
}

export interface RecordDependencyInput {
  resultRef: string;
  relation: MemoryRelation;
  sourceRef: string;
  scope: string;
  mode?: DependencyMode;
  selector?: MemorySelector | null;
  sourceDigest?: string | null;
  now?: number;
}

/** Records one typed dependency edge (`supersedes`, `derived_from`, `cites`, or `inherits`). */
export function recordMemoryDependency(input: RecordDependencyInput): MemoryDependencyRecord {
  const parsed = parseVersionRef(input.sourceRef);
  if (!parsed) throw new Error(`dependency sourceRef must be versioned (<id>@v<n>): ${input.sourceRef}`);
  const sql = db().db;
  const now = input.now ?? Date.now();
  const mode = input.mode ?? "current";
  const selectorJson = input.selector ? JSON.stringify(input.selector) : null;

  let digest = input.sourceDigest ?? null;
  if (!digest) {
    const rev = sql
      .query("SELECT digest FROM memory_revision WHERE memory_id = ? AND version = ?")
      .get(parsed.memoryId, parsed.version) as { digest: string } | null;
    digest = rev?.digest ?? null;
  }

  sql
    .query(
      `INSERT INTO memory_dependency(
         result_ref, relation, source_ref, source_id, source_version, scope, mode,
         selector_json, source_digest, status, status_reason, verified_at, created_at
       ) VALUES(?,?,?,?,?,?,?,?,?,'valid',NULL,?,?)
       ON CONFLICT(result_ref, relation, source_ref, scope) DO UPDATE SET
         mode=excluded.mode, selector_json=excluded.selector_json, source_digest=excluded.source_digest,
         status='valid', status_reason=NULL, verified_at=excluded.verified_at`,
    )
    .run(
      input.resultRef,
      input.relation,
      input.sourceRef,
      parsed.memoryId,
      parsed.version,
      input.scope,
      mode,
      selectorJson,
      digest,
      now,
      now,
    );

  const row = sql
    .query("SELECT * FROM memory_dependency WHERE result_ref = ? AND relation = ? AND source_ref = ? AND scope = ?")
    .get(input.resultRef, input.relation, input.sourceRef, input.scope) as DependencyRow;
  return toDependency(row);
}

/**
 * Decides whether a `current` edge is unaffected by an upstream revision change.
 *
 * Only returns true when BOTH the edge's selector AND the upstream revision supply concrete,
 * non-collection structured field sets with empty intersection. Any ambiguity fails closed and
 * triggers invalidation.
 */
function selectorUnaffected(
  selector: MemorySelector | null,
  changedFields: readonly string[] | null | undefined,
  collectionChanged: boolean,
): boolean {
  if (collectionChanged) return false;
  if (!selector || selector.queryCollection) return false;
  if (!selector.fields || selector.fields.length === 0) return false;
  if (!changedFields || changedFields.length === 0) return false;
  const changed = new Set(changedFields);
  return selector.fields.every((field) => !changed.has(field));
}

interface InvalidateOptions {
  newVersion?: number;
  newDigest?: string;
  changedFields?: readonly string[] | null;
  collectionChanged?: boolean;
  action?: "update" | "withdraw" | "revoke" | "forget";
  reason: string;
}

/**
 * Synchronously walks the reverse dependency graph and marks every affected downstream result
 * `stale` (on update) or `blocked` (on revoke/withdraw/forget), regardless of graph depth.
 */
function invalidateDependentsInTx(rootSourceId: string, opts: InvalidateOptions): string[] {
  const sql = db().db;
  const action = opts.action ?? "update";
  const hardBlock = action !== "update";
  const nextStatus: DependencyStatus = hardBlock ? "blocked" : "stale";

  const affectedResults = new Set<string>();
  const queue: string[] = [];

  // Step 1: direct edges referencing `rootSourceId`
  const direct = sql
    .query("SELECT * FROM memory_dependency WHERE source_id = ? AND relation != 'supersedes'")
    .all(rootSourceId) as DependencyRow[];

  for (const row of direct) {
    if (hardBlock) {
      // Withdrawal, revocation and permanent forget override `pinned` mode too (ADR-25).
      sql
        .query("UPDATE memory_dependency SET status = 'blocked', status_reason = ? WHERE id = ?")
        .run(opts.reason, row.id);
      if (!affectedResults.has(row.result_ref)) {
        affectedResults.add(row.result_ref);
        queue.push(row.result_ref);
      }
      continue;
    }

    // Ordinary revision update: pinned historical dependencies remain pinned (marked historical on read).
    if (row.mode === "pinned") continue;
    // Skip edges already pointing at the new version with matching digest.
    if (opts.newVersion !== undefined && row.source_version === opts.newVersion && (!opts.newDigest || row.source_digest === opts.newDigest)) {
      continue;
    }

    const selector = parseJson<MemorySelector | null>(row.selector_json, null);
    if (selectorUnaffected(selector, opts.changedFields, !!opts.collectionChanged)) {
      continue;
    }

    sql
      .query("UPDATE memory_dependency SET status = ?, status_reason = ? WHERE id = ?")
      .run(nextStatus, opts.reason, row.id);
    if (!affectedResults.has(row.result_ref)) {
      affectedResults.add(row.result_ref);
      queue.push(row.result_ref);
    }
  }

  // Step 2: transitive propagation (e.g., A@1 -> B@1 -> C@1 immediately invalidates C@1 even before B rebuilds)
  const visitedNodes = new Set<string>(queue);
  while (queue.length > 0) {
    const brokenRef = queue.shift()!;
    const parsedBroken = parseVersionRef(brokenRef);
    const downstream = sql
      .query(
        `SELECT * FROM memory_dependency
         WHERE relation != 'supersedes'
           AND (source_ref = ? OR (? IS NOT NULL AND source_id = ? AND source_version = ?))`,
      )
      .all(
        brokenRef,
        parsedBroken ? parsedBroken.memoryId : null,
        parsedBroken?.memoryId ?? "",
        parsedBroken?.version ?? -1,
      ) as DependencyRow[];

    for (const edge of downstream) {
      if (!hardBlock && edge.mode === "pinned") continue;
      const reason = `transitive: ${brokenRef} invalidated (${opts.reason})`;
      if (edge.status !== "blocked") {
        sql
          .query("UPDATE memory_dependency SET status = ?, status_reason = ? WHERE id = ?")
          .run(nextStatus, reason, edge.id);
      }
      if (!visitedNodes.has(edge.result_ref)) {
        visitedNodes.add(edge.result_ref);
        affectedResults.add(edge.result_ref);
        queue.push(edge.result_ref);
      }
    }
  }

  return [...affectedResults].sort();
}

export function invalidateMemoryDependents(
  sourceId: string,
  opts: {
    action?: "update" | "withdraw" | "revoke" | "forget";
    changedFields?: readonly string[] | null;
    collectionChanged?: boolean;
    reason: string;
  },
): string[] {
  return inTx(() => invalidateDependentsInTx(sourceId, opts));
}

/**
 * Withdraws, revokes or permanently forgets a memory object, removes active heads and
 * synchronously blocks every transitive dependent (including `pinned` historical results).
 */
export function revokeMemoryObject(
  memoryId: string,
  opts: { status: "withdrawn" | "forgotten"; reason: string; now?: number },
): { invalidated: string[] } {
  const sql = db().db;
  const now = opts.now ?? Date.now();
  return inTx(() => {
    const revStatus: MemoryRevisionStatus = opts.status === "forgotten" ? "forgotten" : "revoked";
    sql.query("UPDATE memory_object SET status = ?, updated_at = ? WHERE id = ?").run(opts.status, now, memoryId);
    sql.query("UPDATE memory_revision SET status = ? WHERE memory_id = ?").run(revStatus, memoryId);
    sql.query("DELETE FROM memory_head WHERE memory_id = ?").run(memoryId);
    const invalidated = invalidateDependentsInTx(memoryId, {
      action: opts.status === "forgotten" ? "forget" : "withdraw",
      reason: opts.reason,
    });
    return { invalidated };
  });
}

export interface ResolveMemoryOptions {
  /** Ordered scope precedence from narrowest to broadest, e.g. ['conversation:t1', 'project:p1', 'global']. */
  scopeChain: readonly string[];
  /** Optional transaction-time cutoff ("当时知道什么"). */
  asOfRecordedAt?: number;
  /** Optional fact-validity timestamp ("某时点生效的事实"). */
  asOfValidAt?: number;
  now?: number;
}

export interface ResolvedMemoryView {
  object: MemoryObjectRecord;
  revision: MemoryRevisionRecord;
  scope: string;
  ref: string;
  expiredOverlaySkipped: boolean;
}

/**
 * Resolves the single authoritative revision of `memoryId` for an authorized scope chain,
 * respecting temporary overlay expiry and optional bitemporal queries (ADR-23 / ADR-24).
 */
export function resolveEffectiveMemory(memoryId: string, opts: ResolveMemoryOptions): ResolvedMemoryView | null {
  const sql = db().db;
  const now = opts.now ?? Date.now();
  const objRow = sql.query("SELECT * FROM memory_object WHERE id = ?").get(memoryId) as ObjectRow | null;
  if (!objRow || objRow.status !== "active") return null;
  const object = toObject(objRow);

  // Bitemporal / historical query path: enforce scopeChain first (ADR-24 "先限定范围，再定位对象"),
  // then pick latest non-revoked revision matching recorded_at & valid window.
  if (opts.asOfRecordedAt !== undefined || opts.asOfValidAt !== undefined) {
    for (const scope of opts.scopeChain) {
      const revisions = (
        sql
          .query(
            `SELECT * FROM memory_revision
             WHERE memory_id = ? AND scope = ? AND status IN ('published','superseded')
             ORDER BY recorded_at DESC, version DESC`,
          )
          .all(memoryId, scope) as RevisionRow[]
      ).map(toRevision);

      for (const rev of revisions) {
        if (opts.asOfRecordedAt !== undefined && rev.recordedAt > opts.asOfRecordedAt) continue;
        if (opts.asOfValidAt !== undefined) {
          if (rev.validFrom !== null && opts.asOfValidAt < rev.validFrom) continue;
          if (rev.validTo !== null && opts.asOfValidAt > rev.validTo) continue;
        }
        return {
          object,
          revision: rev,
          scope,
          ref: versionRef(memoryId, rev.version),
          expiredOverlaySkipped: false,
        };
      }
    }
    return null;
  }

  let expiredOverlaySkipped = false;
  for (const scope of opts.scopeChain) {
    const headRow = sql
      .query("SELECT * FROM memory_head WHERE scope = ? AND memory_id = ?")
      .get(scope, memoryId) as HeadRow | null;
    if (!headRow) continue;
    if (headRow.expires_at !== null && headRow.expires_at <= now) {
      expiredOverlaySkipped = true;
      continue;
    }
    const revRow = sql
      .query("SELECT * FROM memory_revision WHERE memory_id = ? AND version = ?")
      .get(memoryId, headRow.version) as RevisionRow | null;
    if (!revRow || revRow.status !== "published") return null;
    if (revRow.digest !== headRow.digest) return null;
    return {
      object,
      revision: toRevision(revRow),
      scope,
      ref: versionRef(memoryId, revRow.version),
      expiredOverlaySkipped,
    };
  }
  return null;
}

export interface EquivalenceReceipt {
  resultRef: string;
  sourceId: string;
  originalVersion: number;
  verifiedAgainstVersion: number;
  selector: MemorySelector;
  verifiedAt: number;
}

export interface DependencyVerification {
  ok: boolean;
  status: "valid" | "stale" | "blocked" | "cycle" | "budget-exceeded" | "unverifiable";
  reason: string | null;
  checkedEdges: number;
  historical: boolean;
  supersededSources: { sourceRef: string; currentVersion: number }[];
  equivalenceCandidates: EquivalenceReceipt[];
}

/**
 * Recursively verifies the full dependency chain of `resultRef` before reuse, resume, delivery
 * or disclosure. Never stops at direct parent versions and never trusts stale cache flags alone.
 */
export function verifyDependencyChain(
  resultRef: string,
  opts: { now?: number; maxNodes?: number; scopeChain?: readonly string[] } = {},
): DependencyVerification {
  const sql = db().db;
  const now = opts.now ?? Date.now();
  const maxNodes = Math.max(1, opts.maxNodes ?? 256);

  let checkedEdges = 0;
  let historical = false;
  const supersededSources: { sourceRef: string; currentVersion: number }[] = [];
  const equivalenceCandidates: EquivalenceReceipt[] = [];
  const verifiedMemo = new Set<string>();

  const visit = (
    nodeRef: string,
    path: Set<string>,
  ): { ok: true } | { ok: false; status: DependencyVerification["status"]; reason: string } => {
    if (path.has(nodeRef)) {
      return { ok: false, status: "cycle", reason: `dependency cycle detected at ${nodeRef}` };
    }
    if (verifiedMemo.has(nodeRef)) return { ok: true };

    const edges = (
      sql
        .query("SELECT * FROM memory_dependency WHERE result_ref = ? AND relation != 'supersedes' ORDER BY id")
        .all(nodeRef) as DependencyRow[]
    ).map(toDependency);

    const nextPath = new Set(path).add(nodeRef);

    for (const edge of edges) {
      checkedEdges += 1;
      if (checkedEdges > maxNodes) {
        return { ok: false, status: "budget-exceeded", reason: `dependency verification exceeded ${maxNodes} edges` };
      }

      if (edge.status === "blocked") {
        return { ok: false, status: "blocked", reason: edge.statusReason ?? `${edge.sourceRef} is blocked` };
      }
      if (edge.status === "stale") {
        return { ok: false, status: "stale", reason: edge.statusReason ?? `${edge.sourceRef} is stale` };
      }

      const objRow = sql.query("SELECT * FROM memory_object WHERE id = ?").get(edge.sourceId) as ObjectRow | null;
      if (!objRow) {
        return {
          ok: false,
          status: "unverifiable",
          reason: `${edge.sourceId} is not registered in the unified memory ledger`,
        };
      }
      if (objRow.status !== "active") {
        return { ok: false, status: "blocked", reason: `${edge.sourceId} is ${objRow.status}` };
      }
      const revRow = sql
        .query("SELECT * FROM memory_revision WHERE memory_id = ? AND version = ?")
        .get(edge.sourceId, edge.sourceVersion) as RevisionRow | null;
      if (!revRow || revRow.status === "revoked" || revRow.status === "forgotten") {
        return { ok: false, status: "blocked", reason: `${edge.sourceRef} is unavailable or revoked` };
      }
      if (edge.sourceDigest && revRow.digest !== edge.sourceDigest) {
        return { ok: false, status: "stale", reason: `${edge.sourceRef} digest mismatch` };
      }

      const headScope = opts.scopeChain?.length ? opts.scopeChain : [edge.scope, objRow.scope, "global"];
      const resolved = resolveEffectiveMemory(edge.sourceId, { scopeChain: headScope, now });
      if (!resolved) {
        return { ok: false, status: "blocked", reason: `${edge.sourceId} has no active head` };
      }

      if (resolved.revision.version !== edge.sourceVersion) {
        if (edge.mode === "pinned") {
          historical = true;
          supersededSources.push({ sourceRef: edge.sourceRef, currentVersion: resolved.revision.version });
        } else {
          // Check every intermediate revision between sourceVersion and current head for selector safety.
          const interim = (
            sql
              .query(
                `SELECT version, changed_fields FROM memory_revision
                 WHERE memory_id = ? AND version > ? AND version <= ?
                 ORDER BY version ASC`,
              )
              .all(edge.sourceId, edge.sourceVersion, resolved.revision.version) as {
              version: number;
              changed_fields: string | null;
            }[]
          );
          const allSafe =
            interim.length > 0 &&
            interim.every((step) => {
              const fields = parseJson<string[] | null>(step.changed_fields, null);
              return selectorUnaffected(edge.selector, fields, false);
            });
          if (!allSafe) {
            return {
              ok: false,
              status: "stale",
              reason: `${edge.sourceId} moved from v${edge.sourceVersion} to v${resolved.revision.version}`,
            };
          }
          if (edge.selector) {
            equivalenceCandidates.push({
              resultRef: nodeRef,
              sourceId: edge.sourceId,
              originalVersion: edge.sourceVersion,
              verifiedAgainstVersion: resolved.revision.version,
              selector: edge.selector,
              verifiedAt: now,
            });
          }
        }
      }

      // Recurse into the upstream node's own dependencies (handles A@1 -> B@1 -> C@1 chains).
      const upstream = visit(edge.sourceRef, nextPath);
      if (!upstream.ok) return upstream;
    }

    verifiedMemo.add(nodeRef);
    return { ok: true };
  };

  const outcome = visit(resultRef, new Set());
  if (!outcome.ok) {
    return {
      ok: false,
      status: outcome.status,
      reason: outcome.reason,
      checkedEdges,
      historical,
      supersededSources,
      equivalenceCandidates: [],
    };
  }
  return {
    ok: true,
    status: "valid",
    reason: null,
    checkedEdges,
    historical,
    supersededSources,
    equivalenceCandidates,
  };
}

/**
 * Records an equivalence verification receipt when a downstream result's selector is proven
 * unaffected by an upstream version bump, preserving original provenance (`A@1`).
 */
export function recordEquivalenceReceipt(receipt: EquivalenceReceipt): void {
  db().ledger({
    action: "memory.dependency.equivalent",
    initiator: "engine",
    device: null,
    taskId: null,
    runId: null,
    detail: { ...receipt },
  });
  db()
    .db.query(
      "UPDATE memory_dependency SET verified_at = ? WHERE result_ref = ? AND source_id = ? AND source_version = ?",
    )
    .run(receipt.verifiedAt, receipt.resultRef, receipt.sourceId, receipt.originalVersion);
}

export function listDependencies(resultRef: string): MemoryDependencyRecord[] {
  return (
    db()
      .db.query("SELECT * FROM memory_dependency WHERE result_ref = ? ORDER BY id")
      .all(resultRef) as DependencyRow[]
  ).map(toDependency);
}

export function listMemoryRevisions(memoryId: string): MemoryRevisionRecord[] {
  return (
    db()
      .db.query("SELECT * FROM memory_revision WHERE memory_id = ? ORDER BY version ASC")
      .all(memoryId) as RevisionRow[]
  ).map(toRevision);
}

export function getMemoryObject(memoryId: string): MemoryObjectRecord | null {
  const row = db().db.query("SELECT * FROM memory_object WHERE id = ?").get(memoryId) as ObjectRow | null;
  return row ? toObject(row) : null;
}

export function memoryHead(memoryId: string, scope: string): MemoryHeadRecord | null {
  const row = db()
    .db.query("SELECT * FROM memory_head WHERE scope = ? AND memory_id = ?")
    .get(scope, memoryId) as HeadRow | null;
  return row ? toHead(row) : null;
}
