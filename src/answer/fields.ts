/**
 * Field-level evidence for one answer object.
 *
 * A list can be complete and still not answer the question. Two saved papers are both "found", but a
 * methods comparison needs each paper's method, a sample-size question needs each experiment's n, and
 * a DOI question needs an identifier rather than a similar title. This module records what the
 * record actually states for each field, keeps the source's own words and locators, and never turns a
 * model reading into a quote.
 */
import type { SavedSource } from "../types";
import type { ArticleClaim, ArticleEvidence } from "../types";
import type {
  AnswerField,
  AnswerFieldEvidence,
  AnswerFieldMap,
  AnswerItem,
  ReadingActivity,
} from "./types";

const FIELD_ORDER: readonly AnswerField[] = [
  "identity", "title", "venue", "year", "doi", "abstract", "question", "methods", "data", "sample",
  "findings", "results", "conclusions", "limitations", "activity", "recommendation", "full-text",
];

export const EXAMINED_FIELDS: readonly AnswerField[] = FIELD_ORDER;

const FIELD_LABEL: Record<AnswerField, string> = {
  identity: "identity",
  title: "title",
  venue: "venue",
  year: "year",
  doi: "doi",
  abstract: "abstract",
  question: "research question",
  methods: "methods",
  data: "data",
  sample: "sample",
  findings: "findings",
  results: "results",
  conclusions: "conclusions",
  limitations: "limitations",
  activity: "activity",
  recommendation: "recommendation",
  "full-text": "full text",
};

