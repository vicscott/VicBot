import { uuid } from '../../core/uuid';
import "./talk.css";
import { corner } from "../../core/corner";
import { mobileWorkspaceButton } from '../connect/workspaces';
import { button, h, iconButton, moreButton, patch, svg, tr } from "../../core/dom";
import { registry, type Page, type View } from "../../core/feature";
import { go, href } from "../../core/router";
import { sending, waiting } from "../../core/send";
import { api } from '../../core/connection';
import { dialog, form } from '../../core/kit';
import { addConversation, changed, data, listOf, subscribe, taskOf, titleOf, type Conversation } from "../../core/store";
import { toneOf } from "../../core/status";
import { FINAL } from "../../../src/types";
import { openCreate } from "../task/create";
import { mountComposer } from "../thread/composer";
import { mountThread, waitingNode } from "../thread/index";
import { mountTalkList } from "./list";
import { exploreReports } from './ideas';
import { sparks } from './sparks';
import { isDevMode } from '../../i18n';
import { schedules } from "./schedule";
import { mountScheduleHome } from "./schedule-home";

function deskHeading(): [string, string] {
  return [
    tr("开始一段研究", "Start a research thread"),
    tr("提出问题、贴入论文或链接，需要时再拆成多步任务", "Ask a question, paste a paper or link, or turn it into a tracked task"),
  ];
}

function newProjectTalk(opened:(id:string)=>void) {
  const title=tr('在项目中对话','Start a project talk');
  const choices=h('datalist');
  choices.id='projects-'+uuid();
  const names=new Set([...data.conversations.values()].map(c=>c.project).filter((p):p is string=>!!p));
  for(const project of names)choices.append(new Option(project,project));
  let pending:{id:string,project:string}|undefined;
  const fields=form([{name:'project',label:tr('项目名称','Project name'),maxLength:80,autocomplete:'off',
    placeholder:tr('输入新名称或选择已有项目','Enter a new name or pick an existing project'),
    hint:tr('同名项目的对话可以互相引用。要分开资料，请使用不同的项目名称。','Talks with the same project name can refer to each other. Use distinct names to keep the materials separate.')}],
    tr('新建对话','Start talk'),async values=>{
      const project=values.project!;
      if(!project || /\s{2}|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(project) || project.toLowerCase()==='general')
        throw Error(tr('请输入有效的项目名称，避免连续空格和保留名称 General。','Enter a project name without repeated spaces. General is reserved.'));
      if(pending?.project!==project)pending={id:uuid(),project};
      const {conversation}=await api<{conversation:Conversation}>('/v1/events',{body:{type:'talk.create',...pending}});
      if(conversation.project!==project || conversation.kind!=='standalone')throw Error(tr('项目未绑定，未发送消息。','The project was not attached. No message was sent.'));
      addConversation(conversation);changed();
      if(sheet.open){sheet.close();opened(conversation.id);}
    });
  const input=fields.querySelector('input')!;
  input.setAttribute('list',choices.id);
  const sheet=dialog(title,fields,choices);
  input.focus();
}

