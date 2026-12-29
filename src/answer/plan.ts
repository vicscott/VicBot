/**
 * One query plan for a Host answer.
 *
 * The plan records what the person asked for before any source is read: the intent, language, the
 * subject, the fields the answer must establish, where the objects should come from, the budget and
 * the parts of a complex question. It never grants access and never ranks a result. A reader may
 * narrow what it reads, but it may not silently change the question.
 *
 * The planner takes the structured decision as input. It does not read the message to discover an
 * intent, a field or a synonym: the semantic service decides those, and a caller that has no
 * structured decision does not get a guessed one. The one local operation is literal tokenization
 * of a subject the caller already supplied.
 */
import { literalTerms } from "./topic";
import type {
  AnswerField,
  AnswerIntent,
  AnswerLanguage,
  AnswerQueryPlan,
  AnswerSubquestion,
} from "./types";

const FIELD_ZH: Record<AnswerField, string> = {
  identity: "文献身份", title: "标题", venue: "期刊", year: "年份", doi: "DOI", abstract: "摘要",
  question: "研究问题", methods: "方法", data: "数据", sample: "样本量", findings: "发现",
  results: "结果", conclusions: "结论", limitations: "局限", activity: "阅读活动",
  recommendation: "推荐", "full-text": "全文",
};

const FIELD_EN: Record<AnswerField, string> = {
  identity: "identity", title: "title", venue: "venue", year: "year", doi: "DOI", abstract: "abstract",
  question: "research question", methods: "methods", data: "data", sample: "sample size", findings: "findings",
  results: "results", conclusions: "conclusions", limitations: "limitations", activity: "activity",
  recommendation: "recommendation", "full-text": "full text",
};

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function fieldName(field: AnswerField, language: AnswerLanguage): string {
  return language === "zh" ? FIELD_ZH[field] : FIELD_EN[field];
}

function decomposition(fields: readonly AnswerField[], compare: boolean, language: AnswerLanguage): AnswerSubquestion[] {
  if (!fields.length) return [];
  const parts: AnswerSubquestion[] = fields.map((field) => ({
    id: field,
    question: language === "zh"
      ? `每个对象在${fieldName(field, language)}上记录了什么？`
      : `What does each object record for ${fieldName(field, language)}?`,
    fields: [field],
  }));
  if (compare || fields.length > 1) {
    parts.push({
      id: "compare",
      question: language === "zh"
        ? `这些对象在${fields.map((field) => fieldName(field, language)).join("、")}上有何相同或不同？`
        : `Where do these objects agree or differ on ${fields.map((field) => fieldName(field, language)).join(", ")}?`,
      fields: [...fields],
    });
  }
  return parts;
}

export interface PlanOptions {
  language?: AnswerLanguage;
  now?: number;
  /** The grant is recorded for the plan, not applied here. */
  scopes?: readonly string[];
  grantRevision?: number;
  memoryEpoch?: string;
}

/**
 * The structured decision the planner consumes.
 *
 * `terms` and `expanded` are the caller's own words, not a local thesaurus: `expanded` is empty
 * unless the semantic service supplied equivalent spellings. `fields` and `timeRange` are equally
 * caller-owned; the planner never derives them from the message.
 */
export interface AnswerPlanInput {
  intent: AnswerIntent;
  /** The message as the person wrote it, for the snapshot and any synthesis brief. */
  original: string;
  subject?: string;
  terms?: readonly string[];
  expanded?: readonly string[];
  fields?: readonly AnswerField[];
  objectScope?: AnswerQueryPlan["objectScope"];
  objects?: readonly string[];
  /** True when the objects must be compared, not merely listed. */
  compare?: boolean;
  requiresSynthesis?: boolean;
  timeRange?: { from: number | null; to: number | null };
  language?: AnswerLanguage;
  now?: number;
  scopes?: readonly string[];
  grantRevision?: number;
  memoryEpoch?: string;
}

/** Build a plan from a structured decision. No field, synonym or intent is inferred from text. */
export function planAnswer(input: AnswerPlanInput, options: PlanOptions = {}): AnswerQueryPlan {
  const original = clean(input.original);
  const language = options.language ?? input.language ?? (/[\u3400-\u9fff]/u.test(original) ? "zh" : "en");
  const now = options.now ?? input.now ?? Date.now();
  const subject = clean(input.subject ?? "") || original;
  const terms = [...new Set(input.terms ?? literalTerms(subject))];
  const expanded = [...new Set(input.expanded ?? [])];
  const fields = [...new Set(input.fields ?? [])];
  const objectScope = input.objectScope ?? "none";
  const objects = [...(input.objects ?? (objectScope === "recent-list" ? ["recent-list"] : subject ? [subject] : []))];
  const compare = input.compare === true;
  return {
    requestId: `plan-${new Bun.CryptoHasher("sha256").update(JSON.stringify([original, language, now, input.intent])).digest("hex").slice(0, 12)}`,
    intent: input.intent,
    language,
    original,
    subject,
    terms,
    expanded,
    objects,
    objectScope,
    fields,
    decomposition: decomposition(fields, compare, language),
    requiresSynthesis: input.requiresSynthesis ?? (input.intent === "research" && compare),
    timeRange: input.timeRange ?? { from: null, to: null },
    scopes: [...(options.scopes ?? input.scopes ?? [])],
    grantRevision: options.grantRevision ?? input.grantRevision ?? 0,
    memoryEpoch: options.memoryEpoch ?? input.memoryEpoch ?? "",
    budget: input.intent === "research"
      ? { candidates: 240, results: 8, chars: 7000 }
      : { candidates: 200, results: 12, chars: 6000 },
  };
}
