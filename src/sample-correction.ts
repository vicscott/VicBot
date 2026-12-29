import { CHANGE_VERBS, statesChange } from "./recent-topic";
import { db } from "./store";
import type { ThreadRow } from "./types";

/*
 * The verb list comes from `recent-topic`'s `CHANGE_VERBS`, the same one `statesChange` reads. Two lists
 * answering "is this a change" differently is how a chain broke: `更正回 n=44` was a change to the
 * snapshot and a non-change here, so the newest correction ended up carrying no relation at all.
 */

/**
 * A figure taken from somebody else's document is not a change to ours.
 *
 * The optional analysis name below is what lets "决定：队列乙主分析样本量更正为 n=90" name its object, and
 * the same freedom would otherwise let "论文第 3 页样本量更正为 n=31" pass as our own correction.
 */
const CITATION = /(?:论文|原文|该文|文中|第\s*\d+\s*页|page\s*\d+|published|作者)/iu;

/** The analysis name a statement may put in front of the quantity, or nothing at all. */
const ANALYSIS_NAME = String.raw`(?:[\u3400-\u9fffA-Za-z][\u3400-\u9fffA-Za-z0-9_\-]{0,23})?`;

// Only a single, explicit change to the conversation's sample size. Do not infer a shared cohort from
// two numbers, a question, a quotation or a change to another endpoint. The analysis name is optional:
// naming it makes the change point at that analysis, and leaving it out is how a correction refers to
// "the" sample size when the conversation has only one.
export function sampleChange(text: string): string | null {
  if (!statesChange(text)) return null;
  if (CITATION.test(text)) return null;
  const match = new RegExp(
    `^(?:(?:决定|已定|更正)[：:]\\s*)?${ANALYSIS_NAME}(?:的)?(?:样本量|例数)\\s*(?:${CHANGE_VERBS})\\s*(?:n\\s*=\\s*)?([1-9]\\d{0,6})(?:人|例)?(?:[，,]\\s*(?:(?:保留|排除)伪影(?:样本)?|伪影(?:样本)?(?:保留|排除)))?[。.!！]?$`,
    "iu",
  ).exec(text.trim());
  return match?.[1] ?? null;
}

/** Quote only a named opening statement, excluding trailing instructions and questions. */
export function initialSampleStatement(text: string, subject: string): string | undefined {
  if (!text.startsWith(subject)) return undefined;
  const first = text.match(/^[^。！？!?\n]+(?:。|$)/u)?.[0];
  if (!first) return undefined;
  const count = /^(?:的)?(?:样本量|例数)\s*(?:定为|确定为|为|是)?\s*n\s*=\s*[1-9]\d{0,6}(?:[，,]\s*(?:伪影(?:样本)?(?:保留|排除)|(?:保留|排除)伪影(?:样本)?))?[。]?$/iu;
  return count.test(first.slice(subject.length)) ? first : undefined;
}

/** A conversational update is evidence for a cohort question, not a command to edit memory. */
export function conversationalSample(text: string): string | undefined {
  return /^(?:(?:随访表|数据|名单|病例)(?:已)?核对(?:完了|完毕|完成)[，,]\s*)?现在按\s*([1-9]\d{0,6})\s*例[，,]\s*(?:伪影(?:样本)?(?:保留|排除)|(?:保留|排除)伪影(?:样本)?)[。.]?$/u.exec(text.trim())?.[1];
}

/** The engine cites the request that prompted a proposal. A request to summarize may
 * follow the original decision. Keep the request ref intact and verify the earlier statement
 * separately before retiring a note. Never search another conversation. */
export function sampleNoteReplaced(request: ThreadRow, text: string): boolean {
  if (!request.taskId || request.author !== "person" || request.kind !== "say" || request.delivery !== "sent") return false;
  const figures = new Set([...text.matchAll(/\bn\s*=\s*(\d+)(?![\d.]|,\d)/giu)].map(m => m[1]));
  if (figures.size !== 1 || !sampleReplaced(request.taskId, request.id, text)) return false;
  const store = db();
  if (store.withdrawnBeforeDelivery([request]).has(request.id)) return false;
  // A number inside a later quotation or attachment is not a decision in the request.
  const words = request.text.split(/[。！？!?\n]/u, 1)[0]!.trim();
  const value = /\bn\s*=\s*(\d+)(?![\d.]|,\d)/iu.exec(words)?.[1];
  if (value) return /样本量|例数/u.test(words) && figures.has(value);
  if (!/总结|复核|整理|分析|汇总/u.test(words)) return false;
  const rows = store.threadBefore(request.id, [request.taskId], 40).rows;
  const withdrawn = store.withdrawnBeforeDelivery(rows);
  const prior = rows.findLast(row => row.author === "person" && row.kind === "say" && row.delivery === "sent" &&
    !withdrawn.has(row.id) && /样本量|例数/u.test(row.text) && /\bn\s*=\s*\d/iu.test(row.text));
  if (!prior) return false;
  const decision = sampleChange(prior.text.split(/[。\n]/u, 1)[0]!);
  return !!decision && figures.has(decision);
}

/** Read only person statements for this task. A report remains historical after its first
 * replacement, even if a later decision happens to return to the same number. */
export function sampleReplaced(taskId: string, threadId: number, report: string): boolean {
  const figures = new Set([...report.matchAll(/\bn\s*=\s*(\d+)(?![\d.]|,\d)/giu)].map(m => m[1]));
  if (!figures.size) return false;
  const store = db();
  const ids = store.db.query(`SELECT id, text FROM thread WHERE task_id = ? AND id > ? AND author = 'person'
    AND kind = 'say' AND delivery = 'sent' AND length(text) <= 120
    AND (text LIKE '%样本量%' OR text LIKE '%例数%') ORDER BY id`)
    .all(taskId, threadId) as Pick<ThreadRow, "id" | "text">[];
  for (const candidate of ids) {
    const value = sampleChange(candidate.text);
    if (!value || (figures.size === 1 && figures.has(value))) continue;
    const row = store.threadRow(candidate.id);
    if (row && !store.withdrawnBeforeDelivery([row]).has(row.id)) return true;
  }
  return false;
}
