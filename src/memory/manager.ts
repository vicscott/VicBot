import { boundProject, readableNote as noteReadableForTask, sourceCurrent } from './access';
import { basename } from 'node:path';
import { contentHash } from '../hash';
import { db } from '../store';
import { captureToolRead, rankWithoutPublishingReads } from '../governance/read-ledger';
import { historyAccess } from '../context/history-access';
import { grantForTask } from '../context/scope';
import { invalidateContextCache, invalidateWorkingStateForDependency } from '../context/manager';
import { isRecallAllowedForTurn } from '../context/recall-policy';
import { invalidateMemoryDependents, memoryObjectId } from './core';
import { memoryOwner, ownsMemory } from './owner';
import { consumeMemoryGrant, consumeReadonlyTarget } from '../engine/memory-permission';
import {
  commitMemory,
  controlMemory,
  correctMemory,
  memoryRevisions,
  type MemoryActor,
} from '../memory-commit';
import {
  longNote,
  longNotes,
  searchMemory,
  type LongNote,
} from '../wake/memory';
import { retrieve } from '../knowledge/retrieve';
import { conversationName } from '../conversation-name';
import type { MemoryArea, MemoryWrite, Task } from '../types';

export interface MemoryManagerContext {
  task: Task;
  actor: MemoryActor;
  /** Current user message, bound to a persisted row and a single-use grant. */
  message: string;
  /** Thread row id of the current user message (when available), used for sourceRef binding. */
  sourceRowId?: number | null;
  /** Whether personal/historical recall is allowed for this turn (BUG-02). Defaults to evaluating `isRecallAllowedForTurn`. */
  allowRecall?: boolean;
  /** Optional callback to record note source receipts for UI "open original chat" / "view source" links. */
  onNoteSource?: (source: { id: string; version: string; readonly?: boolean }) => void;
  /** Optional callback invoked after an authorized memory mutation commits so the live run updates its epoch and read receipts. */
  onMutated?: (mutated?: { id: string; version: string; action: 'add' | 'update' }) => void;
}

export interface MemoryNoteView {
  kind: 'note';
  id: string;
  key: string;
  title: string;
  topic: string;
  text: string;
  version: number;
  visibility: 'project' | 'global';
  project: string;
  area: MemoryArea;
  recall: boolean;
  editableHere: boolean;
  sourceTaskId?: string;
  sourceConversationId?: string | null;
  sourceTitle?: string;
  updated: string;
}

export interface MemoryQueryArgs {
  query?: string;
  id?: string;
  scope?: 'current' | 'project' | 'global' | 'all';
  includeHistory?: boolean;
  limit?: number;
}

export interface MemoryAddArgs {
  text: string;
  consentQuote: string;
  topic?: string;
  title?: string;
  area?: MemoryArea;
  visibility?: 'project' | 'global';
}

export interface MemoryUpdateArgs {
  id: string;
  expectedVersion: number;
  consentQuote: string;
  text?: string;
  topic?: string;
  area?: MemoryArea;
  visibility?: 'project' | 'global';
  recall?: boolean;
}

export interface MemoryDeleteArgs {
  id: string;
  expectedVersion: number;
  consentQuote: string;
  mode?: 'soft-delete' | 'disable-recall';
  reason?: string;
}

function verifyQuoteOrigin(message:string, quote:unknown) {
  if (typeof quote !== 'string' || !quote.trim() || quote.length > 300) return {ok:false as const,error:'missing-consent-quote'};
  // Exact provenance only. A quote does not grant a capability.
  if (message.indexOf(quote.trim()) < 0) return {ok:false as const,error:'consent-quote-not-in-message'};
  return {ok:true as const};
}

function readableSourceInfo(note: LongNote): { sourceConversationId: string | null; sourceTitle?: string } {
  // BUG-03 fix: NEVER disclose source conversation or title for deleted or recall-disabled notes.
  if (!note.source || note.deleted || !note.recall) return { sourceConversationId: null };
  const sourceTask = db().task(note.source);
  const access = historyAccess();
  const convRow = db().db.query('SELECT conversation_id FROM conversation_execution WHERE task_id=? LIMIT 1')
    .get(note.source) as { conversation_id?: string } | null;
  const cid = convRow?.conversation_id ?? null;
  if (cid && !access.readable(cid)) return { sourceConversationId: null };
  const rawTitle = sourceTask ? conversationName(sourceTask) : note.title;
  return {
    sourceConversationId: cid,
    sourceTitle: cid ? access.title(cid, rawTitle) : rawTitle,
  };
}

