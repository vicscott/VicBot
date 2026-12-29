/**
 * Whether the record is enough to answer, and what is missing if it is not.
 *
 * The verdict is about the asked field and the coverage of the evidence, not about how many rows came
 * back. A single reliable bibliographic record can answer "what is the DOI"; several similar snippets
 * cannot prove what a paper's methods were. A source that never finished is a gap, never a zero.
 */
import type {
  AnswerField,
  AnswerFieldEvidence,
  AnswerFieldMap,
  AnswerFieldSufficiency,
  AnswerItem,
  AnswerObjectSufficiency,
  AnswerSourceStatus,
  AnswerSufficiency,
} from "./types";
import { normalizeTitle } from "./topic";
import { itemCitations } from "./fields";

export interface SufficiencyInput {
  items: readonly AnswerItem[];
  recommendations: readonly AnswerItem[];
  sourceStatus: readonly AnswerSourceStatus[];
  /** A source that returned partial rows because its index is disabled or timed out. */
  askedCoverage?: "metadata" | "abstract" | "methods" | "history" | "count" | "read";
  /** The fields the question asked. When present, sufficiency is judged per object and field. */
  fields?: readonly AnswerField[];
  language?: "zh" | "en";
}

export function assessSufficiency(input: SufficiencyInput): AnswerSufficiency {
  if (input.fields?.length) {
    const detail = assessFieldSufficiency([...input.items, ...input.recommendations], input.fields, input.sourceStatus, input.language ?? "en");
    return {
      verdict: detail.verdict,
      reason: detail.reason,
      gaps: detail.gaps,
      ...(detail.fieldDetail ? { fieldDetail: detail.fieldDetail } : {}),
    };
  }
  const gaps: string[] = [];
  for (const source of input.sourceStatus) {
    if (source.status === "partial") gaps.push(`${source.source} finished partially${source.detail ? `: ${source.detail}` : ""}`);
    if (source.status === "unavailable") gaps.push(`${source.source} was unavailable${source.detail ? `: ${source.detail}` : ""}`);
    if (source.status === "denied") gaps.push(`${source.source} was not readable with this authorization`);
  }
  const direct = input.items.filter((item) => item.relevance === "direct");
  const indirect = input.items.filter((item) => item.relevance !== "direct");
  if (!input.items.length && !input.recommendations.length) {
    return {
      verdict: gaps.length ? "partial" : "insufficient",
      reason: gaps.length ? "nothing was found in the sources that finished" : "no authorized record matched",
      gaps,
    };
  }
  if (!direct.length) {
    return {
      verdict: "partial",
      reason: indirect.length ? "only indirect or background material matched" : "only recommendations matched",
      gaps: [...gaps, indirect.length ? "no direct study or saved source" : "recommendations are not reading"],
    };
  }
  // Coverage is part of sufficiency. A metadata-only row cannot answer a methods question even when
  // its title is an exact match.
  if (input.askedCoverage === "methods") {
    const covered = direct.some((item) => item.activities.some((activity) => activity.coverage === "excerpt" || activity.coverage === "full"));
    if (!covered) gaps.push("only metadata or abstract coverage is available");
  }
  const conflicted = direct.some((item) => item.state === "partial");
  if (conflicted) gaps.push("at least one source is partially unavailable");
  return {
    verdict: gaps.length ? "partial" : "sufficient",
    reason: gaps.length ? "the answer can be given, with the gaps stated" : "the authorized record covers the question",
    gaps,
  };
}

/** The sentence a partial answer must carry, in the person's language. */
export function gapSentence(gaps: readonly string[], language: "zh" | "en"): string {
  if (!gaps.length) return "";
  return language === "zh"
    ? `本次未完成或不可读的部分：${gaps.join("；")}。以下是已经读到的内容，不代表记录里没有其他内容。`
    : `Not completed or unreadable this time: ${gaps.join("; ")}. What follows is what was read; it does not mean the record holds nothing else.`;
}

export type SynthesisCause = "conflicting-evidence" | "uncertain-identity";

export interface SynthesisNeed {
  cause: SynthesisCause;
  /** The titles whose records cannot be reconciled by listing alone. */
  titles: string[];
}

/**
 * When a plain list is no longer a reliable answer.
 *
 * The answer path may only list what it read. Two rows with the same title but different identifiers
 * leave open whether they are one paper or two; one identifier with different years or venues is a
 * genuine contradiction. Those cases need a model's judgement. A missing source, an indirect hit, or
 * a short list is not a contradiction and must stay a direct, sourced answer.
 */
