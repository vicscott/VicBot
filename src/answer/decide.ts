/**
 * The Host's answer decision, before any queue.
 *
 * This is the production entry point every channel reaches through `intake`. It decides whether the
 * message is a question about the record, reads only what the grant allows, and returns a sourced
 * answer or a bounded clarification. It never calls a model. When the record is enough, the answer is
 * assembled from evidence; when it is not, the caller routes the question to a worker with the same
 * snapshot and the missing parts stated.
 */
import { db } from "../store";
import { renderReread } from "./reread";
import type { Grant } from "../context/scope";
import type { Task } from "../types";
import { sourcePoints } from "../source-points";
import { readPersonalHistory, taskVisible } from "./history";
import { listSnapshotItems, originalResearch, readLibrary, readSnapshotSource } from "./library";
import { latestSnapshotAny, readSnapshot, rememberSnapshot, snapshotValidity } from "./store";
import { buildSynthesisBrief, buildSynthesisSources, renderHistory, renderLibrary, renderSnapshotList, renderSourceLookup } from "./render";
import { assessFieldSufficiency, assessSufficiency, assessSynthesisNeed, gapSentence } from "./sufficiency";
import { planAnswer } from "./plan";
import type { PersonalQuery } from "./personal-query";
import { researchReply, resolveResearchObjects } from "./research";
import { deliveryFallback, verifyAnswerDelivery } from "./verify";
import { buildAnswerPresentation, renderAnswerPresentation, requestMentionsProtocol } from "./presentation";
import type { AnswerLanguage, AnswerPresentation, AnswerPresentationKind, AnswerQueryPlan, AnswerRead, AnswerSnapshot, AnswerSourceStatus, AnswerSufficiency } from "./types";

/**
 * The structured question the caller already decided.
 *
 * `answerHostTurn` never reads `text` to discover one of these. A caller that has no structured
 * question (a plain channel message that the semantic service did not classify as a record
 * question) gets no record answer.
 */
export type HostQuestion =
  | { kind: "source-lookup"; ordinal: number }
  | { kind: "list-followup"; count: number }
  | { kind: "original-followup" }
  | { kind: "library"; filter?: string; inventory?: boolean }
  | {
      kind: "personal";
      query: PersonalQuery;
      /** A literal subject the caller supplied for a gap sentence. */
      subject?: string;
      /** True when the person asked only what was recommended. */
      recommendationsFirst?: boolean;
    }
  | { kind: "research"; plan: AnswerQueryPlan };

export interface HostAnswerInput {
  text: string;
  grant: Grant;
  contextTaskId?: string | null;
  /** The channel's own visibility rule, applied after the grant. */
  allowTask?: (task: Task | null) => boolean;
  /** The semantic decision for this turn. No question is inferred from `text`. */
  question?: HostQuestion;
  /** A complete plan, when the caller already built one. */
  plan?: AnswerQueryPlan;
  /**
   * Answer an unfiltered inventory here instead of leaving it to the front desk. The message path
   * keeps the front desk because it can paginate and enrich; a channel with no front desk passes true.
   */
  handlesInventory?: boolean;
  /** A literal filter the caller supplied. */
  libraryFilter?: string;
  reread?: boolean;
  compareSavedTopic?: string;
  language?: AnswerLanguage;
  now?: number;
  /** Supplied by the knowledge graph on integration; never invented here. */
  memoryEpoch?: string | null;
  limit?: number;
  sourceStatus?: readonly AnswerSourceStatus[];
}

export interface HostSynthesis {
  /** The complete brief a Pi turn receives; it already names the question, evidence and gaps. */
  brief: string;
  /** The evidence locators the brief may use. Never a new scope or an unread source. */
  sources: string;
}

