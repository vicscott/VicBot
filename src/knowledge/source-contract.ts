import type { ArticleMetadata, ArticleResolutionStatus, PaperProvider, SavedSourceOrigin, SavedSourceStatus, UnderstandingStatus } from "../types";

/** Shared limits for the source tools. The gateway checks the run budget; these bound one result. */
export const SOURCE_LIMITS = {
  abstractChars: 6000,
  excerptChars: 320,
  evidenceChars: 900,
  evidenceTotalChars: 12_000,
  readDefaultChars: 6000,
  readMaxChars: 16_000,
  searchDefault: 8,
  searchMax: 50,
} as const;

export type ResearchSourceKind = "wechat" | "paper" | "wechat-paper" | "web";
export type ResearchSourcePart = "wechat" | "paper" | "web";
export type ResearchEvidenceKind = "wechat" | "paper" | "source";
export type ResearchSourceBasis = "saved-article-text" | "saved-page-text" | "evidence-excerpts" | "abstract";

export interface ResearchSourceIdentity {
  kind: "doi" | "pmid" | "arxiv" | "url";
  value: string;
  verified: boolean;
}

export interface ResearchSourceProvenance {
  url: string | null;
  articleUrl: string | null;
  origin: SavedSourceOrigin;
  savedAt: number;
  updatedAt: number;
  status: SavedSourceStatus;
  checkedAt: number | null;
  httpStatus: number | null;
  contentType: string | null;
}

export interface ResearchArticleMetadata {
  title: string | null;
  accountName: string | null;
  accountAlias: string | null;
  author: string | null;
  description: string | null;
  publishedAt: string | null;
  articleType: ArticleMetadata["articleType"];
  source: ArticleMetadata["source"] | null;
  affiliations: string[];
}

export interface ResearchPaperMetadata {
  doi: string | null;
  pmid: string | null;
  arxiv: string | null;
  title: string | null;
  authors: string[];
  year: number | null;
  venue: string | null;
  type: string | null;
  url: string | null;
  volume: string | null;
  issue: string | null;
  pages: string | null;
  firstAuthor: string | null;
  correspondingAuthors: string[];
  affiliations: string[];
  firstAffiliation: string | null;
}

export interface ResearchSourceEvidence {
  id: string;
  kind: ResearchEvidenceKind;
  section: string;
  text: string;
  sourceUrl: string | null;
}

export interface ResearchSourceParts {
  wechat: { content: boolean; contentChars: number; evidence: number };
  paper: { metadata: boolean; abstract: boolean; pageText: boolean; pageTextChars: number; evidence: number };
  web: { content: boolean; contentChars: number };
}

export interface ResearchSourceReading {
  status: UnderstandingStatus;
  language: "zh" | "en";
  researchQuestion: string | null;
  conclusions: string[];
  methods: string[];
  findings: string[];
  limitations: string[];
  keywords: string[];
  gaps: string[];
  generatedAt: number | null;
  briefGeneratedAt: number | null;
  briefChars: number;
}

export interface ResearchSourceMemory {
  status: string;
  updatedAt: number | null;
  verifiedAt: number | null;
}

export interface ResearchSourceEvent {
  at: number;
  action: string;
}

export interface ResearchSourceContent {
  part: ResearchSourcePart;
  chars: number;
  truncated: boolean;
}

/**
 * A bounded text segment kept for the read adapter. It is internal to the service/provider
 * boundary: the source tool never spreads a record into a result, so this text is not a second
 * disclosure path beside `source_read`.
 */
export interface ResearchSourceMaterialText {
  part: ResearchSourcePart;
  basis: ResearchSourceBasis;
  text: string;
  chars: number;
  truncated: boolean;
  evidenceIds: string[];
}

export interface ResearchSourceRecord {
  id: string;
  version: string;
  kind: ResearchSourceKind;
  title: string;
  identities: ResearchSourceIdentity[];
  doi: string | null;
  pmid: string | null;
  arxiv: string | null;
  authors: string[];
  year: number | null;
  venue: string | null;
  metadataSource: PaperProvider | null;
  metadataFetchedAt: number | null;
  article: ResearchArticleMetadata | null;
  paper: ResearchPaperMetadata | null;
  abstractText: string | null;
  abstractChars: number;
  /** The person's own note. The tool layer withholds this from an external recipient. */
  note: string;
  provenance: ResearchSourceProvenance;
  content: ResearchSourceContent | null;
  materials: ResearchSourceMaterialText[];
  evidence: ResearchSourceEvidence[];
  parts: ResearchSourceParts;
  reading: ResearchSourceReading | null;
  memory: ResearchSourceMemory | null;
  recovery: { status: ArticleResolutionStatus } | null;
  events: ResearchSourceEvent[];
}

export interface ResearchSourceHit {
  id: string;
  version: string;
  kind: ResearchSourceKind;
  title: string;
  doi: string | null;
  pmid: string | null;
  arxiv: string | null;
  authors: string[];
  year: number | null;
  venue: string | null;
  why: string[];
  excerpt: string;
  excerptKind: "evidence" | "metadata";
  provenance: ResearchSourceProvenance;
  availability: {
    wechatText: boolean;
    paperText: boolean;
    paperEvidence: number;
    evidence: number;
    understanding: boolean;
  };
}

export interface ResearchSourceSearch {
  query: string;
  sources: ResearchSourceHit[];
  total: number;
  truncated: boolean;
  gaps: string[];
}

export interface ResearchSourceReadPart {
  part: ResearchSourcePart;
  basis: ResearchSourceBasis;
  text: string;
  chars: number;
  truncated: boolean;
  evidenceIds: string[];
}

export interface ResearchSourceRead {
  id: string;
  version: string;
  kind: ResearchSourceKind;
  part: "auto" | ResearchSourcePart;
  maxChars: number;
  usedChars: number;
  parts: ResearchSourceReadPart[];
  omitted: string[];
  provenance: ResearchSourceProvenance;
}
