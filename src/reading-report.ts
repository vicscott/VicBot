import { contentCoverage, type ContentCoverage } from "./content-coverage";
import { contentPrimaryLabel } from "./content-plan";
import { paperAttribution, paperIdentity } from "./paper-attribution";
import { articleLanguage, type ArticleLanguage } from "./article-language";
import type { ArticleClaim, ArticleEntity, ArticleEvidence, ArticleMemoryStatus, ArticleUnderstanding, DataDescription, SavedSource } from "./types";

const MAX_COMPACT_BYTES = 1800;
const WECHAT_HOST = /(?:^|\.)weixin\.qq\.com$/i;

/** Delivery grades are optional on older readings; only a valid explicit value changes the renderer. */
export type ReadingDeliveryLevel = "complete" | "partial" | "summary_only" | "unavailable";

interface GradedArticleUnderstanding extends ArticleUnderstanding {
  deliveryLevel?: ReadingDeliveryLevel;
  omittedFields?: string[];
}

/** These are internal boundary sentences, not findings. Never render them as a limitation. */
const BOUNDARY_GAPS = new Set([
  "未提供或未读取论文原文；公众号转述不能当作论文原文或全文。",
  "以下内容来自公众号转述、混合证据或解读，不属于论文原文，未经论文原文核实。",
  "No paper text was provided or read; the shared article's account is not the paper or its full text.",
  "This content comes from the shared article, mixed evidence or commentary; it is not the paper and was not verified against it.",
]);
const GENERIC_GAP = /^(?:所提供材料未说明[。.]?|资料未说明[。.]?|未说明[。.]?|not stated(?: in the supplied material)?[.!]?|unknown|n\/a|不适用[。]?)$/iu;
const MECHANICAL_PREFIX = /^(?:(?:公众号转述或混合引用|公众号转述|转述或混合引用|混合引用|论文原文|论文摘录|原文摘录|原文|来源转述|公众号观点|公众号评论|VicBot\s*点评|VicBot\s*评论)\s*[·•:：\-—–]\s*|(?:来源转述称|据来源转述|据公众号转述|公众号称|原文称)\s*[，,:：]?\s*)/iu;

const MEMORY_LABELS: Record<ArticleLanguage, Record<ArticleMemoryStatus["status"], string>> = {
  zh: {
    pending: "等待保存并验证",
    review: "记忆建议在收件箱等待确认",
    saved: "已保存到长期记忆",
    verified: "已记忆",
    failed: "记忆失败",
    disabled: "已保存，已停止用于召回",
    not_requested: "本次未要求长期记忆",
  },
  en: {
    pending: "Waiting to save and verify",
    review: "Suggested memory awaiting review in the memory inbox",
    saved: "Saved to long-term memory",
    verified: "Remembered",
    failed: "Memory failed",
    disabled: "Saved; excluded from recall",
    not_requested: "Long-term memory was not requested",
  },
};

const DELIVERY_LEVELS = new Set<ReadingDeliveryLevel>(["complete", "partial", "summary_only", "unavailable"]);

const FIELD_KEYS: Record<string, string> = {
  summary: "summary", "摘要": "summary",
  researchquestion: "researchQuestion", question: "researchQuestion", "研究问题": "researchQuestion",
  conclusions: "conclusions", conclusion: "conclusions", "结论": "conclusions",
  methods: "methods", method: "methods", "方法": "methods",
  data: "data", "数据": "data",
  findings: "findings", finding: "findings", "发现": "findings",
  limitations: "limitations", limitation: "limitations", "局限": "limitations",
  wechatcommentary: "wechatCommentary", "公众号评论": "wechatCommentary",
  vicbotcommentary: "vicbotCommentary", "vicbot点评": "vicbotCommentary",
  entities: "entities", entity: "entities", "实体": "entities",
  keywords: "keywords", "关键词": "keywords",
  authors: "authors", author: "authors", "作者": "authors",
  affiliations: "affiliations", affiliation: "affiliations", "单位": "affiliations",
  gaps: "gaps", gap: "gaps", "资料缺口": "gaps",
};

const FIELD_LABELS: Record<ArticleLanguage, Record<string, string>> = {
  zh: {
    summary: "摘要", researchQuestion: "研究问题", conclusions: "结论", methods: "方法", data: "数据",
    findings: "发现", limitations: "局限", wechatCommentary: "公众号评论", vicbotCommentary: "VicBot 点评",
    entities: "实体", keywords: "关键词", authors: "作者", affiliations: "单位", gaps: "资料缺口",
  },
  en: {
    summary: "summary", researchQuestion: "research question", conclusions: "conclusions", methods: "methods", data: "data",
    findings: "findings", limitations: "limitations", wechatCommentary: "WeChat commentary", vicbotCommentary: "VicBot commentary",
    entities: "entities", keywords: "keywords", authors: "authors", affiliations: "affiliations", gaps: "gaps",
  },
};

type PaperMetadata = NonNullable<SavedSource["articlePaper"]>;

interface ReadingModel {
  language: ArticleLanguage;
  deliveryLevel: ReadingDeliveryLevel | null;
  omittedFields: string[];
  omittedFieldKeys: string[];
  articleTitle: string;
  paperTitle: string;
  headline: string;
  byline: string;
  coverage: ContentCoverage;
  scope: string;
  reading: ArticleUnderstanding | null;
  paper: ArticleUnderstanding;
  shared: ArticleUnderstanding;
  evidence: ArticleEvidence[];
  gaps: string[];
  paperMeta: PaperMetadata | null;
  paperAuthors: string[];
  firstAuthor: string;
  correspondingAuthors: string[];
  affiliations: string[];
  firstAffiliation: string;
  doi: string;
  citation: string;
  articleLink: string | null;
  paperLink: string | null;
  sourceLink: string | null;
  memory: string;
  conclusions: string[];
  contentType: string;
  summary: string;
  entities: ArticleEntity[];
}

function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function stripMechanicalPrefix(value: string): string {
  let text = value;
  for (let i = 0; i < 3; i++) {
    const next = text.replace(MECHANICAL_PREFIX, "").trim();
    if (next === text) break;
    text = next;
  }
  return text;
}

/** Collapse whitespace, strip renderer prefixes, and remove repeated or dangling punctuation. */
function tidy(value: unknown): string {
  let text = oneLine(value);
  for (let i = 0; i < 3; i++) {
    text = text.replace(/^[·•\-—–:：;；,，、\s]+/u, "");
    const next = stripMechanicalPrefix(text);
    if (next === text) break;
    text = next;
  }
  text = text.replace(/\s+([，。；：、！？,.!?;:])/gu, "$1");
  text = text.replace(/([，。；：、！？,.!?;:])\1+/gu, "$1");
  text = text.replace(/[；;，,、]\s*([。.!！?？])/gu, "$1");
  text = text.replace(/[；;，,、：:]+$/u, "");
  return text.trim();
}

