import { mounted } from './core/startup';
import "./shell.css";
import "./features/index";
import { applyRootAttrs, onUiPrefsChange } from "./i18n";
import { hosted, isNative, onSignedOut, workspaceQuery } from "./core/connection";
import { applyDesktopAttrs, desktopBridge } from "./core/desktop";
import { workspaceButton } from './features/connect/workspaces';
import { button, errorText, h, icon, iconButton, patch, svg, toast, tr, type Entry } from "./core/dom";
import { registry, usable, type Page, type View } from "./core/feature";
import { openAt } from "./core/open";
import { go, href, path, readOldAddress } from "./core/router";
import { statusMark, toneOf } from "./core/status";
import { changed, conversationOfTask, data, lastLine, listOf, start, subscribe, taskOf, titleOf } from "./core/store";
import { enter, isDark, setBrightness, world } from "./core/theme";
import { dialog } from "./core/kit";
import { cardNode } from "./features/thread/card";
import { askPairing, openConnect } from "./features/connect/index";
import { FINAL } from "../src/types";
import { partsOf } from "./features/task/team";

const rail = document.querySelector<HTMLElement>(".rail")!;
const stage = document.querySelector<HTMLElement>(".stage")!;
const tabs = document.querySelector<HTMLElement>(".tabs")!;

/** Clean geometric V mark inside the Deep Sea Teal studio badge. */
function mark(): SVGElement {
  const root = svg("svg", { viewBox: "0 0 32 32", class: "mark", "aria-hidden": "true" });
  root.append(svg("path", { d: "M7 8 16 24 25 8" }), svg("path", { class: "drafted", d: "M4 8h6M22 8h6M16 20.5v7M12.5 24h7" }));
  return root;
}

const pages = () => usable(registry.pages);
const count = (page: Page) => page.badge?.() ?? 0;

function navLink(page: Page, current: boolean, compact = false): HTMLElement {
  const n = count(page);
  const link = h(
    "a",
    compact ? "nav-link rail-nav-item" : "nav-link",
    icon(page.icon),
    h("span", "nav-label", page.title()),
    n > 0 && h("b", "badge", String(n)),
  );
  link.href = href(page.id);
  link.title = page.title();
  link.setAttribute("aria-label", page.title());
  if (current) link.setAttribute("aria-current", "page");
  return link;
}

// ── frame (Direction 03 · Atmospheric Focus Studio Workbench Sidebar) ──

const RAIL_STORAGE = "vicbot.railCollapsed";
let railCollapsed = false;
try {
  railCollapsed = localStorage.getItem(RAIL_STORAGE) === "1";
} catch {}

function setRailCollapsed(next: boolean): void {
  railCollapsed = next;
  document.documentElement.dataset.rail = next ? "collapsed" : "expanded";
  collapseBtn.setAttribute("aria-expanded", String(!next));
  collapseBtn.title = next ? tr("展开侧栏 (⌘\\)", "Expand sidebar (⌘\\)") : tr("收起侧栏 (⌘\\)", "Collapse sidebar (⌘\\)");
  collapseBtn.setAttribute("aria-label", collapseBtn.title);
  try {
    localStorage.setItem(RAIL_STORAGE, next ? "1" : "0");
  } catch {}
}

const brand = h("a", "brand", mark(), h("span", "brand-name", "VicBot"));
brand.href = href("talk");
brand.title = "VicBot";
brand.setAttribute("aria-label", "VicBot");

const collapseBtn = iconButton("record", tr("收起侧栏", "Toggle sidebar"), () => setRailCollapsed(!railCollapsed));
collapseBtn.classList.add("rail-toggle");

const worlds = h("div", "rail-group");
const tools = h("div", "rail-tools");
const offered = h("div", "rail-footer-actions");
const themeSlot = h("div", "rail-footer-actions");

const listTitle = h("span", "rail-section-title");
const list = h("div", "rail-list");
const listSection = h("section", "rail-section", h("header", "rail-section-head", listTitle), list);

const wsSlot = !hosted ? workspaceButton(openConnect) : null;
const desktop = desktopBridge();
const openBrowserBtn = desktop
  ? iconButton("globe", tr("在浏览器中打开", "Open in browser"), () => void desktop.openInBrowser())
  : null;
if (openBrowserBtn) openBrowserBtn.classList.add("rail-dot");

const railFooter = h(
  "div",
  "rail-footer",
  wsSlot,
  h("div", "rail-footer-bar", offered, themeSlot, openBrowserBtn),
);

rail.append(
  h("div", "rail-head", brand, collapseBtn),
  h("div", "rail-nav", worlds, tools),
  listSection,
  railFooter,
);

setRailCollapsed(railCollapsed);
applyDesktopAttrs();

