import { matchTerms, startOfLocalDay } from "./intent";
import { retentionOf, topicBrief, type RecentTopic } from "../recent-topic";

/**
 * Choosing which piece of recent work a message is about, and saying what happened there.
 *
 * Two constraints decide the shape of this file. Candidates are authorized before they are scored, so
 * an unreadable topic is not a near-miss a person can be offered. And the answer is assembled from the
 * record rather than written by a model: a conclusion that costs a model call is a conclusion that can
 * be re-worded, and "what did we conclude" must be the same sentence tomorrow as today.
 */

export interface RecallCandidate {
  topic: RecentTopic;
  score: number;
  /** Short, checkable phrases for the reason this topic was a candidate. */
  reasons: string[];
}

export interface RecallSet {
  candidates: RecallCandidate[];
  ambiguous: boolean;
  /** Why there was no candidate, when there was none. */
  reason: string | null;
}

// A title word is worth two points and a single shared objective term one, so this threshold is what
// separates "this is about the thing" from "this sentence happens to contain one of its words".
// Calibrated against the continuity eval: at 1.5 a lone objective hit plus recency was enough, and a
// private question got answered with a dataset review.
/** Below this, a match is a coincidence of two characters, not a topic. */
export const MIN_SCORE = 2;

/** Two candidates this close are a question, not a choice. */
const AMBIGUITY_RATIO = 0.8;

function terms(text: string): Set<string> {
  return matchTerms(text);
}

function hits(query: Set<string>, text: string): number {
  let count = 0;
  for (const term of terms(text)) if (query.has(term)) count += 1;
  return count;
}

/** Which query terms a text contains, each counted once: a repeat is not a second subject. */
function matchedTerms(query: Set<string>, text: string): Set<string> {
  const found = new Set<string>();
  for (const term of terms(text)) if (query.has(term)) found.add(term);
  return found;
}

/**
 * Scores authorized topics for a message.
 *
 * Recency is one term among several, never the whole score: "the newest thing" is a different claim
 * from "the thing you are asking about", and treating them as the same is how a person's question gets
 * answered about the wrong project.
 */
