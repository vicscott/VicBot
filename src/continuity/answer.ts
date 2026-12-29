import type { RetrievalHit, RetrieveSourceReport } from "../knowledge/retrieve";

/**
 * An L2 answer: what the record says, with the places it says it.
 *
 * This is the one answer that must not be a paraphrase. A knowledge question with no recent round to
 * recall is answered from the wiki, the archive, the saved sources and the concepts a person
 * confirmed — and every line carries the identifier a reader can open. If the record does not contain
 * it, there is no L2 answer at all: the question becomes work, not a plausible sentence.
 */

const LABEL: Record<RetrievalHit["kind"], { zh: string; en: string }> = {
  wiki: { zh: "整理结论", en: "Our notes" },
  note: { zh: "长期笔记", en: "Long-term note" },
  concept: { zh: "已确认概念", en: "Confirmed term" },
  source: { zh: "资料来源", en: "Source" },
  message: { zh: "当时的原话", en: "What was said" },
};

/** Validate numeric evidence only when the caller requested a quantity. */
export function supportsQuestion(hit: RetrievalHit, request: {quantity?: string; history?: boolean}): boolean {
  if (!request.quantity) return true;
  const historyQuestion = request.history === true;
  if (hit.kind === "wiki" && !historyQuestion) return false;
  if (hit.state === "partial") return false;
  if (hit.state === "superseded" && !historyQuestion) return false;
  const body = hit.snippet ?? "";
  if (!body) return false;
  // A quantity question is answered only by a sentence that *states* the figure. A threshold, a
  // follow-up duration, a year, an unresolved question and a count of what was removed are all
  // numbers in a cohort report, and none of them is the sample size.
  // Keep the wording of the source intact. Normalize thousands separators for matching only.
  const normalized = body.replace(/(?<![\d.,])\d{1,3}(?:,\d{3})+(?!\d|[.,]\d)/gu, (n) => n.replaceAll(",", ""));
  return normalized.split(/[。！!；;\n]|(?<=\.)\s+/u).some((clause) => {
    if (/[?？]|吗|是否|待定|尚未确定|未确认|暂不采用|作废|待确认|建议|考虑改|可以试|not yet confirmed|should we|\b(?:suggest|recommend|propose)(?:s|ed|ing)?\b/iu.test(clause)) return false;
    // Do not mistake exclusions or losses for enrollment. Check each count separately so a later
    // explicit total in “排除 3 例后最终纳入 46 人” is still usable.
    const counts = /(?:^|[^\w.])n\s*=\s*\d{1,7}|(?:样本量|样本数|例数|受试者数|sample (?:size|count))\s*(?:确定为|定为|改为|采用|为|是|[:：=]|was|is|of)?\s*\d{1,7}|(?:^|现在按|共[计有]?|合计|纳入|入组|样本量|招募|enrolled|included|total of)\s*\d{1,7}\s*(?:例|人|名(?:患者|受试者|参与者|志愿者)|(?:patients|participants|subjects)\b)/giu;
    const part = clause.trim();
    for (const match of part.matchAll(counts)) {
      const end = match.index + match[0].length;
      if (/^(?:\d|[.,]\d|\s*[%％年月周天])/u.test(part.slice(end))) continue;
      const before = part.slice(0, match.index + match[0].search(/\d/u));
      const after = part.slice(end);
      if (/(?:不[是为]|并非|未(?:能|被)?(?:纳入|入组|招募)|没有|排除|剔除|失访|\bnot\b|excluded)[^\d，。,]{0,16}$/iu.test(before)) continue;
      if (/^\s*(?:人|例)?\s*(?:未入组|未纳入|失访|退出|被?排除|被?剔除|were excluded|lost to follow-up)/iu.test(after)) continue;
      return true;
    }
    return false;
  });
}

function firstLine(text: string, max = 220): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function attribution(hit: RetrievalHit, language: "zh" | "en"): string {
  const evidence = hit.evidence;
  if (evidence?.record === "message") {
    if (evidence.origin === "host") return language === "zh" ? "VicBot 当时的回复" : "Earlier VicBot response";
    return language === "zh" ? "你的原话" : "Your words";
  }
  if (evidence?.record === "note") {
    const labels = {
      person: ["你的笔记", "Your note"], model: ["模型整理的笔记", "Model-generated note"],
      plugin: ["插件提供的笔记", "Plugin note"], external: ["导入的笔记", "Imported note"],
      legacy: ["来源未标明的笔记", "Note of unknown origin"],
    } as const;
    return labels[evidence.origin][language === "zh" ? 0 : 1];
  }
  if (evidence?.record === "wiki") {
    return language === "zh" ? "整理结论（本次未对照原始资料）" : "Wiki summary (not checked against original material here)";
  }
  return LABEL[hit.kind][language];
}

/** Equal text is only interchangeable within the same provenance and state. */
interface Entry {
  hit: RetrievalHit;
  refs: string[];
}

function groupQuotes(hits: RetrievalHit[]): Entry[] {
  const groups: Entry[] = [];
  const byWords = new Map<string, Entry>();
  for (const hit of hits) {
    const words = (hit.snippet ?? "").replace(/\s+/gu, " ").trim();
    // A partial or superseded record must not inherit another record's stronger status.
    const memory = hit.kind === "note" || hit.kind === "message";
    const person = memory && hit.evidence?.origin === "person" && (hit.state === "current" || hit.state === "verbatim");
    const row = person && (hit.kind === "message" ? hit.id : hit.links?.find(link => link.targetId.startsWith("thread:"))?.targetId);
    const key = row ? JSON.stringify(["person", row, words])
      : JSON.stringify([memory && !hit.evidence ? "legacy-memory" : hit.kind, hit.state, hit.scope, hit.evidence, hit.links, words]);
    const seen = words ? byWords.get(key) : undefined;
    if (seen) {
      if (hit.ref && !seen.refs.includes(hit.ref)) seen.refs.push(hit.ref);
      continue;
    }
    const entry: Entry = { hit, refs: hit.ref ? [hit.ref] : [] };
    if (words) byWords.set(key, entry);
    groups.push(entry);
  }
  return groups;
}

