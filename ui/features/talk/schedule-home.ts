import type { Alarm, WatchView } from "../../../src/types";
import { api } from "../../core/connection";
import { button, errorText, h, icon, patch, toast, tr, type Entry } from "../../core/dom";
import type { View } from "../../core/feature";
import { go, href } from "../../core/router";
import { data, subscribe } from "../../core/store";
import { hostTime, rhythm } from "./watches";

interface ScheduleItem {
  key: string;
  kind: "watches" | "alarms";
  id: number;
  title: string;
  schedule: string;
  paused: boolean;
  done: boolean;
  lastTaskId?: string | null;
  canEdit: boolean;
}

const MAX_SHOWN = 4;

/**
 * Compact, actionable scheduled-services card living right on Talk home so
 * daily watches & alarms can be checked, opened, or paused/resumed in one tap.
 */
export function mountScheduleHome(host: HTMLElement): View & { reload(): void } {
  const section = h("section", "home-schedule");
  section.setAttribute("aria-label", tr("定时服务", "Scheduled services"));
  const head = h("div", "home-schedule-head");
  const body = h("div", "home-schedule-body");
  section.append(head, body);
  host.append(section);

  let alive = true;
  let turn = 0;
  let items: ScheduleItem[] = [];
  let loadedOnce = false;
  let loading = false;

  const hasWatches = () => data.meta?.you.scope === "full" && !!data.meta.capabilities.watches;
  const hasAlarms = () => data.meta?.plugins.alarms === true;
  const anyEnabled = () => hasWatches() || hasAlarms();

  const openPanel = (kind: "watches" | "alarms") => go("talk", "schedule", kind);

  const toggleItem = async (item: ScheduleItem, trigger: HTMLButtonElement) => {
    trigger.disabled = true;
    try {
      const verb = item.paused ? "resume" : "pause";
      await api(`/v1/${item.kind}/${item.id}/${verb}`, { body: {} });
      await load();
    } catch (err) {
      toast(errorText(err));
      trigger.disabled = false;
    }
  };

  const render = () => {
    const w = hasWatches();
    const a = hasAlarms();
    section.hidden = !w && !a;
    if (section.hidden) return;

    const activeCount = items.filter((item) => !item.paused && !item.done).length;
    const countText = activeCount > 0 ? tr(`${activeCount} 项运行中`, `${activeCount} active`) : items.length > 0 ? tr(`${items.length} 项已暂停`, `${items.length} paused`) : "";

    const primaryPanel: "watches" | "alarms" = w ? "watches" : "alarms";
    const manageBtns: HTMLElement[] = [];
    if (w && a) {
      manageBtns.push(button("small home-schedule-link", tr("关注", "Watches"), () => openPanel("watches")));
      manageBtns.push(button("small home-schedule-link", tr("提醒", "Alarms"), () => openPanel("alarms")));
    } else {
      manageBtns.push(button("small home-schedule-link", tr("管理", "Manage"), () => openPanel(primaryPanel), "plus"));
    }

    head.replaceChildren(
      h("div", "home-schedule-title", h("h2", "", tr("定时服务", "Schedules")), countText && h("span", "home-schedule-count", countText)),
      h("div", "home-schedule-actions", ...manageBtns),
    );

    if (!loadedOnce && loading) {
      body.replaceChildren(h("div", "home-schedule-loading", h("i", "ember")));
      return;
    }

    if (!items.length) {
      const emptyActions: HTMLElement[] = [];
      if (w) {
        const b = h(
          "button",
          "home-schedule-empty-row",
          h("span", "home-schedule-icon", icon("watches")),
          h("span", "home-schedule-empty-copy", h("strong", "", tr("定期关注", "Watches")), h("small", "", tr("按周或按天自动追踪研究动态", "Track evolving topics automatically"))),
          h("span", "home-schedule-chev", icon("chevron")),
        );
        b.type = "button";
        b.onclick = () => openPanel("watches");
        emptyActions.push(b);
      }
      if (a) {
        const b = h(
          "button",
          "home-schedule-empty-row",
          h("span", "home-schedule-icon", icon("alarms")),
          h("span", "home-schedule-empty-copy", h("strong", "", tr("定时提醒", "Alarms")), h("small", "", tr("到点自动新开任务并汇报结果", "Run scheduled tasks on your clock"))),
          h("span", "home-schedule-chev", icon("chevron")),
        );
        b.type = "button";
        b.onclick = () => openPanel("alarms");
        emptyActions.push(b);
      }
      body.replaceChildren(h("div", "home-schedule-card", ...emptyActions));
      return;
    }

    const list = body.querySelector<HTMLUListElement>("ul.home-schedule-list") ?? h("ul", "home-schedule-list");
    const visible = items.slice(0, MAX_SHOWN);
    const entries: Entry[] = visible.map((item) => ({
      key: item.key,
      sig: `${item.title}|${item.schedule}|${item.paused}|${item.done}|${item.lastTaskId ?? ""}`,
      make: () => {
        const pauseBtn = item.canEdit && !item.done
          ? button(
              "small home-schedule-toggle",
              item.paused ? tr("恢复", "Resume") : tr("暂停", "Pause"),
              (e) => {
                e.stopPropagation();
                void toggleItem(item, pauseBtn!);
              },
              item.paused ? "play" : "pause",
            )
          : null;
        const resultLink = item.lastTaskId
          ? Object.assign(h("a", "btn small home-schedule-open", tr("看结果", "Result")), { href: href("open", item.lastTaskId) })
          : null;

        const main = h(
          "button",
          "home-schedule-main",
          h("span", `home-schedule-icon${item.paused ? " is-paused" : ""}`, icon(item.kind)),
          h(
            "span",
            "home-schedule-info",
            h("strong", "", item.title),
            h("small", "", item.schedule),
          ),
        );
        main.type = "button";
        main.onclick = () => openPanel(item.kind);

        return h(
          "li",
          `home-schedule-row${item.paused ? " is-paused" : ""}`,
          main,
          h("div", "home-schedule-row-ops", resultLink, pauseBtn),
        );
      },
    }));
    patch(list, entries);

    const more = items.length > MAX_SHOWN
      ? button("small home-schedule-more", tr(`查看全部 ${items.length} 项定时服务`, `View all ${items.length} schedules`), () => openPanel(primaryPanel))
      : null;

    if (list.parentElement !== body) body.replaceChildren(h("div", "home-schedule-card", list), ...(more ? [more] : []));
    else {
      const existingMore = body.querySelector(".home-schedule-more");
      if (more && !existingMore) body.append(more);
      else if (more && existingMore) existingMore.replaceWith(more);
      else if (!more && existingMore) existingMore.remove();
    }
  };

  async function load(): Promise<void> {
    if (!anyEnabled()) {
      items = [];
      loadedOnce = true;
      render();
      return;
    }
    const mine = ++turn;
    loading = true;
    if (!loadedOnce) render();
    const next: ScheduleItem[] = [];
    const jobs: Promise<void>[] = [];
    const full = data.meta?.you.scope === "full";

    if (hasWatches()) {
      jobs.push(
        api<{ watches: WatchView[]; timeZone: string }>("/v1/watches")
          .then(({ watches, timeZone }) => {
            for (const w of watches) {
              const paused = w.status === "paused";
              next.push({
                key: `w-${w.id}`,
                kind: "watches",
                id: w.id,
                title: w.goal,
                schedule: paused
                  ? `${rhythm(w)} · ${tr("已暂停", "Paused")}`
                  : `${rhythm(w)} · ${tr("下次", "Next")} ${hostTime(w.nextAt, timeZone)}`,
                paused,
                done: false,
                lastTaskId: w.lastTaskId,
                canEdit: full,
              });
            }
          })
          .catch(() => {}),
      );
    }
    if (hasAlarms()) {
      jobs.push(
        api<{ alarms: Alarm[]; timeZone: string }>("/v1/alarms")
          .then(({ alarms, timeZone }) => {
            for (const a of alarms) {
              const paused = a.status === "paused";
              const done = a.status === "done";
              const whenText = a.cadence === "once" ? hostTime(a.nextAt, timeZone) : rhythm(a);
              next.push({
                key: `a-${a.id}`,
                kind: "alarms",
                id: a.id,
                title: a.title,
                schedule: done
                  ? `${whenText} · ${tr("已完成", "Done")}`
                  : paused
                    ? `${whenText} · ${tr("已暂停", "Paused")}`
                    : `${whenText} · ${tr("下次", "Next")} ${hostTime(a.nextAt, timeZone)}`,
                paused,
                done,
                lastTaskId: a.lastTaskId,
                canEdit: full,
              });
            }
          })
          .catch(() => {}),
      );
    }

    await Promise.all(jobs);
    if (!alive || mine !== turn) return;
    // Active items first, paused/done after
    next.sort((a, b) => Number(a.paused || a.done) - Number(b.paused || b.done));
    items = next;
    loadedOnce = true;
    loading = false;
    render();
  }

  let prevSig = "";
  const syncMeta = () => {
    const sig = `${hasWatches()}|${hasAlarms()}|${data.online}`;
    if (sig !== prevSig) {
      prevSig = sig;
      void load();
    } else {
      render();
    }
  };

  syncMeta();
  const stop = subscribe(syncMeta);
  return {
    reload: () => void load(),
    destroy() {
      alive = false;
      stop();
      section.remove();
    },
  };
}
