import { db } from "../store";
import { basename } from "node:path";
import { FINAL, type Frame, type FrameReason, type Task } from "../types";
import { isIdea } from "./intent";
import { keywordTerms, parseRoutingKeywords, terms } from "./lexicon";
import { CUSTOM_CWD_META, strongIdentifiers, taskWorkspaceFiles } from "./workspace-index";

export { terms } from "./lexicon";

/**
 * Decides whether a message starts a new conversation or continues one. It runs on every message, so it
 * is a fast heuristic with no model call; the person can correct it with one click, and that is recorded.
 */

export const FRAMING = {
  /** A follow-up phrase attaches to the last conversation only if it was touched this recently. */
  followupWindowMs: 30 * 60_000,
  /** Share of the message's terms found in a conversation to call it the same topic. */
  similar: 0.4,
  /** Below `similar` but above this, the conversation is offered as an alternative. */
  maybe: 0.2,
  /** A message with at least this many terms must share three of them, not two, to match a topic. */
  longMessageTerms: 6,
  /** An idea opener ("what if…") on a message this long that shares nothing with the last conversation starts a new one. */
  followupMaxWords: 8,
  /** The composer can offer this many conversations before the person sends. */
  related: 3,
  candidates: 40,
};

const NEW = /^\s*(new (task|topic|question|conversation)|unrelated|different (question|topic)|separately)\b|^\s*(新(任务|问题|话题)|另一个问题|另外一个问题|换个(话题|问题)|无关的?问题)/i;
const FOLLOWUP =
  /^\s*(and|also|plus|then|so|but|what about|how about|and what|what if|instead|again|same|more (on|about|detail)|go on|continue|keep going|next|why|is (it|that|this)|are (they|those|these)|can (it|you also)|does (it|that)|it|that|this|these|those|them)\b|^\s*(那|那么|还有|另外|再|继续|接着|然后|所以|但是|为什么|上面|刚才|之前|前面|这个|那个|这些|那些|它|他们|第[一二三四五六七八九十\d]+[个条点项]|展开|详细|具体|改成|换成|同样|一样|精简|缩短|扩写|改短|润色|翻译成|整理成|总结成|发到|发给|写到|列成|变成)|^\s*(?:把|将)(?:刚才|上面|之前|前面|这个|那个|它|这段|这篇|这条|这些|那些|内容|答案|结果)/i;
const ACK_WORD =
  "(?:thanks?(?: you)?(?: (?:so|very) much)?|thank you(?: so much)?|thx|ty|appreciate it|all good|sounds good|got it|get it|understood|ok(?:ay)?|great|nice|cool|perfect|awesome|good|fine|(?:ha){1,4}h?|lol|lmao|谢谢(?:你|您)?|多谢(?:啦)?|感谢(?:你|您)?|谢啦|谢了|辛苦(?:了|啦)?|好的?(?:呀|嘞)?|好嘞|行|可以|没问题|收到(?:了|啦)?|明白了?|知道了|了解(?:了)?|不错|很好|嗯+|哈{1,6}|嘿嘿|👍|🙏)";
const ACK = new RegExp(`^\\s*${ACK_WORD}(?:[\\s,，!.。！~]+${ACK_WORD})*[\\s!.。！~]*$`, "i");
/** A thank-you or sign-off with no question in it. Only used when no conversation is there to take it. */
const THANKS = /^\s*(?:(?:thanks?|thank you|thx|ty|cheers|appreciate it|all good|got it)\b|谢谢(?:你|您)?|多谢(?:啦)?|感谢(?:你|您)?|谢啦|谢了|辛苦了?|明白了?|知道了|了解(?:了)?|收到(?:了|啦)?|好嘞|没问题|👍|🙏)[^?？]{0,80}$/i;
/** "Thanks, now also check X" is a request, not a sign-off. */
const ASKS = /\b(?:can|could|would|will|please|also|now|but|next|then|check|find|make|do|send|write)\b|帮|能不能|可以|再|请|还要|接下来/i;
/** Each reminder is its own timer; word overlap with an earlier reminder does not make it a follow-up. */
const REMINDER = /^\s*(?:please\s+)?(?:remind me|set (?:a|an) (?:reminder|alarm|timer))\b|^\s*(?:请)?(?:提醒我|帮我设(?:个|一个)?(?:提醒|闹钟))/i;
const GREETING = /^\s*(hi|hello|hey|hiya|yo|good (?:morning|afternoon|evening|night)|morning|gm|gn|早上好|早安|早|上午好|中午好|下午好|晚上好|晚安|你好|您好|嗨|哈喽|哈啰)(?:\s+(?:there|vicbot))?[\s,，!.。！~]*$/i;
const MENTION = /#(t[0-9a-f]{10})\b/;

