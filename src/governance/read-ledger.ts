import { historyReadCheck } from '../context/history-access';
import { AsyncLocalStorage } from "node:async_hooks";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SESSION_DIR } from "../config";
import { db } from "../store";
import {createHash} from 'node:crypto';
import {memoryCatalogWith,longNotes,longNote,type LongNote} from '../wake/memory';
import {
  digestContent,
  getMemoryObject,
  memoryObjectId,
  publishMemoryRevision,
  recordMemoryDependency,
  verifyDependencyChain,
  versionRef,
  type DependencyMode,
  type DependencyVerification,
  type MemoryObjectKind,
  type MemoryRelation,
  type MemorySelector,
} from "../memory/core";
import { pageById } from "../wiki";
import type { Bundle } from "../context/bundle";
import type { Run, Session, SessionRead } from "../types";

/**
 * What a session actually read, and when it can still be resumed.
 *
 * The global memory revision is a safe fallback, but it is not precise: correcting one note made
 * every live session unreusable, including a session that had read no memory at all. This ledger
 * records the objects that entered a prompt with the version that entered it. A session is resumed
 * when every recorded object is still current; a changed, withdrawn or unreadable object is named
 * in the refusal instead of a generic "memory changed".
 *
 * Uncertainty is still handled conservatively: a session written before the ledger existed has no
 * trustworthy read set and is invalidated by the global revision exactly as before.
 */

const capture = new AsyncLocalStorage<SessionRead[]>();
const sessionCaptures = new WeakMap<Session, SessionRead[]>();

function noteDigest(n:LongNote) {
  return createHash('sha256').update(JSON.stringify([n.id,n.version,n.key,n.title,n.subject,n.text,n.project,n.visibility,n.recall,n.sourceRef,n.corrects,n.origin,n.area])).digest('hex');
}
export function currentNoteReads(session:Session):boolean {
  try {
    const checked=new Map<string,string>();
    for(const read of session.reads??[]){
      if(read.kind!=='note'||!read.noteDigest)continue;
      if(!checked.has(read.id)){
        const n=longNote(read.id);
        if(!n || n.deleted || !n.recall)return false;
        checked.set(read.id,noteDigest(n));
      }
      if(checked.get(read.id)!==read.noteDigest)return false;
    }
    return true;
  } catch {return false;}
}

function bindNote(read:SessionRead):SessionRead {
  if(read.kind!=='note'||read.noteDigest)return read;
  const n=longNote(read.id);
  return n && String(n.version)===read.version ? {...read,noteDigest:noteDigest(n)} : read;
}

// Ranking can touch many private candidates. The caller must explicitly capture
// the exact, authorized projections that it actually returns to Code Mode.
export function rankWithoutPublishingReads<T>(rank: () => T): T {
  return capture.run([], rank);
}

export function captureToolRead(read: SessionRead): void {
  const target = capture.getStore();
  if (target) mergeReads(target,[bindNote(read)]);
}

/**
 * Advances a note's read receipt in the live session, run, and active capture buffer
 * after an authorized self-mutation committed by this exact run (v10 MemoryManager CRUD).
 * External concurrent mutations still fail `currentNoteReads` and `sessionReadState`.
 */
export function advanceNoteReadVersion(session: Session, run: Pick<Run, 'readRefs'>, noteId: string, nextVersion: string): void {
  const live = longNote(noteId);
  if (!live || String(live.version) !== nextVersion) return;
  const updated: SessionRead = { kind: 'note', id: noteId, version: nextVersion, noteDigest: noteDigest(live) };
  const rewrite = (list: SessionRead[] | undefined): SessionRead[] | undefined => {
    if (!list) return list;
    let replaced = false;
    const out = list.map(r => {
      if (r.kind === 'note' && r.id === noteId) {
        replaced = true;
        return updated;
      }
      return r;
    });
    if (!replaced) out.push(updated);
    return out;
  };
  session.reads = rewrite(session.reads ?? [])!;
  run.readRefs = rewrite(run.readRefs ?? [])!;
  const rewriteInPlace = (buf: SessionRead[] | undefined) => {
    if (!buf) return;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i]!.kind === 'note' && buf[i]!.id === noteId) {
        buf[i] = updated;
      }
    }
  };
  rewriteInPlace(capture.getStore());
  rewriteInPlace(sessionCaptures.get(session));
  db().putSession(session);
}
/** Keep the exact call attribution even when the parent cursor already read this object. */
export async function captureCallReads<T>(work:()=>T|Promise<T>, publish:(reads:SessionRead[])=>void):Promise<T> {
  const parent=capture.getStore();
  const reads:SessionRead[]=[];
  try {return await capture.run(reads,work);}
  finally {
    if(parent) mergeReads(parent,reads);
    if(reads.length) publish(reads);
  }
}

