/**
 * Host-side delivery of conversation images.
 *
 * The semantic layer may choose `media` or `retry-images` and name only a per-turn target code and
 * one-based positions. This module is the seam that turns that decision into either an inert
 * `SemanticPlan` (`prepareMediaPlan`) or an actual transport send (`deliverMediaPlan`). It does not
 * call a model, and it never puts bytes, paths, rows or image names into a model-facing candidate.
 *
 * The two phases are deliberately separate:
 *
 * 1. `prepareMediaPlan({ plan, window, resolution, actor, opts })` rechecks the captured target,
 *    resolves the request against this turn's authorized projection and the actual delivered set,
 *    and returns a `SemanticPlan`. It sends nothing, writes no message and says nothing succeeded.
 *    The execution data is held in a private WeakMap keyed by that exact returned object, so a
 *    clone, a JSON round-trip or a model-authored object cannot be delivered. The returned plan is
 *    an inert carrier: call `deliverMediaPlan` with the same object and a host-resolved target.
 *
 * 2. `deliverMediaPlan(plan, { target, sendText, sendImage, text?, ... })` claims the prepared plan
 *    once, reads the original bytes through `media/store`, sends the optional unchanged text and
 *    the selected original ordinals, and reports exactly what the channel accepted.
 *
 * WeChat integration shape (no WeChat code is imported here):
 *
 * ```ts
 * const prepared = prepareMediaPlan({ plan, window, resolution, actor, opts });
 * const result = await deliverMediaPlan(prepared, {
 *   target: { externalUserId, openKfId },
 *   sendText: async (target, text) => sendWecomKfText(target, text),
 *   sendImage: async (target, image, revalidate) => {
 *     const upload = await uploadWecomKfImage(target, image); // upload first
 *     if (!(await revalidate())) return false;               // then reauthorize
 *     await sendWecomKfImageMessage(target, upload);          // only then send
 *     return true;
 *   },
 * });
 * ```
 *
 * `sendImage` receives `(target, image, revalidate)`. `revalidate()` is the host callback the
 * transport must call after uploading and immediately before `send`; it rechecks the same target
 * and re-reads the same original bytes and ordinal. If the target expired, the message was
 * withdrawn or the original changed, it returns `false` and that image is not sent.
 *
 * `retry-images` is a separate, explicitly authorized path. It refills only missing source images
 * through `media/acquire`, retries a bounded number of transport attempts, never rewrites the
 * accompanying text and never compacts or renumbers an ordinal. `media` never retries by itself.
 * A target-less `media` request with no positions resends only the recent set the channel actually
 * accepted, read again through `media/store`; it stores no image bytes and claims no unsent part.
 */
import type { ConversationRequestResolution } from "../answer/conversation-request";
import {
  revalidateConversationTarget,
  withRevalidatedConversationTarget,
  type CapturedConversationTarget,
  type ConversationTargetOptions,
  type ConversationTargetWindow,
} from "../answer/conversation-targets";
import type { Actor, IntakeOptions } from "../engine/tasks";
import type { SemanticPlan } from "../semantics/intake";
import { db } from "../store";
import {
  refillSourceImages,
  type ImageFailureCode,
  type ImageLoader,
} from "./acquire";
import { createDurableMediaReplyState } from "./history";
import {
  createMediaReplier,
  MEDIA_REPLY_LIMITS,
  type MediaAccess as ReplyMediaAccess,
  type MediaBinding,
  type MediaCandidate,
  type MediaCandidateView,
  type MediaDeliveryRecord,
  type MediaImage,
  type MediaImageFailure,
  type MediaImageFailureReason,
  type MediaImageReader,
  type MediaImageRequest,
  type MediaPlan,
  type MediaReplyFailureReason,
  type MediaReplyLimits,
  type MediaReplyResult,
  type MediaReplyState,
  type MediaSentPart,
} from "./reply";
import {
  readMessageImage,
  readSourceImage,
  storeSourceImage,
} from "./store";

/** The same durable state the default uses, so a host may inject it explicitly in a scoped test. */
export { createDurableMediaReplyState };

/** An image sender's third argument: call after upload and before the channel send. */
export type MediaDeliveryRevalidate = () => Promise<boolean>;

/**
 * The transport signature for one image. Returning `true` means the channel accepted that exact
 * image; it is never inferred from calling the sender.
 */
export type MediaDeliveryImageSender<TTarget> = (
  target: TTarget,
  image: MediaImage,
  revalidate: MediaDeliveryRevalidate,
) => Promise<boolean>;

export type MediaDeliveryTextSender<TTarget> = (target: TTarget, text: string) => Promise<boolean>;

export type MediaDeliveryAction = "media" | "retry-images";

/** Bounded transport attempts per image for the explicit retry path. */
export const MEDIA_DELIVERY_RETRY_ATTEMPTS = 2;

/** The retry path never delays a foreground reply for long. */
export const MEDIA_DELIVERY_RETRY_DELAY_MS = 100;

export interface PrepareMediaPlanInput {
  /** The validated semantic plan whose `conversationRequest` named media or retry-images. */
  plan: SemanticPlan;
  /** The host window captured before inference. */
  window: ConversationTargetWindow;
  /** The host resolution of that request. A refusal/clarification stays a refusal. */
  resolution: ConversationRequestResolution;
  actor: Actor;
  opts: IntakeOptions;
  /**
   * Optional server-owned delivered-set state. The default is the durable store (`media/history`),
   * so a restart keeps the actual set; a test may inject process-local memory instead.
   */
  state?: MediaReplyState;
  /** Injectable clock for the same window, history and expiry boundaries. */
  now?: () => number;
  limits?: MediaReplyLimits;
}

