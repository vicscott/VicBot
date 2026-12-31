import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ARTICLE_DIR, SESSION_DIR, SNAPSHOT_DIR } from "../config";
import { db } from "../store";
import { ensureMemoryIndex, longNotes, memoryDir, rebuildManifest, safe } from "../wake/memory";
import { invalidateKnowledgeSource, purgeKnowledge } from "../knowledge/graph";
import { deleteWikiPage, listPages, revisionOrigin, wikiDir, type WikiPage } from "../wiki";
import { refreshTopic } from "../recent-topic";
import { invalidateSessionsForForget } from "./read-ledger";
import { forgetEvidenceChecklistSource, forgetEvidenceChecklistTasks } from "../continuity/evidence-ledger";
import { dropDerivedCaches } from "./rebuild";
import { addTombstone, ensureForgetSchema, noteFingerprint, noteIdentity } from "./tombstones";
import { memoryObjectId, revokeMemoryObject } from "../memory/core";
import { forgetLongNote } from "../wake/long-note-sqlite";

/**
 * Permanent forget: the one operation that removes rather than hides.
 *
 * Three boundaries are explicit.
 *
 * 1. The caller names one target. Its derived graph objects, wiki pages, sessions and caches are
 *    resolved from recorded provenance; unrelated records are not swept up by a text search.
 * 2. A preview produces a digest of exactly what would be removed. Execution requires that digest
 *    and an explicit confirmation, so a scope that changed between looking and confirming is refused.
 * 3. Only local, host-controlled copies are removed. Copies already sent to a model provider, a
 *    messaging platform, a backup or another device are reported as outside this host's reach.
 */

export type ForgetTargetKind = "note" | "knowledge-node" | "knowledge-edge" | "source" | "wiki" | "conversation";

export interface ForgetTarget {
  kind: ForgetTargetKind;
  id: string;
}

export interface ForgetActor {
  device: string;
  scope: string;
}

export interface ForgetKnowledgeItem {
  object: "node" | "edge";
  id: string;
  label: string;
  version: number;
}

export interface ForgetWikiItem {
  id: string;
  title: string;
  version: number;
  edited: boolean;
}

export interface ForgetSessionItem {
  id: string;
  taskId: string;
  harness: string;
}

export interface ForgetPlan {
  target: ForgetTarget;
  at: number;
  digest: string;
  irreversible: true;
  notes: { id: string; key: string; subject: string; version: number }[];
  knowledge: ForgetKnowledgeItem[];
  /** Objects that lose the target source but remain supported by another source. */
  invalidated: ForgetKnowledgeItem[];
  wiki: ForgetWikiItem[];
  sessions: ForgetSessionItem[];
  proposalIds: string[];
  tasks: string[];
  files: string[];
  legacyConcepts: number;
  caches: { answerSnapshots: number; answerSelections: number; memoryBriefs: number };
  external: string[];
}

export interface ForgetRequest {
  target: ForgetTarget;
  /** The digest from the preview the person actually read. */
  digest: string;
  confirm: boolean;
}

export interface ForgetReport {
  plan: ForgetPlan;
  removed: {
    notes: number;
    knowledge: number;
    knowledgeInvalidated: number;
    wiki: number;
    sessions: number;
    nativeSessions: number;
    tasks: number;
    files: number;
    legacyConcepts: number;
  };
  caches: { answerSnapshots: number; answerSelections: number; memoryBriefs: number };
  errors: string[];
  external: string[];
}

export const EXTERNAL_BOUNDARIES: string[] = [
  "Prompts, tool results and answers already sent to a model provider may remain in that provider's abuse, billing or retention logs; this host cannot delete them.",
  "Messages already delivered through Telegram, WeChat, WeCom, Feishu or email remain with those services and their recipients.",
  "Backups, exports, cloud sync, volume or filesystem snapshots, and copies of VICBOT_HOME on another device are not reached by this operation.",
  "A harness or plugin that keeps its own provider-side conversation history is outside this host's storage.",
  "The original paper, webpage or file saved outside VICBOT_HOME is not deleted; only the host-controlled copy is.",
];

const ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,200}$/u;

function assertId(id: string): string {
  if (!ID.test(id)) throw new Error("invalid forget target id");
  return id;
}

function mustTarget(input: ForgetTarget): ForgetTarget {
  if (!input || typeof input.kind !== "string" || typeof input.id !== "string") throw new Error("a forget target needs a kind and an id");
  return { kind: input.kind, id: assertId(input.id) };
}

interface NodeRow {
  id: string;
  label: string;
  norm: string;
  status: string;
  scope: string;
  version: number;
  source_refs: string;
  derived_from: string;
}

interface EdgeRow {
  id: string;
  from_id: string;
  to_id: string;
  relation: string;
  status: string;
  version: number;
  source_refs: string;
  derived_from: string;
}

interface EvidenceRow {
  node_id: string | null;
  edge_id: string | null;
  source_kind: string;
  source_id: string;
  status: string;
}