function noteView(ctx: MemoryManagerContext, note: LongNote): MemoryNoteView {
  const editableHere = ownsMemory(ctx.task.id, note);
  const src = readableSourceInfo(note);
  return {
    kind: 'note',
    id: note.id,
    key: note.key,
    title: note.title,
    topic: note.topic,
    text: note.text,
    version: note.version,
    visibility: note.visibility,
    project: note.project,
    area: note.area,
    recall: note.recall,
    editableHere,
    ...(note.source && src.sourceConversationId ? { sourceTaskId: note.source, sourceConversationId: src.sourceConversationId, sourceTitle: src.sourceTitle } : {}),
    updated: note.updated,
  };
}

/**
 * Unified MemoryManager facade (v10 §1, §3, Decision 2A & 6.1A).
 *
 * Wraps the existing versioned SQLite/file memory store, knowledge retriever,
 * and revocation ledger behind one protocol (`add` / `delete` / `update` / `query`)
 * with zero destructive schema migration.
 *
 * Hard safety invariants:
 * - No permanent physical erasure/forgetting (`delete` is versioned soft-delete / recall-off only
 *   and requires explicit user confirmation when initiated by a model).
 * - Cross-conversation notes are strictly read-only; write attempts return a structured
 *   `cross-conversation-readonly` receipt with source metadata so the UI renders a one-click
 *   jump button back to the original conversation.
 * - Model writes require a verbatim `consentQuote` from the current user message, scope check,
 *   ownership check, `expectedVersion` check (on update/delete), and idempotency.
 */
