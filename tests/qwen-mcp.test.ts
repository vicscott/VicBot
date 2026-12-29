import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grantForContext } from '../src/context/scope';
import { closeDb, Store, useStore } from '../src/store';
import { writePage } from '../src/wiki';
import { remember, ensureMemory } from '../src/wake/memory';
import { associativeRecall } from '../src/knowledge/associative';
import { qwenMcpConfig, qwenMcpEmbedding } from '../src/knowledge/qwen-mcp';
import { dropDerivedCaches } from '../src/governance/rebuild';

let dir: string, store: Store, server: ReturnType<typeof Bun.serve>;
let calls: string[][], revoke: (()=>void)|undefined;
let fail = false;
const keys = /^(VICBOT_(ASSOCIATIVE_RECALL|QWEN_|LOCAL_CHAT|MAGPIE_EMBED|MEMORY_DIR|HOME))/;
const saved = Object.entries(process.env).filter(([k])=>keys.test(k));
function clear() { for(const k of Object.keys(process.env)) if(keys.test(k)) delete process.env[k]; }
beforeEach(()=>{
  clear();
  dir = mkdtempSync(join(tmpdir(),'qwen-check-'));
  calls = []; revoke = undefined; fail = false;
  server = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
    if (req.method === 'DELETE') return new Response(null,{status:204});
    const {method,id,params} = await req.json() as any;
    if (method === 'initialize') return Response.json({jsonrpc:'2.0',id,result:{protocolVersion:'2025-06-18'}},{headers:{'mcp-session-id':'test'}});
    if (req.headers.get('mcp-session-id') !== 'test') return new Response(null,{status:401});
    if (method === 'notifications/initialized') return new Response(null,{status:202});
    if (method === 'tools/list') return Response.json({jsonrpc:'2.0',id,result:{tools:[{name:'synthetic_embed',inputSchema:{properties:{texts:{type:'array',items:{type:'string'}},purpose:{type:'string'}}}}]}});
    if (method !== 'tools/call' || params.name !== 'synthetic_embed') return new Response(null,{status:400});
    const texts: string[] = params.arguments.texts;
    calls.push(texts);
    if (fail) return new Response(null,{status:503});
    revoke?.();
    const embeddings = texts.map(text => text.includes('火星') || text.includes('Mars') ? [0,2] : [2,0]);
    const rpc = {jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify({embeddings})}]}};
    return new Response(`data: ${JSON.stringify(rpc)}\n\n`,{headers:{'content-type':'text/event-stream'}});
  }});
  Object.assign(process.env,{VICBOT_HOME:dir,VICBOT_MEMORY_DIR:join(dir,'memory'),VICBOT_ASSOCIATIVE_RECALL:'1',VICBOT_ASSOCIATIVE_RECALL_REMOTE:'1',VICBOT_ASSOCIATIVE_RECALL_SCOPES:'proj:Alpha',VICBOT_ASSOCIATIVE_RECALL_MAX_COST_USD:'1',VICBOT_ASSOCIATIVE_RECALL_CALL_COST_USD:'0.001',VICBOT_QWEN_MCP_URL:`http://127.0.0.1:${server.port}/mcp/magpie/test`,VICBOT_QWEN_MCP_VERSION:'fixture',VICBOT_QWEN_MCP_TOOL:'synthetic_embed',VICBOT_QWEN_MCP_DIMENSIONS:'2'});
  store = useStore(new Store(':memory:'));
});
afterEach(()=>{ server.stop(true); closeDb(); clear(); Object.assign(process.env,Object.fromEntries(saved)); rmSync(dir,{recursive:true,force:true}); });
function page(project:string,title:string,body:string) {
  return writePage({kind:'projects',title,project,scope:`proj:${project}`,body,origin:'person',sources:[{kind:'person',id:'test',version:'1'}]}).page!;
}
function input() { return {query:'火星',grant:{...grantForContext(null),scopes:['proj:Alpha']}}; }

