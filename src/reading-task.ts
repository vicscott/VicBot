import { deferBus } from "./bus";
import { deferWake, kick } from "./wake/kick";
import { db } from "./store";
import { articleReadingMeta } from "./article-reading";
import { submit, type Actor } from "./engine/tasks";
import { personSaid } from "./engine/host";
import { recognizeCapability, resetCapabilityRequest } from "./capabilities/registry";
import { saveSource, updateArticleSource } from "./library";
import { rememberReadingReaders } from "./reading-seam";
import { readingHandoffAllows } from "./reading-handoff";
import { resolveContentReading } from "./content-policy";
import {
  publicReadingText,
  readingKindOfSource,
  readingKindOfTask,
  readingSourceKey,
  readingSourceKindOf,
  readingSourceUrl,
  type ReadingSourceKind,
} from "./reading-source";
import { saveXhsShare } from "./social/xhs";
import { queueWechatReading } from "./wechat-reading";
import type { SavedSource, Task } from "./types";
import type { XhsReadResult } from "./social/xhs-reader";
import type { XPost } from "./x";
import { clip, oneLine } from "./urls";

/**
 * One durable reading task for every source this product can read.
 *
 * A channel's share intake has already decided that a person asked to read this address, and has
 * filed the library row. This module creates the engine task that owns the rest of the lifecycle:
 * queued, reading, prepared, delivered, retryable. The source-specific readers stay where they are
 * (the WeChat page reader, the Xiaohongshu plugin, the X API, the public page/PDF reader); they are
 * called from the article-reading preparation step, behind the same task and the same evidence row.
 *
 * Two boundaries are deliberate:
 *
 * - Nothing is fetched here. Registration is a synchronous library write, and the first network
 *   request happens inside the task's preparation step under the task's scope, pool and plugin gate.
 * - A task is reused by canonical source identity. A duplicate share joins the in-flight read; a
 *   completed read with saved evidence is reported instead of opening the page again. A failed task
 *   is retried in place, incrementing its persisted attempt count rather than creating a sibling.
 */
export type ReadingDelivery = "read-and-remember" | "summarize";

export interface StartSourceReadingInput {
  recordedShare?: boolean;
  pinnedConversationId?: string;
  /** The address exactly as shared; only its canonical form enters the task and the library row. */
  url: string;
  kind?: ReadingSourceKind;
  title?: string | null;
  /** The person's message or share preface, used for language and explicit memory intent. */
  text?: string | null;
  language: "zh" | "en";
  delivery: ReadingDelivery;
  actor: Actor;
  /** The source was already filed by the caller; no second save is needed. */
  sourceId?: string | null;
  channel?: string | null;
  conversationId?: string | null;
  parallel?: string;
  /** A channel's injected readers. They are remembered for this task only, in this process. */
  reader?: (url: string) => Promise<XhsReadResult>;
  xreader?: (ref: string) => Promise<XPost>;
  timeoutMs?: number;
  /** Explicit re-read is reserved for a caller that has a safe cache-bypass path. Default reuses. */
  refresh?: boolean;
  /** An explicit `/read` starts its own task; an automatic duplicate share joins the existing one. */
  forceNew?: boolean;
}

export interface StartedSourceReading {
  task: Task;
  source: SavedSource;
  kind: ReadingSourceKind;
  /** The canonical address stored on the task and the library row. */
  url: string;
  title: string;
  /** True when this call created the library row, not merely the task. */
  sourceCreated: boolean;
  /** True when this call created the reading task. */
  created: boolean;
  /** True when no new task was created. */
  reused: boolean;
  /** True when a completed read with saved evidence was reused. */
  cached: boolean;
  retried: boolean;
}

const ACTIVE: ReadonlySet<string> = new Set([
  "needs_route", "queued", "working", "waiting_approval", "waiting_input", "waiting_child", "waiting_timer", "verifying",
]);

/** True while a reading task still owns its source: a repeated reprocess must join it, not clone it. */
export function isReadingTaskActive(status: Task["status"]): boolean {
  return ACTIVE.has(status);
}

function sourceForTask(task: Task): SavedSource | null {
  if (task.meta.articleSourceId) {
    const saved = db().savedSource(task.meta.articleSourceId);
    if (saved) return saved;
  }
  const url = task.meta.articleUrl ?? task.meta.readingSourceUrl ?? "";
  return db().savedSources(2000).find((item) => item.url === url || item.articleUrl === url) ?? null;
}

function sourceHasReading(source: SavedSource | null): source is SavedSource {
  return !!source && (!!source.articleEvidence?.length || !!source.articleContentPath);
}