const MAX_READS_PER_SESSION = 500;
const readIdentity=(read:SessionRead)=>JSON.stringify([read.kind,read.id,read.version,read.page,read.noteDigest]);

function mergeReads(into: SessionRead[], add: readonly SessionRead[]): void {
  const seen = new Set(into.map(readIdentity));
  for (const read of add) {
    if (!read.id || !read.kind) continue;
    const key = readIdentity(read);
    if (seen.has(key)) continue;
    seen.add(key);
    // Never discard an earlier source and then claim exact coverage.
    if (into.length===MAX_READS_PER_SESSION) {
      into.push({kind:'memory-epoch',id:'incomplete-read-log',version:'unknown'});
      return;
    }
    if(into.length>MAX_READS_PER_SESSION) return;
    into.push({...read});
  }
}

type ReadOwner = Pick<Run, 'sessionId' | 'readRefs'>;

/** A resumed cursor needs the cumulative set for invalidation. Attribute each
 * newly delivered reference to the issuing run even when the cursor had it. */
export function recordSessionReads(session: Session, reads: readonly SessionRead[], run?: ReadOwner): Session {
  const bound=reads.map(bindNote);
  if (run) {
    if (run.sessionId !== session.id) throw new Error('read receipt belongs to another session');
    mergeReads(run.readRefs ??= [], bound);
  }
  if (!reads.length && session.readsTracked) return session;
  const merged = [...(session.reads ?? [])];
  mergeReads(merged, bound);
  session.reads = merged;
  session.readsTracked = true;
  return db().putSession(session);
}

function parseVersioned(ref: string): { id: string; version: string } | null {
  const at = ref.lastIndexOf("@v");
  if (at <= 0) return null;
  return { id: ref.slice(0, at), version: ref.slice(at + 2) };
}

