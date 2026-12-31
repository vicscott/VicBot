/**
 * The evidence of one logical request, kept apart from the run that happened to serve it.
 *
 * A conversation checklist follows the conversation; a session read ledger follows a native
 * transcript; neither answers the question this module exists for: *may this result still be
 * delivered for the message that asked for it?* That answer needs the request's frozen authority and
 * intent, the exact versions it actually read, which attempt read them, and whether that read was
 * complete. A rework is the same request with another attempt, so it inherits the first answer's
 * scope and needs instead of re-deciding them from the newest text.
 *
 * The record deliberately stores no message, answer, prompt or excerpt text. A request is identified
 * by a key, a digest and row/card/trace references; failures carry a bounded code. A diagnostic must
 * not become a second copy of the conversation.
 */
import { PERSON, validFor } from '../context/delegation';
import { permissionDigest, grantDigest, type Capability, type Grant } from "../context/scope";
import {stillAuthorized} from '../pending-say';
import { db } from "../store";
import { attemptById, attempts, effectiveGrant, type Attempt } from "../engine/attempt";
import { historyReadCheck } from '../context/history-access';
import { sessionReadProblem } from "../governance/read-ledger";
import { openTracesForTask, traceById } from "../trace";
import { longNotes } from '../wake/memory';
import { talkAllowsRoot } from '../context/talk-history';
import type { OutputRequest } from "../answer/output-request";
import type { TalkRequestSemantics } from "../answer/talk-semantic";
import { TRUSTS, type SessionRead, type SessionReadKind, type Task, type Trust } from "../types";

export type RequestEvidenceStatus = "pending" | "delivered" | "blocked";
export type RequestEvidenceFailureKind = "rejected" | "technical" | "timeout" | "cancelled";
export type RequestEvidenceReadSource = "bundle" | "run" | "tool" | "retrieval" | "dynamic" | "manual";

export interface RequestEvidenceIdentity {
  /** The logical request's trace. A card answer or a restart may have no new trace. */
  traceId?: string | null;
  /** The visible person row that opened the conversation/task. */
  personRowId?: number | string | null;
  /** A card that supplies an answer to the same request. */
  cardId?: string | null;
}

export interface RequestEvidenceAuthorization {
  /** The digest the session/attempt permissions are compared with. */
  permission: string;
  /** The identity-bearing digest, kept for diagnosis. */
  grant: string;
  role: string;
  scopes: string[];
  caps: Record<Capability, boolean>;
  knowledge: boolean;
  revision: number;
  device: string;
  actorScope: "full" | "standard" | "notify";
  project: string | null;
  trust: Trust;
  ceiling: Trust;
  /** The Talk frame the request was authorised under, when there is one. */
  hostFrame: string | null;
}

export interface RequestEvidenceNeeds {
  /** The request-side semantic reading frozen before the first run. */
  request: TalkRequestSemantics | null;
  /** The Talk need flags that decide whether a plugin probe/memory read is part of the request. */
  plugin: boolean | null;
  memory: boolean | null;
  /** The project read scope decided for this request: record, material or overview. */
  projectRead: "record" | "overview" | "material" | null;
  /** The explicit output request, including "no explicit constraints" (null). */
  output: OutputRequest | null | undefined;
  outputDigest?: string;
  historicalSelection?: string;
  /** Omit ambient memory on an inline-only tool request. Does not select or grant a tool. */
  inlineTool?: boolean;
}

export interface RequestEvidenceAttempt {
  attemptId: string;
  runId: string | null;
  at: number;
  purpose: string;
  seq: number;
  state: string;
  scopes: string[];
  caps: Record<Capability, boolean>;
  knowledge: boolean;
  grantDigest: string;
  trust?: Trust;
  /** The permission digest the attempt was opened with. A new attempt may use a narrowed grant. */
  permission: string;
}

export interface RequestEvidenceReadBatch {
  attemptId: string | null;
  runId: string | null;
  source: RequestEvidenceReadSource;
  callId?: string;
  at: number;
  complete: boolean;
  /** A bounded code, never a message, prompt or excerpt. */
  reason: string | null;
  reads: SessionRead[];
  /** Live validation head after a commit by the same request. Reads remain immutable. */
  committedHeads?: Record<string,string>;
}

