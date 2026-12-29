/**
 * Library answers: the total, the filtered count, and the list a follow-up may reopen.
 *
 * The three numbers are different and are never collapsed: the library total, the number matching a
 * filter, and the number actually shown. A zero-match answer still names the total and keeps the full
 * visible set in its snapshot, because "these 13" is the next thing a person says.
 */
import { rereadPriority } from "./reread";
import { db } from "../store";
import { libraryCard } from "../library-card";
import { personalScope } from "../recent-topic";
import type { Grant } from "../context/scope";
import type { SavedSource } from "../types";
import { articleSearchText } from "../article-brief";
import { sourceFields } from "./fields";
import { libraryView } from "../library";
import { containsTerm, expandTopic, matchCount, subjectMatchScore, type TopicExpansion } from "./topic";
import { sourceCatalog, sourceIdentity, sourceTitle } from "./identity";
import { rememberSnapshot } from "./store";
import type { AnswerItem, AnswerRead, AnswerSourceStatus, SnapshotItem } from "./types";

export interface LibraryReadOptions {
  reread?: boolean;
  now?: number;
  limit?: number;
  language?: "zh" | "en";
  memoryEpoch?: string | null;
}

function rootOf(source: SavedSource): string | null {
  if (source.rootId) {
    const root = db().task(source.rootId);
    return root ? root.rootId || root.id : source.rootId;
  }
  return source.taskId ? db().task(source.taskId)?.rootId ?? null : null;
}

export function visible(source: SavedSource, grant: Grant): boolean {
  if (!grant.knowledge || !grant.caps.retrieve || !grant.caps.read) return false;
  if (source.articleMemory?.status === "disabled") return false;
  if (grant.scopes.includes(personalScope(grant.userId))) return true;
  const root = rootOf(source);
  if (!root) return false;
  return grant.scopes.includes(`conv:${root}`);
}

function searchable(source: SavedSource): string {
  return [
    source.id,
    source.title ?? "",
    source.url,
    source.note,
    source.tags.join(" "),
    ...(libraryCard(source).topics),
    libraryCard(source).summary,
    source.origin,
    source.originDetail ?? "",
    source.status,
    ...(source.authors ?? []),
    source.venue ?? "",
    source.doi ?? "",
    source.year == null ? "" : String(source.year),
    source.articlePaper?.title ?? "",
    source.articlePaper?.venue ?? "",
    ...(source.articleUnderstanding?.keywords ?? []),
    ...(source.articleEvidence ?? []).map((evidence) => evidence.text),
    articleSearchText(source),
  ].join("\n");
}

/** Content labels that are not original research: reviews, news, commentary and practical guides. */
const NOT_ORIGINAL_RESEARCH = new Set(["review", "resources", "tutorial", "notice", "news", "lifestyle", "travel", "opinion", "general"]);

/** A link to a commentary does not establish that the primary paper was saved. */
export function originalResearch(source: SavedSource): boolean {
  const primary = source.articleUnderstanding?.contentPrimary;
  if (primary && NOT_ORIGINAL_RESEARCH.has(primary)) return false;
  if (/mp\.weixin\.qq\.com|xiaohongshu\.com|xhslink\.com/iu.test(source.url)) return false;
  return primary === "paper" || Boolean(source.doi || source.articlePaper?.doi || source.articlePaper?.pmid || source.articlePaper?.arxiv);
}

function matches(source: SavedSource, expansion: TopicExpansion): boolean {
  if (expansion.originalOnly && !originalResearch(source)) return false;
  if (!expansion.all.length) return true;
  const text = searchable(source);
  // Every word the person used has to occur, and a complete form of the same concept in either
  // language can stand in for the subject (精神科 ↔ psychiatry). A fragment (精神, 疾病, genome)
  // never qualifies on its own, so an adjacent subject does not match.
  const original = expansion.terms.filter((term) => term.length >= 2);
  if (original.length && original.every((term) => containsTerm(text, term))) return true;
  if (expansion.phrases.length) return expansion.phrases.some((term) => containsTerm(text, term));
  if (original.length) return false;
  return expansion.all.some((term) => containsTerm(text, term));
}

function score(source: SavedSource, expansion: TopicExpansion): number {
  const title = sourceTitle(source);
  if (expansion.phrases.length) {
    return subjectMatchScore(title, expansion) * 3 + subjectMatchScore(searchable(source), expansion);
  }
  return matchCount(title, expansion.all) * 3 + matchCount(searchable(source), expansion.all);
}

/** The item shape stored in a library snapshot; its version is the row's update time. */
export function librarySnapshotItem(source: SavedSource, index: number): SnapshotItem {
  const identity = sourceIdentity(source);
  const { venue, year } = sourceCatalog(source);
  const value: AnswerItem = {
    key: identity.verified ? `${identity.kind}:${identity.value.toLowerCase()}` : `source:${source.id}`,
    title: sourceTitle(source),
    aliases: [
      ...(source.articleUnderstanding?.keywords ?? []),
      ...(source.authors ?? []),
      source.venue ?? "",
    ].filter((entry) => entry.trim().length >= 2),
    venue,
    year,
    identity,
    relevance: "direct",
    relevanceBasis: ["saved in the Library"],
    activities: [{
      kind: "saved",
      actor: "user",
      at: source.updatedAt || source.createdAt,
      evidenceId: `source:${source.id}`,
      sourceId: source.id,
      url: source.url,
      coverage: "metadata",
      quote: source.note || undefined,
    }],
    state: source.status === "blocked" || source.status === "failed" || source.status === "unreadable" ? "partial" : "current",
    recommendationOnly: false,
  };
  value.fields = sourceFields(value, source, "", "zh");
  return {
    order: index,
    key: value.key,
    title: value.title,
    aliases: value.aliases,
    venue: value.venue,
    year: value.year,
    identity: value.identity,
    relevance: value.relevance,
    state: value.state,
    activities: value.activities,
    scope: rootOf(source) ? `conv:${rootOf(source)}` : personalScope(""),
    version: String(source.updatedAt || source.createdAt),
    objectKind: "library",
    ...(value.fields ? { fields: value.fields } : {}),
  };
}

