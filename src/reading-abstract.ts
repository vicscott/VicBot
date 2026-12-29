import { deferBus } from "./bus";
import { articleNetwork } from "./content-pool";
import { indexReading } from "./knowledge/backfill";
import { hostSay } from "./engine/host";
import { normalizeDoi, openAlexDoiStudy, pubmedAbstractRecord, type LookupDeps } from "./lookup";
import { paperClues } from "./paper-identity";
import { citedStudy, explicitArxiv, lookupStudy } from "./reading-paper";
import { db } from "./store";
import type { ArticleRecord, Task } from "./types";
import { isWechatArticleUrl } from "./wechat-identity";

const titleKey = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const news = /^10\.1038\/d41586-/i;
const usable = (s: string) => s.trim().length >= 20 && !/^(?:no abstract|abstract (?:is )?(?:unavailable|not available))/i.test(s.trim());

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

export async function addReadingAbstract(task: Task, record: ArticleRecord, deps: LookupDeps = {}) {
  const store = db();
  const request = task.meta.articleRequestId;
  const active = () => {
    const current = store.task(task.id);
    return store === db() && !!request && current?.status === "waiting_input" && current.meta.readingPhase === "choice" &&
      current.meta.articleRequestId === request && current.meta.readingAbstractRequest !== request &&
      !!store.savedSource(task.meta.articleSourceId!);
  };
  const found = await articleNetwork.run(() => findReadingAbstract(record, { ...deps, request: (url, init) => {
    if (!active()) throw new Error("reading selection changed");
    return deps.request ? deps.request(url, init) : fetch(url, init);
  } }), active);
  if (!found || !active()) return;
  deferBus(() => store.tx(() => {
    const current = store.task(task.id)!;
    const text = `论文原文摘要 · ${found.provider}\n${found.title}\n\n${found.abstract}\n\n${found.url}`;
    const row = hostSay(text, task.id, "say", current.meta.articleSourceId);
    store.patchTask(task.id, { result: [current.meta.readingSummary, text].join("\n\n"), meta: { ...current.meta,
      readingAbstractTitle: found.title, readingAbstract: found.abstract, readingAbstractUrl: found.url, readingAbstractProvider: found.provider,
      readingAbstractRow: String(row.id), readingAbstractRequest: request!, readingDoi: found.doi || "" } });
    indexReading(task.id);
  }));
}