export interface RequestEvidenceFailure {
  at: number;
  attemptId: string | null;
  runId: string | null;
  kind: RequestEvidenceFailureKind;
  /** A check id or a short stage name. */
  check: string | null;
  /** A bounded code (time, stream-broken, restatement, permission-changed...). */
  code: string;
}

export interface RequestEvidence {
  version: 1;
  key: string;
  taskId: string;
  rootId: string;
  traceId: string | null;
  personRowId: number | null;
  cardId: string | null;
  originTrace?:string|null;
  /** A digest of the text that opened this logical request. */
  requestDigest: string;
  /** A digest of the newest input for the same request (a card supplement changes this). */
  lastInputDigest: string;
  authorization: RequestEvidenceAuthorization;
  approvedWrite?: { delegationId:string; permission:string; afterSeq:number };
  needs: RequestEvidenceNeeds;
  /** The newest version of every object this request actually read. */
  reads: SessionRead[];
  /** What each attempt read, and whether that read finished. */
  batches: RequestEvidenceReadBatch[];
  attempts: RequestEvidenceAttempt[];
  failures: RequestEvidenceFailure[];
  delivery: {
    status: RequestEvidenceStatus;
    at: number | null;
    attemptId: string | null;
    runId: string | null;
    reason: string | null;
  };
  createdAt: number;
  updatedAt: number;
  revision: number;
}