function parseRefs(raw: string): { kind: string; id: string }[] {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return value
      .filter((entry): entry is { kind: string; id: string } => !!entry && typeof entry === "object" && typeof (entry as { kind?: unknown }).kind === "string" && typeof (entry as { id?: unknown }).id === "string")
      .map((entry) => ({ kind: entry.kind, id: entry.id }));
  } catch {
    return [];
  }
}

function sameRef(a: { kind: string; id: string }, b: { kind: string; id: string }): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function graphRows(): { nodes: NodeRow[]; edges: EdgeRow[]; evidence: EvidenceRow[] } {
  try {
    return {
      nodes: db().db.query("SELECT id, label, norm, status, scope, version, source_refs, derived_from FROM kag_node").all() as NodeRow[],
      edges: db().db.query("SELECT id, from_id, to_id, relation, status, version, source_refs, derived_from FROM kag_edge").all() as EdgeRow[],
      evidence: db().db.query("SELECT node_id, edge_id, source_kind, source_id, status FROM kag_evidence").all() as EvidenceRow[],
    };
  } catch {
    return { nodes: [], edges: [], evidence: [] };
  }
}

function conversationTasks(rootId: string): string[] {
  const root = db().task(rootId);
  if (!root) throw new Error("no such conversation");
  if (root.id !== root.rootId) throw new Error("forget the conversation root, not one of its child tasks");
  const ids = (db().db.query("SELECT id FROM tasks WHERE root_id = ? OR id = ? ORDER BY id").all(rootId, rootId) as {id: string}[]).map(row => row.id);
  return [...new Set(ids)];
}

function notesForConversation(taskIds: ReadonlySet<string>): ReturnType<typeof longNotes> {
  // `note.source` is the task that committed the note. `sourceRef` points at a message, URL or label
  // and is not a task id; matching it by substring would let "t1" capture "t10".
  return longNotes().filter((note) => taskIds.has(note.source));
}

function noteItem(note: ReturnType<typeof longNotes>[number]): ForgetPlan["notes"][number] {
  return { id: note.id, key: note.key, subject: note.subject, version: note.version };
}

function wikiPagesFor(sourceRefs: readonly { kind: string; id: string }[], target?: ForgetTarget): WikiPage[] {
  if (target?.kind === "wiki") {
    const page = listPages().find((item) => item.id === target.id);
    return page ? [page] : [];
  }
  const out: WikiPage[] = [];
  for (const page of listPages()) {
    if (page.sources.some((source) => sourceRefs.some((ref) => sameRef(ref, source)))) out.push(page);
  }
  return out;
}

function derivedGraph(refs: readonly { kind: string; id: string }[], target?: ForgetTarget): { purge: ForgetKnowledgeItem[]; invalidate: ForgetKnowledgeItem[] } {
  if (target?.kind === "knowledge-node" || target?.kind === "knowledge-edge") {
    const { nodes, edges } = graphRows();
    const wanted = target.kind === "knowledge-node" ? nodes.find((node) => node.id === target.id) : edges.find((edge) => edge.id === target.id);
    if (!wanted) throw new Error("no such knowledge object");
    const purge: ForgetKnowledgeItem[] = [{ object: target.kind === "knowledge-node" ? "node" : "edge", id: wanted.id, label: "label" in wanted ? wanted.label : wanted.relation, version: wanted.version }];
    if (target.kind === "knowledge-node") {
      for (const edge of edges) {
        if (edge.from_id === target.id || edge.to_id === target.id) purge.push({ object: "edge", id: edge.id, label: edge.relation, version: edge.version });
      }
    }
    return { purge, invalidate: [] };
  }
  if (!refs.length) return { purge: [], invalidate: [] };
  const { nodes, edges, evidence } = graphRows();
  const active = (row: EvidenceRow): boolean => row.status === "active";
  const otherEvidence = (object: { node?: string; edge?: string }, ignored: readonly { kind: string; id: string }[]): number =>
    evidence.filter((row) =>
      active(row) &&
      ((object.node && row.node_id === object.node) || (object.edge && row.edge_id === object.edge)) &&
      !ignored.some((ref) => ref.kind === row.source_kind && ref.id === row.source_id),
    ).length;
  const otherRefs = (raw: string): number => parseRefs(raw).filter((ref) => !refs.some((ignored) => sameRef(ignored, ref))).length;
  const isTarget = (row: NodeRow | EdgeRow): boolean =>
    parseRefs(row.source_refs).some((ref) => refs.some((wanted) => sameRef(wanted, ref))) ||
    evidence.some((item) => ((("label" in row && item.node_id === row.id) || ("relation" in row && item.edge_id === row.id))) && refs.some((wanted) => wanted.kind === item.source_kind && wanted.id === item.source_id));
  const purge: ForgetKnowledgeItem[] = [];
  const invalidate: ForgetKnowledgeItem[] = [];
  for (const node of nodes) {
    if (!isTarget(node)) continue;
    const item: ForgetKnowledgeItem = { object: "node", id: node.id, label: node.label, version: node.version };
    if (otherEvidence({ node: node.id }, refs) === 0 && otherRefs(node.source_refs) === 0) purge.push(item);
    else invalidate.push(item);
  }
  for (const edge of edges) {
    if (!isTarget(edge)) continue;
    const item: ForgetKnowledgeItem = { object: "edge", id: edge.id, label: edge.relation, version: edge.version };
    if (otherEvidence({ edge: edge.id }, refs) === 0 && otherRefs(edge.source_refs) === 0) purge.push(item);
    else invalidate.push(item);
  }
  return { purge, invalidate };
}

