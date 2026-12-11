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

export function initShell(): void {
  initParams();
  initHintFold();
  initDialogClose();
  initSpotlightKeys();
}