function taskKey(task: Task): string | null {
  if (task.meta.readingSourceKey) return task.meta.readingSourceKey;
  const kind = readingKindOfTask(task);
  const url = task.meta.articleUrl ?? task.meta.readingSourceUrl ?? "";
  return kind && url ? readingSourceKey(kind, url) : null;
}

function previousTask(key: string, input: StartSourceReadingInput): Task | null {
  const external = input.channel === "wecom-kf" || input.channel === "telegram";
  const tasks=input.pinnedConversationId ? (db().db.query('SELECT task_id FROM conversation_execution WHERE conversation_id=?').all(input.pinnedConversationId) as {task_id:string}[]).flatMap(row=>db().task(row.task_id)??[]) : db().tasks(500);
  const found = tasks.filter((task) => task.meta.articleReading === "1" && taskKey(task) === key &&
    ((!external && !input.pinnedConversationId) ||
      (task.meta.readingChannel === input.channel && task.meta.readingOwner === input.actor.device &&
        task.meta.readingConversationId === (input.conversationId ?? "")) ||
      readingHandoffAllows(task.id, input.actor.device)));
  return found.find((task) => ACTIVE.has(task.status)) ?? found[0] ?? null;
}

/** The one reading task that already owns this saved source, active first. */
export function readingTaskForSource(
  source: Pick<SavedSource, "id" | "url" | "articleUrl">,
  tasks: readonly Task[] = db().tasks(500),
): Task | null {
  const kind = readingKindOfSource(source);
  const key = kind ? readingSourceKey(kind, source.articleUrl ?? source.url) : null;
  const found = tasks.filter((task) =>
    task.meta.articleReading === "1" &&
    (task.meta.articleSourceId === source.id || (key !== null && taskKey(task) === key)),
  );
  return found.find((task) => ACTIVE.has(task.status)) ?? found[0] ?? null;
}

function originDetail(kind: ReadingSourceKind): string {
  return kind === "wechat-article" ? "WeChat article; reading requested"
    : kind === "xiaohongshu" ? "Shared Xiaohongshu link; reading requested"
      : kind === "x" ? "Shared X post; reading requested"
        : kind === "pdf" ? "Shared PDF; reading requested"
          : "Shared web page; reading requested";
}

/** Register the source without fetching it. The social save path keeps a private signed reference. */
function registerSource(
  input: StartSourceReadingInput,
  kind: ReadingSourceKind,
  canonical: string,
  taskId: string,
): { item: SavedSource; created: boolean } {
  if (input.sourceId) {
    const saved = db().savedSource(input.sourceId);
    if (saved) return { item: saved, created: false };
  }
  const title = input.title?.trim() ? clip(oneLine(input.title), 100) : undefined;
  if (kind === "xiaohongshu") {
    const saved = saveXhsShare(
      { url: input.url, title: title ?? null, text: input.text ?? null, originDetail: originDetail(kind) },
      { ...(title ? { titleSource: "share" as const } : {}), taskId, actor: input.actor },
    );
    return { item: saved.item, created: saved.created };
  }
  const saved = saveSource(
    { url: canonical, title, taskId, origin: "manual", originDetail: originDetail(kind) },
    input.actor,
  );
  return { item: saved.item, created: saved.created };
}

function readingMeta(
  input: StartSourceReadingInput,
  kind: ReadingSourceKind,
  canonical: string,
  key: string,
  source: SavedSource,
  now: number,
): Record<string, string> {
  // Share captions are source data, never an instruction to write memory.
  const safeText = input.channel ? goalOf(kind, canonical, input.language) : publicReadingText(input.text?.trim() || canonical);
  const requestMeta = articleReadingMeta({
    url: canonical,
    language: input.language,
    delivery: input.delivery,
    text: safeText,
  });
  return {
    ...requestMeta,
    articleReading: "1",
    capability: "article-reading",
    capabilityRequestId: requestMeta.articleRequestId!,
    articleUrl: canonical,
    articleSourceId: source.id,
    articleDelivery: input.delivery,
    readingSourceKind: kind,
    readingSourceKey: key,
    readingSourceId: source.id,
    readingSourceUrl: canonical,
    ...(kind === "xiaohongshu" && input.forceNew ? { refreshXhsImages: "1" } : {}),
    ...(kind === "xiaohongshu" && input.language === "zh" && ["wecom-kf", "telegram", "app"].includes(input.channel ?? "")
      ? { readingPhase: "preview" } : {}),
    readingChannel: input.channel ?? "",
    readingConversationId: input.conversationId ?? "",
    readingOwner: input.actor.device,
    readingDelivery: input.delivery,
    readingStage: "queued",
    readingAttempts: "0",
    readingCreatedAt: String(now),
    readingUpdatedAt: String(now),
    readingError: "",
  };
}

