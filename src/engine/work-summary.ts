import { basename, isAbsolute, relative } from "node:path";
import { matches } from '../../templates/contracts/fields';
import { summaryV1 } from '../../templates/contracts/summary';
import { db } from "../store";
import { hashText } from "../templates";
import { FINAL, type CheckResult, type Task, type WorkSummary, type WorkSummaryCheck, type WorkSummaryFile, type WorkSummaryItem, type WorkSummaryWorkspace } from "../types";
import { parsePluginResult, type PluginResult } from "../plugin-result";
import { ensureWorkspaceSchema, recordWorkspaceArtifacts, workspaceArtifactsFor, workspaceHead, workspaceReadsForRun, workspaceRevision } from "../workspace";
import { buildReportBasis, classifyHostReport, reportOutcomeLabel, type HostReportClassification, type ReportBasis } from "./report-basis";
import { fileReceipt } from "./verify";

/**
 * A reusable phase record for one task/attempt/brief version.
 *
 * The summary is assembled from durable rows: checks and their receipts, artifacts, run endings and
 * ledger decisions. It deliberately does not ask a model what happened, and it does not turn an
 * unverified answer into an observation. Plan, draft, actual execution and independent verification
 * are separate lists so a later reader cannot mistake one for another.
 */

const clip = (value: unknown, max = 600): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** A workspace-relative path, even when a check receipt stored an absolute one. */
function displayPath(task: Task, path: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(task.cwd, path);
  return rel && !rel.startsWith("..") ? rel : basename(path);
}

function briefHashFor(task: Task): { hash: string; revision: number | null } {
  const row = briefRow(task.id);
  return row
    ? { hash: hashText(row.body), revision: row.revision }
    : { hash: hashText(JSON.stringify({ goal: task.goal, contract: task.contract })), revision: null };
}

function briefRow(taskId: string): { revision: number; body: string } | null {
  try {
    return db().db.query("SELECT revision,body FROM task_brief_versions WHERE task_id=? ORDER BY revision DESC LIMIT 1").get(taskId) as
      | { revision: number; body: string }
      | null;
  } catch {
    return null;
  }
}

function summaryDigest(summary: Omit<WorkSummary, "digest"> | WorkSummary): string {
  const { id: _id, createdAt: _createdAt, ...stable } = summary as WorkSummary;
  return hashText(JSON.stringify(stable));
}

/** The latest attempt this task ran, for summaries built outside a live turn. */
function latestAttemptId(task: Task): string | null {
  return db().runs(task.id).filter((run) => run.attemptId).at(-1)?.attemptId ?? null;
}

function checkItems(checks: CheckResult[]): WorkSummaryItem[] {
  return checks.map((check) => ({
    text: `${check.checkId} ${check.ok ? "passed" : "failed"}: ${clip(check.detail, 360)}`,
    kind: "observation" as const,
    ref: `check:${check.id}`,
  }));
}

function checkRows(checks: CheckResult[]): WorkSummaryCheck[] {
  return checks.map((check) => ({
    id: check.checkId,
    scope: check.runId ? `run:${check.runId}` : "task",
    result: check.ok ? "passed" : "failed",
    attempt: check.attempt,
    detail: clip(check.detail, 500),
    sha256: typeof check.receipt?.sha256 === "string" ? check.receipt.sha256 : null,
  }));
}

function artifactPaths(task: Task, checks: CheckResult[]): Map<string, WorkSummaryFile["source"]> {
  const paths = new Map<string, WorkSummaryFile["source"]>();
  for (const path of task.contract.artifacts) paths.set(displayPath(task, path), "contract");
  for (const check of checks) {
    const path = check.receipt?.path;
    if (typeof path === "string" && path) {
      const shown = displayPath(task, path);
      if (!paths.has(shown)) paths.set(shown, "check");
    }
  }
  const artifactEvent = [...db().events(task.id)].reverse().find((row) => row.event.kind === "artifacts");
  if (artifactEvent?.event.kind === "artifacts") {
    for (const artifact of artifactEvent.event.artifacts) {
      const shown = displayPath(task, artifact.path);
      if (!paths.has(shown)) paths.set(shown, "event");
    }
  }
  return paths;
}

