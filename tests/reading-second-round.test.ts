import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { db, Store, useStore, closeDb } from '../src/store';
import { seedTemplates } from '../src/templates';
import { queueWechatReading } from '../src/wechat-reading';
import { updateArticleSource } from '../src/library';
import { openTrace, linkTrace, traceById } from '../src/trace';
import { pauseReading, routeReading } from '../src/reading-flow';
import { recordFromSource } from '../src/article-understanding';
import { addReadingAbstract } from '../src/reading-abstract';
import { prepareArticleReading } from '../src/article-intake';
import type { LookupDeps } from '../src/lookup';

const url='https://mp.weixin.qq.com/s/public-sample';
const actor={scope:'full' as const,device:'local'};
const lookupHost=async()=>[{address:'1.1.1.1'}];
const body=(text:string)=>new Response(text.repeat(9),{headers:{'content-type':'text/plain'}});
let dir:string;
const open=()=>useStore(new Store(join(dir,'reading.sqlite')));
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'vicbot-second-'));open();seedTemplates();});
afterEach(()=>{closeDb();rmSync(dir,{recursive:true,force:true});});
function setup(){
  const {id}=queueWechatReading(url,'公共来源测试',actor);
  const task=db().task(id)!;
  const saved=updateArticleSource(task.meta.articleSourceId!,{articleEvidence:[
    {id:'e1',section:'body',sourceUrl:url,text:'请对照公开手册 https://public.example/Guide?token=hidden 和记录 https://public.example/Record 。'},
    {id:'e2',section:'paper:attachment-x:results',sourceUrl:url,text:'https://private.example/secret'},
    {id:'e3',section:'body',sourceUrl:'https://elsewhere.example/',text:'https://private.example/other'},
  ]});
  const waiting=pauseReading(task,'choice','首答正文与图注，保留原来的依据。');
  return {id,saved,waiting,run:(request:NonNullable<LookupDeps['request']>)=>addReadingAbstract(waiting,recordFromSource(saved),{request,lookupHost},true)};
}
test('the asynchronous first answer owns its trace even after another request arrived',async()=>{
  const {id}=queueWechatReading(url,'阅读计时',actor);
  const task=db().task(id)!;
  const original=openTrace();linkTrace(original,id);
  const newer=openTrace();linkTrace(newer,id);
  updateArticleSource(task.meta.articleSourceId!,{articleEvidence:[{id:'e1',section:'body',sourceUrl:url,text:'周末将阅览室开放时间延长到七点，方便下班后来访的读者。'}]});
  await prepareArticleReading(task,{traceId:original});
  const first = db().threadRow(Number(db().task(id)?.meta.previewRowId))!;
  expect(first.traceId).toBe(original);
  expect(traceById(original)).toMatchObject({answerRow:first.id,answerAt:first.ts,status:'waiting_input'});
  expect(traceById(newer)?.answerRow).toBeNull();
});

