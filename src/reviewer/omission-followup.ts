import { sha256 } from "../auth";
import { grantForTask, permissionDigest } from "../context/scope";
import { projectScope } from "../recent-topic";
import { briefVersion } from "../engine/brief-versions";
import { createTask } from "../engine/create";
import { openCard } from "../engine/host";
import { lowerTrust } from "../engine/policy";
import { kick } from "../wake/kick";
import { db } from "../store";
import type { Card, Check, Contract, Role, Route, Scope, Task, Trust } from "../types";
import { goalOmissionForTask, type GoalAction, type GoalOmissionReview, type GoalRequirement } from "./goal-omission";
import { buildKnowledgeHandoff } from "./knowledge-handoff";

/**
 * A reviewer omission becomes supplemental work only when a person confirms it.
 *
 * The deterministic goal review names what has no receipt at completion. This module turns the
 * supported subset into one scoped follow-up task:
 *
 * - only `produce` and `run-check` requirements are candidates; constraints, human checks and
 *   unverified brief prose are never silently executed;
 * - only requirements executable by the source route's own capability are offered: a build source
 *   may produce declared artifacts and run workspace checks, an explore source may rerun read-only
 *   checks as a Researcher. A missing write capability is reported as unsupported, not borrowed;
 * - the child contract contains only the omitted items. Every already-passing check and every
 *   produced artifact is left out, so the follow-up cannot claim or redo completed work;
 * - the card carries a digest of the source brief and omitted set. Answering re-derives and compares
 *   it, and the child task records the same digest, so a stale card, a changed grant, a second click
 *   or a restart starts nothing twice.
 */
export const OMISSION_FOLLOWUP_VERSION = 1;

export type OmissionFollowupRole = "explore" | "build";

export interface OmissionFollowupItem {
  id: string;
  kind: GoalRequirement["kind"];
  text: string;
  action: GoalAction;
  target: OmissionFollowupRole;
  artifact?: string;
  check?: Check;
}

export interface UnsupportedOmission {
  id: string;
  text: string;
  reason: string;
}

export interface OmissionFollowupPlan {
  version: typeof OMISSION_FOLLOWUP_VERSION;
  sourceTaskId: string;
  sourceTitle: string;
  briefRevision: number;
  project: string | null;
  route: Route;
  role: Role;
  trust: Trust;
  items: OmissionFollowupItem[];
  unsupported: UnsupportedOmission[];
  contract: Contract;
  goal: string;
  digest: string;
}

const READ_ONLY_CHECKS: ReadonlySet<Check["kind"]> = new Set(["citations", "retrieval", "support", "judge"]);
const WRITE_CHECKS: ReadonlySet<Check["kind"]> = new Set(["cmd", "test", "file", "artifact", "table"]);

