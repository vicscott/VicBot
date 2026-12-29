import "./shell.css";
import "./features/index";
import { applyRootAttrs, onUiPrefsChange } from "./i18n";
import { base, hosted, isNative, onSignedOut } from "./core/connection";
import { button, errorText, h, icon, iconButton, patch, svg, toast, tr, type Entry } from "./core/dom";
import { registry, usable, type Page, type View } from "./core/feature";
import { openAt } from "./core/open";
import { href, path, readOldAddress } from "./core/router";
import { changed, conversationOfTask, data, start, subscribe } from "./core/store";
import { enter, isDark, setBrightness, world } from "./core/theme";
import { dialog } from './core/kit';
import { cardNode } from './features/thread/card';
import { askPairing, openConnect } from "./features/connect/index";

const rail = document.querySelector<HTMLElement>(".rail")!;
const stage = document.querySelector<HTMLElement>(".stage")!;
const tabs = document.querySelector<HTMLElement>(".tabs")!;

/** The mark keeps one shape and changes hand: a soft brush in Talk, a drafted angle in Task. */
function mark(): SVGElement {
  const root = svg("svg", { viewBox: "0 0 32 32", class: "mark", "aria-hidden": "true" });
  root.append(svg("path", { d: "M7 8 16 24 25 8" }), svg("path", { class: "drafted", d: "M4 8h6M22 8h6M16 20.5v7M12.5 24h7" }));
  return root;
}

const pages = () => usable(registry.pages);
const count = (page: Page) => page.badge?.() ?? 0;

function navLink(page: Page, current: boolean): HTMLElement {
  const n = count(page);
  const link = h("a", "nav-link", icon(page.icon), h("span", "", page.title()), n > 0 && h("b", "badge", String(n)));
  link.href = href(page.id);
  if (current) link.setAttribute("aria-current", "page");
  return link;
}

// ── frame ────────────────────────────────────────────────────────────────

const brand = h("a", "brand", mark(), h("span", "", "VicBot"));
brand.href = href("talk");
const offered = h("div");
const worlds = h("div", "switch");
const list = h("div", "rail-list");
const tools = h("div", "rail-tools");
const notice = h("div", "notice");
notice.setAttribute("role", "status");
rail.append(h("div", "rail-head", brand, offered), worlds, list, tools);
document.body.append(notice);

let page: Page | null = null;
let view: View | null = null;
let railView: View | null = null;
let railOf: Page | null = null;

function frame(): void {
  const here = page?.id;
  const nav = (item: Page): Entry => ({ key: item.id, sig: `${item.title()}${count(item)}${item.id === here}`, make: () => navLink(item, item.id === here) });
  patch(offered, usable(registry.tools).map((tool) => ({ key: tool.id, sig: tool.title(), make: () => iconButton(tool.icon, tool.title(), () => tool.open()) })));
  patch(worlds, pages().filter((item) => item.world).map(nav));
  patch(tools, [
    ...pages().filter((item) => !item.world).map(nav),
    { key: "light", sig: `${isDark()}${tr("zh", "en")}`, make: () => button("", isDark() ? tr("日间", "Day") : tr("夜间", "Night"), () => setBrightness(isDark() ? "light" : "dark"), isDark() ? "sun" : "moon") },
  ]);
  patch(tabs, pages().filter((item) => !item.corner).map(nav));
  patch(notice, [
    ...(data.online || data.signedOut ? [] : [{ key: "offline", sig: tr("zh", "en"), make: () => h("p", "", h("i", "ember"), tr("连不上 VicBot，正在重试", "Can't reach VicBot, retrying"), button("small", tr("现在重试", "Retry now"), () => void start(), "retry"), !data.ready && (base !== "" || isNative) && button("small", tr("换一台主机", "Another host"), () => openConnect())) }]),
    ...registry.services.flatMap((service) => service.notices?.() ?? []),
  ]);
}

