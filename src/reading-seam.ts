import type { XhsReadResult } from "./social/xhs-reader";
import type { XPost } from "./x";

/**
 * In-process readers a channel already holds for one reading task.
 *
 * A channel can inject the Xiaohongshu plugin reader or an X reader (a test stub, a paired client's
 * probe). The task itself is durable, so the injection is a small map keyed by the task id and is
 * consumed by the preparation step in the same process. When a daemon restarts, the task falls back
 * to the installed reader — never to a fake or to an unauthenticated fetch.
 */
export interface ReadingReaders {
  xhs?: (url: string) => Promise<XhsReadResult>;
  x?: (ref: string) => Promise<XPost>;
  timeoutMs?: number;
}

const readings = new Map<string, ReadingReaders>();

export function rememberReadingReaders(taskId: string | null | undefined, readers: ReadingReaders | null | undefined): void {
  if (!taskId || !readers || (!readers.xhs && !readers.x)) return;
  readings.set(taskId, {
    ...(readers.xhs ? { xhs: readers.xhs } : {}),
    ...(readers.x ? { x: readers.x } : {}),
    ...(typeof readers.timeoutMs === "number" ? { timeoutMs: readers.timeoutMs } : {}),
  });
}

export function readingReadersFor(taskId: string | null | undefined): ReadingReaders | null {
  return taskId ? readings.get(taskId) ?? null : null;
}

export function clearReadingReaders(taskId: string | null | undefined): void {
  if (taskId) readings.delete(taskId);
}
