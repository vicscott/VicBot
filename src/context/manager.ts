import { boundProject, sourceCurrent } from '../memory/access';
import {projectEvidence, type EvidenceCall} from './code-evidence';
import { db } from '../store';
import { captureToolRead } from '../governance/read-ledger';
import type { PromptKind, Task } from '../types';
import { effectiveConversation } from './talk-frame';
import { partitionEvidence } from './chair-edits';
import { grantForContext, grantForTask, permissionDigest, type Grant } from './scope';
import { historyAccess } from './history-access';
import { longNotes, longNote, searchMemory, withNoteSnapshot } from '../wake/memory';
import { memoryObjectId, recordMemoryDependency, versionRef } from '../memory/core';
import { isRecallAllowedForTurn } from './recall-policy';
import { readableConversation } from './talk-history';
import { retrieve } from '../knowledge/retrieve';
import { matchSearchQuery } from '../search';
import { cosine, vectorize } from '../semantic';
import { modelVersion as currentModelVersion } from '../bots/model-manager';

export type WorkingFactKind = 'fact' | 'goal' | 'object' | 'constraint' | 'assumption' | 'decision' | 'todo';
export type WorkingFactStatus = 'current' | 'temporary' | 'superseded' | 'withdrawn' | 'invalidated' | 'expired' | 'removed';

export interface WorkingDependencyRef {
  kind: 'fact' | 'note' | 'message' | 'attachment' | 'source' | 'wiki';
  id: string;
  version?: string;
}

export interface WorkingFactItem {
  id: string;
  kind: WorkingFactKind;
  object?: string;
  field: string;
  label: string;
  value: string;
  unit?: string;
  sourceRow?: number;
  row?: number;
  sourceRef?: string;
  scope: 'turn' | 'conversation';
  version: number;
  status: WorkingFactStatus;
  statusReason?: string;
  supersededBy?: string;
  derivedFrom?: string[];
  dependencies?: WorkingDependencyRef[];
  originRow?: number;
  expiresAt?: number | null;
  authorization?: 'session' | 'host-only';
}

export interface WorkingStateRecord {
  conversationId: string;
  taskId: string | null;
  sourceVersion: string;
  summary: string;
  focus: string;
  topics: string[];
  facts: Array<{
    label: string;
    value: string;
    status: WorkingFactStatus;
    row?: number;
    id?: string;
    kind?: WorkingFactKind;
    object?: string;
    field?: string;
    unit?: string;
    sourceRow?: number;
    sourceRef?: string;
    scope?: 'turn' | 'conversation';
    version?: number;
    statusReason?: string;
    supersededBy?: string;
    derivedFrom?: string[];
    dependencies?: WorkingDependencyRef[];
    originRow?: number;
    expiresAt?: number | null;
    authorization?: 'session' | 'host-only';
  }>;
  updatedAt: number;
}

export interface WarmMemoryHit {
  id: string;
  title: string;
  version: number;
  snippet: string;
  source: string | null;
  project: string;
}

export interface WarmContext {
  stamp: string;
  taskId: string;
  conversationId: string | null;
  revision: string;
  permission: string;
  memoryEpoch: string;
  preparedAt: number;
  workingState: WorkingStateRecord | null;
  recentSummary: string;
  focusRow: number | null;
  focusExcerpt: string;
  openCards: Array<{ id: string; kind: string; title: string; body: string; allowText: boolean }>;
  files: Array<{ id: string; version: number; status: string }>;
  evidence: ReturnType<typeof partitionEvidence>;
}

export interface ParallelTurnPrep {
  startedAt: number;
  finishedAt: number;
  cacheHit: boolean;
  snapshot: Snapshot | null;
  warm: WarmContext | null;
  memoryHits: WarmMemoryHit[];
  knowledgeHits: Array<{ kind: string; id: string; title: string; snippet: string; version: string }>;
  relatedConversations: Array<{ conversationId: string; taskId: string; title: string; messageId: number; source: string }>;
  versionValid: boolean;
}

export interface OrganizedEvidence {
  version: string;
  ok: boolean;
  calls: number;
  sources: Array<{ kind: string; id: string; version?: string; title?: string }>;
  gaps: string[];
  summary: unknown;
}

// Per-store bounded LRU cache for Stage 1 warm context, keyed by taskId.
// Every lookup verifies the live composite stamp (permissions, conversation
// revision, live memory versions, open cards, and model version), so any
// revocation, edit, or card state change invalidates the entry immediately.
const WARM_CACHE_MAX = 64;
const warmCaches = new WeakMap<object, Map<string, WarmContext>>();

function cacheForStore(): Map<string, WarmContext> {
  const store = db();
  let map = warmCaches.get(store);
  if (!map) {
    map = new Map();
    warmCaches.set(store, map);
  }
  return map;
}

export function invalidateContextCache(taskId?: string): void {
  const map = cacheForStore();
  if (taskId) map.delete(taskId);
  else map.clear();
}

export function memoryEpochDigest(): string {
  const sql = db().db;
  const backend = sql.query('SELECT backend FROM long_note_control WHERE singleton=1').get() as {backend:string}|null;
  if (backend?.backend === 'sqlite') {
    return new Bun.CryptoHasher('sha256').update(JSON.stringify(sql.query('SELECT id,version FROM long_note_head ORDER BY id').all())).digest('hex').slice(0,16);
  }
  const notes = longNotes();
  const sig = notes.map(n => `${n.id}:${n.version}:${n.recall ? 1 : 0}:${n.deleted ? 1 : 0}`).join('|');
  return new Bun.CryptoHasher('sha256').update(sig).digest('hex').slice(0, 16);
}

function openCardsSummary(taskId: string): WarmContext['openCards'] {
  return db().cards({ taskId, open: true }).map(card => ({
    id: card.id,
    kind: card.kind,
    title: card.title,
    body: card.body.slice(0, 400),
    allowText: !!card.allowText,
  }));
}

