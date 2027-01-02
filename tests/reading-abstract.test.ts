import { beforeEach, expect, test } from 'bun:test';
import { emptyArticleRecord } from '../src/article-store';
import { findReadingAbstract, readingAbstractText } from '../src/reading-abstract';
import { db, Store, useStore } from '../src/store';
import { queueWechatReading } from '../src/wechat-reading';
import { prepareArticleReading } from '../src/article-intake';
import { seedTemplates } from '../src/templates';
import { routeReading } from '../src/reading-flow';
import { updateArticleSource } from '../src/library';
import type { LookupDeps } from '../src/lookup';

const title = 'Signatures of sex ratio distortion in humans';
const doi = '10.64898/2026.02.04.702084';
const article = '研究发现，家系中的实际比例存在差异，遗传机制尚未得到验证。\n参考资料：\n[1] Baldwin‑Brown, J. G., et al. (2026). '+title+'. bioRxiv .\n[2] Callaway, E. (2026, February 27). Another story? Nature [News]. doi:10.1038/d41586‑026‑00505‑z';
const actor = {device:'local',scope:'full' as const};
const url = 'https://mp.weixin.qq.com/s/sample';
const lookupHost = async () => [{address:'1.1.1.1'}];
const xml = `<PubmedArticle><MedlineCitation><PMID Version="1">41676655</PMID><Article><ArticleTitle>${title}.</ArticleTitle><Abstract><AbstractText Label="Results">An author abstract &amp; important findings.</AbstractText><AbstractText Label="Limitations">${'Limits. '.repeat(350)}</AbstractText></Abstract></Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="doi">${doi}</ArticleId></ArticleIdList></PubmedData></PubmedArticle>`;
function record(text=article) {
  const r=emptyArticleRecord(); r.evidence=[{id:'e1',section:'body',sourceUrl:url,text}];return r;
}
beforeEach(()=>{useStore(new Store(':memory:'));seedTemplates()});
async function preview(request:LookupDeps['request']) {
  const {id}=queueWechatReading(url,'文献点评',actor);
  const task=db().task(id)!;
  updateArticleSource(task.meta.articleSourceId!,{articleEvidence:record().evidence});
  await prepareArticleReading(task,{lookup:{lookupHost,request}});
  return id;
}
test('new standard channel reads keep the preview but cannot make optional catalogue requests', async () => {
  const {id}=queueWechatReading(url,'文献点评',{device:'wechat:test',scope:'standard'});
  const task=db().task(id)!;
  updateArticleSource(task.meta.articleSourceId!,{articleEvidence:record().evidence});
  let sent=0;
  await prepareArticleReading(task,{lookup:{lookupHost,request:async()=>{ sent++; throw Error('unexpected external request'); }}});
  expect(db().task(id)?.result).toContain('公众号速览');
  expect(db().task(id)?.meta.articleLookup).toBe('0');
  expect(sent).toBe(0);
});

test('abstract preview delivers original labeled text and a bounded PubMed message without reading the paper',async()=>{
  const calls:string[]=[];
  const id=await preview(async u=>{calls.push(u);return u.includes('esearch')?Response.json({esearchresult:{idlist:['41676655']}}):new Response(xml)});
  await Bun.sleep(20);
  const task=db().task(id)!;
  expect(task.status).toBe('waiting_input');expect(task.result).toContain('公众号速览');expect(task.result).toContain('Results: An author abstract & important findings.');
  expect(task.meta.readingDoi).toBe(doi);expect(task.meta.readingAbstract!.length).toBeGreaterThan(2500);
  expect(calls).toHaveLength(2);expect(calls.every(u=>u.startsWith('https://eutils.ncbi.nlm.nih.gov/'))).toBe(true);
  expect(db().runs(id)).toHaveLength(0);expect(db().cards({open:true})).toHaveLength(1);
  const text=readingAbstractText(task);expect(text).toContain('节选');expect(text).toContain('https://pubmed.ncbi.nlm.nih.gov/41676655/');expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1800);
  expect(db().savedSource(task.meta.articleSourceId!)!.articleEvidence).toEqual(record().evidence);
});
test('abstract preview discards late response after the reader chooses deep analysis',async()=>{
  const gate=Promise.withResolvers<Response>();
  const id=await preview(async u=>u.includes('esearch')?Response.json({esearchresult:{idlist:['41676655']}}):gate.promise);
  await Bun.sleep(5);routeReading('2',actor,()=>true);gate.resolve(new Response(xml));await Bun.sleep(10);
  expect(db().task(id)?.meta.readingPhase).toBe('deep');expect(db().task(id)?.meta.readingAbstractRow).toBeFalsy();
});
test('abstract preview accepts direct PMID, rejects conflicts and skips unrelated content',async()=>{
  const urls:string[]=[];
  const deps={lookupHost,request:async(u:string)=>{urls.push(u);return new Response(xml)}};
  expect((await findReadingAbstract(record('PMID: 41676655'),deps))?.doi).toBe(doi);
  expect(await findReadingAbstract(record('PMID: 41676656'),deps)).toBeNull();
  expect(await findReadingAbstract(record('PMID: 41676655 DOI: 10.1111/conflict'),deps)).toBeNull();
  expect(await findReadingAbstract(record('旅行准备和酒店预订'),deps)).toBeNull();expect(urls).toHaveLength(3);
});
test('abstract preview falls back to the Crossref author abstract without resolving full text',async()=>{
  const result=await findReadingAbstract(record(),{lookupHost,request:async u=>{
    if(u.includes('esearch'))return Response.json({esearchresult:{idlist:[]}});
    expect(new URL(u).hostname).toBe('api.crossref.org');return Response.json({message:{items:[{DOI:doi,title:[title],author:[{family:'Baldwin-Brown'}],issued:{'date-parts':[[2026]]},abstract:'<jats:p>Author provided abstract from Crossref.</jats:p>'}]}});
  }});expect(result?.provider).toBe('Crossref');expect(result?.abstract).toBe('Author provided abstract from Crossref.');
});
test.skipIf(!process.env.PUBMED_XML)('abstract preview reads real PubMed XML and excludes reference DOIs',async()=>{
  const data=await Bun.file(process.env.PUBMED_XML!).text();
  const result=await findReadingAbstract(record(),{lookupHost,request:async u=>u.includes('esearch')?Response.json({esearchresult:{idlist:['41676655']}}):new Response(data)});
  expect(result?.doi).toBe(doi);expect(result?.abstract).toStartWith('Segregation distortion');expect(result?.provider).toBe('PubMed');
});
