import { db } from "../store";
import { FINAL, type Task, type WorkSummaryCheck, type WorkSummaryWorkspace } from "../types";
import { grantForTask, permissionDigest } from "../context/scope";
import { delegatedCaps } from "../context/delegation";
import { workspaceSessionProblem } from "../workspace";
import { dependencyState } from "../workspace/dependencies";
import { buildWorkSummary } from "./work-summary";

/**
 * What a task hands to the next executor after its process or its harness changes.
 *
 * A native session is not portable: another harness has never seen the earlier transcript, and a
 * restarted process has lost it. The durable task record is portable. This projection names what was
 * already completed, what is still missing, which source versions the earlier run read, what became
 * invalid, what budget is left and which authorisation the next run actually holds.
 *
 * It is deliberately data, not an instruction to the model: only the receiver's own goal, contract
 * and current grant control what it may do. The record exists so the next executor does not repeat a
 * completed side effect or treat a stale source as current.
 */

export interface ResumeRecordCheck {
  id: string;
  result: WorkSummaryCheck["result"];
  detail: string;
  attempt: number;
}

export interface ResumeRecordArtifact {
  path: string;
  exists: boolean;
  bytes: number | null;
  sha256: string | null;
  source: string;
}

export interface ResumeRecord {
  state: "ok" | "invalidated" | "unavailable";
  taskId: string;
  rootId: string;
  goal: string;
  completed: {
    checks: ResumeRecordCheck[];
    artifacts: ResumeRecordArtifact[];
    runs: string[];
  };
  missing: {
    acceptance: string[];
    constraints: string[];
    artifacts: string[];
    children: string[];
    unresolved: string[];
  };
  sources: WorkSummaryWorkspace[];
  invalidation: string[];
  budget: {
    toolCalls: { used: number; total: number; left: number };
    minutes: { used: number; total: number; left: number };
    cost: { used: number; total: number; left: number };
  };
  authorization: {
    role: string;
    scopes: string[];
    caps: string[];
    knowledge: boolean;
    revision: number;
    digest: string;
    loans: string[];
  };
}

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

function left(used: number, total: number): number {
  return Math.max(0, Math.round((total - used) * 100) / 100);
}

function latestChecks(task: Task): ResumeRecordCheck[] {
  const latest = new Map<string, ResumeRecordCheck>();
  for (const check of db().checks(task.id)) {
    latest.set(check.checkId, {
      id: check.checkId,
      result: check.ok ? "passed" : "failed",
      detail: clip(check.detail.replace(/\s+/g, " ").trim(), 300),
      attempt: check.attempt,
    });
  }
  return [...latest.values()].slice(-30);
}

function invalidations(task: Task, sources: WorkSummaryWorkspace[]): string[] {
  const reasons: string[] = [];
  for (const source of sources) {
    if (source.state === "used") continue;
    reasons.push(`${source.domain}:${source.ref}@v${source.version} is ${source.state}; reread the current version before relying on it`);
  }
  try {
    const workspace = workspaceSessionProblem(task.id);
    if (workspace) reasons.push(workspace);
  } catch (err) {
    reasons.push(`the workspace could not be verified: ${(err as Error).message}`);
  }
  try {
    const dependency = dependencyState(task).problem;
    if (dependency) reasons.push(dependency);
  } catch (err) {
    reasons.push(`the task dependencies could not be verified: ${(err as Error).message}`);
  }
  return [...new Set(reasons)].slice(0, 12);
}

