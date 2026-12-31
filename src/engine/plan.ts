import { artifactBytes } from './artifact-bytes';

import { browserAvailable } from "../browser";
import { LIMITS } from "../config";
import { db } from "../store";
import { FINAL, type DiscussionCast, type PlanItem, type Task } from "../types";
import { kick } from "../wake/kick";
import { researchAccess } from './research-access';
import { createTask } from "./create";
import { openCard } from "./host";
import { PLAN_REPLAN_META, completePlanAmendmentReplan, planAmendmentHeld, schedulePlanAmendmentReplan } from "./plan-amendment";
import { advancePlanDiscussion, planDiscussion, preparePlanDiscussion, startPlanDiscussion } from "./plan-discussion";
import { synthesisParts } from "./research";
import { buildHandoffPacket, recordHandoffPacket } from "./handoff-packet";
import { resolveTalkFrame } from "../context/talk-frame";
import { bindingProblem, ensureBranchChair, resolveBinding, type ChairRef } from "../workspace/binding";
import { defaultTrust, lowerTrust } from "./policy";
import { settle } from "./settle";
import { PLAN_REQUIREMENT_MAP_META, REQUIREMENT_STATE_META, latestBriefRevision, planHandoffs, readRequirementState, requirementStateDigest, type ActiveRequirementState } from './delivery-coverage';
import { selectDraft } from './plan-history';
import { planCoverageProblem, planRequirementCovers, planRequirementMapValue, planRequirementMapping, readPlanRequirementMap, PLAN_MAPPING_ERROR } from './plan-obligations';
import { childGate } from '../bots/child';
import { parallelEvidence } from '../workspace/parallel-evidence';
import { gateReadySteps, gateSynthesis } from "../autonomy/steps";
import { grantForTask, permissionDigest } from "../context/scope";
import { dependencyState } from "../workspace/dependencies";

export const PLAN_REUSE_BASIS_META = "planReuseBasis";
export const PLAN_REUSE_SOURCE_META = "planReuseSource";

function reusablePlanBasis(parent: Task, item: PlanItem, request: string | null): string | null {
  // Reuse is limited to independent, read-only local work. Web, browser, writes,
  // deliverable files and review checks need their own current execution.
  if (item.route !== "explore" || item.dependsOn.length || parent.web || item.web === true || item.browser === true || item.artifacts.length ||
      parent.meta.browser === '1' || item.contract?.artifacts.length || item.contract?.acceptance.length) return null;
  const inputs = dependencyState(parent);
  if (inputs.problem) return null;
  const requirements = readRequirementState(parent);
  const frame = resolveTalkFrame(parent.rootId || parent.id);
  const brief = latestBriefRevision(parent.id);
  if (frame.state !== 'ok' && frame.state !== 'not-applicable') return null;
  return new Bun.CryptoHasher('sha256').update(JSON.stringify({
    version: 2,
    parentContract: parent.contract,
    actor: [parent.meta.actorDevice, parent.meta.actorScope, parent.meta.project],
    inputs: [parent.meta.readChoices, parent.meta.packs, parent.meta.workspaceOnly],
    goal: item.goal,
    contract: item.contract ?? { acceptance: [], constraints: parent.contract.constraints, artifacts: item.artifacts },
    route: item.route,
    effort: item.effort,
    trust: lowerTrust(parent.ceiling, defaultTrust(item.route)),
    web: false,
    browser: false,
    request,
    requestVersion: requirements ? requirementStateDigest(requirements) : null,
    goalVersion: parent.goal,
    brief,
    conversation: frame.state === "ok" && frame.frame ? frame.frame.sourceRevision : null,
    sourceInputs: inputs.hash,
    grant: permissionDigest(grantForTask(parent)),
  })).digest('hex');
}

/**
 * A failed or cancelled part invalidates the plan. A blocked part does not: it is waiting for the
 * person, and the rest of the plan is still valid. Treating "blocked" as failure used to cancel
 * healthy siblings and re-plan a question the person was already answering.
 */
const BROKEN = ["failed", "cancelled"];

function effectiveArtifacts(item: PlanItem): string[] {
  return item.route === "explore" ? [] : item.artifacts;
}