export interface HostAnswer {
  reply: string;
  /** The frozen view a follow-up resolves against. */
  snapshotId: string;
  kind: "reading-history" | "library" | "list-followup" | "source-lookup" | "research";
  /** What the record supports, so a channel can render a partial answer honestly. */
  sufficiency?: AnswerSufficiency;
  /** The query plan the answer was made under, for a client or an acceptance test. */
  plan?: AnswerQueryPlan;
  /**
   * Present only when listing is not enough: the records on the same subject genuinely conflict, an
   * identity cannot be settled, or a compared value exists only in a reading rather than a source
   * quote. A channel may route this brief to a model; a reliable list, a missing field, an empty
   * result and a source gap are answered directly and carry no brief.
   */
  synthesis?: HostSynthesis;
  /** Per-object field evidence and conflicts for a research question. */
  research?: import("./types").AnswerResearchPacket;
  /** The unified delivery check the answer passed, or the reasons it was refused. */
  verification?: import("./types").DeliveryVerification;
  /** Readable body, sources, limitations and actions, with diagnostics kept separate. */
  presentation?: AnswerPresentation;
}

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function languageOf(text: string, fallback?: AnswerLanguage): AnswerLanguage {
  return fallback ?? (/[\u3400-\u9fff]/u.test(text) ? "zh" : "en");
}

/** A source lookup rechecks the current row, grant and version before it quotes anything. */
function answerSourceLookup(input: HostAnswerInput, ordinal: number, language: AnswerLanguage): HostAnswer | null {
  if (!Number.isInteger(ordinal) || ordinal < 1) return null;
  const snapshot = latestSnapshotAny(input.grant, { memoryEpoch: input.memoryEpoch, now: input.now });
  if (!snapshot) return null;
  if (!snapshotValidity(snapshot, input.grant, input.memoryEpoch, input.now, input.allowTask).valid) {
    return { kind: "source-lookup", snapshotId: snapshot.id, reply: language === "zh" ? "来源已不可用，请重新查询。" : "This source is no longer available. Please ask again." };
  }
  // The rest of a filtered inventory is retained for an explicit total-count
  // follow-up only. It is never an implicit answer to “the second paper”.
  if (snapshot.intent === "library-count" && ordinal > snapshot.matched) {
    return { kind: "source-lookup", snapshotId: snapshot.id, reply: language === "zh"
      ? "上次的匹配结果中没有这个编号。" : "That number is outside the previous matches." };
  }
  const item = snapshot.items[ordinal - 1];
  if (!item) return null;
  const sourceActivity = item.activities.find((activity) => activity.sourceId);
  if (sourceActivity?.sourceId) {
    const { source, reason } = readSnapshotSource(item, input.grant);
    if (!source) {
      return {
        kind: "source-lookup",
        snapshotId: snapshot.id,
        reply: renderSourceLookup({ snap: item, language, status: reason === "revoked" ? "revoked" : "removed" }),
      };
    }
    const match = item.activities.find(a => a.topicQuote && a.taskId && a.row);
    const quote = match?.topicQuote ?? sourcePoints(source, item.title, 1)[0] ?? source.note ?? source.articleEvidence?.[0]?.text ?? "";
    return {
      kind: "source-lookup",
      snapshotId: snapshot.id,
      reply: renderSourceLookup({
        snap: item,
        language,
        status: reason === "version-changed" ? "version-changed" : "ok",
        title: source.articlePaper?.title ?? source.title ?? item.title,
        quote,
        url: source.url,
        evidenceId: `资料库 ${source.id}` + (match ? ` · ${language === "zh" ? "消息" : "message"} #${match.row} · #${match.taskId}` : ""),
      }),
    };
  }
  const rowId = item.activities.find((activity) => activity.row != null)?.row;
  if (rowId != null) {
    const row = db().threadRow(rowId);
    const task = row?.taskId ? db().task(row.taskId) : null;
    if (!row || row.delivery !== "sent" || db().withdrawnBeforeDelivery([row]).has(row.id) || !taskVisible(task, input.grant, input.allowTask)) {
      return {
        kind: "source-lookup",
        snapshotId: snapshot.id,
        reply: renderSourceLookup({ snap: item, language, status: "revoked" }),
      };
    }
    return {
      kind: "source-lookup",
      snapshotId: snapshot.id,
      reply: renderSourceLookup({
        snap: item,
        language,
        status: "ok",
        title: item.title,
        quote: item.objectKind === "recommendation" ? item.activities.find(a => a.row === rowId)?.quote ?? row.text : row.text,
        evidenceId: language === "zh" ? `消息 #${row.id}` : `message #${row.id}`,
      }),
    };
  }
  return null;
}

