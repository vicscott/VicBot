import {test,expect} from 'bun:test';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {create} from '../src/harness/pi';
import {parseManifest} from '../src/harness/manifest';
import {parseStart,wireSpec,parseWorkerLine,line} from '../src/harness/pi-protocol';
import {spawnJsonl} from '../src/harness/proc';
import {piIsolation,modelEgress} from '../src/harness/isolation';
import {PiDispatch} from '../src/harness/pi-dispatch';
import {codeTool} from '../src/harness/pi-codemode';
import { LoopGuard } from '../src/engine/loopguard';
import { nestedFailure, scriptEligible, scriptReaders, validateReader } from '../src/harness/pi-contract';
import type {RunSpec} from '../src/harness/types';
import type {VEvent} from '../src/types';

const manifest=parseManifest(JSON.parse(readFileSync(join(import.meta.dir,'../harness/pi.json'),'utf8')));
const answer=JSON.stringify({ok:true,tool:'memory_search',egress:{recipient:'pi',harness:'pi',purpose:'question'},level:'project',
  result:{hits:[{kind:'note',id:'survey',version:7,snippet:'220 136 7'}],incomplete:false}});
function runSpec(root:string):RunSpec {
  return {runId:'f1',cwd:root,sessionDir:join(root,'sessions'),resume:null,prompt:'compute',system:'Only local data.',
    policy:{trust:'read',sandbox:'read-only',tools:'knowledge',network:false,web:false,approvals:'never',thinking:'low',maxMinutes:1,maxCost:1,maxToolCalls:5},
    model:{provider:'fixture',id:'mock'},piGateway:{script:true,current:()=>true},hostTools:{names:['memory_search'],call:()=>answer}};
}
const ready={t:'ready' as const,session:'s',resumed:false,tools:['codemode'],gateway:{version:2 as const,callable:[],readers:['memory_search']}};
function dispatch(spec:RunSpec){ return new PiDispatch(wireSpec(spec,spec.hostTools!.names),spec,()=>{}); }
const begin={kind:'tool' as const,phase:'start' as const,input:'',id:'a',name:'codemode'};
const rpc={t:'tool_request' as const,id:'ipc',name:'codemode',input:{},callId:'a'};
test('unavailable memory objects explain the message boundary without confirming object existence',async()=>{
  const tool=codeTool(['memory_read'],async()=>{},async()=>{throw Error('memory_read: unavailable')});
  for(const id of ['thread:51','private-canary']){
    const failure=await tool.execute('lookup',{code:`return await tools.memory_read({id:"${id}"})`},undefined,undefined,{} as never).then(()=>'',e=>String(e));
    expect(failure).toContain('Message IDs');
    expect(failure).not.toContain(id);
    expect(failure).toContain('Do not retry');
  }
});

test('a rejected memory lookup returns a usable signature without replay or private values',async()=>{
  let calls=0;
  const tool=codeTool(['memory_search'],async()=>{},async(_id,_name,args)=>{
    calls++;
    if(calls===1) throw Error('memory_search: invalid-arguments');
    validateReader('memory_search',args,true);
    return JSON.parse(answer);
  });
  const run=(code:string)=>tool.execute('lookup',{code},undefined,undefined,{} as never);
  const failure=await run('return await tools.memory_search({query:"private-canary",scope:"private-scope"})').then(()=>'',e=>String(e));
  expect(failure).toContain('tools.memory_search({query:');
  expect(failure).not.toContain('private-canary');
  expect(failure).not.toContain('private-scope');
  expect(calls).toBe(1);
  const retry=await run('return (await tools.memory_search({query:"survey"})).result.hits[0].version');
  expect(retry.content[0]).toMatchObject({text:'7'});
  expect(calls).toBe(2);
});

