import { button, h, tr } from "../../core/dom";
import type { View } from "../../core/feature";
import type { Loaded } from "../../core/kit";
import { href } from "../../core/router";
import { conversationOfTask, data, titleOf } from "../../core/store";

/** One of the three lists, with the thing opened from it. */
export interface Pane extends View {
  show(id?: string): void;
}

/** Below this the list and what is open do not fit side by side. library.css uses the same width. */
export const narrow = matchMedia("(max-width: 1040px)");

export const scope = () => data.meta?.you.scope ?? "notify";

/** A word that can be pressed to narrow the list. */
export function chip(label: string, press: () => void, note = "", on?: boolean): HTMLButtonElement {
  const node = h("button", "lib-chip", label, note !== "" && h("small", "", ` ${note}`));
  node.type = "button";
  node.title = label;
  node.onclick = press;
  if (on !== undefined) node.ariaPressed = String(on);
  return node;
}

/** The first few, with the rest behind one press, so that a page does not open as a wall. */
export function capped(list: HTMLElement, first: number): HTMLElement[] {
  const rest = ([...list.children] as HTMLElement[]).slice(first);
  if (!rest.length) return [list];
  const label = tr(`展开其余 ${rest.length} 个`, `Show ${rest.length} more`);
  const more = button("small", label, () => {
    const open = more.ariaExpanded !== "true";
    more.ariaExpanded = String(open);
    more.querySelector("span")!.textContent = open ? tr("收起", "Show less") : label;
    for (const node of rest) node.hidden = !open;
  });
  more.ariaExpanded = "false";
  for (const node of rest) node.hidden = true;
  return [list, h("div", "", more)];
}

/** Runs after a pause in typing. Half-typed pinyin is not a question yet. */
export function onTyping(input: HTMLInputElement, run: () => void): () => void {
  let timer: Timer | undefined;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(run, 220);
  };
  input.addEventListener("input", (event) => (event as InputEvent).isComposing || soon());
  input.addEventListener("compositionend", soon);
  return () => clearTimeout(timer);
}

export function searchBox(label: string, maxLength: number): HTMLInputElement {
  return Object.assign(h("input", "field"), { type: "search", placeholder: label, ariaLabel: label, maxLength, autocomplete: "off", spellcheck: false });
}

/** The conversation something came from, by name where this page knows it. */
export function talkLink(taskId: string, label?: string): HTMLAnchorElement {
  const id = conversationOfTask(taskId);
  const known = data.conversations.has(id) || data.tasks.has(taskId);
  return Object.assign(h("a", label ? "btn small" : "", label ?? (known ? titleOf(id) : tr("来源对话", "the conversation"))), { href: href("open", taskId) });
}

/** Keeps one thing open beside a list. Where both fit something always is: what was asked for, or the first row. */
export function beside(list: HTMLElement, detail: HTMLElement, open: (id: string) => Loaded) {
  let wanted: string | undefined;
  let first: string | undefined;
  let shown: string | undefined;
  let reveal = false;
  let view: Loaded | null = null;
  const close = () => {
    view?.destroy();
    view = null;
    detail.replaceChildren();
  };
  const settle = () => {
    const id = wanted ?? (narrow.matches ? undefined : (shown ?? first));
    if (id !== shown) {
      close();
      shown = id;
      if (id) view = open(id);
    }
    for (const link of list.querySelectorAll<HTMLElement>("a[data-id]")) {
      const here = link.dataset.id === id;
      link.ariaCurrent = here ? "true" : null;
      if (here && reveal) link.scrollIntoView({ block: "nearest" });
      if (here) reveal = false;
    }
  };
  return {
    show(id?: string) {
      // Opened from somewhere else, its row can be far down the list, or not there yet.
      reveal = !!id && id !== shown;
      wanted = id;
      settle();
    },
    /** The rows are being replaced; the first of them is the one to fall back to. */
    listed(id?: string) {
      first = id;
      queueMicrotask(settle);
    },
    shows: (id: string) => id === shown,
    reload: async () => view?.reload(),
    /** What was open is gone. */
    forget() {
      close();
      wanted = first = shown = undefined;
      // The button that did it is gone as well, so the keyboard goes on from the page.
      if (document.activeElement === document.body) detail.closest<HTMLElement>(".stage")?.focus({ preventScroll: true });
    },
    destroy: close,
  };
}
