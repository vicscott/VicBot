import type { Alarm, Watch, WatchChange, WatchSourceMemory, WatchSourceMemoryEntry, WatchView } from "../../../src/types";
import { api } from "../../core/connection";
import { button, h, toast, tr, when } from "../../core/dom";
import type { HomePanel } from "../../core/feature";
import { action, confirmed, dialog, form, group, line, lines, loaded, outside } from "../../core/kit";
import { href } from "../../core/router";
import { data } from "../../core/store";

const pad = (n: number) => String(n).padStart(2, "0");
/** Sunday is 0, as the host counts. */
const days = () => tr("周日 周一 周二 周三 周四 周五 周六", "Sunday Monday Tuesday Wednesday Thursday Friday Saturday").split(" ");
/** The week as people read it, from Monday on. */
export const dayOptions = (): [string, string][] => [1, 2, 3, 4, 5, 6, 0].map((day): [string, string] => [String(day), days()[day]!]);

export function rhythm({ cadence, atMinute, weekday }: Pick<Alarm, "cadence" | "atMinute" | "weekday">): string {
  const at = `${pad(Math.floor(atMinute / 60))}:${pad(atMinute % 60)}`;
  const day = days()[weekday ?? 0];
  return cadence === "daily" ? tr(`每天 ${at}`, `Every day at ${at}`) : tr(`每${day} ${at}`, `Every ${day} at ${at}`);
}

/** The host's clock starts these, so its zone is the one shown, wherever this page is open. */
export const hostTime = (ts: number, timeZone: string): string => new Date(ts).toLocaleString(tr("zh-CN", "en"), { timeZone, dateStyle: "medium", timeStyle: "short", hourCycle: "h23" });

const share = (part: number, claims: number) => (claims ? `${Math.round(part * 100)}%` : tr("无", "none"));
const changeText = (change: WatchChange): string =>
  tr(
    `和上一次相比：新引用 ${change.newCount} 个来源，不再引用 ${change.droppedCount} 个，有出处的说法 ${share(change.coverageBefore, change.claimsBefore)} → ${share(change.coverageAfter, change.claimsAfter)}。`,
    `Since the run before: ${change.newCount} new sources, ${change.droppedCount} no longer cited, claims with a source ${share(change.coverageBefore, change.claimsBefore)} → ${share(change.coverageAfter, change.claimsAfter)}.`,
  );

export function sourcesText({ runs, distinct, recurring, newCount, absentCount, returnedCount }: WatchSourceMemory): string {
  if (!runs) return tr("还没有跑完过。", "No run has finished yet.");
  if (!distinct) return tr("跑完的几次都没有引用来源。", "No finished run has cited a source.");
  // One run has nothing to be compared with, and every source would only be called new.
  if (runs === 1) return tr(`只跑完过一次，引用了 ${distinct} 个来源。`, `Sources cited in the only finished run: ${distinct}.`);
  const parts = [
    recurring && tr(`${recurring} 个反复出现`, `${recurring} recurring`),
    newCount && tr(`${newCount} 个是最近一次新增`, `${newCount} new in the latest run`),
    absentCount && tr(`${absentCount} 个最近一次没有引用`, `${absentCount} missing from the latest run`),
    returnedCount && tr(`${returnedCount} 个隔了一段又出现`, `${returnedCount} back after a gap`),
  ].filter(Boolean);
  return [tr(`最近 ${runs} 次一共引用过 ${distinct} 个来源`, `${distinct} sources cited in the last ${runs} finished runs`), ...parts].join(tr("，", ", ")) + tr("。", ".");
}

const seenText = (entry: WatchSourceMemoryEntry) =>
  entry.newThisRun ? tr("最近一次新增", "New in the latest run") : entry.returned ? tr("又出现了", "Back again") : entry.current ? tr("最近一次引用了", "Cited in the latest run") : tr(`已经 ${entry.missed} 次没有引用`, `Not cited for ${entry.missed} runs`);

function showSources(watch: Watch): void {
  const box = h("div");
  dialog(tr("引用过的来源", "Sources it has cited"), h("p", "hint", watch.goal), box);
  loaded(box, () => api<WatchSourceMemory>(`/v1/watches/${watch.id}/sources`), (memory) =>
    group(
      "",
      sourcesText(memory),
      memory.sources.length > 0 &&
        lines(...memory.sources.map((entry) => line(outside(entry.url, entry.url), [seenText(entry), tr(`${memory.runs} 次里有 ${entry.seen} 次`, `${entry.seen} of ${memory.runs} runs`), tr(`${when(entry.firstAt)} 到 ${when(entry.lastAt)}`, `${when(entry.firstAt)} to ${when(entry.lastAt)}`)].join(" · ")))),
      memory.truncated && h("p", "hint", tr(`列出 ${memory.sources.length} 个，共 ${memory.distinct} 个。`, `Showing ${memory.sources.length} of ${memory.distinct}.`)),
    ),
  );
}

