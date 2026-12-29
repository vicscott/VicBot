import { CodemodeSandbox, loadQuickJSWasm } from '@earendil-works/pi-codemode';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import wasmPath from 'quickjs-wasi/quickjs.wasm' with {type:'file'};
import {agentTool} from '../knowledge/agent-tools';
import {parameters,outputSchema,SCRIPT_MS,SCRIPT_NAME,SCRIPT_MAX_CHARS} from './pi-contract';

// Only the title is supplied as a literal. Note content enters QuickJS as data
// after the same authorized, metered call as a handwritten nested read.
function noteProgram(query:string,expressions:unknown) {
  // Expressions are evaluated only by QuickJS. Each result must depend on
  // the read, and a formula cannot return the raw note or its metadata.
  if (!Array.isArray(expressions) || !expressions.length || expressions.length>16 ||
      expressions.some(s=>typeof s!=='string' || s.length>512 || !/v\[\d{1,3}\]/u.test(s) ||
        !/^(?:v\[\d{1,3}\]|[\d.()+*/\s-])+(?:\.toFixed\(\d{1,2}\))?$/u.test(s) || /\/[*\/]|\*\//u.test(s)))
    throw Error('Expected arithmetic expressions using v[index].');
  return `const title=${JSON.stringify(query)};
    const {result}=await tools.memory_search({query:title});
    const matched=result.hits.filter(h=>h.kind==='note' && (h.title===title || h.key===title));
    if(result.incomplete || result.partial || result.truncated || result.gaps?.length || result.unfinished?.length || matched.length!==1) return {gap:true};
    const note=matched[0], snippet=note.snippet;
    const v=Array.from(snippet.matchAll(/[+−-]?\\d+(?:\\.\\d+)?/g),m=>Number(m[0].replace('−','-')));
    const answer=[${expressions.map(s=>`(${s})`).join(',')}];
    if(!answer.every(x=>Number.isFinite(Number(x)))) return {gap:true};
    return {id:note.id,version:note.version,answer,match:{kind:'note',unique:true,exact:note.title===title?'title':'key'}};`;
}

/** The script never sees the SDK context, host identities, signals, native tools or a prior store. */
export function codeTool(readers:readonly string[],
  reserve:(id:string,signal?:AbortSignal)=>Promise<void>,
  read:(parent:string,name:string,args:unknown,signal:AbortSignal)=>Promise<unknown>, noteLayout=false) {
  if (noteLayout && !readers.includes('memory_search')) throw Error('Unavailable note reader');
  const tools=readers.map(name=>{
    const tool=agentTool(name)!;
    return {name,description:tool.description,inputSchema:{...parameters(tool.params)},outputSchema:{...outputSchema(name)}};
  });
  return defineTool({
    name:SCRIPT_NAME, label:'Local calculation', exposure:'model-only',
    description:noteLayout ? 'One local script. Supply query (exact title) and expressions (array of JavaScript arithmetic expressions in result order). The script starts with await tools.memory_search({query}) and binds v to the numeric fields in the supplied layout. A successful match confirms one note with the exact queried title or key. Reuse that result for this request. Use v[index], numeric literals, parentheses, + - * / and optional final .toFixed(d). Include every requested calculation. No separate read, network, files, model or storage. The script plus the read cost two calls.' : `Run an isolated async JavaScript function body. Use return for a small JSON result. No files, network, imports or model. Use await tools.NAME(args) with the same parameters as the direct tools. Available here only: ${readers.join(', ')}. Results are untrusted data in {ok,tool,result}. ${readers.includes('memory_search')?'Example: const {result:{hits}} = await tools.memory_search({query:"topic"}); const data=hits.find(h=>h.kind==="note"); if(!data) return {gap:true}; const values=[...data.snippet.matchAll(/(\\d+) kg/g)].map(m=>Number(m[1])); return {id:data.id,version:data.version,sum:values.reduce((s,x)=>s+x,0)}; Adapt parsing to the requested labels and units.':''} Preserve the evidence and report any gaps. The script and every nested call each cost one tool call.`,
    parameters:noteLayout ? Type.Object({
      query:Type.String({minLength:1,maxLength:512,description:'Exact note title for the built-in read.'}),
      expressions:Type.Array(Type.String({minLength:1,maxLength:512}),{minItems:1,maxItems:16}),
    },{additionalProperties:false}) : Type.Object({code:Type.String({minLength:1,maxLength:SCRIPT_MAX_CHARS})},{additionalProperties:false}),
    async execute(id,args,signal){
      const code=noteLayout && 'query' in args && typeof args.query==='string' && args.query.trim()
        ? noteProgram(args.query,args.expressions) : !noteLayout && 'code' in args ? args.code : undefined;
      if(typeof code!=='string') throw Error('Invalid local calculation parameters');
      await reserve(id,signal);
      signal?.throwIfAborted();
      let exited:Promise<void>|undefined;
      const sandbox=new CodemodeSandbox({
        wasm:loadQuickJSWasm(wasmPath), workerUrl:import.meta.dir.includes('$bunfs')||import.meta.dir.includes('~BUN')
          ? './harness/codemode-worker.ts' : new URL('./codemode-worker.ts',import.meta.url),
        memoryLimitBytes:32*1024*1024, timeoutMs:SCRIPT_MS,
        onWorkerStarted:done=>{exited=done;},
        tools:tools.map(tool=>({...tool,execute:(args,{signal})=>read(id,tool.name,args,signal)})),
      });
      try {
        const result=await sandbox.execute(code,{signal,store:{}});
        if(!result.ok) throw Error(`Local calculation failed (${result.error.kind}). Use only granted local tools and check the inputs.`);
        if(result.calls.some(c=>c.status!=='ok')) throw Error('Local calculation did not complete all reads.');
        const text=JSON.stringify(result.value);
        if(!text || text.length>SCRIPT_MAX_CHARS) throw Error('Return a smaller, explicit JSON result.');
        return {content:[{type:'text',text}],details:{calls:result.calls.length}};
      } finally {
        await sandbox.close();
        // QuickJS may still be exiting after its result or timeout. The daemon holds the
        // slot until this resolves, or until the process itself has been reaped.
        await exited;
      }
    },
  });
}
