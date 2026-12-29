import type { ArticleClaim, ArticleEvidence, ArticleRecord, ArticleUnderstanding, UnderstandingStatus } from "./types";

type Origin = "paper" | "shared";
export type PaperMetadata = NonNullable<ArticleRecord["paper"]>;
export type Attribution = { paper: ArticleUnderstanding; shared: ArticleUnderstanding; mixed: boolean };
export type PaperIdentity = { status: "none" | "trusted" | "conflict"; reason: string | null };

const WECHAT_HOST = /(?:^|\.)weixin\.qq\.com$/i;
const WECHAT_LABEL = /^(?:wechat|wx)[-_:]/i;
const WECHAT_PREFIX = /^wechat\s*:/i;
const WECHAT_SECTION = /^wechat$/i;
const PAPER_PREFIX = /^paper\s*:/i;
const PAPER_SECTION = /^paper$/i;
const ACADEMIC_SECTION = /^(?:abstract|summary|introduction|background|methods?|materials and methods|study design|participants?|results?|findings?|discussion|conclusions?|limitations?|data availability|code availability|references?|supplementary|摘要|引言|背景|方法|材料与方法|研究设计|参与者|结果|发现|讨论|结论|局限|数据可用性|参考文献)\s*[:：]?$/i;

const BOUNDARY = {
  zh: {
    noPaper: "未提供或未读取论文原文；公众号转述不能当作论文原文或全文。",
    shared: "以下内容来自公众号转述、混合证据或解读，不属于论文原文，未经论文原文核实。",
    conflict: "论文身份信息不一致，无法确认内容属于哪篇论文；为避免错误归因，相关内容未作为论文原文。",
  },
  en: {
    noPaper: "No paper text was provided or read; the shared article's account is not the paper or its full text.",
    shared: "This content comes from the shared article, mixed evidence or commentary; it is not the paper and was not verified against it.",
    conflict: "The available identifiers disagree about which paper this is; to avoid a false attribution, the content is not treated as the original paper.",
  },
} as const;

function urlKey(value: unknown): string | null {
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

function isWechat(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    return WECHAT_HOST.test(new URL(value.trim()).hostname);
  } catch {
    return false;
  }
}

function normalizedDoi(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const doi = value.trim().toLowerCase()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi\s*:\s*/i, "")
    .replace(/[.,;:]+$/u, "");
  return /^10\.\d{4,9}\/\S+$/u.test(doi) ? doi : null;
}

function doiInUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (/(?:^|\.)doi\.org$/i.test(url.hostname)) return normalizedDoi(decodeURIComponent(url.pathname.replace(/^\/+/, "")));
    const match = /\/doi\/(10\.\d{4,9}\/[^/?#]+)/i.exec(url.pathname);
    return match ? normalizedDoi(decodeURIComponent(match[1]!)) : null;
  } catch {
    return normalizedDoi(value);
  }
}

function pmidsInUrl(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const match = /(?:pubmed\.ncbi\.nlm\.nih\.gov\/|\bPMID\s*[:：]?\s*)(\d{5,10})/iu.exec(value);
  return match ? [match[1]!] : [];
}

function arxivInUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /(?:arxiv\.org\/(?:abs|pdf)\/|arXiv\s*[:：]?\s*)([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/iu.exec(value);
  return match ? match[1]!.toLowerCase().replace(/v\d+$/u, "") : null;
}

function cleanList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((value): value is string => typeof value === "string").map((value) => value.replace(/\s+/gu, " ").trim()).filter(Boolean))];
}

/**
 * A published articlePaper record can supply DOI, authors and affiliations, but only while it
 * describes the same work as the saved excerpts. Conflicting identifiers fail closed: no claim is
 * moved to the paper and no metadata author is attached to it.
 */