function toItem(row: SnapshotItem): AnswerItem {
  return {
    key: row.key,
    title: row.title,
    aliases: row.aliases,
    venue: row.venue,
    year: row.year,
    identity: row.identity,
    relevance: row.relevance,
    relevanceBasis: ["saved in the Library"],
    activities: row.activities,
    state: row.state,
    recommendationOnly: false,
    ...(row.fields ? { fields: row.fields } : {}),
  };
}

/**
 * Read a library view. `query === ""` is the inventory; any other value is an exact-ish filter.
 *
 * `matched` counts only authorized rows. `all` is the whole authorized inventory in the same snapshot
 * so "the 13" can be reopened without a fresh, differently filtered query.
 */
export function readLibrary(query: string, grant: Grant, options: LibraryReadOptions = {}): AnswerRead {
  const now = options.now ?? Date.now();
  const language = options.language ?? (/[\u3400-\u9fff]/u.test(query) ? "zh" : "en");
  // Read the whole library once and apply the grant before any filter. `libraryView(query)` would
  // decide visibility after filtering, which is exactly the order this file's rules forbid.
  const allVisible = libraryView("").items.filter((source) => visible(source, grant));
  if (!query.trim()) allVisible.sort((a, b) => b.createdAt - a.createdAt);
  const expansion = expandTopic(query);
  const filtered = query.trim()
    ? allVisible.map(source => ({ source, score: score(source, expansion) }))
      .filter(({source, score}) => matches(source, expansion) && score > 0)
      .sort((a,b) => b.score - a.score || b.source.updatedAt - a.source.updatedAt)
    : allVisible.map((source, index) => ({ source, score: index }));
  const matchedSources = filtered.map(({ source }) => source);
  if (options.reread) {
    const ranked = matchedSources.filter(source => rereadPriority(source) > 0)
      .sort((a, b) => rereadPriority(b) - rereadPriority(a));
    matchedSources.splice(0, matchedSources.length, ...ranked);
  }
  const display = matchedSources.slice(0, Math.max(1, options.limit ?? 12));
  const personal = grant.scopes.includes(personalScope(grant.userId));
  const allItems = allVisible.map((source, index) => ({
    ...librarySnapshotItem(source, index),
    scope: personal ? personalScope(grant.userId) : rootOf(source) ? `conv:${rootOf(source)}` : personalScope(grant.userId),
  }));
  const displayItems = display.map((source) => allItems.find((item) => item.activities.some((activity) => activity.sourceId === source.id))).filter((item): item is SnapshotItem => !!item);
  // Keep the display order from the ranking, not from the inventory order; the remaining authorized
  // rows follow it so "this 13" still lists the whole view.
  displayItems.sort((a, b) => display.findIndex((source) => source.id === a.activities.find((activity) => activity.sourceId)?.sourceId) - display.findIndex((source) => source.id === b.activities.find((activity) => activity.sourceId)?.sourceId));
  const shown = new Set(displayItems);
  const rank = new Map(matchedSources.map((source, order) => [source.id, order]));
  const rankOf = (item: SnapshotItem) => rank.get(item.activities[0]?.sourceId ?? "") ?? Infinity;
  const orderedItems = [...displayItems, ...allItems.filter(item => !shown.has(item)).sort((a, b) => rankOf(a) - rankOf(b))];
  const sourceStatus: AnswerSourceStatus[] = [{
    source: "library",
    status: "complete",
    count: allVisible.length,
  }];
  const snapshot = rememberSnapshot({
    intent: query.trim() || options.reread ? "library-count" : "library-list",
    language,
    filter: query,
    ordering: options.reread ? "notes, findings, evidence" : query.trim() ? "match score, then updated" : "saved",
    grant,
    memoryEpoch: options.memoryEpoch ?? "",
    total: allVisible.length,
    matched: matchedSources.length,
    unit: "source",
    items: orderedItems,
    sourceStatus,
    now,
  });
  return {
    items: displayItems.map(toItem),
    recommendations: [],
    total: allVisible.length,
    matched: matchedSources.length,
    unit: "source",
    sourceStatus,
    snapshot,
    all: orderedItems,
  };
}

/** The items shown by "these N are what?" — the same snapshot, never a new ranking. */
export function listSnapshotItems(snapshotItems: readonly SnapshotItem[], limit = 20): SnapshotItem[] {
  // The array is already in the order the answer used: displayed matches first, then the rest of
  // the same authorized view. Re-sorting by the original inventory number would undo that.
  return snapshotItems.slice(0, limit);
}

/** The source id a library snapshot item points at, for a version recheck. */
export function snapshotSourceId(item: SnapshotItem): string | null {
  return item.activities.find((activity) => activity.sourceId)?.sourceId ?? null;
}

/** A saved source re-read under today's authorization and version. */
export function readSnapshotSource(item: SnapshotItem, grant: Grant): { source: SavedSource | null; reason: string | null } {
  const id = snapshotSourceId(item);
  if (!id) return { source: null, reason: "not-a-saved-source" };
  const source = db().savedSource(id);
  if (!source) return { source: null, reason: "removed" };
  if (!visible(source, grant)) return { source: null, reason: "revoked" };
  if (String(source.updatedAt || source.createdAt) !== item.version) return { source, reason: "version-changed" };
  return { source, reason: null };
}
