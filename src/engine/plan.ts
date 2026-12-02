import { browserAvailable } from "../browser";
import { LIMITS } from "../config";
import { db } from "../store";
import { FINAL, type PlanItem, type Task } from "../types";
import { kick } from "../wake/kick";
import { createTask } from "./create";
import { openCard } from "./host";
import { synthesisParts } from "./research";
import { defaultTrust, lowerTrust } from "./policy";
import { settle } from "./settle";

/**
 * A failed or cancelled part invalidates the plan. A blocked part does not: it is waiting for the
 * person, and the rest of the plan is still valid. Treating "blocked" as failure used to cancel
 * healthy siblings and re-plan a question the person was already answering.
 */
const BROKEN = ["failed", "cancelled"];

/** Validates a chair's plan: size, unique keys, known dependencies, no cycles. */
export function validatePlan(plan: PlanItem[]): string | null {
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
  return done.size === plan.length ? null : "the plan has a dependency cycle";
}

const round = (t: Task) => `${t.renewals}:`;
const partName = (t: Task) => t.planKey?.split(":").slice(1).join(":") || t.id;

export function createChildren(parent: Task, plan: PlanItem[]): string | null {
  const bad = validatePlan(plan);
  if (bad) return bad;
  const store = db();
  const prefix = round(parent);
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
      // Read-only explore parts cannot write workspace files; keep their contract artifact-free so
      // they return findings in their answer (which coordinate() passes to downstream dependsOn parts).
      contract: item.contract ?? { acceptance: [], constraints: parent.contract.constraints, artifacts: item.route === "explore" ? [] : item.artifacts },
      // Chair parts declare browser needs explicitly; do not leak parent browser onto read-only explore parts.
      meta: item.browser && browserAvailable() ? { browser: "1" } : item.route === "explore" ? { browser: "0" } : undefined,
    });
    if (!item.dependsOn.length) store.enqueue(child.id, "start", {}, `start:${child.id}`);
    else store.patchTask(child.id, { statusReason: `waits for ${item.dependsOn.join(", ")}` });
  }
  store.transition(parent.id, "any", "waiting_child", {}, `${plan.length} part(s) planned`);
  kick();
  return null;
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
  if (blocked.length) {
    const why = `${blocked.length === 1 ? "part" : "parts"} ${blocked.map(partName).join(", ")} blocked; waiting for you`;
    if (parent.statusReason !== why) store.patchTask(parent.id, { statusReason: why });
    return;
  }
  const broken = current.filter((k) => BROKEN.includes(k.status));
  if (broken.length) {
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
    store.enqueue(parent.id, "start", { chair: true, evidence: `Earlier plan results:\n${evidence}` }, `renew:${parent.id}:${parent.renewals + 1}`);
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
  if (current.length && current.every((k) => k.status === "done")) {
    // A research plan is not a pile of parts: the parent writes one cited answer from all of them.
    if (parent.meta.research === "1" && parent.meta.synthesized !== "1") {
      const parts = synthesisParts(current);
      store.patchTask(parent.id, { meta: { ...parent.meta, synthesized: "1" } });
      store.event(parent.id, null, { kind: "notice", text: `All ${parts.length} research parts are done; synthesizing one cited answer.` });
      store.transition(parent.id, "any", "queued", {}, "all parts done; synthesizing");
      store.enqueue(parent.id, "start", { parts }, `synthesize:${parent.id}:${parent.renewals}`);
      kick();
      return;
    }
    const result = current.map((k) => `## ${k.planKey!.split(":")[1]}\n${k.result ?? "(no answer)"}`).join("\n\n");
    store.patchTask(parent.id, { result });
    store.transition(parent.id, "any", "queued", {}, "all parts done; verifying");
    store.enqueue(parent.id, "verify", {}, `verify:${parent.id}:${parent.renewals}`);
    kick();
  }
}