export function paperIdentity(metadata: PaperMetadata | null | undefined, evidence: ArticleEvidence[]): PaperIdentity {
  if (!metadata) return { status: "none", reason: null };
  const metadataDoi = normalizedDoi(metadata.doi);
  const urlDoi = doiInUrl(metadata.url);
  if (metadataDoi && urlDoi && metadataDoi !== urlDoi) {
    return { status: "conflict", reason: "the articlePaper DOI and its own URL name different papers" };
  }
  const evidenceDois = new Set<string>();
  const evidencePmids = new Set<string>();
  const evidenceArxiv = new Set<string>();
  for (const item of evidence) {
    if (!item || isWechat(item.sourceUrl)) continue;
    const doi = doiInUrl(item.sourceUrl);
    if (doi) evidenceDois.add(doi);
    for (const pmid of pmidsInUrl(item.sourceUrl)) evidencePmids.add(pmid);
    const arxiv = arxivInUrl(item.sourceUrl);
    if (arxiv) evidenceArxiv.add(arxiv);
  }
  if (evidenceDois.size > 1) return { status: "conflict", reason: "the saved paper excerpts name different DOIs" };
  const declaredDois = [metadataDoi, urlDoi].filter((doi): doi is string => !!doi);
  if (declaredDois.length && [...evidenceDois].some((doi) => !declaredDois.includes(doi))) {
    return { status: "conflict", reason: "the articlePaper DOI differs from the saved paper excerpts" };
  }
  const metadataPmid = typeof metadata.pmid === "string" ? metadata.pmid.trim() : "";
  if (metadataPmid && evidencePmids.size && !evidencePmids.has(metadataPmid)) {
    return { status: "conflict", reason: "the articlePaper PMID differs from the saved paper excerpts" };
  }
  const metadataArxiv = typeof metadata.arxiv === "string" ? metadata.arxiv.trim().toLowerCase().replace(/v\d+$/u, "") : "";
  if (metadataArxiv && evidenceArxiv.size && !evidenceArxiv.has(metadataArxiv)) {
    return { status: "conflict", reason: "the articlePaper arXiv id differs from the saved paper excerpts" };
  }
  return {
    status: (declaredDois.length || metadataPmid || metadataArxiv || cleanList(metadata.authors).length || cleanList(metadata.affiliations).length) ? "trusted" : "none",
    reason: null,
  };
}

function hasPaperReading(understanding: ArticleUnderstanding): boolean {
  return !!understanding.researchQuestion
    || understanding.conclusions.length > 0
    || understanding.methods.length > 0
    || understanding.data.length > 0
    || understanding.findings.length > 0
    || understanding.limitations.length > 0;
}

/** Metadata may name the paper's authors, but never manufacture an affiliation that was not supplied. */
function applyTrustedMetadata(paper: ArticleUnderstanding, metadata: PaperMetadata): void {
  if (!hasPaperReading(paper)) return;
  const authors = cleanList(metadata.authors);
  const first = typeof metadata.firstAuthor === "string" && metadata.firstAuthor.trim()
    ? metadata.firstAuthor.replace(/\s+/gu, " ").trim()
    : authors[0] ?? null;
  if (first) paper.firstAuthor = first;
  const corresponding = cleanList(metadata.correspondingAuthors);
  if (corresponding.length) paper.correspondingAuthors = corresponding;
  const affiliations = cleanList(metadata.affiliations);
  if (affiliations.length) {
    paper.affiliations = affiliations;
    const namedFirst = typeof metadata.firstAffiliation === "string" ? metadata.firstAffiliation.replace(/\s+/gu, " ").trim() : "";
    paper.firstAffiliation = namedFirst || affiliations[0] || null;
  } else if (typeof metadata.firstAffiliation === "string" && metadata.firstAffiliation.trim()) {
    paper.firstAffiliation = metadata.firstAffiliation.replace(/\s+/gu, " ").trim();
  }
}

/**
 * A paper id or section label alone proves nothing: the excerpt must also come from a real,
 * non-WeChat URL that is not the shared article's URL. A `.pdf` suffix is never sufficient.
 */