function clip(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function planDigest(input: {
  sourceTaskId: string;
  briefRevision: number;
  project: string | null;
  route: Route;
  permission: string;
  grantRevision: number;
  items: OmissionFollowupItem[];
  constraints: string[];
  cwd: string;
  trust: Trust;
  ceiling: Trust;
  contract: Contract;
}): string {
  return sha256(JSON.stringify({
    version: OMISSION_FOLLOWUP_VERSION,
    sourceTaskId: input.sourceTaskId,
    briefRevision: input.briefRevision,
    project: input.project,
    route: input.route,
    permission: input.permission,
    grantRevision: input.grantRevision,
    items: input.items.map((item) => ({ id: item.id, kind: item.kind, action: item.action, target: item.target })),
    constraints: input.constraints, cwd: input.cwd, trust: input.trust, ceiling: input.ceiling,
    acceptance: input.contract.acceptance,
    artifacts: input.contract.artifacts,
  }));
}

function unsupportedWrite(task: Task, id: string, text: string): UnsupportedOmission {
  return {
    id,
    text,
    reason: `needs a write-capable build task; #${task.id} is ${task.route ?? "unrouted"} with ${task.trust} trust`,
  };
}

function readOnlyCheck(check: Check | undefined): boolean {
  return !!check && READ_ONLY_CHECKS.has(check.kind);
}

function writeCheck(check: Check | undefined): boolean {
  return !!check && WRITE_CHECKS.has(check.kind);
}

/**
 * Build the plan from the exact brief revision the completion finding used. The review object may
 * be supplied by a caller that just computed it (the completion path), but every contract check is
 * re-read here so the child receives the executable check, not a label copied from the finding.
 */
export function buildOmissionFollowupPlan(taskId: string, review?: GoalOmissionReview): OmissionFollowupPlan | null {
  const task = db().task(taskId);
  if (!task || task.status !== 'done' || task.meta.mergedInto || task.meta.kind === 'omission-followup') return null;
  const finding = review ?? goalOmissionForTask(db().db, taskId);
  if (finding.status !== "omitted" || finding.revision === null || finding.superseded || finding.truncated) return null;
  const brief = briefVersion(taskId, finding.revision);
  if (!brief) return null;
  const briefChecks = Array.isArray(brief.acceptance) ? (brief.acceptance as Check[]) : [];
  const briefArtifacts = Array.isArray(brief.deliverables) ? brief.deliverables.filter((path): path is string => typeof path === "string" && !!path) : [];
  const omitted = finding.items.filter((item) => item.state === "omitted" && (item.action === "produce" || item.action === "run-check"));
  if (!omitted.length) return null;
  const project = task.meta.project?.trim() || null;
  const grant = grantForTask(task);
  if (project && !grant.scopes.includes(projectScope(project))) return null;

  const items: OmissionFollowupItem[] = [];
  const unsupported: UnsupportedOmission[] = [];
  for (const item of omitted) {
    if (item.kind === "deliverable") {
      const path = briefArtifacts.includes(item.id) ? item.id : "";
      if (!path) {
        unsupported.push({ id: item.id, text: item.text, reason: "the brief no longer declares this deliverable" });
        continue;
      }
      if (task.route !== "build" || task.trust === "read" || task.ceiling === "read") {
        unsupported.push(unsupportedWrite(task, item.id, item.text));
        continue;
      }
      items.push({ id: item.id, kind: item.kind, text: item.text, action: item.action, target: "build", artifact: path });
      continue;
    }
    if (item.kind !== "check") continue;
    const check = briefChecks.find((entry) => entry.id === item.id);
    if (!check) {
      unsupported.push({ id: item.id, text: item.text, reason: "the brief no longer declares this check" });
      continue;
    }
    if (check.kind === "human" || check.kind === "capability" || check.kind === "article-understanding" || check.kind === "article-brief") {
      unsupported.push({ id: item.id, text: item.text, reason: "this check needs a person, plugin or reading capability, not a follow-up run" });
      continue;
    }
    if (writeCheck(check)) {
      if (task.route !== "build" || task.trust === "read" || task.ceiling === "read") {
        unsupported.push(unsupportedWrite(task, item.id, item.text));
        continue;
      }
      items.push({ id: item.id, kind: item.kind, text: item.text, action: item.action, target: "build", check });
      continue;
    }
    if (!readOnlyCheck(check)) {
      unsupported.push({ id: item.id, text: item.text, reason: `check kind ${check.kind} is not supported by a follow-up` });
      continue;
    }
    items.push({ id: item.id, kind: item.kind, text: item.text, action: item.action, target: "explore", check });
  }

  if (!items.length) return null;
  const needsBuild = items.some((item) => item.target === "build");
  const route: Route = needsBuild ? "build" : "explore";
  const role: Role = needsBuild ? "build" : "explore";
  const trust: Trust = needsBuild ? lowerTrust(task.ceiling, task.trust) : "read";
  const acceptance = items.flatMap((item) => (item.check ? [item.check] : []));
  const artifacts = items.flatMap((item) => (item.artifact ? [item.artifact] : []));
  // A declared deliverable without an executable artifact check still needs its own receipt. Add
  // one only when the brief did not already encode an equivalent path check, so the follow-up
  // cannot finish by returning prose while the omitted file remains missing.
  for (const path of artifacts) {
    if (acceptance.some((check) => (check.kind === "artifact" || check.kind === "file" || check.kind === "table") && check.path === path)) continue;
    acceptance.push({ id: `omitted-${sha256(path).slice(0, 8)}`, kind: "artifact", path });
  }
  const contract: Contract = {
    acceptance,
    constraints: Array.isArray(brief.constraints) ? brief.constraints.filter((entry): entry is string => typeof entry === "string").slice(0, 20) : [],
    artifacts,
  };
  if (!contract.acceptance.length && !contract.artifacts.length) return null;

  const evidence = finding.items
    .filter((item) => item.state === "omitted")
    .flatMap((item) => item.evidence.map((entry) => `${entry.source}:${entry.ref}`))
    .slice(0, 12);
  const goal = [
    `Follow up on the reviewer-confirmed omissions of #${task.id} (${task.title}).`,
    `Brief v${finding.revision}; only the items below are in scope. Do not redo work that already has a passing receipt and do not widen the original contract.`,
    "Required:",
    ...items.map((item) => `- ${item.artifact ? `produce ${item.artifact}` : `run and pass ${item.id} (${item.check?.kind ?? item.kind})`}`),
    unsupported.length ? `Not started here (needs another capability or a person): ${unsupported.map((entry) => entry.text).join("; ")}.` : "",
    evidence.length ? `Audit references: ${evidence.join(", ")}.` : "",
    "Report only the supplemental evidence and say plainly which item remains unmet.",
  ].filter(Boolean).join("\n");

  const plan: OmissionFollowupPlan = {
    version: OMISSION_FOLLOWUP_VERSION,
    sourceTaskId: task.id,
    sourceTitle: task.title,
    briefRevision: finding.revision,
    project,
    route,
    role,
    trust,
    items,
    unsupported,
    contract,
    goal,
    digest: planDigest({
      constraints: contract.constraints, cwd: task.cwd, trust: task.trust, ceiling: task.ceiling,
      sourceTaskId: task.id,
      briefRevision: finding.revision,
      project,
      route,
      permission: permissionDigest(grant),
      grantRevision: grant.revision,
      items,
      contract,
    }),
  };
  return plan;
}

function cardData(plan: OmissionFollowupPlan): Record<string, string> {
  return {
    omissionFollowup: "1",
    source: plan.sourceTaskId,
    digest: plan.digest,
    revision: String(plan.briefRevision),
    version: String(OMISSION_FOLLOWUP_VERSION),
  };
}

function followupTask(source: Task, digest: string): Task | null {
  const recorded = source.meta.omissionFollowupTask;
  if (recorded) {
    const task = db().task(recorded);
    if (task && task.status !== "cancelled" && task.meta.omissionFollowupDigest === digest) return task;
  }
  const row = db().db
    .query(
      `SELECT id FROM tasks WHERE json_extract(data,'$.meta.omissionFollowupFor')=?
       AND json_extract(data,'$.meta.omissionFollowupDigest')=?
       AND coalesce(json_extract(data,'$.status'),'')<>'cancelled'
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(source.id, digest) as { id: string } | null;
  return row ? db().task(row.id) : null;
}

/**
 * Offer the one confirmation card for the current omission set. It never starts work and never
 * reopens an unanswered offer for the same digest.
 */
export function offerOmissionFollowup(taskId: string): Card | null {
  const task = db().task(taskId);
  if (!task || task.status !== "done") return null;
  const plan = buildOmissionFollowupPlan(taskId);
  if (!plan) return null;
  if (task.meta.omissionFollowupDismissed === plan.digest) return null;
  if (followupTask(task, plan.digest)) return null;
  const existing = db().cards({ taskId, open: true }).find((card) => card.data?.omissionFollowup === "1");
  if (existing) {
    if (existing.data?.digest === plan.digest) return existing;
    db().putCard({ ...existing, status: "expired" });
  }
  const unsupported = plan.unsupported.length
    ? `\n\nNot offered here: ${plan.unsupported.slice(0, 5).map((entry) => `${entry.text} (${entry.reason})`).join("; ")}.`
    : "";
  const target = plan.route === "explore" ? "Researcher" : "Build";
  return openCard({
    taskId,
    kind: "approval",
    title: `#${task.id} has reviewer-confirmed omissions`,
    body: [
      `The completion review found ${plan.items.length} requirement(s) with no receipt at the brief v${plan.briefRevision} that was in force:`,
      ...plan.items.map((item) => `- ${item.text}`),
      `A separate ${target} task would receive only these ${plan.items.length} item(s), in the same working folder and project. Completed checks and artifacts are not repeated.${unsupported}`,
      "Nothing runs unless you choose Start follow-up.",
    ].join("\n"),
    options: [
      { id: "followup", label: "Start follow-up" },
      { id: "dismiss", label: "Leave it" },
    ],
    allowText: false,
    data: cardData(plan),
  });
}

