import { db } from "../store";
import type { SavedSource, Task } from "../types";
import { conversationScope, ownerId, personalScope, projectScope } from "../recent-topic";
import { noteScope } from './note-scope';
import { longNote, longNotes } from "../wake/memory";
import type { LongNote } from "../wake/memory";
import { listPages } from "../wiki";
import type { WikiPage } from "../wiki";
import {
  addKnowledgeEvidence,
  ensureKnowledgeEdge,
  ensureKnowledgeNode,
  invalidateKnowledgeSource,
  knowledgeGraphAvailable,
  forgottenEntity, forgottenRelation,
} from "./graph";

/**
 * The production material → graph pass.
 *
 * It reads only fields a material already carries: a page's title and citations, a saved source's
 * title and provenance task, a note's subject and library source. A relation is never inferred from
 * sentence similarity or from the answer, and every object is named by the material's own words.
 *
 * Two entry modes:
 * - `ingestKnowledgeGraph()` is the full startup/manual backfill over every material.
 * - `ingestKnowledgeGraph({ source: { kind, id } })` updates only the changed material and the
 *   dependants whose target identity changed. A deferred note write is put on a small dirty queue
 *   and drained after its file exists.
 */

export interface IngestKnowledgeSource {
  kind: "source" | "note" | "wiki" | "task";
  id: string;
}

export interface IngestKnowledgeGraphOptions {
  now?: number;
  /** Incremental mode. Omit for the full startup/manual pass. */
  source?: IngestKnowledgeSource;
}

export interface IngestKnowledgeGraphReport {
  nodes: number;
  edges: number;
  evidence: number;
}

type EvidenceKind = "task" | "source" | "note" | "wiki";

interface EvidenceRef {
  kind: EvidenceKind;
  id: string;
  version?: string;
}

interface Writer {
  now: number;
  nodeIds: Set<string>;
  edgeIds: Set<string>;
  evidenceIds: Set<string>;
}

function taskScope(task: Pick<Task, "id" | "rootId" | "status" | "meta">): string | null {
  if (task.status === "cancelled" || task.meta.mergedInto) return null;
  const root = task.rootId && task.rootId !== task.id ? task.rootId : task.id;
  const project = (db().task(root)?.meta.project ?? "").trim();
  return project ? projectScope(project) : conversationScope(root);
}

function sourceScope(source: SavedSource): string | null {
  const taskId = source.rootId ?? source.taskId;
  if (!taskId) return personalScope(ownerId());
  const task = db().task(taskId);
  return task ? taskScope(task) : null;
}

