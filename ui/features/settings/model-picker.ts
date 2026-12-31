import type { ModelCatalog, ModelSettingsView, ModelStateScope } from "../../../src/bots/models";
import { api, ApiError } from "../../core/connection";
import { h, toast, tr } from "../../core/dom";
import { dialog, form, group, problemText } from "../../core/kit";

// Model references cannot contain whitespace. Keep UI-only values distinct from custom ids.
const CUSTOM = "enter manually";
const MIXED = "mixed settings";

export function catalogOptions(catalog: ModelCatalog): [string, string][] {
  const options = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const provider of catalog.providers) {
    for (const model of provider.models) {
      const ref = `${provider.id}/${model.id}`;
      if (options.has(ref)) continue;
      const label = `${model.name || model.id} · ${provider.id}`;
      options.set(ref, label);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  return [...options].map(([ref, label]) => [ref, counts.get(label) === 1 ? label : ref]);
}

function catalogProblem(catalog: ModelCatalog) {
  if (catalog.problem) return tr("无法读取主机的 models.json，请检查文件格式和读取权限。", `Cannot read the host model catalog. ${catalog.problem}`);
  if (!catalog.providers.length) return tr("主机还没有列出模型。可在下方按 Bot 或用途手动填写模型名。", "No models listed on this host. Enter a custom model by bot or use below.");
  return "";
}

// Include extraction, which is dispatched with the Researcher bot and may
// still inherit a legacy Librarian setting on installations upgraded in place.
export function commonModel(view: Pick<ModelSettingsView, "selection" | "bots" | "defaults">): string {
  const { bots, profiles } = view.selection;
  if (!Object.keys(bots).length && !Object.keys(profiles).length) return "";
  const refs = new Set([...view.bots.map(bot => bot.effective.model), ...Object.values(profiles), ...Object.values(bots)]);
  refs.add(bots.researcher ?? bots.librarian ?? profiles.extraction ?? view.defaults.ref);
  return refs.size === 1 ? [...refs][0] ?? "" : MIXED;
}

async function save(scope: ModelStateScope, id: string, model: string | null, reload: () => Promise<void>) {
  try {
    await api("/v1/models", { method: "PUT", body: { scope, id, model } });
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) {
      throw Error(scope === "all"
        ? tr("无法应用这个模型。请刷新主机模型列表后重新选择。", "Could not apply this model. Refresh the host catalog and choose again.")
        : tr("请填写有效的 provider/model 或模型名，名称中不能有空格。", err.message));
    }
    if (err instanceof ApiError && err.status === 403) throw Error(tr("此设备没有修改模型的权限。", "This device cannot change models."));
    throw err;
  }
  await reload();
  toast(tr("模型设置已保存，下次运行生效。", "Model settings saved for the next run."));
}

export function sharedModel(view: ModelSettingsView, full: boolean, reload: () => Promise<void>) {
  const current = commonModel(view);
  const options = catalogOptions(view.catalog);
  const display = current === MIXED ? tr("已分别设置", "Different models in use") : current || view.defaults.ref || tr("引擎默认", "Engine default");
  const problem = catalogProblem(view.catalog);
  const supported = view.harnesses.acceptsModel.length > 0;
  const note = !supported ? tr("当前引擎只使用自己的默认模型。", "Current engines only use their own defaults.")
    : tr("此设备只能查看。请在有完全权限的设备上更改模型。", "Read-only on this device. Use a full-access device to change models.");
  const title = tr("统一模型", "Shared model");
  if (!supported) return group(title, note);
  if (!full) return group(title, note, h("p", "model-ref", display), problem && h("p", "hint", problem));

  const picker = h("select", "field");
  picker.ariaLabel = title;
  const defaultLabel = tr("使用引擎默认模型", "Use engine default");
  const defaultName = options.find(([ref]) => ref === view.defaults.ref)?.[1] ?? view.defaults.ref;
  picker.add(new Option(defaultName ? tr(`引擎默认 · ${defaultName}`, `Default · ${defaultName}`) : defaultLabel, ""));
  for (const [ref, label] of options) picker.add(new Option(label, ref));
  if (current && !options.some(([ref]) => ref === current)) {
    const prior = new Option(current === MIXED ? display : tr(`${display}（不在目录中）`, `${display} (not listed)`), current);
    prior.disabled = true;
    picker.add(prior);
  }
  picker.value = current;
  const apply = h("button", "btn primary", tr("应用到全部", "Apply to all"));
  apply.type = "submit";
  const hint = h("p", "hint model-ref");
  const error = h("p", "form-error");
  error.role = "alert";
  const node = h("form", "shared-model", h("div", "model-controls", picker, apply), hint, error);
  hint.setAttribute("aria-live", "polite");
  const sync = () => {
    picker.title = picker.value === MIXED ? display : picker.value || view.defaults.ref || defaultLabel;
    apply.disabled = picker.value === current || picker.value === MIXED;
    hint.textContent = apply.disabled
      ? tr("可在下方分别设置。任务中指定的模型优先。", "Customize by bot or use below. A model specified on a task takes priority.")
      : tr("应用后将替换所有 Bot 和用途的模型设置。任务中指定的模型不变。", "Applying replaces all bot and profile choices. Explicit task models stay unchanged.");
    error.textContent = "";
  };
  picker.onchange = sync;
  sync();
  node.onsubmit = async event => {
    event.preventDefault();
    if (apply.disabled || node.inert) return;
    node.inert = true;
    try {
      await save("all", "all", picker.value || null, reload);
    } catch (err) {
      error.textContent = problemText(err);
    } finally {
      node.inert = false;
    }
  };
  return group(title, "", node, problem && h("p", "hint", problem));
}

export function chooseModel(scope: Exclude<ModelStateScope, "all">, id: string, name: string, chosen: string | null, catalog: ModelCatalog, reload: () => Promise<void>) {
  const options = catalogOptions(catalog);
  const manual = chosen && !options.some(([ref]) => ref === chosen);
  const node = form([
    {
      name: "choice", label: tr("模型", "Model"), optional: true, value: manual ? CUSTOM : chosen ?? "",
      options: [["", scope === "bot" ? tr("跟随用途设置", "Follow model profile") : tr("跟随引擎默认模型", "Use engine default")], ...options, [CUSTOM, tr("手动输入…", "Enter manually…")]],
    },
    {
      name: "model", label: tr("自定义模型", "Custom model"), value: manual ? chosen : "", maxLength: 200,
      autocomplete: "off", placeholder: tr("provider/model 或模型名", "provider/model or model id"),
      when: values => values.choice === CUSTOM,
    },
  ], tr("保存", "Save"), async values => {
    const model = values.choice === CUSTOM ? values.model : values.choice;
    if (values.choice === CUSTOM && !model) throw Error(tr("请输入模型名称。", "Enter a model name."));
    if ((model || null) !== chosen) await save(scope, id, model || null, reload);
    sheet.close();
  });
  const sheet = dialog(name, node);
}
