import { allows, type Grant } from "./context/scope";
import { hashAnswer, observationForReport, type DeliveryObservation } from "./delivery-check";
import { shortReport } from "./engine/report-text";
import { stripVerdict } from "./engine/verdict";
import { requestMentionsProtocol, sanitizeDeliveredText } from "./answer/presentation";
import { db } from "./store";

export interface ReportProvenance {
  threadId: number;
  runId: string;
  answerHash: string;
  reportHash: string;
  answerChars: number;
  reportChars: number;
  presentation: "full" | "excerpt" | "formatted";
  verdict: DeliveryObservation["verdict"];
}

/**
 * Resolve one delivered row, never the latest task result. No source text leaves this check.
 * A verified excerpt identifies its run but does not certify that the person saw the full answer.
 * Missing bindings, transformed capabilities and cross-task results remain unresolved.
 */
export function reportProvenance(taskId: string, threadId: number, grant: Grant): ReportProvenance | null {
  if (!allows(grant, { scope: `conv:${taskId}`, capability: "read", knowledge: true })) return null;
  const store = db();
  const task = store.task(taskId);
  if (!task || task.rootId !== taskId || task.parentId) return null;
  const row = store.threadRow(threadId);
  if (!row || row.taskId !== taskId || row.author !== "host" || row.kind !== "report" || row.delivery !== "sent") return null;
  const checked = observationForReport(taskId, threadId);
  if (!checked?.runId) return null;
  const run = store.run(checked.runId);
  if (!run || run.id !== checked.runId || run.taskId !== taskId || run.status !== "ended" || !run.final) return null;
  const answer = sanitizeDeliveredText(stripVerdict(run.final), {
    preserveProtocol: requestMentionsProtocol([task.goal, task.title].join("\n")),
    preserveCode: true,
    root: task.cwd,
  });
  if (!answer || hashAnswer(answer) !== checked.answerHash) return null;
  const heading = `Done: #${taskId} ${task.title}\n`;
  const framed = row.text.startsWith(heading);
  const shown = framed ? row.text.slice(heading.length) : row.text;
  const limit = framed ? 700 : 1600;
  if (shown !== shortReport(answer, limit)) return null;
  const formatted = shortReport(answer, Number.MAX_SAFE_INTEGER);
  return {
    threadId, runId: run.id, answerHash: checked.answerHash, reportHash: hashAnswer(row.text),
    answerChars: answer.length, reportChars: row.text.length,
    presentation: formatted.length > limit ? "excerpt" : shown === answer ? "full" : "formatted",
    verdict: checked.verdict,
  };
}
