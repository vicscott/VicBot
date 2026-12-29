/**
 * The person's reading history, assembled from both halves of the record.
 *
 * A forwarded WeChat post and the paper it talks about are different objects. The person's activity
 * and the bot's activity are different events. Recommendations are not reading. This reader keeps
 * those distinctions before it ranks anything: an answer that says "you read this" because a worker
 * fetched the page is the one mistake this file exists to prevent.
 *
 * A conversation can contain several papers in sequence. A row is therefore bound to the source it
 * was written about, not to whatever the task's `articleSourceId` points at today: an explicit binding
 * written with the row wins, otherwise the row's own title/identifier is matched, and only old rows
 * with no stronger evidence fall back to the source that already existed when the row was written.
 *
 * It reads only what the grant already allows. A candidate is filtered by scope before it is scored,
 * and a source that cannot be read is reported as a source gap, never as an absence of history.
 *
 * Evidence is kept by kind: a confirmed reading is not a save, a discussion, a recommendation or a
 * VicBot read. Copies of one study across sources are grouped, and matching uses substantive text
 * (title, abstract, stored excerpts) rather than a note, a tag, a URL or one incidental word.
 */
import { db } from "../store";
import { personalScope } from "../recent-topic";
import type { Grant } from "../context/scope";
import type { ArticleEvidence, SavedSource, ThreadRow, Task } from "../types";
import { sourcePoints } from "../source-points";
import { retrieve } from "../knowledge/retrieve";
import { cleanKnowledgeText } from "../knowledge/text";
import { abstractRow, articleMessage, articleAbstract, articleTasks } from "../knowledge/article-index";
import {
  associateLocalEvidence,
  sourceAbstractText,
  sourceSearchCorpus,
  sourceVisibleByGrant,
  taskVisibleByGrant,
  type ResearchSourceActivity,
} from "../knowledge/source-service";
import {
  clausesOf,
  excludedBy,
  expandTopic,
  matchedClauseCount,
  matchesClauses,
  matchCount,
  normalizeTitle,
  type LexicalCombine,
} from "./topic";
import { libraryCardKind } from "../library-card";
import { originalResearch } from "./library";
import {
  identityKey,
  identitiesInText,
  sourceAliases,
  sourceCatalog,
  sourceIdentities,
  sourceIdentity,
  sourceTitle,
  sourceTitles,
  rowIdentity,
} from "./identity";
import { rememberSnapshot } from "./store";
import { recommendationItems } from "./recommendations";
import { messageFields, mergeFields, sourceFields } from "./fields";
import { paperAttribution } from "../paper-attribution";
import { isWechatArticleUrl } from "../wechat-identity";
import type {
  AnswerHistoryEvidence,
  AnswerItem,
  AnswerOriginalPaper,
  AnswerRead,
  AnswerSourceStatus,
  AnswerSnapshot,
  ReadingActivity,
  ReadingActivityKind,
  ReadingActivityRole,
  SnapshotItem,
} from "./types";
import type { AnswerLanguage } from "./types";

/**
 * Evidence normalizers, not request classifiers.
 *
 * The semantic decision owns what the person is asking. These expressions only label a stored row
 * that records an act ("I read this", "I saved this") so the answer can keep the person's reading,
 * saving, forwarding and discussion in separate evidence fields. They never choose a route.
 */