/** Read-aloud text always ends with one terminal mark, never with a semicolon or doubled period. */
function sentence(value: unknown, language: ArticleLanguage = "zh"): string {
  const text = tidy(value);
  if (!text) return "";
  const terminal = /[。！？.!?]$/u.test(text) ? text.slice(-1) : language === "en" ? "." : "。";
  const body = text.replace(/[。！？.!?]+$/u, "");
  return body ? `${body}${terminal}` : "";
}

function textKey(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function uniqueTexts(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const text = tidy(value);
    if (!text) continue;
    const key = textKey(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function stringIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) continue;
    const id = item.trim();
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return uniqueTexts(value.filter((item): item is string => typeof item === "string"))
    .filter((text) => !BOUNDARY_GAPS.has(text) && !GENERIC_GAP.test(text));
}

function fieldKey(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_\-]+/gu, "");
}

/** Read an optional delivery grade from a record persisted before the field existed. */
export function readingDeliveryLevel(reading: ArticleUnderstanding | null | undefined): ReadingDeliveryLevel | null {
  const raw = reading && typeof reading === "object" ? (reading as GradedArticleUnderstanding).deliveryLevel : undefined;
  if (typeof raw === "string" && DELIVERY_LEVELS.has(raw as ReadingDeliveryLevel)) return raw as ReadingDeliveryLevel;
  // A failed reading has always carried `status: "unavailable"`; render that honestly even before
  // the optional delivery grade is backfilled.
  return reading?.status === "unavailable" ? "unavailable" : null;
}

