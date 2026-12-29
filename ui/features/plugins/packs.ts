import "./plugins.css";
import type { MarketEntry, MarketOrigin, MarketPack, MarketToolKind, MarketView } from "../../../src/types";
import { api } from "../../core/connection";
import { h, patch, tr, type Kid } from "../../core/dom";
import type { View } from "../../core/feature";
import { action, ask, group, line, lines, loaded, outside, toggle } from "../../core/kit";
import { data, refreshMeta } from "../../core/store";
import { fold, gone } from "./shared";

const ORIGIN: Record<MarketOrigin, () => string> = {
  bundled: () => tr("自带", "Built in"),
  local: () => tr("本地", "Local"),
  remote: () => tr("远程", "Remote"),
};
const KIND: Record<MarketToolKind, () => string> = {
  library: () => tr("库", "library"),
  cli: () => tr("命令行", "command line"),
  service: () => tr("服务", "service"),
  dataset: () => tr("数据集", "dataset"),
  other: () => tr("其他", "other"),
};

/** Methods and workflows for one field of work: find them, install, switch on and off, remove. */
export function packs(host: HTMLElement, words:HTMLInputElement): View {
  const may = data.meta!.you.scope !== "notify";
  const field = h("select", "field", new Option(tr("全部领域", "All fields"), ""));
  field.ariaLabel = tr("领域", "Field");
  const search = h('div','tools plug-search', field);
  const results = h("div");
  const none=h('p','hint',tr('当前领域没有匹配的技能包。','No matching skill packs in this field.'));
  none.dataset.noResults='';
  none.hidden=true;
  const list = lines();
  host.append(group(tr("领域技能包", "Domain skill packs"), tr("为会话装上某个领域的方法和工作流程。只是文字指导，不会运行代码。", "Methods and workflows of one field for your conversations. They are written guidance and run no code."), search, results));

  const view = loaded(results, () => api<MarketView>(`/v1/market?${new URLSearchParams({ discipline: field.value })}`), (market) => {
    const chosen = field.value;
    const total = market.disciplines.reduce((sum, { count }) => sum + count, 0);
    field.replaceChildren(new Option(tr(`全部领域 · ${total}`, `All fields · ${total}`), ""), ...market.disciplines.map(({ discipline, count }) => new Option(`${discipline} · ${count}`, discipline)));
    field.value = chosen;
    // An unchanged pack keeps its node, and with it the parts someone has opened to read.
    patch(list, market.packs.map((entry) => ({ key: entry.pack.id, sig: JSON.stringify(entry), make: () => row(entry) })));
    return h(
      "div",
      "plug-stack",
      h("p", "hint", tr(`VicBot · 已安装 ${market.installed} · 已启用 ${market.enabled}`, `VicBot · ${market.installed} installed · ${market.enabled} enabled`), !may && tr(" · 只读", " · read only")),
      none,
      ...market.problems.map(({ source, problem }) => h("p", "form-error", `${source}: ${problem}`)),
      market.packs.length ? list : h("p", "hint", tr("没有匹配的领域能力。", "No domain pack matches this search.")),
    );
  });
  field.onchange = () => void view.reload();

  const row = ({ pack, installed, origin, source, updateAvailable, availableInCatalog }: MarketEntry): HTMLElement => {
    const run = async (verb: string, body: object = {}) => {
      try {
        await api(`/v1/market/${encodeURIComponent(pack.id)}/${verb}`, { body });
      } catch (err) {
        throw gone(err);
      } finally {
        // A refusal usually means that another device was faster, so the list is asked again either way.
        await view.reload();
      }
      await refreshMeta();
    };
    const node = line(
      h(
        "span",
        "plug-name",
        pack.name,
        installed ? (installed.enabled ? h("span", "status ok", tr("已启用", "Enabled")) : h("span", "status", tr("已停用", "Disabled"))) : h("span", "status", tr("未安装", "Not installed")),
        updateAvailable && h("span", "status warn", tr(`可更新到 v${pack.version}`, `Update to v${pack.version}`)),
        !availableInCatalog && h("span", "status warn", tr("目录里已经没有", "No longer in the catalog")),
      ),
      h(
        "span",
        "",
        pack.summary,
        h("span", "plug-facts", [`${pack.id} v${installed?.pack.version ?? pack.version}`, pack.discipline, tr(`${pack.skills.length} 项技能`, `${pack.skills.length} skills`), tr(`${pack.sources.length} 个阅读链接`, `${pack.sources.length} reading links`), ORIGIN[origin]?.() ?? origin, source].join(" · ")),
        installed && h("span", "plug-facts", installed.enabled ? tr("匹配的新对话会用上它；已有的对话保持开始时的能力。", "New conversations that match will use it. Existing ones keep the packs they started with.") : tr("停用时没有对话会用到它。启用后，匹配的新对话才会用上。", "No conversation uses it while it is disabled. Enable it for new conversations that match.")),
      ),
      may && !installed && availableInCatalog && action("small", tr("安装", "Install"), () => run("install"), "plus"),
      may && installed && updateAvailable && action("small", tr("更新", "Update"), () => run("install"), "download"),
      may && installed && toggle(tr(`启用 ${pack.name}`, `Enable ${pack.name}`), installed.enabled, (enabled) => run("enable", { enabled })),
      may &&
        installed &&
        action("small danger", tr("移除", "Remove"), async () => {
          if (await ask(tr(`移除「${pack.name}」？`, `Remove ${pack.name}?`), tr("已经用上它的对话不会再得到它的指导。", "Conversations that use it stop receiving its guidance."), tr("移除", "Remove"))) await run("remove");
        }),
    );
    node.append(
      h(
        "div",
        "plug-more",
        h("p", "", tr("技能：", "Skills: "), pack.skills.map((skill) => skill.name).join(tr("、", ", "))),
        h("div", "plug-tags", ...pack.tags.slice(0, 12).map((tag) => {
          const chip = h("button", "plug-tag", tag);
          chip.type = "button";
          chip.onclick = () => {
            words.value = tag;
            words.dispatchEvent(new Event('input'));
            field.value = "";
            void view.reload();
          };
          return chip;
        })),
        inside(pack),
      ),
    );
    node.dataset.keywords = [pack.id, pack.discipline, ...pack.tags,...pack.skills.flatMap(s=>s.keywords)].join(' ');
    return node;
  };
  return view;
}

const part = (title: string, items: Kid[], tag: "ul" | "ol" = "ul"): Kid => items.length > 0 && h("div", "", h("h4", "", title), h(tag, "plug-list", ...items.map((item) => h("li", "", item))));

const inside = ({ name, persona, skills, sources, tools, cautions }: MarketPack): HTMLElement =>
  fold(
    tr(`${name} 里有什么`, `What is inside ${name}`),
    part(tr(`以 ${persona.title} 的身份工作`, `Works as a ${persona.title}`), persona.guidance),
    ...skills.map((skill) => fold(`${skill.name} · ${skill.id}`, h("p", "", tr("适用：", "When: "), skill.when), part(tr("步骤", "Steps"), skill.steps, "ol"), part(tr("底线", "Guardrails"), skill.guardrails))),
    part(tr("延伸阅读（不算证据）", "Reading (not evidence)"), sources.map(({ title, url, why }) => h("span", "", outside(url, title), ` — ${why}`))),
    part(tr("工具", "Tools"), tools.map((tool) => h("span", "", outside(tool.url, tool.name), ` (${KIND[tool.kind]?.() ?? tool.kind}) — ${tool.note}`))),
    part(tr("注意", "Cautions"), cautions),
  );