export interface RequestEvidenceCheck {
  ok: boolean;
  reasons: string[];
  record: RequestEvidence | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS request_evidence (
  request_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  trace_id TEXT,
  person_row_id INTEGER,
  updated_at INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS request_evidence_task ON request_evidence(task_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS request_evidence_trace ON request_evidence(trace_id);
CREATE TABLE IF NOT EXISTS request_producer (
  attempt_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  request_key TEXT NOT NULL
);
`;

const LIMITS = {
  attempts: 32,
  failures: 32,
};

let ensured: unknown = null;
function handle() {
  const h = db().db;
  if (ensured !== h) {
    h.exec(SCHEMA);
    ensured = h;
  }
  return h;
}

function digest(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** A diagnostic value is an identifier or a digest, never the text that produced it. */
function safeCode(value: unknown, fallback = "unknown"): string {
  const text = String(value ?? "").trim();
  if (!text) return fallback;
  if (text.length <= 120 && /^[A-Za-z0-9_.:#?=/@-]+$/u.test(text)) return text;
  return `sha256:${digest(text).slice(0, 16)}`;
}

function uniqueReads(reads: readonly SessionRead[]): SessionRead[] {
  const out: SessionRead[] = [];
  const seen = new Set<string>();
  for (const read of reads) {
    if (!read || !read.kind || !read.id) continue;
    const kind = String(read.kind) as SessionReadKind;
    if (!["note", "wiki", "message", "attachment", "knowledge-node", "knowledge-edge", "concept", "source", "topic", "task-summary", "memory-epoch"].includes(kind)) continue;
    const version = String(read.version ?? "");
    const key = JSON.stringify([kind,read.id,version,read.page]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind, id: String(read.id), version, ...(read.page!==undefined?{page:read.page}:{}) });
  }
  return out;
}

function mergeReads(into: SessionRead[], add: readonly SessionRead[]): SessionRead[] {
  const merged = [...into];
  for (const read of add) {
    const existing = merged.find((entry) => entry.kind === read.kind && entry.id === read.id && entry.page===read.page);
    if (existing) {
      existing.version = read.version;
      continue;
    }
    merged.push({ ...read });
  }
  return merged;
}

function rootOf(task: Task): Task {
  return task.rootId === task.id ? task : db().task(task.rootId) ?? task;
}

function actorScopeOf(task: Task): "full" | "standard" | "notify" {
  return task.meta.actorScope === "full" ? "full" : task.meta.actorScope === "notify" ? "notify" : "standard";
}

function authorizationOf(task: Task, grant: Grant): RequestEvidenceAuthorization {
  return {
    permission: permissionDigest(grant),
    grant: grantDigest(grant),
    role: grant.role,
    scopes: [...grant.scopes].sort(),
    caps: { ...grant.caps },
    knowledge: grant.knowledge,
    revision: grant.revision,
    device: grant.device,
    actorScope: actorScopeOf(task),
    project: (task.meta.project ?? "").trim() || null,
    trust: task.trust,
    ceiling: task.ceiling,
    hostFrame: task.meta.talkFrameId ?? null,
  };
}

function attemptRecord(attempt: Attempt | null, fallbackGrant: Grant, purpose: string): RequestEvidenceAttempt {
  if (!attempt) {
    return {
      attemptId: "",
      runId: null,
      at: Date.now(),
      purpose,
      seq: 0,
      state: "none",
      scopes: [...fallbackGrant.scopes],
      caps: { ...fallbackGrant.caps },
      knowledge: fallbackGrant.knowledge,
      grantDigest: grantDigest(fallbackGrant),
      permission: permissionDigest(fallbackGrant),
    };
  }
  return {
    attemptId: attempt.attemptId,
    runId: attempt.runId,
    at: attempt.issuedAt,
    purpose,
    seq: attempt.seq,
    state: attempt.state,
    scopes: [...attempt.scopes],
    caps: { ...attempt.caps },
    knowledge: attempt.knowledge,
    trust: db().task(attempt.taskId)?.trust,
    grantDigest: attempt.grantDigest,
    permission: permissionDigest(fallbackGrant),
  };
}

function parse(data: string): RequestEvidence | null {
  try {
    const value = JSON.parse(data) as RequestEvidence;
    return value?.version === 1 && typeof value.key === "string" ? value : null;
  } catch {
    return null;
  }
}

function readRow(key: string): RequestEvidence | null {
  try {
    const row = handle().query("SELECT data FROM request_evidence WHERE request_key = ?").get(key) as { data: string } | null;
    return row ? parse(row.data) : null;
  } catch {
    return null;
  }
}

function readByTrace(taskId: string, traceId: string): RequestEvidence | null {
  try {
    const row = handle().query("SELECT data FROM request_evidence WHERE task_id = ? AND trace_id = ? ORDER BY updated_at DESC LIMIT 1").get(taskId, traceId) as { data: string } | null;
    return row ? parse(row.data) : null;
  } catch {
    return null;
  }
}

function write(record: RequestEvidence): RequestEvidence {
  return handle().transaction(() => writeRecord(record))();
}

function writeRecord(record:RequestEvidence):RequestEvidence {
  const next: RequestEvidence = { ...record, updatedAt: Date.now(), revision: record.revision + 1 };
  const written = handle().query(
      `INSERT INTO request_evidence (request_key, task_id, root_id, trace_id, person_row_id, updated_at, revision, data)
       VALUES ($key, $task, $root, $trace, $row, $updated, $revision, $data)
       ON CONFLICT(request_key) DO UPDATE SET task_id = $task, root_id = $root, trace_id = $trace,
         person_row_id = $row, updated_at = $updated, revision = $revision, data = $data
         WHERE task_id=$task AND revision=$revision-1`,
    ).run({
      key: next.key,
      task: next.taskId,
      root: next.rootId,
      trace: next.traceId,
      row: next.personRowId,
      updated: next.updatedAt,
      revision: next.revision,
      data: JSON.stringify(next),
    });
  if (written.changes!==1) throw Error('Stale request evidence revision');
  const last = next.attempts.at(-1);
  if (last) {
    const result=handle().query(`INSERT INTO request_producer VALUES (?,?,?)
      ON CONFLICT(attempt_id) DO UPDATE SET request_key=excluded.request_key
      WHERE request_key=excluded.request_key AND task_id=excluded.task_id`).run(last.attemptId,next.taskId,next.key);
    if(result.changes!==1) throw Error('Attempt already belongs to a different request');
  }
  return next;
}

/**
 * The identity of one logical request.
 *
 * A trace is the strongest identity. A card answer or a boot recovery carries no new trace, so the
 * visible person row that opened the conversation is the durable fallback. A task with neither keeps
 * a goal-derived key, which is stable for the task but never shared with another conversation.
 */
export function requestEvidenceKey(task: Task, identity: RequestEvidenceIdentity = {}): string {
  if (identity.traceId) return `trace:${task.id}:${identity.traceId}`;
  const personRow = identity.personRowId ?? task.meta.personRowId ?? null;
  if (personRow !== null && Number.isInteger(Number(personRow)) && Number(personRow) > 0) return `row:${task.id}:${Number(personRow)}`;
  try {
    const open = openTracesForTask(task.id);
    if (open.length) return `trace:${task.id}:${open[0]!.traceId}`;
  } catch {
    // The fallback below only needs to be stable, not authoritative.
  }
  return `task:${task.id}:${digest(task.goal).slice(0, 16)}`;
}

/** Read one request's record without creating it. */
export function readRequestEvidence(task: Task, key: string): RequestEvidence | null {
  const record = readRow(key);
  return record && record.taskId === task.id ? record : null;
}

export function latestRequestEvidenceForTask(taskId: string): RequestEvidence | null {
  try {
    const row = handle().query("SELECT data FROM request_evidence WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1").get(taskId) as { data: string } | null;
    return row ? parse(row.data) : null;
  } catch {
    return null;
  }
}

export function producerRequestKey(taskId:string, attemptId:string):string|null {
  const row=handle().query('SELECT request_key FROM request_producer WHERE task_id=? AND attempt_id=?').get(taskId,attemptId) as {request_key:string}|null;
  return row?.request_key ?? null;
}

/** A named producer can only consume the record that actually admitted it. */
export function requestEvidenceForAttempt(taskId: string, attemptId: string | null | undefined): RequestEvidence | null {
  if(!attemptId) return null;
  const attempt=attemptById(attemptId);
  if(!attempt || attempt.taskId!==taskId) return null;
  const key=producerRequestKey(taskId,attemptId);
  const record=key ? readRow(key) : null;
  return record?.taskId===taskId && record.attempts.some(a=>a.attemptId===attemptId) ? record : null;
}

export interface BeginRequestEvidenceInput {
  key?: string;
  identity?: RequestEvidenceIdentity;
  attemptId?: string | null;
  purpose: string;
  /** The request text, used only to compute a digest. It is never stored. */
  requestText: string;
  grant?: Grant;
}

/**
 * Open or re-open the record for this logical request.
 *
 * The first call freezes the authority and the request's identity. A continue or rework on the same
 * key only adds an attempt and returns the same frozen needs; it cannot widen the scope or replace
 * the reading from which the first answer was built.
 */
export function beginRequestEvidence(task: Task, input: BeginRequestEvidenceInput): RequestEvidence {
  const key = input.key ?? requestEvidenceKey(task, input.identity);
  const grant = input.grant ?? effectiveGrant(task).grant;
  const attempt = input.attemptId ? attemptById(input.attemptId) : null;
  if (attempt && (attempt.taskId!==task.id || (attempt.traceId && input.identity?.traceId && attempt.traceId!==input.identity.traceId))) throw Error('Attempt request identity mismatch');
  const existing = readRow(key);
  if (existing && existing.taskId === task.id) {
    const next: RequestEvidence = { ...existing, lastInputDigest: digest(input.requestText) };
    if (input.identity?.cardId) next.cardId = input.identity.cardId;
    if (input.identity?.traceId && !next.traceId) next.traceId = input.identity.traceId;
    if (attempt && !next.attempts.some((entry) => entry.attemptId === attempt.attemptId)) {
      next.attempts = [...next.attempts, attemptRecord(attempt, grant, input.purpose)].slice(-LIMITS.attempts);
      // A new attempt is another try, not the older try's delivered or blocked result.
      next.delivery = { status: "pending", at: null, attemptId: null, runId: null, reason: null };
    }
    return write(next);
  }
  const now = Date.now();
  const traceId=input.identity?.traceId ?? attempt?.traceId ?? null;
  const trace=traceId ? traceById(traceId) : null;
  const person=traceId ? db().db.query("SELECT id FROM thread WHERE task_id=? AND trace_id=? AND author='person' ORDER BY id DESC LIMIT 1").get(task.id,traceId) as {id:number}|null : null;
  const record: RequestEvidence = {
    version: 1,
    key,
    taskId: task.id,
    rootId: rootOf(task).id,
    traceId,originTrace:trace?.originTrace??null,
    personRowId: person?.id ?? (input.identity?.personRowId !== undefined && input.identity?.personRowId !== null
      ? Number(input.identity.personRowId)
      : (task.meta.personRowId ? Number(task.meta.personRowId) : null)),
    cardId: input.identity?.cardId ?? trace?.cardId ?? null,
    requestDigest: digest(input.requestText),
    lastInputDigest: digest(input.requestText),
    authorization: authorizationOf(task, grant),
    needs: { request: null, plugin: null, memory: null, projectRead: null, output: undefined },
    reads: [],
    batches: [],
    attempts: attempt ? [attemptRecord(attempt, grant, input.purpose)] : [],
    failures: [],
    delivery: { status: "pending", at: null, attemptId: null, runId: null, reason: null },
    createdAt: now,
    updatedAt: now,
    revision: 0,
  };
  return write(record);
}

function locate(task: Task, key?: string | null): RequestEvidence | null {
  return key ? readRequestEvidence(task, key) : latestRequestEvidenceForTask(task.id);
}

export function requestOutputDigest(output:OutputRequest):string {
  return digest(JSON.stringify(output,Object.keys(output).sort()));
}

/** Freeze the request-side reading once. A later attempt reads it instead of asking again. */
export function recordRequestNeeds(
  task: Task,
  key: string,
  patch: Partial<Omit<RequestEvidenceNeeds, "request">> & { request?: TalkRequestSemantics | null },
): RequestEvidence | null {
  const record = readRequestEvidence(task, key);
  if (!record) return null;
  const needs = { ...record.needs };
  if (patch.request && !needs.request) {
    const {needsMaterial,refersToFile,wantsImage,conferenceSchedule,recallEarlierConversation,previousValue}=patch.request;
    // projectOverview is a verbatim copy. Its validated scope is stored separately.
    needs.request = {needsMaterial,refersToFile,wantsImage,conferenceSchedule,recallEarlierConversation,
      ...(recallEarlierConversation && patch.request.noteMethod ? {noteMethod:patch.request.noteMethod}:{}),
      ...(patch.request.calculatedCount?{calculatedCount:true as const,
        ...(patch.request.countUnitSpan?{countUnitSpan:{...patch.request.countUnitSpan}}:{})}:{})};
    if (previousValue) needs.historicalSelection=digest(JSON.stringify(previousValue));
  }
  if (patch.inlineTool !== undefined && needs.inlineTool === undefined) needs.inlineTool = patch.inlineTool;
  if (patch.plugin !== undefined && needs.plugin === null) needs.plugin = patch.plugin;
  if (patch.memory !== undefined && needs.memory === null) needs.memory = patch.memory;
  if (patch.projectRead !== undefined && needs.projectRead === null) needs.projectRead = patch.projectRead;
  if (patch.output !== undefined && needs.output === undefined) {
    const output=patch.output;
    if (output) {
      const {language,lines,sentences,maxWords,maxChars,titleDoiOnly}=output;
      needs.output={language,lines,sentences,maxWords,maxChars,titleDoiOnly};
      needs.outputDigest=requestOutputDigest(output);
    } else needs.output=null;
  }
  const unchanged = JSON.stringify(needs) === JSON.stringify(record.needs);
  return unchanged ? record : write({ ...record, needs });
}

/** Attach the run this attempt actually started to the request's attempt row. */
export function recordRequestRun(task: Task, key: string, attemptId: string | null, runId: string | null): RequestEvidence | null {
  const record = readRequestEvidence(task, key);
  if (!record || !attemptId) return record;
  const index = record.attempts.findIndex((entry) => entry.attemptId === attemptId);
  if (index < 0) {
    const attempt = attemptById(attemptId);
    if (!attempt) return record;
    record.attempts = [...record.attempts, attemptRecord(attempt, effectiveGrant(task).grant, "run")].slice(-LIMITS.attempts);
  } else {
    record.attempts[index] = { ...record.attempts[index]!, runId: runId ?? record.attempts[index]!.runId };
  }
  return write(record);
}

/**
 * Advance a note's recorded version in the active request after an authorized
 * self-mutation committed by this run so delivery revalidation sees the new version.
 */
export function advanceRequestNoteVersion(task: Task, key: string, noteId: string, nextVersion: string): RequestEvidence | null {
  const record = readRequestEvidence(task, key);
  if (!record) return null;
  const live = longNotes().find(n => n.id === noteId && String(n.version) === nextVersion);
  if (!live) return record;
  const rewrite = (list: SessionRead[]) => list.map(r => (r.kind === 'note' && r.id === noteId ? { kind: 'note' as const, id: noteId, version: nextVersion } : r));
  const reads = rewrite(record.reads);
  const batches = record.batches.map(b => b.reads.some(r=>r.kind==='note' && r.id===noteId && Number(r.version)+1===Number(nextVersion))
    ? {...b, committedHeads:{...b.committedHeads,[noteId]:nextVersion}} : b);
  return write({ ...record, reads, batches });
}

export interface RecordRequestReadsOptions {
  source?: RequestEvidenceReadSource;
  callId?:string;
  attemptId?: string | null;
  runId?: string | null;
  complete?: boolean;
  /** A bounded code when the read did not finish. Never the read text. */
  reason?: string | null;
}

/** Persist what this attempt actually read, with the version that made it usable. */
export function recordRequestReads(
  task: Task,
  key: string,
  reads: readonly SessionRead[],
  options: RecordRequestReadsOptions = {},
): RequestEvidence | null {
  const record = readRequestEvidence(task, key);
  if (!record) return null;
  const fresh = uniqueReads(reads);
  const batch: RequestEvidenceReadBatch = {
    attemptId: options.attemptId ?? null,
    runId: options.runId ?? null,
    source: options.source ?? "run",
    ...(options.callId?{callId:options.callId}:{}),
    at: Date.now(),
    complete: options.complete !== false,
    reason: options.complete === false ? safeCode(options.reason, "incomplete") : null,
    reads: fresh,
  };
  // An empty complete batch claims nothing; an empty incomplete batch is exactly the fact that a
  // read did not finish and must be recorded.
  if (!batch.reads.length && batch.complete) return record;
  const batches = [...record.batches, batch];
  return write({ ...record, reads: mergeReads(record.reads, fresh), batches });
}

/** Record a rejection, timeout or technical failure by code. No message, prompt or answer text. */
export function recordRequestFailure(
  task: Task,
  key: string,
  failure: Omit<RequestEvidenceFailure, "at" | "runId" | "attemptId"> & { at?: number; runId?: string | null; attemptId?: string | null },
): RequestEvidence | null {
  const record = readRequestEvidence(task, key);
  if (!record) return null;
  const entry: RequestEvidenceFailure = {
    at: failure.at ?? Date.now(),
    attemptId: failure.attemptId ?? null,
    runId: failure.runId ?? null,
    kind: failure.kind,
    check: failure.check ? safeCode(failure.check, "check") : null,
    code: safeCode(failure.code, "unknown"),
  };
  return write({ ...record, failures: [...record.failures, entry].slice(-LIMITS.failures) });
}

/** Convenience for an executor/tool hook that only knows its task. */
export function recordRequestFailureForTask(
  task: Task,
  failure: Omit<RequestEvidenceFailure, "at" | "runId" | "attemptId"> & { at?: number; runId?: string | null; attemptId?: string | null },
): RequestEvidence | null {
  const record = failure.attemptId ? requestEvidenceForAttempt(task.id,failure.attemptId) : latestRequestEvidenceForTask(task.id);
  return record ? recordRequestFailure(task, record.key, failure) : null;
}

export interface RequestEvidenceCheckOptions {
  /** The attempt that produced the result being checked. */
  attemptId?: string | null;
  /**
   * `resume` verifies authority and versions without requiring the producing attempt to still be
   * live; `delivery` and `report` also require that no newer attempt has superseded it.
   */
  stage?: "resume" | "delivery" | "report";
}

function lostPermissions(recorded: RequestEvidenceAuthorization, current: RequestEvidenceAuthorization): string[] {
  const lost: string[] = [];
  const scopes = new Set(current.scopes);
  for (const scope of recorded.scopes) if (!scopes.has(scope)) lost.push(`scope ${scope}`);
  for (const cap of Object.keys(recorded.caps) as Capability[]) {
    if (recorded.caps[cap] && !current.caps[cap]) lost.push(`capability ${cap}`);
  }
  if (recorded.knowledge && !current.knowledge) lost.push("knowledge");
  return lost;
}

/**
 * Whether the result built under this request may still be delivered.
 *
 * Fails closed on: a changed or withdrawn permission, a request device/scope/project/frame change,
 * a stored read whose version moved or disappeared, a read that explicitly did not finish, and a
 * newer attempt that now owns the task. It never repairs the text and never widens the scope.
 */
// Preserve the original ceiling. Only the exact write loan confirmed on this
// request can authorize a subsequent attempt, and only while it is still live.
export function bindApprovedWrite(task:Task,key:string,delegationId:string) {
  const record=readRequestEvidence(task,key);
  if(!record || task.parentId || record.authorization.caps.write || latestRequestEvidenceForTask(task.id)?.key!==key) return;
  const grant=effectiveGrant(task).grant;
  if(!grant.caps.write || permissionDigest({...grant,caps:{...grant.caps,write:false}})!==record.authorization.permission) return;
  write({...record,approvedWrite:{delegationId,permission:permissionDigest(grant),afterSeq:attempts(task.id)[0]?.seq??0}});
}

export function requestEvidenceProblem(
  task: Task,
  keyOrRecord: string | RequestEvidence,
  options: RequestEvidenceCheckOptions = {},
): RequestEvidenceCheck {
  const record = typeof keyOrRecord === "string" ? readRequestEvidence(task, keyOrRecord) : keyOrRecord;
  if (!record || record.taskId !== task.id) return { ok: false, reasons: ['missing request evidence'], record: null };
  const reasons: string[] = [];
  if(task.meta.actorDevice?.startsWith('d_') && !stillAuthorized({device:task.meta.actorDevice,scope:task.meta.actorScope as 'full'|'standard'|'notify'})) reasons.push('device authorization changed');
  const current = authorizationOf(task, effectiveGrant(task).grant);
  const recorded = record.authorization;
  const attemptId = options.attemptId ?? record.delivery.attemptId ?? record.attempts.at(-1)?.attemptId ?? null;
  const named = attemptId ? record.attempts.find((entry) => entry.attemptId === attemptId) ?? null : null;
  const stage = options.stage ?? "delivery";
  const approved=record.approvedWrite;
  const approvedWrite=!!(approved && named && !task.parentId && named.seq>approved.afterSeq && named.caps.write &&
    named.permission===approved.permission && current.permission===approved.permission &&
    validFor(task.id).some(d=>d.id===approved.delegationId && d.fromTaskId===PERSON && d.by==='person' &&
      d.workspace===task.cwd && d.issuedAt<=named.at && d.caps.length===1 && d.caps[0]==='write'));
  if (named) {
    // The producing attempt is the authority that matters. A narrowed live grant can still serve a
    // new attempt opened after the change, but the same attempt must not deliver old work under a
    // permission it was not issued with.
    if (named.permission !== current.permission) {
      const lost = lostPermissions({
        permission: named.permission, grant: named.grantDigest, role: recorded.role, scopes: named.scopes,
        caps: named.caps, knowledge: named.knowledge, revision: recorded.revision, device: recorded.device,
        actorScope: recorded.actorScope, project: recorded.project, trust: recorded.trust,
        ceiling: recorded.ceiling, hostFrame: recorded.hostFrame,
      }, current);
      reasons.push(lost.length
        ? `the attempt's permission changed: ${lost.join(", ")}`
        : `the attempt's permission revision or identity changed (${named.permission} → ${current.permission})`);
    }
    // An attempt may take less than the request's frozen upper bound, never more.
    const widened: string[] = [];
    const upperScopes = new Set(recorded.scopes);
    for (const scope of named.scopes) if (!upperScopes.has(scope)) widened.push(`scope ${scope}`);
    for (const cap of Object.keys(named.caps) as Capability[]) if (named.caps[cap] && !recorded.caps[cap] && !(cap==='write' && approvedWrite)) widened.push(`capability ${cap}`);
    if (named.knowledge && !recorded.knowledge) widened.push("knowledge");
    if (widened.length) reasons.push(`the attempt exceeded the request's authorization: ${widened.join(", ")}`);
  } else if (recorded.permission !== current.permission) {
    const lost = lostPermissions(recorded, current);
    reasons.push(lost.length
      ? `the request's permission changed: ${lost.join(", ")}`
      : `the request's permission revision or identity changed (${recorded.permission} → ${current.permission})`);
  }
  if (recorded.actorScope !== current.actorScope) reasons.push(`the request's actor scope changed (${recorded.actorScope} → ${current.actorScope})`);
  if (recorded.device !== current.device) reasons.push("the request's device changed");
  if (recorded.project !== current.project) reasons.push(`the request's project changed (${recorded.project ?? "none"} → ${current.project ?? "none"})`);
  // Triage starts at read trust. A routed worker is allowed its own issued
  // capabilities within the original ceiling. A later trust change on that
  // same attempt still invalidates it.
  const routed = task.meta.triageMode==='dispatch' && task.meta.triageDone==='1' && recorded.role==='host' &&
    current.trust===named?.trust && TRUSTS.indexOf(current.trust)<=TRUSTS.indexOf(recorded.ceiling);
  if (recorded.trust !== current.trust && !routed) reasons.push(`the request's trust changed (${recorded.trust} → ${current.trust})`);
  if (recorded.ceiling !== current.ceiling) reasons.push(`the request's ceiling changed (${recorded.ceiling} → ${current.ceiling})`);
  if (recorded.hostFrame !== null && current.hostFrame !== recorded.hostFrame) reasons.push("the Host frame this request was checked under changed");

  if (stage !== "resume" && attemptId) {
    if (!named) reasons.push("this result's attempt is not recorded for the request");
    const live = attemptById(attemptId);
    if (!live) reasons.push("the attempt this result was produced by no longer exists");
    else {
      if (live.state === "revoked") reasons.push("the permission for the attempt that produced this result was revoked");
      if (live.state === "expired") reasons.push("the attempt that produced this result expired");
    }
    const latest = attempts(task.id)[0] ?? null;
    if (latest && latest.attemptId !== attemptId) reasons.push(`a newer attempt (${latest.attemptId}) has superseded the result's attempt (${attemptId})`);
  }

  if (named && (named.purpose==='rework' || named.purpose==='verify') && recorded.permission!==named.permission && !approvedWrite) {
    reasons.push('the request permission changed before prior evidence could be reused');
  }
  const batches = stage==='resume' || named?.purpose==='rework' || named?.purpose==='verify' ? record.batches : attemptId
    ? record.batches.filter((batch) => batch.attemptId === attemptId)
    : record.batches.slice(-1);
  let catalog:ReturnType<typeof longNotes>|undefined;
  const notes=()=>catalog??=longNotes();
  const grant=effectiveGrant(task).grant;
  const verifyHistory=historyReadCheck(task.id);
  const checked = new Set<string>();
  for (const batch of batches) {
    if (!batch.complete) reasons.push(`the request's ${batch.source} read did not finish${batch.reason ? ` (${batch.reason})` : ""}`);
    for (const original of batch.reads) {
      const next = original.kind === 'note' ? batch.committedHeads?.[original.id] : undefined;
      const read = next && original.kind === 'note' && Number(next) === Number(original.version)+1
        ? {kind:'note' as const,id:original.id,version:next} : original;
      const ref = `${read.kind}:${read.id}@v${read.version}`;
      if (checked.has(ref)) continue;
      checked.add(ref);
      const problem = sessionReadProblem(read,notes) ?? verifyHistory(read);
      if (problem) reasons.push(`read ${ref}: ${problem}`);
      if (!problem && read.kind==='message' && !task.parentId && task.role==='chat') {
        const row=db().threadRow(Number(read.id));
        const owner=row?.taskId && db().task(row.taskId);
        if(owner && owner.rootId!==task.id && !talkAllowsRoot({...grant,talkRecall:record.needs.request?.recallEarlierConversation===true},owner.rootId)) reasons.push('prior conversation no longer authorized');
      }
    }
  }
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)], record };
}