/** Canonical field keys the reading itself declared unavailable. */
export function omittedReadingFieldKeys(reading: ArticleUnderstanding | null | undefined): string[] {
  const raw = reading && typeof reading === "object" ? (reading as GradedArticleUnderstanding).omittedFields : undefined;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = FIELD_KEYS[fieldKey(item)];
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

/** Human labels for the fields the reading itself declared unavailable, in the requested language. */
export function omittedReadingFieldLabels(reading: ArticleUnderstanding | null | undefined, language: ArticleLanguage): string[] {
  return omittedReadingFieldKeys(reading).map((key) => FIELD_LABELS[language][key]).filter((label): label is string => !!label);
}

function doiKey(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//u, "")
    .replace(/^doi\s*[:：]\s*/iu, "")
    .trim();
}

/**
 * Bibliographic metadata is trusted only while it still identifies one coherent paper. A title, DOI
 * or author list that conflicts with the saved article's own identifier is not rendered as paper
 * metadata; it must not become a claim about a paper the reading does not cover.
 */
export function trustedPaperMetadata(source: SavedSource): PaperMetadata | null {
  const paper = source.articlePaper;
  if (!paper) return null;
  if (paperIdentity(paper, source.articleEvidence ?? []).status === "conflict") return null;
  const present = !!contentText(paper.title)
    || !!contentText(paper.doi) || !!contentText(paper.pmid) || !!contentText(paper.arxiv)
    || !!contentText(paper.venue) || paper.year != null
    || (Array.isArray(paper.authors) && paper.authors.length > 0);
  if (!present) return null;
  const paperUrl = httpUrl(paper.url);
  const articleUrls = [httpUrl(source.url), httpUrl(source.articleUrl)].filter((value): value is string => !!value);
  if (paperUrl && articleUrls.includes(paperUrl)) return null;
  const paperDoi = doiKey(paper.doi);
  const savedDois = [doiKey(source.doi), doiKey(source.articleRecovery?.selected?.doi)].filter(Boolean);
  if (paperDoi && savedDois.some(doi => doi !== paperDoi)) return null;
  return paper;
}

/** Empty and generic absence text adds noise, not a reading. */
function contentText(value: unknown): string {
  const text = tidy(value);
  if (!text || BOUNDARY_GAPS.has(text) || GENERIC_GAP.test(text)) return "";
  return text;
}

function claimList(value: unknown): ArticleClaim[] {
  if (!Array.isArray(value)) return [];
  const out: ArticleClaim[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const row = item as { text?: unknown; evidenceIds?: unknown };
    const text = contentText(row.text);
    if (!text) continue;
    out.push({ text, evidenceIds: stringIds(row.evidenceIds) });
  }
  return out;
}

function dataList(value: unknown): DataDescription[] {
  if (!Array.isArray(value)) return [];
  const out: DataDescription[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const name = contentText(row.name) || null;
    const source = contentText(row.source) || null;
    const sample = contentText(row.sample) || null;
    const variables = stringList(row.variables).filter((value) => !BOUNDARY_GAPS.has(value) && !GENERIC_GAP.test(value));
    const availability = contentText(row.availability) || null;
    const evidenceIds = stringIds(row.evidenceIds);
    if (!name && !source && !sample && !variables.length && !availability) continue;
    out.push({ name, source, sample, variables, availability, evidenceIds });
  }
  return out;
}

function meaningfulGap(value: string): boolean {
  const text = tidy(value);
  if (!text) return false;
  if (BOUNDARY_GAPS.has(text) || GENERIC_GAP.test(text)) return false;
  return true;
}

function entityList(value: unknown): ArticleEntity[] {
  if (!Array.isArray(value)) return [];
  const kinds = new Set(["person", "organization", "place", "work", "dataset", "product", "event", "other"]);
  const out: ArticleEntity[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const row = item as Partial<ArticleEntity>;
    const name = contentText(row.name);
    if (!name || typeof row.kind !== "string" || !kinds.has(row.kind)) continue;
    out.push({ name, kind: row.kind as ArticleEntity["kind"], evidenceIds: stringIds(row.evidenceIds) });
  }
  return out;
}

function normalizeReading(source: SavedSource): ArticleUnderstanding | null {
  const raw = source.articleUnderstanding as Partial<ArticleUnderstanding> | null | undefined;
  if (!raw || typeof raw !== "object") return null;
  const status = raw.status === "complete" || raw.status === "partial" || raw.status === "unavailable" || raw.status === "pending"
    ? raw.status
    : "partial";
  return {
    status,
    ...(typeof raw.contentPrimary === "string" ? { contentPrimary: raw.contentPrimary as ArticleUnderstanding["contentPrimary"] } : {}),
    contentTags: stringList(raw.contentTags),
    summary: contentText(raw.summary) || null,
    summaryEvidenceIds: stringIds(raw.summaryEvidenceIds),
    entities: entityList(raw.entities),
    researchQuestion: contentText(raw.researchQuestion) || null,
    researchQuestionEvidenceIds: stringIds(raw.researchQuestionEvidenceIds),
    conclusions: claimList(raw.conclusions),
    methods: claimList(raw.methods),
    data: dataList(raw.data),
    findings: claimList(raw.findings),
    limitations: claimList(raw.limitations),
    wechatCommentary: claimList(raw.wechatCommentary),
    vicbotCommentary: claimList(raw.vicbotCommentary),
    firstAuthor: contentText(raw.firstAuthor) || null,
    correspondingAuthors: stringList(raw.correspondingAuthors),
    affiliations: stringList(raw.affiliations),
    firstAffiliation: contentText(raw.firstAffiliation) || null,
    authorEvidenceIds: stringIds(raw.authorEvidenceIds),
    language: "zh",
    briefText: null,
    briefGeneratedAt: null,
    keywords: stringList(raw.keywords),
    evidenceIds: stringIds(raw.evidenceIds),
    gaps: stringList(raw.gaps).filter(meaningfulGap),
    generatedAt: typeof raw.generatedAt === "number" && Number.isFinite(raw.generatedAt) ? raw.generatedAt : null,
  };
}

function emptyReading(): ArticleUnderstanding {
  return {
    status: "unavailable",
    contentTags: [],
    summary: null,
    summaryEvidenceIds: [],
    entities: [],
    researchQuestion: null,
    researchQuestionEvidenceIds: [],
    conclusions: [],
    methods: [],
    data: [],
    findings: [],
    limitations: [],
    wechatCommentary: [],
    vicbotCommentary: [],
    firstAuthor: null,
    correspondingAuthors: [],
    affiliations: [],
    firstAffiliation: null,
    authorEvidenceIds: [],
    language: "zh",
    briefText: null,
    briefGeneratedAt: null,
    keywords: [],
    evidenceIds: [],
    gaps: [],
    generatedAt: null,
  };
}

function evidenceOf(source: SavedSource): ArticleEvidence[] {
  if (!Array.isArray(source.articleEvidence)) return [];
  const out: ArticleEvidence[] = [];
  for (const item of source.articleEvidence) {
    if (!item || typeof item !== "object") continue;
    const row = item as Partial<ArticleEvidence>;
    if (typeof row.id !== "string" || typeof row.section !== "string" || typeof row.sourceUrl !== "string" || typeof row.text !== "string") continue;
    const id = row.id.trim();
    const text = row.text.trim();
    if (!id || !text) continue;
    out.push({ id, section: row.section.trim(), sourceUrl: row.sourceUrl.trim(), text });
  }
  return out;
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function isWechatUrl(value: string | null): boolean {
  if (!value) return false;
  try {
    return WECHAT_HOST.test(new URL(value).hostname);
  } catch {
    return false;
  }
}

function articleLinkOf(source: SavedSource): string | null {
  const article = httpUrl(source.articleUrl);
  if (article && isWechatUrl(article)) return article;
  const url = httpUrl(source.url);
  if (url && isWechatUrl(url)) return url;
  return article ?? url;
}

function memoryLabel(status: ArticleMemoryStatus["status"] | null | undefined, language: ArticleLanguage = "zh"): string {
  if (!status) return language === "zh" ? "尚未记忆" : "Not remembered";
  return MEMORY_LABELS[language][status] ?? (language === "zh" ? "尚未记忆" : "Not remembered");
}

/** How much could actually be read, stated without ever implying a full-text read. */
function scopeSentence(coverage: ContentCoverage, language: ArticleLanguage = "zh"): string {
  const zh = language === "zh";
  const sourceText = zh ? coverage.label.includes("＋来源正文") : /\+ source text/i.test(coverage.label);
  switch (coverage.level) {
    case "abstract":
      if (zh) return sourceText ? "本次读到论文摘要和公众号正文，未读论文全文。" : "本次读到论文摘要，未读论文全文。";
      return sourceText
        ? "This reading covers the paper abstract and the WeChat article text; the full paper was not read."
        : "This reading covers the paper abstract only; the full paper was not read.";
    case "paper-excerpts":
      if (zh) return sourceText ? "本次读到论文摘录和公众号正文，未读论文全文。" : "本次读到论文摘录，未读论文全文。";
      return sourceText
        ? "This reading covers bounded paper excerpts and the WeChat article text; the full paper was not read."
        : "This reading covers bounded paper excerpts only; the full paper was not read.";
    case "source":
      if (zh) {
        if (coverage.label.startsWith("仅保存链接")) return "本次只保存了链接或题录，未读正文或全文。";
        if (coverage.label.includes("来源图片文字")) return "本次只读到从来源图片识别出的文字，未读页面正文或全文；图片识别结果未经核验。";
        if (coverage.label.includes("来源正文与图片文字")) return "本次读到公众号正文和从来源图片识别出的文字，未读论文原文或全文。";
        return "本次读到公众号来源正文，未读论文原文或全文。";
      }
      if (coverage.label.startsWith("Saved link only")) return "Only the saved link or metadata was available; no body or full text was read.";
      if (coverage.label.includes("Source image text")) return "Only text read from the source images was available; the page body and full text were not read, and image recognition was not verified.";
      if (coverage.label.includes("Source text and image text")) return "The WeChat article text and text read from its images were available; the paper itself and its full text were not read.";
      return "Only the shared source text was read; the paper itself and its full text were not read.";
    case "metadata":
      return zh ? "本次只有题录信息，未读正文或全文。" : "Only bibliographic metadata was available; no body or full text was read.";
  }
}

function formatData(item: DataDescription, language: ArticleLanguage = "zh"): string {
  const parts: string[] = [];
  if (item.name) parts.push(item.name);
  if (item.source) parts.push(item.source);
  if (item.sample) parts.push(item.sample);
  if (item.variables.length) parts.push(`${language === "zh" ? "变量" : "Variables"}：${item.variables.join(language === "zh" ? "、" : ", ")}`);
  if (item.availability) parts.push(`${language === "zh" ? "获取" : "Access"}：${item.availability}`);
  return parts.join(" · ");
}

function conclusionFallback(reading: ArticleUnderstanding | null, language: ArticleLanguage = "zh"): string {
  if (!reading) return language === "zh" ? "尚未形成结构化阅读。" : "No structured reading is available yet.";
  if (reading.status === "pending") return language === "zh" ? "结构化阅读仍在进行，暂无可核实结论。" : "The structured reading is still in progress; no verifiable conclusion is available yet.";
  return language === "zh" ? "现有材料没有形成可核实的结论。" : "The supplied material did not yield a verifiable conclusion.";
}

/** A claim is usable only when it carries a citation; when evidence exists, the id must resolve. */
function citedClaim(claim: ArticleClaim, allowed: Set<string>): boolean {
  if (!claim.evidenceIds.length) return false;
  return allowed.size === 0 || claim.evidenceIds.some((id) => allowed.has(id));
}

function citedClaims(claims: ArticleClaim[], allowed: Set<string>): ArticleClaim[] {
  return claims.filter((claim) => citedClaim(claim, allowed));
}

function citedData(data: DataDescription[], allowed: Set<string>): DataDescription[] {
  return data.filter((item) => item.evidenceIds.length > 0 && (allowed.size === 0 || item.evidenceIds.some((id) => allowed.has(id))));
}

function citedSummary(reading: ArticleUnderstanding | null, allowed: Set<string>): string {
  if (!reading?.summary) return "";
  const ids = reading.summaryEvidenceIds ?? [];
  if (!ids.length) return "";
  if (allowed.size && !ids.some((id) => allowed.has(id))) return "";
  return contentText(reading.summary);
}

function hasClaims(reading: ArticleUnderstanding): boolean {
  return !!reading.researchQuestion
    || reading.conclusions.length > 0
    || reading.methods.length > 0
    || reading.data.length > 0
    || reading.findings.length > 0
    || reading.limitations.length > 0;
}

function buildModel(source: SavedSource, language: ArticleLanguage): ReadingModel {
  const reading = normalizeReading(source);
  const evidence = evidenceOf(source);
  const attribution = reading ? paperAttribution(reading, evidence) : null;
  const paper = attribution?.paper ?? emptyReading();
  const shared = attribution?.shared ?? emptyReading();

  const meta = source.articleMetadata ?? null;
  const paperMeta = trustedPaperMetadata(source);
  const articleTitle = contentText(meta?.title) || contentText(source.title);
  const paperTitle = contentText(paperMeta?.title);
  const headline = articleTitle || paperTitle || (language === "zh" ? "微信文章" : "WeChat article");
  const bylineParts = stringList([
    contentText(meta?.accountName) || contentText(meta?.accountAlias),
    meta?.author ?? "",
    meta?.publishedAt?.slice(0, 10) ?? "",
  ]);
  const byline = bylineParts.length ? `${language === "zh" ? "公众号" : "WeChat"}：${bylineParts.join(" · ")}` : "";
  const coverage = contentCoverage(source, language);

  const catalogAuthors = paperMeta?.authors?.length ? [] : Array.isArray(source.authors) ? source.authors : [];
  const paperAuthors = stringList([
    ...catalogAuthors,
    ...(paperMeta?.authors ?? []),
    ...(paper.firstAuthor ? [paper.firstAuthor] : []),
    ...paper.correspondingAuthors,
  ]);
  const firstAuthor = contentText(paperMeta?.firstAuthor) || paper.firstAuthor || paperAuthors[0] || "";
  const correspondingAuthors = stringList(paperMeta?.correspondingAuthors?.length
    ? paperMeta.correspondingAuthors
    : paper.correspondingAuthors);
  const affiliations = stringList(paperMeta?.affiliations?.length ? paperMeta.affiliations : paper.affiliations);
  const firstAffiliation = contentText(paperMeta?.firstAffiliation) || paper.firstAffiliation || "";
  const doi = contentText(paperMeta?.doi ?? source.doi);
  const year = paperMeta?.year ?? source.year;
  const volume = contentText(paperMeta?.volume);
  const issue = contentText(paperMeta?.issue);
  const volumeIssue = volume ? `${volume}${issue ? `(${issue})` : ""}` : "";
  const citation = [
    contentText(paperMeta?.venue ?? source.venue),
    year == null ? "" : String(year),
    volumeIssue,
    contentText(paperMeta?.pages),
  ].filter(Boolean).join(" · ");

  const articleLink = articleLinkOf(source);
  const rawPaperLink = httpUrl(paperMeta?.url);
  const doiLink = doi ? `https://doi.org/${doi}` : null;
  const paperLink = rawPaperLink && !isWechatUrl(rawPaperLink) && rawPaperLink !== articleLink
    ? rawPaperLink
    : doiLink && doiLink !== articleLink ? doiLink : null;
  const rawSourceLink = httpUrl(source.url);
  const sourceLink = rawSourceLink && rawSourceLink !== articleLink && rawSourceLink !== paperLink ? rawSourceLink : null;

  const conclusions = uniqueTexts([
    ...paper.conclusions.map((claim) => claim.text),
    ...shared.conclusions.map((claim) => claim.text),
  ]);

  return {
    language,
    deliveryLevel: readingDeliveryLevel(source.articleUnderstanding),
    omittedFields: omittedReadingFieldLabels(source.articleUnderstanding, language),
    omittedFieldKeys: omittedReadingFieldKeys(source.articleUnderstanding),
    articleTitle,
    paperTitle,
    headline,
    byline,
    coverage,
    scope: scopeSentence(coverage, language),
    reading,
    paper,
    shared,
    evidence,
    gaps: reading?.gaps ?? [],
    paperMeta,
    paperAuthors,
    firstAuthor,
    correspondingAuthors,
    affiliations,
    firstAffiliation,
    doi,
    citation,
    articleLink,
    paperLink,
    sourceLink,
    memory: memoryLabel(source.articleMemory?.status, language),
    conclusions,
    contentType: reading?.contentPrimary ?? "",
    summary: reading?.summary ?? "",
    entities: reading?.entities ?? [],
  };
}

class TextSeen {
  private keys = new Set<string>();

  take(values: string[], limit = Number.POSITIVE_INFINITY): string[] {
    const out: string[] = [];
    for (const value of values) {
      const text = tidy(value);
      const key = textKey(text);
      if (!key || this.keys.has(key)) continue;
      this.keys.add(key);
      out.push(text);
      if (out.length >= limit) break;
    }
    return out;
  }

  takeData(values: DataDescription[]): DataDescription[] {
    const out: DataDescription[] = [];
    for (const item of values) {
      const text = formatData(item);
      const key = textKey(text);
      if (!key || this.keys.has(key)) continue;
      this.keys.add(key);
      out.push(item);
    }
    return out;
  }
}

function block(label: string, rows: string[]): string[] {
  const present = rows.filter(Boolean);
  if (!present.length) return [];
  return [`${label}：`, ...present.map((row) => `- ${row}`)];
}

function paperAnchor(model: ReadingModel): string | null {
  if (!model.paper.evidenceIds.length) return null;
  const paperIds = new Set(model.paper.evidenceIds);
  const byId = new Map(model.evidence.map((item) => [item.id, item]));
  for (const claim of model.shared.wechatCommentary) {
    for (const id of claim.evidenceIds) {
      if (!paperIds.has(id)) continue;
      const text = contentText(byId.get(id)?.text);
      if (text) return clipBytes(text, 600);
    }
  }
  return null;
}

function clipBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  if (maxBytes <= 3) return "";
  const budget = maxBytes - 3;
  let out = "";
  let used = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8");
    if (used + size > budget) break;
    out += character;
    used += size;
  }
  out = out.trimEnd();
  const boundary = Math.max(
    out.lastIndexOf("。"), out.lastIndexOf("！"), out.lastIndexOf("？"),
    out.lastIndexOf("；"), out.lastIndexOf("，"), out.lastIndexOf("、"),
    out.lastIndexOf("; "), out.lastIndexOf(". "), out.lastIndexOf(", "),
    out.lastIndexOf(" "),
  );
  if (boundary >= Math.floor(out.length * 0.65)) {
    const character = out[boundary] ?? "";
    const include = /[。！？；，、.;,]/u.test(character) ? 1 : 0;
    out = out.slice(0, boundary + include).trimEnd();
  }
  return `${out}…`;
}

