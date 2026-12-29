import { resolveContentReading } from "./content-policy";
import { readingKindOfSource, type ReadingSourceKind } from "./reading-source";
import { isReadingTaskActive, readingTaskForSource, startSourceReading } from "./reading-task";
import { db } from "./store";
import type { Actor } from "./engine/tasks";
import type { SavedSource, Task } from "./types";
import { clip, oneLine } from "./urls";

/** How an already-saved source stands with respect to the unified reading pipeline. */
export type LegacyReadingStatus = "unread" | "retryable" | "reading" | "read" | "incomplete" | "unsupported" | "blocked";

export interface LegacyReadingCandidate {
  sourceId: string;
  title: string;
  url: string;
  kind: ReadingSourceKind | null;
  status: LegacyReadingStatus;
  taskId: string | null;
  reason: string | null;
}

export interface LegacyReadingView {
  items: LegacyReadingCandidate[];
  total: number;
  unread: number;
  retryable: number;
  reading: number;
  blocked: number;
  /** The view returns at most this many rows; a later request is the way to see older ones. */
  cap: number;
}

export type LegacyReadingResultState = "started" | "retried" | "reused" | "read" | "incomplete" | "unsupported" | "blocked" | "failed" | "missing";

export interface LegacyReadingResultItem {
  sourceId: string;
  kind: ReadingSourceKind | null;
  state: LegacyReadingResultState;
  taskId: string | null;
  reason: string | null;
}

export interface LegacyReadingResult {
  requested: number;
  started: number;
  retried: number;
  reused: number;
  skipped: number;
  items: LegacyReadingResultItem[];
}

const VIEW_CAP = 200;
const MAX_SELECTION = 50;

function hasReading(source: SavedSource): boolean {
  return Boolean(source.articleEvidence?.length || source.articleContentPath);
}

function titleOf(source: SavedSource): string {
  return clip(oneLine(source.title ?? source.url), 120);
}

function candidateOf(source: SavedSource, tasks: readonly Task[], actor?: Actor): LegacyReadingCandidate {
  const kind = readingKindOfSource(source);
  const task = readingTaskForSource(source, tasks);
  const base = {
    sourceId: source.id,
    title: titleOf(source),
    url: source.url,
    kind,
    taskId: task?.id ?? null,
  };
  if (!kind) return { ...base, status: "unsupported", reason: "This saved row is not a public address the reading pipeline can classify." };
  if (hasReading(source)) return { ...base, status: "read", reason: null };
  if (task && isReadingTaskActive(task.status)) return { ...base, status: "reading", reason: null };
  if (task?.status === "failed" || task?.status === "blocked") return { ...base, status: "retryable", reason: task.statusReason ?? null };
  if (task?.status === "done") return { ...base, status: "incomplete", reason: "An earlier reading task finished without readable evidence; open that task to retry it." };
  if (!resolveContentReading(kind).allowed) return { ...base, status: "blocked", reason: "Content reading is disabled in Settings." };
  if (kind === "x" && actor && actor.scope !== "full") return { ...base, status: "blocked", reason: "Reading an X post needs a full-access device." };
  return { ...base, status: "unread", reason: null };
}

/**
 * The selectable list of saved sources that predate the unified reading task or still need one.
 *
 * It is a view, not a queue: no page, model or Plugin is opened until the person posts a selection.
 * The oldest rows come first because they are the ones most likely to have been bookmarked before
 * the unified pipeline existed.
 */
export function legacyReadingView(actor?: Actor): LegacyReadingView {
  const all = db().savedSources(2000).slice().sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const tasks = db().tasks(500);
  const items = all.map((source) => candidateOf(source, tasks, actor)).filter((item) => item.status !== "read");
  return {
    items: items.slice(0, VIEW_CAP),
    total: items.length,
    unread: items.filter((item) => item.status === "unread").length,
    retryable: items.filter((item) => item.status === "retryable").length,
    reading: items.filter((item) => item.status === "reading").length,
    blocked: items.filter((item) => item.status === "blocked").length,
    cap: VIEW_CAP,
  };
}

