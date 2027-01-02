import "./task.css";
import { corner } from "../../core/corner";
import { mobileWorkspaceButton } from '../connect/workspaces';
import { button, h, icon, patch, tr, when, type Entry } from "../../core/dom";
import type { Page, View } from "../../core/feature";
import { go, href } from "../../core/router";
import { statusMark, toneOf } from "../../core/status";
import { data, lastLine, listOf, partKey, partTitle, subscribe, taskOf, titleOf, touchedAt, type Conversation } from "../../core/store";
import { FINAL, type Task } from "../../../src/types";
import {mountObjectives} from './objectives';
import { savedWorkflows } from './workflows';
import { taskTemplates } from './templates';
import { openCreate } from "./create";
import { detail } from "./detail";
import { partsOf, ticks } from "./team";
import { gauge, scales, tightest } from "./usage";

const GROUPS: [string, () => string, (c: Conversation) => boolean][] = [
  ["ask", () => tr("等你处理", "Waiting for you"), (c) => partsAsk(c)],
  ["open", () => tr("进行中", "In progress"), (c) => !partsAsk(c) && !FINAL.includes(taskOf(c)!.status)],
  ["closed", () => tr("已结束", "Closed"), (c) => !partsAsk(c) && FINAL.includes(taskOf(c)!.status)],
];
/** A Task waits for the person when it, or any part of it, is in their queue. */
const partsAsk = (c: Conversation) => data.decisions.some((item) => item.rootId === c.executionId) || [taskOf(c)!, ...partsOf(c.executionId!)].some((task) => toneOf(task.status) === "ask");

/** Who is doing what, one compact step chip per part. Only the home has room for it. */
const strip = (parts: Task[]) => h("span", "strip", ...parts.map((part) => h("span", toneOf(part.status), h("code", "", partKey(part.planKey!)), h("span", "", partTitle(part)))));

type GroupFilter = "all" | "ask" | "open" | "closed";

/** The ledger is the Task home; the rail shows the same rows without the table's extra columns. */
function mountLedger(host: HTMLElement, getFilter?: () => GroupFilter): View {
  const list = h("ul", "ledger");
  host.append(list);
  const draw = () => {
    const all = listOf("task");
    const filter = getFilter?.() ?? "all";
    const entries: Entry[] = [];
    for (const [key, label, fits] of GROUPS) {
      if (filter !== "all" && filter !== key) continue;
      const rows = all.filter(fits);
      if (!rows.length) continue;
      entries.push({
        key: `g-${key}`,
        sig: `${key}${label()}${rows.length}`,
        make: () => h("li", `ledger-group tone-${key}`, h("span", "group-label", h("i", "group-dot"), label()), h("b", "", String(rows.length))),
      });
      for (const c of rows) {
        const task = taskOf(c)!;
        const parts = partsOf(task.id);
        const title = titleOf(c.id);
        const last = lastLine(c.id)?.text ?? "";
        // shortcut: counts finished runs only, while a Task's own page adds the ones still going; use one
        // number for both once the task list carries it.
        const used = tightest(scales(task.used, task.budget));
        const current = data.open === c.id || location.hash.startsWith(href("task", c.id));
        const at = when(touchedAt(c.id));
        entries.push({
          key: c.id,
          sig: [title, last, task.status, parts.map((part) => part.status).join(), used.text, at, current, data.unread.has(c.id)].join("|"),
          make: () => {
            const link = h("a", "ledger-row", statusMark(task.status), h("strong", "", title), h("span", "ledger-last", last), parts.length > 0 && ticks(parts), h("span", "ledger-used", used.share ? used.text : "—", !!used.share && !FINAL.includes(task.status) && gauge(used)), h("time", "", at), parts.length > 0 && !FINAL.includes(task.status) && strip(parts));
            link.href = href("task", c.id);
            if (current) link.setAttribute("aria-current", "page");
            if (data.unread.has(c.id)) link.append(h("i", "unread", h("span", "sr", tr("有新消息", "New message"))));
            return h("li", "", link);
          },
        });
      }
    }
    patch(list, entries);
  };
  draw();
  const stop = subscribe(draw);
  window.addEventListener("hashchange", draw);
  return {
    destroy() {
      stop();
      window.removeEventListener("hashchange", draw);
    },
  };
}