function home(host: HTMLElement, panel?: string): View {
  let here = true;
  const opened = (id: string) => here && go("talk", id);
  const [title, subtitle] = deskHeading();
  const outbox = h("ul", "thread home-outbox");
  const dock = h("div", "dock");
  const recent = h("section", "home-recent");
  recent.setAttribute("aria-label", tr("最近的对话", "Recent talks"));
  const tools = h("nav", "schedule-tools");

  const prism = h(
    "div",
    "focus-prism",
    h(
      "div",
      "prism-stack",
      h("span", "prism-plane p1"),
      h("span", "prism-plane p2", h("i", "prism-line l1"), h("i", "prism-line l2")),
      h("span", "prism-plane p3", h("i", "prism-pin")),
    ),
    h("span", "prism-shadow"),
  );
  prism.setAttribute("aria-hidden", "true");

  const brandMark = svg("svg", { viewBox: "0 0 32 32", class: "mobile-brand-mark", "aria-hidden": "true" });
  brandMark.append(svg("path", { d: "M7 8 16 24 25 8" }));
  const statusDot = h("i", "mobile-status-dot");
  const statusLabel = h("span", "mobile-status-label", "VicBot");
  const statusPill = h("button", "mobile-status-pill", brandMark, statusLabel, statusDot);
  statusPill.type = "button";
  statusPill.setAttribute("aria-label", tr("查看运行状态与待处理任务", "View live status and tasks"));
  const workspace = document.querySelector<HTMLButtonElement>('.workspace-trigger');
  if (workspace) {
    statusLabel.classList.add('mobile-workspace-name');
    statusPill.ariaLabel = tr('切换工作区','Switch workspace');
  }
  statusPill.onclick = (e) => {
    e.stopPropagation();
    window.dispatchEvent(new Event(workspace ? 'vicbot:workspaces' : 'vicbot:status-open'));
  };

  const mobileBar = h("header", "mobile-home-bar", statusPill, h('div', 'update-slot'), h("div", "mobile-home-actions", tools, corner()));
  const scheduleSlot = h("div", "home-schedule-slot");
  const recentHead = h("div", "home-recent-head", h("h2", "", tr("最近对话", "Recent talks")));
  recent.append(recentHead);

  const focusScroll = h(
    "div",
    "focus-scroll",
    h("header", "home-head", prism, h("h1", "", title), h("p", "", subtitle)),
    outbox,
    dock,
    scheduleSlot,
    recent,
  );
  const focusPane = h("section", "focus-pane", mobileBar, focusScroll);
  const studio = h("div", "talk-home focus-studio", focusPane);
  host.append(studio);

  const composer = mountComposer(dock, null, tr("输入问题、论文 DOI 或链接", "Ask, paste a DOI or link"), opened);
  const extras = h("div", "home-extras");
  if (data.meta?.you.scope !== "notify") extras.append(sparks(composer));
  if (data.meta?.you.scope === "full") {
    extras.append(
      h(
        "div",
        "talk-shortcuts",
        button("small", tr("项目对话", "Project talk"), () => newProjectTalk(opened), "plus"),
        button("small", tr("研究灵感", "Explore research"), () => exploreReports(composer), "search"),
      ),
    );
  }
  if (extras.childElementCount) dock.append(extras);
  const scheduleHome = mountScheduleHome(scheduleSlot);
  const list = mountTalkList(recent);

  const draw = () => {
    patch(outbox, waiting(null).map((item) => ({ key: item.id, sig: `${item.state}${sending(item)}`, make: () => waitingNode(item, composer, opened) })));
    const hasRecent = listOf("talk").length > 0;
    recent.hidden = !hasRecent;
    studio.classList.toggle("has-recent", hasRecent);

    const tasks = listOf("task");
    const waitingCount = Math.max(
      data.decisions.filter(item => item.source !== 'update').length,
      tasks.filter((c) => {
        const t = taskOf(c);
        return t && toneOf(t.status) === "ask";
      }).length,
    );
    const activeCount = tasks.filter((c) => {
      const t = taskOf(c);
      return t && !FINAL.includes(t.status);
    }).length;
    statusDot.className = "mobile-status-dot";
    if (!data.online && !data.signedOut) {
      statusDot.classList.add("bad");
      statusLabel.textContent = tr("重连中…", "Offline");
    } else if (waitingCount > 0) {
      statusDot.classList.add("warn");
      statusLabel.textContent = tr(`VicBot · ${waitingCount} 项待处理`, `VicBot · ${waitingCount} waiting`);
    } else if (activeCount > 0) {
      statusDot.classList.add("run");
      statusLabel.textContent = tr(`VicBot · ${activeCount} 项研究中`, `VicBot · ${activeCount} active`);
    } else {
      statusDot.classList.add("ok");
      statusLabel.textContent = "VicBot";
    }
    if (workspace) statusLabel.textContent = workspace.dataset.compactTitle || workspace.textContent;
  };
  draw();
  if (!matchMedia("(pointer: coarse)").matches) composer.focus();
  const schedule = schedules(tools, panel, () => scheduleHome.reload());
  const stop = subscribe(draw);
  return {
    go: schedule.go,
    destroy() {
      here = false;
      schedule.destroy();
      scheduleHome.destroy();
      stop();
      list.destroy();
      composer.destroy();
    },
  };
}