test('authorized nonlexical Wiki matches, revision updates, warm reads and governance purge',async()=>{
  const target = page('Alpha','Orbit','Mars observations');
  page('Alpha','Trees','Forestry observations');
  page('Beta','Private','Mars confidential');
  const first = await associativeRecall(input());
  expect(calls).toHaveLength(2);
  expect(calls.flat().join(' ')).not.toContain('confidential');
  expect(first.hits.some(h=>h.id===target.id)).toBe(true);
  expect(first.hits.some(h=>h.title==='Trees')).toBe(false);
  await associativeRecall(input());
  expect(calls).toHaveLength(3);
  page('Alpha','Orbit','Mars revision');
  await associativeRecall(input());
  expect(calls.at(-1)).toEqual(['Orbit\nMars revision']);
  dropDerivedCaches();
  expect(store.db.query('select count(*) n from project_vector').get()).toEqual({n:0});
});
test('later Wiki passages have an exact locator and one vote per page',async()=>{
  const body = 'Oak trees grow in forests. '.repeat(40) + 'Mars observations were repeated in winter.';
  const target = page('Alpha','Log',body);
  const result = await associativeRecall(input());
  const matching = result.hits.filter(hit=>hit.id===target.id);
  expect(matching).toHaveLength(1);
  const hit=matching[0]!;
  expect(hit.snippet).toContain('Mars observations');
  const match=/#chars=(\d+)-(\d+)$/.exec(hit.ref)!;
  expect(Number(match[1])).toBeGreaterThan(0);
  expect(body.slice(Number(match[1]),Number(match[2])).trim()).toBe(hit.snippet);
});

test('project notes need opt-in and respect private, paused and other project boundaries',async()=>{
  ensureMemory();
  for (const [key,project] of [['orbit','Alpha'],['paused','Alpha'],['life','Alpha'],['other','Beta']] as const) {
    remember('fixture',{key,project,scope:'long',text:`Mars ${key} measurements`,area:key==='life'?'life':'research',recall:key!=='paused',origin:'person'});
  }
  await associativeRecall(input());
  expect(calls).toHaveLength(0);
  process.env.VICBOT_QWEN_PROJECT_SOURCES='notes';
  const result=await associativeRecall(input());
  expect(calls.at(-1)).toEqual(['orbit\nMars orbit measurements']);
  expect(result.hits.some(hit=>hit.kind==='note' && hit.snippet.includes('orbit'))).toBe(true);
});

test('one batch per turn reports partial coverage and progresses past the former 20-page window',async()=>{
  for(let n=0;n<33;n++) page('Alpha',`Entry ${n}`,`Mars research ${n}`);
  const partial = await associativeRecall(input());
  expect(partial.vectorCoverage).toMatchObject({scored:30,candidates:33,calls:2});
  expect(partial.status).toBe('partial');
  expect(partial.gaps.join(' ')).toContain('30 of 33');
  const next=await associativeRecall(input());
  expect(next.vectorCoverage).toMatchObject({scored:33,candidates:33,calls:2});
  expect(calls.at(-1)).toHaveLength(3);
});

test('scope loss during query blocks follow-up document upload and cache insertion',async()=>{
  page('Alpha','Orbit','Mars observations');
  const request = input();
  revoke = () => { request.grant.scopes = []; };
  const result = await associativeRecall(request);
  expect(calls).toEqual([['火星']]);
  expect(result.hits).toEqual([]);
  expect(store.db.query('select count(*) n from project_vector').get()).toEqual({n:0});
});
test('untrusted endpoints fail and MCP outage keeps local evidence',async()=>{
  expect(()=>qwenMcpEmbedding({...qwenMcpConfig()!,url:'http://example.org/mcp/test'})).toThrow();
  page('Alpha','火星','火星轨道研究报告');
  fail=true;
  const result=await associativeRecall(input());
  expect(calls).toHaveLength(1);
  expect(result.hits.some(h=>h.title==='火星')).toBe(true);
});