function reportText(language: ArticleLanguage) {
  const zh = language === "zh";
  return {
    zh,
    title: (value: string) => zh ? `《${value}》` : `“${value}”`,
    contentType: zh ? "内容类型" : "Content type",
    summary: zh ? "内容摘要" : "Summary",
    conclusions: zh ? "结论" : "Conclusions",
    paperConclusion: zh ? "论文结论" : "Paper conclusion",
    sharedConclusion: zh ? "公众号转述的结论" : "WeChat account's conclusion",
    readingScope: zh ? "阅读范围" : "Reading scope",
    question: zh ? "研究问题" : "Research question",
    data: zh ? "数据" : "Data",
    method: zh ? "方法" : "Methods",
    paperExcerpts: zh ? "原文摘录" : "Paper excerpts",
    shared: zh ? "公众号转述" : "WeChat account",
    dataMethods: zh ? "数据和方法" : "Data and methods",
    findings: zh ? "发现" : "Findings",
    limitations: zh ? "局限" : "Limitations",
    gaps: zh ? "资料缺口" : "Information gaps",
    comparison: zh ? "公众号观点与原文对照" : "WeChat commentary vs the paper",
    wechatView: zh ? "公众号观点" : "WeChat commentary",
    paperCorrespondence: zh ? "原文对应" : "Paper correspondence",
    noPaperCompare: zh ? "未读论文原文，无法对照。" : "The paper itself was not read, so no comparison is possible.",
    noDirect: zh ? "现有论文摘录没有直接对应以上观点的句子。" : "The available paper excerpts contain no sentence directly matching that commentary.",
    supported: zh ? "只有引用论文证据的内容可视为原文支持；其余属于公众号的延伸或评论。" : "Only claims citing paper evidence count as paper support; everything else is the WeChat account's extension or commentary.",
    retold: zh ? "公众号说法只能视为转述，不能当作论文结论。" : "The WeChat account's wording is a retelling only, not a paper conclusion.",
    noSeparate: zh ? "本次没有单独列出的公众号评论；公众号观点与转述已在上文各节单列。" : "No separate WeChat commentary was extracted; its views and retelling remain under the source labels above.",
    seeAbove: zh ? "见上文“原文摘录”中的论文内容。" : "See the paper excerpts labelled above.",
    noSeparateNone: zh ? "本次没有可分离的公众号评论。" : "No separable WeChat commentary was identified.",
    vicbot: "VicBot 点评",
    entities: zh ? "实体" : "Entities",
    paperInfo: zh ? "论文信息" : "Paper information",
    paper: zh ? "论文" : "Paper",
    noPaperRecord: zh ? "本次没有可确认的论文题录。" : "No confirmed bibliographic record is available.",
    authors: zh ? "作者" : "Authors",
    corresponding: zh ? "通讯作者" : "Corresponding authors",
    affiliations: zh ? "单位" : "Affiliations",
    venue: zh ? "出处" : "Publication",
    paperLink: zh ? "论文链接" : "Paper link",
    wechatOriginal: zh ? "公众号原文" : "WeChat article",
    originalLink: zh ? "原文链接" : "Original link",
    sourceLink: zh ? "资料链接" : "Source link",
    memory: zh ? "记忆" : "Memory",
    deliveryLimits: zh ? "交付限制" : "Delivery limits",
    omitted: zh ? "未提供" : "Omitted",
    partialNotice: zh ? "本次只交付已有证据支持的部分内容；缺失字段没有补写。" : "This delivery contains only the fields supported by the available evidence; missing fields were not filled in.",
    summaryOnlyNotice: zh ? "本次仅交付可核实的摘要；未提供详细字段。" : "Only an evidence-backed summary was delivered; detailed fields were not provided.",
    unavailableNotice: zh ? "本次未能形成可核实的阅读，未摘写正文内容。" : "No verifiable reading was produced; no source text was paraphrased.",
    noSummary: zh ? "本次没有可核实的摘要。" : "No evidence-backed summary is available.",
    bibliographicSource: zh ? "题录来源" : "Bibliographic source",
    savedPaperMetadata: zh ? "已保存论文元数据（不是全文证据）" : "Saved paper metadata (not full-text evidence)",
    source: zh ? "来源" : "Source",
    evidenceScopeLabel: zh ? "证据范围" : "Evidence scope",
    evidenceScope: (count: number) => zh ? `已保存 ${count} 条摘录。` : `${count} saved excerpt(s).`,
  };
}

