import { deferBus } from './bus';
import { investigateReadingSources, type ReadingSourceReceipt } from './reading-sources';
import { fetchPage } from './retrieval';
import { readLink, readableBody } from './link-reader';
import { resolveContentReading } from './content-policy';
import { readingKindOfSource } from './reading-source';
import { researchAccess } from './engine/research-access';
import { isReadingImageEvidence } from './reading-images';
import type { SavedSource } from './types';
import { articleNetwork, articleBrowser } from './content-pool';
import type { FetchedPage } from './retrieval';
import { indexReading } from "./knowledge/backfill";
import { hostSay } from "./engine/host";
import { normalizeDoi, openAlexDoiStudy, pubmedAbstractRecord, type LookupDeps } from "./lookup";
import { paperClues } from "./paper-identity";
import { citedStudy, explicitArxiv, lookupStudy } from "./reading-paper";
import { db } from "./store";
import { recordFromSource } from "./article-understanding";
import type { ArticleRecord, Task } from "./types";
import { isWechatArticleUrl } from "./wechat-identity";

const titleKey = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const news = /^10\.1038\/d41586-/i;
const usable = (s: string) => s.trim().length >= 20 && !/^(?:no abstract|abstract (?:is )?(?:unavailable|not available))/i.test(s.trim());

export function articleLookupAllowed(task: Pick<Task, "meta" | "web">): boolean {
  return task.meta.articleLookup === '1' && task.web === true && task.meta.actorScope === 'full' &&
    task.meta.articleDelivery !== 'save' && !task.meta.articleSupplement && task.meta.workspaceOnly !== '1' && task.meta.knowledgeOnly !== '1';
}

/** The public article is the only input to catalogue queries. Never search a user note or previous analysis. */
export async function findReadingAbstract(record: ArticleRecord, deps: LookupDeps) {
  const evidence = record.evidence.filter(e => isWechatArticleUrl(e.sourceUrl) && !e.section.startsWith("paper:"));
  if (!evidence.length) return null;
  const meta = record.paper;
  const paper = meta && !news.test((meta.doi || "").replace(/[‐‑–—]/g, "-")) ? meta : null;
  const shared = { ...record, evidence, paper, metadata: { ...record.metadata, description: null }, content: { ...record.content, excerpt: "" } };
  const citation = citedStudy(shared);
  const clues = paperClues(shared);
  const titles = [...new Set([...clues.titles, ...(citation ? [citation.title] : [])].map(titleKey))];
  const dois = [...new Set(clues.dois.map(d => normalizeDoi(d.replace(/[‐‑–—]/g, "-"))).filter((d): d is string => !!d && !news.test(d)))];
  const lead = evidence.map(e => e.text).join("\n").split(/参考资料|参考文献|\bReferences?\b/i)[0]!;
  const ids = [...new Set([...lead.matchAll(/(?:\bPMID\s*[:：]?\s*|pubmed\.ncbi\.nlm\.nih\.gov\/)(\d{5,10})\b/gi)].map(m => m[1]!))];
  if (paper?.pmid && /^\d{5,10}$/.test(paper.pmid) && !ids.includes(paper.pmid)) ids.push(paper.pmid);
  if (titles.length > 1 || dois.length > 1 || ids.length > 1) return null;
  const title = citation?.title || clues.titles[0];
  const doi = dois[0];
  const pmid = ids[0];
  if (explicitArxiv(shared).length) {
    const found = await lookupStudy(shared, deps);
    if (!found || !usable(found.abstract) || pmid || (doi && doi !== found.candidate.doi)) return null;
    return { title: found.candidate.title, doi: found.candidate.doi, abstract: found.abstract, provider: "arXiv", url: found.candidate.url };
  }
  if (!title && !doi && !pmid) return null;
  const pub = await pubmedAbstractRecord({ pmid, doi, title }, deps).catch(() => null);
  if (pub && pub.title && usable(pub.abstract) && (!title || titleKey(pub.title) === titleKey(title)) &&
      (!doi || pub.doi === doi) && !news.test(pub.doi || "")) {
    return { ...pub, provider: "PubMed", url: `https://pubmed.ncbi.nlm.nih.gov/${pub.pmid}/` };
  }
  if (pmid && pub && ((title && titleKey(pub.title) !== titleKey(title)) || (doi && pub.doi !== doi))) return null;
  if ((!title && !doi) || (pmid && !pub)) return null;
  const found = await lookupStudy(shared, deps);
  if (!found?.candidate.doi || (doi && found.candidate.doi !== doi) || (pmid && pub?.doi !== found.candidate.doi) ||
      (title && titleKey(found.candidate.title) !== titleKey(title))) return null;
  if (!usable(found.abstract)) {
    const open = await openAlexDoiStudy(found.candidate.doi, deps).catch(() => null);
    if (!open?.pmid || open.pmid === pub?.pmid || pmid) return null;
    const linked = await pubmedAbstractRecord({ pmid: open.pmid }, deps).catch(() => null);
    if (!linked || linked.doi !== found.candidate.doi || titleKey(linked.title) !== titleKey(found.candidate.title) || !usable(linked.abstract)) return null;
    return { ...linked, provider: "PubMed", url: `https://pubmed.ncbi.nlm.nih.gov/${linked.pmid}/` };
  }
  if (found.candidate.provider === "arxiv") return { title: found.candidate.title, doi: found.candidate.doi, abstract: found.abstract, provider: "arXiv", url: found.candidate.url };
  return { title: found.candidate.title, doi: found.candidate.doi, abstract: found.abstract, provider: "Crossref", url: `https://doi.org/${found.candidate.doi}` };
}