const REVIEW_TITLE = /(?:\breview\b|\bmeta-analysis\b|\bperspective\b|\bcommentary\b|综述|回顾|述评|评论|观点|导读)/iu;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`）】]+/giu;
const PAPER_SECTION = /^(?:paper(?::|$)|abstract|summary|introduction|background|methods?|materials and methods|study design|participants?|results?|findings?|discussion|conclusions?|limitations?|data availability|code availability|references?|supplementary|摘要|引言|背景|方法|材料与方法|研究设计|参与者|结果|发现|讨论|结论|局限|数据可用性|参考文献)/iu;

export interface ReadingHistoryOptions {
  /** Only explicit authorized classifications of person rows may confirm an activity. */
  activities?: ReadonlyMap<number, "confirmed-read" | "saved" | "forwarded" | "discussed">;
  now?: number;
  /** The channel's own visibility rule, applied after the grant, never instead of it. */
  allowTask?: (task: Task | null) => boolean;
  language?: AnswerLanguage;
  memoryEpoch?: string | null;
  /** Sources the caller already probed. A missing graph or semantic index is a gap, not a zero. */
  sourceStatus?: AnswerSourceStatus[];
  limit?: number;
  /** The caller asked only for the previous recommendations, so no subject filter applies. */
  recommendationsFirst?: boolean;
}

/**
 * The structured history filter.
 *
 * A trusted caller supplies the concepts. Each include clause is one concept with the spellings
 * the caller chose; an exclusion always wins. `kind` is the caller's filter, never inferred from
 * the question's wording. A full `PersonalQuery` from the semantic service is structurally
 * assignable to this shape.
 */
export interface PersonalHistoryFilter {
  include: string[][];
  exclude?: string[][];
  combine?: LexicalCombine;
  kind?: "any" | "paper" | "original" | "review" | "tutorial";
}

interface TopicMatcher {
  /** True when the caller supplied clauses; false when the query itself was the literal subject. */
  structured: boolean;
  include: string[][];
  exclude: string[][];
  combine: LexicalCombine;
  literalTerms: string[];
  originalOnly: boolean;
  kind: NonNullable<PersonalHistoryFilter["kind"]>;
}

function matcherOf(query: string, filter: PersonalHistoryFilter | undefined): TopicMatcher {
  if (filter) {
    const include = clausesOf(filter.include);
    return {
      structured: true,
      include,
      exclude: clausesOf(filter.exclude),
      combine: filter.combine ?? "any",
      literalTerms: [],
      originalOnly: filter.kind === "original",
      kind: filter.kind ?? "any",
    };
  }
  const expansion = expandTopic(query);
  return {
    structured: false,
    include: [],
    exclude: [],
    combine: "any",
    literalTerms: expansion.all,
    originalOnly: false,
    kind: "any",
  };
}

/** Zero means "not stated"; a structured clause counts as a complete concept, not a fragment. */
function topicScore(text: string, matcher: TopicMatcher): number {
  if (!text) return 0;
  if (matcher.structured) return matchedClauseCount(text, matcher.include) * 4;
  return matchCount(text, matcher.literalTerms);
}

function hasAskedSubject(text: string, matcher: TopicMatcher): boolean {
  return matcher.structured ? matchesClauses(text, matcher.include, matcher.combine) : true;
}

function isExcludedTopic(text: string, matcher: TopicMatcher): boolean {
  return excludedBy(text, matcher.exclude);
}

function sourceKindFlags(source: SavedSource): { paper: boolean; original: boolean; review: boolean; tutorial: boolean } {
  let primary: string | null = null;
  try {
    primary = libraryCardKind(source);
  } catch {
    primary = null;
  }
  let strictOriginal = false;
  try {
    strictOriginal = originalResearch(source);
  } catch {
    strictOriginal = false;
  }
  const paper = sourceRole(source) === "paper" || Boolean(source.articlePaper) ||
    source.articleUnderstanding?.contentPrimary === "paper" || primary === "paper" || strictOriginal;
  return {
    paper,
    original: strictOriginal && primary !== "review" && primary !== "tutorial",
    review: primary === "review",
    tutorial: primary === "tutorial",
  };
}

function passesKind(
  matcher: TopicMatcher,
  source: SavedSource | null,
  identity: AnswerItem["identity"],
): boolean {
  if (matcher.kind === "any") return true;
  const flags = source
    ? sourceKindFlags(source)
    : (() => {
        const bibliographic = identity.verified && (identity.kind === "doi" || identity.kind === "pmid" || identity.kind === "arxiv");
        return { paper: bibliographic, original: bibliographic, review: false, tutorial: false };
      })();
  return flags[matcher.kind];
}

type SourceVia = "binding" | "identity" | "title" | "time";

interface SourceMatch {
  source: SavedSource | null;
  via: SourceVia | null;
  /** True when the row itself named the source; a time fallback is not a reading event by itself. */
  explicit: boolean;
  /** A binding existed but its task or source is no longer allowed, so the row must be dropped. */
  dropped: boolean;
}

interface SourceIndex {
  byId: Map<string, SavedSource>;
  byTask: Map<string, SavedSource[]>;
  byRoot: Map<string, SavedSource[]>;
  byIdentity: Map<string, SavedSource[]>;
  /** Sources the grant excluded, kept only so a message naming one can be dropped, never rendered. */
  hiddenByIdentity: Map<string, SavedSource[]>;
  hiddenTitles: { source: SavedSource; key: string }[];
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

function taskRoot(task: Task | null): string | null {
  return task ? task.rootId || task.id : null;
}

/** A task is readable when its conversation (or project) is in the grant. */
export function taskVisible(task: Task | null, grant: Grant, allowTask?: (task: Task | null) => boolean): boolean {
  return taskVisibleByGrant(task, grant, allowTask);
}

/** The Evidence Service makes this decision once for history, retrieval and the new read API. */
export function sourceVisible(source: SavedSource, grant: Grant, allowTask?: (task: Task | null) => boolean): boolean {
  return sourceVisibleByGrant(source, grant, allowTask);
}

const METHOD_SECTION = /(?:methods?|materials and methods|experimental|protocol|方法|材料与方法|实验)/iu;

/** The abstract is supplied by the knowledge layer, which rechecks the source's task and status. */
function abstractOf(source: SavedSource, grant: Grant, allowTask?: (task: Task | null) => boolean): string {
  try {
    // A PubMed abstract can arrive in a different task and on a different day. Read it by its
    // article_message binding first, then fall back to the older preview-bound resolver.
    const bound = sourceAbstractText(source, (task) => taskVisible(task, grant, allowTask)).trim();
    if (bound) return bound;
  } catch {}
  try {
    return articleAbstract(source, allowTask)?.trim() ?? "";
  } catch {
    return "";
  }
}

function abstractReader(grant: Grant, allowTask?: (task: Task | null) => boolean): (source: SavedSource) => string {
  const cache = new Map<string, string>();
  return (source) => {
    const cached = cache.get(source.id);
    if (cached !== undefined) return cached;
    const value = abstractOf(source, grant, allowTask);
    cache.set(source.id, value);
    return value;
  };
}

function materialReader(): (source: SavedSource) => string {
  const cache = new Map<string, string>();
  return (source) => {
    const cached = cache.get(source.id);
    if (cached !== undefined) return cached;
    let value = "";
    try {
      const corpus = sourceSearchCorpus(source).body;
      // The Evidence Service's corpus carries the person's note beside the source materials. A note
      // is metadata, not text the paper states, so it is removed before topic matching.
      const note = source.note.replace(/\s+/gu, " ").trim();
      if (!note) value = corpus;
      else {
        const escaped = note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/gu, "\\s+");
        try { value = corpus.replace(new RegExp(escaped, "giu"), "\n"); }
        catch { value = corpus.split(source.note.trim()).join("\n"); }
      }
    } catch {}
    cache.set(source.id, value);
    return value;
  };
}

interface SourceText {
  /** The title shown in the answer. */
  title: string;
  /** Every title the source states, so a match in an alternate title is still a title match. */
  titleText: string;
  /** Substantive text that may name the subject: title, abstract, stored excerpts, keywords. */
  body: string;
  /** The original paper's title when the record carries one, never a shared article's title. */
  paperTitleText: string;
  /** Paper-only text: original title, abstract and excerpts from a non-WeChat paper URL. */
  paperBody: string;
  /** Procedure-only text, used to tell a method application from the paper's topic. */
  method: string;
}

/** True only for an excerpt that came from the paper, not from the shared commentary page. */
function isPaperEvidence(source: SavedSource, item: ArticleEvidence): boolean {
  const url = item.sourceUrl?.trim() ?? "";
  if (!/^https?:\/\//iu.test(url) || isWechatArticleUrl(url)) return false;
  const section = (item.section ?? "").trim();
  if (PAPER_SECTION.test(section)) return true;
  return !!source.articlePaper && /^(?:body|content|fulltext|full-text|text)?$/iu.test(section);
}

/** Every stored excerpt that belongs to the paper itself. */
function paperEvidence(source: SavedSource): ArticleEvidence[] {
  const evidence = source.articleEvidence ?? [];
  const ids = new Set<string>();
  const reading = source.articleUnderstanding;
  if (reading) {
    try {
      const attribution = paperAttribution(reading, evidence);
      for (const id of attribution.paper.evidenceIds) ids.add(id);
    } catch {}
  }
  for (const item of evidence) if (isPaperEvidence(source, item)) ids.add(item.id);
  return evidence.filter((item) => ids.has(item.id));
}

/** What the saved object itself is: a paper record, a shared commentary, or neither. */
export function sourceRole(source: SavedSource): ReadingActivityRole {
  if (/xiaohongshu\.com|xhslink\.com/iu.test(source.url) || source.articleMetadata || isWechatArticleUrl(source.url) || (source.articleUrl ? isWechatArticleUrl(source.articleUrl) : false)) return "commentary";
  if (source.articlePaper || paperEvidence(source).length || (source.articleContentPath && !isWechatArticleUrl(source.url))) return "paper";
  if (sourceIdentities(source).some((identity) => identity.kind === "doi" || identity.kind === "pmid" || identity.kind === "arxiv")) return "paper";
  return "unknown";
}

function roleForMaterial(material: string | undefined, source: SavedSource): ReadingActivityRole {
  switch (material) {
    case "author-abstract": return "abstract";
    case "quick-view": return "preview";
    case "paper-fulltext": return "paper";
    case "wechat-body": return "commentary";
    case "source-body": return "commentary";
    case "understanding": return paperEvidence(source).length ? "paper" : sourceRole(source);
    default: return sourceRole(source);
  }
}

/**
 * The substantive text of a saved source. The person's note, tags, URL, venue and identifier are
 * metadata: they may describe why a row was kept, but they do not make its paper about a subject.
 * Excluding them is what stops a saved paper with a matching tag from becoming a false reading hit.
 */
function sourceText(source: SavedSource, abstract: string, material = ""): SourceText {
  const titles = sourceTitles(source);
  const title = sourceTitle(source);
  const titleText = titles.length ? titles.join("\n") : "";
  const reading = source.articleUnderstanding;
  const evidence = source.articleEvidence ?? [];
  const methodEvidence = evidence.filter((item) => METHOD_SECTION.test(item.section)).map((item) => item.text);
  const topicEvidence = evidence.filter((item) => !METHOD_SECTION.test(item.section)).map((item) => item.text);
  const methodClaims = (reading?.methods ?? []).map((claim) => claim.text);
  const paperExcerpts = paperEvidence(source).map((item) => item.text);
  const role = sourceRole(source);
  // The material body comes from the Evidence Service, so a subject stated only in the stored
  // content artifact (or in a differently broken line) is still visible to the history matcher.
  const body = [...new Set([
    titleText,
    material,
    ...topicEvidence,
    ...(reading?.keywords ?? []),
    reading?.summary, reading?.researchQuestion,
    ...(reading?.findings ?? []).map(f => f.text),
    ...(reading?.conclusions ?? []).map(f => f.text),
    ...(source.libraryCardOverride?.topics ?? []),
    abstract,
  ].filter(Boolean))].join("\n");
  const paperTitleText = source.articlePaper?.title?.trim() || (role !== "commentary" ? titleText : "");
  const paperBody = [...new Set([
    paperTitleText,
    ...paperExcerpts,
    abstract,
    role === "paper" ? material : "",
  ].filter(Boolean))].join("\n");
  return {
    title,
    titleText,
    body,
    paperTitleText,
    paperBody,
    method: [...methodEvidence, ...methodClaims].join("\n"),
  };
}

/** How much of the source the cited activity actually covers, counting paper text only. */
function sourceCoverage(source: SavedSource): ReadingActivity["coverage"] {
  const paper = paperEvidence(source);
  const status = source.articleUnderstanding?.status;
  const abstractOnly = paper.length > 0 && paper.every((item) => /abstract|summary|摘要|概要/iu.test((item.section ?? "").trim()));
  if (paper.length) {
    if (abstractOnly) return "abstract";
    if (status === "complete" && paper.length >= 3) return "full";
    return "excerpt";
  }
  const evidence = source.articleEvidence ?? [];
  if (evidence.length && evidence.every((item) => /abstract|summary|摘要|概要/iu.test((item.section ?? "").trim()))) return "abstract";
  if (evidence.length) return "excerpt";
  if (status === "complete" || status === "partial") return "metadata";
  return source.articlePaper || source.articleMetadata ? "metadata" : "unknown";
}

function sourceActivities(source: SavedSource): ReadingActivity[] {
  const at = source.updatedAt || source.createdAt;
  const role = sourceRole(source);
  const activities: ReadingActivity[] = [
    {
      kind: "saved",
      actor: source.origin === "manual" ? "user" : "vicbot",
      at,
      evidenceId: `source:${source.id}`,
      sourceId: source.id,
      url: source.url,
      coverage: "metadata",
      role,
      quoted: !!source.note,
      quote: source.note || undefined,
    },
  ];
  // A saved source is a person's own choice and remains one event. The bot's reading is separate.
  const reading = source.articleUnderstanding;
  const evidence = source.articleEvidence ?? [];
  const paper = paperEvidence(source);
  if (reading && reading.status !== "pending" && reading.status !== "unavailable") {
    const first = paper[0] ?? evidence[0];
    const coverage = sourceCoverage(source);
    activities.push({
      kind: "bot-read",
      actor: "vicbot",
      at: reading.generatedAt ?? at,
      evidenceId: `source:${source.id}:understanding`,
      sourceId: source.id,
      url: source.url,
      coverage,
      role: paper.length ? "paper" : role,
      quoted: !!first,
      quote: first ? clip(first.text, 180) : undefined,
      ...(first?.section?.startsWith("paper:page:") ? { page: Number(first.section.split(":").pop()) || undefined } : {}),
    });
  } else if (evidence.length) {
    // The page was fetched for a preview, but no paper reading was requested. The coverage is an
    // excerpt, not the full text, and the activity belongs to VicBot rather than the person.
    const first = paper[0] ?? evidence[0]!;
    const coverage = sourceCoverage(source);
    activities.push({
      kind: "bot-read",
      actor: "vicbot",
      at: source.createdAt,
      evidenceId: `source:${source.id}:preview`,
      sourceId: source.id,
      url: source.url,
      coverage: coverage === "metadata" || coverage === "unknown" ? "excerpt" : coverage,
      role: paper.length ? "paper" : role,
      quoted: true,
      quote: clip(first.text, 180),
    });
  }
  return activities;
}

/** Whether a source holds anything a report could actually have read. */
function hasReadingBasis(source: SavedSource): boolean {
  const understanding = source.articleUnderstanding?.status;
  return !!source.articleEvidence?.length ||
    !!source.articlePaper ||
    !!source.articleMetadata ||
    (!!understanding && understanding !== "pending" && understanding !== "unavailable");
}

function sourceIndex(sources: readonly SavedSource[], hidden: readonly SavedSource[] = []): SourceIndex {
  const byId = new Map<string, SavedSource>();
  const byTask = new Map<string, SavedSource[]>();
  const byRoot = new Map<string, SavedSource[]>();
  const byIdentity = new Map<string, SavedSource[]>();
  const hiddenByIdentity = new Map<string, SavedSource[]>();
  const hiddenTitles: { source: SavedSource; key: string }[] = [];
  const add = (map: Map<string, SavedSource[]>, key: string, source: SavedSource) => {
    const list = map.get(key) ?? [];
    if (!list.some((item) => item.id === source.id)) list.push(source);
    map.set(key, list);
  };
  for (const source of sources) {
    byId.set(source.id, source);
    if (source.taskId) add(byTask, source.taskId, source);
    if (source.rootId) add(byRoot, source.rootId, source);
    for (const identity of sourceIdentities(source)) add(byIdentity, `${identity.kind}:${identity.value.toLowerCase()}`, source);
  }
  for (const source of hidden) {
    for (const identity of sourceIdentities(source)) add(hiddenByIdentity, `${identity.kind}:${identity.value.toLowerCase()}`, source);
    for (const title of sourceTitles(source)) {
      const key = normalizeTitle(title);
      if (key.length >= 6) hiddenTitles.push({ source, key });
    }
  }
  return { byId, byTask, byRoot, byIdentity, hiddenByIdentity, hiddenTitles };
}

function newestFirst(sources: readonly SavedSource[]): SavedSource[] {
  return [...sources].sort((a, b) => b.createdAt - a.createdAt);
}

function tiedSources(index: SourceIndex, task: Task | null): SavedSource[] {
  if (!task) return [];
  const seen = new Set<string>();
  const tied: SavedSource[] = [];
  const add = (source: SavedSource | undefined) => {
    if (!source || seen.has(source.id)) return;
    seen.add(source.id);
    tied.push(source);
  };
  for (const source of index.byTask.get(task.id) ?? []) add(source);
  const root = taskRoot(task);
  if (root) for (const source of index.byRoot.get(root) ?? []) add(source);
  add(task.meta.articleSourceId ? index.byId.get(task.meta.articleSourceId) : undefined);
  return tied.sort((a, b) => a.createdAt - b.createdAt);
}

/** The source a row names, either by identifier or by a title that occurs in the row. */
function contentSource(text: string, tied: readonly SavedSource[], index: SourceIndex): { source: SavedSource; via: "identity" | "title" } | null {
  for (const identity of identitiesInText(text)) {
    const matches = index.byIdentity.get(`${identity.kind}:${identity.value.toLowerCase()}`);
    const source = matches ? newestFirst(matches)[0] : undefined;
    if (source) return { source, via: "identity" };
  }
  const normalized = normalizeTitle(text);
  let best: SavedSource | null = null;
  let bestLength = 0;
  for (const source of tied) {
    for (const title of sourceTitles(source)) {
      const key = normalizeTitle(title);
      if (key.length < 6 || !normalized.includes(key)) continue;
      if (key.length > bestLength) {
        best = source;
        bestLength = key.length;
      }
    }
  }
  return best ? { source: best, via: "title" } : null;
}

/** Names a source the grant excluded, so the row must not fall through to a different article. */
function hiddenSource(text: string, task: Task | null, index: SourceIndex): boolean {
  for (const identity of identitiesInText(text)) {
    if (index.hiddenByIdentity.has(`${identity.kind}:${identity.value.toLowerCase()}`)) return true;
  }
  if (!task) return false;
  const normalized = normalizeTitle(text);
  return index.hiddenTitles.some(({ source, key }) =>
    (source.taskId === task.id || (!!task.rootId && source.rootId === task.rootId)) && normalized.includes(key));
}

function resolveSource(
  row: ThreadRow,
  task: Task | null,
  index: SourceIndex,
  tied: readonly SavedSource[],
): SourceMatch {
  const binding = db().articleBinding(row.id);
  if (binding) {
    if (!task || binding.taskId !== task.id) return { source: null, via: "binding", explicit: true, dropped: true };
    const source = index.byId.get(binding.sourceId) ?? null;
    return { source, via: "binding", explicit: true, dropped: !source };
  }
  const body = row.author === "host" ? row.text.replace(/^Done:\s*#\S+[^\n]*\n/iu, "") : row.text;
  const text = [body, row.quote?.text ?? ""].join("\n");
  const named = contentSource(text, tied, index);
  if (named) return { source: named.source, via: named.via, explicit: true, dropped: false };
  if (hiddenSource(text, task, index)) return { source: null, via: null, explicit: true, dropped: true };
  // Without a row binding, an identity or a title that names a stored source, the row is not
  // evidence about that source. A chronological guess would attach an unrelated paper.
  return { source: null, via: null, explicit: false, dropped: false };
}

/** A shared article can have a question in its abstract. Only its heading names it. */
function messageTitle(row: ThreadRow, task: Task | null): string {
  const [first = "", ...rest] = row.text.trim().split(/\r?\n/);
  const heading = first.replace(/^Done:\s*#\S+\s+/iu, "").replace(/^#+\s*/, "").replace(URL_IN_TEXT, "").trim();
  const title = heading.replace(/[（(]含代码[）)]$/u, "").trim();
  if (row.author === "host") {
    // A completion prefix can repeat an old task title. Require an independent heading in the report.
    const lead = normalizeTitle(rest.find(line => line.trim()) ?? "");
    if (/^Done:/iu.test(first) && title.length >= 8 && lead.includes(normalizeTitle(title).slice(0, 10))) return title;
    if (/^这篇综述/u.test(heading) && task && REVIEW_TITLE.test(task.title) && task.title.trim() !== row.text.trim()) return task.title;
    return "";
  }
  const quoted = /《([^》]{4,180})》/u.exec(title)?.[1];
  if (quoted) return quoted;
  // A person row is an article statement only when it names an identity (a URL or DOI), quotes a
  // title, or repeats the conversation's own title alongside its content. A row that is only the
  // conversation title is the message that started the conversation, not a reading of an article.
  const known = task?.title.trim() ?? "";
  if (known.length >= 4 && title.includes(known)) {
    return row.text.trim() === known ? "" : known;
  }
  if (identitiesInText(row.text).length) return title;
  return "";
}

function messageActivities(row: ThreadRow, source: SavedSource | null, task: Task | null, kind: ReadingActivityKind): ReadingActivity[] {
  const at = row.ts;
  // A PubMed abstract and a quick view are both bot output, but they are not a paper read. The
  // prefix is the durable marker the reading flow writes, so the coverage can say abstract or
  // excerpt even before the Evidence Service association is merged.
  const abstractRow = row.text.startsWith("论文原文摘要 · ");
  const quickView = row.text.startsWith("公众号速览");
  const abstractText = abstractRow
    ? row.text.replace(/\r\n?/g, "\n").split("\n").slice(1)
        .map((line) => line.trim())
        .filter((line) => line && !/^https?:\/\//i.test(line) && !/^#\S+\b/u.test(line))
        .join(" ")
    : "";
  const quote = abstractRow ? abstractText : quickView ? row.text : kind === "bot-read" && source ? sourcePoints(source, "", 1)[0] ?? row.text : row.text;
  const coverage: ReadingActivity["coverage"] = abstractRow ? "abstract"
    : quickView ? "excerpt"
      : kind === "bot-read" && source ? sourceCoverage(source)
        : kind === "confirmed-read" ? "unknown"
          : "metadata";
  const role: ReadingActivityRole = abstractRow ? "abstract"
    : quickView ? "preview"
      : source ? sourceRole(source) : "message";
  return [{
    kind,
    actor: row.author === "person" ? "user" : "vicbot",
    at,
    evidenceId: `message:${row.id}`,
    taskId: task?.id,
    row: row.id,
    ...(source ? { sourceId: source.id, url: source.url } : {}),
    coverage,
    role,
    quoted: !quickView,
    quote: clip(quote, kind === "bot-read" ? 180 : 260),
  }];
}

function relevanceOf(title: string, body: string, matcher: TopicMatcher, method = ""): { relevance: AnswerItem["relevance"]; basis: string[] } {
  const titleHits = topicScore(title, matcher);
  const bodyHits = topicScore(body, matcher);
  if (REVIEW_TITLE.test(title)) return { relevance: "background", basis: ["title marks a review or commentary"] };
  if (titleHits > 0) return { relevance: "direct", basis: [`title shares ${titleHits} matching unit(s)`] };
  // A structured concept that only occurs in a procedure is an application of the method, not the
  // paper's topic. A literal subject keeps its previous treatment.
  if (matcher.structured && method) {
    const methodHits = topicScore(method, matcher);
    if (methodHits > 0 && bodyHits - methodHits <= 0) {
      return { relevance: "background", basis: ["the subject appears only in a method or procedure"] };
    }
  }
  if (bodyHits >= 2) return { relevance: "indirect", basis: [`record shares ${bodyHits} matching unit(s)`] };
  return { relevance: "indirect", basis: bodyHits ? [`record shares ${bodyHits} matching unit(s)`] : [] };
}

function mergeActivities(into: AnswerItem, activities: readonly ReadingActivity[]): void {
  const seen = new Set(into.activities.map((activity) => `${activity.kind}:${activity.evidenceId}`));
  for (const activity of activities) {
    const key = `${activity.kind}:${activity.evidenceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    into.activities.push(activity);
  }
  into.activities.sort((a, b) => a.at - b.at || a.evidenceId.localeCompare(b.evidenceId));
}