function itemLines(entries: Entry[], language: "zh" | "en", citeEach = false): string[] {
  return entries.map((entry, index) => {
    const hit = entry.hit;
    const label = attribution(hit, language);
    const state = hit.state === "superseded" ? (language === "zh" ? "（已更正，仅供追溯）" : " (superseded)")
      : hit.state !== "partial" ? "" : hit.kind === "source" ? (language === "zh" ? "（链接未能读取）" : " (link unavailable)")
      : language === "zh" ? "（来源部分撤回）" : " (some evidence withdrawn)";
    const citation = citeEach && hit.kind === "message"
      ? ` (${language === "zh" ? "消息" : "message"} ${entry.refs.map(ref => `#${ref}`).join(", ")})` : "";
    return `${index + 1}. ${label}：${hit.title}${state}${citation}\n   ${firstLine(hit.snippet)}`;
  });
}

/** The sentence that must accompany a partial sweep, in the person's language. */
export function retrievalGapSentence(reports: readonly RetrieveSourceReport[], language: "zh" | "en"): string {
  const gaps = reports.filter((report) => report.status !== "complete");
  if (!gaps.length) return "";
  const label = (source: RetrieveSourceReport["source"]): string => language === "zh"
    ? ({ wiki: "整理结论", notes: "长期笔记", concepts: "已确认概念", graph: "知识图谱", archive: "对话记录", library: "资料库" } as Record<string, string>)[source] ?? source
    : source;
  const reason = (report: RetrieveSourceReport): string => language === "zh"
    ? report.status === "denied" ? "无权读取"
      : report.status === "unavailable" ? "暂不可用"
        : report.status === "not-attempted" ? "本次未开始"
          : "只完成部分检索"
    : report.status;
  const list = gaps.map((report) => `${label(report.source)}（${reason(report)}${report.detail ? `：${report.detail}` : ""}）`);
  return language === "zh"
    ? `本次未完成或不可读的部分：${list.join("；")}。以下是已经读到的内容，不代表记录里没有其他内容。`
    : `Not completed or unreadable this time: ${list.join("; ")}. What follows is what was read; it does not mean the record holds nothing else.`;
}

export function renderRetrievalAnswer(hits: RetrievalHit[], language: "zh" | "en", sourceReports: readonly RetrieveSourceReport[] = []): string {
  const top = groupQuotes(hits).slice(0, 3);
  if (!top.length) return "";
  const samples = top.filter(({ hit }) => hit.kind === "message" && hit.state === "verbatim" &&
    hit.scope.startsWith("conv:") && /(?:样本量|例数|现在按)\D{0,12}\d/u.test(hit.snippet));
  const ambiguous = samples.some(({ hit }) => samples.some(({ hit: other }) =>
    hit.scope !== other.scope && hit.title === other.title && hit.snippet !== other.snippet));
  const head = ambiguous
    ? (language === "zh" ? "不同会话里有同名研究。请确认你指的是哪一项。"
      : "Several conversations use the same study name. Which one do you mean?")
    : language === "zh"
      ? `记录里有这些，不是我凭印象说的：`
      : `Here is what the record says, with where it says it:`;
  const refs = [...new Set(top.flatMap((entry) => entry.refs))];
  const tail =
    language === "zh"
      ? `\n\n来源：${refs.join("、")}\n要展开某一条，或者让我据此做下一步，告诉我编号。`
      : `\n\nSources: ${refs.join(", ")}\nTell me a number to open one, or what to do next with it.`;
  const gap = retrievalGapSentence(sourceReports, language);
  return `${head}\n\n${itemLines(top, language, ambiguous).join("\n")}${gap ? `\n\n${gap}` : ""}${tail}`;
}

/**
 * The answer when the record has nothing that answers the question.
 *
 * Saying nothing at all was the old behaviour and it hid a real problem: retrieval did find
 * something, so "no answer" and "an answer about something else" looked the same from the outside.
 * This says which it is, names the nearest records with their identifiers, and never dresses them up
 * as the reply. The words are the whole point: the person asked a question and is owed an admission,
 * not a quotation of the nearest sentence that mentions the project.
 */
export function renderGapAnswer(hits: RetrievalHit[], language: "zh" | "en", asked: string | null, sourceReports: readonly RetrieveSourceReport[] = []): string {
  const top = groupQuotes(hits).slice(0, 3);
  if (!top.length) return "";
  const refs = [...new Set(top.flatMap((entry) => entry.refs))];
  const head =
    language === "zh"
      ? asked
        ? `记录里没有能回答"${asked}"的内容，只有这些相关记录：`
        : `记录里没有能回答这个问题的内容，只有这些相关记录：`
      : asked
        ? `Nothing in the record answers "${asked}". The closest it comes:`
        : `Nothing in the record answers this. The closest it comes:`;
  const tail =
    language === "zh"
      ? `\n\n来源：${refs.join("、")}\n这些记录不足以确认你问的值。要我直接去查，说一声。`
      : `\n\nSources: ${refs.join(", ")}\nThese records do not establish the value you asked for. Say the word and I will go and look.`;
  const gap = retrievalGapSentence(sourceReports, language);
  return `${head}\n\n${itemLines(top, language).join("\n")}${gap ? `\n\n${gap}` : ""}${tail}`;
}