interface SessionRow {
  data: string;
}

function sessionsFor(refs: ReadonlySet<string>, taskIds: ReadonlySet<string>, uncertainKinds: ReadonlySet<string> = new Set()): ForgetSessionItem[] {
  let rows: SessionRow[] = [];
  try {
    rows = db().db.query("SELECT data FROM sessions").all() as SessionRow[];
  } catch {
    return [];
  }
  const out: ForgetSessionItem[] = [];
  for (const row of rows) {
    try {
      const session = JSON.parse(row.data) as { id: string; taskId: string; harness: string; reads?: { kind: string; id: string }[] };
      const readMatch = (session.reads ?? []).some((read) => read.kind === "memory-epoch" || refs.has(`${read.kind}:${read.id}`) || uncertainKinds.has(read.kind));
      if (readMatch || taskIds.has(session.taskId)) out.push({ id: session.id, taskId: session.taskId, harness: session.harness });
    } catch {}
  }
  return out;
}

function sourceGraphRefs(target: ForgetTarget, taskIds: ReadonlySet<string>): { kind: string; id: string }[] {
  if (target.kind === "note") return [{ kind: "note", id: target.id }];
  if (target.kind === "source") return [{ kind: "source", id: target.id }];
  if (target.kind === "conversation") {
    const messages = db().db.query("SELECT id FROM thread WHERE task_id = ?");
    return [...taskIds].flatMap(id => [{ kind: "task", id },
      ...(messages.all(id) as {id: number}[]).map(row => ({kind: "message", id: String(row.id)}))]);
  }
  if (target.kind === "knowledge-node") return [{ kind: "concept", id: target.id }];
  return [];
}

function notePaths(id: string): string[] {
  return [join(memoryDir(), "long", "notes", `${id}.md`), join(memoryDir(), "long", "history", `${id}.md`)];
}

function conversationPaths(taskIds: readonly string[]): string[] {
  const paths: string[] = [];
  for (const id of taskIds) {
    paths.push(join(memoryDir(), "short", safe(id)));
    paths.push(join(memoryDir(), "conversations", `${safe(id)}.json`));
    paths.push(join(SNAPSHOT_DIR, id));
  }
  try {
    const archive = join(memoryDir(), "archive");
    if (existsSync(archive)) {
      for (const entry of readdirSync(archive)) {
        if (taskIds.some((id) => entry.startsWith(`short-${safe(id)}-`))) paths.push(join(archive, entry));
      }
    }
  } catch {}
  return paths;
}

function legacyConceptsFor(refs: readonly { kind: string; id: string }[], taskIds: ReadonlySet<string>): { nodes: { id: string; label: string; norm: string }[]; mentions: number } {
  if (!refs.length && !taskIds.size) return { nodes: [], mentions: 0 };
  const mapping: Record<string, string> = { note: "note", task: "task", source: "library" };
  const wanted = refs.flatMap((ref) => {
    const source = mapping[ref.kind];
    return source ? [{ source, ref: ref.id }] : [];
  });
  try {
    let mentions = 0;
    const affected = new Set<string>();
    for (const entry of wanted) {
      const rows = db().db.query("SELECT DISTINCT node_id FROM kg_mention WHERE source = ? AND ref = ?").all(entry.source, entry.ref) as { node_id: string }[];
      for (const row of rows) affected.add(row.node_id);
      mentions += db().db.query("DELETE FROM kg_mention WHERE source = ? AND ref = ?").run(entry.source, entry.ref).changes;
    }
    if (taskIds.size) {
      const marks = [...taskIds].map(() => "?").join(",");
      const rows = db().db.query(`SELECT DISTINCT node_id FROM kg_mention WHERE source = 'task' AND ref IN (${marks})`).all(...taskIds) as { node_id: string }[];
      for (const row of rows) affected.add(row.node_id);
      mentions += db().db.query(`DELETE FROM kg_mention WHERE source = 'task' AND ref IN (${marks})`).run(...taskIds).changes;
    }
    if (!affected.size) return { nodes: [], mentions };
    const marks = [...affected].map(() => "?").join(",");
    const orphans = db()
      .db.query(`SELECT id, label, norm FROM kg_node WHERE confirmed = 0 AND id IN (${marks}) AND id NOT IN (SELECT DISTINCT node_id FROM kg_mention)`)
      .all(...affected) as { id: string; label: string; norm: string }[];
    return { nodes: orphans, mentions };
  } catch {
    return { nodes: [], mentions: 0 };
  }
}

