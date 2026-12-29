/**
 * The person-facing words for one authorized personal answer.
 *
 * The resolver has already decided what may be shown and in which order. This module only turns
 * that record into prose: a list keeps the resolver's order, a detail answer states what the stored
 * record says, and a count answers the count. It never widens a grant and never adds a fact the
 * record does not contain.
 *
 * Citations use `[n]` matching the item's position in `items`. The caller passes the same items to
 * `buildAnswerPresentation`, which resolves each number to a readable source. A row therefore needs
 * no second number, no raw `lib_` id and no URL of its own.
 *
 * A comparison is routed by the caller and is not assembled here.
 */
import { leadReference } from "./history-topics";
import { libraryCard } from "../library-card";
import { db } from "../store";
import type { LibraryCard } from "../types";
import type { AnswerLanguage, ReadingActivity, SnapshotItem } from "./types";
import type { PersonalDisplay, PersonalQuery } from "./personal-query";

interface RecordView {
  card: LibraryCard | null;
  /** The person's own note; it is never presented as a summary. */
  note: string;
}

function pick(language: AnswerLanguage, zh: string, en: string): string {
  return language === "zh" ? zh : en;
}

/** Flatten display text without parsing it or matching patterns. */
function oneLine(value: unknown): string {
  if (typeof value !== "string") return "";
  let text = value.replaceAll("\r", " ").replaceAll("\n", " ").replaceAll("\t", " ");
  while (text.includes("  ")) text = text.replaceAll("  ", " ");
  return text.trim();
}

