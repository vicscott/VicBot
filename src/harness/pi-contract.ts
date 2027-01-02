import { pluginTools, pluginParams } from './plugin-contract';
import { Type, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import {agentTool, type AgentToolParam} from '../knowledge/agent-tools';
import { paperTools, researchTool } from './research-tools';
import type { HarnessPolicy } from './types';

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
const publicReads = new Set(['fetch_content', ...paperTools, 'web_search']);
export const SCRIPT_MS = 10_000;
export const scriptDeadline=(readers:readonly string[])=>readers.some(n=>publicReads.has(n)||n==='plugins__query')?60_000:SCRIPT_MS;
export const SCRIPT_MAX_CHARS = 16_384;
export const SCRIPT_NAME = 'codemode';
export const scriptReaders = (names: readonly string[], policy?: HarnessPolicy) => {
  if (policy?.tools === 'read') return names.filter(n=>reads.has(n) || n==='plugin_read' || (policy.web && publicReads.has(n)));
  if (policy?.tools === 'knowledge') return names.filter(n => reads.has(n));
  return names.filter(n => reads.has(n) || n === 'plugin_read' || publicReads.has(n));
};
export function scriptEligible(policy: HarnessPolicy, names: readonly string[]) {
  const readers = scriptReaders(names, policy);
  const knowledge = policy.tools === 'knowledge' && readers.length > 0 && names.every(name => reads.has(name));
  const publicResearch = policy.tools === 'read' && policy.web && readers.some(name => publicReads.has(name));
  const localInline = policy.tools === 'read' && readers.length === 1 && readers[0] === 'plugin_read';
  return (knowledge || publicResearch || localInline) && policy.trust === 'read' && policy.sandbox === 'read-only' &&
    policy.network === false && Number.isSafeInteger(policy.maxToolCalls) && policy.maxToolCalls > 0 &&
    readers.every(name => reads.has(name) || publicReads.has(name) || name === 'plugin_read');
}

// Discovery reflects current grants. The host checks outgoing arguments at dispatch.
export const contextTools:Record<string,string> = {
  context_current:'Read the active context version, constraints and file status.',
  context_focus:'Read the current focus row for ordering only.',
  context_facts:'Read person inputs partitioned into current and superseded spans.',
  context_history:'List authorized row excerpts in order.', context_expand:'Read one visible row in this snapshot.',
  context_search:'Find exact text in active spans.', context_resolve:'List possible referents. Clarify ambiguous matches.',
  context_conflicts:'Inspect unresolved changes and replaced spans.', context_summarize:'Read bounded recent excerpts.',
  context_handoff:'Prepare source references without granting access.', context_propose:'Quote a source for Host review. Does not change state.',
};
export const contextCrudTools:Record<string,string> = {
  context__query:'Query session working state, structured facts, active/superseded rows, conflicts, or expand one row by number.',
  context__add:'Add a session-local working fact, goal, object, constraint, assumption, decision, or todo.',
  context__update:'Update a session-local fact (superseding old value and invalidating derived values) or set discussion focus.',
  context__delete:'End a temporary assumption or remove a temporary working-state item in this session.',
};
export const memoryCrudTools:Record<string,string> = {
  memory__query:'Search or inspect authorized long-term personal memories, knowledge, sources, and real versions.',
  memory__add:'Save an authorized project-scoped long-term memory. Requires a verbatim consentQuote from the current user message.',
  memory__update:'Update an existing long-term memory owned by this conversation (requires id, expectedVersion, and verbatim consentQuote). Cross-conversation notes return a read-only source receipt.',
  memory__delete:'Request versioned soft-delete or recall-off for an owned long-term memory (never permanent erasure; always requires user confirmation).',
};
const knowledgeReads=new Set([...Object.keys(contextTools),...Object.keys(contextCrudTools),'memory__query','knowledge_query','memory_history','memory_find','memory_read','memory_verify','knowledge_relations','knowledge_timeline','knowledge_evidence',
  'source_get','source_metadata','source_evidence','source_history','source_availability','project_context']);
const memoryCrudWrites=new Set(['memory__add','memory__update','memory__delete']);
const memoryProposals=new Set(['memory_propose','memory_propose_correction','memory_candidates','memory_review_candidate','wiki_propose','memory_write','memory_edit']);
export function hostReaders(names:readonly string[],policy:HarnessPolicy) {
  if(names.includes('deliver_file') && policy.tools==='read' && policy.trust==='read' && policy.sandbox==='read-only' && !policy.network && policy.maxToolCalls>=2 &&
      names.every(n=>n==='deliver_file' || policy.web && publicReads.has(n)))return ['read',...names];
  if(names.includes('deliver_file') && (!policy.web || names.some(n=>publicReads.has(n))) && names.every(n=>n==='deliver_file' || (policy.web && publicReads.has(n))) && policy.tools==='edit' && policy.trust==='workspace' &&
      policy.sandbox==='workspace-write' && !policy.network && policy.maxToolCalls>=2) return [...names];
  if(!names.includes('deliver_file') && policy.tools==='edit' && policy.trust==='workspace' && policy.sandbox==='workspace-write' && !policy.network && policy.maxToolCalls>=2) {
    return names.filter(n=>reads.has(n) || knowledgeReads.has(n) || memoryProposals.has(n) || memoryCrudWrites.has(n));
  }
  if(policy.trust!=='read' || policy.network || policy.sandbox!=='read-only' || policy.maxToolCalls<2) return [];
  if(policy.tools==='knowledge') return names.filter(n=>reads.has(n) || knowledgeReads.has(n) || memoryCrudWrites.has(n) || (policy.connectedTalk===true && (Object.hasOwn(pluginTools,n) || paperTools.includes(n))));
  if(policy.tools!=='read') return [];
  return ['read', ...names.filter(n=>(policy.web && publicReads.has(n)) || n==='attachment_read' || reads.has(n) || knowledgeReads.has(n) || memoryProposals.has(n) || memoryCrudWrites.has(n) || Object.hasOwn(pluginTools,n) || n==='plugin_read')];
}
export function toolParams(name: string): readonly AgentToolParam[] {
  if(Object.hasOwn(pluginTools,name)) return pluginParams(name);
  if (Object.hasOwn(contextCrudTools, name)) {
    if (name === 'context__query') return [
      {name:'view',type:'string',enum:['current','facts','history','conflicts'],description:'State view to inspect'},
      {name:'query',type:'string',maxLength:200,description:'Optional text filter'},
      {name:'row',type:'number',min:1,max:Number.MAX_SAFE_INTEGER,description:'Optional row number to expand'},
      {name:'kind',type:'string',enum:['fact','goal','object','constraint','assumption','decision','todo'],description:'Optional item kind filter'},
      {name:'includeSuperseded',type:'boolean',description:'Include superseded historical values'},
    ];
    if (name === 'context__add') return [
      {name:'kind',type:'string',enum:['fact','goal','object','constraint','assumption','decision','todo'],description:'Item category (default fact)'},
      {name:'object',type:'string',maxLength:80,description:'Optional subject/object name'},
      {name:'field',type:'string',required:true,maxLength:80,description:'Field or label name'},
      {name:'value',type:'string',required:true,maxLength:400,description:'Exact value'},
      {name:'unit',type:'string',maxLength:32,description:'Optional unit'},
      {name:'sourceRow',type:'number',min:1,max:Number.MAX_SAFE_INTEGER,description:'Source row number in this conversation'},
      {name:'scope',type:'string',enum:['turn','conversation'],description:'Scope (turn or conversation)'},
      {name:'derivedFrom',type:'array',description:'Optional parent fact IDs this value derives from'},
      {name:'dependencies',type:'array',items:'object',description:'Optional typed source dependencies ({kind,id,version})'},
      {name:'ttlMs',type:'number',min:1000,max:604800000,description:'Optional TTL in milliseconds for temporary assumptions'},
      {name:'expectedVersion',type:'string',maxLength:64,description:'Optional context version check'},
    ];
    if (name === 'context__update') return [
      {name:'id',type:'string',maxLength:64,description:'Working fact ID to update'},
      {name:'object',type:'string',maxLength:80,description:'Optional subject/object name'},
      {name:'field',type:'string',maxLength:80,description:'Field name when id is omitted'},
      {name:'value',type:'string',maxLength:400,description:'Updated value'},
      {name:'unit',type:'string',maxLength:32,description:'Optional unit'},
      {name:'focus',type:'string',maxLength:300,description:'Optional updated discussion focus'},
      {name:'sourceRow',type:'number',min:1,max:Number.MAX_SAFE_INTEGER,description:'Source row number for this update'},
      {name:'expectedVersion',type:'string',maxLength:64,description:'Optional context version check'},
      {name:'expectedItemVersion',type:'number',min:1,max:10000,description:'Optional item version check'},
    ];
    return [
      {name:'id',type:'string',maxLength:64,description:'Working item ID to remove'},
      {name:'field',type:'string',maxLength:80,description:'Field name when id is omitted'},
      {name:'expectedVersion',type:'string',maxLength:64,description:'Optional context version check'},
    ];
  }
  if (Object.hasOwn(memoryCrudTools, name)) {
    if (name === 'memory__query') return [
      {name:'query',type:'string',maxLength:300,description:'Search query for long-term memory and authorized history'},
      {name:'id',type:'string',maxLength:120,description:'Exact note ID to inspect (never a message ID)'},
      {name:'scope',type:'string',enum:['current','project','global','all'],description:'Scope filter (default all authorized)'},
      {name:'includeHistory',type:'boolean',description:'Include revision history when id is supplied'},
      {name:'limit',type:'number',min:1,max:12,description:'Max results (default 6)'},
    ];
    if (name === 'memory__add') return [
      {name:'text',type:'string',required:true,maxLength:2000,description:'Exact fact or preference to remember'},
      {name:'consentQuote',type:'string',required:true,maxLength:300,description:'Verbatim quote from the current user message requesting storage'},
      {name:'topic',type:'string',maxLength:80,description:'Short topic label'},
      {name:'title',type:'string',maxLength:120,description:'Short title'},
      {name:'area',type:'string',enum:['general','research','life'],description:'Memory area'},
      {name:'visibility',type:'string',enum:['project','global'],description:'Visibility (default project; global requires confirmation)'},
    ];
    if (name === 'memory__update') return [
      {name:'id',type:'string',required:true,maxLength:120,description:'Exact memory note ID from memory__query'},
      {name:'expectedVersion',type:'number',required:true,min:1,max:100000,description:'Current integer version of the note'},
      {name:'consentQuote',type:'string',required:true,maxLength:300,description:'Verbatim quote from the current user message requesting the update'},
      {name:'text',type:'string',maxLength:2000,description:'Updated complete memory text'},
      {name:'topic',type:'string',maxLength:80,description:'Optional updated topic'},
      {name:'area',type:'string',enum:['general','research','life'],description:'Optional updated area'},
      {name:'visibility',type:'string',enum:['project','global'],description:'Optional visibility'},
      {name:'recall',type:'boolean',description:'Enable or disable future recall'},
    ];
    return [
      {name:'id',type:'string',required:true,maxLength:120,description:'Exact memory note ID'},
      {name:'expectedVersion',type:'number',required:true,min:1,max:100000,description:'Current integer version of the note'},
      {name:'consentQuote',type:'string',required:true,maxLength:300,description:'Verbatim quote from the current user message requesting deletion/recall-off'},
      {name:'mode',type:'string',enum:['soft-delete','disable-recall'],description:'Versioned soft-delete or disable-recall (history preserved)'},
      {name:'reason',type:'string',maxLength:200,description:'Short reason'},
    ];
  }
  if (Object.hasOwn(contextTools,name)) {
    const row={name:'row',type:'number' as const,required:true,min:1,max:Number.MAX_SAFE_INTEGER,description:'Source row in context_history'};
    if(name==='context_expand') return [row];
    if(name==='context_propose') return [row,{name:'version',type:'string',required:true,maxLength:64,description:'Current context version'},{name:'quote',type:'string',required:true,maxLength:500,description:'Exact words in the source row'}];
    if(name==='context_search'||name==='context_resolve') return [{name:'query',type:'string',required:true,maxLength:200,description:'Exact phrase to find'}];
    return [];
  }
  if(name==='attachment_read')return [{name:'index',type:'number',required:true,min:1,max:1000,description:'One-based position among the uploads on the current message'}];
  if(name==='deliver_file') return [
    {name:'path',type:'string',required:true,maxLength:240,description:'One exact authorized filename'},
    {name:'content',type:'string',required:true,maxLength:16000,description:'Complete UTF-8 file text'},
  ];
  if(name==='read') return [
    {name:'path',type:'string',required:true,maxLength:1024,description:'Relative path inside the authorized workspace'},
    {name:'offset',type:'number',min:1,max:1000000,description:'First line'},
    {name:'limit',type:'number',min:1,max:500,description:'Line count'},
  ];
  const local = agentTool(name);
  const research = researchTool(name);
  if (local) return local.params;
  if (research && (publicReads.has(name) || name === 'plugin_read')) return research.params;
  throw Error('Unavailable script reader');
}

export function paramSchema(param: AgentToolParam): TSchema {
  const base = param.type === 'number'
    ? Type.Number({minimum:param.min, maximum:param.max})
    : param.type === 'boolean' ? Type.Boolean()
    : param.type === 'array' ? Type.Array(param.items==='object'
      ? Type.Object({kind:Type.Optional(Type.String({maxLength:40})),id:Type.String({minLength:1,maxLength:200}),version:Type.Optional(Type.String({maxLength:80}))},{additionalProperties:false})
      : param.name === 'args' ? Type.String({minLength:1,maxLength:32000}) : Type.String(),{maxItems:param.name==='args'?12:32})
    : param.type === 'object' ? Type.Object({},{additionalProperties:true})
    : Type.String({...(param.maxLength!==undefined?{maxLength:param.maxLength}:{}),...(param.enum?{enum:[...param.enum]}:{})});
  return param.required ? base : Type.Optional(base);
}
export function parameters(params:readonly AgentToolParam[]) {
  return Type.Object(Object.fromEntries(params.map(p=>[p.name,paramSchema(p)])) as Record<string,TSchema>,{additionalProperties:false});
}
export function outputSchema(name:string) {
  if(Object.hasOwn(contextTools,name) || Object.hasOwn(contextCrudTools,name)) return Type.Object({ok:Type.Literal(true),tool:Type.Literal(name),result:Type.Object({version:Type.String()},{additionalProperties:true})});
  if(paperTools.includes(name) || Object.hasOwn(memoryCrudTools,name) || Object.hasOwn(pluginTools,name)) return Type.Object({ok:Type.Literal(true),tool:Type.Literal(name),result:Type.Object({},{additionalProperties:true})});
  if(name==='attachment_read')return Type.Object({ok:Type.Literal(true),tool:Type.Literal(name),result:Type.Object({id:Type.String(),version:Type.String(),text:Type.String()})});
  if(name==='deliver_file')return Type.Object({ok:Type.Literal(true),tool:Type.Literal(name),result:Type.Object({path:Type.String(),sha256:Type.String(),bytes:Type.Number(),replay:Type.Boolean()})});
  const result=reads.get(name) ?? (knowledgeReads.has(name) || memoryProposals.has(name) ? Type.Object({}, {additionalProperties:true}) : undefined);
  return result && Type.Object({ok:Type.Literal(true),tool:Type.Literal(name),result,
    egress:Type.Object({recipient:Type.Literal('pi'),harness:Type.Literal('pi'),purpose:Type.String()}),level:Type.String()});
}
export function canComposeInline(plugin: unknown, action: unknown) {
  return (plugin === 'documents' && action === 'diff') || (plugin === 'conference' && action === 'plan') ||
    (plugin === 'latex' && action === 'citations');
}
export function validateReader(name:string,input:unknown, nested = false) {
  const schema = reads.get(name);
  if ((Object.hasOwn(contextTools,name) || Object.hasOwn(contextCrudTools,name)) && !nested) throw Error('Use Code Mode for context');
  if (Object.hasOwn(memoryCrudTools,name) && !nested) throw Error('Use Code Mode for memory');
  if (name==='deliver_file' && !nested) throw Error('Use Code Mode for file delivery');
  if(name==='attachment_read' && !nested)throw Error('Use Code Mode for attachments');
  if (Object.hasOwn(pluginTools,name) && !nested) throw Error('Use Code Mode for plugins');
  if (!schema && !Object.hasOwn(pluginTools,name) && name!=='attachment_read' && name!=='deliver_file' && !publicReads.has(name) && name !== 'plugin_read' && name!=='read' && !knowledgeReads.has(name) && !memoryProposals.has(name) && !memoryCrudWrites.has(name)) return;
  const params = toolParams(name);
  if (!Value.Check(parameters(params), input) || Object.values(input as object).some(v =>
    (typeof v==='number' && !Number.isSafeInteger(v)) || (typeof v==='string' && !v.trim()))) throw Error('Invalid local read arguments');
  if (nested && name === 'plugin_read') {
    const {plugin, action, args} = input as {plugin:string;action:string;args:string[]};
    if (!canComposeInline(plugin, action) || args.length !== (plugin === 'conference' ? 1 : 2) || args.some(arg => !arg.trim()))
      throw Error('Unavailable inline action');
  }
}
// Keep the model and the loop guard on the same redacted failure vocabulary.
// Raw provider/OS diagnostics may include paths, private inputs or credentials.
export function nestedFailure(error:unknown) {
  const text=error instanceof Error ? error.message : '';
  if(/cancelled|aborted/i.test(text))return 'cancelled';
  if(/timed out|timeout|deadline/i.test(text))return 'timeout';
  if(/permission|authoriz|withdrawn|outside workspace|run ended/i.test(text))return 'permission';
  if(/already exists|EEXIST|another version/i.test(text))return 'conflict';
  if(/changed|could not be confirmed/i.test(text))return 'revalidate';
  if(/budget|tool calls|capacity/i.test(text))return 'budget';
  if(/too large|smaller range/i.test(text))return 'result-too-large';
  if(/invalid.*argument|invalid.*parameter/i.test(text))return 'invalid-arguments';
  if(/invalid.*result/i.test(text))return 'invalid-result';
  return 'unavailable';
}

export function readStatus(name:string,text:string) {
  const schema = outputSchema(name);
  if (!schema) return 'text';
  const data=JSON.parse(text);
  if(!Value.Check(schema,data)) throw Error('Invalid local read result');
  const r=data.result as Record<string,unknown>;
  const nonempty=(a:unknown)=>Array.isArray(a) && a.length>0;
  if (r.incomplete || r.truncated || r.partial || nonempty(r.gaps) || nonempty(r.unfinished)) return 'partial';
  const records=r.hits ?? r.pages ?? r.sources;
  if (Array.isArray(records) && !records.length && (name.endsWith('_search') || name === 'memory_find')) return 'empty';
  return 'ok';
}
