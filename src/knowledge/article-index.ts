import { db } from "../store";
import type { SavedSource, Task } from "../types";
import { cleanKnowledgeText } from "./text";

// Older WeChat imports lack taskId. Resolve ownership through the original message binding.
export function articleTasks(source: SavedSource): Task[] {
  const rows = db().db.query("SELECT DISTINCT task_id FROM article_message WHERE source_id=?").all(source.id) as {task_id:string}[];
  const ids = new Set(rows.map(row => row.task_id));
  if (source.taskId) ids.add(source.taskId);
  return [...ids].map(id => db().task(id)).filter((task): task is Task => !!task);
}

export function articleMessage(task: Task, source: SavedSource, id: number) {
  if (!Number.isSafeInteger(id) || id <= 0 || task.parentId || task.status === "cancelled" || task.meta.mergedInto || source.articleMemory?.status === "disabled") return null;
  const row = db().threadRow(id);
  const binding = db().articleBinding(id);
  if (!row || row.author !== "host" || row.taskId !== task.id || row.delivery !== "sent" || row.pointer?.startsWith("topic:") || db().withdrawnBeforeDelivery([row]).has(id)) return null;
  if (binding && (binding.sourceId !== source.id || binding.taskId !== task.id)) return null;
  return row;
}

export function abstractRow(task: Task, source: SavedSource) {
  const m = task.meta;
  const doi = (source.doi || source.articlePaper?.doi || "").trim().toLowerCase();
  if (!doi || m.readingDoi?.trim().toLowerCase() !== doi || m.articleSourceId !== source.id || !m.readingAbstractRequest || m.previewRequestId !== m.readingAbstractRequest) return null;
  const preview = Number(m.previewRowId);
  if (db().articleBinding(preview)?.sourceId !== source.id || !articleMessage(task, source, preview)) return null;
  const row = articleMessage(task, source, Number(m.readingAbstractRow));
  // The acquisition worker can replace readingAbstract later. Only index the text actually shown.
  return row && row.id > preview && row.text.startsWith("论文原文摘要 · ") && m.readingAbstractUrl && row.text.trimEnd().endsWith(m.readingAbstractUrl) ? row : null;
}

export function articleAbstract(source: SavedSource, allowTask?: (task: Task | null) => boolean): string {
  const live = db().savedSource(source.id);
  if (!live || live.updatedAt !== source.updatedAt) return "";
  for (const task of articleTasks(live)) {
    if (allowTask ? !allowTask(task) : task.meta.project || (task.meta.actorDevice && task.meta.actorDevice !== "local")) continue;
    const row = abstractRow(task, live);
    if (row) return cleanKnowledgeText(row.text.split("\n").slice(1,-1).join("\n"));
  }
  return "";
}