function fileRows(task: Task, checks: CheckResult[]): WorkSummaryFile[] {
  return [...artifactPaths(task, checks).entries()].slice(0, 30).map(([path, source]) => ({
    ...fileReceipt(task.cwd, path),
    source,
  }));
}

function runItems(task: Task): WorkSummaryItem[] {
  return db()
    .runs(task.id)
    .filter((run) => run.status === "ended")
    .map((run) => ({
      text: `${run.purpose} run ${run.outcome ?? "ended"}${run.harness ? ` on ${run.harness}` : ""}${run.harnessStarted === false ? " (never started)" : ""}`,
      kind: run.harnessStarted === false ? ("unknown" as const) : ("observation" as const),
      ref: `run:${run.id}`,
    }));
}

function planItems(task: Task): string[] {
  const children = db().children(task.id);
  return [
    ...task.contract.artifacts.map((path) => `artifact ${path}`),
    ...task.contract.acceptance.map((check) => `check ${check.id} (${check.kind})`),
    ...children.map((child) => `part ${child.planKey ?? child.id}: ${clip(child.goal, 160)}`),
  ];
}

function unresolvedItems(task: Task, checks: CheckResult[], files: WorkSummaryFile[]): WorkSummaryItem[] {
  const out: WorkSummaryItem[] = [];
  if (task.statusReason && ["blocked", "failed", "waiting_input", "waiting_approval", "needs_route"].includes(task.status)) {
    out.push({ text: task.statusReason, kind: "observation" });
  }
  for (const check of checks.filter((row) => !row.ok)) {
    out.push({ text: `${check.checkId}: ${clip(check.detail, 360)}`, kind: "observation", ref: `check:${check.id}` });
  }
  for (const file of files.filter((row) => !row.exists)) {
    out.push({ text: `required artifact is missing or empty: ${file.path}`, kind: "unknown", ref: file.path });
  }
  for (const child of db().children(task.id).filter((row) => !["done", "cancelled"].includes(row.status))) {
    out.push({ text: `part ${child.planKey ?? child.id} is ${child.status}: ${clip(child.statusReason ?? child.goal, 260)}`, kind: "observation", ref: `task:${child.id}` });
  }
  for (const artifact of workspaceArtifactsFor(task.rootId || task.id).filter((row) => row.state === "stale")) {
    out.push({ text: `artifact ${artifact.ref} is stale: ${artifact.reason ?? "workspace material changed after it was produced"}`, kind: "observation", ref: artifact.ref });
  }
  if (FINAL.includes(task.status)) {
    const report = classifyHostReport(task, checks);
    if (report.outcome !== "complete" && report.outcome !== "cancelled") {
      out.push({
        text: `report ${report.outcome}: ${clip(report.reason || report.missingInputs[0] || "no reason recorded", 320)}`,
        kind: "observation",
        ref: `report:${report.outcome}`,
      });
    }
  }
  return out;
}

/** A summary must still be written when a malformed historical brief cannot form a basis. */
function safeReportBasis(task: Task, checks: CheckResult[]): ReportBasis | null {
  try {
    return buildReportBasis(task, { checks });
  } catch {
    return null;
  }
}

function nextItems(task: Task): string[] {
  if (task.pause) return [`wait for ${task.pause.source}: ${clip(task.pause.reason, 300)}; then resume at ${task.pause.checkpoint}`];
  switch (task.status) {
    case "done":
      return ["no further step; start a new request if the goal or artifact changes"];
    case "blocked":
      return [`resolve the blocker: ${clip(task.statusReason ?? "no reason recorded", 300)}`, "resume from the last recorded stage; do not rerun completed work"];
    case "waiting_child":
      return ["wait for the outstanding parts; the final answer is not complete until they are done and reconciled"];
    case "waiting_input":
    case "waiting_approval":
      return ["wait for the person's answer or approval"];
    case "verifying":
      return ["verification is running; do not publish the candidate before it passes"];
    case "failed":
    case "cancelled":
      return ["this task has ended; start a new request if the work is still needed"];
    default:
      return ["continue the current step; use the checks and files above as the recovery boundary"];
  }
}

