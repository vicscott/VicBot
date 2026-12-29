import "./parts.css";
import { h, patch, thousands, tr } from "../../core/dom";
import type { Panel } from "../../core/feature";
import { statusMark, toneOf } from "../../core/status";
import { data, partKey, readable } from "../../core/store";
import { marks, verdicts } from "../task/rule";
import { followTeam, itemsOf, nameOf, ownerMark, unplanned, type Item, type Team } from "../task/team";
import { gauge, scales } from "../task/usage";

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
    h("td", "name", name, why && h("p", "", readable(why)), item.deliverables.length > 0 && h("div", "", ...item.deliverables.map((file) => h("code", "", file)))),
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
    host.append(h("div", "parts-list", table, note, usage));

    const draw = () => {
      const { team } = feed;
      const items = team ? itemsOf(team) : [];
      table.hidden = !items.length;
      usage.hidden = !team;
      if (!team) return void (note.textContent = feed.error || tr("正在读取明细", "Loading the parts"));
      note.textContent = !items.length ? unplanned(data.tasks.get(team.rootId)?.status ?? team.board.status) : team.board.truncated ? tr("任务太多，这里没有列全。", "There are more parts than this view can list.") : "";
      patch(body, items.map((item) => {
        const id = item.conversationId ?? "";
        const current = !!id && context.branch() === id;
        return {
          key: item.key,
          sig: [item.status, item.paused, item.reason, current, nameOf(item, team), data.tasks.get(item.childTaskId)?.tokens, ...verdicts(item, team.board.checks).map((entry) => entry.ok)].join("|"),
          make: () => row(item, team, current, () => context.openBranch(current ? null : id)),
        };
      }));
      patch(usage, scales(team.board.budget.used, team.board.budget.limit).map((scale) => ({ key: scale.label, sig: scale.text, make: () => h("div", "", h("dt", "", scale.label), h("dd", "", gauge(scale), h("span", "", scale.text))) })));
    };
    const feed = followTeam(context.conversation.taskId!, draw);
    context.onBranch(draw);
    draw();
    return { destroy: () => feed.stop() };
  },
};