function goalOf(kind: ReadingSourceKind, canonical: string, language: "zh" | "en"): string {
  const zh = language === "zh";
  if (kind === "wechat-article") return zh ? `阅读并总结这篇公众号文章\n${canonical}` : `Read and summarize this WeChat article\n${canonical}`;
  if (kind === "xiaohongshu") return zh ? `阅读并总结这篇小红书笔记\n${canonical}` : `Read and summarize this Xiaohongshu note\n${canonical}`;
  if (kind === "x") return zh ? `阅读并总结这条 X 帖子\n${canonical}` : `Read and summarize this X post\n${canonical}`;
  if (kind === "pdf") return zh ? `阅读并总结这份 PDF\n${canonical}` : `Read and summarize this PDF\n${canonical}`;
  return zh ? `阅读并总结这个网页\n${canonical}` : `Read and summarize this web page\n${canonical}`;
}

function finishStart(
  task: Task,
  source: SavedSource,
  input: StartSourceReadingInput,
  kind: ReadingSourceKind,
  canonical: string,
  overrides: Pick<StartedSourceReading, "sourceCreated" | "created" | "reused" | "cached" | "retried">,
): StartedSourceReading {
  rememberReadingReaders(task.id, { xhs: input.reader, x: input.xreader, timeoutMs: input.timeoutMs });
  return {
    task,
    source,
    kind,
    url: canonical,
    title: source.title?.trim() || canonical,
    ...overrides,
  };
}

/**
 * Reopen a failed reading task in place. The task keeps its id, its source row and its evidence; the
 * persisted attempt count is what tells the person and the record that this is a retry.
 */
export function retryReadingTask(taskId: string, actor: Actor): Task | null {
  if (actor.scope === "notify") throw new Error("this device is read-only, so the reading task was not retried");
  const task = db().task(taskId);
  if (!task || task.meta.articleReading !== "1") return null;
  if (task.status === "cancelled") throw new Error("this reading task was cancelled; share the source again to start a new one");
  if (!["failed", "blocked"].includes(task.status)) return task;
  const attempts = String(Number(task.meta.readingAttempts ?? "0") + 1);
  const updated = deferWake(() => {
    const next = db().transition(task.id, ["failed", "blocked"], "queued", {
      result: null,
      statusReason: null,
      pause: null,
      meta: {
        ...task.meta,
        articlePrepared: "0",
        capabilityPrepared: "0",
        articlePreparing: "",
        articleAwaitingModel: "",
        readingStage: "queued",
        readingImageNote: "",
        readingAttempts: attempts,
        readingRetryReserved: attempts,
        readingFinishedAt: '',
        readingUpdatedAt: String(Date.now()),
        readingError: "",
      },
    }, "reading retry asked");
    if (next) {
      db().enqueue(next.id, "start", { initiator: "person", retry: true }, `reading-retry:${next.id}:${attempts}`);
      kick();
    }
    return next;
  });
  return updated ?? null;
}

/**
 * Start, reuse or retry one reading task. Synchronous by design: every durable write is complete
 * before the worker wakes, so a client can render the task id and a crash cannot lose the bookmark.
 */
