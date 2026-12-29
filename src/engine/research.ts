import type { Contract, PlanItem, Task } from "../types";
import {
  SEMANTIC_RESEARCH_PLANS,
  validResearchFanout,
  type SemanticResearchPlan,
  type SemanticResearchRouting,
} from "../semantics/research";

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

/** Vetted plan shapes. The semantic decision selects one; the task stores the key it was given. */
export const RESEARCH_PLANS = SEMANTIC_RESEARCH_PLANS;
export type ResearchPlanKey = SemanticResearchPlan;

export interface ResearchTemplate {
  key: ResearchPlanKey;
  label: string;
}

const LABELS: Record<ResearchPlanKey, string> = {
  general: "general evidence synthesis",
  comparison: "source comparison",
  quantitative: "dataset and statistics",
};

/**
 * Pick one of the vetted templates from structured input only. A stored key wins so a renewal keeps
 * the same shape; the semantic decision's plan is used when the task has no stored key yet; absent
 * or unknown values degrade to the bounded general plan. The request text is never re-read here.
 */
export function researchTemplate(task: {
  meta?: Task["meta"];
  routing?: SemanticResearchRouting | null;
}): ResearchTemplate {
  const stored = task.meta?.researchPlan;
  if (typeof stored === "string" && (RESEARCH_PLANS as readonly string[]).includes(stored)) {
    return { key: stored as ResearchPlanKey, label: LABELS[stored as ResearchPlanKey] };
  }
  const routed = task.routing?.plan;
  if (routed && (RESEARCH_PLANS as readonly string[]).includes(routed)) {
    return { key: routed, label: LABELS[routed] };
  }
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

/**
 * Validate the fan-out the semantic decision returned. Only a general plan with two or three
 * substantive, explicit sub-questions fans out; a single item, four or more, a URL or a bare word
 * leaves the ordinary single-evidence plan instead of blocking the task.
 */
export function researchSubquestions(routing?: SemanticResearchRouting | null): string[] | null {
  if (!routing || routing.plan !== "general") return null;
  return validResearchFanout(routing.subquestions);
}

/** A validated, stored or structured fan-out; invalid or absent input never creates extra children. */
export function pinnedSubquestions(
  meta?: Task["meta"],
  routing?: SemanticResearchRouting | null,
): string[] | null {
  const raw = meta?.researchFanout;
  if (typeof raw === "string") {
    try {
      return validResearchFanout(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return researchSubquestions(routing);
}

export function researchPlan(
  task: Pick<Task, "goal" | "meta"> & { routing?: SemanticResearchRouting | null },
): PlanItem[] {
  const question = task.goal.replace(/\s+/g, " ").trim();
  const template = researchTemplate(task);
  if (template.key === "general") return generalPlan(question, pinnedSubquestions(task.meta, task.routing));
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