export function assessSynthesisNeed(items: readonly AnswerItem[]): SynthesisNeed | null {
  const direct = items.filter((item) => !item.recommendationOnly && item.relevance === "direct" && item.state !== "withdrawn");
  if (direct.length < 2) return null;

  const byTitle = new Map<string, AnswerItem[]>();
  for (const item of direct) {
    const title = normalizeTitle(item.title);
    if (!title) continue;
    const group = byTitle.get(title);
    if (group) group.push(item);
    else byTitle.set(title, [item]);
  }
  for (const group of byTitle.values()) {
    if (group.length < 2) continue;
    if (conflictingCatalog(group)) return { cause: "conflicting-evidence", titles: group.map((item) => item.title) };
    const identities = distinct(group.map((item) => item.identity.verified ? `${item.identity.kind}:${item.identity.value}` : null));
    // Several verified rows with one identifier are a duplicate of one record, not an uncertainty.
    if (identities.size <= 1 && group.every((item) => item.identity.verified)) continue;
    return { cause: "uncertain-identity", titles: group.map((item) => item.title) };
  }

  const byIdentity = new Map<string, AnswerItem[]>();
  for (const item of direct) {
    if (!item.identity.verified) continue;
    const key = `${item.identity.kind}:${item.identity.value.toLowerCase()}`;
    const group = byIdentity.get(key);
    if (group) group.push(item);
    else byIdentity.set(key, [item]);
  }
  for (const group of byIdentity.values()) {
    if (group.length >= 2 && conflictingCatalog(group)) {
      return { cause: "conflicting-evidence", titles: group.map((item) => item.title) };
    }
  }
  return null;
}

function distinct(values: readonly (string | number | null | undefined)[], normalize: (value: string) => string = (value) => value.trim().toLowerCase()): Set<string> {
  return new Set(values.filter((value): value is string | number => value !== null && value !== undefined && String(value).trim() !== "").map((value) => normalize(String(value))));
}

function conflictingCatalog(group: readonly AnswerItem[]): boolean {
  return distinct(group.map((item) => item.year)).size > 1 || distinct(group.map((item) => item.venue)).size > 1;
}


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

export function fieldName(field: AnswerField, language: "zh" | "en"): string {
  return language === "zh" ? FIELD_ZH[field] : FIELD_EN[field];
}

/** The fields a value must actually quote source text to answer, rather than a list or a title. */
const CONTENT_FIELDS: readonly AnswerField[] = [
  "question", "methods", "data", "sample", "findings", "results", "conclusions", "limitations", "full-text",
];

/** The fallback evidence for readers and older snapshots that predate field maps. */
function fallbackField(item: AnswerItem, field: AnswerField): AnswerFieldEvidence {
  const citations = itemCitations(item, "zh");
  const sourced = (value: string, basis: string, coverage?: AnswerFieldEvidence["coverage"]): AnswerFieldEvidence => ({
    status: "sourced", basis, value, evidenceIds: [], citations, coverage,
  });
  const none = (basis: string): AnswerFieldEvidence => ({ status: "missing", basis, evidenceIds: [], citations: [] });
  switch (field) {
    case "identity":
      return item.identity.verified ? sourced(item.identity.value, `verified ${item.identity.kind}`) : none("only a title candidate is available");
    case "title": return item.title ? sourced(item.title, "the record states a title") : none("no title");
    case "venue": return item.venue ? sourced(item.venue, "the record states a venue") : none("no venue");
    case "year": return item.year != null ? sourced(String(item.year), "the record states a year") : none("no year");
    case "doi": return item.identity.kind === "doi" && item.identity.verified ? sourced(item.identity.value, "verified DOI") : none("no verified DOI");
    case "activity":
      return item.activities.length
        ? {
            status: "sourced",
            basis: "the record contains this activity",
            value: item.activities.map((activity) => activity.kind).join(", "),
            evidenceIds: item.activities.map((activity) => activity.evidenceId),
            citations,
            coverage: item.activities.some((activity) => activity.coverage === "full") ? "full" : "metadata",
          }
        : none("no activity recorded");
    case "recommendation":
      return item.recommendationOnly || item.activities.some((activity) => activity.kind === "recommended")
        ? sourced("recommended", "a recommendation is not a reading")
        : none("not a recommendation");
    default:
      return none("the record does not carry this field");
  }
}

/**
 * Judge one object against the fields the question asked.
 *
 * The object can be sufficient at one level and not at another. A verified DOI answers `doi`; it says
 * nothing about `methods`. A model reading that states a method is `reported`, and a methods answer
 * that needs a source quote is therefore partial, never sufficient.
 */