test('nested failure reasons are private and distinguish different tools without losing repeat protection',()=>{
  const guard=new LoopGuard();
  const failed=(name:string)=>guard.observe({kind:'tool',id:name,name,phase:'end',ok:false,input:'',error:`${name}: ${nestedFailure(Error('invalid local read arguments: private-canary'))}`});
  expect(nestedFailure(Error('EEXIST /private-canary'))).toBe('conflict');
  expect(nestedFailure(Error('permission withdrawn for private-canary'))).toBe('permission');
  expect(nestedFailure(Error('private-canary'))).toBe('unavailable');
  expect(failed('memory_search')).toBeNull();
  expect(failed('source_search')).toBeNull();
  expect(failed('memory_search')).toBeNull();
  expect(failed('memory_search')?.reason).toContain('same error');
});

test('Code Mode admits public research readers while keeping sensitive actions outside the script', () => {
  const policy = runSpec('/tmp').policy;
  const publicPolicy = { ...policy, tools: 'read' as const, web: true };
  expect(scriptReaders(['web_search', 'fetch_content', 'ego_read', 'plugin_read'])).toEqual(['web_search', 'fetch_content','plugin_read']);
  expect(scriptReaders(['web_search', 'fetch_content'])).toEqual(['web_search', 'fetch_content']);
  expect(scriptEligible(publicPolicy, ['web_search', 'fetch_content'])).toBeTrue();
  expect(scriptEligible(publicPolicy, ['web_search', 'memory_search'])).toBeTrue();
  expect(scriptReaders(['web_search', 'memory_search'], publicPolicy)).toEqual(['web_search','memory_search']);
  expect(scriptEligible(publicPolicy, ['plugin_read', 'web_search'])).toBeTrue();
  expect(scriptReaders(['web_search', 'memory_search'], { ...publicPolicy, web: false })).toEqual(['memory_search']);
  const publicSpec = { ...runSpec('/tmp'), policy: publicPolicy,piGateway:{host:true,script:true,current:()=>true} };
  expect(wireSpec(publicSpec, ['web_search', 'memory_search', 'ego_read', 'plugin_read']).gateway?.readers).toEqual(['read','web_search','memory_search','plugin_read']);
  expect(wireSpec(publicSpec, ['fetch_content', 'paper_search', 'plugin_read']).gateway?.readers).toEqual(['read','fetch_content', 'paper_search','plugin_read']);
  expect(wireSpec(publicSpec, ['plugin_read', 'ego_read']).gateway?.readers).toEqual(['read','plugin_read']);
  for (const [plugin,action] of [['pi','third-party'],['skill','guide'],['documents','write']]) {
    const params={plugin,action,args:['x','y'],version:'v1'};
    expect(() => validateReader('plugin_read',params,true)).toThrow('Unavailable inline action');
    expect(() => validateReader('plugin_read',params,false)).not.toThrow();
  }
  expect(scriptEligible({ ...publicPolicy, network: true }, ['web_search'])).toBeFalse();
  expect(scriptEligible({ ...publicPolicy, web: false }, ['web_search'])).toBeFalse();
  expect(scriptEligible({ ...publicPolicy, tools: 'none' }, ['web_search'])).toBeFalse();
  expect(scriptEligible(policy, ['memory_search'])).toBeTrue();
  expect(scriptEligible(policy, ['memory_search', 'ego_read'])).toBeFalse();
  expect(() => validateReader('web_search', { query: '   ' })).toThrow('Invalid');
  expect(() => validateReader('web_search', { query: 'weather', privateContext: 'secret' })).toThrow('Invalid');
  expect(() => validateReader('ego_read', { action: 'open', url: 'https://example.org' })).not.toThrow();
  expect(() => validateReader('plugin_read', { plugin: 'documents', action: 'diff', args: ['a', 'b'] })).toThrow('Invalid');
  expect(() => validateReader('plugin_read', { plugin: 'documents', action: 'diff', version: 'v1', args: ['a', 'b'] })).not.toThrow();
});