function reportTextForModel(model: ReadingModel) {
  const text = reportText(model.language);
  const practical = !!model.contentType && model.contentType !== "paper" && model.contentType !== "review";
  if (!practical) return text;
  return text.zh
    ? { ...text, conclusions: "要点", method: "步骤与做法", findings: "详细信息", data: "相关信息", question: "主题", limitations: "需要注意", dataMethods: "相关信息与做法" }
    : { ...text, conclusions: "Key points", method: "Steps and practice", findings: "Details", data: "Relevant information", question: "Topic", limitations: "Caveats", dataMethods: "Relevant information and practice" };
}

/** A bibliographic block shared by every full report; it never speaks for the article's reading. */
function paperInfoRows(model: ReadingModel, text: ReturnType<typeof reportText>, partial: boolean): string[] {
  const authors = uniqueTexts([
    ...(model.firstAuthor ? [model.firstAuthor] : []),
    ...model.paperAuthors,
    ...model.correspondingAuthors,
  ]);
  const pmid = contentText(model.paperMeta?.pmid);
  const arxiv = contentText(model.paperMeta?.arxiv);
  const rows: string[] = [];
  if (model.paperTitle) rows.push(`${text.paper}：${model.paperTitle}`);
  if (authors.length) rows.push(`${text.authors}：${authors.join(text.zh ? "、" : ", ")}`);
  if (model.correspondingAuthors.length) rows.push(`${text.corresponding}：${model.correspondingAuthors.join(text.zh ? "、" : ", ")}`);
  const affiliations = model.affiliations.length ? model.affiliations : model.firstAffiliation ? [model.firstAffiliation] : [];
  if (affiliations.length) rows.push(`${text.affiliations}：${affiliations.join(text.zh ? "；" : "; ")}`);
  if (model.citation) rows.push(`${text.venue}：${model.citation}`);
  if (model.doi) rows.push(`DOI：${model.doi}`);
  if (pmid) rows.push(`PMID：${pmid}`);
  if (arxiv) rows.push(`arXiv：${arxiv}`);
  if (model.paperLink) rows.push(`${text.paperLink}：${model.paperLink}`);
  if (model.paperMeta && rows.length) rows.push(`${text.bibliographicSource}：${text.savedPaperMetadata}${text.zh ? "。" : "."}`);
  if (!rows.length && !partial) rows.push(`${text.paper}：${text.noPaperRecord}`);
  return rows;
}