/**
 * Historical local evidence, associated by the Evidence Service rather than by a stored binding.
 * A preview and an abstract are both bot reads in the answer's vocabulary; the service keeps their
 * different coverage, and the quoted passage stays attached to the exact row it came from.
 */
function mergeSourceAssociations(
  item: AnswerItem,
  source: SavedSource,
  activities: readonly ResearchSourceActivity[],
  matcher: TopicMatcher,
): void {
  const mapped: ReadingActivity[] = activities.map((activity) => {
    const kind: ReadingActivityKind = activity.kind === "preview" || activity.kind === "abstract-read" ? "bot-read" : activity.kind;
    const quote = activity.quote ? clip(activity.quote.replace(/^•\s*/u, ""), 180) : undefined;
    return {
      kind,
      actor: activity.actor,
      at: activity.at,
      evidenceId: activity.evidenceId,
      taskId: activity.taskId,
      row: activity.row,
      sourceId: source.id,
      sourceVersion: activity.locator.sourceVersion,
      url: activity.locator.url ?? source.url,
      coverage: activity.coverage,
      role: activity.kind === "abstract-read" ? "abstract" : activity.kind === "preview" ? "preview" : roleForMaterial(activity.locator.material, source),
      quoted: !!quote,
      quote,
      ...(quote && topicScore(quote, matcher) > 0 ? { topicQuote: clip(quote, 220) } : {}),
    };
  });
  mergeActivities(item, mapped);
}