/** "These 13 are what?" — the same snapshot, after its authorization is rechecked. */
function answerCountFollowup(input: HostAnswerInput, expected: number, language: AnswerLanguage): HostAnswer | null {
  if (!Number.isInteger(expected) || expected < 1) return null;
  // Only the newest view may be reopened. Falling back to an older snapshot after the newest one
  // failed its recheck would answer "these 13" with a count and titles the person can no longer use.
  const newest = latestSnapshotAny(input.grant, { memoryEpoch: input.memoryEpoch, now: input.now });
  const snapshot = newest && ["library-count", "library-list", "reading-history"].includes(newest.intent) ? newest : null;
  if (!snapshot) {
    return {
      kind: "list-followup",
      snapshotId: "",
      reply: language === "zh"
        ? "我没有可用的上一份列表（可能已过期，或还没有建立）。请先问一次资料库，我会按当前可读范围给出同一份列表。"
        : "I do not have a usable earlier list (it may have expired, or none was made). Ask about the Library first and I will give the same view from what is readable now.",
    };
  }
  const validity = snapshotValidity(snapshot, input.grant, input.memoryEpoch, input.now, input.allowTask);
  if (!validity.valid) {
    // Do not name the old count or any old title: the view itself is no longer usable.
    return {
      kind: "list-followup",
      snapshotId: snapshot.id,
      reply: language === "zh"
        ? "之前那份列表已不可用（授权或资料状态发生了变化）。请重新问一次资料库，我会按当前可读范围重新统计。"
        : "The earlier list is no longer usable (authorization or source state changed). Ask about the Library again and I will recount from what is readable now.",
    };
  }
  const subset = snapshot.intent === "library-count" && snapshot.matched === expected;
  if (!subset && snapshot.total !== expected) {
    return {
      kind: "list-followup",
      snapshotId: snapshot.id,
      reply: language === "zh"
        ? `之前那份列表已变化；当前可读范围内不是 ${expected} 条。请重新查看资料库，我会按同一范围重新给出数量。`
        : `The earlier list has changed; the current readable view does not have ${expected} items. Ask for the Library again and I will count the same view afresh.`,
    };
  }
  const items = listSnapshotItems(snapshot.items.slice(0, expected), input.limit ?? 20);
  return {
    kind: "list-followup",
    snapshotId: snapshot.id,
    reply: renderSnapshotList(items, language, expected),
  };
}

function gapSuffix(read: AnswerRead, language: AnswerLanguage): string {
  const labels: Record<string, string> = { messages: "对话记录", library: "资料库", wiki: "整理结论", notes: "长期笔记", graph: "知识图谱", semantic: "语义索引" };
  const gaps = read.sourceStatus
    .filter((status) => status.status !== "complete")
    .map((status) => `${language === "zh" ? labels[status.source] ?? status.source : status.source}${status.detail ? `${language === "zh" ? "：" : ": "}${status.detail}` : ""}`);
  return gaps.length ? `\n\n${gapSentence(gaps, language)}` : "";
}

function gapAnswer(read: AnswerRead, language: AnswerLanguage): string {
  return language === "zh"
    ? `我在已完成的检索范围里没有找到能确认你看过的记录。${gapSuffix(read, language)}\n还记得作者、主题或大概时间吗？给我一个线索就好。`
    : `I found no record in the sources that finished that confirms you read it.${gapSuffix(read, language)}\nDo you remember an author, subject or rough date? One clue is enough.`;
}

/** A topic question has no reading act to confirm; it names the personal record and points outward. */
function topicGapAnswer(read: AnswerRead, subject: string, language: AnswerLanguage): string {
  const topic = subject.length > 80 ? `${subject.slice(0, 79)}…` : subject;
  return language === "zh"
    ? `我在你的阅读记录和资料库里没有找到关于“${topic}”的文章。${gapSuffix(read, language)}\n如需外部搜索，可以问「联网搜索关于${topic}的文章」。`
    : `I found no paper about “${topic}” in your reading history or Library.${gapSuffix(read, language)}\nTo search outside your Library, ask “Search the web for papers on ${topic}”.`;
}