export function recallCandidates(
  text: string,
  options: { topics: readonly RecentTopic[]; now?: number; limit?: number },
): RecallSet {
  const now = options.now ?? Date.now();
  // Match on what the message is *about*. "昨天那个…怎么样了" shares its frame with every question ever
  // asked, so counting those words made a weather task look like a match for a private note. The frame
  // words are the ones `introducesNewSubject` already ignores.
  const query = new Set([...terms(text)].filter((term) => !ASKING_FRAME.has(term)));
  // How many shared terms a match needs: a two-term query has to share both, because one shared word
  // out of two is a coincidence ("的发" spans 的·发票 and 的·发布 and means nothing). A one-word query
  // has nothing to corroborate it with and stands alone.
  const required = query.size >= 2 ? 2 : 1;
  const scored: RecallCandidate[] = [];
  // The pool handed in is already the bounded read; scoring all of it is what makes an older but
  // exact subject findable. The default used to be twelve, which quietly meant "only this week".
  const window = options.topics.slice(0, Math.max(1, Math.min(options.limit ?? 200, 500)));
  for (const topic of window) {
    if (retentionOf(topic, now) === "expired" && !topic.pinned) continue;
    const reasons: string[] = [];
    let score = 0;
    const titleHits = hits(query, topic.title);
    if (titleHits) {
      score += titleHits * 2;
      reasons.push(`title shares ${titleHits} term(s)`);
    }
    const aliasHits = hits(query, topic.aliases.join(" "));
    if (aliasHits) {
      score += aliasHits * 2.5;
      reasons.push(`an alias shares ${aliasHits} term(s)`);
    }
    const objectiveHits = hits(query, topic.objective);
    if (objectiveHits) {
      score += objectiveHits;
      reasons.push(`the objective shares ${objectiveHits} term(s)`);
    }
    const pendingHits = hits(query, [...topic.pending, ...topic.completed].join(" "));
    if (pendingHits) {
      score += pendingHits * 1.2;
      reasons.push(`what is done or pending shares ${pendingHits} term(s)`);
    }
    // One shared word somewhere in a topic's body is a coincidence, not a subject: it is how a
    // question about a backup rule matched a task about renaming files. A name that matches counts on
    // its own; a match in the body has to be corroborated by a second one.
    // A name that appears in the message is the strongest evidence there is, and it is a whole word:
    // "我们之前定的发布节奏" once matched a task about 发票 because both contain the bigram 的发, which
    // is not a word at all — it straddles 的·发票. Substring matching on the name itself cannot do that.
    const said = text.toLowerCase();
    const byName = [topic.title, ...topic.aliases].some((name) => name.length >= 2 && said.includes(name.toLowerCase()));
    const matched = new Set([
      ...matchedTerms(query, `${topic.title} ${topic.aliases.join(" ")}`),
      ...matchedTerms(query, `${topic.objective} ${[...topic.pending, ...topic.completed].join(" ")}`),
    ]);
    if (!byName && matched.size < required) continue;
    const day = startOfLocalDay(topic.lastActiveAt);
    if (now - topic.lastActiveAt <= 48 * 3_600_000) {
      score += 0.5;
      reasons.push(day === startOfLocalDay(now) ? "active today" : "active within two days");
    }
    if (topic.status !== "done") {
      score += 0.5;
      reasons.push(`still ${topic.status}`);
    }
    if (score > 0) scored.push({ topic, score: Math.round(score * 100) / 100, reasons });
  }
  // A deterministic order matters twice: a clarification lists these in the order a person replies
  // "1", and a millisecond of activity difference must not decide which topic that number means.
  scored.sort((a, b) => b.score - a.score || b.topic.lastActiveAt - a.topic.lastActiveAt || a.topic.topicId.localeCompare(b.topic.topicId));
  // Two topics with the same name are one subject to the person reading them. A question that offers
  // "1. 好，按这个继续做  2. 好，按这个继续做" is not a question, so the stronger one stands for the
  // name. Exact titles only: two projects can share a keyword and still be two different subjects.
  const byName = new Map<string, (typeof scored)[number]>();
  for (const candidate of scored) {
    const name = candidate.topic.title.trim().toLowerCase();
    if (!byName.has(name)) byName.set(name, candidate);
  }
  const kept = [...byName.values()].filter((candidate) => candidate.score >= MIN_SCORE);
  const ambiguous = kept.length >= 2 && kept[1]!.score >= kept[0]!.score * AMBIGUITY_RATIO;
  return {
    candidates: kept,
    ambiguous,
    reason: kept.length ? null : "no recent topic shares a term with this message",
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A date the reader can place: "today", "yesterday", or the day and time it happened. */
export function whenLabel(ts: number, now: number, lang: "zh" | "en"): string {
  const days = Math.round((startOfLocalDay(now) - startOfLocalDay(ts)) / 86_400_000);
  const at = new Date(ts);
  const time = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  if (lang === "zh") {
    if (days === 0) return `今天 ${time}`;
    if (days === 1) return `昨天 ${time}`;
    if (days === 2) return `前天 ${time}`;
    return `${at.getMonth() + 1}月${at.getDate()}日 ${time}`;
  }
  if (days === 0) return `today ${time}`;
  if (days === 1) return `yesterday ${time}`;
  if (days === 2) return `the day before yesterday ${time}`;
  return `${MONTHS[at.getMonth()]} ${at.getDate()}, ${time}`;
}

export interface RecallOptions {
  now?: number;
  lang: "zh" | "en";
  /** False when the snapshot no longer describes the record; the answer then says so. */
  verified?: boolean;
}

/**
 * The L0 answer: what we concluded, what is done, what is not, and where each sentence came from.
 *
 * Copy, not paraphrase. Numbers, negations and sample names are carried through exactly, because the
 * one thing a recollection must never do is round a result.
 */
export function recallAnswer(topic: RecentTopic, options: RecallOptions): string {
  const now = options.now ?? Date.now();
  const zh = options.lang === "zh";
  const when = whenLabel(topic.lastActiveAt, now, options.lang);
  const lines: string[] = [];
  /**
   * The newest statement wins, and a decision outranks a mere quotation.
   *
   * Two rules, both about not presenting an old figure as the current one. A report that labels its own
   * conclusion is a claim and may be the headline; a report quoted by its first line is not, so a later
   * correction is not buried under it. And when a person's correction is the newest statement in the
   * record, the answer says so and names what it replaced, instead of repeating the number it replaced.
   */
  const rowOf = (refs: readonly { kind: string; id: string }[]): number =>
    Math.max(0, ...refs.map((ref) => (ref.kind === "message" ? Number(ref.id) || 0 : 0)));
  // Only an assertion can be the headline. A question, a deferral or "张三说应该改用 n=44" is worth
  // citing and is not a state: as the newest finding it used to displace the figure that was actually
  // decided and answer "what did we decide" with a sentence that decided nothing. An unlabelled report
  // still counts — it carries a new result even when it does not label it.
  // A report the check found to contradict the decision is not a candidate for the headline: its own
  // words are kept, and the answer says below what it is. Otherwise "what did we decide" is answered
  // with the figure the person already replaced.
  const labelled = topic.findings.filter((finding) => finding.basis !== "line" && finding.basis !== "mention" && !finding.unconfirmed);
  // A report is what has a conclusion. A person's sentence is a decision or a question, and quoting it
  // as "the conclusion" said the person's own question was the state of the work.
  const headline = topic.findings.filter((finding) => finding.origin === "worker" && finding.basis !== "mention" && !finding.unconfirmed).at(-1);
  // The newest statement is still cited even when it cannot be the headline: the reader has to be able
  // to open it.
  const newest = topic.findings.at(-1);
  const lastDecision = topic.decisions.at(-1);
  // A decision loses only to a report that claims its own conclusion: a later one-line quotation is not a
  // finding that overturns what the person decided, and a report with no line at all settles nothing.
  // Only a report can overturn a decision, and only while the record still supports it: a person's
  // question or a report the check found to contradict the decision is not a newer state.
  const decisionIsCurrent = !!lastDecision && (!headline || rowOf(lastDecision.refs) > rowOf(headline.refs));
  const superseded = lastDecision
    ? ([...topic.findings].reverse().find((finding) => finding.basis === "conclusion" && rowOf(finding.refs) < rowOf(lastDecision.refs)) ??
      [...labelled].reverse().find((finding) => rowOf(finding.refs) < rowOf(lastDecision.refs)))
    : undefined;
  lines.push(
    zh
      ? `${when}那次：${topic.title}（#${topic.rootId}${lastDecision ? "，起始请求" : ""}）`
      : `${when}, on "${topic.title}" (#${topic.rootId}${lastDecision ? ", the initial request" : ""})`,
  );
  if (decisionIsCurrent) {
    lines.push(zh ? `已定：${lastDecision!.text}${lastDecision!.supersedes ? `（取代：${lastDecision!.supersedes}）` : ""}` : `Decided: ${lastDecision!.text}${lastDecision!.supersedes ? ` (replaces: ${lastDecision!.supersedes})` : ""}`);
    if (superseded) lines.push(zh ? `原结论（已更正）：${superseded.text}` : `Earlier conclusion (superseded): ${superseded.text}`);
  } else if (headline) {
    lines.push(zh ? `结论：${headline.text}` : `Conclusion: ${headline.text}`);
    if (lastDecision) {
      lines.push(zh ? `已定：${lastDecision.text}${lastDecision.supersedes ? `（取代：${lastDecision.supersedes}）` : ""}` : `Decided: ${lastDecision.text}${lastDecision.supersedes ? ` (replaces: ${lastDecision.supersedes})` : ""}`);
    }
  }
  // Said plainly, and never as the conclusion: an unconfirmed report keeps its own words and loses only
  // the promotion. The decision above it is the state.
  for (const finding of topic.findings.filter((entry) => entry.unconfirmed).slice(-2)) {
    const detail = finding.unconfirmed!;
    const said = detail.stated ? `（本报告写 n=${detail.stated}，已定为 n=${detail.current ?? "另一值"}）` : "";
    lines.push(zh ? `报告（未确认，与已定不符）：${finding.text}${said}` : `Report (unconfirmed, differs from the decision): ${finding.text}${said}`);
  }
  // The heading already names the conversation. Repeating that name as a finished item adds a line and
  // every figure inside the name — including one a correction has since replaced — without adding news.
  const titlePrefix = topic.title.trim().slice(0, 24);
  const completed = titlePrefix ? topic.completed.filter((entry) => !entry.startsWith(titlePrefix)) : topic.completed;
  if (completed.length) lines.push(zh ? `已完成：${completed.join("；")}` : `Done: ${completed.join("; ")}`);
  if (topic.pending.length) lines.push(zh ? `未完成：${topic.pending.join("；")}` : `Not done: ${topic.pending.join("; ")}`);
  if (topic.constraints.length) lines.push(zh ? `约束：${topic.constraints.join("；")}` : `Constraints: ${topic.constraints.join("; ")}`);
  if (topic.nextAction) lines.push(zh ? `下一步：${topic.nextAction}` : `Next: ${topic.nextAction}`);
  // What the answer used, in the order it used it: the decision first, then the headline, then the rest
  // newest-first. Collecting them in storage order and cutting at six kept the oldest and dropped the
  // correction — the one row a reader has to be able to open.
  const ordered: string[] = [];
  const add = (refs: readonly { kind: string; id: string }[]) => {
    for (const ref of refs) ordered.push(ref.kind === "message" ? `消息 #${ref.id}` : `${ref.kind} ${ref.id}`);
  };
  if (lastDecision) add(lastDecision.refs);
  if (superseded) add(superseded.refs);
  if (newest) add(newest.refs);
  for (const finding of [...topic.findings].reverse()) add(finding.refs);
  for (const decision of [...topic.decisions].reverse()) add(decision.refs);
  const refs = [...new Set(ordered)];
  if (refs.length) lines.push(zh ? `依据：${refs.slice(0, 6).join("、")}` : `Sources: ${refs.slice(0, 6).join(", ")}`);
  if (options.verified === false) {
    lines.push(zh ? `（这份记录可能落后于最新进展，重建中；以上时间点为准。）` : `(This reading may lag the latest state; it is being rebuilt. The timestamp above is what it covers.)`);
  }
  if (retentionOf(topic, now) !== "full") {
    lines.push(zh ? `（${Math.round((now - topic.lastActiveAt) / 86_400_000)} 天前的工作，只保留摘要与依据。）` : `(${Math.round((now - topic.lastActiveAt) / 86_400_000)} days old: summary and sources only.)`);
  }
  return lines.join("\n");
}

/** A short question when more than one topic could be the one meant. */
export function clarifyAnswer(candidates: readonly RecallCandidate[], lang: "zh" | "en", now = Date.now()): string {
  const top = candidates.slice(0, 3);
  const lines = [lang === "zh" ? "这可能是几件事之一，你说的是哪一件？" : "This could be one of a few things. Which one?"];
  top.forEach((candidate, index) => {
    lines.push(
      lang === "zh"
        ? `${index + 1}. ${candidate.topic.title}（#${candidate.topic.rootId}，${whenLabel(candidate.topic.lastActiveAt, now, "zh")}）`
        : `${index + 1}. ${candidate.topic.title} (#${candidate.topic.rootId}, ${whenLabel(candidate.topic.lastActiveAt, now, "en")})`,
    );
  });
  lines.push(lang === "zh" ? "回一个序号、标题里的词，或者“都跳过”。" : "Answer with a number, a word from the title, or \"skip\".");
  return lines.join("\n");
}

/** The reference an L0 answer points at, so a UI can jump to the message it restated. */
export function recallRefs(topic: RecentTopic): string[] {
  const out = new Set<string>();
  for (const finding of topic.findings) for (const ref of finding.refs) out.add(`${ref.kind}:${ref.id}`);
  for (const artifact of topic.artifacts) out.add(`${artifact.kind}:${artifact.id}`);
  return [...out];
}

/** The short-term block an L1 turn may read: the same snapshot, without the rest of memory. */
/**
 * Words that describe the *asking*, not the subject.
 *
 * Kept deliberately small: this list is about the frame of a question ("上回", "怎么说的"), not about
 * what people talk about. Anything added here stops being evidence that the subject changed.
 */
const FRAME_PHRASES = [
  "上回", "上次", "前一次", "前一回", "之前", "前面", "昨天", "前晚", "那天", "当时", "时候", "早些时候",
  "那个", "这个", "那件", "这件", "我们", "你们", "咱们", "咱俩", "讨论", "聊过", "聊到", "说过", "提到",
  "一下", "到底", "怎么", "怎么样", "什么", "为什么", "这样", "那样", "如何", "是否", "记得", "来着",
  "结论", "结果", "哪一步", "进展", "情况", "后来", "最后", "现在", "哪些", "多少",
];

/**
 * Every bigram of every frame phrase, built rather than typed out.
 *
 * `terms()` splits at script boundaries only, so "怎么样" contributes 怎么 *and* 么样. Listing the
 * phrases by hand left 么样 behind, and that one bigram was enough for a weather task to look like a
 * match for a private note.
 */
const EN_FRAME = new Set([
  "yesterday", "today", "last", "previous", "earlier", "prior", "recent", "our", "discussion", "conversation",
  "talk", "exchange", "round", "session", "chat", "said", "mentioned", "remember", "recall", "conclusion",
  "outcome", "result", "takeaway", "agree", "agreed", "settle", "settled", "yesterdays",
  // The verbs of reporting and agreeing. They are the English half of 讨论/说/定, and leaving them out
  // made "What did we conclude about X" a two-term query in which `conclude` was a subject word, so a
  // match on X alone was rejected as half a match.
  "conclude", "concluded", "concluding", "discuss", "discussed", "decide", "decided", "say", "says", "saying",
  "tell", "told", "mention", "mentions", "agreeing", "settling", "summarize", "summarise", "summarized", "summary",
  "recap", "remind", "reminded", "explain", "explained", "ask", "asked", "check", "checked", "where", "when",
  "what", "why", "how", "which", "who",
  // Function words: they carry no subject, and one of them in a query turned a single-term subject into
  // a two-term demand that no title could satisfy.
  "about", "with", "for", "and", "the", "was", "were", "have", "has", "had", "do", "does", "did", "is", "are",
  "of", "on", "in", "to", "from", "that", "this", "there", "here", "any", "some", "give", "get", "got",
  "make", "made", "again", "still", "now", "then", "just", "only", "also", "but", "not", "you", "your",
]);

const ASKING_FRAME = new Set<string>(EN_FRAME);
for (const phrase of FRAME_PHRASES) {
  ASKING_FRAME.add(phrase);
  const chars = [...phrase];
  for (let index = 0; index + 1 < chars.length; index += 1) ASKING_FRAME.add(`${chars[index]}${chars[index + 1]}`);
}

/**
 * Whether the message names anything at all, once the asking frame is removed.
 *
 * "为什么会这样？" is frame all the way down: after removing the frame phrases, a single-character
 * remainder is not a subject. "这一步有什么风险？" keeps 风险, so it does name something. The distinction
 * matters because a topic titled with the question itself — a task created from a follow-up — is that
 * question's echo, not a subject, and treating it as one made a retried follow-up ask "which one?".
 */
export function hasOwnSubject(text: string): boolean {
  let rest = text;
  for (const phrase of FRAME_PHRASES) rest = rest.split(phrase).join(" ");
  for (const word of EN_FRAME) rest = rest.replace(new RegExp(`\\b${word}\\b`, "giu"), " ");
  return /[a-z]{3,}/iu.test(rest) || /[\u3400-\u9fff]{2,}/u.test(rest);
}

/**
 * Whether a message introduces a subject the bound topic knows nothing about.
 *
 * The signal is negative and that is the point: a follow-up is a message whose content words are all
 * words the topic already carries ("why?", "what are the risks?", "then do it"). A message whose content
 * words appear nowhere in the topic has changed the subject, whatever pronoun it opens with.
 */
export function introducesNewSubject(text: string, topic: RecentTopic): boolean {
  const terms = [...matchTerms(text)].filter((term) => !ASKING_FRAME.has(term) && !/^[a-z]{2,3}$/.test(term));
  const subject = [
    topic.title,
    topic.aliases.join(" "),
    topic.objective,
    ...topic.findings.map((finding) => finding.text),
    ...topic.decisions.map((decision) => decision.text),
    ...topic.completed,
    ...topic.pending,
  ]
    .join("\n")
    .toLowerCase();
  const unmatched = terms.filter((term) => !subject.includes(term));
  // Two unmatched content words, and nothing the topic does recognise: one stray bigram is noise, two
  // are a different question.
  return terms.length >= 2 && unmatched.length >= 2 && unmatched.length === terms.length;
}

export function followupBrief(topic: RecentTopic, lang: "zh" | "en", now = Date.now()): string {
  return `${topicBrief(topic, now)}\nLANGUAGE: ${lang}\n`;
}
