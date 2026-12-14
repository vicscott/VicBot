import { t } from "./i18n";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];

/**
 * One scan panel for every connector.
 *
 * The daemon hands out the same thing in every case — a URL, its QR, an id to poll — so the panel
 * owns the whole interaction: the button, the image, the code a device flow needs typed, the wait,
 * the cancel, and what to say when it expires. Connectors only supply the four calls.
 */

export interface ScanOffer {
  id: string;
  url: string;
  qr: string;
  code?: string | null;
  expiresAt: number;
  instruction?: string;
}

export interface ScanPanelDeps {
  h: MakeElement;
  label: string;
  hint?: string;
  /**
   * Why the scan cannot start yet. The button is shown disabled with this reason rather than hidden:
   * a missing button reads as "this connector has no scan", which is a different and wrong story.
   */
  disabledHint?: string;
  begin: () => Promise<ScanOffer>;
  status: (id: string) => Promise<{ state: "pending" | "done" | "error" | "expired"; detail?: string | null }>;
  cancel: (id: string) => Promise<unknown>;
  onDone: () => void | Promise<void>;
  /** Where a scan error or a "no credential yet" message goes. */
  onMessage?: (text: string) => void;
}

export interface ScanPanel {
  node: HTMLElement;
  /** Shows an offer the daemon already had open, so a reloaded page resumes its QR. */
  resume(offer: ScanOffer): void;
  dispose(): void;
}

const POLL_MS = 2500;

export function scanPanel(deps: ScanPanelDeps): ScanPanel {
  const { h, begin, status, cancel, onDone, onMessage } = deps;
  const node = h("div", "scan-panel");
  const start = h("button", "small primary", deps.label) as HTMLButtonElement;
  start.type = "button";
  if (deps.disabledHint) start.disabled = true;
  const hint = h("p", "hint", deps.disabledHint ?? deps.hint ?? "");
  if (!deps.hint && !deps.disabledHint) hint.hidden = true;
  if (deps.disabledHint) hint.classList.add("warn");
  const stage = h("div", "scan-stage");
  stage.hidden = true;
  const img = h("img", "scan-qr") as HTMLImageElement;
  img.alt = t("scanQrAlt");
  img.width = 200;
  img.height = 200;
  const code = h("code", "scan-code");
  code.hidden = true;
  const statusLine = h("p", "hint scan-status", "");
  const cancelBtn = h("button", "ghost small", t("scanCancel")) as HTMLButtonElement;
  cancelBtn.type = "button";
  const figure = h("div", "scan-figure");
  figure.append(img);
  const aside = h("div", "scan-aside");
  aside.append(statusLine);
  stage.append(figure, aside);
  node.append(start, hint, stage);

  let session: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const say = (text: string): void => {
    statusLine.textContent = text;
    if (onMessage) onMessage(text);
  };

  function clear(): void {
    session = null;
    if (timer) clearTimeout(timer);
    timer = undefined;
    stage.hidden = true;
    img.removeAttribute("src");
    code.hidden = true;
    code.textContent = "";
    statusLine.textContent = "";
    start.disabled = !!deps.disabledHint;
  }

  function stopPolling(): void {
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  function show(offer: ScanOffer): void {
    if (disposed) return;
    session = offer.id;
    stage.hidden = false;
    img.src = offer.qr;
    if (offer.code) {
      code.hidden = false;
      code.textContent = offer.code;
      if (!aside.querySelector(".scan-code-label")) {
        const label = h("span", "scan-code-label hint", t("scanCodeLabel"));
        aside.insertBefore(label, code);
      }
    }
    aside.append(cancelBtn);
    start.disabled = true;
    say(t("scanWaiting"));
    schedule();
  }

  function schedule(): void {
    stopPolling();
    timer = setTimeout(() => void poll(), POLL_MS);
  }

  async function poll(): Promise<void> {
    const id = session;
    if (!id || disposed) return;
    try {
      const result = await status(id);
      if (disposed || session !== id) return;
      if (result.state === "pending") {
        schedule();
        return;
      }
      if (result.state === "done") {
        clear();
        say(t("scanDone"));
        await onDone();
        return;
      }
      clear();
      say(result.state === "expired" ? t("scanExpired") : result.detail || t("scanFailed"));
    } catch (error) {
      if (disposed) return;
      stopPolling();
      // A transient poll failure keeps the panel usable instead of stranding the QR.
      statusLine.textContent = (error as Error).message;
      schedule();
    }
  }

  start.onclick = async () => {
    if (deps.disabledHint) return;
    start.disabled = true;
    statusLine.textContent = t("scanStarting");
    try {
      show(await begin());
    } catch (error) {
      start.disabled = !!deps.disabledHint;
      say((error as Error).message);
    }
  };

  cancelBtn.onclick = async () => {
    const id = session;
    stopPolling();
    clear();
    if (id) await cancel(id).catch(() => {});
  };

  function dispose(): void {
    disposed = true;
    stopPolling();
    session = null;
  }

  return { node, resume: show, dispose };
}
