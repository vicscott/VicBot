import { associativeRecallSettings, reserveCall } from "../knowledge/associative";
import { qwenHttpEmbedding } from "../knowledge/qwen-http";
import { authorizeResearchSource } from "../knowledge/source-service";
import { personalScope } from "../recent-topic";
import { db } from "../store";
import type { EmbeddingProvider } from "../semantic";
import type { ConversationStateInput } from "./conversation-state";
import type { SnapshotItem } from "./types";

// This opt-in covers topic terms and saved titles only. Never pass a hybrid
// document (it may contain messages, annotations and private quotes) to Qwen.
export function historyEmbedding(auth: ConversationStateInput, items: readonly SnapshotItem[], topic: string, authorized: () => boolean): EmbeddingProvider | undefined {
  const endpoint = process.env.VICBOT_QWEN_EMBED_URL;
  const scope = personalScope(auth.grant.userId);
  if (!endpoint || process.env.VICBOT_QWEN_PERSONAL_TITLES !== "1" || !topic.trim() || !auth.grant.scopes.includes(scope)) return;
  const settings = associativeRecallSettings();
  if (!settings.enabled || settings.problem || !settings.scopes.includes(scope) || !settings.maxCostUsd || settings.callCostUsd <= 0 || process.env.VICBOT_ASSOCIATIVE_RECALL_REMOTE !== "1") return;
  const sources = items.map(item => {
    const activity = item.activities.find(a => a.sourceId);
    const s = activity?.sourceId ? db().savedSource(activity.sourceId) : null;
    if (!s || s.rootId || s.taskId || activity?.sourceVersion !== String(s.updatedAt || s.createdAt)) return null;
    return { id: s.id, version: activity.sourceVersion, title: (s.articlePaper?.title || s.title || "").trim().slice(0, 320) };
  });
  const current = () => authorized() && process.env.VICBOT_QWEN_PERSONAL_TITLES === "1" && process.env.VICBOT_ASSOCIATIVE_RECALL_REMOTE === "1" &&
    endpoint === process.env.VICBOT_QWEN_EMBED_URL && JSON.stringify(settings) === JSON.stringify(associativeRecallSettings()) && sources.every(ref => {
      const s = ref && db().savedSource(ref.id);
      if (ref && (!s || s.rootId || s.taskId || s.articleMemory?.status === "disabled")) return false;
      return !!ref?.title && !!s && String(s.updatedAt || s.createdAt) === ref.version &&
        authorizeResearchSource(s, auth.grant, auth.allowTask).scope === scope;
    });
  if (sources.length < 2 || sources.length > 32 || !current()) return;
  const encoder = qwenHttpEmbedding(endpoint, current);
  return { ...encoder, async embed(input, purpose, signal) {
    const texts = purpose === "query" ? [topic.slice(0, 320)] : sources.map(ref => ref!.title);
    if (!current() || texts.length !== input.length || texts.join("").length > settings.maxInputChars || reserveCall(settings, Date.now())) throw Error("History embedding unavailable");
    const vectors = await encoder.embed(texts, purpose, signal);
    if (!current()) throw Error("History authorization changed");
    return vectors;
  } };
}