const inFlight = new Set<string>();

// One read-only browser attempt for a public page that needs rendering. Never
// follow a policy refusal, sign in, click a challenge or use the page as a new query.
async function renderedPage(task: Task, page: FetchedPage, allowed: () => boolean): Promise<FetchedPage> {
  if (page.blocked || !allowed() || (!page.error && ![403,429,503,200].includes(page.status ?? 0)) ||
      (page.status === 200 && ((page.text?.trim().length ?? 0) >= 80 || page.contentType !== 'text/html'))) return page;
  const browser = await import('./browser');
  if (!allowed() || !browser.browserAvailable()) return page;
  const runId = `article-lookup-${task.id}-${task.meta.articleRequestId}`;
  return articleBrowser.run(async () => {
    const cap = browser.grantBrowser({taskId:task.id,runId,act:false,limit:1});
    const grant = cap && browser.grantFor(cap.token);
    if (!grant) return page;
    try {
      const result = await browser.runBrowserAction({action:'open',input:{url:page.url},task,runId,act:false,grant,
        origin:'grant',deferSource:true,active:allowed,snapshotChars:18000});
      const text = result.text.split('## Page text\n')[1]?.split('\n\n## Interactive elements')[0]?.trim();
      if (!allowed() || result.handoff || !result.url || !text || !readableBody(text, result.title ?? '') ||
          /captcha|sign in to continue|verify (?:that )?you are human|请完成验证|请登录|环境异常|验证码/iu.test(text) ||
          new URL(result.url).origin !== new URL(page.url).origin) return page;
      return {...page,reader:'ego-lite' as const,status:null,finalUrl:result.url,title:result.title,error:null,text,bytes:Buffer.byteLength(text)};
    } finally { browser.revokeBrowserRun(runId); }
  },allowed).catch(() => page);
}

/** Send one bounded follow-up. The original-language abstract remains intact in the client. */
export function readingAbstractText(task: Task): string {
  const { readingAbstract, readingAbstractUrl, readingAbstractProvider } = task.meta;
  if (!readingAbstract || !readingAbstractUrl) return "";
  const tail = `\n\n${readingAbstractUrl}\n#${task.id}  1 进入记忆 · 2 深入解读`;
  const heading = `论文原文摘要 · ${readingAbstractProvider}\n${task.meta.readingAbstractTitle?.slice(0, 150) || task.title.slice(0, 60)}`;
  if (Buffer.byteLength(heading + "\n" + readingAbstract + tail) <= 1800) return heading + "\n" + readingAbstract + tail;
  const prefix = heading + "（节选，完整摘要见客户端）\n";
  let bytes = Buffer.byteLength(prefix + "…" + tail);
  let excerpt = "";
  for (const c of readingAbstract) {
    bytes += Buffer.byteLength(c);
    if (bytes > 1800) break;
    excerpt += c;
  }
  return prefix + excerpt.trimEnd() + "…" + tail;
}

export function readingVersion(source: SavedSource) {
  return new Bun.CryptoHasher('sha256').update(JSON.stringify([source.id, source.url, source.articleContentPath, source.articleEvidence, source.articlePaper])).digest('hex');
}

/** Write the pending marker alongside the first message, before scheduling I/O. */
export function pinReadingLookup(task: Task, row: number) {
  const source = task.meta.articleSourceId && db().savedSource(task.meta.articleSourceId);
  if (!source || !articleLookupAllowed(task) || !task.meta.articleRequestId || task.meta.readingAbstractRequest === task.meta.articleRequestId ||
      !['wechat-article', 'web', 'pdf'].includes(readingKindOfSource(source) ?? '')) return;
  const version = readingVersion(source);
  return db().patchTask(task.id, { meta: { ...task.meta, readingAbstractStatus: 'pending', readingLookupVersion: version,
    readingLookupRow: String(row), readingLookupRequest: task.meta.articleRequestId, readingSourceReceipts: '[]', readingCatalogueReceipt: '' } });
}

