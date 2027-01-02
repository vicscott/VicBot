import "./library.css";
import { corner } from "../../core/corner";
import { h, iconButton, tr } from "../../core/dom";
import type { Page } from "../../core/feature";
import { go, href } from "../../core/router";
import { data } from "../../core/store";
import { narrow, type Pane } from "./bits";
import { concepts } from "./concepts";
import { files } from "./files";
import { sources } from "./sources";

interface Tab {
  title(): string;
  address: string[];
  /** Built the first time it is opened, and kept while the page lives. */
  make(list: HTMLElement, detail: HTMLElement, top: () => void): Pane;
}
const TABS: Record<"sources" | "concepts" | "files", Tab> = {
  sources: { title: () => tr("文献", "Sources"), address: ["library"], make: sources },
  concepts: { title: () => tr("概念", "Concepts"), address: ["library", "concepts"], make: concepts },
  files: { title: () => tr("文件", "Files"), address: ["library", "files"], make: files },
};
type Key = keyof typeof TABS;
interface Place {
  key: Key;
  id?: string;
}

const hasFiles = () => !!data.meta?.capabilities.attachments?.enabled;

/** `item/<id>`, `concepts`, `concepts/<id>` or `files`; anything else is the list of sources. */
function read([first, second]: string[]): Place {
  if (first === "concepts") return { key: "concepts", id: second };
  if (first === "files" && hasFiles()) return { key: "files" };
  return { key: "sources", id: first === "item" ? second : undefined };
}

export const library: Page = {
  id: "library",
  secondary: true,
  icon: "library",
  title: () => tr("文献库", "Library"),
  when: (meta) => meta.capabilities.library === true,
  mount(host, path) {
    const links = new Map<Key, HTMLAnchorElement>();
    for (const [key, tab] of Object.entries(TABS) as [Key, Tab][]) if (key !== "files" || hasFiles()) links.set(key, Object.assign(h("a", "", tab.title()), { href: href(...tab.address) }));
    const tabs = h("nav", "lib-tabs", ...links.values());
    tabs.ariaLabel = tr("文献库", "Library");
    const side = h("section", "lib-side", h("header", "bar", h("h1", "", tr("文献库", "Library")), corner()), tabs);
    const back = iconButton("back", tr("返回列表", "Back to the list"), () => go(...TABS[now.key].address));
    back.classList.add("back");
    const body = h("section", "lib-body", h("header", "bar", back));
    const root = h("div", "lib", side, body);
    host.append(root);

    const panes = new Map<Key, { list: HTMLElement; detail: HTMLElement; pane: Pane }>();
    /** The three lists share one scroller, and hiding it forgets where it was. */
    const scrolled = new Map<Key, number>();
    let now: Place = read(path);

    const draw = (next: Place) => {
      if (side.clientHeight) scrolled.set(now.key, side.scrollTop);
      const inside = root.contains(document.activeElement);
      const moved = next.key !== now.key || next.id !== now.id;
      let part = panes.get(next.key);
      if (!part) {
        const list = h("div", "lib-pane");
        const detail = h("div", "lib-detail");
        side.append(list);
        body.append(detail);
        part = { list, detail, pane: TABS[next.key].make(list, detail, () => ((side.scrollTop = 0), void scrolled.set(next.key, 0))) };
        panes.set(next.key, part);
      }
      for (const [key, { list, detail }] of panes) list.hidden = detail.hidden = key !== next.key;
      for (const [key, link] of links) link.ariaCurrent = key === next.key ? "page" : null;
      root.classList.toggle("wide", next.key === "files");
      root.classList.toggle("on-item", !!next.id);
      // The frame calls every address below a page deep and takes the phone's tab bar away; a list here is not.
      document.documentElement.dataset.deep = next.id ? "1" : "";
      side.scrollTop = scrolled.get(next.key) ?? 0;
      part.pane.show(next.id);
      if (moved) body.scrollTop = 0;
      // One at a time: the link that was pressed is out of sight now, so the keyboard goes along.
      if (moved && inside && narrow.matches) (next.id ? back : (part.list.querySelector<HTMLElement>(`a[data-id="${CSS.escape(now.id ?? "")}"]`) ?? links.get(next.key)))?.focus({ preventScroll: true });
      now = next;
    };
    draw(now);
    const fit = () => panes.get(now.key)!.pane.show(now.id);
    narrow.addEventListener("change", fit);
    return {
      go(next) {
        draw(read(next));
        return true;
      },
      destroy() {
        narrow.removeEventListener("change", fit);
        for (const { pane } of panes.values()) pane.destroy();
      },
    };
  },
};
