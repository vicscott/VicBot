import type { Database } from "bun:sqlite";
import { db } from "../store";

/**
 * Workspace tables are owned by this module, not by `store.ts`.
 *
 * The engine opens an old database and a new one through the same `Store`; ensuring here means a
 * workspace caller never needs a global migration step, and a test that swaps `useStore()` gets
 * fresh tables for the new handle. Every public workspace entry point calls `ensureWorkspaceSchema`.
 * The DDL is additive only.
 */
const ready = new WeakSet<Database>();

export function ensureWorkspaceSchema(handle: Database = db().db): void {
  if (ready.has(handle)) return;
  handle.exec(`
CREATE TABLE IF NOT EXISTS workspace_object (
  digest TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  content BLOB NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_revision (
  root_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  ref TEXT NOT NULL,
  version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  source TEXT,
  creator TEXT NOT NULL,
  status TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  retention TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoke_reason TEXT,
  PRIMARY KEY (root_id, domain, ref, version)
);
CREATE INDEX IF NOT EXISTS workspace_revision_digest ON workspace_revision(digest);
CREATE INDEX IF NOT EXISTS workspace_revision_status ON workspace_revision(status);
CREATE TABLE IF NOT EXISTS workspace_head (
  root_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  ref TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (root_id, domain, ref)
);
CREATE TABLE IF NOT EXISTS workspace_grant (
  id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  purpose TEXT,
  action TEXT NOT NULL,
  domain TEXT NOT NULL,
  ref TEXT NOT NULL,
  version INTEGER NOT NULL,
  recipient TEXT,
  device TEXT,
  channel TEXT,
  parent_grant_id TEXT,
  expires_at INTEGER,
  revoked_at INTEGER,
  revoke_reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_grant_lookup
  ON workspace_grant(root_id, subject, action, domain, ref, version);
CREATE TABLE IF NOT EXISTS workspace_read (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  ref TEXT NOT NULL,
  version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  grant_id TEXT,
  delivered INTEGER NOT NULL,
  chars INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(run_id, domain, ref, version)
);
CREATE INDEX IF NOT EXISTS workspace_read_task ON workspace_read(task_id, id);
CREATE INDEX IF NOT EXISTS workspace_read_run ON workspace_read(run_id, id);
CREATE TABLE IF NOT EXISTS workspace_run (
  run_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  talk_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  assignment_revision INTEGER NOT NULL,
  device TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_run_task ON workspace_run(task_id, created_at DESC);
CREATE TABLE IF NOT EXISTS workspace_assignment (
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  root_id TEXT NOT NULL,
  talk_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  brief_revision INTEGER NOT NULL,
  brief_hash TEXT NOT NULL,
  required_reads TEXT NOT NULL,
  optional_reads TEXT NOT NULL,
  team_ref TEXT,
  permissions_ref TEXT,
  deliverables TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, revision)
);
CREATE INDEX IF NOT EXISTS workspace_assignment_root ON workspace_assignment(root_id, bot_id, revision DESC);
CREATE TABLE IF NOT EXISTS workspace_artifact (
  root_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (root_id, run_id, ref)
);
CREATE INDEX IF NOT EXISTS workspace_artifact_root ON workspace_artifact(root_id, state);
CREATE TABLE IF NOT EXISTS workspace_dependency (
  root_id TEXT NOT NULL,run_id TEXT NOT NULL,source_id TEXT NOT NULL,source_run TEXT,result_hash TEXT NOT NULL,
  PRIMARY KEY(run_id,source_id)
);
CREATE INDEX IF NOT EXISTS workspace_upstream ON workspace_dependency(source_run);
CREATE TABLE IF NOT EXISTS workspace_message_input (
  root_id TEXT NOT NULL,run_id TEXT NOT NULL,message_id TEXT NOT NULL,source_run TEXT NOT NULL,
  PRIMARY KEY(run_id,message_id)
);
CREATE INDEX IF NOT EXISTS workspace_msg_source ON workspace_message_input(source_run);
CREATE VIEW IF NOT EXISTS workspace_input_edges AS
 SELECT root_id,run_id,source_run FROM workspace_dependency WHERE source_run IS NOT NULL
 UNION ALL SELECT root_id,run_id,source_run FROM workspace_message_input;
CREATE TABLE IF NOT EXISTS workspace_proof (
  root_id TEXT NOT NULL,run_id TEXT NOT NULL,check_run TEXT PRIMARY KEY,dependency_hash TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'current'
);
DROP TRIGGER IF EXISTS workspace_expire_chain;
CREATE TRIGGER IF NOT EXISTS workspace_expire_chain_v2 AFTER UPDATE OF status ON workspace_run
WHEN NEW.status IN ('stale','revoked') AND OLD.status='bound' BEGIN
  UPDATE workspace_artifact SET state='stale',reason='upstream workspace input changed' WHERE root_id=NEW.root_id AND run_id<>NEW.run_id AND run_id IN
   (WITH RECURSIVE affected(id) AS (SELECT NEW.run_id UNION SELECT d.run_id FROM workspace_input_edges d JOIN affected a ON d.source_run=a.id WHERE d.root_id=NEW.root_id) SELECT id FROM affected);
  UPDATE workspace_proof SET state='stale' WHERE root_id=NEW.root_id AND run_id IN
   (WITH RECURSIVE affected(id) AS (SELECT NEW.run_id UNION SELECT d.run_id FROM workspace_input_edges d JOIN affected a ON d.source_run=a.id WHERE d.root_id=NEW.root_id) SELECT id FROM affected);
END;
CREATE TRIGGER IF NOT EXISTS workspace_changed_head AFTER UPDATE OF version ON workspace_head WHEN NEW.version<>OLD.version BEGIN
  UPDATE workspace_run SET status='stale' WHERE root_id=NEW.root_id AND status='bound' AND run_id IN
   (SELECT run_id FROM workspace_read WHERE root_id=NEW.root_id AND domain=NEW.domain AND ref=NEW.ref AND version=OLD.version AND delivered=1);
END;
CREATE TABLE IF NOT EXISTS workspace_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  root_id TEXT NOT NULL,
  run_id TEXT,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workspace_event_root ON workspace_event(root_id, id);
`);
  // The first workspace build may open a database written before a column existed. Additive repair
  // only; no table is rewritten and no prior authorization is inferred.
  const grantColumns = new Set((handle.query("PRAGMA table_info(workspace_grant)").all() as { name: string }[]).map((row) => row.name));
  if (!grantColumns.has("device")) handle.exec("ALTER TABLE workspace_grant ADD COLUMN device TEXT");
  if (!grantColumns.has("channel")) handle.exec("ALTER TABLE workspace_grant ADD COLUMN channel TEXT");
  const runColumns = new Set((handle.query("PRAGMA table_info(workspace_run)").all() as { name: string }[]).map((row) => row.name));
  if (!runColumns.has("device")) handle.exec("ALTER TABLE workspace_run ADD COLUMN device TEXT");
  if (!runColumns.has('manager_binding')) handle.exec('ALTER TABLE workspace_run ADD COLUMN manager_binding TEXT');
  ready.add(handle);
}

/** A deliberate refusal from the workspace layer, with a machine-readable reason. */
export type WorkspaceErrorCode =
  | "invalid"
  | "conflict"
  | "quota"
  | "missing"
  | "revoked"
  | "unauthorized"
  | "expired"
  | "bad-hash"
  | "superseded";

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export function workspaceEvent(rootId: string, runId: string | null, kind: string, detail: unknown, now = Date.now()): void {
  ensureWorkspaceSchema();
  db()
    .db.query("INSERT INTO workspace_event (root_id, run_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(rootId, runId, kind, JSON.stringify(detail), now);
}