export function readWorkingState(conversationId: string | null): WorkingStateRecord | null {
  if (!conversationId) return null;
  try {
    const sql = db().db;
    if (!sql.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_working_state'").get()) return null;
    const row = sql.query(
      'SELECT conversation_id, task_id, source_version, summary, focus, topics, facts, updated_at FROM conversation_working_state WHERE conversation_id=?',
    ).get(conversationId) as {
      conversation_id: string; task_id: string | null; source_version: string;
      summary: string; focus: string; topics: string; facts: string; updated_at: number;
    } | null;
    if (!row) return null;
    return {
      conversationId: row.conversation_id,
      taskId: row.task_id,
      sourceVersion: row.source_version,
      summary: row.summary,
      focus: row.focus,
      topics: JSON.parse(row.topics || '[]'),
      facts: JSON.parse(row.facts || '[]'),
      updatedAt: row.updated_at,
    };
  } catch {
    return null;
  }
}

export function saveWorkingState(record: Omit<WorkingStateRecord, 'updatedAt'>): void {
  try {
    const sql = db().db;
    if (!sql.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_working_state'").get()) return;
    // BUG-06 fix: NEVER slice or truncate persisted authoritative facts!
    // Persist the complete fact ledger durably; only model inputs are pruned dynamically.
    sql.query(`INSERT INTO conversation_working_state(conversation_id, task_id, source_version, summary, focus, topics, facts, updated_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        task_id=excluded.task_id,
        source_version=excluded.source_version,
        summary=excluded.summary,
        focus=excluded.focus,
        topics=excluded.topics,
        facts=CASE WHEN excluded.facts='[]' AND conversation_working_state.facts<>'[]'
          THEN conversation_working_state.facts ELSE excluded.facts END,
        updated_at=excluded.updated_at`)
      .run(
        record.conversationId,
        record.taskId,
        record.sourceVersion,
        record.summary.slice(0, 2_000),
        record.focus.slice(0, 400),
        JSON.stringify(record.topics.slice(0, 16)),
        JSON.stringify(record.facts),
        Date.now(),
      );
    if (record.taskId) invalidateContextCache(record.taskId);
  } catch {
    // Working state is derived cache and can always be rebuilt from raw thread rows.
  }
}

/**
 * BUG-05 fix: Auxiliary data (summary, focus, topics) is maintained separately from
 * authoritative working facts. Background jobs calling this NEVER overwrite or clear `facts`,
 * and enforce a version check against the live conversation revision.
 */
export function saveAuxiliaryWorkingState(record: {
  conversationId: string;
  taskId: string | null;
  sourceVersion: string;
  summary: string;
  focus: string;
  topics: string[];
}): boolean {
  try {
    const sql = db().db;
    if (!sql.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_working_state'").get()) return false;
    if (record.taskId) {
      const task = db().task(record.taskId);
      const view = task ? effectiveConversation(task) : null;
      if (view && view.revision !== record.sourceVersion && String(task?.updatedAt ?? '') !== record.sourceVersion) {
        return false;
      }
    }
    const existing = readWorkingState(record.conversationId);
    const preservedFacts = existing?.facts ?? [];
    sql.query(`INSERT INTO conversation_working_state(conversation_id, task_id, source_version, summary, focus, topics, facts, updated_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        task_id=excluded.task_id,
        source_version=excluded.source_version,
        summary=CASE WHEN excluded.summary<>'' THEN excluded.summary ELSE conversation_working_state.summary END,
        focus=CASE WHEN excluded.focus<>'' THEN excluded.focus ELSE conversation_working_state.focus END,
        topics=CASE WHEN excluded.topics<>'[]' THEN excluded.topics ELSE conversation_working_state.topics END,
        updated_at=excluded.updated_at`)
      .run(
        record.conversationId,
        record.taskId,
        record.sourceVersion,
        record.summary.slice(0, 2_000),
        record.focus.slice(0, 400),
        JSON.stringify(record.topics.slice(0, 16)),
        JSON.stringify(preservedFacts),
        Date.now(),
      );
    if (record.taskId) invalidateContextCache(record.taskId);
    return true;
  } catch {
    return false;
  }
}

/**
 * BUG-05 fix: Version-checked incremental merge for background state refinement.
 * Appends only non-conflicting new facts; NEVER overwrites or removes existing
 * authoritative facts committed by Host / Code Mode.
 */
export function appendWorkingStateIncrement(opts: {
  conversationId: string;
  taskId: string | null;
  expectedSourceVersion: string;
  summary?: string;
  focus?: string;
  topics?: string[];
  addFacts?: Array<{ label: string; field?: string; value: string; status?: 'current' | 'temporary'; row?: number }>;
}): boolean {
  try {
    const sql = db().db;
    if (!sql.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_working_state'").get()) return false;
    if (opts.taskId) {
      const task = db().task(opts.taskId);
      const view = task ? effectiveConversation(task) : null;
      if (view && view.revision !== opts.expectedSourceVersion && String(task?.updatedAt ?? '') !== opts.expectedSourceVersion) {
        return false;
      }
    }
    const existing = readWorkingState(opts.conversationId);
    const currentFacts = normalizeWorkingFacts(existing?.facts);
    const activeFieldKeys = new Set<string>();
    for (const f of currentFacts) {
      if (f.status !== 'current' && f.status !== 'temporary') continue;
      activeFieldKeys.add(`${(f.object ?? '').toLowerCase()}::${f.field.toLowerCase()}`);
      activeFieldKeys.add(f.field.toLowerCase());
      activeFieldKeys.add(f.label.toLowerCase());
    }
    const nextFacts: WorkingFactItem[] = [...currentFacts];
    for (const candidate of opts.addFacts ?? []) {
      const field = (candidate.field ?? candidate.label).trim().slice(0, 80);
      const value = candidate.value.trim().slice(0, 400);
      if (!field || !value) continue;
      const bareKey = field.toLowerCase();
      if (activeFieldKeys.has(`::${bareKey}`) || activeFieldKeys.has(bareKey)) continue; // NEVER overwrite an existing authoritative fact!
      activeFieldKeys.add(`::${bareKey}`);
      activeFieldKeys.add(bareKey);
      nextFacts.push({
        id: `wf_bg_${Date.now().toString(36)}_${(nextFacts.length + 1).toString(36)}`,
        kind: 'fact',
        field,
        label: field,
        value,
        ...(candidate.row !== undefined ? { sourceRow: candidate.row, row: candidate.row, sourceRef: `row:${candidate.row}` } : {}),
        scope: 'conversation',
        version: 1,
        status: candidate.status === 'temporary' ? 'temporary' : 'current',
        authorization: 'session',
      });
    }
    saveWorkingState({
      conversationId: opts.conversationId,
      taskId: opts.taskId,
      sourceVersion: opts.expectedSourceVersion,
      summary: opts.summary?.trim() || existing?.summary || '',
      focus: opts.focus?.trim() || existing?.focus || '',
      topics: opts.topics?.length ? opts.topics : (existing?.topics ?? []),
      facts: nextFacts,
    });
    return true;
  } catch {
    return false;
  }
}

function buildLocalSummary(inputs: ReadonlyArray<{ row: number; text: string }>): string {
  if (!inputs.length) return '';
  return inputs.slice(-4).map(item => item.text.trim().slice(0, 180)).join(' | ').slice(0, 800);
}

function computeWarmStamp(task: Task, revision: string, openCards: WarmContext['openCards'], modelVer: string | null): string {
  const payload = {
    task: task.id,
    status: task.status,
    project: task.meta.project ?? null,
    permission: permissionDigest(grantForTask(task)),
    revision,
    memoryEpoch: memoryEpochDigest(),
    cards: openCards,
    modelVer,
  };
  return new Bun.CryptoHasher('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Stage 1: Warm an existing Talk's context cache before the next message arrives
 * (when opening a Talk or immediately after delivering a reply).
 * Strictly read-only, permission-bounded, and version-stamped.
 */
export function warmConversationContext(taskId: string): WarmContext | null {
  const live = db().task(taskId);
  if (!live || live.parentId || live.meta.actorScope === 'notify' || live.status === 'cancelled' || live.meta.mergedInto) return null;
  const view = effectiveConversation(live);
  if (!view) return null;
  const openCards = openCardsSummary(live.id);
  const modelVer = (() => { try { return currentModelVersion(); } catch { return null; } })();
  const stamp = computeWarmStamp(live, view.revision, openCards, modelVer);
  const cache = cacheForStore();
  const existing = cache.get(live.id);
  if (existing && existing.stamp === stamp) return existing;

  const evidence = partitionEvidence(view.inputs, view.edits.retired);
  const conversationId = view.rows.at(-1)?.conversationId ?? null;
  const activeInputs = evidence?.current ?? view.inputs;
  const focusItem = activeInputs.at(-1) ?? null;
  const workingState = readWorkingState(conversationId);
  const recentSummary = workingState?.sourceVersion === view.revision && workingState.summary
    ? workingState.summary
    : buildLocalSummary(activeInputs);

  // No personal content before the next message establishes its recall grant.

  const warm: WarmContext = {
    stamp,
    taskId: live.id,
    conversationId,
    revision: view.revision,
    permission: permissionDigest(grantForTask(live)),
    memoryEpoch: memoryEpochDigest(),
    preparedAt: Date.now(),
    workingState: workingState?.sourceVersion === view.revision ? workingState : null,
    recentSummary,
    focusRow: focusItem?.row ?? null,
    focusExcerpt: focusItem ? focusItem.text.slice(0, 240) : '',
    openCards,
    files: view.files.map(f => ({ id: f.id, version: f.version, status: f.status })),
    evidence,
  };

  if (cache.size >= WARM_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(live.id, warm);
  return warm;
}

/** Non-blocking Stage 1 warmup when a user opens an existing Talk. */
export function scheduleWarmContext(taskId: string): void {
  if (!taskId) return;
  queueMicrotask(() => {
    try { warmConversationContext(taskId); } catch { /* cache warmup is best-effort */ }
  });
}

export function readWarmContext(taskId: string): WarmContext | null {
  const live = db().task(taskId);
  if (!live) return null;
  const cached = cacheForStore().get(taskId);
  if (!cached) return null;
  const view = effectiveConversation(live);
  if (!view) return null;
  const openCards = openCardsSummary(live.id);
  const modelVer = (() => { try { return currentModelVersion(); } catch { return null; } })();
  const stamp = computeWarmStamp(live, view.revision, openCards, modelVer);
  if (cached.stamp !== stamp) {
    cacheForStore().delete(taskId);
    return null;
  }
  return cached;
}

export function captureContext(task: Task, request: string, attempt: string | null, modelVersion: string | null) {
  const live = db().task(task.id);
  if (!live || live.parentId || live.meta.actorScope === 'notify' || live.status === 'cancelled' || live.meta.mergedInto) return null;
  const view = effectiveConversation(live);
  if (!view) return null;
  const identity = {
    request,
    attempt,
    task: live.id,
    conversation: view.rows.at(-1)?.conversationId ?? null,
    project: live.meta.project ?? null,
    permission: permissionDigest(grantForTask(live)),
    device: live.meta.actorDevice ?? null,
    modelVersion,
    cutoff: view.inputs.at(-1)?.row ?? null,
    revision: view.revision,
  };
  const version = new Bun.CryptoHasher('sha256').update(JSON.stringify(identity)).digest('hex');
  return { identity, version, view, constraints: live.contract.constraints };
}

// Only resolved source spans supply the change log. A subsequent replacement can
// retire an earlier replacement, so never infer live state from row order alone.
export function conversationEvidence(view: NonNullable<ReturnType<typeof effectiveConversation>>,
  evidence = partitionEvidence(view.inputs, view.edits.retired)) {
  if (!evidence || view.edits.unresolved.length) return null;
  const excerpts = (items: typeof evidence.current) => items.slice(-5).map(i => ({row:i.row,text:i.text.slice(0,260)}));
  const changes = view.corrections.slice(-5).flatMap(({row,edit,scope}) => {
    if (!edit) return [];
    const {previous, replacement} = edit;
    const source = view.inputs.find(i=>i.row===previous.row);
    const change = view.inputs.find(i=>i.row===row);
    if (!source || !change) return [];
    const retired = view.edits.retired.some(r=>r.row===previous.row && r.digest===previous.digest && r.start===previous.start);
    const replacedAgain = replacement && view.edits.retired.some(r=>r.row===row && r.start<replacement.end && r.end>replacement.start);
    return [{row,scope,operation:edit.operation,sourceRow:previous.row,
      originalRetired:retired,
      ...(replacement && retired && !replacedAgain ? {effectiveReplacement:change.text.slice(replacement.start,replacement.end).slice(0,200)} : {})}];
  });
  return {changes,activeFragments:excerpts(evidence.current),partial:view.omitted || evidence.current.length>5 ||
    evidence.current.some(i=>i.text.length>260) || view.corrections.length>5};
}

export function prepareEvidence(base: NonNullable<ReturnType<typeof captureContext>>, reuse = true) {
  const { view } = base;
  const openCards = openCardsSummary(base.identity.task);
  const candidate = reuse ? cacheForStore().get(base.identity.task) : undefined;
  const live = candidate && db().task(base.identity.task);
  const warm = candidate && live && candidate.stamp === computeWarmStamp(live, view.revision, openCards, base.identity.modelVersion) ? candidate : null;
  const evidence = warm?.evidence ?? partitionEvidence(view.inputs, view.edits.retired);
  if (!evidence) return null;
  const workingState = warm ? warm.workingState : readWorkingState(base.identity.conversation);
  return {
    ...base,
    cacheHit: !!warm,
    noteVersions: [] as Array<{id:string;version:number}>,
    focus: evidence.current.at(-1)?.row ?? null,
    inputs: view.inputs,
    evidence,
    unresolved: view.edits.unresolved,
    omitted: view.omitted,
    files: view.files,
    openCards,
    workingState: workingState?.sourceVersion === base.identity.revision ? workingState : null,
  };
}

export function prepareContext(...args: Parameters<typeof captureContext>) {
  const base = captureContext(...args);
  return base && prepareEvidence(base);
}

export type Snapshot = NonNullable<ReturnType<typeof prepareContext>>;
export type ContextBinding = Pick<Snapshot, 'identity' | 'version'> & Partial<Pick<Snapshot, 'noteVersions'>>;

export function currentMemoryHits(hits: readonly Pick<WarmMemoryHit,'id'|'version'>[]) {
  return hits.every(hit => {
    const note = longNote(hit.id);
    return !!note && !note.deleted && note.recall && note.origin === 'person' && note.version === hit.version;
  });
}

export function contextCurrent(snapshot: ContextBinding) {
  const { task, request, attempt, modelVersion } = snapshot.identity;
  const live = db().task(task);
  return !!live && currentMemoryHits(snapshot.noteVersions ?? []) && captureContext(live, request, attempt, modelVersion)?.version === snapshot.version;
}

/**
 * Stage 2: Run deterministic local preparation concurrently alongside Host's
 * first understanding call — zero extra LLM calls, strictly gated by grant and
 * live historyAccess() revocation checks.
 */
export function prepareTurnParallelContext(opts: {
  text: string;
  target: Task | null;
  requestDigest: string;
  modelVersion: string | null;
  actorScope: 'full' | 'standard' | 'notify';
  actorDevice: string;
  conversationId: string | null;
  project?: string | null;
  initial?: Snapshot | null;
  signal?: AbortSignal;
  allowRecall: boolean;
  fresh?: boolean;
}): ParallelTurnPrep {
  return withNoteSnapshot(() => prepareLocalTurn(opts));
}

function prepareLocalTurn(opts: Parameters<typeof prepareTurnParallelContext>[0]): ParallelTurnPrep {
  const startedAt = Date.now();
  let cacheHit = false;
  let warm: WarmContext | null = null;
  let snapshot: Snapshot | null = null;

  // 1. Context snapshot + version check (reusing Stage 1 warm cache when valid)
  if (opts.target && opts.target.role === 'chat' && !opts.target.parentId && opts.actorScope === 'full') {
    if (opts.initial !== undefined) {
      snapshot = opts.initial;
      cacheHit = !!snapshot?.cacheHit;
    } else {
      warm = opts.allowRecall ? readWarmContext(opts.target.id) : null;
      cacheHit = !!warm;
      snapshot = prepareContext(opts.target, opts.requestDigest, null, opts.modelVersion);
    }
  }

  const memoryHits: WarmMemoryHit[] = [];
  const knowledgeHits: ParallelTurnPrep['knowledgeHits'] = [];
  const relatedConversations: ParallelTurnPrep['relatedConversations'] = [];

  // 2–4. Local Memory, Knowledge, and Historical Conversation matching (only when authorized & recall not denied)
  const recallAllowed = opts.allowRecall && isRecallAllowedForTurn(opts.target, opts.text);
  if (!opts.signal?.aborted && recallAllowed && opts.actorScope === 'full' && opts.target?.meta.workspaceOnly !== '1' && opts.target?.meta.conversationOnly !== '1') {
    const query = opts.text.trim().slice(0, 500);
    const projectId = (opts.project ?? opts.target?.meta.project ?? 'general').trim() || 'general';
    const grant: Grant = opts.target ? grantForTask(opts.target) : grantForContext(null, 'full');
    const access = historyAccess();

    if (query.length >= 2 && grant.knowledge && grant.role === 'host') {
      // 2. Local Memory search (strictly recall=true, non-deleted, authorized project/global)
      try {
        const memResults = searchMemory(query, {
          limit: 4,
          project: { id: projectId, label: projectId },
          allow: note =>
            note.origin === 'person' && !note.deleted && note.recall &&
            (note.visibility === 'global' || note.project === projectId),
        });
        for (const hit of memResults) {
          memoryHits.push({
            id: hit.note.id,
            title: hit.note.title,
            version: hit.note.version,
            snippet: hit.note.text.slice(0, 260),
            source: hit.note.source,
            project: hit.note.project,
          });
        }
      } catch { /* local memory search failure never blocks intake */ }

      // 3. Local Knowledge / Library deterministic retrieval (fast 80ms budget)
      try {
        const remaining = 80 - (Date.now() - startedAt);
        if (remaining <= 0 || opts.signal?.aborted) throw Error('local preparation deadline');
        const kn = retrieve(query, 'current', grant, { limit: 4, chars: 900, candidates: 80, ms: remaining });
        for (const hit of kn.hits) {
          if (hit.kind === 'message') {
            const row = db().threadRow(Number(hit.id));
            if (row?.conversationId && !access.readable(row.conversationId)) continue;
          }
          knowledgeHits.push({
            kind: hit.kind,
            id: hit.id,
            title: hit.title.slice(0, 120),
            snippet: hit.snippet.slice(0, 240),
            version: String(hit.evidence && 'version' in hit.evidence ? hit.evidence.version : ''),
          });
        }
      } catch { /* local knowledge retrieval failure never blocks intake */ }

      // 4. Related historical conversations (strictly filtered by historyAccess)
      try {
        const match = matchSearchQuery(query);
        if (match && !opts.signal?.aborted && Date.now() - startedAt < 80) {
          const rows = db().db.query(
            `SELECT t.id AS message_id, t.conversation_id AS cid, t.task_id AS task_id,
                    COALESCE(c.data->>'$.title', '') AS title
             FROM thread_fts f
             JOIN visible_thread t ON t.id = f.rowid
             JOIN tasks c ON c.id = t.task_id
             WHERE thread_fts MATCH ? AND t.delivery = 'sent' AND t.conversation_id IS NOT NULL
             ORDER BY bm25(thread_fts), t.ts DESC LIMIT 12`,
          ).all(match) as Array<{ message_id: number; cid: string; task_id: string | null; title: string }>;
          const seen = new Set<string>();
          for (const row of rows) {
            if (!row.cid || row.cid === opts.conversationId || seen.has(row.cid)) continue;
            if (!access.readable(row.cid)) continue;
            const root = row.task_id && db().task(row.task_id);
            if (!root || !readableConversation(root, {grant,actor:{device:opts.actorDevice,scope:opts.actorScope},
              projectId:opts.target ? boundProject(opts.target).id : projectId,excludeRootId:opts.target?.id ?? '',query},access)) continue;
            seen.add(row.cid);
            relatedConversations.push({
              conversationId: row.cid,
              taskId: row.task_id ?? '',
              title: access.title(row.cid, row.title || '原对话'),
              messageId: row.message_id,
              source: 'thread_fts',
            });
            if (relatedConversations.length >= 3) break;
          }
        }
      } catch { /* optional */ }
    }
  }

  const versionValid = !opts.signal?.aborted && (!snapshot || contextCurrent(snapshot));
  if (snapshot && memoryHits.length) snapshot = {...snapshot, noteVersions: memoryHits.map(({id,version})=>({id,version}))};
  return {
    startedAt,
    finishedAt: Date.now(),
    cacheHit,
    snapshot: versionValid ? snapshot : null,
    warm,
    memoryHits,
    knowledgeHits,
    relatedConversations,
    versionValid,
  };
}

/**
 * Stage 3: Organize raw Code Mode script output through Context Manager before
 * returning it to Host. Re-checks live permissions/version, deduplicates source
 * citations, surfaces gaps explicitly, and enforces bounded size.
 */
export function organizeCodeModeEvidence(
  rawValue: unknown,
  calls: readonly EvidenceCall[],
  snapshot: Snapshot | null,
  maxChars: number,
): { text: string; organized: OrganizedEvidence } {
  if (snapshot && !contextCurrent(snapshot)) {
    throw Error('Context permission or version changed during script execution');
  }
  const access = historyAccess();
  for (const call of calls) for (const source of call.sources ?? []) {
    if (source.kind === 'message') {
      const row = db().threadRow(Number(source.id));
      if (!row?.conversationId || !access.readable(row.conversationId)) throw Error('Message access changed');
    }
    if ((source.kind==='task' || source.kind==='task-summary') && !access.readableTask(source.id)) throw Error('Task access changed');
  }
  return projectEvidence(rawValue,calls,snapshot?.version ?? 'live',maxChars);
}

/** Reuse the local vector representation for retrieval. Text never controls permissions. */
function relevant(value: string, query: string) {
  return cosine(vectorize(value), vectorize(query)) >= 0.2;
}

export function normalizeWorkingFacts(raw: WorkingStateRecord['facts'] | undefined): WorkingFactItem[] {
  if (!Array.isArray(raw)) return [];
  const now = Date.now();
  return raw.map((item, idx) => {
    const expired = typeof item.expiresAt === 'number' && item.expiresAt > 0 && item.expiresAt <= now;
    const status: WorkingFactStatus = expired && item.status === 'temporary' ? 'expired' : item.status;
    const field = (item.field ?? item.label ?? `field_${idx + 1}`).trim();
    const deps = Array.isArray(item.dependencies) ? item.dependencies.filter(d => d && typeof d.kind === 'string' && typeof d.id === 'string') : [];
    const derivedFrom = Array.isArray(item.derivedFrom) ? item.derivedFrom.filter(x => typeof x === 'string' && !!x.trim()) : [];
    return {
      id: item.id?.trim() || `wf_${idx + 1}`,
      kind: item.kind ?? 'fact',
      ...(item.object ? { object: item.object } : {}),
      field,
      label: item.label || (item.object ? `${item.object}.${field}` : field),
      value: String(item.value ?? ''),
      ...(item.unit ? { unit: item.unit } : {}),
      ...(typeof (item.sourceRow ?? item.row) === 'number' ? { sourceRow: item.sourceRow ?? item.row, row: item.sourceRow ?? item.row } : {}),
      ...(item.sourceRef ? { sourceRef: item.sourceRef } : {}),
      scope: item.scope === 'turn' ? 'turn' : 'conversation',
      version: typeof item.version === 'number' && Number.isSafeInteger(item.version) && item.version > 0 ? item.version : 1,
      status,
      ...(item.statusReason ? { statusReason: item.statusReason } : {}),
      ...(item.supersededBy ? { supersededBy: item.supersededBy } : {}),
      ...(derivedFrom.length ? { derivedFrom } : {}),
      ...(deps.length ? { dependencies: deps } : {}),
      ...(typeof item.originRow === 'number' ? { originRow: item.originRow } : {}),
      ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
      authorization: item.authorization ?? 'session',
    };
  });
}

function isActiveFact(item: WorkingFactItem): boolean {
  return item.status === 'current' || item.status === 'temporary';
}

function factParentIds(item: WorkingFactItem): string[] {
  const parents = new Set<string>(item.derivedFrom ?? []);
  for (const dep of item.dependencies ?? []) {
    if (dep.kind === 'fact' && dep.id) parents.add(dep.id);
  }
  return [...parents];
}

/**
 * BUG-08 fix: Arbitrary-depth BFS transitive invalidation across derived facts
 * (e.g., M1 -> F1 -> F2 -> F3 all invalidate synchronously, cycle-safe).
 */
export function transitiveInvalidateFacts(
  items: readonly WorkingFactItem[],
  rootIds: readonly string[],
  nextStatus: 'superseded' | 'invalidated' | 'withdrawn' = 'invalidated',
  reason = 'dependency-changed',
  supersededBy?: string,
): { facts: WorkingFactItem[]; invalidatedIds: string[] } {
  const queue = [...rootIds];
  const visited = new Set<string>(rootIds);
  const downstream = new Set<string>();

  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const item of items) {
      if (!isActiveFact(item) || visited.has(item.id)) continue;
      if (factParentIds(item).includes(parentId)) {
        visited.add(item.id);
        downstream.add(item.id);
        queue.push(item.id);
      }
    }
  }

  const facts = items.map(item => {
    if (!downstream.has(item.id)) return item;
    return {
      ...item,
      status: nextStatus,
      statusReason: reason,
      ...(supersededBy ? { supersededBy } : {}),
    };
  });
  return { facts, invalidatedIds: [...downstream] };
}

/**
 * BUG-07 & BUG-08 fix: Automatically expire turn-scoped / TTL temporary assumptions
 * when the conversation moves to a later turn (cutoff row advances past `originRow`)
 * or wall-clock `expiresAt` passes, AND check external `note` dependencies for edits
 * or recall-off, transitively invalidating all multi-hop derived facts.
 */
export function reconcileWorkingFacts(
  items: readonly WorkingFactItem[],
  currentCutoffRow: number | null,
  now = Date.now(),
): { facts: WorkingFactItem[]; changed: boolean; expiredIds: string[]; invalidatedIds: string[] } {
  const expiredIds: string[] = [];
  const brokenNoteRoots: string[] = [];

  let working: WorkingFactItem[] = items.map(item => {
    if (!isActiveFact(item)) return item;
    // 1. Temporary assumption expiry (wall-clock TTL OR turn-scope row advancement)
    if (item.status === 'temporary') {
      const ttlExpired = typeof item.expiresAt === 'number' && item.expiresAt > 0 && item.expiresAt <= now;
      const turnExpired = item.scope === 'turn' && item.originRow !== undefined && currentCutoffRow !== null && currentCutoffRow > item.originRow;
      if (ttlExpired || turnExpired) {
        expiredIds.push(item.id);
        return {
          ...item,
          status: 'expired' as const,
          statusReason: ttlExpired ? 'ttl-expired' : 'turn-scope-expired',
        };
      }
    }
    // 2. External memory dependency check (M1 -> F1)
    for (const dep of item.dependencies ?? []) {
      if (dep.kind !== 'note') continue;
      const liveNote = longNote(dep.id);
      if (!liveNote || liveNote.deleted || !liveNote.recall) {
        brokenNoteRoots.push(item.id);
        return { ...item, status: 'withdrawn' as const, statusReason: `note:${dep.id} withdrawn or recall disabled` };
      }
      if (dep.version && String(liveNote.version) !== String(dep.version)) {
        brokenNoteRoots.push(item.id);
        return { ...item, status: 'invalidated' as const, statusReason: `note:${dep.id} changed (v${dep.version} -> v${liveNote.version})` };
      }
    }
    return item;
  });

  const roots = [...expiredIds, ...brokenNoteRoots];
  let invalidatedIds: string[] = [];
  if (roots.length > 0) {
    const propagated = transitiveInvalidateFacts(
      working,
      roots,
      'invalidated',
      expiredIds.length ? 'transitive: temporary assumption expired' : 'transitive: memory dependency changed',
    );
    working = propagated.facts;
    invalidatedIds = propagated.invalidatedIds;
  }

  return {
    facts: working,
    changed: expiredIds.length > 0 || brokenNoteRoots.length > 0 || invalidatedIds.length > 0,
    expiredIds,
    invalidatedIds,
  };
}

/**
 * Layer 1 -> Layer 2 transitive invalidation hook:
 * Called whenever a long-term memory `M1` is updated, withdrawn, or recall-disabled.
 * Walks every conversation's persisted working state, invalidates facts referencing `M1`
 * AND all multi-hop derived facts `F1 -> F2 -> F3`, clears stale summaries (`S1`), and
 * invalidates warm caches.
 */
export function invalidateWorkingStateForDependency(
  depKind: 'note' | 'message' | 'attachment',
  depId: string,
  reason: string,
  opts: { hardBlock?: boolean; newVersion?: string } = {},
): number {
  let affectedConversations = 0;
  try {
    const sql = db().db;
    if (!sql.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_working_state'").get()) return 0;
    const rows = sql.query(
      'SELECT conversation_id, task_id, source_version, summary, focus, topics, facts, updated_at FROM conversation_working_state',
    ).all() as Array<{
      conversation_id: string; task_id: string | null; source_version: string;
      summary: string; focus: string; topics: string; facts: string; updated_at: number;
    }>;

    for (const row of rows) {
      const items = normalizeWorkingFacts(JSON.parse(row.facts || '[]'));
      const directRoots: string[] = [];
      let updated: WorkingFactItem[] = items.map(item => {
        if (!isActiveFact(item)) return item;
        const matchesDep = (item.dependencies ?? []).some(d =>
          d.kind === depKind && d.id === depId && (opts.hardBlock || !opts.newVersion || !d.version || String(d.version) !== String(opts.newVersion)),
        );
        const matchesSource = item.sourceRef?.startsWith(`${depKind}:${depId}`) ?? false;
        if (!matchesDep && !matchesSource) return item;
        directRoots.push(item.id);
        return {
          ...item,
          status: opts.hardBlock ? ('withdrawn' as const) : ('invalidated' as const),
          statusReason: reason,
        };
      });

      if (!directRoots.length) continue;
      const propagated = transitiveInvalidateFacts(updated, directRoots, 'invalidated', `transitive: ${reason}`);
      updated = propagated.facts;
      affectedConversations++;
      // Clear stale summary S1 when underlying facts changed/withdrew so recovery rebuilds cleanly.
      saveWorkingState({
        conversationId: row.conversation_id,
        taskId: row.task_id,
        sourceVersion: row.source_version,
        summary: '',
        focus: row.focus,
        topics: JSON.parse(row.topics || '[]'),
        facts: updated,
      });
    }
  } catch {
    // Best-effort invalidation never throws inside a memory mutation transaction.
  }
  return affectedConversations;
}

/**
 * BUG-06 fix: Dynamically select a bounded slice of active facts for model input
 * while keeping the full authoritative ledger intact in SQLite.
 */
export function selectFactsForModel(
  items: readonly WorkingFactItem[],
  focus: string,
  maxItems = 24,
): { selected: WorkingFactItem[]; totalActive: number; truncated: boolean } {
  const active = items.filter(isActiveFact);
  if (active.length <= maxItems) {
    return { selected: active, totalActive: active.length, truncated: false };
  }
  const scored = active.map((item, idx) => ({item, score: (item.object === focus ? active.length : 0) + idx}));
  scored.sort((a, b) => b.score - a.score);
  const chosen = scored.slice(0, maxItems).map(s => s.item);
  // Restore chronological order for stable prompt caching
  const chosenSet = new Set(chosen.map(c => c.id));
  return {
    selected: active.filter(item => chosenSet.has(item.id)),
    totalActive: active.length,
    truncated: true,
  };
}

/**
 * BUG-04 fix: ContextManager owns unified effective context construction for BOTH
 * Host prompt assembly and Pi Session recovery.
 *
 * Historical Host replies (`A1`) are checked against `answer_note_source` and live
 * `longNote` status/version. Any reply whose source memory was modified, withdrawn,
 * or recall-disabled — or when `allowRecall` is false — is redacted instead of
 * re-introducing stale/revoked values into a recovered Pi Session.
 */
function accessibleFacts(items: WorkingFactItem[], task: Task, recall: boolean) {
  const authorized = new Set<string>();
  const pending = items.filter(item => {
    if (item.status === 'withdrawn' || item.status === 'invalidated' || item.status === 'removed') return false;
    const deps = item.dependencies ?? [];
    if (item.sourceRef?.startsWith('note:') && !deps.some(d => d.kind === 'note')) return false;
    return deps.every(d => {
      if (d.kind === 'fact') return true;
      if (d.kind === 'message') return db().threadRow(Number(d.id))?.taskId === task.id;
      if (!recall) return false;
      return sourceCurrent(task,d);
    });
  });
  // Least fixed point: cycles, missing parents and hidden ancestors cannot grant access.
  let previous;
  do {
    previous = authorized.size;
    for (const item of pending) if (factParentIds(item).every(id => authorized.has(id))) authorized.add(item.id);
  } while (authorized.size !== previous);
  return pending.filter(i => authorized.has(i.id));
}

export function buildUnifiedTurnContext(
  task: Task,
  kind: PromptKind,
  latestAsk: string,
  opts: { allowRecall: boolean; clues?: string | null },
): { prompt: string; omittedStaleReplies: number; activeFactsCount: number; expiredFactsCount: number } {
  const effectiveClues = opts.allowRecall ? (opts.clues?.trim() || null) : null;
  if (kind === 'delta') {
    const prompt = effectiveClues ? `${latestAsk}\n\n[Host hint: ${effectiveClues}]` : latestAsk;
    return { prompt, omittedStaleReplies: 0, activeFactsCount: 0, expiredFactsCount: 0 };
  }

  const store = db();
  const view = effectiveConversation(task);
  const cutoffRow = view?.inputs.at(-1)?.row ?? null;
  const cid = view?.rows.at(-1)?.conversationId ?? task.id;
  const sections: string[] = [];
  let omittedStaleReplies = 0;

  // 1. Reconstruct authorized conversation history with live dependency validation on every Host reply.
  const rows = store.threadFor([task.id], 40).filter(r =>
    r.delivery === 'sent' &&
    (r.author === 'person' || (r.author === 'host' && (r.kind === 'report' || r.kind === 'say'))),
  );
  const priorRows = rows.length && rows.at(-1)?.author === 'person' && rows.at(-1)?.text.trim() === latestAsk.trim()
    ? rows.slice(0, -1)
    : rows;

  const withdrawnIds = store.withdrawnBeforeDelivery(priorRows);
  const lines: string[] = [];
  for (const r of priorRows.slice(-16)) {
    if (withdrawnIds.has(r.id)) continue;
    if (r.author === 'host') {
      const citedNotes = store.db.query(
        'SELECT note_id, version FROM answer_note_source WHERE answer_id = ?',
      ).all(r.id) as Array<{ note_id: string; version: string }>;
      if (citedNotes.length > 0) {
        const staleOrRevoked = !opts.allowRecall || citedNotes.some(ref => !sourceCurrent(task,{kind:'note',id:ref.note_id,version:String(ref.version)}));
        if (staleOrRevoked) {
          omittedStaleReplies++;
          lines.push(`Host [#${r.id}]: [Earlier reply omitted because its referenced memory changed or is not accessible in this turn's scope; re-verify if needed]`);
          continue;
        }
      }
    }
    lines.push(`${r.author === 'person' ? 'User' : 'Host'} [#${r.id}]: ${r.text.trim().slice(0, 600)}`);
  }
  if (lines.length) {
    sections.push(`Conversation history (verified local records, oldest first):\n${lines.join('\n')}`);
  }

  // 2. Reconcile & project authoritative working facts (auto-expiring turn assumptions & checking note deps).
  let activeFactsCount = 0;
  let expiredFactsCount = 0;
  const working = readWorkingState(cid);
  if (working) {
    const rawFacts = normalizeWorkingFacts(working.facts);
    const reconciled = reconcileWorkingFacts(rawFacts, cutoffRow);
    expiredFactsCount = reconciled.expiredIds.length;
    if (reconciled.changed) {
      saveWorkingState({
        conversationId: working.conversationId,
        taskId: working.taskId,
        sourceVersion: view?.revision ?? working.sourceVersion,
        summary: working.summary,
        focus: working.focus,
        topics: working.topics,
        facts: reconciled.facts,
      });
    }
    const visibleFacts = accessibleFacts(reconciled.facts, task, opts.allowRecall && isRecallAllowedForTurn(task));
    const { selected, totalActive, truncated } = selectFactsForModel(visibleFacts, working.focus || latestAsk, 24);
    activeFactsCount = totalActive;
    if (selected.length) {
      const factLines = selected.map(f =>
        `- [${f.id}] ${f.object ? `${f.object}.` : ''}${f.field}: ${f.value}${f.unit ? ` ${f.unit}` : ''} (${f.status}, v${f.version})`,
      );
      sections.push(
        `Structured working state (${selected.length}/${totalActive} active${truncated ? '; use tools.context.query for full list' : ''}):\n${factLines.join('\n')}`,
      );
    }
  }

  if (effectiveClues) {
    sections.push(`[Host hint: ${effectiveClues}]`);
  }
  if (!opts.allowRecall) {
    sections.push('[Only local state supplied. For authorized personal retrieval use tools.memory.query; obey all user exclusions.]');
  }

  sections.push(sections.length ? `Current user message:\n${latestAsk}` : latestAsk);
  return {
    prompt: sections.join('\n\n'),
    omittedStaleReplies,
    activeFactsCount,
    expiredFactsCount,
  };
}

function loadOrSeedWorkingState(snapshot: Snapshot): WorkingStateRecord {
  const cid = snapshot.identity.conversation ?? snapshot.identity.task;
  const existing = readWorkingState(cid);
  if (existing) return existing;
  return {
    conversationId: cid,
    taskId: snapshot.identity.task,
    sourceVersion: snapshot.identity.revision,
    summary: buildLocalSummary(snapshot.evidence.current),
    focus: snapshot.evidence.current.at(-1)?.text.slice(0, 200) ?? '',
    topics: [],
    facts: [],
    updatedAt: Date.now(),
  };
}

/**
 * Unified Code Mode CRUD for ContextManager (v10 §2 & §3 + Layer 1/2 fixes).
 *
 * - Persists ALL authoritative facts completely (never truncates at 24/32 — BUG-06).
 * - Auto-expires turn-scoped temporary assumptions & checks external note deps (BUG-07).
 * - Performs full arbitrary-depth BFS transitive invalidation (`F1 -> F2 -> F3`) on update/delete/expiry (BUG-08).
 * - Dynamically prunes only the model-facing query view when needed.
 */
export function contextCrud(
  snapshot: Snapshot,
  op: 'add' | 'delete' | 'update' | 'query',
  args: Record<string, unknown>,
  allowRecall = true,
) {
  if (!contextCurrent(snapshot)) throw Error('Context permission or version changed');
  const { version, focus, inputs, evidence, unresolved, omitted } = snapshot;

  function expose<T extends readonly { row: number }[]>(rows: T): T {
    const records = [...new Set(rows.map(item => item.row))].map(id => db().threadRow(id));
    if (records.some(item => !item || item.delivery !== 'sent')) throw Error('Context source unavailable');
    for (const item of records) if (item) captureToolRead({ kind: 'message', id: String(item.id), version: String(item.ts) });
    return rows;
  }

  const state = loadOrSeedWorkingState(snapshot);
  const reconciled = reconcileWorkingFacts(normalizeWorkingFacts(state.facts), snapshot.identity.cutoff);
  const allItems = reconciled.facts;
  const liveTask = db().task(snapshot.identity.task);
  if (!liveTask) throw Error('Missing context owner');
  const recall = allowRecall && isRecallAllowedForTurn(liveTask);
  const visible = accessibleFacts(allItems, liveTask, recall);
  const auxiliary = recall && visible.length === allItems.length;
  if (reconciled.changed) {
    saveWorkingState({
      conversationId: state.conversationId,
      taskId: snapshot.identity.task,
      sourceVersion: snapshot.identity.revision,
      summary: state.summary,
      focus: state.focus,
      topics: state.topics,
      facts: allItems,
    });
  }

  if (op === 'query') {
    const view = typeof args.view === 'string' ? args.view : 'current';
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const includeSuperseded = args.includeSuperseded === true;
    const kindFilter = typeof args.kind === 'string' ? args.kind : null;
    const rowArg = typeof args.row === 'number' && Number.isSafeInteger(args.row) ? args.row : null;

    if (rowArg !== null) {
      const target = inputs.find(i => i.row === rowArg);
      if (!target) return { version, found: false, row: null };
      expose([target]);
      return { version, found: true, row: target };
    }

    const filteredItems = visible.filter(item => {
      if (!includeSuperseded && !isActiveFact(item)) return false;
      if (kindFilter && item.kind !== kindFilter) return false;
      if (query) {
        const hay = `${item.object ?? ''} ${item.field} ${item.value} ${item.unit ?? ''}`;
        if (!relevant(hay, query)) return false;
      }
      return true;
    });

    if (view === 'conflicts') {
      return {
        version,
        unresolved,
        supersededRows: expose(evidence.superseded),
        supersededFacts: visible.filter(i => !isActiveFact(i)),
      };
    }

    if (view === 'history') {
      return {
        version,
        omitted,
        items: expose(inputs).map(i => ({ row: i.row, excerpt: i.text.slice(0, 260) })),
        facts: visible,
        totalFacts: visible.length,
      };
    }

    if (query) {
      const matchingRows = evidence.current.filter(i => relevant(i.text, query));
      const supersededRows = includeSuperseded ? evidence.superseded.filter(i => relevant(i.text, query)) : [];
      return {
        version,
        omitted,
        hits: expose(matchingRows),
        ...(includeSuperseded ? { supersededHits: expose(supersededRows) } : {}),
        facts: filteredItems,
        totalFacts: filteredItems.length,
      };
    }

    const activeRows = expose(evidence.current.slice(-8));
    const projected = includeSuperseded
      ? { selected: filteredItems, totalActive: filteredItems.length, truncated: false }
      : selectFactsForModel(filteredItems, state.focus, 32);
    return {
      version,
      focus: (auxiliary && state.focus) || (focus ? `row:${focus}` : ''),
      focusRow: focus,
      summary: auxiliary ? state.summary : '',
      topics: auxiliary ? state.topics : [],
      omitted,
      unresolved,
      constraints: snapshot.constraints,
      files: snapshot.files,
      openCards: snapshot.openCards.map(c => ({ id: c.id, kind: c.kind, title: c.title })),
      facts: projected.selected,
      totalActiveFacts: projected.totalActive,
      factsTruncated: projected.truncated,
      activeRows,
      ...(includeSuperseded ? { supersededRows: expose(evidence.superseded) } : {}),
    };
  }

  // Write operations check optional expectedVersion against the snapshot version.
  if (typeof args.expectedVersion === 'string' && args.expectedVersion.trim() && args.expectedVersion.trim() !== version) {
    return { version, committed: false, error: 'version-conflict', currentVersion: version };
  }

  if (op === 'add') {
    const allowedKinds: WorkingFactKind[] = ['fact', 'goal', 'object', 'constraint', 'assumption', 'decision', 'todo'];
    const kind: WorkingFactKind = allowedKinds.includes(args.kind as WorkingFactKind) ? (args.kind as WorkingFactKind) : 'fact';
    const field = typeof args.field === 'string' && args.field.trim() ? args.field.trim().slice(0, 80) : '';
    const value = typeof args.value === 'string' && args.value.trim() ? args.value.trim().slice(0, 400) : '';
    if (!field || !value) throw Error('Invalid context arguments');
    const object = typeof args.object === 'string' && args.object.trim() ? args.object.trim().slice(0, 80) : undefined;
    const unit = typeof args.unit === 'string' && args.unit.trim() ? args.unit.trim().slice(0, 32) : undefined;
    const sourceRow = typeof args.sourceRow === 'number' && Number.isSafeInteger(args.sourceRow) ? args.sourceRow : undefined;
    if (sourceRow !== undefined && !inputs.some(i => i.row === sourceRow)) throw Error('Invalid context arguments');
    const scope: 'turn' | 'conversation' = args.scope === 'turn' || (kind === 'assumption' && args.scope !== 'conversation') ? 'turn' : 'conversation';
    const status: WorkingFactStatus = kind === 'assumption' || scope === 'turn' ? 'temporary' : 'current';
    const derivedFrom = Array.isArray(args.derivedFrom)
      ? args.derivedFrom.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 16)
      : undefined;
    const rawDeps = Array.isArray(args.dependencies) ? args.dependencies : [];
    const dependencies: WorkingDependencyRef[] = rawDeps.flatMap(d => {
      if (!d || typeof d !== 'object') return [];
      const rec = d as Record<string, unknown>;
      const dk = rec.kind;
      if (dk !== 'fact' && dk !== 'note' && dk !== 'message' && dk !== 'attachment' && dk !== 'source' && dk !== 'wiki') return [];
      if (typeof rec.id !== 'string' || !rec.id.trim()) return [];
      return [{ kind: dk, id: rec.id.trim().slice(0, 160), ...(rec.version !== undefined ? { version: String(rec.version).slice(0, 64) } : {}) }];
    });
    if (dependencies.length !== rawDeps.length || (derivedFrom && derivedFrom.length !== (args.derivedFrom as unknown[]).length) ||
        derivedFrom?.some(id => !visible.some(i => i.id === id && isActiveFact(i))) ||
        dependencies.some(d => {
          if (d.kind === 'fact') return !visible.some(i => i.id === d.id && isActiveFact(i) && (!d.version || d.version === String(i.version)));
          if (d.kind === 'message') return !inputs.some(i => String(i.row) === d.id);
          if (!recall) return true;
          if (d.kind !== 'note') return !sourceCurrent(liveTask,d);
          const note = longNote(d.id);
          if (!note || note.deleted || !note.recall || note.origin !== 'person' ||
              (note.visibility !== 'global' && note.project !== boundProject(liveTask).id)) return true;
          d.version ??= String(note.version);
          if (!sourceCurrent(liveTask,d)) return true;
          return d.version !== String(note.version);
        })) return {version, committed:false, error:'dependency-unavailable'};
    const ttlMs = typeof args.ttlMs === 'number' && Number.isFinite(args.ttlMs) && args.ttlMs > 0 ? Math.min(args.ttlMs, 7 * 86400_000) : null;
    const expiresAt = typeof args.expiresAt === 'number' && Number.isFinite(args.expiresAt) && args.expiresAt > 0
      ? args.expiresAt
      : ttlMs !== null ? Date.now() + ttlMs : undefined;

    const duplicate = visible.find(item =>
      isActiveFact(item) &&
      item.kind === kind && (item.object ?? '') === (object ?? '') &&
      item.field === field && item.value === value && (item.unit ?? '') === (unit ?? ''),
    );
    if (duplicate) {
      return { version, committed: true, idempotent: true, item: duplicate };
    }

    const nextId = `wf_${Date.now().toString(36)}_${(allItems.length + 1).toString(36)}`;
    const item: WorkingFactItem = {
      id: nextId,
      kind,
      ...(object ? { object } : {}),
      field,
      label: object ? `${object}.${field}` : field,
      value,
      ...(unit ? { unit } : {}),
      ...(sourceRow !== undefined ? { sourceRow, row: sourceRow, sourceRef: `row:${sourceRow}` } : {}),
      scope,
      version: 1,
      status,
      ...(derivedFrom?.length ? { derivedFrom } : {}),
      ...(dependencies.length ? { dependencies } : {}),
      ...(status === 'temporary' && snapshot.identity.cutoff !== null ? { originRow: snapshot.identity.cutoff } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      authorization: 'session',
    };
    // BUG-06 fix: Persist complete authoritative fact ledger (NO .slice(-32) truncation!).
    const nextFacts = [...allItems, item];
    saveWorkingState({
      conversationId: state.conversationId,
      taskId: snapshot.identity.task,
      sourceVersion: snapshot.identity.revision,
      summary: state.summary,
      focus: state.focus,
      topics: state.topics,
      facts: nextFacts,
    });
    // Record external note dependencies in shared SQLite `memory_dependency` graph.
    for (const dep of dependencies) {
      if (dep.kind === 'note') {
        const liveNote = longNote(dep.id);
        const ver = Number(dep.version ?? liveNote?.version ?? 1);
        if (Number.isSafeInteger(ver) && ver >= 1) {
          try {
            recordMemoryDependency({
              resultRef: `fact:${state.conversationId}:${item.id}@v1`,
              relation: 'derived_from',
              sourceRef: versionRef(memoryObjectId('note', dep.id), ver),
              scope: `conversation:${state.conversationId}`,
              mode: 'current',
            });
          } catch {}
        }
      }
    }
    db().ledger({
      taskId: snapshot.identity.task,
      runId: null,
      action: 'context.add',
      initiator: 'engine',
      device: snapshot.identity.device,
      detail: { id: item.id, kind: item.kind, field: item.field, scope: item.scope, version },
    });
    return { version, committed: true, idempotent: false, item };
  }

  if (op === 'update') {
    const nextFocus = typeof args.focus === 'string' && args.focus.trim() ? args.focus.trim().slice(0, 300) : null;
    const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : null;
    const object = typeof args.object === 'string' && args.object.trim() ? args.object.trim() : undefined;
    const field = typeof args.field === 'string' && args.field.trim() ? args.field.trim() : undefined;
    const nextValue = typeof args.value === 'string' && args.value.trim() ? args.value.trim().slice(0, 400) : null;
    const nextUnit = typeof args.unit === 'string' && args.unit.trim() ? args.unit.trim().slice(0, 32) : undefined;
    const sourceRow = typeof args.sourceRow === 'number' && Number.isSafeInteger(args.sourceRow) ? args.sourceRow : undefined;
    if (sourceRow !== undefined && !inputs.some(i => i.row === sourceRow)) throw Error('Invalid context arguments');

    if (nextFocus && !id && !field && !nextValue) {
      saveWorkingState({
        conversationId: state.conversationId,
        taskId: snapshot.identity.task,
        sourceVersion: snapshot.identity.revision,
        summary: state.summary,
        focus: nextFocus,
        topics: state.topics,
        facts: allItems,
      });
      return { version, committed: true, focus: nextFocus };
    }

    const matches = visible.filter(item =>
      isActiveFact(item) &&
      (id ? item.id === id : (!!field && item.field === field && (!object || item.object === object))),
    );
    if (matches.length === 0) {
      if (!id && field && nextValue) {
        return contextCrud(snapshot, 'add', args, recall);
      }
      return { version, committed: false, error: 'not-found' };
    }
    if (matches.length > 1) {
      return { version, committed: false, error: 'ambiguous-target', candidates: matches.map(m => ({ id: m.id, object: m.object, field: m.field, value: m.value })) };
    }
    const target = matches[0]!;
    if (typeof args.expectedItemVersion === 'number' && args.expectedItemVersion !== target.version) {
      return { version, committed: false, error: 'item-version-conflict', currentItemVersion: target.version };
    }
    if (nextValue && target.value === nextValue && (nextUnit === undefined || target.unit === nextUnit) && !nextFocus) {
      return { version, committed: true, idempotent: true, item: target };
    }

    const replacementId = `wf_${Date.now().toString(36)}_${(allItems.length + 1).toString(36)}`;
    const replacement: WorkingFactItem = {
      ...target,
      id: replacementId,
      value: nextValue ?? target.value,
      ...(nextUnit !== undefined ? { unit: nextUnit } : {}),
      ...(sourceRow !== undefined ? { sourceRow, row: sourceRow, sourceRef: `row:${sourceRow}` } : {}),
      version: target.version + 1,
      status: target.kind === 'assumption' || target.scope === 'turn' ? 'temporary' : 'current',
      ...(target.kind === 'assumption' || target.scope === 'turn' ? { originRow: snapshot.identity.cutoff ?? target.originRow } : {}),
    };

    // BUG-08 fix: Mark target superseded AND run arbitrary-depth BFS transitive invalidation
    // across ALL multi-hop derived facts (`F1 -> F2 -> F3 -> ...`).
    const markedTarget = allItems.map(item =>
      item.id === target.id
        ? { ...item, status: 'superseded' as const, supersededBy: replacementId, statusReason: 'superseded-by-update' }
        : item,
    );
    const propagated = transitiveInvalidateFacts(
      markedTarget,
      [target.id],
      'invalidated',
      `transitive: ${target.id} superseded by ${replacementId}`,
      replacementId,
    );
    const nextFacts: WorkingFactItem[] = [...propagated.facts, replacement];

    saveWorkingState({
      conversationId: state.conversationId,
      taskId: snapshot.identity.task,
      sourceVersion: snapshot.identity.revision,
      summary: state.summary,
      focus: nextFocus ?? state.focus,
      topics: state.topics,
      facts: nextFacts,
    });
    db().ledger({
      taskId: snapshot.identity.task,
      runId: null,
      action: 'context.update',
      initiator: 'engine',
      device: snapshot.identity.device,
      detail: { previousId: target.id, id: replacement.id, invalidatedDerived: propagated.invalidatedIds, version },
    });
    return { version, committed: true, item: replacement, supersededId: target.id, invalidatedDerived: propagated.invalidatedIds };
  }

  // op === 'delete'
  const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : null;
  const field = typeof args.field === 'string' && args.field.trim() ? args.field.trim() : null;
  const matches = visible.filter(item =>
    isActiveFact(item) &&
    (id ? item.id === id : (!!field && item.field === field)),
  );
  if (matches.length === 0) return { version, committed: false, error: 'not-found' };
  if (matches.length > 1) {
    return { version, committed: false, error: 'ambiguous-target', candidates: matches.map(m => ({ id: m.id, object: m.object, field: m.field, value: m.value })) };
  }
  const target = matches[0]!;
  const markedRemoved = allItems.map(item =>
    item.id === target.id ? { ...item, status: 'removed' as const, statusReason: 'removed-in-session' } : item,
  );
  const propagated = transitiveInvalidateFacts(
    markedRemoved,
    [target.id],
    'invalidated',
    `transitive: ${target.id} removed`,
  );
  saveWorkingState({
    conversationId: state.conversationId,
    taskId: snapshot.identity.task,
    sourceVersion: snapshot.identity.revision,
    summary: state.summary,
    focus: state.focus,
    topics: state.topics,
    facts: propagated.facts,
  });
  db().ledger({
    taskId: snapshot.identity.task,
    runId: null,
    action: 'context.delete',
    initiator: 'engine',
    device: snapshot.identity.device,
    detail: { id: target.id, invalidatedDerived: propagated.invalidatedIds, version },
  });
  return { version, committed: true, removedId: target.id, invalidatedDerived: propagated.invalidatedIds };
}

/** The script can select a subset of already-authorized rows. Proposals confer no write authority. */
export function contextOperation(snapshot: Snapshot, name: string, args: Record<string, unknown>) {
  if (!contextCurrent(snapshot)) throw Error('Context permission or version changed');
  const { version, focus, inputs, evidence, unresolved, omitted } = snapshot;
  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const row = inputs.find(i => i.row === args.row);
  const matches = query ? evidence.current.filter(i => relevant(i.text, query)) : [];
  const brief = {
    version,
    focus,
    omitted,
    unresolved,
    cutoff: snapshot.identity.cutoff,
    openCards: snapshot.openCards.map(c => ({ id: c.id, kind: c.kind, title: c.title })),
    ...(snapshot.workingState && isRecallAllowedForTurn(db().task(snapshot.identity.task) ?? null) ? { workingSummary: snapshot.workingState.summary, workingFocus: snapshot.workingState.focus } : {}),
  };
  // Record only rows whose text reaches this script. Handoff IDs alone
  // are not evidence that the model read the underlying messages.
  function expose<T extends readonly { row: number }[]>(rows: T): T {
    const records = [...new Set(rows.map(item => item.row))].map(id => db().threadRow(id));
    if (records.some(item => !item || item.delivery !== 'sent')) throw Error('Context source unavailable');
    for (const item of records) if (item) captureToolRead({ kind: 'message', id: String(item.id), version: String(item.ts) });
    return rows;
  }
  switch (name) {
    case 'context_current': return { ...brief, constraints: snapshot.constraints, files: snapshot.files };
    case 'context_focus': return { version, focus, workingFocus: snapshot.workingState?.focus ?? null };
    case 'context_facts': expose([...evidence.current, ...evidence.superseded]); return { version, omitted, ...evidence };
    case 'context_history': return { version, omitted, items: expose(inputs).map(i => ({ row: i.row, excerpt: i.text.slice(0, 200) })) };
    case 'context_expand': if (row) { expose([row]); return { version, ...row }; } break;
    case 'context_search': if (query) return { version, omitted, hits: expose(matches) }; break;
    case 'context_resolve': if (query) return { version, omitted, candidates: expose(matches), unique: !omitted && !unresolved.length && matches.length === 1 }; break;
    case 'context_conflicts': return { version, unresolved, superseded: expose(evidence.superseded) };
    case 'context_summarize': return { ...brief, excerpts: expose(evidence.current.slice(-5)).map(i => ({ row: i.row, text: i.text.slice(0, 300) })) };
    case 'context_handoff': return { ...brief, sourceRows: evidence.current.map(i => i.row), constraints: snapshot.constraints };
    case 'context_propose':
      if (row && args.version === version && typeof args.quote === 'string' && args.quote.trim() && row.text.indexOf(args.quote) >= 0) {
        const proposal = { row: row.row, quote: args.quote, kind: args.kind === 'state_update' ? 'state_update' : 'correction' };
        db().ledger({
          taskId: snapshot.identity.task,
          runId: null,
          action: 'context.proposal',
          initiator: 'engine',
          device: snapshot.identity.device,
          detail: { version, attempt: snapshot.identity.attempt, ...proposal, committed: false },
        });
        return { version, proposal, committed: false };
      }
      break;
  }
  throw Error('Invalid context arguments');
}