function classify(evidence: ArticleEvidence[], forceShared = false): Map<string, Origin> {
  const sharedUrls = new Set<string>();
  for (const item of evidence) {
    if (!item || typeof item.id !== "string" || typeof item.section !== "string") continue;
    const key = urlKey(item.sourceUrl);
    if (key && (isWechat(item.sourceUrl) || WECHAT_LABEL.test(item.id.trim()) || WECHAT_PREFIX.test(item.section.trim()) || WECHAT_SECTION.test(item.section.trim()))) sharedUrls.add(key);
  }
  const origins = new Map<string, Origin>();
  for (const item of evidence) {
    if (!item || typeof item.id !== "string") continue;
    const id = item.id.trim();
    if (origins.has(id)) continue;
    const section = typeof item.section === "string" ? item.section.trim() : "";
    const key = urlKey(item.sourceUrl);
    const wechat = isWechat(item.sourceUrl) || WECHAT_LABEL.test(id) || WECHAT_PREFIX.test(section) || WECHAT_SECTION.test(section);
    const labelled = PAPER_PREFIX.test(section) || PAPER_SECTION.test(section) || ACADEMIC_SECTION.test(section.replace(PAPER_PREFIX, "").trim());
    origins.set(id, !forceShared && !wechat && !!key && !sharedUrls.has(key) && !!item.text?.trim() && labelled ? "paper" : "shared");
  }
  return origins;
}

function splitClaims(claims: ArticleClaim[], isPaper: (ids: string[]) => boolean): [ArticleClaim[], ArticleClaim[]] {
  const paper: ArticleClaim[] = [];
  const shared: ArticleClaim[] = [];
  for (const claim of claims) (isPaper(claim.evidenceIds) ? paper : shared).push(claim);
  return [paper, shared];
}

function empty(understanding: ArticleUnderstanding): ArticleUnderstanding {
  return {
    status: "unavailable",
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
    language: understanding.language,
    briefText: null,
    briefGeneratedAt: null,
    keywords: [],
    evidenceIds: [],
    gaps: [...understanding.gaps],
    generatedAt: understanding.generatedAt,
  };
}

function hasContent(understanding: ArticleUnderstanding): boolean {
  return !!understanding.researchQuestion
    || understanding.conclusions.length > 0
    || understanding.methods.length > 0
    || understanding.data.length > 0
    || understanding.findings.length > 0
    || understanding.limitations.length > 0
    || understanding.wechatCommentary.length > 0
    || understanding.vicbotCommentary.length > 0
    || understanding.firstAuthor !== null
    || understanding.correspondingAuthors.length > 0
    || understanding.affiliations.length > 0
    || understanding.firstAffiliation !== null;
}