export interface RefillFailure {
  ordinal: number;
  code: ImageFailureCode;
  reason: string;
}

export interface MediaRetrySummary {
  action: "retry-images";
  /** Total image-send attempts, including each image's first attempt. */
  attempts: number;
  /** Attempts after a first attempt, bounded by `maxAttemptsPerImage`. */
  retried: number;
  maxAttemptsPerImage: number;
  /** Original ordinals actually acquired and stored during this retry. */
  refilled: number[];
  refillFailures: RefillFailure[];
  refillNote: string | null;
}

export type MediaDeliveryStatus = "delivered" | "partial" | "not-delivered" | "not-prepared" | "already-started";

export type MediaDeliveryFailureReason =
  | MediaReplyFailureReason
  | "not-prepared"
  | "already-started"
  | "invalid-transport"
  | "target-changed"
  | "retry-not-authorized";

export interface MediaDeliveryResult {
  status: MediaDeliveryStatus;
  /** True only when every requested image was accepted. A partial batch is not success. */
  ok: boolean;
  action: MediaDeliveryAction | null;
  reason: MediaDeliveryFailureReason | null;
  candidate: MediaCandidateView | null;
  /** Original one-based positions actually confirmed by the transport, ascending. */
  deliveredOrdinals: number[];
  /** Every requested position that did not reach the person, with its original number. */
  failed: MediaImageFailure[];
  sent: MediaSentPart[];
  record: MediaDeliveryRecord | null;
  recorded: boolean;
  /** Host-written status text. It never calls an unsent position delivered. */
  text: string;
  /** True when `text` was accepted by `sendText` in this call. */
  textSent: boolean;
  /** True when the optional caller caption was accepted by `sendText`. */
  captionSent: boolean;
  retry: MediaRetrySummary | null;
}

export interface DeliverMediaPlanDeps<TTarget> {
  /** Host-resolved transport recipient. Never taken from the model or the plan. */
  target: TTarget;
  sendText: MediaDeliveryTextSender<TTarget>;
  sendImage: MediaDeliveryImageSender<TTarget>;
  /**
   * Optional caption sent before the images. It is passed through byte-for-byte and is never
   * rewritten, including on retry.
   */
  text?: string | null;
  /** Only for the explicit retry path; `media` always tries each image once. */
  maxAttemptsPerImage?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * The acquisition network seam. Tests pass a loader and never reach a real network. Production
   * may omit it and let `media/acquire` use its checked HTTPS download path.
   */
  imageLoader?: ImageLoader;
  request?: (url: string, init: RequestInit) => Promise<Response>;
  lookup?: (host: string) => Promise<{ address: string }[]>;
  /** Persist exactly the confirmed parts. The delivered-set state is written separately by reply. */
  recordDelivery?: (record: MediaDeliveryRecord) => void | Promise<void>;
}

interface PreparedMedia {
  version: 1;
  action: MediaDeliveryAction;
  plan: SemanticPlan;
  window: ConversationTargetWindow;
  /** The target the actual media plan names, after initial revalidation. */
  target: CapturedConversationTarget;
  targetOpts: ConversationTargetOptions;
  actor: Actor;
  access: ReplyMediaAccess;
  binding: MediaBinding;
  conversation: string;
  /** Exact original ordinals captured from the resolved plan; delivery never re-resolves them. */
  ordinals: number[];
  /** Positions the resolved plan already knew were gaps; they must survive to the result. */
  plannedFailed: MediaImageFailure[];
  request: MediaImageRequest;
  candidates: readonly MediaCandidate[];
  candidateView: MediaCandidateView;
  media: MediaPlan;
  state: MediaReplyState;
  now: () => number;
  limits: MediaReplyLimits;
  claimed: boolean;
}

/** A plan is deliverable only through the exact object this WeakMap authorised. */
const preparedMedia = new WeakMap<SemanticPlan, PreparedMedia>();
// Production omits `state`; the delivered set must then survive a daemon restart. The durable
// implementation stores only metadata in the existing store, never image bytes.
const defaultState = createDurableMediaReplyState();

const noopReader: MediaImageReader = {
  async readSourceImage() {
    return null;
  },
  async readMessageImage() {
    return null;
  },
};

function cleanNow(source: (() => number) | undefined): () => number {
  return () => {
    const value = source?.() ?? Date.now();
    return Number.isFinite(value) ? value : Date.now();
  };
}

function prepareReplier(state: MediaReplyState, now: () => number, limits: MediaReplyLimits | undefined) {
  return createMediaReplier<unknown>({
    reader: noopReader,
    sendText: async () => false,
    sendImage: async () => false,
    state,
    now,
    ...(limits ?? {}),
  });
}

function clip(value: string | null | undefined, max: number): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function languageOf(plan: SemanticPlan): "zh" | "en" {
  return plan.language === "zh" ? "zh" : "en";
}

function line(language: "zh" | "en", zh: string, en: string): string {
  return language === "zh" ? zh : en;
}

function ordinalList(values: readonly number[], language: "zh" | "en"): string {
  return values.length ? values.join(language === "zh" ? "、" : ", ") : line(language, "无", "none");
}

function reasonText(reason: MediaImageFailureReason, language: "zh" | "en"): string {
  switch (reason) {
    case "missing":
      return line(language, "缺失", "missing");
    case "not-delivered":
      return line(language, "不在实际已投递集中", "not in the delivered set");
    case "unavailable":
      return line(language, "不可读取", "unavailable");
    case "invalid-image":
      return line(language, "图片无效", "invalid image");
    case "stale":
      return line(language, "目标或原件已变化", "target or original changed");
    case "send-failed":
      return line(language, "发送失败", "send failed");
  }
}