function requiredDeliverables(parent: Pick<Task, "contract">): string[] {
  return [
    ...parent.contract.artifacts,
    ...parent.contract.acceptance.flatMap((check) => (check.kind === 'file' || check.kind==='artifact' || check.kind==='table' ? [check.path] : [])),
  ].filter((path, index, all) => all.indexOf(path) === index);
}

/** Validates a chair's plan: size, unique keys, known dependencies, no cycles. */
export function validatePlan(plan: PlanItem[], parent?: Pick<Task, "contract"> & Partial<Pick<Task, "meta" | "web">>): string | null {
  if (!plan.length) return "the plan is empty";
  if (plan.length > LIMITS.planChildren) return `the plan has ${plan.length} parts; at most ${LIMITS.planChildren}`;
  const keys = new Set(plan.map((p) => p.key));
  if (keys.size !== plan.length) return "plan keys are not unique";
  for (const p of plan) for (const d of p.dependsOn) if (!keys.has(d)) return `${p.key} depends on unknown ${d}`;
  const done = new Set<string>();
  let progress = true;
  while (progress) {
    progress = false;
    for (const p of plan) if (!done.has(p.key) && p.dependsOn.every((d) => done.has(d))) (done.add(p.key), (progress = true));
  }
  if (done.size !== plan.length) return "the plan has a dependency cycle";
  if (parent) {
    const planned = new Set<string>();
    for(const item of plan) for(const path of new Set(effectiveArtifacts(item))) {
      if(planned.has(path)) return `multiple writers for deliverable ${path}`;
      planned.add(path);
    }
    const missing = requiredDeliverables(parent).filter((path) => !planned.has(path));
    if (missing.length) return `the plan does not produce required deliverable(s): ${missing.join(", ")}`;
    const requirements = parent.meta ? readRequirementState(parent as Pick<Task, "meta">) : null;
    const requirementProblem = planCoverageProblem(plan, requirements);
    if (requirementProblem) return requirementProblem;
    for (const item of plan) {
      if (item.web && !parent.web) return `${item.key} requires web research permission`;
      if (item.browser && parent.meta?.browser !== '1') return `${item.key} requires browser permission`;
    }
  }
  return null;
}

const round = (t: Task) => `${t.renewals}:`;

// Consumed inbox rows retain their unique keys. A repair produces a new
// candidate in the same round. Keep the original keys for the first pass.
export function planEventKey(parent: Task, event: 'synthesize' | 'verify' | 'verify-after-synthesis'): string {
  return `${event}:${parent.id}:${parent.renewals}${parent.reworks ? `:rework:${parent.reworks}` : ''}`;
}

/**
 * The request a planned task is serving.
 *
 * Written when the plan was created; the fallback covers a task planned before this field existed, and
 * is deliberately the same read `createChildren` now performs once. It is never the "newest trace of the
 * task" at synthesis time, because that could be a note somebody sent while the plan was running.
 */
function requestTraceFor(parent: Task): string | null {
  return typeof parent.meta.requestTrace === "string" && parent.meta.requestTrace ? parent.meta.requestTrace : null;
}
const partName = (t: Task) => t.planKey?.split(":").slice(1).join(":") || t.id;

/**
 * `requestTrace` is the request that actually asked for this plan: the chair execution that produced it.
 *
 * It used to be looked up as "the newest open trace of the task", which is a guess. A request that was
 * claimed and linked but never dispatched, or an ordinary message that arrived while the chair was still
 * thinking, is newer — and the plan and its answer would be attributed to it. The caller knows which
 * execution is planning, so it says so; the record stores it and nothing re-derives it later.
 */