/** True when the text covers the caller's concept clauses (or every literal term under `all`). */
function hasCoreSubject(text: string, matcher: TopicMatcher): boolean {
  return hasAskedSubject(text, matcher) && !isExcludedTopic(text, matcher);
}

function hasOriginalPaper(source: SavedSource, text: SourceText): boolean {
  // A shared commentary is not the paper just because a catalog attached the paper's DOI. It counts
  // only when a stored excerpt came from the paper itself.
  if (sourceRole(source) === "commentary") return paperEvidence(source).length > 0;
  return source.articleUnderstanding?.contentPrimary === "paper" || sourceRole(source) === "paper";
}

function asItem(
  source: SavedSource,
  matcher: TopicMatcher,
  abstract: string,
  material: string,
  language: "zh" | "en" = "zh",
  collectAllSources = false,
): AnswerItem | null {
  const text = sourceText(source, abstract, material);
  const identity = sourceIdentity(source);
  if (!passesKind(matcher, source, identity)) return null;
  if (matcher.originalOnly && !hasOriginalPaper(source, text)) return null;
  const titleText = matcher.originalOnly ? text.paperTitleText : text.titleText;
  const body = matcher.originalOnly ? text.paperBody : text.body;
  if (isExcludedTopic(`${titleText}\n${body}\n${abstract}`, matcher)) return null;
  if (!collectAllSources && !hasCoreSubject(`${titleText}\n${body}`, matcher)) return null;
  const titleHits = topicScore(titleText, matcher);
  const bodyHits = topicScore(body, matcher);
  const abstractHits = topicScore(abstract, matcher);
  // A title or author abstract is the work's own statement. Other body-only matches need two terms
  // (or one weighted clause); one incidental word in a note or page excerpt is not enough.
  if (!collectAllSources && !titleHits && bodyHits < 2 && abstractHits === 0) return null;
  const { relevance, basis } = collectAllSources
    ? { relevance: "direct" as const, basis: ["all authorized sources"] }
    : relevanceOf(titleText, body, matcher, text.method);
  return {
    key: identityKey(identity, `source:${source.id}`),
    title: text.title,
    aliases: sourceAliases(source),
    ...sourceCatalog(source),
    identity,
    relevance,
    relevanceBasis: basis,
    activities: sourceActivities(source),
    state: source.status === "failed" || source.status === "blocked" || source.status === "unreadable" ? "partial" : "current",
    recommendationOnly: false,
    fields: sourceFields({
      title: text.title,
      venue: sourceCatalog(source).venue,
      year: sourceCatalog(source).year,
      identity,
      activities: sourceActivities(source),
      recommendationOnly: false,
    }, source, abstract, language),
  };
}

/**
 * One row as an item. A source-backed row takes the source's own title and identity, so two messages
 * about one paper merge and two papers in one conversation stay apart. A row with no source is only
 * research when it names a subject; a question, a start notice or a receipt is not an article.
 */
