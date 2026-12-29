import { FINAL, type HandoffArtifact, type HandoffCheck, type HandoffContextRef, type HandoffDecision, type HandoffRemaining, type HandoffSheet, type Task } from "../types";
import { handoffArtifacts } from '../reviewer/handoff-record';
import { db } from "../store";
import { fileReceipt } from "./verify";
import { resolveTalkFrame } from "../context/talk-frame";
import { reportOutcomeLabel } from "./report-basis";
import { workReportFor, workSummaryFor, workSummaryMarkdown, type WorkSummaryReport } from "./work-summary";

const clip = (value: unknown, max = 240): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

const time = (ts: number | null): string => (ts ? new Date(ts).toLocaleString() : "未定");

function nextStep(task: Task, remaining: HandoffRemaining[]): string {
  if (task.pause) {
    return `等待 ${task.pause.source}：${task.pause.reason}；下次检查 ${time(task.pause.nextCheckAt ?? task.pause.retryAt)}，恢复阶段 ${task.pause.checkpoint}。`;
  }
  switch (task.status) {
    case "done":
      return "已有交付。需要续作时，在新的消息里说明要改的目标或产物；不要重跑整份计划。";
    case "blocked":
      return `已暂停：${task.statusReason ?? "没有记录原因"}。先处理阻塞卡或补齐引擎/预算，再从原阶段恢复。`;
    case "needs_route":
      return "还没有可执行的路线。安装或启用执行引擎，或重新描述任务。";
    case "waiting_child":
      return remaining.length ? `等待 ${remaining.length} 个计划分支完成；已完成的阶段结果会保留。` : "计划父任务在等待子任务回报。";
    case "waiting_input":
      return "等待你的回答；回答后会在原任务上继续。";
    case "waiting_approval":
      return "等待确认；确认前不会执行需要授权的操作。";
    case "waiting_timer":
      return "等待定时器；到点后在同一任务上继续。";
    case "verifying":
      return "正在复核；复核失败会回到工作阶段，不会直接算完成。";
    case "failed":
    case "cancelled":
      return "任务已结束，没有可继续的阶段；需要时新建一次请求。";
    default:
      return "继续执行当前阶段；下方的检查与产物是恢复时的核对依据。";
  }
}

function markdown(sheet: Omit<HandoffSheet, "markdown"> & { report: WorkSummaryReport }): string {
  const lines: string[] = [
    `# 交接单 · #${sheet.taskId} ${sheet.title}`,
    "",
    `- 状态：${sheet.status}${sheet.statusReason ? `（${sheet.statusReason}）` : ""}`,
    `- 报告分类：${reportOutcomeLabel(sheet.report.outcome.outcome, true)}${sheet.report.outcome.reason ? `（${sheet.report.outcome.reason}）` : ""}`,
    `- 路由：${sheet.route ?? "未定"} · 强度：${sheet.effort} · 形态：${sheet.shape} · 权限：${sheet.trust}`,
    `- 工作目录：\`${sheet.cwd}\``,
    `- 更新时间：${time(sheet.updatedAt)}`,
    "",
    "## 目标",
    sheet.goal,
    "",
    "## 已确认的决定与变更",
  ];
  if (!sheet.decisions.length) lines.push("- 暂无记录的确认或计划变更。");
  for (const d of sheet.decisions) lines.push(`- ${time(d.at)} · ${d.action}：${d.detail}`);
  lines.push("", "## 通过的检查");
  if (!sheet.checks.length) lines.push("- 暂无检查回执。");
  for (const c of sheet.checks) lines.push(`- ${c.ok ? "✓" : "✗"} ${c.id}（${c.kind}，第 ${c.attempt} 次）：${c.detail}${c.sha256 ? ` · sha256 ${c.sha256}` : ""}`);
  lines.push("", "## 产物");
  if (!sheet.artifacts.length) lines.push("- 合同没有声明产物；检查回执中也没有文件。");
  for (const a of sheet.artifacts) {
    lines.push(a.exists ? `- \`${a.path}\` · ${a.bytes ?? "?"} bytes · sha256 ${a.sha256 ?? "unknown"} · ${a.source}` : `- \`${a.path}\` · 缺失 · ${a.source}`);
  }
  lines.push("", "## 未完成");
  if (!sheet.remaining.length) lines.push("- 没有未完成的计划分支。");
  for (const r of sheet.remaining) lines.push(`- ${r.key ? `${r.key} · ` : ""}#${r.id} ${r.title}（${r.status}）：${r.goal}`);
  lines.push("", "## 交接上下文");
  if (!sheet.context) lines.push("- 本次任务不是由 Talk 会话转换来的，没有冻结的对话上下文。");
  else {
    lines.push(`- 来源会话：\`${sheet.context.sourceConversationId}\` · 冻结帧 ${sheet.context.frameId} · 目标修订 ${sheet.context.goalRevision}`);
    lines.push(`- 状态：${sheet.context.valid ? "有效" : `不可用（${sheet.context.reason ?? "未记录原因"}）`} · ${sheet.context.items} 条消息 · ${sheet.context.sources} 个来源定位`);
  }
  lines.push("", "## 工作摘要", workSummaryMarkdown(sheet.summary, sheet.report), "", "## 下一步", sheet.next, "", "---", "由任务账本生成；没有调用模型。检查回执和文件哈希是记录，不是内容正确性的证明。");
  return lines.join("\n") + "\n";
}

