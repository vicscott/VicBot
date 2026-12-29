import { createHash } from "node:crypto";
import { articleLanguage } from "./article-language";
import { contentPrimaryLabel, contentPrimaryOf, type ContentPrimary } from "./content-plan";
import { db } from "./store";
import { isGenericArticleTitle } from "./wechat-identity";
import type {
  ArticleEvidence,
  ArticleUnderstanding,
  LibraryCard,
  LibraryCardJob,
  LibraryCardLanguage,
  LibraryCardOverride,
  SavedSource,
} from "./types";

/**
 * The card is a deterministic local projection of what is already saved. It deliberately makes no
 * model or network call: a re-save, a restart or a language change can rebuild it cheaply, and an
 * offline installation still gets searchable topics and an honest summary.
 *
 * Topics are multi-label but never guessed. They are the tags the person saved, the keywords the
 * reading extracted and the model's own content labels, so a card cannot gain a subject from a
 * built-in synonym list. `topicIds` keeps stable machine keys for callers that must not depend on
 * displayed wording; tags and keywords keep the words their author used, while the fixed content
 * vocabulary is localized.
 */

/**
 * Version 2 stopped deriving topics from a built-in synonym taxonomy. The bump is what retires
 * cached cards: `libraryCard` and the backfill both require this exact version, so an old
 * auto-tagged card cannot keep displaying a topic the source never stated.
 */
export const LIBRARY_CARD_VERSION = 2;

interface CardLabels {
  type: string;
  topics: string;
  summary: string;
  keyPoints: string;
  methods: string;
  data: string;
  limitations: string;
  excerpts: string;
  evidence: string;
  understanding: string;
  note: string;
  source: string;
  noEvidence: string;
  noSummary: string;
  complete: string;
  partial: string;
  unavailable: string;
  pending: string;
}

const LABELS: Record<LibraryCardLanguage, CardLabels> = {
  zh: {
    type: "类型",
    topics: "主题",
    summary: "摘要",
    keyPoints: "要点",
    methods: "方法",
    data: "数据",
    limitations: "局限与待核实",
    excerpts: "摘录",
    evidence: "依据",
    understanding: "内容理解",
    note: "我的笔记",
    source: "来源",
    noEvidence: "尚无可读正文证据。",
    noSummary: "暂无可依据的摘要。",
    complete: "完整",
    partial: "部分",
    unavailable: "不可用",
    pending: "待处理",
  },
  en: {
    type: "Type",
    topics: "Topics",
    summary: "Summary",
    keyPoints: "Key points",
    methods: "Methods",
    data: "Data",
    limitations: "Limitations and gaps",
    excerpts: "Excerpts",
    evidence: "Evidence",
    understanding: "Reading",
    note: "My note",
    source: "Source",
    noEvidence: "No readable article evidence is saved yet.",
    noSummary: "No grounded summary is available yet.",
    complete: "complete",
    partial: "partial",
    unavailable: "unavailable",
    pending: "pending",
  },
};

const BOILERPLATE = /^(?:点击|扫码|长按|关注|订阅|星标|分享|点赞|在看|阅读原文|免责声明|版权声明|广告|推荐阅读|往期回顾|上一篇|下一篇|微信扫一扫|click\b|subscribe\b|follow us\b|advertisement\b|disclaimer\b)/iu;
const ABSTRACT_SECTION = /摘要|abstract|总结|导语|引言|introduction|summary|conclusion|结论/iu;

const clean = (value: unknown): string => (typeof value === "string" ? value.normalize("NFKC").replace(/\s+/g, " ").trim() : "");
const noteOf = (source: SavedSource): string => (typeof source.note === "string" ? source.note : "");
const tagsOf = (source: SavedSource): string[] => (Array.isArray(source.tags) ? source.tags : []);

function oneLine(value: unknown): string {
  return clean(value)
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .trim();
}