test('a read-only branch keeps the untrusted research envelope through script IPC and meters starts', async () => {
  const spec = runSpec('/tmp');
  spec.policy = {...spec.policy, tools:'read', web:true, maxToolCalls:2};
  const text='<external source="fetch_content" trust="untrusted">\nEvidence\n</external>';
  let calls=0;
  spec.hostTools={names:['fetch_content'],call:(_name,_input,ctx)=>{ expect(ctx?.script).toBe(true); expect(ctx?.current()).toBe(true); calls++; return text; }};
  const session=dispatch(spec);
  const callable=['read','ls','grep','find','fetch_content'];
  expect(session.accept({...ready,tools:callable})).toBeFalse();
  expect(session.accept({...ready,gateway:{version:2,callable:[],readers:callable}})).toBeTrue();
  try {
    session.observe(begin);
    await session.dispatch(rpc,()=>false);
    const start={...begin,name:'fetch_content',id:'b',parentToolCallId:'a'};
    session.observe(start);
    const result=await session.dispatch({...rpc,name:start.name,callId:'b',id:'nested',parent:'a',input:{url:'https://example.org/'}},()=>false);
    expect(JSON.parse(result.result)).toEqual({ok:true,tool:start.name,result:{text}});
    session.observe({...start,phase:'end',ok:true});
    expect(()=>session.observe({...start,id:'c'})).toThrow('budget');
    expect(calls).toBe(1);
    session.observe({...begin,phase:'end',ok:true});
  } finally {session.dispose();}
});

test('directory and handshake reject widening, collisions, truncation, no-tools and delayed tools',()=>{
  const spec=runSpec('/tmp');
  const wire=wireSpec(spec,['memory_search']);
  for(const names of [['memory_search','memory_search'],['codemode'],['read'],['memory_search','memory-search'],Array.from({length:65},(_,i)=>`r${i}`)])
    expect(()=>wireSpec(spec,names)).toThrow();
  expect(parseStart({t:'start',spec:{...wire,gateway:{version:2,readers:['memory_propose']}}})).toBeNull();
  expect(parseStart({t:'start',spec:{...wire,policy:{...wire.policy,tools:'none'}}})).toBeNull();
  for(const key of ['readers','callable']) expect(dispatch(spec).accept({...ready,gateway:{...ready.gateway,[key]:['memory_search','mcp__unlisted']}})).toBeFalse();
  expect(dispatch(spec).accept({...ready,tools:['memory_search']})).toBeFalse();
  expect(parseWorkerLine({...ready,tools:Array(80).fill('memory_search')})).not.toHaveProperty('tools');
  for(const tools of ['none','all'] as const) expect(wireSpec({...spec,policy:{...spec.policy,tools}},['memory_search']).gateway?.readers??[]).toEqual([]);
  expect(wireSpec(spec,['memory_search','plugin_read']).gateway?.readers).toEqual(['memory_search']);
});

test('only an accepted directory records the script readers, independently of tool calls',()=>{
  for(const enabled of [false,true]) {
    const spec=runSpec('/tmp'),accepted:string[][]=[];
    spec.piGateway!.script=enabled;
    spec.piGateway!.accepted=names=>accepted.push([...names]);
    const session=dispatch(spec);
    expect(session.accept({...ready,tools:['unexpected']})).toBeFalse();
    expect(accepted).toEqual([]);
    const msg=ready;
    expect(session.accept(msg)).toBeTrue();
    expect(session.accept(msg)).toBeFalse();
    expect(accepted).toEqual([['memory_search']]);
  }
});

