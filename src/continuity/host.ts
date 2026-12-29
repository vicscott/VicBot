import type { Task } from "../types";
import { db } from '../store';
import { flag } from "../flags";
import { retrieve, type RetrievalHit } from "../knowledge/retrieve";
import { renderGapAnswer, renderRetrievalAnswer, supportsQuestion } from "./answer";
import { hasOwnSubject, introducesNewSubject } from "./recall";
import {
  conversationScope,
  ensureTopicSchema,
  ownerId,
  personalScope,
  decisionSubject,
  recentTopics,
  sampleObjects,
  recoverDecisionHistory,
  refreshTopic,
  retentionOf,
  verifyTopic,
  type RecentTopic,
} from "../recent-topic";
import { boundTopic, bindTopic, chooseAlternative, clearBinding, BINDING_TTL_MS } from "./binding";
import { grantForContext, type Grant } from "../context/scope";
import { matchTerms, type Intent } from "./intent";
import { clarifyAnswer, followupBrief, recallAnswer, recallCandidates, type RecallCandidate } from "./recall";
import { beginRequest, type Span } from "./metrics";

/**
 * The host's first decision: can this be answered from what is already here?
 *
 * This runs before anything is queued. L0 is a local answer — a recollection assembled from the
 * snapshot with its sources attached, no model, no triage, no worker, no long-term retrieval. L1 is a
 * single lightweight turn given only the short-term brief. L2 goes to retrieval. L3 is dispatched as
 * work. The order is the point: a question about yesterday must not cost a run, and a request for work
 * must not be answered with a summary.
 */

export type ContinuityDecision =
  | { path: "L0"; text: string; topic: RecentTopic; key: string; span: Span }
  | { path: "clarify"; text: string; candidates: RecallCandidate[]; key: string; span: Span }
  | { path: "L1"; topic: RecentTopic; brief: string; key: string; span: Span }
  /** A knowledge question answered from the record, with citations. No model call, no paraphrase. */
  | { path: "L2"; text: string; hits: RetrievalHit[]; key: string; span: Span }
  /**
   * The record could not be read to the end.
   *
   * A local, retryable notice: it says the search stopped, never that the record is empty, and it is not a
   * research finding — it must not become a citation, a snapshot entry or the basis of a later answer. It is
   * also not work: dispatching a paid turn because an internal deadline passed is exactly the coupling this
   * state exists to break.
   */
  | { path: "notice"; text: string; reason: string; key: string; span: Span }
  | { path: "continue"; topic: RecentTopic; key: string; span: Span }
  | { path: "none"; reason: string; span: Span };

export interface ContinuityInput {
  text: string;
  /**
   * The validated semantic decision for this message. Continuity never classifies the text itself:
   * a caller without a structured decision must not ask this module to guess one.
   */
  intent: Intent;
  /** The conversation the message was typed in, when there is one. */
  contextTaskId?: string | null;
  /** Check current device authority before an old topic can become the target of a turn. */
  canResume?: (rootId: string) => boolean;
  /** An explicit task destination cannot be redirected by a Home binding. */
  onlyRoot?: string;
  now?: number;
  /** Extra scopes this reader may see, beyond the conversation and personal ones. */
  scopes?: readonly string[];
  /** The turn's grant, needed for an L2 read: retrieval is scope-checked like every other reader. */
  grant?: Grant;
  language?: "zh" | "en";
}

/** The person this install belongs to. Stable across devices, which is what makes "Home" work. */
export { ownerId };

/**
 * The scopes a message may read, decided before any ranking.
 *
 * A conversation sees its own topics; the person sees their personal ones anywhere. Project scopes are
 * read from the topics that exist, bounded, rather than by walking every task. A notify-only device
 * gets the conversation and nothing personal: it may be told what this thread is about, not what else
 * the person is working on.
 */
export function continuityScopes(contextTaskId: string | null | undefined, actorScope: "full" | "standard" | "notify" = "full"): string[] {
  ensureTopicSchema();
  // The grant is the one place that decides this, for continuity as for every other reader.
  return grantForContext(contextTaskId ?? null, actorScope).scopes;
}