// ── Top-Center Dynamic Status Island ────────────────────────────────────

let islandOpen = false;
const islandDot = h("i", "island-pulse");
const islandSummary = h("span", "island-text");
const islandMeta = h("span", "island-meta");
const islandTrigger = h(
  "button",
  "island",
  islandDot,
  islandSummary,
  h("span", "island-sep"),
  islandMeta,
);
islandTrigger.type = "button";
islandTrigger.setAttribute("aria-expanded", "false");

const islandBody = h("div", "island-drawer-body");
const islandDrawer = h("div", "island-drawer", islandBody);
islandDrawer.hidden = true;
const islandScrim = h("div", "island-scrim");
islandScrim.hidden = true;

const updateSlot = h("div", "update-slot");
const islandWrap = h("div", "island-wrap", h("div", "workspace-bar", islandTrigger, updateSlot), islandDrawer);

function setIsland(open: boolean): void {
  islandOpen = open;
  islandDrawer.hidden = !open;
  islandScrim.hidden = !open;
  islandWrap.classList.toggle("open", open);
  islandTrigger.setAttribute("aria-expanded", String(open));
  islandTrigger.classList.toggle("open", open);
}
islandTrigger.addEventListener("click", (e) => {
  e.stopPropagation();
  setIsland(!islandOpen);
  if (islandOpen) drawIslandDrawer();
});
islandScrim.addEventListener("click", () => setIsland(false));
window.addEventListener("vicbot:status-open", () => {
  setIsland(!islandOpen);
  if (islandOpen) drawIslandDrawer();
});
document.addEventListener("click", (e) => {
  if (islandOpen && !islandWrap.contains(e.target as Node)) setIsland(false);
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && islandOpen) setIsland(false);
  if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
    e.preventDefault();
    setRailCollapsed(!railCollapsed);
  }
});

const notice = h("div", "notice");
notice.setAttribute("role", "status");
document.body.append(islandScrim, islandWrap, notice);

let page: Page | null = null;
let view: View | null = null;
let railView: View | null = null;
let railOf: Page | null = null;

function summarizeStatus() {
  const tasks = listOf("task");
  const waitingTasks = tasks.filter((c) => {
    const t = taskOf(c);
    if (!t) return false;
    return data.decisions.some((d) => d.rootId === c.executionId) || [t, ...partsOf(t.id)].some((item) => toneOf(item.status) === "ask");
  });
  const activeTasks = tasks.filter((c) => {
    const t = taskOf(c);
    return t && !FINAL.includes(t.status) && !waitingTasks.includes(c);
  });
  return { tasks, waitingTasks, activeTasks };
}

function drawIslandDrawer(): void {
  const { waitingTasks, activeTasks } = summarizeStatus();
  const items = [...waitingTasks, ...activeTasks].slice(0, 4);
  const rows: HTMLElement[] = [];
  if (!items.length) {
    rows.push(h("p", "island-empty", tr("当前没有等待拍板或运行中的研究任务。", "No pending decisions or running tasks right now.")));
  } else {
    for (const c of items) {
      const t = taskOf(c)!;
      const parts = partsOf(t.id);
      const doneCount = parts.filter((p) => p.status === "done").length;
      const row = h(
        "a",
        "island-item",
        h("div", "island-item-top", statusMark(t.status), parts.length > 0 && h("span", "island-item-parts", `${doneCount}/${parts.length}`)),
        h("strong", "", titleOf(c.id)),
        lastLine(c.id)?.text && h("span", "island-item-sub", lastLine(c.id)!.text),
      );
      row.href = href("task", c.id);
      row.addEventListener("click", () => setIsland(false));
      rows.push(row);
    }
  }
  const actions = h(
    "div",
    "island-actions",
    button("small primary", tr("打开任务工作台", "Open tasks"), () => {
      setIsland(false);
      go("task");
    }),
    data.meta?.capabilities.decisions === true &&
      button("small", tr(`待处理 (${data.decisions.length})`, `Waiting (${data.decisions.length})`), () => {
        setIsland(false);
        go("inbox");
      }),
  );
  islandBody.replaceChildren(...rows, actions);
}