function messageItem(
  row: ThreadRow,
  task: Task | null,
  match: SourceMatch,
  matcher: TopicMatcher,
  abstract: string,
  material: string,
  language: "zh" | "en" = "zh",
  collectAllSources = false,
  activities?: ReadingHistoryOptions["activities"],
): AnswerItem | null {
  if (row.kind === "status" || row.kind === "card") return null;
  const source = match.source;
  if (source) {
    // A report can only be a bot reading when the source holds something to read. A summary written
    // over an empty record is a claim about the record, not a reading event.
    if (row.author === "host" && !hasReadingBasis(source) && match.via !== "binding") return null;
    // An unbound person row is not evidence about a particular stored source. A binding or a row
    // that names the source's own identity is.
    if (row.author === "person" && !match.explicit) return null;
    const text = sourceText(source, abstract, material);
    const identity = sourceIdentity(source);
    if (!passesKind(matcher, source, identity)) return null;
    if (matcher.originalOnly && !hasOriginalPaper(source, text)) return null;
    const titleText = matcher.originalOnly ? text.paperTitleText : text.titleText;
    const body = `${matcher.originalOnly ? text.paperBody : text.body}\n${row.text}`;
    if (!collectAllSources && !hasCoreSubject(`${titleText}\n${body}`, matcher)) return null;
    const titleHits = topicScore(titleText, matcher);
    const bodyHits = topicScore(body, matcher);
    const abstractHits = topicScore(abstract, matcher);
    if (!collectAllSources && !titleHits && bodyHits < 2 && abstractHits === 0) return null;
    const kind: ReadingActivityKind = row.author === "person" ? (activities?.get(row.id) ?? "discussed") : hasReadingBasis(source) || (match.via === "binding" && task?.meta.previewRowId === String(row.id)) ? "bot-read" : "discussed";
    const { relevance, basis } = collectAllSources
      ? { relevance: "direct" as const, basis: ["all authorized history"] }
      : relevanceOf(titleText, body, matcher, text.method);
    return {
      key: identityKey(identity, `source:${source.id}`),
      title: text.title,
      aliases: sourceAliases(source),
      ...sourceCatalog(source),
      identity,
      relevance,
      relevanceBasis: basis,
      activities: messageActivities(row, source, task, kind),
      state: "current",
      recommendationOnly: false,
      fields: sourceFields({
        title: text.title,
        venue: sourceCatalog(source).venue,
        year: sourceCatalog(source).year,
        identity,
        activities: messageActivities(row, source, task, kind),
        recommendationOnly: false,
      }, source, abstract, language),
    };
  }

  if (matcher.originalOnly && !identitiesInText(row.text).some((identity) => identity.kind !== "url")) return null;
  if (row.kind !== "report" && row.author !== "person") return null;
  const title = messageTitle(row, task) || (row.author === "person" && activities?.has(row.id) ? clip(row.text, 160) : "");
  if (!title || title.length < 4) return null;
  const stated = row.author === "person" ? identitiesInText(row.text)[0] ?? null : null;
  const identity = stated ?? rowIdentity({ title });
  if (!passesKind(matcher, null, identity)) return null;
  const body = `${title}\n${row.text}`;
  if (!collectAllSources && !hasCoreSubject(body, matcher)) return null;
  const titleHits = topicScore(title, matcher);
  const bodyHits = topicScore(body, matcher);
  // One incidental word in a long message is not a reading event. A named subject is.
  if (!collectAllSources && !titleHits && bodyHits < 2) return null;
  const { relevance, basis } = collectAllSources
    ? { relevance: "direct" as const, basis: ["all authorized history"] }
    : relevanceOf(title, body, matcher);
  return {
    key: identityKey(identity, stated ? `message:${row.id}` : `title:${row.taskId}:${normalizeTitle(title)}`),
    title,
    aliases: [],
    venue: null,
    year: null,
    identity,
    relevance,
    relevanceBasis: basis,
    activities: messageActivities(row, null, task, row.author === "person" ? (activities?.get(row.id) ?? "discussed") : "discussed"),
    state: "current",
    recommendationOnly: false,
    fields: messageFields({
      title,
      venue: null,
      year: null,
      identity,
      activities: messageActivities(row, null, task, row.author === "person" ? (activities?.get(row.id) ?? "discussed") : "discussed"),
      recommendationOnly: false,
    }, row.text, language, row.id),
  };
}


/** How strongly an item's own source looks like the original paper, not a shared copy. */
function itemPaperRank(item: AnswerItem, index: SourceIndex): number {
  let best = 0;
  for (const sourceId of new Set(item.activities.map((activity) => activity.sourceId).filter((id): id is string => !!id))) {
    const source = index.byId.get(sourceId);
    if (!source) continue;
    const rank = (paperEvidence(source).length ? 4 : 0) + (source.articlePaper ? 2 : 0) + (sourceRole(source) === "paper" ? 1 : 0);
    best = Math.max(best, rank);
  }
  return best;
}

/**
 * Merge two items that already share an identity. The paper record wins the title and catalog over
 * a shared copy, while every activity and every quoted field from both is kept.
 */
function mergeHistoryItem(existing: AnswerItem, item: AnswerItem, index: SourceIndex): void {
  const incomingBetter = itemPaperRank(item, index) > itemPaperRank(existing, index);
  if (incomingBetter) {
    const previousTitle = existing.title;
    existing.title = item.title;
    existing.aliases = [...new Set([...item.aliases, previousTitle, ...existing.aliases])]
      .filter((alias) => alias.trim().length >= 2 && normalizeTitle(alias) !== normalizeTitle(existing.title))
      .slice(0, 12);
    existing.venue = item.venue ?? existing.venue;
    existing.year = item.year ?? existing.year;
    existing.identity = item.identity;
    existing.fields = mergeFields(item.fields, existing.fields);
    for (const field of ["title", "venue", "year", "identity", "doi"] as const) {
      if (item.fields?.[field]) existing.fields[field] = item.fields[field];
    }
  } else {
    existing.fields = mergeFields(existing.fields, item.fields);
  }
  mergeActivities(existing, item.activities);
  existing.relevanceBasis = [...new Set([...existing.relevanceBasis, ...item.relevanceBasis])];
  if (existing.relevance !== "direct" && item.relevance === "direct") existing.relevance = "direct";
  if (item.state === "partial") existing.state = "partial";
  existing.recommendationOnly = existing.recommendationOnly && item.recommendationOnly;
}

function snapshotItems(items: AnswerItem[], versionOf: (item: AnswerItem) => string, scopeOf: (item: AnswerItem) => string): SnapshotItem[] {
  return items.map((item, order) => ({
    order,
    key: item.key,
    title: item.title,
    aliases: item.aliases,
    venue: item.venue,
    year: item.year,
    identity: item.identity,
    relevance: item.relevance,
    state: item.state,
    activities: item.activities.map(activity => {
      const source = activity.sourceId ? db().savedSource(activity.sourceId) : null;
      return source ? {...activity, sourceVersion: String(source.updatedAt || source.createdAt)} : activity;
    }),
    scope: scopeOf(item),
    version: versionOf(item),
    objectKind: item.recommendationOnly ? "recommendation" : item.identity.kind === "title" ? "message" : "research",
    ...(item.fields ? { fields: item.fields } : {}),
    ...(item.historyEvidence ? { historyEvidence: item.historyEvidence } : {}),
  }));
}

interface StudyMember {
  key: string;
  item: AnswerItem;
  sourceIds: string[];
  sources: SavedSource[];
  identities: string[];
  titleKeys: string[];
  paperRecord: boolean;
}

function studyMember(key: string, item: AnswerItem, index: SourceIndex): StudyMember {
  const sourceIds = [...new Set(item.activities.map((activity) => activity.sourceId).filter((id): id is string => !!id))];
  const sources = sourceIds.map((id) => index.byId.get(id)).filter((source): source is SavedSource => !!source);
  const identities = new Set<string>();
  if (item.identity.verified && item.identity.kind !== "title") identities.add(`${item.identity.kind}:${item.identity.value.toLowerCase()}`);
  for (const source of sources) {
    for (const identity of sourceIdentities(source)) {
      if (identity.verified && identity.kind !== "title") identities.add(`${identity.kind}:${identity.value.toLowerCase()}`);
    }
  }
  const titleKeys = new Set<string>();
  for (const title of [item.title, ...sources.flatMap((source) => sourceTitles(source))]) {
    const normalized = normalizeTitle(title);
    if (normalized.length >= 6) titleKeys.add(normalized);
  }
  return {
    key,
    item,
    sourceIds,
    sources,
    identities: [...identities],
    titleKeys: [...titleKeys],
    paperRecord: sources.some((source) => !!source.articlePaper) ||
      (item.identity.verified && (item.identity.kind === "doi" || item.identity.kind === "pmid" || item.identity.kind === "arxiv")),
  };
}

function memberScore(member: StudyMember): number {
  const paperText = member.sources.some((source) => paperEvidence(source).length > 0);
  const paperSource = member.sources.some((source) => sourceRole(source) === "paper");
  return (member.item.recommendationOnly ? 0 : 32) +
    (paperText ? 16 : 0) +
    (paperSource ? 8 : 0) +
    (member.paperRecord ? 8 : 0) +
    (member.sourceIds.length ? 2 : 0) +
    (member.identities.length ? 1 : 0) +
    Math.min(member.item.activities.length, 8);
}

/** A message title may join one stored study, but never merge two independently identified papers. */
function canMergeByTitle(source: StudyMember, message: StudyMember): boolean {
  if (message.sourceIds.length) return false;
  const bibliographic = (identities: readonly string[]): string[] =>
    identities.filter((identity) => identity.startsWith("doi:") || identity.startsWith("pmid:") || identity.startsWith("arxiv:"));
  const sourcePaper = bibliographic(source.identities);
  const messagePaper = bibliographic(message.identities);
  // Two verified paper identifiers that differ are two studies, whatever the titles say. A
  // URL-only copy can still join the message that names the paper by DOI/PMID/arXiv.
  if (messagePaper.length && sourcePaper.length && !messagePaper.some((id) => sourcePaper.includes(id))) return false;
  return true;
}