/**
 * The storage key a binding belongs to: the conversation, or Home for this person.
 *
 * Deliberately not per device. "Why did that happen?" typed on a phone refers to the answer the person
 * just read on the laptop, and a binding that only the first device can see is a binding that has to
 * be re-established by repeating the question.
 */
export function bindingKey(contextTaskId: string | null | undefined, _actorDevice = ""): string {
  if (contextTaskId) return `conv:${contextTaskId}`;
  return `home:${ownerId()}`;
}

/**
 * Re-reads a snapshot that no longer matches its record, once.
 *
 * A cheap watermark check comes first, so the common case (nothing changed) reads the table and stops.
 * If the record moved, the snapshot is rebuilt from it before anything is said — the alternative is
 * answering "C has not been rerun" about a run that finished on another device ten minutes ago.
 */
function freshen(topic: RecentTopic, span: Span): { topic: RecentTopic; verified: boolean } {
  const check = verifyTopic(topic);
  if (check.verified) return { topic, verified: true };
  span.fallback(check.reason ?? "stale");
  const { topic: rebuilt } = refreshTopic(topic.rootId, { eventId: `recall:${topic.topicId}:${topic.sourceWatermark}` });
  if (!rebuilt) return { topic, verified: false };
  const after = verifyTopic(rebuilt);
  return { topic: rebuilt, verified: after.verified };
}

/**
 * The decision itself. Writes nothing except the binding, so a caller can decide how a message is
 * recorded (the existing `personSaid`/`hostSay` path) without this module owning that.
 */