/**
 * The workspace versions this task actually read and whether they still stand.
 *
 * A stale row is not a task failure: it names a material change a later verifier must re-check.
 * The body is never copied into the summary; only the ref, version and digest are kept.
 */
function workspaceRows(task: Task): WorkSummaryWorkspace[] {
  ensureWorkspaceSchema();
  const latest = db()
    .db.query("SELECT run_id FROM workspace_run WHERE task_id=? ORDER BY created_at DESC LIMIT 1")
    .get(task.id) as { run_id: string } | null;
  if (!latest) return [];
  const seen = new Set<string>();
  const rows: WorkSummaryWorkspace[] = [];
  for (const read of workspaceReadsForRun(latest.run_id).slice(-40).reverse()) {
    if(!read.delivered)continue;
    const key = `${read.domain}:${read.ref}@v${read.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const revision = workspaceRevision(read.rootId, read.domain, read.ref, read.version);
    const head = workspaceHead(read.rootId, read.domain, read.ref);
    const state: WorkSummaryWorkspace["state"] = read.revokedAt !== null || revision?.status === "revoked"
      ? "revoked"
      : head && head.version !== read.version
        ? "stale"
        : "used";
    rows.push({ domain: read.domain, ref: read.ref, version: read.version, digest: read.digest, bytes: revision?.bytes ?? 0, state });
    if (rows.length >= 30) break;
  }
  return rows;
}

export interface WorkSummaryOptions {
  attemptId?: string | null;
  authorRole?: WorkSummary["authorRole"];
  step?: string | null;
  now?: number;
}

/** Build the current phase summary. Pure read: no event, no file write, no model call. */
export function buildWorkSummary(task: Task, options: WorkSummaryOptions = {}): WorkSummary {
  const checks = db().checks(task.id);
  const files = fileRows(task, checks);
  const brief = briefHashFor(task);
  const createdAt = options.now ?? Date.now();
  const result = task.meta.pendingResult ?? task.result ?? "";
  const omitted: string[] = [];
  const capList = <T>(name: string, rows: T[], max: number): T[] => {
    if (rows.length <= max) return rows;
    omitted.push(`${name}: kept ${max} of ${rows.length}`);
    return rows.slice(-max);
  };
  const stages: WorkSummary["stages"] = {
    planned: capList("planned", planItems(task), 40),
    draft: result && task.status !== "done" ? [clip(result, 500)] : [],
    executed: files.filter((file) => file.exists).map((file) => `${file.path}${file.bytes !== null ? ` · ${file.bytes} bytes` : ""}${file.sha256 ? ` · sha256 ${file.sha256}` : ""}`),
    verified: checks.filter((check) => check.ok).map((check) => `${check.checkId} attempt ${check.attempt}`),
  };
  const ledger = db()
    .ledgerRows(task.id, 120)
    .filter((row) => ["plan.amend", "plan.replan", "card.answer", "task.resume", "task.escalate", "run.reconcile", "proposal.create", "task.approve", "verify.artifacts"].includes(row.action))
    .slice(0, 12)
    .map((row) => ({ text: `${row.action}: ${clip(row.detail, 240)}`, kind: "observation" as const, ref: `ledger:${row.id}` }));
  const completed = capList("completed", [...runItems(task), ...checkItems(checks), ...ledger], 30);
  const results: WorkSummaryItem[] = [];
  if (result.trim()) {
    results.push({
      text: clip(result, 1800),
      kind: task.status === "done" ? "inference" : "unknown",
      ref: task.meta.pendingResult ? `pending:${task.meta.pendingAttempt ?? "unknown"}` : `task:${task.id}`,
    });
  }
  for (const file of files.filter((row) => row.exists)) {
    results.push({
      text: `${file.path} exists${file.bytes !== null ? ` (${file.bytes} bytes)` : ""}${file.sha256 ? `, sha256 ${file.sha256}` : ""}`,
      kind: "computation",
      ref: file.path,
    });
  }
  if (!result.trim() && !files.some((row) => row.exists)) results.push({ text: "no result or artifact was recorded", kind: "unknown" });
  const completedRows = completed;
  const resultRows = capList("results", results, 30);
  const declaredFiles = artifactPaths(task, checks).size;
  if (declaredFiles > files.length) omitted.push(`files: kept ${files.length} of ${declaredFiles}`);
  const summaryWorkspace = workspaceRows(task);
  const basis = safeReportBasis(task, checks);
  const summary: WorkSummary = {
    version: 1,
    id: `ws_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    taskId: task.id,
    rootId: task.rootId,
    step: options.step ?? task.planKey ?? "root",
    attemptId: options.attemptId ?? latestAttemptId(task),
    briefVersion: brief.revision,
    briefHash: brief.hash,
    authorRole: options.authorRole ?? "engine",
    status: task.status,
    goal: task.goal,
    constraints: capList("constraints", basis ? basis.constraints.map((constraint) => constraint.text) : task.contract.constraints, 20),
    completed: completedRows,
    results: resultRows,
    unresolved: capList("unresolved", unresolvedItems(task, checks, files), 20),
    next: nextItems(task),
    files,
    checks: capList("checks", checkRows(checks), 30),
    stages,
    ...(summaryWorkspace.length ? { workspace: summaryWorkspace } : {}),
    omitted,
    createdAt,
  };
  if (!matches(summaryV1, summary)) throw Error('Invalid work summary v1');
  return summary;
}

