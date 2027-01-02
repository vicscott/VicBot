import type { Workflow, Choice } from "../../../src/workflows";
import { api } from "../../core/connection";
import { h, button, tr, toast, errorText } from "../../core/dom";
import { action, ask, dialog, loaded, lines, line } from "../../core/kit";

const path = "/v1/workflows";
type Menu = { choices: Choice[]; workflows: Workflow[] };
const refresh = "vic-workflows-updated";
export function savedWorkflows(host: HTMLElement, use: (w: Workflow) => void) {
  const view = loaded(
    host,
    () => api<Menu>(path),
    ({ workflows }) =>
      workflows.length
        ? [
            h("h3", "", tr("我的工作流", "My workflows")),
            lines(
              ...workflows.map((w) =>
                line(
                  w.name,
                  [
                    w.strategy === "single" ? tr("单步", "Single step") : tr("多步骤", "Multiple steps"),
                    tr(`${w.criteria.length} 项验收要求`, `${w.criteria.length} criteria`),
                    w.choices === null
                      ? tr("自动选工具", "Automatic tools")
                      : tr(`${w.choices.length} 项工具或技能`, `${w.choices.length} tools or skills`),
                  ].join(" · "),
                  button("small", tr("使用", "Use"), () => use(w)),
                  action("small", tr("删除", "Delete"), async () => {
                    if (
                      await ask(
                        tr("删除工作流？", "Delete workflow?"),
                        tr("已创建的任务不会改变。", "Existing tasks are unaffected."),
                        tr("删除", "Delete"),
                      )
                    ) {
                      await api(path, { body: { op: "delete", id: w.id, revision: w.revision } });
                      await view.reload();
                    }
                  }),
                ),
              ),
            ),
          ]
        : [],
  );
  const update = () => void view.reload();
  window.addEventListener(refresh, update);
  return () => {
    window.removeEventListener(refresh, update);
    view.destroy();
  };
}
export function toolPicker(saved: Workflow | undefined, source: HTMLInputElement, temporary:HTMLInputElement, web: HTMLInputElement) {
  const manual = h("input");
  manual.type = "checkbox";
  manual.checked = Array.isArray(saved?.choices);
  const selected = new Set(saved?.choices ?? []);
  const holder = h("div", "workflow-choices");
  const note = h("p", "hint");
  const summary = h("summary");
  const group = h(
    "details",
    "workflow-options",
    summary,
    h(
      "p",
      "hint",
      tr(
        "默认按任务选择。手动选择只限制插件读取与技能，不会授予联网、写入或账户权限。",
        "Automatic by default. Selection limits plugin reads and skills only. It does not grant web, file or account access.",
      ),
    ),
    h("label", "workflow-toggle", manual, tr("仅提供以下插件和技能", "Offer only selected plugins and skills")),
    note,
    holder,
  );
  let choices: Choice[] | undefined;
  let loading = false;
  const reason = (c: Choice) =>
    c.personal && (source.value.trim() || temporary.checked)
      ? tr("私有目录不可用", "Unavailable in private folders")
      : c.web && !web.checked
        ? tr("需要联网", "Requires web access")
        : "";
  const draw = () => {
    summary.textContent =
      tr("连接与扩展", "Connections and extensions") +
      " · " +
      (manual.checked ? tr(`已选 ${selected.size} 项`, `${selected.size} selected`) : tr("自动", "Automatic"));
    holder.hidden = note.hidden = !manual.checked;
    if (!manual.checked) return;
    if (!choices) {
      if (!loading) {
        loading = true;
        note.textContent = tr("正在读取可用工具…", "Loading available tools…");
        void api<Menu>(path)
          .then((r) => {
            choices = r.choices;
            draw();
          })
          .catch((e) => {
            note.textContent = errorText(e);
            holder.replaceChildren(button("small", tr("重试", "Retry"), draw));
          })
          .finally(() => {
            loading = false;
          });
      }
      return;
    }
    const missing = [...selected].filter((k) => !choices!.some((c) => c.key === k));
    note.textContent = missing.length
      ? tr(
          "部分插件已更新或被停用。请移除失效项，再重新选择。",
          "Some selections changed or were disabled. Remove unavailable items and select again.",
        )
      : !choices.length
        ? tr("没有已启用的工具。请先到设置中的连接与扩展启用。", "Enable a tool in Settings → Connections and extensions first.")
        : !selected.size
          ? tr("本次不提供可选插件或技能。", "No optional plugins or skills will be offered.")
          : "";
    holder.replaceChildren(
      ...(missing.length
        ? [
            button("small", tr("移除失效项", "Remove unavailable"), () => {
              for (const k of missing) selected.delete(k);
              draw();
            }),
          ]
        : []),
      ...choices.map((c) => {
        const box = h("input");
        box.type = "checkbox";
        box.checked = selected.has(c.key);
        box.disabled = !!reason(c) && !box.checked;
        box.onchange = () => {
          box.checked ? selected.add(c.key) : selected.delete(c.key);
          draw();
          holder.querySelectorAll<HTMLInputElement>("input")[choices!.indexOf(c)]?.focus();
        };
        return h(
          "label",
          "workflow-toggle",
          box,
          h("span", "", c.title, h("small", "hint", [c.source, reason(c)].filter(Boolean).join(" · "))),
        );
      }),
    );
  };
  manual.onchange = draw;
  web.addEventListener('change', draw);
  temporary.addEventListener('change',draw);
  source.addEventListener('input', draw);
  draw();
  return {
    group,
    value(save = false) {
      if (!manual.checked) return undefined;
      if (!choices || [...selected].some((k) => !choices!.some((c) => c.key === k && (save || !reason(c))))) {
        group.open = true;
        throw Error(tr("请检查连接与扩展是否可用。", "Check the selected tools and skills."));
      }
      return [...selected];
    },
  };
}
export function saveWorkflow(previous: Workflow | undefined, read: () => object, onSaved: (w: Workflow) => void) {
  return button("small", tr("保存工作流", "Save workflow"), () => {
    const name = h("input", "field");
    name.value = previous?.name ?? "";
    name.maxLength = 100;
    const problem = h("p", "form-error");
    const save = async (update: boolean) => {
      try {
        if (!name.value.trim()) return name.focus();
        const body = {
          ...read(),
          op: "save",
          name: name.value.trim(),
          ...(previous && update ? { id: previous.id, revision: previous.revision } : {}),
        };
        const w = await api<Workflow>(path, { body });
        previous = w;
        onSaved(w);
        sheet.close();
        window.dispatchEvent(new Event(refresh));
        toast(tr("工作流已保存", "Workflow saved"));
      } catch (err) {
        problem.textContent = errorText(err);
      }
    };
    const sheet = dialog(
      tr("保存工作流", "Save workflow"),
      h("label", "", tr("名称", "Name"), name),
      h(
        "p",
        "hint",
        tr(
          "保存目标原文、验收要求、执行选项、工具选择和交付文件名。请先移除敏感内容。每次使用时重新确认项目、目录和联网权限。",
          "Saves goal text, criteria, execution options, tool choices and filenames. Remove sensitive details first. Choose project, folder and web access again on each use.",
        ),
      ),
      problem,
      h(
        "footer",
        "",
        action("small", previous ? tr("另存为", "Save copy") : tr("保存", "Save"), () => save(false)),
        previous && action("primary", tr("更新原工作流", "Update workflow"), () => save(true)),
      ),
    );
    name.focus();
  });
}