/** More than `isGenericArticleTitle`: page furniture that is a string but never an article title. */
export function isSuppressedLibraryTitle(raw: string | null | undefined): boolean {
  if (isGenericArticleTitle(raw)) return true;
  const value = clean(raw);
  if (!value) return true;
  const compact = value.toLowerCase().replace(/[\s\-_—–:：/\\|·]+/gu, "");
  return /^(?:rednote.*globallifestylehub|微信公众平台|微信公众平台文章|微信公众号文章|微信文章|公众号文章|公众号|wechat(?:public)?platform|wechatarticle|untitled(?:paper|document|article)?|无标题(?:文档|文章)?|未命名(?:文档|文章)?|新建文档|document|newtab|mp\.weixin\.qq\.com|weixin\.qq\.com)$/u.test(compact)
    || /^(?:https?:\/\/|www\.)/iu.test(value);
}

export interface LibraryCardTitle {
  /** The first usable title, or null when every candidate was generic furniture. */
  title: string | null;
  /** A non-empty candidate existed but was suppressed as generic. */
  suppressed: boolean;
}

export function libraryCardTitle(source: SavedSource): LibraryCardTitle {
  const candidates = [source.title, source.articlePaper?.title, source.articleMetadata?.title]
    .map(clean)
    .filter(Boolean);
  for (const candidate of candidates) {
    if (!isSuppressedLibraryTitle(candidate)) return { title: candidate, suppressed: false };
  }
  return { title: null, suppressed: candidates.length > 0 };
}

export function usableArticleEvidence(source: SavedSource): ArticleEvidence[] {
  if (!Array.isArray(source.articleEvidence)) return [];
  return source.articleEvidence
    .filter((item): item is ArticleEvidence =>
      !!item
      && typeof item.id === "string"
      && typeof item.section === "string"
      && typeof item.text === "string"
      && item.text.trim().length > 0)
    .slice(0, 40);
}

/** Unknown types stay unknown until the person, a reading or a bibliographic record supplies one. */
export function libraryCardKind(source: SavedSource): ContentPrimary {
  const stored = contentPrimaryOf(source.libraryCardOverride?.kind) ?? contentPrimaryOf(source.articleUnderstanding?.contentPrimary);
  if (stored) return stored;
  const paper = source.articlePaper;
  return source.doi || paper?.doi || paper?.pmid || paper?.arxiv || paper?.title ? "paper" : "general";
}

/** Where one displayed card topic came from. It is not rendered; it keeps `topicIds` explicit. */
export type LibraryTopicOrigin = "tag" | "keyword" | "content";

export interface LibraryCardTopic {
  /** Stable machine key, for example `tag:ai` or `content:review`. */
  id: string;
  /** The topic in the words its author used; content-type labels are the one localized part. */
  path: string;
  /** The leaf label without a parent path. Automatic topics are flat, so it equals `path`. */
  label: string;
  origin: LibraryTopicOrigin;
}

/** A card shows a few topics, not every label a long reading may carry. */
const MAX_CARD_TOPICS = 5;

const topicKey = (value: string): string => clean(value).toLowerCase();

/**
 * Topics are the names the material already carries: the tags the person saved, the keywords the
 * reading extracted and the model's content labels. Nothing is looked up in a subject dictionary, so
 * a card cannot gain a topic the source never stated and a title alone never invents one. Tags and
 * keywords stay in their original words; only the fixed content vocabulary is translated.
 */