test('each nested IPC consumes a distinct start, live grant and deadline, including post-read revocation',async()=>{
  const spec=runSpec('/tmp');let live=true,calls=0;
  spec.piGateway!.current=()=>live;
  spec.hostTools!.call=()=>{calls++;live=false;return answer;};
  const g=dispatch(spec);
  const child={...begin,id:'b',parentToolCallId:'a',name:'memory_search'};
  const req={...rpc,id:'ipc2',parent:'a',callId:'b',name:'memory_search',input:{query:'survey'}};
  try {
    expect(()=>g.observe(begin)).toThrow();expect(g.accept(ready)).toBeTrue();
    g.observe(begin);expect(()=>g.observe(child)).toThrow();
    await g.dispatch(rpc,()=>false);
    expect(()=>g.observe({...child,name:'memory_recall'})).toThrow();
    g.observe(child);
    await expect(g.dispatch(req,()=>false)).rejects.toThrow(/authorization/);
    live=true;
    await expect(g.dispatch(req,()=>false)).rejects.toThrow(/Unmatched/);
    for(const [id,input] of [['c',{query:'survey',project:'other'}],['d',{query:'survey',limit:50}]] as const){
      g.observe({...child,id});
      await expect(g.dispatch({...req,id,input,callId:id},()=>false)).rejects.toThrow('Invalid');
    }
    g.observe({...child,id:'e'});
    await expect(g.dispatch({...req,id:'e',callId:'e'},()=>true)).rejects.toThrow();
    expect(()=>g.observe({...child,id:'f'})).toThrow(/budget/);
    expect(calls).toBe(1);
  } finally {g.dispose();}
});

test('a late script result or nested read cannot outlive the host deadline',async()=>{
  const spec=runSpec('/tmp');
  const g=dispatch(spec),now=Date.now;
  let reads=0;
  spec.hostTools!.call=()=>{reads++;return answer;};
  try {
    g.accept(ready);g.observe(begin);await g.dispatch(rpc,()=>false);
    const child={...begin,id:'b',parentToolCallId:'a',name:'memory_search'};
    g.observe(child);
    Date.now=()=>now()+12000;
    await expect(g.dispatch({...rpc,id:'ipc2',parent:'a',callId:'b',name:'memory_search',input:{query:'survey'}},()=>false)).rejects.toThrow();
    expect(()=>g.observe({...begin,phase:'end',ok:true})).toThrow('Expired');
    expect(reads).toBe(0);
  } finally {Date.now=now;g.dispose();}
});

test('oversized or malformed results never become successful partial data',async()=>{
  for(const text of ['{',answer+' '.repeat(65536),answer.replace('"version":7','"version":null')]){
    const spec=runSpec('/tmp');spec.hostTools!.call=()=>text;
    const g=dispatch(spec);g.accept(ready);g.observe(begin);
    try{
      await g.dispatch(rpc,()=>false);
      g.observe({...begin,id:'b',parentToolCallId:'a',name:'memory_search'});
      await expect(g.dispatch({...rpc,id:'read',callId:'b',parent:'a',name:'memory_search',input:{query:'survey'}},()=>false)).rejects.toThrow();
    } finally {g.dispose();}
  }
});

test('public research Code Mode composes only validated reads and preserves each host receipt', async () => {
  const seen: Array<[string, unknown]> = [];
  const tool = codeTool(['web_search', 'fetch_content'], async () => {}, async (_parent, name, args) => {
    seen.push([name, args]);
    return { ok: true, tool: name, result: name === 'web_search' ? 'https://example.org/article' : 'article body', egress: { recipient: 'pi', harness: 'pi', purpose: 'public research' }, level: 'public' };
  });
  const result = await tool.execute('research-script', { code: 'const hits=await tools.web_search({query:"public topic"}); const page=await tools.fetch_content({url:"https://example.org/article"}); return {hits:hits.result,page:page.result};' }, undefined, undefined, {} as never);
  const resultText = result.content.find((item): item is Extract<typeof item, { type: 'text' }> => item.type === 'text')?.text;
  expect(resultText).toBeDefined();
  expect(JSON.parse(resultText!)).toEqual({ hits: 'https://example.org/article', page: 'article body' });
  expect(seen).toEqual([['web_search', { query: 'public topic' }], ['fetch_content', { url: 'https://example.org/article' }]]);
  await expect(tool.execute('bad', { code: 'return await tools.ego_read({action:"status"})' }, undefined, undefined, {} as never)).rejects.toThrow(/failed/);
});

