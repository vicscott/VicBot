import { db } from "../store";
import type { Task } from "../types";
import { mergeRoutingKeywords, parseRoutingKeywords, ROUTING_KEYWORDS_META } from "./lexicon";

export type KeywordSource = "worker" | "chair" | "plan";

/**
 * Persist topic terms on the conversation root. The task meta is the fast index used by preview and
 * send; the event is the append-only history entry that explains where the index came from.
 *
 * Model output is untrusted: only bounded single-line values survive normalization. It is never
 * parsed as a regular expression or sent to another conversation's prompt.
 */
export function rememberRoutingKeywords(task: Task, incoming: readonly string[], source: KeywordSource, runId: string | null = null): string[] {
  const root = task.rootId === task.id ? task : (db().task(task.rootId) ?? task);
  return db().tx(() => {
    const latest = db().task(root.id);
    if (!latest) return [];
    const latestKeywords = parseRoutingKeywords(latest.meta);
    const latestMerged = mergeRoutingKeywords(latestKeywords, incoming);
    const latestAdded = latestMerged.filter((keyword) => !latestKeywords.includes(keyword));
    if (!latestAdded.length) return [];
    db().putTask({ ...latest, meta: { ...latest.meta, [ROUTING_KEYWORDS_META]: JSON.stringify(latestMerged) } });
    db().event(latest.id, null, { kind: "keywords", terms: latestAdded, source });
    db().ledger({ taskId: latest.id, runId, action: "routing.keywords", initiator: "engine", device: null, detail: { source, terms: latestAdded } });
    return latestAdded;
  });
}
