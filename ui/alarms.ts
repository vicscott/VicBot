import type { Alarm } from "../src/types";
import { getLang, onUiPrefsChange, t } from "./i18n";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type AlarmApi = <T>(path: string, body?: unknown) => Promise<T>;

export interface AlarmElements {
  alarmList: HTMLUListElement;
  alarmTitle: HTMLInputElement;
  alarmGoal: HTMLTextAreaElement;
  alarmCadence: HTMLSelectElement;
  alarmWeekday: HTMLSelectElement;
  alarmAt: HTMLInputElement;
  alarmDate: HTMLInputElement;
  alarmRoute: HTMLSelectElement;
  alarmEffort: HTMLSelectElement;
  alarmAdd: HTMLButtonElement;
  alarmMsg: HTMLElement;
  alarmForm: HTMLFormElement;
}

export interface AlarmDeps {
  els: AlarmElements;
  h: MakeElement;
  api: AlarmApi;
  setPanelError: (el: HTMLElement, err: unknown) => void;
  openConversation: (id: string) => void;
  /** Alarms are a plugin page inside the market, so leaving it means closing Settings. */
  closePanel: () => void;
  /** The market asks for a refresh only while its alarms page is the visible one. */
  isPageVisible: () => boolean;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function localInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Alarms is not a default plugin, so it has no Settings page: the market owns the page it fills. */
export function initAlarms({ els, h, api, setPanelError, openConversation, closePanel, isPageVisible }: AlarmDeps): { refresh(): Promise<void> } {
  const zh = () => getLang() === "zh";

  function schedule(alarm: Alarm): string {
    const clock = `${String(Math.floor(alarm.atMinute / 60)).padStart(2, "0")}:${String(alarm.atMinute % 60).padStart(2, "0")}`;
    if (alarm.cadence === "once") return new Date(alarm.nextAt).toLocaleString(zh() ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short" });
    if (alarm.cadence === "daily") return zh() ? `每天 ${clock}` : `Daily at ${clock}`;
    const day = zh() ? WEEKDAYS_ZH[alarm.weekday ?? 1] : WEEKDAYS[alarm.weekday ?? 1];
    return zh() ? `每${day} ${clock}` : `${day} at ${clock}`;
  }

  function syncForm(): void {
    const once = els.alarmCadence.value === "once";
    els.alarmAt.hidden = once;
    els.alarmDate.hidden = !once;
    els.alarmWeekday.hidden = els.alarmCadence.value !== "weekly";
  }

  async function render(): Promise<void> {
    const { alarms, timeZone } = await api<{ alarms: Alarm[]; timeZone: string }>("/v1/alarms");
    if (!alarms.length) {
      els.alarmList.replaceChildren(h("li", "alarm-empty", t("alarmEmpty")));
    } else {
      els.alarmList.replaceChildren(
        ...alarms.map((alarm) => {
          const li = h("li", `alarm-item ${alarm.status}`);
          const mark = h("span", "alarm-mark");
          mark.append(h("span", "", alarm.status === "armed" ? "◷" : alarm.status === "done" ? "✓" : "Ⅱ"));
          const main = h("div", "alarm-main");
          main.append(h("strong", "alarm-title", alarm.title), h("p", "alarm-goal", alarm.goal));
          main.append(h("div", "alarm-schedule", schedule(alarm)));
          if (alarm.status === "armed") main.append(h("div", "alarm-next", t("alarmNext", { time: new Date(alarm.nextAt).toLocaleString(zh() ? "zh-CN" : "en", { dateStyle: "medium", timeStyle: "short" }) })));
          if (alarm.lastNote) main.append(h("div", "alarm-note", alarm.lastNote));
          const actions = h("div", "alarm-actions");
          if (alarm.status !== "done") {
            const toggle = h("button", "small ghost", t(alarm.status === "paused" ? "alarmResume" : "alarmPause"));
            toggle.type = "button";
            toggle.onclick = async () => {
              await api(`/v1/alarms/${alarm.id}/${alarm.status === "paused" ? "resume" : "pause"}`, {});
              await render();
            };
            actions.append(toggle);
          }
          if (alarm.lastTaskId) {
            const open = h("button", "small ghost", t("alarmOpenLast"));
            open.type = "button";
            open.onclick = () => {
              closePanel();
              openConversation(alarm.lastTaskId!);
            };
            actions.append(open);
          }
          const del = h("button", "small ghost danger", t("alarmDelete"));
          del.type = "button";
          del.onclick = async () => {
            if (!confirm(t("alarmDeleteConfirm", { title: alarm.title }))) return;
            await api(`/v1/alarms/${alarm.id}/delete`, {});
            await render();
          };
          actions.append(del);
          li.append(mark, main, actions);
          return li;
        }),
      );
    }
    els.alarmMsg.textContent = t("alarmTimeZone", { zone: timeZone });
  }

  async function refresh(): Promise<void> {
    els.alarmMsg.textContent = "";
    syncForm();
    if (!els.alarmDate.value) els.alarmDate.value = localInput(new Date(Date.now() + 60 * 60_000));
    try {
      const plugin = await api<{ installed: boolean }>("/v1/market/alarms");
      els.alarmForm.hidden = !plugin.installed;
      if (!plugin.installed) {
        els.alarmList.replaceChildren(h("li", "alarm-empty", t("alarmPluginRequired")));
        return;
      }
      await render();
    } catch (error) {
      setPanelError(els.alarmMsg, error);
    }
  }

  els.alarmForm.onsubmit = (event) => event.preventDefault();
  els.alarmCadence.onchange = syncForm;
  els.alarmAdd.onclick = async () => {
    const title = els.alarmTitle.value.trim();
    const goal = els.alarmGoal.value.trim();
    if (!title || !goal) {
      els.alarmMsg.textContent = t("alarmRequired");
      return;
    }
    const cadence = els.alarmCadence.value;
    try {
      await api("/v1/alarms", {
        title,
        goal,
        cadence,
        at: cadence === "once" ? els.alarmDate.value : els.alarmAt.value || "09:00",
        weekday: Number(els.alarmWeekday.value),
        route: els.alarmRoute.value,
        effort: els.alarmEffort.value,
      });
      els.alarmTitle.value = "";
      els.alarmGoal.value = "";
      els.alarmMsg.textContent = t("alarmCreated");
      await render();
    } catch (error) {
      setPanelError(els.alarmMsg, error);
    }
  };

  function localize(): void {
    const selected = els.alarmWeekday.value || "1";
    els.alarmWeekday.replaceChildren(...WEEKDAYS.map((day, index) => new Option(zh() ? WEEKDAYS_ZH[index]! : day, String(index))));
    els.alarmWeekday.value = selected;
    els.alarmRoute.replaceChildren(...([["explore", "routeExplore"], ["build", "routeBuild"], ["operate", "routeOperate"]] as const).map(([value, key]) => new Option(t(key), value)));
    els.alarmEffort.replaceChildren(...([["quick", "effortQuick"], ["standard", "effortStd"], ["deep", "effortDeep"]] as const).map(([value, key]) => new Option(t(key), value)));
  }
  localize();
  onUiPrefsChange(() => {
    localize();
    if (isPageVisible()) void render();
  });

  return { refresh };
}
