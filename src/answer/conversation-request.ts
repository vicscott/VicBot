/**
 * Host-side projection, authorization and read-only diagnosis for `conversationRequest`.
 *
 * The semantic layer only chooses an action and a per-turn candidate code. This module is the host
 * seam: it turns a validated request plus an already-authorized projection into one resolved target,
 * refuses model-supplied ids/urls by construction, and renders diagnostics from recorded facts only.
 * It never sends a message, reads storage, calls a model or dispatches a task; the caller owns every
 * execution and the separate restricted confirmation entry.
 *
 * Intake integration (the supervisor owns the wiring):
 * 1. Build targets from conversations and delivered posts this turn may use, then pass
 *    `conversationRequestCandidates(targets)` to `understandIncoming` alongside the other candidates.
 * 2. After validation, call `resolveConversationRequest` before `runCapabilityPlan`. A resolved
 *    `diagnose` or `status` is a read-only answer built by `diagnoseConversation`, never a generic
 *    capability reply. `media` and `retry-images` hand the resolved target and positions to the
 *    media host; `remove-source`, `confirm` and `decline` create the restricted confirmation entry.
 *
 * @example
 * const targets = authorizedConversationsAndPosts();
 * candidates.push(...conversationRequestCandidates(targets));
 * const resolution = resolveConversationRequest({ understanding, targets, current: contextId });
 * if (resolution.kind === "resolved" && (resolution.action === "diagnose" || resolution.action === "status")) {
 *   const reply = conversationDiagnosisReply(resolution.action, readingDiagnosisFacts({ task, source }), language);
 * }
 */
import {
  CONVERSATION_REQUEST_TARGET_KINDS,
  type ConversationRequest,
  type ConversationRequestAction,
  type ConversationRequestTargetKind,
  type SemanticCandidate,
  type SemanticUnderstanding,
} from "../semantics/types";
import { validCandidateId } from "../semantics/validate";
import type { ImageFailureCode } from "../media/acquire";

const MAX_CANDIDATES = 20;
const MAX_TITLE_CHARS = 200;
const MAX_TEXT_CHARS = 800;

/** One authorized host target a request code may name. Only code/kind/title/text reach the model. */
export interface ConversationRequestTarget {
  /** Per-turn code offered to the model, never a database id, URL or credential. */
  code: string;
  kind: ConversationRequestTargetKind;
  /** Host-only conversation/task this code belongs to. */
  taskId: string;
  /** Short host-written label; the model sees this text, so it must not contain private data. */
  title?: string;
  /** Short host-written description; no body, transcript, URL or credential. */
  text?: string;
  /** The saved source this target owns, when it has one. */
  sourceId?: string | null;
  /** A post the host actually delivered; only a current delivered post may be confirmed. */
  delivered?: boolean;
  /** False when a newer post in the same conversation superseded this preview. */
  current?: boolean;
  /** One-based media positions this target can return or retry. Absent means not projected. */
  mediaOrdinals?: readonly number[];
  /** Whether the source can be removed through the restricted confirmation entry. */
  removable?: boolean;
}

function clip(value: string | null | undefined, max: number): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

const SECRET_PARAMETER = /\b(xsec_token|xsec_source|xsec_time|appuid|apptime|share_id|access_token|refresh_token|id_token|token|api_key|apikey|secret|signature|sign|password)=([^\s&;,]+)/giu;

/**
 * Remove URL credentials, query strings and named secret parameters from a host-recorded free-text
 * message. This is a guard for stored failures and displayed errors, not a parser: it infers no
 * meaning, and the historical image note never passes through it because that note is copied
 * verbatim by contract.
 */