/** The host-assembled objects a bundle exposed to the run. */
export function bundleReads(bundle: Bundle): SessionRead[] {
  const reads: SessionRead[] = [];
  for (const ref of bundle.obtained.notes) {
    const parsed = parseVersioned(ref);
    if (parsed) reads.push({ kind: "note", id: parsed.id, version: parsed.version });
  }
  // Catalogue lines are read too, but only the notes whose lines were rendered. A later correction
  // to an unrelated note therefore does not rebuild a session that never displayed it.
  for (const ref of bundle.obtained.catalogNotes) {
    const parsed = parseVersioned(ref);
    if (parsed) reads.push({ kind: "note", id: parsed.id, version: parsed.version });
  }
  for (const ref of bundle.obtained.decisions) {
    const id = ref.replace(/^#/u, "");
    if (id) reads.push({ kind: "message", id, version: "" });
  }
  for (const ref of bundle.obtained.wiki) {
    const parsed = parseVersioned(ref);
    if (parsed) reads.push({ kind: "wiki", id: parsed.id, version: parsed.version });
  }
  for (const ref of bundle.obtained.attachments) {
    const parsed = /^(.+)@v(\d+)(?:#p(\d+))?$/u.exec(ref);
    if (parsed) reads.push({ kind: "attachment", id: parsed[1]!, version: parsed[2]!, ...(parsed[3]?{page:Number(parsed[3])}:{}) });
  }
  for (const ref of bundle.obtained.topics) {
    const at = ref.lastIndexOf("@r");
    if (at > 0) reads.push({ kind: "topic", id: ref.slice(0, at), version: ref.slice(at + 2) });
  }
  for (const ref of bundle.obtained.taskSummaries) {
    const parsed = parseVersioned(ref);
    if (parsed) reads.push({ kind: "task-summary", id: parsed.id, version: parsed.version });
  }
  for (const ref of bundle.obtained.library) {
    const parsed = parseVersioned(ref);
    if (parsed) reads.push({ kind: "source", id: parsed.id, version: parsed.version });
  }
  return reads;
}

/** A retrieval hit as the ledger needs it; shaped to avoid importing the retrieval module. */
export interface RetrievedRead {
  id: string;
  kind: string;
  at?: number;
  evidence?: unknown;
}

/**
 * Records direct knowledge-query reads made while a session is running.
 *
 * Called from retrieval itself so every caller is covered. When no async capture is active (a
 * direct answer, a test, a background job) this is a no-op.
 */
export function recordRetrievedReads(hits: readonly RetrievedRead[]): void {
  const target = capture.getStore();
  if (!target || !hits.length) return;
  mergeReads(target, retrievedReads(hits).map(bindNote));
}

export function retrievedReads(hits: readonly RetrievedRead[]): SessionRead[] {
  const reads: SessionRead[] = [];
  for (const hit of hits) {
    const version = (hit.evidence as { version?: number } | undefined)?.version;
    if (hit.kind === "wiki") reads.push({ kind: "wiki", id: hit.id, version: version === undefined ? "" : String(version) });
    else if (hit.kind === "note") reads.push({ kind: "note", id: hit.id.replace(/^note:/u, ""), version: version === undefined ? "" : String(version) });
    else if (hit.kind === "concept") reads.push({ kind: "concept", id: hit.id.replace(/^concept:/u, ""), version: version === undefined ? "" : String(version) });
    else if (hit.kind === "source") reads.push({ kind: "source", id: hit.id.replace(/^source:/u, ""), version: version === undefined ? "" : String(version) });
    else if (hit.kind === "message") reads.push({ kind: "message", id: hit.id.replace(/^thread:/u, ""), version: hit.at === undefined ? "" : String(hit.at) });
  }
  return reads;
}

/**
 * Runs one harness execution with a read capture attached to the given session.
 *
 * The captured refs are merged even when the run throws: an object was read before the failure, and
 * a later resume must not replay a transcript that contains it.
 */
export async function withSessionReadCapture<T>(session: Session, work: () => Promise<T>, run?: ReadOwner): Promise<T> {
  const reads: SessionRead[] = [];
  sessionCaptures.set(session, reads);
  try {
    return await capture.run(reads, work);
  } finally {
    sessionCaptures.delete(session);
    if (reads.length) {
      try {
        recordSessionReads(session, reads, run);
      } catch {
        const incomplete:SessionRead={kind:'memory-epoch',id:'incomplete-read-log',version:'unknown'};
        if(run) mergeReads(run.readRefs??=[],[incomplete]);
        session.state='lost';
        session.nativeId=null;
        session.readsTracked=false;
      }
    }
  }
}

export interface SessionReadCheck {
  valid: boolean;
  reason: string | null;
  checked: number;
}

function invalid(reason: string, checked: number): SessionReadCheck {
  return { valid: false, reason, checked };
}

function checkNote(read: SessionRead, notes: () => ReturnType<typeof longNotes>): string | null {
  const note = notes().find((item) => item.id === read.id);
  if (!note) return `memory note ${read.id} was deleted`;
  if (note.deleted || !note.recall) return `memory note ${read.id} is no longer recallable`;
  if (String(note.version) !== read.version) return `memory note ${read.id} changed (v${read.version} → v${note.version})`;
  if (read.noteDigest && read.noteDigest!==noteDigest(note)) return `memory note ${read.id} changed without a version update`;
  const tracked = getMemoryObject(memoryObjectId("note", read.id));
  if (tracked && tracked.status !== "active") return `memory note ${read.id} is ${tracked.status}`;
  return null;
}

function checkWiki(read: SessionRead, path=new Set<string>(), budget={remaining:128}): string | null {
  if (path.has(read.id) || --budget.remaining<0) return `wiki page ${read.id} dependencies cannot be resolved`;
  const page = pageById(read.id);
  if (!page) return `wiki page ${read.id} was removed`;
  if (String(page.version) !== read.version) return `wiki page ${read.id} changed (v${read.version} → v${page.version})`;
  try {
    const { checkWikiSources } = require("../wiki-sources") as typeof import("../wiki-sources");
    if(page.partial) return `wiki page ${read.id} has withdrawn sources`;
    const stale = checkWikiSources(page.sources).find((source) => source.state !== "current");
    if (stale) return `wiki page ${read.id} depends on ${stale.detail}`;
    const next=new Set(path).add(read.id);
    for(const source of page.sources) {
      if (source.kind==='wiki') {
        const problem=checkWiki({...source,kind:'wiki'},next,budget);
        if(problem)return problem;
      } else if (source.kind==='note' || source.kind==='source' || source.kind==='message') {
        const problem=checkSourceReference(source.kind,source.id,source.kind==='message'?'':source.version);
        if(problem)return `wiki page ${read.id} depends on ${problem}`;
      }
    }
  } catch {
    return `wiki page ${read.id} sources could not be checked`;
  }
  return null;
}

function checkMessage(read: SessionRead): string | null {
  const id = Number(read.id);
  if (!Number.isInteger(id) || id <= 0) return "a message this session read cannot be identified";
  const row = db().threadRow(id);
  if (!row) return "a message this session read was deleted";
  if(read.version && String(row.ts)!==read.version) return 'a message this session read changed';
  if (row.delivery === "suppressed") return "a message this session read was withdrawn";
  try {
    if (db().withdrawnBeforeDelivery([row]).has(id)) return "a message this session read was withdrawn";
  } catch {return 'message withdrawal status unavailable';}
  return null;
}

function checkAttachment(read: SessionRead): string | null {
  const attachment = db().attachment(read.id);
  if (!attachment) return `attachment ${read.id} was removed`;
  if (String(attachment.updatedAt) !== read.version) return `attachment ${read.id} changed`;
  return null;
}

function checkGraphObject(read: SessionRead): string | null {
  const rootKind = read.kind === "knowledge-node" ? "node" : "edge";
  const visit = (kind: "node" | "edge", id: string, path: Set<string>, budget: { count: number }): string | null => {
    const key = `${kind}:${id}`;
    if (path.has(key)) return `knowledge dependency cycle at ${id}`;
    if (budget.count >= 128) return "knowledge dependency check exceeded its limit";
    budget.count += 1;
    const table = kind === "node" ? "kag_node" : "kag_edge";
    try {
      const endpoints=kind==='edge'?', from_id, to_id':'';
      const row = db().db.query(`SELECT version, status, verification, expires_at, valid_from, valid_to, derived_from, source_refs${endpoints} FROM ${table} WHERE id = ?`).get(id) as { version: number; status: string; verification:string; expires_at:number|null; valid_from:number|null; valid_to:number|null; derived_from: string; source_refs: string; from_id?:string; to_id?:string } | null;
      if (!row) return `knowledge ${kind} ${id} was removed`;
      if (id === read.id && kind === rootKind && String(row.version) !== read.version) return `knowledge ${id} changed (v${read.version} → v${row.version})`;
      const now=Date.now();
      if (row.status!=='active' || row.verification!=='confirmed' || (row.expires_at!==null && row.expires_at<=now) ||
          (row.valid_from!==null && row.valid_from>now) || (row.valid_to!==null && row.valid_to<=now))return `knowledge ${id} is no longer readable`;
      const next = new Set(path).add(key);
      if(kind==='edge')for(const endpoint of [row.from_id,row.to_id]) {
        if(!endpoint)return `knowledge edge ${id} lacks an endpoint`;
        const problem=visit('node',endpoint,next,budget);
        if(problem)return problem;
      }
      let derived: string[] = [];
      let refs: { kind: string; id: string; version?: string }[] = [];
      try { derived = JSON.parse(row.derived_from || "[]"); refs = JSON.parse(row.source_refs || "[]"); } catch { return `knowledge ${id} has unreadable dependencies`; }
      for (const parent of derived) {
        if (!parent || parent === id) return `knowledge dependency cycle at ${id}`;
        const problem = visit("node", parent, next, budget);
        if (problem) return problem;
      }
      for (const ref of refs) {
        if (!ref?.kind || !ref.id) return `knowledge ${id} has an incomplete source reference`;
        const problem = checkSourceReference(ref.kind, ref.id, String(ref.version ?? ""));
        if (problem) return problem;
      }
      const column = kind === "node" ? "node_id" : "edge_id";
      const evidence = db().db.query(`SELECT source_kind, source_id, source_version, status FROM kag_evidence WHERE ${column} = ?`).all(id) as { source_kind: string; source_id: string; source_version: string; status: string }[];
      if (!evidence.length && !refs.length && !derived.length) return `knowledge ${id} has no verifiable support`;
      for (const item of evidence) {
        if (item.status !== "active") return `knowledge ${id} has withdrawn support`;
        const problem = checkSourceReference(item.source_kind, item.source_id, item.source_version);
        if (problem) return problem;
      }
    } catch { return "the knowledge graph this session read could not be checked"; }
    return null;
  };
  return visit(rootKind, read.id, new Set(), { count: 0 });
}

function checkSourceReference(kind: string, id: string, version: string): string | null {
  const bare = id.replace(/^(message|thread|note|source|wiki|task|concept):/u, "");
  if (kind === "note") {
    const note = longNotes().find((item) => item.id === bare);
    return !note || note.deleted || !note.recall || (version && String(note.version) !== version) ? `knowledge source note ${bare} is stale or unreadable` : null;
  }
  if (kind === "source") {
    const source = db().savedSource(bare);
    return !source || source.articleMemory?.status === "disabled" || (version && String(source.updatedAt) !== version) ? `knowledge source ${bare} is stale or unreadable` : null;
  }
  if (kind === "wiki") {
    return checkWiki({kind:'wiki',id:`wiki:${bare}`,version});
  }
  if (kind === "task") {
    const task = db().task(bare);
    return !task || task.status === "cancelled" || (version && String(task.updatedAt) !== version) ? `knowledge task source ${bare} is stale or unreadable` : null;
  }
  if (kind === "message") return checkMessage({ kind: "message", id: bare, version });
  if (kind === "concept") {
    try { return db().db.query("SELECT 1 FROM kg_node WHERE id=? AND hidden=0").get(bare) ? null : `knowledge concept source ${bare} is unavailable`; }
    catch { return `knowledge concept source ${bare} could not be checked`; }
  }
  return `knowledge source kind ${kind} cannot be verified`;
}

function checkConcept(read: SessionRead): string | null {
  // Retrieval labels both a governed graph node and a legacy concept as `concept`. The id says which
  // table owns it, so the check reads the same object the hit described.
  try {
    const graph = db().db.query("SELECT version, status FROM kag_node WHERE id = ?").get(read.id) as { version: number; status: string } | null;
    if (graph) return checkGraphObject({...read,kind:'knowledge-node'});
    const row = db().db.query("SELECT updated_at, hidden FROM kg_node WHERE id = ?").get(read.id) as { updated_at: number; hidden: number } | null;
    if (!row) return `concept ${read.id} was removed`;
    if (row.hidden === 1) return `concept ${read.id} is no longer offered`;
    if (String(row.updated_at) !== read.version) return `concept ${read.id} changed`;
  } catch {
    return "the concept index this session read could not be checked";
  }
  return null;
}

function checkTopic(read: SessionRead): string | null {
  // A topic revision advances on every ordinary turn. That is expected continuity, not a reason to
  // rebuild: the session's delta carries the new state. Existence is what a permanent forget changes.
  try {
    const row = db().db.query("SELECT 1 FROM recent_topic WHERE topic_id = ?").get(read.id);
    if (!row) return `the short-term subject ${read.id} was removed`;
  } catch {
    return "the short-term subject this session read could not be checked";
  }
  return null;
}

function checkTaskSummary(read: SessionRead): string | null {
  // The roster is a snapshot of other conversations' titles. Their ordinary activity must not
  // invalidate this session; a missing task means the conversation was permanently forgotten.
  if (!db().task(read.id)) return `the conversation summary ${read.id} was removed`;
  return null;
}

function checkSource(read: SessionRead): string | null {
  const source = db().savedSource(read.id);
  if (!source) return `saved source ${read.id} was removed`;
  if (String(source.updatedAt) !== read.version) return `saved source ${read.id} changed`;
  if (source.articleMemory?.status === "disabled") return `saved source ${read.id} is no longer readable`;
  return null;
}

/**
 * The version check for one recorded read, shared by session resume and request delivery.
 *
 * The first invalid object supplies the reason. A kind this version does not know how to verify is
 * an uncertainty, not a pass.
 */
export function sessionReadProblem(
  read: SessionRead,
  notes: () => ReturnType<typeof longNotes> = () => longNotes(),
): string | null {
  return read.kind === "memory-epoch" ? (read.version === String(require("../knowledge/graph").memoryEpoch()) ? null : "the tool's memory view changed")
    : read.kind === "note" ? checkNote(read, notes)
    : read.kind === "wiki" ? checkWiki(read)
    : read.kind === "message" ? checkMessage(read)
    : read.kind === "attachment" ? checkAttachment(read)
    : read.kind === "knowledge-node" || read.kind === "knowledge-edge" ? checkGraphObject(read)
    : read.kind === "concept" ? checkConcept(read)
    : read.kind === "source" ? checkSource(read)
    : read.kind === "topic" ? checkTopic(read)
    : read.kind === "task-summary" ? checkTaskSummary(read)
    : "this session read an object kind that cannot be verified";
}

/**
 * Whether a live session may be resumed under its recorded reads.
 */
export function sessionReadState(session: Session): SessionReadCheck {
  if (session.readsTracked !== true) {
    return invalid("this session's reads were not recorded", 0);
  }
  const reads = session.reads ?? [];
  let noteStore: ReturnType<typeof longNotes> | null = null;
  const notes = () => (noteStore ??= longNotes());
  const verifyHistory=historyReadCheck(session.taskId);
  for (const read of reads) {
    const problem = sessionReadProblem(read, notes) ?? verifyHistory(read);
    if (problem) return invalid(problem, reads.length);
  }
  return { valid: true, reason: null, checked: reads.length };
}

/** Canonical `kind:id` forms a permanent forget has to match against session ledgers. */
export function readRef(kind: SessionRead["kind"], id: string): string {
  return `${kind}:${id}`;
}

function safeSegment(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/u.test(value);
}

export interface SessionInvalidation {
  sessions: number;
  nativeSessions: number;
  tasks: string[];
}

/**
 * Marks every session that read one of the forgotten objects as lost, drops its native cursor and
 * removes the local native session directory. The transcript contains the forgotten words, so it
 * cannot be kept for a later resume.
 */
export function invalidateSessionsForForget(
  targets: ReadonlySet<string>,
  taskIds: ReadonlySet<string>,
  reason: string,
  uncertainKinds: ReadonlySet<string> = new Set(),
): SessionInvalidation {
  let sessions = 0;
  let nativeSessions = 0;
  const tasks = new Set<string>();
  let rows: { data: string }[] = [];
  try {
    rows = db().db.query("SELECT data FROM sessions").all() as { data: string }[];
  } catch {
    rows = [];
  }
  for (const row of rows) {
    let session: Session;
    try {
      session = JSON.parse(row.data) as Session;
    } catch {
      continue;
    }
    const readMatch = (session.reads ?? []).some((read) => read.kind === "memory-epoch" || targets.has(readRef(read.kind, read.id)) || uncertainKinds.has(read.kind));
    if (!readMatch && !taskIds.has(session.taskId)) continue;
    sessions += 1;
    tasks.add(session.taskId);
    db().putSession({ ...session, state: "lost", nativeId: null, lostReason: reason, reads: session.reads ?? [], readsTracked: true });
    if (!safeSegment(session.harness) || !safeSegment(session.taskId)) continue;
    try {
      rmSync(join(SESSION_DIR, session.harness, session.taskId), { recursive: true, force: true });
      nativeSessions += 1;
    } catch {}
  }
  return { sessions, nativeSessions, tasks: [...tasks].sort() };
}

/** Refuse to treat a malformed target id as a path. */
export function validForgetId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,200}$/u.test(id);
}

