import { db } from '../store';
import type { Actor, IntakeOptions } from '../engine/tasks';
import type { SemanticPlan } from '../semantics/intake';
import type { ConversationTargetWindow } from './conversation-targets';
import { pendingLibraryRemovals } from './library-removal';
import { commitRemovalPlan, prepareRemovalPlan } from './removal-delivery';

// A confirmation cannot consume a newer preview delivered while inference was in flight.
const decisions = new WeakMap<SemanticPlan, { window: ConversationTargetWindow; token: string | null }>();
export function currentRemoval(opts: IntakeOptions, actor: Actor) {
  const context = opts.fresh ? null : opts.taskId ?? opts.context;
  if (!context || actor.scope === 'notify') return null;
  const pending = pendingLibraryRemovals({context, parallel:opts.parallel},actor)
    .filter(p=>p.context===context && p.expiresAt>Date.now());
  return pending.length===1 ? pending[0]! : null;
}
export function planRemoval(plan:SemanticPlan, window:ConversationTargetWindow, opts:IntakeOptions, actor:Actor, token:string|null) {
  if (plan.understanding.conversationRequest?.action==='remove-source') return prepareRemovalPlan({plan,window,opts,actor});
  const prepared:SemanticPlan = {...plan,action:'answer',targetTaskId:null,answerTaskId:opts.taskId ?? opts.context ?? null,
    answerReply:plan.language==='zh'?'没有可安全确认的唯一操作，收藏未变。':'No single current action could be confirmed. Nothing was removed.'};
  if (plan.action!=='clarify' && !plan.understanding.needsClarification) decisions.set(prepared,{window,token});
  return prepared;
}
export function consumeRemoval(plan:SemanticPlan, opts:IntakeOptions, actor:Actor) {
  const binding = decisions.get(plan);
  if (!binding) return plan;
  decisions.delete(plan);
  if (!binding.token || currentRemoval(opts,actor)?.token!==binding.token) return plan;
  const root=opts.taskId ?? opts.context;
  if (db().cards({open:true}).some(c=>c.taskId===root && c.kind==='approval')) return plan;
  return commitRemovalPlan(plan,{...opts,window:binding.window},actor);
}
