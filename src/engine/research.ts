import type { Contract, PlanItem, Task } from "../types";

/** A deep-research request gets a bounded deterministic plan; no chair call decides the shape. */
export function isResearch(task: Pick<Task, "meta">): boolean {
  return task.meta.research === "1";
}

/** Every factual sentence in a research report must carry its source, not just a list at the end. */
export function researchContract(): Contract {
  return {
    acceptance: [
      { id: "citations", kind: "citations", minCoverage: 0.7 },
      {
        id: "review",
        kind: "judge",
        rubric:
          "The report answers the research question, synthesizes the gathered evidence instead of concatenating it, names disagreements and gaps, and does not present an uncited claim as established. Do not fail on style.",
      },
    ],
    constraints: [
      "Every factual claim about the world carries a source URL in the same sentence.",
      "State what remains uncertain or contradictory; do not fill gaps with invented facts.",
      "Layer the synthesis cleanly: lead with a brief executive verdict and one compact comparison/decision table, keep the report focused (~3,000–6,000 chars unless exhaustive depth is requested), and synthesize rather than dumping raw part transcripts.",
    ],
    artifacts: [],
  };
}

/** Evidence parts must cite their findings even before the parent synthesis is written. */
function evidenceContract(): Contract {
  return {
    acceptance: [{ id: "citations", kind: "citations", minCoverage: 0.6 }],
    constraints: [
      "Put the source URL in the same sentence as each finding, not only in a list at the end.",
      "Converge once primary authoritative sources are collected (~10–15 web calls); keep notes tight and high-signal for synthesis.",
    ],
    artifacts: [],
  };
}

/** Vetted plan shapes. Selection is deterministic and stored on the task; a model never invents one. */
export const RESEARCH_PLANS = ["general", "comparison", "quantitative"] as const;
export type ResearchPlanKey = (typeof RESEARCH_PLANS)[number];

export interface ResearchTemplate {
  key: ResearchPlanKey;
  label: string;
}

const LABELS: Record<ResearchPlanKey, string> = {
  general: "general evidence synthesis",
  comparison: "source comparison",
  quantitative: "dataset and statistics",
};

/** Explicit comparison language. A bare "VS Code" is excluded; a second "vs" still matches. */
const COMPARISON = /\b(compare|comparison|comparative|versus|trade[- ]?offs?|alternatives?|which (?:is|one is) better|better choice)\b|\bvs\.?\b(?!\s+code\b)|(对比|比较|相比|哪个更好|如何选择|优缺点)/i;
/** Quantitative or dataset language. "rates the proposals" is not a rate; a topic rate or "rate of" is. */
const QUANTITATIVE =
  /\b(datasets?|data sets?|statistics?|statistical|indicators?|metrics?|measurements?|census|surveys?|samples?|percentages?|numbers?)\b|\b(?:unemployment|employment|inflation|growth|interest|fertility|mortality|birth|death|poverty|crime|vaccination|literacy|gdp|population)\s+rates?\b|\brates?\s+of\b|(数据|统计|指标|样本|调查|比例|增长率|数值)/i;

/**
 * Pick one of the vetted templates. A task created by this version stores its key in meta, so a
 * renewal keeps the same shape even if the wording or the heuristics later change.
 */
export function researchTemplate(task: { goal: string; meta?: Task["meta"] }): ResearchTemplate {
  const stored = task.meta?.researchPlan;
  if (typeof stored === "string" && (RESEARCH_PLANS as readonly string[]).includes(stored)) {
    return { key: stored as ResearchPlanKey, label: LABELS[stored as ResearchPlanKey] };
  }
  const question = task.goal.replace(/\s+/g, " ").trim();
  if (COMPARISON.test(question)) return { key: "comparison", label: LABELS.comparison };
  if (QUANTITATIVE.test(question)) return { key: "quantitative", label: LABELS.quantitative };
  return { key: "general", label: LABELS.general };
}

/**
 * Scope, one or more evidence parts, critique. The parts run independently; the parent synthesis
 * receives all of them. Without explicit sub-questions there is one evidence part; with two or three
 * pinned sub-questions that part is split, still within the plan-child cap. Every template leaves
 * the final report to the parent.
 */