export function isAck(text: string): boolean {
  return ACK.test(text) || (THANKS.test(text) && !ASKS.test(text));
}

/** A bare greeting gets a reply from the host; it is not work. Null when the text is more than a greeting. */
export function greetingReply(text: string): string | null {
  const m = GREETING.exec(text);
  if (!m) return null;
  const word = m[1]!.toLowerCase();
  if (/[\u3400-\u9fff]/.test(word)) return word === "晚安" ? "晚安！" : `${word === "早" ? "早上好" : word}！有事直接说。`;
  if (/night|^gn$/.test(word)) return "Good night!";
  if (/morning|^gm$/.test(word)) return "Good morning! What can I do for you?";
  if (/afternoon|evening/.test(word)) return `Good ${word.split(" ")[1]}! What can I do for you?`;
  return "Hi! What can I do for you?";
}

const CJK_RUN = /[\u3400-\u9fff\uf900-\ufaff]+/g;

/** Kept as a compatibility alias; framing no longer adds subject-specific terms. */
export function framingTerms(text: string): Set<string> {
  const out = terms(text, { short: true });
  const alone = text.trim().toLowerCase();
  if (/^[\p{L}\p{N}]$/u.test(alone)) out.add(alone);
  return out;
}

/** Message length in words, counting two CJK characters as one word; bigram counts overstate CJK. */
function wordCount(text: string): number {
  const cjk = (text.match(CJK_RUN) ?? []).join("").length;
  return (text.replace(CJK_RUN, " ").match(/[\p{L}\p{N}]+/gu)?.length ?? 0) + Math.ceil(cjk / 2);
}

/** Literal overlap plus weak links learned from the keyword sets workers and chairs accepted. */
interface Similarity {
  /** Evidence strong enough to continue without asking. */
  score: number;
  /** Evidence strong enough to offer the conversation in the composer, but not to pick it. */
  suggest: number;
  lexical: number;
  learned: number;
  auto: boolean;
}

interface LearnedLexicon {
  /** Keyword terms named together for one conversation are weak one-hop associates. */
  links: Map<string, Set<string>>;
  /** How many candidate conversations contain a term. Broad terms are weak bridge evidence. */
  documentFrequency: Map<string, number>;
  conversations: number;
}

interface DirectMatch {
  share: number;
  score: number;
  shared: Set<string>;
}

function directMatch(message: Set<string>, topic: Set<string>): DirectMatch {
  if (!message.size) return { share: 0, score: 0, shared: new Set() };
  const shared = new Set([...message].filter((term) => topic.has(term)));
  const share = shared.size / message.size;
  const required = Math.min(message.size >= FRAMING.longMessageTerms ? 3 : 2, message.size);
  // Two shared terms below the auto-continue threshold are still useful evidence for a suggestion
  // in the composer, but never enough to silently send the message there.
  const partial = shared.size >= 2 ? Math.min(0.39, FRAMING.maybe + share * 0.4) : 0;
  return { share, score: shared.size >= required ? share : partial, shared };
}

/** A term is distinctive enough to bridge only when it is not common across the visible pool. */
function distinctive(term: string, lexicon: LearnedLexicon): boolean {
  // Generic request words can occur in a handful of otherwise unrelated conversations. Treating
  // those terms as distinctive lets one of them fan out across every keyword they happen to meet.
  const max = Math.max(1, Math.floor(lexicon.conversations * 0.12));
  return (lexicon.documentFrequency.get(term) ?? 0) <= max;
}