/** A handoff page plus the validated report classification and provenance behind it. */
export type HandoffSheetWithReport = HandoffSheet & { report: WorkSummaryReport };

/** Build the one-page handoff from the durable task record. Never calls a model and never writes. */
export function handoffSheet(taskId: string): HandoffSheetWithReport | null {
  const store = db();
  const task = store.task(taskId);
  if (!task) return null;
  const children = store.children(taskId);
  const remaining: HandoffRemaining[] = children
    .filter((child) => !FINAL.includes(child.status))
    .slice(0, 30)
    .map((child) => ({ id: child.id, key: child.planKey, title: child.title, goal: child.goal, status: child.status }));

  const ledger = store.ledgerRows(taskId, 300);
  const wanted = new Set(["plan.amend", "plan.replan", "card.answer", "task.resume", "task.escalate", "run.reconcile", "proposal.create", "task.approve", "handoff.register", "acceptance.record"]);
  const decisions: HandoffDecision[] = ledger
    .filter((row) => wanted.has(row.action))
    .slice(-12)
    .map((row) => ({ at: row.ts, action: row.action, detail: clip(row.detail, 240) }));

  const latest = new Map<string, HandoffCheck>();
  for (const check of store.checks(taskId)) {
    latest.set(check.checkId, {
      id: check.checkId,
      kind: check.kind,
      ok: check.ok,
      detail: check.detail.slice(0, 500),
      attempt: check.attempt,
      ts: check.ts,
      sha256: typeof check.receipt?.sha256 === "string" ? check.receipt.sha256 : null,
    });
  }
  const checks = [...latest.values()].sort((a, b) => a.ts - b.ts).slice(-30);

  const paths = new Map<string, HandoffArtifact["source"]>();
  // A handed-off path is named as such even when the parent also declared it: the receipt came from
  // the child, and the sheet is where a person checks who produced it.
  for (const artifact of handoffArtifacts(store.db, taskId)) paths.set(artifact.path, "handoff");
  for (const path of task.contract.artifacts) if (!paths.has(path)) paths.set(path, "contract");
  for (const check of store.checks(taskId)) {
    const path = check.receipt?.path;
    if (typeof path === "string" && path && !paths.has(path)) paths.set(path, "check");
  }
  const artifactEvent = [...store.events(taskId)].reverse().find((row) => row.event.kind === "artifacts");
  if (artifactEvent?.event.kind === "artifacts") {
    for (const artifact of artifactEvent.event.artifacts) if (!paths.has(artifact.path)) paths.set(artifact.path, "event");
  }
  const artifacts: HandoffArtifact[] = [...paths.entries()].slice(0, 30).map(([path, source]) => {
    const receipt = fileReceipt(task.cwd, path);
    return { ...receipt, source };
  });

  const base = {
    taskId: task.id,
    rootId: task.rootId,
    title: task.title,
    goal: task.goal,
    status: task.status,
    statusReason: task.statusReason,
    route: task.route,
    effort: task.effort,
    shape: task.shape,
    trust: task.trust,
    cwd: task.cwd,
    updatedAt: task.updatedAt,
    pause: task.pause ?? null,
    contract: task.contract,
    decisions,
    checks,
    artifacts,
    remaining,
    next: nextStep(task, remaining),
  };
  const summary = workSummaryFor(task);
  const report = workReportFor(task);
  const frame = resolveTalkFrame(task.rootId || task.id);
  const context: HandoffContextRef | null = frame.state === "not-applicable"
    ? null
    : {
        frameId: frame.frame?.id ?? db().task(task.rootId || task.id)?.meta.talkFrameId ?? "unknown",
        sourceConversationId: frame.frame?.sourceConversationId ?? db().task(task.rootId || task.id)?.meta.talkSourceConversationId ?? "unknown",
        goalRevision: frame.frame?.goalRevision ?? db().task(task.rootId || task.id)?.meta.talkGoalRevision ?? "unknown",
        valid: frame.state === "ok",
        reason: frame.reason,
        items: frame.frame?.items.length ?? 0,
        sources: frame.frame?.sources.length ?? 0,
      };
  return { ...base, summary, context, report, markdown: markdown({ ...base, summary, context, report }) };
}