function mergeStudyMember(primary: StudyMember, other: StudyMember): void {
  const item = primary.item;
  mergeActivities(item, other.item.activities);
  item.fields = mergeFields(item.fields, other.item.fields);
  const aliases = [...item.aliases, other.item.title, ...other.item.aliases]
    .map((alias) => alias.trim())
    .filter((alias) => alias.length >= 2 && normalizeTitle(alias) !== normalizeTitle(item.title));
  item.aliases = [...new Set(aliases)].slice(0, 12);
  if (item.venue == null && other.item.venue != null) item.venue = other.item.venue;
  if (item.year == null && other.item.year != null) item.year = other.item.year;
  if (!item.identity.verified && other.item.identity.verified) item.identity = other.item.identity;
  if (item.relevance !== "direct" && other.item.relevance === "direct") item.relevance = "direct";
  item.relevanceBasis = [...new Set([...item.relevanceBasis, ...other.item.relevanceBasis])];
  if (other.item.state === "partial") item.state = "partial";
  item.recommendationOnly = item.recommendationOnly && other.item.recommendationOnly;
}

/**
 * One study can be a saved paper, a shared-article row and several messages. Verified identifiers
 * and linked URLs merge first. An exact title only joins a conversation row to one stored paper; it
 * never merges two rows that carry different verified identifiers.
 */
function dedupeStudies(items: Map<string, AnswerItem>, index: SourceIndex): void {
  if (items.size < 2) return;
  const members = new Map<string, StudyMember>();
  for (const [key, item] of items) members.set(key, studyMember(key, item, index));
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    const current = parent.get(key) ?? key;
    if (current === key) return key;
    const root = find(current);
    parent.set(key, root);
    return root;
  };
  const union = (left: string, right: string) => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(b, a);
  };

  const bySource = new Map<string, string>();
  const byIdentity = new Map<string, string>();
  for (const member of members.values()) {
    for (const id of member.sourceIds) {
      const previous = bySource.get(id);
      if (previous) union(previous, member.key);
      else bySource.set(id, member.key);
    }
    for (const id of member.identities) {
      const previous = byIdentity.get(id);
      if (previous) union(previous, member.key);
      else byIdentity.set(id, member.key);
    }
  }

  const byTitle = new Map<string, string[]>();
  for (const member of members.values()) {
    for (const title of member.titleKeys) {
      const list = byTitle.get(title) ?? [];
      list.push(member.key);
      byTitle.set(title, list);
    }
  }
  for (const keys of byTitle.values()) {
    if (keys.length < 2) continue;
    const titleMembers = keys.map((key) => members.get(key)).filter((member): member is StudyMember => !!member);
    // Two recommendation lists naming the same entry are one recommendation. A title alone is not
    // identity for a reading, but a recommendation is already only a suggestion, not a claim.
    if (titleMembers.length === keys.length && titleMembers.every((member) => member.item.recommendationOnly)) {
      for (const member of titleMembers.slice(1)) union(titleMembers[0]!.key, member.key);
      continue;
    }
    const sourceRoots = new Map<string, StudyMember>();
    for (const key of keys) {
      const member = members.get(key);
      if (member && member.sourceIds.length) sourceRoots.set(find(key), member);
    }
    if (sourceRoots.size === 2) {
      // A shared article and the paper it discusses can carry the same title but different URLs.
      // Merge that pair only; two paper records with the same identifier kind stay separate.
      const roots = [...sourceRoots.values()];
      const commentary = roots.find((member) => member.sources.length > 0 && member.sources.every((source) => sourceRole(source) === "commentary"));
      const paper = roots.find((member) => member !== commentary && member.sources.some((source) => sourceRole(source) === "paper" || !!source.articlePaper));
      if (commentary && paper) union(commentary.key, paper.key);
      else {
        const kinds = roots.map((member) => member.identities
          .map((identity) => identity.slice(0, identity.indexOf(":")))
          .filter((kind) => kind === "doi" || kind === "pmid" || kind === "arxiv"));
        const onePaper = (kinds[0]!.length > 0) !== (kinds[1]!.length > 0);
        const conflictingKind = kinds[0]!.some((kind) => kinds[1]!.includes(kind));
        if (onePaper || (!conflictingKind && kinds[0]!.length > 0 && kinds[1]!.length > 0)) union(roots[0]!.key, roots[1]!.key);
      }
    }
    const currentRoots = new Map<string, StudyMember>();
    for (const key of keys) {
      const member = members.get(key);
      if (member && member.sourceIds.length) currentRoots.set(find(key), member);
    }
    if (currentRoots.size !== 1) continue;
    const [root, sourceMember] = [...currentRoots.entries()][0]!;
    for (const key of keys) {
      const message = members.get(key);
      if (!message || message.key === sourceMember.key || message.sourceIds.length) continue;
      if (canMergeByTitle(sourceMember, message)) union(root, message.key);
    }
  }

  const groups = new Map<string, StudyMember[]>();
  for (const member of members.values()) {
    const root = find(member.key);
    const group = groups.get(root) ?? [];
    group.push(member);
    groups.set(root, group);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => memberScore(b) - memberScore(a) || b.item.activities.length - a.item.activities.length);
    const primary = group[0]!;
    for (const other of group.slice(1)) mergeStudyMember(primary, other);
    for (const other of group.slice(1)) items.delete(other.key);
  }
}

function originalPaperOf(item: AnswerItem, sourceIds: readonly string[], index: SourceIndex): AnswerOriginalPaper | null {
  const candidates: {
    title: string;
    doi: string | null;
    pmid: string | null;
    arxiv: string | null;
    url: string | null;
    sourceIds: string[];
    paperText: boolean;
    score: number;
  }[] = [];
  for (const id of sourceIds) {
    const source = index.byId.get(id);
    if (!source) continue;
    const paper = source.articlePaper;
    const text = sourceText(source, "", "");
    const identities = sourceIdentities(source);
    const doi = identities.find((identity) => identity.kind === "doi")?.value ?? null;
    const pmid = identities.find((identity) => identity.kind === "pmid")?.value ?? null;
    const arxiv = identities.find((identity) => identity.kind === "arxiv")?.value ?? null;
    const paperText = paperEvidence(source).length > 0 || (!!source.articleContentPath && sourceRole(source) === "paper");
    const title = paper?.title?.trim() || text.paperTitleText;
    const paperTitle = title && (!!paper || paperText || sourceRole(source) !== "commentary") ? title : "";
    if (!paperTitle && !doi && !pmid && !arxiv) continue;
    candidates.push({
      title: paperTitle || sourceTitle(source),
      doi,
      pmid,
      arxiv,
      url: paper?.url?.trim() || (doi ? `https://doi.org/${doi}` : sourceRole(source) === "paper" ? source.url : null),
      sourceIds: [source.id],
      paperText,
      score: (paperText ? 4 : 0) + (sourceRole(source) === "paper" ? 2 : 0) + (doi || pmid || arxiv ? 1 : 0),
    });
  }
  if (!candidates.length && item.identity.verified && (item.identity.kind === "doi" || item.identity.kind === "pmid" || item.identity.kind === "arxiv")) {
    candidates.push({
      title: item.title,
      doi: item.identity.kind === "doi" ? item.identity.value : null,
      pmid: item.identity.kind === "pmid" ? item.identity.value : null,
      arxiv: item.identity.kind === "arxiv" ? item.identity.value : null,
      url: item.identity.kind === "doi" ? `https://doi.org/${item.identity.value}` : null,
      sourceIds: [],
      paperText: false,
      score: 1,
    });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score || b.title.length - a.title.length);
  const best = candidates[0]!;
  const related = candidates.filter((candidate) =>
    (best.doi && candidate.doi === best.doi) ||
    (best.doi && !candidate.doi && !candidate.pmid && !candidate.arxiv && normalizeTitle(candidate.title) === normalizeTitle(best.title)) ||
    (!best.doi && best.pmid && candidate.pmid === best.pmid) ||
    (!best.doi && !best.pmid && best.arxiv && candidate.arxiv === best.arxiv) ||
    (!best.doi && !best.pmid && !best.arxiv && normalizeTitle(candidate.title) === normalizeTitle(best.title)));
  return {
    title: best.title,
    doi: best.doi,
    pmid: best.pmid,
    arxiv: best.arxiv,
    url: best.url,
    sourceIds: [...new Set(related.flatMap((candidate) => candidate.sourceIds))],
    paperText: related.some((candidate) => candidate.paperText),
  };
}

function matchedByOf(
  item: AnswerItem,
  sourceIds: readonly string[],
  matcher: TopicMatcher,
  index: SourceIndex,
  abstractFor: (source: SavedSource) => string,
): AnswerHistoryEvidence["matchedBy"] {
  if (item.identity.verified && item.identity.kind !== "title") return "identity";
  if (topicScore(item.title, matcher) > 0) return "title";
  for (const id of sourceIds) {
    const source = index.byId.get(id);
    if (!source) continue;
    if (topicScore(abstractFor(source), matcher) > 0) return "abstract";
    const text = sourceText(source, abstractFor(source), "");
    if (topicScore(text.body, matcher) > 0) return "content";
  }
  return item.activities.some((activity) => activity.row != null) ? "message" : "content";
}