/**
 * Create the child exactly once. The caller answers the card in the same transaction, so a failed
 * creation cannot leave an answered card with no work, or work with no recorded confirmation.
 */
export function startOmissionFollowup(card: Card, actor: { device: string; scope: Scope }): { task: Task; created: boolean; plan: OmissionFollowupPlan } {
  if (card.data?.omissionFollowup !== "1" || !card.data.source) throw new Error("this card is not an omission follow-up");
  if (actor.scope === "notify") throw new Error("a notify device cannot start follow-up work");
  const source = db().task(card.data.source);
  if (!source || source.status !== "done") throw new Error("the source task is no longer done; this card is retired");
  const plan = buildOmissionFollowupPlan(source.id);
  if (!plan || plan.digest !== card.data.digest) throw new Error("the omission review changed; this card is retired");
  if (source.meta.omissionFollowupDismissed === plan.digest) throw new Error("these omissions were already dismissed; this card is retired");
  const existing = followupTask(source, plan.digest);
  if (existing) return { task: existing, created: false, plan };
  // A standard device may answer a task approval, but it may not use that answer to start command,
  // network or support checks that only a full-scope device may configure.
  const highRisk = plan.route === 'build' || plan.contract.acceptance.some((check) => ["cmd", "test", "retrieval", "support"].includes(check.kind));
  if (highRisk && actor.scope !== "full") throw new Error("this follow-up runs a command or network check and needs a full-scope device");

  const meta: Record<string, string> = {
    ...(plan.project ? { project: plan.project } : {}),
    ...(source.meta.projectId ? { projectId: source.meta.projectId } : {}),
    ...(source.meta.projectLabel ? { projectLabel: source.meta.projectLabel } : {}),
    packs: source.meta.packs ?? "[]",
    kind: "omission-followup",
    omissionFollowupVersion: String(OMISSION_FOLLOWUP_VERSION),
    omissionFollowupFor: source.id,
    omissionFollowupDigest: plan.digest,
    omissionFollowupRevision: String(plan.briefRevision),
    actorDevice: actor.device,
    actorScope: actor.scope,
  };
  const child = createTask({
    goal: plan.goal,
    title: `Review follow-up: ${clip(source.title, 60)}`,
    route: plan.route,
    effort: source.effort,
    role: plan.role,
    cwd: source.cwd,
    trust: plan.trust,
    ceiling: plan.route === "explore" ? "read" : source.ceiling,
    mode: source.mode,
    snapshot: source.snapshot,
    contract: plan.contract,
    contractTier: "edited",
    meta,
  });
  // The link and the digest are written before the child can run. A crash after this point leaves a
  // durable duplicate guard, not a second card that could start the same work again.
  const latestSource = db().task(source.id) ?? source;
  db().patchTask(source.id, {
    meta: {
      ...latestSource.meta,
      omissionFollowupTask: child.id,
      omissionFollowupDigest: plan.digest,
    },
  });
  try {
    const handoff = buildKnowledgeHandoff(source.id);
    if (handoff) {
      const latestChild = db().task(child.id) ?? child;
      db().patchTask(child.id, { meta: { ...latestChild.meta, knowledgeHandoff: JSON.stringify(handoff) } });
    }
  } catch {
    // A handoff is an aid. Its failure must not prevent the explicitly confirmed follow-up from
    // running; the child's goal and scoped contract still describe the work.
  }
  db().event(source.id, null, {
    kind: "handoff",
    phase: "accepted",
    route: plan.route,
    taskId: child.id,
    reason: "reviewer omission follow-up confirmed by you",
  });
  db().event(child.id, null, {
    kind: "notice",
    text: `Supplemental work for #${source.id} from brief v${plan.briefRevision}. Only ${plan.items.length} omitted requirement(s) are in scope; already-completed work is not repeated.`,
  });
  db().ledger({
    taskId: source.id,
    runId: null,
    action: "omission.followup",
    initiator: "person",
    device: actor.device,
    detail: { taskId: child.id, digest: plan.digest, revision: plan.briefRevision, items: plan.items.map((item) => item.id) },
  });
  db().enqueue(child.id, "start", { initiator: "person" }, `omission-followup:${plan.digest}`);
  kick();
  return { task: child, created: true, plan };
}

