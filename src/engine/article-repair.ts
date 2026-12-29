import type { ArticleLanguage } from "../article-brief";
import * as articleUnderstanding from "../article-understanding";
import { db } from "../store";
import type { ArticleEvidence, Task } from "../types";

/**
 * The evidence check runs on the model's structured reading. A failed check is not a reason to ask
 * for a generic verdict: the reading itself is the deliverable. This module owns the one bounded
 * repair turn and the safe, user-facing failure reason that follows it.
 */
export type ArticleEvidenceFailureCode =
  | "missing-output"
  | "missing-source"
  | "missing-evidence"
  | "source-changed"
  | "invalid-json"
  | "unknown-evidence-id"
  | "missing-evidence-id"
  | "incomplete-evidence"
  | "empty-reading"
  | "invalid-shape";

/** The graded levels a reading may be delivered at. `unavailable` is a failure, not a deliverable. */
export type ArticleDeliveryLevel = "complete" | "partial" | "summary_only" | "unavailable";

export interface ArticleReadingGrade {
  deliveryLevel?: ArticleDeliveryLevel;
  omittedFields?: string[];
}

export interface ArticleEvidenceDiagnosis {
  code: ArticleEvidenceFailureCode;
  /** Whether one bounded correction can address this failure. */
  repairable: boolean;
  /** A safe, specific statement of what failed, for the repair prompt. */
  problem: string;
  /** A safe reason to show the person when the reading is rejected. */
  userReason: string;
}

const MISSING_SOURCE = /no linked saved article|no longer exists|no saved article evidence to check|no article evidence was supplied/i;
const SOURCE_CHANGED = /saved article source changed|saved article changed|different saved article|article source changed|reading source changed/i;
const NOT_JSON = /must be a JSON object|was not JSON|incomplete JSON object/i;
const INCOMPLETE_EVIDENCE = /did not inspect every saved evidence excerpt/i;
const EMPTY_READING = /contains no supported reading and no explicit gaps|no (?:substantive|supported|trustworthy) (?:summary|reading|core|findings)|no usable summary/i;

function fieldOf(detail: string): string {
  return /^([A-Za-z][A-Za-z0-9_.]*)/.exec(detail)?.[1] ?? "";
}

function say(language: ArticleLanguage, zh: string, en: string): string {
  return language === "zh" ? zh : en;
}

/** The saved evidence ids this task may legitimately cite. Empty means there is nothing to repair. */
export function articleEvidenceIds(task: Task): string[] {
  const sourceId = articleReadingSourceId(task);
  if (!sourceId) return [];
  return (db().savedSource(sourceId)?.articleEvidence ?? []).map((item) => item.id);
}

/**
 * The source a structured reading answers for. `articleSourceId` is the prepared source and
 * `articleUnderstanding` is what the evidence check reads; callers must reject the pair with
 * {@link articleReadingSourceConflict} rather than guessing which one is current.
 */
export function articleReadingSourceId(task: Task): string | null {
  const understanding = task.meta.articleUnderstanding?.trim() ?? "";
  const source = task.meta.articleSourceId?.trim() ?? "";
  return understanding || source || null;
}

export function articleReadingSourceConflict(task: Task): boolean {
  const understanding = task.meta.articleUnderstanding?.trim() ?? "";
  const source = task.meta.articleSourceId?.trim() ?? "";
  return !!understanding && !!source && understanding !== source;
}

/**
 * The delivery label is diagnostic metadata for the capability; it is never a substitute for the
 * evidence check's decision. An older tree has no grader, and a grader error must not turn a valid
 * reading into a failed delivery, so both cases simply leave the label unknown.
 */
