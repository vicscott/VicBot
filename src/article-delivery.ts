import { articleConversationLanguage, articleMemoryKey, renderArticleBrief } from "./article-brief";
import { articleMemoryCandidate, saveArticleMemoryState, verifyArticleMemory } from "./article-memory";
import { explicitlyRememberArticle } from "./article-reading";
import { updateArticleSource } from "./library";
import { db } from "./store";
import type { ArticleMemoryStatus, ArticleUnderstanding, SavedSource, Task } from "./types";
import type { CapabilityCheck, CapabilityHost } from "./capabilities/types";
import type { ArticleLanguage } from "./article-brief";

/**
 * The grade of a reading that is safe to publish. It describes what the supplied evidence could
 * support, not how many auxiliary steps succeeded afterwards.
 */
export type ReadingDeliveryLevel = "complete" | "partial" | "summary_only" | "unavailable";

/**
 * The graded fields belong to ArticleUnderstanding. Keeping the structural view here lets the
 * delivery layer compile while the reading parser and the display layer are upgraded independently.
 */
export type GradedArticleUnderstanding = ArticleUnderstanding & {
  deliveryLevel?: ReadingDeliveryLevel;
  omittedFields?: string[];
};

export interface DurableArticleBrief {
  source: SavedSource;
  understanding: GradedArticleUnderstanding;
  /** Exactly the brief rendered for this source and stored beside the reading. */
  brief: string;
  level: ReadingDeliveryLevel;
  omittedFields: string[];
}

export type DurableBriefFailureCode =
  | "missing-source"
  | "stale-request"
  | "no-reading"
  | "unavailable"
  | "empty-reading"
  | "incomplete-evidence"
  | "unsupported-evidence"
  | "missing-brief"
  | "brief-mismatch";

export type DurableBriefCheck =
  | { ok: true; value: DurableArticleBrief }
  | { ok: false; code: DurableBriefFailureCode; detail: string };

const LEVELS: readonly ReadingDeliveryLevel[] = ["complete", "partial", "summary_only", "unavailable"];
const OMITTED_FIELD_ORDER = [
  "contentPrimary", "contentTags", "summary", "entities", "researchQuestion", "conclusions", "methods",
  "data", "findings", "limitations", "wechatCommentary", "vicbotCommentary", "firstAuthor",
  "correspondingAuthors", "affiliations", "firstAffiliation", "authorEvidenceIds", "keywords", "gaps", "evidenceIds",
] as const;
const OMITTED_FIELDS = new Set<string>(OMITTED_FIELD_ORDER);

