import { api } from "../../core/connection";
import { button, h, tr } from "../../core/dom";
import { action, dialog, form, loaded, ask } from "../../core/kit";
import { go } from "../../core/router";
import { subscribe, conversationOfTask } from "../../core/store";
import type { objectives } from "../../../src/objectives";

type Plan = ReturnType<typeof objectives>[number];
type Step = Plan["stages"][number];
const url = "/v1/objectives";
const split = (v: string) =>
  v
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
function state(s: Step) {
  if (s.state === "blocked" || s.state === "question") {
    const reasons: Record<string, string> = {
      dispatch: tr("任务未能创建，请检查阶段设置后重试", "Could not create task. Check the stage settings before retrying."),
      approval: tr("等待本人批准", "Awaiting your approval"),
      auth: tr("需要登录或重新授权", "Sign-in or renewed access required"),
      browser: tr("需要浏览器确认", "Browser confirmation required"),
      review: tr("核验尚未完成", "Review pending"),
      harness: tr("等待可用的执行器", "Waiting for an executor"),
      budget: tr("任务预算已用完", "Task budget exhausted"),
      "daily-cap": tr("等待每日预算恢复", "Waiting for daily budget reset"),
      cancelled: tr("已取消", "Cancelled"),
    };
    const reason = reasons[s.reason ?? ""];
    if (reason) return reason;
  }
  const labels = {
    ready: tr("待开始", "Ready"),
    scheduled: tr("等待开始时间", "Scheduled"),
    waiting: tr("等待分阶段成果", "Waiting for stages"),
    running: s.reason === "waiting_timer" ? tr("等待自动恢复", "Waiting to retry") : tr("进行中", "Running"),
    question: tr("需要你回答", "Needs your answer"),
    blocked: tr("暂时受阻", "Blocked"),
    stale: tr("依据已变，需复核", "Evidence changed"),
    verified: tr("已验收", "Verified"),
  };
  return labels[s.state];
}
export function mountObjectives(host: HTMLElement) {
  async function change(body: object) {
    await api(url, { body });
    await view.reload();
  }
  function create() {
    const stages = h("div", "objective-inputs");
    function append() {
      const goal = h("textarea", "field"),
        criteria = h("textarea", "field"),
        after = h("input", "field");
      for (const el of [goal, criteria]) {
        el.rows = 2;
        el.required = true;
      }
      goal.maxLength = 4000;
      after.type = "datetime-local";
      const row = h(
        "section",
        "objective-stage",
        h("label", "", tr("阶段任务", "Stage"), goal),
        h("label", "", tr("阶段验收要求，每行一项", "Stage criteria, one per line"), criteria),
        h("label", "", tr("最早开始时间（可选）", "Earliest start (optional)"), after),
        button("small", tr("移除", "Remove"), () => row.remove()),
      );
      stages.append(row);
    }
    const fields = form(
      [
        { name: "project", label: tr("项目", "Project"), maxLength: 100 },
        { name: "goal", label: tr("最终要交付什么？", "Overall deliverable"), rows: 3, maxLength: 4000 },
        { name: "criteria", label: tr("整体验收要求，每行一项", "Overall criteria, one per line"), rows: 2 },
      ],
      tr("授权并开始", "Authorize and start"),
      async (v) => {
        const parts = Array.from(stages.querySelectorAll("section"), (row, i) => {
          const [goal, criteria] = row.querySelectorAll("textarea");
          const after = row.querySelector("input")!.value;
          return {
            key: `part-${i + 1}`,
            parent: "root",
            goal: goal!.value.trim(),
            criteria: split(criteria!.value),
            ...(after ? { after: new Date(after).getTime() } : {}),
          };
        });
        await change({
          op: "create",
          project: v.project,
          stages: [{ key: "root", goal: v.goal, criteria: split(v.criteria!) }, ...parts],
        });
        sheet.close();
      },
    );
    fields.querySelector("footer")!.before(stages, button("small", tr("添加阶段", "Add stage"), append));
    const sheet = dialog(
      tr("新建长期目标", "New long-term goal"),
      h(
        "p",
        "hint",
        tr(
          "每个阶段都会独立执行，全部通过后再汇总并验收总目标。使用当前模型和可访问的项目资料，会消耗模型用量。不启用公开联网、可选插件或文件写入。",
          "Each stage runs independently. After all pass, VicBot reviews the combined result. Uses the current model and accessible project context, with model usage. No public web, optional tools or file writing.",
        ),
      ),
      fields,
    );
    sheet.classList.add("task-create");
  }
  function edit(p: Plan, s: Step) {
    const sheet = dialog(
      tr("修订目标", "Revise goal"),
      h(
        "p",
        "hint",
        tr(
          "将重新执行这一阶段、下级阶段和上级汇总。其他分支的结果会保留。请先停止受影响的在途任务。",
          "This reruns the stage, its descendants and parent summaries. Other branches are preserved. Stop affected work first.",
        ),
      ),
      form(
        [
          { name: "goal", label: tr("目标", "Goal"), rows: 3, value: s.goal, maxLength: 4000 },
          { name: "criteria", label: tr("验收要求", "Criteria"), rows: 3, value: s.criteria.join("\n") },
        ],
        tr("保存修订", "Save revision"),
        async (v) => {
          await change({ op: "revise", id: p.id, revision: p.revision, key: s.key, goal: v.goal, criteria: split(v.criteria!) });
          sheet.close();
        },
      ),
    );
  }
  const opened = new Set<string>();
  function render(p: Plan) {
    const root = p.stages.find((s) => !s.parent)!;
    const item = h(
      "details",
      "objective-item",
      h(
        "summary",
        "",
        h("strong", "", p.project),
        h(
          "span",
          "",
          p.paused
            ? tr("已暂停派工", "Dispatch paused")
            : p.complete
              ? tr("整体已验收", "Fully verified")
              : tr("整体未完成", "Overall goal open"),
        ),
        h("p", "", root.goal),
      ),
      h(
        "div",
        "review-actions",
        !p.complete &&
          action("small", p.paused ? tr("恢复派工", "Resume dispatch") : tr("暂停派工", "Pause dispatch"), () =>
            change({ op: p.paused ? "resume" : "pause", id: p.id, revision: p.revision }),
          ),
        h("small", "hint", tr("暂停只影响新阶段，已启动的任务仍可继续。", "Pausing stops new stages only. Active work continues.")),
      ),
      ...p.stages.map((s) =>
        h(
          "section",
          "objective-stage",
          h("strong", "", s.parent ? s.goal : tr("整体验收", "Overall review")),
          h("span", "", state(s)),
          h("ul", "", ...s.criteria.map((c) => h("li", "", c))),
          s.state === "scheduled" && s.after !== undefined && h("time", "", new Date(s.after).toLocaleString()),
          h(
            "div",
            "review-actions",
            s.task && button("small", tr("打开任务", "Open task"), () => go("task", conversationOfTask(s.task!))),
            button("small", tr("修订", "Revise"), () => edit(p, s)),
            !s.pending.length &&
              ["stale", "blocked"].includes(s.state) &&
              action("small", tr("重新执行", "Run again"), async () => {
                if (
                  await ask(
                    tr("重新执行这一阶段？", "Rerun this stage?"),
                    tr("将重新使用模型，原任务会保留。", "Uses the model again. Keeps the original task."),
                    tr("重新执行", "Run again"),
                  )
                )
                  await change({ op: "retry", id: p.id, revision: p.revision, key: s.key });
              }),
          ),
        ),
      ),
    );
    item.open = opened.has(p.id);
    item.ontoggle = () => {
      if (item.isConnected) {
        if (item.open) opened.add(p.id);
        else opened.delete(p.id);
      }
    };
    return item;
  }
  const view: import("../../core/kit").Loaded = loaded(
    host,
    () => api<{ objectives: Plan[] }>(url),
    ({ objectives }) => [
      h(
        "div",
        "bar",
        button("small", tr("新建长期目标", "New long-term goal"), create),
        objectives.length > 0 && action("small", tr("刷新进度", "Refresh progress"), () => view.reload()),
      ),
      ...objectives.map(render),
    ],
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = subscribe(() => {
    if (timer === undefined)
      timer = setTimeout(() => {
        timer = undefined;
        void view.reload();
      }, 800);
  });
  return () => {
    clearTimeout(timer);
    stop();
    view.destroy();
  };
}