import {validateExchanges,type Exchange} from '../workspace/exchanges';
export function createChildren(parent: Task, plan: PlanItem[], cast?: DiscussionCast, requestTrace?: string | null, description?: import('../types').Verdict['description'], authority?: ChairRef | null, exchanges?:Exchange[]): string | null {
  if (process.env.VICBOT_TALK_TASK_DRAIN === '1') return 'new plan branches are paused during drain';
  const store = db();
  const live = store.task(parent.id);
  if (!live || live.renewals !== parent.renewals || live.meta[REQUIREMENT_STATE_META] !== parent.meta[REQUIREMENT_STATE_META] ||
      (live.meta[REQUIREMENT_STATE_META] && !readRequirementState(live))) {
    return 'the planning round or active requirements changed before dispatch. Refresh the plan before starting any part.';
  }
  // Preserve work on supplied material when a planner asks for an unavailable
  // tool. Validate the narrowed plan, retain a receipt of each denied request.
  const requested = plan;
  const access = researchAccess(live);
  plan = requested.map(item => ({ ...item, web: access.web && item.web !== false, browser: access.browser && item.browser === true }));
  const bad = validatePlan(plan, live) ?? validateExchanges(plan,exchanges);
  if (bad) return bad;
  // Who may create branches: the Host of a main Talk, or the live Chair of this branch. A call that
  // names another branch's Chair is refused here as well as at the receipt, so a plan dispatched with
  // a copied authority cannot start work in a branch it does not manage.
  const parentBinding = resolveBinding(parent);
  if (authority) {
    if (!parentBinding || parentBinding.manager !== "chair" || parentBinding.instanceId !== authority.instanceId || parentBinding.generation !== authority.generation)
      return "the Chair binding changed before this plan was applied; no part was started";
  } else if (!parentBinding) {
    return bindingProblem(parent) ?? "this task has no resolvable manager; no part was started";
  }
  if (parent.meta[PLAN_REPLAN_META] && plan.some((part) => part.route === "operate" || part.browser)) {
    return "a requirement change needs fresh authorization for any host or browser operation. Re-plan the available evidence and ask the person to authorize a separate operation.";
  }
  if (parent.meta[PLAN_REPLAN_META] && parent.trust === 'read' && parent.route === 'explore' &&
      plan.some(part => part.route !== 'explore' || part.artifacts.length || part.contract?.artifacts.length)) {
    return 'Revising a read-only discussion cannot authorize new file operations. Keep every part read-only.';
  }
  const drafts = new Map<string,string>();
  for (const [i,part] of plan.entries()) {
    // A dependent branch gets the new upstream packet exclusively. Ignore
    // a redundant historical hint here without looking up any old material.
    if (part.previousPart === undefined || part.dependsOn.length) continue;
    const ref = selectDraft(live,part.previousPart,live.meta[PLAN_REPLAN_META]);
    if (!ref || part.route!=='explore' || requested[i]!.web || requested[i]!.browser || cast || exchanges?.length ||
        part.artifacts.length || part.contract?.artifacts.length || part.contract?.acceptance.length) {
      return `${PLAN_MAPPING_ERROR}. Unavailable previousPart for ${part.key}. Use a valid offered key only, or omit the field and work from current authorized inputs.`;
    }
    drafts.set(part.key,JSON.stringify(ref));
  }
  const discussion = preparePlanDiscussion(parent, cast);
  if (discussion.error) return discussion.error;
  const prefix = round(parent);
  const stored = live.meta;
  // An explicit request wins; without one the plan keeps the request it already had, and a plan created
  // with neither has none. Never "the newest open trace": that is how a message nobody dispatched took
  // over a plan it never asked for.
  const request = requestTrace ?? (typeof stored.requestTrace === "string" && stored.requestTrace ? stored.requestTrace : null);
  const talk = resolveTalkFrame(parent.rootId || parent.id);
  const requirements = readRequirementState(parent);
  const covers = new Map((planRequirementCovers(plan, requirements) ?? []).map((row) => [row.planKey, row.requirementIds]));
  const childByKey = new Map<string, Pick<Task, "id" | "planKey">>();
  store.tx(() => {
    const current = store.task(parent.id)!;
    const allowed = researchAccess(current);
    for (const [index, item] of plan.entries()) {
      const requirementIds = covers.get(item.key) ?? [];
      const childMeta: Record<string, string> = {};
      const web = allowed.web && item.web === true;
      const browser = allowed.browser && item.browser === true && browserAvailable();
      childMeta.browser = browser ? '1' : '0';
      const withheld = [requested[index]!.web && !web && 'web', requested[index]!.browser && !browser && 'browser'].filter(Boolean);
      if (withheld.length) {
        childMeta.withheldAccess = withheld.join(', ');
        store.event(parent.id, null, {kind: 'notice', text: `${item.key}: ${childMeta.withheldAccess} unavailable. Work is restricted to authorized sources.`});
      }
      if (requirementIds.length) childMeta.requirementIds = JSON.stringify(requirementIds);
      const draft = drafts.get(item.key);
      if (draft) childMeta.previousDraft = draft;
      const child = createTask({
        goal: `${item.goal}\n\nThis is one part of a larger task: ${parent.title}`,
        title: `${item.key}: ${item.goal.split("\n")[0]!.slice(0, 70)}`,
        route: item.route,
        effort: item.effort,
        parent: current,
        cwd: current.cwd,
        web,
        trust: lowerTrust(parent.ceiling, defaultTrust(item.route)),
        planKey: prefix + item.key,
        dependsOn: item.dependsOn.map((d) => prefix + d),
        contract: item.contract ? {...item.contract,constraints:[...new Set([...parent.contract.constraints,...item.contract.constraints])]} : { acceptance: [], constraints: parent.contract.constraints, artifacts: effectiveArtifacts(item) },
        meta: Object.keys(childMeta).length ? childMeta : undefined,
      });
      const reuseBasis = draft || withheld.length || discussion.state || exchanges?.length ? null : reusablePlanBasis(current, item, request);
      let reusable: Task | undefined;
      if (reuseBasis && current.renewals > 0) {
        reusable = store.children(parent.id).find((prior) => prior.id !== child.id && prior.status === "done" &&
          prior.planKey?.startsWith(`${current.renewals - 1}:`) && prior.goal === child.goal && prior.route === child.route &&
          JSON.stringify(prior.contract) === JSON.stringify(child.contract) && !prior.meta.withheldAccess &&
          !store.children(prior.id).length && !store.notes(prior.id).length &&
          !store.runs(prior.id).some(run => run.toolCalls || run.readRefs?.length || run.privateInputs || run.imageInputs?.length || run.trust !== 'read' || run.status !== 'ended') &&
          prior.effort === child.effort && prior.trust === child.trust && prior.web === false && prior.meta.browser !== "1" &&
          prior.result?.trim() && !prior.resultInvalid && prior.meta.deliveryInvalid !== '1' && !prior.meta.mergedInto && !dependencyState(prior).problem &&
          prior.dependsOn.length === 0 && prior.contract.acceptance.length === 0 && prior.contract.artifacts.length === 0 &&
          prior.meta[PLAN_REUSE_BASIS_META] === reuseBasis &&
          permissionDigest(grantForTask(prior)) === permissionDigest(grantForTask(child)));
      }
      if (reusable) {
        store.patchTask(child.id, { result: reusable.result, meta: { ...child.meta, [PLAN_REUSE_BASIS_META]: reuseBasis!, [PLAN_REUSE_SOURCE_META]: reusable.id } });
        store.transition(child.id, ["queued"], "done", {}, `read-only result reused from #${reusable.id} after current source and authorization checks`);
      } else if (reuseBasis) {
        store.patchTask(child.id, { meta: { ...child.meta, [PLAN_REUSE_BASIS_META]: reuseBasis } });
      }
      childByKey.set(item.key, { id: child.id, planKey: child.planKey });

      // The branch and its one live Chair are written in this same transaction. A part without a
      // Chair is a branch nobody may manage, and a later repair would let a receipt arrive against a
      // generation the branch never created.
      ensureBranchChair(child.id, parent.rootId || parent.id);
      if (reusable) {
        // The current round includes the source branch's recorded answer, but keeps an
        // explicit pointer so the UI can explain where it came from.
        store.event(child.id, null, { kind: "notice", text: `Reused verified read-only result from #${reusable.id}; source and authorization checks passed.` });
      }
      recordPartHandoff(parent, child, talk);
      if (!reusable && !item.dependsOn.length && !planAmendmentHeld(parent)) store.enqueue(child.id, "start", {}, `start:${child.id}`);
      else if (item.dependsOn.length) store.patchTask(child.id, { statusReason: `waits for ${item.dependsOn.join(", ")}` });
    }
    const mapping = planRequirementMapping(parent, plan, childByKey, requirements);
    const meta: Record<string, string> = { ...stored, teamExchanges: exchanges?.length ? JSON.stringify(exchanges) : "" };
    if (mapping) meta[PLAN_REQUIREMENT_MAP_META] = planRequirementMapValue(mapping);
    else delete meta[PLAN_REQUIREMENT_MAP_META];
    delete meta.planCoverageRetry;
    if (description || exchanges?.length || stored.teamExchanges || mapping || stored[PLAN_REQUIREMENT_MAP_META] || stored.planCoverageRetry) {
      store.patchTask(parent.id, { meta: description ? { ...meta, hostBrief: JSON.stringify({ ...description, traceId: request }) } : meta });
    }
    if (request) store.patchTask(parent.id, { meta: { ...(store.task(parent.id)?.meta ?? parent.meta), requestTrace: request } });
    if (discussion.state) startPlanDiscussion(parent, discussion.state);
    store.transition(parent.id, "any", "waiting_child", {}, `${plan.length} part(s) planned`);
    completePlanAmendmentReplan(parent.id);
    if (planAmendmentHeld(parent) || [...childByKey.values()].some(({ id }) => store.task(id)?.status === 'done')) {
      store.enqueue(parent.id, 'child', {});
    }
  });
  kick();
  return null;
}