export function followupStillAuthorized(task: Task): boolean {
  if (task.meta.kind !== 'omission-followup') return true;
  const source = task.meta.omissionFollowupFor && db().task(task.meta.omissionFollowupFor);
  if (!source || source.meta.omissionFollowupTask !== task.id || source.cwd !== task.cwd ||
      source.meta.omissionFollowupDigest !== task.meta.omissionFollowupDigest || task.meta.actorScope === 'notify') return false;
  const plan = buildOmissionFollowupPlan(source.id);
  return !!plan && plan.digest === task.meta.omissionFollowupDigest && plan.project === (task.meta.project || null) &&
    plan.route === task.route && plan.role === task.role && plan.trust === task.trust &&
    JSON.stringify(plan.contract) === JSON.stringify(task.contract);
}

/** Retire an offer that can no longer start the work it displayed. */
export function retireOmissionFollowupCard(card: Card): void {
  if (!card || card.status !== "open" || card.data?.omissionFollowup !== "1") return;
  db().putCard({ ...card, status: "expired" });
}

/** Record an explicit dismissal so the same unchanged digest is not offered again. */
export function dismissOmissionFollowup(card: Card): void {
  if (!card?.taskId || card.data?.omissionFollowup !== "1" || !card.data.digest) return;
  const task = db().task(card.taskId);
  if (!task) return;
  db().patchTask(task.id, { meta: { ...task.meta, omissionFollowupDismissed: card.data.digest } });
}