function generalPlan(question: string, subquestions: string[] | null): PlanItem[] {
  const evidence: PlanItem[] = subquestions?.length
    ? subquestions.map((sub, i) => ({
        key: `evidence-${i + 1}`,
        goal: `Gather evidence for this sub-question: ${sub}\n\nPart of the research question: ${question}\n\nSearch for primary and official sources. For each finding, state the claim and put its source URL in the same sentence. Stay on this sub-question and record gaps.`,
        route: "explore" as const,
        effort: "deep" as const,
        dependsOn: [],
        artifacts: [],
        contract: evidenceContract(),
      }))
    : [
        {
          key: "evidence",
          goal: `Gather evidence for the research question: ${question}\n\nSearch for primary and official sources. For each finding, state the claim and put its source URL in the same sentence. Record gaps.`,
          route: "explore",
          effort: "deep",
          dependsOn: [],
          artifacts: [],
          contract: evidenceContract(),
        },
      ];
  return [
    {
      key: "scope",
      goal: subquestions?.length
        ? `Scope the research question: ${question}\n\nThe request already names these sub-questions: ${subquestions.join("; ")}. Use them as the starting scope, and list the kinds of primary sources that would answer each and what evidence would change the answer. Do not write the final report and do not invent sources.`
        : `Scope the research question: ${question}\n\nList the sub-questions, the kinds of primary sources that would answer them, and what evidence would change the answer. Do not write the final report and do not invent sources.`,
      route: "explore",
      effort: "standard",
      dependsOn: [],
      artifacts: [],
    },
    ...evidence,
    {
      key: "critique",
      goal: `Find critical and contrary evidence for the research question: ${question}\n\nSearch for limitations, disagreements and recent changes. For each point, put its source URL in the same sentence. Do not repeat the main evidence summary.`,
      route: "explore",
      effort: "deep",
      dependsOn: [],
      artifacts: [],
      contract: evidenceContract(),
    },
  ];
}

/** Comparison questions need explicit criteria, per-option evidence and the case against the leader. */
function comparisonPlan(question: string): PlanItem[] {
  return [
    {
      key: "criteria",
      goal: `Define the decision criteria for: ${question}\n\nName the options exactly as the question does. List the sub-questions, the metrics that matter, and the evidence that would change the recommendation. Do not pick a winner, gather sources or write the final report.`,
      route: "explore",
      effort: "standard",
      dependsOn: [],
      artifacts: [],
    },
    {
      key: "options",
      goal: `Gather comparable evidence for each option named in the research question: ${question}\n\nFor each option and criterion, state the finding and put its source URL in the same sentence. Use the same metrics, periods and definitions across options where possible, and mark missing or incomparable data. Do not write the final recommendation.`,
      route: "explore",
      effort: "deep",
      dependsOn: [],
      artifacts: [],
      contract: evidenceContract(),
    },
    {
      key: "counter",
      goal: `Find the strongest counter-evidence and trade-offs for the options in: ${question}\n\nLook for risks, dissenting sources, hidden costs and cases where the leading option fails. Put the source URL in the same sentence as each point. Do not repeat the main evidence summary.`,
      route: "explore",
      effort: "deep",
      dependsOn: [],
      artifacts: [],
      contract: evidenceContract(),
    },
  ];
}

/** Dataset questions need a definition of the measure before numbers, then a comparability check. */
function quantitativePlan(question: string): PlanItem[] {
  return [
    {
      key: "definitions",
      goal: `Define the measurement for: ${question}\n\nState the metric, denominator, unit, period and geography, and what would make two figures non-comparable. Do not collect numbers, write the final report or invent sources.`,
      route: "explore",
      effort: "standard",
      dependsOn: [],
      artifacts: [],
    },
    {
      key: "data",
      goal: `Find primary datasets or official statistics for: ${question}\n\nFor each figure, state the value, period, unit, geography and source URL in the same sentence. Prefer the original dataset over a summary. Record gaps.`,
      route: "explore",
      effort: "deep",
      dependsOn: [],
      artifacts: [],
      contract: evidenceContract(),
    },
    {
      key: "checks",
      goal: `Check the figures for: ${question}\n\nExamine definitions, revisions, coverage, base effects and conflicting sources. Put the source URL in the same sentence as each point. Do not repeat the main figures.`,
      route: "explore",
      effort: "deep",
      dependsOn: [],
      artifacts: [],
      contract: evidenceContract(),
    },
  ];
}

