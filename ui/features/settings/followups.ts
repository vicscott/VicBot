import type { Preferences } from "../../../src/followups";
import type { Section } from "../../core/feature";
import { path } from "../../core/router";
import { data } from "../../core/store";
import { api } from "../../core/connection";
import { tr } from "../../core/dom";
import { action, form, group, line, lines, loaded, toggle, type Loaded } from "../../core/kit";

type Settings = Preferences & { piWeb: boolean; piTools: string[]; deadlines: { task: string; due: number }[] };
export const followups: Section = {
  id: "followups",
  group: "skills",
  title: () => tr("主动跟进与联网", "Follow-ups and web"),
  when: (m) => m.you.scope === "full",
  mount: mountFollowups,
};
function mountFollowups(host: HTMLElement) {
  const tasks = () =>
    [...data.tasks.values()].filter(
      (t) =>
        !t.parentId &&
        !t.meta.mergedInto &&
        !t.meta.articleReading &&
        !t.meta.readingOwner &&
        t.status !== "cancelled" &&
        (t.meta.actorScope === "full" || t.meta.watch || t.meta.alarm),
    );
  const label = (id: string) => {
    const t = data.tasks.get(id);
    return t
      ? [t.meta.project, t.title || t.goal.slice(0, 80), new Date(t.createdAt).toLocaleDateString()].filter(Boolean).join(" · ")
      : tr("原任务（当前未加载）", "Previously selected task");
  };
  const options = (p: Settings, research: boolean): [string, string][] => {
    const ids = new Set(
      tasks()
        .filter((t) =>
          research
            ? t.web &&
              t.meta.project &&
              !t.meta.workspaceOnly &&
              !t.meta.readingSnapshot &&
              !t.meta.alarm &&
              !t.meta.watch &&
              t.meta.knowledgeOnly !== "1" &&
              t.meta.semanticKnowledgeOnly !== "1" &&
              t.meta.knowledgeMaintenance !== "1"
            : !p.project || t.meta.project === p.project,
        )
        .map((t) => t.id),
    );
    if (research && p.researchTask) ids.add(p.researchTask);
    return [
      ["", research ? tr("不追踪文献", "No literature tracking") : tr("选择任务", "Choose a task")],
      ...Array.from(ids, (id) => [id, label(id)] as [string, string]),
    ];
  };
  const save = async (body: Record<string, unknown>) => {
    const target=typeof body.researchTask==='string'&&body.researchTask?data.tasks.get(body.researchTask):null;
    if(target && target.meta.project!==body.project) throw Error(tr(`请将项目范围设为「${target.meta.project}」，或选择同一项目中的任务。`,`Set project scope to “${target.meta.project}” or choose a task in the current project.`));
    if(typeof body.due==='number' && (!Number.isFinite(body.due)||body.due<=Date.now()))throw Error(tr('请选择未来的时间。','Choose a future deadline.'));
    await api("/v1/followups", { method: "PUT", body });
    await view.reload();
  };
  const view: Loaded = loaded<Settings>(
    host,
    () => api("/v1/followups"),
    (p) => [
      group(
        tr("联网设置", "Web access"),
        "",
        lines(
          line(
            tr("限流时尝试 Ego-Lite", "Try Ego-Lite on rate limits"),
            tr(
              "允许在当前项目范围内为完全权限的联网请求打开公开网页。搜索词会发给 Google，浏览器可能使用已有登录。",
              "For full-access web requests in scope, open public pages or send the search to Google. The browser may share existing logins.",
            ),
            toggle("Ego-Lite", p.egoFallback, (egoFallback) => save({ egoFallback })),
          ),
        ),
      ),
      group(
        tr("主动跟进", "Proactive updates"),
        tr(
          "只在应用内提醒，不发外部消息。标准模式增加知识审核和监测变化，高频模式还会准备每日进度。",
          "In-app only. Standard includes Wiki reviews and watch changes. High adds a daily progress brief.",
        ),
        form(
          [
            {
              name: "level",
              label: tr("跟进级别", "Level"),
              value: p.level,
              options: [
                ["off", tr("关闭", "Off")],
                ["low", tr("截止与受阻", "Deadlines and blockers")],
                ["standard", tr("标准", "Standard")],
                ["high", tr("高频", "High")],
              ],
            },
            {
              name: "project",
              label: tr("项目范围（也用于浏览器重试）", "Project scope (also applies to browser retries)"),
              optional: true,
              value: p.project,
              placeholder: tr("全部项目", "All projects"),
            },
            {
              name: "researchTask",
              label: tr("跟进哪项联网任务", "Web research task"),
              hint: tr(
                "选择带项目名的联网任务，项目范围须与它一致。取消追踪时选择“不追踪文献”。",
                "Choose a web task and enter its project above. Select No literature tracking to stop.",
              ),
              options: options(p, true),
              when: (v) => v.level === "high",
              optional: true,
              value: p.researchTask,
            },
            {
              name: "publicQuery",
              label: tr("可公开的论文检索词", "Public paper query"),
              when: (v) => v.level === "high" && !!v.researchTask,
              value: p.publicQuery,
              maxLength: 300,
              hint: tr(
                "仅这些检索词会发给学术数据库。请勿填写私人资料。",
                "Only these search terms are sent to academic databases. Leave out private information.",
              ),
            },
            {
              when: (v) => v.level === "high" && !!v.researchTask,
              name: "suggestResearch",
              label: tr(
                "用模型比对研究记录和题录，仅在有依据时建议下一步",
                "Compare records and paper metadata with a model and suggest supported next steps",
              ),
              options: [
                ["no", tr("仅题录", "Metadata only")],
                ["yes", tr("启用研究建议", "Enable research suggestions")],
              ],
              value: p.suggestResearch ? "yes" : "no",
            },
            {
              when: (v) => v.level === "high" && !!v.researchTask,
              name: "lookupMinutes",
              label: tr("检索间隔（分钟）", "Lookup interval (minutes)"),
              type: "number",
              value: String(p.lookupMinutes),
            },
            {
              name: "dailyLimit",
              label: tr("每日提醒上限（0 表示不限）", "Daily reminders (0 for unlimited)"),
              type: "number",
              value: String(p.dailyLimit),
            },
            {
              name: "quietFrom",
              label: tr("免打扰开始小时（0–23）", "Quiet from (0–23)"),
              type: "number",
              value: String(p.quietFrom),
            },
            {
              name: "quietTo",
              label: tr("结束小时（相同则不静音）", "Quiet until (same hour disables)"),
              type: "number",
              value: String(p.quietTo),
            },
          ],
          tr("保存设置", "Save settings"),
          (v) =>
            save({
              level: v.level,
              project: v.project ?? "",
              ...(v.level === "high"
                ? {
                    researchTask: v.researchTask ?? "",
                    publicQuery: v.publicQuery ?? "",
                    suggestResearch: v.suggestResearch === "yes",
                    lookupMinutes: Number(v.lookupMinutes ?? p.lookupMinutes),
                  }
                : {}),
              quietFrom: Number(v.quietFrom),
              quietTo: Number(v.quietTo),
              dailyLimit: Number(v.dailyLimit),
            }),
        ),
        p.snoozeUntil > Date.now()
          ? action("small", tr("恢复跟进", "Resume updates"), () => save({ snoozeUntil: 0 }))
          : action("small", tr("暂停 24 小时", "Pause for 24 hours"), () => save({ snoozeUntil: Date.now() + 86400000 })),
      ),
      group(
        tr("任务截止时间", "Task deadlines"),
        p.level === "off"
          ? tr(
              "当前已关闭提醒。可以先保存截止时间，再开启跟进。",
              "Alerts are off. You can save a deadline now and turn follow-ups on later.",
            )
          : tr(
              "截止前一天、两小时内和逾期时提醒。免打扰时段内不提醒。",
              "Reminders arrive one day before, two hours before and after the deadline, outside quiet hours.",
            ),
        form(
          [
            { name: "task", label: tr("任务", "Task"), options: options(p, false), value: path()[2] ?? "" },
            { name: "due", type: "datetime-local", label: tr("截止时间", "Due") },
          ],
          tr("设置截止时间", "Set deadline"),
          (v) => save({ task: v.task, due: Date.parse(v.due!) }),
        ),
        ...p.deadlines.map((d) =>
          line(
            label(d.task),
            new Date(d.due).toLocaleString(),
            action("small", tr("移除", "Remove"), () => save({ task: d.task, due: null })),
          ),
        ),
      ),
    ],
  );
  return view;
}
