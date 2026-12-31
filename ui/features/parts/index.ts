import "./parts.css";
import { h, patch, thousands, tr } from "../../core/dom";
import type { Panel } from "../../core/feature";
import { statusMark, toneOf } from "../../core/status";
import { data, partKey, readable } from "../../core/store";
import { marks, verdicts } from "../task/rule";
import { followTeam, itemsOf, planItems, nameOf, ownerMark, unplanned, type Item, type Team } from "../task/team";
import { duration, gauge, scales } from '../task/usage';
import { button, toast } from '../../core/dom';
import { action, dialog, loaded } from '../../core/kit';
import { details } from '../task/manage';
import { sanitizeDeliveredText } from '../../../src/answer/presentation';
import { copyToClipboard, markdown } from '../../markdown';
import { toTask } from '../task/links';
import { cardNode } from '../thread/card';

function savedResult(item: Item, team: Team) {
  const body = h('div', 'part-result');
  const sheet = dialog(nameOf(item, team), body);
  const view = loaded(body, () => details(item.childTaskId), ({ task }) => {
    if (task.status !== 'done' || task.resultInvalid || !task.result || task.rootId !== team.rootId)
      return h('p', 'hint', tr('这份成果目前无法核实。', 'This result is unavailable or has changed.'));
    const clean = sanitizeDeliveredText(task.result);
    return h(
      'div',
      'review-markdown-wrap',
      h(
        'div',
        'review-actions',
        h('p', 'hint', tr('这是一个步骤的记录，仍需结合主任务要求复核。', 'This step still needs review against the overall task.')),
        action('small', tr('复制 Markdown', 'Copy Markdown'), async () => {
          if (await copyToClipboard(clean)) toast(tr('已复制。', 'Copied.'));
        }, 'copy'),
      ),
      h('div', 'review-markdown', markdown(clean, toTask)),
    );
  });
  sheet.addEventListener('close', () => view.destroy());
}

function overview(team: Team) {
  const { timing, planRevision, needs } = team.board;
  const task = data.tasks.get(team.rootId);
  const blocked = needs.find(n => n.cardId && ['budget', 'blocked'].includes(n.label));
  const card = blocked?.cardId && data.cards.get(blocked.cardId);
  const summary = h('section', 'part-overview');
  if (card && card.status === 'open') summary.append(cardNode(card));
  else if (task?.statusReason && ['blocked', 'failed', 'waiting_input', 'waiting_approval'].includes(task.status))
    summary.append(h('p', 'part-blocked', readable(task.statusReason)));
  const current = itemsOf(team);
  const previous = planItems(team).filter(item => !current.includes(item));
  const saved = [...current, ...previous].filter(i => i.resultChars);
  const done = current.filter(i => i.status === 'done').length;
  summary.append(h('h3', '', current.length ? tr(`第 ${planRevision} 轮 · 已完成 ${done}/${current.length} 步`, `Round ${planRevision} · ${done}/${current.length} steps done`) : tr('任务用量', 'Task usage')));
  if (timing) summary.append(h('p', 'hint', tr(`实际经过 ${duration(timing.elapsedMs)}，其中并行 ${duration(timing.overlapMs)}。`, `Elapsed ${duration(timing.elapsedMs)}, including ${duration(timing.overlapMs)} in parallel. `),
    timing.waitingMs !== null && tr(`已记录 ${timing.measured} 次运行，等到模型首次输出共 ${duration(timing.waitingMs)}。`, `Time to first model output totaled ${duration(timing.waitingMs)} across ${timing.measured} measured runs.`),
    tr('累计运行按各步骤相加，包含等待。剩余额度尚未扣除预留。', ' Run time adds up all steps and includes waiting. Remaining limits are shown before reservations.')));
  if (saved.length) {
    const list = h('div', 'part-saved', h('strong', '', tr(`已保存 ${saved.length} 份步骤结果`, `${saved.length} saved step results`)));
    for (const item of saved) {
      const round = (Number.parseInt(item.key, 10) || 0) + 1;
      const state = item.reusedFrom ? tr('已复用', 'Reused') : previous.includes(item) ? tr('历史成果，待复核', 'Historical, needs review') : tr('已保存', 'Saved');
      list.append(button('small', tr(`第 ${round} 轮 · ${nameOf(item, team)} · ${item.resultChars} 字符 · ${state}`, `Round ${round} · ${nameOf(item, team)} · ${item.resultChars} chars · ${state}`), () => savedResult(item, team)));
    }
    summary.append(list);
  }
  return summary;
}

/** A cell that says what it is when the column heads are out of sight. */
function cell(cls: string, label: string, ...kids: (Node | string)[]): HTMLElement {
  const node = h("td", cls, ...kids);
  node.dataset.label = label;
  return node;
}