function failedSummary(failed: readonly MediaImageFailure[], language: "zh" | "en"): string {
  const open = language === "zh" ? "（" : " (";
  const close = language === "zh" ? "）" : ")";
  return failed
    .map((failure) => `${line(language, "第 ", "image ")}${failure.ordinal}${line(language, " 张", "")}${open}${reasonText(failure.reason, language)}${close}`)
    .join(language === "zh" ? "；" : "; ");
}

function summaryText(
  language: "zh" | "en",
  delivered: readonly number[],
  failed: readonly MediaImageFailure[],
): string {
  if (!delivered.length) {
    if (!failed.length) {
      return line(language,
        "没有图片发送成功，本次没有确认任何图片。",
        "No image was sent; nothing was confirmed.");
    }
    return line(language,
      `没有图片发送成功；${failedSummary(failed, language)} 未发送，序号保持不变。`,
      `No image was sent; ${failedSummary(failed, language)} was not sent. Positions were not renumbered.`);
  }
  if (!failed.length) {
    return line(language,
      `已发送第 ${ordinalList(delivered, language)} 张图片。`,
      `Sent image${delivered.length === 1 ? "" : "s"} ${ordinalList(delivered, language)}.`);
  }
  return line(language,
    `已发送第 ${ordinalList(delivered, language)} 张；${failedSummary(failed, language)} 未发送，序号保持不变。`,
    `Sent image${delivered.length === 1 ? "" : "s"} ${ordinalList(delivered, language)}; ${failedSummary(failed, language)} was not sent. Positions were not renumbered.`);
}

function honestAnswer(
  plan: SemanticPlan,
  text: string,
  taskId: string | null,
): SemanticPlan {
  const { answerReply: _ignoredReply, capabilityReply: _ignoredCapability, ...rest } = plan;
  return {
    ...rest,
    action: "answer",
    targetTaskId: null,
    answerTaskId: taskId ?? plan.answerTaskId ?? null,
    answerEvidence: [],
    capabilityIds: [],
    clarification: null,
    answerReply: text,
    understanding: { ...plan.understanding, conversationRequest: null },
  };
}

/**
 * The inert prepared carrier. It deliberately has no `answerReply`: nothing has been sent, so there
 * is no success text to show. The caller must deliver this exact object and render the result text.
 */
function inertAnswer(plan: SemanticPlan, taskId: string | null): SemanticPlan {
  const { answerReply: _ignoredReply, capabilityReply: _ignoredCapability, ...rest } = plan;
  return {
    ...rest,
    action: "answer",
    targetTaskId: null,
    answerTaskId: taskId ?? plan.answerTaskId ?? null,
    answerEvidence: [],
    capabilityIds: [],
    clarification: null,
    understanding: { ...plan.understanding, conversationRequest: null },
  };
}

function mediaFailureText(
  language: "zh" | "en",
  reason: MediaReplyFailureReason,
  maxImages: number,
): string {
  switch (reason) {
    case "missing":
    case "nothing-delivered":
      return line(language,
        "这些位置不在实际已投递的图片中，本次没有发送任何图片。",
        "Those positions are not in the delivered image set. Nothing was sent.");
    case "expired":
      return line(language,
        "已投递图片的授权已过期，本次没有发送任何图片。",
        "The delivered-image authorization has expired. Nothing was sent.");
    case "stale":
      return line(language,
        "这些图片或来源已经变化，本次没有发送任何图片。",
        "Those images or their source changed. Nothing was sent.");
    case "too-many":
      return line(language,
        `一次最多发送 ${maxImages} 张图片，本次没有发送任何图片。`,
        `At most ${maxImages} images can be sent at once. Nothing was sent.`);
    case "ordinal-required":
      return refusalText(language, "position-required");
    case "candidate-required":
    case "same-name":
    case "not-authorized":
    case "invalid-candidate":
      return refusalText(language, "target");
    case "invalid-request":
      return refusalText(language, "position");
    case "invalid-access":
      return line(language,
        "当前设备或会话不能读取这些图片，本次没有发送任何图片。",
        "This device or conversation cannot read those images. Nothing was sent.");
    case "send-failed":
    case "unavailable":
    case "invalid-image":
      return line(language,
        "这些图片暂时不可读取或发送，本次没有确认发送。",
        "Those images could not be read or sent; nothing was confirmed.");
  }
}

function refusalText(
  language: "zh" | "en",
  reason:
    | "notify"
    | "target"
    | "no-media"
    | "position"
    | "position-required"
    | "retry-not-authorized"
    | "no-plan",
): string {
  switch (reason) {
    case "notify":
      return line(language,
        "只读设备不能读取或发送图片，本次没有发送任何图片。",
        "A notify-only device cannot read or send images. Nothing was sent.");
    case "target":
      return line(language,
        "这个会话或帖子已不在本轮授权范围内，本次没有发送任何图片。",
        "That conversation or post is not authorized this turn. Nothing was sent.");
    case "no-media":
      return line(language,
        "这个目标没有可用的图片，本次没有发送任何图片。",
        "That target has no available image. Nothing was sent.");
    case "position":
      return line(language,
        "要发送的图片位置不在本轮授权范围内，本次没有发送任何图片。",
        "A requested image position was not authorized this turn. Nothing was sent.");
    case "position-required":
      return line(language,
        "请指明要哪几张图片；本次没有发送任何图片。",
        "Say which image positions you mean. Nothing was sent.");
    case "retry-not-authorized":
      return line(language,
        "重试图片需要明确的重试请求，本次没有发送任何图片。",
        "Retrying images needs an explicit retry request. Nothing was sent.");
    case "no-plan":
      return line(language,
        "没有可执行的图片计划，本次没有发送任何图片。",
        "There is no deliverable media plan. Nothing was sent.");
  }
}

