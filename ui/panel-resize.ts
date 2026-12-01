export type PanelKind = "sidebar" | "detail";

const STORAGE_KEY = "vicbot.panel-widths";
const DEFAULT_SIDEBAR = 276;
const MIN_SIDEBAR = 200;
const MAX_SIDEBAR = 460;
const MIN_DETAIL = 320;
const MAX_DETAIL = 820;
const MIN_HOST = 300;
const PANEL_CHROME = 36;
const BODY_PADDING = 20;

interface PanelWidths {
  sidebar: number | null;
  detail: number | null;
}

export function clampPanelWidth(kind: PanelKind, width: number, viewport: number, otherWidth = 0): number {
  const min = kind === "sidebar" ? MIN_SIDEBAR : MIN_DETAIL;
  const maxLimit = kind === "sidebar" ? MAX_SIDEBAR : MAX_DETAIL;
  const available = viewport - BODY_PADDING - otherWidth - PANEL_CHROME - MIN_HOST;
  const max = Math.max(min, Math.min(maxLimit, available));
  return Math.round(Math.max(min, Math.min(max, Number.isFinite(width) ? width : min)));
}

function loadWidths(): PanelWidths {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { sidebar: null, detail: null };
    const parsed = JSON.parse(raw) as Partial<Record<PanelKind, unknown>>;
    return {
      sidebar: typeof parsed.sidebar === "number" && Number.isFinite(parsed.sidebar) ? parsed.sidebar : null,
      detail: typeof parsed.detail === "number" && Number.isFinite(parsed.detail) ? parsed.detail : null,
    };
  } catch {
    return { sidebar: null, detail: null };
  }
}

export function initPanelResize(): void {
  const sidebar = document.getElementById("sidebar") as HTMLElement;
  const detail = document.getElementById("detail") as HTMLElement;
  const sidebarHandle = document.getElementById("resizer-sidebar") as HTMLElement;
  const detailHandle = document.getElementById("resizer-detail") as HTMLElement;
  if (!sidebar || !detail || !sidebarHandle || !detailHandle) return;

  const root = document.documentElement;
  const widths = loadWidths();
  const narrow = window.matchMedia("(max-width: 980px)");

  function detailVisible(): boolean {
    return document.body.classList.contains("with-detail");
  }

  function apply(kind: PanelKind, width: number | null): void {
    if (width === null) {
      if (kind === "detail") root.style.removeProperty("--detail-w");
      return;
    }
    root.style.setProperty(kind === "sidebar" ? "--sidebar-w" : "--detail-w", `${width}px`);
  }

  function setWidth(kind: PanelKind, width: number, persist = false): void {
    const other = kind === "sidebar" ? (detailVisible() ? detail.getBoundingClientRect().width : 0) : sidebar.getBoundingClientRect().width;
    const next = clampPanelWidth(kind, width, document.documentElement.clientWidth, other);
    widths[kind] = next;
    apply(kind, next);
    syncAria();
    if (persist) save();
  }

  function save(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(widths));
    } catch {}
  }

  function syncAria(): void {
    const viewport = document.documentElement.clientWidth;
    const sidebarWidth = sidebar.getBoundingClientRect().width;
    const detailWidth = detailVisible() ? detail.getBoundingClientRect().width : 0;
    sidebarHandle.setAttribute("aria-valuemin", String(MIN_SIDEBAR));
    sidebarHandle.setAttribute("aria-valuemax", String(clampPanelWidth("sidebar", Number.POSITIVE_INFINITY, viewport, detailWidth)));
    sidebarHandle.setAttribute("aria-valuenow", String(Math.round(sidebarWidth)));
    detailHandle.setAttribute("aria-valuemin", String(MIN_DETAIL));
    detailHandle.setAttribute("aria-valuemax", String(clampPanelWidth("detail", Number.POSITIVE_INFINITY, viewport, sidebarWidth)));
    detailHandle.setAttribute("aria-valuenow", String(Math.round(detailWidth)));
  }

  function reset(kind: PanelKind): void {
    if (kind === "sidebar") {
      widths.sidebar = DEFAULT_SIDEBAR;
      apply("sidebar", DEFAULT_SIDEBAR);
    } else {
      widths.detail = null;
      apply("detail", null);
    }
    save();
    syncAria();
  }

  let fitPending = false;
  function fit(): void {
    fitPending = false;
    const viewport = document.documentElement.clientWidth;
    if (widths.sidebar !== null) {
      const detailWidth = detailVisible() ? detail.getBoundingClientRect().width : 0;
      widths.sidebar = clampPanelWidth("sidebar", widths.sidebar, viewport, detailWidth);
      apply("sidebar", widths.sidebar);
    }
    if (widths.detail !== null) {
      widths.detail = clampPanelWidth("detail", widths.detail, viewport, sidebar.getBoundingClientRect().width);
      apply("detail", widths.detail);
    }
    syncAria();
  }

  function scheduleFit(): void {
    if (fitPending) return;
    fitPending = true;
    requestAnimationFrame(fit);
  }

  function drag(handle: HTMLElement, kind: PanelKind): void {
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || narrow.matches) return;
      event.preventDefault();
      const startX = event.clientX;
      const panel = kind === "sidebar" ? sidebar : detail;
      const startWidth = panel.getBoundingClientRect().width;
      const pointerId = event.pointerId;
      handle.setPointerCapture(pointerId);
      handle.classList.add("dragging");
      document.body.classList.add("panel-resizing");

      const move = (e: PointerEvent): void => {
        if (e.pointerId !== pointerId) return;
        const delta = e.clientX - startX;
        setWidth(kind, kind === "sidebar" ? startWidth + delta : startWidth - delta);
      };
      const end = (e: PointerEvent): void => {
        if (e.pointerId !== pointerId) return;
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
        handle.classList.remove("dragging");
        document.body.classList.remove("panel-resizing");
        save();
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    });

    handle.addEventListener("keydown", (event) => {
      if (event.key === "Home") {
        event.preventDefault();
        reset(kind);
        return;
      }
      const step = event.shiftKey ? 40 : 12;
      const grow = kind === "sidebar" ? "ArrowRight" : "ArrowLeft";
      const shrink = kind === "sidebar" ? "ArrowLeft" : "ArrowRight";
      if (event.key !== grow && event.key !== shrink) return;
      event.preventDefault();
      const panel = kind === "sidebar" ? sidebar : detail;
      setWidth(kind, panel.getBoundingClientRect().width + (event.key === grow ? step : -step), true);
    });
    handle.addEventListener("dblclick", () => reset(kind));
  }

  if (widths.sidebar !== null) apply("sidebar", clampPanelWidth("sidebar", widths.sidebar, document.documentElement.clientWidth, detailVisible() ? detail.getBoundingClientRect().width : 0));
  if (widths.detail !== null) apply("detail", clampPanelWidth("detail", widths.detail, document.documentElement.clientWidth, sidebar.getBoundingClientRect().width));

  drag(sidebarHandle, "sidebar");
  drag(detailHandle, "detail");
  addEventListener("resize", scheduleFit);
  new MutationObserver(scheduleFit).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  fit();
}
