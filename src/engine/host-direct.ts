import { sourceCurrent } from '../memory/access';
import { db } from '../store';
import { hasTestSemanticOverride } from '../semantics';
import { externalChannelActor } from '../semantics/intake';
import { recognizeCapability } from '../capabilities/registry';
import { xhsShareMessage } from '../social/xhs';
import { isWechatUrl } from './triage';
import {
  buildUnifiedTurnContext,
  prepareTurnParallelContext,
  type ParallelTurnPrep,
} from '../context/manager';
import { isRecallAllowedForTurn } from '../context/recall-policy';
import { talkProjectMeta } from '../context/talk-project';
import { modelVersion } from '../bots/model-manager';
import { normalizeModelReference } from '../bots/models';
import { longNote } from '../wake/memory';
import { personSaid } from './host';
import { kick } from '../wake/kick';
import type { Actor, IntakeOptions, IntakeResult } from './tasks';
import type { PromptKind, Task, ThreadRow } from '../types';

const URL_OR_DOI = /(?:https?:\/\/|doi\.org\/|\b10\.\d{4,9}\/\S+)/i;
const EXPLICIT_TARGET = /^\s*(?:@[a-z0-9][a-z0-9-]{0,31}\b|#t[0-9a-f]{10}\b)/i;

export type StreamingPolicy = 'immediate' | 'after-read' | 'after-commit' | 'buffered';

export interface HostRunReceipts {
  readNotes: Array<{ id: string; version: string }>;
  writeCommits: Array<{ action: 'add' | 'update'; id: string; version: string }>;
  readonlyRefusals: Array<{ id: string; version: string }>;
  confirmRequired: Array<{ action: string; id?: string }>;
  usedMemoryQuery: boolean;
  evidence?: Array<{kind:string;id:string;version:string;text:string;editableHere?:boolean;sourceTitle?:string;current?:(task:Task)=>boolean}>;
  review?: {kind:string;refs:number[]} | null;
}

export function emptyHostRunReceipts(): HostRunReceipts {
  return {
    readNotes: [],
    writeCommits: [],
    readonlyRefusals: [],
    confirmRequired: [],
    usedMemoryQuery: false,
  };
}

/**
 * True Host Plan C (v10 §4) is enabled by default in production and real-browser
 * sessions. Tests that inject a scripted SemanticService via `setSemanticServiceForTest`
 * or set `VICBOT_SEMANTIC_FIXTURE=1` keep exercising the legacy semantic mock contract
 * unless `VICBOT_HOST_PLAN_C=1` is explicitly set.
 */
export function hostPlanCEnabled(): boolean {
  if (process.env.VICBOT_HOST_PLAN_C === '0') return false;
  if (process.env.VICBOT_HOST_PLAN_C === '1') return true;
  return !hasTestSemanticOverride();
}

export function detectLanguage(text: string): 'zh' | 'en' {
  return /[\u3400-\u9fff]/u.test(text) ? 'zh' : 'en';
}

/**
 * Deterministic gate deciding whether a Talk message takes True Host Plan C
 * (bypassing serial `talk.understand` JSON classification) vs specialized
 * intake paths (attachments, URL/DOI/article reading, explicit harness/route pins,
 * quotes/revisions, external channels, or orchestrated tasks).
 */
export function eligibleHostPlanC(text: string, opts: IntakeOptions, actor: Actor): boolean {
  if (!hostPlanCEnabled()) return false;
  if (actor.scope !== 'full' || externalChannelActor(actor)) return false;
  const clean = text.trim();
  if (!clean || clean.startsWith('/')) return false;
  if (opts.attachments?.length || opts.quote || opts.route || opts.effort || opts.browser || opts.interrupt || opts.snapshot || opts.mode === 'unattended') {
    return false;
  }
  if (EXPLICIT_TARGET.test(clean)) return false;
  // An explicit service turn handles shared URLs via the granted connectors only.
  if (!opts.connections && (URL_OR_DOI.test(clean) || xhsShareMessage(clean) || isWechatUrl(clean))) return false;
  const lang = detectLanguage(clean);
  if (!opts.connections && recognizeCapability(clean, lang)) return false;

  const targetId = opts.taskId ?? (!opts.fresh && opts.context ? opts.context : null);
  if (targetId) {
    const target = db().task(targetId);
    if (!target || target.parentId || target.status === 'cancelled' || target.meta.mergedInto) return false;
    if (target.role !== 'chat') return false;
    if (
      target.meta.articleReading === '1' ||
      target.meta.readingSnapshot ||
      target.meta.taskWorkspace === '1' ||
      target.meta.knowledgeMaintenance === '1' ||
      target.meta.research === '1' ||
      target.meta.strictPlanReview === '1' ||
      target.meta.talkFrameId
    ) {
      return false;
    }
    const openCards = db().cards({ taskId: target.id, open: true });
    if (openCards.some(c => c.kind !== 'question')) return false;
  }
  return true;
}

/** Prepare only local conversation inputs. A policy that permits recall is
 * not permission to read a particular source or reveal a matching title. */
export function prepareHostPlanCStage2(
  text: string,
  opts: IntakeOptions,
  actor: Actor,
  digest: string,
  signal?: AbortSignal,
): { prep: ParallelTurnPrep; clues: string | null; allowRecall: boolean } {
  const targetId = opts.taskId ?? (!opts.fresh && opts.context ? opts.context : null);
  const target = targetId ? db().task(targetId) : null;
  const allowRecall = isRecallAllowedForTurn(target);
  const projectMeta = talkProjectMeta(opts.conversationId, actor);
  const modelVer = (() => { try { return modelVersion(); } catch { return null; } })();
  const prep = prepareTurnParallelContext({
    text,
    target,
    requestDigest: digest,
    modelVersion: modelVer,
    actorScope: actor.scope,
    actorDevice: actor.device,
    conversationId: opts.conversationId ?? null,
    project: projectMeta.project ?? target?.meta.project ?? null,
    signal,
    allowRecall: false, // No personal data before an authenticated Code Mode read.
    fresh: opts.fresh,
  });
  return {prep, clues:null, allowRecall};
}

export function streamingPolicyForTurn(_task:Task, _latestAsk:string): StreamingPolicy {
  // Partial text cannot attest to its own dependencies.
  return 'buffered';
}

export interface HostDeliveryCheckResult {
  ok: boolean;
  replacement?: string;
  action?: 'block' | 'rework';
  code?: string;
  detail?: string;
  userMessage?: string;
}

/**
 * Host delivery verification over the draft review and live receipts.
 *
 * Enforces permissions, live note versions, recall prohibition, and real write
 * receipts before Host delivers any Plan C answer.
 */
export function verifyHostPlanCDelivery(opts: {
  task: Task;
  latestAsk: string;
  reply: string;
  allowRecall: boolean;
  receipts?: HostRunReceipts;
}): HostDeliveryCheckResult {
  const receipts = opts.receipts ?? emptyHostRunReceipts();
  const zh = detectLanguage(opts.latestAsk) === 'zh';

  // 1. Recall-prohibition compliance (BUG-02)
  if (!opts.allowRecall && (receipts.usedMemoryQuery || receipts.readNotes.length > 0)) {
    return {
      ok: false,
      action: 'block',
      code: 'recall-prohibition-breach',
      detail: 'Memory lookup occurred while recall was prohibited for this turn.',
      userMessage: zh
        ? '本轮已禁止召回历史记忆，为防止带入历史资料已拦截此次结果，请重试。'
        : 'Recall was prohibited for this turn; this reply was blocked to avoid introducing prior memory.',
    };
  }

  // 2. Live version & recall-state revalidation on all note receipts read or written in this run
  for (const ref of [...receipts.readNotes, ...receipts.writeCommits]) {
    if (receipts.review?.kind === 'update' && receipts.readNotes.indexOf(ref) >= 0 && receipts.writeCommits.some(c => c.action === 'update' && c.id === ref.id && Number(c.version) === Number(ref.version)+1)) continue;
    const live = longNote(ref.id);
    if (!live || live.deleted || !live.recall || String(live.version) !== String(ref.version)) {
      return {
        ok: false,
        action: 'block',
        code: 'source-memory-invalidated',
        detail: `Referenced memory ${ref.id}@v${ref.version} changed or became unavailable before delivery.`,
        userMessage: zh
          ? '回答依赖的长期记忆在交付前已变更或停用，为避免返回过期内容已暂停交付，请重新提问。'
          : 'A referenced long-term memory changed or was disabled before delivery; ask again to re-verify.',
      };
    }
  }

  const current = (ref:NonNullable<HostRunReceipts['evidence']>[number]) => {
    if(ref.kind!=='connection') return sourceCurrent(opts.task,ref);
    try { return ref.current?.(opts.task)===true; } catch { return false; }
  };
  if (receipts.evidence?.some(ref => !current(ref) && !(ref.kind==='note' && receipts.review?.kind==='update' && receipts.writeCommits.some(c=>c.action==='update' && c.id===ref.id && Number(c.version)===Number(ref.version)+1)))) {
    return {ok:false,action:'block',code:'source-invalidated',userMessage:zh?'资料已发生变化，请重新查询。':'The source changed. Please try again.'};
  }
  // Replace the draft entirely. An empty search proves only that this lookup
  // returned nothing, never that an object doesn't exist or that a write succeeded.
  if (receipts.usedMemoryQuery && receipts.evidence?.length === 0 && !receipts.readNotes.length &&
      !receipts.writeCommits.length && !receipts.readonlyRefusals.length && !receipts.confirmRequired.length) {
    return {ok:true, replacement:zh ? '这次查询没有找到可用的记录，我无法据此确认。' : 'This search returned no accessible records, so I cannot confirm the answer.'};
  }
  const decision = receipts.review?.kind;
  const refs = receipts.review?.refs.map(i => receipts.evidence?.[i]) ?? [];
  const limited = decision === 'limited';
  const refused = receipts.readonlyRefusals.length > 0 || receipts.confirmRequired.length > 0;
  const supported = refs.length > 0 && refs.every(ref => ref && ref.text?.trim() && (decision === 'read'
    ? ref.kind !== 'note' || receipts.readNotes.some(n => n.id === ref.id && n.version === ref.version)
    : ref.kind === 'note' && receipts.writeCommits.some(c => c.action === decision && c.id === ref.id && c.version === ref.version)));
  const backed = (decision === 'plain' && !receipts.evidence?.length && !receipts.writeCommits.length && !receipts.usedMemoryQuery && !refs.length) ||
    (limited && !receipts.writeCommits.length && refs.every(r=>r?.editableHere===false)) ||
    (decision === 'read' && supported && (opts.allowRecall || refs.every(ref=>ref?.kind==='connection'))) ||
    ((decision === 'add' || decision === 'update') && supported);
  if (!backed || (refused && !limited)) return {
    ok:false,action:'block',code:'unverified-host-reply',detail:'No matching authorized evidence for the proposed response.',
    userMessage:zh ? '无法核实这次回答所需的资料或操作结果，已暂停交付。' : 'Unable to verify the sources or action for this reply.'
  };
  return { ok: true };
}

/**
 * Stable, 100%-cacheable system prompt for Host Plan C (~700 tokens).
 * Kept completely free of dynamic timestamps, turn counters, or variable lists so
 * provider prompt caching achieves >=75% cache reads across multi-turn Talks.
 */
export const HOST_PLAN_C_SYSTEM = [
  'You are VicBot Host in a direct Talk conversation. Reply naturally, accurately, and concisely in the user\'s language. Plain text only — do not wrap replies in <verdict> or <delivery> tags.',
  'Accuracy & corrections: Track exact numbers, units, and subjects. When the user corrects a field, apply the new value, keep all other unchanged fields intact, and invalidate stale derived values. If asked about both current and original/pre-correction values, state each clearly. Never invent missing data, tables, or files; if essential data is missing, ask concisely for it.',
  'Format discipline: Strictly obey explicit output constraints (e.g. "只回答数字/结果", "只写结果，其他别写", "用一句话", "只提一个问题"). When only a value or single sentence is requested, output ONLY that value or sentence with zero greeting, preface, explanation, or follow-up.',
  'Every script must explicitly return the needed data, for example `return await tools.memory.query({query: subject});`. Missing return is an execution error, not an empty result.',
  'Code Mode tools (`codemode`): You have isolated JS tool namespaces `tools.context.{query,add,update,delete}` (session working state) and `tools.memory.{query,add,update,delete}` (authorized long-term personal memory). Batch independent reads with `Promise.all([...])`. Call `api("context")` or `api("memory")` inside `codemode` only if you need parameter details.',
  'Memory rules:',
  '1. Personal recall: Before answering questions about personal records, projects, or earlier conversations not present in this chat, call `tools.memory.query({query})`. If recall is prohibited for this turn or no accessible note is returned (including when recall was disabled), state clearly that you have no accessible record — never guess or fabricate.',
  '2. Explicit save: Only when the user explicitly asks you to remember/save a fact, call `tools.memory.add({text, consentQuote, topic, area})` where `consentQuote` is copied verbatim from the user\'s explicit save/remember instruction. Only confirm saved if `result.committed === true`. If `result.requiresConfirmation` is true, tell the user confirmation is required.',
  '3. Explicit update: When the user asks to update a long-term memory, first call `tools.memory.query({query})` to obtain its exact `id`, integer `version`, and `editableHere`, then call `tools.memory.update({id, expectedVersion, consentQuote, text})`. If `editableHere === false` or `memory.update` returns `error: "cross-conversation-readonly"`, NEVER claim the update succeeded — clearly tell the user this memory belongs to its original conversation and is read-only here, and invite them to click the button below to return to the original conversation to edit it.',
  '4. Deletion / recall-off: Call `tools.memory.delete({id, expectedVersion, consentQuote, mode})`. Deletion is versioned soft-delete / recall-off only (history preserved) and requires user confirmation; report that clearly.',
  'Never expose internal task IDs, tool names, or raw JSON receipts unless the user explicitly asks.',
].join('\n');

/**
 * Layer 2 (BUG-04 fix): Host delegates ALL turn context construction and Pi Session
 * recovery directly to ContextManager (`buildUnifiedTurnContext`), eliminating duplicate
 * SQLite thread reading and guaranteeing invalidated/revoked sources never re-enter history.
 */
export function buildHostPlanCPrompt(task: Task, kind: PromptKind, latestAsk: string): { system: string; prompt: string } {
  const built = buildUnifiedTurnContext(task, kind, latestAsk, {allowRecall:false});
  return { system: HOST_PLAN_C_SYSTEM, prompt: built.prompt };
}

/**
 * Synchronous transactional commit for a Host Plan C message, called inside `intake()`.
 * Zero serial LLM calls — persists the message, creates or continues the chat task,
 * and kicks the Pi worker immediately.
 */
export function commitHostPlanC(
  clean: string,
  opts: IntakeOptions,
  actor: Actor,
  helpers: {
    submit: (text: string, opts: IntakeOptions, actor: Actor, extra: Record<string, unknown>) => Task;
    message: (taskId: string, text: string, mode: 'push' | 'fold', actor: Actor, attachments: never[]) => { id: string };
  },
): IntakeResult {
  const store = db();
  const lang = detectLanguage(clean);
  const targetId = opts.taskId ?? (!opts.fresh && opts.context ? opts.context : null);
  const existing = targetId ? store.task(targetId) : null;
  const allowRecall = opts.planCAllowRecall !== false && isRecallAllowedForTurn(existing, clean);
  function turnMeta(task:Task,row:ThreadRow) {
    const meta={...task.meta,personRowId:String(row.id)} as Record<string,string>;
    delete meta.connectionRow;
    delete meta.connectionNetwork;
    if(opts.connections && actor.scope==='full' && !externalChannelActor(actor)) {
      meta.connectionRow=String(row.id);
      meta.connectionNetwork=opts.web===false?'0':'1';
    }
    return meta;
  }

  if (existing && existing.status !== 'cancelled' && !existing.parentId && existing.role === 'chat') {
    const nextMeta: Record<string, string> = {
      ...existing.meta,
      hostPlanC: '1',
      semanticLanguage: lang,
      actorDevice: actor.device,
      actorScope: actor.scope,
      ...(opts.model ? { modelRequest: normalizeModelReference(opts.model) } : {}),
    };
    if (allowRecall && opts.planCClues) nextMeta.planCClues = opts.planCClues;
    else delete nextMeta.planCClues;
    if (!allowRecall) nextMeta.planCRecallDenied = '1';
    else delete nextMeta.planCRecallDenied;

    if (existing.status === 'waiting_input') {
      store.expireCards(existing.id, 'question');
    }
    store.patchTask(existing.id, { meta: nextMeta });
    const note = helpers.message(existing.id, clean, 'push', actor, []);
    const row = personSaid(clean, existing.id, null, {
      decision: 'continue',
      taskId: existing.id,
      reason: 'followup',
      confidence: 1,
      alt: null,
      noteId: note.id,
    }, []);
    const latest = store.task(existing.id) ?? existing;
    store.patchTask(existing.id, { meta: turnMeta(latest,row) });
    if (!store.inbox(existing.id).some(e => e.kind === 'note' && e.payload.noteId === note.id && e.status !== 'done')) {
      store.enqueue(existing.id, 'note', { noteId: note.id, initiator: 'person' }, `note:${note.id}`);
    }
    kick();
    return { task: store.task(existing.id) ?? latest, note: store.note(note.id) ?? undefined, row };
  }

  let row: ThreadRow | undefined;
  const meta: Record<string, string> = {
    ...talkProjectMeta(opts.conversationId, actor),
    hostPlanC: '1',
    semanticLanguage: lang,
    ...(allowRecall && opts.planCClues ? { planCClues: opts.planCClues } : {}),
    ...(!allowRecall ? { planCRecallDenied: '1' } : {}),
  };
  const task = helpers.submit(clean, opts, actor, {
    direct: true,
    plan: {
      route: 'explore',
      effort: 'quick',
      shape: 'single',
      web: false,
      research: false,
      chat: true,
      knowledgeOnly: false,
      reason: 'host-plan-c',
    },
    meta,
    onCreated: (t: Task) => {
      row = personSaid(clean, t.id, null, {
        decision: 'new',
        taskId: t.id,
        reason: opts.fresh ? 'chosen' : 'new',
        confidence: 1,
        alt: null,
        noteId: null,
      }, []);
      store.patchTask(t.id, { meta: turnMeta(t,row) });
    },
  });
  return { task: store.task(task.id) ?? task, row };
}