/**
 * A comparison or field question about objects already on screen, or about a named subject.
 *
 * The record is asked first; the model is only given the remaining part. When the answer is a
 * verified side-by-side it is delivered now. When a field is missing, reported rather than quoted,
 * or two identities conflict, the packet and its numbered locators go to a Pi turn.
 */
function answerResearch(input: HostAnswerInput, plan: AnswerQueryPlan, language: AnswerLanguage): HostAnswer | null {
  const resolved = resolveResearchObjects(plan, input.grant, {
    now: input.now,
    memoryEpoch: input.memoryEpoch,
    allowTask: input.allowTask,
    limit: input.limit,
    sourceStatus: input.sourceStatus,
  });
  if ("error" in resolved) {
    if (resolved.error === "snapshot-changed") {
      return {
        kind: "research",
        snapshotId: resolved.snapshot?.id ?? "",
        reply: language === "zh"
          ? "之前那份清单已不可用（授权、来源或记忆版本发生了变化）。请重新查看一次，再让我比较。"
          : "The earlier list is no longer usable (authorization, source or memory changed). Ask for it again, then I will compare.",
        plan,
      };
    }
    return null;
  }
  const { packet } = resolved;
  const sufficiency = resolved.sufficiency;
  if (packet.direct && packet.text) {
    return {
      kind: "research",
      snapshotId: resolved.snapshot.id,
      reply: packet.text,
      sufficiency,
      plan,
      research: packet,
    };
  }
  return {
    kind: "research",
    snapshotId: resolved.snapshot.id,
    reply: researchReply(packet),
    sufficiency,
    plan,
    research: packet,
    ...(packet.brief && packet.sources ? { synthesis: { brief: packet.brief, sources: packet.sources } } : {}),
  };
}

/**
 * Attach the per-object field detail to a list answer without changing its old verdict.
 *
 * A reading-history question is still answered as a list. The detail is what lets a client, and a
 * test, see that one paper's method was never read while another's was — instead of learning it from
 * a hit count.
 */
function withFieldDetail(
  base: AnswerSufficiency,
  items: readonly import("./types").AnswerItem[],
  fields: readonly import("./types").AnswerField[],
  sourceStatus: readonly AnswerSourceStatus[],
  language: AnswerLanguage,
): AnswerSufficiency {
  if (!fields.length || !items.length) return base;
  const detail = assessFieldSufficiency(items, fields, sourceStatus, language);
  return { ...base, ...(detail.fieldDetail ? { fieldDetail: detail.fieldDetail } : {}) };
}

/** A neutral plan for a follow-up that has no subject of its own. */
function planForInput(input: HostAnswerInput, language: AnswerLanguage): AnswerQueryPlan | null {
  if (input.plan) return input.plan;
  const question = input.question;
  if (!question) {
    if (input.reread || input.compareSavedTopic || input.libraryFilter?.trim() || input.handlesInventory) {
      return planAnswer({
        intent: "library-list",
        original: input.text,
        subject: input.libraryFilter ?? input.compareSavedTopic ?? "",
        terms: [],
        objectScope: input.compareSavedTopic ? "library" : "none",
        language,
        now: input.now,
        scopes: input.grant.scopes,
        grantRevision: input.grant.revision,
        memoryEpoch: input.memoryEpoch ?? "",
      });
    }
    return null;
  }
  if (question.kind === "research") return question.plan;
  const common = {
    original: input.text,
    language,
    now: input.now,
    scopes: input.grant.scopes,
    grantRevision: input.grant.revision,
    memoryEpoch: input.memoryEpoch ?? "",
  };
  switch (question.kind) {
    case "source-lookup":
      return planAnswer({ ...common, intent: "source-lookup", subject: "", terms: [] });
    case "list-followup":
      return planAnswer({ ...common, intent: "other", subject: "", terms: [] });
    case "original-followup":
      return planAnswer({ ...common, intent: "select", subject: "", terms: [] });
    case "library":
      return planAnswer({
        ...common,
        intent: "library-list",
        subject: question.filter ?? "",
        terms: [],
      });
    case "personal":
      return planAnswer({
        ...common,
        intent: "reading-history",
        subject: question.subject ?? question.query.include.flat().join(" "),
        terms: question.query.include.flat(),
        objectScope: "history",
        compare: question.query.operation === "compare",
        requiresSynthesis: question.query.operation === "compare" || question.query.operation === "reread",
      });
  }
}

