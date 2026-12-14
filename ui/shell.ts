/**
 * Small behaviours that belong to the application shell rather than to a panel:
 * the composer's parameter capsule, the ⓘ fold on long dialog explanations,
 * and arrow-key movement inside Spotlight search.
 */

const id = <T extends HTMLElement = HTMLElement>(name: string) => document.getElementById(name) as T | null;

function initParams(): void {
  const composer = id<HTMLFormElement>("composer");
  const button = id<HTMLButtonElement>("params-btn");
  const summary = id("params-sum");
  if (!composer || !button || !summary) return;
  const route = id("route-seg");
  const effort = id("effort-seg");
  const browser = id<HTMLInputElement>("browser");
  const snapshot = id<HTMLInputElement>("snapshot");
  const cwd = id<HTMLInputElement>("cwd");

  const label = (el: HTMLElement | null, attr: string) => el?.querySelector<HTMLElement>(`button[${attr}].on`)?.textContent?.trim() ?? "";
  const update = (): void => {
    const routeLabel = label(route, "data-route") || "Auto";
    const effortLabel = label(effort, "data-effort") || "Auto";
    const parts = [
      ...(routeLabel === "Auto" ? [] : [routeLabel]),
      ...(effortLabel === "Auto" ? [] : [effortLabel]),
    ];
    if (browser?.checked) parts.push("Browser");
    if (snapshot?.checked) parts.push("Snapshot");
    if (cwd?.value.trim()) parts.push("Dir");
    summary.textContent = parts.length ? parts.join(" · ") : "Auto";
  };
  const open = (state: boolean): void => {
    composer.classList.toggle("params-open", state);
    button.setAttribute("aria-expanded", String(state));
    update();
  };
  button.onclick = () => open(!composer.classList.contains("params-open"));
  composer.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest("#params")) update();
  });
  composer.addEventListener("change", update);
  cwd?.addEventListener("input", update);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !composer.classList.contains("params-open")) return;
    e.preventDefault();
    e.stopPropagation();
    open(false);
  }, true);
  document.addEventListener("pointerdown", (e) => {
    if (!composer.classList.contains("params-open")) return;
    if (e.target instanceof Node && !composer.contains(e.target)) open(false);
  });
  update();
}

function initHintFold(): void {
  for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog")) {
    if (dialog.id === "mobile-connect") continue;
    const title = dialog.querySelector("h3");
    if (!title || !dialog.querySelector(":scope > h3 + .hint, :scope > form > h3 + .hint")) continue;
    dialog.classList.add("hints-collapsed");
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "hint-toggle";
    toggle.textContent = "i";
    toggle.title = "Show or hide the explanation";
    toggle.setAttribute("aria-label", "Show or hide the explanation");
    toggle.setAttribute("aria-expanded", "false");
    toggle.onclick = () => {
      const collapsed = dialog.classList.toggle("hints-collapsed");
      toggle.setAttribute("aria-expanded", String(!collapsed));
    };
    title.append(toggle);
  }
}

/**
 * Every dialog gets a close control that stays at the top while its body scrolls. Long panels on a
 * phone otherwise force the person to reach the footer before they can dismiss them.
 */
function initDialogClose(): void {
  for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog")) {
    if (dialog.id === "search" || dialog.id === "mobile-connect" || dialog.id === "fb-panel" || dialog.querySelector(":scope > .dialog-close")) continue;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "dialog-close ghost icon-btn";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "m6 6 12 12M18 6 6 18");
    svg.append(path);
    close.append(svg);
    close.title = "Close";
    close.setAttribute("aria-label", "Close dialog");
    close.onclick = () => dialog.close();
    dialog.prepend(close);
  }
}

function initSpotlightKeys(): void {
  const dialog = id<HTMLDialogElement>("search");
  const input = id<HTMLInputElement>("search-q");
  const results = id("search-results");
  if (!dialog || !input || !results) return;
  const items = () => [...results.querySelectorAll<HTMLElement>(".search-open")];
  input.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown") return;
    const first = items()[0];
    if (!first) return;
    e.preventDefault();
    first.focus();
  });
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    // A type=search field otherwise eats the first Escape to clear itself, and
    // the page's Escape shortcut would also leave the open conversation.
    e.preventDefault();
    e.stopPropagation();
    dialog.close();
  });
  results.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const list = items();
    if (!list.length) return;
    const i = list.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    if (e.key === "ArrowUp" && i <= 0) input.focus();
    else list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
  });
  dialog.addEventListener("close", () => input.blur());
}

/**
 * The composer's attachment menu.
 *
 * The paperclip used to open the operating system's picker directly, which asked a person to know what
 * VicBot can read before the dialog told them — and a phone's picker offered every file, then failed
 * the upload. Three kinds, each narrowing the picker to what it can actually ingest.
 *
 * It is a disclosure, like the parameter capsule: Escape, an outside press and Tab close it, and the
 * arrow keys move between rows. Escape is handled in the capture phase for the same reason the
 * capsule's is: the page's own Escape would otherwise leave the conversation behind the menu.
 */
function initAttachMenu(): void {
  const composer = id<HTMLFormElement>("composer");
  const button = id<HTMLButtonElement>("attach-btn");
  const menu = id("attach-menu");
  const file = id<HTMLInputElement>("attach-file");
  if (!composer || !button || !menu || !file) return;
  const rows = [...menu.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
  /** What the daemon accepts at all; a row's filter applies to the picker it opens, not to the input. */
  const everyKind = file.accept;
  const open = (state: boolean): void => {
    if (state && button.hidden) return;
    composer.classList.toggle("attach-open", state);
    button.setAttribute("aria-expanded", String(state));
    if (!state) return;
    file.accept = everyKind;
    // A menu is a place, so opening one moves the focus into it — otherwise the arrow keys would go to
    // the composer behind it and the first row could only be reached by pointer or by Tab.
    rows[0]?.focus();
  };
  button.onclick = () => open(!composer.classList.contains("attach-open"));
  for (const row of rows) {
    row.onclick = () => {
      file.accept = row.dataset.accept ?? everyKind;
      open(false);
      file.click();
    };
  }
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Tab") {
      // Focus leaves through the menu in reading order; the menu itself is gone by the time it lands.
      open(false);
      return;
    }
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const move = (to: number): void => {
      event.preventDefault();
      rows[(to + rows.length) % rows.length]?.focus();
    };
    if (event.key === "ArrowDown") move(at + 1);
    else if (event.key === "ArrowUp") move(at - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(rows.length - 1);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !composer.classList.contains("attach-open")) return;
    event.preventDefault();
    event.stopPropagation();
    open(false);
    button.focus();
  }, true);
  document.addEventListener("pointerdown", (event) => {
    if (!composer.classList.contains("attach-open")) return;
    if (event.target instanceof Node && !composer.contains(event.target)) open(false);
  });
}

export function initShell(): void {
  initParams();
  initAttachMenu();
  initHintFold();
  initDialogClose();
  initSpotlightKeys();
}
