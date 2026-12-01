import type { ThreadRow } from "../src/types";

const BEFORE_CURRENT = 10;
const PREVIEW_CHARS = 150;

export interface MessageIndexWindow {
  start: number;
  end: number;
  current: number;
}

/** A contiguous slice ending at the current message: it plus up to ten before it. */
export function messageIndexWindow(total: number, current: number, before = BEFORE_CURRENT): MessageIndexWindow {
  if (total <= 0) return { start: 0, end: 0, current: -1 };
  const at = Math.max(0, Math.min(total - 1, current));
  return { start: Math.max(0, at - Math.max(0, before)), end: at + 1, current: at };
}

export interface ThreadIndexDeps {
  thread: HTMLElement;
  row: (id: number) => ThreadRow | undefined;
  clock: (ts: number) => string;
  conversationLabel: (row: ThreadRow) => string;
  jumpTo: (rowId: number, taskId: string | null) => void;
}

export interface ThreadIndexController {
  refresh: () => void;
  close: () => void;
}

const REPORT_HEADER = /^(?:Done|Idea|Blocked|Failed|Self-review): #t[0-9a-f]{10}\b/;

function rowPreview(row: ThreadRow): string {
  const source = row.kind === "report" && REPORT_HEADER.test(row.text) ? row.text.slice(row.text.indexOf("\n") + 1) : row.text;
  const text = source
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_`>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const preview = text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text;
  return preview || (row.kind === "card" ? "Action required" : "Empty message");
}

function rowSpeaker(row: ThreadRow): string {
  if (row.kind === "card") return "Action";
  return row.author === "person" ? "You" : "VicBot";
}

export function initThreadIndex(deps: ThreadIndexDeps): ThreadIndexController {
  const button = document.getElementById("thread-index-btn") as HTMLButtonElement;
  const tools = document.getElementById("thread-index-tools") as HTMLElement;
  const panel = document.getElementById("thread-index") as HTMLElement;
  const list = document.getElementById("thread-index-list") as HTMLOListElement;
  const note = document.getElementById("thread-index-note") as HTMLElement;
  const closeButton = document.getElementById("thread-index-close") as HTMLButtonElement;
  const topButton = document.getElementById("thread-index-top") as HTMLButtonElement;
  const latestButton = document.getElementById("thread-index-latest") as HTMLButtonElement;
  if (!button || !tools || !panel || !list || !note || !closeButton || !topButton || !latestButton) {
    return { refresh: () => {}, close: () => {} };
  }

  let open = false;
  panel.tabIndex = -1;

  const nodes = (): HTMLElement[] => [...deps.thread.querySelectorAll<HTMLElement>(":scope > [data-row]")];

  function currentIndex(items: HTMLElement[]): number {
    const top = deps.thread.getBoundingClientRect().top + 10;
    const found = items.findIndex((item) => item.getBoundingClientRect().bottom > top);
    return found >= 0 ? found : items.length - 1;
  }

  function rowAt(node: HTMLElement | undefined): { id: number; row: ThreadRow } | null {
    const id = Number(node?.dataset.row);
    const row = Number.isInteger(id) ? deps.row(id) : undefined;
    return row ? { id, row } : null;
  }

  function itemNode(row: ThreadRow, current: boolean): HTMLElement {
    const li = document.createElement("li");
    const b = document.createElement("button");
    b.type = "button";
    b.className = `thread-index-item${current ? " current" : ""}`;
    if (current) b.setAttribute("aria-current", "location");

    const head = document.createElement("span");
    head.className = "thread-index-meta";
    const who = document.createElement("b");
    who.textContent = rowSpeaker(row);
    const when = document.createElement("span");
    const place = deps.conversationLabel(row);
    when.textContent = [deps.clock(row.ts), place].filter(Boolean).join(" · ");
    head.append(who, when);

    const text = document.createElement("span");
    text.className = "thread-index-text";
    text.textContent = rowPreview(row);

    b.append(head, text);
    b.onclick = () => {
      close();
      deps.jumpTo(row.id, row.taskId);
    };
    li.append(b);
    return li;
  }

  function render(): void {
    const items = nodes();
    deps.thread.closest("#host")?.classList.toggle("has-thread-index", items.length > 0);
    tools.hidden = items.length === 0;
    if (!items.length) {
      if (open) close();
      return;
    }
    if (!open) return;
    const window = messageIndexWindow(items.length, currentIndex(items));
    const rendered: HTMLElement[] = [];
    for (let i = window.start; i < window.end; i++) {
      const found = rowAt(items[i]);
      if (found) rendered.push(itemNode(found.row, i === window.current));
    }
    list.replaceChildren(...rendered);
    // The window always ends at the current message, so opening at the bottom keeps that anchor in
    // view while the ten earlier entries remain available by scrolling up.
    list.scrollTop = list.scrollHeight;
    requestAnimationFrame(() => {
      if (open) list.scrollTop = list.scrollHeight;
    });
    note.textContent = `${window.current + 1} / ${items.length} · current + up to ${BEFORE_CURRENT} before`;
    topButton.disabled = window.start === 0 && window.current === 0;
    latestButton.disabled = window.current === items.length - 1;
  }

  function openPanel(): void {
    if (!nodes().length) return;
    open = true;
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    tools.classList.add("open");
    render();
    panel.focus({ preventScroll: true });
  }

  function close(): void {
    if (!open && panel.hidden) return;
    open = false;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    tools.classList.remove("open");
  }

  function jumpToEdge(edge: "top" | "latest"): void {
    const items = nodes();
    const found = rowAt(edge === "top" ? items[0] : items[items.length - 1]);
    if (!found) return;
    close();
    deps.jumpTo(found.id, found.row.taskId);
  }

  button.onclick = () => (open ? close() : openPanel());
  closeButton.onclick = () => {
    close();
    button.focus({ preventScroll: true });
  };
  topButton.onclick = () => jumpToEdge("top");
  latestButton.onclick = () => jumpToEdge("latest");

  list.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const buttons = [...list.querySelectorAll<HTMLButtonElement>(".thread-index-item")];
    if (!buttons.length) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(at + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  });

  document.addEventListener(
    "keydown",
    (e) => {
      if (!open || e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
      button.focus({ preventScroll: true });
    },
    true,
  );
  document.addEventListener("pointerdown", (e) => {
    if (!open || (e.target instanceof Node && tools.contains(e.target))) return;
    close();
  });
  refresh();

  function refresh(): void {
    render();
  }

  return { refresh, close };
}