export function startReadingLookup(task: Task, record: ArticleRecord, deps: LookupDeps = {}) {
  const store = db();
  queueMicrotask(() => {
    if (db() !== store) return;
    void addReadingAbstract(task, record, deps, true).catch(() => {
      if (db() === store) store.event(task.id, null, {kind:'notice',text:'Article follow-up was interrupted. The original answer remains available.'});
    });
  });
}

export async function addReadingAbstract(task: Task, record: ArticleRecord, deps: LookupDeps = {}, resume = false) {
  if (!articleLookupAllowed(task) || !task.meta.readingLookupRow || !task.meta.readingLookupVersion ||
      task.meta.readingLookupRequest !== task.meta.articleRequestId) return;
  const store = db();
  const request = task.meta.articleRequestId;
  const key = `${task.id}:${request ?? ""}`;
  if (!request || inFlight.has(key)) return;
  const source = task.meta.articleSourceId && store.savedSource(task.meta.articleSourceId);
  if (!source) return;
  const version = task.meta.readingLookupVersion || readingVersion(source);
  const active = () => {
    if (store !== db()) return false;
    const live = store.task(task.id);
    const saved = store.savedSource(source.id);
    if (!live || !saved || live.meta.articleSourceId !== source.id || readingVersion(saved) !== version ||
        live.meta.articleRequestId !== request || live.meta.readingAbstractRequest === request ||
        live.meta.actorDevice !== task.meta.actorDevice || live.meta.talkFrameRevoked === '1' ||
        !resolveContentReading(readingKindOfSource(saved) ?? 'web').allowed) return false;
    if (!articleLookupAllowed(live) || !researchAccess(live).web || live.meta.readingAbstractStatus !== 'pending' ||
        live.meta.readingLookupRow !== task.meta.readingLookupRow || live.meta.readingLookupVersion !== version ||
        live.meta.readingLookupRequest !== request || live.meta.mergedInto) return false;
    const first = store.threadRow(Number(live.meta.readingLookupRow));
    if (!first || first.taskId !== task.id || first.author !== 'host' || first.delivery !== 'sent' ||
        store.articleBinding(first.id)?.sourceId !== source.id) return false;
    // Each new article may have its own execution in the same Talk.
    if (first.conversationId && store.db.query("SELECT 1 FROM thread WHERE conversation_id=? AND author='person' AND id>? LIMIT 1").get(first.conversationId,first.id)) return false;
    const inputs = store.threadFor([task.id], 100).filter(r => r.author === 'person');
    if (inputs.some(row => row.id > first.id) || store.withdrawnBeforeDelivery(inputs).size) return false;
    return (live.status === 'waiting_input' && live.meta.readingPhase === 'choice') ||
      (live.status === 'done' && !live.meta.readingPhase && !!live.meta.readingLookupRow);
  };
  const retire = () => {
    if (store !== db()) return;
    const live = store.task(task.id);
    if (live?.meta.readingAbstractStatus === 'pending' && live.meta.readingLookupRequest === request &&
        live.meta.readingLookupVersion === version && live.meta.readingLookupRow === task.meta.readingLookupRow)
      store.patchTask(task.id,{meta:{...live.meta,readingAbstractStatus:'cancelled'}});
  };
  const current = store.task(task.id);
  if (!current || !resume) return;
  if (!active()) return retire();
  inFlight.add(key);
  try {
    const zh = task.meta.articleLanguage !== 'en';
    let lookupFailed = false;
    const deadline = Date.now() + 60_000;
    const timeLeft = () => Date.now() < deadline && active();
    const browserAllowed = () => task.meta.browser === '1' && timeLeft() && researchAccess(store.task(task.id)!).browser;
    const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
    const dispatch = (url: string, init: RequestInit) => {
      if (!timeLeft()) throw Error('Reading expired');
      return (deps.request ?? fetch)(url, {...init, signal:init.signal ? AbortSignal.any([init.signal,timeout]) : timeout});
    };
    const catalogue = current.meta.readingCatalogueReceipt;
    const publicEvidence = (e: ArticleRecord['evidence'][number]) => !isReadingImageEvidence(e) &&
      !/^(?:paper:|supplement|upload|private|memory)/iu.test(e.section) && (e.sourceUrl === source.url || e.sourceUrl === source.articleUrl);
    const clues = {...record, evidence:record.evidence.filter(publicEvidence).map(e=>({...e,text:e.text.replace(/(https?:\/\/[^\s?#]+)[?#]\S*/giu,'$1')}))};
    const found: Awaited<ReturnType<typeof findReadingAbstract>> = catalogue ? JSON.parse(catalogue) :
      await articleNetwork.run(() => findReadingAbstract(clues, { ...deps, request: dispatch }), active).catch(() => { lookupFailed = true; return null; });
    if (!active()) return;
    if (!catalogue && !lookupFailed) {
      const latest = store.task(task.id)!;
      store.patchTask(task.id, {meta:{...latest.meta, readingCatalogueReceipt:JSON.stringify(found)}});
      if (found) store.ledger({taskId:task.id,runId:null,initiator:'engine',device:null,action:'article.lookup.abstract',
        detail:{request,version,url:found.url,provider:found.provider,checkedAt:Date.now()}});
    }
    const receipts = new Map<string, ReadingSourceReceipt>();
    for (const entry of JSON.parse(current.meta.readingSourceReceipts || '[]') as ReadingSourceReceipt[]) receipts.set(entry.key, entry);
    // Only the saved public article body can supply outgoing identifiers. Exclude
    // private notes, uploaded documents, other papers and model annotations.
    const original = recordFromSource(source);
    const evidence = (source.articleEvidence ?? []).filter(publicEvidence);
    const extra = await investigateReadingSources({ ...original, evidence }, {
      active:timeLeft, language: zh ? 'zh' : 'en', resolvedDoi: found?.doi ?? undefined,
      catalogue: url => articleNetwork.run(() => fetchPage(url, {catalogueJson:true,request:dispatch,lookup:deps.lookupHost,timeoutMs:8000,maxBytes:300000}),timeLeft),
      read: async (url, limits) => {
        const page = await articleNetwork.run(() => deps.request
          ? fetchPage(url, { ...limits, request: dispatch, lookup: deps.lookupHost })
          : readLink(url, { ...limits, signal: timeout, active: timeLeft }), timeLeft);
        return browserAllowed() ? renderedPage(task,page,browserAllowed) : page;
      },
      cache: { get: id => receipts.get(id) ?? null, set(entry) {
        if (!active()) return;
        receipts.set(entry.key, { ...entry, text: entry.text?.slice(0, 520), title: entry.title?.slice(0, 160), error: undefined });
        const latest = store.task(task.id)!;
        store.patchTask(task.id, {meta:{...latest.meta, readingSourceReceipts: JSON.stringify([...receipts.values()])}});
        store.ledger({taskId:task.id,runId:null,initiator:'engine',device:null,action:'article.lookup.source',
          detail:{request,version,status:entry.status,url:entry.url,checkedAt:entry.checkedAt}});
      } },
    }).catch(() => { lookupFailed = true; return null; });
    if (!active()) return;
    if (Date.now() >= deadline) lookupFailed = true;
    deferBus(() => store.tx(() => {
      const current = store.task(task.id);
      if (!current || !active() || current.meta.readingAbstractRequest === request) return;
      const abstract = found ? `${zh ? '论文原文摘要' : 'Paper abstract'} · ${found.provider}\n${found.title}\n\n${found.abstract}\n\n${found.url}` : '';
      if (!abstract && !extra?.text && !lookupFailed && task.meta.readingSearch !== '1' && !record.paper && !paperClues(record).dois.length) {
        store.patchTask(task.id, {meta:{...current.meta,readingAbstractRequest:request,readingAbstractStatus:'complete'}});
        return;
      }
      const gap = lookupFailed ? (zh ? '补查未能全部完成。' : 'Some lookups did not finish.')
        : !abstract && !extra?.text ? (zh ? '未找到与文中线索唯一匹配的公开摘要。' : 'No unique public abstract matched the article.') : '';
      const text = [zh ? '公开线索补查' : 'Public source follow-up', abstract, extra?.text, gap].filter(Boolean).join('\n\n');
      const row = hostSay(text, task.id, "say", current.meta.articleSourceId);
      store.patchTask(task.id, { ...(current.status === 'waiting_input' ? { result: [current.meta.readingSummary, text].filter(Boolean).join('\n\n') } : {}), meta: { ...current.meta,
        ...(found ? { readingAbstractTitle: found.title, readingAbstract: found.abstract, readingAbstractUrl: found.url, readingAbstractProvider: found.provider, readingDoi: found.doi || "" } : {}),
        readingAbstractRow: String(row.id), readingAbstractRequest: request!, readingAbstractStatus: "complete" } });
      indexReading(task.id);
    }));
  } finally {
    inFlight.delete(key);
    if (!active()) retire();
  }
}

/** Resume a permitted lookup whose process stopped after recording its durable pending marker. */
export function resumePendingReadingAbstracts(): void {
  for (const task of db().tasks()) {
    if (task.meta.readingAbstractStatus !== 'pending') continue;
    const source = task.meta.articleSourceId ? db().savedSource(task.meta.articleSourceId) : null;
    if (source && articleLookupAllowed(task) && ['waiting_input','done'].includes(task.status) && task.meta.readingLookupRequest === task.meta.articleRequestId)
      startReadingLookup(task, recordFromSource(source));
    else db().patchTask(task.id,{meta:{...task.meta,readingAbstractStatus:'cancelled'}});
  }
}