function row(item: Item, team: Team, current: boolean, open: () => void): HTMLElement {
  const rules = verdicts(item, team.board.checks);
  const tokens = data.tasks.get(item.childTaskId)?.tokens;
  const why = ["ask", "warn", "bad"].includes(toneOf(item.status, item.paused)) && item.reason;
  const name = h("button", "", nameOf(item, team));
  if (current) name.setAttribute("aria-current", "true");
  const node = h(
    "tr",
    "",
    h("th", "key", h("code", "", partKey(item.key))),
    h('td', 'name', name, why && h('p', '', readable(why)), item.withheldAccess && h('p', '', tr('部分权限未开启，使用已有材料', 'Some permissions unavailable. Using existing material.')), item.deliverables.length > 0 && h('div', '', ...item.deliverables.map((file) => h('code', '', file)))),
    h("td", "state", statusMark(item.status, item.paused)),
    cell("", tr("负责", "Owner"), ownerMark(item.owner)),
    cell(item.dependsOn.length ? "after" : "after none", tr("依赖", "Depends on"), ...(item.dependsOn.length ? item.dependsOn.map((key) => h("code", "", partKey(key))) : ["—"])),
    cell(rules.length ? "" : "none", tr("核验", "Checks"), rules.length ? marks(rules) : tr("未设", "Not set")),
    cell(tokens ? "num" : "num none", "Tokens", tokens ? thousands(tokens) : "—"),
  );
  (node.firstElementChild as HTMLTableCellElement).scope = "row";
  // The whole row opens the part, except for someone dragging across it to copy a file name.
  node.onclick = () => String(getSelection()) || open();
  return node;
}

export const parts: Panel = {
  id: "parts",
  title: () => tr("明细", "Parts"),
  icon: "record",
  worlds: ["task"],
  mount(host, context) {
    const heads = [["", "#"], ["", tr("部分与交付物", "Part and deliverables")], ["", tr("状态", "Status")], ["", tr("负责", "Owner")], ["", tr("依赖", "Depends on")], ["", tr("核验", "Checks")], ["num", "Tokens"]] as const;
    const head = h("thead", "", h("tr", "", ...heads.map(([cls, text]) => Object.assign(h("th", cls, text), { scope: "col" }))));
    const body = h("tbody");
    const table = h("table", "", head, body);
    const usage = h("dl", "scales");
    const note = h("p", "hint");
    const summary = h('div');
    const history = h('details', 'part-history');
    host.append(h('div', 'parts-list', summary, usage, table, note, history));

    const draw = () => {
      const { team } = feed;
      const items = team ? itemsOf(team) : [];
      table.hidden = !items.length;
      usage.hidden = !team;
      if (!team) return void (note.textContent = feed.error || tr("正在读取明细", "Loading the parts"));
      const root = data.tasks.get(team.rootId);
      note.textContent = !items.length ? root?.shape === 'single'
        ? tr('单步任务，进展和结果见主对话。', 'Single-step task. Follow progress and results in the main conversation.')
        : unplanned(root?.status ?? team.board.status) : team.board.truncated ? tr('任务太多，这里没有列全。', 'There are more parts than this view can list.') : '';
      patch(body, items.map((item) => {
        const id = item.conversationId ?? "";
        const current = !!id && context.branch() === id;
        return {
          key: item.key,
          sig: [item.status, item.paused, item.reason, current, nameOf(item, team), data.tasks.get(item.childTaskId)?.tokens, ...verdicts(item, team.board.checks).map((entry) => entry.ok)].join("|"),
          make: () => row(item, team, current, () => context.openBranch(current ? null : id)),
        };
      }));
      const previous = planItems(team).filter(item => !items.includes(item));
      history.hidden = !previous.length;
      history.replaceChildren(h('summary', '', tr('历史轮次', 'Previous rounds')), ...previous.map(item => {
        const round = (Number.parseInt(item.key, 10) || 0) + 1;
        return h('div', '', statusMark(item.status, item.paused), button('small', tr(`第 ${round} 轮 · `, `Round ${round} · `) + nameOf(item, team), () => context.openBranch(item.conversationId ?? null)),
          item.status !== 'done' && item.reason && h('p', 'hint', readable(item.reason)));
      }));
      patch(summary, [{ key: 'summary', sig: JSON.stringify([team.board.status, team.board.items, team.board.timing, team.board.needs]), make: () => overview(team) }]);
      patch(usage, scales(team.board.budget.used, team.board.budget.limit).map((scale, i) => {
        const remaining = i === 2 && team.board.timing?.missingCost ? tr('未报告完整费用', 'Incomplete cost data') : tr(`剩余 ${scale.left}`, `${scale.left} left`);
        return { key: scale.label, sig: scale.text + remaining, make: () => h('div', '', h('dt', '', scale.label), h('dd', '', gauge(scale), h('span', '', scale.text), h('small', '', remaining))) };
      }));
    };
    const feed = followTeam(context.conversation.taskId!, draw);
    context.onBranch(draw);
    draw();
    return { destroy: () => feed.stop() };
  },
};
