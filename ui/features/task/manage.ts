import { TRUSTS, type CheckResult, type Note, type Run, type Session, type StoredEvent, type Task, type Trust } from "../../../src/types";
import { isDevMode } from '../../i18n';
import { act, api } from "../../core/connection";
import { h, toast, tr } from "../../core/dom";
import { action, ask, dialog, form, group, line, lines, loaded } from "../../core/kit";
import { addTask, changed, data, readable, refreshDecisions } from "../../core/store";
import { statusText } from "../../core/status";
import { canWrite, contractInput, editable, taskPath, updateCriteria } from "./operations";

export interface Detail {
  reviewedRequirements?: string[];
  task: Task;
  runs: Run[];
  notes: Note[];
  events: StoredEvent[];
  checks: CheckResult[];
  sessions: Session[];
  ledger: unknown[];
  children: Task[];
}

export const details = (id: string) => api<Detail>(taskPath(id));
const remember = (task: Task) => { addTask(task); changed(); };
const trustTitle = (level: Trust) => ({ read: tr("只读", "Read only"), workspace: tr("工作区", "Workspace"), full: tr("完全信任", "Full trust") })[level];

export function editContract(task: Task, reload: () => Promise<void>): void {
  const original = task.contract;
  const advanced=isDevMode();
  const sheet = dialog(tr("编辑验收要求", "Edit requirements"), h("p", "hint", task.title), form([
    { name: 'artifacts', label: tr('交付文件路径，每行一个','Deliverable paths, one per line'), value: original.artifacts.join('\n'), optional:true,rows:3, when:()=>advanced },
    { name: 'constraints',label:tr('验收要求，每行一项','Acceptance criteria, one per line'),value:original.constraints.join('\n'),optional:true,rows:4,hint:advanced?undefined:tr('已指定的文件和检查方式将保留。','Existing files and checks will be preserved.') },
    { name: "acceptance", when:()=>advanced, label: tr("验收规则（JSON 数组）", "Checks (JSON array)"), value: JSON.stringify(original.acceptance, null, 2), rows: 7,
      hint: tr('例如 [{"id":"report","kind":"file","path":"report.md"}]。命令类规则可在主机执行，请核对后保存。', 'Example [{"id":"report","kind":"file","path":"report.md"}]. Review command checks carefully. They can run on the host.') },
  ], tr("保存要求", "Save requirements"), async (values) => {
    const contract = advanced ? contractInput(values) : updateCriteria(original,values.constraints);
    if (!contract) throw new Error(tr("请输入有效的规则数组，每项需要 kind。", "Enter an array of checks, each with a kind."));
    const latest = (await details(task.id)).task;
    if(!editable(latest,data.meta?.you.scope))throw Error(tr('任务状态已变化，当前无法编辑要求。请刷新后查看任务进度。','The task status changed. Refresh to check progress before editing.'));
    if (JSON.stringify(latest.contract) !== JSON.stringify(original)) throw new Error(tr("要求已被修改，请刷新后重新编辑。", "Requirements changed. Refresh and edit again."));
    const updated = await act<Task>({ type: "contract", taskId: task.id, contract });
    remember(updated);
    sheet.close();
    await reload();
    toast(tr("验收要求已更新。", "Requirements updated."));
  }));
}

export function manage(id: string, refresh?: () => Promise<void>) {
  const host = h("div", "task-review compact");
  const sheet = dialog(tr("任务操作", "Task controls"), host);
  const view = loaded(host, () => details(id), ({ task, notes }) => {
    const scope = data.meta?.you.scope;
    const write = canWrite(scope);
    const done = ["done", "failed", "cancelled"].includes(task.status);
    const update = async (next: Task) => {
      remember(next);
      await view.reload();
      await refresh?.();
    };
    const browser = task.meta.browser === "1";
    const snapshot = task.snapshot === true;
    const queued = notes.filter((n) => n.status === "queued");
    const trust = () => {
      const options = TRUSTS.filter((level) => level !== "full" || scope === "full" || level === task.trust).map((level): [string, string] => [level, trustTitle(level)]);
      const choose = dialog(tr("更改信任级别", "Change trust"), h("p", "hint", tr("从下次运行生效。提高权限也可能提高主任务的权限上限。", "Applies from the next run. Raising trust can also raise the root task's permission ceiling.")),
        form([{ name: "trust", label: task.title, options, value: task.trust }], tr("确认更改", "Confirm change"), async (values) => {
          if (values.trust !== task.trust) await update(await act<Task>({ type: "trust", taskId: id, trust: values.trust }));
          choose.close();
        }));
    };
    return [group(task.title, isDevMode()?`${id} · ${statusText(task.status)}`:statusText(task.status), task.statusReason && h("p", "hint", readable(task.statusReason)),
      task.pause && h("p", "hint", `${task.pause.checkpoint} · ${task.pause.reason}`),
      lines(line(tr("信任级别", "Trust"), trustTitle(task.trust), write && !done && action("small", tr("更改", "Change"), trust)),
        line(tr("浏览器", "Browser"), browser ? tr("允许", "Allowed") : tr("关闭", "Off"),
          write && !done && (browser || !!data.meta?.capabilities.browser?.enabled) && action("small", browser ? tr("关闭", "Disable") : tr("允许", "Allow"), async () => {
            if (!await ask(task.title, browser ? tr("关闭此任务的浏览器会话？", "Close this task’s browser session?") : tr("允许此任务使用主机浏览器？", "Allow this task to use the host browser?"), tr("确认", "Confirm"))) return;
            await update((await api<{ task: Task }>(`${taskPath(id)}/browser`, { body: { enabled: !browser } })).task);
          })),
        line(tr("工作区快照", "Workspace snapshots"), snapshot ? tr("已启用", "On") : tr("已关闭", "Off"),
          write && !done && !!data.meta?.capabilities.snapshots && action("small", snapshot ? tr("关闭", "Disable") : tr("启用", "Enable"), async () => update(await act<Task>({ type: "snapshot", taskId: id, enabled: !snapshot })))),
        editable(task, scope) && line(tr("验收与交付", "Requirements"), "", action("small", tr("编辑", "Edit"), () => editContract(task, async () => { await view.reload(); await refresh?.(); }))))),
      !!queued.length && group(tr("待执行指令", "Queued instructions"), "", lines(...queued.map((note) => line(note.text, note.mode, write && action("small", tr("撤回", "Withdraw"), async () => {
        if (!await ask(tr("撤回指令？", "Withdraw instruction?"), note.text, tr("撤回", "Withdraw"))) return;
        await act({ type: "withdraw", noteId: note.id });
        await view.reload();
        await refresh?.();
      }))))),
      write && !done && action("danger", tr("强制终止", "Force stop"), async () => {
        if (!await ask(task.title, tr("将终止此任务及其未完成的子任务，撤回排队指令并清除重启事件。此操作无法撤销。", "Stops this task and unfinished children, withdraws queued instructions and clears restart events. This cannot be undone."), tr("确认强制终止", "Confirm force stop"))) return;
        await update(await act<Task>({ type: "terminate", taskId: id }));
        sheet.close();
        await refreshDecisions();
      })];
  });
  sheet.addEventListener("close", () => view.destroy());
}
