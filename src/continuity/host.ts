import type { Task } from "../types";
import { flag } from "../flags";
import { retrieve, type RetrievalHit } from "../knowledge/retrieve";
import { renderRetrievalAnswer } from "./answer";
import { hasOwnSubject, introducesNewSubject } from "./recall";
import {
  conversationScope,
  ensureTopicSchema,
  ownerId,
  personalScope,
  recentTopics,
  refreshTopic,
  retentionOf,
  verifyTopic,
  type RecentTopic,
} from "../recent-topic";
import { boundTopic, bindTopic, chooseAlternative, clearBinding, BINDING_TTL_MS } from "./binding";
import { grantForContext, type Grant } from "../context/scope";
import { classifyIntent, type Intent } from "./intent";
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
  | { path: "continue"; topic: RecentTopic; key: string; span: Span }
  | { path: "none"; reason: string; span: Span };

export interface ContinuityInput {
  text: string;
  /** The conversation the message was typed in, when there is one. */
  contextTaskId?: string | null;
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
  const intent: Intent = classifyIntent(input.text, now);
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
  const subjectless = !hasOwnSubject(input.text);
  const personal = recentTopics({ scopes, now, limit: 500, keepImportant: true })
    .filter((topic) => !input.onlyRoot || topic.rootId === input.onlyRoot)
    .filter((topic) => !subjectless || normalize(topic.title) !== normalize(input.text));
  // Inside a conversation, the question is about that conversation. The personal scope makes every
  // conversation readable — which is what lets "what did we do yesterday" work from Home — but using it
  // to score candidates *here* offered another project's snapshot, so a question asked in project A was
  // answered with project B's figure, or answered with "which one?" while A was on screen. Retrieval
  // (L2) still reads the wider record; recollection stays inside the conversation it was asked in.
  const inContext = input.contextTaskId ? personal.filter((topic) => topic.rootId === input.contextTaskId) : [];
  const pool = inContext.length ? inContext : personal;
  const set = recallCandidates(input.text, { topics: pool, now });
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
  const switched = (topic: RecentTopic) => hasOwnSubject(input.text) && introducesNewSubject(input.text, topic);

  // The one L2 attempt, in one place: both the no-candidate path and a change of subject reach it.
  const readTheRecord = (): ContinuityDecision | null => {
    const allowed = flag("continuity.retrieval") && flag("retrieval.unified") && !!input.grant;
    if (!allowed) return null;
    const found = retrieve(input.text, "current", input.grant!, { limit: 5 });
    if (!found.hits.length) return null;
    return { path: "L2", text: renderRetrievalAnswer(found.hits, input.language ?? intent.language), hits: found.hits, key, span };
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

  if (!set.candidates.length && !binding) {
    // Nothing recent matches. Before handing the message to the router, ask the record itself: a
    // question about the past with no recent round is exactly what the unified retrieval is for, and
    // an answer built from pages and messages carries the identifiers a reader can open. Both flags
    // are checked, so turning either one off returns the old behaviour rather than a half-feature.
    if (intent.kind === "recall" || intent.kind === "followup") {
      const read = readTheRecord();
      if (read) return read;
    }
    return { path: "none", reason: set.reason ?? "nothing recent matches", span };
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
  const refersBack = intent.anaphoric || intent.question || intent.kind === "recall" || intent.kind === "followup" || intent.kind === "execute";
  if (binding && !set.candidates.length && refersBack) {
    const topic = pool.find((entry) => entry.topicId === binding.topicId);
    // A change of subject among questions is answered from the record; a request for work is not a
    // question, and reading a record instead of dispatching it is how "照这个方案重跑一遍" came back
    // as a quotation of somebody's earlier message.
    if (topic && intent.kind !== "execute" && switched(topic)) {
      const read = readTheRecord();
      if (read) return read;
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
      return { path: "L0", text: recallAnswer(fresh.topic, { now, lang: input.language ?? intent.language, verified: fresh.verified }), topic: fresh.topic, key, span };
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
  if (intent.kind === "recall") {
    bindTopic(key, fresh.topic.topicId, fresh.topic.revision, [], BINDING_TTL_MS, now);
    return { path: "L0", text: recallAnswer(fresh.topic, { now, lang: input.language ?? intent.language, verified: fresh.verified }), topic: fresh.topic, key, span };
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
  text: string,
  contextTaskId: string | null | undefined,
  actorScope: "full" | "standard" | "notify" = "full",
  now = Date.now(),
): { topic: RecentTopic; skipped: boolean } | null {
  const key = bindingKey(contextTaskId, "");
  const binding = boundTopic(key, now);
  if (!binding || !binding.alternatives.length) return null;
  const pool = recentTopics({ scopes: continuityScopes(contextTaskId, actorScope), now, limit: 500, keepImportant: true });
  const offered = pool.filter((topic) => binding.alternatives.includes(topic.topicId));
  const choice = chooseAlternative(
    binding,
    text,
    offered.map((topic) => ({ topicId: topic.topicId, title: topic.title, aliases: topic.aliases })),
  );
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