function isLevel(value: unknown): value is ReadingDeliveryLevel {
  return typeof value === "string" && LEVELS.includes(value as ReadingDeliveryLevel);
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function summaryOnly(understanding: GradedArticleUnderstanding): boolean {
  return hasText(understanding.summary)
    && !understanding.researchQuestion
    && understanding.conclusions.length === 0
    && understanding.methods.length === 0
    && understanding.data.length === 0
    && understanding.findings.length === 0
    && understanding.limitations.length === 0
    && (understanding.wechatCommentary?.length ?? 0) === 0
    && (understanding.vicbotCommentary?.length ?? 0) === 0
    && (understanding.entities?.length ?? 0) === 0
    && !understanding.firstAuthor
    && understanding.correspondingAuthors.length === 0
    && understanding.affiliations.length === 0
    && !understanding.firstAffiliation;
}

/** The one place a reading's declared grade is reconciled with its actual, supported fields. */
export function readingDeliveryLevel(understanding: GradedArticleUnderstanding | null | undefined): ReadingDeliveryLevel {
  if (!understanding || understanding.status === "pending" || understanding.status === "unavailable") return "unavailable";
  const declared = understanding.deliveryLevel;
  if (isLevel(declared)) {
    if (declared === "unavailable") return "unavailable";
    // A reading cannot claim a fuller grade than its persisted status supports.
    if (declared === "complete" && understanding.status !== "complete") return "partial";
    if (declared === "summary_only" && !summaryOnly(understanding)) {
      return understanding.status === "complete" ? "complete" : "partial";
    }
    return declared;
  }
  if (understanding.status === "complete") return "complete";
  return summaryOnly(understanding) ? "summary_only" : "partial";
}

export function normalizedOmittedFields(understanding: GradedArticleUnderstanding): string[] {
  if (!Array.isArray(understanding.omittedFields)) return [];
  const supplied = new Set(understanding.omittedFields.filter((field): field is string => typeof field === "string" && OMITTED_FIELDS.has(field)));
  return OMITTED_FIELD_ORDER.filter((field) => supplied.has(field));
}

function hasSubstantiveReading(understanding: GradedArticleUnderstanding): boolean {
  return hasText(understanding.summary)
    || understanding.conclusions.length > 0
    || understanding.methods.length > 0
    || understanding.data.length > 0
    || understanding.findings.length > 0
    || understanding.limitations.length > 0
    || Boolean(understanding.researchQuestion)
    || (understanding.wechatCommentary?.length ?? 0) > 0
    || (understanding.vicbotCommentary?.length ?? 0) > 0;
}

/** A compact, source-free description for a check row or a task notice. */
export function safeArticleDeliveryDiagnostic(error: unknown, max = 300): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
  const text = raw
    .replace(/xsec_token\s*=\s*[^\s&]+/giu, "xsec_token=[redacted]")
    .replace(/([?&](?:xsec_token|access_token|token|key|secret|password|auth)=)[^&\s]+/giu, "$1[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/giu, "[redacted]")
    .replace(/https?:\/\/[^\s)]+/giu, (url) => {
      try {
        const parsed = new URL(url);
        return `${parsed.protocol}//${parsed.host}/[redacted]`;
      } catch {
        return "[redacted-url]";
      }
    })
    .replace(/\b[A-Za-z0-9_-]{32,}\b/gu, "[redacted]")
    .replace(/\/Users\/[^/\s]+\//gu, "~/")
    .replace(/\s+/gu, " ")
    .trim();
  return (text || "unknown error").slice(0, Math.max(40, max));
}

export function sameArticleRequest(task: Task, expected: Pick<Task, "id" | "meta"> = task): boolean {
  const latest = db().task(task.id);
  if (!latest || latest.status === "cancelled") return false;
  const request = expected.meta.articleRequestId ?? "";
  const current = latest.meta.articleRequestId ?? "";
  if (request || current) return request === current;
  return true;
}

function evidenceFailure(understanding: GradedArticleUnderstanding, evidence: { id: string }[]): string | null {
  const known = new Set(evidence.map((item) => item.id));
  const ids = understanding.evidenceIds ?? [];
  if (ids.some((id) => !known.has(id))) return "the reading declares an evidence id that is not saved for this source";
  if (evidence.some((item) => !ids.includes(item.id))) return "the reading does not cover every saved evidence excerpt";
  const cited = [
    ...(understanding.summary ? understanding.summaryEvidenceIds ?? [] : []),
    ...(understanding.researchQuestion ? understanding.researchQuestionEvidenceIds ?? [] : []),
    ...understanding.conclusions.flatMap((claim) => claim.evidenceIds ?? []),
    ...understanding.methods.flatMap((claim) => claim.evidenceIds ?? []),
    ...understanding.data.flatMap((item) => item.evidenceIds ?? []),
    ...understanding.findings.flatMap((claim) => claim.evidenceIds ?? []),
    ...understanding.limitations.flatMap((claim) => claim.evidenceIds ?? []),
    ...(understanding.wechatCommentary ?? []).flatMap((claim) => claim.evidenceIds ?? []),
    ...(understanding.vicbotCommentary ?? []).flatMap((claim) => claim.evidenceIds ?? []),
    ...(understanding.entities ?? []).flatMap((entity) => entity.evidenceIds ?? []),
    ...(understanding.firstAuthor || understanding.correspondingAuthors.length || understanding.affiliations.length || understanding.firstAffiliation
      ? understanding.authorEvidenceIds ?? []
      : []),
  ];
  if (cited.some((id) => !known.has(id))) return "the reading cites an evidence id that is not saved for this source";
  return null;
}

/**
 * Validate the durable brief for this exact request before any of it is said to the person.
 *
 * This deliberately re-reads the task and source: persistence, memory state and the article report
 * can all run after a newer link has replaced the request. A brief from another request is never a
 * fallback.
 */
export function validateDurableArticleBrief(task: Task, sourceId?: string): DurableBriefCheck {
  const latest = db().task(task.id);
  if (!latest || latest.status === "cancelled") {
    return { ok: false, code: "stale-request", detail: "the article request is no longer current" };
  }
  const expected = task.meta.articleRequestId ?? "";
  const current = latest.meta.articleRequestId ?? "";
  if (expected !== current) {
    return { ok: false, code: "stale-request", detail: "the article request was replaced before delivery" };
  }
  const id = sourceId ?? task.meta.articleUnderstanding ?? task.meta.articleSourceId;
  if (!id) return { ok: false, code: "missing-source", detail: "the task has no linked saved article" };
  const linked = latest.meta.articleUnderstanding ?? latest.meta.articleSourceId;
  if (linked && linked !== id) {
    return { ok: false, code: "stale-request", detail: "the task now points to a different saved article" };
  }
  const source = db().savedSource(id);
  if (!source) return { ok: false, code: "missing-source", detail: "the saved article no longer exists" };
  const understanding = source.articleUnderstanding as GradedArticleUnderstanding | null;
  if (!understanding) return { ok: false, code: "no-reading", detail: "the structured reading has not been saved" };
  if (understanding.status === "pending") return { ok: false, code: "no-reading", detail: "the structured reading is still pending" };
  if (understanding.status === "unavailable") return { ok: false, code: "unavailable", detail: "the structured reading is unavailable" };
  if (!hasSubstantiveReading(understanding)) return { ok: false, code: "empty-reading", detail: "the structured reading has no supported content" };
  const level = readingDeliveryLevel(understanding);
  if (level === "unavailable") return { ok: false, code: "unavailable", detail: "the structured reading is unavailable" };
  if (level === "summary_only" && !hasText(understanding.summary)) {
    return { ok: false, code: "empty-reading", detail: "a summary-only reading has no summary" };
  }
  const started = Number(task.meta.readingStartedAt ?? latest.meta.readingStartedAt ?? "");
  if (understanding.generatedAt && Number.isFinite(started) && started > 0 && understanding.generatedAt < started) {
    return { ok: false, code: "stale-request", detail: "the saved reading was produced for an earlier request" };
  }
  const evidence = source.articleEvidence ?? [];
  if (!evidence.length) {
    return { ok: false, code: "incomplete-evidence", detail: "the saved article has no evidence to support a reading" };
  }
  const evidenceProblem = evidenceFailure(understanding, evidence);
  if (evidenceProblem) {
    const code: DurableBriefFailureCode = evidenceProblem.includes("not saved") ? "unsupported-evidence" : "incomplete-evidence";
    return { ok: false, code, detail: evidenceProblem };
  }
  if (!hasText(understanding.briefText)) {
    return { ok: false, code: "missing-brief", detail: "the durable brief was not written" };
  }
  let expectedBrief: string;
  try {
    expectedBrief = renderArticleBrief(source, understanding.language ?? articleConversationLanguage(task));
  } catch (error) {
    return { ok: false, code: "brief-mismatch", detail: `the brief could not be rendered: ${safeArticleDeliveryDiagnostic(error)}` };
  }
  if (!hasText(expectedBrief) || understanding.briefText !== expectedBrief) {
    return { ok: false, code: "brief-mismatch", detail: "the saved brief differs from the validated reading" };
  }
  return {
    ok: true,
    value: {
      source,
      understanding,
      brief: understanding.briefText,
      level,
      omittedFields: normalizedOmittedFields(understanding),
    },
  };
}

/** A derived transport value. The reading itself remains authoritative when this cannot be written. */
export function markReadingDeliveryLevel(taskId: string, level: ReadingDeliveryLevel, requestId?: string): void {
  try {
    const latest = db().task(taskId);
    if (!latest || latest.status === "cancelled") return;
    if (requestId !== undefined && (latest.meta.articleRequestId ?? "") !== requestId) return;
    db().patchTask(taskId, { meta: { ...latest.meta, readingDeliveryLevel: level } });
  } catch {
    // A board label must never make an otherwise valid delivery fail.
  }
}

/**
 * The library predates delivery grading and normalizes ArticleUnderstanding to its older shape.
 * Restore only the already-validated grade labels after that normalization, and re-render the one
 * brief that belongs to them. This never adds claims, evidence or source text.
 */
export function preserveReadingGrade(sourceId: string, expected: GradedArticleUnderstanding, language?: ArticleLanguage): void {
  if (!expected.deliveryLevel && !(expected.omittedFields?.length)) return;
  try {
    const current = db().savedSource(sourceId);
    if (!current?.articleUnderstanding) return;
    if (current.articleUnderstanding.generatedAt !== expected.generatedAt) return;
    const merged: GradedArticleUnderstanding = {
      ...current.articleUnderstanding,
      ...(expected.deliveryLevel ? { deliveryLevel: expected.deliveryLevel } : {}),
      ...(expected.omittedFields?.length ? { omittedFields: [...expected.omittedFields] } : {}),
    };
    const source: SavedSource = { ...current, articleUnderstanding: merged };
    const brief = renderArticleBrief(source, language ?? merged.language);
    db().putSavedSource({
      ...source,
      articleUnderstanding: { ...merged, briefText: brief, briefGeneratedAt: Date.now() },
    });
  } catch {
    // A presentation label is derived data; the validated reading remains authoritative.
  }
}

/** Re-render and write exactly one derived brief for a reading that is already durable. */
export function refreshDurableArticleBrief(task: Task, sourceId: string, language?: ArticleLanguage): DurableBriefCheck {
  try {
    const source = db().savedSource(sourceId);
    if (!source?.articleUnderstanding) {
      return { ok: false, code: "no-reading", detail: "the structured reading has not been saved" };
    }
    const brief = renderArticleBrief(source, language ?? source.articleUnderstanding.language);
    if (!brief.trim()) return { ok: false, code: "missing-brief", detail: "the durable brief was empty" };
    const understanding = {
      ...(source.articleUnderstanding as GradedArticleUnderstanding),
      briefText: brief,
      briefGeneratedAt: Date.now(),
    };
    updateArticleSource(sourceId, { articleUnderstanding: understanding });
    preserveReadingGrade(sourceId, understanding, language);
  } catch (error) {
    return { ok: false, code: "brief-mismatch", detail: `the brief could not be saved: ${safeArticleDeliveryDiagnostic(error)}` };
  }
  return validateDurableArticleBrief(task, sourceId);
}

export type OptionalStep<T> = { ok: true; value: T } | { ok: false; detail: string };

/** Run one enrichment step whose failure is a diagnostic, never a lost reading. */
export function runOptionalArticleStep<T>(action: () => T): OptionalStep<T> {
  try {
    return { ok: true, value: action() };
  } catch (error) {
    return { ok: false, detail: safeArticleDeliveryDiagnostic(error) };
  }
}

function emptyMemory(status: ArticleMemoryStatus["status"], error: string | null = null): ArticleMemoryStatus {
  return { status, key: null, updatedAt: Date.now(), verifiedAt: null, queries: [], error };
}

export interface ArticleMemoryDelivery {
  checks: CapabilityCheck[];
  /** True when at least one non-blocking auxiliary check failed. */
  degraded: boolean;
}

function memoryCheck(ok: boolean, detail: string, language: ArticleLanguage): CapabilityCheck {
  return {
    id: "article-memory",
    ok,
    kind: "article-brief",
    blocking: false,
    detail: ok ? detail : language === "zh"
      ? `速览已保留，但长期记忆未完成：${detail}`
      : `The brief is kept, but long-term memory did not complete: ${detail}`,
  };
}

/**
 * Memory is an optional projection of the already validated reading. It never supplies text to the
 * delivered brief, and no failure here can turn a supported reading into an undelivered one.
 *
 * An explicit request to remember keeps the host commit path. A reading without that authorization
 * is only proposed for review. A rejected candidate is recorded as not requested and never stored.
 */
export function deliverArticleMemory(
  task: Task,
  host: CapabilityHost,
  source: SavedSource,
  level: ReadingDeliveryLevel,
  language: ArticleLanguage = articleConversationLanguage(task),
): ArticleMemoryDelivery {
  const mode = task.meta.articleDelivery === "save" ? "save" : task.meta.articleDelivery === "summarize" ? "summarize" : "read-and-remember";
  if (mode !== "read-and-remember") {
    const result = runOptionalArticleStep(() => {
      const current = db().savedSource(source.id);
      if (!current?.articleUnderstanding) throw new Error("the saved reading is unavailable");
      saveArticleMemoryState(current, emptyMemory("not_requested"), language);
    });
    return {
      degraded: !result.ok,
      checks: [memoryCheck(result.ok, result.ok
        ? language === "zh" ? "本次未要求长期记忆；结构化速览已保存到知识库。" : "Long-term memory was not requested; the structured brief is saved in the Library."
        : result.detail, language)],
    };
  }
  if (level === "unavailable") {
    return { degraded: false, checks: [memoryCheck(true, language === "zh" ? "本次没有可记忆的阅读内容。" : "There was no supported reading to remember.", language)] };
  }

  const candidateFor = (): { current: SavedSource; candidate: ReturnType<typeof articleMemoryCandidate> } => {
    const current = db().savedSource(source.id);
    if (!current?.articleUnderstanding) throw new Error("the saved reading is unavailable");
    return { current, candidate: articleMemoryCandidate(current, language) };
  };
  const recordFailure = (error: string, key?: string): ArticleMemoryStatus => {
    try {
      const current = db().savedSource(source.id);
      if (!current) return emptyMemory("failed", error);
      return saveArticleMemoryState(current, {
        status: "failed",
        key: key ?? articleMemoryKey(current),
        updatedAt: Date.now(),
        verifiedAt: null,
        queries: [],
        error,
      }, language);
    } catch (saveError) {
      return emptyMemory("failed", safeArticleDeliveryDiagnostic(new Error(`${error}; ${(saveError as Error).message}`)));
    }
  };

  const explicit = explicitlyRememberArticle(task.meta.articleRequest ?? "");
  if (explicit) {
    const committed = runOptionalArticleStep(() => {
      const { candidate } = candidateFor();
      const written = host.commitMemory(task.id, [candidate], { origin: "plugin", sourceRef: `library:${source.id}`, requireDone: false });
      if (!written?.length) throw new Error("the host did not commit the article memory candidate");
      return verifyArticleMemory(source.id, language, candidate.key);
    });
    if (committed.ok) {
      return {
        degraded: committed.value.status !== "verified",
        checks: [memoryCheck(committed.value.status === "verified", committed.value.status === "verified"
          ? `the authoritative brief was recalled by ${committed.value.queries.length} check queries: ${committed.value.queries.join(" · ")}`
          : `article memory was not verified: ${safeArticleDeliveryDiagnostic(committed.value.error ?? "unknown memory error")}`, language)],
      };
    }
    const failed = recordFailure(committed.detail);
    return { degraded: true, checks: [memoryCheck(false, failed.error ?? committed.detail, language)] };
  }

  const proposed = runOptionalArticleStep(() => {
    const { current, candidate } = candidateFor();
    const decisions = host.proposeMemory(task.id, [candidate], `library:${source.id}`);
    const decision = Array.isArray(decisions) ? decisions[0] ?? null : null;
    const status: ArticleMemoryStatus["status"] = decision === "accept" ? "saved" : decision === "reject" ? "not_requested" : "review";
    saveArticleMemoryState(current, {
      status,
      key: decision === "reject" ? null : candidate.key,
      updatedAt: Date.now(),
      verifiedAt: null,
      queries: [],
      error: null,
    }, language);
    return status;
  });
  if (!proposed.ok) {
    const failed = recordFailure(proposed.detail);
    return { degraded: true, checks: [memoryCheck(false, failed.error ?? proposed.detail, language)] };
  }
  return {
    degraded: false,
    checks: [memoryCheck(true,
      proposed.value === "not_requested"
        ? language === "zh" ? "长期记忆建议未被保留。" : "The suggested memory was not retained."
        : language === "zh" ? "已处理长期记忆建议。" : "Processed the suggested memory.",
      language)],
  };
}

/** Save-only wording is only returned after the durable brief has been validated. */
export function savedBriefResult(source: SavedSource, language: ArticleLanguage): string {
  const title = source.articlePaper?.title ?? source.articleMetadata?.title ?? source.title ?? source.url;
  return language === "zh"
    ? `已收藏并结构化保存「${title}」。可在知识库中浏览；本次未要求长期记忆。`
    : `Saved “${title}” with its structured reading. Browse it in the Library; long-term memory was not requested.`;
}

/** A user-facing failure frame; the diagnostic is bounded and contains no source text. */
export function articleDeliveryFailure(language: ArticleLanguage, error: unknown): string {
  const detail = safeArticleDeliveryDiagnostic(error);
  return language === "zh"
    ? `未发布文章速览：${detail}`
    : `The article brief was not published: ${detail}`;
}

/** A check-row sentence that describes what was actually graded, without formatting the brief. */
export function deliveryLevelDetail(level: ReadingDeliveryLevel, language: ArticleLanguage, chars: number): string {
  if (level === "complete") {
    return language === "zh"
      ? `结构化速览已发送并保存到知识库（${chars} 字符）。`
      : `The structured brief was sent and saved in the Library (${chars} characters).`;
  }
  if (level === "partial") {
    return language === "zh"
      ? `已发送并保存经核实的部分解读（${chars} 字符）；缺失字段已明确标注。`
      : `The verified partial reading was sent and saved (${chars} characters); missing fields are explicit.`;
  }
  return language === "zh"
    ? `已发送并保存经核实的摘要（${chars} 字符）；其余字段未提供。`
    : `The verified summary was sent and saved (${chars} characters); other fields were not supplied.`;
}
