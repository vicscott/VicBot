/**
 * Touch gestures for the narrow layout.
 *
 * A person opens the conversation list by dragging in from the left edge, dismisses it by dragging
 * back, and closes the detail sheet by swiping right. Vertical scrolling wins as soon as the finger
 * moves mostly vertically, and form fields, horizontal scrollers and text selections are left alone
 * so a gesture never fights typing or reading a wide table.
 */
export interface GestureHost {
  narrow: MediaQueryList;
  navOpen(): boolean;
  setNav(open: boolean): void;
  detailOpen(): boolean;
  openDetail(): void;
  closeDetail(): void;
  decisionDetailOpen(): boolean;
  closeDecisionDetail(): void;
  decisionPanel: HTMLElement;
  overlayOpen(): boolean;
  thread: HTMLElement;
  refresh(): Promise<void>;
  sidebar: HTMLElement;
  detail: HTMLElement;
  scrim: HTMLElement;
}

/** How far from the screen edge a drag may start and still count as an edge gesture. */
const EDGE = 26;
/** Fraction of the panel width a drag must cover before releasing settles it open or closed. */
const COMMIT = 0.32;
const IGNORE = "input, textarea, select, pre, code, [contenteditable], [contenteditable='true'], [data-swipe-ignore]";

export function initGestures(host: GestureHost): void {
  let mode: "none" | "vertical" | "nav" | "detail" | "detail-open" | "decision" | "pull" = "none";
  let active = false;
  let startX = 0;
  let startY = 0;
  let startAt = 0;
  let lastX = 0;
  let lastY = 0;
  let lastAt = 0;
  let width = 1;
  let openAtStart = false;
  let progress = 0;
  let pullAtTop = false;
  let refreshing = false;
  const indicator = document.createElement("div");
  indicator.className = "pull-indicator";
  indicator.setAttribute("aria-hidden", "true");
  document.body.append(indicator);
  const pullText = (busy: boolean) => document.documentElement.lang.toLowerCase().startsWith("zh") ? (busy ? "正在刷新…" : "松开刷新") : busy ? "Refreshing…" : "Release to refresh";
  /**
   * Takes the pill away.
   *
   * The pill is shown by its own text — an empty one is display:none — so every path that ends a pull
   * has to clear the text, or the last thing it said stays pinned over the header until a reload.
   */
  const hideIndicator = (): void => {
    indicator.textContent = "";
    indicator.style.transform = "";
  };

  const clearInline = (): void => {
    host.sidebar.style.transition = "";
    host.sidebar.style.transform = "";
    host.scrim.style.transition = "";
    host.scrim.style.opacity = "";
    host.detail.style.transition = "";
    host.detail.style.transform = "";
    host.decisionPanel.style.transition = "";
    host.decisionPanel.style.transform = "";
    hideIndicator();
  };

  const begin = (event: TouchEvent): void => {
    if (!host.narrow.matches || event.touches.length !== 1) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(IGNORE)) return;
    if (window.getSelection()?.toString()) return;
    const touch = event.touches[0]!;
    startX = lastX = touch.clientX;
    startY = lastY = touch.clientY;
    startAt = lastAt = Date.now();
    width = Math.max(260, host.sidebar.getBoundingClientRect().width || 300);
    openAtStart = host.navOpen();
    pullAtTop = !openAtStart && !host.detailOpen() && !host.overlayOpen() && !!target?.closest("#thread") && host.thread.scrollTop <= 1 && touch.clientY < 180;
    progress = openAtStart ? 1 : 0;
    mode = "none";
    active = true;
  };

  const paintNav = (value: number): void => {
    progress = Math.min(1, Math.max(0, value));
    host.sidebar.style.transform = `translateX(${(progress - 1) * 100}%)`;
    host.scrim.style.opacity = String(progress);
  };

  const move = (event: TouchEvent): void => {
    if (!active || event.touches.length !== 1) return;
    const touch = event.touches[0]!;
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;
    lastX = touch.clientX;
    lastY = touch.clientY;
    lastAt = Date.now();
    if (mode === "none") {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (Math.abs(dx) <= Math.abs(dy) * 1.25) {
        if (dy > 0 && pullAtTop) {
          mode = "pull";
          indicator.textContent = pullText(false);
        } else mode = "vertical";
        return;
      }
      if (host.decisionDetailOpen() && dx > 0) {
        mode = "decision";
        host.decisionPanel.style.transition = "none";
      } else if (!host.navOpen() && startX <= EDGE) {
        mode = "nav";
        host.setNav(true);
        host.sidebar.style.transition = "none";
        host.scrim.style.transition = "none";
        paintNav(0);
      } else if (host.navOpen() && !openAtStart) {
        mode = "nav";
        host.sidebar.style.transition = "none";
        host.scrim.style.transition = "none";
      } else if (host.navOpen()) {
        mode = "nav";
        host.sidebar.style.transition = "none";
        host.scrim.style.transition = "none";
      } else if (host.detailOpen() && dx > 0) {
        mode = "detail";
        host.detail.style.transition = "none";
      } else if (!host.detailOpen() && startX >= window.innerWidth - EDGE && dx < 0) {
        mode = "detail-open";
      } else {
        mode = "vertical";
        return;
      }
    }
    if (mode === "nav") {
      paintNav(openAtStart ? 1 + dx / width : dx / width);
    } else if (mode === "detail") {
      progress = Math.min(1, Math.max(0, dx / width));
      host.detail.style.transform = `translateX(${progress * 100}%)`;
    } else if (mode === "decision") {
      progress = Math.min(1, Math.max(0, dx / width));
      host.decisionPanel.style.transform = `translateX(${progress * 100}%)`;
    } else if (mode === "pull") {
      const distance = Math.min(96, Math.max(0, dy * 0.55));
      indicator.style.transform = `translate(-50%, ${distance - 38}px)`;
      indicator.textContent = pullText(dy > 72);
    }
  };

  const end = (): void => {
    if (!active) return;
    active = false;
    const velocity = (lastX - startX) / Math.max(1, lastAt - startAt);
    const travelled = lastX - startX;
    if (mode === "nav") {
      const shouldOpen = openAtStart ? !(progress < COMMIT || (velocity < -0.35 && travelled < -24)) : progress > COMMIT || velocity > 0.35;
      host.sidebar.style.transition = "";
      host.scrim.style.transition = "";
      host.sidebar.style.transform = "";
      host.scrim.style.opacity = "";
      host.setNav(shouldOpen);
    } else if (mode === "detail") {
      host.detail.style.transition = "";
      host.detail.style.transform = "";
      if (progress > COMMIT || velocity > 0.45) host.closeDetail();
    } else if (mode === "detail-open") {
      if (travelled < -48) host.openDetail();
    } else if (mode === "decision") {
      host.decisionPanel.style.transition = "";
      host.decisionPanel.style.transform = "";
      if (progress > COMMIT || velocity > 0.45) host.closeDecisionDetail();
    } else if (mode === "pull") {
      const distance = Math.min(96, Math.max(0, (lastY - startY) * 0.55));
      if (distance > 48 && !refreshing) {
        refreshing = true;
        indicator.textContent = pullText(true);
        indicator.style.transform = "translate(-50%, 0)";
        void host.refresh().catch(() => {}).finally(() => {
          refreshing = false;
          hideIndicator();
        });
      } else if (!refreshing) {
        // Released short of the threshold: the finger let go, so the invitation to release goes too.
        hideIndicator();
      }
    }
    mode = "none";
  };

  const cancel = (): void => {
    if (!active) return;
    active = false;
    if (mode === "nav") host.setNav(openAtStart);
    clearInline();
    mode = "none";
  };

  document.addEventListener("touchstart", begin, { passive: true });
  document.addEventListener("touchmove", move, { passive: true });
  document.addEventListener("touchend", end, { passive: true });
  document.addEventListener("touchcancel", cancel, { passive: true });
}