/** The one decision `intake` calls before it routes a message. */
function answerHostTurnUnchecked(input: HostAnswerInput): HostAnswer | null {
  if (!input.grant.knowledge || !input.grant.caps.cite || !input.grant.caps.read || !input.grant.caps.retrieve) return null;
  const language = languageOf(input.text, input.language);
  const plan = planForInput(input, language);
  if (!plan) return null;
  const question = input.question;
  if (input.reread) {
    const read = readLibrary(input.libraryFilter ?? plan.subject, input.grant, { language, now: input.now,
      memoryEpoch: input.memoryEpoch, limit: input.limit, reread: true });
    return { kind: "library", snapshotId: read.snapshot.id, reply: renderReread(read, language) };
  }
  if (input.compareSavedTopic) {
    const comparison: AnswerQueryPlan = { ...plan, intent: "research", objectScope: "library",
      subject: input.compareSavedTopic, fields: plan.fields.length ? plan.fields : ["question", "findings"], requiresSynthesis: true };
    const result = answerResearch(input, comparison, language);
    if (result) return result;
  }
  if (question?.kind === "original-followup") {
    const previous = latestSnapshotAny(input.grant, { memoryEpoch: input.memoryEpoch, now: input.now });
    if (!previous || !snapshotValidity(previous, input.grant, input.memoryEpoch, input.now, input.allowTask).valid) {
      return { kind: "list-followup", snapshotId: "", reply: language === "zh" ? "没有可用的上一份列表，请先指定研究主题。" : "No previous list is available. Which topic should I look for?" };
    }
    const scope = previous.intent === "library-count" ? previous.items.slice(0, previous.matched) : previous.items;
    const items = scope.filter(item => item.objectKind !== "recommendation" && (item.historyEvidence?.originalPaper?.paperText || item.activities.some(a => {
      const source = a.sourceId && db().savedSource(a.sourceId);
      return source && originalResearch(source);
    }))).map((item, order) => ({ ...item, order }));
    const snapshot = rememberSnapshot({ ...previous, items, total: items.length, matched: items.length, language, grant: input.grant, now: input.now });
    const reply = items.length ? renderSnapshotList(items.slice(0, input.limit ?? 5), language, items.length)
      : language === "zh" ? "上一份结果中没有可确认的原始论文。" : "I couldn't verify any original papers in the previous results.";
    return { kind: "list-followup", snapshotId: snapshot.id, reply };
  }
  if (question?.kind === "source-lookup") {
    const lookup = answerSourceLookup(input, question.ordinal, language);
    if (lookup) return lookup;
  }
  if (question?.kind === "list-followup") {
    const followup = answerCountFollowup(input, question.count, language);
    if (followup) return followup;
  }

  // "These papers" is resolved against the snapshot the person can still use, never against a fresh
  // ranking that happens to look similar. A named subject is read through the ordinary history path.
  if (!input.compareSavedTopic && plan.intent === "research") {
    const research = answerResearch(input, plan, language);
    if (research) return research;
  }

  const library = input.libraryFilter?.trim()
    ? { filter: input.libraryFilter.trim(), inventory: false }
    : question
      ? question.kind === "library"
        ? { filter: question.filter?.trim() ?? "", inventory: question.inventory === true }
        : null
      : input.handlesInventory
        ? { filter: "", inventory: true }
        : null;
  // An unfiltered inventory is a presentation request the existing triage front desk owns: it can
  // paginate and enrich it. The exact count/filter path is answered here because the follow-up
  // ("these N") must resolve against the same snapshot.
  if (library && (library.filter || library.inventory)) {
    const read = readLibrary(library.filter, input.grant, {
      language,
      now: input.now,
      memoryEpoch: input.memoryEpoch,
      limit: input.limit,
    });
    return {
      kind: "library",
      snapshotId: read.snapshot.id,
      reply: renderLibrary(read, language, library.filter),
      sufficiency: withFieldDetail(
        assessSufficiency({ items: read.items, recommendations: [], sourceStatus: read.sourceStatus }),
        read.items,
        plan.fields,
        read.sourceStatus,
        language,
      ),
    };
  }

  if (question?.kind === "personal") {
    const read = readPersonalHistory(input.text, input.grant, {
      language,
      now: input.now,
      memoryEpoch: input.memoryEpoch,
      limit: input.limit,
      sourceStatus: input.sourceStatus ? [...input.sourceStatus] : undefined,
      allowTask: input.allowTask,
      recommendationsFirst: question.recommendationsFirst === true,
    }, question.query);
    if (question.recommendationsFirst === true) {
      if (!read.recommendations.length) {
        return {
          kind: "reading-history",
          snapshotId: read.snapshot.id,
          reply: language === "zh"
            ? "我没有找到可确认的推荐清单。上次推荐了什么，可能记在另一段对话里；给我一个主题或时间，我再找。"
            : "I could not find a recommendation list. What was recommended may be in another conversation; give me a subject or a date and I will look again.",
        };
      }
      return {
        kind: "reading-history",
        snapshotId: read.snapshot.id,
        reply: renderHistory({ ...read, items: [], matched: 0 }, language),
        sufficiency: withFieldDetail(
          assessSufficiency({ items: [], recommendations: read.recommendations, sourceStatus: read.sourceStatus }),
          read.recommendations,
          plan.fields,
          read.sourceStatus,
          language,
        ),
      };
    }
    const baseSufficiency = assessSufficiency({ items: read.items, recommendations: read.recommendations, sourceStatus: read.sourceStatus });
    const sufficiency = withFieldDetail(
      baseSufficiency,
      [...read.items, ...read.recommendations],
      plan.fields,
      read.sourceStatus,
      language,
    );
    // A topic search is answered from the personal record first. When neither the reading history
    // nor the Library has a match, the direct answer says so and offers the external step; it never
    // pretends the person has no history or silently turns the question into a web search.
    if (!read.items.length && !read.recommendations.length && !question.recommendationsFirst) {
      const history = question.query.operation === "history" || question.query.activity === "read";
      if (history) {
        if (sufficiency.verdict === "insufficient") {
          return { kind: "reading-history", snapshotId: read.snapshot.id, reply: gapAnswer(read, language), sufficiency };
        }
      } else {
        const subject = question.subject ?? (clean(question.query.include.flat().join(" ")) || clean(input.text));
        return { kind: "reading-history", snapshotId: read.snapshot.id, reply: topicGapAnswer(read, subject, language), sufficiency };
      }
    }
    // A plain, authorized list is the answer. Only a real conflict or an identity that the record
    // cannot settle warrants a model; a missing source or a no-result answer must stay direct.
    const synthesis = assessSynthesisNeed(read.items)
      ? { brief: buildSynthesisBrief(read, input.text, language), sources: buildSynthesisSources(read, language) }
      : undefined;
    return {
      kind: "reading-history",
      snapshotId: read.snapshot.id,
      reply: renderHistory(read, language),
      sufficiency,
      ...(synthesis && synthesis.brief.length <= 5900 ? { synthesis } : {}),
    };
  }
  return null;
}