function drawIsland(): void {
  const { tasks, waitingTasks, activeTasks } = summarizeStatus();
  const decisions = data.decisions.filter(item => item.source !== 'update');
  const waitCount = Math.max(waitingTasks.length, decisions.length);
  const activeCount = waitingTasks.length + activeTasks.length;

  islandDot.className = "island-pulse";
  if (data.signedOut) {
    islandDot.classList.add('warn');
    islandSummary.textContent = tr('等待设备配对', 'Pairing required');
    islandMeta.textContent = '';
  } else if (!data.online) {
    islandDot.classList.add("bad");
    islandSummary.textContent = tr("连接中断，正在重连…", "Reconnecting to host…");
    islandMeta.textContent = tr("离线", "Offline");
  } else if (!data.ready || !view) {
    islandDot.classList.add('run');
    islandSummary.textContent = tr('正在加载…', 'Loading…');
    islandMeta.textContent = '';
  } else if (waitCount > 0) {
    islandDot.classList.add("warn");
    const headTitle = waitingTasks[0] ? titleOf(waitingTasks[0].id) : decisions[0]?.title ?? "";
    const short = headTitle.length > 18 ? `${headTitle.slice(0, 18)}…` : headTitle;
    islandSummary.textContent = short
      ? tr(`${waitCount} 项待你拍板 · ${short}`, `${waitCount} waiting · ${short}`)
      : tr(`${waitCount} 项待你拍板`, `${waitCount} waiting for you`);
    islandMeta.textContent = tr(`${activeCount || waitCount} 项研究中 ▾`, `${activeCount || waitCount} active ▾`);
  } else if (activeTasks.length > 0) {
    islandDot.classList.add("run");
    const short = titleOf(activeTasks[0]!.id);
    const trimmed = short.length > 20 ? `${short.slice(0, 20)}…` : short;
    islandSummary.textContent = tr(`推进中 · ${trimmed}`, `Running · ${trimmed}`);
    islandMeta.textContent = tr(`${activeTasks.length} 项进行中 ▾`, `${activeTasks.length} running ▾`);
  } else {
    islandDot.classList.add("ok");
    islandSummary.textContent = tr("VicBot · 就绪", "VicBot · Ready");
    islandMeta.textContent = tr(`${tasks.length} 项任务 ▾`, `${tasks.length} tasks ▾`);
  }
  if (islandOpen) drawIslandDrawer();
}

function frame(): void {
  const here = page?.id;
  const railNav = (item: Page): Entry => ({
    key: item.id,
    sig: `${item.title()}${count(item)}${item.id === here}`,
    make: () => navLink(item, item.id === here, true),
  });
  const tabNav = (item: Page): Entry => ({
    key: item.id,
    sig: `${item.title()}${count(item)}${item.id === here}`,
    make: () => navLink(item, item.id === here, false),
  });
  patch(worlds, pages().filter((item) => item.world).map(railNav));
  patch(tools, pages().filter((item) => !item.world && !item.secondary).map(railNav));
  patch(
    offered,
    usable(registry.tools).map((tool) => ({
      key: tool.id,
      sig: tool.title(),
      make: () => {
        const btn = iconButton(tool.icon, tool.title(), () => tool.open());
        btn.classList.add("rail-dot");
        return btn;
      },
    })),
  );
  patch(themeSlot, [
    {
      key: "light",
      sig: `${isDark()}${tr("zh", "en")}`,
      make: () => {
        const btn = iconButton(isDark() ? "sun" : "moon", isDark() ? tr("切换浅色", "Day mode") : tr("切换深色", "Night mode"), () => {
          const next = isDark() ? "light" : "dark";
          setBrightness(next);
          desktopBridge()?.setTitleBarTheme(next === "dark");
        });
        btn.classList.add("rail-dot");
        return btn;
      },
    },
  ]);
  desktopBridge()?.setTitleBarTheme(isDark());
  listTitle.textContent = world() === "task" ? tr("任务", "Tasks") : tr("最近对话", "Recent talks");
  patch(tabs, pages().filter((item) => !item.corner && !item.secondary).map(tabNav));
  const notices = registry.services.flatMap(service => service.notices?.() ?? []);
  const updateEntries = path().join('/') === 'settings/devices' ? [] : notices.filter(item => item.key === 'update');
  const mobileSlot = document.querySelector<HTMLElement>('.mobile-home-bar .update-slot, .update-compact');
  patch(updateSlot, updateEntries);
  if (mobileSlot) patch(mobileSlot, updateEntries);
  patch(notice, [
    ...(data.online || data.signedOut
      ? []
      : [
          {
            key: "offline",
            sig: tr("zh", "en") + data.connectionError,
            make: () =>
              h(
                "p",
                "",
                h("i", "ember"),
                data.connectionError || tr("连不上 VicBot，正在重试", "Can't reach VicBot, retrying"),
                button("small", tr("现在重试", "Retry now"), () => void start(), "retry"),
                !data.ready && !hosted && button('small', tr('切换工作区','Switch workspace'), () => window.dispatchEvent(new Event('vicbot:workspaces'))),
              ),
          },
        ]),
    ...notices.filter(item => item.key !== 'update'),
    ...(!data.ready && !mobileSlot ? updateEntries : []),
  ]);
  drawIsland();
}