function conversation(host: HTMLElement, id: string, panelId: string | undefined): View {
  const title = h("h1", "");
  const tools = h("div", "bar-tools");
  const back = iconButton("back", tr("返回对话列表", "Back to talks"), () => go("talk"));
  back.classList.add("back");
  const scroll = h("div");
  const dock = h("div", "dock");
  const drawer = h("aside", "drawer");
  drawer.hidden = true;
  host.append(h("div", "talk-view", h("header", "bar", back, mobileWorkspaceButton(), title, h('div', 'update-slot update-compact'), tools), scroll, dock, drawer));
  const loose = id === "loose";
  // Loose messages belong to no conversation, so there is nothing to continue in.
  const composer = loose ? null : mountComposer(dock, id, tr("继续说", "Keep going"));
  if(composer && data.meta?.you.scope!=='notify') dock.prepend(h('details','spark-drawer',h('summary','',tr('一起想想','Explore this idea')),sparks(composer,true)));
  const thread = mountThread(scroll, loose ? "" : id, composer);
  if (composer && !matchMedia("(pointer: coarse)").matches) composer.focus();

  let panel: View | null = null;
  let shown: string | undefined;
  const show = (next: string | undefined) => {
    if (next === shown) return;
    panel?.destroy();
    panel = null;
    drawer.replaceChildren();
    shown = next;
    const entry = registry.panels.find((item) => item.id === next && item.worlds.includes("talk"));
    const c = data.conversations.get(id);
    drawer.hidden = !entry || !c;
    if (!entry || !c) return;
    const body = h("div", "drawer-body");
    drawer.append(h("header", "bar", h("h2", "", entry.title()), iconButton("close", tr("收起", "Close"), () => go("talk", id))), body);
    panel = entry.mount(body, { conversation: c, branch: () => null, openBranch() {}, onBranch() {}, openPanel: (next) => go("talk", id, next) });
  };

  const draw = () => {
    const c = data.conversations.get(id);
    const name=titleOf(loose ? '' : id);
    title.textContent=c?.project ? `${c.project} · ${name}` : name;
    title.title=title.textContent;
    // VicBot found that these words belong to an earlier talk and took them there. Follow, unless more are being written.
    const moved = c && taskOf(c)?.meta.mergedInto;
    if (moved && composer?.empty()) return location.replace(href("open", moved));
    const panels = registry.panels.filter((item) => (item.id!=='record'||isDevMode()) && c?.executionId && item.worlds.includes("talk") && (!item.when || (data.meta && item.when(data.meta))));
    // Only a Talk that is not yet a Task can become one, and only a writing device may do it.
    const converts = c?.kind === "standalone" && data.meta?.you.scope !== "notify";
    const actions = () => panels.map((item) => button('', item.title(), () => go('talk', id, item.id), item.icon));
    patch(tools, [
      ...(converts ? [{key:'convert',sig:id,make:()=>button('small convert',tr('转为任务','Make a task'),()=>openCreate(id),'convert')}] : []),
      ...(panels.length ? [{ key: 'more', sig: panels.map(item=>item.id).join(), make: () => moreButton(tr('更多', 'More'), actions()) }] : []),
    ]);
  };
  show(panelId);
  draw();
  const stop = subscribe(draw);
  return {
    go(path) {
      if (path[0] !== id) return false;
      show(path[1]);
      draw();
      return true;
    },
    destroy() {
      stop();
      panel?.destroy();
      thread.destroy();
      composer?.destroy();
    },
  };
}

export const talk: Page = {
  id: "talk",
  world: "talk",
  icon: "talk",
  title: () => tr("对话", "Talk"),
  badge: () => listOf("talk").filter((c) => data.unread.has(c.id)).length,
  rail(host) {
    host.append(button("rail-new", tr("新的对话", "New talk"), () => go("talk"), "plus"));
    return mountTalkList(host);
  },
  mount: (host, [id, panel]) => (!id || id === "schedule" ? home(host, panel) : conversation(host, id, panel)),
};