function learnedLexicon(list: readonly Candidate[]): LearnedLexicon {
  const documentFrequency = new Map<string, number>();
  for (const candidate of list) {
    for (const term of candidate.topic) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  }
  const scoped: LearnedLexicon = { links: new Map(), documentFrequency, conversations: list.length };
  const links = new Map<string, Set<string>>();
  for (const candidate of list) {
    const group = [...(candidate.keywords ?? [])].filter((term) => distinctive(term, scoped)).slice(0, 16);
    for (let i = 0; i < group.length; i++) {
      const a = group[i]!;
      if (!links.has(a)) links.set(a, new Set());
      for (let j = i + 1; j < group.length; j++) {
        const b = group[j]!;
        links.get(a)!.add(b);
        if (!links.has(b)) links.set(b, new Set());
        links.get(b)!.add(a);
      }
    }
  }
  return { links, documentFrequency, conversations: list.length };
}

function similarity(message: Set<string>, candidate: Candidate, lexicon: LearnedLexicon): Similarity {
  const direct = directMatch(message, candidate.topic);
  let learned = 0;
  // One source term may meet several target terms in a single conversation's keyword set. That is
  // still one piece of evidence, not several independent bridges.
  const bridges = new Map<string, Set<string>>();
  for (const source of message) {
    // A term the conversation already contains is not a semantic bridge. Expanding it would merely
    // connect the candidate's own co-occurring words back to itself and turn one broad shared word
    // into an apparently strong match.
    if (direct.shared.has(source) || !distinctive(source, lexicon)) continue;
    const targets = new Set<string>();
    for (const target of lexicon.links.get(source) ?? []) {
      if (direct.shared.has(target)) continue;
      if (!candidate.keywords?.has(target) || !distinctive(target, lexicon)) continue;
      targets.add(target);
    }
    if (targets.size) bridges.set(source, targets);
  }
  if (bridges.size) learned = Math.min(0.8, FRAMING.similar + (bridges.size - 1) * 0.2);
  const distinctiveDirect = [...direct.shared].filter((term) => distinctive(term, lexicon));
  // A literal match made only of common words is not a close call; it is ordinary prose shared by
  // otherwise unrelated conversations. A partial suggestion needs two distinctive terms, because
  // one unusual grammatical fragment beside a common word is not enough to identify a topic. A
  // strong literal share stays useful even when several similar conversations contain the same words:
  // that is exactly the case where the sidebar should offer all of them.
  const partial = direct.score < FRAMING.similar;
  const directScore = partial && distinctiveDirect.length < 2 ? 0 : direct.score;
  const auto =
    (directScore >= FRAMING.similar && direct.shared.size >= 2 && distinctiveDirect.length > 0) ||
    (directScore >= FRAMING.similar && direct.shared.size === 1 && message.size === 1 && distinctiveDirect.length === 1) ||
    (direct.shared.size >= 1 && distinctiveDirect.length > 0 && bridges.size >= 2);
  // Suggestions are deliberately more generous than automatic continuation: two shared topic
  // terms are enough to offer the conversation in the composer, even when one is common in the
  // visible pool. The person still decides whether to open it; only the strict `score` above can
  // move the message without asking.
  return {
    score: Math.max(directScore, learned),
    suggest: Math.max(direct.score, learned),
    lexical: direct.share,
    learned,
    auto,
  };
}

export function overlap(message: Set<string>, topic: Set<string>): number {
  return directMatch(message, topic).score;
}

export interface Candidate {
  task: Task;
  /** When the conversation last had a message in either direction. */
  touched: number;
  topic: Set<string>;
  /** Terms named by an accepted worker/chair. Legacy conversations have none and match literally. */
  keywords?: Set<string>;
}