export function decideContinuity(input: ContinuityInput, actorScope: "full" | "standard" | "notify" = "full"): ContinuityDecision {
  const now = input.now ?? Date.now();
  ensureTopicSchema();
  const span = beginRequest();
  const intent = input.intent;
  const key = bindingKey(input.contextTaskId, "");
  const scopes = [...new Set([...(input.scopes ?? []), ...continuityScopes(input.contextTaskId, actorScope)])];
  span.setScopes(scopes);
  if (intent.kind === "status") return { path: "none", reason: "a status question is answered from the store", span };
  if (intent.kind === "execute" && !intent.anaphoric) {
    // A first-person instruction with a real object is work. It goes to the queue, not to a memory.
    const bound = boundTopic(key, now);
    if (!bound) return { path: "none", reason: "a request for work", span };
  }

  // The candidate pool is a bounded window over the person's recent topics,
  // and picking the twelve newest before matching meant an eighteen-day-old subject could not be found
  // at all. The read is one indexed query with a LIMIT, so this is still independent of history size.
  const normalize = (value: string) => value.trim().replace(/[\s?？!！.,，。:：;；"'“”‘’]/gu, "");
  // A question with no subject of its own can still have a topic titled after it: the last attempt to
  // answer it created a task. That topic is the question's echo, not a subject, and leaving it in the
  // pool made asking the same follow-up twice a clarifying question ("1. 为什么会这样？ 2. 为什么会这样？").
  const subject = intent.subject ?? (intent.anaphoric ? "" : input.text);
  const subjectless = !hasOwnSubject(subject);
  const personal = recentTopics({ scopes, now, limit: 500, keepImportant: true })
    .filter((topic) => !input.onlyRoot || topic.rootId === input.onlyRoot)
    .filter((topic) => !input.canResume || input.canResume(topic.rootId))
    .filter((topic) => !subjectless || normalize(topic.title) !== normalize(input.text));
  // Inside a conversation, the question is about that conversation. The personal scope makes every
  // conversation readable — which is what lets "what did we do yesterday" work from Home — but using it
  // to score candidates *here* offered another project's snapshot, so a question asked in project A was
  // answered with project B's figure, or answered with "which one?" while A was on screen. Retrieval
  // (L2) still reads the wider record; recollection stays inside the conversation it was asked in.
  const inContext = input.contextTaskId ? personal.filter((topic) => topic.rootId === input.contextTaskId) : [];
  const pool = inContext.length ? inContext : personal;
  const set = recallCandidates(subject, { topics: pool, now });
  // Two subjects named in one sentence is a question, not a choice: "标准化和数据集那两件事" cannot be
  // answered with whichever of them scored higher. Counting the candidates whose own name appears in
  // the message is what tells a genuine tie from a lucky bigram.
  const mentioned = set.candidates.filter((candidate) =>
    [candidate.topic.title, ...candidate.topic.aliases].some((name) => name.length >= 2 && input.text.includes(name)),
  );
  if (intent.question && mentioned.length >= 2) {
    return { path: "clarify", text: clarifyAnswer(mentioned, input.language ?? intent.language), candidates: mentioned, key, span };
  }
  span.setCandidates(set.candidates.length);
  // The snapshot is readable from here on: this is the read latency a person waits through before an
  // answer can be composed, and it is bounded by the query rather than by the size of the record.
  span.markRead();

  // A message that names a subject the bound topic never mentions is a change of subject, not a
  // follow-up. Without this the question after "what about the dataset" inherits the dataset brief
  // whatever it asks: the second review reproduced exactly that with a completely different subject.
  // Changing the subject requires having one: a message that is nothing but asking frame cannot have
  // introduced a new subject, whatever bigrams its characters produced.
  const switched = (topic: RecentTopic) => hasOwnSubject(subject) && introducesNewSubject(subject, topic);

  const shares = (hit: RetrievalHit, terms: ReadonlySet<string>): boolean => {
    const body = `${hit.title} ${hit.snippet}`.toLowerCase();
    for (const term of terms) if (body.includes(term)) return true;
    return false;
  };

  /** An explicit instruction to go and look, as opposed to asking what the record already holds. */
  /** What the person is told when the sweep was cut short. Short, honest, and explicitly retryable. */
  const incompleteNotice = (language: "zh" | "en"): string =>
    language === "zh"
      ? "这次检索没读完（时间预算用尽），所以我不会说「记录里没有」。再问一次，或让我继续查，都可以。"
      : "This search did not finish (its time budget ran out), so I will not claim the record has nothing. Ask again, or let me keep looking.";
  // Set when the last read of the record stopped early. An empty result then says nothing about the record,
  // and every caller that would otherwise say "nothing matched" has to say which of the two it means.
  let readIncomplete = false;
  // The one L2 attempt, in one place: both the no-candidate path and a change of subject reach it.
  const readTheRecord = (options: { ownWords?: ReadonlySet<string> } = {}): ContinuityDecision | null => {
    const allowed = flag("continuity.retrieval") && flag("retrieval.unified") && !!input.grant;
    if (!allowed) return null;
    const language = input.language ?? intent.language;
    // What the question is asking for decides which record to read. Asking what a decision started at, or how
    // many times it changed, was answered from the "current" sweep — the one that drops superseded rows and
    // retired notes — so the earlier figures the person asked for were filtered out before anything was read,
    // and the answer said the record could not establish them. The history sweep keeps them and labels them.
    const historyQuestion = intent.period === "history" || intent.period === "initial";
    const found = retrieve(input.text, historyQuestion ? "history" : "current", input.grant!, { limit: 5 });
    // A device excluded from the topic must not recover its transcript through the L2 fallback.
    if (input.canResume) found.hits = found.hits.filter(hit => {
      if (hit.kind !== 'message') return true;
      const row = db().threadRow(Number(hit.ref));
      return !!row && (!row.taskId || input.canResume!(row.taskId));
    });
    readIncomplete = found.incomplete;
    // A source the time gate never reached is not evidence: it may hold the correction this answer
    // would otherwise contradict. No L2 answer is built from that read; the person gets a retryable
    // notice, which the caller answers locally rather than dispatching work.
    if (found.unfinished.length) {
      // "继续查一下…" is filed as a recall question, but what the person asked for is a search. Handing them a
      // notice for it would turn an instruction to go and look into something they have to ask twice, so it
      // goes on to the execution path exactly as it did before a budget existed. Only the starved case is
      // touched: with a budget left over, this message is answered from the record as it always was.
      if (intent.external) return null;
      return { path: "notice", text: incompleteNotice(language), reason: "retrieval-incomplete", key, span };
    }
    // A source that failed (the graph, for example) is a gap, not a zero. With a usable flat hit the
    // answer is delivered and the gap is stated; with no hit at all the honest result is still a
    // retryable notice, because the unread surface may be the only place the answer exists.
    if (found.incomplete && !found.hits.length) {
      if (intent.external) return null;
      return { path: "notice", text: incompleteNotice(language), reason: "retrieval-incomplete", key, span };
    }
    // A change of subject asks the record about something else, so the record has to have heard of it.
    // Which words count is the caller's decision: a word the *old* subject also uses proves nothing.
    if (options.ownWords) found.hits = found.hits.filter((hit) => shares(hit, options.ownWords!));
    // The distinctive words of a question can still be the generic part ("样本量", "进展"): a hit
    // about another analysis that answers the same kind of question shares them and would be read as
    // this question's record. When the person named a subject, the hit has to carry that name.
    const named = (intent.subject ?? "").replace(/\s+/gu, "").toLowerCase();
    if (named && !intent.anaphoric) {
      found.hits = found.hits.filter((hit) => `${hit.title} ${hit.snippet}`.replace(/\s+/gu, "").toLowerCase().includes(named));
    }
    if (!found.hits.length) return null;
    // A hit can be a mention of the project rather than an answer to the question: a note about
    // something else whose subject is the project's title scores on the name and sits at the top.
    // Answering "how many" with a sentence that carries no number is a wrong answer, not a partial
    // one, so the record answers only from the hits that can carry the question — and when none can,
    // it says so and still names what it found.
    const supported = found.hits.filter((hit) => supportsQuestion(hit, { quantity: intent.quantity, history: historyQuestion }));
    // A history answer is read the way the chain happened: the person's own words, oldest first, with a
    // summary of the work behind them. A completion report repeats the conversation's opening sentence —
    // old figures included — so it must not be the first line of the answer to "what did it start at".
    const inHistoryOrder = (hits: RetrievalHit[]): RetrievalHit[] =>
      [...hits].sort((a, b) =>
        Number(a.kind === "message" && a.evidence?.origin === "host") - Number(b.kind === "message" && b.evidence?.origin === "host") ||
        a.at - b.at || a.id.localeCompare(b.id));
    if (!supported.length) {
      return { path: "L2", text: renderGapAnswer(found.hits, language, intent.quantity ?? null, found.sourceReports), hits: found.hits, key, span };
    }
    return { path: "L2", text: renderRetrievalAnswer(historyQuestion ? inHistoryOrder(supported) : supported, language, found.sourceReports), hits: supported, key, span };
  };

  const binding = boundTopic(key, now);
  const boundCandidate = binding ? set.candidates.find((candidate) => candidate.topic.topicId === binding.topicId) ?? null : null;
  const top = set.candidates[0] ?? null;
  // The bound topic as the pool holds it, whether or not this message matched it. A follow-up has no
  // subject of its own ("为什么会这样？"), so it scores nothing and a couple of coincidental bigrams in
  // an unrelated topic used to be the only candidates — and the question went to the router. Naming a
  // subject is the test, not scoring one, because "the message reproduces a topic's own name" is the
  // one signal a paraphrase cannot fake.
  const boundEntry = binding ? pool.find((entry) => entry.topicId === binding.topicId) ?? null : null;
  const names = (subject: string): boolean =>
    subject.length >= 2 && input.text.includes(subject) && normalize(subject) !== normalize(input.text);
  const named = pool.filter((topic) => [topic.title, ...topic.aliases].some(names));
  const boundIsSubject = Boolean(boundEntry) && named.length === 0;
  // The binding wins when it is still a plausible reading of the message — a pronoun, a follow-up, a
  // "then do it". It does not win when the message names something else far more clearly: a bound topic
  // that merely brushed one word must not outrank the topic the person actually asked about.
  const boundClose = Boolean(boundCandidate && top && boundCandidate.score >= top.score * 0.8);

  // A moved or expired topic can outlive its visibility in the binding cache.
  // Only a binding present in this reader's pool can take precedence over retrieval.
  /**
   * A pure question about "the" sample size in a conversation that states two of them.
   *
   * It cannot be answered, and it must not be handed to a model to guess: the record is asked, locally,
   * which analysis is meant. A request for work is untouched — it is answered by being dispatched, not by a
   * clarification — and a question that names its analysis is answered from that analysis's own record.
   */
  const clarifyWhichAnalysis = (topic: RecentTopic | null | undefined): ContinuityDecision | null => {
    if (!topic || sampleObjects(topic).length < 2) return null;
    // Only a question about the sample size. An unrelated question in the same conversation is not a
    // clarification; it is whatever it is.
    if (intent.quantity !== "sample") return null;
    if (!(intent.question || intent.kind === "recall" || intent.kind === "followup")) return null;
    bindTopic(key, topic.topicId, topic.revision, [], BINDING_TTL_MS, now);
    return {
      path: "L0",
      text: recallAnswer(topic, { now, lang: input.language ?? intent.language, question: input.text, intent, verified: verifyTopic(topic).verified }),
      topic,
      key,
      span,
    };
  };

  if (!set.candidates.length && !boundEntry && !binding?.alternatives.length) {
    // Nothing recent matches. Before handing the message to the router, ask the record itself: a
    // question about the past with no recent round is exactly what the unified retrieval is for, and
    // an answer built from pages and messages carries the identifiers a reader can open. Both flags
    // are checked, so turning either one off returns the old behaviour rather than a half-feature.
    // Nothing scored, but the conversation itself may still hold two analyses and this may be the question
    // that cannot be answered. It is asked here, locally, before the record is tried.
    const near = input.contextTaskId ? pool.find((entry) => entry.rootId === input.contextTaskId) : undefined;
    const clarify = clarifyWhichAnalysis(near);
    if (clarify) return clarify;
    if (intent.kind === "recall" || intent.kind === "followup") {
      const read = readTheRecord();
      if (read) return read;
    }
    return {
      path: "none",
      reason: readIncomplete
        ? "the record was searched but the sweep stopped before every source was read"
        : set.reason ?? "nothing recent matches",
      span,
    };
  }
  // A chat message with no time reference and no recall word is not a recollection, however many
  // words it happens to share with a title. Answering it from memory would take a message meant for
  // the router and quietly give it a summary instead.
  if (intent.kind === "chat" && !binding) {
    return { path: "none", reason: "no recall framing", span };
  }

  // A message with no topic words but a live binding is about the thing just shown — but only if it
  // refers back. A brand-new instruction ("rename these files") is not a follow-up, and attaching it to
  // the last topic is how a binding becomes a trap.
  // Before any bound or scored topic composes an answer, ask whether this is the question that cannot be
  // answered at all. Both the bound topic and the best candidate are offered, because a bare "现在的样本量
  // 是多少" may match neither by name and still be about the conversation it was typed in.
  // The conversation the message was typed in is the third candidate: a bare "现在的样本量是多少" may match
  // no topic by name and still be about the conversation in front of the person.
  const here = input.contextTaskId ? pool.find((entry) => entry.rootId === input.contextTaskId) : undefined;
  const clarifyNow = clarifyWhichAnalysis(binding ? pool.find((entry) => entry.topicId === binding.topicId) : null) ??
    clarifyWhichAnalysis(top?.topic) ?? clarifyWhichAnalysis(here);
  if (clarifyNow) return clarifyNow;
  const refersBack = intent.anaphoric || intent.question || intent.kind === "recall" || intent.kind === "followup" || intent.kind === "execute";
  if (binding && !set.candidates.length && refersBack) {
    const topic = pool.find((entry) => entry.topicId === binding.topicId);
    // A change of subject among questions is answered from the record; a request for work is not a
    // question, and reading a record instead of dispatching it is how "照这个方案重跑一遍" came back
    // as a quotation of somebody's earlier message.
    if (topic && intent.kind !== "execute" && switched(topic)) {
      const read = readTheRecord();
      if (read) return read;
      // The subject changed and the record has nothing on the new one. The bound topic is then the
      // wrong answer, and saying it anyway is a binding that answers a question it was never about:
      // the message goes to the router instead. A gap is the honest result here, not a recollection.
      return { path: "none", reason: "the message changed the subject and the record has nothing on it", span };
    }
    if (topic) {
      const fresh = freshen(topic, span);
      span.setSnapshot(`${fresh.topic.topicId}@${fresh.topic.revision}`);
      if (intent.kind === "execute") {
        // "好，重跑 C" carries no topic words and is still not a question: it is the work that was
        // just described, and answering it with the description is the failure this level exists to
        // prevent.
        bindTopic(key, fresh.topic.topicId, fresh.topic.revision, [], BINDING_TTL_MS, now);
        return { path: "continue", topic: fresh.topic, key, span };
      }
      if (intent.question) {
        return { path: "L1", topic: fresh.topic, brief: followupBrief(fresh.topic, input.language ?? intent.language, now), key, span };
      }
      return { path: "L0", text: recallAnswer(fresh.verified ? recoverDecisionHistory(fresh.topic, input.text, input.grant, now, {subject:intent.subject, history:intent.period === "history", initial:intent.period === "initial", decision:intent.quantity === "sample" ? "sample" : undefined}) : fresh.topic, { now, lang: input.language ?? intent.language, question: input.text, intent, verified: fresh.verified }), topic: fresh.topic, key, span };
    }
  }

  // A question with options outstanding stays a question until it is answered. Silently taking the
  // first option because the person typed something else is the one thing a clarification must not do.
  if (binding && binding.alternatives.length && !intent.action) {
    const offered = set.candidates.filter((candidate) => binding.alternatives.includes(candidate.topic.topicId));
    if (offered.length >= 2) {
      bindTopic(key, offered[0]!.topic.topicId, offered[0]!.topic.revision, offered.map((candidate) => candidate.topic.topicId), BINDING_TTL_MS, now);
      return { path: "clarify", text: clarifyAnswer(offered, input.language ?? intent.language, now), candidates: offered, key, span };
    }
  }
  if (set.ambiguous && !boundClose) {
    const top = set.candidates.slice(0, 3);
    bindTopic(key, top[0]!.topic.topicId, top[0]!.topic.revision, top.map((candidate) => candidate.topic.topicId), BINDING_TTL_MS, now);
    return { path: "clarify", text: clarifyAnswer(top, input.language ?? intent.language, now), candidates: top, key, span };
  }

  const chosen = boundIsSubject ? { topic: boundEntry!, score: boundCandidate?.score ?? 0, reasons: boundCandidate?.reasons ?? [] } : top ?? boundCandidate;
  if (!chosen) return { path: "none", reason: "nothing in this message names a topic", span };
  const fresh = freshen(chosen.topic, span);
  span.setSnapshot(`${fresh.topic.topicId}@${fresh.topic.revision}`);

  if (intent.kind === "execute") {
    // "Then rerun C" is work on the thing just shown: it continues that conversation rather than
    // starting a new one, and it is still work — it is never answered with a summary.
    bindTopic(key, fresh.topic.topicId, fresh.topic.revision, [], BINDING_TTL_MS, now);
    return { path: "continue", topic: fresh.topic, key, span };
  }
  // A recollection has to be about the thing asked. When the message names something this topic never
  // decided — a data source its opening request mentioned once, another cohort, another subject — the
  // snapshot is the wrong answer however well it scored. The record gets the question instead, and when
  // it has nothing that even mentions it, the honest result is a gap rather than a switch of subject.
  if ((intent.kind === "recall" || intent.kind === "followup" || intent.question) && switched(fresh.topic)) {
    // The words this message shares with the old subject cannot be evidence that the new one is being
    // discussed — they are precisely what made the binding answer the wrong question: an opening
    // request that says "按 2024 随访表复核" is enough to make 随访表 look like the same topic, so a hit
    // containing 随访表 proves nothing. Only the words the old subject does *not* use count as evidence.
    const shared = new Set([...matchTerms(`${fresh.topic.title} ${fresh.topic.aliases.join(" ")}`)]);
    const distinctive = new Set([...matchTerms(input.text)].filter((term) => term.length >= 2 && !shared.has(term)));
    const read = distinctive.size ? readTheRecord({ ownWords: distinctive }) : null;
    if (read) return read;
    return {
      path: "none",
      reason: readIncomplete
        ? "the record was searched but the sweep stopped before every source was read"
        : "the message is about something this conversation never settled",
      span,
    };
  }
  if (intent.kind === "recall") {
    bindTopic(key, fresh.topic.topicId, fresh.topic.revision, [], BINDING_TTL_MS, now);
    return { path: "L0", text: recallAnswer(fresh.verified ? recoverDecisionHistory(fresh.topic, input.text, input.grant, now, {subject:intent.subject, history:intent.period === "history", initial:intent.period === "initial", decision:intent.quantity === "sample" ? "sample" : undefined}) : fresh.topic, { now, lang: input.language ?? intent.language, question: input.text, intent, verified: fresh.verified }), topic: fresh.topic, key, span };
  }
  if (intent.kind === "followup" || (intent.question && (boundClose || boundIsSubject))) {
    bindTopic(key, fresh.topic.topicId, fresh.topic.revision, [], BINDING_TTL_MS, now);
    return { path: "L1", topic: fresh.topic, brief: followupBrief(fresh.topic, input.language ?? intent.language, now), key, span };
  }
  return { path: "none", reason: "no continuity path applies", span };
}

/** Ends a binding explicitly: a new topic, a fresh conversation, or the person moving on. */
export function forgetBinding(contextTaskId: string | null | undefined): void {
  clearBinding(bindingKey(contextTaskId));
}

/**
 * Reads an answer to a clarification, when one is outstanding.
 *
 * The binding stores which topics were offered, so only those three can be chosen. A number, a word
 * from the title, or "skip" is a choice; anything else is a new message that gets its own decision.
 */
export function resolveClarification(
  selection: import("./binding").Alternative,
  contextTaskId: string | null | undefined,
  actorScope: "full" | "standard" | "notify" = "full",
  now = Date.now(),
): { topic: RecentTopic; skipped: boolean } | null {
  const key = bindingKey(contextTaskId, "");
  const binding = boundTopic(key, now);
  if (!binding || !binding.alternatives.length) return null;
  const pool = recentTopics({ scopes: continuityScopes(contextTaskId, actorScope), now, limit: 500, keepImportant: true });
  const offered = pool.filter((topic) => binding.alternatives.includes(topic.topicId));
  const choice = chooseAlternative(binding, selection);
  if (choice.skipped) {
    clearBinding(key);
    return null;
  }
  const topic = choice.topicId ? offered.find((item) => item.topicId === choice.topicId) : null;
  if (!topic) return null;
  bindTopic(key, topic.topicId, topic.revision, [], BINDING_TTL_MS, now);
  return { topic, skipped: false };
}

/**
 * The language of a recollection.
 *
 * A person answers "which of these?" with "2", and the message's own language detector then reads a
 * number: the recollection of a Chinese conversation came back in English. The record knows what
 * language the work is in, so the record decides, and the message only decides when the record cannot.
 */
export function topicLanguage(topic: RecentTopic, fallback: "zh" | "en"): "zh" | "en" {
  const written = [topic.title, ...topic.decisions.map((decision) => decision.text)];
  if (written.some((text) => /[\u3400-\u9fff]/u.test(text))) return "zh";
  return fallback;
}

/** Text for a topic the person chose or that a card pointed at. */
export function recallForTopic(topic: RecentTopic, lang: "zh" | "en", now = Date.now()): string {
  const span = beginRequest();
  const fresh = freshen(topic, span);
  span.setSnapshot(`${fresh.topic.topicId}@${fresh.topic.revision}`);
  span.setPath("L0");
  span.markAnswer();
  span.finish("ok");
  return recallAnswer(fresh.topic, { now, lang: topicLanguage(fresh.topic, lang), verified: fresh.verified });
}

/** Visible for the UI: the topics a conversation can be resumed from, newest first. */
export function resumableTopics(contextTaskId: string, actorScope: "full" | "standard" | "notify" = "full", now = Date.now()): RecentTopic[] {
  return recentTopics({ scopes: continuityScopes(contextTaskId, actorScope), now, limit: 6, keepImportant: true })
    .filter((topic) => retentionOf(topic, now) !== "expired")
    .map((topic) => topic);
}

/** Task ids a topic refers to, for the "open it" control. */
export function topicTasks(topic: RecentTopic): string[] {
  const ids = new Set<string>();
  for (const finding of topic.findings) for (const ref of finding.refs) if (ref.kind === "task") ids.add(ref.id);
  for (const artifact of topic.artifacts) ids.add(artifact.id);
  ids.add(topic.rootId);
  return [...ids];
}

// Kept for callers that hold a Task rather than an id.
export function contextOf(task: Task | null): string | null {
  return task ? task.rootId : null;
}

export type { RecentTopic };