const BUILDERS: Record<Exclude<ResearchPlanKey, "general">, (question: string) => PlanItem[]> = {
  comparison: comparisonPlan,
  quantitative: quantitativePlan,
};

const SUBQUESTION_CHARS = 300;

function cleanSubquestion(raw: string): string | null {
  const text = raw.replace(/\s+/g, " ").replace(/^[-–—•]\s+/, "").trim();
  if (text.length < 6 || text.length > SUBQUESTION_CHARS) return null;
  if (/https?:\/\//i.test(text)) return null;
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words < 2 && !/[㐀-鿿]/.test(text)) return null;
  return text;
}

/** Numbered or bulleted source entries are not sub-questions; skip them without invalidating the list. */
function sourceOnly(raw: string): boolean {
  const text = raw.replace(/\s+/g, " ").trim();
  return /^(?:https?:\/\/\S+|\[[^\]]+\]\(\S+\)|<https?:\/\/[^>]+>)$/i.test(text);
}

/**
 * Extract only explicit sub-questions from the request, never from prose. A numbered line (2 or 3
 * items) is enough; bulleted lists must consist entirely of questions. Fenced code, blockquotes,
 * tables and source-style lines carrying URLs are skipped. Four or more items fall back to the
 * ordinary single-evidence plan rather than silently dropping part of the question.
 */
export function researchSubquestions(text: string): string[] | null {
  let fenced = false;
  let numberedLines = 0;
  let bulletLines = 0;
  const numbered: string[] = [];
  const bullets: string[] = [];
  for (const raw of text.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const line = raw.trim();
    if (!line || line.startsWith(">") || line.startsWith("|")) continue;
    const n = /^(?:\d{1,2}[.)、]|[（(]\d{1,2}[)）]|[一二三四五六七八九十]+[、.)])\s*(.+)$/.exec(line);
    if (n) {
      if (sourceOnly(n[1]!)) continue;
      numberedLines++;
      const item = cleanSubquestion(n[1]!);
      if (item) numbered.push(item);
      continue;
    }
    const b = /^[-*•]\s+(.+)$/.exec(line);
    if (b) {
      if (sourceOnly(b[1]!)) continue;
      bulletLines++;
      const item = cleanSubquestion(b[1]!);
      if (item) bullets.push(item);
    }
  }
  // Count the raw lines: an unparseable fourth item still means the request had four.
  if (numberedLines > 3) return null;
  if (bulletLines > 3) return null;
  // Every counted line must have parsed; an over-long or one-word item falls back, it is not dropped.
  if (numbered.length === numberedLines && numbered.length >= 2 && numbered.length <= 3) return numbered;
  if (
    bullets.length === bulletLines &&
    bullets.length >= 2 &&
    bullets.length <= 3 &&
    bullets.every((b) => /[?？]\s*$/.test(b))
  ) {
    return bullets;
  }
  return null;
}

/** A validated, stored fan-out plan; invalid or absent metadata never creates extra children. */
export function pinnedSubquestions(meta?: Task["meta"]): string[] | null {
  const raw = meta?.researchFanout;
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length < 2 || parsed.length > 3) return null;
    const items = parsed.map((x) => (typeof x === "string" ? cleanSubquestion(x) : null));
    return items.every((x): x is string => !!x) ? items : null;
  } catch {
    return null;
  }
}

export function researchPlan(task: Pick<Task, "goal" | "meta">): PlanItem[] {
  const question = task.goal.replace(/\s+/g, " ").trim();
  const template = researchTemplate(task);
  if (template.key === "general") return generalPlan(question, pinnedSubquestions(task.meta));
  return BUILDERS[template.key](question);
}

export interface ResearchPart {
  key: string;
  title: string;
  result: string;
}

/** The parts travel as separate envelopes so one long part cannot crowd out the others. */
export function synthesisParts(kids: Task[]): ResearchPart[] {
  return kids.map((k) => ({
    key: k.planKey?.split(":").slice(1).join(":") || k.id,
    title: k.title,
    result: k.result ?? "(no answer)",
  }));
}
