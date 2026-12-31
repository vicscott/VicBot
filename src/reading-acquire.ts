import { db } from "./store";
import { updateSource } from "./library";
import { makeArticleEvidence, mergeArticleEvidence, storeArticleContent } from "./article-store";
import { parseArticleContent } from "./article-parser";
import { articleNetwork } from "./content-pool";
import { contentCoverage } from "./content-coverage";
import { locateStudy } from "./reading-paper";
import { academicTarget } from "./academic-target";
import { finishAcademic } from "./academic-browser";
import { academicPaper } from "./academic-paper";
import { readLink, readerMarkup } from './link-reader';
import { isWechatArticleUrl } from "./wechat-identity";
import type { ArticlePreparationDeps } from "./article-intake";
import type { ArticleRecord, SavedSource, Task } from "./types";

const key = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const bodySection = /^(?:paper:)*(?:results?|discussion|(?:materials and )?methods?|findings|conclusions?|结果|方法|讨论|结论)\b/i;

/** Text in a publisher landing page, or the absence of an HTTP error, is not proof of paper access. */
export async function acquireStudy(task: Task, source: SavedSource, record: ArticleRecord, deps: ArticlePreparationDeps, active: () => boolean,
  publisher: (record: ArticleRecord) => Promise<{ record: ArticleRecord | null; evidence: ArticleRecord["evidence"] }>) {
  const phase = task.meta.readingPhase;
  const guard = () => { if (!active()) throw new Error("阅读请求已替换或取消。"); };
  const shared = record.evidence.filter(e => isWechatArticleUrl(e.sourceUrl)).map(e => ({ ...e, section: e.section.replace(/^wechat:/, "") }));
  if (!shared.length) throw new Error("缺少公众号正文证据。");
  if (phase === "abstract") {
    const abstract = task.meta.readingAbstract;
    if (!abstract || !record.paper?.doi || record.paper.doi !== task.meta.readingDoi) throw new Error("摘要已失效，请重新搜索。");
    const evidence = makeArticleEvidence([{ section: "Abstract", text: abstract }], `https://doi.org/${record.paper.doi}`);
    if (!evidence.length) throw new Error("摘要不足以开展解读。");
    return { source: updateSource(source.id, { articleEvidence: mergeArticleEvidence(shared, evidence) }), ready: true };
  }
  if (phase !== "deep" && phase !== "retry") throw new Error("请先选择深入解读。");
  const existing = record.evidence.filter(e => !isWechatArticleUrl(e.sourceUrl) && e.section.startsWith("paper:"));
  if (!task.meta.academicLoginRequest && existing.some(e => bodySection.test(e.section) || /^paper:attachment-/.test(e.section)) && contentCoverage(source, "zh").level === "paper-excerpts") return { source, ready: true };
  // An institutional session that is already authorized is a normal OA fallback, not a new decision.
  const authorized = async (paper: NonNullable<ArticleRecord["paper"]>, recovery: ArticleRecord["recovery"] | null) => {
    if (!paper.doi || !paper.title || !academicTarget(paper.doi)) return null;
    const current = db().task(task.id);
    if (!current) return null;
    const mode = current.meta.academicLoginRequest ? "confirm" : "reuse";
    const found = await academicPaper(task, source, paper, mode, active).catch(() => null);
    guard();
    if (!found?.evidence.length) return null;
    const latest = db().task(task.id);
    if (!latest) return null;
    const next = updateSource(source.id, {
      articlePaper: paper,
      ...(recovery ? { articleRecovery: recovery } : {}),
      articleEvidence: mergeArticleEvidence(shared, found.evidence),
    });
    db().patchTask(task.id, { meta: { ...latest.meta, readingDoi: paper.doi, readingPaperPath: found.paperPath,
      ...(mode === "confirm" ? { academicLoginRequest: "", academicLoginMode: "" } : {}) } });
    return next;
  };
  // The login was requested for one known paper. Never repeat discovery or switch the DOI here.
  if (task.meta.academicLoginRequest) {
    try {
      const known = source.articlePaper;
      const result = known?.doi === task.meta.readingDoi && known ? await authorized(known, null) : null;
      return { source: result ?? source, ready: !!result };
    } finally {
      await finishAcademic(task.id, task.meta.academicLoginRequest);
    }
  }
  const previewDoi = task.meta.readingAbstractRequest === task.meta.previewRequestId && task.meta.readingDoi;
  const located = await articleNetwork.run(() => locateStudy({ ...record, evidence: shared }, deps.lookup, previewDoi || undefined), active).catch(() => null);
  guard();
  if (!located?.candidate.doi) {
    const known = source.articlePaper;
    if (known?.doi && known.title) {
      const reused = await authorized(known, null);
      if (reused) return { source: reused, ready: true };
    }
    return { source, ready: false };
  }
  const { candidate: c, pmcUrl, abstract } = located;
  const paper: NonNullable<ArticleRecord["paper"]> = { doi: c.doi, title: c.title, authors: c.authors, venue: c.venue, year: c.year, type: c.kind,
    url: c.url, pmid: null, arxiv: null, firstAuthor: c.authors[0] ?? null, firstAffiliation: null, affiliations: [], correspondingAuthors: [], volume: null, issue: null, pages: null };
  if (c.provider === "arxiv") {
    paper.arxiv = c.url.split("/abs/")[1] || null;
    paper.url = c.url.replace("/abs/", "/pdf/") + ".pdf";
  }
  let evidence: ArticleRecord["evidence"] = [];
  let paperPath = "";
  if (pmcUrl) {
    const page = await articleNetwork.run(() => deps.page ? deps.page(pmcUrl, { maxBytes: 2_000_000, timeoutMs: 10_000 })
      : readLink(pmcUrl, { active, maxBytes: 2_000_000, timeoutMs: 10_000 }), active).catch(() => null);
    guard();
    const html = page && readerMarkup(page);
    if (html && page && !page.blocked && (page.reader || page.status === 200) && (page.finalUrl || pmcUrl).replace(/\/$/, "") === pmcUrl.replace(/\/$/, "")) {
      const parsed = parseArticleContent(html, pmcUrl);
      const meta = parsed.record.paper;
      if (meta?.doi?.toLowerCase() === c.doi?.toLowerCase() && key(meta?.title ?? "") === key(c.title) && parsed.record.evidence.some(e => bodySection.test(e.section))) {
        evidence = parsed.record.evidence;
        paper.url = pmcUrl;
        paper.pmid = meta?.pmid ?? null;
        paper.affiliations = meta?.affiliations ?? [];
        paper.firstAffiliation = meta?.firstAffiliation ?? null;
        paper.correspondingAuthors = meta?.correspondingAuthors ?? [];
        paperPath = storeArticleContent(source.id, parsed.text, "", pmcUrl).textPath;
      }
    }
  }
  if (!evidence.length) {
    const result = await articleNetwork.run(() => publisher({ ...record, paper }), active).catch(() => null);
    guard();
    const meta = result?.record?.paper;
    const verifiedPdf = c.provider !== "arxiv" || (key(c.title).length >= 10 && key(result?.record?.content.excerpt || "").includes(key(c.title)));
    if (result && verifiedPdf && meta?.doi === c.doi && key(meta?.title ?? "") === key(c.title) && result.evidence.some(e => bodySection.test(e.section)) && result.evidence.every(e => !isWechatArticleUrl(e.sourceUrl))) {
      evidence = result.evidence.map(e => ({ ...e, section: e.section.replace(/^paper:/, "") }));
      paper.url = meta?.url || paper.url;
    }
  }
  guard();
  const recovery = { status: "resolved" as const, candidates: [c], selected: c, queries: [`title:${c.title}`], reason: "Confirmed citation" };
  if (!evidence.length) {
    const reused = await authorized(paper, recovery);
    if (reused) return { source: reused, ready: true };
  }
  const current = db().task(task.id)!;
  const previousAbstract = current.meta.readingDoi === c.doi ? current.meta.readingAbstract : "";
  const next = updateSource(source.id, { articlePaper: paper, articleRecovery: recovery,
    ...(evidence.length ? { articleEvidence: mergeArticleEvidence(shared, evidence) } : {}) });
  db().patchTask(task.id, { meta: { ...current.meta, readingDoi: c.doi!, readingAbstract: abstract.trim().length >= 20 ? abstract.slice(0, 9000) : previousAbstract || "", readingPaperPath: paperPath } });
  return { source: next, ready: evidence.length > 0 };
}