export function candidates(now = Date.now(), message = ""): Candidate[] {
  const store = db();
  const roots = store
    .rootTasks()
    .filter((t) => t.status !== "cancelled" && !t.meta.mergedInto);
  const words = framingTerms(message);
  const messageIds = new Set(strongIdentifiers(message));
  const recentCount = Math.ceil(FRAMING.candidates / 2);
  const selected = roots.slice(0, recentCount);
  const seen = new Set(selected.map((task) => task.id));
  if (words.size || messageIds.size) {
    // Fetching every thread is the expensive part of a keystroke preview. Score title, goal, a
    // bounded result excerpt, workspace files and accepted keywords first, then fetch threads only
    // for the best lexical or identifier candidates as well as the most recent conversations.
    const lexical = roots
      .slice(recentCount)
      .flatMap((task) => {
        const stored = parseRoutingKeywords(task.meta);
        const files = taskWorkspaceFiles(task);
        const dirHint = task.meta[CUSTOM_CWD_META] === "1" ? basename(task.cwd) : "";
        const raw = [task.title, task.goal, dirHint, ...files, (task.result ?? "").slice(0, 600), ...stored].join("\n");
        const topic = new Set([...terms(raw, { short: true }), ...(stored.length ? keywordTerms(stored) : [])]);
        const idHit =
          messageIds.size > 0 &&
          strongIdentifiers([task.title, task.goal, dirHint, ...files, ...stored].join("\n")).some((id) => messageIds.has(id));
        const score = Math.max(overlap(words, topic), idHit ? FRAMING.similar : 0);
        return { task, topic, score };
      })
      .filter((item) => item.score >= FRAMING.maybe)
      .sort((a, b) => b.score - a.score || b.task.updatedAt - a.task.updatedAt);
    for (const item of lexical) {
      if (selected.length >= FRAMING.candidates) break;
      if (seen.has(item.task.id)) continue;
      seen.add(item.task.id);
      selected.push(item.task);
    }
  }
  for (const task of roots) {
    if (selected.length >= FRAMING.candidates) break;
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    selected.push(task);
  }
  return selected.map((task) => {
    const rows = store.threadFor([task.id], 20);
    const said = rows.filter((r) => r.author === "person").map((r) => r.text);
    const stored = parseRoutingKeywords(task.meta);
    const files = taskWorkspaceFiles(task);
    const dirHint = task.meta[CUSTOM_CWD_META] === "1" ? basename(task.cwd) : "";
    const text = [task.title, task.goal, dirHint, ...files, ...said, (task.result ?? "").slice(0, 600)].join("\n");
    const keywords = stored.length ? keywordTerms(stored) : undefined;
    return {
      task,
      touched: Math.max(task.updatedAt, ...rows.map((r) => r.ts)),
      topic: new Set([...terms(text, { short: true }), ...(keywords ?? [])]),
      keywords,
    };
  });
}

/** Matching state comes from the host snapshot, not an executor's private session. */
export interface RoutingStateMatch {
  task: Task;
  score: number;
  reason: string;
}

export function conversationStateMatches(text: string, limit = 4): RoutingStateMatch[] {
  const { conversationState, readConversationState } = require("../conversation-state") as typeof import("../conversation-state");
  const words = [...new Set(framingTerms(text))].filter((word) => word.length >= 2);
  if (!words.length) return [];
  return db().rootTasks().filter((task) => task.status !== "cancelled" && !task.meta.mergedInto).flatMap((task) => {
    const title = task.title.toLowerCase();
    const named = title.length >= 4 && text.toLowerCase().includes(title);
    const basic = terms([task.title, task.goal, (task.result ?? "").slice(0, 600), ...parseRoutingKeywords(task.meta)].join("\n"), { short: true });
    if (!named && words.filter((word) => basic.has(word)).length < 2) return [];
    const state = readConversationState(task.id) ?? conversationState(task);
    if (!state) return [];
    const haystack = [state.objective, state.currentFocus, ...state.recentRequests, ...state.pending, ...state.sources.map((source) => `${source.title ?? ""} ${source.doi ?? ""} ${source.url}`)].join("\n");
    const available = new Set(terms(haystack, { short: true }));
    const shared = words.filter((word) => available.has(word));
    if (!named && shared.length < 2) return [];
    return [{ task, score: (named ? 100 : 0) + shared.length, reason: named ? "会话标题与本轮对象一致" : "当前目标或最近讨论一致" }];
  }).sort((a, b) => b.score - a.score || b.task.updatedAt - a.task.updatedAt).slice(0, limit);
}

export interface FrameInput {
  text: string;
  /** The conversation the quoted message belongs to. */
  quoteTask?: string | null;
  /** The conversation the person is looking at when they send. */
  context?: string | null;
  /** The person picked a route or effort by hand, which only makes sense for a new task. */
  configured?: boolean;
  /** The person chose "New conversation": the message starts its own task whatever it says. */
  fresh?: boolean;
  /** Composer preview: strong identifiers only, never a guessed destination. */
  preview?: boolean;
  now?: number;
}

export type Decision = Omit<Frame, "noteId">;

