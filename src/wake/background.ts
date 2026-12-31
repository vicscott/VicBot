import { db } from '../store';
import {
  warmConversationContext,
  saveAuxiliaryWorkingState,
  appendWorkingStateIncrement,
  invalidateContextCache,
} from '../context/manager';
import { effectiveConversation } from '../context/talk-frame';
import { partitionEvidence } from '../context/chair-edits';
import { historyAccess } from '../context/history-access';
import { conversationName } from '../conversation-name';
import { runToolFreeModel } from '../engine/model-call';
import { extractJsonObject } from '../article-parser';

export type BackgroundJobKind =
  | 'update-index'
  | 'prepare-next-context'
  | 'update-title'
  | 'update-summary-topic'
  | 'organize-working-state';

interface JobRow {
  dedupe_key: string;
  kind: BackgroundJobKind;
  task_id: string | null;
  conversation_id: string | null;
  source_version: string;
  priority: number;
  state: string;
  attempts: number;
  payload: string;
}

const MAX_ATTEMPTS = 3;
/** Idle debounce before spending Low/Medium background LLM calls (Decision 4A). */
function llmIdleDebounceMs(): number {
  const raw = Number(process.env.VICBOT_BG_LLM_DEBOUNCE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 20_000;
}

// Track active synchronous foreground requests (HTTP intake, streaming, etc.)
// so background jobs yield immediately and can be aborted when foreground wakes.
let foregroundDepth = 0;
let activeJobController: AbortController | null = null;
let pumpTimer: Timer | null = null;
let pumping = false;

export function notifyForegroundActive(): void {
  if (activeJobController && !activeJobController.signal.aborted) {
    activeJobController.abort(new Error('preempted-by-foreground'));
  }
}

export function enterForeground(): () => void {
  foregroundDepth++;
  notifyForegroundActive();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    foregroundDepth = Math.max(0, foregroundDepth - 1);
    if (foregroundDepth === 0) scheduleBackgroundPump(400);
  };
}

/** Check live foreground intake, durable pending_say queue, and active user tasks. */
export function foregroundBusy(): boolean {
  if (foregroundDepth > 0) return true;
  const store = db();
  if (store.db.query("SELECT 1 FROM pending_say WHERE state IN ('queued','running') LIMIT 1").get()) return true;
  return store.tasksIn(['queued', 'working', 'verifying']).some(
    t => !t.pause && t.role !== 'tune' && t.meta.kind !== 'self-review' && t.meta.knowledgeMaintenance !== '1',
  );
}

// Single-flight idle wrapper for legacy periodic maintenance (indexing, KAG relations).
let claimed = false;
export async function whenIdle<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  if (claimed || pumping || foregroundBusy()) return null;
  claimed = true;
  const controller = new AbortController();
  const prev = activeJobController;
  activeJobController = controller;
  try {
    return await run(controller.signal);
  } catch (err) {
    if (controller.signal.aborted) return null;
    throw err;
  } finally {
    if (activeJobController === controller) activeJobController = prev;
    claimed = false;
  }
}

function hasBackgroundTable(): boolean {
  try {
    return !!db().db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='background_jobs'").get();
  } catch {
    return false;
  }
}

function priorityFor(kind: BackgroundJobKind): number {
  if (kind === 'update-index' || kind === 'prepare-next-context') return 0;
  if (kind === 'update-title' || kind === 'update-summary-topic') return 1;
  return 2; // organize-working-state (Medium effort)
}

/**
 * Enqueue a durable, deduplicated background job.
 * Any older queued job for the same (conversation_id, kind) is automatically
 * dropped so stale background work can never overwrite newer conversation state.
 */