function recordPartHandoff(parent: Task, child: Task, talk: ReturnType<typeof resolveTalkFrame>) {
  recordHandoffPacket(buildHandoffPacket({
    from: parent, to: child, purpose: 'plan-part',
    refs: talk.state === 'ok' && talk.frame
      ? [{ order: 1, kind: 'message', label: 'frozen Talk frame', ref: `talk-frame:${talk.frame.id}` }] : [],
    requirements: {
      goal: child.goal,
      doneWhen: [`part ${child.planKey} is recorded done`, ...child.contract.acceptance.map(check => `${check.id}: ${check.kind}`)],
      constraints: child.contract.constraints, artifacts: child.contract.artifacts,
      acceptance: child.contract.acceptance.map(check => check.id),
    },
  }));
}

// A settled temporary instance is terminal. Replace its assignment in the
// same transaction as the review decision, retaining the old task, outputs
// and permit history. A failed registration rolls the whole repair back.
export function replaceClosedPlanPart(parent: Task, child: Task, instruction: string): Task | null {
  const store = db();
  const mapping = readPlanRequirementMap(store.task(parent.id)!);
  const owner = mapping?.parts.find(p => p.taskId === child.id && p.planKey === child.planKey);
  const talk = resolveTalkFrame(parent.rootId);
  if (!mapping || !owner || !resolveBinding(child) || !resolveBinding(parent) ||
      (talk.state !== 'ok' && talk.state !== 'not-applicable') || process.env.VICBOT_TALK_TASK_DRAIN === '1') return null;
  const next = createTask({
    parent, title:child.title, goal:child.goal, contract:child.contract, route:'explore', trust:'read', web:false,
    cwd:parent.cwd, effort:child.effort, designated:child.designated, planKey:child.planKey, dependsOn:child.dependsOn,
    meta:{ browser:'0', requirementIds:JSON.stringify(owner.requirementIds), planRework:instruction, repairedFrom:child.id },
  });
  if (next.status !== 'queued' || permissionDigest(grantForTask(next)) !== permissionDigest(grantForTask(child))) return null;
  ensureBranchChair(next.id,parent.rootId);
  if (!childGate(next).ok) return null;
  store.patchTask(child.id,{planKey:`superseded:${child.planKey}`,meta:{...child.meta,repairedBy:next.id}});
  const replacement = store.patchTask(next.id,{reworks:child.reworks+1})!;
  owner.taskId=next.id;
  store.patchTask(parent.id,{meta:{...store.task(parent.id)!.meta,[PLAN_REQUIREMENT_MAP_META]:planRequirementMapValue(mapping)}});
  recordPartHandoff(parent,replacement,talk);
  return replacement;
}

