import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { bus, deferBus } from "./bus";
import { currentTrace } from "./trace";
import { DB_PATH } from "./config";
import { humanizeSourcePaths, presentTask, presentThreadRow } from "./references";
import { FINAL } from "./types";
import type {
  Alarm,
  Attachment,
  AttachmentRef,
  AttachmentStatus,
  Card,
  CheckResult,
  DecisionData,
  DecisionRow,
  Device,
  InboxEvent,
  InboxKind,
  LedgerRow,
  LibraryCard,
  LibraryCardJob,
  LibraryCardOverride,
  MarketInstall,
  MemoryCandidate,
  MemoryChunk,
  MemoryEffectRow,
  Note,
  Run,
  SavedSource,
  Session,
  Status,
  StoredAttachment,
  StoredEvent,
  SystemCounts,
  Task,
  TemplateRow,
  ThreadRow,
  TimerRow,
  VEvent,
  Watch,
  WatchCadence,
  WatchDelivery,
  WatchDeliveryRow,
} from "./types";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, status TEXT NOT NULL, root_id TEXT NOT NULL, parent_id TEXT, updated_at INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_id);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS runs_task ON runs(task_id);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, harness TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_task ON sessions(task_id, harness);
CREATE TABLE IF NOT EXISTS jobs (task_id TEXT PRIMARY KEY, worker TEXT NOT NULL, lease_until INTEGER NOT NULL, cwd TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'exclusive', reader_parent_id TEXT);
CREATE TABLE IF NOT EXISTS long_note_control (singleton INTEGER PRIMARY KEY CHECK(singleton=1), root TEXT NOT NULL, backend TEXT NOT NULL CHECK(backend IN ('files','sqlite')), changed_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS long_note_revision (id TEXT NOT NULL, version INTEGER NOT NULL, raw TEXT NOT NULL, receipt TEXT NOT NULL UNIQUE, operation TEXT UNIQUE, digest TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(id,version));
CREATE TABLE IF NOT EXISTS long_note_head (id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, version INTEGER NOT NULL, mirror_hash TEXT, FOREIGN KEY(id,version) REFERENCES long_note_revision(id,version));
CREATE TABLE IF NOT EXISTS long_note_erasure (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS memory_object (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('note','message','attachment','source','wiki','workspace','artifact','summary')),
  retention TEXT NOT NULL CHECK(retention IN ('short','long')),
  scope TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL DEFAULT 'text/markdown',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','withdrawn','forgotten')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memory_object_scope ON memory_object(scope, kind, status);
CREATE TABLE IF NOT EXISTS memory_revision (
  memory_id TEXT NOT NULL REFERENCES memory_object(id),
  version INTEGER NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  digest TEXT NOT NULL,
  event_id TEXT,
  operation TEXT UNIQUE,
  locator TEXT,
  recorded_at INTEGER NOT NULL,
  valid_from INTEGER,
  valid_to INTEGER,
  supersedes_version INTEGER,
  changed_fields TEXT,
  status TEXT NOT NULL DEFAULT 'published' CHECK(status IN ('published','superseded','revoked','forgotten')),
  meta_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY(memory_id, version)
);
CREATE INDEX IF NOT EXISTS memory_revision_recorded ON memory_revision(memory_id, recorded_at DESC);
CREATE TABLE IF NOT EXISTS memory_head (
  scope TEXT NOT NULL,
  memory_id TEXT NOT NULL REFERENCES memory_object(id),
  version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  inherits_scope TEXT,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(scope, memory_id)
);
CREATE INDEX IF NOT EXISTS memory_head_memory ON memory_head(memory_id);
CREATE TABLE IF NOT EXISTS memory_dependency (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  result_ref TEXT NOT NULL,
  relation TEXT NOT NULL CHECK(relation IN ('supersedes','derived_from','cites','inherits')),
  source_ref TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  scope TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'current' CHECK(mode IN ('current','pinned')),
  selector_json TEXT,
  source_digest TEXT,
  status TEXT NOT NULL DEFAULT 'valid' CHECK(status IN ('valid','stale','blocked')),
  status_reason TEXT,
  verified_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(result_ref, relation, source_ref, scope)
);
CREATE INDEX IF NOT EXISTS memory_dep_result ON memory_dependency(result_ref);
CREATE INDEX IF NOT EXISTS memory_dep_source ON memory_dependency(source_id, status);
CREATE INDEX IF NOT EXISTS memory_dep_source_ref ON memory_dependency(source_ref, status);
CREATE TABLE IF NOT EXISTS pending_talk_edit (operation TEXT PRIMARY KEY, digest TEXT NOT NULL, task_id TEXT NOT NULL, base TEXT NOT NULL, project TEXT NOT NULL, labels TEXT NOT NULL, reason TEXT NOT NULL, device TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS pending_talk_edit_owner ON pending_talk_edit(task_id,project);
CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, dedupe TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, trace_id TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS inbox_dedupe ON inbox(dedupe) WHERE dedupe IS NOT NULL;
CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(status, task_id);
CREATE TABLE IF NOT EXISTS timers (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, kind TEXT NOT NULL, due_at INTEGER NOT NULL, every_minutes INTEGER, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'armed');
CREATE TABLE IF NOT EXISTS library (id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS library_updated ON library(updated_at DESC);
CREATE TABLE IF NOT EXISTS xhs_reader_refs (source_id TEXT PRIMARY KEY REFERENCES library(id) ON DELETE CASCADE, address TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS market (id TEXT PRIMARY KEY, data TEXT NOT NULL, installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS watches (id INTEGER PRIMARY KEY AUTOINCREMENT, goal TEXT NOT NULL, cadence TEXT NOT NULL, at_minute INTEGER NOT NULL, weekday INTEGER, status TEXT NOT NULL DEFAULT 'armed', delivery TEXT NOT NULL DEFAULT 'none', next_at INTEGER NOT NULL, last_run_at INTEGER, last_task_id TEXT, last_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS watches_due ON watches(status, next_at);
CREATE TABLE IF NOT EXISTS alarms (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, goal TEXT NOT NULL, cadence TEXT NOT NULL, at_minute INTEGER NOT NULL, weekday INTEGER, status TEXT NOT NULL DEFAULT 'armed', route TEXT NOT NULL, effort TEXT NOT NULL, next_at INTEGER NOT NULL, last_run_at INTEGER, last_task_id TEXT, last_note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS alarms_due ON alarms(status, next_at);
CREATE TABLE IF NOT EXISTS watch_deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, watch_id INTEGER NOT NULL, task_id TEXT NOT NULL, chat_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, sent_at INTEGER, UNIQUE(task_id, chat_id));
CREATE INDEX IF NOT EXISTS watch_deliveries_due ON watch_deliveries(status, next_at);
CREATE TABLE IF NOT EXISTS article_message (
  row_id INTEGER PRIMARY KEY REFERENCES thread(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL, source_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS thread (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, task_id TEXT, card_id TEXT, pointer TEXT, delivery TEXT NOT NULL, quote TEXT, frame TEXT, attachments TEXT, trace_id TEXT);
CREATE INDEX IF NOT EXISTS thread_task ON thread(task_id, id);
CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, task_id TEXT, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS decisions (key TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT, status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, position REAL NOT NULL, data TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS decisions_status ON decisions(status, position);
CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, run_id TEXT, ts INTEGER NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_task ON events(task_id, seq);
CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, task_id TEXT, run_id TEXT, action TEXT NOT NULL, initiator TEXT NOT NULL, device TEXT, detail TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ledger_action_ts ON ledger(action, ts);
CREATE TABLE IF NOT EXISTS checks (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, run_id TEXT, check_id TEXT NOT NULL, kind TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL, attempt INTEGER NOT NULL, ts INTEGER NOT NULL, receipt TEXT);
CREATE TABLE IF NOT EXISTS feedback (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pair_codes (code_hash TEXT PRIMARY KEY, scope TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS background_index_attempt (
  project_digest TEXT PRIMARY KEY, version TEXT NOT NULL, attempts INTEGER NOT NULL, started INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS background_jobs (
  dedupe_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  task_id TEXT,
  conversation_id TEXT,
  source_version TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS background_jobs_queue ON background_jobs(state, priority, updated_at);
CREATE INDEX IF NOT EXISTS background_jobs_conv ON background_jobs(conversation_id, kind, state);
CREATE TABLE IF NOT EXISTS conversation_working_state (
  conversation_id TEXT PRIMARY KEY,
  task_id TEXT,
  source_version TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  focus TEXT NOT NULL DEFAULT '',
  topics TEXT NOT NULL DEFAULT '[]',
  facts TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_say (
  id TEXT PRIMARY KEY, client TEXT NOT NULL UNIQUE, device TEXT NOT NULL, scope TEXT NOT NULL,
  digest TEXT NOT NULL, conversation TEXT NOT NULL, target TEXT, payload TEXT, state TEXT NOT NULL,
  reason TEXT, attempt INTEGER NOT NULL, accepted INTEGER NOT NULL, started INTEGER, updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_say_queue ON pending_say(state,updated,conversation);
CREATE TABLE IF NOT EXISTS pending_say_attempt (
  message TEXT NOT NULL REFERENCES pending_say(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL, queued INTEGER NOT NULL, started INTEGER NOT NULL,
  ended INTEGER, state TEXT NOT NULL, reason TEXT, PRIMARY KEY(message,attempt)
);
CREATE TABLE IF NOT EXISTS pending_say_alias (id TEXT PRIMARY KEY, original TEXT NOT NULL REFERENCES pending_say(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS idempotency (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, response TEXT NOT NULL, digest TEXT);
CREATE TABLE IF NOT EXISTS memory_effects (id TEXT PRIMARY KEY, kind TEXT NOT NULL, root TEXT NOT NULL, root_real TEXT, target TEXT NOT NULL, content TEXT NOT NULL, base_hash TEXT, source TEXT, created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', error TEXT);
CREATE INDEX IF NOT EXISTS memory_effects_pending ON memory_effects(status, created_at);
CREATE TABLE IF NOT EXISTS kg_node (id TEXT PRIMARY KEY, label TEXT NOT NULL, norm TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'topic', aliases TEXT NOT NULL DEFAULT '[]', confirmed INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kg_mention (node_id TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', snippet TEXT NOT NULL DEFAULT '', weight REAL NOT NULL DEFAULT 1, origin TEXT NOT NULL DEFAULT 'auto', ts INTEGER NOT NULL, PRIMARY KEY (node_id, source, ref));
CREATE INDEX IF NOT EXISTS kg_mention_ref ON kg_mention(source, ref);
CREATE INDEX IF NOT EXISTS kg_mention_ts ON kg_mention(node_id, ts);
CREATE TABLE IF NOT EXISTS kg_proposal (id TEXT PRIMARY KEY, thread_id INTEGER, task_id TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS kg_proposal_thread ON kg_proposal(thread_id);
CREATE TABLE IF NOT EXISTS kg_default_keyword (
  task_id TEXT NOT NULL, thread_id INTEGER NOT NULL, node_id TEXT NOT NULL, norm TEXT NOT NULL,
  label TEXT NOT NULL, weight REAL NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(task_id,node_id));
CREATE INDEX IF NOT EXISTS kg_default_keyword_node ON kg_default_keyword(node_id);
CREATE INDEX IF NOT EXISTS article_message_source ON article_message(source_id,task_id);
CREATE TABLE IF NOT EXISTS kg_article_index (
  thread_id INTEGER PRIMARY KEY, source_id TEXT NOT NULL, version INTEGER NOT NULL, preview_id INTEGER, abstract_id INTEGER);
CREATE TABLE IF NOT EXISTS kg_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memory_candidates (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, data TEXT, decision TEXT);
CREATE INDEX IF NOT EXISTS memory_candidates_pending ON memory_candidates(created_at DESC) WHERE data IS NOT NULL;
CREATE TABLE IF NOT EXISTS trace (trace_id TEXT PRIMARY KEY, client_msg_id TEXT, task_id TEXT, received_at INTEGER NOT NULL, enqueue_at INTEGER, answer_at INTEGER, visible_at INTEGER, painted_at INTEGER, ended_at INTEGER, status TEXT, path TEXT, digest TEXT, answer_row INTEGER, visible_client_ms REAL, painted_client_ms REAL, painted_estimate INTEGER NOT NULL DEFAULT 0, consumed_at INTEGER, consumed_attempt TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS trace_client ON trace (client_msg_id) WHERE client_msg_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS trace_task ON trace (task_id, received_at DESC);
CREATE TABLE IF NOT EXISTS trace_span (span_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, parent_span TEXT, kind TEXT NOT NULL, task_id TEXT, attempt_id TEXT, run_id TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT, detail TEXT, real INTEGER NOT NULL DEFAULT 0, model_requests INTEGER, tokens INTEGER, cost REAL, started INTEGER NOT NULL DEFAULT 0, charged INTEGER NOT NULL DEFAULT 1, start_at INTEGER, request_start_at INTEGER);
CREATE INDEX IF NOT EXISTS trace_span_trace ON trace_span (trace_id, started_at);
CREATE INDEX IF NOT EXISTS trace_span_task ON trace_span (task_id, kind);
CREATE TABLE IF NOT EXISTS templates (role TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (role, version));
CREATE TABLE IF NOT EXISTS attachments (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, device TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', pages INTEGER, text TEXT NOT NULL DEFAULT '', page_text TEXT NOT NULL DEFAULT '', text_chars INTEGER NOT NULL DEFAULT 0, text_truncated INTEGER NOT NULL DEFAULT 0, error TEXT, task_id TEXT, root_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS attachments_sha ON attachments(sha256);
CREATE INDEX IF NOT EXISTS attachments_root ON attachments(root_id, created_at DESC);
CREATE INDEX IF NOT EXISTS attachments_task ON attachments(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS attachments_status ON attachments(status, created_at DESC);
CREATE TABLE IF NOT EXISTS memory_chunks (id TEXT PRIMARY KEY, note_key TEXT NOT NULL, subject TEXT NOT NULL, source TEXT NOT NULL, updated TEXT NOT NULL, ord INTEGER NOT NULL, text TEXT NOT NULL, terms TEXT NOT NULL, chars INTEGER NOT NULL, hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS memory_chunks_note ON memory_chunks(note_key);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(chunk_id UNINDEXED, terms, tokenize='porter unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS attachment_fts USING fts5(name, text, content='attachments', content_rowid='seq', tokenize='porter unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS attachment_fts_ai AFTER INSERT ON attachments BEGIN
  INSERT INTO attachment_fts(rowid, name, text) VALUES (new.seq, new.name, new.text);
END;
CREATE TRIGGER IF NOT EXISTS attachment_fts_ad AFTER DELETE ON attachments BEGIN
  INSERT INTO attachment_fts(attachment_fts, rowid, name, text) VALUES ('delete', old.seq, old.name, old.text);
END;
CREATE TRIGGER IF NOT EXISTS attachment_fts_au AFTER UPDATE OF name, text ON attachments BEGIN
  INSERT INTO attachment_fts(attachment_fts, rowid, name, text) VALUES ('delete', old.seq, old.name, old.text);
  INSERT INTO attachment_fts(rowid, name, text) VALUES (new.seq, new.name, new.text);
END;
CREATE TABLE IF NOT EXISTS index_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS thread_fts USING fts5(text, content='thread', content_rowid='id', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS thread_fts_ai AFTER INSERT ON thread BEGIN
  INSERT INTO thread_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS thread_fts_ad AFTER DELETE ON thread BEGIN
  INSERT INTO thread_fts(thread_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS thread_fts_au AFTER UPDATE OF text ON thread BEGIN
  INSERT INTO thread_fts(thread_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO thread_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE VIRTUAL TABLE IF NOT EXISTS task_fts USING fts5(title, goal, tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS task_fts_ai AFTER INSERT ON tasks WHEN new.parent_id IS NULL BEGIN
  INSERT INTO task_fts(rowid, title, goal) VALUES (new.rowid, json_extract(new.data, '$.title'), json_extract(new.data, '$.goal'));
END;
CREATE TRIGGER IF NOT EXISTS task_fts_au AFTER UPDATE OF data ON tasks WHEN new.parent_id IS NULL AND old.parent_id IS NULL BEGIN
  DELETE FROM task_fts WHERE rowid = old.rowid;
  INSERT INTO task_fts(rowid, title, goal) VALUES (new.rowid, json_extract(new.data, '$.title'), json_extract(new.data, '$.goal'));
END;
CREATE TRIGGER IF NOT EXISTS task_fts_ad AFTER DELETE ON tasks WHEN old.parent_id IS NULL BEGIN
  DELETE FROM task_fts WHERE rowid = old.rowid;
END;
`;

/**
 * Indexes whose column is added by `migrate()`. They cannot live in `SCHEMA`: that text runs first, and
 * an index over a column an older database does not have yet fails the whole open. The same rule as the
 * trace tables — the schema is repaired, not remembered.
 */
const LATE_SCHEMA = `
CREATE INDEX IF NOT EXISTS thread_trace ON thread(trace_id) WHERE trace_id IS NOT NULL;
`;

export function newId(prefix = ""): string {
  return prefix + crypto.randomUUID().replace(/-/g, "").slice(0, 10);
}

type Row = Record<string, unknown>;

/**
 * The three meanings of a delivery id, kept apart on purpose.
 *
 * `new` is a delivery nobody has stored; `replay` is this same message arriving again (or a row written
 * before digests existed, which cannot be compared and is not refused); `conflict` is a different message
 * wearing an id that is already taken — refused rather than answered with somebody else's response.
 */
export type DeliveryLookup =
  | { state: "new" }
  | { state: "replay"; response: unknown }
  | { state: "conflict"; storedDigest: string | null };
const parse = <T>(row: Row | null | undefined): T | null => (row ? (JSON.parse(row.data as string) as T) : null);
const toTask = (row: Row | null | undefined): Task | null => {
  const task = parse<Task>(row);
  return task ? presentTask(task) : null;
};

function toDecision(r: Row): DecisionRow {
  return {
    key: r.key as string,
    kind: r.kind as DecisionRow["kind"],
    ref: (r.ref as string | null) ?? null,
    status: r.status as DecisionRow["status"],
    priority: r.priority as number,
    position: r.position as number,
    data: JSON.parse(r.data as string) as DecisionData,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function toAttachment(r: Row): Attachment {
  return {
    id: r.id as string,
    seq: r.seq as number,
    name: r.name as string,
    mime: r.mime as string,
    bytes: r.bytes as number,
    status: r.status as AttachmentStatus,
    pages: (r.pages as number | null) ?? null,
    textChars: r.text_chars as number,
    textTruncated: !!(r.text_truncated as number),
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
    taskId: (r.task_id as string | null) ?? null,
    rootId: (r.root_id as string | null) ?? null,
    error: (r.error as string | null) ?? null,
  };
}

function toLedger(r: Row): LedgerRow {
  return {
    id: r.id as number,
    ts: r.ts as number,
    taskId: (r.task_id as string | null) ?? null,
    runId: (r.run_id as string | null) ?? null,
    action: r.action as string,
    initiator: r.initiator as string,
    device: (r.device as string | null) ?? null,
    detail: JSON.parse(r.detail as string) as Record<string, unknown>,
  };
}

import {migrateActivity,review} from './activity';
import {migrateBriefs} from './engine/brief-versions';
import { ensureWorkspaceSchema } from './workspace/schema';
import { migrateConversations } from './conversation-schema';
function toThread(r: Row): ThreadRow {
  return presentThreadRow({
    ...(typeof r.conversation_id === 'string' ? { conversationId: r.conversation_id } : {}),
    id: r.id as number,
    ts: r.ts as number,
    author: r.author as ThreadRow["author"],
    kind: r.kind as ThreadRow["kind"],
    text: r.text as string,
    taskId: (r.task_id as string | null) ?? null,
    cardId: (r.card_id as string | null) ?? null,
    pointer: (r.pointer as string | null) ?? null,
    delivery: r.delivery as ThreadRow["delivery"],
    quote: r.quote ? (JSON.parse(r.quote as string) as ThreadRow["quote"]) : null,
    frame: r.frame ? (JSON.parse(r.frame as string) as ThreadRow["frame"]) : null,
    attachments: r.attachments ? (JSON.parse(r.attachments as string) as ThreadRow["attachments"]) : null,
    ...(typeof r.trace_id === "string" && r.trace_id ? { traceId: r.trace_id } : {}),
    ...(typeof r.keywords_raw === "string" ? { keywords: JSON.parse(r.keywords_raw) as ThreadRow["keywords"] } : {}),
  });
}

/** A message search row: the stored row, its conversation, and the matcher's plain snippet markup. */
export interface ThreadHitRow {
  row: ThreadRow;
  snippetRaw: string;
  rank: number;
  conversationId: string | null;
  conversationTitle: string | null;
  conversationStatus: string | null;
}

function toThreadHit(r: Row): ThreadHitRow {
  return {
    row: toThread(r),
    snippetRaw: humanizeSourcePaths((r.snippet_raw as string) ?? ""),
    rank: Number(r.rank ?? 0),
    conversationId: (r.conv_id as string | null) ?? null,
    conversationTitle: (r.conv_title as string | null) ?? null,
    conversationStatus: (r.conv_status as string | null) ?? null,
  };
}

/** A conversation search row. Title and goal are read from the task JSON by the query itself. */
export interface TaskHitRow {
  id: string;
  title: string;
  goal: string;
  status: string;
  updatedAt: number;
  snippetRaw: string;
  rank: number;
}

function toTaskHit(r: Row): TaskHitRow {
  return {
    id: r.task_id as string,
    title: (r.title as string | null) ?? "",
    goal: (r.goal as string | null) ?? "",
    status: r.status as string,
    updatedAt: r.updated_at as number,
    snippetRaw: (r.snippet_raw as string) ?? "",
    rank: Number(r.rank ?? 0),
  };
}

export class Store {
  readonly db: Database;
  /** The SQLite file, or `:memory:`. Used only for honest size reporting, never exposed raw. */
  readonly path: string;

  constructor(path = DB_PATH) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS host_tree (
        owner TEXT PRIMARY KEY, root TEXT NOT NULL, parent TEXT, summary TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS host_tree_by_root ON host_tree(root,owner);
      CREATE TABLE IF NOT EXISTS chair_changes (
        owner TEXT NOT NULL, revision INTEGER NOT NULL, changes TEXT NOT NULL,
        PRIMARY KEY(owner,revision));
      CREATE TABLE IF NOT EXISTS host_state (
        owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, basis TEXT NOT NULL, document TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS host_changes (
        owner TEXT, revision INTEGER, basis TEXT NOT NULL, previous TEXT, ts INTEGER, reason TEXT,
        PRIMARY KEY(owner,revision));
      CREATE TABLE IF NOT EXISTS host_subscriptions (
        owner TEXT, consumer TEXT, required INTEGER NOT NULL, loaded INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(owner,consumer));
      CREATE TABLE IF NOT EXISTS host_proposals (
        owner TEXT, run TEXT, base INTEGER, source INTEGER, disposition TEXT, ts INTEGER,
        PRIMARY KEY(owner,run));
    `);
    this.migrate();
    migrateConversations(this.db);
    // Legacy internal steps share their root's transcript. A plan branch and
    // a promoted Talk keep their own address, including earlier executions.
    this.db.exec(`CREATE TEMP VIEW visible_thread AS
      SELECT h.*,json_extract(owner.data,'$.title') conv_title,owner.status conv_status FROM (
        SELECT th.*,CASE WHEN t.parent_id=t.root_id AND th.conversation_id=t.id AND c.kind='main'
          THEN root.conversation_id ELSE coalesce(th.conversation_id,th.task_id) END conv_id
        FROM thread th LEFT JOIN tasks t ON t.id=th.task_id
        LEFT JOIN conversations c ON c.id=th.conversation_id
        LEFT JOIN conversation_execution root ON root.task_id=t.root_id
        WHERE th.delivery<>'suppressed' AND json_extract(t.data,'$.meta.mergedInto') IS NULL
          AND coalesce(json_extract(t.data,'$.meta.kind'),'') NOT IN ('semantic-intake','semantic-preview')
      ) h LEFT JOIN conversations target ON target.id=h.conv_id
        LEFT JOIN tasks owner ON owner.id=target.execution_id
      WHERE (h.conv_id IS NULL OR (target.owner_scope='workspace' AND (target.execution_id IS NULL OR owner.id IS NOT NULL)))
        AND json_extract(owner.data,'$.meta.mergedInto') IS NULL
        AND coalesce(json_extract(owner.data,'$.meta.kind'),'') NOT IN ('semantic-intake','semantic-preview')`);
    ensureWorkspaceSchema(this.db);
    migrateBriefs(this.db);
    migrateActivity(this.db);
    this.db.exec(LATE_SCHEMA);
    this.backfillThreadIndex();
  }

  /**
   * Indexes every thread row once, on the first open after the search index exists. The marker is
   * written in the same transaction, so an interrupted rebuild is retried instead of leaving a
   * permanent partial index behind.
   */
  private backfillThreadIndex(): void {
    const done = this.db.query("SELECT value FROM index_meta WHERE name = 'thread_fts_backfill'").get();
    if (done) return;
    this.tx(() => {
      this.db.exec("INSERT INTO thread_fts(thread_fts) VALUES('rebuild')");
      this.db
        .query("INSERT INTO index_meta (name, value) VALUES ('thread_fts_backfill', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value")
        .run(String(Date.now()));
    });
  }

  /** Additive migrations for databases created by earlier versions. */
  private migrate(): void {
    const cols = new Set((this.db.query("PRAGMA table_info(thread)").all() as Row[]).map((c) => c.name as string));
    for (const col of ["quote", "frame"]) if (!cols.has(col)) this.db.exec(`ALTER TABLE thread ADD COLUMN ${col} TEXT`);
    if (!cols.has("frame")) this.attachOrphans();
    const watchCols = new Set((this.db.query("PRAGMA table_info(watches)").all() as Row[]).map((c) => c.name as string));
    if (!watchCols.has("delivery")) this.db.exec("ALTER TABLE watches ADD COLUMN delivery TEXT NOT NULL DEFAULT 'none'");
    if (!cols.has("attachments")) this.db.exec("ALTER TABLE thread ADD COLUMN attachments TEXT");
    // Page text arrived later than the table: older uploads keep working and simply cannot be
    // addressed by page number.
    const fileCols = new Set((this.db.query("PRAGMA table_info(attachments)").all() as Row[]).map((c) => c.name as string));
    if (!fileCols.has("page_text")) this.db.exec("ALTER TABLE attachments ADD COLUMN page_text TEXT NOT NULL DEFAULT ''");
    // A request can be named from the conversation it produced, and from the work it enqueued.
    if (!cols.has("trace_id")) this.db.exec("ALTER TABLE thread ADD COLUMN trace_id TEXT");
    const inboxCols = new Set((this.db.query("PRAGMA table_info(inbox)").all() as Row[]).map((c) => c.name as string));
    if (!inboxCols.has("trace_id")) this.db.exec("ALTER TABLE inbox ADD COLUMN trace_id TEXT");
    // A delivery id is only a name. What the message was is kept beside it, so a reused id with
    // different content is a conflict rather than a replay of somebody else's answer.
    const deliveryCols = new Set((this.db.query("PRAGMA table_info(idempotency)").all() as Row[]).map((c) => c.name as string));
    if (!deliveryCols.has("digest")) this.db.exec("ALTER TABLE idempotency ADD COLUMN digest TEXT");
    // Rows journaled before the memory root was recorded carry an empty root and are refused by
    // replay rather than guessed into some directory.
    const effectCols = new Set((this.db.query("PRAGMA table_info(memory_effects)").all() as Row[]).map((c) => c.name as string));
    if (!effectCols.has("root")) this.db.exec("ALTER TABLE memory_effects ADD COLUMN root TEXT NOT NULL DEFAULT ''");
    if (!effectCols.has("root_real")) this.db.exec("ALTER TABLE memory_effects ADD COLUMN root_real TEXT");
    // Existing jobs were protected by the old cwd-wide exclusion. They remain exclusive while a
    // migrated store is open; only new reader claims may share a cwd with readers of one parent.
    const checkCols = new Set((this.db.query("PRAGMA table_info(checks)").all() as Row[]).map((c) => c.name as string));
    if (!checkCols.has("receipt")) this.db.exec("ALTER TABLE checks ADD COLUMN receipt TEXT");
    const jobCols = new Set((this.db.query("PRAGMA table_info(jobs)").all() as Row[]).map((c) => c.name as string));
    if (!jobCols.has("mode")) this.db.exec("ALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'exclusive'");
    if (!jobCols.has("reader_parent_id")) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN reader_parent_id TEXT");
      // A database opened during the first iteration of this migration may have used parent_id.
      if (jobCols.has("parent_id")) this.db.exec("UPDATE jobs SET reader_parent_id = parent_id WHERE mode = 'reader'");
    }
    // Skipped rows are an audit trail; older ones may still carry the text that was never written.
    this.db.exec("UPDATE memory_effects SET content = '' WHERE status = 'skipped' AND content <> ''");
    // A standalone FTS table cannot rebuild itself from a content table, so compare a cheap count.
    // A mismatch means this is the first open after the index appeared, or an interrupted backfill.
    const indexed = (this.db.query("SELECT COUNT(*) AS n FROM task_fts").get() as Row).n as number;
    const roots = (this.db.query("SELECT COUNT(*) AS n FROM tasks WHERE parent_id IS NULL").get() as Row).n as number;
    if (indexed !== roots) {
      this.tx(() => {
        this.db.exec("DELETE FROM task_fts");
        this.db.exec("INSERT INTO task_fts(rowid, title, goal) SELECT rowid, json_extract(data, '$.title'), json_extract(data, '$.goal') FROM tasks WHERE parent_id IS NULL");
      });
    }
  }

  /** Before conversations, a message that started a task was stored without its task. Attach it once. */
  private attachOrphans(): void {
    const orphans = this.db.query("SELECT id, text FROM thread WHERE author = 'person' AND task_id IS NULL").all() as Row[];
    for (const o of orphans) {
      const next = this.db.query("SELECT task_id FROM thread WHERE id > ? AND id <= ? AND task_id IS NOT NULL ORDER BY id LIMIT 1").get(o.id as number, (o.id as number) + 3) as Row | null;
      const task = next ? this.task(next.task_id as string) : null;
      const text = (o.text as string).trim();
      if (task && !task.parentId && (task.goal === text || text.endsWith(task.goal))) this.db.query("UPDATE thread SET task_id = ?, pointer = ? WHERE id = ?").run(task.id, `task:${task.id}`, o.id as number);
    }
  }

  tx<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** Fold the WAL back into the main file so a copy of the directory is self-contained. */
  checkpoint(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {}
  }

  close(): void {
    this.checkpoint();
    this.db.close();
  }

  // ── tasks ──────────────────────────────────────────────────────────────

  putTask(task: Task): Task {
    task.updatedAt = Date.now();
    this.db
      .query("INSERT INTO tasks (id, status, root_id, parent_id, updated_at, data) VALUES ($id, $status, $root, $parent, $ts, $data) ON CONFLICT(id) DO UPDATE SET status = $status, updated_at = $ts, data = $data")
      .run({ id: task.id, status: task.status, root: task.rootId, parent: task.parentId, ts: task.updatedAt, data: JSON.stringify(task) });
    bus.emit({ type: "task", task });
    return task;
  }

  task(id: string): Task | null {
    return toTask(this.db.query("SELECT data FROM tasks WHERE id = ?").get(id) as Row | null);
  }

  tasks(limit = 300): Task[] {
    return (this.db.query("SELECT data FROM tasks ORDER BY updated_at DESC LIMIT ?").all(limit) as Row[]).map((r) => toTask(r)!);
  }

  /** Every root conversation, including archived memory and conversations older than the UI feed. */
  rootTasks(): Task[] {
    return (this.db.query("SELECT data FROM tasks WHERE parent_id IS NULL ORDER BY updated_at DESC").all() as Row[]).map((r) => toTask(r)!);
  }

  /** Tasks carrying `meta.kind`, newest creation first. The keeper uses this to avoid duplicate work. */
  tasksByKind(kind: string, limit = 50): Task[] {
    return (
      this.db
        .query("SELECT data FROM tasks WHERE json_extract(data, '$.meta.kind') = ? ORDER BY json_extract(data, '$.createdAt') DESC, rowid DESC LIMIT ?")
        .all(kind, limit) as Row[]
    ).map((r) => toTask(r)!);
  }

  /**
   * The follow-up task a review created, however old. A newest-N scan is a display convenience;
   * the one-task rule must not lose an old review's follow-up after later activity or when a
   * legacy review has no `proposalTask` link recorded, so this lookup is deliberately uncapped.
   */
  improvementFor(reviewId: string): Task | null {
    const row = this.db
      .query("SELECT data FROM tasks WHERE json_extract(data, '$.meta.kind') = 'self-improvement' AND json_extract(data, '$.meta.proposalFrom') = ? ORDER BY rowid LIMIT 1")
      .get(reviewId) as Row | null;
    return toTask(row);
  }

  /**
   * Every run a watch ever fired, newest firing first. Watch tasks copy the watch id into their meta;
   * filtering in SQL avoids a full task scan and keeps the comparison correct after a busy period.
   */
  watchRuns(watchId: number, limit = 100): Task[] {
    return (
      this.db
        .query("SELECT data FROM tasks WHERE json_extract(data, '$.meta.watch') = ? ORDER BY json_extract(data, '$.createdAt') DESC, rowid DESC LIMIT ?")
        .all(String(watchId), limit) as Row[]
    ).map((r) => toTask(r)!);
  }

  /**
   * Accepted watch runs only, newest first. The status and non-empty answer are filtered in SQL
   * before the limit, so a burst of failed firings cannot hide an older completed run.
   */
  watchCompletedRuns(watchId: number, limit = 100): Task[] {
    return (
      this.db
        .query(
          "SELECT data FROM tasks WHERE json_extract(data, '$.meta.watch') = ? AND status = 'done' AND length(trim(coalesce(json_extract(data, '$.result'), ''))) > 0 ORDER BY json_extract(data, '$.createdAt') DESC, rowid DESC LIMIT ?",
        )
        .all(String(watchId), limit) as Row[]
    ).map((r) => toTask(r)!);
  }

  children(parentId: string): Task[] {
    return (this.db.query("SELECT data FROM tasks WHERE parent_id = ? ORDER BY rowid").all(parentId) as Row[]).map((r) => toTask(r)!);
  }

  tasksIn(statuses: Status[]): Task[] {
    const marks = statuses.map(() => "?").join(",");
    return (this.db.query(`SELECT data FROM tasks WHERE status IN (${marks})`).all(...statuses) as Row[]).map((r) => toTask(r)!);
  }

  /**
   * Compare-and-set: the patch applies only if the task is in one of `from`.
   * Returns the updated task, or null when another writer won.
   */
  transition(id: string, from: Status[] | "any", to: Status, patch: Partial<Task> = {}, reason?: string): Task | null {
    const result = this.tx(() => {
      const task = this.task(id);
      if (!task || (from !== "any" && !from.includes(task.status))) return null;
      const prev = task.status;
      Object.assign(task, patch, { status: to, statusReason: reason ?? patch.statusReason ?? (prev === to ? task.statusReason : null) });
      if (to !== "blocked" && to !== "needs_route" && patch.pause === undefined) task.pause = null;
      this.putTask(task);
      return { task, prev };
    });
    if (!result) return null;
    if (result.prev !== to) this.event(id, null, { kind: "status", from: result.prev, to, reason });
    return result.task;
  }

  patchTask(id: string, patch: Partial<Task>): Task | null {
    return this.tx(() => {
      const task = this.task(id);
      if (!task) return null;
      Object.assign(task, patch);
      return this.putTask(task);
    });
  }

  // ── runs and sessions ──────────────────────────────────────────────────

  putRun(run: Run): Run {
    this.db
      .query("INSERT INTO runs (id, task_id, status, data) VALUES ($id, $task, $status, $data) ON CONFLICT(id) DO UPDATE SET status = $status, data = $data")
      .run({ id: run.id, task: run.taskId, status: run.status, data: JSON.stringify(run) });
    return run;
  }

  run(id: string): Run | null {
    return parse<Run>(this.db.query("SELECT data FROM runs WHERE id = ?").get(id) as Row | null);
  }

  runs(taskId: string): Run[] {
    return (this.db.query("SELECT data FROM runs WHERE task_id = ? ORDER BY rowid").all(taskId) as Row[]).map((r) => parse<Run>(r)!);
  }

  runsWhere(status: Run["status"]): Run[] {
    return (this.db.query("SELECT data FROM runs WHERE status = ?").all(status) as Row[]).map((r) => parse<Run>(r)!);
  }

  /** Completed-run scan size, optionally before the scope filter so a busy root is not hidden. */
  runCount(rootId: string | null = null): number {
    const row = rootId
      ? this.db.query("SELECT COUNT(*) AS n FROM runs JOIN tasks ON tasks.id = runs.task_id WHERE tasks.root_id = ?").get(rootId)
      : this.db.query("SELECT COUNT(*) AS n FROM runs").get();
    return (row as { n: number }).n;
  }

  /**
   * Newest run rows first, each with its conversation root resolved in SQL. A scoped query filters by
   * root before LIMIT, so unrelated runs cannot fill the window and hide an older conversation's spend.
   */
  runsNewest(limit: number, rootId: string | null = null): { run: Run; rootId: string }[] {
    const select = "SELECT runs.data AS data, COALESCE(tasks.root_id, runs.task_id) AS root FROM runs";
    const rows = (
      rootId
        ? this.db.query(`${select} JOIN tasks ON tasks.id = runs.task_id WHERE tasks.root_id = ? ORDER BY runs.rowid DESC LIMIT ?`).all(rootId, limit)
        : this.db.query(`${select} LEFT JOIN tasks ON tasks.id = runs.task_id ORDER BY runs.rowid DESC LIMIT ?`).all(limit)
    ) as { data: string; root: string }[];
    return rows.map((r) => ({ run: JSON.parse(r.data) as Run, rootId: r.root }));
  }

  /**
   * Every run in flight, plus runs that ended at or after `since`. The row a window keeps is the one
   * by its end time, which is when it was charged, so a window never claims a run that ended before
   * it began. Unlike runsNewest, unrelated history cannot push a window's rows out of the limit. The
   * caller labels the result truncated when it hits the cap.
   */
  runsSince(since: number, limit: number, rootId: string | null = null): { run: Run; rootId: string }[] {
    const select = "SELECT runs.data AS data, COALESCE(tasks.root_id, runs.task_id) AS root FROM runs LEFT JOIN tasks ON tasks.id = runs.task_id";
    const where = "WHERE runs.status = 'running' OR COALESCE(json_extract(runs.data,'$.endedAt'), json_extract(runs.data,'$.startedAt')) >= ?";
    const rows = (
      rootId
        ? this.db.query(`${select} ${where} AND tasks.root_id = ? ORDER BY runs.rowid DESC LIMIT ?`).all(since, rootId, limit)
        : this.db.query(`${select} ${where} ORDER BY runs.rowid DESC LIMIT ?`).all(since, limit)
    ) as { data: string; root: string }[];
    return rows.map((r) => ({ run: JSON.parse(r.data) as Run, rootId: r.root }));
  }

  /** The daily spending guard's rows: the same window as `runsSince`, without the join. */
  runsForCap(daySince: number, limit: number): Run[] {
    return this.runsSince(daySince, limit).map((r) => r.run);
  }

  putSession(session: Session): Session {
    this.db
      .query("INSERT INTO sessions (id, task_id, harness, data) VALUES ($id, $task, $harness, $data) ON CONFLICT(id) DO UPDATE SET data = $data")
      .run({ id: session.id, task: session.taskId, harness: session.harness, data: JSON.stringify(session) });
    return session;
  }

  session(taskId: string, harness: string): Session | null {
    return parse<Session>(this.db.query("SELECT data FROM sessions WHERE task_id = ? AND harness = ? ORDER BY rowid DESC LIMIT 1").get(taskId, harness) as Row | null);
  }

  sessions(taskId: string): Session[] {
    return (this.db.query("SELECT data FROM sessions WHERE task_id = ? ORDER BY rowid").all(taskId) as Row[]).map((r) => parse<Session>(r)!);
  }

  // ── jobs: one active job per task, claimed by compare-and-set ──────────

  claimJob(taskId: string, worker: string, leaseMs: number, cwd: string, opts: { readerParentId?: string | null } = {}): boolean {
    return this.tx(() => {
      const now = Date.now();
      this.db.query("DELETE FROM jobs WHERE lease_until < ?").run(now);
      const readerParentId = opts.readerParentId ?? null;
      const busy = readerParentId
        ? this.db
            .query("SELECT 1 FROM jobs WHERE task_id = ? OR (cwd = ? AND (reader_parent_id IS NULL OR reader_parent_id != ?))")
            .get(taskId, cwd, readerParentId)
        : this.db.query("SELECT 1 FROM jobs WHERE task_id = ? OR cwd = ?").get(taskId, cwd);
      if (busy) return false;
      this.db
        .query("INSERT INTO jobs (task_id, worker, lease_until, cwd, mode, reader_parent_id) VALUES (?, ?, ?, ?, ?, ?)")
        .run(taskId, worker, now + leaseMs, cwd, readerParentId ? "reader" : "exclusive", readerParentId);
      return true;
    });
  }

  /** The live lease for this exact task is a read-only plan reader, regardless of later Task edits. */
  hasReaderLease(taskId: string): boolean {
    return !!this.db.query("SELECT 1 FROM jobs WHERE task_id = ? AND reader_parent_id IS NOT NULL AND lease_until >= ?").get(taskId, Date.now());
  }

  renewJob(taskId: string, leaseMs: number): void {
    this.db.query("UPDATE jobs SET lease_until = ? WHERE task_id = ?").run(Date.now() + leaseMs, taskId);
  }

  releaseJob(taskId: string): void {
    this.db.query("DELETE FROM jobs WHERE task_id = ?").run(taskId);
  }

  activeJobs(): string[] {
    return (this.db.query("SELECT task_id FROM jobs WHERE lease_until >= ?").all(Date.now()) as Row[]).map((r) => r.task_id as string);
  }

  clearJobs(): void {
    this.db.exec("DELETE FROM jobs");
  }

  // ── inbox ──────────────────────────────────────────────────────────────

  /** Returns the new id, or null when the dedupe key was already seen. */
  enqueue(taskId: string, kind: InboxKind, payload: Record<string, unknown> = {}, dedupe?: string, traceId: string | null = currentTrace()): number | null {
    // The request that asked for the work travels with the event. That is what lets a turn charge its
    // attempt, run and model calls to the message that caused it, instead of to "the newest trace of
    // this task" — a guess that merged two people's turns into one.
    const res = this.db
      .query("INSERT OR IGNORE INTO inbox (task_id, kind, payload, dedupe, created_at, trace_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(taskId, kind, JSON.stringify(payload), dedupe ?? null, Date.now(), traceId ?? null);
    return res.changes ? Number(res.lastInsertRowid) : null;
  }

  pendingTasks(): string[] {
    // A final task must never replay an inbox event left behind by a crash. A blocked task is
    // resumed by an explicit transition, not by the scheduler picking up its old start again.
    return (
      this.db
        .query(
          "SELECT i.task_id, MIN(i.id) AS first FROM inbox i JOIN tasks t ON t.id = i.task_id WHERE i.status = 'pending' AND NOT EXISTS(SELECT 1 FROM branch_holds WHERE task_id=i.task_id) AND (t.status NOT IN ('done','blocked','failed','cancelled') OR i.kind NOT IN ('start','recover')) GROUP BY i.task_id ORDER BY first",
        )
        .all() as Row[]
    ).map((r) => r.task_id as string);
  }

  /** Claims every pending event for a task as one batch. */
  claimInbox(taskId: string): InboxEvent[] {
    return this.tx(() => {
      if(this.db.query('SELECT 1 FROM branch_holds WHERE task_id=?').get(taskId)) return [];
      const rows = this.db.query("SELECT * FROM inbox WHERE task_id = ? AND status = 'pending' ORDER BY id").all(taskId) as Row[];
      this.db.query("UPDATE inbox SET status = 'claimed' WHERE task_id = ? AND status = 'pending'").run(taskId);
      return rows.map(toInbox);
    });
  }

  finishInbox(ids: number[]): void {
    for (const id of ids) this.db.query("UPDATE inbox SET status = 'done' WHERE id = ?").run(id);
  }

  /** Marks every pending or claimed event as done without deleting the record. A terminated task
   *  must not be restarted by an event it never consumed, but the history of what arrived stays. */
  finishInboxFor(taskId: string): number {
    return this.db.query("UPDATE inbox SET status = 'done' WHERE task_id = ? AND status IN ('pending','claimed')").run(taskId).changes;
  }

  /** Yield only this job's claims. Explicitly finished or cancelled events stay terminal. */
  yieldInbox(taskId: string, ids: number[]): void {
    const release = this.db.query("UPDATE inbox SET status = 'pending' WHERE task_id = ? AND id = ? AND status = 'claimed'");
    this.tx(() => { for (const id of ids) release.run(taskId, id); });
  }

  requeueClaimed(): number {
    return this.db.query("UPDATE inbox SET status = 'pending' WHERE status = 'claimed'").run().changes;
  }

  inbox(taskId: string): InboxEvent[] {
    return (this.db.query("SELECT * FROM inbox WHERE task_id = ? ORDER BY id").all(taskId) as Row[]).map(toInbox);
  }

  /** Tasks whose answer was sent but not yet consumed by the worker (pending or claimed). */
  tasksWithQueuedAnswer(): Set<string> {
    return new Set(
      (this.db.query("SELECT DISTINCT task_id FROM inbox WHERE kind = 'answer' AND status <> 'done'").all() as Row[]).map((r) => r.task_id as string),
    );
  }

  // ── timers ─────────────────────────────────────────────────────────────

  addTimer(t: Omit<TimerRow, "id" | "status">): number {
    const res = this.db
      .query("INSERT INTO timers (task_id, kind, due_at, every_minutes, payload) VALUES (?, ?, ?, ?, ?)")
      .run(t.taskId, t.kind, t.dueAt, t.everyMinutes, JSON.stringify(t.payload));
    return Number(res.lastInsertRowid);
  }

  dueTimers(now = Date.now()): TimerRow[] {
    return (this.db.query("SELECT * FROM timers WHERE status = 'armed' AND due_at <= ? ORDER BY due_at").all(now) as Row[]).map(toTimer);
  }

  timers(): TimerRow[] {
    return (this.db.query("SELECT * FROM timers WHERE status = 'armed' ORDER BY due_at").all() as Row[]).map(toTimer);
  }

  /** Fires a timer once: compare-and-set armed → fired, or re-arms a schedule. */
  fireTimer(t: TimerRow): boolean {
    if (t.everyMinutes) {
      return this.db.query("UPDATE timers SET due_at = ? WHERE id = ? AND due_at = ? AND status = 'armed'").run(Date.now() + t.everyMinutes * 60_000, t.id, t.dueAt).changes === 1;
    }
    return this.db.query("UPDATE timers SET status = 'fired' WHERE id = ? AND status = 'armed'").run(t.id).changes === 1;
  }

  cancelTimers(taskId: string): void {
    this.db.query("UPDATE timers SET status = 'cancelled' WHERE task_id = ? AND status = 'armed'").run(taskId);
  }

  // ── watches (standing research) ────────────────────────────────────────

  addWatch(w: { goal: string; cadence: WatchCadence; atMinute: number; weekday: number | null; delivery: WatchDelivery; nextAt: number }): Watch {
    const now = Date.now();
    const res = this.db
      .query("INSERT INTO watches (goal, cadence, at_minute, weekday, delivery, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(w.goal, w.cadence, w.atMinute, w.weekday, w.delivery, w.nextAt, now, now);
    return this.watch(Number(res.lastInsertRowid))!;
  }

  watch(id: number): Watch | null {
    const row = this.db.query("SELECT * FROM watches WHERE id = ?").get(id) as Row | null;
    return row ? toWatch(row) : null;
  }

  watches(): Watch[] {
    return (this.db.query("SELECT * FROM watches ORDER BY status, next_at, id").all() as Row[]).map(toWatch);
  }

  dueWatches(now: number): Watch[] {
    return (this.db.query("SELECT * FROM watches WHERE status = 'armed' AND next_at <= ? ORDER BY next_at").all(now) as Row[]).map(toWatch);
  }

  /** Compare-and-set the due slot, so two ticks (or a delayed restart) cannot fire the same occurrence twice. */
  claimWatch(id: number, expectedNextAt: number, nextAt: number, now: number): boolean {
    return this.db.query("UPDATE watches SET next_at = ?, last_run_at = ?, last_note = NULL, updated_at = ? WHERE id = ? AND status = 'armed' AND next_at = ?").run(nextAt, now, now, id, expectedNextAt).changes === 1;
  }

  patchWatch(id: number, patch: Partial<Pick<Watch, "status" | "delivery" | "nextAt" | "lastTaskId" | "lastNote">>): Watch | null {
    const w = this.watch(id);
    if (!w) return null;
    const next = { ...w, ...patch, updatedAt: Date.now() };
    this.db
      .query("UPDATE watches SET status = ?, delivery = ?, next_at = ?, last_task_id = ?, last_note = ?, updated_at = ? WHERE id = ?")
      .run(next.status, next.delivery, next.nextAt, next.lastTaskId, next.lastNote, next.updatedAt, id);
    return this.watch(id);
  }

  deleteWatch(id: number): boolean {
    this.db.query("DELETE FROM watch_deliveries WHERE watch_id = ?").run(id);
    return this.db.query("DELETE FROM watches WHERE id = ?").run(id).changes === 1;
  }

  // ── alarms (optional scheduled tasks) ──────────────────────────────────

  addAlarm(a: Omit<Alarm, "id" | "lastRunAt" | "lastTaskId" | "lastNote" | "createdAt" | "updatedAt">): Alarm {
    const now = Date.now();
    const res = this.db
      .query("INSERT INTO alarms (title, goal, cadence, at_minute, weekday, status, route, effort, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(a.title, a.goal, a.cadence, a.atMinute, a.weekday, a.status, a.route, a.effort, a.nextAt, now, now);
    return this.alarm(Number(res.lastInsertRowid))!;
  }

  alarm(id: number): Alarm | null {
    const row = this.db.query("SELECT * FROM alarms WHERE id = ?").get(id) as Row | null;
    return row ? toAlarm(row) : null;
  }

  alarms(): Alarm[] {
    return (this.db.query("SELECT * FROM alarms ORDER BY status, next_at, id").all() as Row[]).map(toAlarm);
  }

  dueAlarms(now: number): Alarm[] {
    return (this.db.query("SELECT * FROM alarms WHERE status = 'armed' AND next_at <= ? ORDER BY next_at").all(now) as Row[]).map(toAlarm);
  }

  claimAlarm(id: number, expectedNextAt: number, nextAt: number, now: number, done: boolean): boolean {
    return this.db.query("UPDATE alarms SET next_at = ?, last_run_at = ?, last_note = NULL, status = ?, updated_at = ? WHERE id = ? AND status = 'armed' AND next_at = ?").run(nextAt, now, done ? "done" : "armed", now, id, expectedNextAt).changes === 1;
  }

  patchAlarm(id: number, patch: Partial<Pick<Alarm, "status" | "nextAt" | "lastTaskId" | "lastNote">>): Alarm | null {
    const alarm = this.alarm(id);
    if (!alarm) return null;
    const next = { ...alarm, ...patch, updatedAt: Date.now() };
    this.db.query("UPDATE alarms SET status = ?, next_at = ?, last_task_id = ?, last_note = ?, updated_at = ? WHERE id = ?").run(next.status, next.nextAt, next.lastTaskId, next.lastNote, next.updatedAt, id);
    return this.alarm(id);
  }

  deleteAlarm(id: number): boolean {
    return this.db.query("DELETE FROM alarms WHERE id = ?").run(id).changes === 1;
  }

  // ── watch delivery outbox ──────────────────────────────────────────────

  /** Idempotent per (task, chat): an event replay cannot enqueue the same report twice. */
  queueWatchDelivery(w: { watchId: number; taskId: string; chatId: string; text: string; now?: number }): boolean {
    const now = w.now ?? Date.now();
    const res = this.db
      .query("INSERT OR IGNORE INTO watch_deliveries (watch_id, task_id, chat_id, text, status, attempts, next_at, created_at) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)")
      .run(w.watchId, w.taskId, w.chatId, w.text, now, now);
    return res.changes === 1;
  }

  dueWatchDeliveries(now: number, limit = 20): WatchDeliveryRow[] {
    return (
      this.db
        .query("SELECT * FROM watch_deliveries WHERE status = 'pending' AND next_at <= ? ORDER BY next_at, id LIMIT ?")
        .all(now, limit) as Row[]
    ).map(toWatchDelivery);
  }

  watchDeliveries(watchId: number, limit = 100): WatchDeliveryRow[] {
    return (
      this.db
        .query("SELECT * FROM watch_deliveries WHERE watch_id = ? ORDER BY id DESC LIMIT ?")
        .all(watchId, limit) as Row[]
    ).map(toWatchDelivery);
  }

  markWatchDeliverySent(id: number, now = Date.now()): void {
    this.db.query("UPDATE watch_deliveries SET status = 'sent', sent_at = ?, last_error = NULL WHERE id = ?").run(now, id);
  }

  retryWatchDelivery(id: number, attempts: number, nextAt: number, error: string, failed: boolean): void {
    this.db
      .query("UPDATE watch_deliveries SET status = ?, attempts = ?, next_at = ?, last_error = ? WHERE id = ?")
      .run(failed ? "failed" : "pending", attempts, nextAt, error.slice(0, 500), id);
  }

  /** Turning delivery off should not send a report that is already queued. */
  clearPendingWatchDeliveries(watchId: number): number {
    return this.db.query("DELETE FROM watch_deliveries WHERE watch_id = ? AND status = 'pending'").run(watchId).changes;
  }

  // ── saved sources: a durable library, separate from the ledger ─────────

  savedSource(id: string): SavedSource | null {
    return parse<SavedSource>(this.db.query("SELECT data FROM library WHERE id = ?").get(id) as Row | null);
  }

  savedSourceByUrl(url: string): SavedSource | null {
    return parse<SavedSource>(this.db.query("SELECT data FROM library WHERE url = ?").get(url) as Row | null);
  }

  savedSources(limit = 2000): SavedSource[] {
    const rows = (this.db.query("SELECT data FROM library ORDER BY updated_at DESC, rowid DESC LIMIT ?").all(limit) as Row[]).map((r) => parse<SavedSource>(r)!);
    // One place, because every reader of a saved source assumes its lists exist: a row stored before
    // tags did, or by an import that never had them, is completed here rather than guarded at each of
    // the ten call sites that join, count and filter them — one of which builds every turn's bundle.
    return rows.map((item) => ({
      ...item,
      tags: Array.isArray(item.tags) ? item.tags : [],
      ...(Array.isArray(item.authors) ? {} : { authors: [] }),
    }));
  }

  countSavedSources(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM library").get() as Row).n as number;
  }

  putSavedSource(source: SavedSource): SavedSource {
    this.db
      .query(
        "INSERT INTO library (id, url, data, created_at, updated_at) VALUES ($id, $url, $data, $created, $updated) ON CONFLICT(id) DO UPDATE SET url = $url, data = $data, updated_at = $updated",
      )
      .run({ id: source.id, url: source.url, data: JSON.stringify(source), created: source.createdAt, updated: source.updatedAt });
    return source;
  }

  deleteSavedSource(id: string): boolean {
    return this.db.query("DELETE FROM library WHERE id = ?").run(id).changes === 1;
  }

  /**
   * Store a derived card and its local job state without making the saved source look edited.
   * `updatedAt` in both the row JSON and the indexed column stays exactly as it was, so a background
   * backfill cannot reorder the Library, and `note`, `tags`, `title` and provenance are untouched.
   * Person edits go through `putLibraryCardOverride` instead.
   */
  patchLibraryCard(id: string, card: LibraryCard | null, job: LibraryCardJob | null | undefined = undefined): SavedSource | null {
    const existing = this.savedSource(id);
    if (!existing) return null;
    const item: SavedSource = { ...existing, libraryCard: card };
    if (job !== undefined) item.libraryCardJob = job;
    this.db
      .query("UPDATE library SET data = $data, updated_at = $updated WHERE id = $id")
      .run({ id, data: JSON.stringify(item), updated: existing.updatedAt });
    return item;
  }

  /** A person-authored card correction; unlike backfill, this is a real edit to the saved row. */
  putLibraryCardOverride(id: string, override: LibraryCardOverride | null): SavedSource | null {
    const existing = this.savedSource(id);
    if (!existing) return null;
    const item: SavedSource = { ...existing, libraryCardOverride: override, updatedAt: Date.now() };
    this.db
      .query("UPDATE library SET data = $data, updated_at = $updated WHERE id = $id")
      .run({ id, data: JSON.stringify(item), updated: item.updatedAt });
    return item;
  }

  // ── domain packs: installed snapshots, separate from the catalog ──────

  marketInstall(id: string): MarketInstall | null {
    return parse<MarketInstall>(this.db.query("SELECT data FROM market WHERE id = ?").get(id) as Row | null);
  }

  marketInstalls(): MarketInstall[] {
    return (this.db.query("SELECT data FROM market ORDER BY updated_at DESC, rowid DESC").all() as Row[]).map((r) => parse<MarketInstall>(r)!);
  }

  putMarketInstall(install: MarketInstall): MarketInstall {
    this.db
      .query(
        "INSERT INTO market (id, data, installed_at, updated_at) VALUES ($id, $data, $installed, $updated) ON CONFLICT(id) DO UPDATE SET data = $data, updated_at = $updated",
      )
      .run({ id: install.pack.id, data: JSON.stringify(install), installed: install.installedAt, updated: install.updatedAt });
    return install;
  }

  deleteMarketInstall(id: string): boolean {
    return this.db.query("DELETE FROM market WHERE id = ?").run(id).changes === 1;
  }

  // ── thread (the host's outbox) ─────────────────────────────────────────

  /** Retain the original article even after the same task is reused for a different reading.
   * Keep the locator on source removal so a stale report cannot become a free-standing article. */
  articleBinding(rowId: number): { taskId: string; sourceId: string } | null {
    return this.db.query("SELECT task_id AS taskId, source_id AS sourceId FROM article_message WHERE row_id = ?")
      .get(rowId) as { taskId: string; sourceId: string } | null;
  }

  addThread(row: Omit<ThreadRow, "id" | "ts">, articleSourceId?: string): ThreadRow {
    if (articleSourceId && row.taskId) {
      return deferBus(() => this.tx(() => {
        const full = this.addThread(row);
        this.db.query("INSERT INTO article_message(row_id, task_id, source_id) VALUES (?, ?, ?)")
          .run(full.id, row.taskId, articleSourceId);
        return full;
      }));
    }
    const ts = Date.now();
    // The row records the request that produced it. A client binds "this answer is visible" to this id,
    // so it never has to guess which of a conversation's answers belongs to its own send.
    const traceId = currentTrace();
    const res = this.db
      .query("INSERT INTO thread (ts, author, kind, text, task_id, card_id, pointer, delivery, quote, frame, attachments, trace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(ts, row.author, row.kind, row.text, row.taskId, row.cardId, row.pointer, row.delivery, row.quote ? JSON.stringify(row.quote) : null, row.frame ? JSON.stringify(row.frame) : null, row.attachments ? JSON.stringify(row.attachments) : null, traceId);
    const binding = row.taskId && this.db.query('SELECT conversation_id FROM conversation_execution WHERE task_id=?').get(row.taskId) as {conversation_id:string}|null;
    const full: ThreadRow = { ...row, ...(binding ? {conversationId:binding.conversation_id}:{}), quote: row.quote ?? null, frame: row.frame ?? null, attachments: row.attachments ?? null, ...(traceId ? { traceId } : {}), id: Number(res.lastInsertRowid), ts };
    bus.emit({ type: "thread", row: this.withFileNumbers(full) });
    return full;
  }

  /** Moves a person's message to another conversation (the person corrected the framing). */
  /**
   * The number a file has in its conversation, added as the row goes out. A live row and the same row
   * after a reload must show the same number, so both paths resolve it the same way: arrival order.
   */
  withFileNumbers(row: ThreadRow): ThreadRow {
    if (!row.attachments?.length || !row.taskId) return row;
    const task = this.task(row.taskId);
    if (!task) return row;
    const rows = this.db.query("SELECT id, created_at FROM attachments WHERE root_id = ?").all(task.rootId) as { id: string; created_at: number }[];
    const ordered = rows.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
    const number = new Map(ordered.map((entry, index) => [entry.id, index + 1]));
    return { ...row, attachments: row.attachments.map((ref) => ({ ...ref, index: number.get(ref.id) })) };
  }

  reframeRow(id: number, taskId: string, frame: ThreadRow["frame"], attachments?: AttachmentRef[] | null): ThreadRow | null {
    this.db.query("UPDATE thread SET task_id = ?, pointer = ?, frame = ?, attachments = COALESCE(?, attachments) WHERE id = ?").run(taskId, `task:${taskId}`, frame ? JSON.stringify(frame) : null, attachments ? JSON.stringify(attachments) : null, id);
    const row = this.threadRow(id);
    if (row) bus.emit({ type: "thread", row: this.withFileNumbers(row), updated: true });
    return row;
  }

  threadRow(id: number): ThreadRow | null {
    const r = this.db.query("SELECT * FROM thread WHERE id = ?").get(id) as Row | null;
    return r ? toThread(r) : null;
  }

  conversationRows(id:string,after:number,limit=200):ThreadRow[]{
    const rows=this.db.query("SELECT * FROM thread WHERE conversation_id=? AND id>? AND delivery<>'suppressed' ORDER BY id LIMIT ?").all(id,after,limit) as Row[];
    return rows.map(toThread);
  }

  /** Progress and unanswered cards do not consume a handoff's history window. */
  handoffRows(conversationId: string): ThreadRow[] {
    const eligible = `conversation_id=? AND delivery='sent' AND
      ((kind IN ('say','report') AND length(trim(text))>0) OR
       (kind='card' AND EXISTS (SELECT 1 FROM cards c WHERE c.id=thread.card_id
         AND c.task_id=thread.task_id AND c.status='answered')))`;
    const rows = this.db.query(`WITH eligible AS (SELECT id,author FROM thread WHERE ${eligible}),
      first AS (SELECT id FROM eligible ORDER BY id LIMIT 400),
      last AS (SELECT id FROM eligible ORDER BY id DESC LIMIT 400),
      person AS (SELECT id FROM eligible WHERE author='person' ORDER BY id DESC LIMIT 24)
      SELECT * FROM thread WHERE id IN (SELECT id FROM first UNION SELECT id FROM last UNION SELECT id FROM person)
      ORDER BY id`).all(conversationId) as Row[];
    return rows.map(toThread);
  }

  /** Candidate inputs only. Sort by when an answer was given, not when its question was asked.
   * The caller checks live ownership, withdrawal and card kind before counting an input. */
  *personInputCandidates(taskId: string): Generator<ThreadRow> {
    const query = this.db.query(`SELECT th.* FROM thread th
      LEFT JOIN cards c ON th.kind='card' AND c.id=th.card_id AND c.task_id=th.task_id
      WHERE th.task_id=? AND th.delivery='sent' AND
        ((th.author='person' AND th.kind='say') OR
         (th.author='host' AND th.kind='card' AND c.status='answered'))
      ORDER BY COALESCE(json_extract(c.data,'$.answeredAt'),th.ts) DESC, th.id DESC LIMIT 64 OFFSET ?`);
    // Materialize each page so an early return cannot leave a cached SQLite cursor active.
    for (let offset=0; ; offset+=64) {
      const page = query.all(taskId,offset) as Row[];
      for (const row of page) yield toThread(row);
      if (page.length < 64) break;
    }
  }

  /** The newest rows about any of these tasks, newest last. */
  threadFor(taskIds: string[], limit = 50): ThreadRow[] {
    if (!taskIds.length) return [];
    const marks = taskIds.map(() => "?").join(", ");
    return (this.db.query(`SELECT * FROM thread WHERE task_id IN (${marks}) ORDER BY id DESC LIMIT ?`).all(...taskIds, limit) as Row[]).reverse().map(toThread);
  }

  /**
   * Every message row that carried attachments, oldest first. A conversation holds at most the
   * attachment cap, so this is bounded by files rather than by transcript length; image grouping
   * must not mistake an old attachment row for an unlinked file because it fell outside a window.
   */
  threadWithAttachments(taskIds: string[]): ThreadRow[] {
    if (!taskIds.length) return [];
    const marks = taskIds.map(() => "?").join(", ");
    return (this.db.query(`SELECT * FROM thread WHERE task_id IN (${marks}) AND attachments IS NOT NULL ORDER BY id ASC`).all(...taskIds) as Row[]).map(toThread);
  }

  /** Apply the limit after excluding recall echoes, even for the one-row watermark check. */
  /**
   * The rows unavailable as evidence because the change never reached a turn.
   * A pending scope or conversion request is distinct from a withdrawn note.
   *
   * `withdraw` only moves a *queued* note to `withdrawn`, so the status alone means "never delivered".
   * The link is the note id in the row's own frame, and the note has to belong to the same task: two
   * messages with the same words are two notes, and a row handed to another conversation carries its
   * own. Nothing here looks at the text, deletes a row or hides it from the transcript.
   *
   * Returns row id → note id or a tagged unaccepted change, including in cache keys.
   */
  withdrawnBeforeDelivery(rows: readonly ThreadRow[]): Map<number, string> {
    const out = new Map<number, string>();
    const seen = new Map<string, Note | null>();
    for (const row of rows) {
      if (row.author !== "person") continue;
      if (row.frame?.unappliedChange && !row.frame.noteId && row.frame.taskId===row.taskId) {
        out.set(row.id, `unapplied:${row.frame.unappliedChange}:${row.id}`);
        continue;
      }
      const noteId = row.frame?.noteId ?? null;
      if (!noteId) continue;
      if (!seen.has(noteId)) seen.set(noteId, this.note(noteId));
      const note = seen.get(noteId);
      if (!note || note.taskId !== row.taskId) continue;
      if (note.status !== "withdrawn") continue;
      out.set(row.id, noteId);
    }
    return out;
  }

  /**
   * The conversation's own sample-size statements, filtered *before* they are bounded.
   *
   * `substantiveThread` takes a row count and leaves the filtering to the caller, so a conversation with many
   * unrelated messages spends the whole budget before reaching its sample statements. The filter belongs in
   * the query; the caller asks for one row more than it needs so "exactly at the limit" and "over it" are
   * different answers.
   */
  sampleThread(rootId: string, limit: number): ThreadRow[] {
    // The SQL is a *candidate* filter, not the final test: it is a superset of "states a sample size" so that a
    // spacing variant ("n = 44") is not missed, and the caller re-verifies each row with the same predicate the
    // rest of the snapshot uses. It also keeps `substantiveThread`'s constraint that a topic pointer row is an
    // answer rather than something the person said.
    const rows = this.db.query(
      `SELECT * FROM thread WHERE task_id = ? AND author = 'person' AND kind = 'say' AND delivery = 'sent'
         AND (pointer IS NULL OR pointer NOT GLOB 'topic:*')
         AND (text LIKE '%样本量%' OR text LIKE '%例数%'
              OR text LIKE '%n=%' OR text LIKE '%n =%' OR text LIKE '%n= %' OR text LIKE '%n = %'
              OR text LIKE '%N=%' OR text LIKE '%N =%' OR text LIKE '%N= %' OR text LIKE '%N = %')
       ORDER BY id DESC LIMIT ?`,
    ).all(rootId, limit) as Row[];
    return rows.reverse().map(toThread);
  }

  substantiveThread(rootId: string, limit: number): ThreadRow[] {
    const rows = this.db.query(
      "SELECT * FROM thread WHERE task_id = ? AND (pointer IS NULL OR pointer NOT GLOB 'topic:*') ORDER BY id DESC LIMIT ?",
    ).all(rootId, limit) as Row[];
    return rows.reverse().map(toThread);
  }

  thread(after = 0, limit = 200): ThreadRow[] {
    // An answer may carry the keyword offer that belongs to it. Reading it here, rather than per row
    // from the client, is why the picker appears without a request per past round.
    const rows = this.db
      .query(
        "SELECT th.*, (SELECT json_object('id', p.id, 'status', p.status, 'items', json(p.data)) FROM kg_proposal p WHERE p.thread_id = th.id ORDER BY p.created_at DESC LIMIT 1) AS keywords_raw FROM thread th WHERE th.id > ? ORDER BY th.id DESC LIMIT ?",
      )
      .all(after, limit) as Row[];
    return rows.reverse().map(toThread);
  }

  // ── local search and message context ───────────────────────────────────
  // Both indexes are derived: the triggers keep them current, and suppressing a row is a query
  // filter rather than an index rewrite, so a suppressed row can never be opened by accident.

  searchThreadFts(match: string, limit: number): ThreadHitRow[] {
    const rows = this.db
      .query(
        `SELECT th.*, snippet(thread_fts, 0, ?, ?, '…', 12) AS snippet_raw, bm25(thread_fts) AS rank
         FROM thread_fts JOIN visible_thread th ON th.id = thread_fts.rowid
         WHERE thread_fts MATCH ?
         ORDER BY rank, th.id DESC
         LIMIT ?`,
      )
      .all("\u0001", "\u0002", match, limit) as Row[];
    return rows.map(toThreadHit);
  }

  searchThreadLike(patterns: string[], limit: number): ThreadHitRow[] {
    const where = patterns.map(() => "th.text LIKE ? ESCAPE '\\'").join(" AND ");
    const rows = this.db
      .query(
        `SELECT th.*, '' AS snippet_raw, 0 AS rank
         FROM visible_thread th WHERE ${where}
         ORDER BY th.id DESC
         LIMIT ?`,
      )
      .all(...patterns, limit) as Row[];
    return rows.map(toThreadHit);
  }

  searchTaskFts(match: string, limit: number): TaskHitRow[] {
    const rows = this.db
      .query(
        `SELECT c.id AS task_id, t.status, t.updated_at, json_extract(t.data, '$.title') AS title, json_extract(t.data, '$.goal') AS goal,
                snippet(task_fts, 1, ?, ?, '…', 16) AS snippet_raw, bm25(task_fts, 10.0, 1.0) AS rank
         FROM task_fts
         JOIN tasks t ON t.rowid = task_fts.rowid
         JOIN conversations c ON c.execution_id=t.id AND c.owner_scope='workspace'
         WHERE task_fts MATCH ? AND t.parent_id IS NULL AND json_extract(t.data, '$.meta.mergedInto') IS NULL
           AND coalesce(json_extract(t.data,'$.meta.kind'),'') NOT IN ('semantic-intake','semantic-preview')
         ORDER BY rank, t.updated_at DESC
         LIMIT ?`,
      )
      .all("\u0001", "\u0002", match, limit) as Row[];
    return rows.map(toTaskHit);
  }

  searchTaskLike(patterns: string[], limit: number): TaskHitRow[] {
    const where = patterns.map(() => "(json_extract(t.data, '$.title') LIKE ? ESCAPE '\\' OR json_extract(t.data, '$.goal') LIKE ? ESCAPE '\\')").join(" AND ");
    const args = patterns.flatMap((p) => [p, p]);
    const rows = this.db
      .query(
        `SELECT c.id AS task_id, t.status, t.updated_at, json_extract(t.data, '$.title') AS title, json_extract(t.data, '$.goal') AS goal,
                '' AS snippet_raw, 0 AS rank
         FROM tasks t JOIN conversations c ON c.execution_id=t.id AND c.owner_scope='workspace'
         WHERE t.parent_id IS NULL AND json_extract(t.data, '$.meta.mergedInto') IS NULL AND ${where}
           AND coalesce(json_extract(t.data,'$.meta.kind'),'') NOT IN ('semantic-intake','semantic-preview')
         ORDER BY t.updated_at DESC
         LIMIT ?`,
      )
      .all(...args, limit) as Row[];
    return rows.map(toTaskHit);
  }

  /** The row plus the conversation it belongs to, however old the task is. */
  threadContextOf(id: number): { row: ThreadRow; conversationId: string | null; conversationTitle: string | null } | null {
    const r = this.db
      .query(
        `SELECT * FROM visible_thread WHERE id = ?`,
      )
      .get(id) as Row | null;
    if (!r) return null;
    return { row: toThread(r), conversationId: (r.conv_id as string | null) ?? null, conversationTitle: (r.conv_title as string | null) ?? null };
  }

  /** Every task in one conversation, including a root whose own row is gone from `tasks`. */
  conversationTaskIds(conversationId: string): string[] {
    const rows = this.db.query("SELECT id FROM tasks WHERE id = ? OR root_id = ?").all(conversationId, conversationId) as Row[];
    const ids = rows.map((r) => r.id as string);
    return ids.includes(conversationId) ? ids : [conversationId, ...ids];
  }

  /**
   * A bounded window around one message, oldest first. The anchor is always included; `hasOlder`
   * and `hasNewer` say whether the conversation continues beyond the window.
   * Home context is limited to unbound messages.
   */
  threadWindow(
    anchorId: number,
    conversationId: string | null,
    before: number,
    after: number,
  ): { rows: ThreadRow[]; hasOlder: boolean; hasNewer: boolean; olderId: number | null; newerId: number | null } {
    const older = this.db.query(`SELECT * FROM visible_thread WHERE conv_id IS ? AND id < ? ORDER BY id DESC LIMIT ?`).all(conversationId,anchorId,before+1) as Row[];
    const newer = this.db.query(`SELECT * FROM visible_thread WHERE conv_id IS ? AND id > ? ORDER BY id LIMIT ?`).all(conversationId,anchorId,after+1) as Row[];
    const anchor = this.db.query('SELECT * FROM visible_thread WHERE id=? AND conv_id IS ?').get(anchorId,conversationId) as Row | null;
    const rows = [...older.slice(0, before).reverse(), ...(anchor ? [anchor] : []), ...newer.slice(0, after)].map(toThread);
    return {
      rows,
      hasOlder: older.length > before,
      hasNewer: newer.length > after,
      // The first row beyond each side of the window. A client that already holds that row knows the
      // view is contiguous there; otherwise it can say a gap exists.
      olderId: (older[before]?.id as number | undefined) ?? null,
      newerId: (newer[after]?.id as number | undefined) ?? null,
    };
  }

  tasksByIds(ids: string[]): Task[] {
    if (!ids.length) return [];
    const marks = ids.map(() => "?").join(", ");
    return (this.db.query(`SELECT data FROM tasks WHERE id IN (${marks})`).all(...ids) as Row[]).map((r) => toTask(r)!);
  }

  /** Public thread rows immediately older than a cursor, oldest first, in one query. */
  threadBefore(anchor: number, taskIds: string[] | null, limit: number, standalone = false, conversationId?: string | null): { rows: ThreadRow[]; hasOlder: boolean; olderId: number | null } {
    const filter = standalone ? ' AND conv_id IS NULL' : conversationId ? ' AND conv_id=?' : taskIds?.length ? ` AND task_id IN (${taskIds.map(() => '?').join(', ')})` : '';
    const args = standalone ? [] : conversationId ? [conversationId] : taskIds ?? [];
    const rows = this.db.query(`SELECT * FROM visible_thread WHERE id < ?${filter} ORDER BY id DESC LIMIT ?`).all(anchor, ...args, limit + 1) as Row[];
    return {
      rows: rows.slice(0, limit).reverse().map(toThread),
      hasOlder: rows.length > limit,
      olderId: (rows[limit]?.id as number | undefined) ?? null,
    };
  }

  /** The newest visible message in a conversation, or null when it has none. */
  latestThreadId(conversationId: string): number | null {
    const row = this.db
      .query(
        `SELECT MAX(id) AS id FROM visible_thread WHERE conv_id=?`,
      )
      .get(conversationId) as Row | null;
    return (row?.id as number | null) ?? null;
  }

  /**
   * One bounded operational snapshot. Each count is a live query; no content is read. Suppressed
   * messages and merged conversations are excluded exactly as the shell excludes them.
   */
  systemCounts(now = Date.now()): SystemCounts {
    const one = (sql: string, ...args: (string | number)[]): number => (this.db.query(sql).get(...args) as { n: number }).n;
    const finalMarks = FINAL.map(() => "?").join(", ");
    return {
      tasks: one("SELECT COUNT(*) AS n FROM tasks"),
      openTasks: one(`SELECT COUNT(*) AS n FROM tasks WHERE status NOT IN (${finalMarks})`, ...FINAL),
      conversations: one("SELECT COUNT(*) AS n FROM tasks WHERE parent_id IS NULL AND json_extract(data, '$.meta.mergedInto') IS NULL"),
      runs: one("SELECT COUNT(*) AS n FROM runs"),
      runningRuns: one("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'"),
      messages: one("SELECT COUNT(*) AS n FROM thread WHERE delivery <> 'suppressed'"),
      openCards: one("SELECT COUNT(*) AS n FROM cards WHERE status = 'open'"),
      watchesArmed: one("SELECT COUNT(*) AS n FROM watches WHERE status = 'armed'"),
      watchesDue: one("SELECT COUNT(*) AS n FROM watches WHERE status = 'armed' AND next_at <= ?", now),
      watchDeliveriesPending: one("SELECT COUNT(*) AS n FROM watch_deliveries WHERE status = 'pending'"),
      attachments: one("SELECT COUNT(*) AS n FROM attachments"),
      attachmentBytes: one("SELECT COALESCE(SUM(bytes), 0) AS n FROM attachments"),
      library: one("SELECT COUNT(*) AS n FROM library"),
    };
  }

  // ── cards: first answer wins ───────────────────────────────────────────

  putCard(card: Card): Card {
    this.db
      .query("INSERT INTO cards (id, task_id, status, data) VALUES ($id, $task, $status, $data) ON CONFLICT(id) DO UPDATE SET status = $status, data = $data")
      .run({ id: card.id, task: card.taskId, status: card.status, data: JSON.stringify(card) });
    bus.emit({ type: "card", card });
    return card;
  }

  card(id: string): Card | null {
    return parse<Card>(this.db.query("SELECT data FROM cards WHERE id = ?").get(id) as Row | null);
  }

  cards(opts: { taskId?: string; open?: boolean } = {}): Card[] {
    const where: string[] = [];
    const args: string[] = [];
    if (opts.taskId) (where.push("task_id = ?"), args.push(opts.taskId));
    if (opts.open) where.push("status = 'open'");
    const sql = `SELECT data FROM cards ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY rowid DESC LIMIT 200`;
    return (this.db.query(sql).all(...args) as Row[]).map((r) => parse<Card>(r)!);
  }

  answerCard(id: string, answer: NonNullable<Card["answer"]>, traceId: string | null = currentTrace()): Card | null {
    return this.tx(() => {
      const card = this.card(id);
      if (!card || card.status !== "open") return null;
      card.status = "answered";
      card.answer = answer;
      card.answeredAt = Date.now();
      // The card keeps the request its answer became, so a later read of the card can still name it.
      if (traceId) card.traceId = traceId;
      return this.putCard(card);
    });
  }

  expireCards(taskId: string, kind?: Card["kind"]): void {
    for (const card of this.cards({ taskId, open: true })) {
      if (kind && card.kind !== kind) continue;
      card.status = "expired";
      this.putCard(card);
    }
  }

  // ── decisions: the person's order over needs, never model input ────────

  putDecisionRow(row: DecisionRow): DecisionRow {
    row.updatedAt = Date.now();
    this.db
      .query("INSERT INTO decisions (key, kind, ref, status, priority, position, data, created_at, updated_at) VALUES ($key, $kind, $ref, $status, $priority, $position, $data, $created, $updated) ON CONFLICT(key) DO UPDATE SET status = $status, priority = $priority, position = $position, data = $data, updated_at = $updated")
      .run({ key: row.key, kind: row.kind, ref: row.ref, status: row.status, priority: row.priority, position: row.position, data: JSON.stringify(row.data), created: row.createdAt, updated: row.updatedAt });
    bus.emit({ type: "decisions" });
    return row;
  }

  /** Batch form for a reorder: one transaction and one bus invalidation, not one per item. */
  putDecisionRows(rows: DecisionRow[]): void {
    if (!rows.length) return;
    const now = Date.now();
    this.tx(() => {
      const q = this.db.query("INSERT INTO decisions (key, kind, ref, status, priority, position, data, created_at, updated_at) VALUES ($key, $kind, $ref, $status, $priority, $position, $data, $created, $updated) ON CONFLICT(key) DO UPDATE SET status = $status, priority = $priority, position = $position, data = $data, updated_at = $updated");
      for (const row of rows) {
        row.updatedAt = now;
        q.run({ key: row.key, kind: row.kind, ref: row.ref, status: row.status, priority: row.priority, position: row.position, data: JSON.stringify(row.data), created: row.createdAt, updated: now });
      }
    });
    bus.emit({ type: "decisions" });
  }

  decisionRow(key: string): DecisionRow | null {
    const r = this.db.query("SELECT * FROM decisions WHERE key = ?").get(key) as Row | null;
    return r ? toDecision(r) : null;
  }

  decisionRows(opts: { status?: DecisionRow["status"]; kind?: DecisionRow["kind"]; order?: "position" | "updated"; limit?: number } = {}): DecisionRow[] {
    const where: string[] = [];
    const args: string[] = [];
    if (opts.status) (where.push("status = ?"), args.push(opts.status));
    if (opts.kind) (where.push("kind = ?"), args.push(opts.kind));
    // Same-millisecond updates are common in tests and fast clients; insertion order breaks the tie.
    const order = opts.order === "updated" ? "updated_at DESC, rowid DESC" : "position, created_at, key";
    const sql = `SELECT * FROM decisions ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order} LIMIT ?`;
    return (this.db.query(sql).all(...args, opts.limit ?? 500) as Row[]).map(toDecision);
  }

  /** Forget open marks whose card/task no longer appears, so resolved work cannot grow the table. */
  pruneDerivedDecisions(keep: string[]): void {
    if (keep.length) {
      const marks = keep.map(() => "?").join(",");
      this.db.query(`DELETE FROM decisions WHERE status = 'open' AND kind != 'manual' AND key NOT IN (${marks})`).run(...keep);
    } else {
      this.db.query("DELETE FROM decisions WHERE status = 'open' AND kind != 'manual'").run();
    }
  }

  /** Open marks for exactly these keys. Keeps stale overrides out of the scan entirely. */
  decisionRowsFor(keys: string[]): DecisionRow[] {
    if (!keys.length) return [];
    // A Board can hold more cards than a single SQLite statement has bind parameters.
    const out: DecisionRow[] = [];
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      const marks = chunk.map(() => "?").join(",");
      out.push(...(this.db.query(`SELECT * FROM decisions WHERE status = 'open' AND key IN (${marks})`).all(...chunk) as Row[]).map(toDecision));
    }
    return out;
  }

  decisionCount(opts: { status?: DecisionRow["status"]; kind?: DecisionRow["kind"] } = {}): number {
    const where: string[] = [];
    const args: string[] = [];
    if (opts.status) (where.push("status = ?"), args.push(opts.status));
    if (opts.kind) (where.push("kind = ?"), args.push(opts.kind));
    return (this.db.query(`SELECT COUNT(*) AS n FROM decisions ${where.length ? "WHERE " + where.join(" AND ") : ""}`).get(...args) as { n: number }).n;
  }

  /** Closed manual decisions, newest first. Filtering happens in SQL, so open rows cannot crowd them out. */
  recentDecisionRows(limit = 10): DecisionRow[] {
    return (this.db.query("SELECT * FROM decisions WHERE kind = 'manual' AND status != 'open' ORDER BY updated_at DESC, rowid DESC LIMIT ?").all(limit) as Row[]).map(toDecision);
  }

  openCardCount(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM cards WHERE status = 'open'").get() as { n: number }).n;
  }

  // ── notes: messages queued to a running task ───────────────────────────

  putNote(note: Note): Note {
    this.db
      .query("INSERT INTO notes (id, task_id, status, data) VALUES ($id, $task, $status, $data) ON CONFLICT(id) DO UPDATE SET status = $status, data = $data")
      .run({ id: note.id, task: note.taskId, status: note.status, data: JSON.stringify(note) });
    bus.emit({ type: "note", note });
    return note;
  }

  note(id: string): Note | null {
    return parse<Note>(this.db.query("SELECT data FROM notes WHERE id = ?").get(id) as Row | null);
  }

  notes(taskId: string, status?: Note["status"]): Note[] {
    const rows = status
      ? this.db.query("SELECT data FROM notes WHERE task_id = ? AND status = ? ORDER BY rowid").all(taskId, status)
      : this.db.query("SELECT data FROM notes WHERE task_id = ? ORDER BY rowid").all(taskId);
    return (rows as Row[]).map((r) => parse<Note>(r)!);
  }

  /** Compare-and-set on a note's status, so a withdraw and a delivery cannot both win. */
  moveNote(id: string, from: Note["status"], to: Note["status"]): Note | null {
    return this.tx(() => {
      const note = this.note(id);
      if (!note || note.status !== from) return null;
      note.status = to;
      if (to === "read") note.readAt = Date.now();
      return this.putNote(note);
    });
  }

  // ── attachments: local blobs, metadata, FTS index ──────────────────────

  putAttachment(a: StoredAttachment): void {
    this.db
      .query(
        "INSERT INTO attachments (id, sha256, name, mime, bytes, device, status, pages, text, text_chars, text_truncated, error, task_id, root_id, created_at, updated_at) VALUES ($id, $sha, $name, $mime, $bytes, $device, $status, $pages, $text, $chars, $truncated, $error, $task, $root, $created, $updated)",
      )
      .run({
        id: a.id,
        sha: a.sha256,
        name: a.name,
        mime: a.mime,
        bytes: a.bytes,
        device: a.device,
        status: a.status,
        pages: a.pages,
        text: a.text,
        chars: a.textChars,
        truncated: a.textTruncated ? 1 : 0,
        error: a.error,
        task: a.taskId,
        root: a.rootId,
        created: a.createdAt,
        updated: a.updatedAt,
      });
  }

  attachment(id: string): Attachment | null {
    const r = this.db.query("SELECT * FROM attachments WHERE id = ?").get(id) as Row | null;
    return r ? toAttachment(r) : null;
  }

  storedAttachment(id: string): StoredAttachment | null {
    const r = this.db.query("SELECT * FROM attachments WHERE id = ?").get(id) as Row | null;
    if (!r) return null;
    const a = toAttachment(r);
    return { ...a, sha256: r.sha256 as string, device: r.device as string, text: r.text as string };
  }

  /** In the same order as `ids`, skipping rows that do not exist. */
  attachmentsByIds(ids: string[]): StoredAttachment[] {
    if (!ids.length) return [];
    const marks = ids.map(() => "?").join(",");
    const rows = this.db.query(`SELECT * FROM attachments WHERE id IN (${marks})`).all(...ids) as Row[];
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    return ids.flatMap((id) => {
      const r = byId.get(id);
      if (!r) return [];
      const a = toAttachment(r);
      return [{ ...a, sha256: r.sha256 as string, device: r.device as string, text: r.text as string }];
    });
  }

  attachmentsForRoot(rootId: string, limit = 100): Attachment[] {
    return (
      this.db.query("SELECT * FROM attachments WHERE root_id = ? AND status IN ('ready', 'empty', 'failed') ORDER BY created_at DESC, seq DESC LIMIT ?").all(rootId, limit) as Row[]
    ).map(toAttachment);
  }

  unclaimedAttachments(limit = 100): Attachment[] {
    return (
      this.db.query("SELECT * FROM attachments WHERE task_id IS NULL AND status IN ('ready', 'empty', 'failed') ORDER BY created_at DESC, seq DESC LIMIT ?").all(limit) as Row[]
    ).map(toAttachment);
  }

  /** Claim unclaimed files for one message. All ids or none: a partial claim rolls back. */
  claimAttachments(ids: string[], taskId: string, rootId: string, device: string): number {
    if (!ids.length) return 0;
    return this.tx(() => {
      const marks = ids.map(() => "?").join(",");
      const res = this.db
        .query(`UPDATE attachments SET task_id = ?, root_id = ?, updated_at = ? WHERE id IN (${marks}) AND task_id IS NULL AND device = ? AND status IN ('ready', 'empty', 'failed')`)
        .run(taskId, rootId, Date.now(), ...ids, device);
      if (res.changes !== ids.length) throw new Error("an attachment was already claimed or is still uploading");
      return res.changes;
    });
  }

  /** Move existing files with their message to another conversation. Missing ids are ignored. */
  moveAttachments(ids: string[], taskId: string, rootId: string): number {
    if (!ids.length) return 0;
    const marks = ids.map(() => "?").join(",");
    return this.db.query(`UPDATE attachments SET task_id = ?, root_id = ?, updated_at = ? WHERE id IN (${marks})`).run(taskId, rootId, Date.now(), ...ids).changes;
  }

  /**
   * Return files to the unclaimed pool, e.g. when their only message was withdrawn. The root
   * predicate makes a stale note snapshot powerless over a file another conversation now owns.
   */
  releaseAttachments(ids: string[], rootId: string): number {
    if (!ids.length) return 0;
    const marks = ids.map(() => "?").join(",");
    return this.db.query(`UPDATE attachments SET task_id = NULL, root_id = NULL, updated_at = ? WHERE id IN (${marks}) AND root_id = ?`).run(Date.now(), ...ids, rootId).changes;
  }

  /**
   * Attachment ids still named by another *queued* note. A delivered (read) note is provenance,
   * like a thread-row snapshot, and must not block a later move or withdrawal.
   */
  queuedNoteAttachmentIds(excludeNoteId: string): Set<string> {
    const rows = this.db.query("SELECT data FROM notes WHERE status = 'queued' AND id != ?").all(excludeNoteId) as Row[];
    const ids = new Set<string>();
    for (const row of rows) for (const a of parse<Note>(row)?.attachments ?? []) ids.add(a.id);
    return ids;
  }

  /** Tell every connected client that attachment ownership changed, so stale chips and panes refresh. */
  attachmentChanged(action: "uploaded" | "claimed" | "moved" | "released" | "deleted", ids: string[], rootId: string | null): void {
    const unique = [...new Set(ids)];
    if (unique.length) bus.emit({ type: "attachment", action, ids: unique, rootId });
  }

  /** Pending uploads from a crashed process, for startup reconciliation. */
  pendingAttachmentRows(): Array<{ id: string; sha256: string }> {
    return (this.db.query("SELECT id, sha256 FROM attachments WHERE status = 'pending'").all() as Row[]).map((r) => ({
      id: r.id as string,
      sha256: r.sha256 as string,
    }));
  }

  /** Every hash a row still references, for sweeping unreferenced blobs. */
  attachmentShas(): Set<string> {
    return new Set((this.db.query("SELECT DISTINCT sha256 FROM attachments").all() as Row[]).map((r) => r.sha256 as string));
  }

  finishAttachment(
    id: string,
    patch: { status: AttachmentStatus; pages: number | null; text: string; textChars: number; textTruncated: boolean; error: string | null; pageText?: string[] },
  ): boolean {
    return (
      this.db
        .query("UPDATE attachments SET status = ?, pages = ?, text = ?, page_text = ?, text_chars = ?, text_truncated = ?, error = ?, updated_at = ? WHERE id = ?")
        .run(
          patch.status,
          patch.pages,
          patch.text,
          patch.pageText?.length ? JSON.stringify(patch.pageText) : "",
          patch.textChars,
          patch.textTruncated ? 1 : 0,
          patch.error,
          Date.now(),
          id,
        ).changes > 0
    );
  }

  /** One file's page text, as stored. Empty means the upload predates page text or had none. */
  attachmentPageText(id: string): string[] {
    const row = this.db.query("SELECT page_text FROM attachments WHERE id = ?").get(id) as Row | null;
    if (!row || typeof row.page_text !== "string" || !row.page_text) return [];
    try {
      const parsed = JSON.parse(row.page_text) as unknown;
      return Array.isArray(parsed) ? parsed.map((page) => String(page ?? "")) : [];
    } catch {
      return [];
    }
  }

  deleteAttachment(id: string): boolean {
    // bun:sqlite counts the FTS trigger's writes in `changes`, so compare against zero, not one.
    return this.db.query("DELETE FROM attachments WHERE id = ?").run(id).changes > 0;
  }

  countBySha(sha: string): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM attachments WHERE sha256 = ?").get(sha) as Row).n as number;
  }

  countAttachments(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM attachments").get() as Row).n as number;
  }

  /** Distinct blobs, so identical bytes stored once are not counted twice. */
  attachmentBytes(): number {
    return (this.db.query("SELECT COALESCE(SUM(bytes), 0) AS n FROM (SELECT sha256, MAX(bytes) AS bytes FROM attachments GROUP BY sha256)").get() as Row).n as number;
  }

  totalTextChars(): number {
    return (this.db.query("SELECT COALESCE(SUM(text_chars), 0) AS n FROM attachments").get() as Row).n as number;
  }

  searchAttachmentRows(match: string, limit: number): Array<Attachment & { snippetRaw: string; rank: number }> {
    const rows = this.db
      .query(
        "SELECT a.*, snippet(attachment_fts, -1, ?, ?, '…', 12) AS snippet_raw, bm25(attachment_fts, 10.0, 1.0) AS rank FROM attachment_fts JOIN attachments a ON a.seq = attachment_fts.rowid WHERE attachment_fts MATCH ? ORDER BY rank LIMIT ?",
      )
      .all("\u0001", "\u0002", match, limit) as Row[];
    return rows.map((r) => ({ ...toAttachment(r), snippetRaw: (r.snippet_raw as string) ?? "", rank: Number(r.rank) }));
  }

  failInterruptedUploads(): number {
    return this.db.query("UPDATE attachments SET status = 'failed', error = 'upload interrupted by a restart', updated_at = ? WHERE status = 'pending'").run(Date.now()).changes;
  }

  // ── transcript, ledger, checks ─────────────────────────────────────────

  event(taskId: string, runId: string | null, event: VEvent): StoredEvent {
    const ts = Date.now();
    if (event.kind==='thinking') event={kind:'thinking',text:''};
    const res = this.db.query("INSERT INTO events (task_id, run_id, ts, data) VALUES (?, ?, ?, ?)").run(taskId, runId, ts, JSON.stringify(event));
    const stored: StoredEvent = { seq: Number(res.lastInsertRowid), taskId, runId, ts, event };
    bus.emit({ type: "event", taskId, event: stored });
    if (event.kind==='error'||event.kind==='verdict'||(event.kind==='status' && ['done','failed','blocked','cancelled'].includes(event.to))) queueMicrotask(()=>{
      try {
        const row=this.db.query('SELECT conversation_id id FROM conversation_execution WHERE task_id=?').get(taskId) as {id:string}|null;
        if(row) review(this.db,row.id);
      } catch { /* The durable cursor is unchanged. A later stage or catch-up can retry. */ }
    });
    return stored;
  }

  /**
   * The newest rows of one event kind for a task, oldest first.
   *
   * A bounded read, not the transcript: the wake observer asks "what has this request already
   * recorded" once per prompt and must not load a long history to answer it.
   */
  recentEvents(taskId: string, kind: string, limit = 200): StoredEvent[] {
    const rows = this.db
      .query("SELECT * FROM events WHERE task_id = ? AND json_extract(data, '$.kind') = ? ORDER BY seq DESC LIMIT ?")
      .all(taskId, kind, limit) as Row[];
    return rows.reverse().map((r) => ({
      seq: r.seq as number,
      taskId: r.task_id as string,
      runId: (r.run_id as string | null) ?? null,
      ts: r.ts as number,
      event: JSON.parse(r.data as string) as VEvent,
    }));
  }

  events(taskId: string, after = 0): StoredEvent[] {
    return (this.db.query("SELECT * FROM events WHERE task_id = ? AND seq > ? ORDER BY seq").all(taskId, after) as Row[]).map((r) => ({
      seq: r.seq as number,
      taskId: r.task_id as string,
      runId: (r.run_id as string | null) ?? null,
      ts: r.ts as number,
      event: JSON.parse(r.data as string) as VEvent,
    }));
  }

  ledger(row: Omit<LedgerRow, "id" | "ts">): void {
    this.db
      .query("INSERT INTO ledger (ts, task_id, run_id, action, initiator, device, detail) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(Date.now(), row.taskId, row.runId, row.action, row.initiator, row.device, JSON.stringify(row.detail));
  }

  deliveryCreation(taskId:string,path:string): LedgerRow | null {
    const row=this.db.query(`SELECT * FROM ledger WHERE task_id=? AND action='delivery.created'
      AND initiator='engine' AND json_extract(detail,'$.path')=? ORDER BY id DESC LIMIT 1`).get(taskId,path);
    return row ? toLedger(row as Row) : null;
  }

  ledgerRows(taskId?: string, limit = 200): LedgerRow[] {
    const rows = taskId
      ? this.db.query("SELECT * FROM ledger WHERE task_id = ? ORDER BY id DESC LIMIT ?").all(taskId, limit)
      : this.db.query("SELECT * FROM ledger ORDER BY id DESC LIMIT ?").all(limit);
    return (rows as Row[]).map(toLedger);
  }

  /**
   * Rows with one of these actions since a time, newest first. The self-review scan uses this rather
   * than the newest N rows overall, so routine run rows cannot crowd eligible failures out of view.
   */
  ledgerActions(actions: readonly string[], since: number, limit = 2000): LedgerRow[] {
    if (!actions.length) return [];
    const marks = actions.map(() => "?").join(", ");
    const rows = this.db
      .query(`SELECT * FROM ledger WHERE action IN (${marks}) AND ts >= ? ORDER BY id DESC LIMIT ?`)
      .all(...actions, since, limit);
    return (rows as Row[]).map(toLedger);
  }

  addCheck(c: Omit<CheckResult, "id" | "ts">): CheckResult {
    const ts = Date.now();
    const receipt = c.receipt ? JSON.stringify(c.receipt) : null;
    const res = this.db
      .query("INSERT INTO checks (task_id, run_id, check_id, kind, ok, detail, attempt, ts, receipt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.taskId, c.runId, c.checkId, c.kind, c.ok ? 1 : 0, c.detail, c.attempt, ts, receipt);
    return { ...c, id: Number(res.lastInsertRowid), ts };
  }

  checks(taskId: string): CheckResult[] {
    return (this.db.query("SELECT * FROM checks WHERE task_id = ? ORDER BY id").all(taskId) as Row[]).map((r) => ({
      id: r.id as number,
      taskId: r.task_id as string,
      runId: (r.run_id as string | null) ?? null,
      checkId: r.check_id as string,
      kind: r.kind as CheckResult["kind"],
      ok: r.ok === 1,
      detail: r.detail as string,
      attempt: r.attempt as number,
      ts: r.ts as number,
      receipt: r.receipt ? (JSON.parse(r.receipt as string) as CheckResult["receipt"]) : null,
    }));
  }

  // ── devices and pairing ────────────────────────────────────────────────

  addDevice(device: Device, tokenHash: string): void {
    this.db.query("INSERT INTO devices (id, token_hash, data) VALUES (?, ?, ?)").run(device.id, tokenHash, JSON.stringify(device));
  }

  deviceByToken(tokenHash: string): Device | null {
    return parse<Device>(this.db.query("SELECT data FROM devices WHERE token_hash = ?").get(tokenHash) as Row | null);
  }

  devices(): Device[] {
    return (this.db.query("SELECT data FROM devices ORDER BY rowid").all() as Row[]).map((r) => parse<Device>(r)!);
  }

  updateDevice(device: Device): void {
    this.db.query("UPDATE devices SET data = ? WHERE id = ?").run(JSON.stringify(device), device.id);
  }

  addPairCode(codeHash: string, scope: string, expiresAt: number): void {
    this.db.query("INSERT INTO pair_codes (code_hash, scope, expires_at) VALUES (?, ?, ?)").run(codeHash, scope, expiresAt);
  }

  /** Single use: the compare-and-set on `used` means only one device can redeem a code. */
  redeemPairCode(codeHash: string): string | null {
    return this.tx(() => {
      const row = this.db.query("SELECT scope, expires_at FROM pair_codes WHERE code_hash = ? AND used = 0").get(codeHash) as Row | null;
      if (!row || (row.expires_at as number) < Date.now()) return null;
      this.db.query("UPDATE pair_codes SET used = 1 WHERE code_hash = ?").run(codeHash);
      return row.scope as string;
    });
  }

  /**
   * The stored answer for a delivery id, or undefined when this delivery must be handled.
   *
   * A delivery id is the client's word for "this request"; the digest is what the request *was*. The
   * lookup used to return the stored response without asking, so a client that reused an id for a
   * different message — same id, different text, or the same text with snapshot turned on — was handed
   * the old answer and nothing recorded that two different requests had worn one id. A stored row with
   * no digest predates this check and still replays, which is what keeps an older client's retry a
   * retry rather than a 409 about content nobody disagreed on.
   */
  idempotent(id: string, digest?: string | null): unknown | undefined {
    const seen = this.delivery(id, digest);
    return seen.state === "replay" ? seen.response : undefined;
  }

  /**
   * What a delivery id means for this request: new, a replay of itself, or a different message.
   *
   * `idempotent` collapsed "not seen" and "seen, but for another message" into `undefined`, so a client
   * that reused its delivery id with different text fell through to `intake`, created a second task under
   * a new client message id, and then `remember` replaced the stored response — the first message lost its
   * delivery record to the one that displaced it. The three answers are different and the caller must be
   * able to tell them apart. A row written before digests existed has no digest and keeps replaying.
   */
  delivery(id: string, digest?: string | null): DeliveryLookup {
    const row = this.db.query("SELECT response, digest FROM idempotency WHERE id = ?").get(id) as Row | null;
    if (!row) return { state: "new" };
    const stored = row.digest === null || row.digest === undefined ? null : String(row.digest);
    if (stored === null || !digest || stored === digest) return { state: "replay", response: JSON.parse(row.response as string) };
    return { state: "conflict", storedDigest: stored };
  }

  /**
   * Stores the answer for a delivery id, and never lets one message overwrite another's.
   *
   * The write is guarded rather than trusted: a conflict is refused here too, so the replacement this
   * method used to do cannot happen through a path that forgot to look first. A legacy row keeps its
   * response and gains a digest, which is what makes the next retry comparable.
   */
  remember(id: string, response: unknown, digest?: string | null): void {
    const row = this.db.query("SELECT digest FROM idempotency WHERE id = ?").get(id) as Row | null;
    const stored = row && row.digest !== null && row.digest !== undefined ? String(row.digest) : null;
    if (stored !== null && digest && stored !== digest) return;
    this.db
      .query(
        "INSERT INTO idempotency (id, ts, response, digest) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, response = excluded.response, digest = COALESCE(idempotency.digest, excluded.digest)",
      )
      .run(id, Date.now(), JSON.stringify(response ?? null), digest ?? null);
  }

  // ── memory effects ─────────────────────────────────────────────────────

  putMemoryCandidate(candidate: MemoryCandidate): boolean {
    return this.db.query("INSERT OR IGNORE INTO memory_candidates (id, created_at, data) VALUES (?, ?, ?)")
      .run(candidate.id, candidate.createdAt, JSON.stringify(candidate)).changes > 0;
  }

  memoryCandidates(limit = 100): MemoryCandidate[] {
    const rows = this.db.query("SELECT data FROM memory_candidates WHERE data IS NOT NULL ORDER BY created_at DESC, id LIMIT ?").all(limit) as { data: string }[];
    return rows.map(({ data }) => JSON.parse(data) as MemoryCandidate);
  }

  memoryCandidate(id: string): MemoryCandidate | null {
    const row = this.db.query("SELECT data FROM memory_candidates WHERE id = ?").get(id) as { data: string | null } | null;
    return row?.data ? JSON.parse(row.data) as MemoryCandidate : null;
  }

  memoryCandidateDecision(id: string): "accept" | "reject" | null {
    const row = this.db.query("SELECT decision FROM memory_candidates WHERE id = ?").get(id) as { decision: "accept" | "reject" | null } | null;
    return row?.decision ?? null;
  }

  resolveMemoryCandidate(id: string, decision: "accept" | "reject"): void {
    this.db.query("UPDATE memory_candidates SET data = NULL, decision = ? WHERE id = ?").run(decision, id);
  }

  putMemoryEffect(effect: MemoryEffectRow): void {
    this.db
      .query("INSERT OR REPLACE INTO memory_effects (id, kind, root, root_real, target, content, base_hash, source, created_at, attempts, status, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(effect.id, effect.kind, effect.root, effect.rootReal, effect.target, effect.content, effect.baseHash, effect.source, effect.createdAt, effect.attempts, effect.status, effect.error);
  }

  memoryEffect(id: string): MemoryEffectRow | null {
    const row = this.db.query("SELECT * FROM memory_effects WHERE id = ?").get(id) as Row | null;
    return row ? toMemoryEffect(row) : null;
  }

  memoryEffects(status?: "pending" | "skipped", limit = 100): MemoryEffectRow[] {
    const rows = status
      ? (this.db.query("SELECT * FROM memory_effects WHERE status = ? ORDER BY created_at, id LIMIT ?").all(status, limit) as Row[])
      : (this.db.query("SELECT * FROM memory_effects ORDER BY created_at, id LIMIT ?").all(limit) as Row[]);
    return rows.map(toMemoryEffect);
  }

  pendingMemoryEffects(limit = 100): MemoryEffectRow[] {
    return this.memoryEffects("pending", limit);
  }

  /** Pending journal size, used to bound the queue and to report replay backlog. */
  memoryEffectBacklog(): { count: number; bytes: number } {
    const row = this.db
      .query("SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS bytes FROM memory_effects WHERE status = 'pending'")
      .get() as Row;
    return { count: row.count as number, bytes: row.bytes as number };
  }

  /** Removal is the completion marker; replay recognises an already-materialized effect first. */
  finishMemoryEffect(id: string): void {
    this.db.query("DELETE FROM memory_effects WHERE id = ?").run(id);
  }

  /** A skipped row keeps its reason for inspection but no longer stores the text that was not written. */
  skipMemoryEffect(id: string, error: string): void {
    this.db.query("UPDATE memory_effects SET status = 'skipped', content = '', error = ? WHERE id = ?").run(error, id);
  }

  /** Newest skipped rows first, so a kept or dropped write can be inspected without SQL. */
  recentSkippedMemoryEffects(limit = 10): MemoryEffectRow[] {
    const rows = this.db.query("SELECT * FROM memory_effects WHERE status = 'skipped' ORDER BY created_at DESC, id DESC LIMIT ?").all(limit) as Row[];
    return rows.map(toMemoryEffect);
  }

  /** Bound the skipped history and drop any text it still carries; it is an audit trail. */
  pruneSkippedMemoryEffects(keep = 1000): void {
    this.db.exec("UPDATE memory_effects SET content = '' WHERE status = 'skipped' AND content <> ''");
    this.db
      .query("DELETE FROM memory_effects WHERE status = 'skipped' AND id NOT IN (SELECT id FROM memory_effects WHERE status = 'skipped' ORDER BY created_at DESC, id DESC LIMIT ?)")
      .run(keep);
  }

  failMemoryEffect(id: string, error: string): void {
    this.db.query("UPDATE memory_effects SET attempts = attempts + 1, error = ? WHERE id = ?").run(error, id);
  }

  // ── templates ──────────────────────────────────────────────────────────

  putTemplate(t: TemplateRow): void {
    this.db
      .query("INSERT INTO templates (role, version, status, data) VALUES ($role, $version, $status, $data) ON CONFLICT(role, version) DO UPDATE SET status = $status, data = $data")
      .run({ role: t.role, version: t.version, status: t.status, data: JSON.stringify(t) });
  }

  templates(role?: string): TemplateRow[] {
    const rows = role
      ? this.db.query("SELECT data FROM templates WHERE role = ? ORDER BY version").all(role)
      : this.db.query("SELECT data FROM templates ORDER BY role, version").all();
    return (rows as Row[]).map((r) => parse<TemplateRow>(r)!);
  }

  // ── long-term memory: derived chunks and FTS5 index ─────────────────────

  /** Rebuild the whole index in one transaction. The note files remain the source of truth. */
  replaceMemoryChunks(chunks: MemoryChunk[]): number {
    return this.tx(() => {
      this.db.exec("DELETE FROM memory_fts; DELETE FROM memory_chunks;");
      const insert = this.db.query(
        "INSERT INTO memory_chunks (id, note_key, subject, source, updated, ord, text, terms, chars, hash) VALUES ($id, $note, $subject, $source, $updated, $ord, $text, $terms, $chars, $hash)",
      );
      const fts = this.db.query("INSERT INTO memory_fts (chunk_id, terms) VALUES (?, ?)");
      for (const c of chunks) {
        insert.run({
          id: c.id,
          note: c.noteKey,
          subject: c.subject,
          source: c.source,
          updated: c.updated,
          ord: c.ord,
          text: c.text,
          terms: c.terms,
          chars: c.chars,
          hash: c.hash,
        });
        fts.run(c.id, c.terms);
      }
      return chunks.length;
    });
  }

  /** BM25 candidates. `score` is flipped to a positive number: higher is better. */
  searchMemoryChunks(query: string, limit = 48): { id: string; score: number }[] {
    if (!query.trim()) return [];
    const rows = this.db
      .query("SELECT chunk_id, bm25(memory_fts) AS score FROM memory_fts WHERE terms MATCH ? ORDER BY score LIMIT ?")
      .all(query, limit) as Row[];
    return rows.map((r) => ({ id: r.chunk_id as string, score: -(r.score as number) }));
  }

  /** Chunks in the same order as `ids`, skipping missing rows. */
  memoryChunks(ids: string[]): MemoryChunk[] {
    if (!ids.length) return [];
    const marks = ids.map(() => "?").join(",");
    const rows = this.db.query(`SELECT * FROM memory_chunks WHERE id IN (${marks})`).all(...ids) as Row[];
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    return ids.flatMap((id) => {
      const r = byId.get(id);
      if (!r) return [];
      return [
        {
          id: r.id as string,
          noteKey: r.note_key as string,
          subject: r.subject as string,
          source: r.source as string,
          updated: r.updated as string,
          ord: r.ord as number,
          text: r.text as string,
          terms: r.terms as string,
          chars: r.chars as number,
          hash: r.hash as string,
        },
      ];
    });
  }

  memoryChunkCount(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM memory_chunks").get() as Row).n as number;
  }

  memoryFtsCount(): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM memory_fts").get() as Row).n as number;
  }
}

function toInbox(r: Row): InboxEvent {
  return {
    id: r.id as number,
    taskId: r.task_id as string,
    kind: r.kind as InboxKind,
    payload: JSON.parse(r.payload as string) as Record<string, unknown>,
    dedupe: (r.dedupe as string | null) ?? null,
    status: r.status as InboxEvent["status"],
    createdAt: r.created_at as number,
    traceId: (r.trace_id as string | null) ?? null,
  };
}

function toMemoryEffect(r: Row): MemoryEffectRow {
  return {
    id: r.id as string,
    kind: r.kind as "append" | "write",
    root: (r.root as string | null) ?? "",
    rootReal: (r.root_real as string | null) ?? null,
    target: r.target as string,
    content: r.content as string,
    baseHash: (r.base_hash as string | null) ?? null,
    source: (r.source as string | null) ?? null,
    createdAt: r.created_at as number,
    attempts: r.attempts as number,
    status: r.status as "pending" | "skipped",
    error: (r.error as string | null) ?? null,
  };
}

function toAlarm(r: Row): Alarm {
  return {
    id: Number(r.id),
    title: String(r.title),
    goal: String(r.goal),
    cadence: r.cadence as Alarm["cadence"],
    atMinute: Number(r.at_minute),
    weekday: r.weekday === null ? null : Number(r.weekday),
    status: r.status as Alarm["status"],
    route: r.route as Alarm["route"],
    effort: r.effort as Alarm["effort"],
    nextAt: Number(r.next_at),
    lastRunAt: r.last_run_at === null ? null : Number(r.last_run_at),
    lastTaskId: r.last_task_id === null ? null : String(r.last_task_id),
    lastNote: r.last_note === null ? null : String(r.last_note),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

function toWatch(r: Row): Watch {
  return {
    id: r.id as number,
    goal: r.goal as string,
    cadence: r.cadence as WatchCadence,
    atMinute: r.at_minute as number,
    weekday: r.weekday === null ? null : (r.weekday as number),
    status: r.status as Watch["status"],
    delivery: r.delivery === "telegram" ? "telegram" : "none",
    nextAt: r.next_at as number,
    lastRunAt: r.last_run_at === null ? null : (r.last_run_at as number),
    lastTaskId: r.last_task_id === null ? null : (r.last_task_id as string),
    lastNote: r.last_note === null ? null : (r.last_note as string),
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

function toWatchDelivery(r: Row): WatchDeliveryRow {
  return {
    id: r.id as number,
    watchId: r.watch_id as number,
    taskId: r.task_id as string,
    chatId: r.chat_id as string,
    text: r.text as string,
    status: r.status as WatchDeliveryRow["status"],
    attempts: r.attempts as number,
    nextAt: r.next_at as number,
    lastError: r.last_error === null ? null : (r.last_error as string),
    createdAt: r.created_at as number,
    sentAt: r.sent_at === null ? null : (r.sent_at as number),
  };
}

function toTimer(r: Row): TimerRow {
  return {
    id: r.id as number,
    taskId: (r.task_id as string | null) ?? null,
    kind: r.kind as TimerRow["kind"],
    dueAt: r.due_at as number,
    everyMinutes: (r.every_minutes as number | null) ?? null,
    payload: JSON.parse(r.payload as string) as Record<string, unknown>,
    status: r.status as TimerRow["status"],
  };
}

let current: Store | null = null;

/** The process-wide store. Tests call `useStore(new Store(":memory:"))`. */
export function db(): Store {
  current ??= new Store();
  return current;
}

export function useStore(store: Store): Store {
  current = store;
  return store;
}

/** Checkpoints and closes the process-wide store; the next db() call opens a fresh one. */
export function closeDb(): void {
  if (!current) return;
  const store = current;
  current = null;
  store.close();
}