export interface RelatedMatch {
  task: Task;
  touched: number;
  score: number;
  reason: Extract<FrameReason, "similar" | "followup" | "quote" | "mention">;
}

export interface FrameAnalysis {
  decision: Decision;
  /** Up to FRAMING.related conversations the composer can offer, with the send target first. */
  related: RelatedMatch[];
}

export function conversationOf(id: string): Task | null {
  const t = db().task(id);
  if (!t) return null;
  return t.rootId === t.id ? t : (db().task(t.rootId) ?? t);
}

function conversationTouched(task: Task): number {
  const rows = db().threadFor([task.id], 20);
  return Math.max(task.updatedAt, ...rows.map((r) => r.ts));
}

const frame = (decision: Frame["decision"], taskId: string, reason: FrameReason, confidence: number, alt: string | null = null): Decision => ({ decision, taskId, reason, confidence, alt });

interface Ranked {
  c: Candidate;
  score: number;
  suggest: number;
  lexical: number;
  auto: boolean;
}

interface Ranking {
  scored: Ranked[];
  recent: Candidate | null;
}

function rank(text: string, now: number, pool?: Candidate[]): Ranking {
  const list = pool ?? candidates(now, text);
  const words = framingTerms(text);
  const lexicon = learnedLexicon(list);
  const scored = list
    .map((c) => {
      const seen = similarity(words, c, lexicon);
      return { c, score: seen.score, suggest: seen.suggest, lexical: seen.lexical, auto: seen.auto };
    })
    .sort((a, b) => b.suggest - a.suggest || b.lexical - a.lexical || b.c.touched - a.c.touched);
  const last = [...list].sort((a, b) => b.touched - a.touched)[0];
  return { scored, recent: last && now - last.touched < FRAMING.followupWindowMs ? last : null };
}

/** The send decision for an already-ranked pool. Kept separate so the composer sees the same ranking. */
function decideRanked(text: string, { scored, recent }: Ranking): Decision {
  const best = scored[0];
  const autoBest = scored.find((item) => item.auto);
  if (recent && isAck(text)) return frame(FINAL.includes(recent.task.status) ? "ack" : "continue", recent.task.id, "ack", 0.8);
  if (recent && FOLLOWUP.test(text)) {
    const recentScore = scored.find((x) => x.c.task.id === recent.task.id);
    // A weak partial match is a suggestion, not evidence that a follow-up belongs to the recent
    // conversation. Only a strong/auto match prevents a better conversation from taking the turn.
    const mine = recentScore?.auto ? recentScore.score : 0;
    if (best && best.c.task.id !== recent.task.id && best.score >= FRAMING.maybe && best.score > mine * 2) return frame("continue", best.c.task.id, "similar", Math.round(best.score * 100) / 100, recent.task.id);
    const other = scored.find((item) => item.c.task.id !== recent.task.id && item.score >= FRAMING.maybe)?.c.task.id ?? null;
    if (mine > 0 || !isIdea(text) || wordCount(text) <= FRAMING.followupMaxWords) return frame("continue", recent.task.id, "followup", 0.75, other);
  }
  if (autoBest && autoBest.score >= FRAMING.similar) {
    const second = scored.find((item) => item !== autoBest && item.auto && item.score >= FRAMING.similar)?.c.task.id ?? null;
    return frame("continue", autoBest.c.task.id, "similar", Math.round(autoBest.score * 100) / 100, second);
  }
  return frame("new", "", "new", Math.round((1 - (best?.score ?? 0)) * 100) / 100, best && best.score >= FRAMING.maybe ? best.c.task.id : null);
}

const match = (task: Task, score: number, reason: RelatedMatch["reason"], touched = task.updatedAt, hint?: string): RelatedMatch => ({ task, score, reason, touched, ...(hint ? { hint } : {}) });

function previewMatches(text: string, pool: Candidate[]): RelatedMatch[] {
  const ids = new Set(strongIdentifiers(text));
  const explicitTitle = text.replace(/https?:\/\/\S+/gu, " ").trim();
  return pool.flatMap((candidate) => {
    const { task } = candidate;
    const stored = parseRoutingKeywords(task.meta);
    const files = taskWorkspaceFiles(task);
    const names = [task.title, ...files, ...stored];
    const fileHit = [...ids].find((id) => strongIdentifiers(names.join("\n")).includes(id));
    if (fileHit) return [match(task, 1, "similar", candidate.touched, `文件名或标识符「${fileHit}」相同`)];
    if (explicitTitle.length >= 6 && explicitTitle.toLowerCase().includes(task.title.toLowerCase())) {
      return [match(task, 1, "similar", candidate.touched, "消息中出现了会话标题")];
    }
    return [];
  }).sort((a, b) => b.touched - a.touched).slice(0, FRAMING.related);
}

