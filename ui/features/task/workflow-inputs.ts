import { h, tr } from "../../core/dom";

/** Deliberately small text-only syntax. No expressions, code, paths or recursive expansion. */
const slot = /\{\{\?([\p{L}\p{N}_ -]{1,60})\}\}/gu;
export function workflowInputs(goal: HTMLTextAreaElement, criteria: HTMLTextAreaElement) {
  const panel = h("section", "workflow-fields");
  const fields = new Map<string, HTMLInputElement>();
  const preview = h("p", "hint");
  function render(text: string) {
    return text.replace(slot, (s, key: string) => fields.get(key)?.value.trim() || s);
  }
  function refresh() {
    const names = new Set(Array.from(`${goal.value}\n${criteria.value}`.matchAll(slot), (m) => m[1]!).filter((s) => s.trim()));
    panel.hidden = !names.size;
    if ([...names].join("|") !== [...fields.keys()].join("|")) {
      const prior = new Map(fields);
      fields.clear();
      for (const name of names) {
        const input = prior.get(name) ?? h("input", "field");
        input.required = true;
        input.maxLength = 300;
        input.oninput = refresh;
        fields.set(name, input);
      }
      panel.replaceChildren(
        h("strong", "", tr("本次填写", "For this run")),
        ...Array.from(fields, ([key, input]) => h("label", "", key, input)),
        preview,
      );
    }
    preview.textContent = render(goal.value) + "\n" + render(criteria.value);
  }
  goal.addEventListener("input", refresh);
  criteria.addEventListener("input", refresh);
  refresh();
  return {
    panel,
    render,
    validate() {
      refresh();
      for (const input of fields.values())
        if (!input.value.trim()) {
          input.focus();
          throw Error(tr("请填好本次使用的内容。", "Fill in the values for this run."));
        }
    },
  };
}
