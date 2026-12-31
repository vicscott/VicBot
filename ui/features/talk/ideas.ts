import { api } from "../../core/connection";
import { h, button, tr, errorText } from "../../core/dom";
import { action, dialog, loaded } from "../../core/kit";
import { href } from "../../core/router";
import { markdown } from "../../markdown";
import type { Composer } from "../thread/composer";
import type { ideaReports, exploreIdea } from "../../../src/ideas";
import { openCreate } from "../task/create";

export function exploreReports(composer: Composer) {
  const body = h("div", "idea-sheet");
  const sheet = dialog(tr("从已有研究找灵感", "Explore past research"), body);
  const view = loaded(
    body,
    () => api<{ reports: ReturnType<typeof ideaReports> }>("/v1/ideas"),
    ({ reports }) => {
      if (!reports.length)
        return h(
          "p",
          "hint",
          tr(
            "还没有可用于讨论的项目报告。新建任务时填写项目名称，完成后就可以在这里选取报告。私有目录任务不会列出。",
            "No eligible reports yet. Give new tasks a project name, then return when they are complete. Private workspaces are excluded.",
          ),
        );
      const first = h(
        "select",
        "field",
        ...reports.map((r) => new Option(`${r.project} · ${r.title} · ${new Date(r.date).toLocaleDateString()}`, r.id)),
      );
      const second = h("select", "field");
      const memory = h("input");
      memory.type = "checkbox";
      const focus = h("input", "field");
      focus.maxLength = 600;
      focus.placeholder = tr("例如，哪两个结果看似矛盾？", "Which findings seem to disagree?");
      const result = h("div", "idea-result");
      result.ariaLive = "polite";
      const params = () => ({
        ids: [first.value, second.value].filter(Boolean),
        topic: focus.value.trim(),
        includeMemory: memory.checked,
      });
      let generation = 0;
      const submit = action("primary", tr("找一个值得追问的问题", "Find a question"), async () => {
        const req = params(),
          current = ++generation;
        result.replaceChildren(h("p", "hint", tr("正在对照材料…", "Comparing the evidence…")));
        try {
          const { idea } = await api<{ idea: Awaited<ReturnType<typeof exploreIdea>> }>("/v1/ideas", { body: req });
          if (current !== generation || !sheet.open) return;
          if (!idea)
            return result.replaceChildren(
              h(
                "p",
                "hint",
                tr(
                  "这次没有得到可由两条材料支持的线索。试试换一份报告或调整关注点。",
                  "No supported connection emerged. Try another report or focus.",
                ),
              ),
            );
          const excerpts = idea.sources.map((s) =>
            h(
              "details",
              "",
              h("summary", "", s.title || tr("相关研究记录", "Related record")),
              h("p", "", s.excerpt),
              s.taskId &&
                Object.assign(h("a", "", tr("查看报告", "View report")), {
                  href: href("open", s.taskId),
                  target: "_blank",
                  rel: "noopener",
                }),
            ),
          );
          const draft = [idea.reply, ...idea.sources.map((s) => `${s.title || tr("参考材料", "Reference")}\n${s.excerpt}`)].join(
            "\n\n",
          );
          result.replaceChildren(
            h("h3", "", tr("可以这样追问", "A question to explore")),
            markdown(idea.reply),
            ...excerpts,
            h(
              "p",
              "hint",
              tr("继续时会带上上面的资料摘录。你可以在发送前编辑。", "Includes these excerpts. You can edit before sending."),
            ),
            h(
              "footer",
              "",
              button("", tr("继续聊", "Discuss"), () => {
                sheet.close();
                composer.put({
                  text:
                    tr("我们来推敲这个想法，先找它最薄弱的地方。", "Let’s examine the weakest point in this idea.") + "\n\n" + draft,
                  quote: null,
                  files: [],
                });
              }),
              button("primary", tr("设计验证任务", "Plan a test"), () => {
                sheet.close();
                openCreate(undefined, {
                  project: reports.find(r => r.id === first.value)?.project,
                  name: "",
                  about: "",
                  goal:
                    tr("根据以下线索，拟定一个能区分不同解释的验证方案。", "Design a way to distinguish the explanations below.") +
                    "\n\n" +
                    draft,
                  criteria: tr(
                    "区分已知事实和猜想\n说明各解释对应的可观察结果\n指出最低资料需求及无法判定的情形",
                    "Separate evidence from hypotheses\nDescribe observable predictions\nList minimum inputs and inconclusive outcomes",
                  ),
                });
              }),
            ),
          );
          result.tabIndex = -1;
          result.focus();
          result.scrollIntoView({ block: "start" });
        } catch (err) {
          if (current === generation) result.replaceChildren(h("p", "form-error", errorText(err)));
        }
      });
      const reset = () => {
        generation++;
        result.replaceChildren();
        submit.disabled = !second.value && !memory.checked;
      };
      const pair = () => {
        const p = reports.find((r) => r.id === first.value)!.project;
        second.replaceChildren(
          new Option(tr("选择同一项目的报告", "Choose another report"), ""),
          ...reports.filter((r) => r.project === p && r.id !== first.value).map((r) => new Option(r.title, r.id)),
        );
        reset();
      };
      first.onchange = pair;
      second.onchange = memory.onchange = focus.oninput = reset;
      pair();
      return [
        h(
          "p",
          "hint",
          tr(
            "选择两份报告，或选择一份报告并允许查阅相关记录。点击后交给当前模型比对，不会进行公开搜索。",
            "Select two reports, or one report plus related records. The current model compares them on request without public search.",
          ),
        ),
        h("label", "", tr("从这份报告出发", "Start with"), first),
        h("label", "", tr("对照报告", "Compare with"), second),
        h(
          "label",
          "",
          memory,
          tr(
            "允许检索当前项目可访问的记忆、知识库与文献摘录",
            "Include accessible memory, knowledge and literature excerpts for this project",
          ),
        ),
        h("label", "", tr("关注点（可选）", "Focus (optional)"), focus),
        submit,
        result,
      ];
    },
  );
  sheet.addEventListener("close", () => view.destroy());
}