/** A plan for every day has no weekday, and then the form holds none either. */
export const newWatch = ({ goal, cadence, weekday, at, delivery }: Record<string, string>) => ({ goal, cadence, at, delivery: delivery ?? "none", ...(weekday && { weekday: Number(weekday) }) });

export const watches: HomePanel = {
  id: "watches",
  icon: "watches",
  title: () => tr("定期关注", "Watches"),
  when: (meta) => meta.you.scope === "full" && !!meta.capabilities.watches,
  mount(host) {
    const telegram = !!data.meta?.telegram;
    const top = h("div");

    const watchLine = (watch: WatchView, timeZone: string) => {
      const paused = watch.status === "paused";
      const sends = watch.delivery === "telegram";
      const change = async (verb: string, body: object = {}) => {
        await api(`/v1/watches/${watch.id}/${verb}`, { body });
        await list.reload();
      };
      const notes = [
        [rhythm(watch), paused ? tr("已暂停", "paused") : tr(`下次 ${hostTime(watch.nextAt, timeZone)}`, `next ${hostTime(watch.nextAt, timeZone)}`)].join(tr("，", ", ")) + tr("。", "."),
        sends && tr("结果也发到 Telegram。", "Reports also go to Telegram."),
        watch.change && changeText(watch.change),
        watch.lastNote,
      ];
      return line(
        watch.goal,
        notes.filter(Boolean).join(" "),
        watch.lastTaskId && Object.assign(h("a", "", tr("上次结果", "Last run")), { href: href("open", watch.lastTaskId) }),
        watch.lastTaskId && button("small", tr("来源", "Sources"), () => showSources(watch)),
        telegram && action("small", sends ? tr("不再发到 Telegram", "Stop sending to Telegram") : tr("也发到 Telegram", "Also send to Telegram"), () => change("delivery", { delivery: sends ? "none" : "telegram" })),
        action("small", paused ? tr("恢复", "Resume") : tr("暂停", "Pause"), () => change(paused ? "resume" : "pause")),
        confirmed("small danger", tr("删除", "Delete"), tr("再点一次删除", "Press again to delete"), () => change("delete")),
      );
    };

    const create = h("details", "setting-fold", h("summary", "", tr("新建关注", "New watch")));
    const add = form(
      [
        { name: "goal", label: tr("要反复查的问题", "Question to check again"), rows: 3, maxLength: 2000, placeholder: tr("例如：ABCD 队列的数据申请规则有什么变化？", "For example: what changed in the ABCD cohort access policy?") },
        { name: "cadence", label: tr("多久一次", "How often"), options: [["weekly", tr("每周", "Every week")], ["daily", tr("每天", "Every day")]] },
        { name: "weekday", label: tr("星期", "Day"), options: dayOptions(), when: (values) => values.cadence === "weekly" },
        { name: "at", label: tr("时间", "Time"), type: "time", value: "09:00" },
        ...(telegram ? [{ name: "delivery", label: tr("结果发到哪里", "Where reports go"), options: [["none", tr("只在 VicBot 里", "Only in VicBot")], ["telegram", tr("也发到 Telegram 里所有许可的聊天", "Also to every allowed Telegram chat")]] as [string, string][] }] : []),
      ],
      tr("开始关注", "Start watching"),
      async (values) => {
        const watch = await api<Watch>("/v1/watches", { body: newWatch(values) });
        // Only the question is used up. The time may well serve the next one too.
        add.querySelector("textarea")!.value = "";
        create.open = false;
        toast(tr(`已添加：${rhythm(watch)}。`, `Added: ${rhythm(watch)}.`));
        await list.reload();
      },
    );
    create.append(group("", tr("每次检查后，VicBot 会在新对话里报告结果。", "Each check reports its findings in a new conversation."), add));
    host.append(top, create);

    const list = loaded(top, () => api<{ watches: WatchView[]; timeZone: string }>("/v1/watches"), ({ watches: all, timeZone }) =>
      group(
        `${tr("已设置的关注", "Your watches")} · ${all.length}`,
        tr(`主机时区 · ${timeZone}`, `Host time zone · ${timeZone}`),
        all.length ? lines(...all.map((watch) => watchLine(watch, timeZone))) : h("p", "hint", tr("还没有。在下面添加一个。", "None yet. Add one below.")),
      ),
    );
    return list;
  },
};