/**
 * The production entry point: decide, then run the same delivery check every channel uses.
 *
 * A direct answer is checked against the snapshot it came from. A Pi synthesis is checked by its
 * own delivery entry with the same function. A direct answer whose citations no longer resolve, or
 * whose snapshot expired between the read and the reply, is replaced by an explanation instead of
 * being delivered as fact.
 */
function presentationKind(kind: HostAnswer["kind"]): AnswerPresentationKind {
  switch (kind) {
    case "reading-history": return "reading-history";
    case "library": return "library";
    case "list-followup": return "list";
    case "source-lookup": return "source";
    case "research": return "research";
  }
}

/**
 * Turn a decision into the shared structured answer and its text form.
 *
 * This is the one place every direct answer, Library list and source lookup is cleaned. The body no
 * longer carries a raw `lib_` id; the source list carries the title and URL a reader can open, and
 * verification, plan and budget-like fields stay in diagnostics.
 */
function structuredAnswer(
  answer: HostAnswer,
  input: HostAnswerInput,
  plan: AnswerQueryPlan,
  snapshot: AnswerSnapshot | null,
  verification?: import("./types").DeliveryVerification,
): HostAnswer {
  const presentation = buildAnswerPresentation({
    kind: presentationKind(answer.kind),
    text: answer.reply,
    language: plan.language,
    snapshot,
    ...(answer.sufficiency ? { sufficiency: answer.sufficiency } : {}),
    ...(answer.research ? { research: answer.research } : {}),
    ...(verification ? { verification } : {}),
    plan,
    intent: plan.intent,
    preserveProtocol: requestMentionsProtocol(input.text),
  });
  return { ...answer, reply: renderAnswerPresentation(presentation), plan, presentation, ...(verification ? { verification } : {}) };
}