const READ_TO_MEMORY_KIND: Partial<Record<SessionRead["kind"], MemoryObjectKind>> = {
  note: "note",
  wiki: "wiki",
  message: "message",
  attachment: "attachment",
  source: "source",
};

function ensureMemorySourceRegistered(kind: MemoryObjectKind, read: SessionRead, scope: string, version: number): boolean {
  const objectId = memoryObjectId(kind, read.id);
  if (db().db.query("SELECT 1 FROM memory_revision WHERE memory_id = ? AND version = ?").get(objectId, version)) return true;
  if (kind === "message") {
    const rowId = Number(read.id);
    const row = Number.isInteger(rowId) && rowId > 0 ? db().threadRow(rowId) : null;
    if (!row) return false;
    return publishMemoryRevision({
      id: read.id,
      kind: "message",
      retention: "short",
      scope,
      version,
      digest: digestContent(row.text),
      locator: `row:${row.id}`,
      recordedAt: row.ts,
    }).ok;
  }
  if (kind === "attachment") {
    const att = db().attachment(read.id);
    if (!att) return false;
    return publishMemoryRevision({
      id: read.id,
      kind: "attachment",
      retention: "short",
      scope,
      mediaType: att.mime || "application/octet-stream",
      version,
      digest: (att as { sha256?: string }).sha256 || digestContent(JSON.stringify([att.id, att.updatedAt, att.name])),
      locator: `attachment:${att.id}`,
      recordedAt: att.updatedAt,
    }).ok;
  }
  if (kind === "source") {
    const source = db().savedSource(read.id);
    if (!source) return false;
    return publishMemoryRevision({
      id: read.id,
      kind: "source",
      retention: "long",
      scope,
      version,
      digest: digestContent(JSON.stringify([source.id, source.updatedAt, source.url])),
      locator: source.url,
      recordedAt: source.updatedAt,
    }).ok;
  }
  return false;
}