function countLegacyConcepts(refs: readonly { kind: string; id: string }[], taskIds: ReadonlySet<string>): number {
  const mapping: Record<string, string> = { note: "note", task: "task", source: "library" };
  const wanted = new Set(refs.flatMap((ref) => {
    const source = mapping[ref.kind];
    return source ? [`${source}:${ref.id}`] : [];
  }));
  if (!wanted.size && !taskIds.size) return 0;
  try {
    const rows = db().db.query("SELECT m.node_id AS id, m.source AS source, m.ref AS ref, n.confirmed AS confirmed FROM kg_mention m JOIN kg_node n ON n.id = m.node_id").all() as { id: string; source: string; ref: string; confirmed: number }[];
    const nodes = new Map<string, { confirmed: number; removed: boolean; kept: boolean }>();
    for (const row of rows) {
      const key = `${row.source}:${row.ref}`;
      const hit = nodes.get(row.id) ?? { confirmed: row.confirmed, removed: false, kept: false };
      if (wanted.has(key) || (row.source === "task" && taskIds.has(row.ref))) hit.removed = true;
      else hit.kept = true;
      nodes.set(row.id, hit);
    }
    return [...nodes.values()].filter((node) => node.confirmed === 0 && node.removed && !node.kept).length;
  } catch {
    return 0;
  }
}

function topicIdsForTasks(taskIds: readonly string[]): string[] {
  if (!taskIds.length) return [];
  try {
    const marks = taskIds.map(() => "?").join(",");
    return (db().db.query(`SELECT topic_id FROM recent_topic WHERE root_id IN (${marks})`).all(...taskIds) as { topic_id: string }[]).map((row) => row.topic_id);
  } catch {
    return [];
  }
}

function countRows(table: string): number {
  try {
    return Number((db().db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | null)?.n ?? 0);
  } catch {
    return 0;
  }
}

/** Resolves exactly what one target would remove. This is read-only. */
import { relationFingerprint } from "../knowledge/graph";