function bare(kind: EvidenceKind, id: string): string {
  const prefix = `${kind}:`;
  return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

/** Retire only what this source actually supports; an empty source is not a reason to bump the epoch. */
function retire(kind: EvidenceKind, id: string, reason: string, now: number): void {
  const source = bare(kind, id);
  const row = db().db.query(
    "SELECT COUNT(*) AS n FROM kag_evidence WHERE source_kind = ? AND source_id = ? AND status = 'active'",
  ).get(kind, source) as { n: number };
  if (row.n > 0) invalidateKnowledgeSource({ sourceKind: kind, sourceId: id, reason }, { now });
}

/**
 * A material version is a permission boundary for its evidence: an old version row would keep the
 * node unsupported even after the new one is added. Retire the previous version before the new one
 * is written, and do nothing when it is already current.
 */
function retireStale(kind: EvidenceKind, id: string, version: string, now: number): void {
  const source = bare(kind, id);
  const stale = db().db.query(
    "SELECT 1 AS found FROM kag_evidence WHERE source_kind = ? AND source_id = ? AND source_version <> ? AND status = 'active' LIMIT 1",
  ).get(kind, source, version) as { found?: number } | null;
  if (stale?.found) invalidateKnowledgeSource({ sourceKind: kind, sourceId: id, reason: "ingest.version" }, { now });
}

function nodeIdsFor(kind: EvidenceKind, id: string): Set<string> {
  const rows = db().db.query(
    "SELECT DISTINCT node_id FROM kag_evidence WHERE source_kind = ? AND source_id = ? AND node_id IS NOT NULL",
  ).all(kind, bare(kind, id)) as { node_id: string }[];
  return new Set(rows.map((row) => row.node_id));
}

function writer(now: number): Writer {
  return { now, nodeIds: new Set(), edgeIds: new Set(), evidenceIds: new Set() };
}

function report(value: Writer): IngestKnowledgeGraphReport {
  return { nodes: value.nodeIds.size, edges: value.edgeIds.size, evidence: value.evidenceIds.size };
}

function attest(value: Writer, target: { nodeId?: string; edgeId?: string }, ref: EvidenceRef): void {
  const row = addKnowledgeEvidence({ ...target, sourceKind: ref.kind, sourceId: ref.id, sourceVersion: ref.version }, { now: value.now });
  value.evidenceIds.add(row.id);
}

function entity(value: Writer, label: string, scope: string, ref: EvidenceRef): string | null {
  const clean = label.trim().slice(0, 160);
  if (!clean || forgottenEntity(clean, scope)) return null;
  const node = ensureKnowledgeNode({ label: clean, kind: "entity", access: { scope }, status: "active", verification: "confirmed" }, { now: value.now });
  value.nodeIds.add(node.id);
  attest(value, { nodeId: node.id }, ref);
  return node.id;
}

function relate(value: Writer, fromId: string, toId: string, relation: string, scope: string, ref: EvidenceRef): void {
  if (fromId === toId || forgottenRelation(scope, fromId, relation, toId)) return;
  const edge = ensureKnowledgeEdge({
    fromId,
    toId,
    relation,
    access: { scope },
    status: "active",
    verification: "confirmed",
  }, { now: value.now });
  value.edgeIds.add(edge.id);
  attest(value, { edgeId: edge.id }, ref);
}

function taskEntity(value: Writer, id: string | null | undefined): { id: string; scope: string } | null {
  const task = id ? db().task(id) : null;
  if (!task || !task.title) return null;
  const scope = taskScope(task);
  if (!scope) return null;
  const nodeId = entity(value, task.title, scope, { kind: "task", id: task.id, version: String(task.updatedAt || 1) });
  return nodeId ? { id: nodeId, scope } : null;
}

function sourceEntity(value: Writer, source: SavedSource | null): { id: string; scope: string } | null {
  if (!source || source.articleMemory?.status === "disabled") return null;
  const scope = sourceScope(source);
  if (!scope) return null;
  const nodeId = entity(value, source.title ?? source.url, scope, { kind: "source", id: source.id, version: String(source.updatedAt) });
  return nodeId ? { id: nodeId, scope } : null;
}

function buildSource(value: Writer, source: SavedSource): string | null {
  if (source.articleMemory?.status === "disabled") {
    retire("source", source.id, "ingest.source.disabled", value.now);
    return null;
  }
  retireStale("source", source.id, String(source.updatedAt), value.now);
  const node = sourceEntity(value, source);
  if (!node) {
    retire("source", source.id, "ingest.source.unreadable", value.now);
    return null;
  }
  const provenance = taskEntity(value, source.rootId ?? source.taskId);
  if (provenance) relate(value, node.id, provenance.id, "recorded-from", node.scope, { kind: "source", id: source.id, version: String(source.updatedAt) });
  return node.id;
}

function buildNote(value: Writer, note: LongNote): boolean {
  if (!note.recall || note.deleted) {
    retire("note", note.id, "ingest.note.withdrawn", value.now);
    return true;
  }
  retireStale("note", note.id, String(note.version), value.now);
  const node = entity(value, note.subject || note.key, noteScope(note), { kind: "note", id: note.id, version: String(note.version) });
  if (!node) return true;
  const libraryId = /^library:(.+)$/u.exec(note.sourceRef ?? "")?.[1];
  if (!libraryId) return true;
  const saved = db().savedSource(libraryId);
  const target = sourceEntity(value, saved);
  if (target) relate(value, node, target.id, "recorded-from", noteScope(note), { kind: "note", id: note.id, version: String(note.version) });
  return true;
}

function buildPage(value: Writer, page: WikiPage): void {
  if (page.partial) {
    retire("wiki", page.id, "ingest.page.partial", value.now);
    return;
  }
  retireStale("wiki", page.id, String(page.version), value.now);
  const pageRef: EvidenceRef = { kind: "wiki", id: page.id, version: String(page.version) };
  const citations: { nodeId: string; relation: string }[] = [];
  for (const source of page.sources) {
    if (source.kind === "task") {
      const target = taskEntity(value, source.id);
      if (target) citations.push({ nodeId: target.id, relation: "summarizes" });
    } else if (source.kind === "source") {
      const target = sourceEntity(value, db().savedSource(source.id));
      if (target) citations.push({ nodeId: target.id, relation: "cites" });
    }
    // A message, concept or person citation has no material title of its own. Naming one from the
    // page body would invent a subject, so it is left out of this derivation.
  }
  if (!citations.length) {
    retire("wiki", page.id, "ingest.page.no-citation", value.now);
    return;
  }
  const pageNode = entity(value, page.title, page.scope, pageRef);
  if (!pageNode) return;
  for (const citation of citations) relate(value, pageNode, citation.nodeId, citation.relation, page.scope, pageRef);
}

/**
 * A changed source normally needs only its own title/provenance update. When the title or scope
 * gives it a different node id, the pages and notes that point at the old entity are rebuilt too.
 * A text-only source edit leaves those pointers intact and does not scan them.
 */
function buildSourceChange(value: Writer, id: string): boolean {
  const previous = nodeIdsFor("source", id);
  const source = db().savedSource(id);
  if (!source) {
    retire("source", id, "ingest.source.removed", value.now);
    return true;
  }
  const node = buildSource(value, source);
  // A brand-new source has no dependants yet; the first page/note that cites it builds its own
  // pointer on write. Only an identity change of an existing source needs a dependent scan.
  if (!node || previous.size === 0 || previous.has(node)) return true;
  for (const page of listPages()) if (page.sources.some((entry) => entry.kind === "source" && entry.id === id)) buildPage(value, page);
  for (const note of longNotes()) if (/^library:(.+)$/u.exec(note.sourceRef ?? "")?.[1] === id) buildNote(value, note);
  return true;
}

function buildNoteChange(value: Writer, id: string): boolean {
  const note = longNote(id);
  if (!note) {
    // A note that used to exist but no longer has a file was deleted or withdrawn. Retire its old
    // graph instead of retrying forever. A genuinely new note that has not materialized yet stays
    // queued for the post-effect drain.
    const known = db().db.query("SELECT 1 AS found FROM kag_evidence WHERE source_kind = 'note' AND source_id = ? LIMIT 1").get(id) as { found?: number } | null;
    if (known?.found) {
      retire("note", id, "ingest.note.removed", value.now);
      return true;
    }
    return false;
  }
  return buildNote(value, note);
}

function buildPageChange(value: Writer, id: string): boolean {
  const page = listPages().find((entry) => entry.id === id);
  if (!page) {
    retire("wiki", id, "ingest.page.removed", value.now);
    return true;
  }
  buildPage(value, page);
  return true;
}

function buildTaskChange(value: Writer, id: string): boolean {
  const task = db().task(id);
  if (!task) return true;
  const previous = nodeIdsFor("task", id);
  const node = taskEntity(value, id);
  if (!node || previous.has(node.id)) return true;
  // A task title is the target of saved sources and project pages; rebuild only those pointers.
  for (const source of db().savedSources()) if ((source.rootId ?? source.taskId) === id) buildSource(value, source);
  for (const page of listPages()) if (page.sources.some((entry) => entry.kind === "task" && entry.id === id)) buildPage(value, page);
  return true;
}

function applyChange(value: Writer, change: IngestKnowledgeSource): boolean {
  switch (change.kind) {
    case "source": return buildSourceChange(value, change.id);
    case "note": return buildNoteChange(value, change.id);
    case "wiki": return buildPageChange(value, change.id);
    case "task": return buildTaskChange(value, change.id);
  }
}

const DIRTY_SCHEMA = `CREATE TABLE IF NOT EXISTS kag_ingest_dirty (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
)`;

function ensureDirty(): void {
  db().db.exec(DIRTY_SCHEMA);
}

export function markKnowledgeDirty(changes: IngestKnowledgeSource | IngestKnowledgeSource[], now = Date.now()): void {
  ensureDirty();
  const list = Array.isArray(changes) ? changes : [changes];
  for (const change of list) {
    db().db.query("INSERT OR REPLACE INTO kag_ingest_dirty (kind, id, queued_at) VALUES (?, ?, ?)").run(change.kind, change.id, now);
  }
}

function drainDirty(value: Writer): void {
  ensureDirty();
  const rows = db().db.query("SELECT kind, id FROM kag_ingest_dirty ORDER BY queued_at, kind, id LIMIT 500").all() as { kind: EvidenceKind; id: string }[];
  for (const row of rows) {
    if (!applyChange(value, { kind: row.kind, id: row.id })) continue;
    db().db.query("DELETE FROM kag_ingest_dirty WHERE kind = ? AND id = ?").run(row.kind, row.id);
  }
}

/** Drain deferred changes whose materials now exist. Safe to call after a memory-effect replay. */
export function flushKnowledgeDirty(options: { now?: number } = {}): IngestKnowledgeGraphReport {
  if (!knowledgeGraphAvailable()) return { nodes: 0, edges: 0, evidence: 0 };
  const value = writer(options.now ?? Date.now());
  drainDirty(value);
  return report(value);
}

function fullPass(now: number): IngestKnowledgeGraphReport {
  const value = writer(now);
  for (const source of db().savedSources()) buildSource(value, source);
  for (const note of longNotes()) buildNote(value, note);
  for (const page of listPages()) buildPage(value, page);
  drainDirty(value);
  return report(value);
}

export function ingestKnowledgeGraph(options: IngestKnowledgeGraphOptions = {}): IngestKnowledgeGraphReport {
  if (!knowledgeGraphAvailable()) throw new Error("the graph tables are not available in this store");
  ensureDirty();
  const now = options.now ?? Date.now();
  if (!options.source) return fullPass(now);
  const value = writer(now);
  if (!applyChange(value, options.source)) markKnowledgeDirty(options.source, now);
  drainDirty(value);
  return report(value);
}
