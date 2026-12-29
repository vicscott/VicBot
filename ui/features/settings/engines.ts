import { folds } from "./folds";
import type { ModelCatalog, ModelSettingsView, ModelStateScope } from "../../../src/bots/models";
import type { BotId, ModelProfile } from "../../../src/bots/spec";
import type { HarnessSettings } from "../../../src/harness/state";
import type { ServeRole } from "../../../src/harness/types";
import type { Effort, Route } from "../../../src/types";
import { api, ApiError } from "../../core/connection";
import { button, clock, h, toast, tr, type Kid } from "../../core/dom";
import type { Section } from "../../core/feature";
import { action, dialog, form, group, line, lines, loaded, problemText, select } from "../../core/kit";
import { data, refreshMeta, type Engine } from "../../core/store";

export const ROUTE: Record<Route, () => string> = { explore: () => tr("研究", "Research"), build: () => tr("编程", "Build"), operate: () => tr("执行", "Operate") };
export const EFFORT: Record<Effort, () => string> = { quick: () => tr("快速", "Quick"), standard: () => tr("标准", "Standard"), deep: () => tr("深度", "Deep") };
const ROLE: Record<ServeRole, () => string> = {
  worker: () => tr("执行", "Worker"),
  plan: () => tr("主控规划", "Host planning"),
  chair: () => tr("分支计划与讨论", "Branch planning and discussion"),
  verify: () => tr("独立复核", "Independent review"),
  tune: () => tr("自动调优", "Automatic tuning"),
};
const BOT: Record<BotId, () => string> = {
  host: () => tr("主控 Bot", "Host"),
  researcher: () => tr("研究 Bot", "Researcher"),
  coder: () => tr("构建 Bot", "Coder"),
  operator: () => tr("操作 Bot", "Operator"),
  librarian: () => tr("整理 Bot", "Librarian"),
  reviewer: () => tr("验收执行器", "Verifier"),
};
const USE: Record<ModelProfile, () => [name: string, jobs: string]> = {
  fast: () => [tr("快速", "Fast"), tr("主控回复、状态与分类", "Host replies, status and sorting")],
  reasoning: () => [tr("推理", "Reasoning"), tr("研究与分析", "Research and analysis")],
  coding: () => [tr("编码", "Coding"), tr("构建与操作时的编辑", "Edits while building and operating")],
  extraction: () => [tr("抽取", "Extraction"), tr("知识整理、关键词与候选", "Tidying knowledge, keywords and candidates")],
  verification: () => [tr("校验", "Verification"), tr("复核与判断", "Review and judgment")],
};

type State = "ready" | "paused" | "gone" | "off";
const STATE: Record<State, [tone: string, () => string]> = {
  ready: ["ok", () => tr("可用", "Available")],
  paused: ["warn", () => tr("暂时停止", "Paused for now")],
  gone: ["bad", () => tr("不可用", "Unavailable")],
  off: ["", () => tr("已停用", "Turned off")],
};
/** A choice made here outranks what the engine reports, and a pause outranks a command that answers. */
export const stateOf = (available: boolean, health: string | undefined, off = false): State => (off ? "off" : health === "blocked" ? "paused" : available ? "ready" : "gone");
export const stateMark = (state: State): HTMLElement => h("span", `status ${STATE[state][0]}`, STATE[state][1]());
export const retryText = (at: number | null | undefined): string => (at ? tr(`${clock(at)} 后再试`, `Tries again after ${clock(at)}`) : "");

/** What may be picked for one job. A saved pick that can no longer serve stays listed and marked, so it never vanishes unseen. */
export function picks(all: Engine[], off: string[], saved: string, fits: (engine: Engine) => boolean): [string, string][] {
  const gone = (name: string) => tr(`${name}（暂不可用）`, `${name} (unavailable)`);
  const able = all.filter((engine) => !off.includes(engine.id) && fits(engine));
  const list: [string, string][] = [["", tr("自动", "Automatic")], ...able.map((engine): [string, string] => [engine.id, engine.available ? engine.name : gone(engine.name)])];
  if (saved && !able.some((engine) => engine.id === saved)) list.push([saved, gone(all.find((engine) => engine.id === saved)?.name ?? saved)]);
  return list;
}

/** What a model setting comes down to: chosen here, inherited, or left to the engine. */
function modelNote(chosen: string | null, effective: string | null, from: string): string {
  if (chosen) return tr(`已选 ${chosen}`, `Set to ${chosen}`);
  return effective ? tr(`沿用${from}：${effective}`, `Follows ${from}: ${effective}`) : tr("没有设置，由引擎自己决定", "Not set, so the engine decides");
}

