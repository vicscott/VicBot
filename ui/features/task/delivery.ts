import type { AttachmentsView, HandoffSheet } from "../../../src/types";
import { sanitizeDeliveredText } from "../../../src/answer/presentation";
import { api } from "../../core/connection";
import { button, fileSize, h, toast, tr } from "../../core/dom";
import type { Panel, PanelContext } from "../../core/feature";
import { action, dialog, group, line, lines, loaded, save, type Loaded } from "../../core/kit";
import { data } from "../../core/store";
import { statusText } from "../../core/status";
import { markdown } from "../../markdown";
import { toTask } from "./links";
import { downloadFile, openReader } from "../library/reader";
import { details, editContract, manage } from "./manage";
import { editable, taskPath } from "./operations";
import { rule } from "./rule";
import { isDevMode } from '../../i18n';
import { go } from '../../core/router';
import "./review.css";

export function currentTask(context: PanelContext) {
  const branch = context.branch();
  const c = branch ? data.conversations.get(branch) : context.conversation;
  return c?.executionId ?? c?.taskId;
}

async function handoff(id: string) {
  const { markdown } = await api<HandoffSheet>(`${taskPath(id)}/handoff`);
  dialog(tr("交接报告", "Handoff report"), h("div", "review-actions",
    action("small", tr("复制", "Copy"), async () => {
      await navigator.clipboard.writeText(markdown);
      toast(tr("已复制。", "Copied."));
    }),
    action("small", tr("下载 Markdown", "Download Markdown"), () => save(`vicbot-handoff-${id}.md`, new Blob([markdown], { type: "text/markdown;charset=utf-8" })), "download")),
    h("pre", "review-text", markdown));
}

export const delivery: Panel = {
  id: "delivery", icon: "record", title: () => tr("交付", "Delivery"), worlds: ["task"],
  mount(host, context) {
    const page = h("div", "task-review");
    const body = h("div", "review-stack");
    const files = h("div");
    const rootId = context.conversation.taskId!;
    const attachments = loaded(files, () => api<AttachmentsView>(`${taskPath(rootId)}/attachments`), (view) => group(
      tr(`整个任务的附件 · ${view.attachments.length}`, `Whole-task attachments · ${view.attachments.length}`),
      view.truncated ? tr("只显示部分附件。", "Only some files are shown.") : !view.attachments.length ? tr("暂无附件。", "No attachments yet.") : "",
      lines(...view.attachments.map((file) => line(`${file.index ?? ""}  ${file.name}`, `${fileSize(file.bytes)} · ${file.mime} · ${file.status}`,
        file.status === "ready" && file.mime === "application/pdf" && button("small", tr("阅读", "Read"), () => openReader(file)),
        action("small", tr("下载", "Download"), () => downloadFile(file.id, file.name), "download"))))));
    let resource: Loaded | undefined;
    const start = () => {
      resource?.destroy();
      body.replaceChildren();
      const id = currentTask(context);
      if (!id) { body.append(h("p", "hint", tr("没有关联的执行任务。", "No linked execution."))); return; }
      const view: Loaded = loaded(body, () => details(id), ({ task, children, reviewedRequirements: reviewed = [] }) => {
        const { artifacts, constraints, acceptance } = task.contract;
        const clean = sanitizeDeliveredText(task.result);
        return [h("div", "bar", h("h2", "", task.title), action("small", tr("刷新", "Refresh"), () => Promise.all([view.reload(), attachments.reload()]), "retry")),
          h('div','review-actions',h('span','',statusText(task.status)),
            context.branch() && button("small", tr("返回主任务", "Main task"), () => context.openBranch(null)),
            action("small", tr("交接报告", "Handoff"), () => handoff(id)),
            children.length>0 && button('small',tr('查看步骤明细','Step details'),()=>context.openPanel('parts')),
            button('small',tr('查看核对记录','Review history'),()=>context.openPanel('record')),
            data.meta?.you.scope==='full' && !task.parentId && task.meta.actorScope==='full' && button('small',tr('跟进与截止时间','Follow-ups and deadlines'),()=>go('settings','followups',task.id)),
            button("small", tr("任务操作", "Task controls"), () => manage(id, view.reload))),
          task.result && group(tr("结果", "Result"),
            task.resultInvalid
              ? tr("此结果已失效。", "This result is no longer valid.")
              : '',
            clean.trim() ? h("div", "review-markdown", markdown(clean, toTask)) : h("p", "hint", tr("结果里没有可读正文。", "The result has no readable body."))),
          !reviewed.length && task.status==='done' && task.meta.deliveryCoverage==='1' && acceptance.some(c=>c.kind==='judge') &&
            h('p','hint',tr('当前要求与结果没有匹配的逐项核对记录。若刚修改了要求，请在对话中让 VicBot 按新要求重新检查。','No itemized review matches this result and the current requirements. If you edited them, ask VicBot to check again in the conversation.')),
          reviewed.length > 0 && group(tr(`交付时已核对 ${reviewed.length} 项要求`, `${reviewed.length} requirements checked at delivery`),
            tr('以下是当时逐项核对的原文。文件后续的改动不在核对范围内。','These are the original requests checked at delivery. Later changes to files are excluded.'),
            lines(...reviewed.map(text => line(text, tr('通过', 'Passed'))))),
          !!artifacts.length && group(tr('交付文件','Requested files'),tr('这里列出要求保存的文件。请在核对记录中查看验收结果。','These are the requested files. See review history for verification results.'),
            lines(...artifacts.map((path) => line(h("code", "", path), "")))),
          group(tr("验收与约束", "Checks and constraints"), !acceptance.length ? tr("未设置验收规则。", "No checks configured.") : "",
            lines(...acceptance.map((check) => line(rule(check), isDevMode()?`${check.kind} · ${check.id}`:'')), ...constraints.map((text) => line(text, tr('你的要求','Your requirement')))),
            editable(task, data.meta?.you.scope) && button("small", isDevMode()?tr('编辑验收与交付物','Edit checks and deliverables'):tr('编辑验收要求','Edit requirements'), () => editContract(task, view.reload)))];
      });
      resource = view;
    };
    page.append(body, files);
    host.append(page);
    context.onBranch(start);
    start();
    return { destroy() { resource?.destroy(); attachments.destroy(); } };
  },
};
