import { getLang } from "../i18n";

export type Kid = Node | string | null | false | undefined;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...some(kids));
  return node;
}

const some = (kids: Kid[]) => kids.filter((kid): kid is Node | string => kid !== null && kid !== undefined && kid !== false);

/** Copy lives where it is shown, so removing a feature removes its words too. */
export const tr = (zh: string, en: string): string => (getLang() === "zh" ? zh : en);

const ICONS = {
  talk: "M20 11.5a7.5 7.5 0 0 1-11 6.6L4.5 19.5l1.4-4.2A7.5 7.5 0 1 1 20 11.5Z",
  task: "M4 5h6v5H4zM14 14h6v5h-6zM7 10v6.5h7",
  inbox: "M4 13.5 6.2 6h11.6L20 13.5V18a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM4 13.5h4.5l1 2h5l1-2H20",
  settings: "M4 7.5h9M17 7.5h3M4 16.5h3M11 16.5h9M15 5.5v4M9 14.5v4",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 3v1.5M12 19.5V21M3 12h1.5M19.5 12H21M5.6 5.6l1.1 1.1M17.3 17.3l1.1 1.1M18.4 5.6l-1.1 1.1M6.7 17.3l-1.1 1.1",
  moon: "M19.5 14.2A8 8 0 0 1 9.8 4.5a8 8 0 1 0 9.7 9.7Z",
  watches: "M3 10a9 9 0 0 1 15-4l2 2m0-5v5h-5M21 14a9 9 0 0 1-15 4l-2-2m0 5v-5h5M12 8v4l3 1.5",
  alarms: "M5 10a7 7 0 0 1 14 0c0 4 2 5 2 7H3c0-2 2-3 2-7ZM10 20a2.4 2.4 0 0 0 4 0M12 2v1",
  plus: "M12 5v14M5 12h14",
  send: "M12 19V5M6 11l6-6 6 6",
  back: "M14.5 5.5 8 12l6.5 6.5",
  close: "M6 6l12 12M18 6 6 18",
  record: "M5 6.5h.01M9 6.5h10M5 12h.01M9 12h10M5 17.5h.01M9 17.5h10",
  convert: "M4 8h11M11.5 4.5 15 8l-3.5 3.5M20 16H9M12.5 12.5 9 16l3.5 3.5",
  copy: "M9 9h10v10H9zM5 15V5h10",
  check: "M5 12.5 10 17.5 19.5 7",
  retry: "M19 12a7 7 0 1 1-2.2-5.1M19 4v4h-4",
  pause: "M9 6v12M15 6v12",
  play: "M8 5.5v13l10-6.5z",
  more: "M6.5 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM13 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM19.5 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z",
  search: "M10.5 5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM14.7 14.7 20 20",
  library: "M5 4.5h4v15H5zM9 4.5h4v15H9zM14.2 5.4l3.8-1 3.2 14.4-3.8 1z",
  file: "M7 3.5h7l4 4V20.5H7zM14 3.5v4h4",
  mic: "M12 4a2.5 2.5 0 0 0-2.5 2.5v5a2.5 2.5 0 0 0 5 0v-5A2.5 2.5 0 0 0 12 4ZM6.5 11.5a5.5 5.5 0 0 0 11 0M12 17v3",
  quote: "M10 7.5H5v5h5zM10 12.5c0 2.5-1.5 4-4 4.5M19 7.5h-5v5h5zM19 12.5c0 2.5-1.5 4-4 4.5",
  download: "M12 4.5v10M7.5 10.5l4.5 4.5 4.5-4.5M5 19.5h14",
  link: "M10 14a3.5 3.5 0 0 0 5 0l3.5-3.5a3.5 3.5 0 0 0-5-5L12 7M14 10a3.5 3.5 0 0 0-5 0l-3.5 3.5a3.5 3.5 0 0 0 5 5L12 17",
  down: "M12 5v14M6 13l6 6 6-6",
  host: "M5 6l7 12 7-12",
  researcher: "M10.5 5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM14.7 14.7 20 20",
  coder: "M8.5 7 4 12l4.5 5M15.5 7l4.5 5-4.5 5",
  operator: "M5 8h14v9H5zM9 17v2.5h6V17M9 11.5h3",
  reviewer: "M12 4l7 3v5c0 4-3 7-7 8-4-1-7-4-7-8V7zM9 12l2.2 2.2L15.2 10",
  chevron: "M9.5 6.5 15 12l-5.5 5.5",
  user: "M12 11.5a3.75 3.75 0 1 0 0-7.5 3.75 3.75 0 0 0 0 7.5ZM5.5 19.5a6.5 6.5 0 0 1 13 0",
  memory: "M12 4.5a6 6 0 0 0-3.9 10.6c.5.4.9 1.1.9 1.9V18h6v-1c0-.8.4-1.5.9-1.9A6 6 0 0 0 12 4.5ZM9.5 21h5",
  cpu: "M7.5 7.5h9v9h-9zM10 4.5v3M14 4.5v3M10 16.5v3M14 16.5v3M4.5 10h3M4.5 14h3M16.5 10h3M16.5 14h3",
  book: "M4.5 6A2.5 2.5 0 0 1 7 3.5h5v16H7A2.5 2.5 0 0 0 4.5 22zM19.5 6A2.5 2.5 0 0 0 17 3.5h-5v16h5a2.5 2.5 0 0 1 2.5 2.5z",
  globe: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM3.8 12h16.4M12 3.5c2.6 2.5 4 5.4 4 8.5s-1.4 6-4 8.5c-2.6-2.5-4-5.4-4-8.5s1.4-6 4-8.5Z",
  plug: "M9 4.5v4.5M15 4.5v4.5M6.5 9h11v2.5a5.5 5.5 0 0 1-11 0zM12 17v3",
  chart: "M5 19.5v-8M10 19.5v-13M15 19.5v-5M20 19.5v-10",
  devices: "M4.5 6.5A1.5 1.5 0 0 1 6 5h8.5A1.5 1.5 0 0 1 16 6.5v11a1.5 1.5 0 0 1-1.5 1.5H6a1.5 1.5 0 0 1-1.5-1.5zM16 10h2a1.5 1.5 0 0 1 1.5 1.5v6A1.5 1.5 0 0 1 18 19h-2",
  shield: "M12 4l7 3v5c0 4-3 7-7 8-4-1-7-4-7-8V7z",
  spark: "M12 4 13.8 9.2 19 11l-5.2 1.8L12 18l-1.8-5.2L5 11l5.2-1.8z",
  scale: "M12 4.5v15M5.5 8h13M7 8 4.5 14h5zM17 8l-2.5 6h5zM9 19.5h6",
  edit: "M4.5 19.5h4.2L19 9.2 14.8 5 4.5 15.3zM13 6.8l4.2 4.2",
  history: "M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 8.5M4.5 4.5v4h4M12 8.5v4l2.8 1.5",
  qr: "M4.5 4.5h5v5h-5zM14.5 4.5h5v5h-5zM4.5 14.5h5v5h-5zM14.5 14.5h2v2h-2zM18.5 14.5h1v5h-5v-1h4zM14.5 18.5h2v1h-2z",
  cloud: "M7 18.5h10.5a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.6 8.5 4 4 0 0 0 7 18.5Z",
  image: "M4.5 6A1.5 1.5 0 0 1 6 4.5h12A1.5 1.5 0 0 1 19.5 6v12a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18zM8.5 9.5a1 1 0 1 0 0-2 1 1 0 0 0 0 2ZM5.5 17l4.2-4.2 3 3 2.5-2.5 3.3 3.7",
} as const;
export type IconName = keyof typeof ICONS;