/**
 * Binds a session/run's recorded reads as `derived_from` / `cites` edges in the unified
 * ADR-25 version dependency graph for a produced deliverable or summary.
 */
export function bindResultDependencies(
  resultRef: string,
  scope: string,
  reads: readonly SessionRead[],
  opts: { relation?: MemoryRelation; mode?: DependencyMode; selector?: MemorySelector | null; now?: number } = {},
): number {
  let count = 0;
  for (const read of reads) {
    const kind = READ_TO_MEMORY_KIND[read.kind];
    if (!kind) continue;
    const version = Number(read.version);
    if (!Number.isSafeInteger(version) || version < 1) continue;
    ensureMemorySourceRegistered(kind, read, scope, version);
    const selector: MemorySelector | null =
      opts.selector !== undefined
        ? opts.selector
        : read.page !== undefined
          ? { pages: [read.page] }
          : null;
    // Let recordMemoryDependency bind the authoritative `memory_revision.digest` instead of
    // passing `read.noteDigest` (which is a metadata-array hash rather than raw content SHA-256).
    recordMemoryDependency({
      resultRef,
      relation: opts.relation ?? "derived_from",
      sourceRef: versionRef(memoryObjectId(kind, read.id), version),
      scope,
      mode: opts.mode ?? "current",
      selector,
      sourceDigest: null,
      now: opts.now,
    });
    count += 1;
  }
  return count;
}

/** Verifies the complete transitive dependency chain of a produced artifact/summary/report. */
export function verifyResultDependencies(
  resultRef: string,
  opts: { now?: number; maxNodes?: number; scopeChain?: readonly string[] } = {},
): DependencyVerification {
  return verifyDependencyChain(resultRef, opts);
}