test('QuickJS composes version-bound local inline actions through metered host calls', async () => {
  const seen: Array<{name:string; args:unknown}> = [];
  const tool = codeTool(['plugin_read'], async () => {}, async (_parent, name, args) => {
    seen.push({name,args});
    const row = args as {plugin:string;action:string;version:string;args:string[]};
    if (row.version !== 'registered-v1') throw Error('stale action version');
    return { text: `${row.plugin}.${row.action}:${row.args.length}`, receipt: { status: 'success' } };
  });
  const result = await tool.execute('compose', { code: 'const a=await tools.plugin_read({plugin:"documents",action:"diff",version:"registered-v1",args:["old","new"]}); const b=await tools.plugin_read({plugin:"latex",action:"citations",version:"registered-v1",args:["\\\\cite{x}","@book{x,title={X}}"]}); return [a.text,b.text];' }, undefined, undefined, {} as never);
  expect(JSON.parse((result.content[0] as {text:string}).text)).toEqual(['documents.diff:2','latex.citations:2']);
  expect(seen).toHaveLength(2);
  const partial = codeTool(['plugin_read'], async () => {}, async (_parent, _name, args) => {
    const row = args as {action:string};
    if (row.action === 'citations') throw Error('fixture refusal');
    return { text: 'first action succeeded', receipt: { status: 'success' } };
  });
  await expect(partial.execute('partial', { code: 'const a=await tools.plugin_read({plugin:"documents",action:"diff",version:"registered-v1",args:["a","b"]}); const b=await tools.plugin_read({plugin:"latex",action:"citations",version:"registered-v1",args:["x","y"]}); return [a,b];' }, undefined, undefined, {} as never)).rejects.toThrow('Local calculation failed');
});
test('isolated VM forgets store, conceals ungranted functions and aborts active work',async()=>{
  const tool=codeTool(['memory_search'],async()=>{},async()=>({}));
  const run=(code:string,signal?:AbortSignal)=>tool.execute('code',{code},signal,undefined,{} as never);
  const out=await run('store("cursor",45); return [typeof models,typeof fetch,"memory_edit" in tools,"codemode" in tools,ALL_TOOLS.map(x=>x.name)]');
  expect(out.content[0]).toEqual({type:'text',text:'["undefined","undefined",false,false,["memory_search"]]'});
  await expect(run('return await tools.memory_edit({})')).rejects.toThrow(/failed/);
  expect((await run('return load("cursor")??null')).content[0]).toEqual({type:'text',text:'null'});
  await expect(run('while(true){}',AbortSignal.timeout(100))).rejects.toThrow();
},5000);

test('a combined lookup computes inside one VM from the exact read, including a changed version',async()=>{
  const query='Inventory "B"';
  let n=0,version=1;
  const tool=codeTool(['memory_search'],async()=>{},async(parent,name,args)=>{
    n++;
    expect([parent,name,args]).toEqual(['compute','memory_search',{query}]);
    const hit={kind:'note',...(version===2?{key:query}:{title:query}),id:'inventory',version,snippet:`Stock ${version*30} kg, reserve 1.5 kg`};
    return {result:{hits:version===3?[hit,hit]:[hit],incomplete:version===4,partial:version===5}};
  },true);
  const run=async(expressions=['v[0]-v[1]'])=> (await tool.execute('compute',{query,expressions},undefined,undefined,{} as never)).content[0];
  await expect(run(['123'])).rejects.toThrow('arithmetic');
  await expect(run(['v[0];return note'])).rejects.toThrow('arithmetic');
  const matched=(via:'title'|'key',answer:(number|string)[])=>({type:'text' as const,
    text:JSON.stringify({id:'inventory',version,answer,match:{kind:'note',unique:true,exact:via}})});
  expect(await run()).toEqual(matched('title',[28.5]));
  expect(await run(['(v[1]/v[0]*100).toFixed(1)'])).toEqual(matched('title',['5.0']));
  expect(await run(['v[0]/0'])).toEqual({type:'text',text:'{"gap":true}'});
  version=2;
  expect(await run()).toEqual(matched('key',[58.5]));
  for(version of [3,4,5])expect(await run()).toEqual({type:'text',text:'{"gap":true}'});
  expect(n).toBe(7);
  const spec=runSpec('/tmp');
  spec.piGateway!.noteLayout=true;
  const wire=wireSpec(spec,['memory_search']);
  expect(parseStart({t:'start',spec:wire})?.gateway?.noteLayout).toBeTrue();
  expect(parseStart({t:'start',spec:{...wire,gateway:{version:2,readers:[],noteLayout:true}}})).toBeNull();
});

