import { db } from "../store";
import { abstractRow, articleMessage } from "./article-index";
import { cleanKnowledgeText } from "./text";
import { backfillDefaultKeywords, proposalForRow, recordDefaultKeywords } from "../kg";
import { syncLegacyConcepts } from "./graph";

/** Keep the picker on the preview as the abstract arrives. A saved or skipped picker is final. */
export function indexReading(taskId: string, reportId?: number): number {
  const store = db();
  const task = store.task(taskId);
  if (!task || task.meta.actorScope === "notify" || task.meta.articleReading !== "1" || !task.meta.articleSourceId) return 0;
  const source = store.savedSource(task.meta.articleSourceId);
  if (!source || source.articleMemory?.status === "disabled") return 0;
  const previewId = Number(task.meta.previewRowId);
  const preview = previewId && store.articleBinding(previewId)?.sourceId === source.id ? articleMessage(task, source, previewId) : null;
  const row = reportId ? articleMessage(task,source,reportId) : preview;
  if (!row || store.articleBinding(row.id)?.sourceId !== source.id) return 0;
  const abstract = preview ? abstractRow(task,source) : null;
  const prior = store.db.query("SELECT * FROM kg_article_index WHERE thread_id=?").get(row.id) as {source_id:string; version:number;abstract_id:number|null}|null;
  if (prior && (prior.source_id !== source.id || (prior.version === source.updatedAt && prior.abstract_id === (abstract?.id ?? null)))) return 0;
  if (preview && reportId && proposalForRow(preview.id)?.status === "skipped") return 0;
  const offer = proposalForRow(row.id);
  if (offer && offer.status !== "open") return 0;
  // Prefer the article's own text: the delivered abstract, the excerpts captured for the saved
  // source, and the WeChat body the preview was cut from. The report is a host summary; it is read
  // only when no original evidence exists, so its field labels and gap list cannot become concepts.
  const original = [
    abstract?.text.split("\n").slice(1, -1).join("\n"),
    ...(source.articleEvidence ?? []).map((evidence) => evidence.text),
    preview?.text,
  ].filter((text): text is string => !!text && text.trim().length > 0);
  const fallback = reportId ? row.text : null;
  const body = cleanKnowledgeText([...original, ...(original.length ? [] : fallback ? [fallback] : [])]
    .join("\n")
    .replace(/^公众号速览.*$/gm, ""));
  const added = store.tx(() => {
    const result = recordDefaultKeywords(task.id, row.id, { articleText: cleanKnowledgeText(body), now: row.ts });
    store.db.query("INSERT OR REPLACE INTO kg_article_index(thread_id,source_id,version,preview_id,abstract_id) VALUES(?,?,?,?,?)")
      .run(row.id,source.id,source.updatedAt,preview?.id ?? null,abstract?.id ?? null);
    return result?.added.length ?? 0;
  });
  // The excerpt actually shown is evidence for a relation. The abstract is the paper's own text;
  // the brief and the WeChat preview are host summaries and stay proposed rather than confirmed.
  try {
    const { indexKnowledgeMessage } = require("./extract") as typeof import("./extract");
    if (abstract && store.threadRow(abstract.id)?.text === abstract.text) indexKnowledgeMessage(abstract.id, { origin: 'source', now: row.ts });
    indexKnowledgeMessage(row.id, { origin: "host", now: row.ts });
  } catch {}
  return added;
}

/** Historical migration reads only delivered, bound messages. Never resume an acquisition or write a note. */
export function backfillKnowledge() {
  const store = db();
  const rows = store.db.query(`SELECT t.id, MAX(CASE WHEN th.kind='report' THEN th.id END) AS report
    FROM tasks t JOIN article_message a ON t.id=a.task_id JOIN thread th ON th.id=a.row_id
    WHERE t.status IN ('done','waiting_input') AND th.delivery='sent' AND th.task_id=t.id
      AND a.source_id=json_extract(t.data,'$.meta.articleSourceId') AND json_extract(t.data,'$.meta.articleReading')='1'
      AND NOT EXISTS (SELECT 1 FROM kg_article_index i JOIN article_message b ON b.row_id=i.thread_id WHERE b.task_id=t.id AND i.source_id=a.source_id)
      AND NOT EXISTS (SELECT 1 FROM kg_proposal p WHERE p.task_id=t.id AND p.status IN ('saved','skipped'))
    GROUP BY t.id ORDER BY MAX(th.id) DESC LIMIT 200`).all() as {id:string;report:number|null}[];
  const reports = backfillDefaultKeywords(200);
  let articles = 0;
  for (const row of rows) articles += indexReading(row.id,row.report ?? undefined);
  syncLegacyConcepts();
  return { reports: reports.added, articles };
}

/** Re-exported so the existing material → knowledge migration module exposes the same seam. */
export { ingestKnowledgeGraph } from "./ingest";