/** The durable continuation record for one task. Pure read: no event, no file write, no model call. */
export function buildResumeRecord(task: Task): ResumeRecord {
  let summary;
  try {
    summary = buildWorkSummary(task);
  } catch (err) {
    return {
      state: "unavailable",
      taskId: task.id,
      rootId: task.rootId,
      goal: task.goal,
      completed: { checks: [], artifacts: [], runs: [] },
      missing: { acceptance: [], constraints: [], artifacts: [], children: [], unresolved: [] },
      sources: [],
      invalidation: [`the task record could not be read: ${(err as Error).message}`],
      budget: {
        toolCalls: { used: task.used.toolCalls, total: task.budget.toolCalls, left: left(task.used.toolCalls, task.budget.toolCalls) },
        minutes: { used: task.used.minutes, total: task.budget.minutes, left: left(task.used.minutes, task.budget.minutes) },
        cost: { used: task.used.cost, total: task.budget.cost, left: left(task.used.cost, task.budget.cost) },
      },
      authorization: {
        role: grantForTask(task).role,
        scopes: [], caps: [], knowledge: false, revision: grantForTask(task).revision,
        digest: permissionDigest(grantForTask(task)), loans: [],
      },
    };
  }
  const checks = latestChecks(task);
  const latest = new Map(db().checks(task.id).map(c => [c.checkId,c]));
  const changed = new Set<string>();
  for (const check of checks) {
    const prior = latest.get(check.id)?.receipt;
    if (check.result !== 'passed' || !prior?.path) continue;
    const current = summary.files.find(file => file.path === prior.path);
    if (!current?.exists || !prior.sha256 || prior.sha256 !== current.sha256) {
      check.result = 'failed';
      changed.add(check.id);
    }
  }
  const passed = checks.filter((check) => check.result === "passed");
  const missingChecks = task.contract.acceptance
    .map((check) => {
      const latest = checks.find((item) => item.id === check.id);
      return latest?.result === "passed" ? null : `${check.id} (${check.kind}): ${latest?.result ?? "not run"}`;
    })
    .filter((item): item is string => item !== null);
  const artifacts: ResumeRecordArtifact[] = summary.files.map((file) => ({
    path: file.path,
    exists: file.exists,
    bytes: file.bytes,
    sha256: file.sha256,
    source: file.source,
  }));
  // buildWorkSummary has already measured the current files on this turn.
  const missingArtifacts = artifacts.filter((artifact) => !artifact.exists).map((artifact) => artifact.path);
  const children = db()
    .children(task.id)
    .filter((child) => !FINAL.includes(child.status))
    .slice(0, 30)
    .map((child) => `#${child.id}${child.planKey ? ` ${child.planKey}` : ""}: ${child.status}`);
  const sources = summary.workspace ?? [];
  const invalidation = invalidations(task, sources);
  for (const id of changed) invalidation.push(`Check ${id} no longer has a matching file digest. Verify the current file before reuse.`);
  const grant = grantForTask(task);
  return {
    state: invalidation.length ? "invalidated" : "ok",
    taskId: task.id,
    rootId: task.rootId,
    goal: task.goal,
    completed: {
      checks: passed,
      artifacts: artifacts.filter((artifact) => artifact.exists),
      runs: summary.completed.filter((item) => item.ref?.startsWith("run:")).slice(-12).map((item) => item.text),
    },
    missing: {
      acceptance: missingChecks,
      constraints: task.contract.constraints.slice(0, 20),
      artifacts: missingArtifacts,
      children,
      unresolved: summary.unresolved.map((item) => item.text).slice(0, 20),
    },
    sources,
    invalidation,
    budget: {
      toolCalls: { used: task.used.toolCalls, total: task.budget.toolCalls, left: left(task.used.toolCalls, task.budget.toolCalls) },
      minutes: { used: task.used.minutes, total: task.budget.minutes, left: left(task.used.minutes, task.budget.minutes) },
      cost: { used: task.used.cost, total: task.budget.cost, left: left(task.used.cost, task.budget.cost) },
    },
    authorization: {
      role: grant.role,
      scopes: [...grant.scopes],
      caps: Object.entries(grant.caps).filter(([, allowed]) => allowed).map(([cap]) => cap),
      knowledge: grant.knowledge,
      revision: grant.revision,
      digest: permissionDigest(grant),
      loans: delegatedCaps(task).map((cap) => `lent ${cap}`),
    },
  };
}

