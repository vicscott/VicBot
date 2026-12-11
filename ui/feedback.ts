type FeedbackApi = <T>(path: string, body?: unknown) => Promise<T>;

export interface FeedbackDeps {
  $: <T extends HTMLElement = HTMLElement>(id: string) => T;
  h: <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
  api: FeedbackApi;
  panelErrorText: (err: unknown) => string;
}

export function initFeedback({ $, h, api, panelErrorText }: FeedbackDeps): void {
  const panel = $<HTMLDialogElement>("fb-panel");
  const launch = $<HTMLButtonElement>("fb-launch");
  const launchWrap = $("fb-launch-wrap");
  const text = $<HTMLTextAreaElement>("fb-text");
  const contact = $<HTMLInputElement>("fb-contact");
  const sendBtn = $<HTMLButtonElement>("fb-send");
  const msg = $("fb-msg");
  const HIDE_KEY = "vicbot.feedback.hidden";
  launchWrap.hidden = localStorage.getItem(HIDE_KEY) === "1";

  const setOpen = (open: boolean) => {
    if (open) {
      if (panel.open) return;
      msg.textContent = "";
      panel.showModal();
      launch.setAttribute("aria-expanded", "true");
      text.focus();
    } else panel.close();
  };

  panel.addEventListener("close", () => launch.setAttribute("aria-expanded", "false"));
  launch.onclick = () => setOpen(!panel.open);
  $<HTMLButtonElement>("fb-close").onclick = () => setOpen(false);
  $<HTMLButtonElement>("fb-side").onclick = () => setOpen(true);
  $<HTMLButtonElement>("fb-hide").onclick = () => {
    localStorage.setItem(HIDE_KEY, "1");
    launchWrap.hidden = true;
    setOpen(false);
  };
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) sendBtn.click();
  });
  sendBtn.onclick = async () => {
    const body = text.value.trim();
    if (!body) {
      msg.textContent = "Write something first.";
      text.focus();
      return;
    }
    sendBtn.disabled = true;
    msg.textContent = "Sending…";
    try {
      const r = await api<{ delivered: boolean; mailto: string | null; error: string | null }>("/v1/feedback", {
        text: body,
        contact: contact.value.trim() || undefined,
        page: location.hash.slice(0, 60) || undefined,
      });
      if (r.delivered) {
        text.value = "";
        msg.textContent = "Thanks! Sent.";
        setTimeout(() => setOpen(false), 1400);
      } else if (r.mailto) {
        const link = h("a", "", "send it from your mail app");
        link.href = r.mailto;
        msg.replaceChildren(document.createTextNode("Saved here, but this host cannot send mail. "), link, document.createTextNode("."));
      } else {
        msg.textContent = r.error ?? "Saved; it will be sent later.";
      }
    } catch (err) {
      msg.textContent = panelErrorText(err);
    } finally {
      sendBtn.disabled = false;
    }
  };
}