export function enqueueBackgroundJob(opts: {
  kind: BackgroundJobKind;
  taskId: string | null;
  conversationId: string | null;
  sourceVersion: string;
  payload?: Record<string, unknown>;
}): boolean {
  if (!hasBackgroundTable()) return false;
  const scope = opts.conversationId ?? opts.taskId ?? 'global';
  const dedupeKey = `${opts.kind}:${scope}:${opts.sourceVersion}`;
  const now = Date.now();
  const priority = priorityFor(opts.kind);
  const store = db();
  const inserted = store.tx(() => {
    if (store.db.query('SELECT 1 FROM background_jobs WHERE dedupe_key=?').get(dedupeKey)) return false;
    if (opts.conversationId) {
      store.db.query(
        `UPDATE background_jobs SET state='dropped', updated_at=?
         WHERE conversation_id=? AND kind=? AND source_version<>? AND state='queued'`,
      ).run(now, opts.conversationId, opts.kind, opts.sourceVersion);
    }
    store.db.query(
      `INSERT OR IGNORE INTO background_jobs
        (dedupe_key, kind, task_id, conversation_id, source_version, priority, state, attempts, payload, created_at, updated_at)
       VALUES(?,?,?,?,?,?,'queued',0,?,?,?)`,
    ).run(
      dedupeKey,
      opts.kind,
      opts.taskId,
      opts.conversationId,
      opts.sourceVersion,
      priority,
      JSON.stringify(opts.payload ?? {}),
      now,
      now,
    );
    return true;
  });
  if (!inserted) return false;
  scheduleBackgroundPump(opts.kind === 'update-index' || opts.kind === 'prepare-next-context' ? 80 : llmIdleDebounceMs());
  return true;
}

/**
 * Stage 4 (Decision 4A — Tiered On-Demand Background Scheduling):
 * Immediately after delivery, enqueue ONLY local deterministic jobs (0 tokens).
 * Low/Medium background LLM jobs are gated by content accumulation thresholds
 * AND an idle debounce window so rapid follow-ups never waste tokens or race foreground.
 */
export function schedulePostDeliveryJobs(taskId: string, conversationId: string | null, sourceVersion?: string | null): void {
  const store = db();
  const task = store.task(taskId);
  if (!task || task.parentId || task.meta.actorScope === 'notify' || task.status === 'cancelled' || task.meta.mergedInto) return;
  const view = effectiveConversation(task);
  const version = sourceVersion ?? view?.revision ?? String(task.updatedAt);
  const convId = conversationId ?? view?.rows.at(-1)?.conversationId ?? null;

  // Invalidate any stale Stage 1 cache immediately, then enqueue local deterministic maintenance.
  invalidateContextCache(task.id);

  // Tier 0: Local deterministic jobs (0 tokens, immediate)
  enqueueBackgroundJob({ kind: 'update-index', taskId: task.id, conversationId: convId, sourceVersion: version });
  enqueueBackgroundJob({ kind: 'prepare-next-context', taskId: task.id, conversationId: convId, sourceVersion: version });

  // Tier 1: On-demand Low-effort title condensing ONLY when title is still a long verbatim copy.
  if (task.meta.customTitle !== '1' && task.title.trim().length > 26) {
    enqueueBackgroundJob({ kind: 'update-title', taskId: task.id, conversationId: convId, sourceVersion: version });
  }

  // Tier 1/2: On-demand summary & working-state synthesis ONLY after meaningful accumulated content
  // (at least 4 turns, long inputs, or multiple corrections) — debounced behind idle window.
  if (view && (view.inputs.length >= 4 || view.inputs.some(i => i.text.length > 220))) {
    enqueueBackgroundJob({ kind: 'update-summary-topic', taskId: task.id, conversationId: convId, sourceVersion: version });
  }
  if (view && (view.inputs.length >= 4 || view.corrections.length >= 2)) {
    enqueueBackgroundJob({ kind: 'organize-working-state', taskId: task.id, conversationId: convId, sourceVersion: version });
  }
}

function backgroundLlmAllowed(): boolean {
  // Never spawn background model calls during unit-test fixtures or when explicitly disabled.
  if (process.env.VICBOT_SEMANTIC_FIXTURE === '1') return false;
  if (process.env.VICBOT_BACKGROUND_LLM === '0') return false;
  return true;
}

function jobStillCurrent(job: JobRow): boolean {
  if (!job.task_id) return true;
  const task = db().task(job.task_id);
  if (!task || task.status === 'cancelled' || task.meta.mergedInto) return false;
  const view = effectiveConversation(task);
  if (view && view.revision !== job.source_version && job.source_version !== String(task.updatedAt)) {
    return false;
  }
  if (job.conversation_id && !historyAccess().allowed(job.conversation_id)) return false;
  return true;
}

