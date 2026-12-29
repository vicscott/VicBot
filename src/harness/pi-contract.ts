import { Type, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import {agentTool, type AgentToolParam} from '../knowledge/agent-tools';
import type {HarnessPolicy} from './types';

// This is an explicit opt-in, not the complement of a list of known writes. Adding an
// MCP tool, or even another local reader, does not make it callable from QuickJS.
const versioned = {id: Type.String({minLength:1}), version:Type.Union([Type.String({minLength:1}),Type.Number()])};
const reads = new Map<string, TSchema>([
  ['memory_search', Type.Object({hits:Type.Array(Type.Union([
    Type.Object({...versioned,kind:Type.Literal('note'),snippet:Type.String()}),
    Type.Object({kind:Type.Literal('message'),id:Type.String(),at:Type.Number(),snippet:Type.String()}),
  ])), incomplete: Type.Boolean()})],
  ['memory_recall', Type.Object({...versioned, text:Type.String()})],
  ['wiki_search', Type.Object({pages:Type.Array(Type.Object({...versioned,excerpt:Type.String()}))})],
  ['wiki_read', Type.Object({...versioned,body:Type.String()})],
  ['source_search', Type.Object({sources:Type.Array(Type.Object(versioned))})],
  ['source_read', Type.Object(versioned)],
]);
export const SCRIPT_MS = 10_000;
export const SCRIPT_MAX_CHARS = 16_384;
export const SCRIPT_NAME = 'codemode';
export const scriptReaders = (names:readonly string[]) => names.filter(n => reads.has(n));
export function scriptEligible(policy:HarnessPolicy, names:readonly string[]) {
  return policy.tools==='knowledge' && policy.trust==='read' && policy.sandbox==='read-only' &&
    policy.network===false && policy.web===false && Number.isSafeInteger(policy.maxToolCalls) && policy.maxToolCalls>0 &&
    names.every(name=>{const tool=agentTool(name); return !!tool && !tool.proposal;});
}

export function paramSchema(param:AgentToolParam):TSchema {
  const base = param.type === 'number'
    ? Type.Number({minimum:param.min, maximum:param.max})
    : param.type === 'boolean' ? Type.Boolean()
    : param.type === 'array' ? Type.Array(param.items==='object'
      ? Type.Object({kind:Type.Optional(Type.String({maxLength:40})),id:Type.String({minLength:1,maxLength:200}),version:Type.Optional(Type.String({maxLength:80}))},{additionalProperties:false})
      : Type.String(),{maxItems:32})
    : param.type === 'object' ? Type.Object({},{additionalProperties:true})
    : Type.String({...(param.maxLength!==undefined?{maxLength:param.maxLength}:{}),...(param.enum?{enum:[...param.enum]}:{})});
  return param.required ? base : Type.Optional(base);
}
export function parameters(params:readonly AgentToolParam[]) {
  return Type.Object(Object.fromEntries(params.map(p=>[p.name,paramSchema(p)])) as Record<string,TSchema>,{additionalProperties:false});
}
export function outputSchema(name:string) {
  const result=reads.get(name);
  return result && Type.Object({ok:Type.Literal(true),tool:Type.Literal(name),result,
    egress:Type.Object({recipient:Type.Literal('pi'),harness:Type.Literal('pi'),purpose:Type.String()}),level:Type.String()});
}
export function validateReader(name:string,input:unknown) {
  if (!reads.has(name)) return;
  if (!Value.Check(parameters(agentTool(name)!.params),input) || Object.values(input as object).some(v=>
    (typeof v==='number' && !Number.isSafeInteger(v)) || (typeof v==='string' && !v.trim()))) throw Error('Invalid local read arguments');
}
export function readStatus(name:string,text:string) {
  const schema=outputSchema(name);
  if(!schema) return 'text';
  const data=JSON.parse(text);
  if(!Value.Check(schema,data)) throw Error('Invalid local read result');
  const r=data.result as Record<string,unknown>;
  const nonempty=(a:unknown)=>Array.isArray(a) && a.length>0;
  if (r.incomplete || r.truncated || r.partial || nonempty(r.gaps) || nonempty(r.unfinished)) return 'partial';
  const records=r.hits ?? r.pages ?? r.sources;
  if (Array.isArray(records) && !records.length && name.endsWith('_search')) return 'empty';
  return 'ok';
}
