import { readArticleArtifact } from "./article-store";
import { startArticleUnderstanding } from "./article-understanding";
import { updateArticleSource } from "./library";
import { db } from "./store";
import type { Actor } from "./engine/tasks";
import type { ArticleDetail, Effort } from "./types";

/** Public reading view: bounded extracted text, evidence and understanding, never a host path. */
export function articleDetail(id: string): ArticleDetail {
  const source = db().savedSource(id);
  if (!source) throw new Error("no such saved source");
  const task = source.understandingTaskId ? db().task(source.understandingTaskId) : null;
  const text = readArticleArtifact(id, source.articleContentPath);
  const paper = source.articlePaper ?? {
    doi: null,
    pmid: null,
    arxiv: null,
    title: source.title,
    authors: source.authors ?? [],
    year: source.year ?? null,
    venue: source.venue ?? null,
    type: null,
    url: source.url,
    volume: null,
    issue: null,
    pages: null,
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
  };
  return {
    id: source.id,
    url: source.url,
    articleUrl: source.articleUrl ?? null,
    title: source.title,
    metadata: source.articleMetadata ?? null,
    paper: {
      ...paper,
      doi: paper.doi ?? source.doi ?? null,
      title: paper.title ?? (source.articlePaper ? null : source.title),
      authors: paper.authors.length ? paper.authors : (source.authors ?? []),
      year: paper.year ?? source.year ?? null,
      venue: paper.venue ?? source.venue ?? null,
    },
    evidence: source.articleEvidence ?? [],
    recovery: source.articleRecovery ?? null,
    understanding: source.articleUnderstanding ?? null,
    memory: source.articleMemory ?? null,
    understandingTask: task ? { id: task.id, status: task.status, statusReason: task.statusReason, result: task.result } : null,
    content: text,
  };
}

export function understandArticle(id: string, actor: Actor, effort?: Effort, force = false): Record<string, unknown> {
  const source = db().savedSource(id);
  if (!source) throw new Error("no such saved source");
  const started = startArticleUnderstanding(source, actor, { effort, force });
  const item = updateArticleSource(id, { understandingTaskId: started.task.id });
  return { item, task: started.task };
}