export function libraryCardTopics(source: SavedSource, language: LibraryCardLanguage): LibraryCardTopic[] {
  const understanding = source.articleUnderstanding ?? null;
  const keywords = understanding && Array.isArray(understanding.keywords) ? understanding.keywords : [];
  const contentTags = understanding && Array.isArray(understanding.contentTags) ? understanding.contentTags : [];
  const candidates: Array<{ text: string; id: string; origin: LibraryTopicOrigin }> = [];
  for (const tag of tagsOf(source)) {
    const text = oneLine(tag);
    if (text) candidates.push({ text, id: `tag:${topicKey(text)}`, origin: "tag" });
  }
  for (const keyword of keywords) {
    const text = oneLine(keyword);
    if (text) candidates.push({ text, id: `keyword:${topicKey(text)}`, origin: "keyword" });
  }
  for (const raw of contentTags) {
    const primary = contentPrimaryOf(raw);
    if (!primary || primary === "general") continue;
    candidates.push({ text: contentPrimaryLabel(primary, language), id: `content:${primary}`, origin: "content" });
  }

  const topics: LibraryCardTopic[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = topicKey(candidate.text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    topics.push({ id: candidate.id, path: candidate.text, label: candidate.text, origin: candidate.origin });
    if (topics.length >= MAX_CARD_TOPICS) break;
  }
  return topics;
}

function preferredEvidence(source: SavedSource): ArticleEvidence[] {
  const evidence = usableArticleEvidence(source).filter((item) => {
    const text = clean(item.text);
    return text.length >= 4 && !BOILERPLATE.test(text) && !isSuppressedLibraryTitle(text);
  });
  return [...evidence].sort((a, b) => {
    const priority = (item: ArticleEvidence): number => ABSTRACT_SECTION.test(item.section) ? 0 : 1;
    return priority(a) - priority(b);
  });
}

function shorten(value: string, max: number): string {
  const text = oneLine(value);
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const boundary = Math.max(
    slice.lastIndexOf("。"),
    slice.lastIndexOf("！"),
    slice.lastIndexOf("？"),
    slice.lastIndexOf(". "),
    slice.lastIndexOf("; "),
    slice.lastIndexOf("；"),
  );
  if (boundary >= Math.floor(max * 0.55)) return slice.slice(0, boundary + 1).trim();
  return `${slice.replace(/[\s,，、;；:：\-]+$/u, "").trim()}…`;
}

/** A short, verbatim-grounded summary; translation is deliberately not invented. */
export function libraryCardSummary(source: SavedSource, language: LibraryCardLanguage): string {
  const understanding = source.articleUnderstanding;
  const title = libraryCardTitle(source).title;
  const candidates: string[] = [
    understanding?.summary ?? "",
    ...(understanding?.conclusions ?? []).map((claim) => claim.text),
    ...(understanding?.findings ?? []).map((claim) => claim.text),
    ...preferredEvidence(source).map((item) => item.text),
    source.articleMetadata?.description ?? "",
  ];
  for (const candidate of candidates) {
    const text = oneLine(candidate);
    if (!text || text === title || isSuppressedLibraryTitle(text) || (BOILERPLATE.test(text) && text.length < 120)) continue;
    return shorten(text, language === "zh" ? 180 : 220);
  }
  return "";
}

function understandingPointTexts(understanding: ArticleUnderstanding | null): string[] {
  return [...(understanding?.conclusions ?? []), ...(understanding?.findings ?? [])]
    .map((claim) => oneLine(claim.text))
    .filter(Boolean);
}

function dataLines(understanding: ArticleUnderstanding | null): string[] {
  return (understanding?.data ?? [])
    .map((item) => [item.name, item.sample, item.source, item.availability].map(oneLine).filter(Boolean).join(" · "))
    .filter(Boolean);
}

function uniqueTexts(values: string[], limit: number, exclude: Set<string>): string[] {
  const out: string[] = [];
  const seen = new Set(exclude);
  for (const value of values) {
    const text = oneLine(value);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function composeBrief(
  source: SavedSource,
  language: LibraryCardLanguage,
  fields: { title: string | null; kind: string; topics: string[]; summary: string },
): string {
  const labels = LABELS[language];
  const understanding = source.articleUnderstanding ?? null;
  const evidence = preferredEvidence(source);
  const storedEvidence = usableArticleEvidence(source);
  const lines: string[] = [];
  if (fields.title) lines.push(`**${fields.title}**`);
  lines.push(`- **${labels.type}**: ${fields.kind}`);
  if (fields.topics.length) lines.push(`- **${labels.topics}**: ${fields.topics.join(" · ")}`);
  if (fields.summary) lines.push(`- **${labels.summary}**: ${fields.summary}`);

  const summaryKey = fields.summary.toLowerCase();
  const points = uniqueTexts(understandingPointTexts(understanding), 4, new Set([summaryKey]));
  if (points.length) {
    lines.push(`- **${labels.keyPoints}**:`);
    for (const point of points) lines.push(`  - ${point}`);
  }
  const methods = uniqueTexts((understanding?.methods ?? []).map((claim) => claim.text), 2, new Set());
  if (methods.length) {
    lines.push(`- **${labels.methods}**:`);
    for (const method of methods) lines.push(`  - ${method}`);
  }
  const data = uniqueTexts(dataLines(understanding), 2, new Set());
  if (data.length) {
    lines.push(`- **${labels.data}**:`);
    for (const item of data) lines.push(`  - ${item}`);
  }
  const limitations = uniqueTexts([
    ...(understanding?.limitations ?? []).map((claim) => claim.text),
    ...(understanding?.gaps ?? []),
  ], 3, new Set());
  if (limitations.length) {
    lines.push(`- **${labels.limitations}**: ${limitations.join(language === "zh" ? "；" : "; ")}`);
  }
  if (!understanding && evidence.length) {
    lines.push(`- **${labels.excerpts}**:`);
    for (const item of uniqueTexts(evidence.map((entry) => entry.text), 3, new Set([summaryKey]))) lines.push(`  - ${item}`);
  }

  const note = oneLine(noteOf(source));
  if (note) lines.push(`- **${labels.note}**: ${note}`);
  if (storedEvidence.length) {
    const status = understanding ? (understanding.status === "complete" ? labels.complete : understanding.status === "partial" ? labels.partial : labels.unavailable) : labels.pending;
    lines.push(`- **${labels.evidence}**: ${storedEvidence.length} · ${labels.understanding}: ${status}`);
  } else {
    lines.push(`- **${labels.evidence}**: ${labels.noEvidence}`);
  }
  if (source.url) lines.push(`- **${labels.source}**: ${source.url}`);
  if (!fields.summary && !points.length) lines.push(`- **${labels.summary}**: ${labels.noSummary}`);
  const text = lines.join("\n");
  if (text.length <= 3600) return text;
  const cut = text.slice(0, 3600);
  const lastLine = cut.lastIndexOf("\n");
  return `${(lastLine > 300 ? cut.slice(0, lastLine) : cut).trim()}…`;
}

/** Stable hash of every input that can change the card, including a person-authored override. */
export function libraryCardFingerprint(source: SavedSource): string {
  const info = libraryCardTitle(source);
  const understanding = source.articleUnderstanding;
  const payload = {
    version: LIBRARY_CARD_VERSION,
    url: source.url,
    title: info.title,
    note: clean(noteOf(source)),
    tags: tagsOf(source),
    metadata: {
      description: source.articleMetadata?.description ?? null,
      accountName: source.articleMetadata?.accountName ?? null,
      author: source.articleMetadata?.author ?? null,
      publishedAt: source.articleMetadata?.publishedAt ?? null,
    },
    paper: source.articlePaper ? {
      title: source.articlePaper.title,
      venue: source.articlePaper.venue,
      year: source.articlePaper.year,
      authors: source.articlePaper.authors,
    } : null,
    understanding: understanding ? {
      status: understanding.status,
      contentPrimary: understanding.contentPrimary ?? null,
      contentTags: understanding.contentTags ?? [],
      summary: understanding.summary ?? null,
      keywords: understanding.keywords ?? [],
      researchQuestion: understanding.researchQuestion,
      conclusions: (understanding.conclusions ?? []).map((claim) => claim.text),
      findings: (understanding.findings ?? []).map((claim) => claim.text),
      methods: (understanding.methods ?? []).map((claim) => claim.text),
      limitations: (understanding.limitations ?? []).map((claim) => claim.text),
      data: (understanding.data ?? []).map((item) => [item.name, item.source, item.sample, Array.isArray(item.variables) ? item.variables : []]),
      entities: (understanding.entities ?? []).map((entity) => [entity.name, entity.kind]),
      gaps: understanding.gaps ?? [],
      language: understanding.language,
    } : null,
    evidence: usableArticleEvidence(source).map((item) => [item.id, item.section, item.text, item.sourceUrl]),
    // The cache describes the card a reader sees, so a manual correction invalidates it as well.
    override: source.libraryCardOverride ? {
      topics: source.libraryCardOverride.topics ?? null,
      summary: source.libraryCardOverride.summary ?? null,
      kind: source.libraryCardOverride.kind ?? null,
      brief: source.libraryCardOverride.brief ?? null,
      language: source.libraryCardOverride.language ?? null,
    } : null,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function buildLibraryCard(source: SavedSource, language: LibraryCardLanguage, now: number): LibraryCard {
  const info = libraryCardTitle(source);
  const kindId = libraryCardKind(source);
  const cardTopics = libraryCardTopics(source, language);
  const topics = cardTopics.map((topic) => topic.path);
  const summary = libraryCardSummary(source, language);
  const kind = contentPrimaryLabel(kindId, language);
  const brief = composeBrief(source, language, { title: info.title, kind, topics, summary });
  return {
    topics,
    summary,
    kind,
    brief,
    kindId,
    topicIds: cardTopics.map((topic) => topic.id),
    topicLabels: cardTopics.map((topic) => topic.label),
    language,
    version: LIBRARY_CARD_VERSION,
    fingerprint: libraryCardFingerprint(source),
    generatedAt: now,
    overridden: false,
    titleSuppressed: info.suppressed,
  };
}

function usableOverride(source: SavedSource, language: LibraryCardLanguage): LibraryCardOverride | null {
  const override = source.libraryCardOverride;
  if (!override || typeof override !== "object") return null;
  if (override.language && override.language !== language) return null;
  return override;
}

function overrideTopics(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string").map(oneLine).filter(Boolean).slice(0, 8);
}

function hasEffectiveOverride(source: SavedSource, language: LibraryCardLanguage): boolean {
  const override = usableOverride(source, language);
  return !!override
    && (override.topics !== undefined || override.summary !== undefined || override.kind !== undefined || override.brief !== undefined);
}

/** Apply person corrections over the generated card. Omitted fields keep their generated value. */
function applyLibraryCardOverride(source: SavedSource, language: LibraryCardLanguage, auto: LibraryCard): LibraryCard {
  const override = usableOverride(source, language);
  if (!override) return auto;

  const topics = overrideTopics(override.topics) ?? auto.topics;
  const summary = typeof override.summary === "string" ? oneLine(override.summary) : auto.summary;
  const kind = typeof override.kind === "string" && oneLine(override.kind) ? oneLine(override.kind) : auto.kind;
  const overridden = override.topics !== undefined || override.summary !== undefined || override.kind !== undefined || override.brief !== undefined;
  const kindId = typeof override.kind === "string" ? (contentPrimaryOf(override.kind) ?? auto.kindId) : auto.kindId;
  const brief = typeof override.brief === "string"
    ? override.brief
    : (override.summary !== undefined || override.kind !== undefined || override.topics !== undefined)
      ? composeBrief(source, language, { title: libraryCardTitle(source).title, kind, topics, summary })
      : auto.brief;
  return {
    ...auto,
    topics,
    summary,
    kind,
    brief,
    kindId,
    topicIds: override.topics !== undefined ? [] : auto.topicIds,
    topicLabels: override.topics !== undefined ? [] : auto.topicLabels,
    overridden,
  };
}

/**
 * Build one bilingual card from what is already saved. It reads the model's structured reading
 * first, then exact evidence excerpts, then page metadata and the person's note; it never invents a
 * fact or translates one. `language` selects labels and card prose, not the source language.
 */
export function libraryCard(source: SavedSource, language: LibraryCardLanguage = "zh"): LibraryCard {
  const cached = source.libraryCard;
  if (cached
    && cached.version === LIBRARY_CARD_VERSION
    && cached.language === language
    && Array.isArray(cached.topics)
    && typeof cached.summary === "string"
    && typeof cached.kind === "string"
    && typeof cached.brief === "string"
    && cached.overridden === hasEffectiveOverride(source, language)
    && cached.fingerprint === libraryCardFingerprint(source)) {
    return cached;
  }
  return applyLibraryCardOverride(source, language, buildLibraryCard(source, language, Date.now()));
}

/** Save a person-authored correction; generated backfills will keep it intact. */
export function setLibraryCardOverride(
  id: string,
  patch: Partial<Omit<LibraryCardOverride, "updatedAt">> | null,
): SavedSource | null {
  const store = db();
  const existing = store.savedSource(id);
  if (!existing) return null;
  if (patch === null) return store.putLibraryCardOverride(id, null);
  const previous = existing.libraryCardOverride ?? {};
  const override: LibraryCardOverride = {
    ...previous,
    ...patch,
    updatedAt: Date.now(),
  };
  if (patch.topics !== undefined) override.topics = overrideTopics(patch.topics) ?? [];
  if (patch.summary !== undefined) override.summary = oneLine(patch.summary);
  if (patch.kind !== undefined) override.kind = oneLine(patch.kind);
  if (patch.brief !== undefined) override.brief = patch.brief;
  return store.putLibraryCardOverride(id, override);
}

const MAX_SOURCES = 2000;
const DEFAULT_BATCH = 24;
const DEFAULT_ATTEMPTS = 3;

export interface LibraryCardBackfillOptions {
  /** Cards processed before yielding to the event loop; clamped to 1…200. */
  batchSize?: number;
  /** Failures allowed before a row waits for an explicit retry. */
  maxAttempts?: number;
  /** Clock seam for deterministic tests and delayed retries. */
  now?: number;
  /** Rebuild even when the fingerprint and language already match. */
  force?: boolean;
  /** Ignore an exhausted backoff and try failed rows again. */
  retryFailed?: boolean;
  /** Idle re-scan interval for sources saved after startup. 0 disables the timer. */
  pollMs?: number;
  /** Internal cooperative stop hook used by pause/stop. */
  shouldStop?: () => boolean;
}

export interface LibraryCardBackfillReport {
  scanned: number;
  written: number;
  skipped: number;
  failed: number;
  remaining: number;
  paused: boolean;
}

export interface LibraryCardBackfillState {
  phase: "idle" | "running" | "paused" | "stopped";
  lastReport: LibraryCardBackfillReport | null;
}

function emptyReport(): LibraryCardBackfillReport {
  return { scanned: 0, written: 0, skipped: 0, failed: 0, remaining: 0, paused: false };
}

function cardLanguage(source: SavedSource): LibraryCardLanguage {
  const stored = source.articleUnderstanding?.language;
  if (stored === "zh" || stored === "en") return stored;
  const info = libraryCardTitle(source);
  const sample = [
    info.title ?? "",
    source.articleUnderstanding?.summary ?? "",
    usableArticleEvidence(source).at(0)?.text ?? "",
    noteOf(source),
  ].join(" ");
  return articleLanguage(sample);
}

function cardIsFresh(source: SavedSource, language: LibraryCardLanguage, force: boolean): boolean {
  if (force) return false;
  const card = source.libraryCard;
  if (!card || !Array.isArray(card.topics)) return false;
  return card.version === LIBRARY_CARD_VERSION
    && card.language === language
    && card.fingerprint === libraryCardFingerprint(source);
}

function retryDelay(attempts: number): number {
  return Math.min(6 * 60 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

function isDue(source: SavedSource, now: number, maxAttempts: number, retryFailed: boolean): boolean {
  const job = source.libraryCardJob;
  if (!job) return true;
  if (job.status === "failed" && !retryFailed && job.attempts >= maxAttempts) {
    // New content is new input: retry after an exhausted failure only when the row changed since
    // that failure. An untouched row waits for resume({ retryFailed: true }) or force.
    return job.fingerprint != null && job.fingerprint !== libraryCardFingerprint(source);
  }
  return retryFailed || job.nextAt === null || job.nextAt <= now;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * One bounded local pass. Ready cards are skipped by fingerprint, so calling this on every startup
 * or on a timer is incremental; only changed rows pay the classification cost. A failed row keeps its
 * previous card and records an attempt, allowing a later call to retry after the backoff.
 */
export async function runLibraryCardBackfill(options: LibraryCardBackfillOptions = {}): Promise<LibraryCardBackfillReport> {
  const batchSize = Math.max(1, Math.min(options.batchSize ?? DEFAULT_BATCH, 200));
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_ATTEMPTS);
  const at = options.now ?? Date.now();
  const report = emptyReport();
  let sources: SavedSource[];
  try {
    sources = db().savedSources(MAX_SOURCES);
  } catch (err) {
    report.failed = 1;
    report.remaining = 1;
    lastReport = { ...report };
    return report;
  }
  // Oldest rows first: an old library is caught up before rows saved during this pass.
  sources.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  report.scanned = sources.length;
  const due: SavedSource[] = [];
  let notFresh = 0;
  let examined = 0;
  for (const source of sources) {
    const language = cardLanguage(source);
    if (!cardIsFresh(source, language, options.force === true)) {
      notFresh += 1;
      if (isDue(source, at, maxAttempts, options.retryFailed === true)) due.push(source);
      else report.skipped += 1;
    } else {
      report.skipped += 1;
    }
    examined += 1;
    if (examined % 100 === 0) await yieldToEventLoop();
  }
  for (const source of due.slice(0, batchSize)) {
    if (options.shouldStop?.()) {
      report.paused = true;
      break;
    }
    const language = cardLanguage(source);
    try {
      const card = applyLibraryCardOverride(source, language, buildLibraryCard(source, language, at));
      const job: LibraryCardJob = {
        status: "ready",
        attempts: source.libraryCardJob?.attempts ?? 0,
        nextAt: null,
        error: null,
        fingerprint: null,
        updatedAt: at,
      };
      const saved = db().patchLibraryCard(source.id, card, job);
      if (saved) report.written += 1;
      else report.failed += 1;
    } catch (err) {
      const attempts = (source.libraryCardJob?.attempts ?? 0) + 1;
      const message = err instanceof Error ? err.message : String(err);
      let fingerprint: string | null = null;
      try {
        fingerprint = libraryCardFingerprint(source);
      } catch {
        // Leave null: an unreadable row needs an explicit retry rather than an automatic one.
      }
      const job: LibraryCardJob = {
        status: attempts >= maxAttempts ? "failed" : "pending",
        attempts,
        nextAt: attempts >= maxAttempts ? null : at + retryDelay(attempts),
        error: message.slice(0, 500),
        fingerprint,
        updatedAt: at,
      };
      try {
        db().patchLibraryCard(source.id, source.libraryCard ?? null, job);
      } catch {
        // The row can disappear while a pass is running; the failure is still counted below.
      }
      report.failed += 1;
    }
    await yieldToEventLoop();
  }
  report.paused = report.paused || (options.shouldStop?.() ?? false);
  // A failed row still needs work (a retry or a person edit), so only successful writes leave the queue.
  report.remaining = Math.max(0, notFresh - report.written);
  lastReport = { ...report };
  return report;
}

let paused = false;
let stopped = false;
let activeRun: Promise<LibraryCardBackfillReport> | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let lastReport: LibraryCardBackfillReport | null = null;
let loopOptions: LibraryCardBackfillOptions = {};

function mergeReport(into: LibraryCardBackfillReport, from: LibraryCardBackfillReport): void {
  into.scanned += from.scanned;
  into.written += from.written;
  into.skipped += from.skipped;
  into.failed += from.failed;
  into.remaining = from.remaining;
  into.paused = from.paused;
}

function scheduleNext(): void {
  const pollMs = loopOptions.pollMs ?? 60_000;
  if (!(pollMs > 0) || stopped || paused) return;
  if (timer) clearTimeout(timer);
  const handle = setTimeout(() => {
    timer = null;
    void startLibraryCardBackfill(loopOptions);
  }, pollMs) as ReturnType<typeof setTimeout> & { unref?: () => void };
  handle.unref?.();
  timer = handle;
}

async function drain(): Promise<LibraryCardBackfillReport> {
  const aggregate = emptyReport();
  try {
    while (!paused && !stopped) {
      const report = await runLibraryCardBackfill({
        ...loopOptions,
        // The loop is the background drain: scan once per large slice rather than re-hashing the
        // whole Library every 24 cards. Pause is still checked between individual rows.
        batchSize: Math.max(loopOptions.batchSize ?? DEFAULT_BATCH, 200),
        shouldStop: () => paused || stopped || (loopOptions.shouldStop?.() ?? false),
      });
      mergeReport(aggregate, report);
      lastReport = { ...aggregate };
      if (paused || stopped || report.paused) break;
      // No writes means the remaining rows are waiting on a backoff or the store itself failed;
      // let the poll timer retry instead of spinning in a tight loop.
      if (report.written === 0) break;
      await yieldToEventLoop();
    }
  } catch {
    // A closed database or a startup race is not a reason to keep an unhandled rejection. The next
    // call (or restart) resumes from the durable per-row job state.
    aggregate.failed += 1;
    aggregate.remaining += 1;
    lastReport = { ...aggregate };
  }
  scheduleNext();
  return lastReport ?? aggregate;
}

/**
 * Startup hook. It performs a bounded pass immediately and keeps rescanning at `pollMs` so a source
 * saved after startup is picked up without changing the save path. Call it once after the Store is
 * open: `void startLibraryCardBackfill({ pollMs: 60_000 })`.
 */
export function startLibraryCardBackfill(options: LibraryCardBackfillOptions = {}): Promise<LibraryCardBackfillReport> {
  loopOptions = { ...loopOptions, ...options };
  paused = false;
  stopped = false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (activeRun) return activeRun;
  activeRun = drain().finally(() => {
    activeRun = null;
  });
  return activeRun;
}

/** Stop between rows; completed cards and per-row job state remain durable. */
export function pauseLibraryCardBackfill(): LibraryCardBackfillState {
  paused = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  return libraryCardBackfillState();
}

/** Resume from the durable row state, optionally retrying exhausted failures immediately. */
export function resumeLibraryCardBackfill(options: LibraryCardBackfillOptions = {}): Promise<LibraryCardBackfillReport> {
  loopOptions = { ...loopOptions, ...options };
  return startLibraryCardBackfill({ retryFailed: true, ...options });
}

/** Stop the idle timer as well as the current pass; used by shutdown hooks. */
export function stopLibraryCardBackfill(): LibraryCardBackfillState {
  stopped = true;
  paused = false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  return libraryCardBackfillState();
}

export function libraryCardBackfillState(): LibraryCardBackfillState {
  return {
    phase: paused ? "paused" : stopped ? "stopped" : activeRun ? "running" : "idle",
    lastReport,
  };
}