export function answerHostTurn(input: HostAnswerInput): HostAnswer | null {
  const answer = answerHostTurnUnchecked(input);
  if (!answer) return null;
  const requestedLanguage = languageOf(input.text, input.language);
  const plan = answer.plan ?? planForInput(input, requestedLanguage) ?? planAnswer({
    intent: "other",
    original: input.text,
    subject: input.text,
    terms: [],
    language: requestedLanguage,
    now: input.now,
    scopes: input.grant.scopes,
    grantRevision: input.grant.revision,
    memoryEpoch: input.memoryEpoch ?? "",
  });
  // A source lookup and a count follow-up already recheck the row, source version, grant and expiry
  // before they quote or refuse. Their replies may deliberately say "this source changed" or "this
  // list is gone"; the snapshot check would replace that useful statement with a generic one.
  if (!answer.snapshotId || answer.kind === "source-lookup" || answer.kind === "list-followup") {
    return structuredAnswer(answer, input, plan, answer.snapshotId ? readSnapshot(answer.snapshotId) : null);
  }
  const snapshot = readSnapshot(answer.snapshotId);
  if (!snapshot) return structuredAnswer(answer, input, plan, null);
  const language = plan.language;
  const draft = structuredAnswer(answer, input, plan, snapshot);
  const hasCitation = /(?:消息|message)\s*#\d+|(?:资料库|library)\s+lib_[A-Za-z0-9_-]+|(?:^|[\s（(·])#\d{1,8}(?=$|[\s）)，,。；;·])|\[\d{1,3}\]/mu.test(draft.reply);
  // A gap answer and a zero-match count carry no item to cite. A synthesis handoff carries its
  // citations in the brief, which is checked when its result is delivered.
  const requireCitations = answer.kind === "research" ? !answer.synthesis : hasCitation;
  const verification = verifyAnswerDelivery({
    text: draft.reply,
    language,
    grant: input.grant,
    snapshot,
    memoryEpoch: input.memoryEpoch,
    now: input.now,
    allowTask: input.allowTask,
    requireCitations,
    allowUnknownEpoch: true,
  });
  if (!verification.ok) {
    const fallback = buildAnswerPresentation({
      kind: "failure",
      text: deliveryFallback(language, verification),
      language,
      snapshot,
      ...(answer.sufficiency ? { sufficiency: answer.sufficiency } : {}),
      verification,
      plan,
      intent: plan.intent,
      actions: [],
    });
    return {
      ...answer,
      reply: renderAnswerPresentation(fallback),
      synthesis: undefined,
      plan,
      verification,
      presentation: fallback,
    };
  }
  return structuredAnswer(answer, input, plan, snapshot, verification);
}
