import { articleMemoryKey, articleMemoryText, renderArticleBrief, type ArticleLanguage } from "./article-brief";
import { updateArticleSource } from "./library";
import { db } from "./store";
import type { ArticleMemoryStatus, MemoryWrite, SavedSource } from "./types";
import { longNotes, searchMemory } from "./wake/memory";
import { terms } from "./semantic";

function contentQuery(source: SavedSource): string | null {
  const reading = source.articleUnderstanding;
  const values = [reading?.summary ?? "", ...(reading?.conclusions ?? []).map((claim) => claim.text), ...(reading?.findings ?? []).map((claim) => claim.text)].map((claim) => claim.replace(/[。.!?！？]+$/u, "").trim());
  const value = values.find((text) => text.length >= 8) ?? reading?.data?.find((item) => item.sample)?.sample ?? reading?.researchQuestion;
  if (!value) return null;
  const cjk = value.match(/[\p{Script=Han}]{4,48}/u)?.[0];
  if (cjk) return cjk.slice(-24);
  return value.split(/\s+/).slice(0, 8).join(" ") || value.slice(0, 120);
}

function titleDetailQuery(source: SavedSource): string | null {
  const title = source.articlePaper?.title ?? source.articleMetadata?.title ?? source.title ?? "";
  const match = title.match(/[\p{Script=Han}]{2,24}/u);
  if (match) return match[0];
  const words = title.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.filter((word) => word.length >= 4 && !/^(?:precision|functional|imaging|using|article|paper|study)$/i.test(word)).slice(0, 4).join(" ") || null;
}

function articleDetailQueries(source: SavedSource): string[] {
  const reading = source.articleUnderstanding;
  const values = [
    ...(reading?.data ?? []).flatMap((item) => [item.sample, item.name, item.source, ...(item.variables ?? [])]),
    ...(reading?.findings ?? []).map((claim) => claim.text),
    ...(reading?.conclusions ?? []).map((claim) => claim.text),
    ...(reading?.entities ?? []).map((entity) => entity.name),
  ].filter((value): value is string => !!value?.trim());
  return [...new Set(values.map((value) => value.trim()))].slice(0, 4);
}

function articleTextRecall(source: SavedSource, query: string): boolean {
  const hit = searchMemory(query, { limit: 8 }).find((item) => item.note.key === articleMemoryKey(source));
  if (!hit) return false;
  if (query === articleMemoryKey(source)) return true;
  const wanted = terms(query).filter((term) => !["记忆", "文章", "论文", "上次", "那篇"].some((word) => term === word || word.includes(term))).slice(0, 8);
  const actual = new Set(terms(`${hit.note.text}\n${hit.excerpt}`));
  const matched = wanted.filter((term) => actual.has(term)).length;
  return wanted.length === 0 || matched >= Math.min(2, wanted.length) || matched / wanted.length >= 0.5;
}

export function articleRecallQueries(source: SavedSource): string[] {
  const paper = source.articlePaper;
  const title = paper?.title ?? source.articleMetadata?.title ?? source.title;
  const detail = contentQuery(source);
  const queries = [...new Set([
    articleMemoryKey(source),
    title?.trim() || null,
    titleDetailQuery(source),
    paper?.doi ?? source.doi ?? null,
    detail,
    ...articleDetailQueries(source),
  ].filter((query): query is string => !!query))];
  return [articleMemoryKey(source), ...queries.filter((query) => query !== articleMemoryKey(source)).slice(0, 5)];
}

/** A plugin proposes the reading; the host decides when and where to commit it. */
export function articleMemoryCandidate(source: SavedSource, language?: ArticleLanguage): MemoryWrite {
  if (!source.articleUnderstanding || !["complete", "partial"].includes(source.articleUnderstanding.status)) {
    throw new Error("a structured article reading is required before it can be remembered");
  }
  return {
    key: articleMemoryKey(source),
    subject: source.articlePaper?.title ?? source.articleMetadata?.title ?? source.title ?? articleMemoryKey(source),
    text: articleMemoryText(source, language ?? source.articleUnderstanding.language),
    scope: "long",
    visibility: "project",
    area: source.articleUnderstanding.contentPrimary && !["paper", "review"].includes(source.articleUnderstanding.contentPrimary) ? "general" : "research",
    origin: "plugin",
    sourceRef: `library:${source.id}`,
    recall: true,
  };
}

export function saveArticleMemoryState(source: SavedSource, memory: ArticleMemoryStatus, language?: ArticleLanguage): ArticleMemoryStatus {
  const reading = source.articleUnderstanding;
  updateArticleSource(source.id, {
    articleMemory: memory,
    ...(reading ? {
      articleUnderstanding: {
        ...reading,
        briefText: renderArticleBrief({ ...source, articleMemory: memory }, language ?? reading.language),
        briefGeneratedAt: Date.now(),
      },
    } : {}),
  });
  return memory;
}

/** Verify a host-committed candidate by title, DOI, sample and conclusion recall. */
export function verifyArticleMemory(sourceId: string, language?: ArticleLanguage, expectedKey?: string): ArticleMemoryStatus {
  const source = db().savedSource(sourceId);
  if (!source) throw new Error("no such saved article");
  const key = expectedKey ?? articleMemoryKey(source);
  const queries = articleRecallQueries(source);
  const now = Date.now();
  try {
    updateArticleSource(sourceId, { articleMemory: { status: "saved", key, updatedAt: now, verifiedAt: null, queries, error: null } });
    if (!longNotes().some((note) => note.key === key && note.recall)) throw new Error("the host did not expose a recallable article note");
    const missed = queries.filter((query) => !articleTextRecall(source, query));
    if (missed.length) throw new Error(`the saved reading was not recalled by: ${missed.join(" · ")}`);
    return saveArticleMemoryState(source, { status: "verified", key, updatedAt: now, verifiedAt: Date.now(), queries, error: null }, language);
  } catch (err) {
    const error = (err as Error).message;
    const memory: ArticleMemoryStatus = { status: "failed", key, updatedAt: now, verifiedAt: null, queries, error };
    return saveArticleMemoryState(db().savedSource(sourceId) ?? source, memory, language);
  }
}

/** Compatibility wrapper: callers that still write directly do so through the host commit path. */
export function rememberArticle(sourceId: string, taskId: string, language?: ArticleLanguage): ArticleMemoryStatus {
  const { commitMemory } = require("./memory-commit") as typeof import("./memory-commit");
  const source = db().savedSource(sourceId);
  if (!source) throw new Error("no such saved article");
  const candidate = articleMemoryCandidate(source, language);
  const key = candidate.key;
  const queries = articleRecallQueries(source);
  const now = Date.now();
  try {
    updateArticleSource(sourceId, { articleMemory: { status: "pending", key, updatedAt: now, verifiedAt: null, queries, error: null } });
    const committed = commitMemory(taskId, [candidate], { device: "engine", scope: "full" }, { origin: "plugin", sourceRef: candidate.sourceRef, requireDone: false, approved: true });
    if (!committed.length) throw new Error("the host did not commit the article memory candidate");
    return verifyArticleMemory(sourceId, language, key);
  } catch (err) {
    const error = (err as Error).message;
    const memory: ArticleMemoryStatus = { status: "failed", key, updatedAt: now, verifiedAt: null, queries, error };
    return saveArticleMemoryState(db().savedSource(sourceId) ?? source, memory, language);
  }
}