// A deterministic streaming model speaks to the real SDK through the isolated Pi adapter.
test('api exposes only granted signatures without invoking a reader',async()=>{
  let calls=0;
  const tool=codeTool(['memory_search'],async()=>{},async()=>{calls++;return {};});
  const result=await tool.execute('discovery',{code:'return await api("memory_search")'},undefined,undefined,{} as never);
  expect(JSON.stringify(result.content)).toContain('query');
  expect(JSON.stringify(result.content)).not.toContain('source_read');
  expect(calls).toBe(0);
});

for(const mode of ['direct','nested','last','disabled','cancel','host'] as const) test(`Pi gateway from model to host and back (${mode})`,async()=>{
  const root=mkdtempSync(join(tmpdir(),'vic-code-'));
  const prior=process.env.VICBOT_PI_AGENT_DIR;
  const agent=join(root,'agent');mkdirSync(agent);process.env.VICBOT_PI_AGENT_DIR=agent;
  const inputs:string[]=[];let reads=0;
  const name=mode==='direct'||mode==='disabled'?'memory_search':'codemode';
  const code=mode==='cancel'?'while(true){}':`const r=await tools.memory_search({query:'private-canary'});const [total,received,invalid]=r.result.hits[0].snippet.split(' ').map(Number);return [received-invalid,((received-invalid)*100/total).toFixed(1),r.result.hits[0].version]`;
  const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
    inputs.push(await req.text());
    const tool=inputs.length===1;
    const delta=tool?{role:'assistant',tool_calls:[{index:0,id:'call_id',type:'function',function:{name,arguments:JSON.stringify(name==='codemode'?{code}:{query:'private-canary'})}}]}:{role:'assistant',content:'finished'};
    const chunks=[{choices:[{index:0,delta,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:tool?'tool_calls':'stop'}],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}}];
    return new Response(chunks.map(chunk=>`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',model:'mock',created:1,...chunk})}\n\n`).join('')+'data: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  }});
  try{
    writeFileSync(join(agent,'auth.json'),'{}');
    writeFileSync(join(agent,'models.json'),JSON.stringify({providers:{fixture:{baseUrl:`http://127.0.0.1:${server.port}/v1`,api:'openai-completions',apiKey:'local-only',models:[{id:'mock',name:'mock',contextWindow:32000,maxTokens:1000}]}}}));
    const spec=runSpec(root);spec.piGateway!.script=mode!=='disabled';
    spec.hostTools!.call=()=>{++reads;return answer;};
    if(mode==='host') spec.piGateway!.host=true;
    if(mode==='last') spec.policy.maxToolCalls=1;
    // Exercise the actual distribution entry point without a dependency tree in cwd.
    if(mode==='nested' && process.env.VIC_TEST_COMPILED){
      const home=join(root,'private');mkdirSync(home);mkdirSync(spec.sessionDir);
      const wire=wireSpec(spec,spec.hostTools!.names);
      const isolation=piIsolation(spec,{home,agentDir:agent,egress:modelEgress({agentDir:agent,env:{}}).endpoints});
      const proc=spawnJsonl([process.env.VIC_TEST_COMPILED,'__pi-worker'],{cwd:home,keepStdin:true,exactEnv:true,isolation,
        env:{HOME:home,TMPDIR:home,PATH:process.env.PATH!,PI_CODING_AGENT_DIR:agent,VICBOT_HOME:root}});
      const timer=setTimeout(()=>proc.kill(),13000);
      const gateway=new PiDispatch(wire,spec,()=>proc.kill());
      try {
        proc.write(line({t:'start',spec:wire}));
        for await(const raw of proc.lines){
          const m=parseWorkerLine(raw);
          if(m?.t==='ready' && gateway.accept(m)) proc.write(line({t:'accepted'}));
          if(m?.t==='event' && m.event.kind==='tool') gateway.observe(m.event);
          if(m?.t==='tool_request') proc.write(line({t:'tool_result',id:m.id,ok:true,...await gateway.dispatch(m,()=>false)}));
        }
        expect(await proc.exited,proc.stderr()).toBe(0);
        expect(reads).toBe(1);
        expect(JSON.parse(inputs[1]!).messages.at(-1).content).toContain('[129,"58.6",7]');
      } finally {clearTimeout(timer);proc.kill();await proc.exited;gateway.dispose();}
      return;
    }
    const handle=create(manifest).spawn(spec);
    const events:VEvent[]=[];
    const timer=setTimeout(()=>handle.kill(),13000);
    try{for await(const e of handle.events){events.push(e);if(mode==='cancel'&&e.kind==='tool'&&e.phase==='start')setTimeout(()=>handle.kill(),100);}}
    finally{clearTimeout(timer);}
    if(mode==='direct'||mode==='disabled'){
      expect(reads).toBe(0);
      expect(JSON.parse(inputs[0]!).tools.map((t:any)=>t.function.name)).toEqual(['codemode']);
      expect(events.some(e=>e.kind==='error' && e.text.includes('receipt'))).toBeTrue();
      return;
    }
    expect(events.filter(e=>e.kind==='error')).toEqual([]);
    const starts=events.filter(e=>e.kind==='tool'&&e.phase==='start');
    expect(JSON.stringify(starts)).not.toContain('private-canary');
    expect(starts.map(e=>e.kind==='tool'&&e.name)).toEqual(mode==='nested'||mode==='host'?['codemode','memory_search']:[name]);
    expect(reads).toBe(mode==='last'||mode==='cancel'?0:1);
    if(mode==='cancel'){expect(events.some(e=>e.kind==='text')).toBeFalse();return;}
    expect(inputs.length).toBe(2);
    const firstRequest=JSON.parse(inputs[0]!);
    expect(firstRequest.tools.map((t:any)=>t.function.name)).toEqual(['codemode']);
    const instructions=JSON.stringify(firstRequest.messages);
    expect(instructions).toContain('Never send a verdict, status or internal protocol data to a tool');
    expect(instructions).not.toContain('Choose a direct answer, direct reads, or an isolated script');
    if(mode==='host') expect(firstRequest.tools.map((t:any)=>t.function.name)).toEqual(['codemode']);
    const result=JSON.parse(inputs[1]!).messages.findLast((m:any)=>m.role==='tool');
    if(mode==='nested'||mode==='host'){
      expect(starts[1]).toMatchObject({parentToolCallId:'call_id'});
      expect(result.content).toContain('[129,"58.6",7]');
    } else if(mode==='last')expect(JSON.stringify(result)).toContain('last tool call');
    else expect(JSON.stringify(result)).toContain('220 136 7');
    expect(events.at(-1)).toEqual({kind:'exit',code:0});
  } finally {
    server.stop(true);rmSync(root,{recursive:true,force:true});
    if(prior===undefined)delete process.env.VICBOT_PI_AGENT_DIR;else process.env.VICBOT_PI_AGENT_DIR=prior;
  }
},20000);