function currentRound(parent: Task, kids = db().children(parent.id)): Task[] {
  return kids.filter((k) => k.planKey?.startsWith(round(parent)));
}

/**
 * Required files the plan promised to the person. This includes the root contract's artifacts and
 * file checks, plus every non-explore part artifact. Explore artifacts are ignored because
 * createChildren deliberately drops them; counting one would let a read-only part look like it
 * produced a file it cannot write.
 */
export function requiredPlanDeliverables(parent: Task, kids = db().children(parent.id)): string[] {
  const paths = [
    ...requiredDeliverables(parent),
    ...currentRound(parent, kids).flatMap((kid) => (kid.route === "explore" ? [] : kid.contract.artifacts)),
  ];
  return paths.filter((path, index, all) => all.indexOf(path) === index);
}

/** Files that the completed plan still owes. An empty file is not a delivered artifact. */
export function missingPlanDeliverables(parent: Task, kids = db().children(parent.id)): string[] {
  return requiredPlanDeliverables(parent, kids).filter((path) => {
    try {
      return !artifactBytes(parent.cwd,path).length;
    } catch {
      return true;
    }
  });
}

/** What the final synthesizer and reviewer need to check the plan as a whole, not one part at a time. */
export function planCompletionRecord(parent: Task, kids = db().children(parent.id)): string {
  const current = currentRound(parent, kids);
  if (!current.length) return "";
  const deliverables = requiredPlanDeliverables(parent, kids);
  const parallel = parallelEvidence(parent);
  return [
    "## Planned-part completion",
    `All ${current.length} planned part(s) are represented below. The final deliverable must account for every part goal and reconcile conflicts; concatenating the part answers is not completion.`,
    deliverables.length ? `Required files: ${deliverables.join(", ")}` : "Required files: none declared.",
    ...current.map((kid) => {
      const result = (kid.result ?? "(no answer)").replace(/\s+/g, " ").trim().slice(0, 900);
      const work = parallel?.parts.find(part => part.task === kid.id)?.work;
      const timing = work ? ` Recorded concurrent work: [${work.startedAt}, ${work.endedAt}) ms.` : '';
      return `- ${partName(kid)} [${kid.status}] ${kid.goal.split("\n")[0]!.slice(0, 240)}\n  Completion dependencies: ${JSON.stringify(kid.dependsOn)}.${timing}\n  Result: ${result}`;
    }),
  ].join("\n");
}