export function startSourceReading(input: StartSourceReadingInput): StartedSourceReading {
  if (input.actor.scope === "notify") throw new Error("this device is read-only, so the reading task was not started");
  const kind = input.kind ?? readingSourceKindOf(input.url);
  if (!kind) throw new Error("only a public http(s) address can be read");
  if (!resolveContentReading(kind).allowed) {
    throw new Error("content reading is disabled in Settings, so this link was not read");
  }
  if (kind === "x" && input.actor.scope !== "full") {
    throw new Error("reading an X post needs a full-scope device");
  }
  const canonical = readingSourceUrl(kind, input.url);
  const key = readingSourceKey(kind, input.url);

  const previous = input.refresh ? null : previousTask(key, input);
  if (previous) {
    const source = sourceForTask(previous);
    // A failed read is retried in place even when the person typed `/read` again: that is the retry
    // path, not a second copy of the same work.
    if (previous.status === "failed" || previous.status === "blocked") {
      const retried = retryReadingTask(previous.id, input.actor);
      if (retried) {
        const registered = sourceForTask(retried) ?? registerSource(input, kind, canonical, retried.id).item;
        return finishStart(retried, registered, input, kind, canonical, { sourceCreated: false, created: false, reused: true, cached: false, retried: true });
      }
    }
    if (!input.forceNew && ACTIVE.has(previous.status)) {
      if (source) return finishStart(previous, source, input, kind, canonical, { sourceCreated: false, created: false, reused: true, cached: true, retried: false });
      const saved = registerSource(input, kind, canonical, previous.id);
      const task = db().patchTask(previous.id, { meta: { ...previous.meta, articleSourceId: saved.item.id, readingSourceId: saved.item.id } });
      return finishStart(task ?? previous, saved.item, input, kind, canonical, { sourceCreated: saved.created, created: false, reused: true, cached: true, retried: false });
    }
    if (!input.forceNew && previous.status === "done" && sourceHasReading(source)) {
      return finishStart(previous, source, input, kind, canonical, { sourceCreated: false, created: false, reused: true, cached: true, retried: false });
    }
  }

  const title = clip(oneLine(input.title?.trim() || canonical), 100);
  if (kind === "wechat-article") {
    // Keep the existing WeChat queue: it owns the signed share address and the article title.
    const before = db().savedSourceByUrl(canonical);
    const started = queueWechatReading(input.url, input.title?.trim() ?? "", input.actor, input.parallel, input.recordedShare);
    const task = db().task(started.id);
    if (!task) throw new Error("the reading task was not created");
    const source = sourceForTask(task) ?? registerSource(input, kind, canonical, task.id).item;
    const now = Date.now();
    const latest = db().task(task.id)!;
    const patched = db().patchTask(task.id, {
      title: clip(source.title?.trim() || latest.title, 100),
      meta: {
        ...latest.meta,
        readingSourceKind: kind,
        readingSourceKey: key,
        readingSourceId: source.id,
        readingSourceUrl: canonical,
        readingChannel: input.channel ?? "",
        readingConversationId: input.conversationId ?? "",
        readingOwner: input.actor.device,
        readingDelivery: input.delivery,
        readingStage: "queued",
        readingAttempts: "0",
        readingCreatedAt: String(now),
        readingUpdatedAt: String(now),
        readingError: "",
      },
    }) ?? latest;
    updateArticleSource(source.id, { understandingTaskId: patched.id });
    return finishStart(patched, source, input, kind, canonical, { sourceCreated: !before, created: true, reused: false, cached: false, retried: false });
  }

  return deferWake(() => deferBus(() => db().tx(() => {
    const goal = goalOf(kind, canonical, input.language);
    const match = recognizeCapability(goal, input.language);
    if (!match) throw new Error("the source reading task was not recognized");
    const request = match.request;
    const task = submit(request.goal, { fresh: true, parallel: input.parallel }, input.actor, {
      internalReading:input.recordedShare,
      plan: {
        route: request.route ?? "explore",
        effort: request.effort ?? "standard",
        shape: "single",
        web: request.web ?? true,
        research: false,
        chat: false,
        knowledgeOnly: false,
        reason: "programmatic source reading capability",
      },
      contract: request.contract ?? { acceptance: [], constraints: [], artifacts: [] },
      web: request.web ?? true,
      meta: { ...request.meta, ...resetCapabilityRequest(null, match), actorDevice: input.actor.device, actorScope: input.actor.scope, packs: "[]" },
      onCreated: (created) => {
        if (!input.recordedShare) personSaid(goal, created.id, null, { decision: "new", taskId: created.id, reason: "new", confidence: 1, alt: null, noteId: null });
      },
    });
    if (db().task(task.id)?.meta.articleReading !== "1") throw new Error("the source reading task was not recognized");
    const source = registerSource(input, kind, canonical, task.id);
    const latest = db().task(task.id)!;
    const patched = db().patchTask(task.id, {
      title: clip(source.item.title?.trim() || title, 100),
      meta: { ...latest.meta, ...readingMeta(input, kind, canonical, key, source.item, Date.now()) },
    }) ?? latest;
    updateArticleSource(source.item.id, { understandingTaskId: patched.id });
    return finishStart(patched, source.item, input, kind, canonical, { sourceCreated: source.created, created: true, reused: false, cached: false, retried: false });
  })));
}

/** A small cross-end view: the task, its source and the persisted progress. */
export function readingTaskView(task: Task): {
  taskId: string;
  kind: ReadingSourceKind | null;
  url: string;
  title: string;
  sourceId: string | null;
  status: Task["status"];
  stage: string | null;
  attempts: number;
  coverage: string | null;
} {
  const source = sourceForTask(task);
  return {
    taskId: task.id,
    kind: readingKindOfTask(task),
    url: task.meta.readingSourceUrl ?? task.meta.articleUrl ?? source?.url ?? "",
    title: source?.title ?? task.title,
    sourceId: source?.id ?? null,
    status: task.status,
    stage: task.meta.readingStage ?? task.meta.articleStage ?? null,
    attempts: Number(task.meta.readingAttempts ?? "0") || 0,
    coverage: task.meta.contentCoverage ?? null,
  };
}