function historyEvidenceOf(
  item: AnswerItem,
  index: SourceIndex,
  matcher: TopicMatcher,
  abstractFor: (source: SavedSource) => string,
): AnswerHistoryEvidence {
  const activities = item.activities;
  const sourceIds = [...new Set(activities.map((activity) => activity.sourceId).filter((id): id is string => !!id))];
  const byKind = (kind: ReadingActivityKind): ReadingActivity[] => activities.filter((activity) => activity.kind === kind);
  const confirmedRead = byKind("confirmed-read").filter((activity) => activity.actor === "user");
  const quoteActivity = activities.find((activity) => !!activity.topicQuote) ??
    activities.find((activity) => activity.kind === "confirmed-read" && activity.actor === "user" && !!activity.quote) ??
    activities.find((activity) => activity.kind === "bot-read" && !!activity.quote) ??
    activities.find((activity) => activity.kind === "discussed" && !!activity.quote) ??
    activities.find((activity) => activity.kind === "forwarded" && !!activity.quote) ??
    activities.find((activity) => activity.kind === "saved" && !!activity.quote) ??
    activities.find((activity) => !!activity.quote);
  return {
    sourceIds,
    confirmedRead,
    saved: byKind("saved"),
    discussed: byKind("discussed"),
    forwarded: byKind("forwarded"),
    aiRead: byKind("bot-read"),
    recommended: byKind("recommended"),
    originalPaper: originalPaperOf(item, sourceIds, index),
    quote: quoteActivity ? {
      text: clip(quoteActivity.topicQuote ?? quoteActivity.quote ?? "", 220),
      evidenceId: quoteActivity.evidenceId,
      actor: quoteActivity.actor,
      coverage: quoteActivity.coverage,
      ...(quoteActivity.row != null ? { row: quoteActivity.row } : {}),
      ...(quoteActivity.sourceId ? { sourceId: quoteActivity.sourceId } : {}),
    } : null,
    matchedBy: matchedByOf(item, sourceIds, matcher, index, abstractFor),
    personRead: confirmedRead.length > 0,
  };
}

/**
 * Read what the person has seen, saved, forwarded or discussed about a subject.
 *
 * The two sources are independent. A source that times out is listed as unfinished; it never turns
 * into "you have no history", and a local hit is still delivered with the limitation attached.
 */
/** Evidence collected before a snapshot is published. */
export interface PersonalHistoryCollection {
  language: AnswerLanguage;
  now: number;
  allItems: SnapshotItem[];
  sourceStatus: AnswerSourceStatus[];
  shown: AnswerItem[];
  recommendations: AnswerItem[];
  /** Reading items that matched, before the display limit. */
  matched: number;
}

/**
 * Collect evidence without publishing a list.
 *
 * `filter` is the semantic service's structured decision. When it is present, every include clause
 * and exclusion is applied before the one snapshot is created; an empty include list means all
 * authorized sources (a list request), never "no filter by accident". Without a filter, the query
 * is matched literally.
 */