function catalogHint({ problem, providers, source }: ModelCatalog): string {
  if (problem) return tr(`读不了主机的 models.json：${problem}。修好以后这里才有可靠的建议。`, `The host's models.json could not be read: ${problem}. Fix it before relying on the suggestions.`);
  if (providers.length) return tr("建议来自主机 Pi 的 models.json，也可以直接写 provider/model。", "Suggestions come from the host's Pi models.json. You can also type provider/model.");
  return source
    ? tr("主机的 models.json 没有列出模型。仍然可以写 provider/model，用 Pi 自带的模型或自定义地址。", "The host's models.json lists no models. You can still type provider/model for a model built into Pi or a custom endpoint.")
    : tr("主机没有 models.json，所以没有建议。仍然可以写 provider/model，用 Pi 自带的模型。", "The host has no models.json, so there are no suggestions. You can still type provider/model for a model built into Pi.");
}

export const engines: Section = {
  id: "engines",
  group: "skills",
  title: () => tr("引擎与模型", "Engines and models"),
  mount(host) {
    const fold = folds();
    const box = loaded(
      host,
      async () => {
        const [settings, models] = await Promise.all([
          api<HarnessSettings>("/v1/harness/settings"),
          api<ModelSettingsView>("/v1/models").catch((err: Error) => err),
          // Says who can work and who answers now. If it fails, the last known answer still stands.
          refreshMeta().catch(() => {}),
        ]);
        return { settings, models };
      },
      ({ settings, models }) => {
        const full = data.meta?.you.scope === "full";
        const all = data.meta?.harness ?? [];
        const nameOf = (id: string) => all.find((engine) => engine.id === id)?.name ?? id;

        const engineLine = (id: string) => {
          const engine = all.find((item) => item.id === id);
          const off = settings.disabled.includes(id);
          return line(
            nameOf(id),
            [engine?.version, engine?.capabilities.web && tr("能联网搜索", "Can search the web"), retryText(engine?.health.retryAt), engine?.health.problem ?? engine?.problem].filter(Boolean).join(" · "),
            stateMark(stateOf(!!engine?.available, engine?.health.state, off)),
            full &&
              action("small", off ? tr("启用", "Turn on") : tr("停用", "Turn off"), async () => {
                const { pending } = await api<{ pending?: string[] }>(`/v1/harness/${encodeURIComponent(id)}/${off ? "enable" : "disable"}`, { method: "POST" });
                if (off && pending?.includes(id)) toast(tr("这个引擎还要你批准才会启用，请到“待处理”里看。", "This engine starts only after you approve it. Look under Waiting."));
                await box.reload();
              }),
          );
        };

        const pickLine = (name: string, note: string, saved: string | undefined, fits: (engine: Engine) => boolean, path: string, body: object) => {
          const options = picks(all, settings.disabled, saved ?? "", fits);
          return line(
            name,
            note,
            full
              ? select(name, options, saved ?? "", async (id) => {
                  await api(path, { method: "PUT", body: { ...body, id: id || null } });
                  await box.reload();
                })
              : h("span", "status", options.find(([id]) => id === (saved ?? ""))![1]),
          );
        };
        const roleLine = (role: ServeRole) => {
          const fits = (engine: Engine) => engine.roles.includes(role) && (role !== "worker" || engine.routes.some((route) => route in ROUTE));
          const some = all.some((engine) => engine.available && !settings.disabled.includes(engine.id) && fits(engine));
          return pickLine(ROLE[role](), some ? "" : tr("没有可用的引擎", "No engine is available"), settings.rolePreferred?.[role], fits, "/v1/harness/roles", { role });
        };
        const taskLine = (route: Route, effort: Effort) => {
          const now = data.meta?.mapping?.[`${route}/${effort}`];
          return pickLine(
            `${ROUTE[route]()} · ${EFFORT[effort]()}`,
            now ? tr(`现在由 ${nameOf(now)} 来做`, `${nameOf(now)} does this now`) : tr("现在没有可用的引擎", "No engine is available now"),
            settings.preferred[`${route}/${effort}`],
            (engine) => engine.routes.includes(route) && engine.roles.includes("worker"),
            "/v1/harness/settings",
            { route, effort },
          );
        };

        const chooseModel = (scope: ModelStateScope, id: string, name: string, chosen: string | null, catalog: ModelCatalog) => {
          const list = h("datalist", "", ...catalog.providers.flatMap((provider) => provider.models.map((model) => new Option(`${provider.name} · ${model.name ?? model.id}`, `${provider.id}/${model.id}`))));
          list.id = "engines-models";
          const set = async (model: string | null) => {
            if (model !== chosen) {
              await api("/v1/models", { method: "PUT", body: { scope, id, model } });
              await box.reload();
            }
            sheet.close();
          };
          const node = form(
            [{ name: "model", label: tr("模型", "Model"), value: chosen ?? "", maxLength: 200, autocomplete: "off", placeholder: tr("provider/model 或模型名", "provider/model or a model name"), hint: catalogHint(catalog) }],
            tr("保存", "Save"),
            ({ model }) => set(model!),
            chosen !== null && action("", tr("恢复默认", "Use the default"), () => set(null)),
          );
          node.querySelector("input")!.setAttribute("list", list.id);
          const sheet = dialog(name, node, list);
        };
        const modelLine = (scope: ModelStateScope, id: string, name: string, about: string, note: string, chosen: string | null, catalog: ModelCatalog) =>
          line(name, `${about} · ${note}`, full && button("small", tr("选择模型", "Choose a model"), () => chooseModel(scope, id, name, chosen, catalog)));
        const modelGroups = ({ bots, profiles, catalog, harnesses: { acceptsModel, ownDefault } }: ModelSettingsView): Kid[] => {
          const names = (ids: string[]) => ids.map(nameOf).join(tr("、", ", "));
          const pi = tr("主机的 Pi 默认", "the host's Pi default");
          const heeded = acceptsModel.length
            ? tr(`会用所选模型的引擎：${names(acceptsModel)}。`, `Engines that use the chosen model: ${names(acceptsModel)}.`) + (ownDefault.length ? tr(`不理会选择、只用自己默认模型的引擎：${names(ownDefault)}。`, ` Engines that ignore it and keep their own default: ${names(ownDefault)}.`) : "")
            : tr("现在的引擎都不接受模型选择，所以下面的设置暂时不起作用。", "No engine here accepts a model choice, so the settings below do nothing for now.");
          return [
            fold(
              tr("按 Bot 选择模型", "Models by bot"),
              `${heeded}${tr("任务里写明的模型最优先，然后依次是 Bot 的、用途的、引擎默认的。", " A model named in the task comes first, then the bot's, then the use's, then the engine's own.")}`,
              lines(
                ...bots.map((bot) => {
                  const use = USE[bot.profile]?.()[0] ?? bot.profile;
                  const from = bot.effective.source === "profile" ? tr(`“${use}”用途`, `the ${use} use`) : pi;
                  return modelLine("bot", bot.id, BOT[bot.id]?.() ?? bot.name, use, modelNote(bot.configured, bot.effective.model, from), bot.configured, catalog);
                }),
              ),
            ),
            fold(
              tr("按用途选择模型", "Models by use"),
              tr("Bot 没有自己的模型时用这里的。", "Used when a bot has no model of its own."),
              lines(
                ...profiles.map((item) => {
                  const [name, jobs] = USE[item.profile]?.() ?? [item.profile, item.use];
                  return modelLine("profile", item.profile, name, jobs, modelNote(item.configured, item.effective, pi), item.configured, catalog);
                }),
              ),
              h("p", "hint", tr("联想召回和关系抽取各自配置模型，不受这里影响。", "Associative recall and relation extraction have models of their own, which nothing here changes.")),
            ),
          ];
        };

        return [
          fold(
            tr("已装的引擎", "Installed engines") + ` · ${all.filter((engine) => stateOf(engine.available, engine.health.state, settings.disabled.includes(engine.id)) === "ready").length} ${tr("可用", "available")}`,
            full ? "" : tr("这台设备只能查看。要修改，请用有完全权限的设备。", "This device can only look. Use one with full access to make changes."),
            all.length + settings.disabled.length > 0 ? lines(...[...new Set([...all.map((engine) => engine.id), ...settings.disabled])].sort().map(engineLine)) : h("p", "hint", tr("还没有引擎。", "No engines yet.")),
            full &&
              h(
                "div",
                "tools",
                action("", tr("重新扫描", "Scan again"), async () => {
                  await api("/v1/harness/reload", { method: "POST" });
                  await box.reload();
                }, "retry"),
              ),
            full && h("p", "hint", tr("在主机上用 vic harness add 安装引擎，再重新扫描。", "Install an engine on the host with vic harness add, then scan again.")),
          ),
          fold(
            tr("按角色选择引擎", "Engines by role"),
            tr("下面按任务类型的选择优先于“执行”，你在消息里写明的 @引擎 又优先于两者。选中的引擎不可用，或者任务要联网而它做不到时，VicBot 会换一个合适的。", "A choice by kind of task below comes before Worker, and an @engine named in a message comes before both. If the chosen engine is unavailable, or the task needs the web and it has none, VicBot picks a suitable one."),
            lines(...(Object.keys(ROLE) as ServeRole[]).map(roleLine)),
          ),
          fold(
            tr("按任务选择引擎", "Engines by task"),
            tr("选“自动”就按上面的角色来。", "Automatic follows the role above."),
            lines(...(Object.keys(ROUTE) as Route[]).flatMap((route) => (Object.keys(EFFORT) as Effort[]).map((effort) => taskLine(route, effort)))),
          ),
          // A host without model choices has nothing to show; any other failure is said without hiding the engines.
          ...(!(models instanceof Error) ? modelGroups(models) : models instanceof ApiError && models.status === 404 ? [] : [group(tr("模型", "Models"), "", h("p", "form-error", problemText(models)))]),
        ];
      },
    );
    return box;
  },
};