function statusOf(understanding: ArticleUnderstanding): UnderstandingStatus {
  if (!hasContent(understanding)) return "unavailable";
  const complete = !!understanding.researchQuestion
    && understanding.conclusions.length > 0
    && understanding.methods.length > 0
    && understanding.data.length > 0
    && understanding.findings.length > 0;
  return complete && understanding.gaps.length === 0 ? "complete" : "partial";
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * Split a reading by what the evidence actually supports. Paper claims must cite at least one
 * excerpt from a non-WeChat paper source; a mixed citation, WeChat retelling or opinion is kept in
 * `shared` instead. Without paper evidence the paper side is explicitly unavailable, not an empty
 * claim that the full text was read.
 *
 * When a publisher-parsed `articlePaper` record is supplied, its DOI/authors are trusted only if it
 * agrees with the excerpt identities. Missing affiliations stay missing, and a conflicting identity
 * moves every claim to `shared` rather than guessing which paper the excerpts came from.
 */
export function paperAttribution(understanding: ArticleUnderstanding, evidence: ArticleEvidence[], metadata?: PaperMetadata | null): Attribution {
  const identity = paperIdentity(metadata, evidence);
  const origins = classify(evidence, identity.status === "conflict");
  const isPaper = (ids: string[]): boolean => ids.length > 0 && ids.every((id) => origins.get(id) === "paper");
  const paper = empty(understanding);
  const shared = empty(understanding);

  const questionOnPaper = !!understanding.researchQuestion && isPaper(understanding.researchQuestionEvidenceIds);
  if (questionOnPaper) {
    paper.researchQuestion = understanding.researchQuestion;
    paper.researchQuestionEvidenceIds = [...understanding.researchQuestionEvidenceIds];
  } else {
    shared.researchQuestion = understanding.researchQuestion;
    shared.researchQuestionEvidenceIds = [...understanding.researchQuestionEvidenceIds];
  }

  [paper.conclusions, shared.conclusions] = splitClaims(understanding.conclusions, isPaper);
  [paper.methods, shared.methods] = splitClaims(understanding.methods, isPaper);
  [paper.findings, shared.findings] = splitClaims(understanding.findings, isPaper);
  [paper.limitations, shared.limitations] = splitClaims(understanding.limitations, isPaper);
  for (const item of understanding.data) (isPaper(item.evidenceIds) ? paper.data : shared.data).push(item);

  // The WeChat author's interpretation and VicBot's interpretation never belong to the paper.
  shared.wechatCommentary = [...understanding.wechatCommentary];
  shared.vicbotCommentary = [...understanding.vicbotCommentary];

  const hasAuthor = !!understanding.firstAuthor
    || understanding.correspondingAuthors.length > 0
    || understanding.affiliations.length > 0
    || !!understanding.firstAffiliation;
  if (hasAuthor && isPaper(understanding.authorEvidenceIds)) {
    paper.firstAuthor = understanding.firstAuthor;
    paper.correspondingAuthors = [...understanding.correspondingAuthors];
    paper.affiliations = [...understanding.affiliations];
    paper.firstAffiliation = understanding.firstAffiliation;
    paper.authorEvidenceIds = [...understanding.authorEvidenceIds];
  } else if (hasAuthor) {
    shared.firstAuthor = understanding.firstAuthor;
    shared.correspondingAuthors = [...understanding.correspondingAuthors];
    shared.affiliations = [...understanding.affiliations];
    shared.firstAffiliation = understanding.firstAffiliation;
    shared.authorEvidenceIds = [...understanding.authorEvidenceIds];
  }
  if (metadata && identity.status === "trusted") applyTrustedMetadata(paper, metadata);

  const cited = new Set<string>([
    ...understanding.evidenceIds,
    ...understanding.researchQuestionEvidenceIds,
    ...understanding.conclusions.flatMap((claim) => claim.evidenceIds),
    ...understanding.methods.flatMap((claim) => claim.evidenceIds),
    ...understanding.data.flatMap((item) => item.evidenceIds),
    ...understanding.findings.flatMap((claim) => claim.evidenceIds),
    ...understanding.limitations.flatMap((claim) => claim.evidenceIds),
    ...understanding.wechatCommentary.flatMap((claim) => claim.evidenceIds),
    ...understanding.vicbotCommentary.flatMap((claim) => claim.evidenceIds),
    ...understanding.authorEvidenceIds,
  ]);
  paper.evidenceIds = [...cited].filter((id) => origins.get(id) === "paper");
  shared.evidenceIds = [...cited].filter((id) => origins.get(id) !== "paper");

  // Mixed means both sides carry usable content, not merely that both source URLs were supplied.
  const mixed = hasContent(paper) && hasContent(shared);
  const boundary = BOUNDARY[understanding.language === "zh" ? "zh" : "en"];
  const conflict = identity.status === "conflict";
  if (!hasContent(paper)) paper.gaps = unique([...paper.gaps, conflict ? boundary.conflict : boundary.noPaper]);
  if (hasContent(shared)) shared.gaps = unique([...shared.gaps, conflict ? boundary.conflict : mixed ? boundary.shared : boundary.noPaper]);
  paper.keywords = hasContent(paper) ? [...understanding.keywords] : [];
  shared.keywords = hasContent(shared) ? [...understanding.keywords] : [];

  paper.status = statusOf(paper);
  shared.status = statusOf(shared);
  return { paper, shared, mixed };
}
