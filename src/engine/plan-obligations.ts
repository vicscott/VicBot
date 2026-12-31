import { db } from '../store';
import type { PlanItem, Task } from '../types';
import {
  PLAN_REQUIREMENT_MAP_META,
  planHandoffs,
  readRequirementState,
  requirementStateDigest,
  strictDeliveryRoot,
  type ActiveRequirementState,
} from './delivery-coverage';

/**
 * The plan-to-obligation map is the bridge between a planner's structured plan and the independent
 * final review. It is written in the same transaction that creates the children, so a part cannot
 * exist without the obligation ids it was dispatched to satisfy.
 */
export interface PlanRequirementMapping {
  version: 1;
  renewal: number;
  /** True when the planner supplied explicit covers and the map is not an engine fallback. */
  explicit: boolean;
  parts: { planKey: string; taskId: string; requirementIds: number[] }[];
}

export interface FailedReviewCheck {
  id: string;
  blocked?: boolean;
  failedRequirements?: number[];
}

export interface TargetedReworkSelection {
  requirementIds: number[];
  parts: { task: Task; requirementIds: number[] }[];
  state: ActiveRequirementState;
}

export const PLAN_PARALLEL_ERROR = 'the plan violates the required parallel execution';
export const PLAN_COVERAGE_ERROR = 'the plan does not cover active requirement';
export const PLAN_MAPPING_ERROR = 'the plan does not map any part to the active requirements';
export const PLAN_UNKNOWN_REQUIREMENT_ERROR = 'the plan names an unknown active requirement';

function isMapping(value: unknown): value is PlanRequirementMapping {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || typeof row.renewal !== 'number' || !Number.isInteger(row.renewal) || row.renewal < 0) return false;
  if (typeof row.explicit !== 'boolean' || !Array.isArray(row.parts)) return false;
  const seen = new Set<string>();
  for (const part of row.parts) {
    if (!part || typeof part !== 'object') return false;
    const item = part as Record<string, unknown>;
    if (typeof item.planKey !== 'string' || !item.planKey || seen.has(item.planKey)) return false;
    if (typeof item.taskId !== 'string' || !item.taskId) return false;
    if (!Array.isArray(item.requirementIds)) return false;
    const ids = new Set<number>();
    for (const id of item.requirementIds) {
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || ids.has(id)) return false;
      ids.add(id);
    }
    seen.add(item.planKey);
  }
  return true;
}

export function readPlanRequirementMap(task: Pick<Task, 'meta'>): PlanRequirementMapping | null {
  const raw = task.meta[PLAN_REQUIREMENT_MAP_META];
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return isMapping(value) ? value : null;
  } catch {
    return null;
  }
}

export function planRequirementMapValue(mapping: PlanRequirementMapping): string {
  return JSON.stringify(mapping);
}

function knownRequirementIds(state: ActiveRequirementState): Set<number> {
  return new Set(state.items.map((item) => item.id));
}

export function planHasExplicitCovers(plan: readonly PlanItem[]): boolean {
  return plan.some((part) => Array.isArray(part.covers) && part.covers.length > 0);
}

/**
 * The obligation ids each plan part owns.
 *
 * When the planner supplies no covers at all, an older/legacy plan is interpreted as one whole-plan
 * owner: exact quote matches select a part where possible and the remaining obligations go to the
 * last part (normally the synthesis/writer). That keeps an existing plan dispatchable while still
 * writing a durable mapping. A partially mapped plan is never repaired this way: an omission in an
 * explicit map is an error the planner must correct before any child is created.
 */
export function planRequirementCovers(
  plan: readonly PlanItem[],
  state: ActiveRequirementState | null,
): { planKey: string; requirementIds: number[] }[] | null {
  if (!state || !state.items.length || !plan.length) return null;
  if (planHasExplicitCovers(plan)) {
    return plan.map((part) => ({
      planKey: part.key,
      requirementIds: [...new Set((part.covers ?? []).filter((id) => Number.isInteger(id) && id > 0))],
    }));
  }
  const assigned = new Map<string, number[]>(plan.map((part) => [part.key, []]));
  const fallback = plan.at(-1)!.key;
  for (const item of state.items) {
    const owner = plan.find((part) => part.goal.includes(item.requirement))?.key ?? fallback;
    assigned.get(owner)!.push(item.id);
  }
  return plan.map((part) => ({ planKey: part.key, requirementIds: assigned.get(part.key)! }));
}