export function fieldLabel(field: AnswerField): string {
  return FIELD_LABEL[field];
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

function locator(activity: ReadingActivity, language: "zh" | "en"): string {
  if (activity.row != null) return language === "zh" ? `消息 #${activity.row}` : `message #${activity.row}`;
  if (activity.sourceId) return language === "zh" ? `资料库 ${activity.sourceId}` : `library ${activity.sourceId}`;
  if (activity.taskId) return `#${activity.taskId}`;
  if (activity.url) return activity.url;
  return activity.evidenceId;
}

/** Every locator an item carries, de-duplicated in the item's own order. */
export function itemCitations(item: Pick<AnswerItem, "activities">, language: "zh" | "en"): string[] {
  return [...new Set(item.activities.map((activity) => locator(activity, language)))];
}

function sourcedValue(text: string): AnswerFieldEvidence {
  return { status: "sourced", basis: "stated by the source", value: clip(text, 320), evidenceIds: [], citations: [] };
}

function missing(basis: string): AnswerFieldEvidence {
  return { status: "missing", basis, evidenceIds: [], citations: [] };
}

const COVERAGE_RANK: Record<ReadingActivity["coverage"], number> = {
  unknown: 0, metadata: 1, abstract: 2, excerpt: 3, full: 4,
};

/** The strongest coverage in a group, without letting a bot's full read speak for the person. */
function strongestCoverage(activities: readonly ReadingActivity[]): ReadingActivity["coverage"] | null {
  let best: ReadingActivity["coverage"] | null = null;
  for (const activity of activities) {
    if (!best || COVERAGE_RANK[activity.coverage] > COVERAGE_RANK[best]) best = activity.coverage;
  }
  return best;
}

/**
 * The activity field keeps the person's own reading apart from a save, a discussion and VicBot's
 * reading. Only the person's own activity is `sourced`; a bot-only activity is `reported`, so a
 * field answer over it is marked as unconfirmed instead of being presented as personal history.
 */
export function readActivityField(
  item: Pick<AnswerItem, "activities">,
  language: "zh" | "en" = "zh",
): AnswerFieldEvidence | null {
  const activities = item.activities;
  if (!activities.length) return null;
  const citations = itemCitations(item, language);
  const personal = activities.filter((activity) => activity.actor === "user");
  const confirmed = personal.filter((activity) => activity.kind === "confirmed-read");
  const aiRead = activities.filter((activity) => activity.kind === "bot-read" || (activity.kind === "confirmed-read" && activity.actor === "vicbot"));
  const coverage = strongestCoverage(confirmed.length ? confirmed : personal.length ? personal : aiRead) ?? undefined;
  const basis = confirmed.length
    ? "the person's own message confirms reading"
    : personal.length
      ? `the person's own activity: ${[...new Set(personal.map((activity) => activity.kind))].join(", ")}`
      : aiRead.length
        ? "VicBot read the source; the person's own reading is not confirmed"
        : "only VicBot's save or recommendation is recorded; the person's reading is not confirmed";
  return {
    status: personal.length ? "sourced" : "reported",
    basis,
    value: activities.map((activity) => activity.kind).join(", "),
    evidenceIds: activities.map((activity) => activity.evidenceId),
    citations,
    ...(coverage ? { coverage } : {}),
  };
}

function base(item: Pick<AnswerItem, "title" | "venue" | "year" | "identity" | "activities" | "recommendationOnly">, language: "zh" | "en"): AnswerFieldMap {
  const fields: AnswerFieldMap = {};
  const citations = itemCitations(item, language);
  fields.title = item.title ? { ...sourcedValue(item.title), citations } : missing("no title in the record");
  if (item.venue) fields.venue = { ...sourcedValue(item.venue), citations };
  else fields.venue = missing("the record states no venue");
  if (item.year != null) fields.year = { ...sourcedValue(String(item.year)), citations };
  else fields.year = missing("the record states no year");
  if (item.identity.verified) {
    fields.identity = { ...sourcedValue(item.identity.value), basis: `verified ${item.identity.kind}`, citations };
    if (item.identity.kind === "doi") fields.doi = { ...sourcedValue(item.identity.value), basis: "verified DOI", citations };
  } else {
    fields.identity = missing("only a title candidate is available");
  }
  if (citations.length) {
    const activity = readActivityField(item, language);
    if (activity) fields.activity = activity;
  }
  if (item.recommendationOnly || item.activities.some((activity) => activity.kind === "recommended")) {
    fields.recommendation = {
      status: "sourced",
      basis: "the record is a recommendation, not a reading",
      value: "recommended",
      evidenceIds: item.activities.filter((activity) => activity.kind === "recommended").map((activity) => activity.evidenceId),
      citations,
    };
  }
  return fields;
}

function evidenceFor(text: string, source: SavedSource): ArticleEvidence | null {
  const needle = clip(text, 120).toLowerCase();
  if (needle.length < 8) return null;
  let best: ArticleEvidence | null = null;
  let bestLength = 0;
  for (const item of source.articleEvidence ?? []) {
    const body = item.text.replace(/\s+/g, " ").toLowerCase();
    const value = item.text.replace(/\s+/g, " ").trim();
    if (!value || !body.includes(needle)) continue;
    // Prefer the evidence the claim points at; the caller passes the claim's own ids when it has them.
    if (value.length > bestLength) {
      best = item;
      bestLength = value.length;
    }
  }
  return best;
}

function claimField(
  claims: readonly ArticleClaim[] | undefined,
  source: SavedSource,
  sourceId: string,
  language: "zh" | "en",
  basis: string,
): AnswerFieldEvidence {
  const kept = (claims ?? []).filter((claim) => claim.text.trim().length > 0);
  if (!kept.length) return missing(`${basis}: the reading states none`);
  const citation = language === "zh" ? `资料库 ${sourceId}` : `library ${sourceId}`;
  const values: string[] = [];
  const evidenceIds: string[] = [];
  let sourced = false;
  const byId = new Map((source.articleEvidence ?? []).map((entry) => [entry.id, entry]));
  for (const claim of kept) {
    // The claim names the evidence it was extracted from. That link is enough to quote the
    // source's own passage even when the reading rephrased its first sentence.
    const linked = (claim.evidenceIds ?? []).map((id) => byId.get(id)).find((entry): entry is ArticleEvidence => !!entry) ?? null;
    const direct = evidenceFor(claim.text, source) ?? linked ?? null;
    if (direct) {
      sourced = true;
      values.push(clip(direct.text, 300));
      evidenceIds.push(direct.id);
      continue;
    }
    values.push(clip(claim.text, 240));
    evidenceIds.push(...(claim.evidenceIds ?? []));
  }
  return {
    status: sourced ? "sourced" : "reported",
    basis: sourced ? `${basis}: quoted from the source` : `${basis}: stated by the record's reading, not quoted here`,
    value: [...new Set(values)].join(language === "zh" ? "；" : "; "),
    evidenceIds: [...new Set(evidenceIds)],
    citations: values.length ? [citation] : [],
    sourceId,
  };
}

function evidenceField(
  evidenceItems: readonly ArticleEvidence[] | undefined,
  match: RegExp,
  sourceId: string,
  language: "zh" | "en",
  basis: string,
): AnswerFieldEvidence {
  const found = (evidenceItems ?? []).filter((item) => match.test(`${item.section}\n${item.text}`));
  if (!found.length) return missing(`${basis}: the source text was not read for it`);
  const citation = language === "zh" ? `资料库 ${sourceId}` : `library ${sourceId}`;
  return {
    status: "sourced",
    basis,
    value: clip(found.slice(0, 2).map((item) => item.text).join("\n"), 320),
    evidenceIds: found.slice(0, 2).map((item) => item.id),
    citations: [citation],
    sourceId,
  };
}

/**
 * The field map for a saved source.
 *
 * The source's own excerpts are preferred. The reading is still useful, but a claim without an
 * excerpt is marked `reported`: it can explain what the record says, not prove the paper's methods.
 */
export function sourceFields(
  item: Pick<AnswerItem, "title" | "venue" | "year" | "identity" | "activities" | "recommendationOnly">,
  source: SavedSource,
  abstract: string,
  language: "zh" | "en" = "zh",
): AnswerFieldMap {
  const fields = base(item, language);
  const id = source.id;
  const understanding = source.articleUnderstanding;
  const evidence = source.articleEvidence ?? [];
  const abstractText = abstract.trim();
  if (abstractText) {
    const direct = evidenceFor(abstractText, source);
    fields.abstract = direct
      ? { ...sourcedValue(direct.text), evidenceIds: [direct.id], citations: [language === "zh" ? `资料库 ${id}` : `library ${id}`], sourceId: id }
      : {
          status: "reported",
          basis: "the PubMed abstract was fetched by the knowledge layer",
          value: clip(abstractText, 600),
          evidenceIds: [],
          citations: [language === "zh" ? `资料库 ${id}` : `library ${id}`],
          sourceId: id,
          coverage: "abstract",
        };
  } else {
    fields.abstract = missing("no abstract was stored for this source");
  }
  if (understanding) {
    fields.question = understanding.researchQuestion
      ? claimField([{ text: understanding.researchQuestion, evidenceIds: understanding.researchQuestionEvidenceIds ?? [] }], source, id, language, "research question")
      : missing("the reading states no research question");
    fields.methods = claimField(understanding.methods, source, id, language, "methods");
    fields.findings = claimField(understanding.findings, source, id, language, "findings");
    fields.conclusions = claimField(understanding.conclusions, source, id, language, "conclusions");
    fields.limitations = claimField(understanding.limitations, source, id, language, "limitations");
    const data = (understanding.data ?? []).map((entry) => {
      const parts = [entry.name, entry.sample, entry.source, (entry.variables ?? []).join(", "), entry.availability]
        .map((value) => value?.trim() ?? "").filter(Boolean);
      return { text: parts.join(" · "), evidenceIds: entry.evidenceIds ?? [] };
    }).filter((entry) => entry.text);
    fields.data = claimField(data, source, id, language, "data");
    const sampleEntries = (understanding.data ?? []).filter((entry) => (entry.sample ?? "").trim());
    const sampleEvidence = sampleEntries
      .flatMap((entry) => (entry.evidenceIds ?? []).map((evidenceId) => evidence.find((item) => item.id === evidenceId)))
      .filter((entry): entry is ArticleEvidence => !!entry);
    const sampleText = [...new Set(sampleEntries.map((entry) => entry.sample!.trim()))];
    const sampleDirect = sampleText.length ? evidenceFor(sampleText.join(" "), source) : null;
    fields.sample = sampleText.length
      ? sampleDirect !== null || sampleEvidence.length > 0
        ? {
            status: "sourced",
            basis: "the source passage states the sample",
            value: clip(sampleDirect?.text ?? sampleEvidence.map((entry) => entry.text).join("\n"), 320),
            evidenceIds: sampleDirect ? [sampleDirect.id] : sampleEvidence.map((entry) => entry.id),
            citations: [language === "zh" ? `资料库 ${id}` : `library ${id}`],
            sourceId: id,
            coverage: "excerpt",
          }
        : {
            status: "reported",
            basis: "the reading records the sample description",
            value: [...new Set(sampleText)].join(language === "zh" ? "；" : "; "),
            evidenceIds: [...new Set(sampleEntries.flatMap((entry) => entry.evidenceIds ?? []))],
            citations: [language === "zh" ? `资料库 ${id}` : `library ${id}`],
            sourceId: id,
          }
      : missing("the reading records no sample description");
    fields["full-text"] = {
      status: understanding.status === "unavailable" ? "unread" : understanding.status === "pending" ? "unread" : "reported",
      basis: understanding.status === "unavailable"
        ? "the source could not be read"
        : understanding.status === "pending"
          ? "the reading has not finished"
          : `the record holds a ${understanding.status} reading`,
      value: understanding.status,
      evidenceIds: understanding.evidenceIds ?? [],
      citations: [language === "zh" ? `资料库 ${id}` : `library ${id}`],
      sourceId: id,
      coverage: understanding.status === "complete" ? "full" : understanding.status === "partial" ? "excerpt" : "unknown",
    };
  } else {
    for (const field of ["question", "methods", "findings", "conclusions", "limitations", "data", "sample"] as const) {
      fields[field] = missing("no reading of this source is stored");
    }
    fields["full-text"] = evidence.length
      ? { status: "reported", basis: "only excerpt evidence is stored", value: "excerpt", evidenceIds: evidence.map((entry) => entry.id), citations: [language === "zh" ? `资料库 ${id}` : `library ${id}`], sourceId: id, coverage: "excerpt" }
      : missing("no source text was stored");
  }
  // When the reading is absent or silent, the source's own sections can still carry the field.
  const methodSections = /(?:methods?|materials and methods|experimental|protocol|方法|材料与方法|实验)/iu;
  const resultSections = /(?:results?|findings?|结果|发现)/iu;
  const conclusionSections = /(?:conclusions?|discussion|结论|讨论)/iu;
  if (fields.methods?.status !== "sourced" && fields.methods?.status !== "reported") {
    fields.methods = evidenceField(evidence, methodSections, id, language, "method sections of the source");
  }
  if (fields.findings?.status !== "sourced" && fields.findings?.status !== "reported") {
    fields.findings = evidenceField(evidence, resultSections, id, language, "result sections of the source");
  }
  if (fields.results?.status !== "sourced" && fields.results?.status !== "reported") {
    fields.results = fields.findings;
  }
  if (fields.conclusions?.status !== "sourced" && fields.conclusions?.status !== "reported") {
    fields.conclusions = evidenceField(evidence, conclusionSections, id, language, "conclusion sections of the source");
  }
  if (fields.sample?.status === "missing") {
    const sample = evidence.find((entry) => /(?:样本量|样本数|例数|sample size|participants?|subjects?|n\s*=\s*\d+)/iu.test(entry.text));
    if (sample) {
      fields.sample = {
        status: "sourced",
        basis: "the source states a sample",
        value: clip(sample.text, 300),
        evidenceIds: [sample.id],
        citations: [language === "zh" ? `资料库 ${id}` : `library ${id}`],
        sourceId: id,
        coverage: "excerpt",
      };
    }
  }
  return fields;
}

const SECTION = /^(?:#{1,6}\s*)?(?:\*\*)?\s*(研究问题|问题|方法|材料与方法|研究方法|实验设计|方法学|样本量|样本数|数据|数据集|结果|发现|结论|局限|不足|methods?|materials and methods|experimental design|research question|data|data set|results?|findings?|conclusions?|limitations?)\s*(?:\*\*)?\s*[:：]?\s*(.*)$/iu;

function sectionField(label: string): AnswerField | null {
  if (/研究问题|问题|research question/iu.test(label)) return "question";
  if (/^(?:方法|材料与方法|研究方法|实验设计|方法学)$|^(?:methods|materials and methods|experimental design)$/iu.test(label)) return "methods";
  if (/样本量|样本数|sample size/iu.test(label)) return "sample";
  if (/数据|data/iu.test(label)) return "data";
  if (/结果|发现|results|findings/iu.test(label)) return "findings";
  if (/结论|conclusions?/iu.test(label)) return "conclusions";
  if (/局限|不足|limitations?/iu.test(label)) return "limitations";
  return null;
}

/**
 * Labels in a report or message. A person's own experiment report often carries these headings, so
 * a multi-experiment question can be compared without pretending the label is a paper's methods.
 */
export function messageFields(item: Pick<AnswerItem, "title" | "venue" | "year" | "identity" | "activities" | "recommendationOnly">, text: string, language: "zh" | "en" = "zh", row?: number): AnswerFieldMap {
  const fields = base(item, language);
  const citation = row != null ? (language === "zh" ? `消息 #${row}` : `message #${row}`) : itemCitations(item, language)[0] ?? "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let current: AnswerField | null = null;
  let buffer: string[] = [];
  const flush = () => {
    if (!current) return;
    const value = buffer.join(" ").replace(/\s+/g, " ").replace(/^[-•*]\s*/, "").trim();
    if (value.length >= 2) {
      fields[current] = {
        status: "reported",
        basis: "stated in the message, not verified against a source",
        value: clip(value, 320),
        evidenceIds: row != null ? [`thread:${row}`] : [],
        citations: citation ? [citation] : [],
        coverage: "excerpt",
      };
    }
    buffer = [];
  };
  for (const line of lines) {
    const heading = /^#{1,6}\s+(.+)$/u.exec(line.trim())?.[1];
    const match = SECTION.exec(line.trim());
    if (match) {
      flush();
      current = sectionField(match[1] ?? "");
      if (match[2]) buffer.push(match[2]);
      continue;
    }
    if (heading) {
      flush();
      current = sectionField(heading);
      continue;
    }
    if (current) buffer.push(line);
  }
  flush();
  // A bare figure with no section heading still answers a sample-size question; an unlabelled
  // number does not, because a year, a p-value and a sample count all look alike.
  if (!fields.sample || fields.sample.status === "missing") {
    const sample = /((?:样本量|样本数|例数|受试者数|sample size|sample count|n\s*=\s*)\s*(?:为|是|:|=|定为|now|was|is)?\s*(?:n\s*=\s*)?\d{1,7}(?:\s*(?:例|人|名|patients|participants|subjects))?)/iu.exec(text);
    if (sample) {
      fields.sample = {
        status: "reported",
        basis: "the message states a sample figure",
        value: clip(sample[1] ?? sample[0], 160),
        evidenceIds: row != null ? [`thread:${row}`] : [],
        citations: citation ? [citation] : [],
        coverage: "excerpt",
      };
    }
  }
  return fields;
}

/** Merge two maps for one object, preferring a sourced value and never losing a locator. */
export function mergeFields(into: AnswerFieldMap | undefined, from: AnswerFieldMap | undefined): AnswerFieldMap {
  const out: AnswerFieldMap = { ...(into ?? {}) };
  for (const [key, value] of Object.entries(from ?? {}) as [AnswerField, AnswerFieldEvidence][]) {
    const existing = out[key];
    if (!existing || (existing.status !== "sourced" && value.status === "sourced")) {
      out[key] = value;
      continue;
    }
    if (existing.status === "missing" && value.status !== "missing") {
      out[key] = value;
      continue;
    }
    out[key] = {
      ...existing,
      evidenceIds: [...new Set([...existing.evidenceIds, ...value.evidenceIds])],
      citations: [...new Set([...existing.citations, ...value.citations])],
      value: existing.value ?? value.value,
    };
  }
  return out;
}