function sourceRows(model: ReadingModel, text: ReturnType<typeof reportText>): string[] {
  const rows: string[] = [];
  if (model.articleLink) {
    const label = isWechatUrl(model.articleLink) ? text.wechatOriginal : text.originalLink;
    rows.push(`${label}：${model.articleLink}`);
  }
  if (model.sourceLink) rows.push(`${text.sourceLink}：${model.sourceLink}`);
  return rows;
}

function citedIdsFor(ids: string[] | undefined, allowed: Set<string>): boolean {
  if (!ids?.length) return false;
  return allowed.size === 0 || ids.some((id) => allowed.has(id));
}

/** When a partial grade does not name its omitted fields, derive them from the reading's own shape. */
function missingDeliveryFieldLabels(model: ReadingModel): string[] {
  if (!model.reading) return [];
  const labels = FIELD_LABELS[model.language];
  const allowed = new Set(model.evidence.map((item) => item.id));
  const hasQuestion = !!model.reading.researchQuestion && citedIdsFor(model.reading.researchQuestionEvidenceIds, allowed);
  const hasConclusion = model.reading.conclusions.some((claim) => citedClaim(claim, allowed));
  const hasMethods = model.reading.methods.some((claim) => citedClaim(claim, allowed));
  const hasData = model.reading.data.some((item) => item.evidenceIds.length > 0 && (allowed.size === 0 || item.evidenceIds.some((id) => allowed.has(id))));
  const hasFindings = model.reading.findings.some((claim) => citedClaim(claim, allowed));
  const hasSummary = !!model.reading.summary && citedIdsFor(model.reading.summaryEvidenceIds, allowed);
  const paperLike = !model.contentType || model.contentType === "paper" || model.contentType === "review";
  const expected: Array<[string, boolean]> = paperLike
    ? [
        ["researchQuestion", hasQuestion],
        ["conclusions", hasConclusion],
        ["methods", hasMethods],
        ["data", hasData],
        ["findings", hasFindings],
      ]
    : [
        ["summary", hasSummary],
        ["conclusions", hasConclusion],
      ];
  return expected.filter(([, present]) => !present).map(([key]) => labels[key]).filter((label): label is string => !!label);
}

function fullReport(model: ReadingModel, mode: "complete" | "partial" = "complete"): string {
  const text = reportTextForModel(model);
  const partial = mode === "partial";
  const practical = !!model.contentType && model.contentType !== "paper" && model.contentType !== "review";
  const sharedLabel = practical ? text.source : text.shared;
  const sharedConclusionLabel = practical ? text.source : text.sharedConclusion;
  const omitted = new Set(partial ? model.omittedFieldKeys : []);
  const seen = new TextSeen();
  const allowed = new Set(model.evidence.map((item) => item.id));
  const claimTexts = (claims: ArticleClaim[]): string[] => seen.take(
    claims.filter((claim) => !partial || citedClaim(claim, allowed)).map((claim) => claim.text),
  );
  const lines: string[] = [text.title(model.headline)];
  if (model.byline) lines.push(model.byline);
  if (model.contentType) {
    const tags = model.reading?.contentTags?.length
      ? ` · ${model.reading.contentTags.map((tag) => contentPrimaryLabel(tag, model.language)).join(" · ")}`
      : "";
    lines.push(`${text.contentType}：${contentPrimaryLabel(model.contentType, model.language)}${tags}`);
  }
  const summary = partial ? (omitted.has("summary") ? "" : citedSummary(model.reading, allowed)) : model.summary;
  if (summary) lines.push("", `**${text.summary}**`, sentence(summary, model.language));

  const paperConclusions = omitted.has("conclusions") ? [] : claimTexts(model.paper.conclusions);
  const sharedConclusions = omitted.has("conclusions") ? [] : claimTexts(model.shared.conclusions);
  const conclusionBlocks: string[] = [];
  if (paperConclusions.length) conclusionBlocks.push(`${text.paperConclusion}：${paperConclusions.map((value) => sentence(value, model.language)).join(" ")}`);
  if (sharedConclusions.length) conclusionBlocks.push(`${sharedConclusionLabel}：${sharedConclusions.map((value) => sentence(value, model.language)).join(" ")}`);
  if (!conclusionBlocks.length && !partial) conclusionBlocks.push(conclusionFallback(model.reading, model.language));
  if (conclusionBlocks.length) lines.push("", `**${text.conclusions}**`, conclusionBlocks.join("\n\n"));

  lines.push("", `**${text.readingScope}**`, `${model.coverage.label}${text.zh ? "。" : ". "}${model.scope}`);

  const usableQuestion = (reading: ArticleUnderstanding): string | undefined => {
    if (omitted.has("researchQuestion")) return undefined;
    if (!reading.researchQuestion) return undefined;
    if (!partial) return reading.researchQuestion;
    const ids = reading.researchQuestionEvidenceIds ?? [];
    if (!ids.length) return undefined;
    if (allowed.size && !ids.some((id) => allowed.has(id))) return undefined;
    return reading.researchQuestion;
  };
  const paperQuestion = usableQuestion(model.paper);
  const sharedQuestion = usableQuestion(model.shared);
  const paperData = omitted.has("data") ? [] : seen.takeData(partial ? citedData(model.paper.data, allowed) : model.paper.data);
  const sharedData = omitted.has("data") ? [] : seen.takeData(partial ? citedData(model.shared.data, allowed) : model.shared.data);
  const paperMethods = omitted.has("methods") ? [] : claimTexts(model.paper.methods);
  const sharedMethods = omitted.has("methods") ? [] : claimTexts(model.shared.methods);
  const dataMethodsOmitted = omitted.has("data") && omitted.has("methods");
  const paperDataMethodRows = dataMethodsOmitted ? [] : [
    ...(paperQuestion ? [`${text.question}：${sentence(paperQuestion, model.language)}`] : []),
    ...paperData.map((item) => `${text.data}：${sentence(formatData(item, model.language), model.language)}`),
    ...paperMethods.map((value) => `${text.method}：${sentence(value, model.language)}`),
  ];
  const sharedDataMethodRows = dataMethodsOmitted ? [] : [
    ...(sharedQuestion ? [`${text.question}：${sentence(sharedQuestion, model.language)}`] : []),
    ...sharedData.map((item) => `${text.data}：${sentence(formatData(item, model.language), model.language)}`),
    ...sharedMethods.map((value) => `${text.method}：${sentence(value, model.language)}`),
  ];
  const dataMethodBlocks = [
    ...block(text.paperExcerpts, paperDataMethodRows),
    ...block(sharedLabel, sharedDataMethodRows),
  ];
  if (dataMethodBlocks.length) lines.push("", `**${text.dataMethods}**`, ...dataMethodBlocks);
  else if (dataMethodsOmitted && (paperQuestion || sharedQuestion)) {
    const questionBlocks = [
      ...block(text.paperExcerpts, paperQuestion ? [sentence(paperQuestion, model.language)] : []),
      ...block(text.shared, sharedQuestion ? [sentence(sharedQuestion, model.language)] : []),
    ];
    if (questionBlocks.length) lines.push("", `**${text.question}**`, ...questionBlocks);
  }

  const paperFindings = omitted.has("findings") ? [] : claimTexts(model.paper.findings);
  const sharedFindings = omitted.has("findings") ? [] : claimTexts(model.shared.findings);
  const findingBlocks = [
    ...block(text.paperExcerpts, paperFindings.map((value) => sentence(value, model.language))),
    ...block(sharedLabel, sharedFindings.map((value) => sentence(value, model.language))),
  ];
  if (findingBlocks.length) lines.push("", `**${text.findings}**`, ...findingBlocks);

  const paperLimitations = omitted.has("limitations") ? [] : claimTexts(model.paper.limitations);
  const sharedLimitations = omitted.has("limitations") ? [] : claimTexts(model.shared.limitations);
  const gaps = omitted.has("gaps") ? [] : seen.take(model.gaps);
  const limitationBlocks = [
    ...block(text.paperExcerpts, paperLimitations.map((value) => sentence(value, model.language))),
    ...block(sharedLabel, sharedLimitations.map((value) => sentence(value, model.language))),
    ...block(text.gaps, gaps.map((value) => sentence(value, model.language))),
  ];
  if (limitationBlocks.length) lines.push("", `**${text.limitations}**`, ...limitationBlocks);
  if (partial) {
    const omitted = model.omittedFields.length ? model.omittedFields : missingDeliveryFieldLabels(model);
    const omittedLine = omitted.length ? `${text.omitted}：${omitted.join(text.zh ? "、" : ", ")}。` : "";
    lines.push("", `**${text.deliveryLimits}**`, [text.partialNotice, omittedLine].filter(Boolean).join(" "));
  }

  const views = omitted.has("wechatCommentary") ? [] : seen.take(model.shared.wechatCommentary
    .filter((claim) => !partial || citedClaim(claim, allowed))
    .map((claim) => claim.text));
  if (views.length) {
    lines.push("", `**${text.comparison}**`);
    lines.push(`${text.wechatView}：`, ...views.map((view) => `- ${sentence(view, model.language)}`));
    const anchor = paperAnchor(model);
    const paperBacked = !!anchor || hasClaims(model.paper);
    if (anchor) lines.push(`${text.paperCorrespondence}：`, `- ${sentence(anchor, model.language)}`);
    else if (!paperBacked) lines.push(`${text.paperCorrespondence}：${text.noPaperCompare}`);
    else lines.push(`${text.paperCorrespondence}：${text.noDirect}`);
    lines.push(paperBacked ? text.supported : text.retold);
  } else if (!partial && hasClaims(model.shared)) {
    lines.push("", `**${text.comparison}**`);
    lines.push(text.noSeparate);
    lines.push(hasClaims(model.paper)
      ? `${text.paperCorrespondence}：${text.seeAbove}`
      : `${text.paperCorrespondence}：${text.noPaperCompare}`);
    lines.push(hasClaims(model.paper) ? text.supported : text.retold);
  } else if (!partial) {
    lines.push("", `**${text.comparison}**`, text.noSeparateNone);
  }

  const vicbot = omitted.has("vicbotCommentary") ? [] : seen.take(model.shared.vicbotCommentary
    .filter((claim) => !partial || citedClaim(claim, allowed))
    .map((claim) => claim.text));
  if (vicbot.length) lines.push("", `**${text.vicbot}**`, ...vicbot.map((value) => `- ${sentence(value, model.language)}`));

  if (model.entities.length && !omitted.has("entities")) {
    lines.push("", `**${text.entities}**`);
    for (const entity of model.entities.slice(0, 12)) {
      lines.push(`- ${entity.name}${text.zh ? `（${entity.kind}）` : ` (${entity.kind})`}`);
    }
  }

  const info = paperInfoRows(model, text, partial);
  if (info.length || !partial) lines.push("", `**${text.paperInfo}**`, ...info);
  const sources = sourceRows(model, text);
  if (sources.length) lines.push("", `**${text.source}**`, ...sources);

  lines.push("", `**${text.memory}**`, model.memory);
  return lines.join("\n");
}