/** Validate that an explicit mapping accounts for every active obligation, without inventing ids. */
export function planCoverageProblem(plan: readonly PlanItem[], state: ActiveRequirementState | null): string | null {
  const parallel=state?.host?.parallel;
  if (parallel && (plan.length!==parallel.count || plan.some(part=>part.dependsOn.length))) {
    return `${PLAN_PARALLEL_ERROR}. Plan exactly ${parallel.count} parts with dependsOn: [] on each. Use exchanges for live communication during execution. Keep genuine prerequisites intact and report any conflict.`;
  }
  if (!state || !state.items.length) return null;
  if (!planHasExplicitCovers(plan)) return `${PLAN_MAPPING_ERROR}. Assign every requirement ID in the plan's covers arrays.`;
  const known = knownRequirementIds(state);
  if (planHasExplicitCovers(plan)) {
    const covered = new Set<number>();
    for (const part of plan) {
      for (const id of part.covers ?? []) {
        if (!known.has(id)) return `${PLAN_UNKNOWN_REQUIREMENT_ERROR} ${id} in part ${part.key}`;
        covered.add(id);
      }
    }
    const missing = state.items.map((item) => item.id).filter((id) => !covered.has(id));
    if (missing.length) return `${PLAN_COVERAGE_ERROR}(s): ${missing.join(', ')}. Map every active id in "covers" before dispatch.`;
    const owners=(id:number)=>plan.filter(part=>part.covers?.includes(id));
    for (const {producer,consumer} of planHandoffs(state)) {
      if (!producer || !consumer) return `${PLAN_COVERAGE_ERROR} for a handoff whose requirements changed. Refresh the active duties.`;
      const senders=owners(producer), recipients=owners(consumer);
      if (senders.length!==1 || recipients.length!==1 || recipients[0]===senders[0] || !recipients[0]!.dependsOn.includes(senders[0]!.key)) {
        const keys=(parts:PlanItem[])=>parts.map(part=>part.key).join(', ');
        return `${PLAN_COVERAGE_ERROR} for the required handoff. Found ${producer} in [${keys(senders)}], ${consumer} in [${keys(recipients)}]. Keep ${producer} only in the producer's covers and ${consumer} only in a different consumer's covers. Remove duplicate assignments. The consumer's dependsOn must include that producer key.`;
      }
    }
  }
  return null;
}

export function isPlanCoverageError(problem: string): boolean {
  return problem.startsWith(PLAN_PARALLEL_ERROR) || problem.startsWith(PLAN_COVERAGE_ERROR) || problem.startsWith(PLAN_UNKNOWN_REQUIREMENT_ERROR) || problem.startsWith(PLAN_MAPPING_ERROR);
}

export function planRequirementMapping(
  task: Pick<Task, 'id' | 'renewals'>,
  plan: readonly PlanItem[],
  childByKey: ReadonlyMap<string, Pick<Task, 'id' | 'planKey'>>,
  state: ActiveRequirementState | null,
): PlanRequirementMapping | null {
  const covers = planRequirementCovers(plan, state);
  if (!covers) return null;
  const parts: PlanRequirementMapping['parts'] = [];
  for (const cover of covers) {
    const child = childByKey.get(cover.planKey);
    if (!child) return null;
    parts.push({ planKey: child.planKey ?? cover.planKey, taskId: child.id, requirementIds: cover.requirementIds });
  }
  return { version: 1, renewal: task.renewals, explicit: planHasExplicitCovers(plan), parts };
}

/**
 * When the final review names requirement ids, and each id belongs to exactly one completed plan
 * part, rerun those parts instead of sending the whole root back. Any unmapped or blocked check
 * falls back to the ordinary root rework.
 */
