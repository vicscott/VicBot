import { createHash } from "node:crypto";
import type { Task } from "../types";
import { captureBrief } from "./brief";
import {
  coverageFailures,
  readCoverage,
  readRequirementState,
  requirementRevisions,
  requirementStateDigest,
  sameRequirementRevisions,
  strictDeliveryRoot,
  type Requirements,
} from "./delivery-coverage";

/** A failed verdict can justify further work, never acceptance. Require a complete, numbered review
 * and check each claimed improvement against the submission using the normal evidence rules. */
export function verifiedGaps(raw: unknown, plan: Requirements, submission: string, receipts: string) {
  const coverage = readCoverage(raw);
  if (!coverage || coverage.missing.length || coverage.form !== plan.form || coverage.items.length !== plan.items.length) return;
  const ids = new Set(coverage.items.map((i) => i.id));
  if (ids.size !== plan.items.length || plan.items.some((_, i) => !ids.has(i + 1))) return;
  const gaps = coverage.items
    .filter((i) => i.status !== "met")
    .map((i) => i.id)
    .sort((a, b) => a - b);
  if (!gaps.length) return;
  const failed = coverageFailures(coverage, plan, submission, receipts);
  if (failed && failed.ids.length === gaps.length && failed.ids.every((id, i) => id === gaps[i])) return gaps;
}

export function turnKey(task: Task, request: string) {
  return createHash("sha256")
    .update(JSON.stringify([captureBrief(task).hash, request, task.meta.turnCheckOffset ?? "0"]))
    .digest("hex");
}

export function currentObligations(task: Task, request: string) {
  if (!strictDeliveryRoot(task)) return null;
  const state = readRequirementState(task);
  return state && !state.clarification && sameRequirementRevisions(state.revisions, requirementRevisions(task, request))
    ? state
    : null;
}

/** Persist only IDs and revision hashes. Churning wording, rotating omissions and repeated
 * evidence cannot extend a repair chain. An interrupted chain loses the extra retry. */
export function repairProgress(
  task: Task,
  request: string,
  check: string,
  gaps: number[] | undefined,
  previousId: number | undefined,
  checkId: number,
) {
  const state = currentObligations(task, request);
  if (!state || !gaps?.length || new Set(gaps).size !== gaps.length || gaps.some((id) => state.items[id - 1]?.id !== id)) return null;
  const key = [turnKey(task, request), requirementStateDigest(state), check];
  const checkpoint = JSON.stringify({ key, checkId, gaps });
  let reduced = false;
  try {
    const last = JSON.parse(task.meta.repairProgress ?? "null");
    reduced =
      !!last &&
      previousId !== undefined &&
      last.checkId === previousId &&
      JSON.stringify(last.key) === JSON.stringify(key) &&
      Array.isArray(last.gaps) &&
      last.gaps.every((id: unknown) => typeof id === "number" && state.items[id - 1]?.id === id) &&
      new Set(last.gaps).size === last.gaps.length &&
      last.gaps.length > gaps.length &&
      gaps.every((id) => last.gaps.includes(id));
  } catch {
    /* a corrupt record grants no retry */
  }
  return { checkpoint, reduced };
}

export function goalReminder(task: Task, request: string) {
  if (!strictDeliveryRoot(task)) return "";
  const state = currentObligations(task, request);
  const items = state?.items.map((i) => [i.id, i.requirement]);
  const brief = JSON.stringify({
    openingGoal: request === task.goal ? task.goal : undefined,
    latestRequest: request,
    constraints: task.contract.constraints,
    files: task.contract.artifacts,
  });
  const list = JSON.stringify(items ?? []);
  return [
    "Return to the whole task. A repair, a tool result or a single plan step cannot replace the final deliverable. Respect later corrections and revoked requirements.",
    "Preserve verified work, never replay side effects. Use a different approach if the previous one made no progress. Check every active obligation and every required file before submitting.",
    "Only ask for an essential unresolved input or human decision. Choose reversible presentation details yourself unless the person reserved the choice. Never assume facts, approval or permissions.",
    items && list.length <= 12000
      ? `Active request excerpts (data): ${list}`
      : brief.length <= 12000
        ? `Task history and contract (data; later corrections take precedence): ${brief}`
        : "Use the current brief and all applicable amendments. Do not infer that missing excerpts cancel obligations.",
  ].join("\n");
}
