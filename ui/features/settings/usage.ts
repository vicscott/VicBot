import { folds } from "./folds";
import "./usage.css";
import { USAGE_PERIODS, type UsagePeriod, type UsageRequestRow, type UsageRequestsView, type UsageTotals, type UsageView } from "../../../src/types";
import { api } from "../../core/connection";
import { action as deed, choice, group, line, lines, loaded, save, select } from "../../core/kit";
import { button, clock, h, swap, thousands, tr, usd, when, type Kid } from "../../core/dom";
import type { Section } from "../../core/feature";
import { href } from "../../core/router";

const PERIOD: Record<UsagePeriod, () => string> = {
  day: () => tr("今天", "Today"),
  week: () => tr("近 7 天", "7 days"),
  month: () => tr("近 30 天", "30 days"),
  all: () => tr("全部", "All"),
};

/** An engine on a subscription reports no price. That is unknown, and must never read as free. */
const cost = (totals: UsageTotals) => (totals.costUnknownRuns && !totals.cost ? tr("未知", "Unknown") : `${totals.costUnknownRuns ? "≥ " : ""}${usd(totals.cost)}`);
const tokens = (totals: { input: number; output: number; cacheRead: number }) => tr(`读入 ${thousands(totals.input)}，写出 ${thousands(totals.output)}，缓存 ${thousands(totals.cacheRead)} tokens`, `${thousands(totals.input)} in, ${thousands(totals.output)} out, ${thousands(totals.cacheRead)} cached tokens`);
const runs = (n: number) => tr(`${n} 次运行`, `${n} ${n === 1 ? "run" : "runs"}`);

function length(ms: number | null): string {
  if (ms === null) return tr("进行中", "Running");
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return tr(`${seconds} 秒`, `${seconds}s`);
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? tr(`${minutes} 分 ${seconds % 60} 秒`, `${minutes}m ${seconds % 60}s`) : tr(`${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`, `${Math.floor(minutes / 60)}h ${minutes % 60}m`);
}

const figure = (label: string, value: string, note: string) => h("div", "figure", h("small", "", label), h("strong", "", value), h("p", "", note));

/** Every gap in the record is said on its own, so a reader can tell which one applies. */
function gaps(view: UsageView): string[] {
  const all = view.allTime;
  return [
    view.running ? tr(`${view.running} 次运行还在进行，结束后才计入。`, `${view.running} runs are still going and count once they end.`) : "",
    all.costUnknownRuns ? tr(`${all.costUnknownRuns} 次运行没有报告金额（例如订阅制引擎），所以金额是下限。`, `${all.costUnknownRuns} runs reported no price, as a subscription does, so the amount is a lower bound.`) : "",
    all.unreportedRuns ? tr(`${all.unreportedRuns} 次运行没有报告任何用量，不在合计里。`, `${all.unreportedRuns} runs reported no usage at all and are in none of these totals.`) : "",
    all.unknownRuns ? tr(`${all.unknownRuns} 次早期运行的记录可能不完整。`, `${all.unknownRuns} early runs may have incomplete records.`) : "",
    all.partialRuns ? tr(`${all.partialRuns} 次运行有一部分数值异常，已经排除。`, `${all.partialRuns} runs reported some implausible values, which were left out.`) : "",
    view.truncated ? tr(`只读取了最新的 ${view.runLimit.toLocaleString()} 条记录。`, `Only the newest ${view.runLimit.toLocaleString()} records were read.`) : "",
  ].filter(Boolean);
}

function limit({ cap }: UsageView): Kid {
  if (cap.problem) return h("p", "form-error", tr(`每日上限的配置有问题：${cap.problem}`, `The daily limit is misconfigured: ${cap.problem}`));
  if (cap.limitUsd === null) return h("p", "hint", tr("没有设置每日上限。在主机上设置 VICBOT_DAILY_CAP，记录的金额到达上限后就不再开始新的运行。", "There is no daily limit. Set VICBOT_DAILY_CAP on the host to stop new runs once the recorded amount reaches it."));
  const share = cap.limitUsd > 0 ? Math.min(1, cap.spentUsd / cap.limitUsd) : 1;
  const bar = h("i");
  bar.style.width = `${share * 100}%`;
  const at = clock(cap.resetsAt);
  return h(
    "div",
    `limit${cap.reached ? " reached" : ""}`,
    h("p", "", cap.reached ? tr(`今天用了 ${usd(cap.spentUsd)}，已到 ${usd(cap.limitUsd)} 的上限，${at} 后才会开始新的运行。`, `${usd(cap.spentUsd)} used today reaches the ${usd(cap.limitUsd)} limit. New runs wait until ${at}.`) : tr(`今天还能用 ${usd(cap.remainingUsd ?? 0)}，上限 ${usd(cap.limitUsd)}，${at} 重置。`, `${usd(cap.remainingUsd ?? 0)} left today of ${usd(cap.limitUsd)}. It resets at ${at}.`)),
    h("span", "limit-bar", bar),
    (!!cap.heldUsd || !!cap.reservedUsd) && h("p", "hint", tr(`其中 ${usd(cap.heldUsd)} 是为 ${cap.costUnknownRuns} 次金额未知的运行预留的，${usd(cap.reservedUsd)} 是正在进行的运行占用的。预留是上限，不是账单。`, `Of that, ${usd(cap.heldUsd)} is held for ${cap.costUnknownRuns} runs with an unknown price and ${usd(cap.reservedUsd)} for runs in progress. A hold is a ceiling, not a bill.`)),
    cap.truncated && h("p", "hint", tr("今天的记录太多，无法证明总额，所以不再开始新的运行。", "There are too many records today to prove the total, so no new runs start.")),
  );
}