export function collectPersonalHistory(
  query: string,
  grant: Grant,
  options: ReadingHistoryOptions = {},
  filter?: PersonalHistoryFilter,
): PersonalHistoryCollection {
  const matcher = matcherOf(query, filter);
  const collectAllSources = matcher.structured && matcher.include.length === 0;
  const abstractFor = abstractReader(grant, options.allowTask);
  const materialFor = materialReader();
  const now = options.now ?? Date.now();
  const language = options.language ?? (/[\u3400-\u9fff]/u.test(query) ? "zh" : "en");
  const inventory = db().savedSources(2001);
  const considered = inventory.slice(0, 2000);
  const visibleSources = considered.filter((source) => sourceVisible(source, grant, options.allowTask));
  const visibleIds = new Set(visibleSources.map((source) => source.id));
  const items = new Map<string, AnswerItem>();
  const index = sourceIndex(visibleSources, considered.filter((source) => !visibleIds.has(source.id)));
  // One local scan serves both the association backfill and the message reader below. The backfill
  // is computed, never written: no binding is created and no long-term memory is authorized here.
  const scanned = db().thread(0, 4001);
  const associations = associateLocalEvidence(visibleSources, grant, scanned, options.allowTask);
  const tiedCache = new Map<string, SavedSource[]>();
  const tiedFor = (task: Task | null): SavedSource[] => {
    if (!task) return [];
    const cached = tiedCache.get(task.id);
    if (cached) return cached;
    const tied = tiedSources(index, task);
    tiedCache.set(task.id, tied);
    return tied;
  };
  let retrieved: ReturnType<typeof retrieve> | null = null;
  if (grant.caps.retrieve && grant.caps.read) {
    try {
      // The unified retrieval is used for coverage and for its honest completion report. The local
      // scans below remain the fallback, so a disabled index still answers from authorized text.
      retrieved = retrieve(query, "history", grant, { limit: 20, chars: 6000, ms: 250 });
    } catch {
      retrieved = null;
    }
  }

  for (const source of visibleSources) {
    const item = asItem(source, matcher, abstractFor(source), materialFor(source), language, collectAllSources);
    if (!item) continue;
    const existing = items.get(item.key);
    if (existing) mergeHistoryItem(existing, item, index);
    else items.set(item.key, item);
  }

  for (const hit of retrieved?.hits ?? []) {
    if (hit.kind === "source") {
      const id = hit.id.startsWith("source:") ? hit.id.slice(7) : "";
      const known = id ? index.byId.get(id) : null;
      const source = known && sourceVisible(known, grant, options.allowTask) ? known : null;
      if (!source) continue;
      const item = asItem(source, matcher, abstractFor(source), materialFor(source), language);
      if (!item) continue;
      const existing = items.get(item.key);
      if (existing) mergeHistoryItem(existing, item, index);
      else items.set(item.key, item);
      continue;
    }
    if (hit.kind !== "message") continue;
    const row = db().threadRow(Number(hit.ref));
    const task = row?.taskId ? db().task(row.taskId) : null;
    if (!row || row.delivery !== "sent" || row.pointer?.startsWith("topic:") || db().withdrawnBeforeDelivery([row]).has(row.id) || !taskVisible(task, grant, options.allowTask)) continue;
    const match = resolveSource(row, task, index, tiedFor(task));
    if (match.dropped) continue;
    const item = messageItem(row, task, match, matcher, match.source ? abstractFor(match.source) : "", match.source ? materialFor(match.source) : "", language, collectAllSources, options.activities);
    if (!item) continue;
    const existing = items.get(item.key);
    if (existing) mergeHistoryItem(existing, item, index);
    else items.set(item.key, item);
  }

  // Messages are read through the store's own order. The scan is bounded and the grant check is the
  // first filter: a row from a conversation this turn may not read never reaches scoring.
  // Read one row beyond the bounded window so a truncated history is reported as partial rather
  // than advertised as a complete sweep.
  const truncated = scanned.length > 4000;
  const rows = scanned.slice(-4000).filter((row) => row.delivery === "sent" && row.kind !== "card" && !row.pointer?.startsWith("topic:"));
  const withdrawn = db().withdrawnBeforeDelivery(rows);
  let messageHits = 0;
  for (const row of rows.slice().reverse()) {
    if (withdrawn.has(row.id)) continue;
    const task = row.taskId ? db().task(row.taskId) : null;
    if (!taskVisible(task, grant, options.allowTask)) continue;
    const match = resolveSource(row, task, index, tiedFor(task));
    if (match.dropped) continue;
    // A bound preview or report already names its exact source. Every other host row is offered to
    // the recommendation reader first: a list of papers that were suggested is not a reading event.
    if (row.author === "host" && match.via !== "binding" && !matcher.originalOnly) {
      const recommendations = recommendationItems(row, task, {
        include: matcher.include,
        exclude: matcher.exclude,
        combine: matcher.combine,
        pure: options.recommendationsFirst === true,
      })
        .filter((recommendation) => hasCoreSubject(
          `${recommendation.title}\n${recommendation.activities.map((activity) => activity.quote ?? "").join("\n")}`,
          matcher,
        ));
      for (const recommendation of recommendations) {
        const existing = items.get(recommendation.key);
        if (existing) mergeHistoryItem(existing, recommendation, index);
        else items.set(recommendation.key, recommendation);
      }
      if (recommendations.length) continue;
    }
    const item = messageItem(row, task, match, matcher, match.source ? abstractFor(match.source) : "", match.source ? materialFor(match.source) : "", language, collectAllSources, options.activities);
    if (!item) continue;
    messageHits += 1;
    const existing = items.get(item.key);
    if (existing) mergeHistoryItem(existing, item, index);
    else items.set(item.key, item);
  }

  // One study can be stored as a saved paper, a shared article and several rows. Merge those copies
  // before historical evidence is attached, so every activity lands on the same study.
  dedupeStudies(items, index);

  // Backfill historical local evidence onto the source they belong to. A bound abstract from an
  // earlier day, or a row that names the DOI without a binding, becomes an activity now; nothing is
  // written back to the ledger and no recall permission is enlarged.
  for (const item of items.values()) {
    for (const id of new Set(item.activities.map((activity) => activity.sourceId))) {
      if (!id) continue;
      const source = index.byId.get(id);
      const historical = associations.get(id);
      if (source && historical?.length) mergeSourceAssociations(item, source, historical, matcher);
    }
  }

  // Attach a matching interpretation only when one article in this conversation has that title.
  for (const [key, item] of items) {
    if (item.identity.verified || item.recommendationOnly || !item.activities.every(a => a.actor === "vicbot")) continue;
    const candidates = [...items.values()].filter(other => other !== item && normalizeTitle(other.title) === normalizeTitle(item.title) &&
      other.activities.some(a => a.actor === "user" && a.taskId && item.activities.every(b => b.taskId === a.taskId && b.at >= a.at)));
    if (candidates.length === 1) {
      mergeActivities(candidates[0]!, item.activities);
      items.delete(key);
    }
  }
  // Include the exact source rows in the snapshot, even when the library item won the ranking.
  for (const item of items.values()) {
    if (item.recommendationOnly) continue;
    for (const id of new Set(item.activities.map(a => a.sourceId))) {
      const source = id && index.byId.get(id);
      if (!source) continue;
      for (const task of articleTasks(source)) {
        if (!taskVisible(task,grant,options.allowTask) || task.meta.articleSourceId !== source.id) continue;
        const previewId = Number(task.meta.previewRowId);
        if (!previewId || db().articleBinding(previewId)?.sourceId !== source.id) continue;
        const preview = articleMessage(task,source,previewId);
        if (!preview) continue;
        for (const row of [preview,abstractRow(task,source)]) {
          if (!row) continue;
          const passage = cleanKnowledgeText(row.text).split(/\n|(?<=[。！？])|(?<=\.)\s+/u)
            .filter(line => !/^https?:|^公众号速览|^论文原文摘要/.test(line) && topicScore(line, matcher) > 0)
            .sort((a,b) => topicScore(b, matcher) - topicScore(a, matcher))[0];
          mergeActivities(item,messageActivities(row,source,task,"bot-read"));
          const activity = item.activities.find(a => a.row === row.id && a.kind === "bot-read")!;
          activity.coverage = row.id === previewId ? "excerpt" : "abstract";
          if (passage) activity.topicQuote = clip(passage.replace(/^•\s*/,""),220);
        }
      }
    }
  }
  // A title merge can be created by the evidence backfill above; run the study dedupe once more so
  // the snapshot never carries two copies of one study.
  dedupeStudies(items, index);
  for (const item of items.values()) {
    for (const activity of item.activities) {
      if (activity.actor === "user" && activity.row) activity.kind = options.activities?.get(activity.row) ?? activity.kind;
    }
    item.historyEvidence = historyEvidenceOf(item, index, matcher, abstractFor);
  }
  const all = [...items.values()];
  const recommendations = all.filter((item) => item.recommendationOnly);
  const reading = all.filter((item) => !item.recommendationOnly);
  // Direct evidence first, then background/indirect, then recency. A recommendation is never sorted
  // into the reading list.
  const rank = (item: AnswerItem) => (item.relevance === "direct" ? 3 : item.relevance === "background" ? 1 : item.relevance === "indirect" ? 2 : 0);
  reading.sort((a, b) => rank(b) - rank(a) || (b.activities.at(-1)?.at ?? 0) - (a.activities.at(-1)?.at ?? 0) || a.title.localeCompare(b.title));
  recommendations.sort((a, b) => (b.activities.at(-1)?.at ?? 0) - (a.activities.at(-1)?.at ?? 0) || a.title.localeCompare(b.title));

  const sourceStatus: AnswerSourceStatus[] = [
    { source: "messages", status: truncated ? "partial" : "complete", count: messageHits, ...(truncated ? { detail: "the newest 4,000 messages were read" } : {}) },
    { source: "library", status: inventory.length > 2000 ? "partial" : "complete", count: visibleSources.length },
    ...(options.sourceStatus ?? []).filter((status) => status.source !== "messages" && status.source !== "library"),
  ];
  // The unified search reports what each surface actually did. A source that finished with zero
  // hits is different from one skipped at the deadline, and both are different from a graph that
  // could not be read or stopped at its bound. The answer keeps the most serious state per source,
  // so a caller's earlier "graph unavailable" probe is not erased by a later empty graph result.
  const sourceName: Record<string, AnswerSourceStatus["source"]> = {
    wiki: "wiki",
    notes: "notes",
    concepts: "graph",
    graph: "graph",
    archive: "messages",
    library: "library",
  };
  const severity: Record<AnswerSourceStatus["status"], number> = {
    complete: 0, "not-attempted": 1, partial: 2, unavailable: 3, denied: 4,
  };
  const bySource = new Map<AnswerSourceStatus["source"], AnswerSourceStatus>();
  for (const status of sourceStatus) bySource.set(status.source, status);
  if (!retrieved) {
    const notes = bySource.get("notes");
    if (!notes || severity[notes.status] < severity.unavailable) bySource.set("notes", { source: "notes", status: "unavailable", detail: "the unified search did not run" });
  }
  for (const report of retrieved?.sourceReports ?? []) {
    const source = sourceName[report.source];
    if (!source) continue;
    const existing = bySource.get(source);
    const status = report.status;
    const mapped: AnswerSourceStatus = {
      source,
      status,
      ...(report.detail ? { detail: report.detail } : {}),
      ...(report.count !== undefined ? { count: report.count } : {}),
    };
    if (!existing || severity[status] > severity[existing.status]) bySource.set(source, mapped);
    else if (report.count !== undefined && existing.count === undefined) bySource.set(source, { ...existing, count: report.count });
  }
  sourceStatus.length = 0;
  sourceStatus.push(...bySource.values());
  const read = reading.slice(0, Math.max(1, Math.min(8, options.limit ?? 8)));
  const shown = [...read.filter(i => i.relevance === "direct"), ...read.filter(i => i.relevance !== "direct").slice(0, 4)];
  const recommendationsFirst = options.recommendationsFirst === true;
  const ordered = recommendationsFirst ? [...recommendations, ...reading] : [...shown, ...recommendations, ...reading.filter(i => !shown.includes(i))];
  const scopeOf = (item: AnswerItem): string => {
    // A Home grant carries the personal scope rather than every conversation scope. The snapshot
    // records that broader read as personal, not as a conversation the reader did not name.
    if (grant.scopes.includes(personalScope(grant.userId))) return personalScope(grant.userId);
    const first = item.activities.find((activity) => activity.taskId);
    const task = first?.taskId ? db().task(first.taskId) : null;
    const root = taskRoot(task);
    return root ? `conv:${root}` : personalScope(grant.userId);
  };
  const allItems = snapshotItems(ordered, (item) => {
    const sourceId = item.activities.find((activity) => activity.sourceId)?.sourceId;
    const source = sourceId ? index.byId.get(sourceId) : null;
    return source ? String(source.updatedAt || source.createdAt) : String(item.activities.at(-1)?.at ?? 0);
  }, scopeOf);
  return { language, now, allItems, sourceStatus, shown, recommendations, matched: reading.length };
}

export function readPersonalHistory(
  query: string,
  grant: Grant,
  options: ReadingHistoryOptions = {},
  filter?: PersonalHistoryFilter,
): AnswerRead {
  const { language, now, allItems, sourceStatus, shown, recommendations, matched } = collectPersonalHistory(query, grant, options, filter);
  const snapshot = rememberSnapshot({
    intent: "reading-history",
    language,
    filter: query,
    ordering: "direct-first, then latest activity",
    grant,
    memoryEpoch: options.memoryEpoch ?? "",
    total: allItems.length,
    matched,
    unit: "study",
    items: allItems,
    sourceStatus,
    now,
  });
  return {
    items: shown,
    recommendations,
    total: allItems.length,
    matched: shown.length,
    unit: "study",
    sourceStatus,
    snapshot,
    all: allItems,
  };
}

export type { ReadingActivity, ReadingActivityKind, AnswerSnapshot };
