import { EFFORTS, ROUTES, type Contract, type Effort, type Route, type Task } from "../types";
import { propose } from "./contract";
import { createTask } from "./create";

/**
 * A self-review answer, reduced to one bounded piece of work. The review task is read-only and never
 * mutates itself into executable work: this brief becomes a separate task only after the person
 * presses "Create" on a proposal card.
 */
export interface Proposal {
  title: string;
  goal: string;
  doneWhen: string;
  route: Route;
  effort: Effort;
  why: string;
}

const LABEL = /^\s*(?:[-*]\s*)?\**\s*(TITLE|GOAL|DONE WHEN|ROUTE|EFFORT|WHY)\s*\**\s*[:：]\s*\**\s*(.*)$/i;

const oneLine = (text: string): string => text.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
const block = (text: string): string => text.replace(/\*\*/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();

function fields(text: string): Map<string, string> {
  const out = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of text.split("\n")) {
    const m = LABEL.exec(line);
    if (m) {
      current = m[1]!.toUpperCase().replace(/\s+/g, " ");
      if (!out.has(current)) out.set(current, [m[2] ?? ""]);
      else current = null; // a repeated label never overwrites the first
    } else if (current) out.get(current)!.push(line);
  }
  const result = new Map<string, string>();
  for (const [key, lines] of out) result.set(key, block(lines.join("\n")));
  return result;
}

/**
 * Tolerant of markdown emphasis and wrapped lines, strict about the three fields that make a
 * proposal actionable: a title, a goal and a checkable done-when. Route and effort fall back to the
 * safest bounded choice when the review names one that does not exist.
 */
export function parseProposal(text: string | null): Proposal | null {
  if (!text?.trim()) return null;
  const f = fields(text.replace(/\r\n?/g, "\n"));
  const title = oneLine(f.get("TITLE") ?? "").slice(0, 100);
  const goal = (f.get("GOAL") ?? "").slice(0, 600);
  const doneWhen = oneLine(f.get("DONE WHEN") ?? "").slice(0, 300);
  if (!title || !goal || !doneWhen) return null;
  const routeText = oneLine(f.get("ROUTE") ?? "").toLowerCase();
  const effortText = oneLine(f.get("EFFORT") ?? "").toLowerCase();
  const route = ROUTES.find((r) => routeText.startsWith(r)) ?? "explore";
  const effort = EFFORTS.find((e) => effortText.startsWith(e)) ?? "quick";
  const why = block(f.get("WHY") ?? "").slice(0, 300) || "not stated by the review";
  return { title, goal, doneWhen, route, effort, why };
}

/**
 * The exact proposal as structured hidden data. Re-parsing labelled text is unsafe: a goal line
 * that normalizes to `ROUTE: operate` would become a second route label once serialized.
 */
export function proposalData(p: Proposal): string {
  return JSON.stringify(p);
}

/** Rebuilds a card's snapshot field by field. Anything malformed is refused, never guessed. */
export function proposalFromData(raw: string | null | undefined): Proposal | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const title = typeof v.title === "string" ? oneLine(v.title).slice(0, 100) : "";
  const goal = typeof v.goal === "string" ? block(v.goal).slice(0, 600) : "";
  const doneWhen = typeof v.doneWhen === "string" ? oneLine(v.doneWhen).slice(0, 300) : "";
  if (!title || !goal || !doneWhen) return null;
  const route = ROUTES.includes(v.route as Route) ? (v.route as Route) : "explore";
  const effort = EFFORTS.includes(v.effort as Effort) ? (v.effort as Effort) : "quick";
  const why = typeof v.why === "string" ? block(v.why).slice(0, 300) || "not stated by the review" : "not stated by the review";
  return { title, goal, doneWhen, route, effort, why };
}

export function proposalText(p: Proposal): string {
  return [
    `Proposal: ${p.title}`,
    "",
    `Goal: ${p.goal}`,
    "",
    `Done when: ${p.doneWhen}`,
    "",
    `Route: ${p.route} · effort: ${p.effort}`,
    "",
    `Why: ${p.why}`,
  ].join("\n");
}

/**
 * The approved follow-up. It is a root task with its own working folder and a fresh budget, so it
 * cannot resize or rewrite the review that proposed it. The done-when becomes a judge check; the
 * automatic route contract still contributes artifacts, and its generic review is replaced by the
 * specific one rather than stacked on top.
 */
export function createProposalTask(p: Proposal, source: Task, cardId: string): Task {
  const goal = `${p.goal}\n\nDone when: ${p.doneWhen}\n\nWhy this was proposed: ${p.why}\n\nThis task came from VicBot's self-review #${source.id} and was approved by the person. Keep to this scope and do not start other tasks.`;
  const auto = propose(goal, p.route, p.effort);
  const contract: Contract = {
    acceptance: [{ id: "proposal", kind: "judge", rubric: `The result satisfies the approved done-when condition: ${p.doneWhen}` }, ...auto.acceptance.filter((c) => c.kind !== "judge")],
    constraints: [...auto.constraints, "Change only this task's working folder."],
    artifacts: auto.artifacts,
  };
  return createTask({
    goal,
    title: p.title,
    route: p.route,
    effort: p.effort,
    mode: "unattended",
    // A supplied contract defaults to the "edited" tier, which preserves it if the person re-routes
    // the task; "auto" would recompute it from the new route and silently drop the approved check.
    contract,
    // The approved done-when is copied into meta so the finished task can report the condition it
    // was actually approved against, even after the contract is edited or the review is re-run.
    meta: { kind: "self-improvement", proposalFrom: source.id, proposalCard: cardId, doneWhen: p.doneWhen },
  });
}