/** Stable content hash used to avoid recording the same summary twice. */
export function workSummaryDigest(summary: WorkSummary): string {
  return summaryDigest(summary);
}

/** Record a summary on the task's durable event stream. Identical consecutive content is a no-op. */
export function recordWorkSummary(taskId: string, options: WorkSummaryOptions = {}): WorkSummary | null {
  const task = db().task(taskId);
  if (!task) return null;
  // A phase boundary is where the material a run read is connected to the artifacts it declared.
  // This is a durable dependency edge, not a new permission: revocation can now mark exactly those
  // artifacts stale instead of guessing from filenames.
  try {
    recordWorkspaceArtifacts({ rootId: task.rootId || task.id, taskId: task.id, artifacts: task.contract.artifacts });
  } catch {
    // A workspace index failure must not lose the ordinary phase summary.
  }
  const summary = buildWorkSummary(task, options);
  const existing = latestWorkSummary(taskId);
  if (existing && workSummaryDigest(existing) === workSummaryDigest(summary)) return existing;
  db().event(taskId, null, { kind: "work-summary", summary });
  return summary;
}

/** The newest recorded summary, or null when no phase boundary has recorded one yet. */
export function latestWorkSummary(taskId: string): WorkSummary | null {
  for (const row of [...db().recentEvents(taskId, "work-summary", 50)].reverse()) {
    if (row.event.kind !== "work-summary") continue;
    const summary = row.event.summary as WorkSummary | undefined;
    if (summary && matches(summaryV1, summary) && summary.taskId === taskId) return summary;
  }
  return null;
}

/** The summary for a delivery/handoff read: the recorded one, or the current state if none exists. */
export function workSummaryFor(task: Task): WorkSummary {
  const latest = latestWorkSummary(task.id);
  // A delivery read must not present a phase summary from before the current status, brief or
  // workspace material state. A revocation after the summary was written is a changed fact.
  const currentWorkspace = workspaceRows(task);
  const recordedWorkspace = latest?.workspace ?? [];
  return latest && latest.status === task.status && latest.briefHash === briefHashFor(task).hash &&
    JSON.stringify(recordedWorkspace) === JSON.stringify(currentWorkspace)
    ? latest
    : buildWorkSummary(task);
}

