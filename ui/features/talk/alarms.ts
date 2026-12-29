import type { Alarm } from "../../../src/types";
import { api } from "../../core/connection";
import { h, toast, tr } from "../../core/dom";
import type { HomePanel } from "../../core/feature";
import { action, confirmed, form, group, line, lines, loaded } from "../../core/kit";
import { href } from "../../core/router";
import { data } from "../../core/store";
import { EFFORT, ROUTE } from "../settings/engines";
import { dayOptions, hostTime, rhythm } from "./watches";

/** A date field knows no zone and the host reads it by its own clock, so it is filled in the host's time. */
export const wallClock = (ts: number, timeZone: string): string => new Date(ts).toLocaleString("sv", { timeZone, dateStyle: "short", timeStyle: "short" }).replace(" ", "T");

/** Fields that do not fit the chosen rhythm are not in the form, so they are not sent either. */
export const newAlarm = ({ title, goal, cadence, weekday, at, date, route, effort }: Record<string, string>) => ({ title, goal, cadence, at: cadence === "once" ? date : at, route, effort, ...(weekday && { weekday: Number(weekday) }) });

const options = (names: Record<string, () => string>) => Object.entries(names).map(([key, name]): [string, string] => [key, name()]);

export const alarms: HomePanel = {
  id: "alarms",
  icon: "alarms",
  title: () => tr("提醒", "Alarms"),
  when: (meta) => meta.plugins.alarms === true,
  mount(host) {
    const full = data.meta?.you.scope === "full";
    const top = h("div");
    host.append(top);

    const alarmLine = (alarm: Alarm, timeZone: string) => {
      const paused = alarm.status === "paused";
      const next = hostTime(alarm.nextAt, timeZone);
      const change = async (verb: string) => {
        await api(`/v1/alarms/${alarm.id}/${verb}`, { body: {} });
        await list.reload();
      };
      const state = paused ? tr("已暂停", "paused") : alarm.status === "done" ? tr("已完成", "done") : alarm.cadence !== "once" && tr(`下次 ${next}`, `next ${next}`);
      return line(
        alarm.title,
        [[alarm.cadence === "once" ? next : rhythm(alarm), state].filter(Boolean).join(tr("，", ", ")) + tr("。", "."), alarm.lastNote, alarm.goal].filter(Boolean).join(" "),
        alarm.lastTaskId && Object.assign(h("a", "", tr("上次任务", "Last task")), { href: href("open", alarm.lastTaskId) }),
        full && alarm.status !== "done" && action("small", paused ? tr("恢复", "Resume") : tr("暂停", "Pause"), () => change(paused ? "resume" : "pause")),
        full && confirmed("small danger", tr("删除", "Delete"), tr("再点一次删除", "Press again to delete"), () => change("delete")),
      );
    };

    const create = h("details", "setting-fold", h("summary", "", tr("新建提醒", "New alarm")));
    const add = form(
      [
        { name: "title", label: tr("标题", "Title"), maxLength: 160, placeholder: tr("每周文献回顾", "Weekly literature review") },
        { name: "goal", label: tr("让 VicBot 做什么？", "What should VicBot do?"), rows: 3, maxLength: 4000, placeholder: tr("总结过去一周单细胞基因组学的新论文，并给出出处。", "Summarize the past week's papers in single-cell genomics, with sources.") },
        { name: "cadence", label: tr("重复", "Repeat"), options: [["weekly", tr("每周", "Weekly")], ["daily", tr("每天", "Daily")], ["once", tr("仅一次", "Once")]] },
        { name: "weekday", label: tr("星期", "Day"), options: dayOptions(), when: (values) => values.cadence === "weekly" },
        { name: "at", label: tr("时间", "Time"), type: "time", value: "10:00", when: (values) => values.cadence !== "once" },
        { name: "date", label: tr("日期和时间", "Date and time"), type: "datetime-local", when: (values) => values.cadence === "once" },
        { name: "route", label: tr("任务类型", "Kind of task"), options: options(ROUTE) },
        { name: "effort", label: tr("投入程度", "Effort"), options: options(EFFORT) },
      ],
      tr("创建提醒", "Create alarm"),
      async (values) => {
        await api("/v1/alarms", { body: newAlarm(values) });
        for (const name of ["title", "goal"]) (add.elements.namedItem(name) as HTMLInputElement).value = "";
        create.open = false;
        toast(tr("提醒已创建。", "Alarm created."));
        await list.reload();
      },
    );
    const date = add.querySelector<HTMLInputElement>("[name=date]")!;
    if (full) {
      create.append(group("", tr("到时间后，VicBot 会新开一个对话执行任务。", "VicBot starts a new conversation when the alarm is due."), add));
      host.append(create);
    }

    const list = loaded(top, () => api<{ alarms: Alarm[]; timeZone: string }>("/v1/alarms"), ({ alarms: all, timeZone }) => {
      // The host's zone is known only now. A date the person has already picked stays.
      date.min = wallClock(Date.now(), timeZone);
      date.value ||= wallClock(Date.now() + 3_600_000, timeZone);
      return group(
        `${tr("已设置的提醒", "Your alarms")} · ${all.length}`,
        tr(`主机时区 · ${timeZone}`, `Host time zone · ${timeZone}`) + (full ? "" : tr("要新建或修改，请用有完全权限的设备。", " Use a device with full access to add or change one.")),
        all.length ? lines(...all.map((alarm) => alarmLine(alarm, timeZone))) : h("p", "hint", tr("还没有提醒。", "No alarms yet.")),
      );
    });
    return list;
  },
};