function targetOptions(window: ConversationTargetWindow, opts: IntakeOptions): ConversationTargetOptions {
  return {
    taskId: opts.taskId ?? window.taskId,
    ...(opts.context !== undefined ? { context: opts.context } : { context: window.taskId }),
    ...(opts.parallel !== undefined
      ? { parallel: opts.parallel }
      : window.parallel !== null
        ? { parallel: window.parallel }
        : {}),
    ...(opts.fresh !== undefined ? { fresh: opts.fresh } : {}),
  };
}

function sameTarget(a: CapturedConversationTarget, b: CapturedConversationTarget): boolean {
  return a.taskId === b.taskId
    && a.origin === b.origin
    && a.rowId === b.rowId
    && a.sourceId === b.sourceId;
}

function targetForLocator(window: ConversationTargetWindow, plan: MediaPlan): CapturedConversationTarget | null {
  const locator = plan.locator;
  if (locator.kind === "source") {
    const matches = window.targets.filter((target) =>
      target.origin === "forwarded-post"
      && target.sourceId === locator.source.id
      && target.sourceVersion === locator.version);
    // The per-turn code is stable within this window; prefer it when two posts quote the same
    // source so the report names the post the person actually addressed.
    return matches.find((target) => target.code === plan.candidate.code) ?? matches[0] ?? null;
  }
  return window.targets.find((target) =>
    target.origin === "image-message"
    && target.rowId === locator.row.id
    && target.messageVersion === locator.version) ?? null;
}

function candidateFor(
  window: ConversationTargetWindow,
  target: CapturedConversationTarget,
  binding: MediaBinding,
): MediaCandidate | null {
  const ordinals = [...target.mediaOrdinals].filter((ordinal) => Number.isInteger(ordinal) && ordinal >= 1 && ordinal <= 40).sort((a, b) => a - b);
  if (!ordinals.length) return null;
  const imageCount = ordinals[ordinals.length - 1]!;
  if (target.origin === "forwarded-post") {
    if (!target.sourceId || !target.sourceVersion) return null;
    return {
      kind: "source",
      source: { id: target.sourceId },
      code: target.code,
      title: clip(target.title, 300) || "delivered post",
      imageCount,
      version: target.sourceVersion,
      binding,
      expiresAt: window.expiresAt,
    };
  }
  if (target.origin === "image-message") {
    if (target.rowId === null || !target.messageVersion) return null;
    return {
      kind: "message",
      row: { id: target.rowId, taskId: target.taskId },
      code: target.code,
      title: clip(target.title, 300) || "image message",
      imageCount,
      version: target.messageVersion,
      binding,
      expiresAt: window.expiresAt,
    };
  }
  return null;
}

function bindingOf(window: ConversationTargetWindow, actor: Actor): MediaBinding {
  return {
    device: actor.device,
    conversation: window.rootTaskId,
    taskId: window.rootTaskId,
    ...(window.parallel !== null ? { parallel: window.parallel } : {}),
  };
}

function accessOf(window: ConversationTargetWindow, actor: Actor): ReplyMediaAccess {
  return {
    actor: { device: actor.device, scope: actor.scope },
    ...(window.parallel !== null ? { parallel: window.parallel } : {}),
    taskId: window.rootTaskId,
  };
}

type PositionMode = "offered" | "delivered" | "bare";

function requestedPositions(
  target: CapturedConversationTarget,
  resolution: Extract<ConversationRequestResolution, { kind: "resolved" }> | null,
  mode: PositionMode,
): { ok: true; ordinals: number[]; all: boolean } | { ok: false; reason: "position" | "position-required" } {
  // A bare target-less request means the set that already reached the person. The reply layer
  // selects exactly its accepted ordinals; the host names no position of its own here.
  if (mode === "bare") return { ok: true, ordinals: [], all: false };
  if (!resolution) return { ok: false, reason: "position" };
  if (mode === "delivered") {
    // The delivered set, not this turn's current post, owns the allowed positions. `all` stays a
    // set request so a gap is never replaced by the neighbouring image.
    if (resolution.all === true) return { ok: true, ordinals: [], all: true };
    for (const ordinal of resolution.ordinals) {
      if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > 40) return { ok: false, reason: "position" };
    }
    return { ok: true, ordinals: [...resolution.ordinals], all: false };
  }
  const offered = new Set(target.mediaOrdinals);
  // `resolveConversationRequest` materialises `all` as the offered positions. Keeping that list
  // explicit is what prevents a blank source position from becoming a request for its neighbour.
  const requested = resolution.all === true
    ? (resolution.ordinals.length ? resolution.ordinals : target.mediaOrdinals)
    : resolution.ordinals;
  if (!requested.length) return { ok: false, reason: "position-required" };
  for (const ordinal of requested) {
    if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > 40 || !offered.has(ordinal)) {
      return { ok: false, reason: "position" };
    }
  }
  return { ok: true, ordinals: [...requested], all: resolution.all === true };
}

/**
 * Read the current source/message record for one original position. A missing record is a gap; an
 * authorization, version or withdrawal failure is a refusal, never a fallback to another image.
 */