function compactHint(language: ArticleLanguage): string {
  return language === "zh" ? "完整报告请在 VicBot 客户端查看。" : "Open the VicBot client for the full report.";
}

/** Keep a compact WeChat message inside its byte budget without cutting a UTF-8 character. */
function compactLayout(headline: string, body: string[], tail: string[], maxBytes = MAX_COMPACT_BYTES): string {
  const head = clipBytes(headline, 240);
  const fixedTail = tail.filter(Boolean).map((line) => clipBytes(line, 320)).join("\n");
  const bodyText = body.filter(Boolean).join("\n");
  const whole = [head, bodyText, fixedTail].filter(Boolean).join("\n");
  if (Buffer.byteLength(whole, "utf8") <= maxBytes) return whole;
  const fixed = [head, fixedTail].filter(Boolean).join("\n");
  const room = maxBytes - Buffer.byteLength(fixed, "utf8") - (fixed ? 1 : 0);
  const clipped = clipBytes(bodyText, Math.max(0, room));
  return [head, clipped, fixedTail].filter(Boolean).join("\n");
}

function compactReport(model: ReadingModel): string {
  const text = reportTextForModel(model);
  const hint = compactHint(model.language);
  const headline = text.title(model.headline);
  const paperLine = model.paperTitle && textKey(model.paperTitle) !== textKey(model.headline)
    ? `${text.paper}：${model.paperTitle}${model.paperMeta ? (text.zh ? "（题录）" : " (metadata)") : ""}`
    : "";
  const authorNames = uniqueTexts([
    ...(model.firstAuthor ? [model.firstAuthor] : []),
    ...model.paperAuthors,
    ...model.correspondingAuthors,
  ]);
  const authorsLine = authorNames.length ? `${text.authors}：${authorNames.join(text.zh ? "、" : ", ")}` : "";
  const doiLine = model.doi ? `DOI：${model.doi}` : "";
  const scopeLine = `${text.readingScope}：${model.coverage.label}`;
  const conclusion = model.conclusions[0]
    ? `${text.conclusions}：${sentence(model.conclusions[0], model.language)}`
    : `${text.conclusions}：${conclusionFallback(model.reading, model.language)}`;

  const tail = [
    clipBytes(paperLine, 320),
    clipBytes(authorsLine, 260),
    clipBytes(doiLine, 180),
    clipBytes(scopeLine, 300),
    hint,
  ].filter(Boolean);
  const insight = model.paper.limitations[0]?.text || model.shared.vicbotCommentary[0]?.text;
  const detail = insight && insight !== model.conclusions[0]
    ? `\n${model.paper.limitations.length ? text.limitations : text.vicbot}：${sentence(insight, model.language)}`
    : "";
  return compactLayout(headline, [conclusion + detail], tail);
}