function relatedMatches(text: string, ranking: Ranking, decision: Decision): RelatedMatch[] {
  // A bare acknowledgment does not need an invitation to open a conversation.
  if (isAck(text)) return [];
  const out: RelatedMatch[] = [];
  const seen = new Set<string>();
  const add = (item: RelatedMatch) => {
    if (out.length >= FRAMING.related || seen.has(item.task.id)) return;
    seen.add(item.task.id);
    out.push(item);
  };
  // The conversation intake would choose is first. Remaining close calls are ordered by the same
  // score/touch ranking the sender uses, so the sidebar and send button never disagree.
  if (decision.decision === "continue") {
    const chosen = ranking.scored.find((x) => x.c.task.id === decision.taskId);
    const task = chosen?.c.task ?? conversationOf(decision.taskId);
    if (task) add(match(task, chosen?.suggest ?? 0, decision.reason === "followup" ? "followup" : "similar", chosen?.c.touched ?? conversationTouched(task)));
  }
  if (ranking.recent && FOLLOWUP.test(text)) {
    const recent = ranking.recent;
    add(match(recent.task, ranking.scored.find((x) => x.c.task.id === recent.task.id)?.score ?? 0, "followup", recent.touched));
  }
  for (const { c, suggest } of ranking.scored) {
    if (suggest < FRAMING.maybe) break;
    add(match(c.task, suggest, "similar", c.touched));
  }
  return out;
}

/**
 * A continuation names its conversation; a "new" decision has an empty taskId that the caller fills
 * in. `related` is the composer's bounded preview of the possible targets, not part of the recorded
 * frame.
 */
export function analyzeFrame(input: FrameInput, pool?: Candidate[]): FrameAnalysis {
  const now = input.now ?? Date.now();
  const text = input.text.trim();
  const usable = (t: Task | null): t is Task => !!t && t.status !== "cancelled" && !t.meta.mergedInto;
  if (input.fresh) return { decision: frame("new", "", "chosen", 1), related: [] };
  if (NEW.test(text)) return { decision: frame("new", "", "asked-new", 1), related: [] };
  if (input.preview) {
    const quoted = input.quoteTask ? conversationOf(input.quoteTask) : null;
    const quoteMatch = quoted && usable(quoted) ? [match(quoted, 1, "quote", conversationTouched(quoted), "引用消息来自这段会话；只有点选才会续接")] : [];
    return { decision: frame("new", "", "new", 1), related: [...quoteMatch, ...previewMatches(text, pool ?? candidates(now, text))].slice(0, FRAMING.related) };
  }
  if (input.quoteTask) {
    const t = conversationOf(input.quoteTask);
    if (usable(t)) return { decision: frame("continue", t.id, "quote", 1), related: [match(t, 1, "quote", conversationTouched(t))] };
  }
  const mention = MENTION.exec(text)?.[1];
  if (mention) {
    const t = conversationOf(mention);
    if (usable(t)) return { decision: frame("continue", t.id, "mention", 1), related: [match(t, 1, "mention", conversationTouched(t))] };
  }
  if (input.configured) return { decision: frame("new", "", "asked-new", 1), related: [] };
  if (input.context) {
    const t = conversationOf(input.context);
    if (usable(t)) return { decision: frame(isAck(text) && FINAL.includes(t.status) ? "ack" : "continue", t.id, "context", 0.9), related: [] };
    return { decision: frame("new", "", "stopped", 1), related: [] };
  }
  if (REMINDER.test(text)) return { decision: frame("new", "", "new", 1), related: [] };
  const ranking = rank(text, now, pool);
  const decision = decideRanked(text, ranking);
  return { decision, related: relatedMatches(text, ranking, decision) };
}

export function decideFrame(input: FrameInput, pool?: Candidate[]): Decision {
  return analyzeFrame(input, pool).decision;
}