test('two public sources append one message after the first answer, with separate partial failure and no attachment dispatch',async()=>{
  const {id,waiting,run}=setup(); const calls:string[]=[];
  expect(waiting.meta.readingAbstractStatus).toBe('pending');
  const first=db().threadRow(Number(waiting.meta.previewRowId))!;
  await run(async target=>{
    expect(db().threadRow(first.id)?.text).toBe(first.text);
    calls.push(target);return target.endsWith('Guide')?body('Public manual and original evidence. '):new Response('failed',{status:503});
  });
  expect(calls).toEqual(['https://public.example/Guide','https://public.example/Record']);
  const current=db().task(id)!;
  const second=db().threadRow(Number(current.meta.readingAbstractRow))!;
  expect(second.id).toBeGreaterThan(first.id);
  expect(second.text).toContain('Public manual');expect(second.text).toContain('未核实');
  expect(second.text).not.toContain('hidden');expect(second.text).not.toContain('private.example');
  expect(db().threadRow(first.id)?.text).toBe(first.text);
  expect(JSON.parse(current.meta.readingSourceReceipts!).map((i:any)=>i.status)).toEqual(['read','failed']);
  await run(async()=>{calls.push('replay');return body('unexpected');});expect(calls).toHaveLength(2);
});
for (const change of ['permission','version','choice','request']) test(`in-flight ${change} change prevents later requests, saving and publication`,async()=>{
  const {id,saved,waiting,run}=setup();let calls=0;
  await run(async()=>{
    calls++;
    const live=db().task(id)!;
    if(change==='permission')db().patchTask(id,{web:false});
    if(change==='version')updateArticleSource(saved.id,{articleEvidence:[{id:'e1',sourceUrl:url,section:'body',text:'A newer public article revision with a different conclusion.'}]});
    if(change==='choice')routeReading('1',actor,()=>true);
    if(change==='request')db().patchTask(id,{meta:{...live.meta,articleRequestId:'replaced'}});
    return body('Late text must never appear. ');
  });
  expect(calls).toBe(1);
  expect(db().task(id)?.meta.readingSourceReceipts).toBe('[]');
  expect(db().task(id)?.meta.readingAbstractRow).toBeFalsy();
  expect(db().threadRow(Number(waiting.meta.previewRowId))?.text).toContain('首答正文');
});
test('restart reuses a completed source, resumes the missing one and delivers exactly once',async()=>{
  const {id,saved,waiting}=setup();
  db().patchTask(id,{meta:{...waiting.meta,readingCatalogueReceipt:'null',readingSourceReceipts:JSON.stringify([
    {key:'url:https://public.example/Guide',url:'https://public.example/Guide',text:'Previously read manual.',status:'read',checkedAt:Date.now()},
  ])}});
  closeDb();open();const live=db().task(id)!;const calls:string[]=[];
  const deps={lookupHost,request:async(target:string)=>{calls.push(target);return body('New record from the second source. ');}};
  await Promise.all([1,2].map(()=>addReadingAbstract(live,recordFromSource(saved),deps,true)));
  expect(calls).toEqual(['https://public.example/Record']);
  const replies=db().threadFor([id]).filter(r=>r.text.includes('Previously read manual.'));
  expect(replies).toHaveLength(1);expect(replies[0]?.text).toContain('New record');
});
test('explicit names and book titles use only fixed public catalogues, preserve ambiguity and never leak query tokens',async()=>{
  const {id}=queueWechatReading(url,'读书笔记',actor);
  const task=db().task(id)!;
  const saved=updateArticleSource(task.meta.articleSourceId!,{articleEvidence:[
    {id:'e1',section:'body',sourceUrl:url,text:'作者：李明。来自清风大学。推荐书目：《山海笔记》。 https://public.example/guide?signature=SECRET&name=Other'},
    {id:'e2',section:'private',sourceUrl:url,text:'作者：张三。来自隐私大学。书籍《保密资料》。'},
  ]});
  const first=pauseReading(task,'choice','已读原文。');
  const requests:string[]=[];
  await addReadingAbstract(first,recordFromSource(saved),{lookupHost,request:async(target,init)=>{
    requests.push(decodeURIComponent(target));const u=new URL(target);
    if (u.hostname==='public.example') return body('Article source evidence. ');
    if(init.redirect!=='error') throw Error('Unexpected redirect policy');
    if(u.hostname==='openlibrary.org') return Response.json({docs:[{key:'/works/OL18W',title:'山海笔记',first_publish_year:1998}]});
    if(u.pathname==='/authors') return Response.json({results:[1,2].map(id=>({id:`https://openalex.org/A${id}`,display_name:'李明'}))});
    return Response.json({results:[{id:'https://openalex.org/I8',display_name:'清风大学'}]});
  }},true);
  const live=db().task(id)!;const second=db().threadRow(Number(live.meta.readingAbstractRow))!;
  expect(requests).toHaveLength(4);
  expect(requests.join(' ')).not.toMatch(/SECRET|张三|保密|隐私|Other/u);
  expect(second.text).toContain('同名书目');expect(second.text).toContain('1998');
  expect(second.text).toContain('没有唯一匹配');expect(second.text).not.toContain('openalex.org/A');
  expect(second.text).toContain('https://openalex.org/I8');expect(second.text).toContain('身份尚未确认');
  expect(JSON.parse(live.meta.readingSourceReceipts!)).toHaveLength(4);
});

test('a newer person turn in a different execution of the same Talk cancels a pending lookup',async()=>{
  const {id,waiting,run}=setup();
  const preview=Number(waiting.meta.previewRowId);
  const conversation=db().threadRow(preview)!.conversationId ?? 'shared-talk';
  db().db.query('UPDATE thread SET conversation_id=? WHERE id=?').run(conversation,preview);
  let calls=0;
  await run(async()=>{
    calls++;
    const newer=queueWechatReading('https://mp.weixin.qq.com/s/second-reading','下一篇',actor);
    db().db.query('UPDATE thread SET conversation_id=? WHERE task_id=?').run(conversation,newer.id);
    return body('Stale response. ');
  });
  expect(calls).toBe(1);
  expect(db().task(id)?.meta.readingAbstractStatus).toBe('cancelled');
  expect(db().task(id)?.meta.readingAbstractRow).toBeFalsy();
});

test('a revoked first message suppresses old lookups and retires the pending entry',async()=>{
  const {id,waiting,run}=setup();
  db().db.query("UPDATE thread SET delivery='suppressed' WHERE id=?").run(Number(waiting.meta.previewRowId));
  let calls=0;
  await run(async()=>{calls++;return body('late');});
  expect(calls).toBe(0);expect(db().task(id)?.meta.readingAbstractStatus).toBe('cancelled');
});

test('a scoped read denied browser access cannot fall back even if a browser is available',async()=>{
  const {id}=queueWechatReading(url,'公众号测试',actor);
  let opens=0;
  await expect(prepareArticleReading(db().task(id)!,{page:async()=>{throw Error('verification');},browser:async()=>{opens++;throw Error('unexpected');}})).rejects.toThrow('未获浏览器授权');
  expect(opens).toBe(0);
});
