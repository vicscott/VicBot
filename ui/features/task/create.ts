import { workflowInputs } from "./workflow-inputs";
import type { Workflow } from "../../../src/workflows";
import { saveWorkflow, toolPicker } from "./workflows";
import type { TaskTemplate } from "./templates";
import type { Task } from "../../../src/types";
import { uuid } from '../../core/uuid';
import { api } from "../../core/connection";
import { button, errorText, h, iconButton, tr } from "../../core/dom";
import { go } from "../../core/router";
import { addConversation, addTask, changed, data, refreshConversation, rowsOf, type Conversation } from "../../core/store";

/** Starts a Task from nothing, or turns one Talk into a Task in place. */
export function openCreate(from?: string, preset?: TaskTemplate, saved?: Workflow): void {
  let current = saved;
  const goal = h("textarea", "field");
  goal.rows = 3;
  goal.maxLength = 32_000;
  goal.required = true;
  // Only the person's visible messages can seed the editable goal. Never promote a bot's proposal.
  const requests = from
    ? rowsOf(from).filter((row) => row.delivery === "sent" && row.author === "person" && row.kind === "say" && row.text.trim())
    : [];
  const opening = requests[0]?.text.trim() ?? "";
  const latest = requests.at(-1)?.text.trim() ?? "";
  const amended =
    latest && opening !== latest
      ? `${opening}\n\n${tr("最新要求（有冲突时以此为准）", "Latest request (overrides earlier conflicts)")}\n${latest}`
      : opening;
  goal.value = saved?.goal ?? preset?.goal ?? (amended.length <= goal.maxLength ? amended : latest);
  const full = data.meta?.you.scope === "full";
  const citationSupport = h('input','');
  citationSupport.type = 'checkbox';
  citationSupport.checked = false;
  const criteria = h("textarea", "field");
  criteria.rows = 3;
  criteria.value = saved?.criteria.join("\n") ?? preset?.criteria ?? "";
  criteria.placeholder = tr("每行一项，例如每个核心结论附上来源", "One per line, e.g. cite each main finding");
  const effort = h(
    "select",
    "field",
    new Option(tr("标准", "Standard"), "standard"),
    new Option(tr("深入 · 更多时间和用量", "Deep · more time and usage"), "deep"),
  );
  const strategy = h(
    "select",
    "field",
    new Option(tr("拆成多个步骤", "Plan in steps"), "orchestrated"),
    new Option(tr("单步执行", "Single step"), "single"),
  );
  const split = (value: string) =>
    value
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  goal.placeholder = tr(
    "例如：比较三种批次校正方法，给出推荐和依据",
    "For example: compare three batch correction methods, then recommend one with reasons",
  );
  const cwd = h("input", "field");
  cwd.placeholder = "~/projects/…";
  cwd.setAttribute("aria-label", tr("工作目录", "Working folder"));
  const project = h("input", "field");
  project.value = preset?.project ?? '';
  project.maxLength = 100;
  const web=h('input','');
  web.type='checkbox';
  web.checked=full;
  const temporary=h('input','');
  temporary.type='checkbox';
  const outputs = h("textarea", "field");
  outputs.rows = 2;
  const cwdLabel = h("label", "", tr("工作目录", "Working folder"), cwd);
  const folder = h(
    "div",
    "task-folder",
    h('label','workflow-toggle',temporary,tr('将结果保存到任务临时目录','Save results in the task workspace')),
    h("label", "", tr("需要保存的文件（每行一个文件名）", "Files to save (one filename per line)"), outputs),
    h(
      "p",
      "hint",
      tr(
        "留空时只读。指定文件即允许在此目录写入，完成后将核验文件内容。",
        "Leave blank for read-only access. Naming files allows writes in this folder and checks their contents.",
      ),
    ),
  );
  if (saved) {
    strategy.value = saved.strategy;
    effort.value = saved.effort;
    if (saved.outputs.length) {
      temporary.checked = true;
      outputs.value = saved.outputs.join("\n");
    }
  }
  const memoryScope = h('select','field',
    new Option(tr('仅本次对话','This conversation only'),'conversation'),
    new Option(tr('可查阅其他已授权记录','Include other authorized records'),'authorized'));
  const picker = full && !from ? toolPicker(saved, cwd, temporary, web) : null;
  const inputs = full && !from ? workflowInputs(goal, criteria) : null;
  const accessHint = h("p", "hint");
  const sync = () => {
    cwd.required = !temporary.checked && !!outputs.value.trim();
    outputs.required = temporary.checked;
    folder.querySelector('p')!.hidden = temporary.checked;
    strategy.disabled = temporary.checked || !!outputs.value.trim();
    if (strategy.disabled) strategy.value = "single";
    accessHint.textContent = temporary.checked
      ? tr('工作目录可留空。填写时只读原文件，结果另存到任务临时目录。','The working folder is optional. Input files stay read-only. Results go to the task workspace.')
      : strategy.disabled
      ? tr("为避免同时改写文件，由一个执行者完成交付。", "One worker will write the files to avoid conflicting edits.")
      : !web.checked ? tr('仅使用已授权的现有资料。','Use existing authorized material only.') : '';
    accessHint.hidden = !accessHint.textContent.trim();
  };
  web.onchange = temporary.onchange = outputs.oninput = sync;
  sync();
  outputs.placeholder = "main.tex\nreply.txt";
  const problem = h("p", "form-error");
  problem.setAttribute("role", "alert");
  const start = button("primary", tr("开始任务", "Start task"), () => {});
  start.type = "submit";

  const heading = h("h2", "", from ? tr("把这段对话变成任务", "Turn this talk into a task") : tr("新建任务", "New task"));
  heading.id = "create-title";
  if (saved) heading.textContent = saved.name;
  const form = h(
    "form",
    "",
    h(
      "header",
      "bar",
      heading,
      iconButton("close", tr("取消", "Cancel"), () => dialog.close()),
    ),
    h(
      "p",
      "hint",
      from
        ? tr(
            "请核对目标，补充讨论中确认的要求，删去已撤销的内容。对话会留作参考。",
            "Review the goal, add agreed requirements and remove anything withdrawn. The talk remains available for reference.",
          )
        : tr(
            "写下要交付的结果，完成前会逐项核对你的要求。",
            "Describe what to deliver. Your requirements will be checked before completion.",
          ),
    ),
    h("label", "", h("span", "", tr("目标", "Goal")), goal),
    h("label", "", tr("验收要求（可选）", "Acceptance criteria (optional)"), criteria),
    full && h('label','workflow-toggle',web,tr('允许联网查找公开资料','Allow public web research')),
    h('label','workflow-toggle',citationSupport,tr('检查引用是否支持论断（仅用已授权资料）','Check whether citations support claims using authorized material')),
    inputs?.panel,
    h(
      "div",
      "task-options",
      h("label", "", tr("执行方式", "Approach"), strategy),
      full && h("label", "", tr("投入程度", "Effort"), effort),
    ),
    !from &&
      full &&
      h(
        "div",
        "task-options",
        cwdLabel,
        h("label", "", tr("所属项目（可选）", "Project (optional)"), project),
      ),
    from && h('label','',tr('可参考的历史记录','Conversation history'),memoryScope),
    !from && full && folder,
    accessHint,
    picker &&
      h(
        "p",
        "hint",
        tr(
          "复用工作流时，可在目标或验收要求中写 {{?主题}}。每次运行填写一次，填写值不会保存到模板。",
          "Use {{?Topic}} in the goal or criteria to ask for a value at run time. The template keeps the placeholder.",
        ),
      ),
    picker?.group,
    problem,
    h(
      "footer",
      "",
      picker &&
        saveWorkflow(
          current,
          () => {
            const checks = split(criteria.value);
            if (!goal.value.trim()) throw Error(tr("请先填写目标。", "Enter a goal first."));
            return {
              goal: goal.value.trim(),
              criteria: checks,
              strategy: strategy.value,
              effort: effort.value,
              choices: picker.value(true) ?? null,
              outputs: folder.hidden ? [] : split(outputs.value),
            };
          },
          (w) => {
            current = w;
            heading.textContent = w.name;
          },
        ),
      start,
    ),
  );
  const dialog = h("dialog", "sheet task-create", form);
  dialog.setAttribute("aria-labelledby", heading.id);
  // A handler that returns false cancels the click, and with it the submit button inside.
  dialog.onclick = (event) => {
    if (event.target === dialog) dialog.close();
  };
  dialog.onclose = () => dialog.remove();

  // One id per wording: trying the same words again can only ever start one Task.
  let sent = { body: "", id: "" };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!goal.value.trim()) return goal.focus();
    if (preset?.discussion && goal.value.trim() === preset.goal.trim()) {
      problem.textContent = tr('请在目标中写下要讨论的研究问题。', 'Add your research question to the goal.');
      return goal.focus();
    }
    problem.textContent = "";
    form.inert = true;
    try {
      const c = from ? data.conversations.get(from)! : null;
      inputs?.validate();
      const words = inputs?.render(goal.value.trim()) ?? goal.value.trim();
      if (words.length > goal.maxLength) throw Error(tr("填写后目标太长，请精简。", "The expanded goal is too long."));
      const checks = split(inputs?.render(criteria.value) ?? criteria.value);
      if (checks.length > 20 || checks.some((s) => s.length > 300))
        throw Error(tr("验收要求最多 20 项，每项最多 300 字。", "Use up to 20 criteria, each up to 300 characters."));
      const choices = picker?.value();
      const options = {
        ...(full ? {web:web.checked} : {}),
        goal: words,
        ...(choices ? { choices } : {}),
        strategy: strategy.value,
        effort: effort.value,
        ...(citationSupport.checked ? {citationSupport:true} : {}),
        ...(checks.length ? { criteria: checks } : {}),
      };
      if (from && !c) throw Error(tr("请重新打开原对话。", "Reopen the original conversation."));
      const files = split(outputs.value);
      if (files.length && !temporary.checked && !cwd.value.trim()) throw Error(tr('请选择任务临时目录或填写工作目录。','Choose the task workspace or enter a folder.'));
      if (temporary.checked && !files.length) throw Error(tr('请填写交付文件名。','Enter a filename to deliver.'));
      if (
        !folder.hidden &&
        (new Set(files).size !== files.length || files.some((f) => f.startsWith(".") || /[\\/:\x00-\x1f]/.test(f) || f.length > 240))
      )
        throw Error(tr("文件名不能重复，请去掉目录路径和开头的点。", "Use distinct filenames, without folder paths or leading dots."));
      const request = c
        ? { type: "talk.convert", conversationId: c.id, expectedRevision: c.revision,
            ...(memoryScope.value === 'conversation' ? {memoryScope:'conversation'} : {}), ...options }
        : {
            type: "task.create",
            ...options,
            ...(project.value.trim() ? { project: project.value.trim() } : {}),
            ...(temporary.checked ? { taskWorkspace: true } : {}),
            ...(files.length ? { outputs:files } : {}),
            ...(cwd.value.trim() ? {cwd:cwd.value.trim()} : {}),
          };
      const body = JSON.stringify(request);
      if (sent.body !== body) sent = { body, id: uuid() };
      const made = await api<{ conversation: Conversation; task: Task }>("/v1/events", { body: { ...request, id: sent.id } });
      addTask(made.task);
      addConversation(made.conversation);
      changed();
      dialog.close();
      go("task", made.conversation.id);
    } catch (err) {
      problem.textContent = errorText(err);
      // The Talk may have moved on since this form opened; the next press uses its new revision.
      if (from) await refreshConversation(from).catch(() => {});
    } finally {
      form.inert = false;
    }
  };
  document.body.append(dialog);
  dialog.showModal();
  goal.focus();
  if (from) void refreshConversation(from).catch(() => {});
}