const SVG = "http://www.w3.org/2000/svg";
export function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

export function icon(name: IconName): SVGElement {
  const root = svg("svg", { viewBox: "0 0 24 24", class: "icon", "aria-hidden": "true" });
  root.append(svg("path", { d: ICONS[name] }));
  return root;
}

export function button(cls: string, label: string, onclick: (event: MouseEvent) => void, glyph?: IconName): HTMLButtonElement {
  const node = h("button", `btn ${cls}`, glyph && icon(glyph), h("span", "", label));
  node.type = "button";
  node.onclick = onclick;
  return node;
}

/** An icon with no visible words still needs a name for assistive technology and a hover hint. */
export function iconButton(glyph: IconName, label: string, onclick: (event: MouseEvent) => void): HTMLButtonElement {
  const node = h("button", "btn icon-only", icon(glyph));
  node.type = "button";
  node.title = label;
  node.setAttribute("aria-label", label);
  node.onclick = onclick;
  return node;
}

/** One button for the actions few people need. The browser closes it on Escape or a press elsewhere. */
export function moreButton(label: string, actions: HTMLButtonElement[], glyph: IconName = "more"): HTMLElement {
  const open = iconButton(glyph, label, () => {});
  const list = h("div", "menu", ...actions);
  list.popover = "auto";
  open.popoverTargetElement = list;
  list.addEventListener("beforetoggle", () => {
    // It unfolds from the button towards the larger part of the page.
    const box = open.getBoundingClientRect();
    const up = box.top > innerHeight / 2;
    const left = box.left < innerWidth / 2;
    list.style.inset = [up ? "auto" : `${box.bottom + 6}px`, left ? "auto" : `${innerWidth - box.right}px`, up ? `${innerHeight - box.top + 6}px` : "auto", left ? `${box.left}px` : "auto"].join(" ");
    list.style.transformOrigin = `${left ? "0" : "100%"} ${up ? "100%" : "0"}`;
  });
  // Closed first, so the focus is back on the button before the action moves it.
  list.addEventListener("click", () => list.hidePopover(), true);
  return h("span", "", open, list);
}

