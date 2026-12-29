import type { Task, ThreadRow } from "./types";
import { hasDeliverableContent, requestMentionsProtocol, sanitizeDeliveredText } from "./answer/presentation";

/**
 * Presentation-only cleanup for internal memory paths. A person should see the conversation a
 * fact came from, not a home-directory path from the daemon's private store.
 */
const PREFIX = String.raw`(?:~[\\/])?(?:[A-Za-z]:)?(?:[\\/][^\s"'` + "`" + String.raw`<>()]*?)?`;
const SHORT = new RegExp(String.raw`${PREFIX}\.vicbot[\\/]memory[\\/]short[\\/](t[0-9a-f]{10})[\\/](?:told|facts)\.md(?::\d+(?::\d+)?)?`, "gi");
const SHORT_REL = /(?<![A-Za-z0-9_.-])memory[\\/]short[\\/](t[0-9a-f]{10})[\\/](?:told|facts)\.md(?::\d+(?::\d+)?)?/gi;
const LONG = new RegExp(String.raw`${PREFIX}\.vicbot[\\/]memory[\\/]long[\\/]notes[\\/]([a-z0-9_-]+)\.md(?::\d+)?`, "gi");
const LONG_REL = /(?<![A-Za-z0-9_.-])memory[\\/]long[\\/]notes[\\/]([a-z0-9_-]+)\.md(?::\d+)?/gi;
const MANIFEST = new RegExp(String.raw`${PREFIX}\.vicbot[\\/]memory[\\/]manifest\.md`, "gi");
const MANIFEST_REL = /(?<![A-Za-z0-9_.-])memory[\\/]manifest\.md/gi;

function readableNote(key: string): string {
  return key.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() || key;
}

/** Replace only recognised memory paths; ordinary repository and user file paths are untouched. */
export function humanizeSourcePaths(text: string): string {
  if (!text) return text;
  return text
    .replace(MANIFEST, "来源：长期记忆目录")
    .replace(MANIFEST_REL, "来源：长期记忆目录")
    .replace(SHORT, (_match, taskId: string) => `来源：#${taskId}`)
    .replace(SHORT_REL, (_match, taskId: string) => `来源：#${taskId}`)
    .replace(LONG, (_match, key: string) => `来源：长期记忆「${readableNote(key)}」`)
    .replace(LONG_REL, (_match, key: string) => `来源：长期记忆「${readableNote(key)}」`);
}

/** Older rows may predate the write-time cleanup; apply the same presentation on read. */
export function presentTask(task: Task): Task {
  if (!task.result) return task;
  const preserveProtocol = requestMentionsProtocol([task.goal, task.title].join("\n"));
  const result = sanitizeDeliveredText(humanizeSourcePaths(task.result), {
    preserveProtocol,
    preserveCode: true,
    root: task.cwd,
  });
  const invalid = !!task.result.trim() && !hasDeliverableContent(result, { allowProtocol: preserveProtocol });
  const { resultInvalid: _stale, ...rest } = task;
  return { ...rest, result, ...(invalid ? { resultInvalid: true } : {}) };
}

export function presentThreadRow(row: ThreadRow): ThreadRow {
  return {
    ...row,
    text: row.author === "host" ? humanizeSourcePaths(row.text) : row.text,
    quote: row.quote && row.quote.author === "host" ? { ...row.quote, text: humanizeSourcePaths(row.quote.text) } : row.quote,
  };
}
