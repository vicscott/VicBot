import "./brief.css";
import { api } from "../../core/connection";
import { errorText, h, patch, tr, when } from "../../core/dom";
import type { Panel } from "../../core/feature";
import { data, readable } from "../../core/store";
import { markdown } from "../../markdown";
import { rule } from "../task/rule";
import { followTeam, type Team } from "../task/team";

type Version = Team["workorder"];

/** An amendment is a wish until the plan has taken it in, and the page must say which. */
const AMENDMENT: Record<string, () => string> = {
  pending: () => tr("等待重新规划", "Waiting for a new plan"),
  scheduled: () => tr("正在重新规划", "Being planned"),
  applied: () => tr("已纳入计划", "In the plan"),
};

function sheet(version: Version, previous: Version | undefined, edited: boolean): HTMLElement {
  const known = new Set(previous?.requirements.map((item) => item.noteId));
  const section = (label: string, source: string, items: (string | HTMLElement)[]) =>
    items.length > 0 && h("section", "clause", h("header", "", h("h3", "", label), h("small", "", source)), h("div", "", ...items.map((item) => (typeof item === "string" ? markdown(readable(item)) : item))));
  const you = tr("来自你", "From you");
  const host = tr("VicBot 的理解", "VicBot's reading");
  const contract = edited ? tr('已修改','Edited') : tr('任务要求','Task requirements');
  return h(
    "article",
    "sheet-of-work",
    section(tr("目标", "Goal"), you, [version.originalGoal]),
    version.goal !== version.originalGoal && section(tr("复述", "Restated"), host, [version.goal]),
    section(
      tr("补充要求", "Added requirements"),
      you,
      version.requirements.map((item) => {
        const row = h("p", "", readable(item.text), h("span", "tag", AMENDMENT[item.state]?.() ?? item.state));
        if (previous && !known.has(item.noteId)) row.classList.add("added");
        return row;
      }),
    ),
    section(tr('验收要求','Acceptance criteria'), contract, version.constraints),
    section(tr("交付物", "Deliverables"), contract, version.deliverables),
    section(tr("验收标准", "Acceptance"), contract, version.acceptance.map(rule)),
    section(tr("假设", "Assumptions"), host, version.assumptions),
    section(tr("待确认", "Open questions"), host, version.questions),
  );
}

export const brief: Panel = {
  id: "brief",
  title: () => tr("说明", "Brief"),
  icon: "record",
  worlds: ["task"],
  mount(host, context) {
    const line = h("ol", "versions");
    const page = h("div", "");
    host.append(line, page);
    let versions: Version[] = [];
    let chosen: number | null = null;
    let loaded = 0;

    const draw = () => {
      const at = versions.findIndex((version) => version.revision === (chosen ?? versions.at(-1)?.revision));
      patch(line, versions.map((version, i) => ({
        key: String(version.revision),
        sig: String(i === at),
        make: () => {
          const pick = h("button", "", h("b", "", `v${version.revision}`), h("time", "", when(version.createdAt)));
          pick.onclick = () => {
            chosen = i === versions.length - 1 ? null : version.revision;
            draw();
          };
          if (i === at) pick.setAttribute("aria-current", "true");
          return h("li", "", pick);
        },
      })));
      const version = versions[at];
      if (version) patch(page, [{ key: "sheet", sig: String(version.revision), make: () => sheet(version, versions[at - 1], data.tasks.get(context.conversation.taskId!)?.contractTier === "edited") }]);
    };
    const load = async () => {
      const revision = feed.team?.workorder.revision ?? 0;
      if (!revision || revision === loaded) return;
      loaded = revision;
      try {
        versions = (await api<{ versions: Version[] }>(`/v1/conversations?id=${encodeURIComponent(context.conversation.id)}&view=brief`)).versions;
        draw();
      } catch (err) {
        loaded = 0;
        page.replaceChildren(h("p", "hint", errorText(err)));
      }
    };
    const feed = followTeam(context.conversation.taskId!, () => void load());
    void load();
    return { destroy: () => feed.stop() };
  },
};