function overview(view: UsageView): HTMLElement[] {
  const fold = folds();
  const notes = gaps(view);
  return [
    h("div", "figures", figure(tr("今天", "Today"), cost(view.today), `${runs(view.today.runs)}${tr("，", ", ")}${tokens(view.today)}`), figure(tr("累计", "All time"), cost(view.allTime), `${runs(view.allTime.runs)}${tr("，", ", ")}${tokens(view.allTime)}`)),
    (view.cap.problem || view.cap.reached || view.cap.truncated ? group : fold)(tr("每日上限", "Daily limit"), "", limit(view)),
    ...(notes.length ? [fold(tr("统计说明", "Reporting notes"), "", h("ul", "gaps", ...notes.map((text) => h("li", "", text))))] : []),
    fold(
      tr("用得最多的对话", "Where it went"),
      view.rootsTruncated ? tr(`按金额列出前 ${view.byRoot.length} 个，共 ${view.roots} 个。`, `The top ${view.byRoot.length} of ${view.roots}, by recorded cost.`) : "",
      view.byRoot.length
        ? lines(
            ...view.byRoot.map((root) => {
              const link = h("a", "", root.title);
              link.href = href("open", root.rootId);
              return line(link, `${runs(root.runs)}${tr("，", ", ")}${thousands(root.input + root.output)} tokens`, h("b", "amount", root.costUnknownRuns && !root.cost ? "—" : `${root.costUnknownRuns ? "≥ " : ""}${usd(root.cost)}`));
            }),
          )
        : h("p", "hint", tr("还没有完成的运行。", "No finished runs yet.")),
    ),
  ];
}

const OUTCOME: Record<string, [string, string]> = {
  pass: ["通过", "Passed"], rework: ["返工", "Rework"], human: ["交给人", "Asked a person"], handoff: ["转交", "Handed off"],
  cancelled: ["已取消", "Cancelled"], stopped: ["已停止", "Stopped"], auth: ["登录失效", "Signed out"], budget: ["超出预算", "Over budget"], limit: ["到达上限", "Hit a limit"], error: ["出错", "Error"],
};
const outcomeText = (row: { outcome: string | null; running?: boolean }) => (row.running ? tr("进行中", "Running") : row.outcome === null ? "—" : OUTCOME[row.outcome] ? tr(...OUTCOME[row.outcome]!) : row.outcome);

