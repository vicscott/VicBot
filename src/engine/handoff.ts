import { isAbsolute, relative, resolve, sep } from 'node:path';
import { matches } from '../../templates/contracts/fields';
import { handoffV1 } from '../../templates/contracts/handoff';
import { buildHandoffPacket, recordHandoffPacket } from './handoff-packet';
import { browserAvailable } from "../browser";
import { LIMITS } from "../config";
import { db } from "../store";
import { ROUTES, type Brief, type Task, type Verdict } from "../types";
import { hashText } from '../templates';
import { permissionDigest, grantForTask } from '../context/scope';
import { kick } from "../wake/kick";
import { createTask, neededCapsFor } from "./create";
import { latestRequestEvidenceForTask } from '../continuity/request-evidence';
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
  if (!v.brief || !matches(handoffV1, v.brief)) return "the verdict has no valid brief";
  const artifacts = v.brief.artifacts.map(path => isAbsolute(path) ? relative(task.cwd, path) : path);
  if (artifacts.some(path => !path.trim() || path.includes('\0') || path.split(sep).includes('..') ||
      resolve(task.cwd,path) === resolve(task.cwd) || isAbsolute(path))) return 'artifact path outside the working folder';
  if (v.route === task.route) return `already on ${v.route}`;
  if (task.visited.length > LIMITS.handoffHops) return `the chain already has ${task.visited.length - 1} hops`;
  if (task.visited.includes(v.route)) return `${v.route} was already visited in this chain`;
  if (task.shape === "designated") return "a designated task does not hand off";
  return null;
}

function approvalBinding(task: Task): string {
  return hashText(JSON.stringify([task.id, task.rootId, task.cwd, task.trust, task.ceiling, task.goal, task.contract,
    task.meta.actorDevice, task.meta.actorScope, permissionDigest(grantForTask(task))]));
}

/** Replay only the engine-authored request shown on this still-open approval card. */
export function approvedHandoff(task: Task, data: Record<string,string>): Verdict | null {
  if (task.status !== 'waiting_input' || data.binding !== approvalBinding(task) || !data.handoff) return null;
  try {
    const v = JSON.parse(data.handoff) as Verdict;
    if (v.decision !== 'handoff' || !v.route || !ROUTES.includes(v.route) || v.route !== data.route || refuseHandoff(task,v)) return null;
    return v;
  } catch { return null; }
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
  const brief = { ...v.brief!, artifacts: v.brief!.artifacts.map(path => relative(task.cwd, resolve(task.cwd, path))) };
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
      data: { writeGrant: "1", requestKey:latestRequestEvidenceForTask(task.id)?.key ?? '', route, caps: missing.join(","), binding: approvalBinding(task),
        handoff: JSON.stringify({ decision:'handoff', route, brief, reason:v.reason }) },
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
  recordHandoffPacket(buildHandoffPacket({from:task,to:child,purpose:'route-switch'}));
  store.event(task.id, null, { kind: "handoff", phase: "accepted", route, taskId: child.id, reason: v.reason });
  store.transition(task.id, "any", "waiting_child", {}, `handed off to #${child.id} (${route})`);
  store.enqueue(child.id, "start", {}, `start:${child.id}`);
  kick();
}