export function previewForget(rawTarget: ForgetTarget): ForgetPlan {
  const target = mustTarget(rawTarget);
  ensureForgetSchema();
  const at = Date.now();
  const notes: ForgetPlan["notes"] = [];
  const tasks = new Set<string>();
  let wikiTarget: WikiPage | undefined;
  const extraFiles: string[] = [];
  let legacyConcepts = 0;
  let graph: { purge: ForgetKnowledgeItem[]; invalidate: ForgetKnowledgeItem[] } = { purge: [], invalidate: [] };

  if (target.kind === "note") {
    const note = longNotes().find((item) => item.id === target.id);
    if (!note) throw new Error("no such memory note");
    notes.push(noteItem(note));
    const refs = sourceGraphRefs(target, tasks);
    graph = derivedGraph(refs, target);
    legacyConcepts = countLegacyConcepts(refs, tasks);
  } else if (target.kind === "conversation") {
    for (const id of conversationTasks(target.id)) tasks.add(id);
    for (const note of notesForConversation(tasks)) notes.push(noteItem(note));
    const refs = [...sourceGraphRefs(target, tasks), ...notes.map((note) => ({ kind: "note", id: note.id }))];
    graph = derivedGraph(refs, target);
    legacyConcepts = countLegacyConcepts(refs, tasks);
    extraFiles.push(...conversationPaths([...tasks]));
  } else if (target.kind === "source") {
    const source = db().savedSource(target.id);
    if (!source) throw new Error("no such saved source");
    const refs = sourceGraphRefs(target, tasks);
    graph = derivedGraph(refs, target);
    legacyConcepts = countLegacyConcepts(refs, tasks);
    extraFiles.push(join(ARTICLE_DIR, target.id));
  } else if (target.kind === "knowledge-node" || target.kind === "knowledge-edge") {
    graph = derivedGraph([], target);
  } else if (target.kind === "wiki") {
    wikiTarget = listPages().find((page) => page.id === target.id);
    if (!wikiTarget) throw new Error("no such wiki page");
  } else {
    throw new Error("unknown forget target kind");
  }

  const sourceRefs = target.kind === "conversation"
    ? [...sourceGraphRefs(target, tasks), ...notes.map((note) => ({ kind: "note", id: note.id }))]
    : sourceGraphRefs(target, tasks);
  const conceptRefs = [...graph.purge, ...graph.invalidate]
    .filter((item) => item.object === "node")
    .map((item) => ({ kind: "concept", id: item.id }));
  const wikiPages = wikiPagesFor([...sourceRefs, ...conceptRefs], target);
  if (target.kind === "note") {
    const live = longNotes().find((item) => item.id === target.id);
    // A page migrated from the note cites the source task, not the note. Its current revision is a
    // copy of the note, so it is a derived copy of this target and goes with it.
    if (live?.source) {
      for (const page of listPages()) {
        if (wikiPages.some((item) => item.id === page.id)) continue;
        if (!page.sources.some((source) => source.kind === "task" && source.id === live.source)) continue;
        if (revisionOrigin(page.id, page.version) === "migrate") wikiPages.push(page);
      }
    }
  }
  if (wikiTarget && !wikiPages.some((page) => page.id === wikiTarget!.id)) wikiPages.push(wikiTarget);
  // The graph indexes the pages themselves as well as their cited material.
  if (wikiPages.length) {
    const pages = wikiPages.map(page => ({kind: "wiki", id: page.id.replace(/^wiki:/, "")}));
    const related = derivedGraph([...sourceRefs, ...pages]);
    const purge = new Map([...graph.purge, ...related.purge].map(item => [item.id, item]));
    graph.purge = [...purge.values()];
    graph.invalidate = [...new Map([...graph.invalidate, ...related.invalidate].filter(item => !purge.has(item.id)).map(item => [item.id, item])).values()];
  }
  const sessionRefs = new Set(sourceRefs.map(ref => ref.kind + ":" + ref.id));
  for (const note of notes) sessionRefs.add(`note:${note.id}`);
  for (const item of [...graph.purge, ...graph.invalidate]) {
    sessionRefs.add(`knowledge-${item.object}:${item.id}`);
    // An in-run retrieval labels a graph node as a concept; both spellings name the same object.
    if (item.object === "node") sessionRefs.add(`concept:${item.id}`);
  }
  for (const page of wikiPages) sessionRefs.add(`wiki:${page.id}`);
  if (target.kind === "source") sessionRefs.add(`source:${target.id}`);
  if (target.kind === "conversation") {
    for (const id of tasks) {
      sessionRefs.add(`task-summary:${id}`);
      sessionRefs.add(`task:${id}`);
    }
    for (const topicId of topicIdsForTasks([...tasks])) sessionRefs.add(`topic:${topicId}`);
  }
  // Short-term subjects are summaries of other records. When a source is permanently forgotten, a
  // session that read any subject summary is conservatively treated as possibly affected rather
  // than guessing that the subject did not mention it.
  const uncertainKinds = target.kind === "note" || target.kind === "source" || target.kind === "knowledge-node" || target.kind === "knowledge-edge" || target.kind === "conversation"
    ? new Set(["topic"])
    : new Set<string>();
  const sessions = sessionsFor(sessionRefs, tasks, uncertainKinds);
  const proposalIds: string[] = [];
  if (db().db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_proposal'").get()) {
    const rows = db().db.query("SELECT id, task_id, data FROM agent_proposal ORDER BY id").all() as { id: string; task_id: string; data: string }[];
    for (const row of rows) {
      const data = JSON.parse(row.data);
      const sources = data.suggestion?.sources ?? [];
      if (tasks.has(row.task_id) || sessionRefs.has('note:' + data.noteId) || sessionRefs.has(data.sourceRef) ||
          sources.some((ref: { kind: string; id: string }) => sessionRefs.has(ref.kind + ':' + ref.id))) proposalIds.push(row.id);
    }
  }

  const files = new Set<string>();
  for (const note of notes) for (const path of notePaths(note.id)) if (existsSync(path)) files.add(path);
  for (const path of extraFiles) if (existsSync(path)) files.add(path);
  for (const page of wikiPages) files.add(join(wikiDir(), page.kind, `${page.slug}.md`));
  for (const session of sessions) {
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/u.test(session.harness) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/u.test(session.taskId)) {
      files.add(join(SESSION_DIR, session.harness, session.taskId));
    }
  }

  const caches = { answerSnapshots: countRows("answer_snapshot"), answerSelections: countRows("answer_selection"), memoryBriefs: db().tasks(5000).filter((task) => task.meta && ("memorySources" in task.meta || "memoryBriefEpoch" in task.meta || "memorySaved" in task.meta)).length };
  const body = {
    target,
    notes: notes.map((note) => `${note.id}@v${note.version}`).sort(),
    knowledge: graph.purge.map((item) => `${item.object}:${item.id}@v${item.version}`).sort(),
    invalidated: graph.invalidate.map((item) => `${item.object}:${item.id}@v${item.version}`).sort(),
    wiki: wikiPages.map((page) => `${page.id}@v${page.version}`).sort(),
    proposalIds,
    sessions: sessions.map((session) => session.id).sort(),
    tasks: [...tasks].sort(),
    files: [...files].sort(),
    legacyConcepts,
  };
  const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 24);

  return {
    target,
    at,
    digest,
    irreversible: true,
    notes,
    knowledge: graph.purge,
    invalidated: graph.invalidate,
    wiki: wikiPages.map((page) => ({ id: page.id, title: page.title, version: page.version, edited: page.edited })),
    sessions,
    proposalIds,
    tasks: [...tasks].sort(),
    files: [...files].sort(),
    legacyConcepts,
    caches,
    external: [...EXTERNAL_BOUNDARIES],
  };
}

