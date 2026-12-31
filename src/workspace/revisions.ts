import { revokeReference } from './comm/revoke';
import { createHash } from "node:crypto";
import { db } from "../store";
import { assertWorkspaceName, bytesOf, decode, WORKSPACE_LIMITS, workspaceObjectLimit } from "./limits";
import { digestContent, memoryObjectId, publishMemoryRevision, revokeMemoryObject } from "../memory/core";
import { workspaceEvent, WorkspaceError, ensureWorkspaceSchema } from "./schema";

/**
 * Immutable versioned objects and the grants that make them readable.
 *
 * The database holds the metadata and the bytes are addressed by digest in `workspace_object`.
 * Publishing is one transaction: a revision becomes visible only with its object, so a crash cannot
 * leave a half-written version to be read. Reclaiming removes an object only when no non-revoked
 * revision still refers to it.
 */

export type WorkspaceAction = "discover" | "read" | "cite" | "append" | "write" | "propose" | "approve";

export const WORKSPACE_ACTIONS: readonly WorkspaceAction[] = ["discover", "read", "cite", "append", "write", "propose", "approve"];

export interface WorkspaceRevision {
  rootId: string;
  domain: string;
  ref: string;
  version: number;
  digest: string;
  bytes: number;
  source: string | null;
  creator: string;
  status: "published" | "revoked";
  baseVersion: number;
  retention: string | null;
  createdAt: number;
  revokedAt: number | null;
  revokeReason: string | null;
}

interface RevisionRow {
  root_id: string;
  domain: string;
  ref: string;
  version: number;
  digest: string;
  bytes: number;
  source: string | null;
  creator: string;
  status: string;
  base_version: number;
  retention: string | null;
  created_at: number;
  revoked_at: number | null;
  revoke_reason: string | null;
}

interface ObjectRow {
  digest: string;
  bytes: number;
  content: Uint8Array | Buffer;
}

function revisionOf(row: RevisionRow): WorkspaceRevision {
  return {
    rootId: row.root_id,
    domain: row.domain,
    ref: row.ref,
    version: row.version,
    digest: row.digest,
    bytes: row.bytes,
    source: row.source,
    creator: row.creator,
    status: row.status === "revoked" ? "revoked" : "published",
    baseVersion: row.base_version,
    retention: row.retention,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    revokeReason: row.revoke_reason,
  };
}

function digestOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function workspaceRefKey(domain: string, ref: string, version: number): string {
  return `${domain}:${ref}@v${version}`;
}

export function workspaceHead(rootId: string, domain: string, ref: string): WorkspaceRevision | null {
  ensureWorkspaceSchema();
  const row = db()
    .db.query(
      `SELECT r.* FROM workspace_head h JOIN workspace_revision r
       ON r.root_id=h.root_id AND r.domain=h.domain AND r.ref=h.ref AND r.version=h.version
       WHERE h.root_id=? AND h.domain=? AND h.ref=?`,
    )
    .get(rootId, domain, ref) as RevisionRow | null;
  return row ? revisionOf(row) : null;
}

export function workspaceRevision(rootId: string, domain: string, ref: string, version: number): WorkspaceRevision | null {
  ensureWorkspaceSchema();
  const row = db()
    .db.query("SELECT * FROM workspace_revision WHERE root_id=? AND domain=? AND ref=? AND version=?")
    .get(rootId, domain, ref, version) as RevisionRow | null;
  return row ? revisionOf(row) : null;
}

export function workspaceRevisions(rootId: string, domain?: string, ref?: string): WorkspaceRevision[] {
  ensureWorkspaceSchema();
  const sql = domain
    ? ref
      ? "SELECT * FROM workspace_revision WHERE root_id=? AND domain=? AND ref=? ORDER BY version"
      : "SELECT * FROM workspace_revision WHERE root_id=? AND domain=? ORDER BY domain,ref,version"
    : "SELECT * FROM workspace_revision WHERE root_id=? ORDER BY domain,ref,version";
  const args = domain ? (ref ? [rootId, domain, ref] : [rootId, domain]) : [rootId];
  return (db().db.query(sql).all(...args) as RevisionRow[]).map(revisionOf);
}

export interface PublishRevisionInput {
  rootId: string;
  domain: string;
  ref: string;
  body: string | Uint8Array;
  source?: string | null;
  creator?: string;
  /** Expected current version; a different head is a conflict, never an overwrite. */
  baseVersion?: number;
  retention?: string | null;
  now?: number;
}