function home(host: HTMLElement): View {
  const writes = data.meta?.you.scope !== "notify";
  let filter: GroupFilter = "all";
  const filters = h("div", "task-filters");
  filters.setAttribute("role", "tablist");
  filters.setAttribute("aria-label", tr("按状态筛选任务", "Filter tasks by status"));
  const empty = h(
    'div',
    'task-empty-card',
    h('span', 'task-empty-icon', icon('task')),
    h('strong', '', tr('还没有进行中的任务', 'No tracked tasks yet')),
    h('p', '', tr('选一个研究模板直接开始，或新建自定义任务交给 VicBot 持续推进。', 'Pick a starter below or create a custom task for VicBot to run.')),
    writes && button('primary task-empty-cta', tr('新建研究任务', 'New research task'), () => openCreate(), 'plus'),
  );
  const templates = h('details', 'task-starters', h('summary', '', tr('从模板开始', 'Start from a template')), h('div', 'task-presets', ...taskTemplates().map(p => {
    const b = h('button', 'btn task-preset-card', h('span', 'task-preset-icon', icon(p.icon)), h('span', 'task-preset-title', p.name), h('small', '', p.about));
    b.type = 'button';
    b.onclick = () => openCreate(undefined, p);
    return b;
  })));
  templates.open = !listOf('task').length;

  const ledgerHost = h("section", "task-ledger-section");
  const heads = h("div", "ledger-heads", ...[tr("状态", "Status"), tr("任务", "Task"), tr("进度", "Progress"), tr("用量", "Usage"), tr("更新", "Updated")].map((text) => h("span", "", text)));
  heads.setAttribute("aria-hidden", "true");
  ledgerHost.append(filters, heads);

  const saved = h('section', 'saved-workflows');
  const objectives = h('section', 'objective-list');
  const secondary = h("div", "task-secondary", writes && templates, objectives, saved);

  const body = h(
    'div',
    'task-home',
    h('header', 'bar', mobileWorkspaceButton(), h('h1', '', tr('任务', 'Tasks')), h('div', 'update-slot update-compact'), writes && button('primary', tr('新建任务', 'New task'), () => openCreate(), 'plus'), corner()),
    empty,
    ledgerHost,
    secondary,
  );
  host.append(body);

  const dispose = data.meta?.you.scope === 'full' ? savedWorkflows(saved, w => openCreate(undefined, undefined, w)) : null;
  const stopObjectives = data.meta?.you.scope === 'full' && data.meta.you.device === 'local' ? mountObjectives(objectives) : null;
  let ledger = mountLedger(ledgerHost, () => filter);

  const drawFilters = () => {
    const all = listOf("task");
    const counts: Record<GroupFilter, number> = {
      all: all.length,
      ask: all.filter(GROUPS[0]![2]).length,
      open: all.filter(GROUPS[1]![2]).length,
      closed: all.filter(GROUPS[2]![2]).length,
    };
    if (filter !== "all" && counts[filter] === 0) filter = "all";
    const items: [GroupFilter, string][] = [
      ["all", tr("全部", "All")],
      ["ask", tr("等你处理", "Waiting")],
      ["open", tr("进行中", "In progress")],
      ["closed", tr("已结束", "Closed")],
    ];
    filters.hidden = all.length === 0;
    patch(
      filters,
      items
        .filter(([key]) => key === "all" || counts[key] > 0)
        .map(([key, label]) => ({
          key,
          sig: `${label}|${counts[key]}|${filter === key}`,
          make: () => {
            const btn = h("button", `task-filter${filter === key ? " active" : ""}`, h("span", "", label), h("b", "", String(counts[key])));
            btn.type = "button";
            btn.setAttribute("role", "tab");
            btn.setAttribute("aria-selected", String(filter === key));
            btn.onclick = () => {
              if (filter === key) return;
              filter = key;
              ledger.destroy();
              ledgerHost.querySelector(".ledger")?.remove();
              ledger = mountLedger(ledgerHost, () => filter);
              drawFilters();
            };
            return btn;
          },
        })),
    );
  };

  const draw = () => {
    const some = listOf("task").length > 0;
    empty.hidden = some;
    ledgerHost.hidden = !some;
    heads.hidden = !some;
    drawFilters();
  };
  draw();
  const stop = subscribe(draw);
  return {
    destroy() {
      stop();
      stopObjectives?.();
      dispose?.();
      ledger.destroy();
    },
  };
}

export const task: Page = {
  id: "task",
  world: "task",
  icon: "task",
  title: () => tr("任务", "Task"),
  badge: () => listOf("task").filter((c) => data.unread.has(c.id)).length,
  rail(host) {
    if (data.meta?.you.scope !== "notify") host.append(button("rail-new", tr("新建任务", "New task"), () => openCreate(), "plus"));
    return mountLedger(host);
  },
  mount: (host, path) => (path[0] ? detail(host, path) : home(host)),
};
