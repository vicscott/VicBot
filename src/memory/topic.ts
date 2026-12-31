import { terms } from "../semantic";

/**
 * Concise topic extraction and topic-aware matching for long-term memories.
 *
 * Real users manage many concurrent experiments and refer back to them loosely ("上次那个 MRI 配对实验",
 * "哦对了不合格其实是 7 例") without repeating exact titles or explicit storage verbs. Every durable
 * memory carries a short, human-readable `topic` label so retrieval and disambiguation stay accurate.
 */

const AUTO_KEY = /^(?:person|model|plugin|note)-[0-9a-f]{6,}$/i;

const LEADING_FILLER_ZH =
  /^(?:(?:请帮我|帮我|请帮忙|麻烦你|请|帮忙)?(?:长期|永久|务必|一定)?(?:记住|记下|记一下|记录一下|存到记忆|保存到记忆|更新一下|更正一下|纠正一下|修改一下)?[：:，,\s]*|(?:目前|现在|当前|刚刚|刚才|我们正在做的|正在做的|正在进行的|咱们正在做的|我们|咱们|我的|我们的|咱们的|这个|该|本|关于|针对|关于我的|这批|那批|刚才那条|之前那条|上次那个|那个|那条)[：:，,\s]*)+/gu;

const LEADING_FILLER_EN =
  /^(?:(?:please\s+)?(?:remember(?:\s+that)?|note(?:\s+that)?|keep\s+in\s+mind(?:\s+that)?|update|correct)\s*[:,-]?\s*|(?:currently|right\s+now|my|our|the|this|that|about|for)\s+)+/giu;

const CLAUSE_SPLIT = /[，,。；;！!？?\n]/u;

const VALUE_PREDICATE_ZH =
  /(?:目前有|现在有|一共有|共有|总共有|总共|一共|包含|含有|其中|测得|大约有|约有|为\s*\d|是\s*\d|有\s*\d|设为|改为|改成|更正为|从\s*\d)/u;

const VALUE_PREDICATE_EN =
  /\b(?:currently\s+has|has\s+\d|have\s+\d|contains?\s+\d|includes?\s+\d|is\s+\d|are\s+\d|was\s+\d|were\s+\d|with\s+\d|measured\s+\d|set\s+to\b)/iu;

function cleanTopicCandidate(raw: string): string {
  let s = raw.replace(/\s+/g, " ").trim();
  if (!s) return "";
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(LEADING_FILLER_ZH, "").replace(LEADING_FILLER_EN, "").trim();
    if (next === s) break;
    s = next;
  }
  s = s.replace(/[：:，,。；;！!？?]+$/u, "").trim();
  return s;
}

/** Generic prefix labels before a colon that are field names, not topics. */
const COLON_FIELD_LABEL = /^(?:title|subject|topic|note|summary|key|标题|主题|内容|备注|摘要)$/iu;

/**
 * Extracts a concise, human-readable topic (max 40 chars) from a memory body and optional metadata.
 * Never returns an opaque `person-<hash>` key when meaningful text exists.
 */
export function extractMemoryTopic(
  text: string,
  hint?: { topic?: string | null; subject?: string | null; key?: string | null },
): string {
  const explicitTopic = cleanTopicCandidate(hint?.topic ?? "");
  if (explicitTopic && explicitTopic.length <= 48 && !AUTO_KEY.test(explicitTopic)) {
    return explicitTopic;
  }

  const normalizedBody = text.replace(/\s+/g, " ").trim();
  const explicitSubject = cleanTopicCandidate(hint?.subject ?? "");
  if (
    explicitSubject &&
    explicitSubject.length >= 2 &&
    explicitSubject.length <= 48 &&
    !AUTO_KEY.test(explicitSubject) &&
    explicitSubject !== normalizedBody &&
    !normalizedBody.includes(explicitSubject) &&
    !CLAUSE_SPLIT.test(explicitSubject) &&
    !VALUE_PREDICATE_ZH.test(explicitSubject) &&
    !VALUE_PREDICATE_EN.test(explicitSubject)
  ) {
    return explicitSubject;
  }

  const explicitKey = cleanTopicCandidate(hint?.key ?? "");
  if (explicitKey && explicitKey.length >= 2 && explicitKey.length <= 48 && !AUTO_KEY.test(explicitKey)) {
    return explicitKey;
  }

  const strippedBody = cleanTopicCandidate(normalizedBody);
  const firstClause = cleanTopicCandidate(strippedBody.split(CLAUSE_SPLIT)[0] ?? strippedBody);
  if (!firstClause) return !AUTO_KEY.test(explicitKey) && explicitKey ? explicitKey : "未命名主题";

  const colonIdx = firstClause.search(/[：:]/u);
  if (colonIdx >= 2 && colonIdx <= 32) {
    const colonTopic = cleanTopicCandidate(firstClause.slice(0, colonIdx));
    if (colonTopic.length >= 2 && !COLON_FIELD_LABEL.test(colonTopic)) return colonTopic;
  }

  const zhCut = VALUE_PREDICATE_ZH.exec(firstClause);
  const enCut = VALUE_PREDICATE_EN.exec(firstClause);
  const cutIndex = Math.min(
    zhCut && zhCut.index >= 2 ? zhCut.index : firstClause.length,
    enCut && enCut.index >= 3 ? enCut.index : firstClause.length,
  );
  let topic = firstClause.slice(0, cutIndex).replace(/[：:，,\s的]+$/u, "").trim();
  if (topic.length < 2) topic = firstClause;
  return topic.slice(0, 40).trim() || "未命名主题";
}

/** True when a key/title is an opaque auto-generated identifier (`person-704ab6a1`). */
export function isOpaqueMemoryKey(value: string | null | undefined): boolean {
  return !!value && AUTO_KEY.test(value.trim());
}

/** Generic English stems that should never by themselves create a topic match. */
const GENERIC_TOPIC_TERMS = new Set([
  "paper", "studi", "study", "result", "approach", "method", "model", "data", "new", "propos", "show",
  "use", "base", "learn", "work", "system", "task", "perform", "improv", "analysi", "research",
  "finding", "article", "report", "review", "author", "generat", "summari", "answer", "question",
  "document", "text", "content", "inform", "provide", "help", "make", "need", "want", "give",
  "write", "read", "note", "notes", "memory", "recall", "context",
]);

/** Scores how strongly a fuzzy query matches a memory's extracted topic. */
export function topicMatchScore(query: string, topic: string): number {
  const q = query.toLowerCase().trim();
  const t = topic.toLowerCase().trim();
  if (!q || !t) return 0;
  const tTerms = [...new Set(terms(t))].filter((token) => !GENERIC_TOPIC_TERMS.has(token));
  if (!tTerms.length) return 0;
  if (q === t) return 12;
  if (q.includes(t) || (q.length >= 4 && t.includes(q))) return 8;
  const qTerms = new Set(terms(q).filter((token) => !GENERIC_TOPIC_TERMS.has(token)));
  if (!qTerms.size) return 0;
  let shared = 0;
  for (const token of tTerms) {
    if (qTerms.has(token)) shared += 1;
  }
  return shared > 0 ? Math.min(7, shared * 2.5) : 0;
}