export function selectTargetedRework(
  task: Task,
  failures: readonly FailedReviewCheck[],
): TargetedReworkSelection | null {
  if (!strictDeliveryRoot(task) || !failures.length) return null;
  if (failures.some((failure) => failure.blocked)) return null;
  if (failures.some((failure) => !failure.failedRequirements?.length)) return null;
  const ids = [...new Set(failures.flatMap((failure) => failure.failedRequirements ?? []))].sort((a, b) => a - b);
  if (!ids.length) return null;
  const state = readRequirementState(task);
  const mapping = readPlanRequirementMap(task);
  if (!state || !mapping?.explicit || mapping.renewal !== task.renewals) return null;
  const known = knownRequirementIds(state);
  if (ids.some((id) => !known.has(id))) return null;
  const children = db().children(task.id).filter((child) => child.planKey?.startsWith(`${task.renewals}:`));
  const byKey = new Map(children.map((child) => [child.planKey!, child]));
  const selected = new Map<string, { task: Task; requirementIds: number[] }>();
  for (const id of ids) {
    const owners = mapping.parts.filter((part) => part.requirementIds.includes(id));
    if (owners.length !== 1) return null;
    const owner = owners[0]!;
    const child = byKey.get(owner.planKey);
    if (!child || child.id !== owner.taskId || child.status !== 'done' || child.parentId !== task.id) return null;
    const row = selected.get(child.id) ?? { task: child, requirementIds: [] };
    row.requirementIds.push(id);
    selected.set(child.id, row);
  }
  // A corrected input invalidates its consumers, even when they own different
  // checks. Walk the existing DAG in either declaration order. Only the named
  // owners have failed checks, the other parts need to refresh their inputs.
  const changed = new Set([...selected.values()].map(part => part.task.planKey!));
  for (const key of changed) {
    for (const child of children) {
      if (!child.dependsOn.includes(key) || selected.has(child.id)) continue;
      selected.set(child.id, { task: child, requirementIds: [] });
      changed.add(child.planKey!);
    }
  }
  // Do not replay actions, communications, nested plans or privileged runs
  // as a side effect of a text review. Leave those to the parent repair path.
  if (task.meta.teamExchanges || state.host?.parallel || task.meta.discussionId ||
      [...selected.values()].some(({task: child}) => child.status !== 'done' || child.rootId !== task.rootId ||
        child.meta.mergedInto || child.route !== 'explore' || child.trust !== 'read' || child.web || child.meta.browser === '1' ||
        child.contract.artifacts.length || db().children(child.id).length || db().runs(child.id).some(run => run.toolCalls || run.trust !== 'read'))) return null;
  const parts = [...selected.values()].map((part) => ({ ...part, requirementIds: part.requirementIds.sort((a, b) => a - b) }));
  if (!parts.length) return null;
  return { requirementIds: ids, parts, state };
}

/**
 * The child's rework block. It carries the exact active obligation text and test, but the full
 * requirement set remains on the root for the final review; this is a narrowed request, not a new
 * smaller contract.
 */
export function targetedReworkInstruction(state: ActiveRequirementState, ids: readonly number[]): string {
  if (!ids.length) return 'A dependency was repaired. Recheck your assigned work using the new upstream results supplied here. Replace all conclusions derived from the earlier version.';
  const selected = ids.flatMap((id) => {
    const item = state.items.find((entry) => entry.id === id);
    return item ? [item] : [];
  });
  return [
    `## Targeted rework: requirement${selected.length === 1 ? '' : 's'} ${selected.map((item) => item.id).join(', ')}`,
    'The independent final review found only these active obligations unmet. Revise the mapped work so each one passes.',
    'Keep every other accepted result and do not narrow the root task: the original obligations remain in force.',
    ...selected.map((item) => `- requirement ${item.id}: ${JSON.stringify(item.requirement)}\n  test: ${JSON.stringify(item.test)}`),
  ].join('\n').slice(0, 8_000);
}

export function requirementDigestForState(state: ActiveRequirementState | null): string | null {
  return state ? requirementStateDigest(state) : null;
}

export function requirementIdsForChild(task: Pick<Task, 'meta'>): number[] {
  const raw = task.meta.requirementIds;
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id > 0))];
  } catch {
    return [];
  }
}