/** A bounded markdown form. No raw reasoning, secrets, prompt text or whole conversation tree. */
export function workSummaryMarkdown(summary: WorkSummary, report?: WorkSummaryReport): string {
  const lines = [
    `### 工作摘要 · ${summary.step} · ${summary.authorRole} · v${summary.briefVersion ?? "?"}`,
    `- 任务：#${summary.taskId}（根 #${summary.rootId}）· 状态：${summary.status} · 尝试：${summary.attemptId ?? "无"}`,
    `- 目标：${summary.goal}`,
    summary.constraints.length ? `- 约束：${summary.constraints.join("；")}` : "- 约束：无记录",
    "",
    "#### 已完成与依据",
  ];
  if (!summary.completed.length) lines.push("- 暂无已记录的动作或检查。");
  for (const item of summary.completed) lines.push(`- [${item.kind}] ${item.text}${item.ref ? ` · ${item.ref}` : ""}`);
  lines.push("", "#### 结果与依据");
  if (!summary.results.length) lines.push("- 暂无结果。");
  for (const item of summary.results) lines.push(`- [${item.kind}] ${item.text}${item.ref ? ` · ${item.ref}` : ""}`);
  lines.push("", "#### 未解决项");
  if (!summary.unresolved.length) lines.push("- 暂无未解决项。");
  for (const item of summary.unresolved) lines.push(`- [${item.kind}] ${item.text}${item.ref ? ` · ${item.ref}` : ""}`);
  lines.push("", "#### 文件");
  if (!summary.files.length) lines.push("- 没有声明或检查到的文件。");
  for (const file of summary.files) {
    lines.push(`- \`${file.path}\` · ${file.exists ? `${file.bytes ?? "?"} bytes · sha256 ${file.sha256 ?? "unknown"}` : "缺失"} · ${file.source}`);
  }
  lines.push("", "#### 检查");
  if (!summary.checks.length) lines.push("- 暂无检查回执。");
  for (const check of summary.checks) lines.push(`- ${check.id}（${check.scope}，第 ${check.attempt} 次）：${check.result} · ${check.detail}`);
  lines.push("", "#### 建议下一步");
  for (const item of summary.next) lines.push(`- ${item}`);
  lines.push("", "#### 阶段区分");
  lines.push(`- 计划：${summary.stages.planned.length ? summary.stages.planned.join("；") : "无"}`);
  lines.push(`- 草稿：${summary.stages.draft.join("；") || "无"}`);
  lines.push(`- 实际执行：${summary.stages.executed.join("；") || "无"}`);
  lines.push(`- 独立验证：${summary.stages.verified.join("；") || "无"}`);
  if (summary.workspace?.length) {
    lines.push("", "#### 工作区材料版本");
    for (const item of summary.workspace) lines.push(`- ${item.domain}:${item.ref}@v${item.version} · ${item.bytes} bytes · sha256 ${item.digest.slice(0, 12)} · ${item.state}`);
  }
  if (summary.omitted.length) lines.push("", `#### 已省略\n- ${summary.omitted.join("\n- ")}`);
  const body = lines.join("\n");
  return report ? `${body}\n\n${workSummaryReportMarkdown(report)}` : body;
}

export interface WorkSummaryReportOptions extends WorkSummaryOptions {
  /** Raw plugin receipts supplied by the caller; each is parsed by the shared protocol. */
  pluginResults?: readonly unknown[];
}

/** The validated non-narrative part of a summary: what the work was judged against and why it stopped. */
export interface WorkSummaryReport {
  basis: ReportBasis;
  outcome: HostReportClassification;
  /** Only receipts that passed `parsePluginResult`; rejected receipts are counted, never promoted. */
  pluginResults: PluginResult[];
  rejectedPluginResults: number;
}

export interface WorkSummaryWithReport {
  summary: WorkSummary;
  report: WorkSummaryReport;
}

/** Durable receipts may be stored as one JSON value or a JSON array under a receipt meta key. */
function metaPluginCandidates(task: Task): unknown[] {
  const out: unknown[] = [];
  for (const key of ["pluginResult", "pluginResults", "pluginReceipt", "pluginReceipts"]) {
    const value = task.meta[key];
    if (!value) continue;
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) out.push(...parsed);
      else out.push(parsed);
    } catch {
      out.push(value);
    }
  }
  return out;
}

function validatePluginCandidates(candidates: readonly unknown[]): { accepted: PluginResult[]; rejected: number } {
  const accepted: PluginResult[] = [];
  let rejected = Math.max(0, candidates.length - 20);
  for (const candidate of candidates.slice(0, 20)) {
    const parsed = parsePluginResult(candidate);
    if (parsed) accepted.push(parsed);
    else rejected += 1;
  }
  return { accepted, rejected };
}

/**
 * Build a phase summary together with its report basis and classification.
 *
 * This is the read a Host uses when it must say not only "not done" but why: missing input,
 * execution failure, or work that exists but could not pass verification.
 */