export class MemoryManager {
  query(ctx: MemoryManagerContext, args: MemoryQueryArgs) {
    const live = db().task(ctx.task.id);
    if (!live || live.status === 'cancelled' || live.meta.actorScope === 'notify') {
      throw new Error('Memory query permission unavailable');
    }
    const grant = grantForTask(live);
    if (!grant.knowledge) throw new Error('Memory access not granted');

    // BUG-02 fix: Enforce recall prohibition at the authorization boundary BEFORE any lookup.
    const allowRecall = ctx.allowRecall !== false && isRecallAllowedForTurn(live) && consumeMemoryGrant(ctx, 'query', args);
    if (!allowRecall) {
      return {
        ok: true,
        recallProhibited: true,
        scope: args.scope ?? 'all',
        notes: [],
        knowledgeHits: [],
        hits: [],
        reason: 'recall-prohibited-for-turn',
      };
    }

    const scope = args.scope ?? 'all';
    const limit = Math.max(1, Math.min(12, Math.floor(typeof args.limit === 'number' ? args.limit : 6)));

    // 1. Direct lookup by exact note ID
    if (typeof args.id === 'string' && args.id.trim()) {
      const id = args.id.trim();
      const note = longNote(id);
      if (!note || !noteReadableForTask(live, note, scope)) {
        return {
          ok: true,
          found: false,
          note: null,
          reason: 'not-found-or-recall-disabled',
        };
      }
      captureToolRead({ kind: 'note', id: note.id, version: String(note.version) });
      ctx.onNoteSource?.({ id: note.id, version: String(note.version) });
      const view = noteView(ctx, note);
      return {
        ok: true,
        found: true,
        note: view,
        ...(args.includeHistory && ownsMemory(live.id,note) ? { revisions: memoryRevisions(note.id).slice(0, 12) } : {}),
      };
    }

    // 2. Query personal notes + authorized knowledge/messages
    const queryText = typeof args.query === 'string' ? args.query.trim() : '';
    const project = boundProject(live);
    const notes: MemoryNoteView[] = [];
    const seenIds = new Set<string>();

    if (queryText) {
      const hits = rankWithoutPublishingReads(() => searchMemory(queryText, {
        limit,
        project,
        allow: note => noteReadableForTask(live, note, scope),
      }));
      for (const hit of hits) {
        if (seenIds.has(hit.note.id)) continue;
        seenIds.add(hit.note.id);
        captureToolRead({ kind: 'note', id: hit.note.id, version: String(hit.note.version) });
        ctx.onNoteSource?.({ id: hit.note.id, version: String(hit.note.version) });
        notes.push(noteView(ctx, hit.note));
      }
    } else {
      // List recent authorized notes within scope
      const all = longNotes()
        .filter(note => noteReadableForTask(live, note, scope))
        .sort((a, b) => Date.parse(b.updated || '0') - Date.parse(a.updated || '0'))
        .slice(0, limit);
      for (const note of all) {
        seenIds.add(note.id);
        captureToolRead({ kind: 'note', id: note.id, version: String(note.version) });
        ctx.onNoteSource?.({ id: note.id, version: String(note.version) });
        notes.push(noteView(ctx, note));
      }
    }

    // Also include bounded authorized library/wiki hits directly with their REAL versions
    // (avoiding internal knowledge-graph `concept` reads that cannot be independently revalidated).
    const knowledgeHits: Array<{ kind: string; id: string; title: string; snippet: string; version: string }> = [];
    if (queryText && scope !== 'current' && live.meta.conversationOnly !== '1' && live.meta.workspaceOnly !== '1') {
      const result = rankWithoutPublishingReads(() => retrieve(queryText, 'current', grant, { limit, chars: 1600, candidates: 60, ms: 80 }));
      for (const hit of result.hits) {
        if (hit.kind !== 'wiki' && hit.kind !== 'source') continue;
        const ev = hit.evidence;
        if (!ev || !('version' in ev) || ev.version == null) continue;
        const version = String(ev.version);
        if (!sourceCurrent(live,{kind:hit.kind,id:hit.id,version})) continue;
        captureToolRead({kind:hit.kind, id:hit.id, version});
        knowledgeHits.push({kind:hit.kind, id:hit.id, title:hit.title, snippet:hit.snippet, version});
      }
    }

    return {
      ok: true,
      scope,
      project: project.id,
      notes,
      knowledgeHits,
      hits: [
        ...notes.map(n => ({ kind: 'note', id: n.id, version: n.version, title: n.title, snippet: n.text.slice(0, 280), editableHere: n.editableHere })),
        ...knowledgeHits,
      ],
    };
  }

