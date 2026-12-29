import "./inbox.css";
import type { DecisionItem, Status } from "../../../src/types";
import { act } from "../../core/connection";
import { corner } from "../../core/corner";
import { button, errorText, h, moreButton, patch, toast, tr, when } from "../../core/dom";
import { action, ask, dialog, form, line } from "../../core/kit";
import type { Page } from "../../core/feature";
import { href } from "../../core/router";
import { statusMark } from "../../core/status";
import { addressOf, conversationOfTask, data, readable, refreshDecisions, subscribe, titleOf } from "../../core/store";
import { moveDirections } from "./order";
import { cardNode } from "../thread/card";

const writable = () => !!data.meta && data.meta.you.scope !== "notify";

async function change(event: Record<string, unknown>): Promise<void> {
  await act(event);
  // A failed read after a successful write should never invite a second submission.
  await refreshDecisions().catch((err) => toast(errorText(err)));
}

function newDecision(): void {
  const sheet = dialog(tr("新建待处理事项", "New decision"), form([
    { name: "title", label: tr("要决定什么？", "What needs deciding?"), maxLength: 200 },
    { name: "detail", label: tr("补充说明", "Details"), rows: 3, optional: true, maxLength: 4000 },
    { name: "options", label: tr("备选项", "Choices"), hint: tr("每行一个，最多 8 个。也可以留空，稍后填写决定。", "One per line, up to eight. Leave blank to write a decision later."), rows: 4, optional: true },
  ], tr("添加", "Add"), async ({ title, detail, options }) => {
    const choices = (options ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (choices.length > 8 || choices.some((s) => s.length > 120)) throw new Error(tr("最多 8 个选项，每项限 120 字。", "Up to eight choices of 120 characters each."));
    await change({ type: "decision-add", title, detail, options: choices });
    sheet.close();
  }));
}

function tools(item: DecisionItem, index: number): HTMLElement {
  const { key, important } = item;
  const actions = [action("", important ? tr("取消重要", "Unstar") : tr("标为重要", "Star"), () => change({ type: "decision-important", key, important: !important }))];
  for (const dir of moveDirections(data.decisions, index)) {
    actions.push(action("", dir === "up" ? tr("上移", "Move up") : tr("下移", "Move down"), () => change({ type: "decision-move", key, dir })));
  }
  if (item.kind === "manual") actions.push(action("danger", tr("忽略", "Dismiss"), async () => {
    if (await ask(tr("忽略这件事？", "Dismiss this decision?"), item.title, tr("忽略", "Dismiss"))) await change({ type: "decision-dismiss", key });
  }));
  return moreButton(tr("管理事项", "Manage decision"), actions);
}

function itemNode(item: DecisionItem): HTMLElement {
  const card = item.kind === "card" && item.ref ? data.cards.get(item.ref) : undefined;
  const id = item.taskId ? conversationOfTask(item.taskId) : null;
  const root = item.rootId && item.rootId !== item.taskId ? conversationOfTask(item.rootId) : null;
  const from = h("a", "from", root && `${titleOf(root)} / `, id ? titleOf(id) : tr("你自己记下的", "Added by you"));
  if (id) from.href = href(...addressOf(id));
  const head = h("header", "", from, h("time", "", when(item.createdAt)), h("div", "decision-tools"));
  if (card) return h("li", "", head, cardNode(card));
  const prompt = item.kind === "task" ? (data.tasks.get(item.taskId ?? "")?.statusReason ?? titleOf(id ?? "")) : item.title;
  const box = h("section", "card open", h("p", "card-ask", readable(prompt)), item.kind === "manual" && !!item.detail && h("p", "card-body", item.detail));
  if (item.kind === "task") box.prepend(statusMark(item.source as Status));
  const row = h("div", "card-options");
  if (item.kind === "manual" && writable()) {
    const decide = (decision: string) => change({ type: "decision-decide", key: item.key, decision });
    for (const option of item.options) row.append(action("", option.label, () => decide(option.id)));
    row.append(button("small", tr("填写决定", "Write decision"), () => {
      const sheet = dialog(item.title, form([{ name: "decision", label: tr("你的决定", "Your decision"), rows: 3, maxLength: 2000 }], tr("确认", "Confirm"), async (values) => {
        await decide(values.decision!);
        sheet.close();
      }));
    }));
  } else if (id) {
    const open = h("a", "btn", tr("打开看看", "Open"));
    open.href = from.href;
    row.append(open);
  }
  if (row.childElementCount) box.append(row);
  return h("li", "", head, box);
}

export const inbox: Page = {
  id: "inbox", icon: "inbox", title: () => tr("待处理", "Waiting"),
  when: (meta) => meta.capabilities.decisions === true,
  badge: () => data.decisions.length,
  mount(host) {
    const empty = h("div", "empty", h("p", "", tr("没有等你处理的事。", "Nothing is waiting for you.")));
    const list = h("ul", "inbox");
    const history = h("ul", "lines");
    const summary = h("summary");
    const recent = h("details", "decision-history", summary, history);
    const limited = h("p", "hint", tr("仅显示部分事项。", "Only part of the queue is shown."));
    const add = button("small", tr("新建事项", "New decision"), newDecision, "plus");
    host.append(h("div", "page", h("header", "bar", h("h1", "", tr("待处理", "Waiting")), add, corner()), limited, recent, empty, list));
    const draw = () => {
      add.hidden = !writable();
      empty.hidden = data.decisions.length > 0;
      limited.hidden = !data.decisionsTruncated;
      recent.hidden = !data.recentDecisions.length;
      summary.textContent = `${tr("最近处理的个人事项", "Recent personal decisions")} · ${data.recentDecisions.length}`;
      patch(history, data.recentDecisions.map((item) => ({ key: item.key, sig: String(item.updatedAt), make: () => line(item.title, `${item.decision ?? tr("已忽略", "Dismissed")} · ${when(item.updatedAt)}`) })));
      patch(list, data.decisions.map((item) => ({ key: item.key, sig: JSON.stringify([item.title, item.detail, item.options, item.ref && data.cards.get(item.ref)?.status, data.meta?.you.scope]), make: () => itemNode(item) })));
      // Moving or starring a card must preserve a reply being typed into it.
      data.decisions.forEach((item, i) => {
        const slot = list.children[i]!.querySelector<HTMLElement>(".decision-tools")!;
        const sig = [item.important, data.decisions[i - 1]?.important, data.decisions[i + 1]?.important, writable()].join("/");
        patch(slot, [{ key: "tools", sig, make: () => h("div", "", item.important && h("span", "", tr("★ 重要", "★ Starred")), writable() && tools(item, i)) }]);
      });
    };
    draw();
    void refreshDecisions().catch((err) => toast(errorText(err)));
    return { destroy: subscribe(draw) };
  },
};