function purgeNoteFiles(note: ForgetPlan["notes"][number]): string[] {
  const errors: string[] = [];
  for (const path of notePaths(note.id)) {
    try {
      rmSync(path, { force: true });
    } catch (error) {
      errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

import { forgetRequestEvidenceTasks } from '../continuity/request-evidence';
import { forgetWorkspaces } from '../workspace/forget';

function deleteConversationRows(taskIds: readonly string[]): void {
  if (!taskIds.length) return;
  forgetWorkspaces(taskIds);
  forgetRequestEvidenceTasks(taskIds);
  for (const id of taskIds) db().db.query('DELETE FROM pending_talk_edit WHERE task_id=?').run(id);
  const marks = taskIds.map(() => "?").join(",");
  const dbh = db().db;
  try {
    const topics = dbh.query(`SELECT topic_id FROM recent_topic WHERE root_id IN (${marks})`).all(...taskIds) as { topic_id: string }[];
    for (const topic of topics) dbh.query("DELETE FROM recent_topic_ref WHERE topic_id = ?").run(topic.topic_id);
    dbh.query(`DELETE FROM recent_topic WHERE root_id IN (${marks})`).run(...taskIds);
  } catch {}
  try {
    dbh.query(`DELETE FROM kg_article_index WHERE thread_id IN (SELECT id FROM thread WHERE task_id IN (${marks}))`).run(...taskIds);
  } catch {}
  try {
    dbh.query(`DELETE FROM article_message WHERE task_id IN (${marks})`).run(...taskIds);
  } catch {}
  try {
    dbh.query(`DELETE FROM kg_proposal WHERE task_id IN (${marks})`).run(...taskIds);
  } catch {}
  try {
    forgetEvidenceChecklistTasks(taskIds);
  } catch {}
  for (const table of ["thread", "runs", "jobs", "checks", "cards", "notes", "events", "attachments"]) {
    try {
      const column = table === "attachments" ? "COALESCE(task_id, root_id)" : "task_id";
      dbh.query(`DELETE FROM ${table} WHERE ${column} IN (${marks})`).run(...taskIds);
    } catch {}
  }
  try {
    // Keep request keys and digests so a retry cannot repeat an external action.
    dbh.query(`UPDATE idempotency SET response = '{"forgotten":true}'
      WHERE id IN (SELECT client_msg_id FROM trace WHERE task_id IN (${marks}))
      OR EXISTS (SELECT 1 FROM json_tree(idempotency.response) WHERE value IN (${marks}))`).run(...taskIds, ...taskIds);
  } catch {}
  for (const table of ["trace_span", "trace"]) {
    try {
      dbh.query(`DELETE FROM ${table} WHERE task_id IN (${marks})`).run(...taskIds);
    } catch {}
  }
  try {
    dbh.query(`DELETE FROM memory_candidates WHERE json_extract(data, '$.taskId') IN (${marks})`).run(...taskIds);
  } catch {}
  try {
    dbh.query(`DELETE FROM ledger WHERE task_id IN (${marks})`).run(...taskIds);
  } catch {}
  try {
    dbh.query(`DELETE FROM tasks WHERE id IN (${marks})`).run(...taskIds);
  } catch {}
}

/**
 * Executes a previewed permanent forget.
 *
 * The digest is checked against a fresh resolution before anything is touched. A change in the
 * scope is a conflict, not permission to remove more than the person saw.
 */
export function permanentForget(request: ForgetRequest, actor: ForgetActor): ForgetReport {
  if (request.confirm !== true) throw new Error("permanent delete needs explicit confirmation");
  if (actor.scope !== "full") throw new Error("full access required for permanent delete");
  const plan = previewForget(request.target);
  if (plan.digest !== request.digest) throw new Error("the forget scope changed since it was previewed; review it again");
  ensureForgetSchema();
  const errors: string[] = [];
  let removedNotes = 0;
  let removedKnowledge = 0;
  let removedSessions = 0;
  let removedNativeSessions = 0;
  let cacheReport = { answerSnapshots: 0, answerSelections: 0, memoryBriefs: 0 };
  let invalidated = 0;
  let removedWiki = 0;
  let removedTasks = 0;
  let removedLegacy = 0;
  const affectedRoots = new Set<string>();
  if (plan.target.kind === "note") {
    const live = longNotes().find((item) => item.id === plan.target.id);
    const root = live?.source ? db().task(live.source)?.rootId : null;
    if (root) affectedRoots.add(root);
  } else if (plan.target.kind === "source") {
    const source = db().savedSource(plan.target.id);
    const root = source?.rootId ?? (source?.taskId ? db().task(source.taskId)?.rootId : null);
    if (root) affectedRoots.add(root);
  }

  // Attachments share content-addressed blobs and are removed before the task rows that point at
  // them, so the last reference is what deletes the bytes.
  const forgottenAttachments: string[] = [];
  if (plan.target.kind === "conversation" && plan.tasks.length) {
    const marks = plan.tasks.map(() => "?").join(",");
    let rows: { id: string }[] = [];
    try {
      rows = db().db.query(`SELECT id FROM attachments WHERE task_id IN (${marks}) OR root_id IN (${marks})`).all(...plan.tasks, ...plan.tasks) as { id: string }[];
    } catch {}
    if (rows.length) {
      try {
        const { removeAttachment } = require("../attachments") as typeof import("../attachments");
        for (const row of rows) {
          removeAttachment(row.id);
          forgottenAttachments.push(row.id);
        }
      } catch (error) {
        errors.push(`attachments: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  db().tx(() => {
    const now = Date.now();
    const actorName = actor.device || "daemon";
    const targetRefs = plan.target.kind === "note" ? [{ kind: "note", id: plan.target.id }]
      : plan.target.kind === "source" ? [{ kind: "source", id: plan.target.id }]
      : plan.target.kind === "wiki" ? []
      : plan.target.kind === "conversation" ? [
        ...plan.tasks.map((id) => ({ kind: "task", id })),
        ...plan.notes.map((note) => ({ kind: "note", id: note.id })),
      ]
      : [];

    targetRefs.push(...plan.wiki.map(page => ({kind: "wiki", id: page.id.replace(/^wiki:/, "")})));
    if (plan.target.kind === "conversation") targetRefs.push(...sourceGraphRefs(plan.target, new Set(plan.tasks)).filter(ref => ref.kind === "message"));
    for (const id of plan.proposalIds) db().db.query("DELETE FROM agent_proposal WHERE id = ?").run(id);
    // Tombstones first: an interrupted purge must leave the object unrecreatable.
    for (const note of plan.notes) {
      const live = longNotes().find((item) => item.id === note.id);
      addTombstone({
        kind: "note",
        subject: live ? noteIdentity(live) : note.id,
        scope: live?.project ?? "",
        fingerprint: live ? noteFingerprint(live.text) : "",
        at: now,
        actor: actorName,
        reason: `permanent forget of note ${note.id}`,
      });
      addTombstone({ kind: "note", subject: note.id, at: now, actor: actorName, reason: "permanent forget by id" });
      forgetLongNote(note.id, memoryDir());
    }
    for (const item of plan.knowledge) {
      const edge = item.object === "edge" ? db().db.query("SELECT from_id, relation, to_id, scope FROM kag_edge WHERE id = ?").get(item.id) as { from_id: string; relation: string; to_id: string; scope: string } | null : null;
      const row = item.object === "node"
        ? (db().db.query("SELECT label, norm, scope FROM kag_node WHERE id = ?").get(item.id) as { label: string; norm: string; scope: string } | null)
        : null;
      addTombstone({
        kind: "knowledge",
        subject: item.id,
        ...(row ? { norm: row.norm, scope: row.scope } : edge ? { norm: relationFingerprint(edge.from_id, edge.relation, edge.to_id), scope: edge.scope } : {}),
        at: now,
        actor: actorName,
        reason: `permanent forget of ${item.object} ${item.id}`,
      });
      if (item.object === "node") addTombstone({ kind: "concept", subject: item.id, at: now, actor: actorName, reason: "permanent forget of graph concept" });
    }
    for (const page of plan.wiki) addTombstone({ kind: "wiki", subject: page.id, at: now, actor: actorName, reason: "permanent forget of wiki page" });
    if (plan.target.kind === "source") addTombstone({ kind: "source", subject: plan.target.id, at: now, actor: actorName, reason: "permanent forget of saved source" });
    if (plan.target.kind === "conversation") {
      for (const id of plan.tasks) addTombstone({ kind: "task", subject: id, at: now, actor: actorName, reason: "permanent forget of conversation" });
    }

    // Legacy concepts: remove the target's mentions and delete only unconfirmed nodes that no
    // remaining mention supports. A concept the person confirmed survives with its other evidence.
    const legacy = legacyConceptsFor(targetRefs, new Set(plan.tasks));
    for (const node of legacy.nodes) {
      try {
        db().db.query("DELETE FROM kg_node WHERE id = ?").run(node.id);
        db().db.query("DELETE FROM kg_default_keyword WHERE node_id = ?").run(node.id);
        addTombstone({ kind: "concept", subject: node.id, at: now, actor: actorName, reason: "permanent forget of legacy concept" });
        addTombstone({ kind: "knowledge", subject: node.id, norm: node.norm, at: now, actor: actorName, reason: "permanent forget of legacy concept" });
        removedLegacy += 1;
      } catch {}
    }
    if (plan.tasks.length) {
      try {
        const marks = plan.tasks.map(() => "?").join(",");
        db().db.query(`DELETE FROM kg_default_keyword WHERE task_id IN (${marks})`).run(...plan.tasks);
      } catch {}
    }

    for (const item of [...plan.knowledge].sort((a,b) => Number(a.object === "node") - Number(b.object === "node"))) {
      try {
        if (purgeKnowledge(item.object, item.id, { permanent: true, actor: { device: actorName, scope: "full" }, now })) removedKnowledge += 1;
      } catch (error) {
        errors.push(`purge ${item.object} ${item.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const ref of targetRefs) {
      try {
        invalidateKnowledgeSource({ sourceKind: ref.kind as "note" | "source" | "task", sourceId: ref.id, reason: "permanent_forget" }, { now, actor: { device: actorName, scope: "full" } });
        invalidated += 1;
      } catch (error) {
        errors.push(`invalidate ${ref.kind}:${ref.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const page of plan.wiki) {
      try {
        if (deleteWikiPage(page.id)) removedWiki += 1;
        revokeMemoryObject(memoryObjectId("wiki", page.id), { status: "forgotten", reason: "permanent forget of wiki page", now });
      } catch (error) {
        errors.push(`wiki ${page.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (plan.target.kind === "source") {
      try {
        db().db.query("DELETE FROM kg_article_index WHERE source_id = ?").run(plan.target.id);
        db().db.query("DELETE FROM article_message WHERE source_id = ?").run(plan.target.id);
        db().db.query("DELETE FROM library WHERE id = ?").run(plan.target.id);
        forgetEvidenceChecklistSource(plan.target.id);
        revokeMemoryObject(memoryObjectId("source", plan.target.id), { status: "forgotten", reason: "permanent forget of saved source", now });
      } catch (error) {
        errors.push(`library: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const note of plan.notes) {
      for (const path of notePaths(note.id)) {
        try {
          db().db.query("DELETE FROM memory_effects WHERE target LIKE ?").run(`%${note.id}%`);
        } catch {}
      }
    }
    if (plan.tasks.length) {
      try {
        const marks = plan.tasks.map(() => "?").join(",");
        db().db.query(`DELETE FROM memory_effects WHERE source IN (${marks})`).run(...plan.tasks);
      } catch {}
    }

    if (plan.target.kind === "conversation") {
      for (const attId of forgottenAttachments) {
        revokeMemoryObject(memoryObjectId("attachment", attId), { status: "forgotten", reason: "permanent forget of conversation attachment", now });
      }
      for (const ref of targetRefs) {
        if (ref.kind === "message") {
          revokeMemoryObject(memoryObjectId("message", ref.id), { status: "forgotten", reason: "permanent forget of conversation message", now });
        }
      }
      deleteConversationRows(plan.tasks);
    }
    removedTasks = plan.tasks.length;

    const topicRefs = plan.tasks.flatMap((id) => topicIdsForTasks([id]).map((topicId) => `topic:${topicId}`));
    const invalidation = invalidateSessionsForForget(
      new Set([
        ...plan.notes.map((note) => `note:${note.id}`),
        ...plan.knowledge.flatMap((item) => item.object === "node" ? [`knowledge-node:${item.id}`, `concept:${item.id}`] : [`knowledge-edge:${item.id}`]),
        ...plan.wiki.map((page) => `wiki:${page.id}`),
        ...(plan.target.kind === "source" ? [`source:${plan.target.id}`] : []),
        ...targetRefs.map(ref => ref.kind + ":" + ref.id),
        ...plan.tasks.flatMap((id) => [`task-summary:${id}`, `task:${id}`]),
        ...topicRefs,
      ]),
      new Set(plan.tasks),
      "a memory this session read was permanently forgotten",
      plan.target.kind === "note" || plan.target.kind === "source" || plan.target.kind === "knowledge-node" || plan.target.kind === "knowledge-edge" || plan.target.kind === "conversation"
        ? new Set(["topic"])
        : new Set<string>(),
    );
    removedSessions = invalidation.sessions;
    removedNativeSessions = invalidation.nativeSessions;

    // Conversation rows are gone; the session rows themselves must not resurrect a task id.
    if (plan.tasks.length) {
      try {
        const marks = plan.tasks.map(() => "?").join(",");
        db().db.query(`DELETE FROM sessions WHERE task_id IN (${marks})`).run(...plan.tasks);
      } catch {}
    }

    const caches = dropDerivedCaches();
    cacheReport = caches;
    db().ledger({
      taskId: null,
      runId: null,
      action: "memory.forget",
      initiator: "person",
      device: actorName,
      detail: {
        target: plan.target.kind,
        digest: plan.digest,
        notes: plan.notes.length,
        knowledge: plan.knowledge.length,
        wiki: plan.wiki.length,
        sessions: invalidation.sessions,
        tasks: plan.tasks.length,
      },
    });
    return null;
  });

  // A short-term subject is a derived snapshot too. Rebuild it from the surviving conversation
  // rows so a model-written note's wording does not linger there after its note is gone.
  for (const rootId of affectedRoots) {
    try {
      refreshTopic(rootId, { eventId: `forget:${plan.digest}` });
    } catch {}
  }
  // File deletion happens after the database state is committed: a missing file is recoverable by
  // the maintenance sweep; a database that forgot an id while the file still exists is not.
  for (const note of plan.notes) {
    errors.push(...purgeNoteFiles(note));
    removedNotes += 1;
  }
  for (const path of plan.files) {
    if (plan.notes.some((note) => notePaths(note.id).includes(path))) continue;
    if (path.endsWith(".md") && plan.wiki.length) continue;
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  try {
    rebuildManifest();
  } catch (error) {
    errors.push(`manifest: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (removedNotes) {
    try {
      ensureMemoryIndex(true, longNotes());
    } catch (error) {
      errors.push(`memory index: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    plan,
    removed: {
      notes: removedNotes,
      knowledge: removedKnowledge,
      knowledgeInvalidated: invalidated,
      wiki: removedWiki,
      sessions: removedSessions,
      nativeSessions: removedNativeSessions,
      tasks: removedTasks,
      files: plan.files.length,
      legacyConcepts: removedLegacy,
    },
    caches: cacheReport,
    errors,
    external: plan.external,
  };
}
