import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, Store, useStore } from '../src/store';
import { grantForContext } from '../src/context/scope';
import { ensureMemory, remember } from '../src/wake/memory';
import { dropDerivedCaches } from '../src/governance/rebuild';
import { writePage } from '../src/wiki';
import { associativeRecall, associativeRecallBudget } from '../src/knowledge/associative';
import { indexNextProject } from '../src/knowledge/background-index';
import { QWEN_MODEL } from '../src/knowledge/qwen-http';

const keys = /^VICBOT_(ASSOCIATIVE_RECALL|QWEN_|LOCAL_CHAT|MEMORY_DIR|HOME)/;
const saved = Object.entries(process.env).filter(([k])=>keys.test(k));
function clear() { for(const k of Object.keys(process.env)) if(keys.test(k)) delete process.env[k]; }
let home: string, store: Store, server: ReturnType<typeof Bun.serve>;
let calls: {input:string[]; instruction?:string}[], change: (()=>void) | undefined;
const tick = () => indexNextProject(new AbortController().signal);
function open() { store = useStore(new Store(join(home,'test.db'))); }
function page(n:number,project='Alpha',body=`Orbit ${n}`) {
  return writePage({kind:'projects',title:`Study ${n}`,project,scope:`proj:${project}`,body,origin:'person',sources:[{kind:'person',id:'test',version:'1'}]}).page!;
}
let rejectBatch=false;
beforeEach(()=>{
  rejectBatch=false;
  clear();
  home = mkdtempSync(join(tmpdir(),'vic-index-'));
  calls = []; change = undefined;
  server = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req) {
    const request = await req.json() as typeof calls[number];
    calls.push(request);
    change?.();
    if (rejectBatch) return Response.json({error:'temporary outage'},{status:503});
    const embedding = [1,...Array(4095).fill(0)];
    return Response.json({model:QWEN_MODEL,data:request.input.map((_,index)=>({index,embedding}))});
  }});
  Object.assign(process.env,{VICBOT_HOME:home,VICBOT_MEMORY_DIR:join(home,'memory'),VICBOT_ASSOCIATIVE_RECALL:'1',
    VICBOT_ASSOCIATIVE_RECALL_REMOTE:'1',VICBOT_ASSOCIATIVE_RECALL_SCOPES:'proj:Alpha',VICBOT_ASSOCIATIVE_RECALL_MAX_COST_USD:'1',
    VICBOT_ASSOCIATIVE_RECALL_CALL_COST_USD:'0.001',VICBOT_QWEN_EMBED_URL:`http://127.0.0.1:${server.port}/v1/embeddings`});
  open();
});
afterEach(()=>{server.stop(true); closeDb(); clear(); Object.assign(process.env,Object.fromEntries(saved)); rmSync(home,{recursive:true,force:true});});

test('separate opt-in, bounded indexing, persisted checkpoint and query-only foreground reuse',async()=>{
  for(let i=0;i<32;i++) page(i);
  page(33,'Other','private');
  expect(await tick()).toBeNull();
  process.env.VICBOT_QWEN_BACKGROUND_SCOPES='proj:Other';
  expect(await tick()).toBeNull();
  process.env.VICBOT_QWEN_BACKGROUND_SCOPES='proj:Alpha,proj:Other';
  const work = tick();
  expect(await tick()).toBeNull();
  expect(await work).toMatchObject({requests:1,ready:30,candidates:32});
  closeDb(); open();
  expect(await tick()).toMatchObject({requests:1,ready:32});
  expect(await tick()).toMatchObject({requests:0,ready:32});
  expect(calls.map(c=>c.input.length)).toEqual([30,2]);
  expect(calls.every(c=>!c.instruction && !c.input.join('').includes('private'))).toBe(true);
  const result = await associativeRecall({query:'orbit',grant:{...grantForContext(null),scopes:['proj:Alpha']}});
  expect(result.vectorCoverage).toMatchObject({scored:32,calls:1});
  expect(calls[2]?.instruction).toBeTruthy();
  expect(associativeRecallBudget()?.calls).toBe(3);
});

test('a correction re-encodes only its own document and a full purge still clears everything',async()=>{
  process.env.VICBOT_QWEN_BACKGROUND_SCOPES='proj:Alpha';
  process.env.VICBOT_QWEN_PROJECT_SOURCES='notes';
  ensureMemory(); page(1);
  const revise = (text:string) => remember('fixture',{key:'choice',text,origin:'person',scope:'long',project:'Alpha'});
  revise('original'); expect((await tick())?.ready).toBe(2);
  revise('corrected'); expect((await tick())?.ready).toBe(2);
  expect(calls[1]?.input).toEqual(['choice\ncorrected']);
  dropDerivedCaches();
  expect(store.db.query('SELECT * FROM project_vector').all()).toHaveLength(0);
});

test('failed project batches stop after three attempts across restart and resume on a new version',async()=>{
  process.env.VICBOT_QWEN_BACKGROUND_SCOPES='proj:Alpha';
  page(1); rejectBatch=true;
  for(let i=0;i<3;i++) {
    await expect(tick()).rejects.toThrow();
    closeDb(); open();
  }
  expect(await tick()).toMatchObject({requests:0,ready:0});
  expect(calls).toHaveLength(3);
  expect(associativeRecallBudget()?.calls).toBe(3);
  rejectBatch=false;
  page(1,'Alpha','Revised');
  expect(await tick()).toMatchObject({requests:1,ready:1});
  expect(store.db.query('SELECT * FROM background_index_attempt').all()).toHaveLength(0);
});

test('revocation while encoding prevents publication',async()=>{
  page(1); process.env.VICBOT_QWEN_BACKGROUND_SCOPES='proj:Alpha';
  change = () => { delete process.env.VICBOT_QWEN_BACKGROUND_SCOPES; };
  expect(await tick()).toBeNull();
  expect(store.db.query('SELECT * FROM project_vector').all()).toHaveLength(0);
});

test('spent budget never permits an extra upload or stale reuse after revision',async()=>{
  process.env.VICBOT_QWEN_BACKGROUND_SCOPES='proj:Alpha';
  process.env.VICBOT_ASSOCIATIVE_RECALL_MAX_CALLS_PER_DAY='1';
  page(1); expect((await tick())?.ready).toBe(1);
  page(1,'Alpha','Amended');
  expect(await tick()).toMatchObject({requests:0,ready:0});
  expect(calls.length).toBe(1);
  expect(store.db.query('SELECT * FROM project_vector').all()).toHaveLength(0);
});
