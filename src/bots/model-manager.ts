import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { piAgentDir } from '../harness/pi';
import { currentRequestBudget } from '../semantics/request-budget';
import { botForRun } from './spec';
import { modelCatalog, piModelDefaults, readModelState, resolveModelSelection, parseModelReference, applyModelToHarness, type ModelRunChoice, type modelForRun } from './models';

const levels = ['off','minimal','low','medium','high','xhigh','max'] as const;
export type Level = typeof levels[number];
const level = (value: unknown): value is Level => levels.some(l => l === value);
// The second field is only the representative role for the settings preview.
const operations = {
  'talk.answer':['low','chat'], 'talk.understand':['low','chat'],
  'context.resolve':['medium','chat'], 'context.rebuild':['high','chat'],
  'memory.extract':['low','chat'], 'memory.correct':['low','chat'],
  'knowledge.classify':['low','librarian'], 'knowledge.vision':['medium','explore'],
  'research.analyse':['high','explore'], 'task.execute':['medium','operate'], 'task.plan':['high','plan'],
  'review.verify':['high','verify'], 'background.organize':['minimal','tune'],
} as const;
export type Operation = keyof typeof operations;
export function runOperation(role:string,serve:Parameters<typeof botForRun>[1],maintenance:boolean):Operation {
  if(serve==='verify')return 'review.verify';
  if(serve==='plan'||serve==='chair')return 'task.plan';
  if(maintenance || serve==='tune')return 'background.organize';
  if(role==='chat')return 'talk.answer';
  if(role==='triage')return 'talk.understand';
  return role==='explore' ? 'research.analyse' : 'task.execute';
}
type Choice = {model?:string; thinking?:Level|'default'|'auto'};
type Policy = Record<string,Choice>;
const file = () => join(process.env.VICBOT_HOME ?? join(homedir(),'.vicbot'),'operation-models.json');
const scene = (op:string) => op.split('.')[0]!;
const keys = new Set(['global',...Object.keys(operations),...Object.keys(operations).map(scene)]);
function json(path:string, optional=false) {
  try { return JSON.parse(readFileSync(path,'utf8')); }
  catch (e) { if(optional || (e as NodeJS.ErrnoException).code==='ENOENT') return {}; throw Error('Unreadable model policy'); }
}
function validate(value:unknown):Policy {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw Error('Invalid policy');
  for(const [key,entry] of Object.entries(value)) {
    if (!keys.has(key) || !entry || typeof entry!=='object' || Array.isArray(entry)) throw Error('Unknown operation');
    for(const [name,v] of Object.entries(entry)) {
      if(name==='thinking' && (level(v)||v==='auto'||v==='default')) continue;
      if(name==='model' && typeof v==='string' && parseModelReference(v).ok) continue;
      throw Error('Invalid model preference');
    }
  }
  return value as Policy;
}
function snapshot() {
  const policy=validate(json(file()));
  const legacy=readModelState();
  const defaults=piModelDefaults();
  const setting=json(join(piAgentDir(),'settings.json'),true)?.defaultThinkingLevel;
  const providers=json(join(piAgentDir(),'models.json'),true)?.providers;
  const models=modelCatalog().providers.flatMap(p=>p.models.map(m=>{
    const raw=providers?.[p.id]?.models?.find((entry:{id?:string}|null)=>entry?.id===m.id);
    const map=raw?.thinkingLevelMap;
    // Pi maps may alias a requested level to a different wire value. Only
    // offer an exact fixed choice, including the API spelling of off.
    const wire=Object.fromEntries(levels.flatMap(l=>map?.[l]===l || (l==='off' && map?.[l]==='none') ? [[l,String(map[l])]] : []));
    const supported=levels.filter(l=>Object.hasOwn(wire,l));
    const sole=supported.length===1 && levels.every(l=>l===supported[0] || map?.[l]===null) ? supported[0] : null;
    return {ref:`${p.id}/${m.id}`,levels:supported,wire,sole};
  }));
  const version=createHash('sha256').update(JSON.stringify({policy,legacy,defaults,setting,models})).digest('hex');
  return {policy,legacy,defaults,setting,models,version};
}
type Snapshot = ReturnType<typeof snapshot>;
const captured = new WeakMap<object,Snapshot>();
function requestSnapshot() {
  const budget=currentRequestBudget();
  if(!budget) return snapshot();
  const prior=captured.get(budget);
  if(prior) return prior;
  const value=snapshot();
  captured.set(budget,value);
  return value;
}
export const modelVersion=()=>requestSnapshot().version;
export interface Decision {
  id:Operation; scene:string; model:string|null; thinking:Level|null; modelSource:string; thinkingSource:string;
  version:string; limitation:string|null; fixed:boolean; expectedEffort?:string;
}
function resolve(s:Snapshot,id:Operation,role:string,serve:Parameters<typeof botForRun>[1],explicit?:string|null):Decision {
  const bot=botForRun(role,serve);
  const old=resolveModelSelection({bot:bot.id,profile:bot.profile,explicit},s.legacy);
  const group=scene(id);
  const chain=[id,group,'global'];
  const modelKey=chain.find(k=>s.policy[k]?.model);
  const source=explicit ? 'task' : modelKey===id ? id : old.source==='bot' ? 'bot' : modelKey ?? old.source;
  // The task scene and an explicit per-task selection share the source label.
  const model=(!explicit && modelKey && source===modelKey ? s.policy[modelKey]?.model : undefined) ?? old.selected?.ref ?? s.defaults.ref;
  const thinkingSource=chain.find(k=>s.policy[k]?.thinking) ?? 'default';
  const mode=s.policy[thinkingSource]?.thinking ?? 'default';
  const capability=s.models.find(m=>m.ref===model);
  const supported=capability?.levels ?? [];
  const fallback=model===s.defaults.ref && level(s.setting) ? s.setting : null;
  const requested=mode==='default' ? fallback : mode==='auto' ? operations[id][0] : mode;
  // An exhaustive, single-level map leaves Pi no other default. Surface the
  // conflict while preserving the saved preference. Fixed overrides fail closed.
  const thinking=!level(mode) && capability?.sole ? capability.sole : requested;
  let limitation=old.problem;
  if (requested && supported.length && !supported.includes(requested)) limitation=`${model} does not support ${requested}`;
  else if (level(mode) && !supported.length) limitation='Unknown reasoning capability';
  const expectedEffort=thinking && capability?.wire[thinking];
  return {id,scene:group,model,thinking,modelSource:source,thinkingSource,version:s.version,limitation,fixed:level(mode),
    ...(expectedEffort ? {expectedEffort} : {})};
}
export function modelPolicyView(writable:boolean, change?:Record<string,unknown>) {
  const s=snapshot();
  if(change){
    if(change.version!==s.version) throw Error('Stale model policy');
    s.policy=validate(change.policy);
    for(const pref of Object.values(s.policy)) if(pref.model && !s.models.some(m=>m.ref===pref.model)) throw Error('Unknown model');
  }
  const rows=(Object.keys(operations) as Operation[]).map(id=>resolve(s,id,operations[id][1],'worker'));
  if(change && change.preview!==true){
    if(!writable || (change.preview!==undefined && change.preview!==false)) throw Error('Invalid update');
    const conflict=rows.find(row=>row.fixed && row.limitation);
    if(conflict) throw Error(conflict.limitation!);
    const path=file(),temp=path+'.'+randomUUID();
    mkdirSync(join(path,'..'),{recursive:true,mode:0o700});
    writeFileSync(temp,JSON.stringify(s.policy),{mode:0o600,flag:'wx'});
    renameSync(temp,path);
    return modelPolicyView(writable);
  }
  return {version:s.version,defaults:s.defaults.ref,policy:s.policy,models:s.models.map(({ref,levels})=>({ref,levels})),operations:rows,writable};
}
export function managedModel(opts:Parameters<typeof modelForRun>[0],op:Operation): ModelRunChoice & {decision:Decision} {
  const s=requestSnapshot();
  const decision=resolve(s,op,opts.taskRole,opts.serveRole,opts.explicit);
  const bot=botForRun(opts.taskRole,opts.serveRole);
  const old=resolveModelSelection({bot:bot.id,profile:bot.profile,explicit:opts.explicit},s.legacy);
  const parsed=decision.model ? parseModelReference(decision.model) : null;
  const choice=applyModelToHarness(old,opts.harness);
  if(parsed?.ok) {
    choice.selected=parsed.reference;
    if(choice.supported) choice.effective=parsed.reference;
  }
  return {...choice,limitation:choice.limitation??decision.limitation,decision};
}