export function assessObjectSufficiency(item: AnswerItem, fields: readonly AnswerField[]): AnswerObjectSufficiency {
  const map: AnswerFieldMap = { ...(item.fields ?? {}) };
  const missing: AnswerField[] = [];
  const conflicts: string[] = [];
  const uncertainties: string[] = [];
  const citations = new Set<string>();
  for (const field of fields) {
    const found = map[field] ?? fallbackField(item, field);
    map[field] = found;
    for (const citation of found.citations) citations.add(citation);
    if (found.status === "conflicted") conflicts.push(`${field}: conflicting values`);
    if (found.status === "missing" || found.status === "unread") missing.push(field);
    if (found.status === "reported") uncertainties.push(`${field}: stated by a reading, not quoted from the source`);
    if (!item.identity.verified && field === "identity") uncertainties.push("identity rests on a title");
    if (item.state === "partial") uncertainties.push("part of the source is unavailable");
    if (item.state === "withdrawn") uncertainties.push("the source was withdrawn");
  }
  const statuses = fields.map((field) => map[field]?.status ?? "missing");
  const any = statuses.some((status) => status === "sourced" || status === "reported");
  const all = fields.length === 0 || statuses.every((status) => status === "sourced");
  const verdict: AnswerObjectSufficiency["verdict"] = all ? "sufficient" : any ? "partial" : "insufficient";
  return {
    key: item.key,
    title: item.title,
    verdict,
    fields: map,
    missing: [...new Set(missing)],
    conflicts: [...new Set(conflicts)],
    uncertainties: [...new Set(uncertainties)],
    citations: [...citations],
  };
}

function isContent(field: AnswerField): boolean {
  return CONTENT_FIELDS.includes(field);
}

/**
 * Judge every object on every asked field, and keep the reasons separate.
 *
 * A missing field on one object is not a missing object. An unread source is not an absent field. The
 * aggregate verdict is sufficient only when each object's value is `sourced`; otherwise the caller
 * either answers the part it has or hands the packet to synthesis with the gaps named.
 */
export function assessFieldSufficiency(
  items: readonly AnswerItem[],
  fields: readonly AnswerField[],
  sourceStatus: readonly AnswerSourceStatus[] = [],
  language: "zh" | "en" = "en",
): AnswerFieldSufficiency {
  const asked = fields.length ? [...new Set(fields)] : [];
  const objects = items.filter((item) => item.state !== "withdrawn").map((item) => assessObjectSufficiency(item, asked));
  const gaps: string[] = [];
  const missing: AnswerFieldSufficiency["missing"] = [];
  const conflicts: string[] = [];
  const uncertainties: string[] = [];
  for (const source of sourceStatus) {
    if (source.status === "partial") gaps.push(`${source.source} finished partially${source.detail ? `: ${source.detail}` : ""}`);
    if (source.status === "unavailable") gaps.push(`${source.source} was unavailable${source.detail ? `: ${source.detail}` : ""}`);
    if (source.status === "denied") gaps.push(`${source.source} was not readable with this authorization`);
  }
  for (const object of objects) {
    const name = language === "zh" ? `《${object.title}》` : `"${object.title}"`;
    for (const field of object.missing) {
      missing.push({ key: object.key, title: object.title, field });
      const value = object.fields[field];
      const tail = value?.status === "unread"
        ? (language === "zh" ? "来源未读完" : "the source did not finish")
        : (language === "zh" ? "记录未提供" : "the record does not state it");
      gaps.push(`${name} ${language === "zh" ? "缺少" : "lacks "}${fieldName(field, language)}（${tail}）`);
    }
    for (const conflict of object.conflicts) conflicts.push(`${name} ${conflict}`);
    for (const uncertainty of object.uncertainties) uncertainties.push(`${name} ${uncertainty}`);
    for (const field of asked) {
      const found = object.fields[field];
      if (found?.status === "reported" && isContent(field)) {
        // A reported content value can orient a synthesis, but it cannot prove the field.
        gaps.push(`${name} ${fieldName(field, language)} ${language === "zh" ? "仅由阅读记录转述，未引用原文" : "is only reported by a reading, not quoted from the source"}`);
      }
    }
  }
  if (!items.length) {
    return {
      verdict: gaps.length ? "partial" : "insufficient",
      reason: gaps.length ? "nothing was found in the sources that finished" : "no authorized object matched",
      gaps,
      fields: asked,
      objects,
      missing,
      conflicts,
      uncertainties,
    };
  }
  if (conflicts.length) {
    return {
      verdict: "partial",
      reason: "the record contains a conflict that listing alone cannot resolve",
      gaps: [...gaps, ...conflicts],
      fields: asked,
      objects,
      missing,
      conflicts,
      uncertainties,
    };
  }
  const sufficient = objects.length > 0 && objects.every((object) => object.verdict === "sufficient") && gaps.length === 0;
  const anyValue = objects.some((object) => asked.some((field) => {
    const status = object.fields[field]?.status;
    return status === "sourced" || status === "reported";
  }));
  const verdict = sufficient ? "sufficient" : !anyValue && objects.length > 0 ? "insufficient" : "partial";
  return {
    verdict,
    reason: sufficient ? "the authorized record states every asked field" : !anyValue ? "no object states any asked field" : "the answer can be given with the missing fields stated",
    gaps,
    fields: asked,
    objects,
    missing,
    conflicts,
    uncertainties,
    fieldDetail: objects.map((object) => ({
      key: object.key,
      title: object.title,
      missing: object.missing,
      conflicts: object.conflicts,
      uncertainties: object.uncertainties,
    })),
  };
}