function clip(value: string, max: number): string {
  // Source URLs are rendered separately from the verified record. Never clip a URL.
  const text = oneLine(value.replace(/(?:WeChat article:\s*)?https?:\/\/[^\s<>]+/giu, "").replace(/^Title:\s*/iu, ""));
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function parentheses(value: string, language: AnswerLanguage): string {
  return language === "zh" ? `（${value}）` : ` (${value})`;
}

function capitalise(value: string): string {
  return value ? `${value[0]!.toUpperCase()}${value.slice(1)}` : value;
}

function sourceIdOf(item: SnapshotItem): string | null {
  for (const activity of item.activities) {
    if (activity.sourceId) return activity.sourceId;
  }
  return null;
}

/** A card and note are local enrichment; an unreadable row must not turn a list into a failure. */
function recordOf(item: SnapshotItem, language: AnswerLanguage): RecordView {
  const sourceId = sourceIdOf(item);
  if (!sourceId) return { card: null, note: "" };
  try {
    const source = db().savedSource(sourceId);
    if (!source) return { card: null, note: "" };
    const note = oneLine(source.note);
    try {
      return { card: libraryCard(source, language), note };
    } catch {
      return { card: null, note };
    }
  } catch {
    return { card: null, note: "" };
  }
}

function leaf(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return (cut >= 0 ? path.slice(cut + 1) : path).trim();
}

function topicsOf(card: LibraryCard | null): string[] {
  if (!card) return [];
  const labels = Array.isArray(card.topicLabels) ? card.topicLabels : [];
  const paths = Array.isArray(card.topics) ? card.topics : [];
  const values = labels.length ? labels : paths.map(leaf);
  const out: string[] = [];
  for (const value of values) {
    const topic = oneLine(value);
    if (topic && !out.includes(topic)) out.push(topic);
    if (out.length >= 3) break;
  }
  return out;
}

function typeOf(item: SnapshotItem, card: LibraryCard | null, language: AnswerLanguage): string {
  const stored = oneLine(card?.kind);
  if (stored) return stored;
  if (item.objectKind === "message") return pick(language, "对话记录", "conversation record");
  if (item.objectKind === "library") return pick(language, "保存来源", "saved source");
  if (item.objectKind === "recommendation") return pick(language, "推荐", "recommendation");
  return pick(language, "研究记录", "study record");
}

function metaOf(item: SnapshotItem): string[] {
  const out: string[] = [];
  const title = oneLine(item.title).toLowerCase();
  const venue = oneLine(item.venue);
  if (venue && !title.includes(venue.toLowerCase())) out.push(venue);
  if (item.year != null && Number.isFinite(item.year) && !`${title} ${venue}`.includes(String(item.year))) out.push(String(item.year));
  return out;
}

function titleOf(item: SnapshotItem, language: AnswerLanguage): string {
  return oneLine(item.title) || pick(language, "未命名条目", "untitled item");
}

function quotedTitle(item: SnapshotItem, language: AnswerLanguage): string {
  const title = titleOf(item, language);
  if (language === "zh") return title.startsWith("《") && title.endsWith("》") ? title : `《${title}》`;
  return title.startsWith("“") && title.endsWith("”") ? title : `“${title}”`;
}

export function hasConfirmedRead(item: SnapshotItem): boolean {
  return item.activities.some((activity) => activity.kind === "confirmed-read" && activity.actor === "user");
}

function hasRole(item: SnapshotItem, role: NonNullable<ReadingActivity["role"]>): boolean {
  return item.activities.some((activity) => activity.role === role);
}

function statusFacts(item: SnapshotItem, language: AnswerLanguage): string[] {
  const out: string[] = [];
  const add = (value: string): void => {
    if (!out.includes(value) && out.length < 4) out.push(value);
  };
  if (hasRole(item, "commentary")) add(pick(language, "论文解读", "commentary"));
  if (hasConfirmedRead(item)) add(pick(language, "你确认读过", "you confirmed reading it"));
  for (const activity of item.activities) {
    if (activity.kind === "saved" && activity.actor === "user") add(pick(language, "你保存过", "you saved it"));
    if (activity.kind === "forwarded" && activity.actor === "user") add(pick(language, "你转发过", "you forwarded it"));
    if (activity.kind === "discussed") {
      add(activity.actor === "user" ? pick(language, "你讨论过", "you discussed it") : pick(language, "VicBot 提到过", "VicBot mentioned it"));
    }
    if (activity.kind === "bot-read" || (activity.kind === "confirmed-read" && activity.actor === "vicbot")) {
      add(pick(language, "VicBot 读取过", "VicBot accessed it"));
    }
    if (activity.kind === "recommended") add(pick(language, "曾被推荐", "recommended earlier"));
  }
  return out;
}

function coverageText(activity: ReadingActivity, language: AnswerLanguage): string {
  switch (activity.coverage) {
    case "metadata": return pick(language, "题录", "metadata");
    case "abstract": return pick(language, "摘要", "abstract");
    case "excerpt": return pick(language, "原文片段", "excerpt");
    case "full": return pick(language, "全文", "full text");
    default: return "";
  }
}

function excerptLabel(role: ReadingActivity["role"], language: AnswerLanguage): string {
  if (role === "commentary") return pick(language, "评论摘录", "Commentary excerpt");
  if (role === "paper" || role === "abstract") return pick(language, "原文摘录", "Original excerpt");
  if (role === "message") return pick(language, "消息摘录", "Message excerpt");
  return pick(language, "记录摘录", "Record excerpt");
}

function excerptOf(item: SnapshotItem, language: AnswerLanguage): string {
  for (const activity of item.activities) {
    const text = oneLine(activity.quote || activity.topicQuote);
    if (text) return `${excerptLabel(activity.role, language)}${language === "zh" ? "：" : ": "}${clip(text, 150)}`;
  }
  return "";
}

function summaryLine(record: RecordView, language: AnswerLanguage): string {
  const summary = oneLine(record.card?.summary);
  if (summary) return `${pick(language, "记录摘要", "Record summary")}${language === "zh" ? "：" : ": "}${clip(summary, 180)}`;
  if (record.note) return `${pick(language, "你的笔记", "Your note")}${language === "zh" ? "：" : ": "}${clip(record.note, 130)}`;
  return "";
}

/** A saved library row often copies the note into its activity quote; printing both is noise. */
function excerptIsDuplicate(record: RecordView, excerpt: string): boolean {
  const summary = oneLine(record.card?.summary);
  if (summary && excerpt.includes(summary)) return true;
  return !!record.note && excerpt.includes(record.note);
}

function rowTraits(item: SnapshotItem, card: LibraryCard | null, language: AnswerLanguage, withStatus: boolean): string[] {
  const traits: string[] = [];
  const type = typeOf(item, card, language);
  if (type) traits.push(type);
  const topics = topicsOf(card);
  if (topics.length) {
    traits.push(`${pick(language, "主题", "topics")}${language === "zh" ? "：" : ": "}${topics.join(pick(language, "、", ", "))}`);
  }
  traits.push(...metaOf(item));
  if (item.state === "partial") traits.push(pick(language, "记录不完整", "partial record"));
  if (item.state === "withdrawn") traits.push(pick(language, "记录已撤回", "withdrawn record"));
  if (item.relevance === "recommendation") traits.push(pick(language, "推荐，不等于已读", "recommendation, not a reading"));
  if (withStatus) traits.push(...statusFacts(item, language));
  return traits;
}

function historyRow(item: SnapshotItem, index: number, language: AnswerLanguage): string {
  const id = sourceIdOf(item);
  const source = id ? db().savedSource(id) : null;
  const ref = source && leadReference(source);
  const title = ref ? `${ref.author} (${ref.year}). ${ref.title}. ${ref.venue}` : titleOf(item, language);
  const meta = ref ? [] : metaOf(item);
  const facts = statusFacts(item, language);
  if (ref && !hasRole(item, "commentary")) facts.unshift(pick(language, "论文解读", "commentary"));
  const header = `[${index + 1}] ${title}${meta.length ? ` (${meta.join(", ")})` : ""}`;
  const summary = oneLine(recordOf(item, language).card?.summary);
  const readable = language === "zh" ? /\p{Script=Han}/u.test(summary) : !/\p{Script=Han}/u.test(summary);
  const description = readable && !ref && !/https?:|^Title:|WeChat article:/i.test(summary) && !summary.includes(title) ? clip(summary, 200) : "";
  return [header, facts.join(" · "), description].filter(Boolean).join("\n");
}

function listRow(item: SnapshotItem, index: number, language: AnswerLanguage, withStatus: boolean): string {
  const record = recordOf(item, language);
  const traits = rowTraits(item, record.card, language, withStatus);
  const summary = summaryLine(record, language);
  const excerpt = excerptOf(item, language);
  const details = [summary, excerpt && !excerptIsDuplicate(record, excerpt) ? excerpt : ""].filter(Boolean);
  const head = `[${index + 1}] ${quotedTitle(item, language)}${traits.length ? parentheses(traits.join(pick(language, "；", "; ")), language) : ""}`;
  return details.length ? `${head} — ${details.join(pick(language, "；", "; "))}` : head;
}

function termsOf(query: PersonalQuery): string[] {
  const out: string[] = [];
  for (const clause of query.include) {
    for (const term of clause) {
      const text = oneLine(term);
      if (text) {
        if (!out.includes(text)) out.push(text);
        break;
      }
    }
  }
  return out;
}

function excludedOf(query: PersonalQuery): string[] {
  const out: string[] = [];
  for (const clause of query.exclude) {
    for (const term of clause) {
      const text = oneLine(term);
      if (text) {
        if (!out.includes(text)) out.push(text);
        break;
      }
    }
  }
  return out;
}

function quotedList(values: readonly string[], language: AnswerLanguage): string {
  const separator = pick(language, "、", ", ");
  return values.join(separator);
}

function kindWord(query: PersonalQuery, language: AnswerLanguage): string {
  switch (query.kind) {
    case "paper": return pick(language, "论文", "paper");
    case "original": return pick(language, "原文", "original paper");
    case "review": return pick(language, "综述", "review");
    case "tutorial": return pick(language, "教程", "tutorial");
    default: return "";
  }
}

function activityWord(query: PersonalQuery, language: AnswerLanguage): string {
  switch (query.activity) {
    case "read": return query.operation === "count" ? pick(language, "你确认读过的", "you confirmed reading") : "";
    case "discussed": return pick(language, "讨论过的", "discussed");
    default: return "";
  }
}

function filterPhrase(query: PersonalQuery, language: AnswerLanguage): string {
  const terms = termsOf(query);
  const excluded = excludedOf(query);
  const parts: string[] = [];
  if (terms.length === 1) {
    parts.push(`${language === "zh" ? "与“" : "matching “"}${terms[0]}${language === "zh" ? "”相关" : "”"}`);
  } else if (terms.length > 1) {
    const all = query.combine === "all";
    const separator = all ? pick(language, "和", " and ") : pick(language, "或", " or ");
    const joined = terms.map((term) => `“${term}”`).join(separator);
    if (language === "zh") parts.push(all ? `同时包含${joined}` : `与${joined}相关`);
    else parts.push(all ? `containing ${joined}` : `matching ${joined}`);
  }
  if (excluded.length) parts.push(`${language === "zh" ? "不含“" : "excluding “"}${quotedList(excluded, language)}${language === "zh" ? "”" : "”"}`);
  return parts.join(pick(language, "，", " and "));
}

function countOf(input: PersonalDisplay): number {
  return Math.max(input.total, input.items.length);
}

function emptyLibraryText(language: AnswerLanguage, count = false): string {
  return count
    ? pick(language, "资料库里还没有保存的来源，无法统计。", "Your Library has no saved sources to count.")
    : pick(language, "资料库里还没有保存的来源。", "Your Library has no saved sources yet.");
}

function zeroMatchText(input: PersonalDisplay): string {
  const language = input.language;
  const terms = termsOf(input.query);
  const partial = input.partial
    ? pick(language, "（本次只完成部分检索）", " (only part of the search completed)")
    : "";
  if (language === "zh") {
    const subject = terms.length ? `筛选“${quotedList(terms, language)}”` : "当前筛选条件";
    return `资料库不是空的，但${subject}匹配 0 条${partial}。`;
  }
  const subject = terms.length ? `the filter “${quotedList(terms, language)}”` : "the current filter";
  return `Your Library isn't empty, but ${subject} matches 0 saved records${partial}.`;
}

function partialNote(language: AnswerLanguage): string {
  return pick(language, "本次只完成部分检索，可能还有未显示的记录。", "Only part of the search completed, so more records may exist.");
}

function distinctionNote(language: AnswerLanguage): string {
  return pick(
    language,
    "说明：保存来源、由 VicBot 读取内容、以及你本人确认读过是三件不同的事；只有你本人的确认才算已读。",
    "Note: saving a source, VicBot accessing it and your own confirmed reading are different; only your confirmation counts as reading.",
  );
}

function noReadProofNote(language: AnswerLanguage): string {
  return pick(
    language,
    "这些记录只有保存、转发、讨论、推荐或 VicBot 读取，还不能确认你本人读过原文。",
    "I can't confirm that you read the originals yourself. The records below show what you saved, discussed or forwarded, or what VicBot accessed or recommended.",
  );
}

function listHeader(input: PersonalDisplay, count: number): string {
  const { language, query } = input;
  const shown = input.items.length;
  const truncated = shown < count;
  const kind = kindWord(query, language);
  const activity = activityWord(query, language);
  const phrase = filterPhrase(query, language);
  if (query.scope === "previous") {
    const previous = pick(language, "上一条回答里", "In the previous answer");
    if (language === "zh") {
      const noun = `${phrase ? `${phrase}的` : ""}${activity}${kind || (activity ? "来源" : "记录")}`;
      return truncated
        ? `${previous}有 ${count} 条${noun}，这里列出前 ${shown} 条：`
        : `${previous}有 ${count} 条${noun}：`;
    }
    const noun = `${kind || "record"}${count === 1 ? "" : "s"}${activity ? ` ${activity}` : ""}`;
    return truncated
      ? `${previous}, ${count} ${noun} ${phrase ? `${phrase} ` : ""}matched; showing the first ${shown}:`
      : `${previous}, ${count} ${noun} ${phrase ? `${phrase} ` : ""}matched:`;
  }
  if (query.operation === "history") {
    if (language === "zh") {
      return `我找到 ${count} 条${phrase ? `${phrase}的` : ""}记录${truncated ? `，这里列出前 ${shown} 条` : ""}：`;
    }
    return `I found ${count} record${count === 1 ? "" : "s"}${phrase ? ` ${phrase}` : ""}${truncated ? ` (showing the first ${shown})` : ""}:`;
  }
  if (query.operation === "reread") {
    return language === "zh"
      ? `有 ${count} 条保存记录可以再看${truncated ? `，这里列出前 ${shown} 条` : ""}：`
      : `${count} saved record${count === 1 ? "" : "s"} you could revisit${truncated ? `; showing the first ${shown}` : ""}:`;
  }
  if (language === "zh") {
    if (phrase) return `找到 ${count} 条${phrase}${activity ? `且${activity}` : ""}的${kind || "保存来源"}${truncated ? `，这里列出前 ${shown} 条` : ""}：`;
    if (!kind && !activity) return `资料库共 ${count} 条${truncated ? `，这里显示前 ${shown} 条` : ""}：`;
    return `资料库共 ${count} 条${activity}${kind || "来源"}${truncated ? `，这里显示前 ${shown} 条` : ""}：`;
  }
  const noun = `${kind || "saved source"}${count === 1 ? "" : "s"}${activity ? ` ${activity}` : ""}`;
  if (phrase) return `${count} ${noun} ${phrase}${truncated ? `; showing the first ${shown}` : ""}:`;
  return `Your Library has ${count} ${noun}${truncated ? `; showing the first ${shown}` : ""}:`;
}

function countSentence(input: PersonalDisplay, count: number): string {
  const { language, query } = input;
  const kind = kindWord(query, language);
  const activity = activityWord(query, language);
  const phrase = filterPhrase(query, language);
  const previous = input.query.scope === "previous";
  if (language === "zh") {
    if (phrase) return `${previous ? "上一条回答中，" : ""}${phrase}${activity ? `且${activity}` : ""}的${kind || "条目"}有 ${count} 条。`;
    if (kind || activity) return `${previous ? "上一条回答中，" : "资料库里"}有 ${count} 条${activity}${kind || "来源"}。`;
    return `${previous ? "上一条回答中有" : "资料库共"} ${count} 条保存来源。`;
  }
  const noun = `${kind || "record"}${count === 1 ? "" : "s"}${activity ? ` ${activity}` : ""}`;
  if (phrase) return `${previous ? "In the previous answer, " : ""}${count} ${noun} ${phrase}.`;
  if (kind || activity) return `${previous ? "In the previous answer, " : "Your Library has "}${count} ${noun}.`;
  return `${previous ? "The previous answer has " : "Your Library has "}${count} saved source${count === 1 ? "" : "s"}.`;
}

function roleSentence(item: SnapshotItem, language: AnswerLanguage): string {
  const paper = hasRole(item, "paper");
  const commentary = hasRole(item, "commentary");
  const abstract = hasRole(item, "abstract");
  const preview = hasRole(item, "preview");
  const message = hasRole(item, "message");
  if (commentary && !paper) {
    return pick(language, "这条记录是对原文的解读或评论，不是原文本身。", "This record is commentary on the original, not the original itself.");
  }
  if (paper && commentary) {
    return pick(language, "记录里既有原文内容，也有解读或评论。", "The record contains both the original material and commentary.");
  }
  if (paper) {
    return pick(language, "这条记录指向原文内容。", "This record points to the original material.");
  }
  if (abstract) {
    return pick(language, "这条记录只覆盖摘要，不是全文。", "This record covers the abstract, not the full text.");
  }
  if (preview) {
    return pick(language, "这条记录来自页面预览，不是原文全文。", "This record comes from a page preview, not the full original.");
  }
  if (message) {
    return pick(language, "这是对话里的消息记录，不是原文。", "This is a conversation message, not the original.");
  }
  return "";
}

function coverageSentence(item: SnapshotItem, language: AnswerLanguage): string {
  let chosen: ReadingActivity | null = null;
  for (const activity of item.activities) {
    if (activity.role === "paper" && activity.coverage !== "unknown") {
      chosen = activity;
      break;
    }
  }
  if (!chosen) {
    for (const activity of item.activities) {
      if (activity.coverage !== "unknown") {
        chosen = activity;
        break;
      }
    }
  }
  if (!chosen) return "";
  const coverage = coverageText(chosen, language);
  const period = language === "zh" ? "。" : ".";
  return coverage ? `${pick(language, "记录覆盖范围", "Record coverage")}${language === "zh" ? "：" : ": "}${coverage}${period}` : "";
}

function proofSentence(item: SnapshotItem, language: AnswerLanguage): string {
  const confirmed = item.activities.find((activity) => activity.kind === "confirmed-read" && activity.actor === "user") ?? null;
  const saved = item.activities.some((activity) => activity.kind === "saved" && activity.actor === "user");
  const discussed = item.activities.some((activity) => activity.kind === "discussed" && activity.actor === "user");
  const forwarded = item.activities.some((activity) => activity.kind === "forwarded" && activity.actor === "user");
  const bot = item.activities.some((activity) => activity.kind === "bot-read" || (activity.kind === "confirmed-read" && activity.actor === "vicbot"));
  const facts: string[] = [];
  if (confirmed) {
    const coverage = coverageText(confirmed, language);
    facts.push(coverage
      ? `${pick(language, "你本人确认读过", "You confirmed reading it")}${language === "zh" ? `（覆盖：${coverage}）` : ` (coverage: ${coverage})`}`
      : pick(language, "你本人确认读过", "You confirmed reading it"));
  }
  if (saved) facts.push(pick(language, "你保存过这条来源", "you saved this source"));
  if (forwarded) facts.push(pick(language, "你转发过这条来源", "you forwarded it"));
  if (discussed) facts.push(pick(language, "你讨论过这条记录", "you discussed it"));
  if (bot) facts.push(pick(language, "VicBot 获取过内容", "VicBot accessed it"));
  if (!facts.length) {
    return pick(language, "记录里没有能确认你本人读过原文的活动。", "The record has no activity that confirms you read the original yourself.");
  }
  const rendered = facts.map((value, index) => language === "en" && index === 0 ? capitalise(value) : value);
  if (confirmed) return `${rendered.join(pick(language, "；", "; "))}${language === "zh" ? "。" : "."}`;
  return `${rendered.join(pick(language, "；", "; "))}${pick(language, "；这些都不能确认你本人读过原文。", "; none of this confirms that you read the original yourself.")}`;
}

function detailText(input: PersonalDisplay): string {
  const language = input.language;
  if (!input.items.length) {
    const ordinal = input.query.ordinal;
    if (ordinal !== null) {
      return pick(language, `上一条回答里没有第 ${ordinal} 条可显示的记录。`, `There is no item ${ordinal} to show in the previous answer.`);
    }
    return pick(language, "没有找到可显示的条目。", "I found no record to show.");
  }
  let index = 0;
  const ordinal = input.query.ordinal;
  if (input.items.length > 1 && ordinal !== null) {
    if (ordinal < 1 || ordinal > input.items.length) {
      return pick(language, `上一条回答里没有第 ${ordinal} 条可显示的记录。`, `There is no item ${ordinal} to show in the previous answer.`);
    }
    index = ordinal - 1;
  }
  const item = input.items[index];
  if (!item) return pick(language, "没有找到可显示的条目。", "I found no record to show.");
  const record = recordOf(item, language);
  const traits = rowTraits(item, record.card, language, false);
  const lines: string[] = [
    `[${index + 1}] ${quotedTitle(item, language)}${traits.length ? parentheses(traits.join(pick(language, "；", "; ")), language) : ""}`,
  ];
  const summary = summaryLine(record, language);
  if (summary) lines.push(summary);
  const excerpt = excerptOf(item, language);
  const shownExcerpt = excerpt && !excerptIsDuplicate(record, excerpt) ? excerpt : "";
  if (shownExcerpt) lines.push(shownExcerpt);
  if (!summary && !shownExcerpt) {
    lines.push(pick(language, "记录里没有可直接引用的摘要、笔记或摘录，只有题录信息。", "The record has no summary, note or excerpt to quote; only its catalogue information is available."));
  }
  const role = roleSentence(item, language);
  if (role) lines.push(role);
  const coverage = coverageSentence(item, language);
  if (coverage) lines.push(coverage);
  lines.push(proofSentence(item, language));
  return lines.join("\n");
}

/** A source label for one grounded synthesis citation, in the host's own numbering order. */
export interface ClaimSourceLabelInput {
  kind: "work" | "record" | "correction";
  subject: string;
  /** The stable locator the grounding assigned, used only to label a message row. */
  evidenceId?: string;
}

/**
 * Render the readable label for one `PersonalClaimCitation`.
 *
 * A grounded claim already carries the host's source number; this function only names the record
 * behind that number. It never adds a second number and never invents a title.
 */
export function claimSourceLabel(input: ClaimSourceLabelInput, language: AnswerLanguage): string {
  const subject = oneLine(input.subject);
  if (input.kind === "correction") {
    const row = /^message:(\d+)$/u.exec(input.evidenceId ?? "")?.[1];
    return pick(language, `本次对话中的更正${row ? `（记录 ${row}）` : ""}`, `Correction in this conversation${row ? ` (record ${row})` : ""}`);
  }
  if (input.kind === "work") {
    const title = subject || pick(language, "未命名条目", "untitled item");
    if (language === "zh") return title.startsWith("《") && title.endsWith("》") ? title : `《${title}》`;
    return title.startsWith("“") && title.endsWith("”") ? title : `“${title}”`;
  }
  const row = /^message:(\d+)$/u.exec(input.evidenceId ?? "")?.[1];
  if (row) return pick(language, `消息 #${row}`, `message #${row}`);
  return `${pick(language, "记录", "record")}${language === "zh" ? "：" : " · "}${subject || pick(language, "记录", "record")}`;
}

/**
 * Render one personal answer as raw body text.
 *
 * The returned text contains `[n]` citations in the exact order of `input.items`, so the caller can
 * pass the same list to `buildAnswerPresentation`. It carries no source URL and no raw row id: those
 * belong to the source list that resolves the numbers.
 */
export function renderPersonalAnswer(input: PersonalDisplay): string {
  const language = input.language;
  if ((input.query.operation === "count" || input.query.format === "titles") && input.query.activity === "read" && !input.total) {
    return pick(language, "在可查的记录中，你本人确认读过的有 0 条。", "I found 0 matching records that you confirmed reading.") + (input.partial ? "\n\n" + partialNote(language) : "");
  }
  if (!input.items.length && (input.query.operation === "history" || input.query.activity === "read")) {
    const phrase = filterPhrase(input.query, language);
    const empty = input.emptyLibrary ? emptyLibraryText(language) + pick(language, "", " ") : "";
    const result = language === "zh"
      ? `在可查的记录里，我没有找到${phrase ? phrase + "的" : ""}阅读或收藏证据，无法判断你是否读过。`
      : `I found no reading or saved records${phrase ? " " + phrase : ""} in the available history. I can’t tell whether you read the material.`;
    return empty + result + (input.partial ? "\n\n" + partialNote(language) : "");
  }
  if (input.emptyLibrary && !input.items.length) return emptyLibraryText(language, input.query.operation === "count");
  const { query, items } = input;
  if (items.length && query.operation !== "count") {
    const rows = items.map((item, index) => `[${index + 1}] ${titleOf(item, language)}`);
    if (query.format === "titles") return rows.join("\n");
    if (query.format === "table") {
      const cell = (value: string) => oneLine(value).replaceAll("|", "\\|");
      return [pick(language, "| 资料 | 年份 | 记录 |", "| Work | Year | Evidence |"), "|---|---|---|",
        ...items.map((item, index) => `| ${cell(rows[index]!)} | ${item.year ?? "—"} | ${cell(statusFacts(item, language).join(", ")) || "—"} |`)].join("\n");
    }
    if (query.operation === "history" && query.scope === "previous" && !query.include.length && !items.some(hasConfirmedRead)) {
      const commentary = items.findIndex(item => hasRole(item, "commentary"));
      if (commentary >= 0 && items[commentary]?.activities.some(a => a.kind === "saved")) {
        return language === "zh"
          ? `记录能确认的是保存过这篇解读 [${commentary + 1}]。没有证据能确认你读过解读本身或原论文。`
          : `I can verify that the commentary was saved [${commentary + 1}]. I can’t confirm that you read either the commentary itself or the original paper.`;
      }
    }
    if (query.format === "brief" && query.operation !== "detail") {
      return [...rows, ...(query.activity === "read" ? items.map((item, index) => `[${index + 1}] ${proofSentence(item, language)}`) : [])].join("\n");
    }
  }
  if (input.query.operation === "detail") {
    const detail = detailText(input);
    return input.partial ? `${detail}\n\n${partialNote(language)}` : detail;
  }

  const count = countOf(input);
  if (!input.items.length) {
    if (input.query.operation === "count" && count > 0) {
      const answer = countSentence(input, count);
      return input.partial ? `${answer}\n\n${partialNote(language)}` : answer;
    }
    return zeroMatchText(input);
  }

  const lines: string[] = [];
  if (input.query.operation === "count") {
    lines.push(countSentence(input, count));
  } else {
    lines.push(listHeader(input, count));
    const withStatus = input.query.operation === "history" || input.query.operation === "reread" || input.query.activity !== "any";
    for (const [index, item] of input.items.entries()) lines.push(input.query.operation === "history"
      ? "\n" + historyRow(item, index, language) : listRow(item, index, language, withStatus));
  }

  const confirmed = input.items.map((item, index) => hasConfirmedRead(item) ? index + 1 : 0).filter((value) => value > 0);
  if (input.query.operation === "history") {
    if (!confirmed.length) {
      lines.unshift(noReadProofNote(language), "");
    } else if (confirmed.length < input.items.length) {
      const references = confirmed.map((value) => `[${value}]`).join(pick(language, "、", ", "));
      lines.push(language === "zh"
        ? `其中 ${references} 有你本人确认读过的记录；其余记录只有保存、转发、讨论、推荐或 VicBot 读取，不能算作你已读。`
        : `You confirmed reading ${references}; the other records only show saves, forwarding, discussion, recommendations or VicBot access, not your own reading.`);
    }
  } else if (input.query.activity === "read" && !confirmed.length) {
    lines.push("");
    lines.push(noReadProofNote(language));
  }
  if (input.query.operation !== "count" && input.query.operation !== "history") {
    if (lines.at(-1) !== "") lines.push("");
    lines.push(distinctionNote(language));
  }
  if (input.partial) {
    if (lines.at(-1) !== "") lines.push("");
    lines.push(partialNote(language));
  }
  return lines.join("\n").trim();
}