/** Record how this request ended: delivered, or blocked with a code. */
export function markRequestDelivery(
  task: Task,
  key: string,
  input: { status: RequestEvidenceStatus; attemptId?: string | null; runId?: string | null; reason?: string | null },
): RequestEvidence | null {
  const record = readRequestEvidence(task, key);
  if (!record) return null;
  return write({
    ...record,
    delivery: {
      status: input.status,
      at: Date.now(),
      attemptId: input.attemptId ?? record.delivery.attemptId ?? record.attempts.at(-1)?.attemptId ?? null,
      runId: input.runId ?? record.delivery.runId ?? record.attempts.at(-1)?.runId ?? null,
      reason: input.status === "delivered" ? null : safeCode(input.reason, "blocked"),
    },
  });
}

/** Forget one task's request records, for permanent deletion hooks and tests. */
export function forgetRequestEvidenceTasks(taskIds: readonly string[]): number {
  if (!taskIds.length) return 0;
  const marks = taskIds.map(() => '?').join(',');
  handle().query(`DELETE FROM request_producer WHERE request_key IN (SELECT request_key FROM request_evidence WHERE task_id IN (${marks}) OR root_id IN (${marks}))`).run(...taskIds,...taskIds);
  return handle().query(`DELETE FROM request_evidence WHERE task_id IN (${marks}) OR root_id IN (${marks})`).run(...taskIds,...taskIds).changes;
}

/** Visible for tests and diagnostics: the digest a request text contributes. */
export function requestTextDigest(text: string): string {
  return digest(text);
}