  add(ctx: MemoryManagerContext, args: MemoryAddArgs) {
    const live = db().task(ctx.task.id);
    if (!live || live.status === 'cancelled' || live.meta.mergedInto ||
        live.meta.conversationOnly === '1' || live.meta.workspaceOnly === '1' ||
        live.meta.actorScope === 'notify' || (ctx.actor.scope !== 'full' && ctx.actor.scope !== 'standard')) {
      return { committed: false, error: 'permission-denied', message: 'Long-term memory write is not authorized in this conversation.' };
    }
    if (!memoryOwner(live.id)) {
      return { committed: false, error: 'no-conversation-owner', message: 'Conversation has no writable memory owner.' };
    }
    const consent = verifyQuoteOrigin(ctx.message, args.consentQuote);
    if (!consent.ok) {
      return { committed: false, error: consent.error, message: 'An explicit verbatim save/remember authorization quote from the current user message is required before saving long-term memory.' };
    }
    const text = typeof args.text === 'string' ? args.text.trim().slice(0, 2000) : '';
    if (typeof args.text === 'string' && args.text.trim().length > 2000) return {committed:false,error:'text-too-long'};
    if (!text) {
      return { committed: false, error: 'empty-text', message: 'Memory text cannot be empty.' };
    }
    if (!consumeMemoryGrant(ctx,'add',args)) return {committed:false,requiresConfirmation:true,error:'authorization-required'};

    const visibility: 'project' | 'global' = args.visibility === 'global' ? 'global' : 'project';
    const area: MemoryArea = args.area === 'research' || args.area === 'life' ? args.area : 'general';
    const project = boundProject(live);
    const sourceRef = ctx.sourceRowId ? `row:${ctx.sourceRowId}` : live.id;
    const topic = (typeof args.topic === 'string' && args.topic.trim())
      ? args.topic.trim().slice(0, 80)
      : (args.title?.trim() || text).slice(0, 80);

    // Decision 2A: Cross-project global writes from model require explicit host confirmation.
    if (visibility === 'global') {
      const write: MemoryWrite = {
        key: `person-${contentHash(text).slice(0, 16)}`,
        subject: (args.title?.trim() || topic || text).slice(0, 120),
        topic,
        text,
        scope: 'long',
        visibility: 'global',
        area,
        origin: 'model',
        recall: true,
      };
      // `commitMemory` with origin: 'model' and approved: false stages a reviewable candidate!
      commitMemory(live.id, [write], ctx.actor, { origin: 'model', sourceRef, requireDone: false, approved: false });
      return {
        committed: false,
        requiresConfirmation: true,
        error: 'global-scope-requires-confirmation',
        message: 'Cross-project global memory writes require explicit user confirmation. A pending memory candidate has been staged for review.',
      };
    }

    // Idempotency: if an active note owned by this conversation already stores the exact same text & project, reuse it.
    const existing = longNotes().find(n =>
      noteReadableForTask(live,n) && ownsMemory(live.id, n) &&
      n.visibility === 'project' && n.project === project.id &&
      n.text.trim() === text,
    );
    if (existing) {
      captureToolRead({ kind: 'note', id: existing.id, version: String(existing.version) });
      ctx.onNoteSource?.({ id: existing.id, version: String(existing.version) });
      ctx.onMutated?.({ id:existing.id, version:String(existing.version), action:'add' });
      return {
        committed: true,
        idempotent: true,
        note: noteView(ctx, existing),
      };
    }

    const write: MemoryWrite = {
      key: `person-${contentHash(text).slice(0, 16)}`,
      subject: (args.title?.trim() || topic || text).slice(0, 120),
      topic,
      text,
      scope: 'long',
      visibility: 'project',
      projectId: project.id,
      project: project.label,
      area,
      origin: 'person',
      recall: true,
    };

    const paths = commitMemory(live.id, [write], ctx.actor, { origin: 'person', sourceRef, requireDone: false });
    if (!paths.length) {
      return { committed: false, error: 'commit-rejected', message: 'Host refused or skipped the memory write.' };
    }
    const id = basename(paths[0]!, '.md');
    const saved = longNote(id);
    if (!saved || !noteReadableForTask(live,saved) || !saved.recall || saved.deleted || saved.text !== text || !ownsMemory(live.id,saved)) return {committed:false,error:'commit-unverified'};
    invalidateContextCache(live.id);
    ctx.onMutated?.({ id, version: String(saved?.version ?? 1), action: 'add' });
    if (saved) {
      captureToolRead({ kind: 'note', id: saved.id, version: String(saved.version) });
      ctx.onNoteSource?.({ id: saved.id, version: String(saved.version) });
    }
    return {
      committed: true,
      idempotent: false,
      id,
      version: saved?.version ?? 1,
      note: saved ? noteView(ctx, saved) : { kind: 'note', id, version: 1, text, visibility: 'project', project: project.id, area, recall: true, editableHere: true },
    };
  }

  update(ctx: MemoryManagerContext, args: MemoryUpdateArgs) {
    const live = db().task(ctx.task.id);
    if (!live || live.status === 'cancelled' || live.meta.mergedInto ||
        live.meta.actorScope === 'notify' || (ctx.actor.scope !== 'full' && ctx.actor.scope !== 'standard')) {
      return { committed: false, error: 'permission-denied', message: 'Memory update is not authorized.' };
    }
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) return { committed: false, error: 'missing-id', message: 'Exact memory note id is required.' };
    const authorized = consumeMemoryGrant(ctx,'update',args);
    if (!authorized && !consumeReadonlyTarget(ctx,'update',args)) return {committed:false,error:'not-found'};
    if (ctx.allowRecall === false || !isRecallAllowedForTurn(live)) return {committed:false,error:'not-found'};
    const note = longNote(id);
    if (!note || !noteReadableForTask(live, note, 'all')) {
      return { committed: false, error: 'not-found', message: 'No active memory note matches that id.' };
    }

