import { browserAvailable } from "../browser";
import { LIMITS } from "../config";
import { db } from "../store";
import type { Brief, Task, Verdict } from "../types";
import { kick } from "../wake/kick";
import { createTask, neededCapsFor } from "./create";
import { effectiveGrant } from "./attempt";
import { openCard } from "./host";
import { defaultTrust, lowerTrust } from "./policy";
import { settle } from "./settle";

export function briefText(b: Brief): string {
  const list = (name: string, xs: string[]) => (xs.length ? `\n${name}:\n${xs.map((x) => `- ${x}`).join("\n")}` : "");
  return `${b.goal}${b.done_when ? `\n\nDone when: ${b.done_when}` : ""}${list("Constraints", b.constraints)}${list("Artifacts", b.artifacts)}${list("Already tried", b.tried)}${list("Open questions", b.open_questions)}`;
}

/** Returns why a handoff must be refused, or null when it may go ahead. */
export function refuseHandoff(task: Task, v: Verdict): string | null {
  if (!v.route) return "the verdict names no route";
  if (!v.brief) return "the verdict has no valid brief";
  if (v.route === task.route) return `already on ${v.route}`;
  if (task.visited.length > LIMITS.handoffHops) return `the chain already has ${task.visited.length - 1} hops`;
  if (task.visited.includes(v.route)) return `${v.route} was already visited in this chain`;
  if (task.shape === "designated") return "a designated task does not hand off";
  return null;
}

/** A typed brief becomes a child on the new route. The parent waits; trust never rises. */
export function handoff(task: Task, v: Verdict): void {
  const store = db();
  const refused = refuseHandoff(task, v);
  if (refused) {
    store.event(task.id, null, { kind: "handoff", phase: "failed", route: v.route, reason: refused });
    settle(task.id, "blocked", `handoff refused: ${refused}`);
    openCard({
      taskId: task.id,
      kind: "blocked",
      title: `#${task.id} could not hand off`,
      body: `The handoff was refused: ${refused}`,
      options: [{ id: "retry", label: "Try again" }, { id: "close", label: "Close it" }],
      allowText: true,
    });
    return;
  }
  const route = v.route!;
  const brief = v.brief!;
  // A handoff moves the work onto a route that may need a capability this conversation never had. The
  // route is a statement of what the work needs, not a permission: a research task handing itself off to
  // a build step cannot give itself write. Ask the person, who is the origin of that permission, and
  // record the loan against them when they say yes.
  const missing = neededCapsFor({ route } as Task).filter((cap) => !effectiveGrant(task).grant.caps[cap]);
  if (missing.length) {
    store.event(task.id, null, { kind: "handoff", phase: "asked", route, reason: `${missing.join(" and ")} is not authorised in this conversation` });
    store.transition(task.id, "any", "waiting_input", {}, `waiting for you to allow ${missing.join(" and ")}`);
    openCard({
      taskId: task.id,
      kind: "approval",
      title: `#${task.id} needs to ${missing.includes("write") ? "write files" : "reach outside"}`,
      body: [
        `The work handed itself off to a **${route}** step, which needs ${missing.join(" and ")}.`,
        `This conversation was started as research, so it does not hold ${missing.join(" and ")}. Allowing it lends ${missing.join(" and ")} for \`${task.cwd}\` for 60 minutes, to this task only, and the loan is recorded.`,
        briefText(brief),
      ].join("\n\n"),
      options: [
        { id: "allow", label: "Allow for this folder" },
        { id: "close", label: "Do not allow" },
      ],
      allowText: false,
      data: { writeGrant: "1", route, caps: missing.join(",") },
    });
    return;
  }
  store.event(task.id, null, { kind: "handoff", phase: "asked", route, reason: v.reason });
  const child = createTask({
    goal: briefText(brief),
    title: `${route}: ${brief.goal.split("\n")[0]!.slice(0, 70)}`,
    route,
    effort: task.effort,
    parent: task,
    cwd: task.cwd,
    trust: lowerTrust(task.ceiling, defaultTrust(route)),
    visited: [...task.visited, route],
    contract: { acceptance: task.contract.acceptance, constraints: brief.constraints, artifacts: brief.artifacts.length ? brief.artifacts : task.contract.artifacts },
    meta: brief.browser && browserAvailable() ? { browser: "1" } : undefined,
  });
  store.event(task.id, null, { kind: "handoff", phase: "accepted", route, taskId: child.id, reason: v.reason });
  store.transition(task.id, "any", "waiting_child", {}, `handed off to #${child.id} (${route})`);
  store.enqueue(child.id, "start", {}, `start:${child.id}`);
  kick();
}
