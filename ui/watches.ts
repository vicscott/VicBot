import type { Watch, WatchSourceMemory, WatchView } from "../src/types";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type WatchApi = <T>(path: string, body?: unknown) => Promise<T>;

export interface WatchElements {
  watchesBtn: HTMLButtonElement;
  watches: HTMLDialogElement;
  watchList: HTMLUListElement;
  watchGoal: HTMLTextAreaElement;
  watchCadence: HTMLSelectElement;
  watchWeekday: HTMLSelectElement;
  watchAt: HTMLInputElement;
  watchTelegramWrap: HTMLElement;
  watchTelegram: HTMLInputElement;
  watchAdd: HTMLButtonElement;
  watchMsg: HTMLElement;
  watchFormEl: HTMLFormElement;
  watchClose: HTMLButtonElement;
}

export interface WatchDeps {
  els: WatchElements;
  state: { meta: { telegram: boolean } | null };
  h: MakeElement;
  api: WatchApi;
  safeHttpUrl: (raw: string) => string | null;
  setPanelError: (el: HTMLElement, err: unknown) => void;
  openConversation: (id: string) => void;
}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function initWatches({ els, state, h, api, safeHttpUrl, setPanelError, openConversation }: WatchDeps): void {
  function watchCadence(w: Watch): string {
    const hh = String(Math.floor(w.atMinute / 60)).padStart(2, "0");
    const mm = String(w.atMinute % 60).padStart(2, "0");
    return w.cadence === "weekly" ? `every ${WEEKDAY_NAMES[w.weekday ?? 0]} at ${hh}:${mm}` : `every day at ${hh}:${mm}`;
  }

  /** A bounded view of cited-source recurrence across this watch's recent completed runs. */
  function watchMemoryNode(m: WatchSourceMemory): HTMLElement {
    const box = h("div", "watch-memory");
    box.append(h("div", "watch-memory-summary", m.summary));
    if (!m.sources.length) return box;
    const list = h("ul", "watch-memory-list");
    for (const s of m.sources.slice(0, 12)) {
      const li = h("li");
      const state = s.current ? (s.newThisRun ? "new" : s.returned ? "returned" : "cited") : `absent ${s.missed}`;
      const stateClass = s.newThisRun ? "watch-memory-state new" : s.returned ? "watch-memory-state returned" : "watch-memory-state";
      li.append(h("span", stateClass, state), h("span", "watch-memory-count", `${s.seen}/${m.runs}`));
      const href = safeHttpUrl(s.url);
      if (href) {
        const a = h("a", "watch-memory-url", s.url);
        a.href = href;
        a.target = "_blank";
        a.rel = "noreferrer noopener";
        li.append(a);
      } else li.append(h("span", "watch-memory-url", s.url));
      li.append(h("span", "watch-memory-when", s.firstTaskId === s.lastTaskId ? `first and last #${s.firstTaskId}` : `first #${s.firstTaskId} · last #${s.lastTaskId}`));
      list.append(li);
    }
    box.append(list);
    if (m.sources.length > 12 || m.truncated) {
      box.append(h("p", "hint", `Showing ${Math.min(12, m.sources.length)} of ${m.distinct}; the summary counts cover all.`));
    }
    return box;
  }

  async function renderWatches(): Promise<void> {
    const { watches, timeZone } = await api<{ watches: WatchView[]; timeZone: string }>("/v1/watches");
    if (!watches.length) {
      els.watchList.replaceChildren(h("li", "hint", "No watches yet. Add one below."));
      return;
    }
    els.watchList.replaceChildren(
      ...watches.map((w) => {
        const li = h("li", "watch-item");
        const head = h("div", "watch-head");
        head.append(h("strong", "", w.goal));
        const next = w.status === "paused" ? "paused" : `next ${new Date(w.nextAt).toLocaleString()}`;
        const delivery = w.delivery === "telegram" ? "Telegram" : null;
        const meta = [watchCadence(w), next, delivery, w.lastTaskId ? `last #${w.lastTaskId}` : null].filter(Boolean).join(" · ");
        head.append(h("div", "watch-meta", meta));
        if (w.change) head.append(h("div", "watch-change", w.change.summary));
        if (w.lastNote) head.append(h("div", "watch-note", w.lastNote));
        const actions = h("div", "watch-actions");
        let memory: HTMLElement | null = null;
        if (w.lastTaskId) {
          const sources = h("button", "ghost small", "Sources");
          sources.type = "button";
          sources.onclick = async () => {
            if (memory) {
              memory.remove();
              memory = null;
              sources.textContent = "Sources";
              return;
            }
            sources.disabled = true;
            try {
              const m = await api<WatchSourceMemory>(`/v1/watches/${w.id}/sources`);
              memory = watchMemoryNode(m);
              li.insertBefore(memory, actions);
              sources.textContent = "Hide sources";
            } catch (err) {
              setPanelError(els.watchMsg, err);
            } finally {
              sources.disabled = false;
            }
          };
          actions.append(sources);
        }
        if (state.meta?.telegram) {
          const notify = h("button", "ghost small", w.delivery === "telegram" ? "Telegram on" : "Telegram off");
          notify.type = "button";
          notify.onclick = async () => {
            await api(`/v1/watches/${w.id}/delivery`, { delivery: w.delivery === "telegram" ? "none" : "telegram" });
            await renderWatches();
          };
          actions.append(notify);
        }
        const toggle = h("button", "ghost small", w.status === "paused" ? "Resume" : "Pause");
        toggle.type = "button";
        toggle.onclick = async () => {
          await api(`/v1/watches/${w.id}/${w.status === "paused" ? "resume" : "pause"}`, {});
          await renderWatches();
        };
        const del = h("button", "ghost small", "Delete");
        del.type = "button";
        del.onclick = async () => {
          if (!confirm(`Delete watch #${w.id}? Runs already in flight are not cancelled.`)) return;
          await api(`/v1/watches/${w.id}/delete`, {});
          await renderWatches();
        };
        actions.append(toggle, del);
        if (w.lastTaskId) {
          const open = h("button", "ghost small", `Open #${w.lastTaskId}`);
          open.type = "button";
          open.onclick = () => {
            els.watches.close();
            openConversation(w.lastTaskId!);
          };
          actions.append(open);
        }
        li.append(head, actions);
        return li;
      }),
    );
    els.watchMsg.textContent = `Times use the host clock (${timeZone}).`;
  }

  els.watchesBtn.onclick = async () => {
    els.watchMsg.textContent = "";
    els.watchTelegramWrap.hidden = !state.meta?.telegram;
    els.watchTelegram.checked = false;
    els.watches.showModal();
    try {
      await renderWatches();
    } catch (err) {
      setPanelError(els.watchMsg, err);
    }
  };
  els.watchFormEl.onsubmit = (e) => e.preventDefault();
  els.watchClose.onclick = () => els.watches.close();
  els.watchCadence.onchange = () => {
    els.watchWeekday.hidden = els.watchCadence.value !== "weekly";
  };
  els.watchAdd.onclick = async () => {
    const goal = els.watchGoal.value.trim();
    if (!goal) {
      els.watchMsg.textContent = "Write the question you want re-checked.";
      return;
    }
    try {
      const w = await api<Watch>("/v1/watches", {
        goal,
        cadence: els.watchCadence.value,
        at: els.watchAt.value || "09:00",
        weekday: Number(els.watchWeekday.value),
        delivery: els.watchTelegram.checked ? "telegram" : "none",
      });
      els.watchGoal.value = "";
      els.watchTelegram.checked = false;
      els.watchMsg.textContent = `Added: ${watchCadence(w)}.`;
      await renderWatches();
    } catch (err) {
      setPanelError(els.watchMsg, err);
    }
  };
}