function selectedIds(input: unknown): string[] {
  if (!Array.isArray(input) || !input.length) throw new Error("ids must be a non-empty list of saved source ids");
  if (input.length > MAX_SELECTION) throw new Error(`select at most ${MAX_SELECTION} saved sources at a time`);
  const ids: string[] = [];
  for (const value of input) {
    if (typeof value !== "string" || !value.trim()) throw new Error("each id must be a non-empty string");
    if (!ids.includes(value)) ids.push(value);
  }
  return ids;
}

function languageOf(source: SavedSource): "zh" | "en" {
  return /[\u3400-\u9fff]/u.test(`${source.title ?? ""}\n${source.note}`) ? "zh" : "en";
}

function safeReason(message: string): string {
  return message
    .replace(/xsec_token\s*=\s*[^\s&]+/giu, "xsec_token=[redacted]")
    .replace(/https?:\/\/[^\s]+/gu, (url) => url.replace(/[?#].*$/u, ""))
    .slice(0, 300);
}

function resultFor(source: SavedSource, state: LegacyReadingResultState, task: Task | null, reason: string | null = null): LegacyReadingResultItem {
  return { sourceId: source.id, kind: readingKindOfSource(source), state, taskId: task?.id ?? null, reason };
}

/**
 * Start the real reading pipeline for the selected saved sources.
 *
 * A source that already has a reading is reported read; an active task is joined; a failed task is
 * retried in place; a finished task without evidence is not silently cloned. The same call made
 * again therefore returns the same task rather than creating a sibling.
 */
export function reprocessSavedReadings(idsInput: unknown, actor: Actor): LegacyReadingResult {
  if (actor.scope === "notify") throw new Error("this device is read-only, so saved sources were not reprocessed");
  const ids = selectedIds(idsInput);
  const tasks = db().tasks(500);
  const items: LegacyReadingResultItem[] = [];
  for (const id of ids) {
    const source = db().savedSource(id);
    if (!source) {
      items.push({ sourceId: id, kind: null, state: "missing", taskId: null, reason: "No saved source has this id." });
      continue;
    }
    const kind = readingKindOfSource(source);
    if (!kind) {
      items.push(resultFor(source, "unsupported", null, "This saved row is not a public address the reading pipeline can classify."));
      continue;
    }
    if (hasReading(source)) {
      items.push(resultFor(source, "read", readingTaskForSource(source, tasks)));
      continue;
    }
    const existing = readingTaskForSource(source, tasks);
    if (existing && isReadingTaskActive(existing.status)) {
      items.push(resultFor(source, "reused", existing));
      continue;
    }
    if (existing?.status === "done") {
      items.push(resultFor(source, "incomplete", existing, "An earlier reading task finished without readable evidence; open that task to retry it."));
      continue;
    }
    if (!resolveContentReading(kind).allowed) {
      items.push(resultFor(source, "blocked", existing, "Content reading is disabled in Settings."));
      continue;
    }
    if (kind === "x" && actor.scope !== "full") {
      items.push(resultFor(source, "blocked", existing, "Reading an X post needs a full-access device."));
      continue;
    }
    try {
      const started = startSourceReading({
        url: source.articleUrl ?? source.url,
        kind,
        title: source.title,
        text: source.title ?? source.note,
        language: languageOf(source),
        delivery: "summarize",
        actor,
        sourceId: source.id,
        channel: "library-reprocess",
      });
      const state: LegacyReadingResultState = started.retried ? "retried" : started.created ? "started" : "reused";
      items.push(resultFor(source, state, started.task));
    } catch (error) {
      items.push(resultFor(source, "failed", existing, safeReason((error as Error).message)));
    }
  }
  const counted = (state: LegacyReadingResultState): number => items.filter((item) => item.state === state).length;
  const started = counted("started");
  const retried = counted("retried");
  const reused = counted("reused");
  return {
    requested: ids.length,
    started,
    retried,
    reused,
    skipped: ids.length - started - retried - reused,
    items,
  };
}