export function publishRevision(input: PublishRevisionInput): WorkspaceRevision {
  ensureWorkspaceSchema();
  assertWorkspaceName(input.domain, input.ref);
  if (!input.rootId) throw new WorkspaceError("invalid", "a workspace revision needs a root task");
  const bytes = bytesOf(input.body);
  const limit = workspaceObjectLimit(input.domain, input.ref);
  if (bytes.byteLength > limit) {
    throw new WorkspaceError(
      "quota",
      `${input.domain}:${input.ref} is ${bytes.byteLength} bytes; the ceiling is ${limit}. Split it into a referenced object instead of truncating it.`,
    );
  }
  const digest = digestOf(bytes);
  const handle = db().db;
  try {
    return handle.transaction((): WorkspaceRevision => {
      const head = workspaceHead(input.rootId, input.domain, input.ref);
      const expected = input.baseVersion ?? head?.version ?? 0;
      if ((head?.version ?? 0) !== expected) {
        throw new WorkspaceError(
          "conflict",
          `${input.domain}:${input.ref} moved from v${expected} to v${head?.version ?? 0}; keep both drafts and merge`,
        );
      }
      const used = (handle.query("SELECT COALESCE(SUM(bytes),0) AS n FROM workspace_revision WHERE root_id=? AND status<>'revoked'").get(input.rootId) as { n: number }).n;
      if (used + bytes.byteLength > WORKSPACE_LIMITS.rootBytes) {
        throw new WorkspaceError(
          "quota",
          `workspace for this root would use ${used + bytes.byteLength} bytes; the ceiling is ${WORKSPACE_LIMITS.rootBytes}`,
        );
      }
      const now = input.now ?? Date.now();
      const version = (head?.version ?? 0) + 1;
      const existing = handle.query("SELECT bytes FROM workspace_object WHERE digest=?").get(digest) as { bytes: number } | null;
      if (!existing) {
        handle.query("INSERT INTO workspace_object (digest, bytes, content, created_at) VALUES (?, ?, ?, ?)").run(digest, bytes.byteLength, bytes, now);
      }
      handle
        .query(
          `INSERT INTO workspace_revision
           (root_id, domain, ref, version, digest, bytes, source, creator, status, base_version, retention, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
        )
        .run(input.rootId, input.domain, input.ref, version, digest, bytes.byteLength, input.source ?? null, input.creator ?? "host", head?.version ?? 0, input.retention ?? null, now);
      handle
        .query(
          `INSERT INTO workspace_head (root_id, domain, ref, version, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(root_id, domain, ref) DO UPDATE SET version=excluded.version, updated_at=excluded.updated_at`,
        )
        .run(input.rootId, input.domain, input.ref, version, now);
      if (head) {
        markArtifactsStale(input.rootId, workspaceRefKey(input.domain, input.ref, head.version), "a newer workspace version was published");
        invalidateCitations(input.rootId,input.domain,input.ref,head.version,'a newer version was published',now);
      }
      publishMemoryRevision({
        id: `${input.rootId}:${input.domain}:${input.ref}`,
        kind: "workspace",
        retention: "short",
        scope: `workspace:${input.rootId}`,
        version,
        digest,
        locator: `workspace_object:${digest}`,
        recordedAt: now,
      });
      handle
        .query("INSERT INTO workspace_event (root_id, run_id, kind, detail, created_at) VALUES (?, NULL, 'publish', ?, ?)")
        .run(input.rootId, JSON.stringify({ domain: input.domain, ref: input.ref, version, digest, bytes: bytes.byteLength }), now);
      return {
        rootId: input.rootId,
        domain: input.domain,
        ref: input.ref,
        version,
        digest,
        bytes: bytes.byteLength,
        source: input.source ?? null,
        creator: input.creator ?? "host",
        status: "published",
        baseVersion: head?.version ?? 0,
        retention: input.retention ?? null,
        createdAt: now,
        revokedAt: null,
        revokeReason: null,
      };
    })();
  } catch (err) {
    if (err instanceof WorkspaceError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE|constraint/i.test(message)) {
      throw new WorkspaceError("conflict", `${input.domain}:${input.ref} changed while it was being published; keep both drafts and merge`);
    }
    throw err;
  }
}

/**
 * Publish only when the bytes differ from the head. The same goal on a later run does not create a
 * new version, so a run's recorded material does not churn and an unchanged assignment stays valid.
 */
export function publishIfChanged(input: PublishRevisionInput): WorkspaceRevision {
  const head = workspaceHead(input.rootId, input.domain, input.ref);
  const bytes = bytesOf(input.body);
  if (head && head.digest === digestOf(bytes)) return head;
  return publishRevision({ ...input, baseVersion: head?.version ?? 0 });
}

function objectFor(digest: string): ObjectRow | null {
  return db().db.query("SELECT digest, bytes, content FROM workspace_object WHERE digest=?").get(digest) as ObjectRow | null;
}

export interface ReadRevisionInput {
  rootId: string;
  domain: string;
  ref: string;
  /** Exact version. Omit only for a host read of the head; a run names its assignment version. */
  version?: number;
  /** When supplied, an active grant for this subject and action is required. */
  subject?: string;
  action?: WorkspaceAction;
  purpose?: string | null;
  recipient?: string | null;
  /** The device that asked. A grant bound to another device is refused. */
  device?: string | null;
  channel?: string | null;
  now?: number;
}

export interface ReadRevisionResult {
  revision: WorkspaceRevision;
  text: string;
  grantId: string | null;
}

export function readRevision(input: ReadRevisionInput): ReadRevisionResult {
  ensureWorkspaceSchema();
  assertWorkspaceName(input.domain, input.ref);
  const revision = input.version === undefined
    ? workspaceHead(input.rootId, input.domain, input.ref)
    : workspaceRevision(input.rootId, input.domain, input.ref, input.version);
  if (!revision) {
    throw new WorkspaceError("missing", `${input.domain}:${input.ref}${input.version === undefined ? "" : `@v${input.version}`} does not exist`);
  }
  if (revision.status === "revoked") {
    throw new WorkspaceError("revoked", `${input.domain}:${input.ref}@v${revision.version} was withdrawn${revision.revokeReason ? `: ${revision.revokeReason}` : ""}`);
  }
  const object = objectFor(revision.digest);
  if (!object) throw new WorkspaceError("missing", `${input.domain}:${input.ref}@v${revision.version} has no stored object`);
  if (object.bytes !== revision.bytes || digestOf(object.content) !== revision.digest) {
    throw new WorkspaceError("bad-hash", `${input.domain}:${input.ref}@v${revision.version} does not match its recorded digest`);
  }
  let grantId: string | null = null;
  if (input.subject) {
    const grant = activeGrant({
      rootId: input.rootId,
      subject: input.subject,
      action: input.action ?? "read",
      domain: input.domain,
      ref: input.ref,
      version: revision.version,
      purpose: input.purpose ?? null,
      recipient: input.recipient ?? null,
      device: input.device ?? null,
      channel: input.channel ?? null,
      now: input.now,
    });
    if (!grant) {
      throw new WorkspaceError("unauthorized", `${input.subject} holds no active ${input.action ?? "read"} grant for ${input.domain}:${input.ref}@v${revision.version}`);
    }
    grantId = grant.id;
  }
  return { revision, text: decode(object.content), grantId };
}

export interface PublishGrantInput {
  rootId: string;
  subject: string;
  action: WorkspaceAction;
  domain: string;
  ref: string;
  /** The exact published version this grant names. */
  version: number;
  purpose?: string | null;
  recipient?: string | null;
  device?: string | null;
  channel?: string | null;
  expiresAt?: number | null;
  /** A child grant must be the same action on the same object, never wider. */
  parentGrantId?: string | null;
  now?: number;
}

interface GrantRow {
  id: string;
  root_id: string;
  subject: string;
  purpose: string | null;
  action: string;
  domain: string;
  ref: string;
  version: number;
  recipient: string | null;
  device: string | null;
  channel: string | null;
  parent_grant_id: string | null;
  expires_at: number | null;
  revoked_at: number | null;
  revoke_reason: string | null;
  created_at: number;
}

export function publishGrant(input: PublishGrantInput): string {
  ensureWorkspaceSchema();
  assertWorkspaceName(input.domain, input.ref);
  if (!WORKSPACE_ACTIONS.includes(input.action)) throw new WorkspaceError("invalid", `unknown workspace action ${input.action}`);
  if (!Number.isInteger(input.version) || input.version < 1) throw new WorkspaceError("invalid", "a workspace grant must name an exact published version");
  if (!workspaceRevision(input.rootId, input.domain, input.ref, input.version)) {
    throw new WorkspaceError("missing", `cannot grant ${input.domain}:${input.ref}@v${input.version}; it does not exist`);
  }
  const now = input.now ?? Date.now();
  if (input.parentGrantId) {
    const parent = db().db.query("SELECT * FROM workspace_grant WHERE id=?").get(input.parentGrantId) as GrantRow | null;
    if (!parent || parent.revoked_at !== null || (parent.expires_at !== null && parent.expires_at <= now)) {
      throw new WorkspaceError("unauthorized", "the parent grant is no longer active");
    }
    if (
      parent.action !== input.action || parent.domain !== input.domain || parent.ref !== input.ref ||
      parent.version !== input.version || (parent.recipient ?? null) !== (input.recipient ?? null) ||
      (parent.device ?? null) !== (input.device ?? null) || (parent.channel ?? null) !== (input.channel ?? null)
    ) {
      throw new WorkspaceError("unauthorized", "a child workspace grant may only narrow its parent");
    }
  }
  const id = `wg_${crypto.randomUUID()}`;
  db()
    .db.query(
      `INSERT INTO workspace_grant
       (id, root_id, subject, purpose, action, domain, ref, version, recipient, device, channel, parent_grant_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.rootId, input.subject, input.purpose ?? null, input.action, input.domain, input.ref, input.version, input.recipient ?? null, input.device ?? null, input.channel ?? null, input.parentGrantId ?? null, input.expiresAt ?? null, now);
  workspaceEvent(input.rootId, null, "grant", { id, subject: input.subject, action: input.action, domain: input.domain, ref: input.ref, version: input.version }, now);
  return id;
}

export interface GrantQuery {
  rootId: string;
  subject: string;
  action: WorkspaceAction;
  domain: string;
  ref: string;
  version: number;
  purpose?: string | null;
  recipient?: string | null;
  device?: string | null;
  channel?: string | null;
  now?: number;
}

/** The grants a person or the Host page can list before revoking one. Never includes object bodies. */
export function workspaceGrants(rootId: string, subject?: string): {
  id: string;
  subject: string;
  action: WorkspaceAction;
  domain: string;
  ref: string;
  version: number;
  purpose: string | null;
  recipient: string | null;
  device: string | null;
  channel: string | null;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
}[] {
  ensureWorkspaceSchema();
  const rows = (subject
    ? db().db.query("SELECT * FROM workspace_grant WHERE root_id=? AND subject=? ORDER BY created_at DESC").all(rootId, subject)
    : db().db.query("SELECT * FROM workspace_grant WHERE root_id=? ORDER BY created_at DESC").all(rootId)) as GrantRow[];
  return rows.map((row) => ({
    id: row.id,
    subject: row.subject,
    action: row.action as WorkspaceAction,
    domain: row.domain,
    ref: row.ref,
    version: row.version,
    purpose: row.purpose,
    recipient: row.recipient,
    device: row.device,
    channel: row.channel,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  }));
}

export function activeGrant(query: GrantQuery): GrantRow | null {
  ensureWorkspaceSchema();
  const now = query.now ?? Date.now();
  const row = db()
    .db.query(
      `SELECT * FROM workspace_grant
       WHERE root_id=? AND subject=? AND action=? AND domain=? AND ref=? AND version=?
       AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)
       AND (purpose IS NULL OR purpose=?) AND (recipient IS NULL OR recipient=?)
       AND (device IS NULL OR device=?) AND (channel IS NULL OR channel=?)
       ORDER BY id DESC LIMIT 1`,
    )
    .get(query.rootId, query.subject, query.action, query.domain, query.ref, query.version, now, query.purpose ?? null, query.recipient ?? null, query.device ?? null, query.channel ?? null) as GrantRow | null;
  return row ?? null;
}

export function revokeGrant(id: string, reason = "withdrawn by the grantor", now = Date.now()): void {
  ensureWorkspaceSchema();
  const row = db().db.query("SELECT * FROM workspace_grant WHERE id=?").get(id) as GrantRow | null;
  if (!row) throw new WorkspaceError("missing", `workspace grant ${id} does not exist`);
  db().db.query("UPDATE workspace_grant SET revoked_at=?, revoke_reason=? WHERE id=? AND revoked_at IS NULL").run(now, reason, id);
  db().db.query("UPDATE workspace_read SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL").run(now, id);
  db().db.query("UPDATE workspace_run SET status='revoked', updated_at=? WHERE run_id IN (SELECT run_id FROM workspace_read WHERE grant_id=? AND delivered=1)").run(now, id);
  db().db.query("UPDATE workspace_artifact SET state='stale',reason=?,updated_at=? WHERE root_id=? AND run_id IN (SELECT run_id FROM workspace_read WHERE grant_id=? AND delivered=1)").run(reason,now,row.root_id,id);
  workspaceEvent(row.root_id, null, "grant-revoke", { id, reason }, now);
}

export interface RevokeRevisionInput {
  rootId: string;
  domain: string;
  ref: string;
  reason?: string;
  /** Purge object bytes once no live revision needs them. Defaults to true. */
  purge?: boolean;
  now?: number;
}

function invalidateCitations(rootTaskId:string,domain:string,name:string,version:number,reason:string,now:number) {
  const ref=`${domain}:${name}`;
  const cited=db().db.query(`SELECT 1 FROM bot_message m,json_each(m.refs) j WHERE m.root_task_id=? AND m.state='sent'
    AND json_extract(j.value,'$.ref')=? AND json_extract(j.value,'$.version')<=? LIMIT 1`).get(rootTaskId,ref,version);
  if (cited) revokeReference({rootTaskId,ref,version,reason,now});
}

/** Withdraw every version of a logical object. Revocation stops reads immediately and is recorded. */
export function revokeRevision(input: RevokeRevisionInput): number {
  ensureWorkspaceSchema();
  assertWorkspaceName(input.domain, input.ref);
  const now = input.now ?? Date.now();
  const reason = input.reason ?? "withdrawn";
  const rows = workspaceRevisions(input.rootId, input.domain, input.ref);
  if (!rows.length) throw new WorkspaceError("missing", `${input.domain}:${input.ref} does not exist`);
  const handle = db().db;
  handle.transaction(() => {
    handle
      .query("UPDATE workspace_revision SET status='revoked', revoked_at=?, revoke_reason=? WHERE root_id=? AND domain=? AND ref=? AND status<>'revoked'")
      .run(now, reason, input.rootId, input.domain, input.ref);
    handle.query("DELETE FROM workspace_head WHERE root_id=? AND domain=? AND ref=?").run(input.rootId, input.domain, input.ref);
    handle.query("UPDATE workspace_read SET revoked_at=? WHERE root_id=? AND domain=? AND ref=? AND revoked_at IS NULL").run(now, input.rootId, input.domain, input.ref);
    handle.query("UPDATE workspace_run SET status='stale', updated_at=? WHERE run_id IN (SELECT run_id FROM workspace_read WHERE root_id=? AND domain=? AND ref=? AND delivered=1)").run(now, input.rootId, input.domain, input.ref);
    for (const row of rows) markArtifactsStale(input.rootId, workspaceRefKey(input.domain, input.ref, row.version), `workspace object ${input.domain}:${input.ref} was withdrawn`);
    invalidateCitations(input.rootId,input.domain,input.ref,Math.max(...rows.map(row=>row.version)),reason,now);
    revokeMemoryObject(memoryObjectId("workspace", `${input.rootId}:${input.domain}:${input.ref}`), {
      status: "withdrawn",
      reason,
      now,
    });
    if (input.purge !== false) {
      for (const digest of new Set(rows.map((row) => row.digest))) {
        const live = handle.query("SELECT 1 FROM workspace_revision WHERE digest=? AND status<>'revoked' LIMIT 1").get(digest);
        if (!live) handle.query("DELETE FROM workspace_object WHERE digest=?").run(digest);
      }
    }
    handle
      .query("INSERT INTO workspace_event (root_id, run_id, kind, detail, created_at) VALUES (?, NULL, 'revoke', ?, ?)")
      .run(input.rootId, JSON.stringify({ domain: input.domain, ref: input.ref, versions: rows.map((row) => row.version), reason }), now);
  })();
  return rows.length;
}

/** Permanent-forget route: every logical object under one root stops being readable. */
export function revokeWorkspaceRoot(rootId: string, reason = "the task was permanently forgotten", now = Date.now()): number {
  ensureWorkspaceSchema();
  const refs = new Map<string, { domain: string; ref: string }>();
  for (const row of workspaceRevisions(rootId)) refs.set(`${row.domain}\0${row.ref}`, { domain: row.domain, ref: row.ref });
  let count = 0;
  for (const item of refs.values()) count += revokeRevision({ rootId, domain: item.domain, ref: item.ref, reason, now });
  db().db.query("UPDATE workspace_grant SET revoked_at=?, revoke_reason=? WHERE root_id=? AND revoked_at IS NULL").run(now, reason, rootId);
  return count;
}

export function workspaceUsage(rootId: string): {
  logicalBytes: number;
  objectBytes: number;
  revisions: number;
  liveRevisions: number;
  reads: number;
  revokedReads: number;
  grants: number;
} {
  ensureWorkspaceSchema();
  const handle = db().db;
  const logical = handle.query("SELECT COALESCE(SUM(bytes),0) AS n, COUNT(*) AS c FROM workspace_revision WHERE root_id=? AND status<>'revoked'").get(rootId) as { n: number; c: number };
  const liveDigests = handle
    .query("SELECT DISTINCT digest FROM workspace_revision WHERE root_id=? AND status<>'revoked'")
    .all(rootId) as { digest: string }[];
  let objectBytes = 0;
  for (const row of liveDigests) {
    const found = handle.query("SELECT bytes FROM workspace_object WHERE digest=?").get(row.digest) as { bytes: number } | null;
    objectBytes += found?.bytes ?? 0;
  }
  const reads = handle.query("SELECT COUNT(*) AS n, SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END) AS r FROM workspace_read WHERE root_id=?").get(rootId) as { n: number; r: number | null };
  const grants = handle.query("SELECT COUNT(*) AS n FROM workspace_grant WHERE root_id=? AND revoked_at IS NULL").get(rootId) as { n: number };
  return {
    logicalBytes: logical.n,
    objectBytes,
    revisions: liveDigests.length,
    liveRevisions: logical.c,
    reads: reads.n,
    revokedReads: reads.r ?? 0,
    grants: grants.n,
  };
}

/** Drop objects no live revision references and expired grants. Temporary views are inline, so there
 * is no per-run directory to sweep; a future file projection must add its root here. */
export function reclaimWorkspace(now = Date.now()): { objects: number; grants: number } {
  ensureWorkspaceSchema();
  const handle = db().db;
  return handle.transaction(() => {
    const orphanObjects = handle.query("SELECT digest FROM workspace_object WHERE NOT EXISTS (SELECT 1 FROM workspace_revision r WHERE r.digest=workspace_object.digest AND r.status<>'revoked')").all() as { digest: string }[];
    for (const row of orphanObjects) handle.query("DELETE FROM workspace_object WHERE digest=?").run(row.digest);
    // A revoked grant that a read ledger names is audit evidence, not garbage. Only unreferenced
    // revoked grants are swept.
    const expired = handle
      .query("DELETE FROM workspace_grant WHERE revoked_at IS NOT NULL AND revoked_at < ? AND id NOT IN (SELECT grant_id FROM workspace_read WHERE grant_id IS NOT NULL)")
      .run(now - 30 * 24 * 60 * 60_000);
    return { objects: orphanObjects.length, grants: expired.changes };
  })();
}

export interface WorkspaceReadRow {
  id: number;
  runId: string;
  taskId: string;
  rootId: string;
  domain: string;
  ref: string;
  version: number;
  digest: string;
  grantId: string | null;
  delivered: boolean;
  chars: number;
  revokedAt: number | null;
  createdAt: number;
}

interface ReadRecordRow {
  id: number;
  run_id: string;
  task_id: string;
  root_id: string;
  domain: string;
  ref: string;
  version: number;
  digest: string;
  grant_id: string | null;
  delivered: number;
  chars: number;
  revoked_at: number | null;
  created_at: number;
}

function readOf(row: ReadRecordRow): WorkspaceReadRow {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    rootId: row.root_id,
    domain: row.domain,
    ref: row.ref,
    version: row.version,
    digest: row.digest,
    grantId: row.grant_id,
    delivered: row.delivered === 1,
    chars: row.chars,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

export function recordWorkspaceRead(input: {
  runId: string;
  taskId: string;
  rootId: string;
  revision: WorkspaceRevision;
  grantId: string | null;
  delivered: boolean;
  chars: number;
  now?: number;
}): void {
  ensureWorkspaceSchema();
  const now = input.now ?? Date.now();
  db()
    .db.query(
      `INSERT INTO workspace_read (run_id, task_id, root_id, domain, ref, version, digest, grant_id, delivered, chars, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, domain, ref, version) DO UPDATE SET
         grant_id=excluded.grant_id, delivered=excluded.delivered, chars=excluded.chars, revoked_at=NULL`,
    )
    .run(input.runId, input.taskId, input.rootId, input.revision.domain, input.revision.ref, input.revision.version, input.revision.digest, input.grantId, input.delivered ? 1 : 0, input.chars, now);
}

export function workspaceReadsForRun(runId: string): WorkspaceReadRow[] {
  ensureWorkspaceSchema();
  return (db().db.query("SELECT * FROM workspace_read WHERE run_id=? ORDER BY id").all(runId) as ReadRecordRow[]).map(readOf);
}

export function workspaceReadsForTask(taskId: string): WorkspaceReadRow[] {
  ensureWorkspaceSchema();
  return (db().db.query("SELECT * FROM workspace_read WHERE task_id=? ORDER BY id").all(taskId) as ReadRecordRow[]).map(readOf);
}

export function readProblem(read: WorkspaceReadRow, now: number): string | null {
  if (read.revokedAt !== null) return `workspace material ${read.domain}:${read.ref}@v${read.version} was withdrawn after this run read it`;
  const revision = workspaceRevision(read.rootId, read.domain, read.ref, read.version);
  if (!revision) return `workspace material ${read.domain}:${read.ref}@v${read.version} is missing`;
  if (revision.status === "revoked") return `workspace material ${read.domain}:${read.ref}@v${read.version} was withdrawn${revision.revokeReason ? `: ${revision.revokeReason}` : ""}`;
  const object = objectFor(revision.digest);
  if (!object) return `workspace material ${read.domain}:${read.ref}@v${read.version} has no stored object`;
  if (digestOf(object.content) !== revision.digest) return `workspace material ${read.domain}:${read.ref}@v${read.version} no longer matches its digest`;
  if (read.grantId) {
    const grant = db().db.query("SELECT revoked_at, expires_at FROM workspace_grant WHERE id=?").get(read.grantId) as { revoked_at: number | null; expires_at: number | null } | null;
    if (!grant) return `the grant for ${read.domain}:${read.ref}@v${read.version} is missing`;
    if (grant.revoked_at !== null) return `the grant for ${read.domain}:${read.ref}@v${read.version} was revoked`;
    if (grant.expires_at !== null && grant.expires_at <= now) return `the grant for ${read.domain}:${read.ref}@v${read.version} expired`;
  }
  const head = workspaceHead(read.rootId, read.domain, read.ref);
  if (head && head.version !== read.version && head.status === "published") {
    return `workspace material ${read.domain}:${read.ref} changed (v${read.version} → v${head.version}) after this run read it`;
  }
  return null;
}

/** Why a run's recorded material may no longer be resumed. Null means all of it is still current. */
export function workspaceSessionProblem(taskId: string, now = Date.now()): string | null {
  ensureWorkspaceSchema();
  // Only the newest run's material decides whether the task's current session may resume. An older
  // run that read a superseded version is a stale artifact, not a permanent block: the next run's
  // read set is what a resumed transcript would continue from.
  const latest = db()
    .db.query("SELECT run_id, root_id, bot_id, assignment_id, assignment_revision, device FROM workspace_run WHERE task_id=? ORDER BY created_at DESC LIMIT 1")
    .get(taskId) as { run_id: string; root_id: string; bot_id: string; assignment_id: string; assignment_revision: number; device: string | null } | null;
  if (!latest) return null;
  const taskDevice = db().db.query("SELECT json_extract(data, '$.meta.actorDevice') AS device FROM tasks WHERE id=?").get(taskId) as { device: string | null } | null;
  if (taskDevice && (taskDevice.device ?? null) !== (latest.device ?? null)) return "the workspace assignment belongs to another device";
  const assignment = db()
    .db.query("SELECT required_reads FROM workspace_assignment WHERE id=? AND revision=?")
    .get(latest.assignment_id, latest.assignment_revision) as { required_reads: string } | null;
  if (!assignment) return `the workspace assignment for this task is missing`;
  let required: { ref: string; version: number }[] = [];
  try {
    const parsed = JSON.parse(assignment.required_reads);
    if (Array.isArray(parsed)) required = parsed.filter((item): item is { ref: string; version: number } => !!item && typeof item.ref === "string" && Number.isInteger(item.version));
  } catch {
    return "the workspace assignment for this task is unreadable";
  }
  for (const item of required) {
    const at = item.ref.indexOf(":");
    if (at <= 0) return `the workspace assignment names an invalid ref ${item.ref}`;
    const domain = item.ref.slice(0, at);
    const ref = item.ref.slice(at + 1);
    const revision = workspaceRevision(latest.root_id, domain, ref, item.version);
    if (!revision) return `required workspace material ${item.ref}@v${item.version} is missing`;
    if (revision.status === "revoked") return `required workspace material ${item.ref}@v${item.version} was withdrawn`;
    const object = objectFor(revision.digest);
    if (!object || digestOf(object.content) !== revision.digest) return `required workspace material ${item.ref}@v${item.version} no longer matches its digest`;
    if (!decode(object.content).trim()) return `required workspace material ${item.ref}@v${item.version} is empty`;
    if (!activeGrant({ rootId: latest.root_id, subject: latest.bot_id, action: "read", domain, ref, version: item.version, purpose: "assignment", recipient: latest.bot_id, device: latest.device, now })) {
      return `the grant for required workspace material ${item.ref}@v${item.version} is no longer active`;
    }
  }
  for (const read of workspaceReadsForRun(latest.run_id)) {
    const problem = readProblem(read, now);
    if (problem) return problem;
  }
  const current = db()
    .db.query("SELECT MAX(revision) AS revision FROM workspace_assignment WHERE id=?")
    .get(latest.assignment_id) as { revision: number | null } | null;
  if ((current?.revision ?? latest.assignment_revision) > latest.assignment_revision) {
    return `the workspace assignment for this task changed (r${latest.assignment_revision} → r${current?.revision})`;
  }
  return null;
}

export interface WorkspaceArtifactRow {
  rootId: string;
  runId: string;
  ref: string;
  dependsOn: string[];
  state: "current" | "stale";
  reason: string | null;
  createdAt: number;
  updatedAt: number;
}

function markArtifactsStale(rootId: string, key: string, reason: string): void {
  const rows = db()
    .db.query("SELECT rowid, depends_on FROM workspace_artifact WHERE root_id=? AND state='current'")
    .all(rootId) as { rowid: number; depends_on: string }[];
  for (const row of rows) {
    let deps: unknown;
    try {
      deps = JSON.parse(row.depends_on);
    } catch {
      deps = null;
    }
    if (!Array.isArray(deps) || !deps.includes(key)) continue;
    db().db.query("UPDATE workspace_artifact SET state='stale', reason=?, updated_at=? WHERE rowid=?").run(reason, Date.now(), row.rowid);
  }
}

/** Register a task's declared artifacts against the material the latest workspace run actually read. */
export function recordWorkspaceArtifacts(input: { rootId: string; taskId: string; artifacts: readonly string[]; now?: number }): number {
  ensureWorkspaceSchema();
  if (!input.artifacts.length) return 0;
  const latest = db()
    .db.query("SELECT run_id FROM workspace_read WHERE task_id=? ORDER BY id DESC LIMIT 1")
    .get(input.taskId) as { run_id: string } | null;
  if (!latest) return 0;
  const reads = workspaceReadsForRun(latest.run_id).filter(read=>read.delivered && read.rootId===input.rootId);
  const dependsOn = [...new Set(reads.map((read) => workspaceRefKey(read.domain, read.ref, read.version)))].slice(0, WORKSPACE_LIMITS.maxRefs);
  if (!dependsOn.length) return 0;
  const now = input.now ?? Date.now();
  let changed = 0;
  for (const ref of input.artifacts.slice(0, 30)) {
    const existing = db()
      .db.query("SELECT state FROM workspace_artifact WHERE root_id=? AND run_id=? AND ref=?")
      .get(input.rootId, latest.run_id, ref) as { state: string } | null;
    if (existing?.state === "stale") continue;
    db()
      .db.query(
        `INSERT INTO workspace_artifact (root_id, run_id, ref, depends_on, state, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'current', NULL, ?, ?)
         ON CONFLICT(root_id, run_id, ref) DO UPDATE SET depends_on=excluded.depends_on, updated_at=excluded.updated_at`,
      )
      .run(input.rootId, latest.run_id, ref, JSON.stringify(dependsOn), now, now);
    changed += 1;
  }
  return changed;
}

export function workspaceArtifactsFor(rootId: string): WorkspaceArtifactRow[] {
  ensureWorkspaceSchema();
  return (db().db.query("SELECT * FROM workspace_artifact WHERE root_id=? ORDER BY updated_at DESC").all(rootId) as {
    root_id: string;
    run_id: string;
    ref: string;
    depends_on: string;
    state: string;
    reason: string | null;
    created_at: number;
    updated_at: number;
  }[]).map((row) => {
    let dependsOn: string[] = [];
    try {
      const parsed = JSON.parse(row.depends_on);
      if (Array.isArray(parsed)) dependsOn = parsed.filter((item): item is string => typeof item === "string");
    } catch {}
    return {
      rootId: row.root_id,
      runId: row.run_id,
      ref: row.ref,
      dependsOn,
      state: row.state === "stale" ? "stale" : "current",
      reason: row.reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}