function firstUsefulClaim(model: ReadingModel): { label: string; value: string } | null {
  const allowed = new Set(model.evidence.map((item) => item.id));
  const sources: Array<[string, ArticleClaim[]]> = [
    [reportText(model.language).paperExcerpts, model.paper.findings],
    [reportText(model.language).paperExcerpts, model.paper.conclusions],
    [reportText(model.language).shared, model.shared.findings],
    [reportText(model.language).shared, model.shared.conclusions],
    [reportText(model.language).wechatView, model.shared.wechatCommentary],
    [reportText(model.language).vicbot, model.shared.vicbotCommentary],
  ];
  for (const [label, claims] of sources) {
    const claim = claims.find((item) => citedClaim(item, allowed));
    if (claim) return { label, value: claim.text };
  }
  return null;
}

function compactPartial(model: ReadingModel): string {
  const text = reportTextForModel(model);
  const allowed = new Set(model.evidence.map((item) => item.id));
  const summary = citedSummary(model.reading, allowed);
  const useful = firstUsefulClaim(model);
  const body = [
    summary ? `${text.summary}：${sentence(summary, model.language)}` : "",
    useful ? `${useful.label}：${sentence(useful.value, model.language)}` : "",
    `${text.readingScope}：${model.coverage.label}`,
    model.omittedFields.length ? `${text.omitted}：${model.omittedFields.join(text.zh ? "、" : ", ")}。` : text.partialNotice,
  ];
  return compactLayout(text.title(model.headline), body, [compactHint(model.language)]);
}

function compactSummaryOnly(model: ReadingModel): string {
  const text = reportText(model.language);
  const allowed = new Set(model.evidence.map((item) => item.id));
  const summary = citedSummary(model.reading, allowed);
  const source = model.articleLink
    ? `${text.source}：${isWechatUrl(model.articleLink) ? text.wechatOriginal : text.originalLink}`
    : model.paperMeta ? `${text.source}：${text.savedPaperMetadata}` : "";
  const body = [
    summary ? `${text.summary}：${sentence(summary, model.language)}` : `${text.summary}：${text.noSummary}`,
    `${text.readingScope}：${model.coverage.label}`,
    `${text.evidenceScopeLabel}：${text.evidenceScope(model.evidence.length)}`,
    text.summaryOnlyNotice,
    source,
  ];
  return compactLayout(text.title(model.headline), body, [compactHint(model.language)]);
}

function compactUnavailable(model: ReadingModel): string {
  const text = reportText(model.language);
  const source = model.articleLink
    ? `${text.source}：${isWechatUrl(model.articleLink) ? text.wechatOriginal : text.originalLink}`
    : model.paperMeta ? `${text.source}：${text.savedPaperMetadata}` : "";
  const body = [
    text.unavailableNotice,
    `${text.readingScope}：${model.coverage.label}`,
    source,
  ];
  return compactLayout(text.title(model.headline), body, [compactHint(model.language)]);
}

function summaryOnlyReport(model: ReadingModel): string {
  const text = reportText(model.language);
  const allowed = new Set(model.evidence.map((item) => item.id));
  const summary = citedSummary(model.reading, allowed);
  const lines: string[] = [text.title(model.headline)];
  if (model.byline) lines.push(model.byline);
  if (model.contentType) lines.push(`${text.contentType}：${contentPrimaryLabel(model.contentType, model.language)}`);
  lines.push("", `**${text.summary}**`, summary ? sentence(summary, model.language) : text.noSummary);
  lines.push("", `**${text.readingScope}**`, `${model.coverage.label}${text.zh ? "。" : ". "}${model.scope}`);
  lines.push("", `**${text.evidenceScopeLabel}**`, text.evidenceScope(model.evidence.length));
  lines.push("", `**${text.deliveryLimits}**`, text.summaryOnlyNotice);
  const info = paperInfoRows(model, text, true);
  if (info.length) lines.push("", `**${text.paperInfo}**`, ...info);
  const sources = sourceRows(model, text);
  if (sources.length) lines.push("", `**${text.source}**`, ...sources);
  lines.push("", `**${text.memory}**`, model.memory);
  return lines.join("\n");
}

function unavailableReport(model: ReadingModel): string {
  const text = reportText(model.language);
  const lines: string[] = [text.title(model.headline)];
  if (model.byline) lines.push(model.byline);
  if (model.contentType) lines.push(`${text.contentType}：${contentPrimaryLabel(model.contentType, model.language)}`);
  lines.push("", `**${text.readingScope}**`, `${model.coverage.label}${text.zh ? "。" : ". "}${model.scope}`);
  lines.push("", `**${text.evidenceScopeLabel}**`, text.evidenceScope(model.evidence.length));
  lines.push("", `**${text.deliveryLimits}**`, text.unavailableNotice);
  const info = paperInfoRows(model, text, true);
  if (info.length) lines.push("", `**${text.paperInfo}**`, ...info);
  const sources = sourceRows(model, text);
  if (sources.length) lines.push("", `**${text.source}**`, ...sources);
  lines.push("", `**${text.memory}**`, model.memory);
  return lines.join("\n");
}

/**
 * A bilingual deep reading for one newly saved WeChat article.
 *
 * `compact` is plain WeChat text and is kept within 1800 UTF-8 bytes. The full report keeps the
 * readable points and one link per source. Neither mode claims the paper's full text was read;
 * paper claims, the WeChat article's retelling/views and VicBot's inference stay separated.
 *
 * An explicit delivery grade renders what was actually delivered: a partial reading leads with
 * supported findings and names the omitted fields, a summary-only delivery shows just the
 * evidence-backed summary plus source scope, and an unavailable delivery has no placeholder
 * sections. Records without a grade keep the legacy complete rendering.
 */
export function readingReport(source: SavedSource, compact: boolean, language?: ArticleLanguage): string {
  const resolved = language
    ?? (source.articleUnderstanding?.language === "en" ? "en" : source.articleUnderstanding?.language === "zh" ? "zh" : null)
    ?? articleLanguage(source.articleMetadata?.title ?? source.title ?? source.url);
  const model = buildModel(source, resolved);
  if (!model.deliveryLevel || model.deliveryLevel === "complete") return compact ? compactReport(model) : fullReport(model);
  if (model.deliveryLevel === "unavailable") return compact ? compactUnavailable(model) : unavailableReport(model);
  if (model.deliveryLevel === "summary_only") return compact ? compactSummaryOnly(model) : summaryOnlyReport(model);
  return compact ? compactPartial(model) : fullReport(model, "partial");
}