    // Strict cross-conversation read-only boundary (v10 §3 & Decision 2A):
    // BUG-03 fix: If a foreign note has recall disabled or is deleted, NEVER disclose its title or existence!
    if (!ownsMemory(live.id, note)) {
      if (!noteReadableForTask(live, note, 'all')) {
        return { committed: false, error: 'not-found', message: 'No active accessible memory note matches that id.' };
      }
      captureToolRead({ kind: 'note', id: note.id, version: String(note.version) });
      ctx.onNoteSource?.({ id: note.id, version: String(note.version), readonly: true });
      const src = readableSourceInfo(note);
      return {
        committed: false,
        error: 'cross-conversation-readonly',
        message: 'This long-term memory belongs to another conversation and is read-only here. Tell the user clearly that it cannot be edited across conversations and direct them to use the button below to open the original conversation.',
        source: {
          kind: 'note',
          id: note.id,
          version: note.version,
          title: note.title,
          sourceTaskId: note.source,
          sourceConversationId: src.sourceConversationId,
          sourceTitle: src.sourceTitle,
        },
      };
    }

    if (typeof args.expectedVersion !== 'number' || !Number.isSafeInteger(args.expectedVersion) || args.expectedVersion !== note.version) {
      return {
        committed: false,
        error: 'version-conflict',
        expectedVersion: args.expectedVersion,
        currentVersion: note.version,
        message: `Version mismatch: note ${note.id} is at version ${note.version}. Re-query before updating.`,
      };
    }

    if (!authorized) return {committed:false,error:'not-found'};
    const consent = verifyQuoteOrigin(ctx.message, args.consentQuote);
    if (!consent.ok) {
      return { committed: false, error: consent.error, message: 'An explicit verbatim update/correction authorization quote from the current user message is required before updating long-term memory.' };
    }

    if (args.visibility === 'global' && note.visibility !== 'global') {
      return {
        committed: false,
        requiresConfirmation: true,
        error: 'global-scope-requires-confirmation',
        message: 'Promoting a project memory to global visibility requires explicit user confirmation in Memory settings.',
      };
    }

    const nextText = typeof args.text === 'string' && args.text.trim() ? args.text.trim().slice(0, 2000) : null;

    const textChanged = nextText !== null && nextText !== note.text.trim();
    const patch: { recall?: boolean; visibility?: 'project' | 'global'; area?: MemoryArea } = {};
    if (typeof args.recall === 'boolean' && args.recall !== note.recall) patch.recall = args.recall;
    if (args.area && args.area !== note.area && (args.area === 'general' || args.area === 'research' || args.area === 'life')) {
      patch.area = args.area;
    }
    if (args.visibility === 'project' && note.visibility !== 'project') patch.visibility = 'project';

    // Idempotency: nothing actually changed.
    if (!textChanged && Object.keys(patch).length === 0) {
      ctx.onMutated?.({id:note.id,version:String(note.version),action:'update'});
      captureToolRead({ kind: 'note', id: note.id, version: String(note.version) });
      ctx.onNoteSource?.({ id: note.id, version: String(note.version) });
      return {
        committed: true,
        idempotent: true,
        previousVersion: note.version,
        note: noteView(ctx, note),
      };
    }

    const previousVersion = note.version;
    if (textChanged && Object.keys(patch).length) return {committed:false,error:'separate-metadata-change-required'};
    if (textChanged && nextText) {
      correctMemory(note.id, nextText, ctx.actor);
    }
    if (Object.keys(patch).length > 0) {
      controlMemory(note.id, patch, ctx.actor);
    }