function show(): void {
  if (!data.ready) return;
  const parts = path();
  if (parts[0] === "settings" && (parts[1] === "update" || parts[1] === "connection" || parts[1] === "models")) {
    parts[1] = parts[1] === "update" ? "system" : parts[1] === "connection" ? "devices" : "engines";
    history.replaceState(null, "", href(...parts));
  }
  if (parts[0] === "settings" && registry.homePanels.some((panel) => panel.id === parts[1])) {
    parts.splice(0, 1, "talk", "schedule");
    history.replaceState(null, "", href(...parts));
  }
  if (parts[0] === "open")
    return void openAt(conversationOfTask(parts[1] ?? ""), Number(parts[2]) || null).catch((err) => {
      toast(errorText(err));
      location.replace(href("talk"));
    });
  const next = pages().find((item) => item.id === parts[0]) ?? pages()[0]!;
  const rest = next.id === parts[0] ? parts.slice(1) : [];
  const inside = stage.contains(document.activeElement);
  const land = () => {
    if (inside && !stage.contains(document.activeElement)) stage.focus({ preventScroll: true });
  };
  const isFocusHome = next.id === "talk" && (!rest.length || rest[0] === "schedule");
  document.documentElement.dataset.focusHome = isFocusHome ? "1" : "";
  document.documentElement.dataset.page = next.id;
  if (next === page && view?.go?.(rest)) {
    land();
    return frame();
  }
  enter(next.world ?? world(), () => {
    view?.destroy();
    stage.replaceChildren();
    page = next;
    const homeOverlay = next.id === "talk" && rest[0] === "schedule";
    document.documentElement.dataset.deep = (rest.length && !homeOverlay) || next.id === "settings" ? "1" : "";
    const owner = next.rail ? next : (railOf ?? pages().find((item) => item.world === world()));
    if (owner?.rail && owner !== railOf) {
      railView?.destroy();
      list.replaceChildren();
      railView = owner.rail(list);
      railOf = owner;
    }
    view = next.mount(stage, rest);
    document.title = `${next.title()} · VicBot`;
    stage.ariaLabel = next.title();
    frame();
    land();
    mounted();
  });
}

// ── start ────────────────────────────────────────────────────────────────

const { pairCode, to } = readOldAddress(location.search, location.hash);
const incomingRelay = isNative && location.pathname === "/relay/" && pairCode ? location.href : "";
if (to) history.replaceState(null, "", location.pathname + workspaceQuery + to);

applyRootAttrs();
onSignedOut(() => {
  data.signedOut = true;
  changed();
});
onUiPrefsChange(() => {
  railView?.destroy();
  railOf = null;
  view?.destroy();
  view = null;
  page = null;
  show();
});
const shownHandoffs = new Set<string>();
let handoffPrompt: { id: string; node: HTMLDialogElement } | undefined;
function showBrowserHandoff() {
  const eligible = !data.signedOut && data.meta && data.meta.you.scope !== "notify";
  if (handoffPrompt && (!eligible || data.cards.get(handoffPrompt.id)?.status !== "open")) handoffPrompt.node.close();
  if (!eligible || document.hidden || handoffPrompt || document.querySelector("dialog[open]")) return;
  const card = [...data.cards.values()].find((c) => c.status === "open" && (c.data?.browserHandoff || (c.data?.disclosure && data.meta?.you.scope==='full')) && !shownHandoffs.has(c.id));
  if (!card) return;
  shownHandoffs.add(card.id);
  const node = dialog(card.data?.disclosure ? tr('核对外发内容','Review outgoing request') : tr("浏览器需要你确认", "Browser confirmation needed"), h("p", "", `#${card.taskId}`), cardNode(card));
  handoffPrompt = { id: card.id, node };
  node.addEventListener(
    "close",
    () => {
      handoffPrompt = undefined;
      showBrowserHandoff();
    },
    { once: true },
  );
}
document.addEventListener("visibilitychange", showBrowserHandoff);
document.addEventListener("close", showBrowserHandoff, true);
subscribe(() => {
  showBrowserHandoff();
  if (data.signedOut) askPairing(pairCode);
  if (!page) show();
  frame();
});
window.addEventListener("hashchange", show);
visualViewport?.addEventListener("resize", () => document.documentElement.style.setProperty("--height", `${visualViewport!.height}px`));
enter(path()[0] === "task" ? "task" : "talk", () => {});
for (const service of registry.services) service.start?.();
frame();
void start();
if (incomingRelay) openConnect(incomingRelay);
if (!isNative && !hosted && isSecureContext)
  void navigator.serviceWorker?.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch((err) => console.warn("service worker registration failed", err));