export function redactSensitiveText(value: string): string {
  return value
    .replace(/https?:\/\/[^\s]+/giu, (url) => url
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/iu, "$1")
      .replace(/[?#].*$/u, ""))
    .replace(SECRET_PARAMETER, (_match, name: string) => `${name}=[redacted]`);
}

function defaultTitle(target: ConversationRequestTarget): string {
  if (target.kind === "post") return "delivered post";
  if (target.kind === "task") return "task";
  return "current conversation";
}

/**
 * The model-facing candidates for a host projection. Host-only fields (`taskId`, `sourceId`,
 * delivery state, media positions and removability) are deliberately not copied: the model never
 * receives a row, task or source id, and a target it names is only a code this turn offered.
 */
export function conversationRequestCandidates(targets: readonly ConversationRequestTarget[]): SemanticCandidate[] {
  const out: SemanticCandidate[] = [];
  const seen = new Set<string>();
  for (const target of targets.slice(0, MAX_CANDIDATES)) {
    if (!validCandidateId(target.code)) throw new Error("a conversation target code is not a valid candidate id");
    if (seen.has(target.code)) throw new Error(`the conversation target code ${target.code} is duplicated`);
    if (!CONVERSATION_REQUEST_TARGET_KINDS.includes(target.kind)) throw new Error(`the conversation target kind ${target.kind} cannot be requested`);
    seen.add(target.code);
    const title = clip(target.title ?? defaultTitle(target), MAX_TITLE_CHARS);
    const text = clip(target.text, MAX_TEXT_CHARS);
    out.push({
      id: target.code,
      kind: target.kind,
      title,
      ...(text ? { text } : {}),
    });
  }
  return out;
}

export type ConversationRequestLanguage = "zh" | "en";

function reply(language: ConversationRequestLanguage, zh: string, en: string): string {
  return language === "zh" ? zh : en;
}

function requestLanguage(input: Pick<ConversationRequestResolutionInput, "language" | "understanding">): ConversationRequestLanguage {
  if (input.language) return input.language;
  return input.understanding.language.toLowerCase().startsWith("zh") ? "zh" : "en";
}

export interface ConversationRequestResolutionInput {
  /** The validated understanding that carries the structured request. */
  understanding: SemanticUnderstanding;
  /** Already authorized targets this turn offered; never a global database listing. */
  targets: readonly ConversationRequestTarget[];
  /** Code of the current conversation/post. An omitted target resolves here. */
  current?: string | null;
  language?: ConversationRequestLanguage;
}

export type ConversationRequestResolution =
  | { kind: "none" }
  | { kind: "clarify"; text: string }
  | { kind: "refused"; text: string }
  | {
      kind: "resolved";
      action: ConversationRequestAction;
      target: ConversationRequestTarget;
      /** One-based media positions; empty means the host's default for that action. */
      ordinals: number[];
      all: boolean;
      /** `remove-source` must use the restricted confirmation entry before anything is removed. */
      confirmation: "none" | "required";
      readOnly: boolean;
      /** True only for a confirm bound to one current delivered preview and an explicit agreement. */
      confirmedDelivery: boolean;
    };

type TargetResolution =
  | { kind: "resolved"; target: ConversationRequestTarget }
  | { kind: "clarify"; text: string }
  | { kind: "refused"; text: string };

function resolveTarget(
  request: ConversationRequest,
  input: ConversationRequestResolutionInput,
  language: ConversationRequestLanguage,
): TargetResolution {
  const targets = input.targets;
  if (request.target !== undefined && request.target !== null) {
    const matches = targets.filter((target) => target.code === request.target);
    if (!matches.length) {
      return {
        kind: "refused",
        text: reply(language,
          "这个目标不在本轮授权的会话或帖子中，因此没有执行任何操作。",
          "That target was not authorized for this turn, so nothing was executed."),
      };
    }
    if (matches.length > 1) {
      return {
        kind: "clarify",
        text: reply(language, "这个目标不唯一，请说明是哪个会话或帖子。", "That target is not unique; say which conversation or post you mean."),
      };
    }
    return { kind: "resolved", target: matches[0]! };
  }
  if (input.current) {
    const matches = targets.filter((target) => target.code === input.current);
    if (matches.length === 1) return { kind: "resolved", target: matches[0]! };
    return {
      kind: "clarify",
      text: reply(language, "当前会话不在本轮授权范围内，请说明要查看哪个会话或帖子。", "The current conversation is not authorized this turn; say which conversation or post you mean."),
    };
  }
  const current = targets.filter((target) => target.current === true);
  if (current.length === 1) return { kind: "resolved", target: current[0]! };
  if (current.length > 1 || targets.length > 1) {
    return {
      kind: "clarify",
      text: reply(language, "请说明是哪个会话或帖子；当前没有唯一的目标。", "Say which conversation or post you mean; no single target is current."),
    };
  }
  if (targets.length === 1) return { kind: "resolved", target: targets[0]! };
  return {
    kind: "clarify",
    text: reply(language, "没有可用的会话或帖子目标。", "No conversation or post target is available."),
  };
}

function explicitlyAgrees(understanding: SemanticUnderstanding): boolean {
  return understanding.intents.some((intent) => intent.kind === "confirmation")
    && !understanding.intents.some((intent) => intent.kind === "cancellation");
}

function explicitlyDeclines(understanding: SemanticUnderstanding): boolean {
  return understanding.intents.some((intent) => intent.kind === "cancellation")
    && !understanding.intents.some((intent) => intent.kind === "confirmation");
}

function mediaPositions(
  request: ConversationRequest,
  target: ConversationRequestTarget,
  language: ConversationRequestLanguage,
): { ok: true; ordinals: number[] } | { ok: false; text: string } {
  const offered = target.mediaOrdinals === undefined ? null : [...target.mediaOrdinals];
  if (offered && offered.length === 0) {
    return { ok: false, text: reply(language, "这个目标没有可用的媒体。", "That target has no available media.") };
  }
  if (request.ordinals?.length) {
    if (offered === null) {
      return { ok: false, text: reply(language, "本轮没有授权任何媒体位置，因此没有执行。", "No media position was authorized this turn, so nothing was executed.") };
    }
    const missing = request.ordinals.filter((ordinal) => !offered.includes(ordinal));
    if (missing.length) {
      return { ok: false, text: reply(language, `第 ${missing.join("、")} 张媒体不在本轮授权范围内，因此没有执行。`, `Media position ${missing.join(", ")} was not authorized this turn, so nothing was executed.`) };
    }
    return { ok: true, ordinals: [...request.ordinals] };
  }
  if (request.all) return { ok: true, ordinals: offered ?? [] };
  return { ok: true, ordinals: [] };
}

function confirmationResolution(
  request: ConversationRequest,
  input: ConversationRequestResolutionInput,
  language: ConversationRequestLanguage,
): ConversationRequestResolution {
  let previews = input.targets.filter((target) => target.delivered === true && target.current !== false);
  if (input.current) {
    const current = input.targets.filter((target) => target.code === input.current);
    if (current.length !== 1) {
      return {
        kind: "clarify",
        text: reply(language, "当前会话不在本轮授权范围内，请说明要确认哪个预览。", "The current conversation is not authorized this turn; say which preview you mean."),
      };
    }
    previews = previews.filter((target) => target.taskId === current[0]!.taskId);
  }
  if (!previews.length) {
    return {
      kind: "refused",
      text: reply(language,
        "现在没有明确投递且仍有效的预览，这句话不会授权或取消任何操作。",
        "There is no clearly delivered current preview, so this message authorizes or cancels nothing."),
    };
  }
  if (previews.length > 1) {
    return {
      kind: "clarify",
      text: reply(language, "当前有不止一个待确认的预览，请明确是哪一个。", "More than one delivered preview is pending; say which one."),
    };
  }
  const preview = previews[0]!;
  let target: ConversationRequestTarget;
  if (request.target === undefined || request.target === null) {
    target = preview;
  } else {
    const resolved = resolveTarget(request, input, language);
    if (resolved.kind !== "resolved") return resolved;
    target = resolved.target;
  }
  const sameConversation = target.kind !== "post" && target.taskId === preview.taskId;
  if (target.code !== preview.code && !sameConversation) {
    return {
      kind: "refused",
      text: reply(language, "这个目标不是当前待确认的预览，不能确认。", "That target is not the current pending preview, so it cannot be confirmed."),
    };
  }
  if (request.action === "confirm" && !explicitlyAgrees(input.understanding)) {
    return {
      kind: "refused",
      text: reply(language, "确认需要明确的同意，这句话不会执行。", "Confirmation needs an explicit agreement; this message executes nothing."),
    };
  }
  if (request.action === "decline" && !explicitlyDeclines(input.understanding)) {
    return {
      kind: "refused",
      text: reply(language, "拒绝需要明确的取消表达，这句话不会改变任何状态。", "Declining needs an explicit cancellation; this message changes nothing."),
    };
  }
  return {
    kind: "resolved",
    action: request.action,
    target: preview,
    ordinals: [],
    all: false,
    confirmation: "none",
    readOnly: false,
    confirmedDelivery: request.action === "confirm",
  };
}

/**
 * Resolve one validated request against the host's authorized projection. This is the second
 * authorization check: the semantics validator only proves the code was offered, while this function
 * proves it still names the current, delivered or removable host object. An ambiguous target, a
 * stale preview or an implicit agreement is a clarification or a refusal, never a guessed action.
 */
export function resolveConversationRequest(input: ConversationRequestResolutionInput): ConversationRequestResolution {
  const request = input.understanding.conversationRequest;
  if (!request) return { kind: "none" };
  const language = requestLanguage(input);
  if (input.understanding.needsClarification
      || input.understanding.relation === "ambiguous"
      || input.understanding.intents.some((intent) => intent.kind === "ambiguous")) {
    return {
      kind: "clarify",
      text: input.understanding.clarification
        ?? reply(language, "我需要先确认目标或意图，请再说清楚一些。", "I need to confirm the target or intent; could you say it more precisely?"),
    };
  }
  if (request.action === "confirm" || request.action === "decline") {
    return confirmationResolution(request, input, language);
  }
  const target = resolveTarget(request, input, language);
  if (target.kind !== "resolved") return target;
  if (request.action === "remove-source") {
    if (request.ordinals?.length || request.all) {
      return {
        kind: "refused",
        text: reply(language, "取消收藏一次只能针对一个来源，且不使用媒体位置。", "Removing a saved source uses one source and no media positions."),
      };
    }
    if (target.target.removable === false || (!target.target.sourceId && target.target.removable !== true)) {
      return {
        kind: "refused",
        text: reply(language, "这个目标没有可取消收藏的来源。", "That target has no saved source to remove."),
      };
    }
    return {
      kind: "resolved",
      action: "remove-source",
      target: target.target,
      ordinals: [],
      all: false,
      confirmation: "required",
      readOnly: false,
      confirmedDelivery: false,
    };
  }
  if (request.action === "diagnose" || request.action === "status") {
    return {
      kind: "resolved",
      action: request.action,
      target: target.target,
      ordinals: [],
      all: false,
      confirmation: "none",
      readOnly: true,
      confirmedDelivery: false,
    };
  }
  if (request.action === 'retry-reading') {
    return { kind: 'resolved', action: request.action, target: target.target, ordinals: [], all: false,
      confirmation: 'none', readOnly: false, confirmedDelivery: false };
  }
  const media = mediaPositions(request, target.target, language);
  if (!media.ok) return { kind: "refused", text: media.text };
  return {
    kind: "resolved",
    action: request.action,
    target: target.target,
    ordinals: media.ordinals,
    all: request.all === true,
    confirmation: "none",
    readOnly: request.action === "media",
    confirmedDelivery: false,
  };
}

/** One failed media position. Only these fields are kept or shown: never a URL, credential or the
 * underlying exception text. */
export interface ConversationMediaFailure {
  ordinal: number;
  stage: "acquisition" | "recognition";
  /** A category from the media pipeline's closed vocabulary, such as `network` or `login-required`. */
  code: string;
}

/** Recorded media counts. Null is unknown; it is never read as zero or as success. */
export interface ConversationDiagnosisFacts {
  status?: string | null;
  subject?: "reading" | "task";
  /** Exact failure reason the host recorded, with URL credentials and secret parameters redacted for display. */
  failureReason?: string | null;
  /** Distinct items/images the host discovered, or null when the host did not count them. */
  discovered?: number | null;
  /** Images whose original bytes were downloaded. */
  acquired?: number | null;
  /** Originals the host stored, or null when this run had no store hook. */
  stored?: number | null;
  /** Images whose text the recognizer produced, duplicates included. */
  recognized?: number | null;
  /** Images whose recognized text was kept as non-duplicate evidence. */
  read?: number | null;
  acquisitionFailures?: number | null;
  recognitionFailures?: number | null;
  duplicates?: number | null;
  skipped?: number | null;
  /** Exact login observation, redacted the same way; null when the host has no evidence. */
  loginEvidence?: string | null;
  /** Historical host-written image note; copied verbatim and never parsed. */
  readingImageNote?: string | null;
  /** Structured failed positions; categories only. */
  failures?: readonly ConversationMediaFailure[];
  /** True when stored image facts named another request or source version and were ignored. */
  staleMedia?: boolean;
  /** Facts the host explicitly could not establish. */
  unknown?: readonly string[];
}

export interface ConversationDiagnosis {
  status: string | null;
  subject: "reading" | "task";
  failureReason: string | null;
  discovered: number | null;
  acquired: number | null;
  stored: number | null;
  recognized: number | null;
  read: number | null;
  acquisitionFailures: number | null;
  recognitionFailures: number | null;
  duplicates: number | null;
  skipped: number | null;
  loginEvidence: string | null;
  readingImageNote: string | null;
  failures: ConversationMediaFailure[];
  /** Positions whose response confirmed a sign-in wall. Nothing else is this. */
  loginRequired: number[];
  loginWall: boolean;
  staleMedia: boolean;
  unknown: string[];
  /** True when no recorded failure reason or positive acquisition/recognition count establishes a cause. */
  causeUnknown: boolean;
}

function recordedCount(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/** A non-empty host record is kept exactly as written; whitespace alone is no evidence. */
function recordedEvidence(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/** A recorded free-text field, with secrets removed before it can reach a reply. */
function recordedSafeEvidence(value: string | null | undefined): string | null {
  const text = recordedEvidence(value);
  return text === null ? null : redactSensitiveText(text);
}

/** The media pipeline's categories; a code outside this list is never displayed. */
const SAFE_MEDIA_FAILURE_CODES: ReadonlySet<string> = new Set<string>([
  "unsafe-url", "blocked", "redirect", "unauthorized", "login-required", "http", "not-found",
  "timeout", "network", "too-large", "not-image", "empty", "cancelled", "source-changed",
  "store", "state", "recognition", "ordinal", "unknown",
] satisfies ImageFailureCode[]);

/** The projection allows media positions up to 40; a failure list is bounded the same way. */
const MAX_MEDIA_FAILURE_ORDINAL = 40;

function safeMediaFailure(value: unknown): ConversationMediaFailure | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  const ordinal = item.ordinal;
  if (typeof ordinal !== "number" || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > MAX_MEDIA_FAILURE_ORDINAL) return null;
  const stage = item.stage;
  if (stage !== "acquisition" && stage !== "recognition") return null;
  const code = item.code;
  if (typeof code !== "string" || !SAFE_MEDIA_FAILURE_CODES.has(code)) return null;
  return { ordinal, stage, code };
}

/** Keep only the safe, structured part of a failure list; prose, URLs and statuses are dropped. */
function safeMediaFailures(value: unknown): ConversationMediaFailure[] {
  if (!Array.isArray(value)) return [];
  return value.map(safeMediaFailure).filter((item): item is ConversationMediaFailure => item !== null);
}

/** Structured facts only. Nothing here derives a count from a note or a missing record. */
export function conversationDiagnosis(facts: ConversationDiagnosisFacts): ConversationDiagnosis {
  const discovered = recordedCount(facts.discovered);
  const failures = safeMediaFailures(facts.failures);
  // An explicitly empty list is a recorded zero; an absent list leaves the count unknown.
  const derivedAcquisitionFailures = facts.failures === undefined ? null : failures.filter((item) => item.stage === "acquisition").length;
  const derivedRecognitionFailures = facts.failures === undefined ? null : failures.filter((item) => item.stage === "recognition").length;
  const acquisitionFailures = recordedCount(facts.acquisitionFailures) ?? derivedAcquisitionFailures;
  const recognitionFailures = recordedCount(facts.recognitionFailures) ?? derivedRecognitionFailures;
  const failureReason = recordedSafeEvidence(facts.failureReason);
  const loginEvidence = recordedSafeEvidence(facts.loginEvidence);
  const loginRequired = [...new Set(failures.filter((item) => item.code === "login-required").map((item) => item.ordinal))]
    .sort((a, b) => a - b);
  return {
    status: recordedEvidence(facts.status),
    subject: facts.subject === "task" ? "task" : "reading",
    failureReason,
    discovered,
    acquired: recordedCount(facts.acquired),
    stored: recordedCount(facts.stored),
    recognized: recordedCount(facts.recognized),
    read: recordedCount(facts.read),
    acquisitionFailures,
    recognitionFailures,
    duplicates: recordedCount(facts.duplicates),
    skipped: recordedCount(facts.skipped),
    loginEvidence,
    readingImageNote: recordedEvidence(facts.readingImageNote),
    failures,
    loginRequired,
    loginWall: loginRequired.length > 0,
    staleMedia: facts.staleMedia === true,
    unknown: (facts.unknown ?? []).filter((item) => typeof item === "string" && item.trim().length > 0),
    // Login evidence is a recorded observation, not proof that login caused the failure. Only a
    // recorded failure reason or a positive acquisition/recognition count establishes a cause here.
    causeUnknown: !failureReason
      && !((acquisitionFailures ?? 0) > 0)
      && !((recognitionFailures ?? 0) > 0),
  };
}

function countLine(language: ConversationRequestLanguage, labelZh: string, labelEn: string, value: number | null): string {
  return language === "zh"
    ? `${labelZh}：${value ?? "未知"}`
    : `${labelEn}: ${value ?? "unknown"}`;
}

/**
 * A natural opening sentence before the recorded fields. It states only what the status itself
 * establishes: a historical note is named as a record, never parsed into a cause or a count.
 */
function leadLine(diagnosis: ConversationDiagnosis, language: ConversationRequestLanguage): string {
  const zh = language === "zh";
  const isTask = diagnosis.subject === "task";
  switch (diagnosis.status) {
    case "failed":
    case "blocked":
      return isTask
        ? (zh ? "这次任务没有完成。" : "This task did not complete.")
        : (zh ? "这次阅读没有完成。" : "This reading did not complete.");
    case "cancelled":
      return isTask
        ? (zh ? "这次任务已取消。" : "This task was cancelled.")
        : (zh ? "这次阅读已取消。" : "This reading was cancelled.");
    case "done":
      return isTask
        ? (zh ? "这次任务已经结束。" : "This task finished.")
        : (zh ? "这次阅读已经结束。" : "This reading finished.");
    case null:
      if (isTask) return zh ? "这次任务的最终状态没有记录。" : "The final status of this task was not recorded.";
      return diagnosis.readingImageNote !== null
        ? (zh
          ? "这次阅读的最终状态没有记录，但宿主留下过下面的历史图片记录。"
          : "The final status of this reading was not recorded, but the host left the historical image note below.")
        : (zh ? "这次阅读的最终状态没有记录。" : "The final status of this reading was not recorded.");
    default:
      return isTask
        ? (zh ? "这次任务还没有结束。" : "This task is not finished yet.")
        : (zh ? "这次阅读还没有结束。" : "This reading is not finished yet.");
  }
}

function statusLine(diagnosis: ConversationDiagnosis, language: ConversationRequestLanguage): string {
  const missing = diagnosis.readingImageNote !== null
    ? (language === "zh" ? "未知（任务状态未记录）" : "unknown (task status not recorded)")
    : (language === "zh" ? "未知（宿主未记录）" : "unknown (not recorded by the host)");
  return language === "zh"
    ? `状态：${diagnosis.status ?? missing}`
    : `Status: ${diagnosis.status ?? missing}`;
}

function reasonLine(diagnosis: ConversationDiagnosis, language: ConversationRequestLanguage): string {
  return language === "zh"
    ? `记录的原因：${diagnosis.failureReason}`
    : `Recorded reason: ${diagnosis.failureReason}`;
}

function loginEvidenceLine(diagnosis: ConversationDiagnosis, language: ConversationRequestLanguage): string {
  return language === "zh"
    ? `登录证据：${diagnosis.loginEvidence}`
    : `Login evidence: ${diagnosis.loginEvidence}`;
}

function unknownLine(diagnosis: ConversationDiagnosis, language: ConversationRequestLanguage): string {
  return language === "zh"
    ? `未知：${diagnosis.unknown.join("；")}`
    : `Unknown: ${diagnosis.unknown.join("; ")}`;
}

function causeUnknownLine(language: ConversationRequestLanguage, historicalNote: boolean): string {
  if (historicalNote) {
    return language === "zh"
      ? "原因未知：结构化记录没有确认获取或识别失败，也没有结构化记录可确认的原因；上面的历史图片记录只是原文，未解析为计数或原因，不能据此推断。"
      : "Cause unknown: the structured record does not confirm an acquisition or recognition failure and records no cause; the historical image note above is unparsed text and is not read as counts or a cause.";
  }
  return language === "zh"
    ? "原因未知：现有记录没有确认获取或识别失败，也没有记录可确认的原因，不能推断。"
    : "Cause unknown: no acquisition or recognition failure is established and no cause is recorded; do not infer one.";
}

function statusCauseLine(language: ConversationRequestLanguage, historicalNote: boolean): string {
  if (historicalNote) {
    return language === "zh"
      ? "原因：结构化记录没有确认失败原因；另有一条历史图片记录，本次未展开原文。"
      : "Cause: the structured record does not establish a failure cause; a historical image note exists and is not expanded here.";
  }
  return language === "zh"
    ? "原因：现有记录没有确认失败原因。"
    : "Cause: the record does not establish a failure cause.";
}

function disclaimerLine(language: ConversationRequestLanguage): string {
  return language === "zh"
    ? "以上仅为宿主记录；未记录的部分不能推断。"
    : "This is host-recorded evidence only; missing parts are not inferred.";
}

function staleMediaLine(language: ConversationRequestLanguage): string {
  return language === "zh"
    ? "图片记录与当前请求或来源版本不一致，已忽略；同一请求的旧阅读尝试也不会当作本次证据。"
    : "Recorded image evidence belongs to a different request or source version and was ignored; an older attempt of the same request is not treated as current evidence either.";
}

function failureCategoryLine(failures: readonly ConversationMediaFailure[], language: ConversationRequestLanguage): string {
  const labels = failures.map((item) => language === "zh"
    ? `第 ${item.ordinal} 张 ${item.stage === "acquisition" ? "获取" : "识别"}=${item.code}`
    : `image ${item.ordinal} ${item.stage}=${item.code}`);
  return language === "zh"
    ? `失败分类：${labels.join("；")}。`
    : `Failure categories: ${labels.join("; ")}.`;
}

/** A sign-in suggestion is only made for a response that itself confirmed a wall. */
function loginWallLine(ordinals: readonly number[], language: ConversationRequestLanguage): string {
  return language === "zh"
    ? `第 ${ordinals.join("、")} 张返回登录墙（已确认需要登录）；登录后可以重试这几张。`
    : `Image(s) ${ordinals.join(", ")} returned a confirmed sign-in wall; sign in and retry those positions.`;
}

function failureTotal(diagnosis: ConversationDiagnosis): number | null {
  if (diagnosis.acquisitionFailures !== null && diagnosis.recognitionFailures !== null) {
    return diagnosis.acquisitionFailures + diagnosis.recognitionFailures;
  }
  return diagnosis.failures.length ? diagnosis.failures.length : null;
}

/** Whether any structured image-pipeline observation exists at all. A known image count alone is not one. */
function hasRecordedImagePipeline(diagnosis: ConversationDiagnosis): boolean {
  return diagnosis.acquired !== null || diagnosis.stored !== null || diagnosis.recognized !== null
    || diagnosis.read !== null || diagnosis.duplicates !== null || diagnosis.skipped !== null
    || diagnosis.acquisitionFailures !== null || diagnosis.recognitionFailures !== null
    || diagnosis.failures.length > 0 || diagnosis.readingImageNote !== null;
}

/** Render only the recorded facts. Missing evidence is named as unknown, never guessed or filled in. */
export function renderConversationDiagnosis(diagnosis: ConversationDiagnosis, language: ConversationRequestLanguage): string {
  const lines: string[] = [leadLine(diagnosis, language)];
  lines.push(statusLine(diagnosis, language));
  lines.push(countLine(language, "已发现数量", "Discovered", diagnosis.discovered));
  if (diagnosis.acquired !== null) lines.push(countLine(language, "已获取数量", "Acquired", diagnosis.acquired));
  if (diagnosis.stored !== null) lines.push(countLine(language, "已存储数量", "Stored", diagnosis.stored));
  if (diagnosis.recognized !== null) lines.push(countLine(language, "已识别数量", "Recognized", diagnosis.recognized));
  if (diagnosis.read !== null) lines.push(countLine(language, "已读取数量", "Read", diagnosis.read));
  lines.push(countLine(language, "获取失败数量", "Acquisition failures", diagnosis.acquisitionFailures));
  lines.push(countLine(language, "识别失败数量", "Recognition failures", diagnosis.recognitionFailures));
  if (diagnosis.duplicates !== null) lines.push(countLine(language, "重复数量", "Duplicates", diagnosis.duplicates));
  if (diagnosis.skipped !== null) lines.push(countLine(language, "超出上限数量", "Skipped over the limit", diagnosis.skipped));
  if (diagnosis.failures.length) lines.push(failureCategoryLine(diagnosis.failures, language));
  lines.push(language === "zh"
    ? `登录证据：${diagnosis.loginEvidence ?? "无记录（不能据此判断未登录）"}`
    : `Login evidence: ${diagnosis.loginEvidence ?? "none recorded (this does not prove the person was not logged in)"}`);
  if (diagnosis.loginWall) lines.push(loginWallLine(diagnosis.loginRequired, language));
  if (diagnosis.failureReason !== null) lines.push(reasonLine(diagnosis, language));
  if (diagnosis.readingImageNote !== null) {
    // A historical note is evidence, not a template: no count, label or wording is changed.
    lines.push(language === "zh"
      ? `历史图片记录（原文）：${diagnosis.readingImageNote}`
      : `Historical image note (verbatim): ${diagnosis.readingImageNote}`);
  }
  if (diagnosis.staleMedia) lines.push(staleMediaLine(language));
  if (diagnosis.unknown.length) lines.push(unknownLine(diagnosis, language));
  if (diagnosis.causeUnknown) lines.push(causeUnknownLine(language, diagnosis.readingImageNote !== null));
  lines.push(disclaimerLine(language));
  return lines.join("\n");
}

/**
 * A `status` answer stays a short state line; a `diagnose` answer explains the recorded cause. Both
 * read the same facts, and neither invents an image census for a failure that has no image evidence.
 */
export function conversationDiagnosisReply(
  action: "diagnose" | "status",
  facts: ConversationDiagnosisFacts,
  language: ConversationRequestLanguage,
  compact = false,
): string {
  const diagnosis = conversationDiagnosis(facts);
  if (action === "diagnose") {
    if (compact && diagnosis.readingImageNote && diagnosis.causeUnknown && !diagnosis.staleMedia
        && !diagnosis.loginWall && !diagnosis.loginEvidence && !diagnosis.failureReason
        && !diagnosis.failures.length && diagnosis.acquisitionFailures === null && diagnosis.recognitionFailures === null
        && diagnosis.acquired === null && diagnosis.recognized === null && diagnosis.read === null && diagnosis.stored === null) {
      return language === "zh"
        ? `当时没有留下具体的错误详情，我无法确定原因，也没有证据表明需要重新登录。\n当时的记录是「${diagnosis.readingImageNote}」`
        : `I cannot establish the cause from the available error details. There is no evidence that you need to sign in again.\nRecorded note: “${diagnosis.readingImageNote}”`;
    }
    if (hasRecordedImagePipeline(diagnosis)) return renderConversationDiagnosis(diagnosis, language);
    const lines = [leadLine(diagnosis, language), statusLine(diagnosis, language)];
    if (diagnosis.loginEvidence !== null) lines.push(loginEvidenceLine(diagnosis, language));
    if (diagnosis.failureReason !== null) lines.push(reasonLine(diagnosis, language));
    if (diagnosis.staleMedia) lines.push(staleMediaLine(language));
    if (diagnosis.unknown.length) lines.push(unknownLine(diagnosis, language));
    if (diagnosis.causeUnknown) lines.push(causeUnknownLine(language, diagnosis.readingImageNote !== null));
    lines.push(disclaimerLine(language));
    return lines.join("\n");
  }
  const lines = [leadLine(diagnosis, language), statusLine(diagnosis, language)];
  if (diagnosis.failureReason !== null) lines.push(reasonLine(diagnosis, language));
  if (hasRecordedImagePipeline(diagnosis)) {
    const failed = failureTotal(diagnosis);
    lines.push(language === "zh"
      ? `配图：发现 ${diagnosis.discovered ?? "未知"} 张，已读取 ${diagnosis.read ?? "未知"} 张，失败 ${failed ?? "未知"} 张。`
      : `Images: discovered ${diagnosis.discovered ?? "unknown"}, read ${diagnosis.read ?? "unknown"}, failed ${failed ?? "unknown"}.`);
  }
  if (diagnosis.staleMedia) lines.push(staleMediaLine(language));
  if (diagnosis.loginWall) lines.push(loginWallLine(diagnosis.loginRequired, language));
  else if (diagnosis.causeUnknown && (diagnosis.status === "failed" || diagnosis.status === "blocked")) {
    lines.push(statusCauseLine(language, diagnosis.readingImageNote !== null));
  }
  return lines.join("\n");
}

export function diagnoseConversation(facts: ConversationDiagnosisFacts, language: ConversationRequestLanguage): string {
  return renderConversationDiagnosis(conversationDiagnosis(facts), language);
}

/** The source identity an image record is bound to: the row, its article addresses and its gallery. */
export interface ImageSourceIdentity {
  id?: string | null;
  url?: string | null;
  articleUrl?: string | null;
  articleMetadata?: { images?: readonly (string | null | undefined)[] | null } | null;
}

/**
 * The version the image record is bound to. It deliberately excludes titles and evidence, which can
 * change without changing which images were read. The writer and the reader share this function so a
 * stored record can be rejected when the source row or its gallery was replaced.
 */
export function mediaSourceVersion(source: ImageSourceIdentity): string {
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([source.id ?? null, source.url ?? null, source.articleUrl ?? null, source.articleMetadata?.images ?? null]))
    .digest("hex");
}

/**
 * One media-pipeline run, bound to the reading request, the source identity and the reading attempt
 * it measured. Written by the article intake and read here; it carries counts and safe categories
 * only, never a URL, a credential or an exception message. `attempt` is null on records written
 * before the counter existed, so an older record stays readable when no retry has happened.
 */
export interface ReadingImageFactsRecord {
  version: 1;
  requestId: string | null;
  sourceId: string;
  sourceVersion: string;
  /** The reading attempt this record measured; null when the writer did not bind one. */
  attempt: number | null;
  discovered: number;
  downloaded: number;
  stored: number | null;
  recognized: number;
  read: number;
  duplicates: number;
  skipped: number;
  acquisitionFailures: number;
  recognitionFailures: number;
  failures: ConversationMediaFailure[];
}

export interface ReadingImageFactsInput {
  requestId?: string | null;
  sourceId: string;
  sourceVersion: string;
  /** The reading attempt this run measured; omitted only by callers that cannot bind one. */
  attempt?: number | null;
  discovered: number;
  downloaded: number;
  stored?: number | null;
  recognized: number;
  read: number;
  duplicates: number;
  skipped: number;
  acquisitionFailures: number;
  recognitionFailures: number;
  failures: readonly { ordinal: number; stage: string; code: string }[];
}

function nonNegativeCount(value: number): number {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Serialize the intake's structured image result. The reading pipeline shares this builder so the
 * stored record always has exactly the shape, fields and safe categories that diagnosis reads back.
 */
export function readingImageFactsJson(input: ReadingImageFactsInput): string {
  const record: ReadingImageFactsRecord = {
    version: 1,
    requestId: typeof input.requestId === "string" && input.requestId.trim() ? input.requestId.trim() : null,
    sourceId: input.sourceId,
    sourceVersion: input.sourceVersion,
    attempt: typeof input.attempt === "number" && Number.isInteger(input.attempt) && input.attempt >= 0 ? input.attempt : null,
    discovered: nonNegativeCount(input.discovered),
    downloaded: nonNegativeCount(input.downloaded),
    stored: input.stored === null || input.stored === undefined ? null : nonNegativeCount(input.stored),
    recognized: nonNegativeCount(input.recognized),
    read: nonNegativeCount(input.read),
    duplicates: nonNegativeCount(input.duplicates),
    skipped: nonNegativeCount(input.skipped),
    acquisitionFailures: nonNegativeCount(input.acquisitionFailures),
    recognitionFailures: nonNegativeCount(input.recognitionFailures),
    failures: safeMediaFailures(input.failures),
  };
  return JSON.stringify(record);
}

/** Parse only a well-formed structured record; damaged or unknown shapes stay unknown. */
export function parseReadingImageFactsRecord(raw: string | null | undefined): ReadingImageFactsRecord | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return null;
  if (typeof record.sourceId !== "string" || !record.sourceId) return null;
  if (typeof record.sourceVersion !== "string" || !record.sourceVersion) return null;
  const discovered = recordedCount(record.discovered as number | null | undefined);
  const downloaded = recordedCount(record.downloaded as number | null | undefined);
  const recognized = recordedCount(record.recognized as number | null | undefined);
  const read = recordedCount(record.read as number | null | undefined);
  const duplicates = recordedCount(record.duplicates as number | null | undefined);
  const skipped = recordedCount(record.skipped as number | null | undefined);
  const acquisitionFailures = recordedCount(record.acquisitionFailures as number | null | undefined);
  const recognitionFailures = recordedCount(record.recognitionFailures as number | null | undefined);
  const stored = record.stored === null ? null : recordedCount(record.stored as number | null | undefined);
  const attempt = record.attempt === undefined || record.attempt === null
    ? null
    : recordedCount(record.attempt as number | null | undefined);
  if (discovered === null || downloaded === null || recognized === null || read === null
      || duplicates === null || skipped === null || acquisitionFailures === null
      || recognitionFailures === null || (record.stored !== null && stored === null)
      || (record.attempt !== undefined && record.attempt !== null && attempt === null)) return null;
  return {
    version: 1,
    requestId: typeof record.requestId === "string" && record.requestId.trim() ? record.requestId.trim() : null,
    sourceId: record.sourceId,
    sourceVersion: record.sourceVersion,
    attempt,
    discovered,
    downloaded,
    stored,
    recognized,
    read,
    duplicates,
    skipped,
    acquisitionFailures,
    recognitionFailures,
    failures: safeMediaFailures(record.failures),
  };
}

/** The structural task/source subset the host uses to build diagnosis facts without guessing. */
export interface ReadingDiagnosisRecord {
  status?: string | null;
  statusReason?: string | null;
  subject?: "reading" | "task";
  meta?: Readonly<Record<string, string | undefined>> | null;
  source?: {
    id?: string | null;
    articleMetadata?: { images?: readonly (string | null | undefined)[] | null } | null;
    articleEvidence?: readonly { section?: string | null }[] | null;
  } | null;
  /** The live source identity, when the caller can compute it; used only to reject stale records. */
  sourceVersion?: string | null;
  /** Counts from the host's media pipeline; absent counts stay unknown. */
  media?: {
    discovered?: number | null;
    acquired?: number | null;
    recognized?: number | null;
    acquisitionFailures?: number | null;
    recognitionFailures?: number | null;
    duplicates?: number | null;
    skipped?: number | null;
  } | null;
  loginEvidence?: string | null;
  unknown?: readonly string[];
}

/**
 * A login observation only when the task's own structured stage says login is involved. A missing
 * academic request or mode is not evidence that the person was not logged in.
 */
function loginEvidenceFromMeta(meta: Readonly<Record<string, string | undefined>>): string | null {
  const stage = meta.readingStage ?? meta.articleStage;
  if (stage === "login" || meta.readingPhase === "login") return "readingStage=login";
  if (meta.academicLoginRequest?.trim()) return "academicLoginRequest recorded";
  if (meta.academicLoginMode?.trim()) return `academicLoginMode=${meta.academicLoginMode.trim()}`;
  return null;
}

interface RecordedMedia {
  image: ReadingImageFactsRecord | null;
  failures: ConversationMediaFailure[] | null;
  stale: boolean;
}

/** The persisted reading attempt; anything that is not a plain non-negative integer is unknown. */
function recordedAttempt(value: string | undefined): number | null {
  const text = value?.trim() ?? "";
  if (!/^\d+$/.test(text)) return null;
  const attempt = Number(text);
  return Number.isSafeInteger(attempt) ? attempt : null;
}

/**
 * Read the structured image record only while it still names this request, source, version and
 * reading attempt. The older `readingImageFailures` array is still structured evidence and is
 * accepted without binding; a record written for a replacement request, source or attempt is
 * ignored rather than shown against the live one. A legacy record with no attempt stays readable
 * on the first attempt but is stale once the same request has been retried.
 */
function recordedMedia(record: ReadingDiagnosisRecord, meta: Readonly<Record<string, string | undefined>>): RecordedMedia {
  const raw = meta.readingImageFacts;
  if (typeof raw === "string" && raw.trim()) {
    const image = parseReadingImageFactsRecord(raw);
    if (!image) return { image: null, failures: null, stale: true };
    const requestId = meta.articleRequestId?.trim() || null;
    const sourceId = record.source?.id?.trim() || null;
    const sourceVersion = record.sourceVersion?.trim() || null;
    const attempt = recordedAttempt(meta.readingAttempts);
    if ((image.requestId && requestId && image.requestId !== requestId)
        || (sourceId && image.sourceId !== sourceId)
        || (sourceVersion && image.sourceVersion !== sourceVersion)
        || (image.attempt !== null && attempt !== null && image.attempt !== attempt)
        || (image.attempt === null && attempt !== null && attempt > 1)) {
      return { image: null, failures: null, stale: true };
    }
    return { image, failures: image.failures, stale: false };
  }
  const legacy = meta.readingImageFailures;
  if (typeof legacy === "string" && legacy.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(legacy);
    } catch {
      return { image: null, failures: null, stale: false };
    }
    return { image: null, failures: safeMediaFailures(parsed), stale: false };
  }
  return { image: null, failures: null, stale: false };
}

/**
 * Build facts from the host's structured task/source record. A stored image record is used only for
 * the request, source version and reading attempt it measured; its counts and safe failure
 * categories are read back structurally. The historical `readingImageNote` is passed through
 * verbatim and is never parsed.
 */
export function readingDiagnosisFacts(record: ReadingDiagnosisRecord): ConversationDiagnosisFacts {
  const meta = record.meta ?? {};
  const images = record.source?.articleMetadata?.images;
  const discovered = Array.isArray(images)
    ? new Set(images.filter((url): url is string => typeof url === "string" && !!url.trim())).size
    : null;
  const recorded = recordedMedia(record, meta);
  const image = recorded.image;
  const failures = recorded.failures;
  const failureCount = (stage: "acquisition" | "recognition"): number | null =>
    failures === null ? null : failures.filter((item) => item.stage === stage).length;
  const subject = record.subject === "task" ? "task" : "reading";
  return {
    status: record.status ?? null,
    subject,
    failureReason: recordedSafeEvidence(meta.readingError) ?? (subject === "task" ? recordedSafeEvidence(record.statusReason) : null),
    discovered: recordedCount(record.media?.discovered) ?? image?.discovered ?? discovered,
    acquired: recordedCount(record.media?.acquired) ?? image?.downloaded ?? null,
    stored: image?.stored ?? null,
    recognized: recordedCount(record.media?.recognized) ?? image?.recognized ?? null,
    read: image?.read ?? null,
    acquisitionFailures: recordedCount(record.media?.acquisitionFailures) ?? image?.acquisitionFailures ?? failureCount("acquisition"),
    recognitionFailures: recordedCount(record.media?.recognitionFailures) ?? image?.recognitionFailures ?? failureCount("recognition"),
    duplicates: recordedCount(record.media?.duplicates) ?? image?.duplicates ?? null,
    skipped: recordedCount(record.media?.skipped) ?? image?.skipped ?? null,
    loginEvidence: recordedSafeEvidence(record.loginEvidence) ?? recordedSafeEvidence(loginEvidenceFromMeta(meta)),
    readingImageNote: recordedEvidence(meta.readingImageNote),
    ...(failures !== null ? { failures } : {}),
    ...(recorded.stale ? { staleMedia: true } : {}),
    unknown: record.unknown ?? [],
  };
}
