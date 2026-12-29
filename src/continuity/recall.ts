import { matchTerms, startOfLocalDay } from "./intent";
import {
  currentDecisions,
  decisionSubject,
  pendingSampleChanges,
  retentionOf,
  sampleDecisionOwner,
  sampleObjects,
  sampleSubject,
  topicBrief,
  type RecentTopic,
} from "../recent-topic";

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
  const query = terms(text);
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
  question?: string;
  intent?: import("./intent").Intent;
  hint?: import("../recent-topic").TopicQuestionHint;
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
  // Message order traces replacements. A report cannot override a decision.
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
  const subject = options.hint?.decision ?? options.intent?.quantity;
  const active = currentDecisions(topic.decisions);
  // A conversation can state the sample size of two analyses. Then "the" figure does not exist: an
  // answer has to name the one that was asked for, and say that an unnamed correction was not counted.
  const objects = sampleObjects(topic);
  const asked = options.hint?.subject ?? options.intent?.subject ?? null;
  const pending = pendingSampleChanges(topic);
  // Two analyses in one conversation cannot be answered with "the" figure. One analysis still can, when the
  // question names it and there is no decision to report — otherwise a conversation whose only statement is
  // the record answered with whatever a report happened to conclude.
  // One analysis, and nothing decided: the record's own statement is the answer. A decision that exists at all
  // belongs to that analysis when it is the only one, so the ordinary path handles it.
  const namedWithoutDecision = asked !== null && objects.includes(asked) && active.length === 0;
  // A pending correction is its own reason to answer from the record: with a real gap the old value must not be
  // presented as the latest, even when only one analysis is named.
  if (objects.length >= 2 || namedWithoutDecision || pending.length > 0) {
    return multiObjectSampleAnswer(topic, options, { objects, asked, pending, when, zh });
  }
  // Only a decision about the analysis asked about can answer the question. With one analysis in the
  // conversation an unnamed decision is still its own (there is nothing else it could be about).
  const aboutAsked = (decision: { text: string }): boolean =>
    !asked || sampleSubject(decision.text) === asked || (objects.length <= 1 && !sampleSubject(decision.text));
  const lastDecision = subject ? active.filter((d) => decisionSubject(d.text) === subject && aboutAsked(d)).at(-1) : active.filter(aboutAsked).at(-1);
  const headline = topic.findings.filter((finding) => finding.origin === "worker" && finding.basis !== "mention" && !finding.unconfirmed &&
    (!subject || !lastDecision || decisionSubject(finding.text) === subject)).at(-1);
  const history: { text: string; refs: { kind: string; id: string }[] }[] = [];
  const showHistory = options.hint?.history || options.intent?.period === "history";
  if (lastDecision && (showHistory || options.hint?.initial || options.intent?.period === "initial")) {
    let cursor = lastDecision;
    while (cursor.supersedes && cursor.supersededRefs?.length) {
      const previous = { text: cursor.supersedes, refs: cursor.supersededRefs };
      if (!rowOf(previous.refs) || rowOf(previous.refs) >= rowOf(cursor.refs)) break;
      history.push(previous);
      const prior = topic.decisions.find((d) => rowOf(d.refs) === rowOf(previous.refs) && d.text === previous.text);
      if (!prior) break;
      cursor = prior;
    }
  }
  const figureIn = (text: string): string[] => [...text.matchAll(/(?:\bn\s*=|共纳入|共入组|共招募)\s*(\d{1,7})/giu)].map(match => match[1]!);
  const printed = headline ? figureIn(headline.text) : [];
  const decided = lastDecision ? figureIn(lastDecision.text) : [];
  const reporting = lastDecision && headline && rowOf(headline.refs) > rowOf(lastDecision.refs) &&
    decided.length && printed.length && printed.every(value => !decided.includes(value)) ? headline : null;
  // Never label an unrelated progress update as the conclusion a correction replaced.
  const superseded = lastDecision?.supersedes
    ? lastDecision.supersededRefs?.length
      ? { text: lastDecision.supersedes, refs: lastDecision.supersededRefs }
      : [...topic.decisions, ...labelled].reverse().find((entry) =>
          entry.text === lastDecision.supersedes && rowOf(entry.refs) < rowOf(lastDecision.refs))
    : undefined;
  lines.push(
    zh
      ? `${when}那次：${topic.title}（#${topic.rootId}${lastDecision ? "，起始请求" : ""}）`
      : `${when}, on "${topic.title}" (#${topic.rootId}${lastDecision ? ", the initial request" : ""})`,
  );
  if (subject && !lastDecision && !headline && topic.decisions.length) {
    lines.push(zh ? "这次读取的记录不足以确认该事项的决定。" : "The available records do not establish a decision on this subject.");
    return lines.join("\n");
  }
  const earliest = history.at(-1);
  if (showHistory && lastDecision) {
    lines.push(history.length
      ? (zh ? `可追溯到 ${history.length} 次更正，以下按时间排列。` : `${history.length} linked changes, oldest first.`)
      : (zh ? "现有记录无法确认更正次数。" : "The record does not establish how many changes occurred."));
    for (const old of history.slice().reverse()) {
      lines.push(`${zh ? "历史（已更正）" : "Superseded"} #${rowOf(old.refs)}: ${old.text}`);
    }
  } else if (earliest) {
    const explicit = /^(?:决定|已定)[：:]/u.test(earliest.text);
    lines.push(zh ? (explicit ? "最初决定：" : "无法确认最初决定。可追溯的最早记录：") + earliest.text
      : "Earliest linked record: " + earliest.text);
  }
  if (lastDecision) {
    lines.push(zh ? `已定：${lastDecision.text}${!showHistory && lastDecision.supersedes ? `（取代：${lastDecision.supersedes}）` : ""}` : `Decided: ${lastDecision.text}${!showHistory && lastDecision.supersedes ? ` (replaces: ${lastDecision.supersedes})` : ""}`);
    if (superseded && !showHistory) lines.push(zh ? `原结论（已更正）：${superseded.text}` : `Earlier conclusion (superseded): ${superseded.text}`);
    // Above the decision is the state; below it is what a run said. Naming the disagreement is the point:
    // silently keeping the wrong figure, or silently correcting it, both hide a conflict the person has to
    // be able to see.
    if (reporting) {
      lines.push(
        zh
          ? `报告（与已定不一致）：${reporting.text}（本报告写 n=${printed.join("/")}，已定为 n=${decided.join("/") || "另一值"}）`
          : `Report (differs from the decision): ${reporting.text} (this report says n=${printed.join("/")}, decided n=${decided.join("/") || "another value"})`,
      );
    }
  } else if (headline) {
    lines.push(zh ? `结论：${headline.text}` : `Conclusion: ${headline.text}`);
  }
  // Said plainly, and never as the conclusion: an unconfirmed report keeps its own words and loses only
  // the promotion. The decision above it is the state.
  const warnings = topic.findings.filter((entry) => entry.unconfirmed &&
    (!subject || decisionSubject(entry.text) === subject)).slice(-2);
  for (const finding of warnings) {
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
  // What the answer rests on, in the order it uses it: the decision first, then what it replaced, then
  // the earliest linked record. A question the person asked is not evidence of anything, a model's
  // suggestion is a proposal rather than a finding, and a report that disagrees with the decision is
  // exactly what the answer does *not* rest on — so none of them is listed here. The disagreement line
  // above quotes that report's own words, and quoting is not the same claim as supporting.
  const ordered: string[] = [];
  const add = (refs: readonly { kind: string; id: string }[]) => {
    for (const ref of refs) ordered.push(ref.kind === "message" ? `消息 #${ref.id}` : `${ref.kind} ${ref.id}`);
  };
  // A report is citable when it says nothing about this decision's figure: the acknowledgement a run
  // produced is part of the record, and a reader may want to open it. What is not citable is a question
  // (not evidence of anything), a model's suggestion (a proposal, not a finding), and a report that
  // carries a different figure for the same decision — the answer does not rest on that one, and the
  // disagreement line above quotes its own words. Quoting is not supporting.
  const contradicts = (text: string): boolean => {
    if (!lastDecision) return false;
    const values = figureIn(text);
    const hold = figureIn(lastDecision.text);
    return values.length > 0 && values.every((value) => !hold.includes(value));
  };
  // A plain statement of the sample size is a *record of what was said*, not a ground the answer rests
  // on: the decision chain already names it through "replaces"/"earliest", and an unrelated one from the
  // same conversation would be cited against a question it does not address. The multi-object answer cites
  // the statements it actually quotes.
  const carriedStatement = (finding: { text: string; origin: string }): boolean =>
    finding.origin === "person" && decisionSubject(finding.text) === "sample";
  // A finding whose row is already a decision is cited by the decision line; listing it twice says one
  // statement is two sources.
  // Rows a decision already names — its own, and the one it replaced — are cited by that decision line.
  const decidedRows = new Set(topic.decisions.flatMap((decision) =>
    [...decision.refs, ...(decision.supersededRefs ?? [])].filter((ref) => ref.kind === "message").map((ref) => ref.id)));
  // A person's remark that says nothing about this quantity is not a source for it: a note about charts being
  // checked was being cited as evidence for a sample size. Reports stay citable (an acknowledgement is part of
  // the record), and anything that mentions the quantity or carries a figure stays citable.
  const offSubject = (finding: { text: string; origin: string }): boolean =>
    finding.origin === "person" && !/\bn\s*=\s*\d|样本量|例数|受试者|入组/iu.test(finding.text);
  const citable = topic.findings.filter((finding) => finding.basis !== "mention" && !finding.unconfirmed &&
    !contradicts(finding.text) && !carriedStatement(finding) && !offSubject(finding) &&
    !finding.refs.some((ref) => ref.kind === "message" && decidedRows.has(ref.id)));
  if (lastDecision) add(lastDecision.refs);
  if (superseded) add(superseded.refs);
  if (earliest) add(earliest.refs);
  if (showHistory) for (const old of history) add(old.refs);
  for (const finding of citable) add(finding.refs);
  if (!lastDecision && headline) add(headline.refs);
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

/**
 * The answer when one conversation states the sample size of two analyses.
 *
 * There is no "the" figure to give, so this does not give one. It hands back the record of the analysis
 * that was asked for, keeps an unnamed correction out of every decided line, and asks which one was meant
 * when the question did not say. Nothing here guesses, and nothing retires the other analysis.
 */
function multiObjectSampleAnswer(
  topic: RecentTopic,
  options: RecallOptions,
  context: { objects: string[]; asked: string | null; pending: { text: string; refs: { kind: string; id: string; version?: string }[] }[]; when: string; zh: boolean },
): string {
  const { objects, asked, pending, when, zh } = context;
  type Ref = { kind: string; id: string; version?: string };
  type Entry = {
    text: string;
    refs: Ref[];
    decided: boolean;
    at: number;
    superseded?: Ref[];
    supersedes?: string;
    current: boolean;
  };
  const at = (refs: readonly Ref[]): number => Math.max(0, ...refs.filter((ref) => ref.kind === "message").map((ref) => Number(ref.id) || 0));
  const refOf = (entry: Entry | undefined): string | null => {
    const id = entry?.refs.find((ref) => ref.kind === "message")?.id;
    return id ? `消息 #${id}` : null;
  };
  const currentIds = new Set(
    currentDecisions(topic.decisions).flatMap((decision) => decision.refs.filter((ref) => ref.kind === "message").map((ref) => ref.id)),
  );
  const entries: Entry[] = [
    ...topic.decisions.map((decision) => ({
      text: decision.text,
      refs: decision.refs as Ref[],
      decided: true,
      at: at(decision.refs as Ref[]),
      superseded: decision.supersededRefs as Ref[] | undefined,
      supersedes: decision.supersedes,
      current: decision.refs.some((ref) => ref.kind === "message" && currentIds.has(ref.id)),
    })),
    ...topic.findings
      .filter((finding) => finding.origin === "person" && finding.basis === "person")
      .map((finding) => ({ text: finding.text, refs: finding.refs as Ref[], decided: false, at: at(finding.refs as Ref[]), current: false })),
  ];
  const byRow = new Map<number, Entry>();
  for (const entry of entries) {
    const id = Number(entry.refs.find((ref) => ref.kind === "message")?.id ?? 0);
    if (id) byRow.set(id, entry);
  }
  /**
   * Which analysis an entry belongs to, followed by message identity.
   *
   * A correction that names no analysis inherits its object from the statement it replaced — and that
   * statement may itself be a correction that names none ("44 → 46 → 48" is two such hops). Reading only
   * the first hop left the newest correction ownerless while the one before it kept the object, which is
   * how the *replaced* 46 was shown as the current figure of 甲 while 48 was the decision of record.
   * The walk is bounded, refuses cycles, and returns null when the chain leaves the snapshot: a gap said
   * out loud, never a guess.
   */
  // One implementation, shared with the snapshot: follow `supersededRefs` and the replaced text by identity.
  const ownerOf = (entry: Entry): string | null =>
    sampleDecisionOwner(topic, {
      text: entry.text,
      supersedes: entry.supersedes,
      refs: entry.refs as never,
      supersededRefs: entry.superseded as never,
    });
  const owned = entries
    .map((entry) => ({ entry, object: ownerOf(entry) }))
    .filter((item): item is { entry: Entry; object: string } => item.object !== null);
  /**
   * The figure to show for one analysis: the current decision first, then an older decision, then a
   * statement. A replaced decision is never presented as the value of an analysis that has a newer one.
   */
  const rankOf = (entry: Entry): number => (entry.decided ? (entry.current ? 2 : 1) : 0);
  const newest = (object: string): Entry | undefined =>
    owned
      .filter((item) => item.object === object)
      .map((item) => item.entry)
      .sort((left, right) => rankOf(left) - rankOf(right) || left.at - right.at)
      .at(-1);
  const cite = (entry: Entry | undefined): string => {
    const id = refOf(entry);
    return id ? `（${id}）` : "";
  };
  const used: Ref[] = [];
  const number = (count: number): string => (["零", "一", "两", "三", "四", "五", "六", "七", "八", "九", "十"][count] ?? String(count));
  const lines: string[] = [
    zh ? `${when}那次：${topic.title}（#${topic.rootId}）` : `${when}, on "${topic.title}" (#${topic.rootId})`,
  ];
  if (asked) {
    const own = newest(asked);
    if (own) {
      // A decision is the state; a plain statement is quoted as the record. Both carry their own row.
      lines.push(
        own.decided
          ? zh ? `已定：${own.text}${cite(own)}` : `Decided: ${own.text} ${cite(own)}`
          : zh ? `记录里「${asked}」是：${own.text}${cite(own)}` : `The record for "${asked}": ${own.text} ${cite(own)}`,
      );
      used.push(...own.refs);
    } else {
      lines.push(
        zh
          ? `这份记录里没有「${asked}」的样本量。请说明是哪一项分析，或直接告诉我数字。`
          : `This record states no sample size for "${asked}". Say which analysis you mean, or give me the figure.`,
      );
    }
  } else {
    // Every analysis it actually holds, each with its own figure and its own row. Never a fixed "two".
    lines.push(zh ? `这份记录里有${number(objects.length)}项分析：` : `This record states the sample size of ${objects.length} analyses:`);
    for (const object of objects) {
      const own = newest(object);
      lines.push(`- ${object}：${own ? `${own.text}${cite(own)}` : zh ? "（没有可引用的记录）" : "(no record to cite)"}`);
      if (own) used.push(...own.refs);
    }
    lines.push(zh ? "你要哪一项？" : "Which one do you mean?");
  }
  // The unnamed correction keeps its own words and its own status, on separate lines: the words are evidence
  // of what was said, the status is evidence of what it is not.
  for (const item of pending) {
    const own = asked ? newest(asked) : undefined;
    if (own && at(item.refs) < own.at) continue;
    const id = item.refs.find((ref) => ref.kind === "message")?.id;
    lines.push(zh ? `原话：${item.text}${id ? `（消息 #${id}）` : ""}` : `Quoted: ${item.text}${id ? ` (message #${id})` : ""}`);
    lines.push(zh ? "状态：未计入已定 — 这句更正没有指明是哪一项分析。" : "Status: not counted as decided — the correction names no analysis.");
    used.push(...item.refs);
  }
  // A current decision whose correction chain leaves the snapshot cannot be attributed. It is not folded
  // into any analysis; the gap is named with its own row so the reader can open it.
  for (const entry of entries) {
    if (!entry.decided || !entry.current || ownerOf(entry) !== null) continue;
    if (asked && !entry.text.includes(asked)) continue;
    const id = refOf(entry);
    lines.push(zh ? `原话：${entry.text}${id ? `（${id}）` : ""}` : `Quoted: ${entry.text}${id ? ` (${id})` : ""}`);
    lines.push(zh ? "状态：无法归属 — 它的更正链在本快照之外，未计入任何一项分析。" : "Status: unattributable — its correction chain is outside this snapshot.");
    used.push(...entry.refs);
  }
  const refs = [...new Set(used.map((ref) => (ref.kind === "message" ? `消息 #${ref.id}` : `${ref.kind} ${ref.id}`)))];
  if (refs.length) lines.push(zh ? `依据：${refs.slice(0, 8).join("、")}` : `Sources: ${refs.slice(0, 8).join(", ")}`);
  if (options.verified === false) {
    lines.push(zh ? `（这份记录可能落后于最新进展，重建中；以上时间点为准。）` : `(This reading may lag the latest state; it is being rebuilt. The timestamp above is what it covers.)`);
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

/** These helpers accept the semantic subject only, never an unparsed question. */
export function hasOwnSubject(subject: string): boolean {
  return subject.trim().length > 0;
}

export function introducesNewSubject(text: string, topic: RecentTopic): boolean {
  const terms = [...matchTerms(text)].filter((term) => !/^[a-z]{2,3}$/.test(term));
  // Two corpora, because they answer different questions. `named` is what the topic is *called*; it
  // includes the opening request, which routinely mentions a data source, a follow-up schedule or a
  // file name that the topic never worked on. `owned` is what the topic actually *decided*, which is
  // the only part of a snapshot that can honestly say "this conversation is about that".
  const named = [topic.title, ...topic.aliases].join("\n").toLowerCase();
  // What the topic has heard about itself: its aliases, what it decided, and what the person asserted. An
  // opening "样本量定为 n=44" belongs here — it is the topic's own subject however little was decided.
  const owned = [
    topic.aliases.join(" "),
    ...topic.decisions.map((decision) => decision.text),
    ...topic.findings.filter((finding) => finding.origin === "person" && finding.basis === "person").map((finding) => finding.text),
  ].join("\n").toLowerCase();
  const unmatched = terms.filter((term) => !named.includes(term) && !owned.includes(term));
  if (terms.length < 2 || unmatched.length < 2) return false;
  // Nothing this message is about is anything the topic decided. Sharing a word with the opening
  // request is not sharing a subject: "上次那个随访表…" and an opening sentence that says "按 2024
  // 随访表复核" are two different topics, and answering the first with the second is how a binding
  // starts lying. Only applied when the topic has decisions to be measured against.
  // Only a topic that has decided something can be shown to know nothing about a message: with no
  // decisions its subject is its name, and sharing that name is enough. The rule exists to catch a message
  // that shares only the incidental words of a long opening request ("按 2024 随访表复核").
  const decided = topic.decisions.map((decision) => decision.text).join("\n").toLowerCase();
  if (decided.replace(/\s+/g, "").length > 0 && !terms.some((term) => decided.includes(term))) return true;
  // Two unmatched content words, and nothing the topic does recognise: one stray bigram is noise, two
  // are a different question.
  return unmatched.length === terms.length;
}

export function followupBrief(topic: RecentTopic, lang: "zh" | "en", now = Date.now()): string {
  return `${topicBrief(topic, now)}\nLANGUAGE: ${lang}\n`;
}