function upstreamBlock(dep:Task) {
  const label=partName(dep);
  return {name:`upstream-${label}`.slice(0,40),text:`## Completed upstream part ${label}: ${dep.title}\n${dep.result!.trim().slice(0,3800)}`,source:'engine'};
}

// Scope a verbatim check to one direct dependency and the exact packet this
// consumer received. A partial or stale packet cannot support this check.
export function quotationInput(parent:Task,task:Task,state:ActiveRequirementState) {
  const rule=state.host?.internalQuotes;
  if (!rule || task.dependsOn.length!==1 || parent.id!==task.parentId || task.rootId!==parent.rootId) return null;
  const map=readPlanRequirementMap(parent);
  if (!map?.explicit || map.renewal!==parent.renewals) return null;
  const target=map.parts.find(p=>p.taskId===task.id && p.planKey===task.planKey);
  const source=map.parts.find(p=>p.planKey===task.dependsOn[0]);
  if (!target || !source || !planHandoffs(state).some(({producer,consumer})=>producer && consumer &&
      source.requirementIds.includes(producer) && target.requirementIds.includes(consumer))) return null;
  // Receiving the draft and quoting it may be separate checks in the same brief.
  const duties=state.items.filter(item=>item.requirement===rule.source);
  if (duties.length!==1) return null;
  const owners=map.parts.filter(part=>part.requirementIds.includes(duties[0]!.id));
  if (owners.length!==1 || owners[0]!==target) return null;
  const dep=db().task(source.taskId);
  if (!dep || dep.parentId!==parent.id || dep.rootId!==parent.rootId || dep.planKey!==source.planKey ||
      !dep.planKey.startsWith(`${parent.renewals}:`) || dep.status!=='done' || dep.resultInvalid || dep.meta.deliveryInvalid==='1' ||
      dep.meta.mergedInto || dep.meta.withheldAccess || dep.trust!=='read' || dep.web || dep.meta.browser==='1' ||
      dep.route!=='explore' || !dep.result?.trim() || dep.result.length>3800) return null;
  const delivered=db().inbox(task.id).findLast(e=>e.status!=='pending' && (e.kind==='start' || e.kind==='rework') && Array.isArray(e.payload.context));
  const context=[upstreamBlock(dep)];
  if (JSON.stringify(delivered?.payload.context)!==JSON.stringify(context)) return null;
  return {context,text:dep.result.trim(),count:rule.count};
}

