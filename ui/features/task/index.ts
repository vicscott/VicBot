import "./task.css";
import { corner } from "../../core/corner";
import { button, h, patch, tr, when, type Entry } from "../../core/dom";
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

/** Who is doing what, one cell per part. Only the home has room for it. */
const strip = (parts: Task[]) => h("span", "strip", ...parts.map((part) => h("span", toneOf(part.status), h("code", "", partKey(part.planKey!)), h("span", "", partTitle(part)))));

/** The ledger is the Task home; the rail shows the same rows without the table's extra columns. */
function mountLedger(host: HTMLElement): View {
  const list = h("ul", "ledger");
  host.append(list);
  const draw = () => {
    const all = listOf("task");
    const entries: Entry[] = [];
    for (const [key, label, fits] of GROUPS) {
      const rows = all.filter(fits);
      if (!rows.length) continue;
      entries.push({ key: `g-${key}`, sig: `${label()}${rows.length}`, make: () => h("li", "ledger-group", h("span", "", label()), h("b", "", String(rows.length))) });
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
  const empty = h('p','hint',tr('任务开始后，可以在这里查看进度和交付结果。','Track progress and review deliverables here once you start.'));
  const templates=h('details','task-starters',h('summary','',tr('从模板开始','Start from a template')),h('div','task-presets',...taskTemplates().map(p=>{
    const b=button('',p.name,()=>openCreate(undefined,p));b.append(h('small','',p.about));return b;
  })));
  templates.open=!listOf('task').length;
  const body = h('div','task-home',h('header','bar',h('h1','',tr('任务','Tasks')),writes&&button('primary',tr('新建任务','New task'),()=>openCreate(),'plus'),corner()),writes&&templates,empty);
  // The names of the columns are for the eye; every row says what its numbers are.
  const heads = h("div", "ledger-heads", ...[tr("状态", "Status"), tr("任务", "Task"), tr("进度", "Progress"), tr("用量", "Usage"), tr("更新", "Updated")].map((text) => h("span", "", text)));
  heads.setAttribute("aria-hidden", "true");
  body.append(heads);
  host.append(body);
  const saved=h('section','saved-workflows');
  const dispose=data.meta?.you.scope==='full'?savedWorkflows(saved,w=>openCreate(undefined,undefined,w)):null;
  const objectives=h('section','objective-list');
  const stopObjectives=data.meta?.you.scope==='full' && data.meta.you.device==='local' ? mountObjectives(objectives):null;
  templates.after(objectives,saved);
  const ledger = mountLedger(body);
  const draw = () => {
    const some = listOf("task").length > 0;
    empty.hidden = some;
    heads.hidden = !some;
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