    const updated = longNote(note.id);
    if (!updated || (updated.recall && !noteReadableForTask(live,updated)) || updated.version <= previousVersion || (nextText && updated.text !== nextText)) return {committed:false,error:'commit-unverified'};
    const nextVersion = String(updated.version);
    try {
      invalidateMemoryDependents(memoryObjectId('note', note.id), {
        action: updated && !updated.recall ? 'withdraw' : 'update',
        reason: 'memory.update',
      });
      invalidateWorkingStateForDependency('note', note.id, 'memory.update', {
        hardBlock: !!(updated && !updated.recall),
        newVersion: nextVersion,
      });
    } catch {}
    invalidateContextCache();
    ctx.onMutated?.({ id: note.id, version: nextVersion, action: 'update' });
    if (updated.recall) {
      captureToolRead({ kind: 'note', id: updated.id, version: String(updated.version) });
      ctx.onNoteSource?.({ id: updated.id, version: String(updated.version) });
    }
    return {
      committed: true,
      idempotent: false,
      previousVersion,
      version: updated?.version ?? previousVersion + 1,
      note: updated.recall ? noteView(ctx, updated) : null,
    };
  }

  /**
   * Decision 2A: NO permanent physical erasure / forgetting.
   * Only versioned soft-delete / recall-off (preserving full revision history),
   * and any model-initiated deletion ALWAYS requires explicit user confirmation.
   */
  delete(ctx: MemoryManagerContext, args: MemoryDeleteArgs) {
    const live = db().task(ctx.task.id);
    if (!live || live.status === 'cancelled' || live.meta.actorScope === 'notify') {
      return { committed: false, error: 'permission-denied', message: 'Memory deletion is not authorized.' };
    }
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!consumeMemoryGrant(ctx,'delete',args) && !consumeReadonlyTarget(ctx,'delete',args)) return {committed:false,error:'not-found'};
    if (ctx.allowRecall === false || !isRecallAllowedForTurn(live)) return {committed:false,error:'not-found'};
    const note = id ? longNote(id) : null;
    if (!note || !noteReadableForTask(live, note, 'all')) {
      return { committed: false, error: 'not-found', message: 'No active memory note matches that id.' };
    }
    if (!ownsMemory(live.id, note)) {
      // BUG-03 fix: Never leak title/metadata of a recall-disabled or inaccessible foreign note.
      if (!noteReadableForTask(live, note, 'all')) {
        return { committed: false, error: 'not-found', message: 'No active accessible memory note matches that id.' };
      }
      captureToolRead({ kind: 'note', id: note.id, version: String(note.version) });
      ctx.onNoteSource?.({ id: note.id, version: String(note.version), readonly: true });
      const src = readableSourceInfo(note);
      return {
        committed: false,
        error: 'cross-conversation-readonly',
        message: 'This memory belongs to another conversation and cannot be deleted from here.',
        source: { kind: 'note', id: note.id, version: note.version, title: note.title, sourceConversationId: src.sourceConversationId, sourceTitle: src.sourceTitle },
      };
    }
    if (typeof args.expectedVersion !== 'number' || !Number.isSafeInteger(args.expectedVersion) || args.expectedVersion !== note.version) {
      return {
        committed: false,
        error: 'version-conflict',
        currentVersion: note.version,
        message: `Version mismatch: note ${note.id} is at version ${note.version}.`,
      };
    }
    const consent = verifyQuoteOrigin(ctx.message, args.consentQuote);
    if (!consent.ok) {
      return { committed: false, error: consent.error, message: 'An explicit verbatim deletion/recall-off authorization quote from the current user message is required.' };
    }


    const mode = args.mode === 'disable-recall' ? 'disable-recall' : 'soft-delete';
    // Record an audit ledger entry for the confirmation request (never mutates the note silently).
    db().ledger({
      taskId: live.id,
      runId: null,
      action: 'memory.delete.confirm_required',
      initiator: 'engine',
      device: ctx.actor.device,
      detail: { id: note.id, version: note.version, mode, permanentEraseAllowed: false },
    });
    return {
      committed: false,
      requiresConfirmation: true,
      permanentEraseAllowed: false,
      mode,
      id: note.id,
      version: note.version,
      title: note.title,
      message: mode === 'disable-recall'
        ? 'Disabling recall for a long-term memory requires explicit user confirmation (version history is preserved). Ask the user to confirm or toggle Recall off in Memory settings.'
        : 'Deleting a long-term memory is a versioned soft-delete (history is preserved, never permanently erased) and requires explicit user confirmation. Ask the user to confirm or manage it in Memory settings.',
    };
  }
}

export const memoryManager = new MemoryManager();