export interface Entry {
  key: string;
  /** What the node shows. An unchanged signature keeps the old node, its focus and its animation. */
  sig: string;
  make: () => HTMLElement;
}

const drawn = new WeakMap<HTMLElement, Map<string, { sig: string; node: HTMLElement }>>();

const STOP = "a[href], button, input, textarea, select";
const stops = (node: HTMLElement) => [node, ...node.querySelectorAll<HTMLElement>(STOP)].filter((item) => item.matches(STOP));
/** Redrawing a control must not drop the person using it back to the top of the page. */
function handFocus(from: HTMLElement, to: HTMLElement): void {
  const at = stops(from).indexOf(document.activeElement as HTMLElement);
  if (at >= 0) stops(to)[at]?.focus({ preventScroll: true });
}

/** Replaces everything inside, and keeps the keyboard at the same stop. */
export function swap(host: HTMLElement, ...kids: Kid[]): void {
  const at = stops(host).indexOf(document.activeElement as HTMLElement);
  host.replaceChildren(...some(kids));
  if (at >= 0) (stops(host)[at] ?? stops(host).at(-1))?.focus({ preventScroll: true });
}

/** Keyed update. `fresh` marks what arrived after everything already drawn, so only news animates. */
export function patch(host: HTMLElement, entries: Entry[]): void {
  const before = drawn.get(host);
  const next = new Map<string, { sig: string; node: HTMLElement }>();
  const known = before?.size ? entries.findLastIndex((entry) => before.has(entry.key)) : Infinity;
  let at: ChildNode | null = host.firstChild;
  for (const [i, entry] of entries.entries()) {
    const old = before?.get(entry.key);
    const same = old?.sig === entry.sig;
    const node = same ? old.node : entry.make();
    if (i > known) node.classList.add("fresh");
    if (node === at) at = at.nextSibling;
    else host.insertBefore(node, at);
    if (old && !same) {
      handFocus(old.node, node);
      if (at === old.node) at = old.node.nextSibling;
      old.node.remove();
    }
    next.set(entry.key, { sig: entry.sig, node });
  }
  for (const [key, { node }] of before ?? []) if (!next.has(key)) node.remove();
  drawn.set(host, next);
}

const pad = (n: number) => String(n).padStart(2, "0");
export const clock = (ts: number): string => `${pad(new Date(ts).getHours())}:${pad(new Date(ts).getMinutes())}`;

/** Today shows a clock, this year a date, anything older the year as well. */
export function when(ts: number, now = Date.now()): string {
  const at = new Date(ts);
  const today = new Date(now);
  if (at.toDateString() === today.toDateString()) return clock(ts);
  const day = tr(`${at.getMonth() + 1}月${at.getDate()}日`, `${pad(at.getMonth() + 1)}-${pad(at.getDate())}`);
  return at.getFullYear() === today.getFullYear() ? day : tr(`${at.getFullYear()}年${day}`, `${at.getFullYear()}-${day}`);
}

/** 1200 reads 1.2k: the unit a reader can hold. */
export const thousands = (n: number): string => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(n < 1e5 ? 1 : 0)}k` : `${(n / 1e6).toFixed(1)}M`);
export const fileSize = (bytes: number): string => (bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1e6).toFixed(1)} MB`);
/** Small amounts keep the digits that make them more than nothing. */
export const usd = (n: number): string => (n === 0 ? "$0" : `$${n.toFixed(n >= 1 ? 2 : 4)}`);

let toasts: HTMLElement | null = null;
export function toast(text: string): void {
  toasts ??= document.body.appendChild(Object.assign(h("div", "toasts"), { role: "status" }));
  const node = h("div", "toast", text);
  toasts.append(node);
  setTimeout(() => node.remove(), 5000);
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
