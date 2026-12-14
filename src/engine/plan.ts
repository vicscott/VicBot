import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { browserAvailable } from "../browser";
import { LIMITS } from "../config";
import { db } from "../store";
import { FINAL, type DiscussionCast, type PlanItem, type Task } from "../types";
import { kick } from "../wake/kick";
import { createTask } from "./create";
import { openCard } from "./host";
import { PLAN_REPLAN_META, completePlanAmendmentReplan, planAmendmentHeld, schedulePlanAmendmentReplan } from "./plan-amendment";
import { advancePlanDiscussion, planDiscussion, preparePlanDiscussion, startPlanDiscussion } from "./plan-discussion";
import { synthesisParts } from "./research";
import { defaultTrust, lowerTrust } from "./policy";
import { settle } from "./settle";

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
    ...parent.contract.acceptance.flatMap((check) => (check.kind === "file" ? [check.path] : [])),
  ].filter((path, index, all) => all.indexOf(path) === index);
}

/** Validates a chair's plan: size, unique keys, known dependencies, no cycles. */
export function validatePlan(plan: PlanItem[], parent?: Pick<Task, "contract">): string | null {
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
    const planned = new Set(plan.flatMap(effectiveArtifacts));
    const missing = requiredDeliverables(parent).filter((path) => !planned.has(path));
    if (missing.length) return `the plan does not produce required deliverable(s): ${missing.join(", ")}`;
  }
  return null;
}

const round = (t: Task) => `${t.renewals}:`;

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
export function createChildren(parent: Task, plan: PlanItem[], cast?: DiscussionCast, requestTrace?: string | null): string | null {
  const bad = validatePlan(plan, parent);
  if (bad) return bad;
  if (parent.meta[PLAN_REPLAN_META] && plan.some((part) => part.route === "operate" || part.browser)) {
    return "a requirement change needs fresh authorization for any host or browser operation. Re-plan the available evidence and ask the person to authorize a separate operation.";
  }
  const discussion = preparePlanDiscussion(parent, cast);
  if (discussion.error) return discussion.error;
  const store = db();
  const prefix = round(parent);
  const stored = store.task(parent.id)?.meta ?? parent.meta;
  // An explicit request wins; without one the plan keeps the request it already had, and a plan created
  // with neither has none. Never "the newest open trace": that is how a message nobody dispatched took
  // over a plan it never asked for.
  const request = requestTrace ?? (typeof stored.requestTrace === "string" && stored.requestTrace ? stored.requestTrace : null);
  store.tx(() => {
    if (request) store.patchTask(parent.id, { meta: { ...(store.task(parent.id)?.meta ?? parent.meta), requestTrace: request } });
    if (discussion.state) startPlanDiscussion(parent, discussion.state);
    for (const item of plan) {
      const child = createTask({
        goal: `${item.goal}\n\nThis is one part of a larger task: ${parent.title}`,
        title: `${item.key}: ${item.goal.split("\n")[0]!.slice(0, 70)}`,
        route: item.route,
        effort: item.effort,
        parent,
        cwd: parent.cwd,
        web: item.web ?? parent.web,
        trust: lowerTrust(parent.ceiling, defaultTrust(item.route)),
        planKey: prefix + item.key,
        dependsOn: item.dependsOn.map((d) => prefix + d),
        contract: item.contract ?? { acceptance: [], constraints: parent.contract.constraints, artifacts: effectiveArtifacts(item) },
        meta: item.browser && browserAvailable() ? { browser: "1" } : item.route === "explore" ? { browser: "0" } : undefined,
      });
      if (!item.dependsOn.length && !planAmendmentHeld(parent)) store.enqueue(child.id, "start", {}, `start:${child.id}`);
      else if (item.dependsOn.length) store.patchTask(child.id, { statusReason: `waits for ${item.dependsOn.join(", ")}` });
    }
    store.transition(parent.id, "any", "waiting_child", {}, `${plan.length} part(s) planned`);
    completePlanAmendmentReplan(parent.id);
    if (planAmendmentHeld(parent)) store.enqueue(parent.id, "child", {});
  });
  kick();
  return null;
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
    const absolute = resolve(parent.cwd, path);
    try {
      if (!existsSync(absolute)) return true;
      const stat = statSync(absolute);
      return !stat.isFile() || stat.size === 0;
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
  return [
    "## Planned-part completion",
    `All ${current.length} planned part(s) are represented below. The final deliverable must account for every part goal and reconcile conflicts; concatenating the part answers is not completion.`,
    deliverables.length ? `Required files: ${deliverables.join(", ")}` : "Required files: none declared.",
    ...current.map((kid) => {
      const result = (kid.result ?? "(no answer)").replace(/\s+/g, " ").trim().slice(0, 900);
      return `- ${partName(kid)} [${kid.status}] ${kid.goal.split("\n")[0]!.slice(0, 240)}\n  Result: ${result}`;
    }),
  ].join("\n");
}

/** A child settled: start what is now unblocked, renew the plan on failure, or verify the whole. */
export function coordinate(parent: Task): void {
  const store = db();
  const kids = store.children(parent.id);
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
    store.enqueue(parent.id, "start", { chair: true, evidence: `Earlier plan results:\n${evidence}` }, `renew:${parent.id}:${parent.renewals + 1}`, requestTraceFor(parent));
    kick();
    return;
  }
  const ready = current.filter((k) => k.status === "queued" && k.dependsOn.every((d) => byKey.get(d)?.status === "done"));
  for (const k of ready) {
    const context = k.dependsOn
      .map((depKey) => {
        const dep = byKey.get(depKey);
        if (!dep?.result?.trim()) return null;
        const label = partName(dep);
        return {
          name: `upstream-${label}`.slice(0, 40),
          text: `## Completed upstream part ${label}: ${dep.title}\n${dep.result.trim().slice(0, 3800)}`,
          source: "engine",
        };
      })
      .filter((x): x is { name: string; text: string; source: string } => x !== null);
    store.enqueue(k.id, "start", context.length ? { context } : {}, `start:${k.id}`);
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
      store.enqueue(parent.id, "start", { parts, synthesis: true }, `synthesize:${parent.id}:${parent.renewals}`, requestTraceFor(parent));
      kick();
      return;
    }
    store.transition(parent.id, "any", "queued", {}, "all parts done; verifying");
    store.enqueue(parent.id, "verify", {}, `verify:${parent.id}:${parent.renewals}`, requestTraceFor(parent));
    kick();
  }
}