async function readOriginal(
  access: ReplyMediaAccess,
  plan: MediaPlan,
  ordinal: number,
): Promise<{ bytes: Uint8Array; mime: string } | null> {
  const locator = plan.locator;
  if (locator.kind === "source") {
    const source = db().savedSource(locator.source.id);
    if (!source) return null;
    const record = await readSourceImage(access, source, ordinal);
    return record ? { bytes: record.bytes, mime: record.mime } : null;
  }
  const row = db().threadRow(locator.row.id);
  if (!row) return null;
  const record = await readMessageImage(access, row, ordinal);
  return record ? { bytes: record.bytes, mime: record.mime } : null;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function storeReader(access: ReplyMediaAccess): MediaImageReader {
  return {
    async readSourceImage(_access, source, ordinal) {
      const current = db().savedSource(source.id);
      if (!current) return null;
      const record = await readSourceImage(access, current, ordinal);
      return record ? { bytes: record.bytes, mime: record.mime, ordinal: record.ordinal } : null;
    },
    async readMessageImage(_access, row, ordinal) {
      const current = db().threadRow(row.id);
      if (!current) return null;
      const record = await readMessageImage(access, current, ordinal);
      return record ? { bytes: record.bytes, mime: record.mime, ordinal: record.ordinal } : null;
    },
  };
}

/**
 * Turn one validated media/retry request into an inert semantic plan.
 *
 * This function reads authorization and delivered-set state only. It never reads image bytes, calls
 * a transport, writes a row or claims that anything was delivered. On a refusal it returns an
 * honest answer plan with no WeakMap binding, so `deliverMediaPlan` cannot execute it.
 */
export function prepareMediaPlan(input: PrepareMediaPlanInput): SemanticPlan {
  const { plan, window, resolution, actor, opts } = input;
  const request = plan?.understanding?.conversationRequest ?? null;
  const action: MediaDeliveryAction | null = request?.action === "media" || request?.action === "retry-images"
    ? request.action
    : null;
  if (!action || !request) return plan;

  const language = languageOf(plan);
  const taskId = window?.rootTaskId ?? plan.answerTaskId ?? null;
  const failed = (reason: Parameters<typeof refusalText>[1]): SemanticPlan =>
    honestAnswer(plan, refusalText(language, reason), taskId);

  if (actor.scope === "notify") return failed("notify");
  if (!window || window.version !== 1 || !Array.isArray(window.targets)) return failed("target");
  if (!opts || opts.fresh) return failed("target");

  // `media` without a target names whatever this channel actually delivered last. Retry is
  // different: its host-resolved current target is the subject being retried, so it must keep
  // every offered position rather than restricting to a delivered subset.
  const explicitTarget = request.target !== undefined && request.target !== null;
  const targetlessMedia = action === "media" && !explicitTarget;
  const bareMedia = targetlessMedia
    && request.all !== true
    && (request.ordinals === undefined || request.ordinals === null || request.ordinals.length === 0);
  const clarifying = plan.understanding?.needsClarification === true
    || plan.understanding?.relation === "ambiguous"
    || (plan.understanding?.intents ?? []).some((intent) => intent.kind === "ambiguous");

  const targetOpts = targetOptions(window, opts);
  const now = cleanNow(input.now);
  const limits = input.limits ?? {};
  const state = input.state ?? defaultState;
  const replier = prepareReplier(state, now, limits);
  const binding = bindingOf(window, actor);
  const access = accessOf(window, actor);
  const history = replier.history(binding);
  const replyRefused = (reason: MediaReplyFailureReason): SemanticPlan =>
    honestAnswer(plan, mediaFailureText(
      language,
      reason,
      limits.maxImagesPerReply ?? MEDIA_REPLY_LIMITS.maxImagesPerReply,
    ), taskId);

  // A saved set that has expired or is unreadable is refused. Falling back to the current post
  // would silently send the same ordinal from another article.
  if (targetlessMedia && !clarifying) {
    if (history.malformed) return replyRefused("stale");
    if (history.stored && !history.current) return replyRefused("expired");
  }
  const canResendBareSet = bareMedia && !clarifying && history.current !== null;

  if (!resolution) return failed("no-plan");
  if (resolution.kind !== "resolved") {
    // A bare target-less request resends the actual delivered set, not the default current target.
    // A host refusal that only says the current target has no media therefore does not block that
    // set; every other refusal or clarification is still shown verbatim.
    const resendable = canResendBareSet && (resolution.kind === "refused" || resolution.kind === "clarify");
    if (!resendable) {
      if (resolution.kind === "refused" || resolution.kind === "clarify") {
        return honestAnswer(plan, resolution.text, taskId);
      }
      return failed("no-plan");
    }
  }
  if (resolution.kind === "resolved" && resolution.action !== action) {
    return failed(action === "retry-images" ? "retry-not-authorized" : "target");
  }

  const resolvedTarget = resolution.kind === "resolved" ? resolution.target : null;
  if (resolution.kind === "resolved" && !resolvedTarget) return failed("target");
  const requestedTarget = window.targets.find((target) => target.code === (resolvedTarget?.code ?? window.currentCode));
  if (!requestedTarget) return failed("target");
  if (resolvedTarget
    && (requestedTarget.kind !== resolvedTarget.kind
      || requestedTarget.taskId !== resolvedTarget.taskId
      || (resolvedTarget.sourceId ?? null) !== requestedTarget.sourceId)) {
    return failed("target");
  }

  const fromDeliveredSet = targetlessMedia && history.current !== null;
  const mediaResolution = resolution.kind === "resolved" ? resolution : null;
  if (!fromDeliveredSet && (requestedTarget.origin === "conversation" || !requestedTarget.mediaOrdinals.length)) {
    return failed("no-media");
  }

  if (action === 'retry-images' && requestedTarget.taskId !== window.rootTaskId) return failed('retry-not-authorized');
  const positions = requestedPositions(
    requestedTarget,
    mediaResolution,
    fromDeliveredSet ? (bareMedia ? "bare" : "delivered") : "offered",
  );
  if (!positions.ok) return failed(positions.reason);

  const initial = revalidateConversationTarget(window, requestedTarget.code, targetOpts, actor, { now });
  if (initial.kind !== "resolved") return failed("target");
  let currentWindow = withRevalidatedConversationTarget(window, initial.target);
  const selected = initial.target;
  if (!fromDeliveredSet && (selected.origin === "conversation" || !selected.mediaOrdinals.length)) {
    return failed("no-media");
  }

  const candidate = candidateFor(currentWindow, selected, binding);
  if (!candidate && !fromDeliveredSet) return failed("no-media");
  const resolveCandidates: readonly MediaCandidate[] = fromDeliveredSet || !candidate ? [] : [candidate];

  // Only the actual delivered set is asked for as a set; every current-target request names the
  // exact offered ordinals so a real gap is never expanded into an unauthorized neighbour.
  let mediaRequest: MediaImageRequest;
  if (fromDeliveredSet) {
    mediaRequest = positions.all
      ? { all: true }
      : positions.ordinals.length
        ? { ordinals: positions.ordinals }
        : {};
  } else {
    // A target-less request is only left implicit when it deliberately names the actual delivered
    // set. Otherwise the host-resolved current target is explicit, so reply cannot silently switch
    // to an older delivered batch (notably for the independent retry path).
    mediaRequest = { target: selected.code, ordinals: positions.ordinals };
  }
  const resolvedMedia = replier.resolve({
    access,
    conversation: binding.conversation,
    candidates: resolveCandidates,
    request: mediaRequest,
  });
  if (!resolvedMedia.ok) {
    return honestAnswer(plan, mediaFailureText(
      language,
      resolvedMedia.reason,
      input.limits?.maxImagesPerReply ?? MEDIA_REPLY_LIMITS.maxImagesPerReply,
    ), taskId);
  }

  const plannedTarget = targetForLocator(currentWindow, resolvedMedia.plan);
  if (!plannedTarget) return failed("target");
  let finalTarget = plannedTarget;
  if (plannedTarget.code !== selected.code || !sameTarget(plannedTarget, selected)) {
    const checked = revalidateConversationTarget(currentWindow, plannedTarget.code, targetOpts, actor, { now });
    if (checked.kind !== "resolved" || !sameTarget(checked.target, plannedTarget)) return failed("target");
    finalTarget = checked.target;
    currentWindow = withRevalidatedConversationTarget(currentWindow, checked.target);
  }

  const deliveryCandidate = candidateFor(currentWindow, finalTarget, binding);
  if (!deliveryCandidate) return failed("no-media");
  const ordinals = resolvedMedia.plan.parts.flatMap((part) => part.type === "image" ? [part.ordinal] : []);
  if (!ordinals.length) return failed("no-media");
  // The delivery request is frozen to the exact target and original positions prepared above. A
  // follow-up uses the actual delivered set for authorization, but a later delivery must not be
  // re-resolved against a history that changed in between.
  const deliveryRequest: MediaImageRequest = { target: finalTarget.code, ordinals };
  const candidateView: MediaCandidateView = {
    code: deliveryCandidate.code,
    title: deliveryCandidate.title,
    kind: deliveryCandidate.kind,
    imageCount: deliveryCandidate.imageCount,
    version: deliveryCandidate.version,
  };

  const answer = inertAnswer(plan, finalTarget.taskId);
  preparedMedia.set(answer, {
    version: 1,
    action,
    plan,
    window: currentWindow,
    target: finalTarget,
    targetOpts,
    actor,
    access,
    binding,
    conversation: binding.conversation,
    ordinals,
    plannedFailed: resolvedMedia.plan.failed.map((failure) => ({ ...failure })),
    request: deliveryRequest,
    candidates: [deliveryCandidate],
    candidateView,
    media: resolvedMedia.plan,
    state,
    now,
    limits,
    claimed: false,
  });
  return answer;
}

function resultBase(
  status: MediaDeliveryStatus,
  action: MediaDeliveryAction | null,
  text: string,
  reason: MediaDeliveryFailureReason | null,
): MediaDeliveryResult {
  return {
    status,
    ok: false,
    action,
    reason,
    candidate: null,
    deliveredOrdinals: [],
    failed: [],
    sent: [],
    record: null,
    recorded: false,
    text,
    textSent: false,
    captionSent: false,
    retry: null,
  };
}

function imageParts(sent: readonly MediaSentPart[]): Array<Extract<MediaSentPart, { type: "image" }>> {
  return sent.filter((part): part is Extract<MediaSentPart, { type: "image" }> => part.type === "image");
}

function deliveredOrdinalsOf(sent: readonly MediaSentPart[]): number[] {
  return imageParts(sent).map((part) => part.ordinal).sort((a, b) => a - b);
}

function normalizeFailed(failed: readonly MediaImageFailure[]): MediaImageFailure[] {
  const byOrdinal = new Map<number, MediaImageFailureReason>();
  for (const failure of failed) {
    if (!byOrdinal.has(failure.ordinal)) byOrdinal.set(failure.ordinal, failure.reason);
  }
  return [...byOrdinal.entries()]
    .sort(([left], [right]) => left - right)
    .map(([ordinal, reason]) => ({ ordinal, reason }));
}

function mapReplyFailure(
  result: Extract<MediaReplyResult, { ok: false }>,
  denied: ReadonlyMap<number, MediaImageFailureReason>,
): MediaReplyFailureReason {
  if (result.reason === "send-failed" && result.failed.some((failure) => failure.reason === "send-failed" && denied.has(failure.ordinal))) {
    return "stale";
  }
  return result.reason;
}

function retryAttempts(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return MEDIA_DELIVERY_RETRY_ATTEMPTS;
  return Math.min(3, Math.max(1, Math.floor(value)));
}

function retryDelay(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return MEDIA_DELIVERY_RETRY_DELAY_MS;
  return Math.min(2_000, Math.floor(value));
}

type RefillDeps = Pick<DeliverMediaPlanDeps<unknown>, "imageLoader" | "request" | "lookup">;

async function refillForRetry(
  prepared: PreparedMedia,
  deps: RefillDeps,
): Promise<{ refilled: number[]; failures: RefillFailure[]; note: string | null }> {
  const locator = prepared.media.locator;
  if (locator.kind !== "source") return { refilled: [], failures: [], note: null };
  const source = db().savedSource(locator.source.id);
  if (!source || source.id !== prepared.target.sourceId) {
    return {
      refilled: [],
      failures: [{ ordinal: 0, code: "store", reason: "the saved source is no longer available" }],
      note: "the saved source is no longer available",
    };
  }
  const requested = [...prepared.ordinals];
  const ordinals = [...new Set(requested)]
    .filter((ordinal) => Number.isInteger(ordinal) && ordinal >= 1)
    .sort((a, b) => a - b);
  if (!ordinals.length) return { refilled: [], failures: [], note: null };

  const acquisition = await refillSourceImages(source, {
    ordinals,
    current: () => db().savedSource(source.id),
    onImage: async (current, image) => {
      const check = revalidateConversationTarget(
        prepared.window,
        prepared.target.code,
        prepared.targetOpts,
        prepared.actor,
        { now: prepared.now },
      );
      if (check.kind !== "resolved" || !sameTarget(check.target, prepared.target)) {
        throw new Error("the image target changed before the refilled image could be stored");
      }
      const live = db().savedSource(current.id) ?? source;
      await storeSourceImage(prepared.access, live, image);
    },
    isStored: async (ordinal) => {
      try {
        return (await readSourceImage(prepared.access, source, ordinal)) !== null;
      } catch {
        // An expired or unreadable reference is a gap to refill, not a reason to widen the set.
        return false;
      }
    },
    ...(deps.imageLoader ? { loader: deps.imageLoader } : {}),
    ...(deps.request ? { request: deps.request } : {}),
    ...(deps.lookup ? { lookup: deps.lookup } : {}),
  });
  return {
    refilled: acquisition.stored.map((image) => image.ordinal),
    failures: acquisition.failures.map((failure) => ({
      ordinal: failure.ordinal,
      code: failure.code,
      reason: failure.reason,
    })),
    note: acquisition.note,
  };
}

function resultFromReply(
  prepared: PreparedMedia,
  reply: MediaReplyResult,
  denied: ReadonlyMap<number, MediaImageFailureReason>,
  retry: MediaRetrySummary | null,
  captionSent: boolean,
): MediaDeliveryResult {
  const language = languageOf(prepared.plan);
  const sent = [...reply.sent];
  const failed = normalizeFailed([
    ...reply.failed.map((failure) =>
      failure.reason === "send-failed" && denied.has(failure.ordinal)
        ? { ordinal: failure.ordinal, reason: "stale" as const }
        : failure),
    ...prepared.plannedFailed,
  ]);
  const deliveredOrdinals = deliveredOrdinalsOf(sent);
  const status: MediaDeliveryStatus = deliveredOrdinals.length === 0
    ? "not-delivered"
    : failed.length
      ? "partial"
      : "delivered";
  const text = summaryText(language, deliveredOrdinals, failed);
  const base = resultBase(
    status,
    prepared.action,
    text,
    reply.ok ? null : mapReplyFailure(reply, denied),
  );
  return {
    ...base,
    ok: status === "delivered",
    candidate: reply.ok ? reply.candidate : prepared.candidateView,
    deliveredOrdinals,
    failed,
    sent,
    record: reply.record,
    recorded: reply.recorded,
    captionSent,
    retry,
  };
}

/**
 * Deliver exactly the plan prepared by `prepareMediaPlan`.
 *
 * The plan is claimed once, before any send. A plan that was not prepared, or was already claimed,
 * is refused without touching the transport. Every image is read through `media/store` as the
 * original bytes and is sent only in its original ordinal order; the optional caption is passed
 * to `sendText` unchanged. Each `sendImage` call receives a `revalidate` callback that rechecks the
 * same target and re-reads the same ordinal from storage after upload.
 *
 * `media` tries each image once. `retry-images` may refill missing source images through
 * `media/acquire` and retry the transport a bounded number of times. Neither path rewrites the
 * caption, renumbers an ordinal or reports a failed/none position as sent.
 */
export function hasPreparedMedia(plan: SemanticPlan): boolean {
  return preparedMedia.has(plan);
}

export async function deliverMediaPlan<TTarget>(
  plan: SemanticPlan,
  deps: DeliverMediaPlanDeps<TTarget>,
): Promise<MediaDeliveryResult> {
  const prepared = plan && typeof plan === "object" ? preparedMedia.get(plan) : undefined;
  if (!prepared) {
    const language = plan && typeof plan === "object" && plan.language === "zh" ? "zh" : "en";
    return resultBase(
      "not-prepared",
      null,
      line(language, "没有可执行的图片计划，本次没有发送任何图片。", "There is no deliverable media plan. Nothing was sent."),
      "not-prepared",
    );
  }
  if (prepared.claimed) {
    return resultBase(
      "already-started",
      prepared.action,
      line(languageOf(prepared.plan),
        "这个图片计划已经执行过，本次没有重复发送。",
        "This media plan was already executed; nothing was sent again."),
      "already-started",
    );
  }
  if (!deps || typeof deps.sendText !== "function" || typeof deps.sendImage !== "function" || deps.target === undefined) {
    return resultBase(
      "not-prepared",
      prepared.action,
      line(languageOf(prepared.plan),
        "缺少图片发送通道，本次没有发送任何图片。",
        "The image transport is incomplete; nothing was sent."),
      "invalid-transport",
    );
  }
  // Claim before the first await so a re-entrant or concurrent call cannot send twice.
  prepared.claimed = true;

  const language = languageOf(prepared.plan);
  const denied = new Map<number, MediaImageFailureReason>();
  const retrySummary: MediaRetrySummary | null = prepared.action === "retry-images"
    ? {
        action: "retry-images",
        attempts: 0,
        retried: 0,
        maxAttemptsPerImage: retryAttempts(deps.maxAttemptsPerImage),
        refilled: [],
        refillFailures: [],
        refillNote: null,
      }
    : null;

  // Recheck before any refill or transport work: a source that changed after preparation must not
  // receive a refill write, and an expired window must not start an upload.
  const current = revalidateConversationTarget(
    prepared.window,
    prepared.target.code,
    prepared.targetOpts,
    prepared.actor,
    { now: prepared.now },
  );
  if (current.kind !== "resolved" || !sameTarget(current.target, prepared.target)) {
    return {
      ...resultBase(
        "not-delivered",
        prepared.action,
        line(language,
          "这个图片目标已失效或已经变化，本次没有发送任何图片。",
          "The image target expired or changed; nothing was sent."),
        "target-changed",
      ),
      retry: retrySummary,
    };
  }

  if (retrySummary) {
    try {
      const refill = await refillForRetry(prepared, deps);
      retrySummary.refilled = refill.refilled;
      retrySummary.refillFailures = refill.failures;
      retrySummary.refillNote = refill.note;
    } catch (error) {
      retrySummary.refillFailures = [{
        ordinal: 0,
        code: "store",
        reason: error instanceof Error ? error.message : "the image refill failed",
      }];
    }
  }

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const attemptsPerImage = prepared.action === "retry-images" ? retryAttempts(deps.maxAttemptsPerImage) : 1;
  const delayMs = retryDelay(deps.retryDelayMs);
  // The reply history belongs to the active chat. Reads use the independently
  // revalidated source task, which may be the preceding article in that chat.
  const readAccess = { ...prepared.access, taskId: prepared.target.taskId };
  const replySendImage = async (target: TTarget, image: MediaImage): Promise<boolean> => {
    for (let attempt = 1; attempt <= attemptsPerImage; attempt += 1) {
      if (retrySummary) {
        retrySummary.attempts += 1;
        if (attempt > 1) retrySummary.retried += 1;
      }
      let accepted = false;
      try {
        accepted = (await deps.sendImage(target, image, async () => {
          try {
            const current = revalidateConversationTarget(
              prepared.window,
              prepared.target.code,
              prepared.targetOpts,
              prepared.actor,
              { now: prepared.now },
            );
            if (current.kind !== "resolved" || !sameTarget(current.target, prepared.target)) {
              denied.set(image.ordinal, "stale");
              return false;
            }
            if (!current.target.mediaOrdinals.includes(image.ordinal)) {
              denied.set(image.ordinal, "stale");
              return false;
            }
            const original = await readOriginal(readAccess, prepared.media, image.ordinal);
            if (!original || original.mime !== image.mime || !sameBytes(original.bytes, image.bytes)) {
              denied.set(image.ordinal, "stale");
              return false;
            }
            return true;
          } catch {
            denied.set(image.ordinal, "stale");
            return false;
          }
        })) === true;
      } catch {
        accepted = false;
      }
      if (accepted) return true;
      // A denied revalidation is a withdrawal/change, never a retryable transport error.
      if (denied.has(image.ordinal)) return false;
      if (attempt < attemptsPerImage && delayMs > 0) await sleep(delayMs);
    }
    return false;
  };

  const replier = createMediaReplier<TTarget>({
    reader: storeReader(readAccess),
    sendText: async (target, text) => {
      try {
        return (await deps.sendText(target, text)) === true;
      } catch {
        return false;
      }
    },
    sendImage: replySendImage,
    state: prepared.state,
    now: prepared.now,
    ...prepared.limits,
    ...(deps.recordDelivery ? { recordDelivery: deps.recordDelivery } : {}),
  });

  const caption = typeof deps.text === "string" ? deps.text : "";
  let reply: MediaReplyResult;
  try {
    reply = await replier.send({
      access: prepared.access,
      conversation: prepared.conversation,
      target: deps.target,
      candidates: prepared.candidates,
      request: prepared.request,
      ...(caption ? { text: caption } : {}),
    });
  } catch {
    const text = line(language, "图片发送过程失败，本次没有确认任何图片。", "The media send failed; no image was confirmed.");
    return { ...resultBase("not-delivered", prepared.action, text, "send-failed"), retry: retrySummary };
  }

  const captionSent = reply.sent.some((part) => part.type === "text");
  const result = resultFromReply(prepared, reply, denied, retrySummary, captionSent);

  // A partial or empty result is reported after the images. A complete result needs no extra text:
  // the channel already received the images and the caption the caller supplied.
  if (result.status !== "delivered") {
    try {
      if ((await deps.sendText(deps.target, result.text)) === true) result.textSent = true;
    } catch {
      result.textSent = false;
    }
  } else {
    result.textSent = false;
  }
  return result;
}