export function workReportFor(task: Task, options: WorkSummaryReportOptions = {}): WorkSummaryReport {
  const checks = db().checks(task.id);
  const recorded = db().ledgerRows(task.id, 120).filter(row => row.action === 'plugin.receipt').map(row => row.detail.receipt);
  const plugins = validatePluginCandidates([...(options.pluginResults ?? []), ...recorded, ...metaPluginCandidates(task)]);
  return {
    basis: buildReportBasis(task, { checks }),
    outcome: classifyHostReport(task, checks),
    pluginResults: plugins.accepted,
    rejectedPluginResults: plugins.rejected,
  };
}

export function buildWorkSummaryReport(task: Task, options: WorkSummaryReportOptions = {}): WorkSummaryWithReport {
  return {
    summary: buildWorkSummary(task, options),
    report: workReportFor(task, options),
  };
}

const reportClip = (value: string, max = 300): string => {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** The report section appended to a work summary or a handoff sheet. */
export function workSummaryReportMarkdown(report: WorkSummaryReport): string {
  const lines = [
    "#### 报告分类",
    `- ${reportOutcomeLabel(report.outcome.outcome, true)} · \`${report.outcome.outcome}\``,
    report.outcome.reason ? `- 原因：${report.outcome.reason}` : "- 原因：没有记录原因。",
  ];
  if (report.outcome.missingInputs.length) lines.push(`- 缺少：${report.outcome.missingInputs.join("；")}`);
  if (report.outcome.evidence.length) {
    lines.push(`- 依据：${report.outcome.evidence.map((item) => `${item.kind}:${item.ref}`).join("；")}`);
  }
  lines.push("", "#### 要求与说明版本");
  lines.push(`- 说明 v${report.basis.revision} · 来源摘要 ${report.basis.sourceDigest} · 依据摘要 ${report.basis.digest}`);
  if (!report.basis.requirements.length) lines.push("- 没有可核对的要求。");
  for (const item of report.basis.requirements.slice(0, 20)) {
    lines.push(`- [${item.kind}] ${reportClip(item.text)} · ${item.source.ref}@v${item.source.revision ?? "?"}`);
  }
  lines.push("", "#### 假设");
  if (!report.basis.assumptions.length) lines.push("- 没有记录假设。");
  for (const item of report.basis.assumptions.slice(0, 12)) lines.push(`- ${reportClip(item.text)}（${item.state}）· ${item.source.ref}`);
  lines.push("", "#### 约束");
  if (!report.basis.constraints.length) lines.push("- 没有记录约束。");
  for (const item of report.basis.constraints.slice(0, 12)) lines.push(`- ${reportClip(item.text)} · ${item.source.ref}`);
  lines.push("", "#### 证据与出处");
  if (!report.basis.evidence.length) lines.push("- 没有记录证据。");
  for (const item of report.basis.evidence.slice(0, 20)) {
    lines.push(`- [${item.strength}] ${reportClip(item.text)} · ${item.source.kind}:${item.source.ref}`);
  }
  if (report.pluginResults.length || report.rejectedPluginResults) {
    lines.push("", "#### 插件回执");
    for (const result of report.pluginResults.slice(0, 8)) {
      lines.push(`- ${result.status} · artifacts ${result.artifacts.length} · evidence ${result.evidence.length} · checks ${result.checks.length}`);
      if (result.artifacts.length) lines.push(`  - artifacts: ${reportClip(result.artifacts.slice(0, 4).join("; "))}`);
      if (result.evidence.length) lines.push(`  - evidence: ${reportClip(result.evidence.slice(0, 3).join("; "))}`);
      for (const check of result.checks.filter((entry) => !entry.ok).slice(0, 4)) lines.push(`  - failed check ${check.id}: ${reportClip(check.detail)}`);
      for (const missing of result.missingInputs.slice(0, 4)) lines.push(`  - missing input: ${reportClip(missing)}`);
      for (const warning of result.warnings.slice(0, 4)) lines.push(`  - warning: ${reportClip(warning)}`);
    }
    if (report.rejectedPluginResults) lines.push(`- ${report.rejectedPluginResults} receipt(s) were rejected by the shared parser and are not reported as success.`);
  }
  return lines.join("\n");
}