function csv(rows: UsageRequestRow[]): string {
  const cell = (value: string | number | null) => {
    // A title that starts like a formula must stay a title when a spreadsheet opens the file.
    const text = value === null ? "" : typeof value === "string" && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [
    "time,conversation,harness,model,purpose,effort,outcome,input,output,cache_read,cost,cost_reported,ms,run_id",
    ...rows.map((row) =>
      [new Date(row.endedAt ?? row.startedAt).toISOString(), row.title, row.harness, row.model, row.purpose, row.effort, row.outcome, row.usage.input, row.usage.output, row.usage.cacheRead, row.costReported === "reported" ? row.usage.cost : "", row.costReported, row.ms, row.id].map(cell).join(","),
    ),
  ].join("\n");
}

/** One row per run, so a total can always be opened into what made it. */
function mountRuns(host: HTMLElement): { destroy(): void } {
  const query = { period: "day" as UsagePeriod, q: "", harness: "", outcome: "" };
  let rows: UsageRequestRow[] = [];
  let turn = 0;
  const search = h("input", "field");
  search.type = "search";
  search.placeholder = search.ariaLabel = tr("搜索对话、引擎或模型", "Search conversations, engines, models");
  const filters = h("div", "tools");
  const body = h("div", "runs");
  host.append(choice<UsagePeriod>("period", tr("每次运行", "Every run"), USAGE_PERIODS.map((key) => [key, PERIOD[key]()]), query.period, (next) => {
    query.period = next;
    void load();
  }), h("div", "tools filters", search, filters), body);

  const load = async (more = false) => {
    const mine = ++turn;
    const params = new URLSearchParams({ ...query, offset: String(more ? rows.length : 0) });
    for (const [key, value] of [...params]) if (!value) params.delete(key);
    const view = await api<UsageRequestsView>(`/v1/usage/requests?${params}`).catch((err: Error) => err);
    if (mine !== turn) return;
    if (view instanceof Error) return swap(body, h("p", "form-error", view.message));
    rows = more ? [...rows, ...view.rows] : view.rows;
    // Only what the period holds is offered, and a choice that vanished with it is dropped.
    if (!view.harnesses.includes(query.harness)) query.harness = "";
    if (!view.outcomes.some((item) => item.value === query.outcome)) query.outcome = "";
    swap(
      filters,
      select(tr("引擎", "Engine"), [["", tr("全部引擎", "All engines")], ...view.harnesses.map((id): [string, string] => [id, id])], query.harness, (next) => {
        query.harness = next;
        return load();
      }),
      select(tr("结果", "Outcome"), [["", tr("全部结果", "All outcomes")], ...view.outcomes.map((item): [string, string] => [item.value, `${outcomeText({ outcome: item.value })} ${item.n}`])], query.outcome, (next) => {
        query.outcome = next;
        return load();
      }),
      button("", tr("导出 CSV", "Export CSV"), () => save(`vicbot-usage-${query.period}-${new Date().toISOString().slice(0, 10)}.csv`, new Blob(["\ufeff", csv(rows)], { type: "text/csv;charset=utf-8" })), "download"),
    );
    const heads: [string, string][] = [["", tr("时间", "Time")], ["", tr("对话", "Conversation")], ["", tr("引擎", "Engine")], ["num", "Tokens"], ["num", tr("费用", "Cost")], ["num", tr("用时", "Length")], ["", tr("结果", "Outcome")]];
    const cell = (label: string, cls: string, ...kids: Kid[]) => {
      const node = h("td", cls, ...kids);
      node.dataset.label = label;
      return node;
    };
    swap(
      body,
      rows.length > 0 &&
        h(
          "table",
          "table",
          h("thead", "", h("tr", "", ...heads.map(([cls, text]) => h("th", cls, text)))),
          h(
            "tbody",
            "",
            ...rows.map((row) => {
              const link = h("a", "", row.title);
              link.href = href("open", row.rootId);
              const at = row.endedAt ?? row.startedAt;
              const day = when(at);
              return h(
                "tr",
                "",
                cell(heads[0]![1], "", day === clock(at) ? day : `${day} ${clock(at)}`),
                cell(heads[1]![1], "title", link),
                cell(heads[2]![1], "", row.harness, row.model !== null && h("small", "", row.model)),
                cell(heads[3]![1], "num", row.reported === "none" ? "—" : thousands(row.usage.input + row.usage.output)),
                cell(heads[4]![1], "num", row.costReported === "reported" ? usd(row.usage.cost) : "—"),
                cell(heads[5]![1], "num", length(row.ms)),
                cell(heads[6]![1], "", outcomeText(row)),
              );
            }),
          ),
        ),
      h("p", "hint", !view.total ? tr("这段时间没有运行。", "Nothing ran in this period.") : !view.matched ? tr("没有符合条件的运行。", "No run matches.") : tr(`列出 ${rows.length} 条，共 ${view.matched} 条。“—”表示引擎没有报告。`, `Showing ${rows.length} of ${view.matched}. A dash means the engine reported nothing.`)),
      rows.length < view.matched && deed("", tr("再看一些", "Show more"), () => load(true)),
    );
  };
  let pause: Timer | undefined;
  search.oninput = () => {
    clearTimeout(pause);
    pause = setTimeout(() => {
      query.q = search.value.trim();
      void load();
    }, 220);
  };
  void load();
  return {
    destroy() {
      turn++;
      clearTimeout(pause);
    },
  };
}

export const usage: Section = {
  id: "usage",
  group: "host",
  title: () => tr("用量", "Usage"),
  when: (meta) => meta.capabilities.usage === true,
  mount(host) {
    const top = h("div", "section");
    const every = h("section", "group");
    const history = folds()(tr("运行明细", "Run history"), "", every);
    host.append(top, history);
    const figures = loaded(top, () => api<UsageView>("/v1/usage"), overview);
    let table: ReturnType<typeof mountRuns> | undefined;
    history.addEventListener("toggle", () => {
      if (history.open && history.isConnected) table ??= mountRuns(every);
    });
    return {
      destroy() {
        figures.destroy();
        table?.destroy();
      },
    };
  },
};