export function articleDeliveryGrade(task: Task, result: string | null): ArticleReadingGrade | null {
  const sourceId = articleReadingSourceId(task);
  if (!sourceId) return null;
  const grade = (articleUnderstanding as unknown as {
    gradeArticleUnderstanding?: (text: string, evidence: ArticleEvidence[]) => {
      deliveryLevel?: ArticleDeliveryLevel;
      omittedFields?: string[];
    };
  }).gradeArticleUnderstanding;
  if (!grade) return null;
  try {
    const evidence = db().savedSource(sourceId)?.articleEvidence ?? [];
    if (!evidence.length) return null;
    const graded = grade(result ?? "", evidence);
    return {
      ...(graded.deliveryLevel ? { deliveryLevel: graded.deliveryLevel } : {}),
      ...(graded.omittedFields?.length ? { omittedFields: graded.omittedFields } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Classifies the evidence check's detail without copying model output or protocol text back to the
 * person. The detail itself stays in the internal record; only this diagnosis reaches the prompt and
 * the failure report.
 */
export function diagnoseArticleEvidence(
  language: ArticleLanguage,
  result: string | null,
  detail: string,
  evidenceIds: string[],
): ArticleEvidenceDiagnosis {
  if (!result?.trim()) {
    return {
      code: "missing-output",
      repairable: false,
      problem: say(language, "没有返回结构化解读", "no structured reading was returned"),
      userReason: say(
        language,
        "模型没有返回结构化解读，任务已停止。请重试。",
        "The model returned no structured reading, so the task stopped. Please try again.",
      ),
    };
  }
  if (SOURCE_CHANGED.test(detail)) {
    return {
      code: "source-changed",
      repairable: false,
      problem: say(language, "阅读的资料来源已更换", "the saved article source changed"),
      userReason: say(
        language,
        "这篇资料的来源已更换，旧解读不能再用于新的资料。请重新发起阅读。",
        "The saved article changed while the reading was running, so the old reading cannot be used for the new source. Start the reading again.",
      ),
    };
  }
  if (MISSING_SOURCE.test(detail) || !evidenceIds.length) {
    return {
      code: evidenceIds.length ? "missing-source" : "missing-evidence",
      repairable: false,
      problem: say(language, "没有可核对的已保存证据", "no saved evidence is available to check"),
      userReason: say(
        language,
        "这篇资料没有可核对的已保存证据，无法生成可靠解读。请重新提交原文后再试。",
        "This source has no saved evidence to check, so a reliable reading cannot be produced. Submit the source again and retry.",
      ),
    };
  }
  if (INCOMPLETE_EVIDENCE.test(detail)) {
    return {
      code: "incomplete-evidence",
      repairable: true,
      problem: say(
        language,
        "没有列出全部已提供的证据编号",
        "the reading did not list every supplied evidence id",
      ),
      userReason: say(
        language,
        "结构化解读没有核对全部已保存证据，已停止。请重试。",
        "The structured reading did not cover every saved excerpt, so it stopped. Please try again.",
      ),
    };
  }
  if (EMPTY_READING.test(detail)) {
    return {
      code: "empty-reading",
      repairable: true,
      problem: say(
        language,
        "没有任何有证据支持的内容，也没有声明缺失信息",
        "the reading has no evidence-supported content and no declared gaps",
      ),
      userReason: say(
        language,
        "结构化解读没有产生足以交付的可信摘要或研究发现，已停止。请补充原文或重试。",
        "The structured reading produced no trustworthy summary or findings to deliver, so it stopped. Add the source text or try again.",
      ),
    };
  }
  if (NOT_JSON.test(detail)) {
    return {
      code: "invalid-json",
      repairable: true,
      problem: say(language, "输出不是单个有效 JSON 对象", "the output is not one valid JSON object"),
      userReason: say(
        language,
        "结构化解读没有返回有效的 JSON，已停止。请重试。",
        "The structured reading did not return valid JSON, so it stopped. Please try again.",
      ),
    };
  }
  if (/names unknown evidence id/i.test(detail)) {
    const field = fieldOf(detail);
    return {
      code: "unknown-evidence-id",
      repairable: true,
      problem: say(
        language,
        `${field || "某字段"} 引用了未提供的证据编号`,
        `${field || "a field"} cites an evidence id that was not supplied`,
      ),
      userReason: say(
        language,
        "结构化解读引用了未提供的证据编号，已停止。请重试。",
        "The structured reading cited an evidence id that was not supplied, so it stopped. Please try again.",
      ),
    };
  }
  if (/has no evidence id/i.test(detail)) {
    const field = fieldOf(detail) || (/(data|entity) description has no evidence id/i.exec(detail)?.[1] ?? "");
    return {
      code: "missing-evidence-id",
      repairable: true,
      problem: say(
        language,
        `${field || "某项内容"} 没有引用证据编号`,
        `${field || "a claim"} cites no evidence id`,
      ),
      userReason: say(
        language,
        "结构化解读有内容没有引用证据编号，已停止。请重试。",
        "Part of the structured reading cited no evidence id, so it stopped. Please try again.",
      ),
    };
  }
  return {
    code: "invalid-shape",
    repairable: true,
    problem: say(
      language,
      `${fieldOf(detail) || "结构化 JSON"} 的结构不符合要求`,
      `${fieldOf(detail) || "The structured JSON"} does not have the required shape`,
    ),
    userReason: say(
      language,
      "结构化解读没有通过证据核对，已停止。请重试。",
      "The structured reading did not pass the evidence check, so it stopped. Please try again.",
    ),
  };
}

/**
 * The only instruction a structured-reading turn may end on, including a read-only shared workspace
 * where the generic engine would otherwise add a tag-only verdict request. The global role template
 * still mentions verdicts, so this explicitly overrides it.
 */
export function articleReadingJsonAsk(language: ArticleLanguage): string {
  return language === "zh"
    ? "忽略前面任何要求提交 verdict 的说明。只返回一个有效的结构化解读 JSON 对象；不要写 <verdict> 标签、verdict.json 或任何其他协议标记。JSON 对象就是全部回答。"
    : "Ignore any earlier instruction to file a verdict. Return only one valid structured-reading JSON object. Do not write a <verdict> tag, verdict.json or any other protocol marker. The JSON object is the whole answer.";
}

/**
 * The one repair turn. It names the safe failure and the only evidence ids that may be cited; it
 * explicitly forbids inventing ids and a generic verdict. The rejected output is supplied as
 * untrusted previous-run material, never as an accepted answer.
 */
export function articleRepairInstruction(
  language: ArticleLanguage,
  diagnosis: ArticleEvidenceDiagnosis,
  evidenceIds: string[],
): { ask: string; text: string } {
  const ids = evidenceIds.join(", ");
  if (language === "zh") {
    return {
      ask: articleReadingJsonAsk(language),
      text: [
        "## 结构化解读修复（仅一次）",
        `上一轮结构化解读未通过证据校验：${diagnosis.problem}。`,
        `可引用的证据编号只有：${ids}。`,
        "请只依据上方已提供的编号证据，返回一个修正后的 JSON 对象。保留有证据支持的内容，只修复上面指出的问题；没有证据编号的实体、作者或单位必须删除、留空或写入 gaps，不得补造编号。",
        "如果无法在不编造的前提下修复完整解读，就返回一个只包含有证据支持内容的最小 JSON：至少一句 summary，或 findings，并把无法核实的内容写入 gaps。",
        "不要为了补全覆盖而在顶层 evidenceIds 中列出未实际使用的编号，也不要把上一轮未通过校验的内容原样带回来。",
        "不要猜测、补造或盲填证据编号；没有证据支持的内容必须删除，或把缺失信息写入 gaps。",
        "不要写 <verdict> 标签或 verdict.json。JSON 对象就是全部回答。",
      ].join("\n"),
    };
  }
  return {
    ask: articleReadingJsonAsk(language),
    text: [
      "## Structured reading repair (one attempt only)",
      `The previous structured reading failed its evidence check: ${diagnosis.problem}.`,
      `The only evidence ids that may be cited are: ${ids}.`,
      "Use only the numbered evidence supplied above and return one corrected JSON object. Keep what is supported and fix only what the error names. An entity, author or affiliation with no evidence id must be removed, left empty or recorded in gaps; never invent an id.",
      "If the full reading cannot be repaired without inventing content, return the smallest supported JSON instead: at least one summary sentence, or findings, with everything unverified in gaps.",
      "Do not list an evidence id you did not actually use just to complete coverage, and do not carry the rejected fields back unchanged.",
      "Do not guess, complete or invent an evidence id. Remove unsupported content, or put the missing information in gaps.",
      "Do not write a <verdict> tag or verdict.json. The JSON object is the whole answer.",
    ].join("\n"),
  };
}