/** A child settled: start what is now unblocked, renew the plan on failure, or verify the whole. */
export function coordinate(parent: Task): void {
  const store = db();
  // Child notifications may carry a snapshot from before an amendment. Never
  // settle a superseded round or ignore a newer requirement in the same round.
  const live = store.task(parent.id);
  if (!live || live.renewals !== parent.renewals) return;
  parent = live;
  // The front desk can attach a short-lived intake task while the person
  // adds a requirement. Its cancellation after routing is not a handoff.
  const kids = store.children(parent.id).filter(k => k.meta.kind !== 'semantic-intake' && k.meta.kind !== 'semantic-preview');
  if (!kids.length) return;
  const latest = kids.at(-1)!;
  if (!latest.planKey) {
    // A handoff parent waits on exactly one child. A blocked child is a question for the person,
    // not a failed handoff: keep waiting, and accept a late "done" if the child is retried later.
    if (parent.status !== "waiting_child" && parent.status !== "blocked") return;
    const handoffKid = latest;
    if (!FINAL.includes(handoffKid.status)) return;
    if (handoffKid.status === "done") {
      settle(parent.id, "done", `done by #${handoffKid.id}`, { result: handoffKid.result });
      return;
    }
    if (parent.status === "blocked") return;
    if (handoffKid.status === "blocked") {
      const why = `handoff #${handoffKid.id} is blocked; waiting for you`;
      if (parent.statusReason !== why) store.patchTask(parent.id, { statusReason: why });
      return;
    }
    settle(parent.id, "blocked", `handoff #${handoffKid.id} ${handoffKid.status}: ${handoffKid.statusReason ?? ""}`);
    return;
  }
  if (parent.status !== "waiting_child") return;
  const current = kids.filter((k) => k.planKey?.startsWith(round(parent)));
  const byKey = new Map(current.map((k) => [k.planKey!, k]));
  const blocked = current.filter((k) => k.status === "blocked");
  const broken = current.filter((k) => BROKEN.includes(k.status));
  if (planAmendmentHeld(parent)) {
    const extraEvidence = broken.length
      ? broken.map((k) => `- ${k.planKey}: ${k.status} — ${k.statusReason ?? ""}`).join("\n")
      : undefined;
    const amendment = schedulePlanAmendmentReplan(parent, { extraEvidence });
    if (amendment.action !== "none") return;
  }
  if (!blocked.length && broken.length) {
    const active = current.filter((k) => !FINAL.includes(k.status) && (k.status !== "queued" || store.runs(k.id).length > 0));
    if (active.length) return;
    const evidence = broken.map((k) => `- ${k.planKey}: ${k.status} — ${k.statusReason ?? ""}`).join("\n");
    if (parent.renewals >= LIMITS.renewals) {
      settle(parent.id, "blocked", `parts failed after ${parent.renewals} renewal(s)`);
      openCard({ taskId: parent.id, kind: "blocked", title: `#${parent.id} is stuck after ${parent.renewals} re-plans`, body: evidence, options: [{ id: "retry", label: "Try again" }, { id: "close", label: "Close it" }], allowText: true });
      return;
    }
    for (const k of current) if (!FINAL.includes(k.status)) settle(k.id, "cancelled", "the plan was renewed");
    store.patchTask(parent.id, { renewals: parent.renewals + 1 });
    store.transition(parent.id, "any", "queued", {}, `re-planning (renewal ${parent.renewals + 1})`);
    store.enqueue(parent.id, "start", { plan: true, evidence: `Earlier plan results:\n${evidence}` }, `renew:${parent.id}:${parent.renewals + 1}`, requestTraceFor(parent));
    kick();
    return;
  }
  // A part whose dependency delivered a result computed from an input version the person has not
  // decided on yet does not start on its own. It is parked with the reason and the version, the other
  // ready parts start, and the shared question is one card. `ready` still means "its dependencies are
  // done"; this is the narrower question of what the result it would consume was computed from.
  const ready = gateReadySteps(parent, current.filter((k) => k.status === "queued" && k.dependsOn.every((d) => byKey.get(d)?.status === "done")));
  for (const k of ready) {
    const context = k.dependsOn
      .map((depKey) => {
        const dep = byKey.get(depKey);
        if (!dep?.result?.trim()) return null;
        return upstreamBlock(dep);
      })
      .filter((x): x is { name: string; text: string; source: string } => x !== null);
    if (k.meta.planRework) {
      store.enqueue(k.id, 'rework', { block: k.meta.planRework, context }, `targeted-rework:${k.id}:${k.reworks}`, requestTraceFor(parent));
    } else {
      store.enqueue(k.id, "start", context.length ? { context } : {}, `start:${k.id}`);
    }
  }
  if (ready.length) kick();
  if (blocked.length) {
    const done = current.filter((k) => k.status === "done");
    const why = `${done.length}/${current.length} part(s) done; ${blocked.length === 1 ? "part" : "parts"} ${blocked.map(partName).join(", ")} blocked; waiting for you`;
    const partial = done.length
      ? `## Partial result — ${done.length}/${current.length} parts complete\n\n${done.map((k) => `## ${partName(k)}\n${k.result ?? "(no answer)"}`).join("\n\n")}\n\n## Waiting on\n${blocked.map((k) => `- ${partName(k)}: ${k.statusReason ?? "blocked"}`).join("\n")}`
      : parent.result;
    if (parent.statusReason !== why || parent.result !== partial) store.patchTask(parent.id, { statusReason: why, ...(partial ? { result: partial } : {}) });
    return;
  }
  if (current.length && current.every((k) => k.status === "done")) {
    // A child result is adopted only while it is still the child this plan created. A merged or
    // re-parented task can be "done" for another target; its text is not this parent's deliverable.
    const detached = current.filter((k) => k.meta.mergedInto || k.parentId !== parent.id || k.rootId !== parent.rootId);
    if (detached.length) {
      const why = `the plan has completed part(s) that no longer belong to this task: ${detached.map((k) => `${k.planKey ?? k.id}→${k.meta.mergedInto ?? "other parent"}`).join(", ")}`;
      settle(parent.id, "blocked", why);
      return;
    }
    const discussion = planDiscussion(parent);
    const missing = missingPlanDeliverables(parent, current);
    if (missing.length) {
      const why = `the plan finished but required deliverable(s) are missing or empty: ${missing.join(", ")}`;
      const attempt = store.checks(parent.id).filter((check) => check.checkId === "plan-deliverables").length + 1;
      store.addCheck({ taskId: parent.id, runId: null, checkId: "plan-deliverables", kind: "file", ok: false, detail: why, attempt });
      store.event(parent.id, null, { kind: "check", checkId: "plan-deliverables", check: "file", ok: false, detail: why });
      store.event(parent.id, null, { kind: "notice", text: why });
      settle(parent.id, "blocked", why);
      openCard({
        taskId: parent.id,
        kind: "blocked",
        title: `#${parent.id} did not deliver its planned files`,
        body: `${why}\n\nParts may already exist. Fix the missing files, or choose Try again with a note explaining what should be recovered. The work is not reported done until every planned deliverable exists.`,
        options: [
          { id: "retry", label: "Try again" },
          { id: "close", label: "Close it" },
        ],
        allowText: true,
      });
      return;
    }
    if (discussion && advancePlanDiscussion(parent, discussion, current)) return;
    // Every part is done, but a result the final deliverable would consume was computed from an input
    // version the person has not decided on yet. The synthesis waits for that decision; the parts keep
    // their results and nothing is re-run behind the person's back.
    if (gateSynthesis(parent, current)) return;
    const result = current.map((k) => `## ${partName(k)}\n${k.result ?? "(no answer)"}`).join("\n\n");
    store.patchTask(parent.id, { result });
    // A research plan is not a pile of parts: the parent writes one cited answer from all of them.
    if (parent.meta.synthesized !== "1") {
      const parts = synthesisParts(current);
      store.patchTask(parent.id, { meta: { ...parent.meta, synthesized: "1" } });
      store.event(parent.id, null, {
        kind: "notice",
        text:
          parent.meta.research === "1"
            ? `All ${parts.length} research parts are done; synthesizing one cited answer.`
            : `All ${parts.length} planned parts are done; synthesizing one final deliverable.`,
      });
      store.transition(parent.id, "any", "queued", {}, "all parts done; synthesizing then verifying");
      store.enqueue(parent.id, "start", { parts, synthesis: true }, planEventKey(parent, 'synthesize'), requestTraceFor(parent));
      kick();
      return;
    }
    store.transition(parent.id, "any", "queued", {}, "all parts done; verifying");
    store.enqueue(parent.id, "verify", {}, planEventKey(parent, 'verify'), requestTraceFor(parent));
    kick();
  }
}