function show(): void {
  if (!data.ready) return;
  const parts = path();
  if (parts[0] === "settings" && (parts[1] === "update" || parts[1] === "connection")) {
    parts[1] = parts[1] === "update" ? "system" : "devices";
    history.replaceState(null, "", href(...parts));
  }
  if (parts[0] === "settings" && registry.homePanels.some((panel) => panel.id === parts[1])) {
    parts.splice(0, 1, "talk", "schedule");
    history.replaceState(null, "", href(...parts));
  }
  // An address that knows the conversation but not where it lives now.
  if (parts[0] === "open")
    return void openAt(conversationOfTask(parts[1] ?? ""), Number(parts[2]) || null).catch((err) => {
      toast(errorText(err));
      location.replace(href("talk"));
    });
  const next = pages().find((item) => item.id === parts[0]) ?? pages()[0]!;
  const rest = next.id === parts[0] ? parts.slice(1) : [];
  // What someone was on may be gone after this; then they go on from the top of the new page.
  const inside = stage.contains(document.activeElement);
  const land = () => {
    if (inside && !stage.contains(document.activeElement)) stage.focus({ preventScroll: true });
  };
  if (next === page && view?.go?.(rest)) {
    land();
    return frame();
  }
  enter(next.world ?? world(), () => {
    view?.destroy();
    stage.replaceChildren();
    page = next;
    const homeOverlay = next.id === "talk" && rest[0] === "schedule";
    document.documentElement.dataset.deep = rest.length && !homeOverlay ? "1" : "";
    // The rail belongs to the world, so moving inside one keeps its scroll position.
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
  });
}

// ── start ────────────────────────────────────────────────────────────────

const { pairCode, to } = readOldAddress(location.search, location.hash);
if (to) history.replaceState(null, "", location.pathname + to);

applyRootAttrs();
onSignedOut(() => {
  data.signedOut = true;
  changed();
});
onUiPrefsChange(() => {
  // Every word on the page changes, so rebuild it rather than chase each one.
  railView?.destroy();
  railOf = null;
  view?.destroy();
  view = null;
  page = null;
  show();
});
const shownHandoffs = new Set<string>();
let handoffPrompt: {id:string;node:HTMLDialogElement}|undefined;
function showBrowserHandoff() {
  const eligible = !data.signedOut && data.meta && data.meta.you.scope !== 'notify';
  if (handoffPrompt && (!eligible || data.cards.get(handoffPrompt.id)?.status !== 'open')) handoffPrompt.node.close();
  if (!eligible || document.hidden || handoffPrompt || document.querySelector('dialog[open]')) return;
  const card = [...data.cards.values()].find(c=>c.status==='open' && c.data?.browserHandoff && !shownHandoffs.has(c.id));
  if(!card) return;
  shownHandoffs.add(card.id);
  const node=dialog(tr('浏览器需要你确认','Browser confirmation needed'), h('p','',`#${card.taskId}`),cardNode(card));
  handoffPrompt={id:card.id,node};
  node.addEventListener('close',()=>{handoffPrompt=undefined;showBrowserHandoff();},{once:true});
}
document.addEventListener('visibilitychange',showBrowserHandoff);
document.addEventListener('close',showBrowserHandoff,true);
subscribe(() => {
  showBrowserHandoff();
  if (data.signedOut) askPairing(pairCode);
  if (!page) show();
  frame();
});
window.addEventListener("hashchange", show);
// The keyboard shrinks the visible area, and iOS reports it only here.
visualViewport?.addEventListener("resize", () => document.documentElement.style.setProperty("--height", `${visualViewport!.height}px`));
enter(path()[0] === "task" ? "task" : "talk", () => {});
for (const service of registry.services) service.start?.();
frame();
void start();
// Opens without a connection too. A phone app and an embedded page already carry their own copy.
if (!isNative && !hosted && isSecureContext) void navigator.serviceWorker?.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch((err) => console.warn("service worker registration failed", err));
