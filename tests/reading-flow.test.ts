import { afterEach, beforeEach, expect, test } from 'bun:test';
import { db, Store, useStore } from '../src/store';
import { seedTemplates } from '../src/templates';
import { queueWechatReading } from '../src/wechat-reading';
import { prepareArticleReading } from '../src/article-intake';
import { readingCardText, routeReading, answerReading, pauseReading } from '../src/reading-flow';
import { startWorker, stopWorker, idle } from '../src/wake/worker';
import { harnesses, loadHarnesses, setHarnesses } from '../src/harness/registry';
import { intake } from '../src/engine/tasks';
import { wake } from '../src/engine/loop';
import { ensureMemory } from '../src/wake/memory';
import { articleReadingCapability } from '../src/capabilities/article-reading';
import { articleBriefCheck } from '../src/article-understanding';
import { type ContentPrimary } from '../src/content-plan';
import { setSemanticServiceForTest } from '../src/semantics';
import { SemanticService } from '../src/semantics/service';
import { semanticTestProvider, semanticTestService } from './semantic-stub';
const actor = { device: 'wechat:test', scope: 'standard' as const };
const title = 'Signatures of sex ratio distortion in humans';
const sample = '近期一项发表于预印本平台 bioRxiv 的研究，发现了一个特殊家系，研究结果尚未得到其他家系的验证。'.repeat(5) + `\n参考资料：\n[1]Baldwin‑Brown, J. G., et al. (2026). ${title}. bioRxiv .\n[2]Callaway, E. (2026, February 27). Other story? Nature [News]. doi:10.1038/d41586‑026‑00505‑z`;
const page = (url: string, html: string) => ({ url, finalUrl: url, status: 200, contentType:'text/html', bytes: html.length, text:null, html, error:null, blocked:false });
const offline = {lookupHost:async()=>[{address:'1.1.1.1'}],request:async()=>Response.json({}, {status:404})};
beforeEach(()=>{useStore(new Store(':memory:'));seedTemplates();ensureMemory()});
afterEach(()=>setSemanticServiceForTest(semanticTestService()));
function classifyAs(primary: ContentPrimary, tags: ContentPrimary[] = []): void {
  setSemanticServiceForTest(new SemanticService({ cacheTtlMs: 0, provider: {
    id: 'reading-flow-structured',
    async run(call) {
      if (call.request.operation === 'classify') return { output: { label: primary, labels: [primary, ...tags], confidence: 1 }, model: 'test' };
      return semanticTestProvider.run(call);
    },
  }}));
}
const authorizedReader = {device:'local',scope:'full' as const};
async function start(key:string, text=sample, reader: typeof actor | typeof authorizedReader = actor) {
  const url=`https://mp.weixin.qq.com/s/${key}`;
  const {id}=queueWechatReading(url,'文献点评',reader,reader.device);
  const task=db().task(id)!;
  let calls=0;
  const result=await prepareArticleReading(task,{page:async u=>{calls++;return page(u,`<html><head><title>文献点评</title></head><body><div id="js_content">${text.split('\n').map(t=>`<p>${t}</p>`).join('')}</div></body></html>`)},lookup:offline});
  expect(calls).toBe(1);
  expect(result.task.status).toBe('waiting_input');
  const card=db().cards({open:true}).find(c=>c.taskId===id)!;
  const message=readingCardText(card);
  expect(message).toContain('深入解读');expect(message).toContain(title);expect(Buffer.byteLength(message)).toBeLessThan(1900);
  expect(message).not.toContain('d41586');
  return {id,card,message};
}
test('client follow-ups stay with the open reading across a pending choice and a failed run',async()=>{
  const {id}=await start('follow');
  const client={device:'local',scope:'full' as const};
  for (const text of ['具体有些什么内容','具体的猜想是什么']) {
    const reply=intake(text,{parallel:'client',context:id},client);
    expect(reply.row?.taskId).toBe(id);
    expect(reply.row?.frame?.decision).toBe('continue');
    expect(db().tasks()).toHaveLength(1);
    expect(db().cards({open:true})).toHaveLength(0);
    const current=db().task(id)!;
    expect(current.meta.articleDelivery).toBe('summarize');
    expect(current.meta.articleRequest).toBe(text);
    expect(articleReadingCapability.restoreContext!(current).text).toContain('最新追问');
    expect(db().savedSource(current.meta.articleSourceId!)?.articleMemory?.status).not.toBe('saved');
    db().transition(id,'any','failed',{},'simulated failure');
  }
  expect(intake('新的会话',{fresh:true,context:id,parallel:'client'},client).row?.taskId).not.toBe(id);
});
test('a failed reading can actually run the next client question through the permission gate', async()=>{
  await loadHarnesses();
  const {id}=await start('failed-question');
  routeReading(`#${id} 2`,actor,()=>true);
  db().finishInboxFor(id);
  db().transition(id,'any','failed',{},'previous model call failed');
  const reply=intake('具体有哪些猜想',{parallel:'client',context:id},{device:'local',scope:'full'});
  expect(reply.row?.taskId).toBe(id);
  const batch=db().claimInbox(id);
  expect(batch.map(e=>e.kind)).toEqual(['note']);
  const before=harnesses();
  const source=db().savedSource(db().task(id)!.meta.articleSourceId!)!;
  const ids=source.articleEvidence!.map(e=>e.id);
  const summary='现有摘录没有逐条列出猜想。';
  const result=JSON.stringify({contentPrimary:'general',summary,summaryEvidenceIds:ids,evidenceIds:ids,gaps:['缺少完整列表']});
  setHarnesses(before.map(h=>({...h,adapter:{...h.adapter,spawn(){return {
    events:(async function*(){yield {kind:'text' as const,text:'```json\n'+result+'\n```'};yield {kind:'exit' as const,code:0};})(),
    kill(){},sessionId:()=>null,
  };}}})));
  try { await wake(id,batch); } finally { setHarnesses(before); }
  const runs=db().runs(id);
  expect(runs[0]?.purpose).toBe('continue');
  expect(runs[0]?.outcome).toBe('pass');
  expect(runs).toHaveLength(1);
  expect(db().task(id)?.status).toBe('done');
  expect(db().threadFor([id]).some(row=>row.kind==='report' && row.text.includes(summary))).toBe(true);
});
test('guided reading waits through replay, scopes choices, writes only with approval',async()=>{
  const {id,card}=await start('one');await start('two');
  await wake(id,db().claimInbox(id));expect(db().task(id)?.status).toBe('waiting_input');
  expect(routeReading('2',actor,()=>true)?.reply).toContain('多篇');
  expect(routeReading(`#${id} 1`,actor,()=>false)).toBeNull();
  expect(routeReading(`#${id} 1`,actor,()=>true)?.id).toBe(id);
  expect(db().task(id)?.status).toBe('done');
  expect(db().savedSource(db().task(id)!.meta.articleSourceId!)?.articleMemory?.status).toBe('saved');
  expect(()=>answerReading(card,'deep',actor)).toThrow();
  routeReading(`#${id} 深入解读`,actor,()=>true);expect(db().task(id)?.meta.readingPhase).toBe('deep');
});
test('guided worker releases its lease without an analysis run',async()=>{
  await loadHarnesses();
  const prepare=articleReadingCapability.prepare;
  articleReadingCapability.prepare=async task=>prepareArticleReading(task,{page:async u=>page(u,'<html><div id="js_content"><p>'+sample+'</p></div></html>'),lookup:offline});
  try {
    const {id}=queueWechatReading('https://mp.weixin.qq.com/s/lease','文献点评',actor,'wechat:test');
    startWorker();await idle();expect(db().task(id)?.status).toBe('waiting_input');expect(db().runs(id)).toHaveLength(0);expect(db().activeJobs()).toHaveLength(0);
    expect(db().inbox(id).every(e=>e.status==='done')).toBe(true);
  } finally {stopWorker();articleReadingCapability.prepare=prepare;}
});
test('a standard channel can continue with the article without fetching any linked paper', async()=>{
  const {id}=await start('restricted');
  routeReading('2',actor,()=>true);
  let calls=0;
  const result=await prepareArticleReading(db().task(id)!,{lookup:{...offline,request:async()=>{calls++;return new Response('');}}});
  expect(result.task.meta.articleLookup).toBe('0');
  expect(result.task.meta.readingPhase).toBe('analysis');
  expect(calls).toBe(0);
});
test('guided failure, retry, upload and stop preserve the preview', async()=>{
  const {id}=await start('retry',sample,authorizedReader);const choose=(s:string)=>routeReading(s,authorizedReader,()=>true);
  for(const action of ['2','1']) { choose(action); const next=await prepareArticleReading(db().task(id)!,{lookup:offline});expect(next.task.meta.readingPhase).toBe('failed');expect(db().cards({open:true})[0]?.options).toHaveLength(3); }
  choose('2');expect(db().task(id)?.meta.readingPhase).toBe('upload');choose('停止');expect(db().task(id)?.result).toContain(title);
});
test('a practical reading offers its own follow-up on the card and resumes the same task from text',async()=>{
  classifyAs('tutorial', ['resources']);
  const url='https://mp.weixin.qq.com/s/tutorial-followup';
  const {id}=queueWechatReading(url,'Bun 安装教程',actor,'wechat:test');
  const task=db().task(id)!;
  db().patchTask(id,{meta:{...task.meta,contentPrimary:'tutorial',contentTags:'["resources"]',readingPhase:'',readingSummary:'',readingSearch:'0'}});
  pauseReading(db().task(id)!,'choice','教程先安装 Bun，再配置项目。');
  const card=db().cards({open:true}).find(c=>c.taskId===id)!;
  expect(card.options.map(o=>o.label)).toEqual(['到此为止，进入记忆','整理操作步骤']);
  expect(readingCardText(card)).toContain('整理操作步骤');
  const routed=routeReading('整理操作步骤',actor,()=>true)!;
  expect(routed.id).toBe(id);
  expect(db().task(id)!.meta.readingPhase).toBe('deep');
  expect(db().task(id)!.meta.contentFollowUp).toBe('steps');
  expect(db().cards({open:true})).toHaveLength(0);
  expect(db().tasks()).toHaveLength(1);
  const prepared=await prepareArticleReading(db().task(id)!,{
    page:async u=>page(u,'<html><head><title>Bun 安装教程</title></head><body><div id="js_content"><p>步骤一：安装 Bun。步骤二：配置项目。适合 Bun 1.2，详见官方文档。</p></div></body></html>'),
    lookup:offline,
  });
  expect(prepared.task.id).toBe(id);
  expect(prepared.task.meta.contentFollowUp).toBe('steps');
  expect(prepared.context.text).toContain('后续处理：整理可执行步骤');
  expect(prepared.context.text).toContain('不要创建日程');
  expect(prepared.context.text).toContain('Content type: tutorial');
  const source=db().savedSource(prepared.task.meta.articleSourceId!)!;
  const evidenceIds=source.articleEvidence!.map(item=>item.id);
  const answer=JSON.stringify({
    contentPrimary:'tutorial',contentTags:['resources'],summary:'文章给出安装 Bun 并配置项目的步骤。',summaryEvidenceIds:[evidenceIds[0]],
    entities:[{name:'Bun',kind:'product',evidenceIds:[evidenceIds[0]]}],researchQuestion:null,researchQuestionEvidenceIds:[],
    conclusions:[{text:'先安装 Bun，再配置项目。',evidenceIds:[evidenceIds[0]]}],methods:[],data:[],findings:[],limitations:[],
    wechatCommentary:[],vicbotCommentary:[],keywords:['Bun'],gaps:[],evidenceIds,language:'zh',
  });
  const delivered=articleReadingCapability.deliver!(prepared.task,answer,{proposeMemory:()=>['review']} as any);
  expect(delivered.result).toContain('内容摘要');
  expect(db().task(id)!.meta.contentPrimary).toBe('tutorial');
  expect(db().task(id)!.meta.contentFollowUp).toBe('steps');
});
const dir=process.env.READING_FIXTURE;
test.skipIf(!dir)('guided replay with original article, Crossref, OpenAlex locations and PMC HTML',async()=>{
  const {id,message}=await start('real',(await Bun.file(`${dir}/source.md`).text()).split('---').at(-1)!,authorizedReader);console.log(message);
  routeReading('2',authorizedReader,()=>true);
  const next=await prepareArticleReading(db().task(id)!,{lookup:{...offline,request:async u=>new Response(await Bun.file(`${dir}/${u.includes('crossref')?'cr.json':'api.openalex.org_works_https:__doi.org_10.64898_2026.02.04.702084'}`).text(),{headers:{'content-type':'application/json'}})},page:async u=>page(u,await Bun.file(`${dir}/pmc.ncbi.nlm.nih.gov_articles_PMC12889636_`).text())});
  const source=db().savedSource(next.task.meta.articleSourceId!)!;
  expect(source.articlePaper?.doi).toBe('10.64898/2026.02.04.702084');expect(next.task.meta.readingPhase).toBe('analysis');expect(next.task.meta.contentCoverage).toBe('paper-excerpts');expect(next.context.text).toContain('paper:Results');
  const evidenceIds=source.articleEvidence!.filter(e=>e.section.startsWith('paper:Results')).map(e=>e.id);
  const claim={text:'研究结果仅限于该家系。', evidenceIds};
  const answer=JSON.stringify({researchQuestion:'家系性别比例是否存在差异？',researchQuestionEvidenceIds:evidenceIds, conclusions:[claim],methods:[],data:[],findings:[claim],limitations:[],keywords:['家系'],evidenceIds:source.articleEvidence!.map(e=>e.id),gaps:['未直接验证机制'],wechatCommentary:[],vicbotCommentary:[]});
  const done=articleReadingCapability.deliver!(next.task,answer,{proposeMemory:()=>['review']} as any);
  expect(done.result).toContain('**结论**');expect(articleBriefCheck(next.task).ok).toBe(true);
});
