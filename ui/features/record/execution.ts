import type { RestorePreview } from "../../../src/engine/restore";
import type { SnapshotDetail } from "../../../src/engine/snapshot";
import type { Run, UsageView } from "../../../src/types";
import { api } from "../../core/connection";
import { button, fileSize, h, tr, usd, when } from "../../core/dom";
import { action, dialog, group, line, lines, loaded, type Loaded } from "../../core/kit";
import { readable } from "../../core/store";
import { statusText } from "../../core/status";
import { details, manage } from "../task/manage";
import { taskPath } from "../task/operations";

function raw(title: string, value: unknown) {
  const fold = h("details", "review-fold", h("summary", "", title));
  fold.ontoggle = () => {
    if (fold.open && fold.childElementCount === 1) fold.append(h("pre", "review-text", JSON.stringify(value, null, 2)));
  };
  return fold;
}

function snapshot(run: Run) {
  const snap = run.snapshot;
  if (!snap) return h("p", "review-warning", run.snapshotError);
  const at = `${taskPath(run.taskId)}/snapshots/${encodeURIComponent(run.id)}`;
  const changes = snap.changes;
  return group(`${when(snap.createdAt)} · ${run.harness}`, snap.cwd,
    h("p", "", `${snap.files} ${tr("个文件", "files")} · ${fileSize(snap.bytes)} · ${snap.complete ? tr("完整", "Complete") : tr("不完整", "Incomplete")}`),
    changes && h("details", "review-fold", h("summary", "", tr(`新增 ${changes.added} · 修改 ${changes.modified} · 删除 ${changes.deleted}`, `${changes.added} added · ${changes.modified} changed · ${changes.deleted} deleted`)),
      h("pre", "review-text", changes.paths.map((p) => `${p.kind}  ${p.path}`).join("\n")),
      (!changes.complete || changes.truncated) && h("p", "hint", changes.reason || tr("未列出所有变化。", "Some changes are omitted."))),
    h("div", "review-actions", action("small", tr("文件清单", "File list"), async () => {
      const view = await api<SnapshotDetail>(at);
      dialog(tr("快照文件", "Captured files"), h("p", "hint", view.cwd),
        h("pre", "review-text", view.files.map((file) => `${file.path} · ${fileSize(file.size)}`).join("\n")),
        view.filesTruncated && h("p", "hint", tr("文件清单有截断。", "The file list was truncated.")), raw(tr("快照详情", "Snapshot details"), view));
    }), action("small", tr("恢复预览", "Preview restore"), async () => {
      const plan = await api<RestorePreview>(`${at}/restore`);
      const a = plan.actions;
      dialog(tr("恢复预览（只读）", "Restore preview (read only)"),
        h("p", "hint", tr("仅比较差异，未更改任何文件。", "Comparison only. No files were changed.")),
        h("p", "", tr(`写入 ${a.write} · 删除 ${a.delete} · 新建目录 ${a.mkdir} · 移除目录 ${a.rmdir} · 保留 ${a.keep} · 不变 ${a.unchanged}`,
          `${a.write} writes · ${a.delete} deletions · ${a.mkdir} new directories · ${a.rmdir} removed · ${a.keep} kept · ${a.unchanged} unchanged`)),
        ...plan.blockers.map((b) => h("p", "review-warning", b.message)),
        h("pre", "review-text", plan.paths.map((p) => `${p.action}  ${p.path}`).join("\n")),
        plan.truncated && h("p", "hint", tr("仅显示部分路径。", "Only some paths are shown.")));
    })));
}

function usage(view: UsageView) {
  const t = view.allTime;
  return group(tr("整个任务的用量", "Whole-task usage"), view.scope.title ?? "",
    lines(line(tr("已记录费用", "Recorded cost"), `${usd(t.cost)} · ${tr(`${t.runs} 次运行，${view.running} 次进行中`, `${t.runs} runs, ${view.running} running`)}`),
      line("Tokens", tr(`输入 ${t.input} · 输出 ${t.output} · 缓存读取 ${t.cacheRead}`, `${t.input} in · ${t.output} out · ${t.cacheRead} cached`))),
    !!(t.costUnknownRuns || t.unreportedRuns || t.unknownRuns || t.partialRuns || view.truncated) && h("p", "review-warning", tr("部分记录或费用缺失，合计可能偏低。", "Some records or costs are missing. Totals may be low.")),
    lines(...view.recent.map((r) => line(`${r.harness} · ${r.purpose} · ${when(r.endedAt)}`, `${r.title} · ${r.usage.input} ↓ ${r.usage.output} ↑ · ${r.costReported === "reported" ? usd(r.usage.cost) : tr("费用未知", "Cost unknown")}`))),
    raw(tr("用量详情", "Usage details"), view));
}

export function execution(id: string) {
  const body = h("div", "task-review compact");
  const sheet = dialog(tr("执行详情", "Execution details"), body);
  const view: Loaded = loaded(body, () => details(id), (d) => {
    const { task } = d;
    const captures = d.runs.filter((r) => r.snapshot || r.snapshotError);
    return [group(task.title, `${task.id} · ${statusText(task.status)}`, task.statusReason && h("p", "hint", readable(task.statusReason)),
      h("div", "review-actions", button("small", tr("任务操作", "Task controls"), () => manage(id, view.reload)), action("small", tr("刷新", "Refresh"), view.reload, "retry"))),
      group(tr(`运行 · ${d.runs.length}`, `Runs · ${d.runs.length}`), "", ...d.runs.map((run) => raw(`${when(run.startedAt)} · ${run.harness} · ${run.purpose} · ${run.outcome ?? run.status}`, run))),
      group(tr(`核验 · ${d.checks.length}`, `Checks · ${d.checks.length}`), "", lines(...d.checks.map((c) => line(`${c.ok ? "✓" : "×"} ${c.checkId} · ${when(c.ts)}`, c.detail)))),
      group(tr(`快照 · ${captures.length}`, `Snapshots · ${captures.length}`), tr("变化来自文件扫描，可能包括其他进程的编辑。", "Changes may include edits from other processes."), ...captures.map(snapshot)),
      group(tr("原始记录", "Raw records"), "", raw(tr("任务", "Task"), task), raw(tr("事件", "Events"), d.events), raw(tr("会话", "Sessions"), d.sessions), raw(tr("核验凭据", "Check receipts"), d.checks), raw(tr("追加指令", "Instructions"), d.notes), raw(tr("操作记录", "Ledger"), d.ledger))];
  });
  sheet.addEventListener("close", () => view.destroy());
}

export function taskUsage(id: string) {
  const body = h("div", "task-review compact");
  const sheet = dialog(tr("任务用量", "Task usage"), body);
  const view = loaded(body, () => api<UsageView>(`${taskPath(id)}/usage`), usage);
  sheet.addEventListener("close", () => view.destroy());
}