function localSynthesizeWorkingState(taskId: string, conversationId: string | null, sourceVersion: string): void {
  const task = db().task(taskId);
  if (!task || !conversationId) return;
  const view = effectiveConversation(task);
  if (!view) return;
  const evidence = partitionEvidence(view.inputs, view.edits.retired);
  const current = evidence?.current ?? view.inputs;
  const focus = current.at(-1)?.text.trim().replace(/\s+/g, ' ').slice(0, 200) ?? '';
  const summary = current.slice(-4).map(r => r.text.trim().replace(/\s+/g, ' ').slice(0, 140)).join(' | ').slice(0, 800);
  // BUG-05 fix: Local background warmup updates ONLY auxiliary summary & focus;
  // it NEVER overwrites authoritative working facts committed via ContextManager!
  saveAuxiliaryWorkingState({ conversationId, taskId, sourceVersion, summary, focus, topics: [] });
}

async function runBackgroundModelRefine(
  job: JobRow,
  operation: 'background.organize' | 'context.rebuild',
  system: string,
  prompt: string,
  signal: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (!backgroundLlmAllowed() || !job.task_id) return null;
  if (foregroundBusy() || signal.aborted) return null;
  const source=db().task(job.task_id);
  if (!source || source.status!=='done' || source.meta.actorScope!=='full' || !source.meta.actorDevice ||
      source.meta.conversationOnly==='1' || source.meta.workspaceOnly==='1' || source.meta.projectBound==='1') return null;
  const {stillAuthorized}=await import('../pending-say');
  const {withMaintenanceDecision}=await import('../engine/intake');
  const allowed=()=>!signal.aborted && jobStillCurrent(job) && stillAuthorized({device:source.meta.actorDevice!,scope:'full'});
  if (!allowed()) return null;
  const outcome = await withMaintenanceDecision(source, draft=>runToolFreeModel({
    taskId: draft.id,
    requestId: null,
    kinds: [],
    purpose: 'semantics',
    operation,
    scope: 'full',
    system,
    prompt,
    signal,
    timeoutMs: 25_000,
    maxMinutes: 0.5,
  }));
  if (!allowed()) return null;
  if (!outcome.ok || !outcome.text) {
    if (signal.aborted) return null;
    throw Error('Background model request failed');
  }
  if (signal.aborted) return null;
  const parsed = extractJsonObject(outcome.text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Invalid background response');
  return parsed as Record<string, unknown>;
}

async function executeJob(job: JobRow, signal: AbortSignal): Promise<'done' | 'dropped' | 'requeue'> {
  if (!jobStillCurrent(job)) return 'dropped';
  if (signal.aborted || foregroundBusy()) return 'requeue';

  const task = job.task_id ? db().task(job.task_id) : null;
  switch (job.kind) {
    case 'update-index': {
      if (!job.conversation_id) return 'done';
      // Triggers update FTS transactionally. Repair only missing tail rows, without rebuilding other Talks.
      const sql=db().db;
      sql.query(`INSERT INTO thread_fts(rowid,text)
        SELECT id,text FROM (SELECT id,text FROM thread WHERE conversation_id=? ORDER BY id DESC LIMIT 32) t
        WHERE NOT EXISTS (SELECT 1 FROM thread_fts_docsize d WHERE d.id=t.id)`).run(job.conversation_id);
      return 'done';
    }
    case 'prepare-next-context': {
      if (task) {
        localSynthesizeWorkingState(task.id, job.conversation_id, job.source_version);
        warmConversationContext(task.id);
      }
      return 'done';
    }
    case 'update-title': {
      if (!task || !job.conversation_id) return 'done';
      // Respect user-renamed titles and revised/restricted conversation titles.
      if (task.meta.customTitle === '1') return 'done';
      const currentTitle = task.title.trim();
      const deterministic = conversationName(task);
      // Only spend a Low-effort background model call when the title is still a long verbatim copy.
      if (deterministic && deterministic.length <= 24 && deterministic !== currentTitle) {
        if (!jobStillCurrent(job)) return 'dropped';
        db().patchTask(task.id, { title: deterministic });
        return 'done';
      }
      if (currentTitle.length <= 26 || !backgroundLlmAllowed()) return 'done';
      const view = effectiveConversation(task);
      const excerpt = view?.inputs.slice(0, 2).map(i => i.text.slice(0, 200)).join('\n') ?? currentTitle;
      const parsed = await runBackgroundModelRefine(
        job,
        'background.organize',
        'Return JSON only: {"title":"concise 4-16 char title matching user language"}. No quotes, no punctuation.',
        `Summarize a concise conversation title from:\n${excerpt}`,
        signal,
      );
      if (signal.aborted) return 'requeue';
      const nextTitle = typeof parsed?.title === 'string' ? parsed.title.trim().slice(0, 48) : '';
      if (nextTitle && jobStillCurrent(job) && !db().task(task.id)?.meta.customTitle) {
        db().patchTask(task.id, { title: nextTitle });
      }
      return 'done';
    }
    case 'update-summary-topic': {
      if (!task || !job.conversation_id) return 'done';
      localSynthesizeWorkingState(task.id, job.conversation_id, job.source_version);
      if (!backgroundLlmAllowed()) return 'done';
      const view = effectiveConversation(task);
      // A short conversation already fits verbatim in the local projection.
      if (!view || view.edits.unresolved.length || view.inputs.length<=4 && view.inputs.every(i=>i.text.length<=140)) return 'done';
      const snippet = partitionEvidence(view.inputs,view.edits.retired)?.current.slice(-4).map(i => `[#${i.row}] ${i.text.slice(0, 220)}`).join('\n');
      if (!snippet) return 'dropped';
      const parsed = await runBackgroundModelRefine(
        job,
        'background.organize',
        'Return JSON only: {"summary":"1-2 concise sentences","focus":"current focus phrase","topics":["1-3 short tags"]}. Preserve exact numbers.',
        `Summarize recent conversation state:\n${snippet}`,
        signal,
      );
      if (signal.aborted) return 'requeue';
      if (parsed && jobStillCurrent(job)) {
        const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
        const focus = typeof parsed.focus === 'string' ? parsed.focus.trim() : '';
        const topics = Array.isArray(parsed.topics) ? parsed.topics.filter((t): t is string => typeof t === 'string' && !!t.trim()).slice(0, 6) : [];
        if (summary || focus || topics.length) {
          saveAuxiliaryWorkingState({
            conversationId: job.conversation_id,
            taskId: task.id,
            sourceVersion: job.source_version,
            summary,
            focus,
            topics,
          });
          warmConversationContext(task.id);
        }
      }
      return 'done';
    }
    case 'organize-working-state': {
      if (!task || !job.conversation_id) return 'done';
      localSynthesizeWorkingState(task.id, job.conversation_id, job.source_version);
      if (!backgroundLlmAllowed()) return 'done';
      const view = effectiveConversation(task);
      if (!view || view.edits.unresolved.length || view.inputs.length<=6 && view.inputs.every(i=>i.text.length<=180)) return 'done';
      const evidence = partitionEvidence(view.inputs, view.edits.retired);
      if (!evidence) return 'dropped';
      const lines = evidence.current.slice(-6).map(i => `[#${i.row}] ${i.text.slice(0, 260)}`).join('\n');
      const parsed = await runBackgroundModelRefine(
        job,
        'context.rebuild',
        'Return JSON only: {"summary":"concise working state","focus":"active question/object","topics":["tags"],"facts":[{"label":"field","value":"exact value","status":"current|superseded|temporary"}]}. Never invent values.',
        `Organize structured working state from active turns:\n${lines}`,
        signal,
      );
      if (signal.aborted) return 'requeue';
      if (parsed && jobStillCurrent(job)) {
        const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
        const focus = typeof parsed.focus === 'string' ? parsed.focus.trim() : '';
        const topics = Array.isArray(parsed.topics) ? parsed.topics.filter((t): t is string => typeof t === 'string').slice(0, 6) : [];
        const addFacts: Array<{ label: string; value: string; status: 'current' | 'temporary'; row?: number }> = Array.isArray(parsed.facts)
          ? parsed.facts.flatMap(item => {
              if (!item || typeof item !== 'object') return [];
              const rec = item as Record<string, unknown>;
              if (typeof rec.label !== 'string' || typeof rec.value !== 'string') return [];
              if (rec.status === 'superseded') return [];
              const status: 'current' | 'temporary' = rec.status === 'temporary' ? 'temporary' : 'current';
              const anchor=evidence.current.find(r=>r.text.includes(String(rec.value)) && lines.includes(`[#${r.row}]`) && !!String(rec.value).trim());
              if (!anchor) return [];
              return [{ row:anchor.row, label: rec.label.slice(0, 60), value: rec.value.slice(0, 120), status }];
            }).slice(0, 16)
          : [];
        // BUG-05 fix: Submit version-checked incremental additions ONLY; never overwrite existing facts.
        appendWorkingStateIncrement({
          conversationId: job.conversation_id,
          taskId: task.id,
          expectedSourceVersion: job.source_version,
          summary,
          focus,
          topics,
          addFacts,
        });
        warmConversationContext(task.id);
      }
      return 'done';
    }
  }
}

export async function pumpBackgroundJobs(): Promise<number> {
  if (pumping || claimed || !hasBackgroundTable() || foregroundBusy()) return 0;
  pumping = true;
  let processed = 0;
  try {
    const store = db();
    // Reclaim any jobs left running from an interrupted process.
    store.db.query("UPDATE background_jobs SET state='queued' WHERE state='running'").run();
    const debounceMs = llmIdleDebounceMs();
    for (let i = 0; i < 6; i++) {
      if (foregroundBusy()) break;
      const readyCutoff = Date.now() - debounceMs;
      const next = store.db.query(
        `SELECT dedupe_key, kind, task_id, conversation_id, source_version, priority, state, attempts, payload
         FROM background_jobs
         WHERE state='queued' AND (priority = 0 OR updated_at <= ?)
         ORDER BY priority ASC, updated_at ASC LIMIT 1`,
      ).get(readyCutoff) as JobRow | null;
      if (!next) break;
      if (next.attempts >= MAX_ATTEMPTS) {
        store.db.query("UPDATE background_jobs SET state='failed', error='retry limit reached', updated_at=? WHERE dedupe_key=?")
          .run(Date.now(), next.dedupe_key);
        continue;
      }
      store.db.query("UPDATE background_jobs SET state='running', attempts=attempts+1, updated_at=? WHERE dedupe_key=?")
        .run(Date.now(), next.dedupe_key);
      const controller = new AbortController();
      activeJobController = controller;
      try {
        const outcome = await executeJob(next, controller.signal);
        const now = Date.now();
        if (outcome === 'requeue') {
          store.db.query("UPDATE background_jobs SET state='queued', attempts=MAX(0,attempts-1), updated_at=? WHERE dedupe_key=?")
            .run(now, next.dedupe_key);
          break;
        }
        store.db.query('UPDATE background_jobs SET state=?, updated_at=? WHERE dedupe_key=?')
          .run(outcome, now, next.dedupe_key);
        processed++;
      } catch (err) {
        const now = Date.now();
        const msg = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
        const state = next.attempts + 1 >= MAX_ATTEMPTS ? 'failed' : 'queued';
        store.db.query('UPDATE background_jobs SET state=?, error=?, updated_at=? WHERE dedupe_key=?')
          .run(state, msg, now, next.dedupe_key);
      } finally {
        if (activeJobController === controller) activeJobController = null;
      }
    }
  } finally {
    pumping = false;
    if (hasBackgroundTable()) {
      const pending = db().db.query(
        "SELECT priority, updated_at FROM background_jobs WHERE state='queued' ORDER BY priority ASC, updated_at ASC LIMIT 1",
      ).get() as { priority: number; updated_at: number } | null;
      if (pending) {
        const waitMs = pending.priority === 0 ? 150 : Math.max(250, llmIdleDebounceMs() - (Date.now() - pending.updated_at) + 50);
        scheduleBackgroundPump(waitMs);
      }
    }
  }
  return processed;
}

export function scheduleBackgroundPump(delayMs = 250): void {
  if (pumpTimer) return;
  pumpTimer = setTimeout(() => {
    pumpTimer = null;
    void pumpBackgroundJobs().catch(() => { /* tick will retry durable work */ });
  }, delayMs);
  pumpTimer.unref();
}