/** A bounded prompt block. The record is data; the receiver's own brief and grant remain the authority. */
export function resumeRecordText(record: ResumeRecord): string {
  const lines = [
    "## Recovery record (durable; re-checked at this turn)",
    `Task #${record.taskId} under root #${record.rootId}. State: ${record.state}. Current files alone do not prove completion. Recheck invalid or unknown inputs before reuse. Do not repeat a completed side effect. This record grants no new scope or capability.`,
    "",
    "### Goal",
    clip(record.goal, 1200),
    "",
    "### Completed before this turn",
  ];
  if (!record.completed.checks.length) lines.push("- No passing check receipt was recorded.");
  for (const check of record.completed.checks) lines.push(`- Check ${check.id} passed on attempt ${check.attempt}: ${check.detail}`);
  if (!record.completed.artifacts.length) lines.push("- No existing artifact was recorded.");
  for (const artifact of record.completed.artifacts) {
    lines.push(`- Artifact \`${artifact.path}\` exists · ${artifact.bytes ?? "?"} bytes · sha256 ${artifact.sha256 ?? "unknown"} · ${artifact.source}`);
  }
  for (const run of record.completed.runs) lines.push(`- ${run}`);
  lines.push("", "### Still missing");
  if (!record.missing.acceptance.length) lines.push("- No unpassed acceptance check was recorded.");
  for (const item of record.missing.acceptance) lines.push(`- Acceptance ${item}`);
  for (const item of record.missing.artifacts) lines.push(`- Artifact \`${item}\` is missing`);
  for (const item of record.missing.children) lines.push(`- Unfinished branch ${item}`);
  for (const item of record.missing.unresolved) lines.push(`- Unresolved: ${item}`);
  for (const item of record.missing.constraints) lines.push(`- Constraint: ${item}`);
  lines.push("", "### Source versions read by the earlier executor");
  if (!record.sources.length) lines.push("- No workspace source version was recorded.");
  for (const source of record.sources) {
    lines.push(`- ${source.domain}:${source.ref}@v${source.version} · ${source.bytes} bytes · sha256 ${source.digest.slice(0, 16)} · ${source.state}`);
  }
  if (record.invalidation.length) {
    lines.push("", "### Invalidated material");
    for (const reason of record.invalidation) lines.push(`- ${reason}`);
  }
  lines.push(
    "",
    "### Budget and authorisation actually held now",
    `- Tool calls: ${record.budget.toolCalls.used}/${record.budget.toolCalls.total} used, ${record.budget.toolCalls.left} left.`,
    `- Minutes: ${Math.round(record.budget.minutes.used)}/${record.budget.minutes.total} used, ${record.budget.minutes.left} left.`,
    `- Cost: $${record.budget.cost.used.toFixed(2)}/$${record.budget.cost.total.toFixed(2)} used, $${record.budget.cost.left.toFixed(2)} left.`,
    `- Role ${record.authorization.role} · scopes ${record.authorization.scopes.join(", ") || "none"} · capabilities ${record.authorization.caps.join(", ") || "read only"} · knowledge ${record.authorization.knowledge ? "allowed" : "not allowed"} · grant ${record.authorization.digest} (revision ${record.authorization.revision}).`,
    ...(record.authorization.loans.length ? [`- Delegated: ${record.authorization.loans.join("; ")}.`] : []),
    "",
    "### Do not repeat a completed side effect",
    "- Before writing, sending, purchasing or re-running a step, verify the current artifact against a prior passing receipt. A newly measured digest alone does not establish that it is the same file.",
    "- A passing check is already evidence. Do not run that check's action a second time just because a new executor started.",
    "- If an item above says invalidated, reread the current source version and report the difference. Do not use the older version as if it were current.",
    "- This record grants no new scope or capability. If a missing step needs one this turn does not hold, stop and state the exact permission needed.",
  );
  return clip(lines.join("\n"), 9_000);
}

/** Recovery turns only. A fresh task or an ordinary turn has nothing to continue. */
export function resumeRecordForRun(task: Task, external = false): { state: ResumeRecord["state"]; text: string } {
  const record = buildResumeRecord(task);
  if (external) {
    // Do not replay another harness's excerpts, personal scopes or workspace sources to a plugin.
    record.completed.runs = [];
    for (const check of record.completed.checks) check.detail = 'recorded by Host';
    record.authorization.scopes = [];
    record.authorization.loans = [];
    record.missing.unresolved = [];
    record.sources = record.sources.filter(source => source.domain === 'task' && source.ref === 'goal' && source.state === 'used');
    record.invalidation = record.invalidation.map(() => 'Host requires a fresh source check.');
  }
  if (record.state === "unavailable" && !record.completed.checks.length && !record.completed.artifacts.length &&
      !record.completed.runs.length) {
    return { state: "unavailable", text: `## Recovery record unavailable\n${record.invalidation.join("; ")}. Do not guess what the earlier executor completed.` };
  }
  return { state: record.state, text: resumeRecordText(record) };
}
